import type { ExecutionMachine, MachineInput, ProbeResult } from '../contracts/machine.js';
import type { ExecutionMachineStore } from '../storage/execution-machine-store.js';
import { MachineError } from './errors.js';
import { probeMachine } from './probe.js';

function target(machine: { kind: string; host: string | null; port: number | null; username: string | null; identity_file: string | null }) {
  if (machine.kind === 'LOCAL') return null;
  return { host: machine.host!, port: machine.port ?? 22, username: machine.username!, identityFile: machine.identity_file };
}

function validate(input: MachineInput): MachineInput {
  const name = input.name?.trim();
  const workspace = input.workspace_root?.trim();
  if (!name) throw new MachineError('INPUT_INVALID', '机器名称不能为空。');
  if (!workspace) throw new MachineError('INPUT_INVALID', '工作目录不能为空。');
  if (input.kind === 'LOCAL') return { name, kind: 'LOCAL', workspace_root: workspace };
  if (!input.host?.trim()) throw new MachineError('INPUT_INVALID', 'SSH 主机不能为空。');
  if (!input.username?.trim()) throw new MachineError('INPUT_INVALID', 'SSH 用户名不能为空。');
  return {
    name, kind: 'SSH', workspace_root: workspace,
    host: input.host.trim(), port: input.port ?? 22, username: input.username.trim(),
    identity_file: input.identity_file?.trim() || null,
  };
}

/** 执行机器：注册前先检测，失败不落库。 */
export class MachineService {
  constructor(
    private readonly store: ExecutionMachineStore,
    private readonly references: (machineId: string) => number = () => 0,
  ) {}

  list(enabledOnly = false): ExecutionMachine[] { return this.store.list(enabledOnly); }

  get(machineId: string): ExecutionMachine {
    const machine = this.store.byId(machineId);
    if (!machine) throw new MachineError('MACHINE_NOT_FOUND', '机器不存在。');
    return machine;
  }

  /** 只检测，不落库。 */
  async probe(input: MachineInput): Promise<ProbeResult> {
    const value = validate(input);
    return probeMachine(target({ kind: value.kind, host: value.host ?? null, port: value.port ?? null,
      username: value.username ?? null, identity_file: value.identity_file ?? null }), value.workspace_root);
  }

  async register(input: MachineInput): Promise<ExecutionMachine> {
    const value = validate(input);
    if (value.kind === 'SSH' && this.store.byHostPort(value.host!, value.port!)) {
      throw new MachineError('MACHINE_DUPLICATE', '这台机器已经登记过（主机与端口相同）。');
    }
    const result = await this.probe(value);
    const machine = this.store.insert(value);
    this.store.saveProbe(machine.machine_id, { status: 'ONLINE', error: null, ...result });
    return this.get(machine.machine_id);
  }

  async update(machineId: string, input: MachineInput): Promise<ExecutionMachine> {
    const current = this.get(machineId);
    const value = validate(input);
    if (value.kind === 'SSH') {
      const clash = this.store.byHostPort(value.host!, value.port!);
      if (clash && clash.machine_id !== machineId) {
        throw new MachineError('MACHINE_DUPLICATE', '这台机器已经登记过（主机与端口相同）。');
      }
    }
    const connectionChanged = current.kind !== value.kind || current.host !== (value.host ?? null)
      || current.port !== (value.port ?? null) || current.username !== (value.username ?? null)
      || current.identity_file !== (value.identity_file ?? null) || current.workspace_root !== value.workspace_root;
    if (connectionChanged) {
      const result = await this.probe(value);
      this.store.update(machineId, value);
      this.store.saveProbe(machineId, { status: 'ONLINE', error: null, ...result });
      return this.get(machineId);
    }
    return this.store.update(machineId, value) ?? this.get(machineId);
  }

  /** 重新检测已注册机器。 */
  async check(machineId: string): Promise<ExecutionMachine> {
    const machine = this.get(machineId);
    try {
      const result = await probeMachine(target(machine), machine.workspace_root);
      this.store.saveProbe(machineId, { status: 'ONLINE', error: null, ...result });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.store.saveProbe(machineId, { status: 'OFFLINE', error: message, architecture: null,
        cpu_model: null, cpu_cores: null, memory_bytes: null });
      throw error;
    }
    return this.get(machineId);
  }

  toggle(machineId: string, enabled: boolean): ExecutionMachine {
    this.get(machineId);
    this.store.setEnabled(machineId, enabled);
    return this.get(machineId);
  }

  remove(machineId: string): void {
    this.get(machineId);
    const used = this.references(machineId);
    if (used > 0) throw new MachineError('MACHINE_IN_USE', `有 ${used} 条运行记录正在使用这台机器，不能删除。`);
    this.store.remove(machineId);
  }
}