import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { TaskStore } from '../storage/task-store.js';
import { ExecutionMachineStore, type MachineRecord } from '../storage/execution-machine-store.js';
import type { RunnerHealth, RunnerMachineInfo } from '../contracts/runner-rpc.js';
import type { ExecutionMachineRecord, ExecutionMachineSummary, ExecutionMachineDetails, ResolvedExecutionMachine } from '../contracts/execution-machine.js';
import { parseRunnerSettings, parseExecutionTarget, resolveRunnerConfig } from '../config/optimization-config.js';
import { createRpcRunnerConfig, isRegisteredRunner, redactRpcRunner, type RpcRunnerConnection, type RunnerConfig } from '../config/runner-config.js';
import { normalizeCredentialEndpoint } from '../config/credentials.js';
import { RunnerClient, RunnerClientError } from '../client/runner-client.js';

const CHECK_INTERVAL_MS = 30_000;

/** 兼容旧装配：ProjectService 只持有 TaskStore，机器表与它共用同一个 SQLite 连接；init() 由服务端启动流程负责。 */
function sharedMachineStore(store: TaskStore): ExecutionMachineStore | null {
  const db = (store as { db?: DatabaseSync }).db;
  return db ? new ExecutionMachineStore(db) : null;
}

/** Shared machine registry; project configuration stores only stable references. */
export class ExecutionMachineService {
  private readonly checks = new Map<string, Promise<ExecutionMachineSummary>>();
  /** Runner 健康明细没有对应列，只保留在进程内；检测汇总写回机器行。 */
  private readonly online = new Map<string, { checked_at: string; health: RunnerHealth; machine: RunnerMachineInfo }>();
  private readonly registry: ExecutionMachineStore | null;

  constructor(private readonly store: TaskStore, registry?: ExecutionMachineStore) {
    this.registry = registry ?? sharedMachineStore(store);
  }

  private get machines(): ExecutionMachineStore {
    if (!this.registry) throw new Error('执行机器存储不可用，请由服务端装配传入机器存储。');
    return this.registry;
  }

  /** 机器行 + runner_endpoints 的组装集中在存储边界；这里只补进程内健康明细并校验存在性。 */
  private record(id: string): MachineRecord {
    const record = this.machines.record(id, this.online.get(id) ?? null);
    if (!record) throw new Error('执行机器不存在，请重新选择已注册机器。');
    return record;
  }

  /** 未登记 Runner 的机器没有可展示的连接，返回空连接形状；已登记时照旧脱敏。 */
  private printableRunner(runner: RunnerConfig): RpcRunnerConnection {
    return runner.mode === 'rpc' && !isRegisteredRunner(runner) ? redactRpcRunner(runner) : createRpcRunnerConfig();
  }

  private summary(record: MachineRecord): ExecutionMachineSummary {
    const check = record.last_check;
    const online = record.last_success ?? null;
    return { machine_id: record.machine_id, name: record.name, revision: record.revision, enabled: record.enabled,
      status: !record.enabled ? 'DISABLED' : !check ? 'UNKNOWN' : Date.now() - Date.parse(check.checked_at) > CHECK_INTERVAL_MS * 2 ? 'STALE' : check.status,
      setup_complete: record.target !== null, last_checked_at: check?.checked_at ?? null,
      last_online_at: online?.checked_at ?? (check?.status === 'ONLINE' ? check.checked_at : null),
      health: online?.health ?? null, hardware: online?.machine ?? null, error: check?.error ?? null };
  }

  get(id: string): ExecutionMachineSummary { return this.summary(this.record(id)); }
  details(id: string): ExecutionMachineDetails {
    const record = this.record(id);
    return { ...this.summary(record), runner: this.printableRunner(record.runner), target: record.target };
  }

  /** 内部装配用：opt-run 选择机器所需的登记快照，不经过 HTTP，也不含 Runner 凭据。 */
  registered(): Array<Pick<ExecutionMachineRecord, 'machine_id' | 'name' | 'target' | 'enabled' | 'revision'>> {
    return this.machines.list().map(machine => {
      const record = this.record(machine.machine_id);
      return { machine_id: record.machine_id, name: record.name, target: record.target, enabled: record.enabled, revision: record.revision };
    });
  }

