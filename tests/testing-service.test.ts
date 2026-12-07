import { ModelBudget } from '../src/model/model-budget.js';
import { loadOptimizationConfig } from '../src/config/optimization-config.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { TestingService } from '../src/application/testing-service.js';
import { createPrecisionRecordReader } from '../src/application/precision-result-evidence.js';
import type { TestingTaskDetails } from '../src/contracts/testing.js';
import { RunnerClientError } from '../src/client/runner-client.js';
import { ApiClient } from '../src/client/api-client.js';
import { ApiError } from '../src/core/api-error.js';
import { summarizeTestingTask } from '../src/application/testing-results.js';
import { createTestingFixture, testingPlanRef, waitTestingPreparation } from './testing-fixture.js';
import { startWebFixture } from './web-fixture.js';
import { CHECK_EXPORTED_API } from '../src/application/testing-execution.js';
import { TestingStore } from '../src/storage/testing-store.js';

test('export inspection accepts C and unique C++ exports without loading a library and rejects missing or ambiguous APIs', () => {
  const harness = `import json, subprocess, sys
code, scenario = sys.argv[1:]
scenario = json.loads(scenario)
class R:
    returncode=0
    stderr=''
    def __init__(self, stdout): self.stdout=stdout
def run(args, **kwargs):
    if args[0] == 'nm': return R(scenario['nm'])
    if args[0] == 'c++filt': return R(scenario.get('demangled', ''))
    raise RuntimeError('unexpected subprocess')
subprocess.run = run
sys.argv=['check', 'fixture.so', 'target_api', 'candidate']
exec(code)`;
  const run = (nm: string, demangled = '') => spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', harness, CHECK_EXPORTED_API, JSON.stringify({ nm, demangled })], { encoding: 'utf8', windowsHide: true });
  assert.equal(run('0000 T target_api\n').status, 0);
  assert.equal(run('0000 T _Zfixture\n', 'target_api(int)\n').status, 0);
  assert.notEqual(run('0000 T another_api\n').status, 0);
  assert.notEqual(run('0000 T _Zone\n0001 T _Ztwo\n', 'target_api(int)\ntarget_api(float)\n').status, 0);
});

test('independent testing pairs fixed cases with separate artifacts and preserves role results', async () => {
  const f = createTestingFixture();
  try {
    const candidate = await f.binary('candidate'), baseline = await f.binary('baseline');
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness', candidate, baseline,
      api_selection: { candidate: 'candidate_symbol', baseline: 'other_symbol' } });
    const prepared = await waitTestingPreparation(f.service, task.task_id);
    assert.equal(prepared.execution.status, 'PENDING', prepared.execution.failure?.message);
    const checks = f.plans[0].steps.filter(step => step.step === 'EVALUATOR_SETUP' && step.command.executable === 'python3' && step.command.args.includes('candidate_symbol') || step.step === 'EVALUATOR_SETUP' && step.command.executable === 'python3' && step.command.args.includes('other_symbol'));
    assert.deepEqual(checks.map(step => step.command.args.slice(-2)), [['candidate_symbol', 'candidate'], ['other_symbol', 'baseline']]);
    assert.ok(f.plans[0].steps.indexOf(checks[0]) < f.plans[0].steps.findIndex(step => step.step === 'CORRECTNESS'));
    const steps = f.plans[0].steps.filter(step => step.step === 'CORRECTNESS');
    assert.equal(steps.length, 2);
    assert.deepEqual(steps.map(step => step.formal_context?.role), ['CANDIDATE', 'BASELINE']);
    assert.deepEqual(steps.map(step => step.formal_context?.artifact.path), [prepared.subjects.candidate?.artifact_path, prepared.subjects.baseline?.artifact_path]);
    assert.deepEqual(steps.map(step => step.formal_context?.parameters), [steps[0].formal_context?.parameters, steps[0].formal_context?.parameters]);
    assert.ok(steps.every(step => step.independent_correctness && step.command.environment.COREPILOT_BASELINE_API === 'other_symbol'));
    f.setMeasurements([f.measurement(task, { kind: 'CORRECTNESS_CASE', role: 'CANDIDATE', subject_id: 'case-1', sample_index: null, value: 'FAIL', unit: null }),
      f.measurement(task, { kind: 'CORRECTNESS_CASE', role: 'BASELINE', subject_id: 'case-1', sample_index: null, value: 'PASS', unit: null })]);
    f.setStatus('FAILED');
    const details = await f.service.get(task.task_id);
    assert.equal(details.summary.correctness.status, 'FAILED');
    assert.equal(details.summary.baseline_correctness?.status, 'PASSED');
    assert.equal(details.summary.cross_library_correctness?.status, 'UNVERIFIED');
  } finally { f.close(); }
});

