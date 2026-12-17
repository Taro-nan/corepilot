import http from 'node:http';
import fs from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { ApiError } from '../core/api-error.js';
import type { TaskHost } from '../core/task-host.js';
import type { OptimizationWorkflowService } from '../workflow/optimization-workflow-service.js';
import { parsePublicWorkflowRequest, PublicWorkflowRequestError, PHYOPT_MODEL_API_KEY_HEADER } from '../contracts/public-workflow.js';
import { MOCK_SCENARIOS, type MockScenario } from '../contracts/task.js';
import { makeTarget } from '../contracts/target.js';
import { buildHealth } from '../contracts/health.js';
import { MANAGED_SHUTDOWN_PATH, MANAGED_SHUTDOWN_TOKEN_HEADER } from '../backend/managed-control.js';
import { readJson, sendJson } from './json.js';
import type { AuthService } from '../auth/service.js';
import { AuthError } from '../auth/errors.js';
import { authRoutes } from './auth-routes.js';
import { serveWeb } from './static.js';
import { projectRoutes } from './project-routes.js';
import { testingRoutes } from './testing-routes.js';
import { precisionAgentRoutes } from './precision-agent-routes.js';
import { optRoutes } from './opt-routes.js';
import { modelRoutes } from './model-routes.js';
import { sourceLibraryRoutes } from './source-library-routes.js';
import { overviewRoutes } from './overview-routes.js';
import { machineAdminRoutes } from './machine-admin-routes.js';
import type { MachineService } from '../machines/service.js';
import type { OptRunService } from '../optrun/service.js';
import type { ModelRegistryService } from '../model-registry/service.js';
import type { SourceLibraryService } from '../source-library/service.js';
import type { TestingService } from '../application/testing-service.js';
import type { PrecisionLocalService } from '../application/precision-local-service.js';
import type { PrecisionAgentService } from '../application/precision-agent-service.js';
import { loadOptimizationConfig } from '../config/optimization-config.js';
import { PRECISION_APIS } from '../contracts/precision-api.js';
import { parsePrecisionArmAssets } from '../application/precision-arm-assets.js';
import type { ProjectService } from '../application/project-service.js';
import { redactRecord, redactReportText } from '../report/optimization-report.js';
import { OptimizationIntakeAmbiguousError, OptimizationIntakeClosedError, OptimizationIntakeConflictError } from '../contracts/optimization-intake.js';
import { optimizationInputDigest } from '../workflow/optimization-intake.js';
import type { ControlIdentityGuard } from '../storage/control-identity.js';
import { CONTROL_GUARD_HEADER } from '../contracts/control-identity.js';

export interface HttpServerOptions {
  host: string;
  port: number;
  workflowService: OptimizationWorkflowService;
  projectService?: ProjectService;
  projectOverview?: import('../application/project-overview-service.js').ProjectOverviewService;
  testingService?: TestingService;
  precisionAgent?: PrecisionAgentService;
  optRuns?: OptRunService;
  models?: ModelRegistryService;
  sourceLibrary?: SourceLibraryService;
  machineService?: MachineService;
  /** 执行机器启用、停用或登记变化后触发，用于清掉依赖机器列表的缓存。 */
  onMachinesChanged?: () => void;
  /** Data directory the precision work records live in; the usage view reads it. */
  dataDir?: string;
  precisionLocal?: () => PrecisionLocalService;
  controlIdentity?: ControlIdentityGuard;
  webRoot?: string;
  auth: AuthService;
  accessToken?: string;
  managedShutdown?: { token: string; requestShutdown: () => void };
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new ApiError(400, 'INVALID_ARGUMENT', `${field} is required and must be a string`);
  return value.trim();
}

function safeToken(actual: string | string[] | undefined, expected: string): boolean {
  if (typeof actual !== 'string') return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function intakeError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof OptimizationIntakeConflictError) return new ApiError(409, 'WORKFLOW_REQUEST_CONFLICT', error.message);
  if (error instanceof OptimizationIntakeClosedError) return new ApiError(409, 'WORKFLOW_REQUEST_CLOSED', error.message);
  if (error instanceof OptimizationIntakeAmbiguousError) return new ApiError(409, 'WORKFLOW_REQUEST_AMBIGUOUS', error.message);
  const failure = error as { code?: string; message?: string };
  if (typeof failure?.code === 'string' && failure.code.startsWith('ERR_SQLITE') && /\b(?:locked|busy)\b/i.test(failure.message ?? '')) {
    return new ApiError(503, 'WORKFLOW_REQUEST_BUSY', '任务数据库正忙，请稍后使用原请求重新核对。');
  }
  if (error instanceof PublicWorkflowRequestError) return new ApiError(400, 'INVALID_ARGUMENT', error.message);
  return new ApiError(400, 'INVALID_WORKFLOW_CONFIG', failure?.message ?? '任务请求未完成');
}

