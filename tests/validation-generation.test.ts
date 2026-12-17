import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ApiClient } from '../src/client/api-client.js';
import { loadOptimizationConfig } from '../src/config/optimization-config.js';
import { ValidationGenerationRuns, type ValidationGenerationControl } from '../src/application/validation-generation-runs.js';
import { focusedTypeDeclarations, validationFunctionEvidence, validationSourceExcerpt } from '../src/application/validation-generation.js';
import { checkGeneratedPython } from '../src/application/validation-code-check.js';
import { hasCorrectnessRepair } from '../src/application/validation-assets-service.js';
import { VALIDATION_PYTHON_HARNESS } from '../src/application/validation-python-harness.js';
import type { ValidationGenerationRecord } from '../src/contracts/validation-assets.js';
import { startWebFixture } from './web-fixture.js';
import { addFixtureMachine } from './helpers/machine-fixture.js';

test('focused type evidence quotes only types used by the selected declarations', () => {
  const header = [
    'typedef unsigned short Pixel;',
    'typedef struct {',
    '  int width;',
    '  int height;',
    '} Region;',
    'typedef double Unrelated;',
    'typedef int Other;',
    '/* typedef long Missing; */',
  ].join('\n');
  assert.deepEqual(focusedTypeDeclarations(header, ['int calculate(const Pixel *src, Region roi);']), [
    { name: 'Pixel', line: 1, declaration: 'typedef unsigned short Pixel;' },
    { name: 'Region', line: 2, declaration: 'typedef struct {\n  int width;\n  int height;\n} Region;' },
  ]);
  assert.deepEqual(focusedTypeDeclarations(header, ['void unknown(Missing value);']), []);
});

test('repair cannot reuse an unchanged failed correctness program', () => {
  const before = [{ path: 'support/test-correctness.py', content: 'old' }, { path: 'support/phyopt_test.py', content: 'platform' }];
  assert.equal(hasCorrectnessRepair(before, before), false);
  assert.equal(hasCorrectnessRepair(before, [...before, { path: 'support/known_bad/fixture.c', content: 'bad' }]), false);
  assert.equal(hasCorrectnessRepair(before, [{ ...before[0], content: 'changed' }, before[1]]), true);
});

test('conversation compaction markers cannot overwrite saved test files', async () => {
  const f = await startWebFixture();
  try {
    const x = await setup(f), assets = f.projects.validationAssets;
    const draft = assets.get(x.project, x.pkg, x.version, x.target);
    const valid = { path: 'support/test-correctness.py', content: 'print(42)\n' };
    const saved = assets.save(x.project, x.pkg, x.version, x.target, { ...draft, expected_digest: draft.evaluator_digest, supporting_files: [valid] });
    const placeholder = `[Earlier call payload omitted: 200 bytes, SHA-256 ${'a'.repeat(64)}]`;
    assert.throws(() => assets.save(x.project, x.pkg, x.version, x.target, { ...saved, expected_digest: saved.evaluator_digest,
      supporting_files: [{ ...valid, content: placeholder }] }), /对话压缩占位符/);
    assert.equal(assets.get(x.project, x.pkg, x.version, x.target).supporting_files.find(file => file.path === valid.path)?.content, valid.content);
  } finally { await f.close(); }
});

test('invalid optional quality feedback can be discarded without losing generated code', async () => {
  let calls = 0;
  const f = await startWebFixture({ validationReply: async request => {
    calls++;
    if (calls === 1) return { name: 'submit_validation_draft', args: { status: 'ready', quality: { coverage: [{ case: 'x' }], probes: [] },
      supporting_files: [{ path: 'support/test-correctness.py', content: 'from phyopt_test import TestContext\nctx = TestContext.for_correctness(__file__)\nlib = ctx.load_library()\nctx.emit_correctness(lib.kernel() == 2)\n' }] } };
    assert.match(JSON.stringify(request.messages), /可选测试辨别力方案无效/);
    return { name: 'submit_validation_draft', args: { status: 'ready', quality: null } };
  } });
  try {
    const x = await setup(f), record = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate',
      { scope: 'correctness', purpose: 'TEST_CODE', background: true }) as ValidationGenerationRecord;
    const result = await finish(f, x.project.project_id, record.generation_id);
    assert.equal(result.status, 'SUCCEEDED', result.message); assert.equal(calls, 2);
    assert.equal(result.result?.quality, undefined);
    assert.match(result.result?.supporting_files?.find(file => file.path === 'support/test-correctness.py')?.content ?? '', /emit_correctness/);
  } finally { await f.close(); }
});

test('precision drafting queues by project and cancelling a queued draft does not release the running draft', async () => {
  const fixture = await startWebFixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const runs = new ValidationGenerationRuns(fixture.dataDir);
    const input = { project_id: 'precision-queue-fixture', package_id: 'pkg', package_version: '1', scope: 'correctness' as const,
      evaluator_digest: 'digest', model: { endpoint: 'https://example.invalid', requested_model: 'fixture', request_count: 0 } };
    const started: string[] = [];
    const start = (target_id: string) => runs.start({ ...input, target_id }, async () => {
      started.push(target_id);
      if (target_id === 'first') await gate;
      return { kind: 'CORRECTNESS_PLAN' } as never;
    }, value => value, false, true);
    const first = start('first'), cancelled = start('cancelled'), third = start('third');
    assert.equal(cancelled.phase, 'QUEUED');
    assert.equal(third.phase, 'QUEUED');
    runs.cancel(input.project_id, cancelled.generation_id);
    await assert.rejects(runs.wait(input.project_id, cancelled.generation_id));
    assert.equal(runs.get(input.project_id, cancelled.generation_id).status, 'CANCELLED');
    assert.deepEqual(started, ['first']);
    release();
    await runs.wait(input.project_id, first.generation_id);
    await runs.wait(input.project_id, third.generation_id);
    assert.deepEqual(started, ['first', 'third']);
  } finally { release(); await fixture.close(); }
});

test('a completed tool checkpoint is retained while cancellation settles, but not after the receipt is final', async () => {
  const f = await startWebFixture();
  try {
    const runs = new ValidationGenerationRuns(f.dataDir);
    const input = { project_id: 'cancel-checkpoint', package_id: 'pkg', package_version: '1', target_id: 'target',
      evaluator_digest: 'digest', scope: 'correctness' as const, purpose: 'TEST_CODE' as const,
      model: { endpoint: 'https://example.invalid', requested_model: 'fixture', request_count: 0 } };
    const started = Promise.withResolvers<void>();
    let control!: ValidationGenerationControl;
    const run = runs.start(input, value => {
      control = value;
      started.resolve();
      return new Promise((_resolve, reject) => value.signal.addEventListener('abort', () => queueMicrotask(() => {
        value.checkpoint({ files: [{ path: 'support/test.py', content: 'saved work\n' }], proposal: {}, last_error: 'specific tool feedback' });
        reject(value.signal.reason);
      }), { once: true }));
    }, text => text);
    await started.promise;
    runs.cancel(input.project_id, run.generation_id);
    await assert.rejects(runs.wait(input.project_id, run.generation_id));
    const saved = runs.get(input.project_id, run.generation_id);
    assert.equal(saved.status, 'CANCELLED');
    assert.equal(saved.checkpoint?.files[0].content, 'saved work\n');
    assert.equal(saved.checkpoint?.last_error, 'specific tool feedback');
    control.checkpoint({ files: [], proposal: {} });
    assert.deepEqual(runs.get(input.project_id, run.generation_id).checkpoint, saved.checkpoint);
  } finally { await f.close(); }
});