test('targeted retest executes only selected cases on both roles and marks its limited scope', async () => {
  const f = createTestingFixture({ additionalCase: true });
  try {
    const candidate = await f.binary('candidate'), baseline = await f.binary('baseline');
    const input = { machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness' as const, candidate, baseline };
    await assert.rejects(f.service.start({ ...input, case_ids: ['missing'] }), /不属于固定测试方案/);
    const task = await f.service.start({ ...input, case_ids: ['case-2'] });
    const prepared = await waitTestingPreparation(f.service, task.task_id);
    assert.equal(prepared.execution.status, 'PENDING', prepared.execution.failure?.message);
    const steps = f.plans[0].steps.filter(step => step.step === 'CORRECTNESS');
    assert.deepEqual(steps.map(step => [step.formal_context?.subject_id, step.formal_context?.role]), [['case-2', 'CANDIDATE'], ['case-2', 'BASELINE']]);
    assert.deepEqual(prepared.plan.cases.map(item => item.case_id), ['case-2']);
    assert.match(summarizeTestingTask(prepared, []).conclusion_scope, /仅复测所选用例/);
  } finally { f.close(); }
});

test('independent correctness timeout is recorded and applied to both libraries', async () => {
  const f = createTestingFixture();
  try {
    const candidate = await f.binary('candidate'), baseline = await f.binary('baseline');
    const input = { machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness' as const, candidate, baseline };
    await assert.rejects(f.service.start({ ...input, correctness_timeout_ms: 0 }), /超时/);
    const task = await f.service.start({ ...input, correctness_timeout_ms: 480000 });
    const prepared = await waitTestingPreparation(f.service, task.task_id);
    assert.equal(prepared.input.correctness_timeout_ms, 480000);
    const steps = f.plans[0].steps.filter(step => step.step === 'CORRECTNESS');
    assert.deepEqual(steps.map(step => step.command.timeout_ms), [480000, 480000]);
  } finally { f.close(); }
});

test('old Runner cannot silently execute a one-sided comparison', async () => {
  const f = createTestingFixture({ oldRunner: true });
  try {
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness', candidate: await f.binary('c'), baseline: await f.binary('b') });
    const done = await waitTestingPreparation(f.service, task.task_id);
    assert.equal(done.execution.status, 'FAILED');
    assert.match(done.execution.failure?.message ?? '', /更新 Runner/);
    assert.equal(f.plans.length, 0);
  } finally { f.close(); }
});

test('build preflight through HTTP uses one fixed source and reconciles an ambiguous submission', async () => {
  const f = createTestingFixture();
  const web = await startWebFixture({ testingService: f.service });
  try {
    const source = f.source();
    const before = fs.readFileSync(path.join(source.project.repository_root, 'kernel.c'));
    const api = new ApiClient(web.url, { token: web.token });
    f.failSubmit(new RunnerClientError(503, 'HTTP_ERROR', 'lost acknowledgement'));
    const input = { machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'build' as const,
      candidate: { kind: 'source' as const, project_id: source.project.project_id, branch: 'main', commit: source.commit,
        build: { command: 'make', cwd: '.', timeout_ms: 30000 }, artifact: 'build/libfixture.so' } };
    const { task } = await api.testing.start(input, 'build-preflight-once');
    assert.equal((await waitTestingPreparation(f.service, task.task_id)).execution.status, 'UNKNOWN');
    const restarted = new TestingService(f.options);
    assert.equal((await restarted.start(input, { requestId: 'build-preflight-once' })).task_id, task.task_id);
    assert.equal((await api.testing.get(task.task_id)).task.execution.status, 'RUNNING');
    assert.equal(f.plans.length, 1);
    const plan = f.plans[0];
    assert.deepEqual(plan.steps.map(step => step.step), ['BUILD', 'EVALUATOR_SETUP']);
    assert.match(plan.steps[1].command.args.join(' '), /realpath.*sha256sum/s);
    assert.equal((plan.experiment.declared_context.subjects as { candidate: { source: { commit: string } } }).candidate.source.commit, source.commit);
    assert.deepEqual(fs.readFileSync(path.join(source.project.repository_root, 'kernel.c')), before);
    f.setStatus('SUCCEEDED');
    const details = await api.testing.get(task.task_id);
    assert.equal(details.summary.correctness.status, 'NOT_REQUESTED');
    assert.equal(details.summary.performance.status, 'NOT_REQUESTED');
    assert.equal(details.formal_evidence, false);
  } finally { await web.close(); f.close(); }
});

test('a confirmed failed build remains readable when a repaired preflight is created', async () => {
  const f = createTestingFixture();
  try {
    const source = f.source();
    const candidate = { kind: 'source' as const, project_id: source.project.project_id, branch: 'main', commit: source.commit,
      build: { command: 'make bad', cwd: '.' }, artifact: 'build/libfixture.so' };
    const input = { machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'build' as const, candidate };
    const first = await f.service.start(input, { requestId: 'preflight-failed' });
    await waitTestingPreparation(f.service, first.task_id);
    f.setStatus('FAILED');
    assert.equal((await f.service.get(first.task_id)).task.execution.status, 'FAILED');
    const next = await f.service.start({ ...input, candidate: { ...candidate, build: { command: 'make fixed', cwd: '.' } } }, { requestId: 'preflight-repaired' });
    await waitTestingPreparation(f.service, next.task_id);
    assert.notEqual(next.task_id, first.task_id);
    assert.equal(f.plans.length, 2);
    assert.equal((await f.service.get(first.task_id)).task.execution.status, 'FAILED');
    await assert.rejects(f.service.start({ ...input, candidate: { ...candidate, build: { command: 'make fixed' } } }, { requestId: 'preflight-failed' }), /同一请求标识/);
  } finally { f.close(); }
});

test('testing reuses only the verified preflight artifact and pins its digest', async () => {
  const f = createTestingFixture();
  try {
    const source = f.source(), baseline = await f.binary('baseline');
    const candidate = { kind: 'source' as const, project_id: source.project.project_id, branch: 'main', commit: source.commit,
      build: { command: 'make', cwd: '.', timeout_ms: 30000 }, artifact: 'build/libfixture.so' };
    const preflight = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'build', candidate });
    const prepared = await waitTestingPreparation(f.service, preflight.task_id);
    f.setStatus('SUCCEEDED');
    const saved = await f.service.get(preflight.task_id);
    const hash = 'a'.repeat(64);
    saved.commands = [
      { step: 'BUILD', exit_code: 0, timed_out: false, cancelled: false },
      { step: 'EVALUATOR_SETUP', exit_code: 0, timed_out: false, cancelled: false, stdout: `${hash}  /runner/fixture.so\n` },
    ] as typeof saved.commands;
    fs.writeFileSync(path.join(f.root, 'testing', 'tasks', preflight.task_id.slice('testing:'.length), 'result.json'), JSON.stringify(saved));
    const reused = { ...candidate, reuse_build_task_id: preflight.task_id };
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness', candidate: reused, baseline });
    const ready = await waitTestingPreparation(f.service, task.task_id);
    assert.equal(ready.execution.status, 'PENDING', ready.execution.failure?.message);
    assert.equal(f.uploads.length, 2);
    assert.match(f.uploads[1].workspacePath, /development\/assets\/source$/);
    assert.equal(f.plans[1].steps.some(step => step.step === 'BUILD'), false);
    const context = f.plans[1].steps.find(step => step.step === 'CORRECTNESS')!.formal_context!;
    assert.equal(context.artifact.sha256, hash);
    assert.equal(context.artifact.path, prepared.subjects.candidate!.artifact_path);
    await assert.rejects(f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness',
      candidate: { ...reused, build: { ...candidate.build, command: 'make changed' } }, baseline }), /不一致/);
  } finally { f.close(); }
});