function intakeRequestId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new ApiError(400, 'INVALID_ARGUMENT', 'invalid Idempotency-Key');
  return value;
}

function sendIntakeReceipt(res: http.ServerResponse, service: OptimizationWorkflowService, workflowId: string): void {
  const record = service.get(workflowId);
  if (!record) throw new ApiError(503, 'WORKFLOW_REQUEST_UNCERTAIN', '任务记录暂时无法读取，请使用原请求重新核对。');
  sendJson(res, 202, { workflow_id: workflowId, status: record.status, function_name: record.function_name,
    entry_file: record.entry_file, enable_performance: record.enable_performance });
}

function currentControlIdentity(options: HttpServerOptions) {
  if (!options.controlIdentity) throw new ApiError(503, 'CONTROL_IDENTITY_UNAVAILABLE', '控制端尚未提供身份核对，请由维护者检查服务版本与数据目录。');
  try { return options.controlIdentity.current(); }
  catch (error) { throw new ApiError(503, 'CONTROL_IDENTITY_UNAVAILABLE', (error as Error).message); }
}

function requireControlIdentity(options: HttpServerOptions, databaseId: string, dataRootId: string): void {
  const actual = currentControlIdentity(options);
  if (databaseId !== actual.database_id) throw new ApiError(409, 'CONTROL_DATABASE_MISMATCH', '当前控制端数据库与原请求不同，请恢复原控制端后核对。');
  if (dataRootId !== actual.data_root_id) throw new ApiError(409, 'CONTROL_DATA_ROOT_MISMATCH', '当前控制端数据目录与原请求不同，请恢复原数据目录后核对。');
}

/** 同时承载通用任务 API 和新的 public optimize workflow API。 */
export function createHttpServer(host: TaskHost, options: HttpServerOptions): http.Server {
  options.optRuns?.startMonitoring();
  options.precisionAgent?.startBackground(() => { host.assertExecutionOwnership(); return currentControlIdentity(options); });
  const server = http.createServer((req, res) => {
    void (async () => {
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (await authRoutes(req, res, pathname, options.auth, options.accessToken)) return;
      if (options.machineService && await machineAdminRoutes(req, res, new URL(req.url ?? '/', 'http://localhost'), options.machineService, options.onMachinesChanged)) return;
  if (options.projectOverview && await overviewRoutes(req, res, new URL(req.url ?? '/', 'http://localhost'), options.projectOverview)) return;
  if (options.sourceLibrary && await sourceLibraryRoutes(req, res, new URL(req.url ?? '/', 'http://localhost'), options.sourceLibrary)) return;
  if (options.models && await modelRoutes(req, res, new URL(req.url ?? '/', 'http://localhost'), options.models)) return;
  if (options.optRuns && await optRoutes(req, res, new URL(req.url ?? '/', 'http://localhost'), options.optRuns)) return;
      if (options.webRoot && await serveWeb(req, res, options.webRoot, pathname)) return;
      await handle(host, req, res, options);
    })().catch((error: unknown) => {
      const err = error instanceof ApiError ? error : error instanceof AuthError
        ? new ApiError(error.statusCode, error.code, error.message)
        : new ApiError(500, 'INTERNAL', (error as Error).message);
      if (!res.headersSent) sendJson(res, err.statusCode, { error: { code: err.code, message: redactReportText(err.message), ...(err.details ? { details: redactRecord(err.details) } : {}) } });
      else res.destroy();
    });
  });
  server.listen(options.port, options.host);
  server.once('close', () => options.precisionAgent?.stopBackground());
  server.once('close', () => options.optRuns?.stopMonitoring());
  return server;
}

