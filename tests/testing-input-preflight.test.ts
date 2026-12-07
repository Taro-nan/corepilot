import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createTestingFixture, testingPlanRef, waitTestingPreparation } from './testing-fixture.js';
import { failedCorrectnessCaseIds, failedInputPreflightOutput, isRepairableHarnessFailure, PrecisionAgentService } from '../src/application/precision-agent-service.js';
import { failedTestLocation } from '../src/application/precision-repair-evidence.js';
import { ExperimentExecutor } from '../src/runner/experiment-executor.js';
import { SqliteRunnerStore } from '../src/runner/sqlite-runner-store.js';
import { startWebFixture } from './web-fixture.js';
import { setTimeout as delay } from 'node:timers/promises';
import { runValidationCommand } from '../src/workspace/validation-runner.js';
import { fixtureResourceContext } from './formal-resource-fixture.js';
import { createHash } from 'node:crypto';

test('TestingService plans preflight for the selected cases with their actual roles and environments', async t => {
  const f = createTestingFixture({ additionalCase: true, inputHook: true });
  try {
    const candidate = await f.binary('candidate'), baseline = await f.binary('baseline');
    const input = { machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness' as const,
      candidate, baseline, api_selection: { candidate: 'candidate_api', baseline: 'baseline_api' } };
    const full = await f.service.start(input);
    const prepared = await waitTestingPreparation(f.service, full.task_id);
    assert.equal(prepared.execution.status, 'PENDING', prepared.execution.failure?.message);
    assert.equal(prepared.input_preflight, 'PLANNED');
    const steps = f.plans[0].steps;
    const checks = steps.filter(step => step.command.args.includes('--preflight-inputs'));
    const actual = steps.filter(step => step.step === 'CORRECTNESS');
    assert.equal(checks.length, 4); assert.equal(actual.length, 4);
    assert.ok(steps.indexOf(checks[0]) > steps.findIndex(step => step.command.args.some(arg => arg.endsWith('build-evaluator.sh'))));
    assert.ok(steps.indexOf(checks.at(-1)!) < steps.indexOf(actual[0]));
    for (const [index, check] of checks.entries()) {
      const execution = actual[index], context = execution.formal_context!;
      assert.deepEqual(JSON.parse(check.command.args[5]), [context.subject_id]);
      assert.equal(check.command.args[2], context.artifact.path);
      assert.equal(check.command.args[3], String(context.resources.threads));
      assert.deepEqual(check.input_preflight_resources, context.resources);
      assert.deepEqual(check.command.environment, execution.command.environment);
      assert.equal(check.command.environment.COREPILOT_CORRECTNESS_ROLE, context.role);
      assert.equal(check.command.environment.COREPILOT_TEST_SEED, '17');
      assert.equal(check.command.environment.COREPILOT_CANDIDATE_API, 'candidate_api');
      assert.equal(check.command.environment.COREPILOT_BASELINE_API, 'baseline_api');
    }
    const targeted = await f.service.start({ ...input, case_ids: ['case-2'] });
    await waitTestingPreparation(f.service, targeted.task_id);
    const targetedChecks = f.plans[1].steps.filter(step => step.command.args.includes('--preflight-inputs'));
    assert.equal(targetedChecks.length, 2);
    assert.deepEqual(targetedChecks.map(step => JSON.parse(step.command.args[5])), [['case-2'], ['case-2']]);

    const python = process.platform === 'win32' ? 'python' : 'python3';
    if (spawnSync(python, ['--version'], { windowsHide: true }).status !== 0) return t.skip('Python unavailable for execution');
    const artifact = path.join(f.root, 'fixture-artifact'); fs.writeFileSync(artifact, 'not a library');
    const execute = (step: typeof checks[number]) => spawnSync(python,
      [path.join(f.evaluatorRoot, 'support', 'corepilot_test.py'), '--preflight-inputs', artifact,
        step.command.args[3], f.root, step.command.args[5]],
      { env: { ...process.env, ...step.command.environment, COREPILOT_TEST_ASSETS_ROOT: f.evaluatorRoot }, encoding: 'utf8', windowsHide: true });
    const good = execute(checks[0]); assert.equal(good.status, 0, good.stderr);
    assert.match(good.stdout, /"status": "READY"/);
    const failedStep = targetedChecks[1], failed = execute(failedStep);
    assert.equal(failed.status, 1); assert.match(failed.stdout, /IndexError: fixture input overflow/);
    const failure = { code: 'COMMAND_FAILED', stage: 'EVALUATOR_SETUP', message: `command exited with 1\n${failed.stderr.trim()}` };
    assert.equal(isRepairableHarnessFailure(failure), true);
    const source = { path: 'support/test_inputs.py', content: fs.readFileSync(path.join(f.evaluatorRoot, 'support', 'test_inputs.py'), 'utf8') };
    assert.equal(failedTestLocation(failure.message, [source], new Map([[source.path, source]]))?.failing_test_frame.path, source.path);
    const details = { task: { execution: { failure }, plan: { cases: [{ case_id: 'case-1' }, { case_id: 'case-2' }] } },
      status: { failure: { command_execution_id: 'failure-id' } }, measurements: [],
      commands: [{ command_execution_id: 'failure-id', step: 'EVALUATOR_SETUP', exit_code: 1, args: failedStep.command.args, stdout: failed.stdout }] };
    assert.deepEqual(failedCorrectnessCaseIds(details as never), ['case-2']);
  } finally { f.close(); }
});