test('concurrent result analysis calls share a single model attempt and failures can be retried', async () => {
  const f = createTestingFixture();
  try {
    const candidate = await f.binary('candidate'), baseline = await f.binary('baseline');
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef,
      mode: 'correctness', candidate, baseline });
    await waitTestingPreparation(f.service, task.task_id);
    f.complete(task);
    await f.service.get(task.task_id);
    let calls = 0;
    const service = f.service as unknown as { generateAnalysis: () => Promise<never> };
    service.generateAnalysis = async () => {
      calls++;
      await delay(20);
      throw new Error('model unavailable');
    };
    const outcomes = await Promise.allSettled([
      f.service.analyze(task.task_id, {} as never),
      f.service.analyze(task.task_id, {} as never),
    ]);
    assert.equal(calls, 1);
    assert.ok(outcomes.every(outcome => outcome.status === 'rejected'));
    await assert.rejects(f.service.analyze(task.task_id, {} as never), /model unavailable/);
    assert.equal(calls, 1);
    await assert.rejects(new TestingService(f.options).analyze(task.task_id, {} as never), /model unavailable/);
    await assert.rejects(f.service.analyze(task.task_id, {} as never, undefined, { retry: true }), /model unavailable/);
    assert.equal(calls, 2);
  } finally { f.close(); }
});

test('work pause interrupts result analysis before dispatch and during HTTP, then resumes only that result', { timeout: 30000 }, async () => {
  const f = createTestingFixture(), entered = Promise.withResolvers<void>(), disconnected = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const web = await startWebFixture({ testingService: f.service, analysisRequest: async closed => {
    if (++calls !== 1) return;
    entered.resolve();
    await Promise.race([closed.then(disconnected.resolve), release.promise]);
  } });
  try {
    const service = web.precisionAgent, control = web.controlIdentity.current(), workId = 'd'.repeat(64);
    service.stopBackground();
    const worker = service as unknown as { preparationControl: () => typeof control; checkWorkIdentity: () => Promise<void>; advanceWork: (id: string) => Promise<void> };
    worker.preparationControl = () => control; worker.checkWorkIdentity = async () => {};
    const project = web.projects.add({ name: 'Result analysis', repository_root: web.repo, config_path: web.configPath });
    const t = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness',
      candidate: await f.binary('candidate'), baseline: await f.binary('reference'), analysis_project_id: project.project_id },
      { controlIdentity: control, requestId: 'analysis-pause' });
    f.complete(await waitTestingPreparation(f.service, t.task_id));
    const facts = await f.service.get(t.task_id);
    const store = new TestingStore(web.dataDir), taskStore = new TestingStore(f.options.dataDir);
    const selection = { inventory_id: 'inventory', mapping_id: 'm', candidate_asset_id: 'candidate', asset_ids: ['candidate', 'base'], baseline_asset_ids: ['base'] };
    const repair = store.createPrecisionRepair({ repair_id: 'e'.repeat(64), project_id: project.project_id, work_id: workId, control_identity: control,
      selection, phase: 'SUCCEEDED', task_ids: [t.task_id], configuration_digest: 'config', message: '', created_at: '', updated_at: '' });
    store.createPrecisionWork({ schema_version: 1, work_id: workId, input_digest: 'digest', request_id: 'batch', ...selection, asset_digests: {},
      control_identity: control, project_id: project.project_id, machine_id: t.input.machine_id, model: 'fixture-model', branch: 'main', source_commit: null,
      inventory_digest: 'digest', configuration_digest: 'config', approved_at: 'now', phase: 'RUNNING', message: '', created_at: '', updated_at: '', events: [],
      library_load_preflight: { state: 'PASSED', experiment_id: 'fixture-preflight', message: 'fixture preflight completed' },
      items: [{ mapping_id: 'm', function_name: 'kernel', phase: 'ANALYZING', message: '', analysis: { base: 'PENDING' },
        task_ids: { base: t.task_id }, repair_ids: { base: repair.repair_id },
        results: { base: { task_id: t.task_id, repair_status: 'SUCCEEDED', execution_status: 'SUCCEEDED', summary: facts.summary } } }] });
    const step = () => worker.advanceWork(workId);
    const reading = Promise.withResolvers<void>(), allowRead = Promise.withResolvers<void>();
    const get = f.service.get.bind(f.service);
    f.service.get = async id => { reading.resolve(); await allowRead.promise; return get(id); };
    const beforeDispatch = step();
    await reading.promise;
    service.stopWork(workId, control);
    allowRead.resolve();
    await beforeDispatch;
    assert.equal(calls, 0);
    assert.equal(store.precisionWork(workId).items[0].analysis.base, 'PENDING');
    f.service.get = get;
    await service.retryWork(workId, control);
    const active = step();
    await entered.promise;
    await assert.rejects(f.service.analyze(t.task_id, loadOptimizationConfig(project.config_path).config, control), /其他模型分析正在运行/);
    service.stopWork(workId, control);
    await Promise.all([active, disconnected.promise]);
    const paused = store.precisionWork(workId);
    assert.equal(paused.phase, 'STOPPED');
    assert.equal(paused.items[0].analysis.base, 'PENDING');
    assert.equal(taskStore.analysis(t.task_id), null);
    assert.equal(taskStore.analysisFailure(t.task_id), null);
    await step();
    assert.equal(calls, 1);
    await service.retryWork(workId, control);
    await Promise.all([step(), step()]);
    const row = store.precisionWork(workId).items[0];
    assert.equal(row.analysis.base, 'COMPLETED');
    assert.equal(row.results.base.analysis?.interpretation, 'fixture analysis');
    assert.deepEqual(row.task_ids, { base: t.task_id });
    assert.equal(calls, 2);
    assert.equal(f.plans.length, 1);
  } finally { release.resolve(); await web.close(); f.close(); }
});

test('explicit model reanalysis preserves the prior report and does not change test results', async () => {
  const f = createTestingFixture();
  try {
    const candidate = await f.binary('candidate'), baseline = await f.binary('baseline');
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness', candidate, baseline });
    await waitTestingPreparation(f.service, task.task_id); f.complete(task); await f.service.get(task.task_id);
    const store = new TestingStore(f.options.dataDir);
    const old = { interpretation: 'old', possible_causes: 'old', next_checks: 'old', model: 'configured', created_at: '2026-01-01' };
    const next = { ...old, interpretation: 'updated' };
    store.saveAnalysis(task.task_id, old);
    let calls = 0;
    const service = f.service as unknown as { generateAnalysis: (...args: unknown[]) => Promise<typeof next> };
    service.generateAnalysis = async (...args) => { calls++; assert.equal(args[4], true); store.saveAnalysis(task.task_id, next, true); return next; };
    assert.deepEqual(await f.service.analyze(task.task_id, {} as never), old); assert.equal(calls, 0);
    assert.deepEqual(await f.service.analyze(task.task_id, {} as never, undefined, { regenerate: true }), next); assert.equal(calls, 1);
    const history = fs.readdirSync(path.join(store.taskRoot(task.task_id), 'analysis-history'));
    assert.equal(history.length, 1); assert.deepEqual(JSON.parse(fs.readFileSync(path.join(store.taskRoot(task.task_id), 'analysis-history', history[0]), 'utf8')), old);
    assert.equal((await f.service.get(task.task_id)).task.execution.status, 'SUCCEEDED');
  } finally { f.close(); }
});

