import { zipSync } from 'fflate';

type Incoming = { type: 'zip'; files: Array<{ path: string; file: File }> };
type Reply =
  | { type: 'progress'; done: number; total: number; bytesDone: number }
  | { type: 'compressing' }
  | { type: 'done'; buffer: ArrayBuffer }
  | { type: 'error'; message: string };

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<Incoming>) => void) | null;
  postMessage(message: Reply, transfer?: Transferable[]): void;
};

scope.onmessage = async (event) => {
  const message = event.data;
  if (message.type !== 'zip') return;
  try {
    const entries: Record<string, Uint8Array> = {};
    let bytesDone = 0;
    let lastPosted = 0;
    for (let index = 0; index < message.files.length; index += 1) {
      const item = message.files[index];
      const bytes = new Uint8Array(await item.file.arrayBuffer());
      if (item.path) entries[item.path] = bytes;
      bytesDone += bytes.byteLength;
      const now = Date.now();
      if (now - lastPosted >= 80 || index === message.files.length - 1) {
        scope.postMessage({ type: 'progress', done: index + 1, total: message.files.length, bytesDone });
        lastPosted = now;
      }
    }
    scope.postMessage({ type: 'compressing' });
    const zipped = zipSync(entries, { level: 6 });
    const bytes = new Uint8Array(zipped.byteLength);
    bytes.set(zipped);
    scope.postMessage({ type: 'done', buffer: bytes.buffer }, [bytes.buffer]);
  } catch (error) {
    scope.postMessage({ type: 'error', message: error instanceof Error ? error.message : '源码压缩失败。' });
  }
};