test('TestingService leaves a legacy same-name input module without the opt-in marker unchanged', async () => {
  const f = createTestingFixture({ legacyInputModule: true, oldInputPreflightRunner: true });
  try {
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness', candidate: await f.binary('legacy') });
    const prepared = await waitTestingPreparation(f.service, task.task_id);
    assert.equal(prepared.execution.status, 'PENDING', prepared.execution.failure?.message);
    assert.equal(f.plans[0].steps.some(step => step.command.args.includes('--preflight-inputs')), false);
  } finally { f.close(); }
});

test('an older Runner executes opted-in tests while recording that input preflight was unavailable', async () => {
  const f = createTestingFixture({ inputHook: true, oldInputPreflightRunner: true });
  try {
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness', candidate: await f.binary('candidate') });
    const prepared = await waitTestingPreparation(f.service, task.task_id);
    assert.equal(prepared.execution.status, 'PENDING');
    assert.equal(prepared.input_preflight, 'UNAVAILABLE_RUNNER');
    assert.equal(f.plans.length, 1);
    assert.ok(f.plans[0].steps.some(step => step.step === 'CORRECTNESS'));
    assert.ok(f.plans[0].steps.every(step => !step.command.args.includes('--preflight-inputs')));
  } finally { f.close(); }
});