test('a historical analysis is not reused when captured inputs contradict the saved plan', async () => {
  const f = createTestingFixture();
  try {
    const candidate = await f.binary('candidate'), baseline = await f.binary('baseline');
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness', candidate, baseline });
    await waitTestingPreparation(f.service, task.task_id); f.complete(task); await f.service.get(task.task_id);
    const store = new TestingStore(f.options.dataDir);
    const current = store.updateTask(task.task_id, record => { record.correctness_execution = 'DUAL_V1'; record.plan.cases[0].parameters = { coefficient_r: 0, coefficient_i: 0 }; });
    const bytes = Buffer.alloc(8); bytes.writeFloatLE(1, 0); bytes.writeFloatLE(1, 4);
    const buffer = { name: 'input:coefficient', dtype: 'f32', byte_order: 'little', size: 8, base64: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex') };
    const row = f.measurement(task, { kind: 'CORRECTNESS_CASE', role: 'CANDIDATE', subject_id: current.plan.cases[0].case_id, sample_index: null, value: 'PASS', unit: null });
    row.domain_payload.precision_call = { schema_version: 1, api: 'kernel', arguments: [], input_buffers: [buffer], output_buffers: [{ ...buffer, name: 'output' }], return_value: null };
    const cached = store.cache(task.task_id)!; store.saveResult({ ...cached, task: current, measurements: [row] });
    store.saveAnalysis(task.task_id, { interpretation: 'old pass', possible_causes: 'old', next_checks: 'old', model: 'configured', created_at: '2026-01-01' });
    const details = await f.service.get(task.task_id);
    assert.equal(details.summary.correctness.status, 'INVALID'); assert.equal(details.analysis, null);
    assert.match(details.analysis_stale_reason ?? '', /实际输入与测试方案不一致/);
    await assert.rejects(f.service.analyze(task.task_id, {} as never), /实际输入与测试方案不一致/);
    assert.equal(store.analysis(task.task_id)?.interpretation, 'old pass');
  } finally { f.close(); }
});

test('independent performance test requires balanced-order Runner support before submission', async () => {
  const f = createTestingFixture({ balancedOrder: true });
  try {
    const candidate = await f.binary('candidate'), baseline = await f.binary('baseline');
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'performance', candidate, baseline });
    const result = await waitTestingPreparation(f.service, task.task_id);
    assert.equal(result.execution.status, 'FAILED');
    assert.match(result.execution.failure?.message ?? '', /升级 Runner/);
    assert.equal(f.plans.length, 0);
  } finally { f.close(); }
});

test('file-file testing uses existing Runner without a project, fixed oracle or formal approval mutation', async () => {
  const f = createTestingFixture();
  try {
    const candidate = await f.binary('candidate'), baseline = await f.binary('baseline');
    const beforePackage = fs.readFileSync(path.join(f.packageRoot, 'package.json')), oracle = fs.readFileSync(path.join(f.evaluatorRoot, 'oracle.txt'));
    const preview = f.service.plan(testingPlanRef); assert.equal(preview.function_name, 'cblas_saxpy'); assert.equal(preview.code.performance, true);
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'performance', candidate, baseline,
      expected_evaluator_digest: preview.evaluator.digest, expected_package_digest: preview.package_digest }, { requestId: 'create-file-comparison' });
    assert.equal(task.execution.status, 'PREPARING'); await waitTestingPreparation(f.service, task.task_id);
    assert.equal(f.projects.size, 0); assert.equal(f.plans.length, 1); const plan = f.plans[0];
    assert.equal(plan.experiment.type, 'DEVELOPMENT_FEEDBACK'); assert.equal(plan.candidate, undefined);
    assert.equal(plan.steps.some(step => step.step === 'BUILD' || step.step === 'CORRECTNESS'), false);
    const candidateStep = plan.steps.find(step => step.formal_context?.role === 'CANDIDATE')!;
    const baselineStep = plan.steps.find(step => step.formal_context?.role === 'BASELINE')!;
    assert.match(candidateStep.command.environment.LD_LIBRARY_PATH, /subjects\/candidate\/source\/lib/);
    assert.match(baselineStep.command.environment.LD_LIBRARY_PATH, /subjects\/baseline\/source\/lib/);
    assert.equal(candidateStep.formal_context!.artifact.dependencies!.length, 1);
    assert.deepEqual(fs.readFileSync(path.join(f.packageRoot, 'package.json')), beforePackage);
    assert.deepEqual(fs.readFileSync(path.join(f.evaluatorRoot, 'oracle.txt')), oracle);
    f.complete(task); const details = await f.service.get(task.task_id);
    assert.equal(details.task.execution.status, 'SUCCEEDED'); assert.equal(details.summary.correctness.status, 'NOT_REQUESTED');
    assert.equal(details.summary.performance.status, 'IMPROVED'); assert.equal(details.summary.performance.speedup, 2); assert.equal(details.formal_evidence, false);
    const restarted = new TestingService(f.options); assert.deepEqual((await restarted.get(task.task_id)).summary, details.summary);
    assert.equal((await restarted.get(task.task_id)).output?.stdout, 'fixture output');
  } finally { f.close(); }
});

