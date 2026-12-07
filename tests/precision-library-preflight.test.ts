import test from 'node:test';
import assert from 'node:assert/strict';
import { checkPrecisionLibraries, LOAD_PROBE } from '../src/application/precision-library-preflight.js';
import { PrecisionAgentService } from '../src/application/precision-agent-service.js';

const digest = 'a'.repeat(64), workId = 'b'.repeat(64), experimentId = `precision-library-load:${workId}`;
function fixture() {
  const asset = { name: 'image', state: 'READY', entry_path: 'lib/image.so', sha256: digest,
    files: [{ path: 'lib/image.so', sha256: digest, bytes: 1 }, { path: 'other/core.so', sha256: digest, bytes: 1 }] };
  const plans: any[] = [], stages: any[] = [];
  let status = 'SUCCEEDED', commands: any[] = [{ step: 'EVALUATOR_SETUP', sequence: 0, exit_code: 0, timed_out: false, cancelled: false, stdout: 'LOAD_OK\n', stderr: '' }];
  const client = {
    probe: async () => ({ health: { status: 'READY', store_instance_id: '11111111-1111-4111-8111-111111111111', resource_enforcement: 'REQUIRED',
      capabilities: { store_identity_guard: 1, controlled_validation: 1, exclusive_queue: 1, input_preflight_resources_v1: 1, source_archive_upload: 1 } },
      machine: { machine_identity_sha256: digest, cpu_topology: { node_cpu_lists: { node0: '1-3' }, online_cpus: '0-3' } } }),
    bindStoreIdentity: () => {},
    submitExperiment: async (plan: any) => { plans.push(plan); return { experiment_id: experimentId }; },
    getExperiment: async () => ({ experiment_id: experimentId, task_id: workId, status, queue: { released_at: 'now' } }),
    getCommandExecutions: async () => ({ experiment_id: experimentId, command_executions: commands }),
    cancelExperiment: async () => ({ experiment_id: experimentId }),
  };
  const input = { workId, experimentId, assetIds: ['id'], digests: { id: digest },
    machine: { identity: { machine_id: 'm', name: 'machine', revision: 1 }, runner: { mode: 'rpc' as const, endpoint: 'http://localhost', token: 'test-token', request_timeout_ms: 1000, poll_interval_ms: 250 }, target: { ssh_alias: 'unused', workspace_root: '/runner' } },
    assets: { verify: async () => asset, filesRoot: () => '/fixtures' }, signal: new AbortController().signal,
    client, stage: async (value: any) => { stages.push(value); return {}; } };
  return { input: input as unknown as Parameters<typeof checkPrecisionLibraries>[0], asset, plans, stages,
    olderRunner(taskset: boolean, preloadSupport = false) { client.probe = async () => ({ health: { status: 'READY', store_instance_id: '11111111-1111-4111-8111-111111111111', resource_enforcement: 'REQUIRED', capabilities: { store_identity_guard: 1, controlled_validation: 1, exclusive_queue: 1, source_archive_upload: 1, ...(preloadSupport ? { bundle_preload_inspection_v1: 1 } : {}) } } as any,
      machine: { machine_identity_sha256: digest, cpu_topology: { node_cpu_lists: { node0: '1-3' }, online_cpus: '0-3' }, resource_capabilities: { taskset } } as any }); },
    twoSuccesses() { commands = [commands[0], { ...commands[0], sequence: 1 }]; },
    fail(signal: string | undefined, stderr: string, exit: number | null) { status = 'FAILED'; commands = [{ ...commands[0], signal, stderr, exit_code: exit, stdout: '' }]; } };
}

