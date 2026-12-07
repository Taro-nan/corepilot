import type {
  CancelExperimentResponse,
  ExperimentCommandsResponse,
  ExperimentExecutionPlan,
  ExperimentMeasurementsResponse,
  ExperimentStatusResponse,
  RunnerHealth,
  RunnerMachineInfo,
  SubmitExperimentResponse,
  StagedSourceArchive,
  RunnerExecutionOutput,
  PrecisionLibraryStagingRequest,
  PrecisionLibraryStagingResponse,
} from '../contracts/runner-rpc.js';
import { RUNNER_PROTOCOL_VERSION, RUNNER_STORE_ROUTE } from '../contracts/runner-rpc.js';
import type { RunnerToolchain } from '../contracts/build-planning.js';
import type { RunnerBundleInspection, RunnerBundleInspectionRequest } from '../contracts/baseline-bundle.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

interface RunnerErrorBody {
  error?: { code?: string; message?: string };
}

export class RunnerClientError extends Error {
  constructor(
    public readonly status: number | null,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RunnerClientError';
  }
}

const STORE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function requireRunnerStoreIdentity(health: RunnerHealth): string {
  if (health.capabilities?.store_identity_guard !== 1 || typeof health.store_instance_id !== 'string' || !STORE_ID.test(health.store_instance_id)) {
    throw new RunnerClientError(null, 'RUNNER_STORE_IDENTITY_UNAVAILABLE', 'Runner 不支持数据库身份核验，请由维护者升级 Runner 后再开始新实验。');
  }
  return health.store_instance_id;
}

export function requireRunnerArtifactPathCheck(health: RunnerHealth): void {
  if (health.capabilities?.artifact_path_check !== 1) {
    throw new RunnerClientError(null, 'RUNNER_ARTIFACT_PATH_CHECK_UNAVAILABLE', 'Runner 尚不支持库产物路径核对，请由维护者升级 Runner 后再开始新的测试或正式实验。');
  }
}

export function requireRunnerSamplingOrder(health: RunnerHealth, order: string): void {
  if (order === 'balanced-random-v1' && health.capabilities?.balanced_order_v1 !== 1) {
    throw new RunnerClientError(null, 'RUNNER_SAMPLING_ORDER_UNAVAILABLE', 'Runner 尚不支持平衡随机测量顺序，请由维护者升级 Runner 后重试。');
  }
}

export interface RunnerClientOptions {
  baseUrl: string;
  token: string;
  requestTimeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

/** Thin Control Plane client for the Execution Plane HTTP/JSON protocol. */
export class RunnerClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private storeInstanceId: string | null = null;

  constructor(private readonly options: RunnerClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (!options.token) throw new Error('runner bearer token must not be empty');
    if (options.requestTimeoutMs !== undefined && (!Number.isInteger(options.requestTimeoutMs) || options.requestTimeoutMs < 1)) {
      throw new Error('runner request timeout must be a positive integer');
    }
  }

  bindStoreIdentity(storeInstanceId: string): void {
    if (!STORE_ID.test(storeInstanceId)) throw new RunnerClientError(null, 'RUNNER_STORE_IDENTITY_UNAVAILABLE', '原任务缺少可核验的 Runner 数据库身份，请由维护者核对原作业。');
    if (this.storeInstanceId && this.storeInstanceId !== storeInstanceId) throw new RunnerClientError(null, 'RUNNER_STORE_MISMATCH', 'Runner 数据库身份与原任务不一致；请恢复原 Runner 后核对。');
    this.storeInstanceId = storeInstanceId;
  }

  get boundStoreIdentity(): string | null { return this.storeInstanceId; }

  private guardedPath(pathname: string): string {
    return this.storeInstanceId ? `${RUNNER_STORE_ROUTE}${this.storeInstanceId}${pathname}` : pathname;
  }

  health(signal?: AbortSignal): Promise<RunnerHealth> {
    return this.request('GET', '/health', undefined, signal);
  }

  machine(signal?: AbortSignal): Promise<RunnerMachineInfo> {
    return this.request('GET', '/machine', undefined, signal);
  }
  toolchain(signal?: AbortSignal): Promise<RunnerToolchain> {
    return this.request('GET', '/toolchain', undefined, signal);
  }

