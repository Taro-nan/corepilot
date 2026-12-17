import type { IncomingMessage, ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import type { OptStart } from '../optrun/contract.js';
import { OptRunError } from '../optrun/errors.js';
import type { OptRunService } from '../optrun/service.js';
import { ApiError } from '../core/api-error.js';
import { readJson, sendJson } from './json.js';
import type { UserIdentity } from '../contracts/auth.js';

function currentUser(req: IncomingMessage): UserIdentity {
  const auth = (req as IncomingMessage & { auth?: UserIdentity }).auth;
  if (!auth) throw new ApiError(401, 'UNAUTHENTICATED', '请先登录。');
  return auth;
}

function value(input: unknown, label: string): string {
  if (typeof input !== 'string' || !input.trim() || input.length > 512) {
    throw new OptRunError('INVALID_ARGUMENT', label + ' 参数无效。');
  }
  return input;
}

function startInput(body: Record<string, unknown>): OptStart {
  const { numaMode, thinking } = body;
  if ((numaMode !== 'AUTO' && numaMode !== 'MANUAL') || (thinking !== 'enabled' && thinking !== 'disabled')) {
    throw new OptRunError('INVALID_ARGUMENT', '请选择 NUMA 分配方式和思考模式。');
  }
  const node = body.numaNode;
  if (numaMode === 'MANUAL' && (typeof node !== 'number' || !Number.isSafeInteger(node) || node < 0)) {
    throw new OptRunError('NUMA_UNAVAILABLE', '请选择有效的 NUMA 节点。');
  }
  return { requestId: value(body.requestId, '请求标识'), projectId: value(body.projectId, '项目'),
    machine: value(body.machine, '服务器'), credentialId: value(body.credentialId, '模型'),
    sourceId: typeof body.sourceId === 'string' && body.sourceId.trim() ? body.sourceId.trim() : undefined,
    branch: typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : undefined,
    thinking, numaMode, numaNode: numaMode === 'MANUAL' ? node as number : null, path: value(body.path, '清单路径'),
    uploadId: value(body.uploadId, '上传凭据') };
}

async function stream(req: IncomingMessage, res: ServerResponse, url: URL, service: OptRunService, id: string): Promise<void> {
  service.get(id);
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  let attempt = url.searchParams.get('attempt') ?? '';
  const cursor = Number(url.searchParams.get('offset') ?? 0);
  let offset = Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0;
  let tail = url.searchParams.get('tail') === '1';
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  try {
    while (!controller.signal.aborted) {
      const event = await service.stream(id, attempt, offset, tail);
      tail = false;
      if (controller.signal.aborted) return;
      const more = event.more ?? (event.offset - (attempt === event.attempt ? offset : 0) >= 32768);
      res.write('data: ' + JSON.stringify({ ...event, more }) + '\n\n');
      if (event.run.status !== 'RUNNING' && !more) break;
      attempt = event.attempt;
      offset = event.offset;
      // 运行中保持小批次；历史日志块较大，允许更多缓冲，避免每块都断开重连。
      const highWater = event.run.status === 'RUNNING' ? 256 * 1024 : 32 * 1024 * 1024;
      if (res.writableLength > highWater) break;
      if (!more) await delay(1000, undefined, { signal: controller.signal });
      if (!(req as IncomingMessage & { auth?: unknown }).auth) break;
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally { res.end(); }
}

export async function optRoutes(req: IncomingMessage, res: ServerResponse, url: URL, service: OptRunService): Promise<boolean> {
  const root = '/v1/opt-runs';
  if (url.pathname !== root && !url.pathname.startsWith(root + '/')) return false;
  if (!(req as IncomingMessage & { auth?: unknown }).auth) throw new ApiError(401, 'UNAUTHENTICATED', '请先登录。');
  const route = url.pathname.slice(root.length);
  const method = req.method;
  try {
    if (route === '/servers' && method === 'GET') sendJson(res, 200, {
      ...service.config(currentUser(req).id),
      servers: await service.servers(),
    });
    else if (route === '/sources' && method === 'GET') sendJson(res, 200, { sources: service.sources(url.searchParams.get('machine') ?? undefined) });
    else if (route === '/branches' && method === 'GET') sendJson(res, 200, await service.branches(value(url.searchParams.get('source_id'), '源码仓库'), value(url.searchParams.get('machine'), '服务器')));
    else if (route === '/numa' && method === 'GET') sendJson(res, 200, await service.numa(value(url.searchParams.get('machine'), '服务器')));
    else if (route === '/parse' && method === 'GET') sendJson(res, 200, await service.parse(value(url.searchParams.get('machine'), '服务器'), value(url.searchParams.get('path'), '路径')));
    else if (route === '/upload' && method === 'POST') {
      const body = await readJson(req);
      if (body.filename !== 'prompt.txt') throw new OptRunError('PATH_INVALID', '请选择名为 prompt.txt 的文件。');
      if (typeof body.content !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(body.content)) throw new OptRunError('INVALID_ARGUMENT', '清单内容无效。');
      if (body.project_location !== undefined && typeof body.project_location !== 'string') throw new OptRunError('INVALID_ARGUMENT', '项目位置无效。');
      sendJson(res, 200, await service.upload(value(body.machine, '服务器'), value(body.source_id, '源码仓库'),
        Buffer.from(body.content, 'base64'), typeof body.project_location === 'string' ? body.project_location : undefined));
    } else if (!route && method === 'POST') sendJson(res, 200, { run: await service.start(startInput(await readJson(req)), currentUser(req).id) });
    else if (!route && method === 'GET') sendJson(res, 200, { runs: service.list(url.searchParams.get('project') ?? undefined) });
    else if (route === '/request' && method === 'GET') sendJson(res, 200, { run: service.byRequest(value(url.searchParams.get('id'), '请求标识')) });
    else {
      const match = /^\/([a-f0-9-]{36})(?:\/(interrupt|resume|reconcile|stream|manifests))?$/.exec(route);
      if (!match) throw new OptRunError('RUN_NOT_FOUND', '运行接口不存在。');
      const [, id, action] = match;
      if (!action && method === 'GET') sendJson(res, 200, { run: service.get(id) });
      else if (action === 'manifests' && method === 'GET') sendJson(res, 200, await service.manifests(id));
      else if (action === 'stream' && method === 'GET') await stream(req, res, url, service, id);
      else if (method === 'POST' && (action === 'interrupt' || action === 'resume' || action === 'reconcile')) {
        sendJson(res, 200, { run: await service[action](id) });
      } else throw new OptRunError('RUN_NOT_FOUND', '运行接口不存在。');
    }
  } catch (error) {
    if (error instanceof OptRunError) throw new ApiError(error.status, error.code, error.message);
    throw error;
  }
  return true;
}