test('draft reuse requires the complete matching identity and explicit regeneration starts a new attempt', async () => {
  const f = await startWebFixture();
  try {
    const runs = new ValidationGenerationRuns(f.dataDir);
    const input = { project_id: 'reuse-fixture', package_id: 'pkg', package_version: '1', target_id: 'target',
      evaluator_digest: 'digest', scope: 'correctness' as const, purpose: 'CORRECTNESS_PLAN' as const,
      instructions: 'same inputs', reuse_key: 'matching-identity',
      model: { endpoint: 'https://example.invalid', requested_model: 'fixture', request_count: 0 } };
    let calls = 0;
    const execute = async () => { calls++; return { kind: 'CORRECTNESS_PLAN' } as never; };
    const first = runs.start(input, execute, text => text, true);
    await runs.wait(input.project_id, first.generation_id);
    const reused = runs.start(input, execute, text => text, true);
    assert.equal(reused.generation_id, first.generation_id);
    assert.equal(reused.reused, true);
    assert.equal(calls, 1);
    const changed = runs.start({ ...input, reuse_key: 'different-source-or-assets' }, execute, text => text, true);
    // 偶发失败时把 run 自己记录的状态、原始文件与底层拒绝原因带出来，否则 wait() 只暴露 GENERATION_FAILED 代码。
    const waitTraced = async (generationId: string) => {
      let underlying: Error | undefined;
      void ((runs as unknown as { pending: Map<string, Promise<unknown>> }).pending.get(generationId))?.catch(error => { underlying = error as Error; });
      try { return await runs.wait(input.project_id, generationId); }
      catch (error) {
        const record = runs.get(input.project_id, generationId);
        const raw = fs.readFileSync(path.join(f.dataDir, 'projects', input.project_id, 'validation-generations', generationId + '.json'), 'utf8');
        const internals = runs as unknown as { pending: Map<string, unknown>; controllers: Map<string, unknown> };
        assert.fail(`${(error as Error).message} | ${JSON.stringify({ calls, status: record.status, phase: record.phase, message: record.message,
          pending: internals.pending.has(generationId), controller: internals.controllers.has(generationId), checkpoint: record.checkpoint?.last_error,
          raw_status: JSON.parse(raw).status, raw_message: JSON.parse(raw).message,
          underlying: underlying && { name: underlying.name, message: underlying.message, stack: (underlying.stack ?? '').split('\n').slice(0, 4) } })}`);
      }
    };
    await waitTraced(changed.generation_id);
    assert.notEqual(changed.generation_id, first.generation_id);
    const explicit = runs.start(input, execute, text => text, false);
    await waitTraced(explicit.generation_id);
    assert.notEqual(explicit.generation_id, first.generation_id);
    assert.equal(calls, 3);
  } finally { await f.close(); }
});

test('another control instance does not overwrite a live model generation as interrupted', async () => {
  const f = await startWebFixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const first = new ValidationGenerationRuns(f.dataDir), second = new ValidationGenerationRuns(f.dataDir);
    const input = { project_id: 'live-generation', package_id: 'pkg', package_version: '1', target_id: 'target',
      evaluator_digest: 'digest', scope: 'correctness' as const, purpose: 'CORRECTNESS_PLAN' as const,
      reuse_key: 'identity', model: { endpoint: 'https://example.invalid', requested_model: 'fixture', request_count: 0 } };
    let calls = 0;
    const execute = async () => { calls++; await gate; return { kind: 'CORRECTNESS_PLAN' } as never; };
    const started = first.start(input, execute, text => text, true);
    assert.equal(second.get(input.project_id, started.generation_id).status, 'RUNNING');
    const attached = second.start(input, execute, text => text, true);
    assert.equal(attached.generation_id, started.generation_id);
    release();
    await first.wait(input.project_id, started.generation_id);
    assert.equal(second.get(input.project_id, started.generation_id).status, 'SUCCEEDED');
    assert.equal(calls, 1);
  } finally { release(); await f.close(); }
});

async function setup(f: Awaited<ReturnType<typeof startWebFixture>>, ready = true) {
  const project = f.projects.add({ name: 'Generation', repository_root: f.repo, config_path: f.configPath, source_branch: 'main' });
  const d = await f.projects.discover(project.project_id, 'kernel');
  const pkg = d.evidence.generated.package_id, version = d.evidence.generated.version, target = d.targets[0].target_id;
  if (ready) f.readyValidation(project, pkg, version, target);
  const endpoint = `validation-assets/${pkg}/${version}/${target}`;
  return { project, pkg, version, target, endpoint, api: new ApiClient(f.url, { token: f.token }) };
}
async function finish(f: Awaited<ReturnType<typeof startWebFixture>>, projectId: string, id: string) {
  for (let i = 0; i < 150; i++) {
    const record = f.projects.validationAssets.generations.get(projectId, id);
    if (!['RUNNING', 'CANCELLING'].includes(record.status)) return record;
    await delay(20);
  }
  throw new Error('Fixture generation did not finish');
}

test('generation rejects a source commit different from the preflight before calling the model', async () => {
  const f = await startWebFixture();
  try {
    const x = await setup(f);
    await assert.rejects(x.api.projectAction(x.project.project_id, x.endpoint + '/generate', {
      scope: 'correctness', purpose: 'TEST_CODE', background: true, expected_source_commit: '0'.repeat(40),
    }), /源码分支已变化/);
    assert.equal(f.modelRequests.validationBodies.length, 0);
  } finally { await f.close(); }
});

test('code generation loads the full referenced plan and rejects it after the draft changes', async () => {
  const f = await startWebFixture({ correctnessPlanProposal: { status: 'ready', summary: '核对整数返回值',
    cases: [{ case_id: 'constant-result', parameters: {}, input_generation: '无输入参数。' }], oracle_description: '以整数 2 为独立参考。',
    tolerance: { rule: '整数精确相等', absolute: '0', relative: 0 }, rationale: '检查返回的常量整数。', evidence_files: ['kernel.c'] } });
  try {
    const x = await setup(f, false);
    const started = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { purpose: 'CORRECTNESS_PLAN', background: true }) as ValidationGenerationRecord;
    const plan = await finish(f, x.project.project_id, started.generation_id);
    assert.equal(plan.status, 'SUCCEEDED', plan.message);
    assert.equal(plan.proposal?.tolerance_rule, '整数精确相等');
    assert.equal(plan.proposal?.tolerance_absolute, 0);
    const code = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { purpose: 'TEST_CODE', scope: 'correctness', background: true, correctness_plan_generation_id: started.generation_id }) as ValidationGenerationRecord;
    const codeResult = await finish(f, x.project.project_id, code.generation_id);
    assert.equal(codeResult.status, 'SUCCEEDED', codeResult.message);
    assert.deepEqual(codeResult.result?.cases, plan.proposal!.cases);
    assert.equal(codeResult.result?.oracle_description, plan.proposal!.oracle_description);
    assert.equal(codeResult.result?.tolerance_rule, plan.proposal!.tolerance_rule);
    const request = JSON.stringify(f.modelRequests.validationBodies.at(-1));
    assert.ok(request.includes('correctness_plan_to_implement'));
    assert.ok(request.includes(plan.proposal!.cases[0].case_id));
    assert.match(request, /Use the fixed plan, selected declarations, supplied source excerpts/);
    assert.match(request, /do not repeat unchanged searches/);
    assert.equal(codeResult.model.request_count, 1, 'a complete fixed plan can be implemented without a separate investigation');
    const draft = f.projects.validationAssets.get(x.project, x.pkg, x.version, x.target);
    f.projects.validationAssets.save(x.project, x.pkg, x.version, x.target, { ...draft, source: 'edited', expected_digest: draft.evaluator_digest, test_plan: { ...draft.test_plan, seed: draft.test_plan.seed + 1 } });
    await assert.rejects(x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { purpose: 'TEST_CODE', scope: 'correctness', background: true, correctness_plan_generation_id: started.generation_id }), /测试条件或源码版本不一致/);
  } finally { await f.close(); }
});