  /** Read-only connectivity and protocol check, independent of an optimization task. */
  async probe(signal?: AbortSignal): Promise<{ health: RunnerHealth; machine: RunnerMachineInfo }> {
    const health = await this.health(signal);
    if (!health || health.status !== 'READY' || health.protocol_version !== RUNNER_PROTOCOL_VERSION || typeof health.runner_id !== 'string'
      || !['REQUIRED', 'DISABLED'].includes(health.resource_enforcement)) {
      throw new RunnerClientError(null, 'PROTOCOL_MISMATCH', 'Runner 未就绪或协议版本不兼容，请检查 RPC 地址与 Runner 版本。');
    }
    if (health.capabilities?.store_identity_guard === 1) this.bindStoreIdentity(requireRunnerStoreIdentity(health));
    const machine = await this.machine(signal);
    if (!machine || typeof machine.hostname !== 'string' || typeof machine.architecture !== 'string'
      || !Number.isInteger(machine.cpu_count) || machine.cpu_count < 1 || typeof machine.machine_identity_sha256 !== 'string') {
      throw new RunnerClientError(null, 'INVALID_MACHINE_INFO', 'Runner 返回的机器信息不完整，请检查 Runner 版本。');
    }
    return { health, machine };
  }

  submitExperiment(plan: ExperimentExecutionPlan, signal?: AbortSignal): Promise<SubmitExperimentResponse> {
    return this.request('POST', '/experiments', plan, signal);
  }

  getExperiment(experimentId: string, signal?: AbortSignal): Promise<ExperimentStatusResponse> {
    return this.request('GET', `/experiments/${encodeURIComponent(experimentId)}`, undefined, signal);
  }

  cancelExperiment(experimentId: string, signal?: AbortSignal): Promise<CancelExperimentResponse> {
    return this.request('POST', `/experiments/${encodeURIComponent(experimentId)}/cancel`, {}, signal);
  }

  confirmExperimentStopped(experimentId: string, reviewer: string, reason: string): Promise<ExperimentStatusResponse> {
    return this.request('POST', `/experiments/${encodeURIComponent(experimentId)}/confirm-stopped`, { confirmed_stopped: true, reviewer, reason });
  }

  getMeasurements(experimentId: string, signal?: AbortSignal): Promise<ExperimentMeasurementsResponse> {
    return this.request('GET', `/experiments/${encodeURIComponent(experimentId)}/measurements`, undefined, signal);
  }

  getCommandExecutions(experimentId: string, signal?: AbortSignal): Promise<ExperimentCommandsResponse> {
    return this.request('GET', `/experiments/${encodeURIComponent(experimentId)}/commands`, undefined, signal);
  }

  getExecutionOutput(experimentId: string): Promise<RunnerExecutionOutput | null> {
    return this.request('GET', `/experiments/${encodeURIComponent(experimentId)}/output`);
  }

