import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ProjectOverviewService } from '../application/project-overview-service.js';
import { ApiError } from '../core/api-error.js';
import { sendJson } from './json.js';

function requireUser(req: IncomingMessage): void {
  if (!(req as IncomingMessage & { auth?: unknown }).auth) throw new ApiError(401, 'UNAUTHENTICATED', '请先登录。');
}

/** GET /v1/projects/:id/overview —— 项目概览只读聚合。 */
export async function overviewRoutes(req: IncomingMessage, res: ServerResponse, url: URL, service: ProjectOverviewService): Promise<boolean> {
  const match = url.pathname.match(/^\/v1\/projects\/([^/]+)\/overview$/);
  if (!match) return false;
  if ((req.method ?? 'GET') !== 'GET') return false;
  requireUser(req);
  const read = (name: string) => { const value = url.searchParams.get(name); return value && value.trim() ? value.trim() : null; };
  sendJson(res, 200, await service.overview(decodeURIComponent(match[1]), { source_id: read('source_id'), branch: read('branch'), machine_id: read('machine_id') }));
  return true;
}