test('ordered package preloads run after CPU binding and are verified before entry load', async () => {
  const f = fixture();
  Object.assign(f.asset, { preload_paths: ['other/core.so'] });
  f.olderRunner(true, true);
  const result = await checkPrecisionLibraries(f.input);
  assert.equal(result.ok, true);
  const command = f.plans[0].steps[0].command;
  assert.equal(command.executable, 'taskset');
  assert.deepEqual(command.args.slice(0, 5), ['-c', '1', 'env',
    `LD_PRELOAD=/runner/precision-library-preflight/${workId}/asset-0/source/other/core.so`, 'python3']);
  assert.deepEqual(JSON.parse(command.environment.COREPILOT_EXPECTED_PRELOADS),
    [`/runner/precision-library-preflight/${workId}/asset-0/source/other/core.so`]);
  assert.equal(command.environment.LD_PRELOAD, '');
  assert.match(LOAD_PROBE, /required preloads were not loaded/);
});

test('a preload profile cannot silently pass through an older Runner inspector', async () => {
  const f = fixture();
  Object.assign(f.asset, { preload_paths: ['other/core.so'] });
  f.olderRunner(true);
  const result = await checkPrecisionLibraries(f.input);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.message, /不支持.*预加载/);
  assert.equal(f.stages.length, 0);
  assert.equal(f.plans.length, 0);
});

test('an unuploaded, duplicate or entry preload fails before staging', async () => {
  for (const preload_paths of [['missing.so'], ['other/core.so', 'other/core.so'], ['lib/image.so'], ['../other/core.so']]) {
    const f = fixture();
    Object.assign(f.asset, { preload_paths });
    await assert.rejects(checkPrecisionLibraries(f.input));
    assert.equal(f.stages.length, 0);
    assert.equal(f.plans.length, 0);
  }
});

test('stages pinned bundle and loads only the selected entry under Runner resource controls', async () => {
  const f = fixture(), result = await checkPrecisionLibraries(f.input);
  assert.equal(result.ok, true);
  assert.equal(f.stages[0].files.length, 2);
  assert.equal(f.plans.length, 1);
  const plan = f.plans[0], steps = plan.steps;
  assert.equal(plan.experiment.declared_context.formal_evidence, false);
  assert.equal(steps.length, 1);
  assert.deepEqual(steps[0].input_preflight_resources, { threads: 1, cpu_set: '1', numa_node: 0 });
  assert.equal(steps[0].command.args[2], LOAD_PROBE);
  assert.match(steps[0].command.args[3], /\/source\/lib\/image\.so$/);
  assert.doesNotMatch(steps[0].command.args[3], /core/);
  assert.match(steps[0].command.environment.LD_LIBRARY_PATH, /asset-0\/source\/lib:.*asset-0\/source\/other/);
});

test('older Runner uses an exclusive single-CPU taskset preflight without claiming new protocol support', async () => {
  const f = fixture(); f.olderRunner(true);
  const result = await checkPrecisionLibraries(f.input);
  assert.equal(result.ok, true);
  const step = f.plans[0].steps[0];
  assert.equal(step.input_preflight_resources, undefined);
  assert.equal(step.command.executable, 'taskset');
  assert.deepEqual(step.command.args.slice(0, 3), ['-c', '1', 'python3']);
});

test('without a verified control identity the new Runner still uses the original isolated upload', async () => {
  const f = fixture(), client = f.input.client as any, probe = client.probe;
  client.probe = async () => {
    const result = await probe(); result.health.capabilities.precision_library_staging_v1 = 1; return result;
  };
  client.stagePrecisionLibraryContent = () => { throw new Error('must not use an unscoped cache'); };
  assert.equal((await checkPrecisionLibraries(f.input)).ok, true);
  assert.equal(f.stages.length, 1); assert.equal(f.plans.length, 1);
});

test('older Runner without taskset is rejected before staging or submission', async () => {
  const f = fixture(); f.olderRunner(false);
  let marked = false; f.input.onSubmission = () => { marked = true; };
  const result = await checkPrecisionLibraries(f.input);
  assert.equal(result.ok, false);
  assert.equal(f.stages.length, 0); assert.equal(f.plans.length, 0); assert.equal(marked, false);
});

