import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ExecutionMachine, MachineInput } from '../contracts/machine.js';
import type { ExecutionMachineRecord } from '../contracts/execution-machine.js';
import type { TargetConfig } from '../config/target-config.js';
import { createRpcRunnerConfig, type RunnerConfig } from '../config/runner-config.js';

type Row = Record<string, unknown>;
const now = () => new Date().toISOString();
const INLINE_TOKEN_PREFIX = 'inline:';

/** 读取端实际可能的连接：已登记的 RPC 连接，或仅机器身份（本机 / 尚未登记 Runner）。 */
export type MachineRecord = Omit<ExecutionMachineRecord, 'runner'> & { runner: RunnerConfig };

/** kind=LOCAL 的机器不产生远程目标；SSH 目标由机器登记列组装。 */
function machineTarget(machine: ExecutionMachine): TargetConfig | null {
  if (machine.kind === 'LOCAL') return null;
  return {
    host: machine.host ?? '', username: machine.username ?? '', port: machine.port ?? 22,
    ...(machine.identity_file === null ? {} : { identity_file: machine.identity_file }),
    workspace_root: machine.workspace_root,
  };
}

/** 机器行 + runner_endpoints 组装成调用方既有的 ExecutionMachineRecord 形状；进程内健康明细由调用方传入。 */
export function executionMachineRecord(machine: ExecutionMachine,
  endpoint: { endpoint: string; token_ref: string } | undefined,
  lastSuccess: ExecutionMachineRecord['last_success'] = null): MachineRecord {
  const checkedAt = machine.checked_at;
  return {
    machine_id: machine.machine_id, name: machine.name,
    // 新表没有 revision 列；保留该字段只为维持调用方形状。
    revision: 1,
    enabled: machine.enabled,
    // 没有 Runner 登记时保留「已注册机器」语义：下游必须经 Control 服务执行，而不是把空连接当成 RPC 端点。
    runner: endpoint
      ? { ...createRpcRunnerConfig(), endpoint: endpoint.endpoint,
          token: endpoint.token_ref.startsWith(INLINE_TOKEN_PREFIX) ? endpoint.token_ref.slice(INLINE_TOKEN_PREFIX.length) : '' }
      : { mode: 'rpc', machine_id: machine.machine_id },
    target: machineTarget(machine),
    created_at: machine.created_at, updated_at: machine.updated_at,
    last_check: checkedAt ? { status: machine.status === 'OFFLINE' ? 'OFFLINE' : 'ONLINE', checked_at: checkedAt, error: machine.check_error } : null,
    last_success: lastSuccess,
  };
}

