import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ExecutionMachineStore, type MachineRecord } from '../../src/storage/execution-machine-store.js';
import type { TaskStore } from '../../src/storage/task-store.js';

/** 机器登记写入由 /v1/machines/admin 接管；离线测试直接构造同一张结构化表的记录，
 *  从而既不触发真实 SSH/Runner 检测，也不依赖管理接口和登录角色。 */
export interface FixtureMachineInput {
  name: string;
  host?: string;
  port?: number;
  username?: string;
  identity_file?: string | null;
  workspace_root?: string;
  /** Runner 连接与机器分表保存；不提供时机器只有身份，下游不能自行连接 Runner。 */
  runner?: { endpoint: string; token: string };
  /** 已登记的检测结果；不提供时机器保持 UNKNOWN。 */
  probe?: { status?: 'ONLINE' | 'OFFLINE'; error?: string | null; architecture?: string | null;
    cpu_model?: string | null; cpu_cores?: number | null; memory_bytes?: number | null };
}

function database(store: TaskStore): DatabaseSync {
  const db = (store as unknown as { db?: DatabaseSync }).db;
  assert.ok(db, '机器夹具需要 SqliteTaskStore 提供的数据库连接');
  return db;
}

/** 共享 SQLite 连接上的机器表；init() 把旧的 record_json 表迁移到结构化列。 */
export function fixtureMachineStore(store: TaskStore): ExecutionMachineStore {
  const machines = new ExecutionMachineStore(database(store));
  machines.init();
  return machines;
}

/** 插入一台 SSH 机器（可选写回检测结果与 Runner 连接），返回调用方使用的机器记录。 */
export function addFixtureMachine(store: TaskStore, input: FixtureMachineInput): MachineRecord {
  const machines = fixtureMachineStore(store);
  const machine = machines.insert({
    name: input.name, kind: 'SSH', host: input.host ?? `fixture-${randomUUID().slice(0, 8)}.invalid`,
    port: input.port ?? 22, username: input.username ?? 'fixture', identity_file: input.identity_file ?? null,
    workspace_root: input.workspace_root ?? '/tmp/phyopt-fixture',
  });
  if (input.probe) {
    machines.saveProbe(machine.machine_id, { status: input.probe.status ?? 'ONLINE', error: input.probe.error ?? null,
      architecture: input.probe.architecture ?? null, cpu_model: input.probe.cpu_model ?? null,
      cpu_cores: input.probe.cpu_cores ?? null, memory_bytes: input.probe.memory_bytes ?? null });
  }
  if (input.runner) {
    // token_ref 形如 inline:<token>：与读取端 executionMachineRecord 约定的引用格式一致。
    database(store).prepare('INSERT INTO runner_endpoints (machine_id, endpoint, token_ref, created_at) VALUES (?, ?, ?, ?)')
      .run(machine.machine_id, input.runner.endpoint, `inline:${input.runner.token}`, new Date().toISOString());
  }
  const record = machines.record(machine.machine_id);
  assert.ok(record, '机器登记写入后必须可以读回');
  return record;
}