test('source-source freezes explicit candidate commit and builds each side in an isolated directory', async () => {
  const f = createTestingFixture();
  try {
    const source = f.source(), before = fs.readFileSync(source.project.config_path);
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'both',
      candidate: { kind: 'source', project_id: source.project.project_id, branch: 'main', commit: source.commit },
      baseline: { kind: 'source', project_id: source.project.project_id, branch: 'main', commit: source.nextCommit,
        build: { command: 'cmake -S . -B custom -DCMAKE_BUILD_TYPE=Release && cmake --build custom', cwd: '.', timeout_ms: 600000 }, artifact: 'custom/libfixture.so' } });
    const prepared = await waitTestingPreparation(f.service, task.task_id);
    assert.equal(prepared.execution.status, 'PENDING', prepared.execution.failure?.message);
    assert.equal(prepared.subjects.candidate?.source?.commit, source.commit);
    assert.equal(prepared.subjects.baseline?.source?.commit, source.nextCommit);
    assert.equal(f.uploads.length, 3); assert.notEqual(f.uploads[0].workspacePath, f.uploads[1].workspacePath);
    assert.match(f.uploads[2].workspacePath, /development\/assets\/source$/);
    const builds = f.plans[0].steps.filter(step => step.step === 'BUILD'); assert.equal(builds.length, 2);
    assert.equal(builds[1].command.timeout_ms, 600000);
    assert.match(builds[0].command.environment.COREPILOT_BUILD_ROOT, /subjects\/candidate\/build$/);
    assert.match(builds[1].command.environment.COREPILOT_BUILD_ROOT, /subjects\/baseline\/build$/);
    assert.equal(prepared.subjects.baseline?.artifact_path.endsWith('subjects/baseline/build/libfixture.so'), true);
    assert.deepEqual(fs.readFileSync(source.project.config_path), before);
    assert.equal(execFileSync('git', ['-C', source.project.repository_root, 'rev-parse', 'HEAD'], { windowsHide: true, encoding: 'utf8' }).trim(), source.nextCommit);
    const correct = f.plans[0].steps.find(step => step.step === 'CORRECTNESS')!;
    assert.equal(correct.command.environment.COREPILOT_BASELINE_SOURCE_ROOT, prepared.subjects.baseline?.source?.workspace);
    f.complete(task); assert.equal((await f.service.get(task.task_id)).summary.correctness.status, 'PASSED');
  } finally { f.close(); }
});

test('source-file testing reuses build defaults without changing project selection or requiring a qualified evaluator', async () => {
  const f = createTestingFixture();
  try {
    const source = f.source(), baseline = await f.binary('external');
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'both',
      candidate: { kind: 'source', project_id: source.project.project_id, branch: 'main' }, baseline });
    const ready = await waitTestingPreparation(f.service, task.task_id);
    assert.equal(ready.plan.evaluator.qualification, 'DRAFT'); assert.equal(ready.subjects.candidate?.version, source.nextCommit);
    assert.equal(f.plans[0].steps.filter(step => step.step === 'BUILD').length, 1);
    assert.equal(ready.subjects.baseline?.kind, 'binary');
  } finally { f.close(); }
});

test('request id is persistent and submission timeout reconciles one experiment instead of resubmitting', async () => {
  const f = createTestingFixture();
  try {
    const candidate = await f.binary('candidate'), baseline = await f.binary('baseline');
    f.failSubmit(new RunnerClientError(null, 'REQUEST_TIMEOUT', 'fixture submission ack lost'));
    const input = { machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'both' as const, candidate, baseline };
    const task = await f.service.start(input, { requestId: 'once-only' });
    const unknown = await waitTestingPreparation(f.service, task.task_id); assert.equal(unknown.execution.status, 'UNKNOWN');
    const restarted = new TestingService(f.options);
    assert.equal((await restarted.start(input, { requestId: 'once-only' })).task_id, task.task_id);
    await assert.rejects(restarted.start({ ...input, mode: 'performance' }, { requestId: 'once-only' }), error => error instanceof ApiError && error.statusCode === 409);
    f.complete(task); const reconciled = await restarted.get(task.task_id);
    assert.equal(reconciled.task.execution.status, 'SUCCEEDED'); assert.equal(f.plans.length, 1);
  } finally { f.close(); }
});

test('a proxy error or duplicate response after submit remains unknown and reconciles the accepted task', async () => {
  for (const error of [new RunnerClientError(503, 'HTTP_ERROR', 'proxy failed after forwarding'),
    new RunnerClientError(409, 'EXPERIMENT_ALREADY_EXISTS', 'duplicate id')]) {
    const f = createTestingFixture();
    try {
      f.failSubmit(error);
      const input = { machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness' as const, candidate: await f.binary('candidate') };
      const task = await f.service.start(input, { requestId: 'accepted-before-error' });
      const unknown = await waitTestingPreparation(f.service, task.task_id);
      assert.equal(unknown.execution.status, 'UNKNOWN');
      assert.equal(unknown.execution.failure?.code, 'TESTING_SUBMISSION_UNKNOWN');
      const restarted = new TestingService(f.options);
      assert.equal((await restarted.start(input, { requestId: 'accepted-before-error' })).task_id, task.task_id);
      const reconciled = await restarted.get(task.task_id);
      assert.equal(reconciled.task.execution.status, 'RUNNING');
      assert.equal(f.plans.length, 1);
      assert.ok(f.getCalls > 0);
    } finally { f.close(); }
  }
});

test('the testing HTTP API returns and reconciles the same task after an accepted submission gets a proxy error', async () => {
  const f = createTestingFixture();
  const web = await startWebFixture({ testingService: f.service });
  try {
    f.failSubmit(new RunnerClientError(503, 'HTTP_ERROR', 'fixture proxy error'));
    const api = new ApiClient(web.url, { token: web.token });
    const input = { machine_id: f.machine.identity.machine_id, plan: testingPlanRef,
      mode: 'correctness' as const, candidate: await f.binary('candidate') };
    const { task } = await api.testing.start(input, 'http-once');
    assert.equal((await waitTestingPreparation(f.service, task.task_id)).execution.status, 'UNKNOWN');
    assert.equal((await api.testing.start(input, 'http-once')).task.task_id, task.task_id);
    const result = await api.testing.get(task.task_id);
    assert.equal(result.task.execution.status, 'RUNNING');
    assert.equal(f.plans.length, 1);
  } finally { await web.close(); f.close(); }
});

test('a documented pre-submission rejection remains a failed preparation', async () => {
  const f = createTestingFixture();
  try {
    f.failSubmit(new RunnerClientError(400, 'INVALID_EXPERIMENT_PLAN', 'invalid execution plan'), false);
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef,
      mode: 'correctness', candidate: await f.binary('candidate') });
    const failed = await waitTestingPreparation(f.service, task.task_id);
    assert.equal(failed.execution.status, 'FAILED');
    assert.equal(failed.execution.failure?.code, 'TESTING_PREPARATION_FAILED');
    assert.equal(f.plans.length, 0);
    assert.equal((await f.service.get(task.task_id)).task.execution.status, 'FAILED');
    assert.equal(f.getCalls, 0);
  } finally { f.close(); }
});

