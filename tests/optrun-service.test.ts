import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExecutionMachineRecord } from '../src/contracts/execution-machine.js';
import type { OptStart, RemoteOptState } from '../src/optrun/contract.js';
import { OptRunError } from '../src/optrun/errors.js';
import type { OptExecutor, OptLaunch } from '../src/optrun/executor.js';
import { OptRunService } from '../src/optrun/service.js';
import { OptRunStore } from '../src/storage/opt-run-store.js';

export function fixtureOptExecutor() {
  const files = new Map<string, Buffer>();
  const attempts: OptLaunch[] = [];
  const states = new Map<string, RemoteOptState>();
  const stops: string[] = [];
  const executor: OptExecutor = {
    online: async () => true,
    probe: async () => ({ online: true, nodes: [{ id: 2, freeMem: 1024, busy: false }], recommended: 2 }),
    upload: async (_, path, bytes) => { files.set(path, bytes); },
    read: async (_, path) => {
      const file = files.get(path);
      if (!file) throw new OptRunError('SETUP_REQUIRED', 'missing file');
      return file;
    },
    launch: async (_, plan) => {
      attempts.push(plan);
      states.set(plan.attempt, { status: 'RUNNING', pid: 123, exit: null, done: 1 });
      return { node: 2 };
    },
    inspect: async (_, attempt, offset) => ({ state: states.get(attempt) ?? null, output: offset ? '' : '[2/3] ippiSecond\n', offset: Math.max(offset, 17) }),
    interrupt: async (_, id) => {
      stops.push(id);
      states.set(id, { status: 'INTERRUPTED', pid: 123, exit: 130, done: 1 });
    },
  };
  return { executor, attempts, files, states, stops };
}

function setup() {
  const db = new DatabaseSync(':memory:');
  const store = new OptRunStore(db, work => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  });
  store.init();
  const machines = ['a', 'b'].map(machine_id => ({ machine_id, enabled: true, name: machine_id, revision: 1,
    target: { ssh_alias: machine_id, workspace_root: '/tmp' } } as ExecutionMachineRecord));
  const remote = fixtureOptExecutor();
  const credential = { id: 'fixture-credential', name: 'openai/deepseek-flash', baseUrl: 'https://api.deepseek.com/v1',
    model_id: 'deepseek-flash', apiKey: 'fixture-secret' };
  const sourceRoot = '/home/chenmn/phyopt-work/baselib/ippi-ft';
  const remainPath = sourceRoot + '/phy_tests/prompt_remain.txt';
  const source = { source_id: 'source-1', name: 'IPPI-FT', repository_root: sourceRoot };
  const service = new OptRunService(store, () => machines, id => id === 'project', remote.executor, () => {},
    () => [credential], () => credential, () => sourceRoot, () => [source]);
  const uploadPath = '/home/chenmn/phyopt-work/prompt/ippi-ft/' + new Date().toLocaleDateString('en-CA') + '/prompt.txt';
  const start: OptStart = { requestId: randomUUID(), projectId: 'project', machine: 'a', credentialId: 'fixture-credential',
    sourceId: 'source-1', branch: 'main', thinking: 'enabled', numaMode: 'AUTO', numaNode: null, path: uploadPath, uploadId: '' };
  return { db, store, machines, remote, service, start, sourceRoot, remainPath };
}

test('only start persists and repeats reuse the same row; path and machine failures are recorded', async () => {
  const fixture = setup();
  const { db, remote, service, start } = fixture;
  try {
    const upload = await service.upload('a', 'source-1', Buffer.from('ippiFirst\nippiSecond\n'));
    assert.equal(upload.source_id, 'source-1');
    assert.equal(upload.project_location, fixture.sourceRoot);
    assert.match(remote.files.get(upload.path)!.toString('utf8'), /项目位置: \/home\/chenmn\/phyopt-work\/baselib\/ippi-ft/);
    assert.match(upload.path, /^\/home\/chenmn\/phyopt-work\/prompt\/ippi-ft\/\d{4}-\d{2}-\d{2}\/prompt\.txt$/);
    assert.deepEqual(service.list(), []);
    const invalid = await service.start({ ...start, uploadId: upload.uploadId, path: '/tmp/prompt.txt' }, 'fixture-user');
    assert.equal(invalid.status, 'FAILED');
    assert.match(invalid.error!, /PATH_INVALID/);
    const wrong = await service.start({ ...start, requestId: randomUUID(), machine: 'b', uploadId: upload.uploadId }, 'fixture-user');
    assert.match(wrong.error!, /SERVER_MISMATCH/);
    const input = { ...start, path: upload.path, uploadId: upload.uploadId, requestId: randomUUID() };
    const [one, two] = await Promise.all([service.start(input, 'fixture-user'), service.start(input, 'fixture-user')]);
    assert.equal(one.id, two.id);
    assert.equal(remote.attempts.length, 1);
    assert.equal(remote.attempts[0].remain, fixture.remainPath);
    assert.equal(service.list().length, 3);
  } finally { db.close(); }
});

