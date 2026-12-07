import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { RunnerClientError, type RunnerClient } from '../client/runner-client.js';
import { pinnedLibraryFiles } from '../core/pinned-library-identity.js';
import type { ControlIdentity } from '../contracts/control-identity.js';
import { PRECISION_LIBRARY_CACHE_DIR } from '../contracts/runner-rpc.js';

const execute = promisify(execFile);
type PinnedFile = { path: string; sha256: string; bytes: number };
const precisionSeeds = new Map<string, Promise<void>>();

function precisionSeedKey(scope: { endpoint: string; store: string }, base: string, control: ControlIdentity, identity: string): string {
  return JSON.stringify([scope.endpoint, scope.store, base, control.database_id, control.data_root_id, identity]);
}

async function waitForSeed(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise;
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const abort = () => { cleanup(); reject(signal.reason); };
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(() => { cleanup(); resolve(); }, error => { cleanup(); reject(error); });
  });
}

function contentFiles(root: string, current = root): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const filename = path.join(current, entry.name);
    if (entry.isSymbolicLink()) throw new Error('RPC 资产中不能包含符号链接。');
    if (entry.isDirectory()) files.push(...contentFiles(root, filename));
    else if (entry.isFile()) files.push(path.relative(root, filename).split(path.sep).join('/'));
    else throw new Error('RPC 资产中包含不支持的文件类型。');
  }
  return files.sort();
}

function checkedFile(root: string, relative: string): string {
  if (!/^[A-Za-z0-9_./+-]+$/.test(relative) || relative.startsWith('/') ||
      relative.split('/').some(part => !part || part === '.' || part === '..' || part === '.git')) throw new Error('RPC 资产包含无效的相对路径。');
  let current = root;
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error('RPC 资产路径不能经过符号链接。');
  }
  if (!fs.lstatSync(current).isFile()) throw new Error('RPC 资产必须是普通文件。');
  return current;
}

/** Stage an immutable content tree through the existing authenticated Runner RPC. */
export async function stageContentTreeViaRunner(input: {
  localRoot: string;
  remoteRoot: string;
  runner: Pick<RunnerClient, 'uploadSourceArchive'>;
  files?: PinnedFile[];
  signal?: AbortSignal;
  beforeUpload?: () => void;
}): Promise<{ remote_root: string; content_sha256: string; archive_sha256: string }> {
  input.signal?.throwIfAborted();
  const root = fs.realpathSync(input.localRoot);
  const paths = (input.files ? input.files.map(file => file.path) : contentFiles(root)).sort();
  if (!paths.length || new Set(paths).size !== paths.length) throw new Error('RPC 资产清单为空或包含重复路径。');
  const pins = new Map((input.files ?? []).map(file => [file.path, file]));
  const tree = createHash('sha256');
  for (const relative of paths) {
    input.signal?.throwIfAborted();
    const filename = checkedFile(root, relative), fileHash = createHash('sha256');
    let bytes = 0;
    tree.update(relative).update('\0');
    // Larger reads reduce event-loop churn while hashing pinned bundles; the
    // stream signal and per-chunk check both preserve cancellation.
    for await (const chunk of fs.createReadStream(filename, { highWaterMark: 1024 * 1024, signal: input.signal })) {
      input.signal?.throwIfAborted();
      const data = chunk as Buffer; tree.update(data); fileHash.update(data); bytes += data.length;
    }
    tree.update('\0');
    const pin = pins.get(relative);
    if (pin && (bytes !== pin.bytes || fileHash.digest('hex') !== pin.sha256.toLowerCase())) throw new Error(`RPC 资产内容已变化：${relative}`);
  }
  const expectedTree = tree.digest('hex');
  const temporary = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'corepilot-rpc-assets-'));
  const archive = path.join(temporary, 'content.tar.gz'), list = path.join(temporary, 'files.txt');
  try {
    // Prefixing paths with ./ prevents tar from interpreting filenames as options.
    await fs.promises.writeFile(list, paths.map(file => `./${file}`).join('\n') + '\n', 'utf8');
    await execute('tar', ['-czf', archive, '-C', root, '-T', list], { windowsHide: true, timeout: 600_000, maxBuffer: 1024 * 1024, signal: input.signal });
    const archiveHash = createHash('sha256');
    for await (const chunk of fs.createReadStream(archive, { highWaterMark: 1024 * 1024, signal: input.signal })) { input.signal?.throwIfAborted(); archiveHash.update(chunk); }
    const archiveSha = archiveHash.digest('hex');
    input.beforeUpload?.();
    input.signal?.throwIfAborted();
    const staged = await input.runner.uploadSourceArchive({ filename: archive, sha256: archiveSha, workspacePath: input.remoteRoot }, input.signal);
    if (staged.workspace_path.replaceAll('\\', '/') !== input.remoteRoot || staged.archive_sha256 !== archiveSha || staged.source_sha256 !== expectedTree) {
      throw new Error('Runner 返回的 RPC 资产路径或内容摘要不一致。');
    }
    return { remote_root: staged.workspace_path, content_sha256: expectedTree, archive_sha256: archiveSha };
  } finally {
    await fs.promises.rm(temporary, { recursive: true, force: true });
  }
}

