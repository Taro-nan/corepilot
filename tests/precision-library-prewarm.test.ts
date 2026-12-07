import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TestingStore } from '../src/storage/testing-store.js';
import { TestingAssetService } from '../src/application/testing-assets.js';
import { RunnerClient } from '../src/client/runner-client.js';
import { startRunnerHttpServer } from '../src/runner/http-server.js';
import { prewarmPrecisionLibraries } from '../src/application/precision-library-prewarm.js';
import { checkPrecisionLibraries, LOAD_PROBE } from '../src/application/precision-library-preflight.js';
import { pinnedLibraryFiles } from '../src/core/pinned-library-identity.js';
import { reusePreparedLibraryVerification, verifyPrecisionLibrary } from '../src/application/precision-library-verification.js';

const control = { database_id: '22222222-2222-4222-8222-222222222222', data_root_id: '33333333-3333-4333-8333-333333333333' };
const token = 'scratch-runner-token';

async function fixture() {
  // Windows' tar cannot extract the deeply scoped cache below the long default temp path.
  const temporary = process.platform === 'win32' ? path.parse(os.tmpdir()).root : os.tmpdir();
  const root = fs.mkdtempSync(path.join(temporary, 'cpw-'));
  const workspace = path.join(root, 'runner'), data = path.join(root, 'data'); fs.mkdirSync(workspace);
  const assets = new TestingAssetService(new TestingStore(data));
  const asset = assets.create({ name: 'scratch-pinned' });
  await assets.upload(asset.asset_id, 'lib/entry.so', (async function* () { yield Buffer.from('pinned entry'); })());
  await assets.upload(asset.asset_id, 'include/api.h', (async function* () { yield Buffer.from('int fixture(void);'); })());
  const pinned = await assets.finalize(asset.asset_id, { entry_path: 'lib/entry.so' });
  const server = await startRunnerHttpServer({ host: '127.0.0.1', port: 0, token, dbPath: path.join(root, 'runner.sqlite'), workspaceRoot: workspace });
  const client = new RunnerClient({ baseUrl: server.url, token });
  const health = await client.health(), store = health.store_instance_id!; client.bindStoreIdentity(store);
  const posix = (p: string) => p.replaceAll('\\', '/').replace(/^[A-Za-z]:/, '');
  const remoteRoot = posix(workspace), plans: any[] = [], actions: string[] = [];
  let uploads = 0, verifies = 0, getters = 0, prewarmCapability = true;
  let failNext = false;
  let gate: Promise<void> | undefined, began: (() => void) | undefined, onGet: ((count: number) => void) | undefined;
  const registry = { get: (id: string) => { getters++; onGet?.(getters); return assets.get(id); }, filesRoot: assets.filesRoot.bind(assets),
    verify: async (id: string) => { verifies++; began?.(); await gate; if (failNext) { failNext = false; throw new Error('transient verification failure'); } return assets.verify(id); } };
  const runner = {
    probe: async () => ({ health: { ...health, resource_enforcement: 'REQUIRED' as const,
      capabilities: { ...health.capabilities!, ...(prewarmCapability ? {} : { precision_library_prewarm_v1: undefined }) } },
      machine: { cpu_topology: { node_cpu_lists: { node0: '0-1' }, online_cpus: '0-1' } } as any }),
    bindStoreIdentity: client.bindStoreIdentity.bind(client),
    uploadSourceArchive: async (...args: Parameters<RunnerClient['uploadSourceArchive']>) => {
      uploads++; const result = await client.uploadSourceArchive(...args); return { ...result, workspace_path: posix(result.workspace_path) };
    },
    stagePrecisionLibraryContent: async (...args: Parameters<RunnerClient['stagePrecisionLibraryContent']>) => {
      actions.push(args[0].action); const result = await client.stagePrecisionLibraryContent(...args);
      return result.status === 'STAGED' ? { ...result, workspace_path: posix(result.workspace_path) } : result;
    },
    submitExperiment: async (plan: any) => { plans.push(plan); return { experiment_id: plan.experiment.experiment_id }; },
    getExperiment: async (id: string) => ({ experiment_id: id, task_id: id.slice('precision-library-load:'.length), status: 'SUCCEEDED', queue: { released_at: 'now' } }),
    getCommandExecutions: async (id: string) => ({ experiment_id: id, command_executions: [{ step: 'EVALUATOR_SETUP', sequence: 0,
      exit_code: 0, timed_out: false, cancelled: false, stdout: 'LOAD_OK', stderr: '' }] }),
    cancelExperiment: async () => ({}),
  };
  const machine = { identity: { machine_id: 'scratch', name: 'scratch', revision: 1 },
    runner: { mode: 'rpc', endpoint: server.url, token, request_timeout_ms: 5000, poll_interval_ms: 250 }, target: { workspace_root: remoteRoot } } as any;
  const warm = () => prewarmPrecisionLibraries({ machine, assets: registry, assetIds: [asset.asset_id], control,
    signal: new AbortController().signal, guard: () => {}, client: runner as any });
  const formal = (n: number, identity = control) => {
    const workId = n.toString(16).padStart(64, '0');
    return checkPrecisionLibraries({ workId, experimentId: `precision-library-load:${workId}`, assetIds: [asset.asset_id],
      digests: { [asset.asset_id]: pinned.sha256! }, machine, assets: registry, controlIdentity: identity, client: runner as any,
      signal: new AbortController().signal });
  };
  return { root, workspace, store, assets, registry, machine, pinned, warm, formal, plans, actions, uploads: () => uploads, verifies: () => verifies,
    oldRunner: () => { prewarmCapability = false; },
    failNextVerify: () => { failNext = true; },
    holdVerify: (promise: Promise<void>, start: () => void, onRead?: (count: number) => void) => { gate = promise; began = start; onGet = onRead; },
    clearVerifyGate: () => { gate = undefined; began = undefined; onGet = undefined; },
    close: async () => { await server.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}

function canUsePosixFixture(root: string): boolean {
  return process.platform !== 'win32' || path.parse(root).root.toLowerCase() === path.parse(process.cwd()).root.toLowerCase();
}

test('prewarm verifies once, avoids run trees, and the formal load materializes verified cached bytes', async t => {
  const f = await fixture();
  try {
    if (!canUsePosixFixture(f.root)) { t.skip('fixture requires the temporary directory on the current drive'); return; }
    await Promise.all([f.warm(), f.warm()]); await f.warm();
    assert.equal(f.verifies(), 1); assert.equal(f.uploads(), 1);
    assert.equal(fs.existsSync(path.join(f.workspace, 'precision-library-preflight')), false);
    assert.equal((await f.formal(1)).ok, true);
    assert.equal(f.verifies(), 1); assert.equal(f.uploads(), 1);
    assert.equal(f.plans.length, 1); assert.equal(f.plans[0].steps[0].command.args[2], LOAD_PROBE);
    assert.equal(fs.readFileSync(path.resolve(f.plans[0].steps[0].command.args[3]), 'utf8'), 'pinned entry');
    assert.ok(f.actions.includes('CACHE_STATUS')); assert.ok(f.actions.includes('MATERIALIZE'));
  } finally { await f.close(); }
});

test('a failed concurrent speculative verification does not poison the formal preflight', async t => {
  const f = await fixture();
  try {
    if (!canUsePosixFixture(f.root)) { t.skip('fixture requires the temporary directory on the current drive'); return; }
    let release!: () => void, started!: () => void, inspected!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const begin = new Promise<void>(resolve => { started = resolve; });
    const second = new Promise<void>(resolve => { inspected = resolve; });
    f.failNextVerify(); f.holdVerify(gate, started, count => { if (count >= 3) inspected(); });
    const warm = f.warm().then(() => null, error => error as Error); await begin;
    const formal = f.formal(5); await second; release();
    const [error, result] = await Promise.all([warm, formal]);
    assert.match(error!.message, /transient/); assert.equal(result.ok, true);
    assert.equal(f.verifies(), 2); assert.equal(f.uploads(), 1); assert.equal(f.plans.length, 1);
  } finally { f.clearVerifyGate(); await f.close(); }
});

test('corrupt cache is never warmed as valid and formal preflight repairs it', async t => {
  const f = await fixture();
  try {
    if (!canUsePosixFixture(f.root)) { t.skip('fixture requires the temporary directory on the current drive'); return; }
    await f.warm();
    const cache = path.join(f.workspace, '.precision-library-content-v1', f.store, control.database_id, control.data_root_id,
      pinnedLibraryFiles(f.pinned.files).identity, 'source', 'lib', 'entry.so');
    fs.writeFileSync(cache, 'corrupted');
    await f.warm(); assert.equal(f.uploads(), 1);
    assert.equal((await f.formal(6)).ok, true);
    assert.equal(f.uploads(), 2); assert.equal(fs.readFileSync(cache, 'utf8'), 'pinned entry');
  } finally { await f.close(); }
});

test('a different control identity does not reuse a previous verification or cache', async t => {
  const f = await fixture();
  try {
    if (!canUsePosixFixture(f.root)) { t.skip('fixture requires the temporary directory on the current drive'); return; }
    await f.warm();
    const other = { ...control, database_id: '44444444-4444-4444-8444-444444444444' };
    assert.equal((await f.formal(7, other)).ok, true);
    assert.equal(f.verifies(), 2); assert.equal(f.uploads(), 2);
  } finally { await f.close(); }
});

test('prepared local verification remains scoped by the Runner store', async t => {
  const f = await fixture();
  try {
    if (!canUsePosixFixture(f.root)) { t.skip('fixture requires the temporary directory on the current drive'); return; }
    await f.warm();
    const input = { assets: f.registry, id: f.pinned.asset_id, digest: f.pinned.sha256!, control,
      endpoint: f.machine.runner.endpoint, root: f.machine.target.workspace_root };
    assert.ok(await reusePreparedLibraryVerification(input)); assert.equal(f.verifies(), 1);
    f.assets.rename(f.pinned.asset_id, 'Renamed library');
    assert.equal((await reusePreparedLibraryVerification(input))?.name, 'Renamed library');
    assert.equal(f.verifies(), 1);
    await verifyPrecisionLibrary({ assets: f.registry, id: input.id, digest: input.digest,
      scope: { control, endpoint: input.endpoint, root: input.root, store: '55555555-5555-4555-8555-555555555555' } });
    assert.equal(f.verifies(), 2);
    assert.equal(await reusePreparedLibraryVerification(input), undefined, 'ambiguous Runner stores are not guessed');
  } finally { await f.close(); }
});

test('a concurrent prewarm and formal preflight share the actual verification and one upload', async t => {
  const f = await fixture();
  try {
    if (!canUsePosixFixture(f.root)) { t.skip('fixture requires the temporary directory on the current drive'); return; }
    let release!: () => void, started!: () => void, inspected!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const begin = new Promise<void>(resolve => { started = resolve; });
    const second = new Promise<void>(resolve => { inspected = resolve; });
    f.holdVerify(gate, started, count => { if (count >= 3) inspected(); });
    const warm = f.warm(); await begin;
    const formal = f.formal(2); await second; release();
    const [, result] = await Promise.all([warm, formal]); assert.equal(result.ok, true);
    assert.equal(f.verifies(), 1); assert.equal(f.uploads(), 1); assert.equal(f.plans.length, 1);
  } finally { f.clearVerifyGate(); await f.close(); }
});

test('old staging-only Runner skips speculative upload; formal preflight still stages and loads', async t => {
  const f = await fixture();
  try {
    if (!canUsePosixFixture(f.root)) { t.skip('fixture requires the temporary directory on the current drive'); return; }
    f.oldRunner(); await f.warm();
    assert.equal(f.verifies(), 0); assert.equal(f.uploads(), 0); assert.equal(f.actions.length, 0);
    assert.equal((await f.formal(3)).ok, true);
    assert.equal(f.uploads(), 1); assert.equal(f.plans.length, 1); assert.ok(!f.actions.includes('CACHE_STATUS'));
    assert.equal((await f.formal(8)).ok, true);
    assert.equal(f.verifies(), 2, 'the staging-only Runner retains per-preflight local verification');
    assert.equal(f.plans.length, 2);
  } finally { await f.close(); }
});

test('local content changes invalidate the shared verification before a fresh load', async t => {
  const f = await fixture();
  try {
    if (!canUsePosixFixture(f.root)) { t.skip('fixture requires the temporary directory on the current drive'); return; }
    await f.warm();
    const filename = path.join(f.assets.filesRoot(f.pinned.asset_id), 'lib', 'entry.so');
    const previous = fs.statSync(filename);
    fs.writeFileSync(filename, 'altered data');
    fs.utimesSync(filename, previous.atime, previous.mtime);
    await assert.rejects(f.formal(4), /内容已变化/);
    assert.equal(f.plans.length, 0);
  } finally { await f.close(); }
});
