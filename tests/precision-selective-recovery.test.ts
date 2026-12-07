import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PrecisionAgentService } from '../src/application/precision-agent-service.js';
import { TestingStore } from '../src/storage/testing-store.js';
import { startWebFixture } from './web-fixture.js';

test('HTTP selective retry resumes failed Sub only and retains paused Add across replay and restart', async () => {
  const f = await startWebFixture();
  f.precisionAgent.stopBackground();
  try {
    const project = f.projects.add({ name: 'selective recovery', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current(), id = 'd'.repeat(64), now = new Date().toISOString();
    const ref = { package_id: 'p', package_version: '1', target_id: 't' };
    const proposal = { expected_digest: 'digest', cases: [], oracle_description: 'fixture', tolerance_rule: 'exact', tolerance_absolute: 0, tolerance_relative: 0 };
    const generation = (generationId: string) => generationId === 'sub-plan' || generationId === 'add-plan'
      ? { generation_id: generationId, status: 'SUCCEEDED', proposal, message: 'ready', model: { request_count: 0, usage: null } }
      : generationId === 'sub-failed' ? { generation_id: generationId, status: 'FAILED', message: 'provider timeout', model: { request_count: 1, usage: null } }
      : generationId === 'add-paused' ? { generation_id: generationId, status: 'CANCELLED', message: 'duplicate reads; paused', model: { request_count: 1, usage: null } }
      : { generation_id: generationId, status: 'RUNNING', message: 'fixture generation', model: { request_count: 1, usage: null } };
    const validation = f.projects.validationAssets as any;
    validation.generations.get = (_project: string, generationId: string) => generation(generationId);
    validation.generations.list = () => [];
    validation.get = () => ({ evaluator_digest: 'digest' });
    const calls: string[] = [];
    validation.startGeneration = async (...args: any[]) => { calls.push(args[9].mapping_id); return { generation_id: 'sub-new' }; };
    const store = new TestingStore(f.dataDir);
    const add = { mapping_id: 'add', function_name: 'Add', phase: 'CODE', message: 'paused after duplicate reads', plan: ref,
      plan_generation_id: 'add-plan', code_generation_id: 'add-paused', task_ids: {}, repair_ids: {}, analysis: {}, results: {} };
    store.createPrecisionWork({ schema_version: 1, work_id: id, request_id: 'fixture', input_digest: 'digest', control_identity: control,
      project_id: project.project_id, machine_id: 'machine', branch: 'main', source_commit: null, configuration_digest: 'config',
      inventory_id: 'inventory', inventory_digest: 'digest', asset_ids: ['candidate', 'baseline'], asset_digests: {}, baseline_asset_ids: ['baseline'],
      candidate_asset_id: 'candidate', model: 'fixture', phase: 'STOPPED', stop_requested: true, stopped_from: 'RUNNING', paused_generation_ids: ['add-paused'],
      groups: [{ title: 'fixture', rationale: '', mapping_ids: ['sub', 'add'] }],
      items: [{ mapping_id: 'sub', function_name: 'Sub', phase: 'FAILED', message: 'provider timeout', plan: ref,
        plan_generation_id: 'sub-plan', code_generation_id: 'sub-failed', task_ids: {}, repair_ids: {}, analysis: {}, results: {} }, add],
      events: [], created_at: now, updated_at: now } as never);
    const internal = f.precisionAgent as any;
    internal.checkWorkIdentity = async () => {};
    internal.preparationControl = () => control;
    const url = `${f.url}/v1/control-identities/${control.database_id}/${control.data_root_id}/precision-agent/work/${id}/retry`;
    const request = (mapping: string, key: string) => fetch(url, { method: 'POST', headers: { authorization: `Bearer ${f.token}`,
      'content-type': 'application/json', 'x-corepilot-control-guard': '1', 'idempotency-key': key }, body: JSON.stringify({ mapping_ids: [mapping] }) });
    const [first, duplicate] = await Promise.all([request('sub', 'sub-resume'), request('sub', 'sub-resume')]);
    assert.equal(first.status, 202, await first.clone().text());
    assert.equal(duplicate.status, 202, await duplicate.clone().text());
    let work = store.precisionWork(id);
    assert.equal(work.phase, 'RUNNING');
    assert.deepEqual(work.active_mapping_ids, ['sub']);
    assert.equal(work.items[0].phase, 'PLAN');
    assert.ok(work.items[0].generation_history?.some(item => item.generation_id === 'sub-failed'));
    assert.deepEqual(work.items[1], add);
    assert.equal(work.retry_requests?.filter(item => item.request_id === 'sub-resume').length, 1);
    assert.deepEqual(calls, []);

    await internal.advanceWorkItems(work);
    work = store.precisionWork(id);
    assert.equal(work.items[0].phase, 'CODE');
    assert.deepEqual(work.items[1], add);
    assert.deepEqual(calls, ['sub']);
    const restarted = new PrecisionAgentService(f.dataDir, f.projects, f.testing) as any;
    restarted.preparationControl = () => control;
    restarted.checkWorkIdentity = async () => {};
    await restarted.advanceWorkItems(work);
    assert.deepEqual(calls, ['sub']);
    assert.deepEqual(store.precisionWork(id).items[1], add);
    store.updatePrecisionWork(id, current => { current.items[0].phase = 'FAILED'; current.items[0].message = 'provider timeout again'; return true; });
    await restarted.advanceWorkItems(store.precisionWork(id));
    work = store.precisionWork(id);
    assert.equal(work.phase, 'STOPPED');
    assert.equal(work.stop_requested, true);
    assert.deepEqual(work.items[1], add);

    const replay = await request('sub', 'sub-resume');
    assert.equal(replay.status, 202, await replay.clone().text());
    assert.equal(store.precisionWork(id).phase, 'STOPPED');
    assert.deepEqual(calls, ['sub']);
    const conflict = await request('add', 'sub-resume');
    assert.equal(conflict.status, 400);
    const addResume = await request('add', 'add-resume');
    assert.equal(addResume.status, 202, await addResume.clone().text());
    work = store.precisionWork(id);
    assert.deepEqual(work.active_mapping_ids, ['add']);
    assert.equal(work.items[0].phase, 'FAILED');
    assert.equal(work.items[0].message, 'provider timeout again');
    assert.deepEqual(work.items[1], add);
    await restarted.advanceWorkItems(work);
    assert.equal(store.precisionWork(id).items[1].phase, 'PLAN');
    assert.ok(store.precisionWork(id).items[1].generation_history?.some(item => item.generation_id === 'add-paused'));
    assert.deepEqual(calls, ['sub']);
    assert.equal(f.modelRequests.inference, 0);
  } finally { await f.close(); }
});

test('an unknown prior generation cannot be turned into a duplicate model request', async () => {
  const f = await startWebFixture();
  f.precisionAgent.stopBackground();
  try {
    const project = f.projects.add({ name: 'uncertain generation', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current(), id = 'e'.repeat(64), now = new Date().toISOString();
    const store = new TestingStore(f.dataDir);
    store.createPrecisionWork({ schema_version: 1, work_id: id, request_id: 'fixture', input_digest: 'digest', control_identity: control,
      project_id: project.project_id, machine_id: 'machine', branch: 'main', source_commit: null, configuration_digest: 'config', inventory_id: 'inventory',
      inventory_digest: 'digest', asset_ids: [], asset_digests: {}, baseline_asset_ids: [], model: 'fixture', phase: 'STOPPED', stop_requested: true,
      stopped_from: 'RUNNING', groups: [{ title: 'fixture', rationale: '', mapping_ids: ['sub'] }],
      items: [{ mapping_id: 'sub', function_name: 'Sub', phase: 'FAILED', message: 'unknown request', code_generation_id: 'unknown',
        task_ids: {}, repair_ids: {}, analysis: {}, results: {} }], events: [], created_at: now, updated_at: now } as never);
    const service = f.precisionAgent as any;
    service.checkWorkIdentity = async () => {};
    (f.projects.validationAssets.generations as any).get = () => ({ status: 'UNKNOWN' });
    await assert.rejects(f.precisionAgent.retryWork(id, control, ['sub'], 'unknown-request'), /尚未确认结束/);
    assert.equal(store.precisionWork(id).phase, 'STOPPED');
    assert.equal(store.precisionWork(id).retry_requests, undefined);
    assert.equal(f.modelRequests.inference, 0);
  } finally { await f.close(); }
});

test('selective retry does not cancel or advance another interface that was never paused', async () => {
  const f = await startWebFixture();
  f.precisionAgent.stopBackground();
  try {
    const project = f.projects.add({ name: 'other interface still active', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current(), id = 'c'.repeat(64), now = new Date().toISOString();
    const add = { mapping_id: 'add', function_name: 'Add', phase: 'CODE', message: 'still running', code_generation_id: 'running',
      task_ids: {}, repair_ids: {}, analysis: {}, results: {} };
    const store = new TestingStore(f.dataDir);
    store.createPrecisionWork({ schema_version: 1, work_id: id, request_id: 'fixture', input_digest: 'digest', control_identity: control,
      project_id: project.project_id, machine_id: 'machine', branch: 'main', source_commit: null, configuration_digest: 'config', inventory_id: 'inventory',
      inventory_digest: 'digest', asset_ids: [], asset_digests: {}, baseline_asset_ids: [], model: 'fixture', phase: 'FAILED', stop_requested: false,
      groups: [{ title: 'fixture', rationale: '', mapping_ids: ['sub', 'add'] }],
      items: [{ mapping_id: 'sub', function_name: 'Sub', phase: 'FAILED', message: 'provider timeout', task_ids: {}, repair_ids: {}, analysis: {}, results: {} }, add],
      events: [], created_at: now, updated_at: now } as never);
    await assert.rejects(f.precisionAgent.retryWork(id, control, ['sub'], 'only-sub'), /其他接口尚未暂停/);
    assert.deepEqual(store.precisionWork(id).items[1], add);
    assert.equal(store.precisionWork(id).retry_requests, undefined);
    assert.equal(f.modelRequests.inference, 0);
  } finally { await f.close(); }
});

test('concurrent service instances cannot silently replace the selected interface', async () => {
  const f = await startWebFixture();
  f.precisionAgent.stopBackground();
  try {
    const project = f.projects.add({ name: 'concurrent selective retry', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current(), now = new Date().toISOString(), store = new TestingStore(f.dataDir);
    const makeWork = (id: string) => store.createPrecisionWork({ schema_version: 1, work_id: id, request_id: 'fixture', input_digest: 'digest', control_identity: control,
      project_id: project.project_id, machine_id: 'machine', branch: 'main', source_commit: null, configuration_digest: 'config', inventory_id: 'inventory',
      inventory_digest: 'digest', asset_ids: [], asset_digests: {}, baseline_asset_ids: [], model: 'fixture', phase: 'STOPPED', stop_requested: true,
      stopped_from: 'RUNNING', groups: [{ title: 'fixture', rationale: '', mapping_ids: ['sub', 'add'] }],
      items: ['sub', 'add'].map(name => ({ mapping_id: name, function_name: name, phase: 'FAILED', message: '', task_ids: {}, repair_ids: {}, analysis: {}, results: {} })),
      events: [], created_at: now, updated_at: now } as never);
    const first = f.precisionAgent, second = new PrecisionAgentService(f.dataDir, f.projects, f.testing);
    let release!: () => void;
    let gate = new Promise<void>(resolve => { release = resolve; });
    (first as any).checkWorkIdentity = () => gate;
    (second as any).checkWorkIdentity = () => gate;
    const id = 'b'.repeat(64);
    makeWork(id);
    const one = first.retryWork(id, control, ['sub'], 'sub-key');
    const two = second.retryWork(id, control, ['add'], 'add-key');
    release();
    const results = await Promise.allSettled([one, two]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(results.filter(result => result.status === 'rejected').length, 1);
    const saved = store.precisionWork(id);
    assert.equal(saved.active_mapping_ids?.length, 1);
    assert.equal(saved.items.filter(item => item.phase === 'PENDING').length, 1);
    assert.equal(saved.items.filter(item => item.phase === 'FAILED').length, 1);

    const sameId = 'a'.repeat(64);
    makeWork(sameId);
    gate = new Promise<void>(resolve => { release = resolve; });
    const a = first.retryWork(sameId, control, ['sub'], 'first-key');
    const b = second.retryWork(sameId, control, ['sub'], 'second-key');
    release();
    await Promise.all([a, b]);
    assert.deepEqual(new Set(store.precisionWork(sameId).retry_requests?.map(item => item.request_id)), new Set(['first-key', 'second-key']));
    store.updatePrecisionWork(sameId, current => { current.phase = 'STOPPED'; current.stop_requested = true; current.items[0].phase = 'FAILED'; delete current.active_mapping_ids; return true; });
    assert.equal((await second.retryWork(sameId, control, ['sub'], 'second-key')).phase, 'STOPPED');
    assert.equal(f.modelRequests.inference, 0);
  } finally { await f.close(); }
});

test('a late nonselected repair submission is cancelled without stopping the selected interface', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-selective-recovery-'));
  try {
    const control = { database_id: 'control', data_root_id: 'data' }, id = 'f'.repeat(64), now = new Date().toISOString();
    const input = { analysis_project_id: 'project', machine_id: 'machine', mode: 'correctness',
      candidate: { kind: 'binary', asset_id: 'candidate' }, baseline: { kind: 'binary', asset_id: 'baseline' } };
    const original = { task_id: 'original', request_control_identity: control, input, execution: { status: 'FAILED', cancel_requested: false, failure: null } };
    const next = { task_id: 'next', request_control_identity: control, input, execution: { status: 'RUNNING', cancel_requested: false, failure: null } };
    let release!: () => void, markStarted!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    let claimed = false;
    const cancelled: string[] = [];
    const testing = { list: () => [original], get: async () => ({ task: original, summary: {}, measurements: [], commands: [] }),
      localTask: (taskId: string) => taskId === next.task_id ? next : original,
      requestStatus: () => claimed ? { state: 'CREATED', task_id: next.task_id } : { state: 'NOT_FOUND' },
      start: async () => { markStarted(); await gate; claimed = true; return next; },
      cancel: async (taskId: string) => { cancelled.push(taskId); next.execution.cancel_requested = true; } };
    const projects = { get: () => ({ project_id: 'project' }), validationAssets: { generations: { list: () => [], get: () => ({ status: 'CANCELLED' }) } } };
    const service = new PrecisionAgentService(root, projects as never, testing as never), internal = service as any;
    internal.preparationControl = () => control;
    internal.preparationConfiguration = () => 'config';
    internal.checkWorkIdentity = async () => {};
    const selection = { inventory_id: 'inventory', mapping_id: 'add', asset_ids: ['candidate', 'baseline'],
      baseline_asset_ids: ['baseline'], candidate_asset_id: 'candidate' };
    const repair = service.startRepair(original.task_id, 'project', selection, control, undefined, id);
    const store = new TestingStore(root);
    store.updatePrecisionRepair(repair.repair_id, current => { current.phase = 'SUBMITTING'; current.next_request_id = 'pending'; current.next_input = input as never; return true; });
    const add = { mapping_id: 'add', function_name: 'Add', phase: 'RUNNING', message: '', task_ids: { baseline: original.task_id },
      repair_ids: { baseline: repair.repair_id }, analysis: {}, results: {} };
    store.createPrecisionWork({ schema_version: 1, work_id: id, request_id: 'work', input_digest: 'digest', control_identity: control,
      project_id: 'project', machine_id: 'machine', branch: 'main', source_commit: null, configuration_digest: 'config', inventory_id: 'inventory',
      inventory_digest: 'digest', asset_ids: ['candidate', 'baseline'], asset_digests: {}, baseline_asset_ids: ['baseline'], candidate_asset_id: 'candidate',
      model: 'fixture', phase: 'RUNNING', message: '', groups: [{ title: 'fixture', rationale: '', mapping_ids: ['sub', 'add'] }],
      items: [{ mapping_id: 'sub', function_name: 'Sub', phase: 'FAILED', message: 'provider timeout', task_ids: {}, repair_ids: {}, analysis: {}, results: {} }, add],
      events: [], created_at: now, updated_at: now } as never);
    const advancing = internal.advanceRepair(repair.repair_id);
    await started;
    assert.equal(service.stopWork(id, control).phase, 'STOPPED');
    const resumed = await service.retryWork(id, control, ['sub'], 'only-sub');
    assert.equal(resumed.phase, 'RUNNING');
    assert.deepEqual(resumed.active_mapping_ids, ['sub']);
    assert.deepEqual(resumed.items[1], add);
    release();
    await advancing;
    assert.deepEqual(cancelled, ['next']);
    assert.equal(store.precisionWork(id).phase, 'RUNNING');
    assert.deepEqual(store.precisionWork(id).active_mapping_ids, ['sub']);
    assert.deepEqual(store.precisionWork(id).items[1], add);
    assert.ok(store.precisionWork(id).paused_task_ids?.includes('next'));
    assert.deepEqual(service.getRepair(repair.repair_id, control).task_ids, ['original', 'next']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