test('explicit reference revision proposes a replacement without silently saving or changing inputs', async () => {
  const f = await startWebFixture();
  try {
    const x = await setup(f);
    const before = f.projects.validationAssets.get(x.project, x.pkg, x.version, x.target);
    const started = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { purpose: 'CORRECTNESS_PLAN', background: true, revise_oracle: true, instructions: '重新核对参考规则' }) as ValidationGenerationRecord;
    const result = await finish(f, x.project.project_id, started.generation_id);
    assert.equal(result.status, 'SUCCEEDED', result.message);
    assert.match(result.proposal!.oracle_description, /独立数学参考/);
    assert.deepEqual(result.proposal!.cases, before.cases);
    assert.equal(result.proposal!.tolerance_rule, before.tolerance_rule);
    assert.deepEqual(f.projects.validationAssets.get(x.project, x.pkg, x.version, x.target), before);
  } finally { await f.close(); }
});

async function preparePerformance(f: Awaited<ReturnType<typeof startWebFixture>>, x: Awaited<ReturnType<typeof setup>>) {
  const artifact = path.join(f.root, 'baseline-library.so');
  fs.writeFileSync(artifact, 'offline baseline fixture, not a measured library');
  await f.projects.validationAssets.bindSingleBaseline(x.project, x.pkg, x.version, x.target, { artifactPath: artifact,
    sha256: createHash('sha256').update(fs.readFileSync(artifact)).digest('hex'), library: 'fixture-kernel', versionLabel: '1.0', source: { kind: 'upload', detail: 'fixture' } });
  const config = loadOptimizationConfig(f.configPath).config;
  f.projects.saveConfig(x.project.project_id, { ...config, validation: { testpack: '', baseline_artifact: artifact, library_package: { package_id: x.pkg, package_version: x.version, target_id: x.target } } });
  const before = f.projects.validationAssets.get(x.project, x.pkg, x.version, x.target);
  return f.projects.validationAssets.save(x.project, x.pkg, x.version, x.target, { ...before, source: 'edited', expected_digest: before.evaluator_digest,
    workloads: [{ workload_id: 'small-64', parameters: {}, threads: 1, critical: true, weight: 2 }],
    test_plan: { ...before.test_plan, execution_matrix: { thread_counts: [1, 2, 4], profiles: [{ id: 'node0', name: 'CPU pool', cpu_set: '0-7', numa_node: 0, cpu_allocation: 'per_thread', omp_proc_bind: 'close' }] } } });
}

test('a direct code request fills draft correctness gaps in the same model call without a prior plan', async () => {
  const f = await startWebFixture();
  try {
    const x = await setup(f, false);
    const record = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { scope: 'correctness', background: true }) as ValidationGenerationRecord;
    const result = await finish(f, x.project.project_id, record.generation_id);
    assert.equal(result.status, 'SUCCEEDED', result.message);
    assert.equal(result.model.request_count, 1); assert.equal(f.modelRequests.validationBodies.length, 1);
    assert.equal(f.modelRequests.planBodies.length, 0); assert.equal(result.proposal, undefined);
    assert.equal(result.result!.cases[0].case_id, 'small');
    assert.ok(result.result!.cases[0].input_generation);
    assert.match(result.result!.correctness_script, /test-correctness.py/);
    assert.equal(f.projects.validationAssets.get(x.project, x.pkg, x.version, x.target).cases[0].case_id, 'review-required');
  } finally { await f.close(); }
});

test('a code-bearing model submission without status is treated as a draft and still validated', async () => {
  const f = await startWebFixture({ validationProposal: { correctness_script: 'exec python3 support/test-correctness.py',
    supporting_files: [{ path: 'support/test-correctness.py', content: 'from phyopt_test import TestContext\nctx = TestContext.for_correctness(__file__)\nlib = ctx.load_library()\nctx.emit_correctness(lib.kernel() == 2)\n' }] } });
  try {
    const x = await setup(f);
    const started = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { scope: 'correctness', background: true }) as ValidationGenerationRecord;
    const result = await finish(f, x.project.project_id, started.generation_id);
    assert.equal(result.status, 'SUCCEEDED', result.message);
    assert.equal(f.modelRequests.validationBodies.length, 1);
    assert.ok(result.result?.supporting_files?.some(file => file.path === 'support/test-correctness.py'));
  } finally { await f.close(); }
});

test('the generation API reuses only an identical fixed draft request', async () => {
  const f = await startWebFixture();
  try {
    const x = await setup(f);
    const machine = addFixtureMachine(f.store, { name: 'reuse target', runner: { endpoint: 'http://127.0.0.1:9', token: 'fixture-token' } });
    f.projects.bindMachine(x.project.project_id, machine.machine_id);
    const input = { scope: 'correctness', background: true, reuse: true, instructions: 'stable request' };
    const first = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', input) as ValidationGenerationRecord;
    const completed = await finish(f, x.project.project_id, first.generation_id);
    assert.equal(completed.status, 'SUCCEEDED', completed.message);
    assert.ok(completed.reuse_key);
    const calls = f.modelRequests.validationBodies.length;
    const same = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', input) as ValidationGenerationRecord;
    assert.equal(same.generation_id, first.generation_id);
    assert.equal(same.reused, true);
    assert.equal(f.modelRequests.validationBodies.length, calls);
    const different = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate',
      { ...input, instructions: 'different request' }) as ValidationGenerationRecord;
    assert.notEqual(different.generation_id, first.generation_id);
    assert.equal((await finish(f, x.project.project_id, different.generation_id)).status, 'SUCCEEDED');
    // 偶发失败时区分“服务端多跑一轮修复”与“客户端把同一请求重发一次”。
    const bodies = f.modelRequests.validationBodies, runRecord = f.projects.validationAssets.generations.get(x.project.project_id, different.generation_id);
    const lastBody = JSON.stringify(bodies.at(-1));
    assert.equal(bodies.length, calls + 1, JSON.stringify({ calls, requests: bodies.length, rounds: runRecord.model.request_count,
      same_body: bodies.length > 1 && lastBody === JSON.stringify(bodies.at(-2)),
      io_retry: /EPERM|operation not permitted|rename/i.test(lastBody),
      status: runRecord.status, message: runRecord.message, last_error: runRecord.checkpoint?.last_error }));
  } finally { await f.close(); }
});

test('actual configured model, upstream model, request identity and usage are retained without saving generated assets', async () => {
  const f = await startWebFixture();
  try {
    const x = await setup(f);
    const config = loadOptimizationConfig(f.configPath).config; config.model.model_id = 'user-configured-drafting-model';
    f.projects.saveConfig(x.project.project_id, config);
    const before = f.projects.validationAssets.get(x.project, x.pkg, x.version, x.target);
    const started = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { scope: 'correctness', background: true }) as ValidationGenerationRecord;
    const result = await finish(f, x.project.project_id, started.generation_id);
    assert.equal(result.status, 'SUCCEEDED', result.message);
    assert.equal(result.model.requested_model, 'user-configured-drafting-model');
    assert.equal(result.model.sent_model, 'user-configured-drafting-model');
    assert.equal(result.model.response_model, 'user-configured-drafting-model');
    assert.equal((f.modelRequests.validationBodies[0] as { model: string }).model, 'user-configured-drafting-model');
    assert.equal(result.model.request_count, 1); assert.ok(result.model.request_id);
    assert.equal(result.model.usage!.total_tokens, 75);
    assert.equal(result.result!.expected_digest, before.evaluator_digest);
    assert.equal(f.projects.validationAssets.get(x.project, x.pkg, x.version, x.target).evaluator_digest, before.evaluator_digest);
    assert.equal(new ValidationGenerationRuns(f.dataDir).get(x.project.project_id, started.generation_id).status, 'SUCCEEDED');
    assert.ok(!JSON.stringify(result).includes('fixture-model-secret'));
  } finally { await f.close(); }
});

