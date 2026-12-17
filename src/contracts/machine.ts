export type MachineKind = 'LOCAL' | 'SSH';
export type MachineStatus = 'ONLINE' | 'OFFLINE' | 'UNKNOWN';

export interface ExecutionMachine {
  machine_id: string;
  name: string;
  kind: MachineKind;
  enabled: boolean;
  host: string | null;
  port: number | null;
  username: string | null;
  identity_file: string | null;
  workspace_root: string;
  status: MachineStatus;
  checked_at: string | null;
  check_error: string | null;
  architecture: string | null;
  cpu_model: string | null;
  cpu_cores: number | null;
  memory_bytes: number | null;
  created_at: string;
  updated_at: string;
}

export interface MachineInput {
  name: string;
  kind: MachineKind;
  workspace_root: string;
  host?: string | null;
  port?: number | null;
  username?: string | null;
  identity_file?: string | null;
}

export interface ProbeResult {
  architecture: string | null;
  cpu_model: string | null;
  cpu_cores: number | null;
  memory_bytes: number | null;
  workspace_created: boolean;
  elapsed_ms: number;
}