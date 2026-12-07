import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { PrecisionAgentService } from '../src/application/precision-agent-service.js';
import { TestingStore } from '../src/storage/testing-store.js';
import { startWebFixture } from './web-fixture.js';

const control = { database_id: 'control', data_root_id: 'data' };
const id = 'a'.repeat(64);
const experimentId = `precision-library-load:${id}`;
const runnerStore = '11111111-1111-4111-8111-111111111111';
const now = '2026-01-01T00:00:00.000Z';
function deferred<T>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>(done => { resolve = done; }), resolve: (value: T) => resolve(value) };
}
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-orchestration-'));
  let verifyCount = 0;
  const assets = { get: (asset: string) => ({ name: asset, state: 'READY', sha256: `digest-${asset}` }),
    verify: async (asset: string) => { verifyCount++; return assets.get(asset); } };
  const projects = { get: () => ({ project_id: 'project' }), machines: { resolve: () => ({ runner: { token: 'fixture' } }) },
    validationAssets: { generations: { list: () => [], get: () => ({ status: 'CANCELLED' }), cancel: () => {} } } };
  const testing: any = { assets, requestStatus: () => ({ state: 'NOT_FOUND' }) };
  const service = new PrecisionAgentService(root, projects as never, testing as never);
  const worker = service as any;
  worker.preparationControl = () => control;
  worker.preparationConfiguration = () => 'config';
  worker.workSnapshot = () => ({ inventory: { digest: 'inventory' }, mappings: [{ mapping_id: 'mapping', state: 'CONFIRMED' }] });
  const store = new TestingStore(root);
  function work(override: Record<string, unknown> = {}) {
    return store.createPrecisionWork({ schema_version: 1, work_id: id, request_id: 'work', input_digest: 'input', control_identity: control,
      project_id: 'project', machine_id: 'machine', branch: 'main', source_commit: null, configuration_digest: 'config',
      inventory_id: 'inventory', inventory_digest: 'inventory', candidate_asset_id: 'candidate', asset_ids: ['candidate', 'baseline'],
      asset_digests: { candidate: 'digest-candidate', baseline: 'digest-baseline' }, baseline_asset_ids: ['baseline'], model: 'offline',
      phase: 'RUNNING', approved_at: now, message: '', items: [{ mapping_id: 'mapping', function_name: 'example', phase: 'PENDING',
        message: '', task_ids: {}, repair_ids: {}, analysis: {}, results: {} }], events: [], created_at: now, updated_at: now, ...override } as never);
  }
  return { root, projects, service, worker, store, assets, testing, work, verifies: () => verifyCount, close: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('paused reconciliation reads task state only and cancels a late claimed request', () => {
  const f = fixture();
  try {
    f.work({ phase: 'STOPPED', stop_requested: true, stopped_from: 'RUNNING', report: { text: '1 ULP', model: 'fixture', created_at: now },
      items: [{ mapping_id: 'mapping', function_name: 'example', phase: 'SUBMITTING', message: '', task_ids: {}, repair_ids: {}, analysis: {},
        results: { previous: { task_id: 'large-capture' } } }] });
    let claimed = false, reads = 0, cancellations = 0, captures = 0;
    const task = { request_control_identity: control, execution: { status: 'RUNNING', cancel_requested: false } };
    f.testing.requestStatus = () => claimed ? { state: 'CREATED', task_id: 'late' } : { state: 'NOT_FOUND' };
    f.testing.localTask = () => { reads++; return task; };
    f.testing.localDetails = () => { captures++; throw new Error('full capture must not be read'); };
    f.testing.cancel = async () => { cancellations++; task.execution.cancel_requested = true; };
    for (let n = 0; n < 3; n++) f.worker.stopWorkState(id, control);
    assert.equal(reads, 0);
    claimed = true;
    for (let n = 0; n < 3; n++) f.worker.stopWorkState(id, control);
    assert.equal(reads, 3);
    assert.equal(captures, 0);
    assert.equal(cancellations, 1);
    assert.deepEqual(f.store.precisionWork(id).paused_task_ids, ['late']);
    const response = f.service.stopWork(id, control);
    assert.equal(captures, 1, 'public stop still validates historical ULP claims');
    assert.match(response.report_warning ?? '', /ULP/);
  } finally { f.close(); }
});

test('pending Runner reconciliation hashes no packages until the preflight passes its gate', async () => {
  const f = fixture();
  try {
    f.work({ library_load_preflight: { state: 'IN_FLIGHT', experiment_id: experimentId, submission_attempted: true,
      runner_store_instance_id: runnerStore, message: 'submitted' } });
    let reads = 0, executions = 0;
    f.worker.libraryPreflight = async () => { throw new Error('must not submit again'); };
    f.worker.libraryPreflightReconcile = async () => ++reads < 4 ? null : { ok: true, experiment_id: experimentId, checked_assets: ['candidate', 'baseline'] };
    f.worker.advanceWorkItems = async () => { assert.equal(f.verifies(), 2); executions++; };
    for (let n = 0; n < 3; n++) await f.worker.advanceWorkStep(id, new AbortController().signal);
    assert.equal(f.verifies(), 0);
    assert.equal(executions, 0);
    await f.worker.advanceWorkStep(id, new AbortController().signal);
    assert.equal(f.verifies(), 2);
    assert.equal(executions, 1);
    assert.ok(f.store.precisionWork(id).library_load_preflight?.confirmed_at);
  } finally { f.close(); }
});

test('two service instances do not submit the same in-flight preflight twice', async () => {
  const f = fixture(), entered = deferred<void>(), release = deferred<void>();
  try {
    f.work();
    const other = new PrecisionAgentService(f.root, f.projects as never, f.testing as never) as any;
    other.preparationControl = () => control; other.preparationConfiguration = () => 'config'; other.workSnapshot = f.worker.workSnapshot;
    let submissions = 0, executions = 0;
    f.worker.libraryPreflight = async (input: any) => {
      submissions++; input.onSubmission(runnerStore); entered.resolve(); await release.promise;
      return { ok: true, experiment_id: experimentId, checked_assets: ['candidate', 'baseline'] };
    };
    other.libraryPreflight = async () => { submissions++; throw new Error('duplicate submission'); };
    other.libraryPreflightReconcile = async () => null;
    f.worker.advanceWorkItems = async () => { executions++; };
    other.advanceWorkItems = async () => { executions++; };
    const first = f.worker.advanceWorkStep(id, new AbortController().signal);
    await entered.promise;
    await other.advanceWorkStep(id, new AbortController().signal);
    assert.equal(submissions, 1);
    assert.equal(executions, 0);
    release.resolve(); await first;
    assert.equal(submissions, 1);
    assert.equal(executions, 1);
  } finally { release.resolve(); f.close(); }
});

test('preflight failure or changed content never starts model planning or execution', async () => {
  for (const failure of ['load', 'changed'] as const) {
    const f = fixture();
    try {
      f.work({ phase: failure === 'load' ? 'PLANNING' : 'RUNNING' });
      let executions = 0;
      f.worker.advanceWorkItems = async () => { executions++; };
      f.worker.libraryPreflight = async () => failure === 'load'
        ? { ok: false, experiment_id: experimentId, message: 'broken package' }
        : { ok: true, experiment_id: experimentId, checked_assets: ['candidate', 'baseline'] };
      if (failure === 'changed') f.assets.verify = async () => { throw new Error('content changed'); };
      await f.worker.advanceWorkStep(id, new AbortController().signal);
      assert.equal(executions, 0);
      const result = f.store.precisionWork(id);
      assert.equal(result.phase, failure === 'load' ? 'FAILED' : 'UNKNOWN');
      assert.match(result.message, failure === 'load' ? /broken package/ : /content changed/);
    } finally { f.close(); }
  }
});

test('approval waits for the original preflight and a fresh content check', async () => {
  const f = fixture();
  try {
    f.work({ phase: 'AWAITING_APPROVAL', mapping_digests: { mapping: 'digest' }, groups: [{ title: 'group', rationale: '', mapping_ids: ['mapping'] }],
      library_load_preflight: { state: 'IN_FLIGHT', experiment_id: experimentId, submission_attempted: true,
        runner_store_instance_id: runnerStore, message: 'pending' } });
    await assert.rejects(f.service.approveWork(id, control), /预检尚未通过/);
    let submissions = 0;
    f.worker.libraryPreflight = async () => { submissions++; throw new Error('must not resubmit'); };
    f.worker.libraryPreflightReconcile = async () => ({ ok: true, experiment_id: experimentId, checked_assets: ['candidate', 'baseline'] });
    await f.worker.advanceWorkStep(id, new AbortController().signal);
    assert.equal(f.store.precisionWork(id).phase, 'AWAITING_APPROVAL');
    assert.equal(f.verifies(), 2);
    assert.equal((await f.service.approveWork(id, control)).phase, 'RUNNING');
    assert.equal(f.verifies(), 4, 'approval rechecks current content');
    assert.equal(submissions, 0);
  } finally { f.close(); }
});

test('milestones are deduplicated, time-stamped and cannot advance after pause', async () => {
  const f = fixture();
  const started = deferred<void>(), release = deferred<void>();
  try {
    f.work({ phase: 'PLANNING', approved_at: undefined });
    let callback: (message: string) => void = () => {}, submit: (store: string) => void = () => {};
    f.worker.libraryPreflight = async (input: any) => {
      callback = input.onProgress; submit = input.onSubmission;
      callback('正在探测目标 Runner。'); callback('正在探测目标 Runner。');
      started.resolve(); await release.promise;
      return { ok: true, experiment_id: experimentId, checked_assets: ['candidate', 'baseline'] };
    };
    const step = f.worker.advanceWork(id);
    await started.promise;
    let record = f.store.precisionWork(id);
    assert.equal(record.events.filter(event => event.message === '正在探测目标 Runner。').length, 1);
    assert.ok(record.library_load_preflight?.started_at);
    f.service.stopWork(id, control);
    callback('已过期的进度');
    assert.throws(() => submit(runnerStore));
    release.resolve(); await step;
    record = f.store.precisionWork(id);
    assert.equal(record.phase, 'STOPPED');
    assert.equal(record.library_load_preflight?.submission_attempted, false);
    assert.ok(!record.events.some(event => event.message === '已过期的进度'));
    await f.service.retryWork(id, control);
    await f.worker.advanceWorkStep(id, new AbortController().signal);
    assert.equal(f.store.precisionWork(id).phase, 'UNKNOWN');
  } finally { release.resolve(); f.close(); }
});

test('completion of an older aborted step cannot stop a newer run or pause', async () => {
  for (const newerPause of [false, true]) {
    const f = fixture(), entered = deferred<void>(), release = deferred<void>();
    try {
      f.work();
      f.worker.advanceWorkStep = async () => { entered.resolve(); await release.promise; };
      const step = f.worker.advanceWork(id);
      await entered.promise;
      f.service.stopWork(id, control);
      assert.ok(f.store.precisionWork(id).pause_request_id);
      f.store.updatePrecisionWork(id, current => {
        current.phase = 'RUNNING'; current.stop_requested = newerPause;
        current.pause_request_id = newerPause ? 'new-pause' : current.pause_request_id;
        current.message = 'newer run'; return true;
      });
      release.resolve(); await step;
      const current = f.store.precisionWork(id);
      assert.equal(current.phase, 'RUNNING');
      assert.equal(current.stop_requested, newerPause);
      assert.equal(current.message, 'newer run');
      if (newerPause) assert.equal(current.pause_request_id, 'new-pause');
    } finally { release.resolve(); f.close(); }
  }
});

test('independent package checks overlap with a bounded number of readers', async t => {
  const f = fixture();
  try {
    const work = f.work();
    let active = 0, peak = 0;
    f.assets.verify = async asset => {
      active++; peak = Math.max(peak, active);
      await delay(100);
      active--; return f.assets.get(asset);
    };
    const serialStart = performance.now();
    for (const asset of work.asset_ids) await f.assets.verify(asset);
    const serialMs = performance.now() - serialStart;
    peak = 0;
    const parallelStart = performance.now();
    await f.worker.checkWorkIdentity(work);
    const parallelMs = performance.now() - parallelStart;
    assert.equal(peak, 2);
    t.diagnostic(`offline simulated package reads: serial ${serialMs.toFixed(0)} ms, orchestration ${parallelMs.toFixed(0)} ms`);
  } finally { f.close(); }
});

test('a waiting model permits only independent-group asset preparation, and pause discards a late lookup', async () => {
  const f = await startWebFixture();
  try {
    f.precisionAgent.stopBackground();
    const project = f.projects.add({ name: 'offline orchestration', repository_root: f.repo, config_path: f.configPath });
    const service = new PrecisionAgentService(f.dataDir, f.projects, f.testing);
    const worker = service as any, identity = f.controlIdentity.current(), store = new TestingStore(f.dataDir);
    worker.preparationControl = () => identity; worker.checkWorkIdentity = async () => {};
    const validation = f.projects.validationAssets as any;
    validation.generations.get = () => ({ status: 'RUNNING', message: 'drafting', model: { request_count: 1 } });
    let modelStarts = 0, lookups = 0;
    validation.startGeneration = async () => { modelStarts++; throw new Error('must not start another model'); };
    const plan = { package_id: 'p', package_version: '1', target_id: 'second' };
    f.projects.validationPlans = async () => { lookups++; return { plans: [{ current: true, selection: plan }] } as never; };
    const row = (mapping: string, phase: string) => ({ mapping_id: mapping, function_name: mapping, phase, message: '', task_ids: {}, repair_ids: {}, analysis: {}, results: {} });
    const work = { schema_version: 1, work_id: id, request_id: 'work', input_digest: 'input', control_identity: identity,
      project_id: project.project_id, machine_id: 'machine', branch: 'main', source_commit: null, configuration_digest: 'config',
      inventory_id: 'inventory', inventory_digest: 'inventory', asset_ids: [], asset_digests: {}, baseline_asset_ids: ['baseline'],
      model: 'fixture', phase: 'RUNNING', message: '', groups: [{ title: 'one', rationale: '', mapping_ids: ['first'] },
        { title: 'two', rationale: '', mapping_ids: ['second'] }], items: [{ ...row('first', 'PLAN'), plan: { ...plan, target_id: 'first' }, plan_generation_id: 'generation' }, row('second', 'PENDING')],
      events: [], created_at: now, updated_at: now };
    store.createPrecisionWork(work as never);
    await worker.advanceWorkItems(store.precisionWork(id));
    assert.deepEqual(store.precisionWork(id).items[1].plan, plan);
    await worker.advanceWorkItems(store.precisionWork(id));
    assert.equal(modelStarts, 0);
    assert.equal(lookups, 1);
    const sameGroup = structuredClone(work); sameGroup.work_id = 'b'.repeat(64);
    sameGroup.groups = [{ title: 'one', rationale: '', mapping_ids: ['first', 'second'] }];
    store.createPrecisionWork(sameGroup as never);
    await worker.advanceWorkItems(store.precisionWork(sameGroup.work_id));
    assert.equal(lookups, 1, 'the same group still waits for its representative');
    const sameTarget = structuredClone(work); sameTarget.work_id = 'e'.repeat(64);
    sameTarget.items[0] = { ...row('first', 'RUNNING'), plan, task_ids: { baseline: 'task' }, repair_ids: { baseline: 'repair' } } as never;
    sameTarget.items[1] = { ...row('second', 'PENDING'), plan } as never;
    worker.getRepair = () => ({ phase: 'WAITING', message: 'Runner waiting' });
    store.createPrecisionWork(sameTarget as never);
    await worker.advanceWorkItems(store.precisionWork(sameTarget.work_id));
    assert.equal(store.precisionWork(sameTarget.work_id).items[1].phase, 'PENDING');
    assert.equal(modelStarts, 0, 'shared evaluator remains untouched while the original interface runs');
    const paused = structuredClone(work); paused.work_id = 'c'.repeat(64); store.createPrecisionWork(paused as never);
    const entered = deferred<void>(), release = deferred<void>();
    f.projects.validationPlans = async () => { entered.resolve(); await release.promise; return { plans: [{ current: true, selection: plan }] } as never; };
    const abort = new AbortController();
    const step = worker.advanceWorkItems(store.precisionWork(paused.work_id), abort.signal);
    await entered.promise; abort.abort(); release.resolve(); await step;
    assert.equal(store.precisionWork(paused.work_id).items[1].plan, undefined);
    assert.equal(modelStarts, 0);
  } finally { await f.close(); }
});

test('a cancelled analysis cannot restore over a newer checkpoint or different result', async () => {
  const f = await startWebFixture();
  try {
    f.precisionAgent.stopBackground();
    const project = f.projects.add({ name: 'analysis checkpoint', repository_root: f.repo, config_path: f.configPath });
    const identity = f.controlIdentity.current(), store = new TestingStore(f.dataDir);
    for (const [index, change] of ['new-attempt', 'new-result', 'resumed'].entries()) {
      const workId = String(index + 1).repeat(64), entered = deferred<void>(), release = deferred<void>();
      let analyzes = 0;
      const testing = { get: async () => { entered.resolve(); await release.promise; return {}; },
        analyze: async () => { analyzes++; throw new Error('must not dispatch'); } };
      const service = new PrecisionAgentService(f.dataDir, f.projects, testing as never), worker = service as any;
      worker.preparationControl = () => identity; worker.checkWorkIdentity = async () => {};
      const results = { base: { task_id: 'original', repair_status: 'SUCCEEDED', execution_status: 'SUCCEEDED', summary: {} } };
      store.createPrecisionWork({ schema_version: 1, work_id: workId, request_id: 'work', input_digest: 'input', control_identity: identity,
        project_id: project.project_id, machine_id: 'machine', branch: 'main', source_commit: null, configuration_digest: 'config',
        inventory_id: 'inventory', inventory_digest: 'inventory', asset_ids: [], asset_digests: {}, baseline_asset_ids: ['base'], model: 'fixture',
        phase: 'RUNNING', message: '', items: [{ mapping_id: 'first', function_name: 'first', phase: 'ANALYZING', message: '', task_ids: {},
          repair_ids: {}, analysis: { base: 'PENDING' }, results }, { mapping_id: 'other', function_name: 'other', phase: 'COMPLETED',
          message: 'original', task_ids: {}, repair_ids: {}, analysis: {}, results: {} }], events: [], created_at: now, updated_at: now } as never);
      const abort = new AbortController();
      const step = worker.advanceWorkItems(store.precisionWork(workId), abort.signal);
      await entered.promise;
      const oldAttempt = store.precisionWork(workId).items[0].analysis_attempts?.base;
      assert.ok(oldAttempt);
      store.updatePrecisionWork(workId, current => {
        current.phase = change === 'resumed' ? 'RUNNING' : 'STOPPED';
        current.stop_requested = change !== 'resumed';
        current.message = 'newer state';
        current.items[1].message = 'other item changed';
        if (change === 'new-result') current.items[0].results.base.task_id = 'replacement';
        else current.items[0].analysis_attempts!.base = 'newer-attempt';
        return true;
      });
      abort.abort(); release.resolve(); await step;
      const current = store.precisionWork(workId);
      assert.equal(current.phase, change === 'resumed' ? 'RUNNING' : 'STOPPED');
      assert.equal(current.stop_requested, change !== 'resumed');
      assert.equal(current.message, 'newer state');
      assert.equal(current.items[1].message, 'other item changed');
      assert.equal(current.items[0].analysis.base, 'RUNNING');
      assert.equal(current.items[0].analysis_attempts?.base, change === 'new-result' ? oldAttempt : 'newer-attempt');
      assert.equal(analyzes, 0);
    }
  } finally { await f.close(); }
});
