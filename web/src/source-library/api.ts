import { request } from '../api';
import { isSessionError, sessionFetch, SESSION_EXPIRED } from '../auth/session';
import type { AssetArchiveFormat, LibraryAsset, SourceRepository } from '../../../src/contracts/source-library';

export type { LibraryAsset, SourceRepository };

const root = '/v1';

async function putFile(path: string, file: File): Promise<void> {
  const response = await sessionFetch(root + path, { method: 'PUT', body: file, headers: { 'content-type': 'application/octet-stream' } });
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: { message?: string } };
    throw new Error(body.error?.message ?? '上传失败（' + response.status + '）');
  }
}

export const sourceLibraryApi = {
  sources: () => request<{ sources: SourceRepository[] }>(root + '/sources'),
  removedSources: () => request<{ sources: SourceRepository[] }>(root + '/sources?removed=1'),
  source: (id: string) => request<{ source: SourceRepository }>(root + '/sources/' + encodeURIComponent(id)),
  restoreSource: (id: string) => request<{ source: SourceRepository }>(root + '/sources/' + encodeURIComponent(id) + '/restore', 'POST', {}),
  createSource: (name: string, repositoryRoot?: string) => request<{ source: SourceRepository }>(root + '/sources', 'POST',
    repositoryRoot ? { name, repository_root: repositoryRoot } : { name }),
  uploadSourceArchive(input: { name: string; machineId: string; archive: Blob }, options: {
    onProgress?: (loaded: number, total: number) => void;
    onUploaded?: () => void;
    signal?: AbortSignal;
  } = {}): Promise<{ source: SourceRepository }> {
    const query = new URLSearchParams({ name: input.name, machine_id: input.machineId });
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      let settled = false;
      const cleanup = () => options.signal?.removeEventListener('abort', abort);
      const fail = (error: Error) => { if (settled) return; settled = true; cleanup(); reject(error); };
      const abort = () => { if (settled) return; settled = true; cleanup(); xhr.abort(); reject(new DOMException('已取消上传。', 'AbortError')); };
      xhr.open('POST', '/v1/sources/upload?' + query);
      xhr.withCredentials = true;
      xhr.setRequestHeader('content-type', 'application/zip');
      xhr.upload.onprogress = event => { if (event.lengthComputable) options.onProgress?.(event.loaded, event.total); };
      xhr.upload.onload = () => options.onUploaded?.();
      xhr.onload = () => {
        let body: { source?: SourceRepository; error?: { code?: string; message?: string } } = {};
        try { body = JSON.parse(xhr.responseText || '{}') as typeof body; } catch { /* 非 JSON 响应按失败处理 */ }
        if (xhr.status >= 200 && xhr.status < 300 && body.source) { settled = true; cleanup(); resolve({ source: body.source }); return; }
        if ((xhr.status === 401 || xhr.status === 403) && body.error && isSessionError(body.error)) {
          window.dispatchEvent(new CustomEvent(SESSION_EXPIRED, { detail: body.error }));
        }
        fail(new Error(body.error?.message ?? '源码上传失败（' + xhr.status + '）'));
      };
      xhr.onerror = () => fail(new Error('源码上传失败，请检查网络或服务是否可用。'));
      xhr.onabort = () => fail(new DOMException('已取消上传。', 'AbortError'));
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) { abort(); return; }
      xhr.send(input.archive);
    });
  },
  removeSource: (id: string) => request<{ removed: boolean }>(root + '/sources/' + encodeURIComponent(id), 'DELETE'),
  async uploadSource(id: string, files: File[]): Promise<void> {
    for (const file of files) {
      const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      await putFile('/sources/' + encodeURIComponent(id) + '/files?path=' + encodeURIComponent(relative), file);
    }
  },

  uploadAssetArchive(input: { name: string; version: string; category?: string; machineId: string; format: AssetArchiveFormat; archive: Blob }, options: {
    onProgress?: (loaded: number, total: number) => void;
    onUploaded?: () => void;
    signal?: AbortSignal;
  } = {}): Promise<{ asset: LibraryAsset }> {
    const query = new URLSearchParams({ name: input.name, version: input.version, machine_id: input.machineId, format: input.format });
    if (input.category) query.set('category', input.category);
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      let settled = false;
      const abort = () => { if (settled) return; settled = true; options.signal?.removeEventListener('abort', abort); xhr.abort(); reject(new DOMException('已取消上传。', 'AbortError')); };
      const cleanup = () => options.signal?.removeEventListener('abort', abort);
      const fail = (error: Error) => { if (settled) return; settled = true; cleanup(); reject(error); };
      xhr.open('POST', '/v1/assets/upload?' + query);
      xhr.withCredentials = true;
      xhr.setRequestHeader('content-type', 'application/octet-stream');
      xhr.upload.onprogress = event => { if (event.lengthComputable) options.onProgress?.(event.loaded, event.total); };
      xhr.upload.onload = () => options.onUploaded?.();
      xhr.onload = () => {
        let body: { asset?: LibraryAsset; error?: { code?: string; message?: string } } = {};
        try { body = JSON.parse(xhr.responseText || '{}') as typeof body; } catch { /* 非 JSON 响应按失败处理 */ }
        if (xhr.status >= 200 && xhr.status < 300 && body.asset) { settled = true; cleanup(); resolve({ asset: body.asset }); return; }
        if ((xhr.status === 401 || xhr.status === 403) && body.error && isSessionError(body.error)) {
          window.dispatchEvent(new CustomEvent(SESSION_EXPIRED, { detail: body.error }));
        }
        fail(new Error(body.error?.message ?? '库包上传失败（' + xhr.status + '）'));
      };
      xhr.onerror = () => fail(new Error('库包上传失败，请检查网络或服务是否可用。'));
      xhr.onabort = () => fail(new DOMException('已取消上传。', 'AbortError'));
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) { abort(); return; }
      xhr.send(input.archive);
    });
  },
  assets: (architecture?: string) => request<{ assets: LibraryAsset[] }>(root + '/assets' + (architecture ? '?architecture=' + encodeURIComponent(architecture) : '')),
  asset: (id: string) => request<{ asset: LibraryAsset }>(root + '/assets/' + encodeURIComponent(id)),
  createAsset: (input: { name: string; version: string; category?: string }) => request<{ asset: LibraryAsset }>(root + '/assets', 'POST', input),
  removeAsset: (id: string) => request<{ removed: boolean }>(root + '/assets/' + encodeURIComponent(id), 'DELETE'),
  async uploadAsset(id: string, files: File[]): Promise<LibraryAsset> {
    for (const file of files) {
      const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      const path = relative.split('/').slice(relative.includes('/') ? 1 : 0).join('/');
      await putFile('/assets/' + encodeURIComponent(id) + '/files?path=' + encodeURIComponent(path || file.name), file);
    }
    const result = await request<{ asset: LibraryAsset }>(root + '/assets/' + encodeURIComponent(id) + '/finalize', 'POST');
    return result.asset;
  },
};