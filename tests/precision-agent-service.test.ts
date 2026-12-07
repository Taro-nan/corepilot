import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PrecisionAgentService, failedCorrectnessCaseIds, hasUnchangedNumericalFailure, isRepairableHarnessFailure, isRepeatedRepairFailure, isRetryableStagingFailure, nonFiniteProtocolOutput, numericalFailureEvidence } from '../src/application/precision-agent-service.js';
import { recordedHarnessException } from '../src/application/testing-results.js';
import { startWebFixture } from './web-fixture.js';

test('repair feedback preserves the actual structured failure and bounds unrelated data', () => {
  const details = { task: { execution: { failure: { code: 'CANDIDATE_CORRECTNESS_FAILED', stage: 'CORRECTNESS' } } }, measurements: [
    { kind: 'CORRECTNESS_CASE', validity: 'VALID', value: 'FAIL', subject_id: 'case-a', role: 'CANDIDATE',
      domain_payload: { parameters: { width: 2 }, diagnostics: { stage: 'input_construction', reason: 'bad_row_stride', stride: 12, padding: 6, token: 'sensitive', detail: 'x'.repeat(10000) } } },
    { kind: 'CORRECTNESS_CASE', validity: 'VALID', value: 'FAIL', subject_id: 'case-a', role: 'BASELINE',
      domain_payload: { parameters: { width: 2 }, diagnostics: { stage: 'api_selection', reason: 'unsupported_api', api: 'example' } } },
  ] } as unknown as Parameters<typeof numericalFailureEvidence>[0];
  const evidence = numericalFailureEvidence(details);
  assert.ok(evidence && evidence.length < 2500);
  const rows = JSON.parse(evidence);
  const first = JSON.parse(rows[0].diagnostics_excerpt), second = JSON.parse(rows[1].diagnostics_excerpt);
  assert.equal(first.stage, 'input_construction'); assert.equal(first.reason, 'bad_row_stride');
  assert.equal(first.stride, 12); assert.equal(first.padding, 6); assert.equal(first.token, '[redacted]');
  assert.equal(second.stage, 'api_selection'); assert.equal(second.reason, 'unsupported_api'); assert.equal(second.api, 'example');
});

test('only uncaptured, explicitly reported pre-call problems are identified as harness issues', () => {
  const row = { kind: 'CORRECTNESS_CASE', validity: 'VALID', value: 'FAIL', domain_payload: { diagnostics: { stage: 'input_construction', reason: 'bad_stride' } } };
  assert.equal(recordedHarnessException(row as never), 'input_construction: bad_stride');
  assert.equal(recordedHarnessException({ ...row, domain_payload: { diagnostics: { stage: 'api_selection', reason: 'unsupported_api' } } } as never), 'api_selection: unsupported_api');
  assert.equal(recordedHarnessException({ ...row, domain_payload: { ...row.domain_payload, precision_call: { output: 1 } } } as never), null);
  assert.equal(recordedHarnessException({ ...row, domain_payload: { diagnostics: { stage: 'comparison', reason: 'large_error' } } } as never), null);
  assert.equal(recordedHarnessException({ ...row, value: 'PASS' } as never), null);
});