test('a missing cancellation receipt and a 404 during reconciliation do not confirm stop', async () => {
  const f = createTestingFixture();
  try {
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef,
      mode: 'correctness', candidate: await f.binary('candidate') });
    await waitTestingPreparation(f.service, task.task_id);
    const originalFactory = f.options.runnerFactory!;
    const runner = originalFactory(f.machine);
    f.options.runnerFactory = () => ({ ...runner,
      async cancelExperiment() { throw new RunnerClientError(404, 'EXPERIMENT_NOT_FOUND', 'missing cancellation receipt'); },
      async getExperiment() { throw new RunnerClientError(404, 'EXPERIMENT_NOT_FOUND', 'not visible on this Runner'); },
    });
    const unknown = await f.service.cancel(task.task_id);
    assert.equal(unknown.task.execution.status, 'UNKNOWN');
    assert.equal(unknown.task.execution.cancel_requested, true);
    assert.equal(f.plans.length, 1);
    f.options.runnerFactory = originalFactory;
    assert.equal((await f.service.get(task.task_id)).task.execution.status, 'RUNNING');
    assert.equal(f.plans.length, 1);
  } finally { f.close(); }
});

test('a rejected cancel response after the submission receipt does not turn an accepted job into a failed preparation', async () => {
  const f = createTestingFixture(); let release!: () => void;
  try {
    f.setSubmitGate(new Promise<void>(resolve => { release = resolve; }));
    f.failCancel(new RunnerClientError(400, 'INVALID_JSON', 'invalid cancel request'));
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef,
      mode: 'correctness', candidate: await f.binary('candidate') });
    for (let i = 0; i < 100 && f.plans.length === 0; i++) await delay(10);
    assert.equal(f.plans.length, 1);
    await f.service.cancel(task.task_id);
    release();
    let result = f.service.list().find(row => row.task_id === task.task_id)!;
    for (let i = 0; i < 100 && result.execution.phase !== 'SUBMITTED'; i++) {
      await delay(10); result = f.service.list().find(row => row.task_id === task.task_id)!;
    }
    assert.equal(result.execution.phase, 'SUBMITTED');
    assert.equal(result.execution.status, 'UNKNOWN');
    assert.equal(result.execution.cancel_requested, true);
    f.failCancel(null);
    assert.equal((await f.service.get(task.task_id)).task.execution.status, 'RUNNING');
    assert.equal(f.plans.length, 1);
  } finally { release?.(); f.close(); }
});

test('cancellation during preparation never submits and running cancellation waits for the Runner receipt', async () => {
  const f = createTestingFixture(); let release!: () => void;
  try {
    const candidate = await f.binary('candidate');
    f.setStagingGate(new Promise<void>(resolve => { release = resolve; }));
    const input = { machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness' as const, candidate };
    const preparing = await f.service.start(input);
    assert.equal((await f.service.cancel(preparing.task_id)).task.execution.cancel_requested, true);
    release(); await delay(20);
    assert.equal((await f.service.get(preparing.task_id)).task.execution.status, 'CANCELLED'); assert.equal(f.plans.length, 0);
    f.setStagingGate(null);
    const running = await f.service.start(input); await waitTestingPreparation(f.service, running.task_id);
    assert.equal(f.plans[0].steps.find(step => step.step === 'CORRECTNESS')!.command.environment.COREPILOT_BASELINE_ARTIFACT, '', 'no comparison selection must not silently compare a library with itself');
    const pending = await f.service.cancel(running.task_id);
    assert.equal(pending.task.execution.status, 'RUNNING'); assert.equal(pending.task.execution.cancel_requested, true);
    f.setStatus('CANCELLED'); assert.equal((await f.service.get(running.task_id)).task.execution.status, 'CANCELLED');
  } finally { release?.(); f.close(); }
});

test('changed connection cannot query another Runner, and restored connection reconciles the original id', async () => {
  const f = createTestingFixture();
  try {
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness', candidate: await f.binary('candidate') });
    await waitTestingPreparation(f.service, task.task_id);
    const old = f.machine.runner.endpoint; f.machine.runner.endpoint = 'http://other-runner.invalid';
    const before = f.getCalls, unknown = await f.service.get(task.task_id);
    assert.equal(unknown.task.execution.status, 'UNKNOWN'); assert.equal(unknown.task.execution.failure?.code, 'TESTING_MACHINE_CHANGED'); assert.equal(f.getCalls, before);
    f.machine.runner.endpoint = old; assert.equal((await f.service.get(task.task_id)).task.execution.status, 'RUNNING'); assert.equal(f.plans.length, 1);
  } finally { f.close(); }
});

test('missing, duplicate and invalid samples never become a correctness pass or a performance improvement', async () => {
  const f = createTestingFixture();
  try {
    const candidate = await f.binary('candidate'), baseline = await f.binary('baseline');
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'both', candidate, baseline });
    const prepared = await waitTestingPreparation(f.service, task.task_id);
    const samples = [f.measurement(prepared, { role: 'BASELINE', value: 2 }), f.measurement(prepared, { role: 'CANDIDATE', value: 1 })];
    assert.equal(summarizeTestingTask(prepared, samples).correctness.status, 'NOT_MEASURED');
    assert.equal(summarizeTestingTask(prepared, samples).performance.status, 'INCOMPLETE');
    assert.equal(summarizeTestingTask(prepared, [...samples, samples[1]]).performance.status, 'INVALID');
    const wrong = f.measurement(prepared, { kind: 'CORRECTNESS_CASE', role: 'EVALUATOR', subject_id: 'case-1', sample_index: null, unit: null, value: 'PASS', validity: 'UNKNOWN' });
    assert.equal(summarizeTestingTask(prepared, [wrong]).correctness.status, 'INVALID');
  } finally { f.close(); }
});