test('candidate and comparison packages are independently loaded once each', async () => {
  const f = fixture(); f.input.assetIds = ['candidate', 'baseline']; f.input.digests = { candidate: digest, baseline: digest }; f.twoSuccesses();
  const result = await checkPrecisionLibraries(f.input);
  assert.equal(result.ok, true);
  assert.equal(f.plans[0].steps.length, 2);
  assert.match(f.plans[0].steps[0].command.args[3], /asset-0\/source\/lib\/image\.so$/);
  assert.match(f.plans[0].steps[1].command.args[3], /asset-1\/source\/lib\/image\.so$/);
});

test('reports actual entry load error without treating it as a precision result', async () => {
  const f = fixture(); f.fail(undefined, 'LOAD_ERROR: image.so: undefined symbol: missing_symbol', 2);
  const result = await checkPrecisionLibraries(f.input);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.message, /image.*undefined symbol: missing_symbol/);
  assert.match(result.message, /尚未取得精度结论/);
  assert.equal(f.plans.length, 1);
});

test('preserves SIGILL and does not resubmit the failing experiment', async () => {
  const f = fixture(); f.fail('SIGILL', '', null);
  const result = await checkPrecisionLibraries(f.input);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.message, /SIGILL/);
  assert.equal(result.illegal_instruction, true);
  assert.equal(result.failed_asset_id, 'id');
  assert.equal(f.plans.length, 1);
});

test('changed package is rejected before staging or execution', async () => {
  const f = fixture(); f.input.digests.id = 'c'.repeat(64);
  await assert.rejects(checkPrecisionLibraries(f.input), /已变化或尚未就绪/);
  assert.equal(f.stages.length, 0); assert.equal(f.plans.length, 0);
});

test('each new preflight submits its own load and emits bounded progress through queue and loading', async () => {
  const f = fixture(), messages: string[] = [], submitted: string[] = [];
  const client = f.input.client as any;
  let polls = 0;
  f.input.onProgress = message => messages.push(message);
  client.submitExperiment = async (plan: any) => { submitted.push(plan.experiment.experiment_id); polls = 0; return { experiment_id: plan.experiment.experiment_id }; };
  client.getExperiment = async (id: string) => {
    polls++;
    return { experiment_id: id, task_id: f.input.workId, status: polls === 1 ? 'PENDING' : polls === 2 ? 'RUNNING' : 'SUCCEEDED',
      queue: polls === 1 ? { acquired_at: null } : polls === 2 ? { acquired_at: 'now' } : { acquired_at: 'now', released_at: 'now' } };
  };
  client.getCommandExecutions = async (id: string) => ({ experiment_id: id, command_executions: [{ step: 'EVALUATOR_SETUP', sequence: 0,
    exit_code: 0, timed_out: false, cancelled: false, stdout: 'LOAD_OK', stderr: '' }] });
  assert.equal((await checkPrecisionLibraries(f.input)).ok, true);
  f.input.workId = 'c'.repeat(64); f.input.experimentId = `precision-library-load:${f.input.workId}`;
  assert.equal((await checkPrecisionLibraries(f.input)).ok, true);
  assert.equal(submitted.length, 2); assert.notEqual(submitted[0], submitted[1]);
  assert.ok(messages.some(message => /探测/.test(message)));
  assert.ok(messages.some(message => /校验/.test(message)));
  assert.ok(messages.some(message => /准备目标机器/.test(message)));
  assert.ok(messages.some(message => /提交/.test(message)));
  assert.ok(messages.some(message => /等待 Runner 队列/.test(message)));
  assert.ok(messages.some(message => /正在加载/.test(message)));
  assert.ok(messages.every(message => !message.includes('test-token')));
});