test('background drafting keeps API responsive, is reconnectable and can cancel the actual model request', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = await startWebFixture({ validationGate: gate });
  try {
    const x = await setup(f);
    const started = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { scope: 'correctness', background: true }) as ValidationGenerationRecord;
    for (let i = 0; i < 100 && f.modelRequests.validationBodies.length === 0; i++) await delay(20);
    assert.equal(f.modelRequests.validationBodies.length, 1);
    assert.equal((await x.api.projectAction(x.project.project_id, x.endpoint + '/generations/' + started.generation_id) as ValidationGenerationRecord).status, 'RUNNING');
    await x.api.projectAction(x.project.project_id, 'config');
    await assert.rejects(x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { background: true }), /已有测试代码正在生成/);
    await x.api.projectAction(x.project.project_id, x.endpoint + '/generations/' + started.generation_id + '/cancel', {});
    const stopped = await finish(f, x.project.project_id, started.generation_id);
    assert.equal(stopped.status, 'CANCELLED'); assert.equal(stopped.result, undefined);
  } finally { release(); await f.close(); }
});

test('a cancelled drafting request resumes its matching unsaved code and model feedback', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = await startWebFixture({ validationSyntaxFix: true, validationRequestGate: request => request === 2 ? gate : Promise.resolve() });
  try {
    const x = await setup(f);
    const machine = addFixtureMachine(f.store, { name: 'checkpoint target', runner: { endpoint: 'http://127.0.0.1:9', token: 'fixture-token' } });
    f.projects.bindMachine(x.project.project_id, machine.machine_id);
    const input = { scope: 'correctness', background: true, reuse: true, instructions: 'resume the same test' };
    const first = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', input) as ValidationGenerationRecord;
    for (let i = 0; i < 250 && f.modelRequests.validationBodies.length < 2; i++) await delay(20);
    assert.equal(f.modelRequests.validationBodies.length, 2);
    await x.api.projectAction(x.project.project_id, x.endpoint + '/generations/' + first.generation_id + '/cancel', {});
    const cancelled = await finish(f, x.project.project_id, first.generation_id);
    assert.equal(cancelled.status, 'CANCELLED');
    assert.ok(cancelled.checkpoint?.files.some(file => file.path === 'support/test-correctness.py'));
    assert.match(cancelled.checkpoint?.last_error ?? '', /syntax|Python/i);
    release();
    const retry = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', input) as ValidationGenerationRecord;
    assert.notEqual(retry.generation_id, first.generation_id);
    assert.ok(retry.checkpoint?.files.some(file => file.path === 'support/test-correctness.py'));
    const completed = await finish(f, x.project.project_id, retry.generation_id);
    assert.equal(completed.status, 'SUCCEEDED', completed.message);
    assert.match(JSON.stringify(f.modelRequests.validationBodies[2]), /resumed_unsaved_draft/);
  } finally { release(); await f.close(); }
});

test('model-declared missing evidence is not presented as successfully generated code', async () => {
  const f = await startWebFixture({ validationProposal: { status: 'needs_input', blockers: ['Need a declared reference ABI'] } });
  try {
    const x = await setup(f);
    const started = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { background: true }) as ValidationGenerationRecord;
    const result = await finish(f, x.project.project_id, started.generation_id);
    assert.equal(result.status, 'NEEDS_INPUT'); assert.equal(result.model.request_count, 1);
    assert.deepEqual(result.blockers, ['Need a declared reference ABI']); assert.equal(result.result, undefined);
  } finally { await f.close(); }
});

test('a ready proposal with the reported fake PASS marker and missing evaluator identity is rejected', async () => {
  const f = await startWebFixture({ validationProposal: { status: 'ready', correctness_script: "#!/bin/sh\npython3 - <<'PY'\npayload={'value':'PASS','evaluator_binary_identity':None,'review_required':True}\nprint(payload)\nPY\n" } });
  try {
    const x = await setup(f);
    const started = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { background: true }) as ValidationGenerationRecord;
    const result = await finish(f, x.project.project_id, started.generation_id);
    assert.equal(result.status, 'FAILED'); assert.equal(result.result, undefined);
  } finally { await f.close(); }
});

test('source context includes a selected function beyond the old file-prefix truncation', async () => {
  const f = await startWebFixture();
  try {
    const filename = path.join(f.repo, 'large.c');
    fs.writeFileSync(filename, '// unrelated prefix\n'.repeat(1000) + 'double selected_function(double x) { return x * x; }\n');
    const project = f.projects.add({ name: 'Source context', repository_root: f.repo });
    assert.match(validationSourceExcerpt(project, 'large.c', null, 'selected_function'), /return x \* x/);
  } finally { await f.close(); }
});

test('generation evidence prefers the actual definition and bounds unrelated test and benchmark excerpts', async () => {
  const f = await startWebFixture();
  try {
    const implementation = [
      '// kernel is mentioned in a comment long before its definition.',
      'int caller(void) { return kernel(); }',
      '// unrelated text\n'.repeat(1000),
      'int kernel(void) { return 42; }',
      '// trailing filler\n'.repeat(1000),
    ].join('\n');
    fs.writeFileSync(path.join(f.repo, 'kernel.c'), implementation);
    fs.writeFileSync(path.join(f.repo, 'kernel-test.c'), 'int kernel(void);\n' + '// test filler\n'.repeat(1000));
    fs.writeFileSync(path.join(f.repo, 'kernel-bench.c'), 'int kernel(void);\n' + '// benchmark filler\n'.repeat(1000));
    f.git('add', '.'); f.git('commit', '-m', 'definition and large related evidence');
    const project = f.projects.add({ name: 'Focused evidence', repository_root: f.repo });
    const commit = f.git('rev-parse', 'HEAD');
    const excerpt = validationSourceExcerpt(project, 'kernel.c', commit, 'kernel');
    assert.match(excerpt, /int kernel\(void\) \{ return 42; \}/);
    assert.doesNotMatch(excerpt, /int caller/);
    fs.writeFileSync(path.join(f.repo, 'same-line.c'), 'int caller(void) { return kernel(); } int kernel(void) { return 7; }\n');
    const sameLine = validationSourceExcerpt(project, 'same-line.c', null, 'kernel');
    assert.match(sameLine, /int kernel\(void\) \{ return 7; \}/);
    assert.doesNotMatch(sameLine, /caller|return kernel/);
    const evidence = validationFunctionEvidence(project, { implementation_files: ['kernel.c'] }, ['kernel-test.c'], ['kernel-bench.c'], 'kernel', commit);
    assert.match(evidence.find(item => item.file === 'kernel.c')!.content, /return 42/);
    assert.ok(evidence.find(item => item.file === 'kernel.c')!.content.length <= 4050);
    assert.ok(evidence.filter(item => item.file !== 'kernel.c').every(item => item.content.length <= 2550 && item.content.includes('[Excerpt truncated')));
    assert.ok(evidence.reduce((sum, item) => sum + item.content.length, 0) < 9200);
  } finally { await f.close(); }
});

