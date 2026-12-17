import { request } from '../api';

async function direct<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { credentials: 'include', ...init });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((body as { error?: { message?: string } }).error?.message ?? `请求失败（${response.status}）`);
  return body as T;
}

export type MachineKind = 'LOCAL' | 'SSH';
export interface Machine {
  machine_id: string; name: string; kind: MachineKind; enabled: boolean;
  host: string | null; port: number | null; username: string | null;
  identity_file: string | null; workspace_root: string;
  status: 'ONLINE' | 'OFFLINE' | 'UNKNOWN'; checked_at: string | null; check_error: string | null;
  architecture: string | null; cpu_model: string | null; cpu_cores: number | null; memory_bytes: number | null;
}
export interface MachineDraft {
  name: string; kind: MachineKind; workspace_root: string;
  host?: string; port?: number; username?: string; identity_file?: string;
}

export const machinesApi = {
  list: () => direct<{ machines: Machine[] }>('/v1/machines/admin'),
  probe: (draft: MachineDraft) => request<{ ok: boolean; result: Record<string, unknown> }>('/v1/machines/admin/probe', 'POST', draft),
  create: (draft: MachineDraft) => request<{ machine: Machine }>('/v1/machines/admin', 'POST', draft),
  update: (id: string, draft: MachineDraft) => request<{ machine: Machine }>(`/v1/machines/admin/${id}`, 'PUT', draft),
  check: (id: string) => request<{ machine: Machine }>(`/v1/machines/admin/${id}/check`, 'POST', {}),
  toggle: (id: string, enabled: boolean) => request<{ machine: Machine }>(`/v1/machines/admin/${id}/toggle`, 'POST', { enabled }),
  remove: (id: string) => request(`/v1/machines/admin/${id}`, 'DELETE'),
};