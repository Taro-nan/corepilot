import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PrecisionAgentService } from '../src/application/precision-agent-service.js';
import { TestingService } from '../src/application/testing-service.js';
import { RunnerClientError } from '../src/client/runner-client.js';
import { loadOptimizationConfig, stringifyOptimizationConfig } from '../src/config/optimization-config.js';
import type { PrecisionBuildPreparation } from '../src/contracts/precision-agent.js';
import type { CommandExecution } from '../src/contracts/optimization-domain.js';
import { createTestingFixture, testingPlanRef, waitTestingPreparation } from './testing-fixture.js';
import { startWebFixture } from './web-fixture.js';
import { TestingStore } from '../src/storage/testing-store.js';

async function setup() {
  const runner = createTestingFixture();
  const source = runner.source();
  const config = loadOptimizationConfig(source.project.config_path).config;
  fs.writeFileSync(source.project.config_path, stringifyOptimizationConfig({ ...config, model: { ...config.model, api_key: 'offline-fixture-key' }, runner: { mode: 'rpc', machine_id: runner.machine.identity.machine_id } }));
  const web = await startWebFixture({ testingService: runner.service });
  const project = web.projects.add({ name: 'Background build', repository_root: source.project.repository_root, config_path: source.project.config_path, source_branch: 'main' });
  runner.projects.set(project.project_id, project);
  web.projects.machines.resolve = () => structuredClone(runner.machine);
  const input = { project_id: project.project_id, machine_id: runner.machine.identity.machine_id, branch: 'main', function_name: 'cblas_saxpy', plan: testingPlanRef };
  const headers = { authorization: `Bearer ${web.token}`, 'content-type': 'application/json', 'idempotency-key': 'background-once' };
  const post = async (body = input, key = 'background-once') => {
    const response = await fetch(`${web.url}/v1/precision-agent/build-preparations`, { method: 'POST', headers: { ...headers, 'idempotency-key': key }, body: JSON.stringify(body) });
    const result = await response.json() as { preparation?: PrecisionBuildPreparation; error?: { message: string } };
    return { status: response.status, ...result };
  };
  const get = async (id: string) => {
    const response = await fetch(`${web.url}/v1/precision-agent/build-preparations/${id}`, { headers });
    assert.equal(response.status, 200);
    return (await response.json() as { preparation: PrecisionBuildPreparation }).preparation;
  };
  const until = async (id: string, predicate: (p: PrecisionBuildPreparation) => boolean) => {
    for (let i = 0; i < 200; i++) { const record = await get(id); if (predicate(record)) return record; await delay(50); }
    throw new Error(`preparation did not progress: ${JSON.stringify(await get(id))}`);
  };
  return { web, runner, source, project, input, post, get, until };
}
function command(taskId: string, step: 'BUILD' | 'EVALUATOR_SETUP', exit: number, stdout = ''): CommandExecution {
  return { experiment_id: taskId, step, exit_code: exit, timed_out: false, cancelled: false, stdout, stdout_truncated: false } as CommandExecution;
}

test('an explicitly separate batch can build after a stopped owner only if its Runner submissions are settled', async () => {
  const f = await setup();
  try {
    f.web.precisionAgent.stopBackground();
    const store = new TestingStore(f.web.dataDir), control = f.web.controlIdentity.current();
    const oldId = '1'.repeat(64), newId = '2'.repeat(64);
    const prior = f.web.precisionAgent.createBuildPreparation(f.input, 'old-preflight', control, oldId);
    const now = new Date().toISOString();
    store.createPrecisionWork({ schema_version: 1, work_id: oldId, request_id: 'old', input_digest: 'digest', control_identity: control,
      project_id: f.project.project_id, machine_id: f.input.machine_id, branch: 'main', source_commit: f.source.nextCommit, configuration_digest: 'config',
      inventory_id: 'inventory', inventory_digest: 'digest', asset_ids: [], asset_digests: {}, baseline_asset_ids: [], model: 'fixture',
      phase: 'STOPPED', message: '', build_preparation_id: prior.preparation_id, items: [], events: [], created_at: now, updated_at: now });
    store.updatePrecisionPreparation(prior.preparation_id, current => {
      current.phase = 'UNKNOWN'; current.attempts.push({ request_id: 'possibly-in-flight', status: 'PLANNED',
        build: { command: 'make', artifact: 'lib.so', cwd: '.', timeout_ms: 1000 } }); return true;
    });
    const again = (owner: string) => f.web.precisionAgent.createBuildPreparation(f.input, 'another-preflight', control, owner);
    assert.throws(() => again(newId), /尚未确认结束/);
    store.closeRequest('possibly-in-flight', control);
    assert.throws(() => again(oldId), /尚未确认结束/);
    assert.equal(again(newId).phase, 'NEED_MODEL');
    assert.equal(store.precisionPreparation(prior.preparation_id).phase, 'UNKNOWN');
  } finally { await f.web.close(); f.runner.close(); }
});

