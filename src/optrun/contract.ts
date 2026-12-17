export type OptRunStatus = 'RUNNING' | 'INTERRUPTED' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';
export type NumaMode = 'AUTO' | 'MANUAL';
export type ListMode = 'FRESH' | 'REMAIN';
export interface NumaNode { id: number; freeMem: number; busy: boolean }
export interface NumaInventory { online: boolean; nodes: NumaNode[]; recommended: number | null }
export interface OptServer { id: string; name: string; online: boolean }
/** 源码仓库下拉：只读已登记仓库的身份，不含文件系统内容。 */
export interface OptSource { source_id: string; name: string; repository_root: string }
export interface OptModel { id: string; name: string; baseUrl: string; apiKey: string }
export interface OptModelSummary { id: string; name: string; baseUrl: string; model_id: string; apiKey: string }
export interface OptPrompt { path: string; sha256: string; count: number; functions: string[]; text: string }
export interface OptUpload extends OptPrompt { uploadId: string; machine: string; source_id: string; project_location: string }
export interface OptStart {
  requestId: string; projectId: string; machine: string; credentialId: string; sourceId?: string; branch?: string; thinking: 'enabled' | 'disabled';
  numaMode: NumaMode; numaNode: number | null; path: string; uploadId: string;
}
export interface OptRun {
  id: string; project_id: string; machine: string; model_name: string; model_base_url: string;
  thinking: 'enabled' | 'disabled'; numa_mode: NumaMode; numa_node: number | null; list_mode: ListMode;
  prompt_path: string; remain_prompt_path: string; function_count: number; done_count: number;
  status: OptRunStatus; remote_pid: number | null; exit_code: number | null; error: string | null;
  request_id: string; created_at: string; update_time: string; credential_id: string; user_id: string; source_id: string;
  /** 启动时选择的源码分支；旧记录为空。 */ source_branch?: string;
}
export interface StoredOptRun extends OptRun {
  attempt: string; machine_revision: number; model_id: string;
  prompt_json: string; prompt_sha256: string | null; attempt_count: number;
}
export interface RemoteOptState {
  status: 'RUNNING' | 'INTERRUPTED' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';
  pid: number | null; exit: number | null; done: number; error?: string;
}
export type OptStreamEvent = { run: OptRun; output: string; offset: number; attempt: string; more?: boolean };