test('Python missing-import feedback returns through Pi tools and the model repairs the submitted code', async () => {
  const f = await startWebFixture({ validationMissingImportFirst: true });
  try {
    const x = await setup(f);
    const record = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { background: true }) as ValidationGenerationRecord;
    const result = await finish(f, x.project.project_id, record.generation_id);
    assert.equal(result.status, 'SUCCEEDED', result.message);
    assert.equal(result.model.request_count, 2);
    assert.match(JSON.stringify(f.modelRequests.validationBodies[1]), /undefined global ctypes/);
    assert.match(result.result!.correctness_script, /support\/test-correctness.py/);
    assert.ok(result.result!.supporting_files!.some(file => file.path === 'support/phyopt_test.py'));
  } finally { await f.close(); }
});

test('AI can propose missing correctness conditions without saving them; explicit adoption preserves other conditions and leaves a draft', async () => {
  const f = await startWebFixture();
  try {
    const x = await setup(f, false);
    const before = f.projects.validationAssets.get(x.project, x.pkg, x.version, x.target);
    const started = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { purpose: 'CORRECTNESS_PLAN', background: true }) as ValidationGenerationRecord;
    const result = await finish(f, x.project.project_id, started.generation_id);
    assert.equal(result.status, 'SUCCEEDED', result.message);
    assert.equal(result.result, undefined); assert.ok(result.proposal);
    assert.equal(f.modelRequests.planBodies.length, 1);
    assert.equal(result.model.sent_model, 'fixture-model'); assert.equal(result.model.response_model, 'fixture-model');
    assert.deepEqual(f.projects.validationAssets.get(x.project, x.pkg, x.version, x.target), before);
    const accepted = await x.api.projectAction(x.project.project_id, x.endpoint + '/generations/' + started.generation_id + '/adopt', { expected_digest: before.evaluator_digest }) as typeof before;
    assert.notEqual(accepted.evaluator_digest, before.evaluator_digest);
    assert.equal(accepted.qualification, 'DRAFT'); assert.deepEqual(accepted.correctness_generation_blockers, []);
    for (const key of ['workloads', 'test_plan', 'benchmark_description', 'candidate_artifact', 'correctness_script', 'performance_script', 'supporting_files'] as const) assert.deepEqual(accepted[key], before[key]);
    const reviews = fs.readdirSync(path.join(f.dataDir, 'catalog/packages', x.pkg, x.version, 'onboarding')).filter(file => file.startsWith('correctness-plan-review-'));
    assert.equal(reviews.length, 1);
    const review = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'catalog/packages', x.pkg, x.version, 'onboarding', reviews[0]), 'utf8'));
    assert.equal(review.decision, 'ADOPT_DRAFT_PLAN'); assert.equal(review.accepted_digest, accepted.evaluator_digest);
    assert.deepEqual(await x.api.projectAction(x.project.project_id, x.endpoint + '/generations/' + started.generation_id + '/adopt', { expected_digest: before.evaluator_digest }), accepted);
    const generated = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { scope: 'correctness' }) as { expected_digest: string };
    assert.equal(generated.expected_digest, accepted.evaluator_digest); assert.equal(f.modelRequests.validationBodies.length, 1);
  } finally { await f.close(); }
});

test('a rejected plan can correct a single field without resending the cases, evidence or oracle', async () => {
  const f = await startWebFixture({ correctnessPlanProposal: [
    { status: 'ready', summary: '核对整数结果', cases: [{ case_id: 'arithmetic', parameters: { expected: 2 } }],
      oracle_description: '独立整数参考为 1 + 1。', tolerance_absolute: -1, tolerance_relative: 0, tolerance_rule: 'exact',
      rationale: '整数加法精确比较。', evidence_files: ['kernel.c'] }, { tolerance_absolute: 0 },
  ] });
  try {
    const x = await setup(f, false);
    const started = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { purpose: 'CORRECTNESS_PLAN', background: true }) as ValidationGenerationRecord;
    const result = await finish(f, x.project.project_id, started.generation_id);
    assert.equal(result.status, 'SUCCEEDED', result.message);
    assert.equal(f.modelRequests.planBodies.length, 2);
    const retry = f.modelRequests.planBodies[1] as { messages: Array<{ role: string; content?: string }> };
    const feedback = retry.messages.find(message => message.role === 'tool')?.content ?? '';
    assert.match(feedback, /tolerance_absolute/);
    assert.doesNotMatch(feedback, /Received arguments:/);
    assert.equal(result.proposal?.cases[0].case_id, 'arithmetic');
    assert.equal(result.proposal?.tolerance_absolute, 0);
    assert.deepEqual(result.proposal?.evidence_files, ['kernel.c']);
  } finally { await f.close(); }
});

test('a placeholder ID can be corrected in a retained plan without resending unrelated cases', async () => {
  let turn = 0;
  const f = await startWebFixture({ planReply: async request => {
    turn++;
    if (turn === 1) return { name: 'submit_correctness_plan', args: { status: 'ready', summary: '核对整数结果',
      cases: [{ case_id: 'review-required', parameters: { n: 2, seed: 3 }, input_generation: '两个整数。' },
        { case_id: 'other', parameters: { n: 5 }, input_generation: '五个整数。' }],
      oracle_description: '独立整数参考为 1 + 1。', tolerance_absolute: 0, tolerance_relative: 0, tolerance_rule: 'exact',
      rationale: '整数结果精确比较。', evidence_files: ['kernel.c'] } };
    if (turn === 2) {
      assert.match(JSON.stringify(request.messages), /reserved placeholder/);
      return { name: 'edit_correctness_plan_cases', args: { edits: [{ case_id: 'review-required', new_case_id: 'small', set_parameters: { seed: 7 } }] } };
    }
    assert.match(JSON.stringify(request.messages), /Edits retained/);
    return { name: 'submit_correctness_plan', args: { status: 'ready' } };
  } });
  try {
    const x = await setup(f, false);
    const started = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { purpose: 'CORRECTNESS_PLAN', background: true }) as ValidationGenerationRecord;
    const result = await finish(f, x.project.project_id, started.generation_id);
    assert.equal(result.status, 'SUCCEEDED', result.message); assert.equal(turn, 3);
    assert.deepEqual(result.proposal?.cases.map(row => row.case_id), ['small', 'other']);
    assert.deepEqual(result.proposal?.cases[0].parameters, { n: 2, seed: 7 });
    assert.deepEqual(result.proposal?.cases[1].parameters, { n: 5 });
    assert.equal(result.proposal?.cases[0].input_generation, '两个整数。');
    assert.equal(f.projects.validationAssets.get(x.project, x.pkg, x.version, x.target).cases[0].case_id, 'review-required');
  } finally { await f.close(); }
});

test('proposal cannot replace already configured correctness inputs, reference or tolerances', async () => {
  const f = await startWebFixture();
  try {
    const x = await setup(f);
    const before = f.projects.validationAssets.get(x.project, x.pkg, x.version, x.target);
    const result = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { purpose: 'CORRECTNESS_PLAN' }) as { cases: unknown; oracle_description: string; tolerance_rule: string; tolerance_absolute: number; tolerance_relative: number };
    for (const key of ['cases', 'tolerance_rule', 'tolerance_absolute', 'tolerance_relative'] as const) assert.deepEqual(result[key], before[key]);
    assert.equal(result.oracle_description, before.oracle_description.trim());
  } finally { await f.close(); }
});

