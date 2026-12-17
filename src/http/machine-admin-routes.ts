import type { IncomingMessage, ServerResponse } from 'node:http';
import { readJson, sendJson } from './json.js';
import type { MachineService } from '../machines/service.js';
import { MachineError } from '../machines/errors.js';

function role(req: IncomingMessage): string {
  const auth = (req as IncomingMessage & { auth?: { role?: string } }).auth;
  return auth?.role ?? 'USER';
}
function assertAdmin(req: IncomingMessage): void {
  if (role(req) !== 'ADMIN') throw new MachineError('INPUT_INVALID', '只有管理员可以管理执行机器。');
}

/** 执行机器管理接口：/v1/machines/admin/*（旧 /v1/machines 列表接口保持不动）。 */
export async function machineAdminRoutes(req: IncomingMessage, res: ServerResponse, url: URL, service: MachineService, onChanged?: () => void): Promise<boolean> {
  const plain = /^\/v1\/machines\/?$/.test(url.pathname);
  const match = plain ? [url.pathname, ''] as RegExpMatchArray : url.pathname.match(/^\/v1\/machines\/admin(?:\/(.*))?$/);
  if (!match) return false;
  const rest = (match[1] ?? '').replace(/\/$/, '');
  const method = req.method ?? 'GET';
  const changed = () => onChanged?.();
  try {
    if (!rest && method === 'GET') {
      sendJson(res, 200, { machines: service.list(url.searchParams.get('enabled') === '1') });
      return true;
    }
    if (!rest && method === 'POST') {
      assertAdmin(req);
      const machine = await service.register(await readJson(req) as never);
      changed();
      sendJson(res, 201, { machine });
      return true;
    }
    if (rest === 'probe' && method === 'POST') {
      assertAdmin(req);
      sendJson(res, 200, { ok: true, result: await service.probe(await readJson(req) as never) });
      return true;
    }
    const [machineId, action] = rest.split('/');
    if (!machineId) return false;
    if (!action && method === 'GET') { sendJson(res, 200, { machine: service.get(machineId) }); return true; }
    if (!action && method === 'PUT') {
      assertAdmin(req);
      const machine = await service.update(machineId, await readJson(req) as never);
      changed();
      sendJson(res, 200, { machine });
      return true;
    }
    if (!action && method === 'DELETE') { assertAdmin(req); service.remove(machineId); changed(); sendJson(res, 200, { ok: true }); return true; }
    if (action === 'check' && method === 'POST') {
      assertAdmin(req);
      const machine = await service.check(machineId);
      changed();
      sendJson(res, 200, { machine });
      return true;
    }
    if (action === 'toggle' && method === 'POST') {
      assertAdmin(req);
      const body = await readJson(req) as { enabled?: boolean };
      const machine = service.toggle(machineId, body.enabled !== false);
      changed();
      sendJson(res, 200, { machine });
      return true;
    }
    return false;
  } catch (error) {
    if (error instanceof MachineError) {
      sendJson(res, error.status, { error: { code: error.code, message: error.message } });
      return true;
    }
    throw error;
  }
}