  /** Stream a content-addressed test record to the control, verifying every byte before publishing it. */
  async downloadPrecisionCapture(experimentId: string, sha256: string, bytes: number, filename: string, signal?: AbortSignal): Promise<void> {
    if (!this.storeInstanceId || !/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(bytes) || bytes < 0) throw new Error('invalid precision capture identity');
    await fs.promises.mkdir(path.dirname(filename), { recursive: true });
    const temporary = `${filename}.${randomUUID()}.tmp`;
    try {
      const response = await this.fetchImpl(this.baseUrl + this.guardedPath(`/experiments/${encodeURIComponent(experimentId)}/precision-captures/${sha256}`), {
        headers: { authorization: `Bearer ${this.options.token}`, connection: 'close' },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(900_000)]) : AbortSignal.timeout(900_000),
      });
      if (!response.ok || !response.body) throw new RunnerClientError(response.status, 'PRECISION_CAPTURE_UNAVAILABLE', 'Runner 未提供完整的精度原始数据。');
      const hash = createHash('sha256'); let received = 0;
      const meter = new Transform({ transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (received > bytes) return callback(new Error('precision capture exceeds the recorded length'));
        hash.update(chunk); callback(null, chunk);
      } });
      const body = response.body;
      const source = Readable.from((async function* () { for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) yield chunk; })());
      await pipeline(source, meter, fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
      if (received !== bytes || hash.digest('hex') !== sha256) throw new Error('precision capture length or SHA-256 mismatch');
      await fs.promises.rename(temporary, filename);
    } finally { await fs.promises.rm(temporary, { force: true }); }
  }

  async uploadSourceArchive(input: { filename: string; sha256: string; workspacePath: string }, signal?: AbortSignal): Promise<StagedSourceArchive> {
    const { createReadStream } = await import('node:fs');
    const stream = createReadStream(input.filename);
    const query = new URLSearchParams({ sha256: input.sha256, workspace_path: input.workspacePath });
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${this.guardedPath(`/source-archives?${query}`)}`, { method: 'PUT',
        headers: { authorization: `Bearer ${this.options.token}`, 'content-type': 'application/gzip' },
        body: stream as unknown as RequestInit['body'], duplex: 'half',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(900_000)]) : AbortSignal.timeout(900_000),
      } as RequestInit);
      const result = await response.json() as StagedSourceArchive & RunnerErrorBody;
      if (!response.ok) {
        if (this.storeInstanceId && response.status === 404 && (!result.error?.code || result.error.code === 'NOT_FOUND')) {
          throw new RunnerClientError(404, 'RUNNER_STORE_GUARD_UNAVAILABLE', '原 Runner 可能尚未升级，或代理未转发数据库身份保护路径；请维护者检查原连接。');
        }
        throw new RunnerClientError(response.status, result.error?.code ?? 'SOURCE_UPLOAD_FAILED', result.error?.message ?? `HTTP ${response.status}`);
      }
      return result;
    } finally { stream.destroy(); }
  }

  inspectBaselineBundle(input: RunnerBundleInspectionRequest, signal?: AbortSignal): Promise<RunnerBundleInspection> {
    return this.request('POST', '/baseline-bundles/inspect', input, signal);
  }

  stagePrecisionLibraryContent(input: PrecisionLibraryStagingRequest, signal?: AbortSignal): Promise<PrecisionLibraryStagingResponse> {
    if (!this.storeInstanceId) throw new RunnerClientError(null, 'RUNNER_STORE_IDENTITY_UNAVAILABLE', '库暂存需要 Runner 数据库身份保护。');
    return this.request('POST', '/precision-library-content', input, signal, 900_000);
  }

  private async request<T>(method: string, pathname: string, body?: unknown, signal?: AbortSignal, timeoutOverrideMs?: number): Promise<T> {
    signal?.throwIfAborted();
    let response: Response;
    const controller = new AbortController();
    const timeoutMs = timeoutOverrideMs ?? this.options.requestTimeoutMs ?? 10_000;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      response = await this.fetchImpl(this.baseUrl + this.guardedPath(pathname), {
        method,
        headers: {
          // Staging currently uses synchronous SSH/scp and can block the
          // Control Plane event loop beyond the Runner's keep-alive timeout.
          // Do not reuse a socket that may have gone stale during staging.
          connection: 'close',
          authorization: `Bearer ${this.options.token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut) throw new RunnerClientError(null, 'REQUEST_TIMEOUT', `runner request timed out after ${timeoutMs}ms`);
      if (signal?.aborted) throw new RunnerClientError(null, 'REQUEST_ABORTED', 'runner request was cancelled');
      throw new RunnerClientError(null, 'CONNECTION_FAILED', `cannot connect to runner: ${(error as Error).message}`);
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    }
    const text = await response.text();
    let parsed: unknown = {};
    try { parsed = text ? JSON.parse(text) as unknown : {}; }
    catch { parsed = {}; }
    if (!response.ok) {
      const error = parsed as RunnerErrorBody;
      if (this.storeInstanceId && response.status === 404 && (!error.error?.code || error.error.code === 'NOT_FOUND')) {
        throw new RunnerClientError(404, 'RUNNER_STORE_GUARD_UNAVAILABLE', '原 Runner 可能尚未升级，或代理未转发数据库身份保护路径；请维护者检查原连接。');
      }
      throw new RunnerClientError(response.status, error.error?.code ?? 'HTTP_ERROR', error.error?.message ?? `HTTP ${response.status}`);
    }
    return parsed as T;
  }
}