function toMachine(row: Row): ExecutionMachine {
  return {
    machine_id: String(row.machine_id),
    name: String(row.name),
    kind: row.kind === 'LOCAL' ? 'LOCAL' : 'SSH',
    enabled: Number(row.enabled) === 1,
    host: row.host == null ? null : String(row.host),
    port: row.port == null ? null : Number(row.port),
    username: row.username == null ? null : String(row.username),
    identity_file: row.identity_file == null ? null : String(row.identity_file),
    workspace_root: String(row.workspace_root),
    status: row.status === 'ONLINE' || row.status === 'OFFLINE' ? row.status : 'UNKNOWN',
    checked_at: row.checked_at == null ? null : String(row.checked_at),
    check_error: row.check_error == null ? null : String(row.check_error),
    architecture: row.architecture == null ? null : String(row.architecture),
    cpu_model: row.cpu_model == null ? null : String(row.cpu_model),
    cpu_cores: row.cpu_cores == null ? null : Number(row.cpu_cores),
    memory_bytes: row.memory_bytes == null ? null : Number(row.memory_bytes),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

/** execution_machines：执行机器（本机 / SSH）。Runner 连接另有 runner_endpoints。 */
export class ExecutionMachineStore {
  constructor(private readonly db: DatabaseSync) {}

  init(): void {
    this.migrateLegacy();
    this.db.exec(`CREATE TABLE IF NOT EXISTS execution_machines (
      machine_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('LOCAL','SSH')),
      enabled INTEGER NOT NULL DEFAULT 1,
      host TEXT, port INTEGER, username TEXT, identity_file TEXT,
      workspace_root TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK (status IN ('ONLINE','OFFLINE','UNKNOWN')),
      checked_at TEXT, check_error TEXT,
      architecture TEXT, cpu_model TEXT, cpu_cores INTEGER, memory_bytes INTEGER,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS execution_machines_ssh
      ON execution_machines (host, port) WHERE kind = 'SSH';
    CREATE TABLE IF NOT EXISTS runner_endpoints (
      machine_id TEXT PRIMARY KEY,
      endpoint TEXT NOT NULL,
      token_ref TEXT NOT NULL,
      created_at TEXT NOT NULL
    );`);
  }

  /** 旧表是 record_json 结构：改名保留，建新表接管。 */
  private migrateLegacy(): void {
    const columns = (this.db.prepare("PRAGMA table_info('execution_machines')").all() as Row[]).map(row => String(row.name));
    if (columns.length && !columns.includes('host')) {
      this.db.exec('ALTER TABLE execution_machines RENAME TO execution_machines_legacy');
    }
  }

  list(enabledOnly = false): ExecutionMachine[] {
    const sql = enabledOnly
      ? 'SELECT * FROM execution_machines WHERE enabled = 1 ORDER BY created_at DESC'
      : 'SELECT * FROM execution_machines ORDER BY created_at DESC';
    return (this.db.prepare(sql).all() as Row[]).map(toMachine);
  }

  byId(machineId: string): ExecutionMachine | undefined {
    const row = this.db.prepare('SELECT * FROM execution_machines WHERE machine_id = ?').get(machineId) as Row | undefined;
    return row ? toMachine(row) : undefined;
  }

  /** 调用方按旧记录形状读取单台机器；未登记时返回 undefined。 */
  record(machineId: string, lastSuccess: ExecutionMachineRecord['last_success'] = null): MachineRecord | undefined {
    const machine = this.byId(machineId);
    return machine ? executionMachineRecord(machine, this.runnerEndpoint(machineId), lastSuccess) : undefined;
  }

  /** 调用方按旧记录形状读取机器清单。 */
  records(): MachineRecord[] {
    return this.list().map(machine => executionMachineRecord(machine, this.runnerEndpoint(machine.machine_id)));
  }

  /** Runner 登记与机器分表保存：读取端需要按机器 ID 取一次连接登记。 */
  runnerEndpoint(machineId: string): { endpoint: string; token_ref: string } | undefined {
    const row = this.db.prepare('SELECT endpoint, token_ref FROM runner_endpoints WHERE machine_id = ?').get(machineId) as Row | undefined;
    return row ? { endpoint: String(row.endpoint), token_ref: String(row.token_ref) } : undefined;
  }

  byHostPort(host: string, port: number): ExecutionMachine | undefined {
    const row = this.db.prepare("SELECT * FROM execution_machines WHERE kind = 'SSH' AND host = ? AND port = ?").get(host, port) as Row | undefined;
    return row ? toMachine(row) : undefined;
  }

  insert(input: MachineInput): ExecutionMachine {
    const time = now();
    const machineId = randomUUID();
    this.db.prepare(`INSERT INTO execution_machines
      (machine_id, name, kind, enabled, host, port, username, identity_file, workspace_root, status, created_at, updated_at)
      VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, 'UNKNOWN', ?, ?)`)
      .run(machineId, input.name, input.kind, input.host ?? null, input.port ?? null,
        input.username ?? null, input.identity_file ?? null, input.workspace_root, time, time);
    return this.byId(machineId)!;
  }

  update(machineId: string, input: MachineInput): ExecutionMachine | undefined {
    this.db.prepare(`UPDATE execution_machines SET name = ?, kind = ?, host = ?, port = ?, username = ?,
      identity_file = ?, workspace_root = ?, updated_at = ? WHERE machine_id = ?`)
      .run(input.name, input.kind, input.host ?? null, input.port ?? null, input.username ?? null,
        input.identity_file ?? null, input.workspace_root, now(), machineId);
    return this.byId(machineId);
  }

  saveProbe(machineId: string, result: { status: string; error: string | null; architecture: string | null;
    cpu_model: string | null; cpu_cores: number | null; memory_bytes: number | null }): void {
    this.db.prepare(`UPDATE execution_machines SET status = ?, checked_at = ?, check_error = ?,
      architecture = ?, cpu_model = ?, cpu_cores = ?, memory_bytes = ?, updated_at = ? WHERE machine_id = ?`)
      .run(result.status, now(), result.error, result.architecture, result.cpu_model,
        result.cpu_cores, result.memory_bytes, now(), machineId);
  }

  setEnabled(machineId: string, enabled: boolean): void {
    this.db.prepare('UPDATE execution_machines SET enabled = ?, updated_at = ? WHERE machine_id = ?')
      .run(enabled ? 1 : 0, now(), machineId);
  }

  remove(machineId: string): boolean {
    const changed = this.db.prepare('DELETE FROM execution_machines WHERE machine_id = ?').run(machineId).changes > 0;
    if (changed) this.db.prepare('DELETE FROM runner_endpoints WHERE machine_id = ?').run(machineId);
    return changed;
  }
}
