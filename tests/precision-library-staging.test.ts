import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { RunnerClient, RunnerClientError } from '../src/client/runner-client.js';
import { pinnedLibraryFiles } from '../src/core/pinned-library-identity.js';
import { startRunnerHttpServer } from '../src/runner/http-server.js';
import { stageContentTreeViaRunner, stagePrecisionLibraryViaRunner } from '../src/workspace/runner-content-staging.js';
import { checkPrecisionLibraries, LOAD_PROBE } from '../src/application/precision-library-preflight.js';

const token = 'fixture-token';
const controlIdentity = { database_id: '22222222-2222-4222-8222-222222222222', data_root_id: '33333333-3333-4333-8333-333333333333' };
const forward = (name: string) => name.replaceAll('\\', '/');

test('cancelling while hashing a pinned upload stops before any Runner transfer', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-library-abort-'));
  try {
    const data = Buffer.alloc(16 * 1024 * 1024, 7);
    fs.writeFileSync(path.join(root, 'large.so'), data);
    const files = [{ path: 'large.so', bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }];
    const controller = new AbortController(); let uploads = 0;
    const promise = stageContentTreeViaRunner({ localRoot: root, remoteRoot: '/fixture/source', files, signal: controller.signal,
      runner: { uploadSourceArchive: async () => { uploads++; throw new Error('cancelled upload must not start'); } } });
    setImmediate(() => controller.abort());
    await assert.rejects(promise, error => (error as Error).name === 'AbortError');
    assert.equal(uploads, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('cancelling during archive hashing stops before Runner transfer', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-library-archive-abort-'));
  const original = fs.createReadStream;
  try {
    const data = Buffer.alloc(2 * 1024 * 1024, 5);
    fs.writeFileSync(path.join(root, 'large.so'), data);
    const files = [{ path: 'large.so', bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }];
    const controller = new AbortController(); let uploads = 0, archiveOpened = false;
    (fs as any).createReadStream = (filename: string, options: any) => {
      const stream = original(filename, options);
      if (path.basename(filename) === 'content.tar.gz') stream.once('open', () => { archiveOpened = true; controller.abort(); });
      return stream;
    };
    await assert.rejects(stageContentTreeViaRunner({ localRoot: root, remoteRoot: '/fixture/source', files, signal: controller.signal,
      runner: { uploadSourceArchive: async () => { uploads++; throw new Error('cancelled upload must not start'); } } }),
    error => (error as Error).name === 'AbortError');
    assert.equal(archiveOpened, true); assert.equal(uploads, 0);
  } finally { (fs as any).createReadStream = original; fs.rmSync(root, { recursive: true, force: true }); }
});

async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-library-cache-'));
  const workspace = path.join(root, 'runner'), local = path.join(root, 'local');
  fs.mkdirSync(workspace); fs.mkdirSync(path.join(local, 'lib'), { recursive: true });
  const bytes = Buffer.from('pinned-library-content-v1');
  fs.writeFileSync(path.join(local, 'lib', 'image.so'), bytes);
  fs.writeFileSync(path.join(local, 'lib', 'dependency.so'), 'dependency');
  const files = ['lib/image.so', 'lib/dependency.so'].map(file => {
    const data = fs.readFileSync(path.join(local, ...file.split('/')));
    return { path: file, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
  });
  const server = await startRunnerHttpServer({ host: '127.0.0.1', port: 0, token, dbPath: path.join(root, 'runner.sqlite'), workspaceRoot: workspace });
  const client = new RunnerClient({ baseUrl: server.url, token });
  const store = (await client.health()).store_instance_id!; client.bindStoreIdentity(store);
  let uploads = 0;
  const runner = {
    uploadSourceArchive: async (...args: Parameters<RunnerClient['uploadSourceArchive']>) => { uploads++; return client.uploadSourceArchive(...args); },
    stagePrecisionLibraryContent: client.stagePrecisionLibraryContent.bind(client),
  };
  const remote = (number: number) => forward(path.join(workspace, 'precision-library-preflight', number.toString(16).padStart(64, '0'), 'asset-0', 'source'));
  const cache = path.join(workspace, '.precision-library-content-v1', store, controlIdentity.database_id, controlIdentity.data_root_id, pinnedLibraryFiles(files).identity, 'source');
  const runnerScope = { endpoint: server.url, store };
  const stage = (number: number) => stagePrecisionLibraryViaRunner({ localRoot: local, remoteRoot: remote(number), controlIdentity, runnerScope, files, runner });
  return { root, workspace, local, bytes, files, server, client, runner, runnerScope, store, cache, remote, stage, uploads: () => uploads,
    close: async () => { await server.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}

test('reuses only verified cache bytes in separate workspaces, repairs corruption, and rejects a changed destination', async () => {
  const f = await fixture();
  try {
    await f.stage(1);
    assert.equal(f.uploads(), 1);
    fs.writeFileSync(path.join(f.remote(1), 'lib', 'image.so'), 'mutated during the first run');
    await assert.rejects(f.client.stagePrecisionLibraryContent({ action: 'SEED', workspace_path: f.remote(1), control_identity: controlIdentity, files: f.files }), /摘要不一致/);
    await f.stage(2);
    assert.equal(f.uploads(), 1, 'unchanged pinned tree avoids another archive upload');
    assert.deepEqual(fs.readFileSync(path.join(f.remote(2), 'lib', 'image.so')), f.bytes);
    fs.writeFileSync(path.join(f.remote(2), 'lib', 'image.so'), 'different');
    assert.deepEqual(fs.readFileSync(path.join(f.cache, 'lib', 'image.so')), f.bytes, 'workspaces are not hard links to the cache');
    await assert.rejects(f.stage(2), /预检目录已有不同/);
    fs.writeFileSync(path.join(f.cache, 'lib', 'image.so'), 'corrupted cache');
    await f.stage(3);
    assert.equal(f.uploads(), 2, 'a corrupted cached copy is never loaded');
    assert.deepEqual(fs.readFileSync(path.join(f.remote(3), 'lib', 'image.so')), f.bytes);
    await f.stage(4);
    assert.equal(f.uploads(), 2, 'the corrected cache is reusable');
    assert.deepEqual(fs.readFileSync(path.join(f.remote(4), 'lib', 'image.so')), f.bytes);
    fs.writeFileSync(path.join(f.cache, 'unexpected.so'), 'not in the pinned manifest');
    await f.stage(5);
    assert.equal(f.uploads(), 3);
    assert.equal(fs.existsSync(path.join(f.remote(5), 'unexpected.so')), false);
  } finally { await f.close(); }
});

test('a cancelled follower does not cancel the concurrent cache seed or its later reuse', async () => {
  const f = await fixture();
  try {
    let started!: () => void, release!: () => void;
    const start = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const slow = { ...f.runner, uploadSourceArchive: async (...args: Parameters<RunnerClient['uploadSourceArchive']>) => {
      started(); await gate; return f.runner.uploadSourceArchive(...args);
    } };
    const leader = stagePrecisionLibraryViaRunner({ localRoot: f.local, remoteRoot: f.remote(10), controlIdentity, runnerScope: f.runnerScope, files: f.files, runner: slow });
    await start;
    const abort = new AbortController();
    const follower = stagePrecisionLibraryViaRunner({ localRoot: f.local, remoteRoot: f.remote(11), controlIdentity, runnerScope: f.runnerScope, files: f.files, runner: slow, signal: abort.signal });
    setTimeout(() => abort.abort(), 100);
    await assert.rejects(follower);
    release(); await leader;
    await f.stage(12);
    assert.equal(f.uploads(), 1);
    assert.deepEqual(fs.readFileSync(path.join(f.remote(12), 'lib', 'image.so')), f.bytes);
  } finally { await f.close(); }
});

test('preflight verifies each local asset and submits a fresh load on cache hit and old Runner fallback', async t => {
  const f = await fixture();
  try {
    if (process.platform === 'win32' && path.parse(f.workspace).root.toLowerCase() !== path.parse(process.cwd()).root.toLowerCase()) {
      t.skip('POSIX Runner path simulation needs the temporary directory on the current Windows drive'); return;
    }
    const posix = (name: string) => forward(name).replace(/^[A-Za-z]:/, '');
    const assetDigest = 'a'.repeat(64);
    const plans: any[] = [];
    let capability = true, verifies = 0, contentRequests = 0;
    const runner = {
      probe: async () => ({ health: { store_instance_id: f.store, resource_enforcement: 'REQUIRED', capabilities: {
        store_identity_guard: 1, controlled_validation: 1, exclusive_queue: 1, source_archive_upload: 1,
        input_preflight_resources_v1: 1, ...(capability ? { precision_library_staging_v1: 1 } : {}) } },
      machine: { cpu_topology: { node_cpu_lists: { node0: '0-1' }, online_cpus: '0-1' } } }),
      bindStoreIdentity: f.client.bindStoreIdentity.bind(f.client),
      uploadSourceArchive: async (...args: Parameters<RunnerClient['uploadSourceArchive']>) => {
        const response = await f.runner.uploadSourceArchive(...args); return { ...response, workspace_path: posix(response.workspace_path) };
      },
      stagePrecisionLibraryContent: async (...args: Parameters<RunnerClient['stagePrecisionLibraryContent']>) => {
        contentRequests++; const response = await f.runner.stagePrecisionLibraryContent(...args);
        return response.status === 'STAGED' ? { ...response, workspace_path: posix(response.workspace_path) } : response;
      },
      submitExperiment: async (plan: any) => { plans.push(plan); return { experiment_id: plan.experiment.experiment_id }; },
      getExperiment: async (id: string) => ({ experiment_id: id, task_id: id.slice('precision-library-load:'.length), status: 'SUCCEEDED', queue: { released_at: 'now' } }),
      getCommandExecutions: async (id: string) => ({ experiment_id: id, command_executions: [{ step: 'EVALUATOR_SETUP', sequence: 0,
        exit_code: 0, timed_out: false, cancelled: false, stdout: 'LOAD_OK', stderr: '' }] }),
      cancelExperiment: async () => ({}),
    };
    const assets = { filesRoot: () => f.local, verify: async () => {
      verifies++;
      for (const file of f.files) {
        const actual = fs.readFileSync(path.join(f.local, ...file.path.split('/')));
        if (actual.length !== file.bytes || createHash('sha256').update(actual).digest('hex') !== file.sha256) throw new Error('local asset changed');
      }
      return { name: 'fixture', state: 'READY', entry_path: 'lib/image.so', sha256: assetDigest, files: f.files };
    } };
    const run = (i: number, control = controlIdentity) => {
      const workId = i.toString(16).padStart(64, '0');
      return checkPrecisionLibraries({ workId, experimentId: `precision-library-load:${workId}`, assetIds: ['fixture'], digests: { fixture: assetDigest },
        machine: { runner: { endpoint: f.server.url, token, request_timeout_ms: 5000, poll_interval_ms: 250 }, target: { workspace_root: posix(f.workspace) } } as any,
        assets: assets as any, controlIdentity: control, client: runner as any, signal: new AbortController().signal });
    };
    assert.equal((await run(20)).ok, true);
    assert.equal((await run(21)).ok, true);
    assert.equal(f.uploads(), 1);
    assert.equal(plans.length, 2);
    assert.ok(plans.every(plan => plan.steps.length === 1 && plan.steps[0].command.args[2] === LOAD_PROBE));
    assert.notEqual(plans[0].steps[0].command.cwd, plans[1].steps[0].command.cwd);
    const otherControl = { ...controlIdentity, database_id: '44444444-4444-4444-8444-444444444444' };
    assert.equal((await run(20, otherControl)).ok, true);
    assert.notEqual(plans[0].steps[0].command.cwd, plans[2].steps[0].command.cwd, 'the same work ID in another control store has an isolated runnable path');
    assert.equal(f.uploads(), 2);
    const requestsBeforeFallback = contentRequests;
    capability = false;
    assert.equal((await run(22)).ok, true);
    assert.equal(f.uploads(), 3);
    assert.equal(contentRequests, requestsBeforeFallback, 'older Runner receives no new RPC');
    fs.writeFileSync(path.join(f.local, 'lib', 'image.so'), 'locally changed');
    await assert.rejects(run(23), /local asset changed/);
    assert.equal(verifies, 5); assert.equal(plans.length, 4);
  } finally { await f.close(); }
});

test('concurrent same-run requests and a lost upload response reconcile staged bytes without overwriting', async () => {
  const f = await fixture();
  try {
    await Promise.all([f.stage(1), f.stage(1), f.stage(2)]);
    assert.equal(f.uploads(), 1, 'concurrent preflights share initial seeding without sharing runnable files');
    for (const number of [1, 2]) assert.deepEqual(fs.readFileSync(path.join(f.remote(number), 'lib', 'image.so')), f.bytes);
    const lost = { ...f.runner, uploadSourceArchive: async (...args: Parameters<RunnerClient['uploadSourceArchive']>) => {
      await f.runner.uploadSourceArchive(...args);
      throw new RunnerClientError(null, 'CONNECTION_FAILED', 'simulated lost response');
    } };
    // Use a different pinned manifest so this request must upload before the response is lost.
    const changed = Buffer.from('different-pinned-content');
    fs.writeFileSync(path.join(f.local, 'lib', 'image.so'), changed);
    const files = f.files.map(file => file.path.endsWith('image.so') ? { ...file, bytes: changed.length, sha256: createHash('sha256').update(changed).digest('hex') } : file);
    await stagePrecisionLibraryViaRunner({ localRoot: f.local, remoteRoot: f.remote(3), controlIdentity, runnerScope: f.runnerScope, files, runner: lost });
    assert.deepEqual(fs.readFileSync(path.join(f.remote(3), 'lib', 'image.so')), changed);
  } finally { await f.close(); }
});

test('cache is bound to the Runner store and cannot import an arbitrary mutable workspace', async () => {
  const f = await fixture();
  let second: Awaited<ReturnType<typeof startRunnerHttpServer>> | undefined;
  try {
    await f.stage(1);
    second = await startRunnerHttpServer({ host: '127.0.0.1', port: 0, token, dbPath: path.join(f.root, 'other.sqlite'), workspaceRoot: f.workspace });
    const other = new RunnerClient({ baseUrl: second.url, token });
    const otherStore = (await other.health()).store_instance_id!;
    assert.notEqual(otherStore, f.store); other.bindStoreIdentity(otherStore);
    const request = { action: 'MATERIALIZE' as const, workspace_path: f.remote(5), control_identity: controlIdentity, files: f.files };
    assert.equal((await other.stagePrecisionLibraryContent(request)).status, 'MISS');
    const differentControl = { ...controlIdentity, database_id: '44444444-4444-4444-8444-444444444444' };
    await assert.rejects(f.client.stagePrecisionLibraryContent(request), /身份不一致/);
    assert.equal((await f.client.stagePrecisionLibraryContent({ ...request, workspace_path: f.remote(6), control_identity: differentControl })).status, 'MISS');
    assert.equal((await f.client.stagePrecisionLibraryContent({ ...request, workspace_path: f.remote(7), control_identity: { ...controlIdentity, data_root_id: differentControl.database_id } })).status, 'MISS');
    const wrong = new RunnerClient({ baseUrl: second.url, token }); wrong.bindStoreIdentity(f.store);
    await assert.rejects(wrong.stagePrecisionLibraryContent(request), (error: any) => error.code === 'RUNNER_STORE_MISMATCH');
    await assert.rejects(other.stagePrecisionLibraryContent({ ...request, action: 'SEED', workspace_path: forward(path.join(f.workspace, 'mutable', 'source')) }), /仅支持独立精度预检目录/);
    await assert.rejects(other.stagePrecisionLibraryContent({ ...request, files: [{ ...f.files[0], path: '../escape.so' }] }), /无效的固定库文件清单/);
    const unguarded = await fetch(second.url + '/precision-library-content', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(request) });
    assert.equal(unguarded.status, 400);
  } finally { if (second) await second.close(); await f.close(); }
});

test('the same guarded Runner store can reuse verified content after an isolated fixture restart', async () => {
  const f = await fixture();
  let restarted: Awaited<ReturnType<typeof startRunnerHttpServer>> | undefined;
  try {
    await f.stage(1);
    await f.server.close();
    restarted = await startRunnerHttpServer({ host: '127.0.0.1', port: 0, token, dbPath: path.join(f.root, 'runner.sqlite'), workspaceRoot: f.workspace });
    const client = new RunnerClient({ baseUrl: restarted.url, token });
    assert.equal((await client.health()).store_instance_id, f.store); client.bindStoreIdentity(f.store);
    let uploads = 0;
    const runner = { uploadSourceArchive: async (...args: Parameters<RunnerClient['uploadSourceArchive']>) => { uploads++; return client.uploadSourceArchive(...args); },
      stagePrecisionLibraryContent: client.stagePrecisionLibraryContent.bind(client) };
    await stagePrecisionLibraryViaRunner({ localRoot: f.local, remoteRoot: f.remote(8), controlIdentity,
      runnerScope: { endpoint: restarted.url, store: f.store }, files: f.files, runner });
    assert.equal(uploads, 0);
    assert.deepEqual(fs.readFileSync(path.join(f.remote(8), 'lib', 'image.so')), f.bytes);
  } finally {
    if (restarted) await restarted.close();
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
