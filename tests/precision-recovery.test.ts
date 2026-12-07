import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PrecisionAgentService } from '../src/application/precision-agent-service.js';
import { checkPrecisionLibraries, reconcilePrecisionLibraryPreflight } from '../src/application/precision-library-preflight.js';
import { TestingStore } from '../src/storage/testing-store.js';

const control = { database_id: 'control', data_root_id: 'data' };
const storeId = '11111111-1111-4111-8111-111111111111';
const workId = 'a'.repeat(64);
const experimentId = `precision-library-load:${workId}`;
const now = '2026-01-01T00:00:00.000Z';
const selection = { inventory_id: 'inventory', mapping_id: 'mapping', asset_ids: ['candidate', 'baseline'],
  baseline_asset_ids: ['baseline'], candidate_asset_id: 'candidate' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function fixture(testing: Record<string, unknown> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-precision-recovery-'));
  const generations = { list: () => [], get: () => ({ status: 'CANCELLED' }), cancel: () => {} };
  const projects = { get: () => ({ project_id: 'project' }), validationAssets: { generations },
    machines: { resolve: () => ({ runner: { endpoint: 'http://127.0.0.1', token: 'fixture', request_timeout_ms: 1000 }, target: { workspace_root: '/runner' } }) } };
  const service = new PrecisionAgentService(root, projects as never, testing as never);
  const internal = service as any;
  internal.preparationControl = () => control;
  internal.preparationConfiguration = () => 'config';
  internal.checkWorkIdentity = async () => {};
  const store = new TestingStore(root);
  function work(override: Record<string, unknown> = {}) {
    return store.createPrecisionWork({ schema_version: 1, work_id: workId, request_id: 'work', input_digest: 'digest', control_identity: control,
      project_id: 'project', machine_id: 'machine', branch: 'main', source_commit: null, configuration_digest: 'config', ...selection,
      inventory_digest: 'digest', asset_digests: {}, model: 'offline', phase: 'RUNNING', message: '', approved_at: now,
      items: [{ mapping_id: 'mapping', function_name: 'example', phase: 'RUNNING', message: '', task_ids: {}, repair_ids: {}, analysis: {}, results: {} }],
      events: [], created_at: now, updated_at: now, ...override } as never);
  }
  return { root, service, internal, store, projects, work, close: () => fs.rmSync(root, { recursive: true, force: true }) };
}
function task(id: string, status: string, failure: unknown = null) {
  return { task_id: id, request_control_identity: control,
    input: { analysis_project_id: 'project', machine_id: 'machine', mode: 'correctness',
      plan: { package_id: 'p', package_version: '1', target_id: 't' },
      candidate: { kind: 'binary', asset_id: 'candidate' }, baseline: { kind: 'binary', asset_id: 'baseline' } },
    plan: { evaluator: { digest: 'v1' }, cases: [] }, machine: { runner_store_instance_id: storeId },
    execution: { status, phase: status, cancel_requested: false, submission_attempted: true, failure } };
}
const stoppedQueue = { released_at: now, stop_confirmation: { reviewer: 'fixture', reason: 'stopped', confirmed_at: now } };

test('load preflight persists the original Runner identity before submission', async () => {
  let pinned = '';
  const client = {
    probe: async () => ({ health: { store_instance_id: storeId, resource_enforcement: 'REQUIRED', capabilities: {
      store_identity_guard: 1, controlled_validation: 1, exclusive_queue: 1, source_archive_upload: 1, input_preflight_resources_v1: 1 } },
    machine: { cpu_topology: { online_cpus: '0' } } }),
    bindStoreIdentity: (id: string) => assert.equal(id, storeId),
    submitExperiment: async () => { assert.equal(pinned, storeId); return { experiment_id: experimentId }; },
    getExperiment: async () => ({ experiment_id: experimentId, task_id: workId, status: 'SUCCEEDED', queue: { released_at: now } }),
    getCommandExecutions: async () => ({ experiment_id: experimentId, command_executions: [{ step: 'EVALUATOR_SETUP', sequence: 0,
      exit_code: 0, timed_out: false, cancelled: false, stdout: 'LOAD_OK\n', stderr: '' }] }),
    cancelExperiment: async () => ({ experiment_id: experimentId }),
  };
  const result = await checkPrecisionLibraries({ workId, experimentId, assetIds: ['candidate'], digests: { candidate: 'digest' },
    machine: { runner: { poll_interval_ms: 250 }, target: { workspace_root: '/runner' } } as never,
    assets: { verify: async () => ({ name: 'candidate', state: 'READY', entry_path: 'lib.so', sha256: 'digest',
      files: [{ path: 'lib.so', sha256: 'digest', bytes: 1 }] }), filesRoot: () => '/fixture' } as never,
    client: client as never, stage: (async () => ({})) as never, signal: new AbortController().signal,
    onSubmission: identity => { pinned = identity; } });
  assert.equal(result.ok, true);
});

test('reconciliation reads only the original guarded experiment and waits for queue release', async () => {
  let status = 'RUNNING', released: string | null = null, wrong = false;
  const calls: string[] = [];
  const client = {
    bindStoreIdentity: (id: string) => { calls.push(`bind:${id}`); },
    getExperiment: async (id: string) => { calls.push(`status:${id}`); return { experiment_id: id, task_id: wrong ? 'other' : workId,
      status, queue: { released_at: released } }; },
    getCommandExecutions: async (id: string) => { calls.push(`commands:${id}`); return { experiment_id: id, command_executions: [{
      experiment_id: id, step: 'EVALUATOR_SETUP', sequence: 0, exit_code: 0, timed_out: false, cancelled: false, stdout: 'LOAD_OK\n', stderr: '' }] }; },
  };
  const input = { workId, experimentId, assetIds: ['candidate'], assetNames: ['Candidate'], runnerStoreInstanceId: storeId,
    machine: {} as never, signal: new AbortController().signal, client: client as never };
  assert.equal(await reconcilePrecisionLibraryPreflight(input), null);
  status = 'SUCCEEDED';
  assert.equal(await reconcilePrecisionLibraryPreflight(input), null);
  released = now;
  assert.deepEqual(await reconcilePrecisionLibraryPreflight(input), { ok: true, experiment_id: experimentId, checked_assets: ['candidate'] });
  wrong = true;
  await assert.rejects(reconcilePrecisionLibraryPreflight(input), /身份不一致/);
  assert.equal(calls.filter(call => call.startsWith('commands:')).length, 1);
  assert.equal(calls.filter(call => call === `bind:${storeId}`).length, 4);
});

test('reconciliation preserves SIGILL and rejects command records from another experiment', async () => {
  let commandId = experimentId;
  const client = { bindStoreIdentity: () => {}, getExperiment: async () => ({ experiment_id: experimentId, task_id: workId,
    status: 'FAILED', failure: null, queue: { released_at: now } }),
    getCommandExecutions: async () => ({ experiment_id: experimentId, command_executions: [{ experiment_id: commandId, step: 'EVALUATOR_SETUP',
      sequence: 0, exit_code: 132, timed_out: false, cancelled: false, stdout: '', stderr: '' }] }) };
  const input = { workId, experimentId, assetIds: ['candidate'], assetNames: ['Candidate'], runnerStoreInstanceId: storeId,
    machine: {} as never, signal: new AbortController().signal, client: client as never };
  const result = await reconcilePrecisionLibraryPreflight(input);
  assert.equal(result?.ok, false);
  assert.equal(result && !result.ok && result.illegal_instruction, true);
  assert.equal(result && !result.ok && result.failed_asset_id, 'candidate');
  commandId = 'another-experiment';
  await assert.rejects(reconcilePrecisionLibraryPreflight(input), /日志身份不一致/);
});

test('restarted work reconciles an in-flight load probe without submitting again', async () => {
  const testing = { assets: { get: (id: string) => ({ name: id }) } };
  const f = fixture(testing);
  try {
    f.work({ library_load_preflight: { state: 'IN_FLIGHT', experiment_id: experimentId, submission_attempted: true,
      runner_store_instance_id: storeId, message: 'submitted' } });
    let reads = 0;
    f.internal.libraryPreflight = async () => { throw new Error('must not submit again'); };
    f.internal.libraryPreflightReconcile = async (input: any) => {
      reads++;
      assert.equal(input.runnerStoreInstanceId, storeId);
      assert.equal(input.experimentId, experimentId);
      return reads === 1 ? null : { ok: false, experiment_id: experimentId, message: 'SIGILL', failed_asset_id: 'candidate', illegal_instruction: true };
    };
    await f.internal.advanceWorkStep(workId, new AbortController().signal);
    assert.equal(f.store.precisionWork(workId).phase, 'RUNNING');
    assert.match(f.store.precisionWork(workId).message, /等待执行结束/);
    await f.internal.advanceWorkStep(workId, new AbortController().signal);
    const saved = f.store.precisionWork(workId);
    assert.equal(saved.phase, 'FAILED');
    assert.equal(saved.library_load_preflight?.illegal_instruction, true);
    assert.equal(saved.library_load_preflight?.runner_store_instance_id, storeId);
    assert.equal(reads, 2);
  } finally { f.close(); }
});

test('legacy load probe without a pinned Runner identity remains unknown', async () => {
  const f = fixture({ assets: { get: (id: string) => ({ name: id }) } });
  try {
    f.work({ library_load_preflight: { state: 'IN_FLIGHT', experiment_id: experimentId, submission_attempted: true, message: '' } });
    f.internal.libraryPreflightReconcile = async () => { throw new Error('must not query a guessed Runner'); };
    await f.internal.advanceWorkStep(workId, new AbortController().signal);
    assert.equal(f.store.precisionWork(workId).phase, 'UNKNOWN');
    assert.match(f.store.precisionWork(workId).message, /数据库身份/);
  } finally { f.close(); }
});

test('identical concurrent resumes share one operation and archive a report once', async () => {
  const f = fixture();
  try {
    f.work({ phase: 'PARTIAL', groups: [], report: { text: 'prior report', model: 'offline', created_at: now },
      items: [{ mapping_id: 'mapping', function_name: 'example', phase: 'FAILED', message: '', task_ids: {}, repair_ids: {},
        analysis: { baseline: 'FAILED' }, results: { baseline: { task_id: 'saved' } } }] });
    const gate = deferred<void>();
    let checks = 0;
    f.internal.checkWorkIdentity = async () => { checks++; await gate.promise; };
    const first = f.service.retryWork(workId, control);
    const second = f.service.retryWork(workId, control);
    await assert.rejects(f.service.retryWork(workId, control, ['mapping']), /不同范围/);
    gate.resolve();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(checks, 1);
    assert.equal(a.phase, 'RUNNING');
    assert.deepEqual(a, b);
    assert.equal(a.report_history?.length, 1);
    assert.equal((await f.service.retryWork(workId, control)).phase, 'RUNNING');
    assert.equal(f.store.precisionWork(workId).report_history?.length, 1);
  } finally { f.close(); }
});

test('a later pause cannot be overwritten by an earlier resume still checking identity', async () => {
  const testing = { requestStatus: () => ({ state: 'NOT_FOUND' }), localTask: () => { throw new Error('no active task'); } };
  const f = fixture(testing);
  try {
    f.work({ phase: 'PARTIAL', groups: [], items: [{ mapping_id: 'mapping', function_name: 'example', phase: 'FAILED', message: '',
      task_ids: {}, repair_ids: {}, analysis: {}, results: {} }] });
    const gate = deferred<void>();
    f.internal.checkWorkIdentity = async () => gate.promise;
    const resume = f.service.retryWork(workId, control);
    f.store.updatePrecisionWork(workId, current => { current.phase = 'RUNNING'; return true; });
    assert.equal(f.service.stopWork(workId, control).phase, 'STOPPED');
    gate.resolve();
    await assert.rejects(resume, /状态已变化/);
    assert.equal(f.store.precisionWork(workId).phase, 'STOPPED');
    assert.equal(f.store.precisionWork(workId).stop_requested, true);
  } finally { f.close(); }
});

test('a repair claimed after pause is reconciled and cancelled', async () => {
  const original = task('original', 'FAILED'), replacement = task('replacement', 'RUNNING');
  const gate = deferred<void>(), started = deferred<void>();
  let claimed = false;
  const cancelled: string[] = [];
  const testing = { list: () => [original], get: async () => ({ task: original, measurements: [], commands: [], summary: {} }),
    requestStatus: () => claimed ? { state: 'CREATED', task_id: replacement.task_id } : { state: 'NOT_FOUND' },
    localTask: (id: string) => id === replacement.task_id ? replacement : original,
    start: async () => { started.resolve(); await gate.promise; claimed = true; return replacement; },
    cancel: async (id: string) => { cancelled.push(id); replacement.execution.cancel_requested = true; } };
  const f = fixture(testing);
  try {
    const repair = f.service.startRepair(original.task_id, 'project', selection, control, undefined, workId);
    f.store.updatePrecisionRepair(repair.repair_id, current => { current.phase = 'SUBMITTING'; current.next_request_id = 'next'; current.next_input = original.input as never; return true; });
    f.work({ items: [{ mapping_id: 'mapping', function_name: 'example', phase: 'RUNNING', message: '',
      task_ids: { baseline: original.task_id }, repair_ids: { baseline: repair.repair_id }, analysis: {}, results: {} }] });
    const advancing = f.internal.advanceRepair(repair.repair_id);
    await started.promise;
    assert.equal(f.service.stopWork(workId, control).phase, 'STOPPED');
    assert.deepEqual(cancelled, []);
    gate.resolve();
    await advancing;
    assert.deepEqual(cancelled, [replacement.task_id]);
    assert.deepEqual(f.service.getRepair(repair.repair_id, control).task_ids, [original.task_id, replacement.task_id]);
    assert.ok(f.store.precisionWork(workId).paused_task_ids?.includes(replacement.task_id));
  } finally { f.close(); }
});

test('a lost repair submission response attaches the existing request', async () => {
  const original = task('original', 'FAILED');
  let claimed = false, starts = 0;
  const testing = { list: () => [original], get: async () => ({ task: original, measurements: [], commands: [], summary: {} }),
    requestStatus: () => claimed ? { state: 'CREATED', task_id: 'replacement' } : { state: 'NOT_FOUND' },
    start: async () => { starts++; claimed = true; throw new Error('response lost'); } };
  const f = fixture(testing);
  try {
    const repair = f.service.startRepair(original.task_id, 'project', selection, control);
    f.store.updatePrecisionRepair(repair.repair_id, current => { current.phase = 'SUBMITTING'; current.next_request_id = 'next'; current.next_input = original.input as never; return true; });
    await f.internal.advanceRepair(repair.repair_id);
    assert.equal(starts, 1);
    assert.deepEqual(f.service.getRepair(repair.repair_id, control).task_ids, ['original', 'replacement']);
    assert.equal(f.service.getRepair(repair.repair_id, control).phase, 'WAITING');
  } finally { f.close(); }
});

test('after restart a paused unknown repair reconciles and cancels its claimed request', async () => {
  const original = task('original', 'UNKNOWN'), replacement = task('replacement', 'RUNNING');
  const cancelled: string[] = [], done = deferred<void>();
  const testing = { list: () => [original], requestStatus: () => ({ state: 'CREATED', task_id: replacement.task_id }),
    localTask: (id: string) => id === replacement.task_id ? replacement : original,
    cancel: async (id: string) => {
      cancelled.push(id);
      (id === replacement.task_id ? replacement : original).execution.cancel_requested = true;
      if (cancelled.includes('original') && cancelled.includes('replacement')) done.resolve();
    } };
  const f = fixture(testing);
  try {
    const repair = f.service.startRepair(original.task_id, 'project', selection, control, undefined, workId);
    f.store.updatePrecisionRepair(repair.repair_id, current => { current.phase = 'UNKNOWN'; current.next_request_id = 'next'; current.next_input = original.input as never; return true; });
    f.work({ phase: 'STOPPED', stop_requested: true, items: [{ mapping_id: 'mapping', function_name: 'example', phase: 'UNKNOWN', message: '',
      task_ids: { baseline: original.task_id }, repair_ids: { baseline: repair.repair_id }, analysis: {},
      results: { baseline: { task_id: original.task_id, repair_status: 'UNKNOWN', execution_status: 'UNKNOWN', summary: {} } } }] });
    f.service.startBackground(() => control);
    await Promise.race([done.promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('cancellation not reconciled')), 3000))]);
    f.service.stopBackground();
    assert.deepEqual(new Set(cancelled), new Set(['original', 'replacement']));
    assert.equal(f.service.getRepair(repair.repair_id, control).phase, 'UNKNOWN');
    assert.equal(f.store.precisionWork(workId).phase, 'STOPPED');
  } finally { f.service.stopBackground(); f.close(); }
});

