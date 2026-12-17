import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

/**
 * Windows refuses a rename while another process (Defender, the search
 * indexer, an editor) still holds the target or the staging file open without
 * delete sharing. Treat these as a short-lived name conflict, not a failure.
 */
const NAME_CONFLICT_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
/** One publish attempt plus up to four synchronous backoff retries. */
const RENAME_ATTEMPTS = 5;
const RENAME_BACKOFF_MS = [20, 50, 100, 200];

/** Blocking sleep: receipt writers are synchronous by contract, so a retry cannot await. */
function waitForName(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

/**
 * Replace `filename` with the complete `text`.
 *
 * The staging name carries a fresh UUID, so two writers in the same process
 * never share a temporary file and never rename another writer's bytes into
 * place. A rename blocked by a transient sharing violation is retried with a
 * synchronous backoff; when every attempt fails this removes only its own
 * staging file and rethrows the original error, leaving the previous complete
 * file untouched.
 */
export function writeFileAtomic(filename: string, text: string, mode = 0o600): void {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, text, { encoding: 'utf8', mode });
    for (let attempt = 1; ; attempt++) {
      try { fs.renameSync(temporary, filename); return; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? '';
        if (attempt >= RENAME_ATTEMPTS || !NAME_CONFLICT_CODES.has(code)) throw error;
        waitForName(RENAME_BACKOFF_MS[attempt - 1]);
      }
    }
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch { /* keep the original failure */ }
    throw error;
  }
}
