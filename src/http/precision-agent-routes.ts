import type http from 'node:http';
import type { PrecisionAgentService } from '../application/precision-agent-service.js';
import type { ControlIdentity } from '../contracts/control-identity.js';
import type { CreatePrecisionBatchInput } from '../contracts/precision-agent.js';
import { ApiError } from '../core/api-error.js';
import { readJson, sendJson } from './json.js';

export async function precisionAgentRoutes(req: http.IncomingMessage, res: http.ServerResponse, url: URL, service: PrecisionAgentService,
  assertOwnership: () => void, controlIdentity?: ControlIdentity): Promise<boolean> {
  if (!url.pathname.startsWith('/v1/precision-agent/')) return false;
  const method = req.method ?? 'GET';
  try {
  const inventory = url.pathname.match(/^\/v1\/precision-agent\/projects\/([^/]+)\/inventory$/);
  if (inventory) {
    const projectId = decodeURIComponent(inventory[1]);
    if (method === 'GET') { sendJson(res, 200, { inventory: service.getInventory(projectId) }); return true; }
    if (method === 'POST') {
      assertOwnership();
      const body = await readJson(req);
      const assetIds = Array.isArray(body.asset_ids) ? body.asset_ids.filter((item: unknown): item is string => typeof item === 'string') : [];
      sendJson(res, 200, { inventory: await service.inventory(projectId, assetIds) }); return true;
    }
  }
  const mappings = url.pathname.match(/^\/v1\/precision-agent\/projects\/([^/]+)\/mappings$/);
  if (mappings && method === 'GET') { sendJson(res, 200, { mappings: service.mappings(decodeURIComponent(mappings[1])) }); return true; }
  const confirm = url.pathname.match(/^\/v1\/precision-agent\/projects\/([^/]+)\/mappings\/([^/]+)\/confirm$/);
  if (confirm && method === 'POST') {
    assertOwnership(); sendJson(res, 200, { mapping: service.confirmMapping(decodeURIComponent(confirm[1]), decodeURIComponent(confirm[2])) }); return true;
  }
  if (url.pathname === '/v1/precision-agent/batches' && method === 'POST') {
    assertOwnership();
    const body = await readJson(req);
    if (typeof body.project_id !== 'string' || typeof body.mapping_id !== 'string' || typeof body.machine_id !== 'string' || !body.plan) throw new ApiError(400, 'INVALID_ARGUMENT', 'project_id, mapping_id, machine_id and plan are required.');
    sendJson(res, 202, { report: await service.createBatch({ ...(body as unknown as CreatePrecisionBatchInput), control_identity: controlIdentity }, controlIdentity) }); return true;
  }
  const batch = url.pathname.match(/^\/v1\/precision-agent\/projects\/([^/]+)\/batches\/([^/]+)$/);
  if (batch) {
    const projectId = decodeURIComponent(batch[1]), batchId = decodeURIComponent(batch[2]);
    if (method === 'GET') { sendJson(res, 200, { report: await service.refreshBatch(projectId, batchId, controlIdentity) }); return true; }
    if (method === 'POST') { assertOwnership(); sendJson(res, 200, { report: await service.refreshBatch(projectId, batchId, controlIdentity) }); return true; }
  }
  return false;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, 'PRECISION_AGENT_OPERATION_FAILED', (error as Error).message);
  }
}