/** Reuse is deliberately opt-in and limited to pinned precision preflight libraries. */
export async function stagePrecisionLibraryViaRunner(input: {
  localRoot: string; remoteRoot: string; files: PinnedFile[];
  controlIdentity: ControlIdentity;
  runnerScope: { endpoint: string; store: string };
  runner: Pick<RunnerClient, 'uploadSourceArchive' | 'stagePrecisionLibraryContent'>;
  stage?: typeof stageContentTreeViaRunner; signal?: AbortSignal;
}): Promise<void> {
  const { files, identity } = pinnedLibraryFiles(input.files);
  const localRoot = fs.realpathSync(input.localRoot);
  // Asset verification hashes the local files before this call. Still reject
  // symlinks in every path, including ancestor directories, on a cache hit.
  for (const file of files) { input.signal?.throwIfAborted(); checkedFile(localRoot, file.path); }
  const request = { workspace_path: input.remoteRoot, control_identity: input.controlIdentity, files };
  const materialize = async () => {
    const result = await input.runner.stagePrecisionLibraryContent({ action: 'MATERIALIZE', ...request }, input.signal);
    if (result.status === 'STAGED') {
      if (result.workspace_path.replaceAll('\\', '/') !== input.remoteRoot) throw new Error('Runner 返回的预检目录不一致。');
      return result;
    }
    if (result.status !== 'MISS' || typeof result.cache_invalid !== 'boolean') throw new Error('Runner 返回的库暂存状态无效。');
    return result;
  };
  const first = await materialize();
  if (first.status === 'STAGED') return;
  const replaceInvalid = first.cache_invalid;
  const base = path.posix.dirname(path.posix.dirname(path.posix.dirname(path.posix.dirname(input.remoteRoot))));
  const flightKey = precisionSeedKey(input.runnerScope, base, input.controlIdentity, identity);
  const pending = precisionSeeds.get(flightKey);
  if (pending) {
    try { await waitForSeed(pending, input.signal); }
    catch (error) { if (input.signal?.aborted) throw error; }
    const result = await materialize();
    if (result.status === 'STAGED') return;
  }
  const seed = stageAndSeed();
  if (!precisionSeeds.has(flightKey)) precisionSeeds.set(flightKey, seed);
  try { await seed; }
  finally { if (precisionSeeds.get(flightKey) === seed) precisionSeeds.delete(flightKey); }

  async function stageAndSeed(): Promise<void> {
    try {
      await (input.stage ?? stageContentTreeViaRunner)({ localRoot, remoteRoot: input.remoteRoot, files, runner: input.runner, signal: input.signal });
    } catch (error) {
      if (input.signal?.aborted) throw error;
      const busy = error instanceof RunnerClientError && error.code === 'SOURCE_UPLOAD_BUSY';
      const already = error instanceof RunnerClientError && error.code === 'SOURCE_ALREADY_STAGED';
      const disconnected = error instanceof TypeError || error instanceof RunnerClientError && ['CONNECTION_FAILED', 'REQUEST_TIMEOUT'].includes(error.code);
      if (!busy && !already && !disconnected) throw error;
      // A concurrent request or a lost response may already have staged this
      // exact run. Re-check its bytes; never replace a different workspace.
      let recovered = false;
      for (let attempt = 0; attempt < (busy ? 12 : 1); attempt++) {
        const result = await materialize();
        if (result.status === 'STAGED') { recovered = true; break; }
        if (!busy) break;
        await delay(Math.min(100 * 2 ** attempt, 3000), undefined, { signal: input.signal });
      }
      if (!recovered) throw error;
    }
    try {
      const result = await input.runner.stagePrecisionLibraryContent({ action: 'SEED', ...request, replace_invalid: replaceInvalid }, input.signal);
      if (result.status !== 'SEEDED') throw new Error('Runner 返回的库缓存状态无效。');
    } catch (error) {
      // Caching is optional: the isolated original upload remains usable. A
      // store-identity mismatch or cancellation must never be hidden.
      if (input.signal?.aborted || error instanceof RunnerClientError && ['RUNNER_STORE_MISMATCH', 'RUNNER_STORE_GUARD_UNAVAILABLE', 'RUNNER_STORE_IDENTITY_UNAVAILABLE', 'REQUEST_ABORTED'].includes(error.code)) throw error;
    }
  }
}