test('the same stopped setup timeout twice does not start a third Runner job', async () => {
  const failure = { code: 'COMMAND_TIMED_OUT', stage: 'EVALUATOR_SETUP', message: 'timed out' };
  const first = task('first', 'UNKNOWN', failure), second = task('second', 'UNKNOWN', failure);
  let starts = 0;
  const testing = { list: () => [first], get: async (id: string) => ({ task: id === 'first' ? first : second,
    status: { queue: stoppedQueue }, summary: {}, measurements: [], commands: [] }), start: async () => { starts++; } };
  const f = fixture(testing);
  try {
    const repair = f.service.startRepair('first', 'project', selection, control);
    f.store.updatePrecisionRepair(repair.repair_id, current => { current.task_ids.push('second'); return true; });
    await f.internal.advanceRepair(repair.repair_id);
    assert.equal(f.service.getRepair(repair.repair_id, control).phase, 'FAILED');
    assert.match(f.service.getRepair(repair.repair_id, control).message, /再次超时/);
    assert.equal(starts, 0);
  } finally { f.close(); }
});

test('the same harness failure twice stops before another model or Runner call', async () => {
  const failure = { code: 'COMMAND_FAILED', stage: 'CORRECTNESS', message: 'support/test-correctness.py\nIndexError: out of range' };
  const first = task('first', 'FAILED', failure), second = task('second', 'FAILED', failure);
  let starts = 0;
  const testing = { list: () => [first], get: async (id: string) => ({ task: id === 'first' ? first : second,
    summary: {}, measurements: [], commands: [], status: null }), start: async () => { starts++; } };
  const f = fixture(testing);
  try {
    const repair = f.service.startRepair('first', 'project', selection, control);
    f.store.updatePrecisionRepair(repair.repair_id, current => { current.task_ids.push('second'); return true; });
    await f.internal.advanceRepair(repair.repair_id);
    assert.equal(f.service.getRepair(repair.repair_id, control).phase, 'FAILED');
    assert.match(f.service.getRepair(repair.repair_id, control).message, /再次产生相同失败/);
    assert.equal(starts, 0);
  } finally { f.close(); }
});

test('Runner queue position and completed command facts reach repair progress', async () => {
  const original = task('first', 'PENDING');
  const testing = { list: () => [original], get: async () => ({ task: original, summary: {}, measurements: [],
    commands: [{ end_time: now }], status: { current_step: null, queue: { position: 2 } } }) };
  const f = fixture(testing);
  try {
    const repair = f.service.startRepair('first', 'project', selection, control);
    await f.internal.advanceRepair(repair.repair_id);
    assert.match(f.service.getRepair(repair.repair_id, control).message, /队列当前位置 2/);
    assert.match(f.service.getRepair(repair.repair_id, control).message, /已记录 1 条已结束命令/);
  } finally { f.close(); }
});
