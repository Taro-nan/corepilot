import fs from 'node:fs';
import path from 'node:path';
import type { TestingAsset } from '../contracts/testing.js';
import type { ControlIdentity } from '../contracts/control-identity.js';
import type { TestingAssetService } from './testing-assets.js';
import { pinnedLibraryFiles } from '../core/pinned-library-identity.js';

type Assets = Pick<TestingAssetService, 'verify' | 'filesRoot'> & Partial<Pick<TestingAssetService, 'get'>>;
type Scope = { control: ControlIdentity; endpoint: string; store: string; root: string };
type Verified = { asset: TestingAsset; metadata: string; stamp: string; completed: number };
const checks = new Map<string, Promise<Verified>>();
const MAX_AGE_MS = 5 * 60_000;

function metadata(asset: TestingAsset): string {
  return JSON.stringify([asset.asset_id, asset.state, asset.sha256, asset.entry_path, asset.preload_paths ?? [], pinnedLibraryFiles(asset.files).files]);
}

/** Guard a verified result against changes to the local pinned files or their parent directories. */
function stamp(root: string, asset: TestingAsset): string {
  const absolute = fs.realpathSync(root), paths = new Set<string>([absolute]);
  for (const file of pinnedLibraryFiles(asset.files).files) {
    let current = absolute;
    for (const part of file.path.split('/')) { current = path.join(current, part); paths.add(current); }
  }
  return JSON.stringify([...paths].sort().map(name => {
    const stat = fs.lstatSync(name, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isDirectory() && !stat.isFile()) throw new Error('固定库包包含无效文件或符号链接。');
    return [name, stat.dev.toString(), stat.ino.toString(), stat.mode.toString(), stat.size.toString(), stat.mtimeNs.toString(), stat.ctimeNs.toString()];
  }));
}

async function waitFor<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => { cleanup(); reject(signal.reason); };
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}

/** Share actual verification only within the same Control, Runner and pinned asset identity. */
export async function verifyPrecisionLibrary(input: { assets: Assets; id: string; digest: string; scope?: Scope; signal?: AbortSignal }): Promise<TestingAsset> {
  input.signal?.throwIfAborted();
  if (!input.scope || !input.assets.get) return input.assets.verify(input.id);
  const root = input.assets.filesRoot(input.id);
  const key = JSON.stringify([input.scope.control.database_id, input.scope.control.data_root_id, input.scope.endpoint,
    input.scope.store, input.scope.root, fs.realpathSync(root), input.id, input.digest]);
  const inspect = () => {
    const asset = input.assets.get!(input.id);
    if (asset.state !== 'READY' || asset.sha256 !== input.digest) throw new Error(`库包 ${input.id} 已变化或尚未就绪。`);
    return { asset, metadata: metadata(asset), stamp: stamp(root, asset) };
  };
  let observed = inspect();
  let promise = checks.get(key);
  if (promise) {
    let previous: Verified;
    try { previous = await waitFor(promise, input.signal); }
    catch (error) {
      if (input.signal?.aborted) throw error;
      if (checks.get(key) === promise) checks.delete(key);
      // Optional preparation may fail; the actual preflight gets a fresh check.
      return verifyPrecisionLibrary(input);
    }
    input.signal?.throwIfAborted();
    observed = inspect();
    if (Date.now() - previous.completed < MAX_AGE_MS && previous.metadata === observed.metadata && previous.stamp === observed.stamp) return observed.asset;
    if (checks.get(key) !== promise) return verifyPrecisionLibrary(input);
    checks.delete(key);
  }
  const before = observed;
  const created = (async (): Promise<Verified> => {
    const asset = await input.assets.verify(input.id);
    const after = inspect();
    if (metadata(asset) !== before.metadata || after.metadata !== before.metadata || after.stamp !== before.stamp) throw new Error(`库包 ${input.id} 在核验期间发生变化。`);
    return { asset: after.asset, metadata: after.metadata, stamp: after.stamp, completed: Date.now() };
  })();
  checks.set(key, created);
  void created.catch(() => { if (checks.get(key) === created) checks.delete(key); });
  // Bound completed entries without cancelling in-flight verification.
  if (checks.size > 128) {
    for (const [oldKey, old] of checks) {
      if (oldKey === key) continue;
      void old.then(() => { if (checks.size > 128 && checks.get(oldKey) === old) checks.delete(oldKey); }, () => {});
      if (checks.size <= 128) break;
    }
  }
  const verified = await waitFor(created, input.signal);
  input.signal?.throwIfAborted();
  return verified.asset;
}

/** Reuse a unique prepared verification while fixing a work's local asset pins. */
export async function reusePreparedLibraryVerification(input: {
  assets: Assets; id: string; digest: string; control: ControlIdentity; endpoint: string; root: string;
}): Promise<TestingAsset | undefined> {
  if (!input.assets.get || !checks.size) return undefined;
  const local = fs.realpathSync(input.assets.filesRoot(input.id));
  const matches = [...checks.keys()].map(key => JSON.parse(key) as string[]).filter(parts =>
    parts[0] === input.control.database_id && parts[1] === input.control.data_root_id && parts[2] === input.endpoint &&
    parts[4] === input.root && parts[5] === local && parts[6] === input.id && parts[7] === input.digest);
  // If an endpoint has changed Runner stores, do not guess which proof applies.
  if (matches.length !== 1) return undefined;
  return verifyPrecisionLibrary({ assets: input.assets, id: input.id, digest: input.digest,
    scope: { control: input.control, endpoint: input.endpoint, store: matches[0][3], root: input.root } });
}
