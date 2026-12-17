import type { IncomingMessage, ServerResponse } from 'node:http';
import type { UserIdentity } from '../contracts/auth.js';
import { ModelRegistryError, type ModelRegistryService } from '../model-registry/service.js';
import { ApiError } from '../core/api-error.js';
import { readJson, sendJson } from './json.js';

const root = '/v1/models';

function identity(req: IncomingMessage): UserIdentity {
  const auth = (req as IncomingMessage & { auth?: UserIdentity }).auth;
  if (!auth) throw new ApiError(401, 'UNAUTHENTICATED', '请先登录。');
  return auth;
}

function text(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new ApiError(400, 'INVALID_ARGUMENT', '参数 ' + key + ' 无效。');
  return value;
}

/** /v1/models：当前用户的模型凭据维护。 */
export async function modelRoutes(req: IncomingMessage, res: ServerResponse, url: URL, service: ModelRegistryService): Promise<boolean> {
  if (url.pathname !== root && !url.pathname.startsWith(root + '/')) return false;
  const user = identity(req);
  const route = url.pathname.slice(root.length);
  const method = req.method;
  try {
    if (!route && method === 'GET') sendJson(res, 200, { models: service.list(user.id) });
    else if (!route && method === 'POST') {
      const body = await readJson(req);
      sendJson(res, 200, { model: service.save(user.id, { endpoint: text(body, 'endpoint') ?? '',
        model_id: text(body, 'model_id') ?? '', api_key: text(body, 'api_key') ?? '' }) });
    } else if (route === '/sources' && method === 'GET') sendJson(res, 200, { sources: service.sources() });
    else if (route === '/discover' && method === 'POST') {
      const body = await readJson(req);
      sendJson(res, 200, { models: await service.discover({ endpoint: text(body, 'endpoint') ?? '', api_key: text(body, 'api_key') ?? '' }) });
    } else {
      const match = /^\/([a-f0-9-]{36})$/.exec(route);
      if (!match) throw new ApiError(404, 'NOT_FOUND', '模型接口不存在。');
      const [, id] = match;
      if (method === 'PATCH') {
        const body = await readJson(req);
        sendJson(res, 200, { model: service.update(user.id, id, { endpoint: text(body, 'endpoint'),
          model_id: text(body, 'model_id'), api_key: text(body, 'api_key') }) });
      } else if (method === 'DELETE') { service.remove(user.id, id); sendJson(res, 200, { removed: true }); }
      else throw new ApiError(404, 'NOT_FOUND', '模型接口不存在。');
    }
  } catch (error) {
    if (error instanceof ModelRegistryError) {
      throw new ApiError(error.code === 'NOT_FOUND' ? 404 : error.code === 'DISCOVERY_FAILED' ? 502 : 400, error.code, error.message);
    }
    throw error;
  }
  return true;
}