test('invalid paths are user errors, uploaded bytes are verified and stale plan confirmation is rejected', async () => {
  const f = createTestingFixture();
  try {
    const asset = f.service.assets.create({ name: 'tamper-check' });
    const chunks = async function* () { yield Buffer.from('bytes'); };
    await assert.rejects(f.service.assets.upload(asset.asset_id, '../bad.so', chunks()), error => error instanceof ApiError && error.statusCode === 400);
    await f.service.assets.upload(asset.asset_id, 'good.so', chunks());
    await f.service.assets.finalize(asset.asset_id, { entry_path: 'good.so' });
    fs.writeFileSync(path.join(f.service.assets.filesRoot(asset.asset_id), 'good.so'), 'drift');
    await assert.rejects(f.service.assets.verify(asset.asset_id), error => error instanceof ApiError && error.code === 'TEST_ASSET_CHANGED');
    assert.throws(() => f.service.plan(null as never), error => error instanceof ApiError && error.statusCode === 400);
    await assert.rejects(f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness', candidate: { kind: 'binary', asset_id: asset.asset_id }, expected_evaluator_digest: '0'.repeat(64) }), error => error instanceof ApiError && error.statusCode === 409);
    assert.equal(f.plans.length, 0);
  } finally { f.close(); }
});

test('legacy evaluator without test-plan.json still receives explicit two-library and asset paths', async () => {
  const f = createTestingFixture({ testPlan: false });
  try {
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'both', candidate: await f.binary('candidate'), baseline: await f.binary('baseline') });
    const prepared = await waitTestingPreparation(f.service, task.task_id); assert.equal(prepared.execution.status, 'PENDING', prepared.execution.failure?.message);
    for (const step of f.plans[0].steps) {
      assert.equal(step.command.environment.COREPILOT_TEST_ASSETS_ROOT, task.workspace.assets_root);
      assert.equal(step.command.environment.COREPILOT_CANDIDATE_ARTIFACT, prepared.subjects.candidate?.artifact_path);
      assert.equal(step.command.environment.COREPILOT_BASELINE_ARTIFACT, prepared.subjects.baseline?.artifact_path);
    }
    f.complete(task); const details = await f.service.get(task.task_id);
    assert.equal(details.summary.performance.status, 'INCONCLUSIVE'); assert.equal(details.summary.performance.interval, null);
  } finally { f.close(); }
});

test('a different Control requests cancellation without claiming the preparing owner has stopped', async () => {
  const f = createTestingFixture(); let release!: () => void;
  try {
    f.setStagingGate(new Promise<void>(resolve => { release = resolve; }));
    const input = { machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness' as const, candidate: await f.binary('candidate') };
    const task = await f.service.start(input, { requestId: 'interrupted-preparation' });
    await delay(20);
    const restarted = new TestingService(f.options), unknown = await restarted.get(task.task_id);
    assert.equal(unknown.task.execution.status, 'UNKNOWN'); assert.equal(f.getCalls, 0);
    assert.equal((await restarted.start(input, { requestId: 'interrupted-preparation' })).task_id, task.task_id);
    const requested = await restarted.cancel(task.task_id);
    assert.equal(requested.task.execution.status, 'UNKNOWN'); assert.equal(requested.task.execution.cancel_requested, true);
    assert.equal(f.plans.length, 0);
    release();
    for (let i = 0; i < 100 && f.service.list()[0].execution.status !== 'CANCELLED'; i++) await delay(10);
    assert.equal(f.service.list()[0].execution.status, 'CANCELLED'); assert.equal(f.plans.length, 0);
  } finally { release?.(); await delay(20); f.close(); }
});


test('cross-library precision remains unverified even when the evaluator reports a checked PASS', async () => {
  const f = createTestingFixture();
  try {
    const candidate = await f.binary('candidate'), baseline = await f.binary('baseline');
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness', candidate, baseline });
    const prepared = await waitTestingPreparation(f.service, task.task_id);
    assert.equal(summarizeTestingTask(prepared, []).cross_library_correctness?.status, 'NOT_MEASURED');
    f.complete(task);
    const result = await f.service.get(task.task_id);
    assert.equal(result.summary.correctness.status, 'PASSED');
    assert.equal(result.summary.cross_library_correctness?.status, 'UNVERIFIED');
    const caught = result.measurements.map(row => row.kind === 'CORRECTNESS_CASE' ? {
      ...row, value: 'FAIL' as const, domain_payload: { ...row.domain_payload, diagnostics: { stage: 'input-or-reference', error: "KeyError('transa')" } },
    } : row);
    const invalid = summarizeTestingTask(result.task, caught);
    assert.equal(invalid.correctness.status, 'INVALID');
    assert.equal(invalid.baseline_correctness?.status, 'INVALID');
    assert.equal(invalid.correctness.failed, 0);
    assert.match(invalid.provenance_issues?.join(' ') ?? '', /未形成有效精度结果/);
    assert.match(result.summary.cross_library_correctness!.reason, /缺少两侧有效测量、库身份或同一测试程序的记录/);
    const web = await startWebFixture({ testingService: f.service });
    try {
      const api = new ApiClient(web.url, { token: web.token });
      const response = await api.testing.get(task.task_id);
      assert.equal(response.summary.correctness.status, 'PASSED');
      assert.equal(response.summary.cross_library_correctness?.status, 'UNVERIFIED');
    } finally { await web.close(); }
    assert.equal((await new TestingService(f.options).get(task.task_id)).summary.cross_library_correctness?.status, 'UNVERIFIED');
    const raw = result.measurements.find(row => row.kind === 'CORRECTNESS_CASE')!;
    assert.equal(summarizeTestingTask(prepared, [{ ...raw, value: 'FAIL' }]).cross_library_correctness?.status, 'UNVERIFIED');
    assert.equal(summarizeTestingTask(prepared, [{ ...raw, domain_payload: { ...raw.domain_payload, baseline_called: true, same_input: true } }]).cross_library_correctness?.status, 'UNVERIFIED');
    assert.equal(summarizeTestingTask({ ...prepared, input: { ...prepared.input, baseline: undefined } }, [raw]).cross_library_correctness?.status, 'NOT_REQUESTED');
    assert.equal(summarizeTestingTask({ ...prepared, input: { ...prepared.input, mode: 'performance' } }, [raw]).cross_library_correctness?.status, 'NOT_REQUESTED');
  } finally { f.close(); }
});

test('a result summary reuses captured files only within one read and detects later changes', async () => {
  const f = createTestingFixture();
  try {
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness',
      candidate: await f.binary('candidate'), baseline: await f.binary('baseline') });
    const prepared = await waitTestingPreparation(f.service, task.task_id);
    f.complete(prepared);
    const result = await f.service.get(task.task_id);
    assert.equal(result.task.correctness_execution, 'DUAL_V1');

    const files = new Map<string, Buffer>();
    const capture = (name: string, value: number) => {
      const bytes = Buffer.alloc(4); bytes.writeFloatLE(value);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      files.set(sha256, bytes);
      return { name, dtype: 'f32', byte_order: 'little', size: bytes.length, sha256, file_sha256: sha256 };
    };
    const input = capture('input:x', 2), output = capture('output:y', 3);
    const rows = result.measurements.map(row => row.kind !== 'CORRECTNESS_CASE' ? row : {
      ...row, domain_payload: { ...row.domain_payload, evaluator_binary_identity: { sha256: 'a'.repeat(64) },
        precision_call: { schema_version: 1,
          api: row.role === 'BASELINE' ? result.task.plan.test_plan.baseline_api : result.task.plan.test_plan.candidate_api,
          arguments: [], input_buffers: [input], output_buffers: [output], return_value: null } },
    });
    const reads = new Map<string, number>();
    const read = (digest: string) => { reads.set(digest, (reads.get(digest) ?? 0) + 1); return files.get(digest) ?? null; };
    assert.equal(summarizeTestingTask(result.task, rows, read).cross_library_correctness?.status, 'MATCH');
    assert.equal(reads.get(input.sha256), 1);
    assert.equal(reads.get(output.sha256), 1);

    files.set(input.sha256, Buffer.alloc(input.size));
    assert.equal(summarizeTestingTask(result.task, rows, read).cross_library_correctness?.status, 'UNVERIFIED');
    assert.equal(reads.get(input.sha256), 2, 'a later summary must reread and revalidate the evidence');
  } finally { f.close(); }
});