test('HTTP preparation reconciles lost Runner submission after restart and retains failed attempts', async () => {
  const f = await setup();
  let resumed: PrecisionAgentService | undefined;
  try {
    let calls = 0;
    const operations: string[] = [];
    f.web.projects.buildPlanning.modelOptions = async (...args) => {
      calls++;
      operations.push(args[4]!);
      return { recommended: { command: calls === 1 ? 'make bad' : 'make fixed', artifact: 'build/libfixture.so', source_commit: f.source.nextCommit,
        build: { cwd: '.', timeout_ms: 30000 } } } as never;
    };
    f.runner.failSubmit(new RunnerClientError(503, 'HTTP_ERROR', 'accepted but acknowledgement lost'));
    const first = await f.post(); assert.equal(first.status, 202, JSON.stringify(first));
    const id = first.preparation!.preparation_id;
    assert.equal((await f.post()).preparation?.preparation_id, id);
    assert.notEqual((await f.post({ ...f.input, branch: 'different' })).status, 202);
    const running = await f.until(id, item => item.phase === 'WAITING' && !!item.attempts[0].task_id && f.runner.plans.length === 1
      && f.runner.service.list().some(task => task.task_id === item.attempts[0].task_id && task.execution.submission_attempted && task.execution.status !== 'PREPARING'));
    const firstTask = running.attempts[0].task_id!;
    assert.equal(f.runner.plans.length, 1); assert.equal(calls, 1);
    f.web.precisionAgent.stopBackground();
    resumed = new PrecisionAgentService(f.web.dataDir, f.web.projects, new TestingService(f.runner.options));
    resumed.startBackground(() => f.web.controlIdentity.current());
    f.runner.failSubmit(null);
    f.runner.setCommands(firstTask, [command(firstTask, 'BUILD', 1)]);
    f.runner.setStatus('FAILED');
    const repairing = await f.until(id, item => item.attempts.length === 2);
    assert.equal(repairing.attempts[0].task_id, firstTask);
    assert.equal(repairing.attempts[0].status, 'FAILED');
    f.runner.setStatus('RUNNING');
    const second = await f.until(id, item => !!item.attempts[1]?.task_id && f.runner.plans.length === 2);
    const secondTask = second.attempts[1].task_id!;
    assert.notEqual(firstTask, secondTask); assert.equal(f.runner.plans.length, 2); assert.equal(calls, 2);
    const artifactPath = f.runner.service.list().find(item => item.task_id === secondTask)!.subjects.candidate!.artifact_path;
    f.runner.setCommands(secondTask, [command(secondTask, 'BUILD', 0), command(secondTask, 'EVALUATOR_SETUP', 0, `${'a'.repeat(64)}  ${artifactPath}\n`)]);
    f.runner.setStatus('SUCCEEDED');
    const done = await f.until(id, item => item.phase === 'SUCCEEDED');
    assert.equal(done.artifact_sha256, 'a'.repeat(64));
    assert.deepEqual(done.model_operation_history, operations);
    assert.equal(done.model_operation_history_complete, true);
    assert.deepEqual(done.control_identity, f.web.controlIdentity.current());
    assert.equal((await f.runner.service.get(firstTask)).task.execution.status, 'FAILED');
    assert.equal((await f.post()).preparation?.preparation_id, id);
    const preflight = f.runner.service.list().find(item => item.task_id === secondTask)!;
    assert.equal(preflight.input.candidate.kind, 'source');
    if (preflight.input.candidate.kind !== 'source') throw new Error('expected source');
    const reuse = await f.runner.service.start({ machine_id: f.runner.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness',
      candidate: { ...preflight.input.candidate, reuse_build_task_id: secondTask } }, { requestId: 'reuse-background-build', controlIdentity: f.web.controlIdentity.current() });
    const reused = await waitTestingPreparation(f.runner.service, reuse.task_id);
    assert.equal(reused.execution.status, 'PENDING', reused.execution.failure?.message);
    assert.equal(f.runner.plans[2].steps.some(step => step.step === 'BUILD'), false);
    assert.equal(reused.subjects.candidate?.artifact_sha256, 'a'.repeat(64));
  } finally { resumed?.stopBackground(); await f.web.close(); f.runner.close(); }
});