test('Runner applies the same declared resources to input preflight and its correctness command', async t => {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  if (spawnSync(python, ['--version'], { windowsHide: true }).status !== 0) return t.skip('Python unavailable');
  const f = createTestingFixture({ inputHook: true });
  const store = new SqliteRunnerStore(path.join(f.root, 'resource-runner.sqlite'));
  const seen: Array<{ resources: unknown; environment: Record<string, string> }> = [];
  let invalidResources = false;
  const executor = new ExperimentExecutor(store, { workspaceRoot: f.root, resourceEnforcement: 'REQUIRED',
    formalResourceCommandRunner: async (command, resources, signal) => {
      seen.push({ resources: structuredClone(resources), environment: { ...command.environment } });
      const resourceContext = fixtureResourceContext(resources);
      if (invalidResources) { resourceContext.validity = 'INVALID'; resourceContext.errors.push('fixture CPU constraint unavailable'); }
      return { result: await runValidationCommand(command, command.cwd, { signal }), resourceContext };
    } });
  executor.initialize();
  try {
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness', candidate: await f.binary('candidate') });
    await waitTestingPreparation(f.service, task.task_id);
    const plan = f.plans[0], setup = structuredClone(plan.steps.find(step => step.input_preflight_resources)!);
    const correctness = structuredClone(plan.steps.find(step => step.step === 'CORRECTNESS')!);
    const artifact = path.join(f.root, 'artifact.bin'); fs.writeFileSync(artifact, 'fixture');
    const sha = createHash('sha256').update(fs.readFileSync(artifact)).digest('hex');
    setup.command.executable = python;
    setup.command.args[0] = path.join(f.evaluatorRoot, 'support', 'corepilot_test.py');
    setup.command.args[2] = artifact; setup.command.args[4] = f.root;
    setup.command.cwd = f.evaluatorRoot; setup.command.environment.COREPILOT_TEST_ASSETS_ROOT = f.evaluatorRoot;
    correctness.formal_context!.artifact = { artifact_id: 'fixture', path: artifact, sha256: sha };
    const ctx = correctness.formal_context!;
    const observation = { kind: 'CORRECTNESS_CASE', role: ctx.role, subject_id: ctx.subject_id, sample_index: null, value: 'PASS', unit: null, validity: 'VALID',
      domain_payload: { parameters: ctx.parameters, artifact_identity: { sha256: sha, input_path: artifact, resolved_symbol_path: artifact }, evaluator_binary_identity: { sha256: 'a'.repeat(64) } } };
    correctness.command = { ...correctness.command, executable: process.execPath,
      args: ['-e', `console.log(${JSON.stringify('COREPILOT_MEASUREMENT ' + JSON.stringify(observation))})`], cwd: f.evaluatorRoot,
      environment: { ...correctness.command.environment, COREPILOT_TEST_ASSETS_ROOT: f.evaluatorRoot } };
    executor.submit({ experiment: plan.experiment, steps: [setup, correctness], output_directory: path.join(f.root, 'pair', 'logs') });
    let status = executor.getExperiment(task.task_id)!;
    for (let i = 0; i < 100 && !['SUCCEEDED', 'FAILED'].includes(status.status); i++) { await delay(25); status = executor.getExperiment(task.task_id)!; }
    assert.equal(status.status, 'SUCCEEDED', status.failure?.message);
    assert.equal(seen.length, 2); assert.deepEqual(seen[0].resources, seen[1].resources);
    for (const key of ['OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'GOTO_NUM_THREADS', 'OMP_DYNAMIC', 'OMP_PLACES', 'OMP_PROC_BIND',
      'COREPILOT_DECLARED_CPU_SET', 'COREPILOT_DECLARED_NUMA_NODE', 'COREPILOT_RESOURCE_ENFORCEMENT']) assert.equal(seen[0].environment[key], seen[1].environment[key], key);
    const commands = executor.getCommandExecutions(task.task_id)!.command_executions;
    assert.deepEqual(commands[0].resource_context, commands[1].resource_context);
    assert.equal(executor.getMeasurements(task.task_id)!.measurements.length, 1, 'only the correctness command produces a measurement');
    assert.match(commands[0].stdout, /COREPILOT_INPUT_PREFLIGHT/);
    invalidResources = true;
    const invalidId = task.task_id + '-invalid-resource';
    executor.submit({ experiment: { ...plan.experiment, experiment_id: invalidId }, steps: [setup, correctness], output_directory: path.join(f.root, 'invalid', 'logs') });
    let invalid = executor.getExperiment(invalidId)!;
    for (let i = 0; i < 100 && !['SUCCEEDED', 'FAILED'].includes(invalid.status); i++) { await delay(25); invalid = executor.getExperiment(invalidId)!; }
    assert.equal(invalid.status, 'FAILED'); assert.equal(invalid.failure?.code, 'RESOURCE_CONSTRAINT_UNSATISFIED');
    assert.equal(executor.getCommandExecutions(invalidId)!.command_executions.length, 1);
    assert.equal(executor.getMeasurements(invalidId)!.measurements.length, 0);
  } finally { await executor.shutdown(); executor.closeStore(); f.close(); }
});

