import type { IncomingMessage, ServerResponse } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { UserIdentity } from '../contracts/auth.js';
import type { SourceLibraryService } from '../source-library/service.js';
import { SourceLibraryError } from '../source-library/errors.js';
import { ApiError } from '../core/api-error.js';
import { readJson, sendJson } from './json.js';

type Identity = UserIdentity | undefined;

function user(req: IncomingMessage): UserIdentity {
  const auth = (req as IncomingMessage & { auth?: Identity }).auth;
  if (!auth) throw new ApiError(401, 'UNAUTHENTICATED', '请先登录。');
  return auth;
}

function admin(req: IncomingMessage): UserIdentity {
  const identity = user(req);
  if (identity.role !== 'ADMIN') throw new ApiError(403, 'FORBIDDEN', '需要管理员权限。');
  return identity;
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new ApiError(400, 'ASSET_INVALID', label + ' 不能为空。');
  return value;
}

const SOURCE_ARCHIVE_LIMIT = 1024 * 1024 * 1024;
const ASSET_ARCHIVE_LIMIT = 2 * 1024 * 1024 * 1024;

async function receiveFile(req: IncomingMessage, target: string, limit: number): Promise<void> {
  let size = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > limit) { callback(new ApiError(413, 'SOURCE_INVALID', '源码压缩包不能超过 1 GB。')); return; }
      callback(null, chunk);
    },
  });
  await pipeline(req, limiter, fs.createWriteStream(target, { mode: 0o600 }));
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new ApiError(413, 'ASSET_INVALID', '单个文件不能超过 200 MB。');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/** /v1/sources 与 /v1/assets：源码仓库与二进制库包。 */
export async function sourceLibraryRoutes(
  req: IncomingMessage, res: ServerResponse, url: URL, service: SourceLibraryService,
): Promise<boolean> {
  const pathname = url.pathname;
  if (!pathname.startsWith('/v1/sources') && !pathname.startsWith('/v1/assets')) {
    const projectSource = /^\/v1\/projects\/([^/]+)\/source$/.exec(pathname);
    if (!projectSource) return false;
    // 只处理读取；写入交给 project-routes 的 PUT /v1/projects/:id/source
    if (req.method !== 'GET') return false;
    user(req);
    sendJson(res, 200, { source: service.sourceForProject() });
    return true;
  }

  try {
    if (pathname === '/v1/sources/upload') {
      if (req.method !== 'POST') return false;
      admin(req);
      const name = url.searchParams.get('name') ?? '';
      const machineId = url.searchParams.get('machine_id') ?? '';
      if (!name.trim() || !machineId.trim()) throw new ApiError(400, 'INVALID_ARGUMENT', '请提供仓库名称和执行机器。');
      const temporary = path.join(os.tmpdir(), 'phyopt-source-' + randomUUID() + '.zip');
      try {
        await receiveFile(req, temporary, SOURCE_ARCHIVE_LIMIT);
        sendJson(res, 201, { source: await service.importSourceArchive({ name, machineId, archivePath: temporary }) });
      } finally {
        await fs.promises.rm(temporary, { force: true }).catch(() => {});
      }
      return true;
    }

    if (pathname === '/v1/sources') {
      if (req.method === 'GET') {
        user(req);
        if (url.searchParams.get('removed') === '1') { admin(req); sendJson(res, 200, { sources: service.listRemovedSources() }); }
        else sendJson(res, 200, { sources: service.listSources() });
        return true;
      }
      if (req.method === 'POST') {
        admin(req);
        const body = await readJson(req);
        sendJson(res, 201, { source: service.createSource({ name: text(body.name, '仓库名称'), repository_root: typeof body.repository_root === 'string' ? body.repository_root : undefined }) });
        return true;
      }
      return false;
    }

    const sourceFile = /^\/v1\/sources\/([a-f0-9-]{36})\/files$/.exec(pathname);
    if (sourceFile) {
      admin(req);
      if (req.method !== 'PUT') return false;
      const relative = url.searchParams.get('path') ?? '';
      service.writeSourceFile(sourceFile[1], relative, await readBody(req, 64 * 1024 * 1024));
      sendJson(res, 200, { ok: true });
      return true;
    }

    const sourceRestore = /^\/v1\/sources\/([a-f0-9-]{36})\/restore$/.exec(pathname);
    if (sourceRestore) {
      if (req.method !== 'POST') return false;
      admin(req);
      sendJson(res, 200, { source: service.restoreSource(sourceRestore[1]) });
      return true;
    }

    const sourceOne = /^\/v1\/sources\/([a-f0-9-]{36})$/.exec(pathname);
    if (sourceOne) {
      if (req.method === 'GET') { user(req); sendJson(res, 200, { source: await service.getSourceDetail(sourceOne[1]) }); return true; }
      if (req.method === 'DELETE') { admin(req); service.removeSource(sourceOne[1]); sendJson(res, 200, { removed: true }); return true; }
      return false;
    }

    if (pathname === '/v1/assets/upload') {
      if (req.method !== 'POST') return false;
      admin(req);
      const temporary = path.join(os.tmpdir(), 'phyopt-asset-' + randomUUID() + '.upload');
      try {
        let size = 0;
        const limiter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            size += chunk.length;
            if (size > ASSET_ARCHIVE_LIMIT) { callback(new ApiError(413, 'ASSET_INVALID', '库包压缩包不能超过 2 GB。')); return; }
            callback(null, chunk);
          },
        });
        await pipeline(req, limiter, fs.createWriteStream(temporary, { mode: 0o600 }));
        sendJson(res, 201, { asset: await service.importAssetArchive({
          name: url.searchParams.get('name') ?? '',
          version: url.searchParams.get('version') ?? '',
          category: url.searchParams.get('category') ?? undefined,
          machineId: url.searchParams.get('machine_id') ?? '',
          format: url.searchParams.get('format') ?? '',
          archivePath: temporary,
        }) });
      } finally {
        await fs.promises.rm(temporary, { force: true }).catch(() => {});
      }
      return true;
    }

    if (pathname === '/v1/assets') {
      if (req.method === 'GET') {
        user(req);
        sendJson(res, 200, { assets: service.listAssets({ architecture: url.searchParams.get('architecture') ?? undefined }) });
        return true;
      }
      if (req.method === 'POST') {
        admin(req);
        const body = await readJson(req);
        sendJson(res, 201, { asset: service.createAsset({
          name: text(body.name, '库包名称'),
          version: text(body.version, '版本号'),
          category: typeof body.category === 'string' ? body.category : null,
        }) });
        return true;
      }
      return false;
    }

    const assetFile = /^\/v1\/assets\/([a-f0-9-]{36})\/files$/.exec(pathname);
    if (assetFile) {
      admin(req);
      if (req.method !== 'PUT') return false;
      service.writeAssetFile(assetFile[1], url.searchParams.get('path') ?? '', await readBody(req, 200 * 1024 * 1024));
      sendJson(res, 200, { ok: true });
      return true;
    }

    const assetFinalize = /^\/v1\/assets\/([a-f0-9-]{36})\/finalize$/.exec(pathname);
    if (assetFinalize) {
      admin(req);
      if (req.method !== 'POST') return false;
      sendJson(res, 200, { asset: service.finalizeAsset(assetFinalize[1]) });
      return true;
    }

    const assetOne = /^\/v1\/assets\/([a-f0-9-]{36})$/.exec(pathname);
    if (assetOne) {
      if (req.method === 'GET') { user(req); sendJson(res, 200, { asset: service.getAsset(assetOne[1]) }); return true; }
      if (req.method === 'DELETE') { admin(req); service.removeAsset(assetOne[1]); sendJson(res, 200, { removed: true }); return true; }
      return false;
    }

    return false;
  } catch (error) {
    if (error instanceof SourceLibraryError) throw new ApiError(error.status, error.code, error.message, error.details);
    throw error;
  }
}