test('pausing and resuming work reconciles its build model and Runner by the original preparation identity', async () => {
  const f = await setup();
  try {
    const service = f.web.precisionAgent, control = f.web.controlIdentity.current(), store = new TestingStore(f.web.dataDir);
    service.stopBackground();
    const worker = service as unknown as { preparationControl: () => typeof control; checkWorkIdentity: () => Promise<void>;
      advancePreparation: (id: string) => Promise<void>; advanceWork: (id: string) => Promise<void> };
    worker.preparationControl = () => control;
    worker.checkWorkIdentity = async () => {};
    const workId = 'a'.repeat(64);
    const preparation = service.createBuildPreparation(f.input, `precision-work-build:${workId}:0`, control);
    store.createPrecisionWork({ schema_version: 1, work_id: workId, request_id: 'batch', input_digest: 'digest', control_identity: control,
      project_id: f.project.project_id, machine_id: f.input.machine_id, branch: 'main', source_commit: preparation.source_commit,
      configuration_digest: preparation.configuration_digest, inventory_id: 'inventory', inventory_digest: 'digest', asset_ids: [], asset_digests: {},
      baseline_asset_ids: [], model: 'fixture', phase: 'RUNNING', approved_at: preparation.created_at, message: '', items: [], events: [],
      build_preparation_id: preparation.preparation_id, created_at: preparation.created_at, updated_at: preparation.updated_at });
    const tick = () => worker.advancePreparation(preparation.preparation_id);
    const state = () => service.getBuildPreparation(preparation.preparation_id, control);
    let calls = 0;
    const started = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    f.web.projects.buildPlanning.modelOptions = async (...args) => {
      if (++calls === 1) {
        started.resolve(args[9]!);
        await release.promise;
      }
      return { recommended: { command: 'make lib', artifact: 'build/libfixture.so', source_commit: f.source.nextCommit,
        build: { cwd: '.', timeout_ms: 30000 } } } as never;
    };
    const pending = tick(), signal = await started.promise;
    service.stopWork(workId, control);
    assert.ok(signal.aborted);
    release.resolve();
    await pending;
    await tick();
    assert.equal(state().phase, 'NEED_MODEL');
    assert.equal(state().attempts.length, 0);
    assert.equal(calls, 1);
    const legacyOperation = state().model_operation_id;
    store.updatePrecisionPreparation(preparation.preparation_id, current => { delete current.model_operation_history; delete current.model_operation_history_complete; return true; });
    await worker.advanceWork(workId);
    await service.retryWork(workId, control);
    await tick(); await tick();
    assert.ok(state().model_operation_history?.includes(legacyOperation!));
    assert.equal(state().model_operation_history_complete, undefined, 'upgrading a legacy record cannot recover already overwritten identities');
    const original = state().attempts[0].task_id!;
    await waitTestingPreparation(f.runner.service, original);
    assert.equal(f.runner.plans.length, 1);
    service.stopWork(workId, control);
    assert.equal(f.runner.service.localDetails(original).task.execution.cancel_requested, true);
    f.runner.setStatus('UNKNOWN');
    await worker.advanceWork(workId);
    await service.retryWork(workId, control);
    await tick(); await tick();
    assert.equal(state().attempts.length, 1);
    assert.equal(f.runner.plans.length, 1);
    f.runner.setStatus('CANCELLED');
    await tick();
    const [first, second] = state().attempts;
    assert.equal(first.task_id, original);
    assert.equal(first.status, 'CANCELLED');
    assert.deepEqual(second.build, first.build);
    assert.notEqual(second.request_id, first.request_id);
    f.runner.setStatus('RUNNING');
    await tick();
    await waitTestingPreparation(f.runner.service, state().attempts[1].task_id!);
    await tick();
    assert.equal(calls, 2, 'resuming the confirmed Runner cancellation reuses the model plan');
    assert.equal(f.runner.plans.length, 2);
    assert.equal(state().attempts.length, 2);
  } finally { await f.web.close(); f.runner.close(); }
});