test('failed load stops before model planning and blocks the same SIGILL on a later work', async () => {
  const entries = new Map<string, any>();
  const create = (id: string) => ({ work_id: id, phase: 'PLANNING', message: '', events: [], machine_id: 'm',
    asset_ids: ['id'], asset_digests: { id: digest } });
  const first = create(workId), second = create('c'.repeat(64)); entries.set(first.work_id, first); entries.set(second.work_id, second);
  const service: any = Object.create(PrecisionAgentService.prototype);
  service.preparations = { precisionWork: (id: string) => entries.get(id), precisionWorks: () => [...entries.values()],
    updatePrecisionWork: (id: string, callback: (work: any) => void) => { const work = entries.get(id); callback(work); return work; } };
  service.projects = { machines: { resolve: () => ({ runner: { token: 'secret' } }) } };
  service.testing = { assets: {} };
  service.requireWorkControl = () => {};
  service.checkWorkIdentity = async () => {};
  let calls = 0;
  service.libraryPreflight = async ({ experimentId }: { experimentId: string }) => { calls++; return {
    ok: false, experiment_id: experimentId, message: 'SIGILL，尚未取得精度结论。', failed_asset_id: 'id', illegal_instruction: true,
  }; };
  const signal = new AbortController().signal;
  await service.advanceWorkStep(first.work_id, signal);
  assert.equal(first.phase, 'FAILED'); assert.equal(first.library_load_preflight.illegal_instruction, true);
  await service.advanceWorkStep(second.work_id, signal);
  assert.equal(second.phase, 'UNKNOWN'); assert.match(second.message, /非法指令/); assert.equal(calls, 1);
});

test('a resumed legacy work checks libraries before continuing its pending model draft', async () => {
  const work: any = { work_id: workId, phase: 'RUNNING', message: '', events: [], machine_id: 'm',
    asset_ids: ['id'], asset_digests: { id: digest }, items: [{ phase: 'PLAN' }] };
  const service: any = Object.create(PrecisionAgentService.prototype);
  service.preparations = { precisionWork: () => work, precisionWorks: () => [work],
    updatePrecisionWork: (_id: string, callback: (current: any) => void) => { callback(work); return work; } };
  service.projects = { machines: { resolve: () => ({ runner: { token: 'secret' } }) } };
  service.testing = { assets: {} }; service.requireWorkControl = () => {}; service.checkWorkIdentity = async () => {};
  service.advanceWorkItems = () => { throw new Error('drafting must not start after a load failure'); };
  service.libraryPreflight = async ({ experimentId }: { experimentId: string }) => ({ ok: false, experiment_id: experimentId,
    message: '库依赖缺失，尚未取得精度结论。', failed_asset_id: 'id' });
  await service.advanceWorkStep(workId, new AbortController().signal);
  assert.equal(work.phase, 'FAILED'); assert.equal(work.library_load_preflight.state, 'FAILED');
});

test('legacy pre-submission errors do not block a new probe', async () => {
  const prior: any = { work_id: 'c'.repeat(64), machine_id: 'm', asset_digests: { id: digest },
    library_load_preflight: { state: 'UNKNOWN', message: '库包预检状态无法确认：Runner 不支持受控库加载预检，请更新并启用资源约束。；请核对原 Runner 实验。' } };
  const work: any = { work_id: workId, phase: 'RUNNING', message: '', events: [], machine_id: 'm',
    asset_ids: ['id'], asset_digests: { id: digest }, items: [] };
  const service: any = Object.create(PrecisionAgentService.prototype);
  service.preparations = { precisionWork: () => work, precisionWorks: () => [work, prior],
    updatePrecisionWork: (_id: string, callback: (current: any) => void) => { callback(work); return work; } };
  service.projects = { machines: { resolve: () => ({ runner: { token: 'secret' } }) } };
  service.testing = { assets: {} }; service.requireWorkControl = () => {}; service.checkWorkIdentity = async () => {};
  let calls = 0;
  service.libraryPreflight = async ({ experimentId }: { experimentId: string }) => { calls++; return { ok: false, experiment_id: experimentId, message: 'dependency missing' }; };
  await service.advanceWorkStep(workId, new AbortController().signal);
  assert.equal(calls, 1); assert.equal(work.phase, 'FAILED'); assert.equal(prior.library_load_preflight.state, 'UNKNOWN');
  prior.library_load_preflight.message = '库包预检状态无法确认：源码必须位于独立运行目录的 source/ 下；请核对原 Runner 实验。';
  work.phase = 'RUNNING'; delete work.library_load_preflight;
  await service.advanceWorkStep(workId, new AbortController().signal);
  assert.equal(calls, 2); assert.equal(work.phase, 'FAILED');
});