test('Linux Runner enforces the same CPU and NUMA policy for preflight and correctness', async t => {
  if (process.platform !== 'linux') return t.skip('requires Linux numactl and taskset');
  const affinity = spawnSync('python3', ['-c', 'import os; print(min(os.sched_getaffinity(0)))'], { encoding: 'utf8' });
  if (affinity.status !== 0) return t.skip('Python CPU affinity unavailable');
  const cpu = Number(affinity.stdout.trim());
  const nodes = fs.readdirSync(`/sys/devices/system/cpu/cpu${cpu}`).filter(name => /^node\d+$/.test(name));
  const node = nodes.length ? Number(nodes[0].slice(4)) : 0;
  const probe = spawnSync('numactl', [`--cpunodebind=${node}`, `--membind=${node}`, 'taskset', '--cpu-list', String(cpu), 'python3', '-c', 'pass'], { encoding: 'utf8' });
  if (probe.status !== 0) return t.skip('CPU or NUMA binding unavailable: ' + (probe.stderr || probe.error?.message || '').slice(0, 200));
  const f = createTestingFixture({ inputHook: true });
  const store = new SqliteRunnerStore(path.join(f.root, 'linux-resource.sqlite'));
  const executor = new ExperimentExecutor(store, { workspaceRoot: f.root, resourceEnforcement: 'REQUIRED' }); executor.initialize();
  try {
    const task = await f.service.start({ machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness', candidate: await f.binary('candidate') });
    await waitTestingPreparation(f.service, task.task_id);
    const plan = f.plans[0], setup = structuredClone(plan.steps.find(step => step.input_preflight_resources)!);
    const correctness = structuredClone(plan.steps.find(step => step.step === 'CORRECTNESS')!);
    const artifact = path.join(f.root, 'artifact.bin'), log = path.join(f.root, 'affinity.jsonl'); fs.writeFileSync(artifact, 'fixture');
    const sha = createHash('sha256').update(fs.readFileSync(artifact)).digest('hex');
    const resources = { threads: 1, cpu_set: String(cpu), numa_node: node };
    setup.input_preflight_resources = resources;
    setup.command.executable = 'python3'; setup.command.args[0] = path.join(f.evaluatorRoot, 'support', 'corepilot_test.py');
    setup.command.args[2] = artifact; setup.command.args[4] = f.root; setup.command.cwd = f.evaluatorRoot;
    setup.command.environment = { ...setup.command.environment, COREPILOT_TEST_ASSETS_ROOT: f.evaluatorRoot, FIXTURE_INPUT_LOG: log, FIXTURE_SLEEP: '1' };
    correctness.formal_context!.resources = resources;
    correctness.formal_context!.artifact = { artifact_id: 'fixture', path: artifact, sha256: sha };
    const ctx = correctness.formal_context!;
    const observation = { kind: 'CORRECTNESS_CASE', role: ctx.role, subject_id: ctx.subject_id, sample_index: null, value: 'PASS', unit: null, validity: 'VALID',
      domain_payload: { parameters: ctx.parameters, artifact_identity: { sha256: sha, input_path: artifact, resolved_symbol_path: artifact }, evaluator_binary_identity: { sha256: 'a'.repeat(64) } } };
    const code = 'import os,json,sys,time\ntime.sleep(0.1)\nwith open(os.environ["FIXTURE_INPUT_LOG"],"a") as f: f.write(json.dumps({"affinity":sorted(os.sched_getaffinity(0)),"resources":{k:os.environ.get(k) for k in ["OMP_NUM_THREADS","COREPILOT_DECLARED_CPU_SET","COREPILOT_DECLARED_NUMA_NODE"]}})+"\\n")\nprint("COREPILOT_MEASUREMENT "+sys.argv[1])';
    correctness.command = { ...correctness.command, executable: 'python3', args: ['-c', code, JSON.stringify(observation)], cwd: f.evaluatorRoot,
      environment: { ...correctness.command.environment, COREPILOT_TEST_ASSETS_ROOT: f.evaluatorRoot, FIXTURE_INPUT_LOG: log } };
    executor.submit({ experiment: plan.experiment, steps: [setup, correctness], output_directory: path.join(f.root, 'linux', 'logs') });
    let status = executor.getExperiment(task.task_id)!;
    for (let i = 0; i < 200 && !['SUCCEEDED', 'FAILED'].includes(status.status); i++) { await delay(25); status = executor.getExperiment(task.task_id)!; }
    assert.equal(status.status, 'SUCCEEDED', status.failure?.message);
    const rows = fs.readFileSync(log, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.deepEqual(rows.map(row => row.affinity), [[cpu], [cpu]]);
    assert.ok(rows.every(row => row.resources.OMP_NUM_THREADS === '1' && row.resources.COREPILOT_DECLARED_CPU_SET === String(cpu) && row.resources.COREPILOT_DECLARED_NUMA_NODE === String(node)));
    const commands = executor.getCommandExecutions(task.task_id)!.command_executions;
    assert.ok(commands.every(command => (command.resource_context as { validity?: string }).validity === 'VALID'));
    assert.equal(executor.getMeasurements(task.task_id)!.measurements.length, 1);
  } finally { await executor.shutdown(); executor.closeStore(); f.close(); }
});

test('real Runner preflight failures reconcile into repair case and model context', async t => {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  if (spawnSync(python, ['--version'], { windowsHide: true }).status !== 0) return t.skip('Python unavailable');
  const f = createTestingFixture({ additionalCase: true, inputHook: true });
  const store = new SqliteRunnerStore(path.join(f.root, 'real-runner.sqlite'));
  const declarations: Array<{ threads: number; cpu_set: string; numa_node: number }> = [];
  const executor = new ExperimentExecutor(store, { workspaceRoot: f.root, resourceEnforcement: 'REQUIRED',
    formalResourceCommandRunner: async (command, resources, signal) => {
      declarations.push(structuredClone(resources));
      return { result: await runValidationCommand(command, command.cwd, { signal }), resourceContext: fixtureResourceContext(resources) };
    } });
  executor.initialize();
  try {
    const candidate = await f.binary('candidate'), baseline = await f.binary('baseline');
    const input = { machine_id: f.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness' as const, candidate, baseline,
      api_selection: { candidate: 'candidate_api', baseline: 'baseline_api' } };
    const task = await f.service.start({ ...input, case_ids: ['case-2'] });
    await waitTestingPreparation(f.service, task.task_id);
    const plan = f.plans[0], checks = plan.steps.filter(step => step.command.args.includes('--preflight-inputs'));
    assert.equal(checks.length, 2);
    const fullTask = await f.service.start(input); await waitTestingPreparation(f.service, fullTask.task_id);
    const fullChecks = f.plans[1].steps.filter(step => step.command.args.includes('--preflight-inputs'));
    const log = path.join(f.root, 'input-log.jsonl');
    const artifacts = ['candidate', 'baseline'].map(name => { const file = path.join(f.root, name + '.bin'); fs.writeFileSync(file, name); return file; });
    const run = async (index: number, id: string, source = checks, label = 'target') => {
      const check = structuredClone(source[index]);
      check.command.executable = python;
      check.command.args[0] = path.join(f.evaluatorRoot, 'support', 'corepilot_test.py');
      check.command.args[2] = artifacts[index]; check.command.args[4] = f.root;
      check.command.cwd = f.evaluatorRoot;
      check.command.environment = { ...check.command.environment, COREPILOT_TEST_ASSETS_ROOT: f.evaluatorRoot,
        COREPILOT_CANDIDATE_ARTIFACT: artifacts[0], COREPILOT_BASELINE_ARTIFACT: artifacts[1], FIXTURE_INPUT_LOG: log };
      const experiment = { ...structuredClone(plan.experiment), experiment_id: id };
      executor.submit({ experiment, steps: [check], output_directory: path.join(f.root, `run-${label}-${index}`, 'logs') });
      for (let attempt = 0; attempt < 100; attempt++) {
        const status = executor.getExperiment(id)!;
        if (status.status === 'FAILED' || status.status === 'SUCCEEDED') return { status, commands: executor.getCommandExecutions(id)!.command_executions };
        await delay(25);
      }
      throw new Error('Runner did not finish');
    };
    const candidateRun = await run(0, task.task_id);
    assert.equal(candidateRun.status.status, 'FAILED');
    assert.equal(candidateRun.status.failure?.step, 'EVALUATOR_SETUP');
    assert.match(candidateRun.status.failure!.message, /COREPILOT_INPUT_PREFLIGHT_ERROR:/);
    const baselineRun = await run(1, task.task_id + '-baseline');
    assert.equal(baselineRun.status.status, 'FAILED');
    const observed = fs.readFileSync(log, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.deepEqual(observed.map(row => [row.case, row.role, row.threads, row.seed]), [['case-2', 'CANDIDATE', 2, 17], ['case-2', 'BASELINE', 2, 17]]);
    assert.deepEqual(observed.map(row => row.artifact), artifacts.map(file => fs.realpathSync(file)));
    assert.ok(observed.every(row => row.candidate_api === 'candidate_api' && row.baseline_api === 'baseline_api'));
    for (const row of observed) assert.deepEqual(row.resources, { OMP_NUM_THREADS: '2', OPENBLAS_NUM_THREADS: '2', GOTO_NUM_THREADS: '2',
      OMP_DYNAMIC: 'FALSE', OMP_PLACES: 'cores', OMP_PROC_BIND: 'spread', COREPILOT_DECLARED_CPU_SET: '0',
      COREPILOT_DECLARED_NUMA_NODE: '0', COREPILOT_RESOURCE_ENFORCEMENT: 'ENFORCED' });
    assert.deepEqual(declarations.slice(0, 2), checks.map(check => check.input_preflight_resources));
    assert.equal((await run(0, fullTask.task_id + '-candidate', fullChecks, 'full')).status.status, 'SUCCEEDED');
    assert.equal((await run(1, fullTask.task_id + '-baseline', fullChecks, 'full')).status.status, 'SUCCEEDED');
    const allObserved = fs.readFileSync(log, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.deepEqual(allObserved.slice(2).map(row => [row.case, row.role, row.threads]), [['case-1', 'CANDIDATE', 1], ['case-1', 'BASELINE', 1]]);
    assert.ok(allObserved.slice(2).every(row => row.resources.OMP_NUM_THREADS === '1'));
    assert.equal(executor.getMeasurements(task.task_id)!.measurements.length, 0);
    f.setOutcome('FAILED', candidateRun.status.failure); f.setCommands(task.task_id, candidateRun.commands);
    const details = await f.service.get(task.task_id);
    assert.match(details.task.execution.failure!.message, /COREPILOT_INPUT_PREFLIGHT_ERROR:/);
    assert.deepEqual(failedCorrectnessCaseIds(details), ['case-2']);
    const output = failedInputPreflightOutput(details);
    assert.ok(output?.includes('fixture input overflow'));
    const structured = JSON.parse(output!.slice('COREPILOT_INPUT_PREFLIGHT '.length));
    assert.deepEqual(structured.cases.map((item: { case_id: string }) => item.case_id), ['case-2']);

    // Feed the reconciled Runner facts to the real repair orchestrator and inspect
    // exactly what its generation call supplies to the model.
    const web = await startWebFixture();
    try {
      const project = web.projects.add({ name: 'preflight repair', repository_root: web.repo, config_path: web.configPath });
      const control = web.controlIdentity.current();
      const repairTask = { ...details.task, input: { ...details.task.input, analysis_project_id: project.project_id }, request_control_identity: control };
      const repairDetails = { ...details, task: repairTask };
      const testing = { list: () => [repairTask], get: async () => repairDetails };
      const assets = web.projects.validationAssets as unknown as { get: (...args: unknown[]) => unknown; startGeneration: (...args: unknown[]) => Promise<unknown> };
      assets.get = () => ({ evaluator_digest: repairTask.plan.evaluator.digest });
      let modelInstructions = '';
      assets.startGeneration = async (...args) => { modelInstructions = String(args[7]); return { generation_id: 'generation' }; };
      const service = new PrecisionAgentService(web.dataDir, web.projects, testing as never);
      const internal = service as unknown as { preparationControl: () => typeof control; preparationConfiguration: () => string; advanceRepair: (id: string) => Promise<void> };
      internal.preparationControl = () => control; internal.preparationConfiguration = () => 'configuration';
      const repair = service.startRepair(task.task_id, project.project_id, { inventory_id: 'i', mapping_id: 'm', asset_ids: [], baseline_asset_ids: [] }, control);
      await internal.advanceRepair(repair.repair_id);
      assert.equal(service.getRepair(repair.repair_id, control).phase, 'GENERATING');
      assert.match(modelInstructions, /COREPILOT_INPUT_PREFLIGHT /);
      assert.match(modelInstructions, /fixture input overflow/);
      assert.match(modelInstructions, /case-2/);
    } finally { await web.close(); }
  } finally { await executor.shutdown(); executor.closeStore(); f.close(); }
});