test('a confirmed CRLF helper failure repairs the staged script and an unchanged proposal cannot start another build', async () => {
  const f = await setup();
  try {
    let calls = 0;
    const operations: string[] = [];
    f.web.projects.buildPlanning.modelOptions = async (...args) => {
      calls++;
      operations.push(args[4]!);
      return { recommended: { command: 'make libs', artifact: 'build/libfixture.so', source_commit: f.source.nextCommit,
        build: { cwd: '.', timeout_ms: 30000 } } } as never;
    };
    const id = (await f.post()).preparation!.preparation_id;
    const first = await f.until(id, p => !!p.attempts[0]?.task_id && f.runner.plans.length === 1);
    const firstTask = first.attempts[0].task_id!;
    f.runner.setCommands(firstTask, [{ ...command(firstTask, 'BUILD', 2), stderr: '/bin/sh: ./c_check：/bin/sh^M：解释器错误' }]);
    f.runner.setStatus('FAILED');
    await f.until(id, p => p.attempts.length === 2);
    f.runner.setStatus('RUNNING');
    const next = await f.until(id, p => !!p.attempts[1].task_id && f.runner.plans.length === 2);
    assert.match(next.attempts[1].build.command, /sed -i .* -- \.\/c_check\nfi\nmake libs$/);
    assert.equal(calls, 1);
    assert.equal(next.model_operation_history?.length, 2);
    assert.equal(next.model_operation_history?.[0], operations[0]);
    assert.notEqual(next.model_operation_history?.[1], operations[0]);
    const secondTask = next.attempts[1].task_id!;
    f.runner.setCommands(secondTask, [command(secondTask, 'BUILD', 2)]);
    f.runner.setStatus('FAILED');
    const stopped = await f.until(id, p => p.phase === 'FAILED');
    assert.ok(stopped.message.includes(firstTask));
    assert.equal(calls, 2);
    assert.equal(stopped.model_operation_history?.length, 3);
    assert.equal(stopped.model_operation_history?.[2], operations[1]);
    assert.equal(f.runner.plans.length, 2);
  } finally { await f.web.close(); f.runner.close(); }
});

test('restart during a model call preserves UNKNOWN and never calls the model twice', async () => {
  const f = await setup();
  let resumed: PrecisionAgentService | undefined;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    let calls = 0;
    f.web.projects.buildPlanning.modelOptions = async () => { calls++; await gate; return {} as never; };
    const started = await f.post(); assert.equal(started.status, 202, JSON.stringify(started)); const id = started.preparation!.preparation_id;
    await f.until(id, item => item.phase === 'MODEL_IN_FLIGHT');
    f.web.precisionAgent.stopBackground();
    resumed = new PrecisionAgentService(f.web.dataDir, f.web.projects, f.runner.service);
    resumed.startBackground(() => f.web.controlIdentity.current());
    await f.until(id, item => item.phase === 'UNKNOWN');
    release(); await delay(1200);
    assert.equal(calls, 1); assert.equal(f.runner.plans.length, 0);
    assert.equal((await f.get(id)).phase, 'UNKNOWN');
    assert.notEqual((await f.post(f.input, 'another-key')).status, 202);
    assert.throws(() => resumed!.getBuildPreparation(id, { database_id: 'other', data_root_id: 'other' }), /另一控制端/);
  } finally { release(); resumed?.stopBackground(); await f.web.close(); f.runner.close(); }
});

test('unknown Runner state blocks duplicate work and confirmed failures can be repaired beyond three builds', async () => {
  const f = await setup();
  try {
    let calls = 0;
    f.web.projects.buildPlanning.modelOptions = async () => {
      calls++;
      return { recommended: { command: `make attempt${calls}`, artifact: 'build/libfixture.so', source_commit: f.source.nextCommit,
        build: { cwd: '.', timeout_ms: 30000 } } } as never;
    };
    const started = await f.post(); assert.equal(started.status, 202); const id = started.preparation!.preparation_id;
    for (let index = 0; index < 3; index++) {
      const current = await f.until(id, item => !!item.attempts[index]?.task_id && f.runner.plans.length === index + 1);
      const taskId = current.attempts[index].task_id!;
      if (index === 0) {
        f.runner.setStatus('UNKNOWN');
        await f.until(id, item => item.attempts[0].status === 'UNKNOWN');
        await delay(1200);
        assert.equal(calls, 1); assert.equal(f.runner.plans.length, 1);
      }
      f.runner.setCommands(taskId, [command(taskId, 'BUILD', 1)]);
      f.runner.setStatus('FAILED');
      await f.until(id, item => item.attempts.length > index + 1);
      f.runner.setStatus('RUNNING');
    }
    const ongoing = await f.until(id, item => !!item.attempts[3]?.task_id && f.runner.plans.length === 4);
    assert.equal(ongoing.attempts.length, 4); assert.equal(calls, 4); assert.equal(f.runner.plans.length, 4);
  } finally { await f.web.close(); f.runner.close(); }
});

