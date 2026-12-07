import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { PinnedLibraryFile, PrecisionLibraryStagingRequest, PrecisionLibraryStagingResponse } from '../contracts/runner-rpc.js';
import { PRECISION_LIBRARY_CACHE_DIR } from '../contracts/runner-rpc.js';
import { pinnedLibraryFiles } from '../core/pinned-library-identity.js';
import { isControlIdentity } from '../contracts/control-identity.js';
import { ApiError } from '../core/api-error.js';
import { containedRunnerPath } from './source-archive.js';

class ContentMismatch extends Error {}

function regularFiles(root: string, current = root): string[] {
  const stat = fs.lstatSync(current);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new ContentMismatch('库目录不是普通目录');
  const files: string[] = [];
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    const name = path.join(current, entry.name);
    if (entry.isDirectory()) files.push(...regularFiles(root, name));
    else if (entry.isFile()) files.push(path.relative(root, name).split(path.sep).join('/'));
    else throw new ContentMismatch('库目录包含符号链接或非普通文件');
  }
  return files.sort();
}

async function verifyTree(root: string, files: PinnedLibraryFile[]): Promise<void> {
  if (JSON.stringify(regularFiles(root)) !== JSON.stringify(files.map(file => file.path))) throw new ContentMismatch('库文件清单不一致');
  for (const file of files) {
    const name = path.join(root, ...file.path.split('/'));
    const hash = createHash('sha256'); let bytes = 0;
    for await (const chunk of fs.createReadStream(name)) { hash.update(chunk); bytes += chunk.length; }
    if (bytes !== file.bytes || hash.digest('hex') !== file.sha256) throw new ContentMismatch(`库文件摘要不一致：${file.path}`);
  }
}

async function copyVerified(source: string, destination: string, files: PinnedLibraryFile[]): Promise<void> {
  if (JSON.stringify(regularFiles(source)) !== JSON.stringify(files.map(file => file.path))) throw new ContentMismatch('库文件清单不一致');
  await fs.promises.mkdir(destination);
  for (const file of files) {
    const from = path.join(source, ...file.path.split('/'));
    const to = path.join(destination, ...file.path.split('/'));
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    // COPYFILE_FICLONE is copy-on-write where supported and falls back to a
    // separate copy. Never hard-link a cache file into a runnable workspace.
    await fs.promises.copyFile(from, to, fs.constants.COPYFILE_FICLONE);
  }
  await verifyTree(destination, files);
}

function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }

