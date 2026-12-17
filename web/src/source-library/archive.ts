import type { AssetArchiveFormat } from '../../../src/contracts/source-library';

/** 文件夹压缩前的大小上限，避免浏览器一次读入过大内容。 */
export const ARCHIVE_FOLDER_LIMIT = 1024 * 1024 * 1024;

/** 浏览器目录选择的 webkitRelativePath 会带上所选文件夹名，ZIP 内要去掉这一层。 */
export function sourceRelativePath(file: File): string {
  const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
  const parts = relative.split('/').filter(Boolean);
  return parts.length > 1 ? parts.slice(1).join('/') : parts[0] ?? file.name;
}

export function sourceFolderName(files: File[]): string {
  const first = files[0] as (File & { webkitRelativePath?: string }) | undefined;
  const parts = (first?.webkitRelativePath || '').split('/').filter(Boolean);
  return parts[0] ?? '';
}

export function sourceHasGit(files: File[]): boolean {
  return files.some(file => {
    const path = sourceRelativePath(file);
    return path === '.git' || path.startsWith('.git/');
  });
}

export function sourceFolderBytes(files: File[]): number {
  return files.reduce((total, file) => total + file.size, 0);
}

export interface ArchiveEntry { path: string; file: File }

export type ArchiveProgress =
  | { phase: 'reading'; done: number; total: number; bytesDone: number; bytesTotal: number }
  | { phase: 'compressing'; done: number; total: number; bytesDone: number; bytesTotal: number };

/** 兼容旧名称；源码上传和库包上传共用同一进度结构。 */
export type SourceArchiveProgress = ArchiveProgress;

/** 在 Web Worker 里把一组文件路径打成 zip，避免大文件夹压缩时阻塞页面。 */
export function buildZipArchive(entries: ArchiveEntry[], options: {
  onProgress?: (progress: ArchiveProgress) => void;
  signal?: AbortSignal;
} = {}): Promise<Blob> {
  if (!entries.length) return Promise.reject(new Error('请先选择文件夹。'));
  const bytesTotal = entries.reduce((total, entry) => total + entry.file.size, 0);
  if (bytesTotal > ARCHIVE_FOLDER_LIMIT) return Promise.reject(new Error('文件夹超过 1 GB，请先清理不需要的文件。'));
  if (options.signal?.aborted) return Promise.reject(new DOMException('已取消上传。', 'AbortError'));

  const worker = new Worker(new URL('./zip-worker.ts', import.meta.url), { type: 'module' });
  const total = entries.length;
  return new Promise<Blob>((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      worker.terminate();
      options.signal?.removeEventListener('abort', abort);
      settle();
    };
    const abort = () => finish(() => reject(new DOMException('已取消上传。', 'AbortError')));
    worker.onmessage = (event: MessageEvent<{ type: string; done?: number; total?: number; bytesDone?: number; buffer?: ArrayBuffer; message?: string }>) => {
      const message = event.data;
      if (message.type === 'progress') {
        options.onProgress?.({ phase: 'reading', done: message.done ?? 0, total: message.total ?? total,
          bytesDone: message.bytesDone ?? 0, bytesTotal });
      } else if (message.type === 'compressing') {
        options.onProgress?.({ phase: 'compressing', done: total, total, bytesDone: bytesTotal, bytesTotal });
      } else if (message.type === 'done' && message.buffer) {
        finish(() => resolve(new Blob([message.buffer!], { type: 'application/zip' })));
      } else if (message.type === 'error') {
        finish(() => reject(new Error(message.message || '压缩失败。')));
      }
    };
    worker.onerror = (event) => finish(() => reject(new Error(event.message || '压缩失败。')));
    options.signal?.addEventListener('abort', abort, { once: true });
    worker.postMessage({ type: 'zip', files: entries });
  });
}

/** 在 Web Worker 里把用户选中的文件夹打成 zip，避免大仓库压缩时阻塞页面。 */
export function buildSourceArchive(files: File[], options: {
  onProgress?: (progress: ArchiveProgress) => void;
  signal?: AbortSignal;
} = {}): Promise<Blob> {
  if (!files.length) return Promise.reject(new Error('请先选择本地 Git 文件夹。'));
  return buildZipArchive(files.map(file => ({ path: sourceRelativePath(file), file })), options);
}

export type AssetArchiveKind = AssetArchiveFormat;

/** 从压缩包文件名判断格式；.tgz 等价于 tar.gz。 */
export function archiveFormat(fileName: string): AssetArchiveKind | null {
  if (/\.zip$/i.test(fileName)) return 'zip';
  if (/\.tar\.gz$/i.test(fileName) || /\.tgz$/i.test(fileName)) return 'tar.gz';
  if (/\.tar$/i.test(fileName)) return 'tar';
  return null;
}

export function stripArchiveSuffix(fileName: string): string {
  return fileName.replace(/\.tar\.gz$/i, '').replace(/\.(?:zip|tar|tgz)$/i, '');
}

/**
 * 从文件夹名或压缩包文件名解析库包名称和版本。
 * 例：HMPPI-2.5.2 -> 名称 HMPPI，版本 2.5.2。
 */
export function parsePackageName(raw: string, fromArchive: boolean): { name: string; version: string } {
  const base = (fromArchive ? stripArchiveSuffix(raw) : raw).trim();
  const match = /^(.*?)[-_]v?(\d+(?:\.\d+)+)$/i.exec(base);
  if (match && match[1].trim() && match[2]) return { name: match[1].trim(), version: match[2] };
  return { name: base, version: '' };
}

/** 目录规则：统一小写，只允许英文、数字、连字符；版本号额外允许点。 */
export function packageNameValid(value: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(value.trim());
}

export function packageVersionValid(value: string): boolean {
  const trimmed = value.trim();
  return /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(trimmed) && !trimmed.includes('..');
}