test('upload rewrites project location to the selected source and rejects a mismatch', async () => {
  const { db, remote, service, sourceRoot } = setup();
  try {
    const old = '/home/chenmn/phyopt-work/ippi-ft-261124/ippi-ft';
    const upload = await service.upload('a', 'source-1', Buffer.from(
      '项目位置: ' + old + '\n函数列表:\n  -ippiFirst: 优化\n  -ippiSecond: 优化\n'));
    assert.equal(upload.project_location, sourceRoot);
    const stored = remote.files.get(upload.path)!.toString('utf8');
    assert.match(stored, /项目位置: \/home\/chenmn\/phyopt-work\/baselib\/ippi-ft/);
    assert.doesNotMatch(stored, /ippi-ft-261124/);
    await assert.rejects(service.upload('a', 'source-1', Buffer.from('ippiFirst\n'), old), { code: 'INVALID_ARGUMENT' });
  } finally { db.close(); }
});

test('a transient inspect failure keeps the run running and unknown runs recover automatically', async () => {
  const { db, remote, service, start } = setup();
  try {
    const upload = await service.upload('a', 'source-1', Buffer.from('ippiFirst\nippiSecond\n'));
    const run = await service.start({ ...start, path: upload.path, uploadId: upload.uploadId }, 'fixture-user');
    assert.equal(run.status, 'RUNNING');
    const internal = service as unknown as {
      poll(): Promise<void>; pollFailures: Map<string, number>; unknownProbeAt: Map<string, number>;
    };
    const executor = remote.executor as { inspect: typeof remote.executor.inspect };
    const original = executor.inspect;
    executor.inspect = async () => { throw new Error('transient SSH failure'); };
    await internal.poll();
    assert.equal(service.get(run.id).status, 'RUNNING');
    internal.pollFailures.set(run.id, Date.now() - 31_000);
    await internal.poll();
    assert.equal(service.get(run.id).status, 'UNKNOWN');

    executor.inspect = original;
    internal.unknownProbeAt.delete(run.id);
    await internal.poll();
    assert.equal(service.get(run.id).status, 'RUNNING');
  } finally { db.close(); }
});

test('restart requires reconciliation and resume uses the server-written remaining list', async () => {
  const { db, store, machines, remote, service, start, remainPath } = setup();
  const upload = await service.upload('a', 'source-1', Buffer.from('ippiFirst\nippiSecond\nippiThird\n'));
  const run = await service.start({ ...start, path: upload.path, uploadId: upload.uploadId }, 'fixture-user');
  const restarted = new OptRunService(store, () => machines, () => true, remote.executor, () => {},
    () => [{ id: 'fixture-credential', name: 'openai/deepseek-flash', baseUrl: 'https://api.deepseek.com/v1', model_id: 'deepseek-flash', apiKey: 'fixture-secret' }],
    () => ({ id: 'fixture-credential', name: 'openai/deepseek-flash', baseUrl: 'https://api.deepseek.com/v1', model_id: 'deepseek-flash', apiKey: 'fixture-secret' }));
  restarted.startMonitoring();
  try {
    assert.equal(restarted.get(run.id).status, 'UNKNOWN');
    assert.equal((await restarted.reconcile(run.id)).done_count, 1);
    assert.equal(remote.attempts.length, 1);
    await restarted.interrupt(run.id);
    assert.equal(remote.stops.length, 1);
    await new Promise(resolve => setTimeout(resolve, 1950));
    assert.equal(restarted.get(run.id).status, 'INTERRUPTED');
    await assert.rejects(restarted.resume(run.id), { code: 'SETUP_REQUIRED' });
    remote.files.set(remainPath, Buffer.from('函数列表:\n  -ippiFirst: 重新尝试\n  -ippiSecond: 优化\n  -ippiThird: 优化\n'));
    const updated = await restarted.resume(run.id);
    assert.equal(updated.id, run.id);
    assert.equal(updated.list_mode, 'REMAIN');
    assert.equal(updated.done_count, 1);
    assert.equal(remote.attempts[1].path, remainPath);
    assert.equal(remote.attempts[1].remain, remainPath);
    assert.equal(remote.attempts[1].remainFrom, remote.attempts[0].attempt);
    assert.equal(remote.attempts[1].total, 3);
  } finally { restarted.stopMonitoring(); db.close(); }
});
