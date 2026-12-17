import { request } from '../api';
import { sessionFetch } from '../auth/session';
import type { NumaInventory, OptModelSummary, OptPrompt, OptRun, OptServer, OptStart, OptStreamEvent, OptUpload, SourceRepository } from './types';

const root = '/v1/opt-runs';
const runPath = (id: string) => root + '/' + encodeURIComponent(id);
export const optApi = {
  servers: () => request<{ servers: OptServer[]; models: OptModelSummary[]; promptPath: string; remainPath: string }>(root + '/servers'),
  numa: (machine: string, signal: AbortSignal) => request<NumaInventory>(root + '/numa?' + new URLSearchParams({ machine }), 'GET', undefined, signal),
  sources: (machine?: string) => request<{ sources: SourceRepository[] }>(root + '/sources' + (machine ? '?' + new URLSearchParams({ machine }) : '')),
  branches: (machine: string, sourceId: string) => request<{ branches: string[]; current: string | null }>(root + '/branches?' + new URLSearchParams({ machine, source_id: sourceId })),
  /** 已登记源码仓库的完整记录，用于详情页显示分支与本地路径；只读。 */
  repositories: () => request<{ sources: SourceRepository[] }>('/v1/sources'),
  list: (project?: string) => request<{ runs: OptRun[] }>(root + (project ? '?' + new URLSearchParams({ project }) : '')),
  get: (id: string) => request<{ run: OptRun }>(runPath(id)),
  byRequest: (id: string) => request<{ run: OptRun }>(root + '/request?' + new URLSearchParams({ id })),
  manifests: (id: string) => request<{ functions: string[]; original: OptPrompt | null; remaining: OptPrompt | null; warning?: string }>(runPath(id) + '/manifests'),
  start: (input: OptStart) => request<{ run: OptRun }>(root, 'POST', input),
  action: (id: string, action: 'interrupt' | 'resume' | 'reconcile') => request<{ run: OptRun }>(runPath(id) + '/' + action, 'POST'),
  async upload(machine: string, sourceId: string, file: File, projectLocation: string) {
    if (file.size > 128 * 1024) throw new Error('清单不能超过 128 KiB。');
    const bytes = new Uint8Array(await file.arrayBuffer());
    let chars = '';
    for (const byte of bytes) chars += String.fromCharCode(byte);
    return request<OptUpload>(root + '/upload', 'POST', { machine, source_id: sourceId, filename: file.name, content: btoa(chars), project_location: projectLocation });
  },
  async stream(id: string, attempt: string, offset: number, signal: AbortSignal, receive: (event: OptStreamEvent) => void, tail = false) {
    const query = new URLSearchParams({ attempt, offset: String(offset) });
    if (tail) query.set('tail', '1');
    const response = await sessionFetch(runPath(id) + '/stream?' + query, { signal });
    if (!response.ok || !response.body) throw Object.assign(new Error('运行输出连接中断。'), { status: response.status });
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = '';
    try {
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) return;
        pending += value;
        let end = pending.indexOf('\n\n');
        while (end !== -1) {
          const frame = pending.slice(0, end);
          pending = pending.slice(end + 2);
          if (frame.startsWith('data: ')) receive(JSON.parse(frame.slice(6)) as OptStreamEvent);
          end = pending.indexOf('\n\n');
        }
      }
    } finally { reader.releaseLock(); }
  },
};