/** Populate only the content-addressed cache; no runnable preflight tree is created. */
export async function prewarmPrecisionLibraryViaRunner(input: {
  localRoot: string; remoteBase: string; files: PinnedFile[]; controlIdentity: ControlIdentity;
  runnerScope: { endpoint: string; store: string }; runner: Pick<RunnerClient, 'uploadSourceArchive' | 'stagePrecisionLibraryContent'>;
  signal?: AbortSignal; beforeUpload?: () => void;
}): Promise<boolean> {
  const { files, identity } = pinnedLibraryFiles(input.files);
  const base = input.remoteBase.replaceAll('\\', '/').replace(/\/+$/, '');
  if (!path.posix.isAbsolute(base)) throw new Error('库缓存目录无效。');
  const flightKey = precisionSeedKey(input.runnerScope, base, input.controlIdentity, identity);
  const status = async () => {
    const result = await input.runner.stagePrecisionLibraryContent({ action: 'CACHE_STATUS', workspace_root: base,
      control_identity: input.controlIdentity, files }, input.signal);
    if (result.status !== 'CACHED' && result.status !== 'MISS') throw new Error('Runner 返回的库缓存状态无效。');
    return result;
  };
  let result = await status();
  if (result.status === 'CACHED') return true;
  // A corrupt entry is left for the regular preflight's verified repair path.
  if (result.cache_invalid) return false;
  const pending = precisionSeeds.get(flightKey);
  if (pending) {
    try { await waitForSeed(pending, input.signal); }
    catch (error) { if (input.signal?.aborted) throw error; }
    result = await status();
    if (result.status === 'CACHED') return true;
    if (result.cache_invalid) return false;
  }
  const cache = path.posix.join(base, PRECISION_LIBRARY_CACHE_DIR, input.runnerScope.store,
    input.controlIdentity.database_id, input.controlIdentity.data_root_id, identity, 'source');
  const seed = (async () => {
    try { await stageContentTreeViaRunner({ localRoot: input.localRoot, remoteRoot: cache, files, runner: input.runner,
      signal: input.signal, beforeUpload: input.beforeUpload }); }
    catch (error) {
      if (input.signal?.aborted) throw error;
      // A concurrent Control process may have populated this identity first.
      if ((await status()).status !== 'CACHED') throw error;
    }
  })();
  if (!precisionSeeds.has(flightKey)) precisionSeeds.set(flightKey, seed);
  try { await seed; }
  finally { if (precisionSeeds.get(flightKey) === seed) precisionSeeds.delete(flightKey); }
  return (await status()).status === 'CACHED';
}
