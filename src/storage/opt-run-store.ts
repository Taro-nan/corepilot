import type { DatabaseSync } from 'node:sqlite';
import type { StoredOptRun } from '../optrun/contract.js';

export class OptRunStore {
  constructor(private readonly db: DatabaseSync, readonly transaction: <T>(write: () => T) => T) {}

  init(): void {
    this.db.exec(`CREATE TABLE IF NOT EXISTS opt_runs (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, machine TEXT NOT NULL,
      model_name TEXT NOT NULL, model_base_url TEXT NOT NULL, thinking TEXT NOT NULL,
      numa_mode TEXT NOT NULL CHECK (numa_mode IN ('AUTO','MANUAL')), numa_node INTEGER,
      list_mode TEXT NOT NULL CHECK (list_mode IN ('FRESH','REMAIN')),
      prompt_path TEXT NOT NULL, remain_prompt_path TEXT NOT NULL,
      function_count INTEGER NOT NULL DEFAULT 0, done_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('RUNNING','INTERRUPTED','SUCCEEDED','FAILED','UNKNOWN')),
      remote_pid INTEGER, exit_code INTEGER, error TEXT,
      request_id TEXT NOT NULL, created_at TEXT NOT NULL, update_time TEXT NOT NULL,
      attempt TEXT NOT NULL, machine_revision INTEGER NOT NULL, model_id TEXT NOT NULL,
      prompt_json TEXT NOT NULL, prompt_sha256 TEXT, attempt_count INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS opt_runs_request ON opt_runs (request_id);
    CREATE INDEX IF NOT EXISTS opt_runs_status ON opt_runs (status, update_time DESC);`);
    const columns = this.db.prepare(`PRAGMA table_info(opt_runs)`).all() as unknown as Array<{ name: string }>;
    if (!columns.some(column => column.name === 'credential_id')) this.db.exec(`ALTER TABLE opt_runs ADD COLUMN credential_id TEXT NOT NULL DEFAULT ''`);
    if (!columns.some(column => column.name === 'user_id')) this.db.exec(`ALTER TABLE opt_runs ADD COLUMN user_id TEXT NOT NULL DEFAULT ''`);
    if (!columns.some(column => column.name === 'source_id')) this.db.exec(`ALTER TABLE opt_runs ADD COLUMN source_id TEXT NOT NULL DEFAULT ''`);
    if (!columns.some(column => column.name === 'source_branch')) this.db.exec(`ALTER TABLE opt_runs ADD COLUMN source_branch TEXT NOT NULL DEFAULT ''`);
  }

  byId(id: string): StoredOptRun | undefined {
    return this.db.prepare('SELECT * FROM opt_runs WHERE id = ?').get(id) as StoredOptRun | undefined;
  }

  byRequest(id: string): StoredOptRun | undefined {
    return this.db.prepare('SELECT * FROM opt_runs WHERE request_id = ?').get(id) as StoredOptRun | undefined;
  }

  list(project?: string): StoredOptRun[] {
    const base = 'SELECT * FROM opt_runs';
    const order = ' ORDER BY update_time DESC, id LIMIT 200';
    return (project ? this.db.prepare(base + ' WHERE project_id = ?' + order).all(project) : this.db.prepare(base + order).all()) as unknown as StoredOptRun[];
  }

  running(): StoredOptRun[] {
    return this.db.prepare("SELECT * FROM opt_runs WHERE status = 'RUNNING'").all() as unknown as StoredOptRun[];
  }

  /** 后台需要持续监控的运行：运行中，以及待核对后仍可自动恢复的运行。 */
  monitored(limit = 50): StoredOptRun[] {
    return this.db.prepare("SELECT * FROM opt_runs WHERE status IN ('RUNNING', 'UNKNOWN') ORDER BY update_time DESC, id LIMIT ?")
      .all(limit) as unknown as StoredOptRun[];
  }

  insert(run: StoredOptRun): void {
    const fields = Object.keys(run);
    this.db.prepare(`INSERT INTO opt_runs (${fields.join(', ')}) VALUES (${fields.map(field => ':' + field).join(', ')})`).run(run as never);
  }

  update(now: StoredOptRun, next: StoredOptRun): boolean {
    const { id, request_id, created_at, ...changes } = next;
    const assignments = Object.keys(changes).map(field => field + ' = :' + field);
    return this.db.prepare(`UPDATE opt_runs SET ${assignments.join(', ')}
      WHERE id = :id AND attempt = :originalAttempt AND status = :originalStatus`).run({
      ...changes, id, originalAttempt: now.attempt, originalStatus: now.status,
    }).changes === 1;
  }

  markRunningUnknown(): void {
    this.db.prepare("UPDATE opt_runs SET status = 'UNKNOWN', error = ?, update_time = ? WHERE status = 'RUNNING'")
      .run('Control 已重启。请核对服务器上的原运行。', new Date().toISOString());
  }
}