async function handle(host: TaskHost, req: http.IncomingMessage, res: http.ServerResponse, options: HttpServerOptions): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const method = req.method ?? 'GET';
  let pathname = url.pathname;
  let expectedControl: { databaseId: string; dataRootId: string } | null = null;

  if (method === 'GET' && pathname === '/v1/control-identity') {
    sendJson(res, 200, currentControlIdentity(options)); return;
  }
  const protectedPath = pathname.match(/^\/v1\/control-identities\/([^/]+)\/([^/]+)(\/.*)$/);
  const guardHeader = req.headers[CONTROL_GUARD_HEADER];
  if ((!protectedPath && guardHeader !== undefined) || (protectedPath && guardHeader !== '1')) {
    throw new ApiError(409, 'CONTROL_GUARD_UNAVAILABLE', '控制端身份保护路径或保护标记缺失，请检查服务和代理配置。');
  }
  if (protectedPath) {
    const [, databaseId, dataRootId, suffix] = protectedPath;
    const allowed = method === 'POST' && suffix === '/workflows'
      || method === 'GET' && /^\/workflow-requests\/[^/]+$/.test(suffix)
      || method === 'POST' && /^\/workflow-requests\/[^/]+\/close$/.test(suffix)
      || method === 'POST' && ['/testing-tasks', '/testing-requests/close'].includes(suffix)
      || method === 'GET' && (suffix === '/testing-requests' || /^\/testing-tasks\/[^/]+$/.test(suffix))
      || method === 'POST' && (suffix === '/precision/local' || /^\/precision\/local\/[^/]+\/analyze$/.test(suffix) || /^\/testing-tasks\/[^/]+\/analyze$/.test(suffix))
      || method === 'POST' && /^\/precision\/local\/[^/]+\/arm$/.test(suffix)
      || method === 'POST' && (suffix === '/precision-agent/work' || suffix === '/precision-agent/library-prewarm' || /^\/precision-agent\/work\/[a-f0-9]{64}\/(?:approve|retry|stop|replan|continue-analysis|regenerate-report|samples|formal-plan|correctness-script|testing-target)$/.test(suffix))
      || method === 'GET' && (suffix === '/precision-agent/work' || /^\/precision-agent\/work\/[a-f0-9]{64}(?:\/usage)?$/.test(suffix))
      || method === 'GET' && (/^\/precision\/local\/[^/]+$/.test(suffix) || /^\/precision\/local\/[^/]+\/arm$/.test(suffix) || /^\/precision\/local\/[^/]+\/raw$/.test(suffix));
    if (!allowed) throw new ApiError(404, 'NOT_FOUND', '此身份保护路径不可用。');
    expectedControl = { databaseId, dataRootId };
    requireControlIdentity(options, databaseId, dataRootId);
    pathname = '/v1' + suffix;
    url.pathname = pathname;
  }

  if (method === 'GET' && pathname === '/v1/health') {
    const health = buildHealth({ capabilities: ['workflows', 'workflow-reports', 'optimization-sessions', 'tasks', 'events', ...(options.controlIdentity ? ['control-identity-v1'] : []), ...(options.projectService ? ['projects'] : []), ...(options.testingService ? ['testing-tasks'] : []), ...(options.precisionAgent ? ['precision-agent'] : []), ...(options.webRoot ? ['web'] : [])] });
    try { host.assertExecutionOwnership(); sendJson(res, 200, health); }
    catch (error) {
      const failure = error as ApiError;
      sendJson(res, 503, { ...health, status: 'unavailable', error: { code: failure.code, message: failure.message } });
    }
    return;
  }
  if (options.precisionLocal && method === 'GET' && pathname === '/v1/precision/apis') {
    sendJson(res, 200, { apis: PRECISION_APIS });
    return;
  }
  if (options.precisionLocal && method === 'POST' && pathname === '/v1/precision/arm-assets/validate') {
    const body = await readJson(req);
    try {
      const assets = parsePrecisionArmAssets(body.manifest);
      sendJson(res, 200, { valid: true, dependencies: assets.dependencies.length, preloads: assets.preloads.length,
        note: '仅校验声明格式和摘要清单，尚未检查目标机文件或执行测试。' });
    } catch (error) { throw new ApiError(400, 'PRECISION_ARM_ASSETS_INVALID', (error as Error).message); }
    return;
  }
  if (options.precisionLocal && method === 'POST' && pathname === '/v1/precision/local') {
    if (!expectedControl) throw new ApiError(409, 'CONTROL_GUARD_REQUIRED', '精度任务需要原控制端身份保护，请更新页面后重试。');
    host.assertExecutionOwnership();
    const body = await readJson(req);
    requireControlIdentity(options, expectedControl.databaseId, expectedControl.dataRootId);
    host.assertExecutionOwnership();
    if (typeof body.run_id !== 'string' || typeof body.driver_path !== 'string' || typeof body.dll_directory !== 'string') throw new ApiError(400, 'INVALID_ARGUMENT', '请提供任务 ID、已审核驱动及 Intel DLL 目录');
    try { sendJson(res, 202, await options.precisionLocal().start({ run_id: body.run_id, driver_path: body.driver_path, dll_directory: body.dll_directory }, { database_id: expectedControl.databaseId, data_root_id: expectedControl.dataRootId })); }
    catch (error) { throw new ApiError(400, 'PRECISION_START_FAILED', (error as Error).message); }
    return;
  }
  const precisionArm = pathname.match(/^\/v1\/precision\/local\/([^/]+)\/arm$/);
  if (options.precisionLocal && precisionArm && method === 'POST') {
    if (!expectedControl) throw new ApiError(409, 'CONTROL_GUARD_REQUIRED', 'ARM 精度任务需要原控制端身份保护。');
    host.assertExecutionOwnership();
    const body = await readJson(req);
    if (typeof body.machine_id !== 'string' || !body.manifest || typeof body.manifest !== 'object') throw new ApiError(400, 'INVALID_ARGUMENT', '请提供 ARM 执行机器和资产清单');
    requireControlIdentity(options, expectedControl.databaseId, expectedControl.dataRootId);
    try { sendJson(res, 202, await options.precisionLocal().startArm({ run_id: decodeURIComponent(precisionArm[1]), machine_id: body.machine_id, manifest: body.manifest }, { database_id: expectedControl.databaseId, data_root_id: expectedControl.dataRootId })); }
    catch (error) { throw new ApiError(400, 'PRECISION_ARM_START_FAILED', (error as Error).message); }
    return;
  }
  if (options.precisionLocal && precisionArm && method === 'GET') {
    if (!expectedControl) throw new ApiError(409, 'CONTROL_GUARD_REQUIRED', '查询 ARM 精度任务需要原控制端身份。');
    try { sendJson(res, 200, await options.precisionLocal().armResult(decodeURIComponent(precisionArm[1]), { database_id: expectedControl.databaseId, data_root_id: expectedControl.dataRootId })); }
    catch (error) { throw new ApiError(400, 'PRECISION_ARM_RESULT_UNAVAILABLE', (error as Error).message); }
    return;
  }
  const precisionLocal = pathname.match(/^\/v1\/precision\/local\/([^/]+)$/);
  if (options.precisionLocal && method === 'GET' && precisionLocal) {
    if (!expectedControl) throw new ApiError(409, 'CONTROL_GUARD_REQUIRED', '查询精度任务需要原控制端身份，请使用原页面核对。');
    try { sendJson(res, 200, await options.precisionLocal().result(decodeURIComponent(precisionLocal[1]), { database_id: expectedControl.databaseId, data_root_id: expectedControl.dataRootId })); }
    catch (error) { throw new ApiError(400, 'PRECISION_RESULT_UNAVAILABLE', (error as Error).message); }
    return;
  }
  const precisionRaw = pathname.match(/^\/v1\/precision\/local\/([^/]+)\/raw$/);
  if (options.precisionLocal && method === 'GET' && precisionRaw) {
    if (!expectedControl) throw new ApiError(409, 'CONTROL_GUARD_REQUIRED', '读取精度原始输出需要原控制端身份');
    const library = url.searchParams.get('library') ?? '';
    try { sendJson(res, 200, await options.precisionLocal().rawOutput(decodeURIComponent(precisionRaw[1]), library, { database_id: expectedControl.databaseId, data_root_id: expectedControl.dataRootId })); }
    catch (error) { throw new ApiError(400, 'PRECISION_RAW_OUTPUT_UNAVAILABLE', (error as Error).message); }
    return;
  }
  const precisionAnalysis = pathname.match(/^\/v1\/precision\/local\/([^/]+)\/analyze$/);
  if (options.precisionLocal && options.projectService && method === 'POST' && precisionAnalysis) {
    if (!expectedControl) throw new ApiError(409, 'CONTROL_GUARD_REQUIRED', '精度分析需要原控制端身份保护。');
    host.assertExecutionOwnership();
    const body = await readJson(req);
    requireControlIdentity(options, expectedControl.databaseId, expectedControl.dataRootId);
    host.assertExecutionOwnership();
    if (typeof body.project_id !== 'string' || !body.project_id) throw new ApiError(400, 'INVALID_ARGUMENT', '请选择模型配置所属项目');
    try {
      const project = options.projectService.get(body.project_id);
      const config = loadOptimizationConfig(project.config_path).config;
      sendJson(res, 200, { analysis: await options.precisionLocal().analyze(decodeURIComponent(precisionAnalysis[1]), config, { database_id: expectedControl.databaseId, data_root_id: expectedControl.dataRootId }) });
    } catch (error) { throw new ApiError(400, 'PRECISION_ANALYSIS_FAILED', (error as Error).message); }
    return;
  }
  if (method === 'POST' && pathname === MANAGED_SHUTDOWN_PATH) {
    if (!options.managedShutdown) throw new ApiError(404, 'NOT_FOUND', 'managed shutdown is unavailable');
    if (!safeToken(req.headers[MANAGED_SHUTDOWN_TOKEN_HEADER], options.managedShutdown.token)) throw new ApiError(403, 'FORBIDDEN', 'invalid shutdown token');
    sendJson(res, 202, { status: 'shutting_down' });
    setImmediate(options.managedShutdown.requestShutdown);
    return;
  }

  if (method === 'POST' && pathname === '/v1/workflows') {
    try {
      const body = await readJson(req);
      if (expectedControl) requireControlIdentity(options, expectedControl.databaseId, expectedControl.dataRootId);
      host.assertExecutionOwnership();
      const header = req.headers[PHYOPT_MODEL_API_KEY_HEADER];
      const requestId = req.headers['idempotency-key'] === undefined ? undefined : intakeRequestId(req.headers['idempotency-key']);
      const inputDigest = requestId ? optimizationInputDigest(body) : undefined;
      const replay = requestId && inputDigest ? options.workflowService.replayIntake(requestId, inputDigest) : null;
      if (replay) {
        sendIntakeReceipt(res, options.workflowService, replay);
        return;
      }
      const resolved = typeof body.project_id === 'string' && options.projectService
        ? options.projectService.request(body.project_id, body) : body;
      const request = parsePublicWorkflowRequest(resolved);
      const submitted = options.workflowService.submitPublic(request, { ...(typeof header === 'string' ? { cliApiKey: header } : {}), ...(requestId ? { requestId, requestInputDigest: inputDigest } : {}), packageLoader: options.projectService?.packageLoader });
      sendIntakeReceipt(res, options.workflowService, submitted.workflowId);
    } catch (error) {
      throw intakeError(error);
    }
    return;
  }
  const intake = pathname.match(/^\/v1\/workflow-requests\/([^/]+)(?:\/(close))?$/);
  if (intake && (method === 'GET' && !intake[2] || method === 'POST' && intake[2] === 'close')) {
    try {
      const id = intakeRequestId(decodeURIComponent(intake[1]));
      if (method === 'POST') host.assertExecutionOwnership();
      sendJson(res, 200, method === 'GET' ? options.workflowService.intakeStatus(id) : options.workflowService.closeIntake(id));
    } catch (error) { throw intakeError(error); }
    return;
  }
  const testingControl = expectedControl ? { database_id: expectedControl.databaseId, data_root_id: expectedControl.dataRootId } : undefined;
  if (options.testingService && await testingRoutes(req, res, url, options.testingService, () => host.assertExecutionOwnership(), testingControl,
    () => { if (expectedControl) requireControlIdentity(options, expectedControl.databaseId, expectedControl.dataRootId); },
    () => currentControlIdentity(options), options.projectService)) return;
  if (options.precisionAgent && await precisionAgentRoutes(req, res, url, options.precisionAgent, () => host.assertExecutionOwnership(), currentControlIdentity(options), options.dataDir)) return;
  if (options.projectService) {
    try {
      if (await projectRoutes(req, res, url, options.projectService, options.workflowService, () => host.assertExecutionOwnership())) return;
    }
    catch (error) {
      if (error instanceof ApiError) throw error;
      const message = (error as Error).message;
      throw new ApiError(message === 'project not found' ? 404 : 400, 'PROJECT_OPERATION_FAILED', message);
    }
  }
  if (method === 'GET' && pathname === '/v1/workflows') {
    const limit = Number(url.searchParams.get('limit') ?? 50);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new ApiError(400, 'INVALID_ARGUMENT', 'limit must be an integer in 1..200');
    sendJson(res, 200, { workflows: options.workflowService.list(limit), active_workflow_ids: options.workflowService.activeWorkflowIds() });
    return;
  }
  const workflowReport = pathname.match(/^\/v1\/workflows\/([^/]+)\/report$/);
  const workflowExperimentReview = pathname.match(/^\/v1\/workflows\/([^/]+)\/experiments\/([^/]+)\/review$/);
  if (method === 'GET' && workflowExperimentReview) {
    try {
      const review = options.workflowService.experimentReview(decodeURIComponent(workflowExperimentReview[1]), decodeURIComponent(workflowExperimentReview[2]));
      if (!review) throw new ApiError(404, 'EXPERIMENT_NOT_FOUND', '未找到属于该任务的实验。');
      sendJson(res, 200, { review }); return;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(409, 'EXPERIMENT_REVIEW_UNAVAILABLE', '无法安全读取单次实验诊断，请检查持久记录和导出上限；原记录未修改。');
    }
  }
  const workflowEvents = pathname.match(/^\/v1\/workflows\/([^/]+)\/events$/);
  if (method === 'GET' && workflowEvents) {
    const after = Number(url.searchParams.get('after') ?? 0);
    const limit = Number(url.searchParams.get('limit') ?? 100);
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 200) throw new ApiError(400, 'INVALID_ARGUMENT', 'invalid event cursor or limit');
    const events = await options.workflowService.sessionEvents(decodeURIComponent(workflowEvents[1]), after, limit);
    if (!events) throw new ApiError(404, 'WORKFLOW_NOT_FOUND', 'workflow not found');
    sendJson(res, 200, events); return;
  }
  const workflowSessionAction = pathname.match(/^\/v1\/workflows\/([^/]+)\/(resume|messages|retry-validation)$/);
  if (method === 'POST' && workflowSessionAction) {
    const body = await readJson(req);
    host.assertExecutionOwnership();
    const id = decodeURIComponent(workflowSessionAction[1]);
    if (!options.workflowService.get(id)) throw new ApiError(404, 'WORKFLOW_NOT_FOUND', 'workflow not found');
    try {
      if (workflowSessionAction[2] === 'retry-validation') {
        if (Object.keys(body).some(key => key !== 'expected_candidate_id')) throw new Error('retry-validation accepts only expected_candidate_id');
        const header = req.headers['x-phyopt-model-api-key'];
        sendJson(res, 202, options.workflowService.retryValidationPublic(id, {
          ...(body.expected_candidate_id === undefined ? {} : { expectedCandidateId: requireString(body.expected_candidate_id, 'expected_candidate_id') }),
          ...(typeof header === 'string' ? { cliApiKey: header } : {}), packageLoader: options.projectService?.packageLoader,
        }));
      } else if (workflowSessionAction[2] === 'messages') {
        await options.workflowService.sendMessage(id, requireString(body.message, 'message'));
        sendJson(res, 202, { workflow_id: id, status: 'QUEUED' });
      } else {
        if (body.budget !== undefined && (!body.budget || typeof body.budget !== 'object' || Array.isArray(body.budget))) throw new Error('budget must be an object');
        const budget = body.budget as import('../contracts/optimization-session.js').OptimizationSessionBudget | undefined;
        if (budget && Object.keys(budget).some(key => !['time_limit_ms', 'max_candidates'].includes(key))) throw new Error('unknown budget field');
        const header = req.headers['x-phyopt-model-api-key'];
        const result = options.workflowService.resumePublic(id, { ...(body.message === undefined ? {} : { message: requireString(body.message, 'message') }),
          ...(body.candidate_scope === undefined ? {} : { candidateScope: body.candidate_scope as import('../contracts/library-package.js').CandidateSourceScope }),
          ...(budget ? { budget } : {}), ...(typeof header === 'string' ? { cliApiKey: header } : {}), packageLoader: options.projectService?.packageLoader });
        sendJson(res, 202, result);
      }
    } catch (error) { throw new ApiError(409, 'WORKFLOW_CONTINUATION_REJECTED', (error as Error).message); }
    return;
  }
  if (method === 'GET' && workflowReport) {
    const report = options.workflowService.report(decodeURIComponent(workflowReport[1]));
    if (!report) throw new ApiError(404, 'WORKFLOW_NOT_FOUND', 'workflow not found');
    sendJson(res, 200, report);
    return;
  }
  const reproduction = pathname.match(/^\/v1\/workflows\/([^/]+)\/reproduction(?:\/(cancel))?$/);
  if (reproduction && options.workflowService) {
    const id = decodeURIComponent(reproduction[1]);
    if (method === 'POST') host.assertExecutionOwnership();
    try {
      if (method === 'GET' && !reproduction[2]) { sendJson(res, 200, options.workflowService.reproductions.manifest(id)); return; }
      if (method === 'POST' && reproduction[2] === 'cancel') { await options.workflowService.reproductions.cancel(id); sendJson(res, 202, { status: 'CANCEL_REQUESTED' }); return; }
      if (method === 'POST' && !reproduction[2]) {
        if (options.workflowService.activeWorkflowIds().includes(id)) throw new Error('优化任务仍在运行，请等待它结束后复现冻结候选');
        sendJson(res, 202, options.workflowService.reproductions.start(id)); return;
      }
    } catch (error) { throw new ApiError(409, 'REPRODUCTION_REJECTED', (error as Error).message); }
  }
  const workflow = pathname.match(/^\/v1\/workflows\/([^/]+)$/);
  if (method === 'GET' && workflow) {
    const record = options.workflowService.get(decodeURIComponent(workflow[1]));
    if (!record) throw new ApiError(404, 'WORKFLOW_NOT_FOUND', 'workflow not found');
    sendJson(res, 200, { workflow: record, execution_attached: options.workflowService.activeWorkflowIds().includes(record.workflow_id) });
    return;
  }
  const workflowCancel = pathname.match(/^\/v1\/workflows\/([^/]+)\/cancel$/);
  if (method === 'POST' && workflowCancel) {
    host.assertExecutionOwnership();
    const result = options.workflowService.cancel(decodeURIComponent(workflowCancel[1]));
    if (!result.ok && result.status === 'NOT_FOUND') throw new ApiError(404, 'WORKFLOW_NOT_FOUND', result.message);
    if (!result.ok) throw new ApiError(409, 'WORKFLOW_NOT_ACTIVE', result.message, { status: result.status });
    sendJson(res, result.status === 'CANCEL_REQUESTED' ? 202 : 200, result);
    return;
  }
  const workflowEvidence = pathname.match(/^\/v1\/workflows\/([^/]+)\/evidence(?:\/(archive))?$/);
  if (workflowEvidence && (method === 'GET' || method === 'POST')) {
    const id = decodeURIComponent(workflowEvidence[1]);
    try {
      if (method === 'POST' && !workflowEvidence[2]) {
        await readJson(req);
        sendJson(res, 200, { snapshot: options.workflowService.approvals.prepare(id) }); return;
      }
      if (method === 'GET') {
        const result = options.workflowService.approvals.evidence(id);
        if (!workflowEvidence[2]) { sendJson(res, 200, result); return; }
        res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Disposition': 'attachment; filename="phyopt-evidence.json.gz"' });
        fs.createReadStream(result.snapshot.artifact.archive_path).on('error', error => res.destroy(error)).pipe(res); return;
      }
    } catch (error) { throw new ApiError(409, 'WORKFLOW_EVIDENCE_REJECTED', (error as Error).message); }
  }
  const workflowHumanApproval = pathname.match(/^\/v1\/workflows\/([^/]+)\/approval$/);
  if (method === 'POST' && workflowHumanApproval) {
    const body = await readJson(req);
    try {
      const approval = options.workflowService.approvals.approve(decodeURIComponent(workflowHumanApproval[1]), {
        expectedDigest: requireString(body.expected_evidence_digest, 'expected_evidence_digest'),
        reviewer: requireString(body.reviewer, 'reviewer'), authorizationReference: requireString(body.authorization_reference, 'authorization_reference'),
      });
      sendJson(res, 200, { approval }); return;
    } catch (error) { if (error instanceof ApiError) throw error; throw new ApiError(409, 'WORKFLOW_HUMAN_APPROVAL_REJECTED', (error as Error).message); }
  }
  const workflowDelivery = pathname.match(/^\/v1\/workflows\/([^/]+)\/delivery\/(reconcile|resume|withdraw|cleanup)$/);
  if (method === 'POST' && workflowDelivery) {
    const id = decodeURIComponent(workflowDelivery[1]);
    const body = await readJson(req);
    try {
      if (workflowDelivery[2] === 'reconcile') { sendJson(res, 200, { workflow: await options.workflowService.deliveries.reconcile(id) }); return; }
      if (workflowDelivery[2] === 'cleanup') { sendJson(res, 200, { workflow: await options.workflowService.deliveries.retryCleanup(id) }); return; }
      if (body.confirmed_stopped !== undefined && typeof body.confirmed_stopped !== 'boolean') throw new Error('confirmed_stopped 必须是布尔值');
      if (workflowDelivery[2] === 'withdraw') { sendJson(res, 200, { workflow: await options.workflowService.deliveries.withdraw(id, requireString(body.expected_operation_id, 'expected_operation_id'), body.confirmed_stopped === true) }); return; }
      const result = await options.workflowService.deliveries.resume(id, body.confirmed_stopped === true);
      if (!result.ok) throw new ApiError(409, 'WORKFLOW_DELIVERY_REJECTED', result.message, result.verification ? { verification: result.verification } : undefined);
      sendJson(res, 200, { status: 'DELIVERABLE', commit: result.commit, tree: result.tree, ...(result.cleanup_warning ? { cleanup_warning: result.cleanup_warning } : {}) }); return;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(409, 'WORKFLOW_DELIVERY_REJECTED', (error as Error).message);
    }
  }
  const workflowApprove = pathname.match(/^\/v1\/workflows\/([^/]+)\/approve$/);
  if (method === 'POST' && workflowApprove) {
    const body = await readJson(req);
    const result = await options.workflowService.approvePublic(decodeURIComponent(workflowApprove[1]), { commitMessage: requireString(body.commit_message, 'commit_message'), ...(body.expected_baseline_commit === undefined ? {} : { expectedBaselineCommit: requireString(body.expected_baseline_commit, 'expected_baseline_commit') }) });
    if (!result.ok) throw new ApiError(409, 'WORKFLOW_APPROVAL_REJECTED', result.message, result.verification ? { verification: result.verification } : undefined);
    sendJson(res, 200, { status: 'DELIVERABLE', commit: result.commit, tree: result.tree, ...(result.cleanup_warning ? { cleanup_warning: result.cleanup_warning } : {}) });
    return;
  }

  if (method === 'POST' && pathname === '/v1/tasks') {
    const body = await readJson(req);
    host.assertExecutionOwnership();
    const scenario = requireString(body.scenario, 'scenario');
    if (!(MOCK_SCENARIOS as readonly string[]).includes(scenario)) throw new ApiError(400, 'INVALID_SCENARIO', `invalid scenario '${scenario}'`);
    const targetValue = body.target as { name?: unknown } | undefined;
    const target = makeTarget(typeof targetValue?.name === 'string' ? targetValue.name : 'mock-target');
    const created = host.createTask(typeof body.request_id === 'string' ? body.request_id : undefined, scenario as MockScenario, target);
    sendJson(res, created.replayed ? 200 : 201, { ...created });
    return;
  }
  if (method === 'GET' && pathname === '/v1/tasks') { sendJson(res, 200, { tasks: host.listTasks() }); return; }
  const taskEvents = pathname.match(/^\/v1\/tasks\/([^/]+)\/events$/);
  if (method === 'GET' && taskEvents) { sendJson(res, 200, { events: host.listEvents(decodeURIComponent(taskEvents[1])) }); return; }
  const taskReport = pathname.match(/^\/v1\/tasks\/([^/]+)\/report$/);
  if (method === 'GET' && taskReport) {
    const task = host.getTask(decodeURIComponent(taskReport[1]));
    if (!task) throw new ApiError(404, 'TASK_NOT_FOUND', 'task not found');
    sendJson(res, 200, { report_path: task.report_path }); return;
  }
  const taskCommand = pathname.match(/^\/v1\/tasks\/([^/]+)\/(cancel|retry|resume)$/);
  if (method === 'POST' && taskCommand) {
    const body = await readJson(req);
    host.assertExecutionOwnership();
    const id = decodeURIComponent(taskCommand[1]);
    const commandId = requireString(body.command_id, 'command_id');
    const action = taskCommand[2];
    const result = action === 'cancel' ? host.cancel(id, commandId) : action === 'retry' ? host.retry(id, commandId) : host.resume(id, commandId);
    sendJson(res, 200, result); return;
  }
  const task = pathname.match(/^\/v1\/tasks\/([^/]+)$/);
  if (method === 'GET' && task) {
    const taskRecord = host.getTask(decodeURIComponent(task[1]));
    if (!taskRecord) throw new ApiError(404, 'TASK_NOT_FOUND', 'task not found');
    sendJson(res, 200, { task: taskRecord, job: host.getJob(taskRecord.task_id) }); return;
  }
  sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `no route for ${method} ${pathname}` } });
}
