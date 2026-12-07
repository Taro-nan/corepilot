import type http from 'node:http';
import type { PrecisionAgentService } from '../application/precision-agent-service.js';
import type { ControlIdentity } from '../contracts/control-identity.js';
import type { CreatePrecisionBatchInput, CreatePrecisionWorkInput } from '../contracts/precision-agent.js';
import type { TestingPlanRef } from '../contracts/testing.js';
import { ApiError } from '../core/api-error.js';
import { readJson, sendJson } from './json.js';
import { precisionWorkUsage } from '../application/precision-work-usage.js';

export async function precisionAgentRoutes(req: http.IncomingMessage, res: http.ServerResponse, url: URL, service: PrecisionAgentService,
  assertOwnership: () => void, controlIdentity?: ControlIdentity, dataDir?: string): Promise<boolean> {
  if (!url.pathname.startsWith('/v1/precision-agent/')) return false;
  const method = req.method ?? 'GET';
  try {
  if (url.pathname === '/v1/precision-agent/work' && method === 'GET') {
    if (!controlIdentity) throw new ApiError(503, 'CONTROL_IDENTITY_UNAVAILABLE', '无法核对原控制端。');
    const projectId = url.searchParams.get('project_id');
    if (!projectId) throw new ApiError(400, 'INVALID_ARGUMENT', '请选择项目。');
    sendJson(res, 200, { works: service.listWork(projectId, controlIdentity) }); return true;
  }
  const usage = url.pathname.match(/^\/v1\/precision-agent\/work\/([a-f0-9]{64})\/usage$/);
  if (usage && method === 'GET') {
    if (!controlIdentity || !dataDir) throw new ApiError(503, 'CONTROL_IDENTITY_UNAVAILABLE', '无法核对原控制端或用量目录。');
    const current = service.getWork(usage[1], controlIdentity);
    sendJson(res, 200, { usage: await precisionWorkUsage(dataDir, current, id => service.getRepair(id, controlIdentity), id => service.getBuildPreparation(id, controlIdentity),
      () => service.listWorkBuildPreparations(current.work_id, controlIdentity)) }); return true;
  }
  if (url.pathname === '/v1/precision-agent/work' && method === 'POST') {
    assertOwnership();
    if (!controlIdentity) throw new ApiError(503, 'CONTROL_IDENTITY_UNAVAILABLE', '无法核对原控制端。');
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || !key.trim()) throw new ApiError(400, 'INVALID_REQUEST_ID', '请提供稳定的请求标识。');
    const body = await readJson(req);
    assertOwnership();
    sendJson(res, 202, { work: await service.createWork(body as unknown as CreatePrecisionWorkInput, key, controlIdentity) }); return true;
  }
  const work = url.pathname.match(/^\/v1\/precision-agent\/work\/([a-f0-9]{64})(?:\/(approve|retry|stop|replan|continue-analysis|regenerate-report|samples|formal-plan|correctness-script|testing-target))?$/);
  if (work) {
    if (!controlIdentity) throw new ApiError(503, 'CONTROL_IDENTITY_UNAVAILABLE', '无法核对原控制端。');
    if (method === 'GET' && !work[2]) { sendJson(res, 200, { work: service.getWork(work[1], controlIdentity) }); return true; }
    if (method === 'POST' && work[2] === 'approve') {
      const body = await readJson(req); assertOwnership();
      sendJson(res, 202, { work: await service.approveWork(work[1], controlIdentity, typeof body.plan_digest === 'string' ? body.plan_digest : undefined) }); return true;
    }
    if (method === 'POST' && work[2] === 'retry') {
      const body = await readJson(req); assertOwnership();
      const ids = body.mapping_ids;
      if (ids !== undefined && (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id))) {
        throw new ApiError(400, 'INVALID_ARGUMENT', '请选择原批次的复测接口。');
      }
      const key = req.headers['idempotency-key'];
      if (key !== undefined && (typeof key !== 'string' || !key.trim() || key.length > 160)) throw new ApiError(400, 'INVALID_REQUEST_ID', '恢复请求标识无效。');
      sendJson(res, 202, { work: await service.retryWork(work[1], controlIdentity, ids as string[] | undefined, key as string | undefined) }); return true;
    }
    if (method === 'POST' && work[2] === 'stop') {
      await readJson(req); assertOwnership();
      sendJson(res, 202, { work: service.stopWork(work[1], controlIdentity) }); return true;
    }
    if (method === 'POST' && work[2] === 'samples') {
      await readJson(req); assertOwnership();
      sendJson(res, 202, { work: await service.requestReferenceSamples(work[1], controlIdentity) }); return true;
    }
    if (method === 'POST' && work[2] === 'formal-plan') {
      const body = await readJson(req); assertOwnership();
      sendJson(res, 200, { work: await service.buildFormalPlans(work[1], controlIdentity, body) }); return true;
    }
    if (method === 'POST' && work[2] === 'correctness-script') {
      await readJson(req); assertOwnership();
      sendJson(res, 200, { work: await service.generateCorrectnessScripts(work[1], controlIdentity) }); return true;
    }
    if (method === 'POST' && work[2] === 'testing-target') {
      const body = await readJson(req); assertOwnership();
      if (typeof body.mapping_id !== 'string' || !body.mapping_id) throw new ApiError(400, 'INVALID_ARGUMENT', '请选择要登记的接口。');
      if (body.package_version !== undefined && typeof body.package_version !== 'string') throw new ApiError(400, 'INVALID_ARGUMENT', '库包版本应为文本。');
      sendJson(res, 200, { target: await service.registerTestingTarget(work[1], controlIdentity, body.mapping_id,
        { ...(typeof body.package_version === 'string' ? { package_version: body.package_version } : {}) }) }); return true;
    }
    if (method === 'POST' && work[2] === 'continue-analysis') {
      const body = await readJson(req); assertOwnership();
      const key = req.headers['idempotency-key'];
      if (typeof key !== 'string' || !key.trim()) throw new ApiError(400, 'INVALID_REQUEST_ID', '请提供稳定的请求标识。');
      if (body.reasoning_effort !== undefined && !['low', 'high', 'max'].includes(String(body.reasoning_effort))) throw new ApiError(400, 'INVALID_ARGUMENT', '请选择有效的推理强度。');
      sendJson(res, 202, { work: await service.continueWithRecordedResults(work[1],
        { reasoning_effort: body.reasoning_effort as 'low' | 'high' | 'max' | undefined }, key, controlIdentity) }); return true;
    }
    if (method === 'POST' && work[2] === 'regenerate-report') {
      const body = await readJson(req); assertOwnership();
      const key = req.headers['idempotency-key'];
      if (typeof key !== 'string' || !key.trim()) throw new ApiError(400, 'INVALID_REQUEST_ID', '请提供稳定的请求标识。');
      if (typeof body.feedback !== 'string') throw new ApiError(400, 'INVALID_ARGUMENT', '请填写报告修改意见。');
      sendJson(res, 202, { work: await service.regenerateWorkReport(work[1], body.feedback, key, controlIdentity) }); return true;
    }
    if (method === 'POST' && work[2] === 'replan') {
      const body = await readJson(req); assertOwnership();
      if (typeof body.mapping_id !== 'string' || typeof body.reason !== 'string') throw new ApiError(400, 'INVALID_ARGUMENT', '请选择失败接口并填写重新制定方案的原因。');
      sendJson(res, 202, { work: await service.replanWorkItem(work[1], body.mapping_id, body.reason, controlIdentity) }); return true;
    }
  }
  if (url.pathname === '/v1/precision-agent/build-preparations' && method === 'POST') {
    assertOwnership();
    if (!controlIdentity) throw new ApiError(503, 'CONTROL_IDENTITY_UNAVAILABLE', '无法核对原控制端。');
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || !key.trim() || key.length > 160) throw new ApiError(400, 'INVALID_REQUEST_ID', '请提供稳定的请求标识。');
    const body = await readJson(req);
    sendJson(res, 202, { preparation: service.createBuildPreparation(body as unknown as { project_id: string; machine_id: string; branch: string; function_name: string; plan: TestingPlanRef; instructions?: string }, key, controlIdentity) }); return true;
  }
  const preparation = url.pathname.match(/^\/v1\/precision-agent\/build-preparations\/([a-f0-9]{64})$/);
  if (preparation && method === 'GET') {
    if (!controlIdentity) throw new ApiError(503, 'CONTROL_IDENTITY_UNAVAILABLE', '无法核对原控制端。');
    sendJson(res, 200, { preparation: service.getBuildPreparation(preparation[1], controlIdentity) }); return true;
  }
  const repair = url.pathname.match(/^\/v1\/precision-agent\/repairs\/([a-f0-9]{64})$/);
  if (repair && method === 'GET') {
    if (!controlIdentity) throw new ApiError(503, 'CONTROL_IDENTITY_UNAVAILABLE', '无法核对原控制端。');
    sendJson(res, 200, { repair: service.getRepair(repair[1], controlIdentity) }); return true;
  }
  const resumeRepair = url.pathname.match(/^\/v1\/precision-agent\/repairs\/([a-f0-9]{64})\/resume$/);
  if (resumeRepair && method === 'POST') {
    await readJson(req); assertOwnership();
    if (!controlIdentity) throw new ApiError(503, 'CONTROL_IDENTITY_UNAVAILABLE', '无法核对原控制端。');
    sendJson(res, 202, { repair: await service.resumeRepair(resumeRepair[1], controlIdentity) }); return true;
  }
  const rebindRepair = url.pathname.match(/^\/v1\/precision-agent\/repairs\/([a-f0-9]{64})\/rebind$/);
  if (rebindRepair && method === 'POST') {
    await readJson(req); assertOwnership();
    if (!controlIdentity) throw new ApiError(503, 'CONTROL_IDENTITY_UNAVAILABLE', '无法核对原控制端。');
    sendJson(res, 202, { repair: await service.rebindRepair(rebindRepair[1], controlIdentity) }); return true;
  }
  const inventory = url.pathname.match(/^\/v1\/precision-agent\/projects\/([^/]+)\/inventory$/);
  if (inventory) {
    const projectId = decodeURIComponent(inventory[1]);
    if (method === 'GET') { sendJson(res, 200, { inventory: service.getInventory(projectId) }); return true; }
    if (method === 'POST') {
      assertOwnership();
      const body = await readJson(req);
      const assetIds = Array.isArray(body.asset_ids) ? body.asset_ids.filter((item: unknown): item is string => typeof item === 'string') : [];
      const scanned = await service.inventory(projectId, assetIds);
      sendJson(res, 200, { inventory: scanned, mappings: service.mappings(projectId) }); return true;
    }
  }
  const mappings = url.pathname.match(/^\/v1\/precision-agent\/projects\/([^/]+)\/mappings$/);
  if (mappings && method === 'GET') { sendJson(res, 200, { mappings: service.mappings(decodeURIComponent(mappings[1])) }); return true; }
  const resolveMapping = url.pathname.match(/^\/v1\/precision-agent\/projects\/([^/]+)\/mappings\/([^/]+)\/resolve$/);
  if (resolveMapping && method === 'POST') {
    assertOwnership(); const body = await readJson(req);
    sendJson(res, 200, { mapping: service.resolveMapping(decodeURIComponent(resolveMapping[1]), decodeURIComponent(resolveMapping[2]), body.selections as Array<{ asset_id: string | null; function_name: string }>) }); return true;
  }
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
  const repairBatch = url.pathname.match(/^\/v1\/precision-agent\/projects\/([^/]+)\/batches\/([^/]+)\/repair$/);
  if (repairBatch && method === 'POST') {
    assertOwnership();
    if (!controlIdentity) throw new ApiError(503, 'CONTROL_IDENTITY_UNAVAILABLE', '无法核对原控制端。');
    const body = await readJson(req);
    if (typeof body.task_id !== 'string') throw new ApiError(400, 'INVALID_ARGUMENT', '请选择原测试任务。');
    sendJson(res, 202, { repair: service.startBatchRepair(decodeURIComponent(repairBatch[1]), decodeURIComponent(repairBatch[2]), body.task_id, controlIdentity) }); return true;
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