function bindStageIdentity(runRoot: string, destination: string, store: string, control: PrecisionLibraryStagingRequest['control_identity'], identity: string): void {
  const marker = path.join(runRoot, 'precision-library-stage-v1.json');
  const expected = JSON.stringify({ store, database_id: control.database_id, data_root_id: control.data_root_id, identity, destination });
  if (!fs.existsSync(marker)) {
    // An old or foreign runnable tree has no provable origin. Never adopt it.
    if (fs.existsSync(destination)) throw new ApiError(409, 'LIBRARY_STAGE_IDENTITY_MISMATCH', '已有预检目录缺少可核验的暂存身份。');
    const temporary = path.join(runRoot, `.stage-identity-${randomUUID()}`);
    try {
      fs.writeFileSync(temporary, expected, { flag: 'wx', mode: 0o600 });
      try { fs.linkSync(temporary, marker); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    } finally { fs.rmSync(temporary, { force: true }); }
  }
  if (!fs.lstatSync(marker).isFile() || fs.lstatSync(marker).isSymbolicLink() || fs.readFileSync(marker, 'utf8') !== expected) {
    throw new ApiError(409, 'LIBRARY_STAGE_IDENTITY_MISMATCH', '预检暂存目录的控制端或 Runner 身份不一致。');
  }
}

/** Only pinned precision preflight trees may enter this per-store cache. */
export async function stagePrecisionLibraryContent(value: unknown, root: string, store: string): Promise<PrecisionLibraryStagingResponse> {
  if (!value || typeof value !== 'object') throw new ApiError(400, 'INVALID_LIBRARY_STAGE', '缺少库暂存请求。');
  const request = value as PrecisionLibraryStagingRequest;
  if (!['MATERIALIZE', 'SEED', 'CACHE_STATUS'].includes(request.action) || !isControlIdentity(request.control_identity)) throw new ApiError(400, 'INVALID_LIBRARY_STAGE', '无效的库暂存请求。');
  let pins: ReturnType<typeof pinnedLibraryFiles>;
  try { pins = pinnedLibraryFiles(request.files); }
  catch { throw new ApiError(400, 'INVALID_LIBRARY_STAGE', '无效的固定库文件清单。'); }
  if (request.action === 'CACHE_STATUS') {
    if (typeof request.workspace_root !== 'string' || !path.isAbsolute(request.workspace_root)) throw new ApiError(400, 'INVALID_LIBRARY_STAGE', '无效的库缓存目录。');
    const base = path.resolve(request.workspace_root);
    if (base !== path.resolve(root)) containedRunnerPath(root, base);
    const cache = containedRunnerPath(root, path.join(base, PRECISION_LIBRARY_CACHE_DIR, store,
      request.control_identity.database_id, request.control_identity.data_root_id, pins.identity, 'source'));
    try { await verifyTree(cache, pins.files); return { status: 'CACHED' }; }
    catch (error) {
      if (missing(error) || error instanceof ContentMismatch) return { status: 'MISS', cache_invalid: fs.existsSync(cache) };
      throw error;
    }
  }
  if (typeof request.workspace_path !== 'string' || (request.replace_invalid !== undefined && typeof request.replace_invalid !== 'boolean')) throw new ApiError(400, 'INVALID_LIBRARY_STAGE', '无效的库暂存请求。');
  const destination = containedRunnerPath(root, request.workspace_path);
  const parts = path.relative(path.resolve(root), destination).split(path.sep);
  const n = parts.length;
  if (n < 4 || parts[n - 4] !== 'precision-library-preflight' || !/^[a-f0-9]{64}$/.test(parts[n - 3]) ||
      !/^asset-(?:0|[1-9]\d*)$/.test(parts[n - 2]) || parts[n - 1] !== 'source') {
    throw new ApiError(400, 'INVALID_LIBRARY_STAGE', '库暂存仅支持独立精度预检目录。');
  }
  const base = path.dirname(path.dirname(path.dirname(path.dirname(destination))));
  const cachePath = path.join(base, PRECISION_LIBRARY_CACHE_DIR, store,
    request.control_identity.database_id, request.control_identity.data_root_id, pins.identity);
  const runRoot = path.dirname(destination);
  await fs.promises.mkdir(runRoot, { recursive: true });
  containedRunnerPath(root, runRoot);
  bindStageIdentity(runRoot, destination, store, request.control_identity, pins.identity);
  if (request.action === 'MATERIALIZE') {
    try {
      await verifyTree(destination, pins.files);
      return { status: 'STAGED', workspace_path: destination };
    } catch (error) {
      if (!missing(error) || fs.existsSync(destination)) throw new ApiError(409, 'STAGED_LIBRARY_CHANGED', '预检目录已有不同或不完整的内容。');
    }
  }
  let cacheRoot: string;
  try { cacheRoot = containedRunnerPath(root, cachePath); }
  catch (error) {
    if (request.action === 'MATERIALIZE' && error instanceof ApiError) return { status: 'MISS', cache_invalid: false };
    throw error;
  }
  const cache = path.join(cacheRoot, 'source');

  if (request.action === 'MATERIALIZE') {
    try {
      containedRunnerPath(root, cache);
      fs.lstatSync(cache);
    } catch (error) {
      if (missing(error)) return { status: 'MISS', cache_invalid: false };
      if (error instanceof ApiError) return { status: 'MISS', cache_invalid: true };
      throw error;
    }
    const temporary = path.join(runRoot, `.source-reuse-${randomUUID()}`);
    try {
      try { await copyVerified(cache, temporary, pins.files); }
      catch (error) {
        if (error instanceof ContentMismatch || missing(error) || (error as NodeJS.ErrnoException).code === 'ELOOP') return { status: 'MISS', cache_invalid: true };
        throw error;
      }
      try { await fs.promises.rename(temporary, destination); }
      catch (error) {
        // Another identical request may have completed while this one copied.
        try { await verifyTree(destination, pins.files); }
        catch { throw error; }
      }
      return { status: 'STAGED', workspace_path: destination };
    } finally { await fs.promises.rm(temporary, { recursive: true, force: true }); }
  }

  // Seed from the isolated, already uploaded preflight tree, never vice versa
  // via a hard link. Hash the independent copy before publishing it.
  await fs.promises.mkdir(cacheRoot, { recursive: true });
  containedRunnerPath(root, cacheRoot);
  const temporary = path.join(cacheRoot, `.source-seed-${randomUUID()}`);
  const displaced = path.join(cacheRoot, `.source-invalid-${randomUUID()}`);
  try {
    await copyVerified(destination, temporary, pins.files);
    if (request.replace_invalid) {
      try { await fs.promises.rename(cache, displaced); }
      catch (error) { if (!missing(error)) throw error; }
    }
    try { await fs.promises.rename(temporary, cache); }
    catch (error) {
      // A concurrent seed may have won; leave its entry for the next verified read.
      if (!fs.existsSync(cache)) throw error;
    }
    return { status: 'SEEDED' };
  } finally {
    await fs.promises.rm(temporary, { recursive: true, force: true });
    await fs.promises.rm(displaced, { recursive: true, force: true });
  }
}