test('a timed-out build reaches the model for repair only after the original process is confirmed stopped', async () => {
  const f = await setup();
  try {
    let calls = 0;
    f.web.projects.buildPlanning.modelOptions = async () => ({ recommended: { command: `make attempt${++calls}`,
      artifact: 'build/libfixture.so', source_commit: f.source.nextCommit, build: { cwd: '.', timeout_ms: 30000 } } } as never);
    const started = await f.post(); const id = started.preparation!.preparation_id;
    const running = await f.until(id, item => !!item.attempts[0]?.task_id && f.runner.plans.length === 1);
    const taskId = running.attempts[0].task_id!;
    const failure = { code: 'COMMAND_TIMED_OUT' as const, message: 'build timed out', step: 'BUILD' as const, command_execution_id: null };
    const queue = { policy: 'runner-exclusive-fifo-v1' as const, sequence: 1, enqueued_at: new Date().toISOString(), acquired_at: new Date().toISOString(), released_at: null, wait_ms: 0 };
    f.runner.setOutcome('UNKNOWN', failure, queue);
    await f.until(id, item => item.attempts[0].status === 'UNKNOWN'); await delay(1100);
    assert.equal(calls, 1); assert.equal(f.runner.plans.length, 1);
    f.runner.setOutcome('UNKNOWN', failure, { ...queue, released_at: new Date().toISOString(), stop_confirmation: { reviewer: 'fixture', reason: 'process stopped', confirmed_at: new Date().toISOString() } });
    const repaired = await f.until(id, item => item.attempts.length === 2);
    assert.equal(repaired.attempts[0].task_id, taskId); assert.equal(calls, 2);
  } finally { await f.web.close(); f.runner.close(); }
});

test('a diagnosed make argument error cancels the old build and repairs only after stop confirmation', async () => {
  const f = await setup();
  try {
    let calls = 0;
    f.web.projects.buildPlanning.modelOptions = async () => ({ recommended: { command: ++calls === 1
      ? 'FLAGS="EXTRALIB=-fopenmp -lfoo"\nmake $FLAGS libs' : 'make "EXTRALIB=-fopenmp -lfoo" libs',
      artifact: 'build/libfixture.so', source_commit: f.source.nextCommit, build: { cwd: '.', timeout_ms: 30000 } } } as never);
    const started = await f.post(), id = started.preparation!.preparation_id;
    const stopped = await f.until(id, item => !!item.attempts[0]?.automatic_repair_reason);
    assert.match(stopped.attempts[0].automatic_repair_reason ?? '', /load limit/);
    const taskId = stopped.attempts[0].task_id!;
    assert.equal((await f.runner.service.get(taskId)).task.execution.cancel_requested, true);
    f.runner.setOutcome('UNKNOWN', { code: 'STATE_UNKNOWN', message: 'unconfirmed cancellation', step: 'BUILD', command_execution_id: null });
    await delay(1100); assert.equal(calls, 1);
    const now = new Date().toISOString();
    f.runner.setOutcome('UNKNOWN', { code: 'STATE_UNKNOWN', message: 'unconfirmed cancellation', step: 'BUILD', command_execution_id: null },
      { policy: 'runner-exclusive-fifo-v1', sequence: 1, enqueued_at: now, acquired_at: now, released_at: now, wait_ms: 0,
        stop_confirmation: { reviewer: 'fixture', reason: 'process stopped', confirmed_at: now } });
    const repaired = await f.until(id, item => item.attempts.length === 2);
    assert.equal(repaired.attempts[0].task_id, taskId); assert.equal(calls, 2);
  } finally { await f.web.close(); f.runner.close(); }
});