test('a proposal becomes stale after saved edits or a selected source branch advances', async () => {
  const f = await startWebFixture();
  try {
    const x = await setup(f, false);
    const proposal = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { purpose: 'CORRECTNESS_PLAN' }) as { generation_id: string; expected_digest: string };
    const before = f.projects.validationAssets.get(x.project, x.pkg, x.version, x.target);
    f.projects.validationAssets.save(x.project, x.pkg, x.version, x.target, { ...before, source: 'edited', expected_digest: before.evaluator_digest,
      test_plan: { ...before.test_plan, seed: before.test_plan.seed + 1 } });
    await assert.rejects(x.api.projectAction(x.project.project_id, x.endpoint + '/generations/' + proposal.generation_id + '/adopt', { expected_digest: proposal.expected_digest }), /测试条件已变化/);
    const fresh = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { purpose: 'CORRECTNESS_PLAN' }) as typeof proposal;
    const { spawnSync } = await import('node:child_process');
    spawnSync('git', ['-C', f.repo, 'commit', '--allow-empty', '-m', 'Advance selected source'], { windowsHide: true });
    await assert.rejects(x.api.projectAction(x.project.project_id, x.endpoint + '/generations/' + fresh.generation_id + '/adopt', { expected_digest: fresh.expected_digest }), /源码分支版本已变化/);
  } finally { await f.close(); }
});

test('unresolved semantics in plan drafting return specific questions without accepting a proposal', async () => {
  const f = await startWebFixture({ correctnessPlanProposal: { status: 'needs_input', blockers: ['函数声明缺少输出归一化定义：除以 N 还是 N-1？'] } });
  try {
    const x = await setup(f, false);
    const started = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { purpose: 'CORRECTNESS_PLAN', background: true }) as ValidationGenerationRecord;
    const result = await finish(f, x.project.project_id, started.generation_id);
    assert.equal(result.status, 'NEEDS_INPUT'); assert.match(result.blockers![0], /N-1/); assert.equal(result.proposal, undefined);
  } finally { await f.close(); }
});

test('proposal and adoption use the same persisted plan and API service', async () => {
  const f = await startWebFixture();
  try {
    const x = await setup(f, false);
    const plan = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { purpose: 'CORRECTNESS_PLAN' }) as {
      kind: string; generation_id: string; expected_digest: string };
    assert.equal(plan.kind, 'CORRECTNESS_PLAN');
    assert.equal(f.projects.validationAssets.get(x.project, x.pkg, x.version, x.target).evaluator_digest, plan.expected_digest);
    const adopted = await x.api.projectAction(x.project.project_id,
      x.endpoint + '/generations/' + encodeURIComponent(plan.generation_id) + '/adopt', { expected_digest: plan.expected_digest });
    assert.deepEqual(adopted, f.projects.validationAssets.get(x.project, x.pkg, x.version, x.target));
    assert.equal(f.modelRequests.planBodies.length, 1);
  } finally { await f.close(); }
});

test('drafting source context includes the function definition when discovery finds earlier call-site files', async () => {
  const f = await startWebFixture();
  try {
    fs.writeFileSync(path.join(f.repo, 'aaa-caller.c'), 'int call_a(void) { return kernel(); }\n');
    fs.writeFileSync(path.join(f.repo, 'aab-caller.c'), 'int call_b(void) { return kernel(); }\n');
    f.git('add', '.'); f.git('commit', '-m', 'Call sites sort before actual definition');
    const x = await setup(f, false);
    await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { purpose: 'CORRECTNESS_PLAN' });
    const body = f.modelRequests.planBodies[0] as { messages: Array<{ role: string; content: string | Array<{ text: string }> }> };
    const content = body.messages.find(item => item.role === 'user')!.content;
    const context = JSON.parse(typeof content === 'string' ? content : content.map(item => item.text).join('')) as { evidence: Array<{ file: string; content: string }> };
    assert.ok(context.evidence.some(item => item.file === 'kernel.c' && /return 1 \+ 1/.test(item.content)));
  } finally { await f.close(); }
});

test('optional instructions reach the configured model through the API and remain in generation receipts', async () => {
  const f = await startWebFixture();
  try {
    const x = await setup(f);
    const instructions = '重点测试非连续步长，并在失败时输出输入参数。';
    const record = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { background: true, instructions }) as ValidationGenerationRecord;
    const result = await finish(f, x.project.project_id, record.generation_id);
    assert.equal(result.status, 'SUCCEEDED', result.message); assert.equal(result.instructions, instructions);
    assert.ok(JSON.stringify(f.modelRequests.validationBodies.at(-1)).includes(instructions));
    await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { scope: 'correctness', instructions: 'Also print diagnostic outputs' });
    assert.match(JSON.stringify(f.modelRequests.validationBodies.at(-1)), /Also print diagnostic outputs/);
    const before = f.modelRequests.inference;
    for (const value of [42, null, 'x'.repeat(12001)]) {
      await assert.rejects(x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { instructions: value }), /生成提示词必须/);
    }
    assert.equal(f.modelRequests.inference, before);
  } finally { await f.close(); }
});

test('repair model context uses fixed role identities instead of project baseline defaults', async () => {
  const f = await startWebFixture();
  try {
    const x = await setup(f);
    const roles = [{ role: 'CANDIDATE' as const, name: 'source library', kind: 'source' as const, version: 'commit', artifact_sha256: 'a'.repeat(64), api: 'candidate_fn' },
      { role: 'BASELINE' as const, name: 'uploaded package', kind: 'binary' as const, version: 'bundle', artifact_sha256: 'b'.repeat(64), api: 'baseline_fn' }];
    const started = await f.projects.validationAssets.startGeneration(x.project, loadOptimizationConfig(f.configPath).config, x.pkg, x.version, x.target,
      'correctness', 'TEST_CODE', '', false, undefined, undefined, undefined, false, false, false, undefined, [], roles);
    await finish(f, x.project.project_id, started.generation_id);
    const body = f.modelRequests.validationBodies.at(-1) as { messages: Array<{ role: string; content: string | Array<{ text: string }> }> };
    const content = body.messages.find(item => item.role === 'user')!.content;
    const context = JSON.parse(typeof content === 'string' ? content : content.map(item => item.text).join(''));
    assert.deepEqual(context.authoritative_original_task_roles, roles);
    assert.equal(context.preparation.baseline, undefined);
    assert.equal(context.candidate_artifact, undefined);
    assert.equal(context.runtime_artifacts.phase, 'REPAIR_AFTER_EXECUTION');
  } finally { await f.close(); }
});

test('mechanical repair prompt uses the recorded exception even when previous feedback quotes another frame', async () => {
  const f = await startWebFixture();
  try {
    const x = await setup(f), assets = f.projects.validationAssets;
    const draft = assets.get(x.project, x.pkg, x.version, x.target);
    const file = { path: 'support/test-correctness.py', content: 'def build():\n    raise KeyError("n")\nbuild()\n' };
    assets.save(x.project, x.pkg, x.version, x.target, { ...draft, expected_digest: draft.evaluator_digest,
      supporting_files: [...draft.supporting_files.filter(old => old.path !== file.path), file] });
    const inputs = [{ case_id: 'kernel-check', parameters: { n: 4 } }];
    const started = await assets.startGeneration(x.project, loadOptimizationConfig(f.configPath).config, x.pkg, x.version, x.target,
      'correctness', 'TEST_CODE', 'Previous model feedback:\n  File "/runner/support/test-correctness.py", line 3', false,
      undefined, undefined, undefined, false, true, false, undefined, [], undefined, undefined,
      { failedInputs: inputs, failureMessage: 'Traceback (most recent call last):\n  File "/runner/support/test-correctness.py", line 2, in build\nKeyError: n' });
    const completed = await finish(f, x.project.project_id, started.generation_id);
    assert.equal(completed.status, 'SUCCEEDED', completed.message);
    assert.equal(f.modelRequests.validationBodies.length, 1);
    const body = f.modelRequests.validationBodies[0] as { messages: Array<{ role: string; content: string | Array<{ text: string }> }> };
    const content = body.messages.find(message => message.role === 'user')!.content;
    const prompt = JSON.parse(typeof content === 'string' ? content : content.map(item => item.text).join(''));
    assert.equal(prompt.failing_test_frame.line, 2);
    assert.deepEqual(prompt.current_editable_file, file);
    assert.deepEqual((body as unknown as { tools: Array<{ function: { name: string } }> }).tools.map(item => item.function.name),
      ['submit_validation_draft', 'request_repair_context']);
    assert.deepEqual(prompt.failed_file_outline, ['1: def build():']);
    assert.deepEqual(prompt.failed_saved_inputs, inputs);
  } finally { await f.close(); }
});