for (const executionStatus of ['FAILED', 'SUCCEEDED'] as const) test(`repair model receives both sides pre-call diagnostics when execution is ${executionStatus}`, async () => {
  const f = await startWebFixture();
  try {
    const project = f.projects.add({ name: 'Pre-call diagnostics fixture', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current(), taskId = 'testing:11111111-1111-8111-8111-111111111111';
    const task = { task_id: taskId, request_control_identity: control,
      input: { analysis_project_id: project.project_id, machine_id: 'machine', mode: 'correctness', plan: { package_id: 'p', package_version: '1', target_id: 't' }, candidate: { kind: 'binary', asset_id: 'candidate' }, baseline: { kind: 'binary', asset_id: 'baseline' } },
      plan: { evaluator: { digest: 'old' }, cases: [{ case_id: 'case', parameters: { width: 2, step: 12, padding: 6 } }] },
      execution: { status: executionStatus, failure: executionStatus === 'FAILED' ? { code: 'CANDIDATE_CORRECTNESS_FAILED', stage: 'CORRECTNESS', message: 'case reported FAIL' } : null } };
    const measurements = [
      { role: 'CANDIDATE', diagnostics: { stage: 'input_construction', reason: 'bad_stride', stride: 12, padding: 6 } },
      { role: 'BASELINE', diagnostics: { stage: 'api_selection', reason: 'unsupported_api', api: 'baseline_function' } },
    ].map(item => ({ experiment_id: taskId, kind: 'CORRECTNESS_CASE', validity: 'VALID', value: 'FAIL', subject_id: 'case', role: item.role,
      domain_payload: { parameters: { width: 2, step: 12, padding: 6 }, diagnostics: item.diagnostics } }));
    const testing = { list: () => [task], get: async () => ({ task, measurements, commands: [] }) };
    const assets = f.projects.validationAssets as unknown as { get: (...args: unknown[]) => unknown; startGeneration: (...args: unknown[]) => Promise<unknown> };
    assets.get = () => ({ evaluator_digest: 'old' });
    let calls = 0;
    assets.startGeneration = async (...args) => {
      calls++;
      const instructions = String(args[7]);
      assert.match(instructions, /调用前准备/); assert.match(instructions, /input_construction/);
      assert.match(instructions, /bad_stride/); assert.match(instructions, /api_selection/);
      assert.match(instructions, /unsupported_api/); assert.match(instructions, /baseline_function/);
      assert.match(instructions, /padding/); assert.match(instructions, /不能据此判定库精度/);
      return { generation_id: 'generation' };
    };
    const service = new PrecisionAgentService(f.dataDir, f.projects, testing as never);
    const internal = service as unknown as { preparationControl: () => typeof control; preparationConfiguration: () => string; advanceRepair: (id: string) => Promise<void> };
    internal.preparationControl = () => control; internal.preparationConfiguration = () => 'configuration';
    const record = service.startRepair(taskId, project.project_id, { inventory_id: 'i', mapping_id: 'm', asset_ids: ['candidate', 'baseline'], baseline_asset_ids: ['baseline'], candidate_asset_id: 'candidate' }, control);
    await internal.advanceRepair(record.repair_id);
    assert.equal(calls, 1); assert.equal(service.getRepair(record.repair_id, control).phase, 'GENERATING');
  } finally { await f.close(); }
});

test('a fresh work plan selects the newly discovered version instead of a prior configured draft', async () => {
  const f = await startWebFixture();
  try {
    const project = f.projects.add({ name: 'Fresh plan fixture', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current(), id = '8'.repeat(64), packageId = `project-${project.project_id.slice(0, 8)}`;
    const oldPlan = { package_id: packageId, package_version: 'old', target_id: 'kernel' };
    const newPlan = { ...oldPlan, package_version: 'new' };
    let discovered = 0;
    const mutable = f.projects as unknown as { validationPlans: (...args: unknown[]) => Promise<unknown>; discover: (...args: unknown[]) => Promise<unknown> };
    mutable.validationPlans = async () => ({ plans: [{ current: true, selection: oldPlan }, ...(discovered ? [{ current: false, selection: newPlan }] : [])] });
    mutable.discover = async () => { discovered++; return { package_version: 'new' }; };
    const service = new PrecisionAgentService(f.dataDir, f.projects, {} as never);
    const internal = service as unknown as { checkWorkIdentity: () => Promise<void>; advanceWorkItems: (work: unknown) => Promise<void> };
    internal.checkWorkIdentity = async () => {};
    const { TestingStore } = await import('../src/storage/testing-store.js');
    const store = new TestingStore(f.dataDir), now = new Date().toISOString();
    store.createPrecisionWork({ schema_version: 1, work_id: id, request_id: 'fixture', input_digest: 'fixture', control_identity: control,
      project_id: project.project_id, machine_id: 'machine', branch: 'main', source_commit: 'commit', configuration_digest: 'config', inventory_id: 'i', inventory_digest: 'digest',
      asset_ids: ['baseline'], asset_digests: { baseline: 'digest' }, baseline_asset_ids: ['baseline'], fresh_plan: true, test_goal: 'same input', model: 'fixture-model', phase: 'RUNNING', message: 'started',
      items: [{ mapping_id: 'm', function_name: 'kernel', phase: 'PENDING', message: 'waiting', task_ids: {}, repair_ids: {}, analysis: {}, results: {} }], events: [], created_at: now, updated_at: now });
    await internal.advanceWorkItems(store.precisionWork(id));
    const saved = store.precisionWork(id);
    assert.equal(discovered, 1); assert.deepEqual(saved.items[0].plan, newPlan); assert.equal(saved.test_goal, 'same input');
  } finally { await f.close(); }
});

test('replanning a failed interface preserves its tasks and resumes with a versioned new plan', async () => {
  const f = await startWebFixture();
  try {
    const project = f.projects.add({ name: 'Replan fixture', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current(), id = '9'.repeat(64);
    const service = f.precisionAgent;
    const internal = service as unknown as { checkWorkIdentity: () => Promise<void> };
    internal.checkWorkIdentity = async () => {};
    const { TestingStore } = await import('../src/storage/testing-store.js');
    const store = new TestingStore(f.dataDir), now = new Date().toISOString();
    const oldResult = { task_id: 'last-task', repair_status: 'FAILED', execution_status: 'FAILED', summary: {} as never, attempt_ids: ['first-task', 'last-task'] };
    store.createPrecisionWork({ schema_version: 1, work_id: id, request_id: 'fixture', input_digest: 'fixture', control_identity: control,
      project_id: project.project_id, machine_id: 'machine', branch: 'main', source_commit: 'commit', configuration_digest: 'config', inventory_id: 'i', inventory_digest: 'digest',
      asset_ids: ['baseline'], asset_digests: { baseline: 'digest' }, baseline_asset_ids: ['baseline'], model: 'fixture', phase: 'STOPPED', stop_requested: true, stopped_from: 'RUNNING', message: 'paused',
      items: [{ mapping_id: 'm', function_name: 'kernel', phase: 'FAILED', message: 'bad plan', plan: { package_id: 'p', package_version: 'old', target_id: 't' },
        plan_generation_id: 'old-plan', code_generation_id: 'old-code', task_ids: { baseline: 'first-task' }, repair_ids: { baseline: 'repair' }, analysis: { baseline: 'COMPLETED' }, results: { baseline: oldResult } }],
      events: [], created_at: now, updated_at: now });
    const response = await fetch(`${f.url}/v1/control-identities/${control.database_id}/${control.data_root_id}/precision-agent/work/${id}/replan`, {
      method: 'POST', headers: { authorization: `Bearer ${f.token}`, 'content-type': 'application/json', 'x-corepilot-control-guard': '1' },
      body: JSON.stringify({ mapping_id: 'm', reason: 'The saved example conflicts with its actual inputs.' }) });
    assert.equal(response.status, 202, await response.clone().text());
    const revised = (await response.json() as { work: import('../src/contracts/precision-agent.js').PrecisionWork }).work;
    assert.equal(revised.phase, 'STOPPED'); assert.equal(revised.items[0].phase, 'PENDING');
    assert.equal(revised.items[0].plan, undefined); assert.equal(revised.items[0].replan_reason, 'The saved example conflicts with its actual inputs.');
    assert.deepEqual(revised.items[0].attempt_history?.[0].results.baseline, oldResult);
    assert.deepEqual(revised.items[0].attempt_history?.[0].repair_ids, { baseline: 'repair' });
    assert.deepEqual(revised.items[0].generation_history?.map(row => row.generation_id), ['old-plan', 'old-code']);
    await assert.rejects(service.replanWorkItem(id, 'm', 'again', control), /已失败接口/);
    const resumed = await service.retryWork(id, control);
    assert.equal(resumed.phase, 'RUNNING'); assert.equal(resumed.items[0].phase, 'PENDING');
  } finally { await f.close(); }
});

test('a paused plan can retain its cancelled generation while recording targeted feedback', async () => {
  const f = await startWebFixture();
  try {
    const project = f.projects.add({ name: 'Paused plan fixture', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current(), id = '8'.repeat(64), service = f.precisionAgent;
    (service as unknown as { checkWorkIdentity: () => Promise<void> }).checkWorkIdentity = async () => {};
    const runs = f.projects.validationAssets.generations;
    const generation = runs.start({ project_id: project.project_id, package_id: 'p', package_version: '1', target_id: 't',
      evaluator_digest: 'digest', scope: 'correctness', purpose: 'CORRECTNESS_PLAN', model: { endpoint: 'https://example.invalid', requested_model: 'fixture', request_count: 0 } },
    async control => { await new Promise<void>((_, reject) => control.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })); throw new Error('unreachable'); }, text => text);
    await new Promise(resolve => setTimeout(resolve, 0));
    runs.cancel(project.project_id, generation.generation_id);
    await assert.rejects(runs.wait(project.project_id, generation.generation_id));
    const { TestingStore } = await import('../src/storage/testing-store.js');
    const store = new TestingStore(f.dataDir), now = new Date().toISOString();
    const plan = { package_id: 'p', package_version: '1', target_id: 't' };
    store.createPrecisionWork({ schema_version: 1, work_id: id, request_id: 'fixture', input_digest: 'fixture', control_identity: control,
      project_id: project.project_id, machine_id: 'machine', branch: 'main', source_commit: 'commit', configuration_digest: 'config', inventory_id: 'i', inventory_digest: 'digest',
      asset_ids: ['baseline'], asset_digests: { baseline: 'digest' }, baseline_asset_ids: ['baseline'], model: 'fixture', phase: 'STOPPED', stop_requested: true,
      stopped_from: 'RUNNING', paused_generation_ids: [generation.generation_id], message: 'paused',
      items: [{ mapping_id: 'm', function_name: 'kernel', phase: 'PLAN', message: 'paused', plan, plan_generation_id: generation.generation_id,
        task_ids: {}, repair_ids: {}, analysis: {}, results: {} }], events: [], created_at: now, updated_at: now });
    const revised = await service.replanWorkItem(id, 'm', 'Check the saved input recipe.', control);
    assert.deepEqual(revised.items[0].plan, plan);
    assert.equal(revised.items[0].resume_plan_generation_id, generation.generation_id);
    assert.equal(revised.items[0].attempt_history?.[0].plan_generation_id, generation.generation_id);
    assert.equal(revised.items[0].replan_reason, 'Check the saved input recipe.');
    assert.equal(runs.get(project.project_id, generation.generation_id).status, 'CANCELLED');
    assert.equal((await service.retryWork(id, control)).phase, 'RUNNING');
  } finally { await f.close(); }
});

test('a paused code draft can return to its completed plan without losing either generation', async () => {
  const f = await startWebFixture();
  try {
    const project = f.projects.add({ name: 'Completed plan fixture', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current(), id = '7'.repeat(64), service = f.precisionAgent;
    (service as unknown as { checkWorkIdentity: () => Promise<void> }).checkWorkIdentity = async () => {};
    const runs = f.projects.validationAssets.generations;
    const base = { project_id: project.project_id, package_id: 'p', package_version: '1', target_id: 't', evaluator_digest: 'digest',
      scope: 'correctness' as const, model: { endpoint: 'https://example.invalid', requested_model: 'fixture', request_count: 0 } };
    const planGeneration = runs.start({ ...base, purpose: 'CORRECTNESS_PLAN' }, async () => ({ kind: 'CORRECTNESS_PLAN' } as never), text => text);
    await runs.wait(project.project_id, planGeneration.generation_id);
    const codeGeneration = runs.start({ ...base, purpose: 'TEST_CODE' }, async generationControl => {
      await new Promise<void>((_, reject) => generationControl.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
      throw new Error('unreachable');
    }, text => text);
    await new Promise(resolve => setTimeout(resolve, 0)); runs.cancel(project.project_id, codeGeneration.generation_id);
    await assert.rejects(runs.wait(project.project_id, codeGeneration.generation_id));
    const { TestingStore } = await import('../src/storage/testing-store.js');
    const store = new TestingStore(f.dataDir), now = new Date().toISOString(), plan = { package_id: 'p', package_version: '1', target_id: 't' };
    store.createPrecisionWork({ schema_version: 1, work_id: id, request_id: 'fixture', input_digest: 'fixture', control_identity: control,
      project_id: project.project_id, machine_id: 'machine', branch: 'main', source_commit: 'commit', configuration_digest: 'config', inventory_id: 'i', inventory_digest: 'digest',
      asset_ids: ['baseline'], asset_digests: { baseline: 'digest' }, baseline_asset_ids: ['baseline'], model: 'fixture', phase: 'STOPPED', stop_requested: true,
      stopped_from: 'RUNNING', paused_generation_ids: [codeGeneration.generation_id], message: 'paused',
      items: [{ mapping_id: 'm', function_name: 'kernel', phase: 'CODE', message: 'paused', plan, plan_generation_id: planGeneration.generation_id,
        code_generation_id: codeGeneration.generation_id, task_ids: {}, repair_ids: {}, analysis: {}, results: {} }], events: [], created_at: now, updated_at: now });
    const revised = await service.replanWorkItem(id, 'm', 'The seed differs from the requested input.', control);
    assert.deepEqual(revised.items[0].plan, plan);
    assert.equal(revised.items[0].resume_plan_generation_id, planGeneration.generation_id);
    assert.equal(revised.items[0].attempt_history?.[0].code_generation_id, codeGeneration.generation_id);
    assert.equal(runs.get(project.project_id, planGeneration.generation_id).status, 'SUCCEEDED');
    assert.equal(runs.get(project.project_id, codeGeneration.generation_id).status, 'CANCELLED');
  } finally { await f.close(); }
});

test('automatic repair accepts a test script exception but not numerical or missing-symbol failures', () => {
  const error = { code: 'COMMAND_FAILED', stage: 'CORRECTNESS', message: 'Traceback (most recent call last):\n  File "support/test-correctness.py", line 90\nIndexError: list assignment index out of range' };
  assert.equal(isRepairableHarnessFailure(error), true);
  assert.equal(isRepairableHarnessFailure({ ...error, message: error.message + '\nundefined symbol: cblas_cgemm3m' }), false);
  assert.equal(isRepairableHarnessFailure({ ...error, stage: 'BUILD' }), false);
  assert.equal(isRepairableHarnessFailure({ ...error, message: 'comparison returned FAIL: actual differs from reference' }), false);
  assert.equal(isRepairableHarnessFailure({ ...error, message: 'Traceback: support/test-correctness.py\nRuntimeError: logical element 1 (inc=-2) outside allocated buffer' }), true);
  assert.equal(isRepairableHarnessFailure({ ...error, message: 'Traceback: support/test-correctness.py\nRuntimeError: pass pointer (inc=-2) outside allocated buffer' }), true);
  assert.equal(isRepairableHarnessFailure({ ...error, message: 'Traceback: support/test-correctness.py\nRuntimeError: unknown input stream a-s1' }), true);
  assert.equal(isRepairableHarnessFailure({ ...error, message: 'Traceback: support/test-correctness.py\nFileNotFoundError: support/support/corepilot_test.py' }), true);
  assert.equal(isRepairableHarnessFailure({ ...error, message: 'Traceback: support/corepilot_test.py\nValueError: Unsupported scalar return type for captured comparison' }), true);
  assert.equal(isRepairableHarnessFailure({ ...error, message: 'Traceback: support/corepilot_test.py\nValueError: Capture names must be nonempty and buffers must be ctypes arrays' }), true);
  assert.equal(isRepairableHarnessFailure({ ...error, message: "Traceback: support/corepilot_test.py\nValueError: Capture buffer 'roi' must be a ctypes array; got Shape" }), true);
  assert.equal(isRepairableHarnessFailure({ ...error, message: 'Traceback: support/corepilot_test.py\nRuntimeError: Large diagnostics require a Runner with file-backed diagnostics support' }), true);
  assert.equal(isRepairableHarnessFailure({ ...error, message: 'Traceback: support/corepilot_test.py\nRuntimeError: Large precision records require a Runner with file-backed capture support' }), false);
  assert.equal(isRepairableHarnessFailure({ ...error, message: "Traceback: support/test-correctness.py\nTypeError: unhashable type: 'dict'" }), true);
  assert.equal(isRepairableHarnessFailure({ ...error, message: 'Traceback: support/test-correctness.py\nRuntimeError: numerical result differs' }), false);
  assert.equal(isRepairableHarnessFailure(null), false);
  const inputError = 'Traceback (most recent call last):\n  File "/test/support/test-correctness.py", line 42, in make_recipe\n    raise RuntimeError("No recipe matches the supplied case parameters")\nRuntimeError: No recipe matches the supplied case parameters';
  assert.equal(isRepairableHarnessFailure({ ...error, message: inputError }), true);
  assert.equal(isRepairableHarnessFailure({ ...error, message: inputError.replace('in make_recipe', 'in check_library_result') }), false);
});

test('a confirmed pre-submission network failure is retried with unchanged inputs and a new durable identity', async () => {
  const f = await startWebFixture();
  try {
    const project = f.projects.add({ name: 'Staging retry fixture', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current();
    const first = { task_id: 'testing:11111111-1111-8111-8111-111111111111', request_control_identity: control,
      input: { analysis_project_id: project.project_id, machine_id: 'machine', mode: 'correctness', plan: { package_id: 'p', package_version: '1', target_id: 't' }, candidate: { kind: 'binary', asset_id: 'candidate' }, baseline: { kind: 'binary', asset_id: 'baseline' } },
      execution: { status: 'FAILED', submission_attempted: false, cancel_requested: false, failure: { code: 'TESTING_PREPARATION_FAILED', stage: 'STAGING_TESTS', message: 'ssh: Connection timed out' } } };
    const second = { ...first, task_id: 'testing:22222222-2222-8222-8222-222222222222' };
    assert.equal(isRetryableStagingFailure(first as never), true);
    assert.equal(isRetryableStagingFailure({ ...first, execution: { ...first.execution, submission_attempted: true } } as never), false);
    assert.equal(isRetryableStagingFailure({ ...first, execution: { ...first.execution, status: 'UNKNOWN' } } as never), false);
    let calls = 0;
    const testing = { list: () => [first], get: async (id: string) => ({ task: id === first.task_id ? first : second, measurements: [], commands: [] }),
      requestStatus: () => ({ state: 'NOT_FOUND' }), start: async (input: unknown, options: { requestId: string }) => {
        assert.deepEqual(input, first.input); assert.match(options.requestId, /^precision-staging-retry:/); calls++; return second;
      } };
    const service = new PrecisionAgentService(f.dataDir, f.projects, testing as never);
    const internal = service as unknown as { preparationControl: () => typeof control; preparationConfiguration: () => string; advanceRepair: (id: string) => Promise<void> };
    internal.preparationControl = () => control; internal.preparationConfiguration = () => 'configuration';
    const repair = service.startRepair(first.task_id, project.project_id, { inventory_id: 'i', mapping_id: 'm', asset_ids: ['candidate', 'baseline'], baseline_asset_ids: ['baseline'], candidate_asset_id: 'candidate' }, control);
    await internal.advanceRepair(repair.repair_id);
    assert.equal(service.getRepair(repair.repair_id, control).phase, 'SUBMITTING');
    await internal.advanceRepair(repair.repair_id);
    assert.equal(calls, 1);
    assert.deepEqual(service.getRepair(repair.repair_id, control).task_ids, [first.task_id, second.task_id]);
    await internal.advanceRepair(repair.repair_id);
    assert.equal(service.getRepair(repair.repair_id, control).phase, 'FAILED');
    assert.equal(calls, 1, 'the same connection failure must not loop automatically');
  } finally { await f.close(); }
});

test('a batch resumes an earlier staging failure without rerunning completed numerical failures', async () => {
  const f = await startWebFixture();
  try {
    const project = f.projects.add({ name: 'Batch staging recovery', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current(), workId = '7'.repeat(64), baseline = 'b'.repeat(36);
    const first = { task_id: 'testing:11111111-1111-8111-8111-111111111111', request_control_identity: control,
      input: { analysis_project_id: project.project_id, machine_id: 'machine', mode: 'correctness', plan: { package_id: 'p', package_version: '1', target_id: 't' }, candidate: { kind: 'binary', asset_id: 'candidate' }, baseline: { kind: 'binary', asset_id: baseline } },
      execution: { status: 'FAILED', submission_attempted: false, cancel_requested: false, failure: { code: 'TESTING_PREPARATION_FAILED', stage: 'STAGING_TESTS', message: 'ssh: Connection timed out' } } };
    const next = { ...first, task_id: 'testing:22222222-2222-8222-8222-222222222222', execution: { ...first.execution, status: 'SUCCEEDED', submission_attempted: true, failure: null } };
    let submitted = 0;
    const testing = { list: () => [first], get: async (id: string) => ({ task: id === first.task_id ? first : next, measurements: [], commands: [] }),
      requestStatus: () => ({ state: 'NOT_FOUND' }), start: async (input: unknown) => { assert.deepEqual(input, first.input); submitted++; return next; },
      assets: { get: () => ({ name: 'baseline' }) } };
    const service = new PrecisionAgentService(f.dataDir, f.projects, testing as never);
    const internal = service as unknown as { preparationControl: () => typeof control; preparationConfiguration: () => string; advanceRepair: (id: string) => Promise<void>; advanceWorkItems: (work: unknown) => Promise<void> };
    internal.preparationControl = () => control; internal.preparationConfiguration = () => 'configuration';
    const repair = service.startRepair(first.task_id, project.project_id, { inventory_id: 'i', mapping_id: 'm', asset_ids: ['candidate', baseline], baseline_asset_ids: [baseline], candidate_asset_id: 'candidate' }, control);
    const { TestingStore } = await import('../src/storage/testing-store.js');
    const store = new TestingStore(f.dataDir), now = new Date().toISOString();
    store.updatePrecisionRepair(repair.repair_id, current => { current.phase = 'FAILED'; return true; });
    store.createPrecisionWork({ schema_version: 1, work_id: workId, request_id: 'fixture', input_digest: 'fixture', control_identity: control,
      project_id: project.project_id, machine_id: 'machine', branch: 'main', source_commit: 'commit', configuration_digest: 'config', inventory_id: 'i', inventory_digest: 'digest',
      asset_ids: [baseline], asset_digests: { [baseline]: 'digest' }, baseline_asset_ids: [baseline], model: 'fixture-model', phase: 'RUNNING', message: 'started',
      items: [{ mapping_id: 'm', function_name: 'fixture', phase: 'FAILED', message: 'failed', task_ids: { [baseline]: first.task_id }, repair_ids: { [baseline]: repair.repair_id }, analysis: { [baseline]: 'COMPLETED' }, results: { [baseline]: { task_id: first.task_id, repair_status: 'FAILED', execution_status: 'FAILED', summary: {} as never, analysis: null } } },
        { mapping_id: 'next', function_name: 'next', phase: 'PENDING', message: 'waiting', task_ids: {}, repair_ids: {}, analysis: {}, results: {} }], events: [], created_at: now, updated_at: now });
    await internal.advanceWorkItems(store.precisionWork(workId));
    const resumed = store.precisionWork(workId);
    assert.equal(resumed.items[0].phase, 'RUNNING'); assert.deepEqual(resumed.items[0].results, {});
    assert.equal(resumed.items[1].phase, 'PENDING'); assert.equal(service.getRepair(repair.repair_id, control).phase, 'WAITING');
    await internal.advanceRepair(repair.repair_id);
    await internal.advanceRepair(repair.repair_id);
    assert.equal(submitted, 1); assert.deepEqual(service.getRepair(repair.repair_id, control).task_ids, [first.task_id, next.task_id]);
  } finally { await f.close(); }
});

for (const role of ['CANDIDATE', 'BASELINE'] as const) test(`SIGILL on cgemv ${role} stops same-interface retries and lets cgbmv run on both libraries`, async () => {
  const f = await startWebFixture();
  try {
    f.precisionAgent.stopBackground();
    const project = f.projects.add({ name: 'Library signal fixture', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current(), workId = 'e'.repeat(64);
    const plan = { package_id: 'pkg', package_version: '1', target_id: 'kernel' };
    const input = { machine_id: 'machine', mode: 'correctness', analysis_project_id: project.project_id, plan,
      candidate: { kind: 'binary', asset_id: 'candidate' }, baseline: { kind: 'binary', asset_id: 'bad' }, case_ids: ['smoke'] };
    const first = { task_id: 'original', request_control_identity: control, input,
      execution: { status: 'FAILED', failure: { code: 'COMMAND_FAILED', stage: 'CORRECTNESS', message: 'test-correctness.py: IndexError' } } };
    const signal = { role, machine_id: 'machine', signal: 'SIGILL', confidence: 'SUSPECTED', evidence: 'SHELL_EXIT_132', library_name: role,
      artifact_sha256: 'd'.repeat(64), asset_id: role === 'CANDIDATE' ? 'candidate' : 'bad', api: 'cgemv', case_id: 'smoke', command_execution_id: 'crash' };
    const summary = { library_signals: [signal], correctness: { status: role === 'CANDIDATE' ? 'SUSPECTED_SIGILL' : 'PASSED' }, baseline_correctness: { status: role === 'BASELINE' ? 'SUSPECTED_SIGILL' : 'PASSED' } };
    const requests: string[] = [], closed: string[] = [];
    const submissions = new Map<string, typeof input>();
    const testing = { list: () => [first], get: async (id: string) => id === first.task_id ? { task: first, measurements: [], summary }
        : { task: { task_id: id, input: submissions.get(id), execution: { status: 'SUCCEEDED' } }, summary: { correctness: { status: 'PASSED' }, baseline_correctness: { status: 'PASSED' } } },
      closeRequest: (id: string) => { closed.push(id); return { state: 'CLOSED' }; },
      start: async (next: typeof input & { api_selection: { candidate: string } }) => {
        requests.push(`${next.api_selection.candidate}/${next.baseline.asset_id}`);
        const id = `healthy-${requests.length}`; submissions.set(id, next); return { task_id: id };
      },
      analyze: async (id: string) => { assert.ok(submissions.has(id)); return { interpretation: 'fixture' }; },
      assets: { get: (id: string) => ({ name: id }) } };
    const service = new PrecisionAgentService(f.dataDir, f.projects, testing as never);
    const internal = service as unknown as { preparationControl: () => typeof control; preparationConfiguration: () => string;
      checkWorkIdentity: () => Promise<void>; workSnapshot: () => unknown; advanceRepair: (id: string) => Promise<void>; advanceWorkItems: (work: unknown) => Promise<void> };
    internal.preparationControl = () => control; internal.preparationConfiguration = () => 'config';
    internal.checkWorkIdentity = async () => {};
    internal.workSnapshot = () => ({ mappings: ['cgemv', 'cgbmv'].map(name => ({ mapping_id: name, members: ['candidate', 'good', 'bad'].map(asset_id => ({ asset_id, function_name: name })) })) });
    const repair = service.startRepair(first.task_id, project.project_id, { inventory_id: 'inv', mapping_id: 'cgemv',
      asset_ids: ['candidate', 'bad'], candidate_asset_id: 'candidate', baseline_asset_ids: ['bad'] }, control, 'smoke');
    const { TestingStore } = await import('../src/storage/testing-store.js');
    const store = new TestingStore(f.dataDir);
    await internal.advanceRepair(repair.repair_id);
    assert.equal(service.getRepair(repair.repair_id, control).phase, 'FAILED');
    assert.equal(service.getRepair(repair.repair_id, control).pending_full_validation, undefined);
    await assert.rejects(service.resumeRepair(repair.repair_id, control), /SIGILL/);
    // A previous Control may have checkpointed a full regression before the signal was recognized.
    store.updatePrecisionRepair(repair.repair_id, r => { r.phase = 'SUBMITTING'; r.next_request_id = 'old-regression'; r.next_input = first.input as never; return true; });
    await internal.advanceRepair(repair.repair_id);
    assert.deepEqual(closed, ['old-regression']);
    assert.deepEqual(service.getRepair(repair.repair_id, control).task_ids, [first.task_id]);
    const originalResult = { task_id: first.task_id, repair_status: 'FAILED', execution_status: 'FAILED', summary: summary as never };
    store.createPrecisionWork({ schema_version: 1, work_id: workId, request_id: 'fixture', input_digest: 'fixture', control_identity: control,
      project_id: project.project_id, machine_id: 'machine', branch: 'main', source_commit: null, configuration_digest: 'config',
      inventory_id: 'inv', inventory_digest: 'digest', baseline_asset_ids: ['bad', 'good'], candidate_asset_id: 'candidate',
      asset_ids: ['candidate', 'bad', 'good'], asset_digests: {}, groups: [{ title: 'fixture', rationale: '', mapping_ids: ['cgemv', 'cgbmv'] }], model: 'fixture', phase: 'RUNNING', message: '',
      items: [{ mapping_id: 'cgemv', function_name: 'cgemv', phase: 'SUBMITTING', plan, evaluator_digest: 'rules', package_digest: 'pkg', preflight_case_id: 'smoke', message: '', task_ids: { bad: first.task_id },
          repair_ids: { bad: repair.repair_id }, analysis: {}, results: { bad: originalResult } },
        { mapping_id: 'cgbmv', function_name: 'cgbmv', phase: 'SUBMITTING', plan, evaluator_digest: 'rules', package_digest: 'pkg',
          preflight_case_id: 'smoke', message: '', task_ids: {}, repair_ids: {}, analysis: {}, results: {} }],
      events: [], created_at: '', updated_at: '' });
    const startRepair = service.startRepair.bind(service);
    service.startRepair = (...args) => submissions.has(args[0]) ? { repair_id: args[0] } as never : startRepair(...args);
    const getRepair = service.getRepair.bind(service);
    service.getRepair = (id, identity) => submissions.has(id) ? { phase: 'SUCCEEDED', task_ids: [id] } as never : getRepair(id, identity);
    for (let i = 0; i < 40 && store.precisionWork(workId).phase === 'RUNNING'; i++) await internal.advanceWorkItems(store.precisionWork(workId));
    const work = store.precisionWork(workId);
    assert.equal(work.phase, 'REPORTING');
    assert.deepEqual(requests, [...(role === 'BASELINE' ? ['cgemv/good'] : []), 'cgbmv/bad', 'cgbmv/good']);
    assert.deepEqual(work.items[0].results.bad, originalResult);
    if (role === 'CANDIDATE') assert.deepEqual(work.items[0].skipped_comparisons?.good, { task_id: first.task_id, signal });
    else assert.equal(work.items[0].analysis.good, 'COMPLETED');
    assert.equal(work.items[1].skipped_comparisons, undefined);
    assert.equal(work.items[1].phase, 'COMPLETED');
    assert.equal(work.items[1].analysis.bad, 'COMPLETED');
    assert.equal(work.items[1].analysis.good, 'COMPLETED');
    store.updatePrecisionWork(workId, w => { w.phase = 'PARTIAL'; return true; });
    const resumed = await service.retryWork(workId, control);
    assert.equal(resumed.phase, 'REPORTING');
    assert.deepEqual(resumed.items, work.items);
    assert.deepEqual(requests, [...(role === 'BASELINE' ? ['cgemv/good'] : []), 'cgbmv/bad', 'cgbmv/good']);
  } finally { await f.close(); }
});

test('protocol diagnosis uses only the specific failed command and preserves non-finite output', () => {
  const output = 'COREPILOT_MEASUREMENT {"diagnostics":{"actual": Infinity}}';
  const details = { task: { execution: { failure: { code: 'FORMAL_CONTRACT_VIOLATION', stage: 'CORRECTNESS', message: 'measurement output contains invalid JSON' } } },
    status: { failure: { command_execution_id: 'failed-command' } }, commands: [{ command_execution_id: 'failed-command', step: 'CORRECTNESS', stdout: output }] };
  assert.equal(nonFiniteProtocolOutput(details as never), output);
  assert.equal(nonFiniteProtocolOutput({ ...details, status: { failure: { command_execution_id: 'other' } } } as never), null);
  assert.equal(nonFiniteProtocolOutput({ ...details, commands: [{ ...details.commands[0], stdout: 'COREPILOT_MEASUREMENT {"value":"FAIL"}' }] } as never), null);
});

test('repeated failure requires the same test revision, scope and diagnostic evidence', () => {
  const failure = { code: 'CANDIDATE_CORRECTNESS_FAILED', stage: 'CORRECTNESS', message: 'case reported FAIL' };
  const row = { kind: 'CORRECTNESS_CASE', validity: 'VALID', value: 'FAIL', subject_id: 'a', role: 'CANDIDATE', domain_payload: { parameters: {}, diagnostics: { actual: 2 } } };
  const result = { task: { execution: { failure }, plan: { evaluator: { digest: 'v1' } }, input: { case_ids: ['a'] } }, measurements: [row], commands: [] };
  assert.equal(isRepeatedRepairFailure(result as never, result as never), true);
  assert.equal(isRepeatedRepairFailure(result as never, { ...result, task: { ...result.task, plan: { evaluator: { digest: 'v2' } } } } as never), false);
  assert.equal(isRepeatedRepairFailure(result as never, { ...result, task: { ...result.task, input: {} } } as never), false);
  assert.equal(isRepeatedRepairFailure(result as never, { ...result, measurements: [{ ...row, domain_payload: { parameters: {}, diagnostics: { actual: 3 } } }] } as never), false);
});

test('a targeted rerun with unchanged numeric evidence stops automatic repair across code revisions', () => {
  const caseId = 'same-case';
  const failure = { code: 'CANDIDATE_CORRECTNESS_FAILED', stage: 'CORRECTNESS', message: 'case reported FAIL' };
  const revision = (digest: string) => ({
    task: { execution: { failure }, machine: { runner_store_instance_id: 'store' }, input: { case_ids: [caseId] },
      plan: { evaluator: { digest }, correctness: { tolerance: { absolute: 0, relative: 0 } } },
      subjects: { candidate: { artifact_sha256: 'candidate', dependencies: [] }, baseline: { artifact_sha256: 'baseline', dependencies: [] } } },
    summary: { cross_library_correctness: { cases: [{ case_id: caseId, identical_input: true, bitwise_equal: false }] } },
    measurements: ['CANDIDATE', 'BASELINE'].map(role => ({ role, subject_id: caseId, kind: 'CORRECTNESS_CASE', validity: 'VALID', value: 'FAIL',
      domain_payload: { precision_call: { input_buffers: ['input'], output_buffers: [role] }, diagnostics: { expected: 1 } } })),
  });
  const before = revision('v1'), after = revision('v2');
  assert.equal(hasUnchangedNumericalFailure(before as never, after as never), true);
  after.measurements[0].domain_payload.diagnostics.expected = 2;
  assert.equal(hasUnchangedNumericalFailure(before as never, after as never), false);
  after.measurements[0].domain_payload.diagnostics.expected = 1;
  after.measurements[0].domain_payload.precision_call.input_buffers = ['different input'];
  assert.equal(hasUnchangedNumericalFailure(before as never, after as never), false);
  after.measurements[0].domain_payload.precision_call.input_buffers = ['input'];
  after.summary.cross_library_correctness.cases[0].identical_input = false;
  assert.equal(hasUnchangedNumericalFailure(before as never, after as never), false);
});

test('targeted repair identifies a crashed case from the actual failed Runner command', () => {
  const details = { task: { plan: { cases: [{ case_id: 'first' }, { case_id: 'broken' }] } },
    status: { failure: { command_execution_id: 'failed' } }, measurements: [],
    commands: [{ command_execution_id: 'failed', step: 'CORRECTNESS', exit_code: 1, args: ['run-correctness.sh', 'broken', 'library.so'] }] };
  assert.deepEqual(failedCorrectnessCaseIds(details as never), ['broken']);
  assert.deepEqual(failedCorrectnessCaseIds({ ...details, commands: [{ ...details.commands[0], args: ['run-correctness.sh', 'unknown'] }] } as never), []);
  assert.deepEqual(failedCorrectnessCaseIds({ ...details, commands: [{ ...details.commands[0], exit_code: 0 }] } as never), []);
  assert.deepEqual(failedCorrectnessCaseIds({ ...details, measurements: [{ kind: 'CORRECTNESS_CASE', validity: 'VALID', value: 'FAIL', subject_id: 'first' }] } as never), ['first', 'broken']);
});

test('numerical failure can resume only as evidence-constrained diagnosis, retaining its original task', async () => {
  const f = await startWebFixture();
  try {
    const project = f.projects.add({ name: 'Numerical diagnosis fixture', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current();
    const task = { task_id: 'testing:11111111-1111-8111-8111-111111111111', request_control_identity: control,
      input: { analysis_project_id: project.project_id, machine_id: 'machine', mode: 'correctness', plan: { package_id: 'p', package_version: '1', target_id: 't' }, candidate: { kind: 'binary', asset_id: 'candidate' }, baseline: { kind: 'binary', asset_id: 'baseline' } },
      plan: { evaluator: { digest: 'old' } }, execution: { status: 'FAILED', failure: { code: 'CANDIDATE_CORRECTNESS_FAILED', stage: 'CORRECTNESS', message: 'case reported FAIL' } } };
    const row = { kind: 'CORRECTNESS_CASE', validity: 'VALID', value: 'FAIL', subject_id: 'case', role: 'CANDIDATE', domain_payload: { diagnostics: { actual: 2 } } };
    const testing = { list: () => [task], get: async () => ({ task, measurements: [row] }) };
    const assets = f.projects.validationAssets as unknown as { get: (...args: unknown[]) => unknown; startGeneration: (...args: unknown[]) => Promise<unknown>; generations: { get: (...args: unknown[]) => unknown } };
    assets.get = () => ({ evaluator_digest: 'old' });
    assets.generations.get = () => ({ status: 'NEEDS_INPUT', blockers: ['Inspect specific source evidence'] });
    let calls = 0;
    assets.startGeneration = async (...args) => { calls++; assert.equal(args[14], true); assert.equal(args[18], 'previous'); assert.match(String(args[7]), /数值失败/); assert.match(String(args[7]), /Inspect specific source evidence/); return { generation_id: 'generation' }; };
    const service = new PrecisionAgentService(f.dataDir, f.projects, testing as never);
    const internal = service as unknown as { preparationControl: () => typeof control; preparationConfiguration: () => string; advanceRepair: (id: string) => Promise<void> };
    internal.preparationControl = () => control; internal.preparationConfiguration = () => 'configuration';
    const repair = service.startRepair(task.task_id, project.project_id, { inventory_id: 'i', mapping_id: 'm', asset_ids: ['candidate', 'baseline'], baseline_asset_ids: ['baseline'], candidate_asset_id: 'candidate' }, control);
    const { TestingStore } = await import('../src/storage/testing-store.js');
    new TestingStore(f.dataDir).updatePrecisionRepair(repair.repair_id, current => { current.phase = 'FAILED'; current.generation_id = 'previous'; current.generation_history = [{ generation_id: 'previous', task_id: task.task_id }]; return true; });
    await service.resumeRepair(repair.repair_id, control);
    await internal.advanceRepair(repair.repair_id);
    assert.equal(calls, 1);
    assert.equal(service.getRepair(repair.repair_id, control).phase, 'GENERATING');
    assert.deepEqual(service.getRepair(repair.repair_id, control).generation_history?.map(item => item.generation_id), ['previous', 'generation']);
    assert.deepEqual(service.getRepair(repair.repair_id, control).task_ids, [task.task_id]);
  } finally { await f.close(); }
});

test('harness repair preserves conditions and uses one stable request for the next execution', async () => {
  const f = await startWebFixture();
  try {
    const project = f.projects.add({ name: 'Repair fixture', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current();
    const plan = { package_id: 'p', package_version: '1', target_id: 't' };
    const failure = { code: 'COMMAND_FAILED', stage: 'CORRECTNESS', message: 'Traceback (most recent call last): support/test-correctness.py\nIndexError: out of range' };
    const original = { task_id: 'testing:11111111-1111-8111-8111-111111111111', request_control_identity: control,
      input: { analysis_project_id: project.project_id, machine_id: 'machine', mode: 'correctness', plan, candidate: { kind: 'binary', asset_id: 'candidate' }, baseline: { kind: 'binary', asset_id: 'baseline' } },
      plan: { evaluator: { digest: 'old' } }, execution: { status: 'FAILED', failure } };
    const next = { ...original, task_id: 'testing:22222222-2222-8222-8222-222222222222', execution: { status: 'SUCCEEDED', failure: null } };
    let created = false, calls = 0;
    const testing = { list: () => [original], get: async (id: string) => ({ task: id === original.task_id ? original : next }),
      requestStatus: () => created ? { state: 'CREATED', task_id: next.task_id } : { state: 'NOT_FOUND' },
      start: async (_input: unknown, options: { requestId: string }) => { assert.match(options.requestId, /^precision-repair:/); calls++; created = true; return next; },
      plan: () => ({ package_digest: 'new-package' }) };
    const draft = { evaluator_digest: 'old', cases: [{ case_id: 'fixed' }], workloads: [], test_plan: { seed: 7 }, oracle_description: 'fixed oracle', tolerance_rule: 'fixed tolerance', tolerance_absolute: 0, tolerance_relative: 0 };
    const assets = f.projects.validationAssets as unknown as { get: (...args: unknown[]) => unknown; startGeneration: (...args: unknown[]) => Promise<unknown>; save: (...args: unknown[]) => unknown; generations: { get: (...args: unknown[]) => unknown } };
    assets.get = () => draft;
    assets.startGeneration = async (...args) => { assert.match(String(args[7]), /IndexError/); return { generation_id: 'generation' }; };
    assets.generations.get = () => ({ generation_id: 'generation', evaluator_digest: 'old', status: 'SUCCEEDED', result: { cases: [], oracle_description: 'unsafe change', tolerance_absolute: 100, correctness_script: 'fixed test' } });
    assets.save = (...args) => { const edit = args[4] as typeof draft; assert.equal(edit.oracle_description, draft.oracle_description); assert.equal(edit.tolerance_absolute, 0); assert.deepEqual(edit.cases, draft.cases); return { evaluator_digest: 'new' }; };
    const service = new PrecisionAgentService(f.dataDir, f.projects, testing as never);
    const internal = service as unknown as { preparationControl: () => typeof control; preparationConfiguration: () => string; advanceRepair: (id: string) => Promise<void> };
    internal.preparationControl = () => control; internal.preparationConfiguration = () => 'configuration';
    const record = service.startRepair(original.task_id, project.project_id, { inventory_id: 'inventory', mapping_id: 'mapping', asset_ids: ['candidate', 'baseline'], baseline_asset_ids: ['baseline'], candidate_asset_id: 'candidate' }, control);
    await internal.advanceRepair(record.repair_id);
    assert.equal(service.getRepair(record.repair_id, control).phase, 'GENERATING');
    await internal.advanceRepair(record.repair_id);
    assert.equal(service.getRepair(record.repair_id, control).phase, 'SUBMITTING');
    await internal.advanceRepair(record.repair_id);
    assert.equal(calls, 1);
    assert.deepEqual(service.getRepair(record.repair_id, control).task_ids, [original.task_id, next.task_id]);
    await internal.advanceRepair(record.repair_id);
    assert.equal(service.getRepair(record.repair_id, control).phase, 'SUCCEEDED');
    assert.equal(calls, 1);
  } finally { await f.close(); }
});

test('unknown Runner execution is only resubmitted after an audited stop receipt', async () => {
  const f = await startWebFixture();
  try {
    const project = f.projects.add({ name: 'Unknown repair fixture', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current();
    const task = { task_id: 'testing:11111111-1111-8111-8111-111111111111', request_control_identity: control,
      input: { analysis_project_id: project.project_id, machine_id: 'machine', mode: 'correctness', plan: { package_id: 'p', package_version: '1', target_id: 't' }, candidate: { kind: 'binary', asset_id: 'candidate' }, baseline: { kind: 'binary', asset_id: 'baseline' } },
      execution: { status: 'UNKNOWN', failure: { code: 'COMMAND_TIMED_OUT', stage: 'EVALUATOR_SETUP', message: 'timeout' } } };
    let confirmed = false, count = 0;
    const testing = { list: () => [task], get: async () => ({ task, status: { queue: confirmed ? { released_at: 'now', stop_confirmation: { reviewer: 'maintainer', reason: 'stopped', confirmed_at: 'now' } } : { released_at: null } } }),
      requestStatus: () => ({ state: 'NOT_FOUND' }), start: async (input: unknown, options: { requestId: string }) => { assert.deepEqual(input, task.input); assert.match(options.requestId, /^precision-resume:/); count++; return { task_id: 'testing:22222222-2222-8222-8222-222222222222' }; } };
    const service = new PrecisionAgentService(f.dataDir, f.projects, testing as never);
    const internal = service as unknown as { preparationControl: () => typeof control; preparationConfiguration: () => string; advanceRepair: (id: string) => Promise<void> };
    internal.preparationControl = () => control; internal.preparationConfiguration = () => 'configuration';
    const repair = service.startRepair(task.task_id, project.project_id, { inventory_id: 'i', mapping_id: 'm', asset_ids: ['candidate', 'baseline'], baseline_asset_ids: ['baseline'], candidate_asset_id: 'candidate' }, control);
    await internal.advanceRepair(repair.repair_id);
    assert.equal(service.getRepair(repair.repair_id, control).phase, 'WAITING'); assert.equal(count, 0);
    confirmed = true;
    await internal.advanceRepair(repair.repair_id);
    assert.equal(service.getRepair(repair.repair_id, control).phase, 'SUBMITTING'); assert.equal(count, 0);
    await internal.advanceRepair(repair.repair_id);
    assert.equal(service.getRepair(repair.repair_id, control).phase, 'WAITING'); assert.equal(count, 1);
  } finally { await f.close(); }
});

test('confirmed correctness timeout changes the next limit and preserves the original evidence', async () => {
  const f = await startWebFixture();
  try {
    const project = f.projects.add({ name: 'Timeout recovery fixture', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current();
    const task = { task_id: 'testing:11111111-1111-8111-8111-111111111111', request_control_identity: control,
      input: { analysis_project_id: project.project_id, machine_id: 'machine', mode: 'correctness', plan: { package_id: 'p', package_version: '1', target_id: 't' }, candidate: { kind: 'binary', asset_id: 'candidate' }, baseline: { kind: 'binary', asset_id: 'baseline' } },
      plan: { evaluator: { digest: 'same' } }, execution: { status: 'UNKNOWN', failure: { code: 'COMMAND_TIMED_OUT', stage: 'CORRECTNESS', message: 'timeout' } } };
    let confirmed = false, submitted: Record<string, unknown> | undefined;
    const testing = { list: () => [task], get: async () => ({ task, commands: [{ step: 'CORRECTNESS', timed_out: true, timeout_ms: 120000 }],
      status: { queue: confirmed ? { released_at: 'now', stop_confirmation: { reviewer: 'fixture', reason: 'stopped', confirmed_at: 'now' } } : { released_at: null } } }),
      requestStatus: () => ({ state: 'NOT_FOUND' }), start: async (input: Record<string, unknown>) => { submitted = input; return { task_id: 'testing:22222222-2222-8222-8222-222222222222' }; } };
    const service = new PrecisionAgentService(f.dataDir, f.projects, testing as never);
    const internal = service as unknown as { preparationControl: () => typeof control; preparationConfiguration: () => string; advanceRepair: (id: string) => Promise<void> };
    internal.preparationControl = () => control; internal.preparationConfiguration = () => 'configuration';
    const repair = service.startRepair(task.task_id, project.project_id, { inventory_id: 'i', mapping_id: 'm', asset_ids: ['candidate', 'baseline'], baseline_asset_ids: ['baseline'], candidate_asset_id: 'candidate' }, control);
    await internal.advanceRepair(repair.repair_id); assert.equal(submitted, undefined);
    confirmed = true;
    await internal.advanceRepair(repair.repair_id);
    assert.equal(service.getRepair(repair.repair_id, control).phase, 'SUBMITTING');
    await internal.advanceRepair(repair.repair_id);
    assert.equal(submitted?.correctness_timeout_ms, 480000);
    assert.deepEqual({ ...submitted, correctness_timeout_ms: undefined }, { ...task.input, correctness_timeout_ms: undefined });
    assert.equal(task.execution.failure.code, 'COMMAND_TIMED_OUT');
  } finally { await f.close(); }
});

test('resuming a paused replacement still uses the prior confirmed timeout evidence', async () => {
  const f = await startWebFixture();
  try {
    const project = f.projects.add({ name: 'Paused timeout fixture', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current();
    const input = { analysis_project_id: project.project_id, machine_id: 'machine', mode: 'correctness',
      plan: { package_id: 'p', package_version: '1', target_id: 't' }, candidate: { kind: 'binary', asset_id: 'candidate' }, baseline: { kind: 'binary', asset_id: 'baseline' } };
    const base = { request_control_identity: control, input, plan: { evaluator: { digest: 'same' } } };
    const original = { ...base, task_id: 'testing:11111111-1111-8111-8111-111111111111',
      execution: { status: 'UNKNOWN', failure: { code: 'COMMAND_TIMED_OUT', stage: 'CORRECTNESS', message: 'timeout' } } };
    const stopped = { ...base, task_id: 'testing:22222222-2222-8222-8222-222222222222',
      execution: { status: 'UNKNOWN', failure: { code: 'STATE_UNKNOWN', stage: 'EVALUATOR_SETUP', message: 'cancelled' } } };
    const queue = { released_at: 'now', stop_confirmation: { reviewer: 'fixture', reason: 'stopped', confirmed_at: 'now' } };
    let submitted: Record<string, unknown> | undefined;
    const testing = { list: () => [original], get: async (id: string) => id === original.task_id
      ? { task: original, status: { queue }, commands: [{ step: 'CORRECTNESS', timed_out: true, timeout_ms: 120000 }] }
      : { task: stopped, status: { queue }, commands: [] }, requestStatus: () => ({ state: 'NOT_FOUND' }),
      start: async (value: Record<string, unknown>) => { submitted = value; return { task_id: 'testing:33333333-3333-8333-8333-333333333333' }; } };
    const service = new PrecisionAgentService(f.dataDir, f.projects, testing as never);
    const internal = service as unknown as { preparationControl: () => typeof control; preparationConfiguration: () => string; advanceRepair: (id: string) => Promise<void> };
    internal.preparationControl = () => control; internal.preparationConfiguration = () => 'configuration';
    const repair = service.startRepair(original.task_id, project.project_id, { inventory_id: 'i', mapping_id: 'm', asset_ids: ['candidate', 'baseline'], baseline_asset_ids: ['baseline'], candidate_asset_id: 'candidate' }, control);
    const { TestingStore } = await import('../src/storage/testing-store.js');
    new TestingStore(f.dataDir).updatePrecisionRepair(repair.repair_id, current => { current.task_ids.push(stopped.task_id); return true; });
    await internal.advanceRepair(repair.repair_id); await internal.advanceRepair(repair.repair_id);
    assert.equal(submitted?.correctness_timeout_ms, 480000);
  } finally { await f.close(); }
});

test('a previously extended correctness timeout is not blindly retried again', async () => {
  const f = await startWebFixture();
  try {
    const project = f.projects.add({ name: 'Repeated timeout fixture', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current();
    const task = { task_id: 'testing:11111111-1111-8111-8111-111111111111', request_control_identity: control,
      input: { analysis_project_id: project.project_id, machine_id: 'machine', mode: 'correctness', correctness_timeout_ms: 480000,
        plan: { package_id: 'p', package_version: '1', target_id: 't' }, candidate: { kind: 'binary', asset_id: 'candidate' }, baseline: { kind: 'binary', asset_id: 'baseline' } },
      plan: { evaluator: { digest: 'same' } }, execution: { status: 'UNKNOWN', failure: { code: 'COMMAND_TIMED_OUT', stage: 'CORRECTNESS', message: 'timeout' } } };
    let submissions = 0;
    const testing = { list: () => [task], get: async () => ({ task, commands: [{ step: 'CORRECTNESS', timed_out: true, timeout_ms: 480000 }],
      status: { queue: { released_at: 'now', stop_confirmation: { reviewer: 'fixture', reason: 'stopped', confirmed_at: 'now' } } } }),
      requestStatus: () => ({ state: 'NOT_FOUND' }), start: async () => { submissions++; return { task_id: 'unused' }; } };
    const service = new PrecisionAgentService(f.dataDir, f.projects, testing as never);
    const internal = service as unknown as { preparationControl: () => typeof control; preparationConfiguration: () => string; advanceRepair: (id: string) => Promise<void> };
    internal.preparationControl = () => control; internal.preparationConfiguration = () => 'configuration';
    const repair = service.startRepair(task.task_id, project.project_id, { inventory_id: 'i', mapping_id: 'm', asset_ids: ['candidate', 'baseline'], baseline_asset_ids: ['baseline'], candidate_asset_id: 'candidate' }, control);
    await internal.advanceRepair(repair.repair_id);
    assert.equal(service.getRepair(repair.repair_id, control).phase, 'FAILED'); assert.equal(submissions, 0);
  } finally { await f.close(); }
});

test('pausing an owned comparison cancels its active Runner and resumes the original input once', async () => {
  const f = await startWebFixture();
  try {
    f.precisionAgent.stopBackground();
    const project = f.projects.add({ name: 'Paused comparison fixture', repository_root: f.repo, config_path: f.configPath });
    const workId = 'a'.repeat(64), control = f.controlIdentity.current(), now = new Date().toISOString();
    const task = { task_id: 'testing:11111111-1111-8111-8111-111111111111', request_control_identity: control,
      input: { analysis_project_id: project.project_id, machine_id: 'machine', mode: 'correctness', case_ids: ['small'],
        candidate: { kind: 'binary', asset_id: 'candidate' }, baseline: { kind: 'binary', asset_id: 'baseline' } },
      execution: { status: 'RUNNING', cancel_requested: false, failure: null } };
    const replacement = 'testing:22222222-2222-8222-8222-222222222222';
    const requests: string[] = [], cancellations: string[] = [];
    const testing = { list: () => [task], localTask: () => task, get: async () => ({ task, commands: [], measurements: [] }),
      cancel: async (taskId: string) => { cancellations.push(taskId); task.execution.cancel_requested = true; },
      requestStatus: () => requests.length ? { state: 'CREATED', task_id: replacement } : { state: 'NOT_FOUND' },
      start: async (input: unknown, options: { requestId: string }) => {
        assert.deepEqual(input, task.input); requests.push(options.requestId); return { task_id: replacement };
      } };
    const service = new PrecisionAgentService(f.dataDir, f.projects, testing as never);
    const worker = service as unknown as { preparationControl: () => typeof control; preparationConfiguration: () => string;
      checkWorkIdentity: () => Promise<void>; advanceRepair: (id: string) => Promise<void> };
    worker.preparationControl = () => control; worker.preparationConfiguration = () => 'config'; worker.checkWorkIdentity = async () => {};
    const selection = { inventory_id: 'i', mapping_id: 'm', asset_ids: ['candidate', 'baseline'], baseline_asset_ids: ['baseline'], candidate_asset_id: 'candidate' };
    const repair = service.startRepair(task.task_id, project.project_id, selection, control, 'small', workId);
    const { TestingStore } = await import('../src/storage/testing-store.js');
    new TestingStore(f.dataDir).createPrecisionWork({ schema_version: 1, work_id: workId, request_id: 'batch', input_digest: 'digest', control_identity: control,
      project_id: project.project_id, machine_id: 'machine', branch: 'main', source_commit: null, configuration_digest: 'config', ...selection,
      inventory_digest: 'digest', asset_digests: {}, model: 'fixture-model', phase: 'RUNNING', message: '', approved_at: now,
      items: [{ mapping_id: 'm', function_name: 'fixture', phase: 'RUNNING', message: '', task_ids: { baseline: task.task_id },
        repair_ids: { baseline: repair.repair_id }, analysis: {}, results: {} }], events: [], created_at: now, updated_at: now });
    assert.equal(service.stopWork(workId, control).phase, 'STOPPED');
    service.stopWork(workId, control);
    assert.deepEqual(cancellations, [task.task_id]);
    task.execution.status = 'CANCELLED';
    await worker.advanceRepair(repair.repair_id);
    assert.equal(service.getRepair(repair.repair_id, control).phase, 'WAITING');
    await Promise.all([service.retryWork(workId, control), service.retryWork(workId, control)]);
    await worker.advanceRepair(repair.repair_id);
    await worker.advanceRepair(repair.repair_id);
    assert.deepEqual(requests, [`precision-resume:${repair.repair_id}:${task.task_id}`]);
    assert.deepEqual(service.getRepair(repair.repair_id, control).task_ids, [task.task_id, replacement]);
  } finally { await f.close(); }
});

test('successful one-case validation automatically schedules the full regression with the same conditions', async () => {
  const f = await startWebFixture();
  try {
    const project = f.projects.add({ name: 'Targeted retest fixture', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current();
    const task = { task_id: 'testing:11111111-1111-8111-8111-111111111111', request_control_identity: control,
      input: { analysis_project_id: project.project_id, machine_id: 'machine', mode: 'correctness', case_ids: ['failed-case'], plan: { package_id: 'p', package_version: '1', target_id: 't' }, candidate: { kind: 'binary', asset_id: 'candidate' }, baseline: { kind: 'binary', asset_id: 'baseline' } },
      execution: { status: 'SUCCEEDED', failure: null } };
    const nextId = 'testing:22222222-2222-8222-8222-222222222222';
    let submissions = 0;
    const testing = { list: () => [task], get: async () => ({ task, summary: { correctness: { status: 'PASSED' }, baseline_correctness: { status: 'PASSED' },
      cross_library_correctness: { status: 'MATCH', cases: [{ case_id: 'failed-case', status: 'MATCH', identical_input: true }] } } }),
      requestStatus: () => ({ state: 'NOT_FOUND' }), start: async (input: typeof task.input, options: { requestId: string }) => {
        submissions++; assert.equal(input.case_ids, undefined); assert.equal(input.machine_id, task.input.machine_id); assert.match(options.requestId, /^precision-full-regression:/); return { task_id: nextId };
      } };
    const service = new PrecisionAgentService(f.dataDir, f.projects, testing as never);
    const internal = service as unknown as { preparationControl: () => typeof control; preparationConfiguration: () => string; advanceRepair: (id: string) => Promise<void> };
    internal.preparationControl = () => control; internal.preparationConfiguration = () => 'configuration';
    const selection = { inventory_id: 'i', mapping_id: 'm', asset_ids: ['candidate', 'baseline'], baseline_asset_ids: ['baseline'], candidate_asset_id: 'candidate' };
    assert.throws(() => service.startRepair(task.task_id, project.project_id, selection, control, 'different-case'), /预检用例/);
    const repair = service.startRepair(task.task_id, project.project_id, selection, control, 'failed-case');
    assert.equal(repair.preflight_task_id, task.task_id);
    await internal.advanceRepair(repair.repair_id);
    const scheduled = service.getRepair(repair.repair_id, control);
    assert.equal(scheduled.phase, 'SUBMITTING');
    assert.equal(scheduled.first_comparison?.task_id, task.task_id);
    assert.equal(scheduled.first_comparison?.case_id, 'failed-case');
    await internal.advanceRepair(repair.repair_id);
    assert.equal(submissions, 1);
    assert.deepEqual(service.getRepair(repair.repair_id, control).task_ids, [task.task_id, nextId]);
    assert.deepEqual(service.getRepair(repair.repair_id, control).first_comparison, scheduled.first_comparison);
  } finally { await f.close(); }
});

test('a previously submitted repair is reconciled without creating a duplicate task', async () => {
  const f = await startWebFixture();
  try {
    const project = f.projects.add({ name: 'Repair reconciliation fixture', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current();
    const task = { task_id: 'testing:11111111-1111-8111-8111-111111111111', request_control_identity: control,
      input: { analysis_project_id: project.project_id, machine_id: 'machine', mode: 'correctness', plan: { package_id: 'p', package_version: '1', target_id: 't' }, candidate: { kind: 'binary', asset_id: 'candidate' }, baseline: { kind: 'binary', asset_id: 'baseline' } }, execution: { status: 'FAILED', failure: null } };
    const nextId = 'testing:22222222-2222-8222-8222-222222222222';
    let created = 0;
    const testing = { list: () => [task], get: async () => ({ task }), requestStatus: () => ({ state: 'CREATED', task_id: nextId }), start: async () => { created++; return { task_id: nextId }; } };
    const service = new PrecisionAgentService(f.dataDir, f.projects, testing as never);
    const internal = service as unknown as { preparationControl: () => typeof control; preparationConfiguration: () => string; advanceRepair: (id: string) => Promise<void> };
    internal.preparationControl = () => control; internal.preparationConfiguration = () => 'configuration';
    const repair = service.startRepair(task.task_id, project.project_id, { inventory_id: 'i', mapping_id: 'm', asset_ids: ['candidate', 'baseline'], baseline_asset_ids: ['baseline'], candidate_asset_id: 'candidate' }, control);
    const { TestingStore } = await import('../src/storage/testing-store.js');
    new TestingStore(f.dataDir).updatePrecisionRepair(repair.repair_id, current => { current.phase = 'SUBMITTING'; current.next_input = task.input as never; current.next_request_id = 'already-submitted'; return true; });
    await internal.advanceRepair(repair.repair_id);
    assert.equal(created, 0);
    assert.deepEqual(service.getRepair(repair.repair_id, control).task_ids, [task.task_id, nextId]);
  } finally { await f.close(); }
});

test('a missing historical inventory is rebound only after both original package identities and APIs match', async () => {
  const f = await startWebFixture();
  try {
    const project = f.projects.add({ name: 'Inventory recovery fixture', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current();
    const task = { task_id: 'testing:11111111-1111-8111-8111-111111111111', request_control_identity: control,
      input: { analysis_project_id: project.project_id, machine_id: 'machine', mode: 'correctness', candidate: { kind: 'binary', asset_id: 'candidate' }, baseline: { kind: 'binary', asset_id: 'baseline' }, api_selection: { candidate: 'candidate_fn', baseline: 'baseline_fn' } },
      subjects: { candidate: { asset_id: 'candidate', version: 'candidate-bundle', artifact_sha256: 'candidate-entry' }, baseline: { asset_id: 'baseline', version: 'baseline-bundle', artifact_sha256: 'baseline-entry' } }, execution: { status: 'FAILED' } };
    let changed = false;
    const testing = { list: () => [task], get: async () => ({ task }), assets: { verify: async (id: string) => ({ asset_id: id, sha256: id + '-bundle', entry_path: 'lib.so', files: [{ path: 'lib.so', sha256: changed && id === 'baseline' ? 'different' : id + '-entry' }] }) } };
    const service = new PrecisionAgentService(f.dataDir, f.projects, testing as never);
    const internal = service as unknown as { preparationConfiguration: () => string; getInventory: () => unknown; mappings: () => unknown; confirmMapping: () => unknown };
    internal.preparationConfiguration = () => 'configuration';
    internal.getInventory = () => ({ inventory_id: 'new-inventory', asset_ids: ['candidate', 'baseline'] });
    internal.mappings = () => [{ mapping_id: 'new-mapping', state: 'CONFIRMED', members: [{ asset_id: 'candidate', function_name: 'candidate_fn' }, { asset_id: 'baseline', function_name: 'baseline_fn' }] }];
    const selection = { inventory_id: 'old-inventory', mapping_id: 'old-mapping', asset_ids: ['candidate', 'baseline'], baseline_asset_ids: ['baseline'], candidate_asset_id: 'candidate' };
    const repair = service.startRepair(task.task_id, project.project_id, selection, control);
    const { TestingStore } = await import('../src/storage/testing-store.js');
    new TestingStore(f.dataDir).updatePrecisionRepair(repair.repair_id, current => { current.phase = 'UNKNOWN'; current.message = '接口清单已变化，请重新扫描并确认。'; return true; });
    changed = true;
    await assert.rejects(service.rebindRepair(repair.repair_id, control), /库包内容与原任务记录不一致/);
    changed = false;
    const recovered = await service.rebindRepair(repair.repair_id, control);
    assert.equal(recovered.phase, 'WAITING'); assert.equal(recovered.selection.inventory_id, 'new-inventory');
    assert.deepEqual(recovered.selection_history![0].selection, selection);
  } finally { await f.close(); }
});

test('precision agent reuses repository inspection and testing assets for an auditable API inventory', async () => {
  const fixture = await startWebFixture();
  try {
    const project = fixture.projects.add({ name: 'Precision inventory fixture', repository_root: fixture.repo, config_path: fixture.configPath });
    const asset = fixture.testing.assets.create({ name: 'Uploaded comparison library', version: '1.0.0' });
    await fixture.testing.assets.upload(asset.asset_id, 'include/kernel.h', (async function* () { yield Buffer.from('int kernel(void);\n'); })());
    await fixture.testing.assets.upload(asset.asset_id, 'lib/libkernel.so', (async function* () { yield Buffer.from('not a real binary'); })());
    await fixture.testing.assets.finalize(asset.asset_id, { entry_path: 'lib/libkernel.so' });
    const service = new PrecisionAgentService(fixture.dataDir, fixture.projects, fixture.testing);
    const inventory = await service.inventory(project.project_id, [asset.asset_id]);
    assert.ok(inventory.digest.length === 64);
    assert.ok(inventory.entries.some(item => item.source_kind === 'PROJECT_SOURCE' && item.function_name === 'kernel'));
    assert.ok(inventory.entries.some(item => item.source_kind === 'LIBRARY_ASSET' && item.function_name === 'kernel'));
    const mappings = service.mappings(project.project_id);
    assert.equal(mappings.length, 1);
    assert.equal(mappings[0].members.length, 2);
    assert.equal(mappings[0].state, 'NEEDS_REVIEW');
    const confirmed = service.confirmMapping(project.project_id, mappings[0].mapping_id);
    assert.equal(confirmed.state, 'CONFIRMED');
    assert.notEqual(confirmed.semantic.status, 'DECLARED');
    assert.ok(confirmed.blockers.some(item => /semantics still require review/.test(item)));
  } finally { await fixture.close(); }
});

test('image API mapping preserves type, channel, in-place and case while matching library prefixes', async () => {
  const fixture = await startWebFixture();
  try {
    fs.writeFileSync(path.join(fixture.repo, 'include', 'image.h'), 'int ippiMean_32f_C1R(void);\nint ippiMean_32f_C3R(void);\nint ippiMean_64f_C1R(void);\nint ippiMean_32f_C1IR(void);\n');
    fs.writeFileSync(path.join(fixture.repo, 'image.c'), 'int ippiMean_32f_C1R(void){return 0;}\nint ippiMean_32f_C3R(void){return 0;}\nint ippiMean_64f_C1R(void){return 0;}\nint ippiMean_32f_C1IR(void){return 0;}\n');
    fixture.git('add', '.'); fixture.git('commit', '-m', 'image fixture');
    const project = fixture.projects.add({ name: 'Image fixture', repository_root: fixture.repo, config_path: fixture.configPath });
    const asset = fixture.testing.assets.create({ name: 'Comparison image library' });
    await fixture.testing.assets.upload(asset.asset_id, 'include/image.h', (async function* () {
      yield Buffer.from('int HMPPI_Mean_32f_C1R(void);\nint ippiMean_32f_C1R(void);\nint HMPPI_Mean_32f_C3R(void);\nint HMPPI_Mean_64f_C1R(void);\nint HMPPI_Mean_32f_C1IR(void);\nint HMPPI_mean_32f_C1R(void);\n');
    })());
    await fixture.testing.assets.upload(asset.asset_id, 'lib/image.so', (async function* () { yield Buffer.from('fixture'); })());
    await fixture.testing.assets.finalize(asset.asset_id, { entry_path: 'lib/image.so' });
    const service = new PrecisionAgentService(fixture.dataDir, fixture.projects, fixture.testing);
    const inventory = await service.inventory(project.project_id, [asset.asset_id]);
    const mappings = service.mappings(project.project_id);
    for (const variant of ['32f_C1R', '32f_C3R', '64f_C1R', '32f_C1IR']) {
      const match = mappings.find(item => item.members.some(member => member.function_name === `ippiMean_${variant}`));
      assert.deepEqual(new Set(match?.members.map(member => member.function_name)), new Set([`ippiMean_${variant}`, `HMPPI_Mean_${variant}`]));
    }
    assert.equal(mappings.find(item => item.members.some(member => member.function_name === 'HMPPI_mean_32f_C1R'))?.members.length, 1);
    assert.match(inventory.entries.find(item => item.function_name === 'ippiMean_32f_C1R')?.signature ?? '', /ippiMean_32f_C1R/);
    const ambiguous = mappings.find(item => item.members.some(member => member.asset_id === asset.asset_id && member.function_name === 'HMPPI_Mean_32f_C1R'))!;
    const choices = [{ asset_id: asset.asset_id, function_name: 'HMPPI_Mean_32f_C1R' }];
    const response = await fetch(`${fixture.url}/v1/precision-agent/projects/${project.project_id}/mappings/${ambiguous.mapping_id}/resolve`, {
      method: 'POST', headers: { authorization: `Bearer ${fixture.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ selections: choices }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    const { mapping: resolved } = await response.json() as { mapping: typeof ambiguous };
    assert.deepEqual(new Set(resolved.members.filter(member => member.asset_id === asset.asset_id).map(member => member.function_name)), new Set(['HMPPI_Mean_32f_C1R']));
    assert.equal(service.resolveMapping(project.project_id, ambiguous.mapping_id, choices).mapping_id, resolved.mapping_id);
    assert.throws(() => service.resolveMapping(project.project_id, ambiguous.mapping_id, [{ asset_id: asset.asset_id, function_name: 'unrelated' }]), /不属于/);
    assert.equal(service.mappings(project.project_id).find(item => item.mapping_id === ambiguous.mapping_id)?.members.length, ambiguous.members.length);
  } finally { await fixture.close(); }
});

test('inventory checks callable exports on the selected ELF entry rather than dependency libraries', async () => {
  const elf = (symbol: string) => {
    const names = Buffer.from(`\0${symbol}\0`), sectionOffset = 64 + 48 + names.length;
    const data = Buffer.alloc(sectionOffset + 3 * 64);
    data.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
    data.writeUInt16LE(3, 16); data.writeUInt32LE(1, 20); data.writeBigUInt64LE(BigInt(sectionOffset), 40);
    data.writeUInt16LE(64, 52); data.writeUInt16LE(64, 58); data.writeUInt16LE(3, 60);
    data.writeUInt32LE(1, 64 + 24); data[64 + 24 + 4] = 0x12; data.writeUInt16LE(1, 64 + 24 + 6);
    names.copy(data, 112);
    const symbols = sectionOffset + 64, strings = sectionOffset + 128;
    data.writeUInt32LE(11, symbols + 4); data.writeBigUInt64LE(64n, symbols + 24); data.writeBigUInt64LE(48n, symbols + 32);
    data.writeUInt32LE(2, symbols + 40); data.writeBigUInt64LE(24n, symbols + 56);
    data.writeUInt32LE(3, strings + 4); data.writeBigUInt64LE(112n, strings + 24); data.writeBigUInt64LE(BigInt(names.length), strings + 32);
    return data;
  };
  const fixture = await startWebFixture();
  try {
    const project = fixture.projects.add({ name: 'ELF inventory', repository_root: fixture.repo, config_path: fixture.configPath });
    const asset = fixture.testing.assets.create({ name: 'ELF library' });
    for (const [name, contents] of [['include/api.h', Buffer.from('int entry_function(void);\nint dependency_only(void);\n')],
      ['lib/entry.so', elf('entry_function')], ['lib/dependency.so', elf('dependency_only')]] as const) {
      await fixture.testing.assets.upload(asset.asset_id, name, (async function* () { yield contents; })());
    }
    await fixture.testing.assets.finalize(asset.asset_id, { entry_path: 'lib/entry.so' });
    const service = new PrecisionAgentService(fixture.dataDir, fixture.projects, fixture.testing);
    const inventory = await service.inventory(project.project_id, [asset.asset_id]);
    assert.deepEqual(inventory.asset_export_scans, [{ asset_id: asset.asset_id, entry_path: 'lib/entry.so', status: 'AVAILABLE' }]);
    assert.ok(inventory.entries.some(entry => entry.function_name === 'entry_function' && entry.binary_path === 'lib/entry.so'));
    assert.ok(inventory.entries.some(entry => entry.function_name === 'dependency_only' && entry.header === 'include/api.h'));
    assert.ok(!inventory.entries.some(entry => entry.function_name === 'dependency_only' && entry.binary_path));
  } finally { await fixture.close(); }
});

test('multi-interface planning and reporting pause active model requests and resume their own stage', { timeout: 45000 }, async () => {
  const entered = { plan: Promise.withResolvers<void>(), report: Promise.withResolvers<void>() };
  const closed = { plan: Promise.withResolvers<void>(), report: Promise.withResolvers<void>() };
  const release = Promise.withResolvers<void>();
  const calls = { plan: 0, report: 0 };
  const f = await startWebFixture({ precisionWorkPlan: true, precisionWorkReport: true, precisionRequest: async (stage, disconnect) => {
    if (++calls[stage] !== 1) return;
    entered[stage].resolve();
    await Promise.race([disconnect.then(closed[stage].resolve), release.promise]);
  } });
  try {
    // This test exercises model cancellation, not a remote library loader.
    (f.precisionAgent as any).libraryPreflight = async ({ experimentId, assetIds }: { experimentId: string; assetIds: string[] }) => ({ ok: true, experiment_id: experimentId, checked_assets: assetIds });
    fs.writeFileSync(path.join(f.repo, 'kernel.c'), 'int kernel(void) { return 2; }\nint kernel_other(void) { return 3; }\n');
    fs.writeFileSync(path.join(f.repo, 'include', 'kernel.h'), 'int kernel(void);\nint kernel_other(void);\n');
    f.git('add', '.'); f.git('commit', '-m', 'two functions');
    const machine = f.projects.machines.save({ name: 'fixture', runner: { mode: 'rpc', endpoint: 'http://127.0.0.1:9', token: 'fixture-token' }, target: { ssh_alias: 'fixture', workspace_root: '/tmp/fixture' } });
    const config = JSON.parse(fs.readFileSync(f.configPath, 'utf8'));
    config.runner = { mode: 'rpc', machine_id: machine.machine_id };
    fs.writeFileSync(f.configPath, JSON.stringify(config));
    const project = f.projects.add({ name: 'Multi precision', repository_root: f.repo, config_path: f.configPath, source_branch: 'main' });
    const asset = f.testing.assets.create({ name: 'comparison', version: '1' });
    await f.testing.assets.upload(asset.asset_id, 'include/kernel.h', (async function* () { yield Buffer.from('int kernel(void);\nint kernel_other(void);\n'); })());
    await f.testing.assets.upload(asset.asset_id, 'lib/kernel.so', (async function* () { yield Buffer.from('offline fixture'); })());
    await f.testing.assets.finalize(asset.asset_id, { entry_path: 'lib/kernel.so' });
    const inventory = await f.precisionAgent.inventory(project.project_id, [asset.asset_id]);
    const mappings = f.precisionAgent.mappings(project.project_id).filter(item => ['kernel', 'kernel_other'].includes(item.label));
    assert.equal(mappings.length, 2);
    const control = f.controlIdentity.current();
    const url = `${f.url}/v1/control-identities/${control.database_id}/${control.data_root_id}/precision-agent/work`;
    const headers = { authorization: `Bearer ${f.token}`, 'content-type': 'application/json', 'x-corepilot-control-guard': '1', 'idempotency-key': 'multi-precision-fixture' };
    const body = { project_id: project.project_id, inventory_id: inventory.inventory_id, mapping_ids: mappings.map(item => item.mapping_id), asset_ids: [asset.asset_id], baseline_asset_ids: [asset.asset_id] };
    const create = () => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    const first = await create(); assert.equal(first.status, 202, await first.clone().text());
    const saved = await first.json() as { work: { work_id: string } };
    const pause = () => fetch(`${url}/${saved.work.work_id}/stop`, { method: 'POST', headers, body: '{}' });
    // Whole-batch resumes are separate actions; do not reuse the create key.
    const resume = () => fetch(`${url}/${saved.work.work_id}/retry`, { method: 'POST',
      headers: { authorization: `Bearer ${f.token}`, 'content-type': 'application/json', 'x-corepilot-control-guard': '1' }, body: '{}' });
    const pauseStage = async (stage: 'plan' | 'report') => {
      await entered[stage].promise;
      assert.equal((await pause()).status, 202);
      await closed[stage].promise;
      for (let attempt = 0; attempt < 100 && f.precisionAgent.getWork(saved.work.work_id, control).phase !== 'STOPPED'; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      const paused = f.precisionAgent.getWork(saved.work.work_id, control);
      assert.equal(paused.phase, 'STOPPED');
      assert.equal(paused.stopped_from, stage === 'plan' ? 'PLANNING' : 'REPORTING');
      assert.equal(paused.report, undefined);
      assert.equal((await pause()).status, 202);
      assert.equal((await resume()).status, 202);
    };
    await pauseStage('plan');
    const replay = await create(); assert.equal((await replay.json() as { work: { work_id: string } }).work.work_id, saved.work.work_id);
    const conflicting = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ ...body, mapping_ids: [mappings[0].mapping_id] }) });
    assert.equal(conflicting.status, 400);
    let work = f.precisionAgent.getWork(saved.work.work_id, control);
    for (let attempt = 0; attempt < 100 && (work.phase === 'PLANNING' || work.phase === 'PLAN_IN_FLIGHT'); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      work = f.precisionAgent.getWork(saved.work.work_id, control);
    }
    assert.equal(work.phase, 'AWAITING_APPROVAL', work.message);
    const order = mappings.map(item => item.mapping_id).reverse();
    assert.deepEqual(work.groups?.flatMap(group => group.mapping_ids), order);
    assert.deepEqual(work.plan_details?.pending_checks, ['核对接口返回类型。']);
    assert.equal(work.groups?.[0].focus?.[order[0]], `核对 ${mappings.at(-1)!.label} 的返回值。`);
    assert.match(work.plan_digest ?? '', /^[a-f0-9]{64}$/);
    assert.equal(work.planning_usage?.request_count, 1);
    assert.equal(work.planning_usage?.usage?.input_tokens, 50);
    assert.equal(work.planning_usage?.usage?.output_tokens, 25);
    const usageResponse = await fetch(`${url}/${saved.work.work_id}/usage`, { headers });
    assert.equal(usageResponse.status, 200, await usageResponse.clone().text());
    const usage = await usageResponse.json() as { usage: { rows: Array<{ stage: string; requests: number; total: { known: number; unknown_requests: number } }> } };
    const planningUsage = usage.usage.rows.find(row => row.stage === '整体方案');
    assert.equal(planningUsage?.requests, 2);
    assert.equal(planningUsage?.total.known, 75);
    assert.equal(planningUsage?.total.unknown_requests, 1);
    assert.equal(f.modelRequests.workPlanBodies.length, 2, 'one cancelled request and one resumed plan');
    const planning = f.modelRequests.workPlanBodies[0] as {
      tools: Array<{ function: { name: string } }>;
      messages: Array<{ role: string; content: string | Array<{ text?: string }> }>;
    };
    assert.deepEqual(planning.tools.map(tool => tool.function.name), ['inspect_selected_interface', 'submit_precision_work_plan']);
    const content = planning.messages.find(message => message.role === 'user')!.content;
    const prompt = JSON.parse(typeof content === 'string' ? content : content.map(part => part.text ?? '').join(''));
    assert.deepEqual(prompt.selected_interfaces.map((row: { function_name: string }) => row.function_name), work.items.map(item => item.function_name));
    for (const { function_name, observations } of prompt.selected_interfaces) {
      assert.equal(observations[0].role, 'candidate');
      assert.equal(observations[0].api, function_name);
      assert.ok(observations[0].paths.includes('include/kernel.h'));
      assert.deepEqual(observations[0].declarations, [`int ${function_name}(void);`]);
      assert.equal(observations[1].asset_id, asset.asset_id);
      assert.deepEqual(observations[1].declarations, [`int ${function_name}(void);`]);
    }
    assert.ok(work.events.some(event => /已提供.*源码声明.*include\/kernel\.h.*SHA-256 [a-f0-9]{64}/.test(event.message)));
    assert.equal(f.testing.list().length, 0);
    f.precisionAgent.stopBackground();
    (f.precisionAgent as unknown as { preparationControl: () => typeof control }).preparationControl = () => control;
    const approve = (planDigest: string) => fetch(`${url}/${work.work_id}/approve`, { method: 'POST', headers, body: JSON.stringify({ plan_digest: planDigest }) });
    const outdated = await approve('0'.repeat(64));
    assert.equal(outdated.status, 400);
    assert.equal(f.precisionAgent.getWork(work.work_id, control).phase, 'AWAITING_APPROVAL');
    const accepted = await approve(work.plan_digest!);
    assert.equal(accepted.status, 202, await accepted.clone().text());
    const { work: approved } = await accepted.json() as { work: typeof work };
    assert.equal(approved.phase, 'RUNNING');
    assert.deepEqual(approved.items.map(item => item.mapping_id), order);
    assert.ok(f.precisionAgent.mappings(project.project_id).filter(item => body.mapping_ids.includes(item.mapping_id)).every(item => item.state === 'CONFIRMED' && item.semantic.status === 'NEEDS_REVIEW'));
    assert.equal(f.precisionAgent.getWork(work.work_id, control).items.length, 2);
    assert.equal((await f.precisionAgent.approveWork(work.work_id, control, work.plan_digest)).phase, 'RUNNING');
    f.precisionAgent.stopWork(work.work_id, control);
    await (f.precisionAgent as unknown as { advanceWork: (id: string) => Promise<void> }).advanceWork(work.work_id);
    assert.equal(f.precisionAgent.getWork(work.work_id, control).phase, 'STOPPED');
    assert.equal((await f.precisionAgent.retryWork(work.work_id, control)).phase, 'RUNNING');
    assert.ok(f.precisionAgent.listWork(project.project_id, control).some(item => item.work_id === work.work_id));
    const { TestingStore } = await import('../src/storage/testing-store.js');
    new TestingStore(f.dataDir).updatePrecisionWork(work.work_id, current => {
      current.phase = 'REPORTING';
      return true;
    });
    const step = () => (f.precisionAgent as unknown as { advanceWork: (id: string) => Promise<void> }).advanceWork(work.work_id);
    const reporting = step();
    await pauseStage('report');
    await reporting;
    await Promise.all([step(), step()]);
    assert.match(f.precisionAgent.getWork(work.work_id, control).report?.text ?? '', /kernel/);
    assert.deepEqual(calls, { plan: 2, report: 2 });
  } finally { release.resolve(); await f.close(); }
});

test('multi-interface work reuses the frozen build and submits each task with a stable identity', async () => {
  const f = await startWebFixture({ precisionWorkReport: true });
  try {
    f.precisionAgent.stopBackground();
    const project = f.projects.add({ name: 'Multi execution fixture', repository_root: f.repo, config_path: f.configPath, source_branch: 'main' });
    const control = f.controlIdentity.current(), workId = 'a'.repeat(64), baseline = 'b'.repeat(36);
    const ref = { package_id: 'package', package_version: '1', target_id: 'target' };
    const proposal = { expected_digest: 'old', cases: [], oracle_description: 'independent', tolerance_rule: 'exact', tolerance_absolute: 0, tolerance_relative: 0 };
    const generated = { source: 'ai', correctness_script: 'generated correctness', supporting_files: [{ path: 'support/test-correctness.py', content: 'test' }] };
    let draft = { evaluator_digest: 'old', correctness_script: 'old', supporting_files: [] as Array<{ path: string; content: string }>, cases: [], oracle_description: '', tolerance_rule: '', tolerance_absolute: 0, tolerance_relative: 0 };
    const validation = f.projects.validationAssets as unknown as { startGeneration: (...args: unknown[]) => Promise<unknown>; get: (...args: unknown[]) => unknown; adoptCorrectnessPlan: (...args: unknown[]) => unknown; save: (...args: unknown[]) => unknown; generations: { get: (...args: unknown[]) => unknown; list: (...args: unknown[]) => unknown[] } };
    const relatedCounts: number[] = [], planRelatedCounts: number[] = [];
    validation.startGeneration = async (...args) => {
      (args[6] === 'TEST_CODE' ? relatedCounts : planRelatedCounts).push((args[19] as { relatedTests: unknown[] }).relatedTests.length);
      return { generation_id: args[6] === 'CORRECTNESS_PLAN' ? 'plan-generation' : 'code-generation' };
    };
    validation.generations.get = (_project, id) => id === 'plan-generation'
      ? { generation_id: id, status: 'SUCCEEDED', proposal }
      : { generation_id: id, status: 'SUCCEEDED', result: generated };
    validation.generations.list = () => [];
    validation.get = () => draft;
    validation.adoptCorrectnessPlan = () => { draft = { ...draft, ...proposal }; return draft; };
    validation.save = (_project, _package, _version, _target, input) => { draft = { ...draft, ...(input as typeof draft), evaluator_digest: 'new' }; return draft; };
    f.projects.validationPlans = async (_id, functionName) => ({ function_name: functionName, plans: [{ selection: ref, current: true }] } as never);
    const submitted: Array<{ requestId: string; candidate: { reuse_build_task_id?: string }; functionName: string }> = [];
    const fakeTesting = {
      assets: { get: () => ({ name: 'reference' }) }, plan: () => ({ package_digest: 'package-digest', cases: [] }),
      start: async (input: { name: string; candidate: { reuse_build_task_id?: string } }, options: { requestId: string }) => {
        submitted.push({ requestId: options.requestId, candidate: input.candidate, functionName: input.name });
        return { task_id: `testing:${String(submitted.length).repeat(8)}-1111-8111-8111-111111111111` };
      },
      get: async (taskId: string) => ({ task: { task_id: taskId, plan: { evaluator: { digest: 'new' } }, execution: { status: 'SUCCEEDED' } }, summary: { correctness: { status: 'PASSED' }, baseline_correctness: { status: 'PASSED' }, cross_library_correctness: { status: 'MATCH' } } }),
      analyze: async () => ({ interpretation: 'fixture facts', possible_causes: '', next_checks: '', model: 'fixture-model', created_at: '' }),
    };
    const service = new PrecisionAgentService(f.dataDir, f.projects, fakeTesting as never);
    const internal = service as unknown as { preparationControl: () => typeof control; checkWorkIdentity: () => Promise<void>; workSnapshot: () => unknown; advanceWorkItems: (work: unknown) => Promise<void>; startRepair: (...args: unknown[]) => unknown; getRepair: (id: string) => unknown };
    internal.preparationControl = () => control;
    internal.checkWorkIdentity = async () => {};
    internal.workSnapshot = () => ({ mappings: ['first', 'second'].map(name => ({ mapping_id: name, members: [{ function_name: name }, { function_name: name, asset_id: baseline }] })) });
    internal.startRepair = taskId => ({ repair_id: taskId });
    internal.getRepair = id => ({ phase: 'SUCCEEDED', task_ids: [id] });
    const { TestingStore } = await import('../src/storage/testing-store.js');
    const store = new TestingStore(f.dataDir);
    const now = new Date().toISOString();
    store.createPrecisionWork({ schema_version: 1, work_id: workId, request_id: 'fixture', input_digest: 'fixture', control_identity: control,
      project_id: project.project_id, machine_id: 'machine', branch: 'main', source_commit: 'commit', configuration_digest: 'config', inventory_id: 'inventory', inventory_digest: 'digest',
      asset_ids: [baseline], asset_digests: { [baseline]: 'digest' }, baseline_asset_ids: [baseline], model: 'fixture-model', phase: 'RUNNING', message: 'started',
      groups: [{ title: 'fixture group', rationale: 'related interfaces', mapping_ids: ['first', 'second'] }],
      build: { command: 'make', cwd: '.', artifact: 'lib.so', timeout_ms: 1000, commit: 'commit', task_id: 'build-task', sha256: 'hash' },
      items: ['first', 'second'].map(name => ({ mapping_id: name, function_name: name, phase: 'PENDING', message: '', task_ids: {}, repair_ids: {}, analysis: {}, results: {} })), events: [], created_at: now, updated_at: now });
    for (let step = 0; step < 30 && store.precisionWork(workId).phase === 'RUNNING'; step++) await internal.advanceWorkItems(store.precisionWork(workId));
    const finished = store.precisionWork(workId);
    assert.equal(finished.phase, 'REPORTING');
    assert.deepEqual(finished.items.map(item => item.phase), ['COMPLETED', 'COMPLETED']);
    assert.equal(submitted.length, 2);
    assert.ok(submitted.every(item => item.candidate.reuse_build_task_id === 'build-task'));
    assert.notEqual(submitted[0].requestId, submitted[1].requestId);
    assert.ok(finished.items.every(item => Object.values(item.results)[0].summary.cross_library_correctness?.status === 'MATCH'));
    assert.deepEqual(relatedCounts, [0, 1]);
    assert.deepEqual(planRelatedCounts, [0, 1], 'same-group verified evidence is available before code generation');
    const stoppedWork = structuredClone(finished);
    stoppedWork.work_id = '9'.repeat(64); stoppedWork.phase = 'STOPPED'; stoppedWork.stopped_from = 'RUNNING'; stoppedWork.stop_requested = true;
    stoppedWork.items[0].phase = 'FAILED'; stoppedWork.items[0].plan_generation_id = 'plan-generation'; stoppedWork.items[0].code_generation_id = 'cancelled-generation';
    delete stoppedWork.items[0].evaluator_digest; delete stoppedWork.items[0].package_digest;
    stoppedWork.items[0].task_ids = {}; stoppedWork.items[0].repair_ids = {}; stoppedWork.items[0].analysis = {}; stoppedWork.items[0].results = {};
    store.createPrecisionWork(stoppedWork);
    validation.generations.get = (_project, id) => id === 'cancelled-generation'
      ? { generation_id: id, status: 'CANCELLED' } : { generation_id: id, status: 'SUCCEEDED', proposal };
    const continued = await service.retryWork(stoppedWork.work_id, control);
    assert.equal(continued.phase, 'RUNNING'); assert.equal(continued.stop_requested, false);
    assert.equal(continued.items[0].phase, 'PLAN'); assert.equal(continued.items[0].plan_generation_id, 'plan-generation');
    assert.equal(continued.items[0].code_generation_id, undefined);
    assert.ok(continued.items[0].generation_history?.some(entry => entry.stage === 'CODE' && entry.generation_id === 'cancelled-generation'));
    await internal.advanceWorkItems(store.precisionWork(stoppedWork.work_id));
    const regenerated = store.precisionWork(stoppedWork.work_id).items[0];
    assert.equal(regenerated.code_generation_id, 'code-generation');
    assert.ok(regenerated.generation_history?.some(entry => entry.stage === 'CODE' && entry.generation_id === 'cancelled-generation'));
    assert.ok(regenerated.generation_history?.some(entry => entry.stage === 'CODE' && entry.generation_id === 'code-generation'));
    const interrupted = structuredClone(stoppedWork);
    interrupted.work_id = '4'.repeat(64); interrupted.phase = 'RUNNING'; interrupted.stop_requested = false;
    interrupted.items[0].phase = 'CODE'; interrupted.paused_generation_ids = ['cancelled-generation'];
    store.createPrecisionWork(interrupted);
    await internal.advanceWorkItems(store.precisionWork(interrupted.work_id));
    const afterCancel = store.precisionWork(interrupted.work_id).items[0];
    assert.equal(afterCancel.phase, 'PLAN'); assert.equal(afterCancel.code_generation_id, undefined);
    assert.ok(afterCancel.generation_history?.some(entry => entry.stage === 'CODE' && entry.generation_id === 'cancelled-generation'));
    const targeted = structuredClone(stoppedWork);
    targeted.work_id = '5'.repeat(64);
    targeted.items[1] = { ...targeted.items[1], phase: 'FAILED', task_ids: {}, repair_ids: {}, results: {}, analysis: {} };
    store.createPrecisionWork(targeted);
    await assert.rejects(service.retryWork(targeted.work_id, control, ['other']), /不属于原批次/);
    const resumedTarget = await service.retryWork(targeted.work_id, control, ['second']);
    assert.equal(resumedTarget.items[0].phase, 'FAILED');
    assert.equal(resumedTarget.items[1].phase, 'PENDING');
    const reportOnly = structuredClone(finished);
    reportOnly.work_id = '6'.repeat(64); reportOnly.phase = 'FAILED'; reportOnly.items[1].phase = 'FAILED';
    store.createPrecisionWork(reportOnly);
    const reporting = await service.retryWork(reportOnly.work_id, control, []);
    assert.equal(reporting.phase, 'REPORTING');
    assert.deepEqual(reporting.items, reportOnly.items);
    const { writePrecisionWorkReport } = await import('../src/application/precision-work-planning.js');
    const { loadOptimizationConfig } = await import('../src/config/optimization-config.js');
    const report = await writePrecisionWorkReport({ dataDir: f.dataDir, config: loadOptimizationConfig(project.config_path).config, work: finished, progress: () => {} });
    assert.match(report, /first/); assert.match(report, /second/);
    const failedWork = structuredClone(finished);
    failedWork.work_id = 'b'.repeat(64); failedWork.phase = 'RUNNING';
    failedWork.items[0].phase = 'PLAN'; failedWork.items[0].plan_generation_id = 'failed-generation';
    validation.generations.get = (_project, id) => ({ generation_id: id, status: 'FAILED', message: '测试草稿无效' });
    store.createPrecisionWork(failedWork);
    await internal.advanceWorkItems(store.precisionWork(failedWork.work_id));
    assert.equal(store.precisionWork(failedWork.work_id).items[0].phase, 'FAILED');
    await internal.advanceWorkItems(store.precisionWork(failedWork.work_id));
    assert.equal(store.precisionWork(failedWork.work_id).phase, 'REPORTING');
    const balanceWork = structuredClone(failedWork);
    balanceWork.work_id = 'c'.repeat(64); balanceWork.items[1].phase = 'PENDING';
    validation.generations.get = (_project, id) => ({ generation_id: id, status: 'FAILED', message: '模型服务返回余额不足（HTTP 402）' });
    store.createPrecisionWork(balanceWork);
    await internal.advanceWorkItems(store.precisionWork(balanceWork.work_id));
    assert.equal(store.precisionWork(balanceWork.work_id).phase, 'FAILED');
    assert.equal(store.precisionWork(balanceWork.work_id).items[1].phase, 'PENDING');
    const balanceRepair = structuredClone(balanceWork);
    balanceRepair.work_id = '93'.repeat(32);
    const repairing = balanceRepair.items[0];
    repairing.phase = 'RUNNING'; repairing.results = {}; repairing.analysis = {};
    const taskId = repairing.task_ids[baseline];
    const getRepair = internal.getRepair;
    internal.getRepair = () => ({ phase: 'FAILED', task_ids: [taskId], generation_id: 'repair-balance', message: '模型修复未完成：模型服务返回余额不足（HTTP 402）' });
    store.createPrecisionWork(balanceRepair);
    await internal.advanceWorkItems(store.precisionWork(balanceRepair.work_id));
    const stoppedRepair = store.precisionWork(balanceRepair.work_id);
    assert.equal(stoppedRepair.phase, 'FAILED');
    assert.equal(stoppedRepair.items[1].phase, 'PENDING');
    assert.equal(stoppedRepair.items[0].results[baseline].task_id, taskId);
    internal.getRepair = getRepair;
    const recoveryWork = structuredClone(finished);
    recoveryWork.work_id = 'd'.repeat(64); recoveryWork.phase = 'RUNNING'; recoveryWork.items[0].phase = 'PENDING';
    recoveryWork.items[0].plan_generation_id = 'displaced-generation'; delete recoveryWork.items[0].code_generation_id;
    const expectedInstructions = `[precision-work:${recoveryWork.work_id}:first]\n整体精度对比方案：\n当前分组：fixture group\n分组思路：related interfaces\n整体方案是待核实的研究假设，并非接口语义或参考公式的权威依据。请结合实际声明、实现和库文档核对关键语义与 ABI；遇到冲突以可追溯证据为准并说明不确定项，再为当前函数制定独立的输入、参考和误差判据。`;
    validation.generations.list = () => [{ package_id: ref.package_id, package_version: ref.package_version, target_id: ref.target_id,
      purpose: 'CORRECTNESS_PLAN', instructions: expectedInstructions, evaluator_digest: draft.evaluator_digest, status: 'RUNNING', generation_id: 'existing-generation' }];
    let extraRequests = 0;
    validation.startGeneration = async () => { extraRequests++; return { generation_id: 'unexpected' }; };
    store.createPrecisionWork(recoveryWork);
    await internal.advanceWorkItems(store.precisionWork(recoveryWork.work_id));
    assert.equal(store.precisionWork(recoveryWork.work_id).items[0].plan_generation_id, 'existing-generation');
    assert.ok(store.precisionWork(recoveryWork.work_id).items[0].generation_history?.some(entry => entry.stage === 'PLAN' && entry.generation_id === 'existing-generation'));
    assert.ok(store.precisionWork(recoveryWork.work_id).items[0].generation_history?.some(entry => entry.stage === 'PLAN' && entry.generation_id === 'displaced-generation'));
    assert.equal(extraRequests, 0);
    const staticWork = structuredClone(finished);
    staticWork.work_id = 'f'.repeat(64); staticWork.phase = 'RUNNING'; staticWork.items[0].phase = 'SUBMITTING';
    staticWork.items[0].evaluator_digest = 'new'; staticWork.items[0].package_digest = 'package-digest';
    staticWork.build!.artifact = 'lib.a';
    store.createPrecisionWork(staticWork);
    await internal.advanceWorkItems(store.precisionWork(staticWork.work_id));
    const rebuilding = store.precisionWork(staticWork.work_id);
    assert.equal(rebuilding.items[0].phase, 'PENDING'); assert.equal(rebuilding.build, undefined);
    assert.equal(rebuilding.items[0].code_generation_id, staticWork.items[0].code_generation_id, 'generated test remains available');
    assert.equal(rebuilding.build_attempt, 1);
    validation.generations.get = (_project, id) => ({ generation_id: id, status: 'SUCCEEDED', result: generated });
    store.updatePrecisionWork(staticWork.work_id, current => { current.build = { ...finished.build!, artifact: 'lib.so' }; return true; });
    await internal.advanceWorkItems(store.precisionWork(staticWork.work_id));
    assert.equal(store.precisionWork(staticWork.work_id).items[0].phase, 'SUBMITTING');
    assert.equal(extraRequests, 0, 'a verified saved test must not trigger a new model plan');
    const stoppedSaved = structuredClone(staticWork);
    stoppedSaved.work_id = '8'.repeat(64); stoppedSaved.phase = 'STOPPED'; stoppedSaved.stopped_from = 'RUNNING'; stoppedSaved.stop_requested = true;
    stoppedSaved.build = { ...finished.build!, artifact: 'lib.so' };
    stoppedSaved.items[0].phase = 'FAILED'; stoppedSaved.items[0].plan_generation_id = 'cancelled-plan';
    stoppedSaved.items[0].task_ids = {}; stoppedSaved.items[0].results = {}; stoppedSaved.items[0].analysis = {}; stoppedSaved.items[0].repair_ids = {};
    stoppedSaved.items[1].phase = 'FAILED';
    validation.generations.get = (_project, id) => id === 'cancelled-plan'
      ? { generation_id: id, status: 'CANCELLED' } : { generation_id: id, status: 'SUCCEEDED', result: generated };
    store.createPrecisionWork(stoppedSaved);
    const resumedSaved = await service.retryWork(stoppedSaved.work_id, control);
    assert.equal(resumedSaved.items[0].phase, 'PENDING');
    assert.equal(resumedSaved.items[1].phase, 'FAILED', 'a previously completed failure must not be retried when resuming a paused batch');
    await internal.advanceWorkItems(store.precisionWork(stoppedSaved.work_id));
    assert.equal(store.precisionWork(stoppedSaved.work_id).items[0].phase, 'SUBMITTING');
    assert.equal(extraRequests, 0);
    const submissionWork = structuredClone(finished);
    submissionWork.work_id = 'e'.repeat(64); submissionWork.phase = 'RUNNING'; submissionWork.items[0].phase = 'SUBMITTING';
    submissionWork.items[0].task_ids = {}; submissionWork.items[0].evaluator_digest = 'new'; submissionWork.items[0].package_digest = 'package-digest';
    const existingTask = 'testing:99999999-1111-8111-8111-111111111111';
    Object.assign(fakeTesting, { start: async () => { throw new Error('response lost'); }, requestStatus: () => ({ state: 'CREATED', task_id: existingTask }) });
    store.createPrecisionWork(submissionWork);
    await internal.advanceWorkItems(store.precisionWork(submissionWork.work_id));
    assert.equal(store.precisionWork(submissionWork.work_id).items[0].task_ids[baseline], existingTask);
    const overlapWork = structuredClone(finished);
    overlapWork.work_id = '7'.repeat(64); overlapWork.phase = 'RUNNING'; overlapWork.items[0].phase = 'RUNNING';
    overlapWork.items[0].results = {}; overlapWork.items[0].message = 'Runner fixture waiting';
    overlapWork.items[1] = { ...overlapWork.items[1], phase: 'PENDING', task_ids: {}, repair_ids: {}, results: {}, analysis: {},
      plan: { ...ref, target_id: 'second-target' }, code_generation_id: undefined, plan_generation_id: undefined, evaluator_digest: undefined, package_digest: undefined };
    overlapWork.groups = [{ title: 'First', rationale: 'First group', mapping_ids: ['first'] }, { title: 'Second', rationale: 'Second group', mapping_ids: ['second'] }];
    internal.getRepair = () => ({ phase: 'WAITING', message: 'Runner fixture waiting' });
    store.createPrecisionWork(overlapWork);
    await internal.advanceWorkItems(store.precisionWork(overlapWork.work_id));
    assert.equal(store.precisionWork(overlapWork.work_id).items[1].phase, 'PLAN');
    assert.equal(store.precisionWork(overlapWork.work_id).items[0].phase, 'RUNNING');
  } finally { await f.close(); }
});


test('reading a historical precision report never promotes evaluator PASS to a cross-library pass', async () => {
  const fixture = await startWebFixture();
  try {
    const project = fixture.projects.add({ name: 'Legacy precision', repository_root: fixture.repo, config_path: fixture.configPath });
    const dir = path.join(fixture.dataDir, 'precision-agent', project.project_id);
    fs.mkdirSync(dir, { recursive: true });
    const filename = path.join(dir, 'batch-old.json');
    const old = { schema_version: 1, batch_id: 'old', project_id: project.project_id, logical_api: 'fixture', mapping_id: 'old',
      created_at: '', updated_at: '', status: 'SUCCEEDED', inventory_digest: '', plan: { package_id: 'p', package_version: '1', target_id: 't' },
      tasks: [{ task_id: 't', asset_id: 'a', library_name: 'fixture', status: 'SUCCEEDED', summary: { correctness: { status: 'PASSED' } } }],
      facts: { completed: 1, failed: 0, unknown: 0, total: 1 }, limitations: [], markdown: 'old potentially misleading text' };
    fs.writeFileSync(filename, JSON.stringify(old));
    const service = new PrecisionAgentService(fixture.dataDir, fixture.projects, fixture.testing);
    const report = service.getBatch(project.project_id, 'old');
    assert.match(report.markdown, /\| fixture \| SUCCEEDED \| UNVERIFIED \| PASSED \|/);
    assert.equal(report.tasks[0].summary?.cross_library_correctness?.status, 'UNVERIFIED');
    assert.equal(JSON.parse(fs.readFileSync(filename, 'utf8')).markdown, old.markdown);
  } finally { await fixture.close(); }
});
