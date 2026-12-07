import { createHash } from 'node:crypto';
import type { PinnedLibraryFile } from '../contracts/runner-rpc.js';

/** Identity is based only on an explicit pinned manifest, never an arbitrary source tree. */
export function pinnedLibraryFiles(value: unknown): { files: PinnedLibraryFile[]; identity: string } {
  if (!Array.isArray(value) || !value.length || value.length > 256) throw new Error('无效的固定库文件清单。');
  let total = 0;
  const files = value.map((item: unknown) => {
    if (!item || typeof item !== 'object') throw new Error('无效的固定库文件清单。');
    const file = item as PinnedLibraryFile;
    if (typeof file.path !== 'string' || file.path.length > 4096 || !/^[A-Za-z0-9_./+-]+$/.test(file.path) ||
        file.path.startsWith('/') || file.path.split('/').some(part => !part || part === '.' || part === '..' || part === '.git') ||
        typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256) ||
        !Number.isSafeInteger(file.bytes) || file.bytes < 0 || file.bytes > 512 * 1024 * 1024) throw new Error('无效的固定库文件清单。');
    total += file.bytes;
    return { path: file.path, sha256: file.sha256, bytes: file.bytes };
  }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  if (total > 1024 * 1024 * 1024 || files.some((file, i) => i > 0 && (file.path === files[i - 1].path || file.path.startsWith(files[i - 1].path + '/')))) {
    throw new Error('无效的固定库文件清单。');
  }
  const identity = createHash('sha256').update('corepilot-pinned-library-tree-v1\0').update(JSON.stringify(files)).digest('hex');
  return { files, identity };
}