test('result analysis uses its bound project budget and rejects a different model project', async () => {
  const f = createTestingFixture();
  const web = await startWebFixture();
  try {
    const projectId = '11111111-1111-4111-8111-111111111111';
    const candidate = await f.binary('candidate'), baseline = await f.binary('baseline');
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness', candidate, baseline, analysis_project_id: projectId });
    await waitTestingPreparation(f.service, task.task_id); f.complete(task); await f.service.get(task.task_id);
    const config = loadOptimizationConfig(web.configPath).config;
    const db = new ModelBudget(f.root); try { db.configure(projectId, 0, null); } finally { db.close(); }
    await assert.rejects(f.service.analyze(task.task_id, config, undefined, { modelProjectId: '22222222-2222-4222-8222-222222222222' }), /模型和预算/);
    await assert.rejects(f.service.analyze(task.task_id, config, undefined, { modelProjectId: projectId, retry: true }));
    assert.equal(web.modelRequests.inference, 0);
    const ledger = new ModelBudget(f.root); try { assert.equal(ledger.status(projectId).request_count, 0); ledger.configure(projectId, 1, null); } finally { ledger.close(); }
    await f.service.analyze(task.task_id, config, undefined, { modelProjectId: projectId, retry: true }).catch(() => undefined);
    const after = new ModelBudget(f.root); try { const status = after.status(projectId); assert.equal(status.request_count, 1); assert.equal(status.receipts[0].stage, 'TESTING_ANALYSIS'); } finally { after.close(); }
    assert.equal(web.modelRequests.inference, 1);
  } finally { f.close(); await web.close(); }
});
test('model record reader retrieves inline measurements and pages file-backed diagnostics without losing Unicode', async () => {
  const sha256 = 'a'.repeat(64);
  const diskRecord = JSON.stringify({ note: '🙂'.repeat(8000) });
  const details = { task: { task_id: 'recorded', plan: { cases: [{ case_id: 'case-a' }, { case_id: 'case-b' }] } },
    summary: {}, measurements: [
      { kind: 'CORRECTNESS_CASE', subject_id: 'case-a', role: 'CANDIDATE', value: 'PASS', domain_payload: { parameters: { width: 128 }, diagnostics: { actual: 1.125, expected: 1.125, samples: [{ actual: 1, expected: 1 }, { actual: 2, expected: 2 }, { actual: 3, expected: 3 }] },
        precision_call: { api: 'operation', input_buffers: [{ name: 'input', dtype: 'f32', size: 4, sha256, base64: 'secret-data' }],
          output_buffers: [{ name: 'output', dtype: 'f32', size: 4, sha256, file_sha256: sha256 }] } } },
      { kind: 'CORRECTNESS_CASE', subject_id: 'case-a', role: 'BASELINE', value: 'PASS', domain_payload: { diagnostics: { full_record_file: { sha256, format: 'json-utf8' } } } },
    ] } as unknown as TestingTaskDetails;
  const tool = createPrecisionRecordReader(() => details, (taskId, digest) => {
    assert.equal(taskId, 'recorded'); assert.equal(digest, sha256);
    return Buffer.from(diskRecord);
  }, value => value);
  const read = async (args: Record<string, unknown>) => {
    const data = (await tool.execute('inspect', args)).content[0];
    assert.equal(data.type, 'text');
    return JSON.parse(data.text);
  };
  const index = await read({});
  assert.equal(index.total_cases, 2);
  assert.equal(index.cases[0].records[1].full_diagnostics_file_sha256, sha256);
  assert.equal(index.cases[0].records[0].full_diagnostics_file_sha256, null);
  assert.equal(index.cases[0].records[0].precision_call.input_buffers[0].storage, 'inline');
  assert.equal(index.cases[0].records[0].precision_call.output_buffers[0].storage, 'file');
  assert.equal(index.cases[0].records[0].parameters_preview.width, 128);
  assert.equal(index.cases[0].records[0].diagnostics_preview.scope, 'partial_preview');
  assert.equal(index.cases[0].records[0].diagnostics_preview.values.samples.length, 2);
  assert.ok(!JSON.stringify(index).includes('secret-data'));
  const candidate = await read({ case_id: 'case-a', role: 'CANDIDATE' });
  assert.equal(JSON.parse(candidate.record).measurement.domain_payload.diagnostics.actual, 1.125);
  const both = await read({ case_id: 'case-a' });
  assert.deepEqual(JSON.parse(both.record).measurements.map((row: { role: string }) => row.role), ['CANDIDATE', 'BASELINE']);
  await assert.rejects(read({ case_id: 'case-a', sha256 }), /Specify role/);
  await assert.rejects(read({ case_id: 'case-a', role: 'CANDIDATE', sha256 }), /no matching full diagnostics/);
  const first = await read({ case_id: 'case-a', role: 'BASELINE', sha256 });
  assert.ok(first.next_offset);
  const second = await read({ case_id: 'case-a', role: 'BASELINE', sha256, offset: first.next_offset });
  assert.equal(second.next_offset, null);
  assert.equal(first.record + second.record, diskRecord);
});
