import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

/** Read a bounded excerpt from an immutable Git blob without buffering the whole blob. */
export async function readGitSourceLines(repository: string, object: string, startLine: number,
  options: { lineCount?: number; maxChars?: number; signal?: AbortSignal } = {}): Promise<{ lines: string[]; truncated: boolean }> {
  const lineCount = options.lineCount ?? 100, maxChars = options.maxChars ?? 8000;
  if (!Number.isSafeInteger(startLine) || startLine < 1 || lineCount < 1 || maxChars < 1) throw new Error('Invalid source excerpt range.');
  options.signal?.throwIfAborted();
  return await new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', repository, 'cat-file', 'blob', object], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const decoder = new StringDecoder('utf8'), lines: string[] = [];
    let line = 1, current = '', chars = 0, stopped = false, truncated = false, failure: Error | undefined, stderr = '';
    const stop = () => { if (!stopped) { stopped = true; child.kill(); } };
    const abort = () => { failure = new Error('Source read cancelled.'); stop(); };
    options.signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => { failure = new Error('Source read timed out.'); stop(); }, 30000);
    const consume = (data: string) => {
      let from = 0;
      while (!stopped && from < data.length) {
        const end = data.indexOf('\n', from), part = data.slice(from, end < 0 ? data.length : end);
        if (line >= startLine) {
          const available = maxChars - chars;
          current += part.slice(0, available); chars += Math.min(part.length, available);
          if (part.length > available) { truncated = true; lines.push(current); current = ''; stop(); break; }
        }
        if (end < 0) break;
        if (line >= startLine) {
          lines.push(current.endsWith('\r') ? current.slice(0, -1) : current); current = '';
          if (lines.length >= lineCount || chars >= maxChars) { truncated = true; stop(); break; }
        }
        line++; from = end + 1;
      }
    };
    child.stdout.on('data', (chunk: Buffer) => consume(decoder.write(chunk)));
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(0, 8000); });
    child.on('error', error => { failure = error; });
    child.on('close', code => {
      clearTimeout(timer); options.signal?.removeEventListener('abort', abort);
      if (failure) { reject(failure); return; }
      if (!stopped && code !== 0) { reject(new Error(`Cannot read selected source: ${stderr.trim() || `git exited ${code}`}`)); return; }
      if (!stopped) {
        consume(decoder.end());
        if (current) lines.push(current.endsWith('\r') ? current.slice(0, -1) : current);
      }
      resolve({ lines, truncated });
    });
  });
}
