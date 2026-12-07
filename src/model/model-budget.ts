import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ApiError } from '../core/api-error.js';

/** Project-scoped usage ledger with opt-in admission limits. */
export class ModelBudget {
  private db: DatabaseSync;
  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, 'model-budget.sqlite'));
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS budget (project TEXT PRIMARY KEY, requests INTEGER, tokens INTEGER, start_rowid INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS receipt (id TEXT PRIMARY KEY, project TEXT NOT NULL, stage TEXT NOT NULL, state TEXT NOT NULL, total INTEGER, created TEXT NOT NULL);`);
    this.tx(() => {
      const columns = this.db.prepare('PRAGMA table_info(budget)').all() as Array<{ name: string }>;
      if (!columns.some(column => column.name === 'start_rowid')) this.db.exec('ALTER TABLE budget ADD COLUMN start_rowid INTEGER NOT NULL DEFAULT 0');
    });
  }
  close() { this.db.close(); }
  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  status(project: string) {
    const config = this.db.prepare('SELECT requests, tokens, start_rowid FROM budget WHERE project=?').get(project) as { requests: number | null; tokens: number | null; start_rowid: number } | undefined;
    const rows = this.db.prepare('SELECT rowid AS sequence, id, stage, state, total, created FROM receipt WHERE project=? ORDER BY rowid').all(project) as Array<{ sequence: number; id: string; stage: string; state: string; total: number | null; created: string }>;
    const counted = config ? rows.filter(row => row.sequence > config.start_rowid) : rows;
    return { enabled: !!config, request_limit: config?.requests ?? null, token_threshold: config?.tokens ?? null,
      request_count: counted.length, reported_tokens: counted.filter(row => row.state === 'COMPLETE').reduce((sum, row) => sum + (row.total ?? 0), 0),
      accounted_tokens: counted.reduce((sum, row) => sum + (row.total ?? 0), 0),
      unknown_count: counted.filter(row => row.total === null).length, receipts: counted, cost: null,
      lifetime_request_count: rows.length, lifetime_reported_tokens: rows.filter(row => row.state === 'COMPLETE').reduce((sum, row) => sum + (row.total ?? 0), 0) };
  }
  configure(project: string, requests: unknown, tokens: unknown) {
    const valid = (n: unknown) => n === null || (Number.isSafeInteger(n) && (n as number) >= 0);
    if (!valid(requests) || !valid(tokens)) throw new ApiError(400, 'INVALID_MODEL_BUDGET', '预算必须是非负整数或空值。');
    this.tx(() => {
      const latest = this.db.prepare('SELECT COALESCE(MAX(rowid), 0) AS value FROM receipt WHERE project=?').get(project) as { value: number };
      this.db.prepare('INSERT INTO budget(project,requests,tokens,start_rowid) VALUES(?,?,?,?) ON CONFLICT(project) DO UPDATE SET requests=excluded.requests,tokens=excluded.tokens')
        .run(project, requests as number | null, tokens as number | null, latest.value);
    });
    return this.status(project);
  }
  disable(project: string) {
    this.tx(() => {
      this.db.prepare('DELETE FROM budget WHERE project=?').run(project);
    });
    return this.status(project);
  }
  admit(project: string, stage: string): string {
    return this.tx(() => {
      const status = this.status(project);
      if (status.enabled && status.receipts.some(r => r.state === 'ACTIVE' || r.state === 'UNKNOWN')) throw new Error('模型预算已暂停：有请求仍在运行或用量未知。请核对供应商后在预算面板处理。');
      if (status.request_limit !== null && status.request_count >= status.request_limit) throw new Error('模型请求次数预算已达到，请调整预算后重试。');
      if (status.token_threshold !== null && status.accounted_tokens >= status.token_threshold) throw new Error('计入阈值的 Token 达到停止阈值，请调整预算后重试。');
      const id = randomUUID();
      this.db.prepare('INSERT INTO receipt VALUES(?,?,?,?,?,?)').run(id, project, stage, 'ACTIVE', null, new Date().toISOString());
      return id;
    });
  }
  finish(id: string, total: number | null) {
    this.db.prepare("UPDATE receipt SET state=?,total=? WHERE id=? AND state='ACTIVE'").run(total === null ? 'UNKNOWN' : 'COMPLETE', total, id);
  }
  acknowledge(project: string, id: string, total: unknown) {
    if (total !== null && (!Number.isSafeInteger(total) || (total as number) < 0)) throw new ApiError(400, 'INVALID_MODEL_BUDGET', '用量必须是非负整数或空值。');
    this.tx(() => {
      const result = this.db.prepare("UPDATE receipt SET state='ACKNOWLEDGED',total=? WHERE project=? AND id=? AND state IN ('ACTIVE','UNKNOWN')").run(total as number | null, project, id);
      if (!result.changes) throw new ApiError(409, 'BUDGET_RECEIPT_CHANGED', '记录状态已改变，请刷新后重试。');
    });
    return this.status(project);
  }
}

/** Inspect the response without buffering model output; missing/interrupted usage stays unknown. */
export function budgetedFetch(dataDir: string, project: string, stage: string, fetcher: typeof fetch): typeof fetch {
  return async (input, init) => {
    const ledger = new ModelBudget(dataDir);
    let id: string;
    try { id = ledger.admit(project, stage); } finally { ledger.close(); }
    const finish = (total: number | null) => { const db = new ModelBudget(dataDir); try { db.finish(id, total); } finally { db.close(); } };
    let response: Response;
    try { response = await fetcher(input, init); } catch (error) { finish(null); throw error; }
    if (!response.body) { finish(null); return response; }
    const decoder = new TextDecoder(); let buffer = ''; let total: number | null = null;
    const parse = (text: string) => {
      try {
        const value = JSON.parse(text); const n = value?.usage?.total_tokens;
        if (Number.isSafeInteger(n) && n >= 0) total = n;
      } catch { /* unrelated stream event */ }
    };
    const sse = response.headers.get('content-type')?.includes('text/event-stream');
    const reader = response.body.getReader();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const item = await reader.read();
          if (item.done) {
            buffer += decoder.decode();
            if (sse) { if (buffer.startsWith('data:')) parse(buffer.slice(5)); } else parse(buffer);
            finish(total); controller.close(); return;
          }
          controller.enqueue(item.value); buffer += decoder.decode(item.value, { stream: true });
          if (sse) { let end: number; while ((end = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, end); if (line.startsWith('data:')) parse(line.slice(5)); buffer = buffer.slice(end + 1); } }
          if (buffer.length > 2 * 1024 * 1024) buffer = '';
        } catch (error) { finish(null); controller.error(error); }
      },
      async cancel(reason) { try { await reader.cancel(reason); } finally { finish(null); } },
    });
    return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}