test('model can inspect and fix a generated syntax error without rewriting the full test', async () => {
  const f = await startWebFixture({ validationSyntaxFix: true });
  try {
    const x = await setup(f);
    const before = f.projects.validationAssets.get(x.project, x.pkg, x.version, x.target);
    const result = await f.projects.validationAssets.generate(x.project, loadOptimizationConfig(f.configPath).config, x.pkg, x.version, x.target);
    const file = result.supporting_files?.find(item => item.path === 'support/test-correctness.py');
    assert.match(file?.content ?? '', /ctx\.emit_correctness\(lib\.kernel\(\) == 2\)/);
    assert.equal(f.modelRequests.validationBodies.length, 4);
    assert.equal(f.projects.validationAssets.get(x.project, x.pkg, x.version, x.target).evaluator_digest, before.evaluator_digest);
  } finally { await f.close(); }
});

test('model can locate and fix a generated error by inspected line number', async () => {
  const f = await startWebFixture({ validationLineFix: true });
  try {
    const x = await setup(f);
    const result = await f.projects.validationAssets.generate(x.project, loadOptimizationConfig(f.configPath).config, x.pkg, x.version, x.target);
    assert.match(result.supporting_files?.find(item => item.path === 'support/test-correctness.py')?.content ?? '', /ctx\.emit_correctness\(lib\.kernel\(\) == 2\)/);
    assert.equal(f.modelRequests.validationBodies.length, 5);
  } finally { await f.close(); }
});

test('model receives actual tracked paths when a guessed source file does not exist', async () => {
  const f = await startWebFixture({ validationSourceDiscovery: true });
  try {
    const x = await setup(f);
    await f.projects.validationAssets.generate(x.project, loadOptimizationConfig(f.configPath).config, x.pkg, x.version, x.target);
    assert.equal(f.modelRequests.validationBodies.length, 4);
    assert.match(JSON.stringify(f.modelRequests.validationBodies[1]), /Matching filenames: kernel\.c/);
    assert.match(JSON.stringify(f.modelRequests.validationBodies[2]), /include\/kernel\.h/);
  } finally { await f.close(); }
});

test('logical inputs stay distinct from matrix executions and missing data recipes survive saving and loading', async () => {
  const logical = Array.from({ length: 16 }, (_, i) => ({ case_id: `input-${i}`, parameters: { pattern: 'domain-pattern', n: 4 }, threads: 1 }));
  const f = await startWebFixture({ validationProposal: { status: 'ready', cases: logical.map(item => ({ ...item, input_generation: 'i=0..3: value=i/4, converted to the declared dtype. Padding is zero.' })),
    supporting_files: [{ path: 'support/test-correctness.py', content: 'from phyopt_test import TestContext\nctx = TestContext.for_correctness(__file__)\nlib = ctx.load_library()\nctx.emit_correctness(lib.kernel() == 2)\n' }] } });
  try {
    const x = await setup(f);
    const original = f.projects.validationAssets.get(x.project, x.pkg, x.version, x.target);
    const before = f.projects.validationAssets.save(x.project, x.pkg, x.version, x.target, { ...original, source: 'edited', expected_digest: original.evaluator_digest,
      cases: logical, test_plan: { ...original.test_plan, execution_matrix: { thread_counts: [1, 2, 4, 8], profiles: [{ id: 'node0', name: 'CPU pool', cpu_set: '0-15', numa_node: 0, cpu_allocation: 'per_thread', omp_proc_bind: 'close' }] } } });
    const generated = await f.projects.validationAssets.generate(x.project, loadOptimizationConfig(f.configPath).config, x.pkg, x.version, x.target);
    const body = f.modelRequests.validationBodies[0] as { messages: Array<{ role: string; content: string | Array<{ text: string }> }> };
    const content = body.messages.find(item => item.role === 'user')!.content;
    const context = JSON.parse(typeof content === 'string' ? content : content.map(item => item.text).join(''));
    assert.equal(context.input_layout, 'LOGICAL_INPUTS'); assert.equal(context.cases.length, 16);
    assert.equal(context.execution_expansion.correctness_executions, 64);
    assert.equal(context.maximum_case_count, undefined); assert.equal(context.maximum_new_case_count, undefined);
    assert.ok(context.cases.every((item: { execution?: unknown }) => !item.execution));
    assert.deepEqual(generated.cases.map(({ input_generation: _recipe, ...item }) => item), before.cases);
    const saved = f.projects.validationAssets.save(x.project, x.pkg, x.version, x.target, generated);
    assert.notEqual(saved.evaluator_digest, before.evaluator_digest);
    assert.deepEqual(saved.test_plan, before.test_plan); assert.deepEqual(saved.workloads, before.workloads);
    assert.ok(saved.cases.every(item => item.input_generation?.includes('i=0..3')));
    const resolved = f.projects.packageLoader.resolveSelection({ package_id: x.pkg, package_version: x.version, target_id: x.target });
    assert.equal(resolved.bundle.correctness.cases.length, 64);
    assert.ok(resolved.bundle.correctness.cases.every(item => Object.keys(item.parameters).length === 2));
    const recipes = JSON.parse(fs.readFileSync(path.join(resolved.bundle.root, 'correctness/input-generation.json'), 'utf8'));
    assert.equal(Object.keys(recipes.inputs).length, 16);
    assert.ok(Object.values(recipes.inputs).every(recipe => String(recipe).includes('i=0..3')));
    assert.equal(f.projects.validationAssets.save(x.project, x.pkg, x.version, x.target, { ...saved, source: 'edited', expected_digest: saved.evaluator_digest }).evaluator_digest, saved.evaluator_digest);
  } finally { await f.close(); }
});