test('configuration drift still reconciles the original Runner before stopping', async () => {
  const f = await setup();
  try {
    let calls = 0;
    f.web.projects.buildPlanning.modelOptions = async () => { calls++; return { recommended: { command: 'make', artifact: 'build/libfixture.so',
      source_commit: f.source.nextCommit, build: { cwd: '.', timeout_ms: 30000 } } } as never; };
    const started = await f.post(); assert.equal(started.status, 202); const id = started.preparation!.preparation_id;
    const running = await f.until(id, item => !!item.attempts[0]?.task_id && f.runner.plans.length === 1);
    const taskId = running.attempts[0].task_id!;
    const config = loadOptimizationConfig(f.project.config_path).config;
    fs.writeFileSync(f.project.config_path, stringifyOptimizationConfig({ ...config, model: { ...config.model, model_id: 'changed-fixture' } }));
    const callsBefore = f.runner.getCalls;
    f.runner.setCommands(taskId, [command(taskId, 'BUILD', 1)]); f.runner.setStatus('FAILED');
    const stopped = await f.until(id, item => item.phase === 'UNKNOWN');
    assert.ok(f.runner.getCalls > callsBefore);
    assert.equal(stopped.attempts[0].status, 'FAILED');
    assert.equal(calls, 1); assert.equal(f.runner.plans.length, 1);
  } finally { await f.web.close(); f.runner.close(); }
});

test('an unresolved earlier Testing preflight blocks a new background preparation', async () => {
  const f = await setup();
  try {
    const old = await f.runner.service.start({ machine_id: f.runner.machine.identity.machine_id, plan: testingPlanRef, mode: 'build',
      candidate: { kind: 'source', project_id: f.project.project_id, branch: 'main', commit: f.source.nextCommit,
        build: { command: 'make', cwd: '.', timeout_ms: 30000 }, artifact: 'build/libfixture.so' } },
    { requestId: 'legacy-preflight', controlIdentity: f.web.controlIdentity.current() });
    await waitTestingPreparation(f.runner.service, old.task_id);
    const response = await f.post();
    assert.notEqual(response.status, 202);
    assert.match(response.error?.message ?? '', /已有尚未确认结束的构建预检/);
    assert.equal(f.runner.plans.length, 1);
  } finally { await f.web.close(); f.runner.close(); }
});

test('work usage API includes model receipts from a replaced owned preparation', async () => {
  const f = await setup();
  try {
    f.web.precisionAgent.stopBackground();
    const service = f.web.precisionAgent, control = f.web.controlIdentity.current(), store = new TestingStore(f.web.dataDir);
    const workId = 'b'.repeat(64), now = new Date().toISOString();
    const first = service.createBuildPreparation(f.input, `precision-work-build:${workId}:0`, control, workId);
    store.createPrecisionWork({ schema_version: 1, work_id: workId, request_id: 'batch-usage', input_digest: 'digest', control_identity: control,
      project_id: f.project.project_id, machine_id: f.input.machine_id, branch: 'main', source_commit: first.source_commit,
      configuration_digest: first.configuration_digest, inventory_id: 'inventory', inventory_digest: 'digest', asset_ids: [], asset_digests: {},
      baseline_asset_ids: [], model: 'fixture', phase: 'FAILED', message: '', items: [], events: [], build_preparation_id: first.preparation_id,
      created_at: now, updated_at: now });
    store.updatePrecisionPreparation(first.preparation_id, record => { record.phase = 'FAILED'; record.model_operation_id = 'first'; record.model_operation_history = ['first']; return true; });
    const second = service.createBuildPreparation(f.input, `precision-work-build:${workId}:1`, control, workId);
    store.updatePrecisionPreparation(second.preparation_id, record => { record.model_operation_id = 'second'; record.model_operation_history = ['second']; return true; });
    store.updatePrecisionWork(workId, record => { record.build_preparation_id = second.preparation_id; record.build_attempt = 1; return true; });
    const { createModelUsageRecorder } = await import('../src/model/model-usage-store.js');
    for (const operation of ['first', 'second']) createModelUsageRecorder(f.web.dataDir, { stage: 'BUILD_PLANNING', model: 'fixture', project_id: f.project.project_id, operation_id: operation })({ request_count: 1, usage: { total_tokens: 10, input_tokens: null, output_tokens: null } });
    const url = `${f.web.url}/v1/control-identities/${control.database_id}/${control.data_root_id}/precision-agent/work/${workId}/usage`;
    const response = await fetch(url, { headers: { authorization: `Bearer ${f.web.token}`, 'x-corepilot-control-guard': '1' } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json() as { usage: { rows: Array<{ stage: string; requests: number; total: { known: number } }>; missing_records: number } };
    assert.equal(body.usage.rows.find(row => row.stage === '构建准备')?.requests, 2);
    assert.equal(body.usage.rows.find(row => row.stage === '构建准备')?.total.known, 20);
    assert.equal(body.usage.missing_records, 0);
  } finally { await f.web.close(); f.runner.close(); }
});