  async list(): Promise<ExecutionMachineSummary[]> {
    const records = this.machines.list().map(machine => this.record(machine.machine_id));
    const due = records.filter(record => record.enabled && (!record.last_check || Date.now() - Date.parse(record.last_check.checked_at) >= CHECK_INTERVAL_MS));
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, due.length) }, async () => {
      while (next < due.length) { const record = due[next++]; await this.check(record.machine_id); }
    }));
    return this.machines.list().map(machine => this.summary(this.record(machine.machine_id))).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  }

  save(input: unknown, id?: string): ExecutionMachineDetails {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('machine must be an object');
    const value = input as Record<string, unknown>;
    const old = id ? this.record(id) : undefined;
    if (typeof value.name !== 'string' || !value.name.trim()) throw new Error('请填写执行机器名称。');
    if (value.enabled !== undefined && typeof value.enabled !== 'boolean') throw new Error('enabled must be boolean');
    if (value.expected_revision !== undefined && value.expected_revision !== old?.revision) throw new Error('机器配置已更新，请重新读取后保存。');
    const runner = parseRunnerSettings(value.runner);
    if (runner.mode !== 'rpc' || isRegisteredRunner(runner)) throw new Error('注册机器需要填写实际 Runner RPC 地址和凭据。');
    const previous = old && !isRegisteredRunner(old.runner) && old.runner.mode === 'rpc' ? old.runner : undefined;
    if (runner.token === '[redacted]' || !runner.token) {
      runner.token = previous && normalizeCredentialEndpoint(previous.endpoint) === normalizeCredentialEndpoint(runner.endpoint) ? previous.token : '';
    }
    if (!runner.endpoint || !runner.token) throw new Error('请填写 Runner RPC 地址和凭据；修改地址后需提供对应凭据。');
    const target = value.target === undefined ? old?.target ?? null : value.target === null ? null : parseExecutionTarget(value.target);
    const now = new Date().toISOString();
    const record: ExecutionMachineRecord = { machine_id: old?.machine_id ?? randomUUID(), name: value.name.trim(), runner, target,
      enabled: (value.enabled as boolean | undefined) ?? old?.enabled ?? true, revision: (old?.revision ?? 0) + 1,
      created_at: old?.created_at ?? now, updated_at: now, last_check: null, last_success: null };
    // 机器登记写入已由 /v1/machines/admin（MachineService）接管；此入口只为兼容旧调用方保留。
    if (!this.store.saveExecutionMachine(record, old?.revision)) throw new Error('机器配置已更新，请重新读取后保存。');
    return this.details(record.machine_id);
  }

  resolve(id: string): ResolvedExecutionMachine {
    const record = this.record(id);
    if (!record.enabled) throw new Error(`执行机器「${record.name}」已停用，请选择其他机器。`);
    if (!record.target) throw new Error(`执行机器「${record.name}」尚未完成部署环境配置，请联系维护者。`);
    // 未登记 Runner 的机器以 { mode: 'rpc', machine_id } 返回：下游 resolveRunnerConfig 会按「已注册机器」拒绝自行连接。
    return { identity: { machine_id: record.machine_id, name: record.name, revision: record.revision },
      runner: record.runner as RpcRunnerConnection, target: { ...record.target } };
  }

  async check(id: string): Promise<ExecutionMachineSummary> {
    const record = this.record(id);
    if (!record.enabled) return this.summary(record);
    const key = `${id}:${record.revision}`;
    const pending = this.checks.get(key);
    if (pending) return pending;
    const check = this.probe(record).finally(() => { this.checks.delete(key); });
    this.checks.set(key, check);
    return check;
  }

  private async probe(record: MachineRecord): Promise<ExecutionMachineSummary> {
    // SSH-only 机器没有 Runner 连接：连通性由机器管理接口的 SSH 检测负责，这里不改写共享的机器状态。
    if (isRegisteredRunner(record.runner)) return this.summary(record);
    const checkedAt = new Date().toISOString();
    const inlineToken = record.runner.mode === 'rpc' ? record.runner.token : '';
    let error: string | null = null;
    let facts: { health: RunnerHealth; machine: RunnerMachineInfo } | null = null;
    try {
      const connection = resolveRunnerConfig({ runner: record.runner });
      if (connection.mode !== 'rpc') throw new Error('Runner RPC 配置无效');
      facts = await new RunnerClient({ baseUrl: connection.endpoint, token: connection.token, requestTimeoutMs: connection.requestTimeoutMs }).probe();
      this.online.set(record.machine_id, { checked_at: checkedAt, ...facts });
    } catch (cause) {
      error = cause instanceof RunnerClientError && (cause.status === 401 || cause.status === 403) ? 'Runner 认证失败，请由维护者检查凭据。'
        : cause instanceof RunnerClientError && cause.code === 'CONNECTION_FAILED' ? '无法连接 Runner，请检查服务与网络。'
        : cause instanceof RunnerClientError && cause.code === 'REQUEST_TIMEOUT' ? 'Runner 连接超时。' : (cause as Error).message;
      if (inlineToken) error = error.split(inlineToken).join('[redacted]');
    }
    // 检测结果不得覆盖期间被编辑过的机器登记。
    const current = this.machines.byId(record.machine_id);
    if (current && current.updated_at === record.updated_at) {
      this.machines.saveProbe(record.machine_id, { status: error ? 'OFFLINE' : 'ONLINE', error,
        architecture: facts?.machine.architecture ?? current.architecture, cpu_model: facts?.machine.cpu_model ?? current.cpu_model,
        cpu_cores: facts?.machine.cpu_count ?? current.cpu_cores, memory_bytes: current.memory_bytes });
    }
    return this.get(record.machine_id);
  }
}