test('performance code is drafted before candidate build and fills empty workload details without saving or changing resources', async () => {
  const proposal = { status: 'ready', workloads: [{ workload_id: 'small-64', parameters: { size: 8 }, threads: 99, weight: 99, critical: false,
    input_generation: 'Eight integer values i=0..7; no random input.' }], benchmark_description: 'Time the kernel call only; identical inputs per role; report seconds per call.',
    test_plan: { seed: 999 }, supporting_files: [{ path: 'support/test-performance.py', content: 'from phyopt_test import TestContext\nctx=TestContext.for_performance(__file__)\nlib=ctx.load_library()\n# Offline protocol fixture; no measurement or generated timing claim.\n' }] };
  const f = await startWebFixture({ validationProposal: proposal });
  try {
    const x = await setup(f);
    const before = await preparePerformance(f, x);
    const instructions = '对比两端相同输入，不计入内存分配。';
    const started = await x.api.projectAction(x.project.project_id, x.endpoint + '/generate', { scope: 'performance', background: true, instructions }) as ValidationGenerationRecord;
    const result = await finish(f, x.project.project_id, started.generation_id);
    assert.equal(result.status, 'SUCCEEDED', result.message);
    assert.match(result.result!.performance_script, /support\/test-performance.py/);
    assert.deepEqual(result.result!.workloads[0], { ...before.workloads[0], parameters: { size: 8 }, input_generation: proposal.workloads[0].input_generation });
    assert.deepEqual(result.result!.test_plan, before.test_plan);
    assert.deepEqual(result.result!.cases, before.cases); assert.equal(result.result!.correctness_script, before.correctness_script);
    assert.equal(result.result!.candidate_artifact, before.candidate_artifact); assert.equal(result.instructions, instructions);
    assert.equal(f.projects.validationAssets.get(x.project, x.pkg, x.version, x.target).evaluator_digest, before.evaluator_digest);
    assert.match(JSON.stringify(f.modelRequests.validationBodies[0]), /CODE_DRAFTING_BEFORE_EXECUTION/);
    const saved = f.projects.validationAssets.save(x.project, x.pkg, x.version, x.target, result.result);
    const resolved = f.projects.packageLoader.resolveSelection({ package_id: x.pkg, package_version: x.version, target_id: x.target });
    assert.equal(resolved.bundle.workloads.workloads.length, 3);
    const recipes = JSON.parse(fs.readFileSync(path.join(resolved.bundle.root, 'benchmark/input-generation.json'), 'utf8'));
    assert.equal(recipes.inputs['small-64'], proposal.workloads[0].input_generation);
    assert.deepEqual(saved.workloads, result.result!.workloads);
    assert.equal(f.projects.validationAssets.save(x.project, x.pkg, x.version, x.target, { ...saved, source: 'edited', expected_digest: saved.evaluator_digest }).evaluator_digest, saved.evaluator_digest);
    const explicit = f.projects.validationAssets.get(x.project, x.pkg, x.version, x.target);
    const changed = f.projects.validationAssets.save(x.project, x.pkg, x.version, x.target, { ...explicit, source: 'edited', expected_digest: explicit.evaluator_digest,
      workloads: [{ ...explicit.workloads[0], parameters: { size: 128 }, input_generation: 'Saved input recipe, 128 values' }], benchmark_description: 'Saved benchmark definition' });
    const regenerated = await f.projects.validationAssets.generate(x.project, loadOptimizationConfig(f.configPath).config, x.pkg, x.version, x.target, 'performance');
    assert.deepEqual(regenerated.workloads, changed.workloads); assert.equal(regenerated.benchmark_description, changed.benchmark_description.trim());
  } finally { await f.close(); }
});

test('kernel timing rejects the observed Python call-loop and implicit workload defaults before accepting code', async () => {
  const file = { path: 'support/test-performance.py', content: 'import time\nfrom phyopt_test import TestContext\nctx=TestContext.for_performance(__file__)\nlib=ctx.load_library()\np=ctx.parameters\nwidth=p.get("width",64)\nt0=time.perf_counter()\nfor i in range(ctx.inner_iterations):\n lib.kernel()\nseconds=(time.perf_counter()-t0)/ctx.inner_iterations\nctx.emit_performance(seconds)\n' };
  await assert.rejects(checkGeneratedPython([file], { timing_scope: 'kernel', parameter_names: ['width'] }), error => {
    assert.match((error as Error).message, /kernel timing includes Python\/ctypes overhead/);
    assert.match((error as Error).message, /silently default saved input parameter width/); return true;
  });
  const repaired = { ...file, content: 'from phyopt_test import TestContext\nctx=TestContext.for_performance(__file__)\nlib=ctx.load_library()\nwidth=ctx.parameters["width"]\n# Clock and exact call loop are implemented inside the native adapter.\nseconds=lib.measure_kernel(width,ctx.inner_iterations)\nctx.emit_performance(seconds)\n' };
  await checkGeneratedPython([repaired], { timing_scope: 'kernel', parameter_names: ['width'] });
  const native = { ...file, content: 'import ctypes\nfrom phyopt_test import TestContext\nctx=TestContext.for_performance(__file__)\nlib=ctx.load_library()\nadapter=ctypes.CDLL("timer.so")\ninner=int(ctx.inner_iterations)\nelapsed=adapter.measure_total(lib,inner)\nctx.emit_performance(elapsed)\n' };
  await assert.rejects(checkGeneratedPython([native], { timing_scope: 'kernel', parameter_names: [] }), /TOTAL loop seconds.*explicit division/);
  await checkGeneratedPython([{ ...native, content: native.content.replace('ctx.emit_performance(elapsed)', 'ctx.emit_performance(elapsed/inner)') }], { timing_scope: 'kernel', parameter_names: [] });
});

test('library loading prefers C exports, resolves a unique C++ export and refuses ambiguous overloads', () => {
  const script = `import sys,types,unittest.mock as mock
namespace={}
exec(sys.stdin.read(),namespace)
Library=namespace['_Library']
def library(exports):
 obj=object.__new__(Library)
 obj._name='fixture-library.so'
 def find(pair):
  if pair[0] not in exports: raise AttributeError('missing export')
  return lambda: exports[pair[0]]
 obj._FuncPtr=find
 return obj
with mock.patch('subprocess.run',side_effect=AssertionError('C export must not inspect symbols')):
 assert library({'kernel':2}).kernel()==2
with mock.patch('subprocess.run',side_effect=[types.SimpleNamespace(stdout='000000 T _Z6kernelv\\n'),types.SimpleNamespace(stdout='kernel()\\n')]) as commands:
 lib=library({'_Z6kernelv':2})
 assert lib.kernel()==2
 assert lib.__dict__['_phyopt_api_resolutions']['kernel']['symbol']=='_Z6kernelv'
 assert commands.call_count==2
with mock.patch('subprocess.run',side_effect=[types.SimpleNamespace(stdout='000000 T _Z6kerneli\\n000001 T _Z6kernelv\\n'),types.SimpleNamespace(stdout='kernel(int)\\nkernel()\\n')]):
 try: library({'_Z6kerneli':1,'_Z6kernelv':2}).kernel()
 except RuntimeError as e: assert 'ambiguous C++ overloads' in str(e)
 else: raise AssertionError('Overloaded C++ ABI must not be guessed')
print('CPP_ABI_RESOLUTION_OK')
`;
  const output = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', script], { input: VALIDATION_PYTHON_HARNESS, encoding: 'utf8', windowsHide: true });
  assert.match(output, /CPP_ABI_RESOLUTION_OK/);
});

test('project budget applies to correctness planning and test-code generation through the public API', async () => {
  const f = await startWebFixture();
  try {
    const x = await setup(f);
    const projectId = x.project.project_id;
    const budget = (limit: number) => x.api.projectAction(projectId, 'model-budget', { request_limit: limit, token_threshold: null }, 'PUT');
    await budget(1);
    const plan = await x.api.projectAction(projectId, x.endpoint + '/generate', { purpose: 'CORRECTNESS_PLAN', background: true }) as ValidationGenerationRecord;
    assert.equal((await finish(f, projectId, plan.generation_id)).status, 'SUCCEEDED');
    const code = await x.api.projectAction(projectId, x.endpoint + '/generate', { scope: 'correctness', background: true }) as ValidationGenerationRecord;
    assert.equal((await finish(f, projectId, code.generation_id)).status, 'FAILED');
    assert.equal(f.modelRequests.planBodies.length, 1); assert.equal(f.modelRequests.validationBodies.length, 0);
    await budget(2);
    const retry = await x.api.projectAction(projectId, x.endpoint + '/generate', { scope: 'correctness', background: true }) as ValidationGenerationRecord;
    assert.equal((await finish(f, projectId, retry.generation_id)).status, 'SUCCEEDED');
    assert.equal(f.modelRequests.validationBodies.length, 1);
    const status = await x.api.projectAction(projectId, 'model-budget') as { request_count: number; reported_tokens: number; receipts: Array<{stage: string}> };
    assert.equal(status.request_count, 2); assert.equal(status.reported_tokens, 150);
    assert.deepEqual(status.receipts.map(r => r.stage), ['CORRECTNESS_PLAN', 'TEST_CODE']);
  } finally { await f.close(); }
});
