import type { DatabaseSync } from 'node:sqlite';

export interface SourceRecord {
  source_id: string;
  name: string;
  repository_root: string;
  created_at: string;
  /** 上传到的执行机器；旧记录为空。 */
  machine_id: string | null;
  /** 管理员软移除时间；为空表示正常可用。 */
  removed_at: string | null;
}

/** project_sources：源码仓库（全局共用，不按项目隔离）。 */
export class ProjectSourceStore {
  constructor(private readonly db: DatabaseSync) {}

  init(): void {
    this.db.exec(`CREATE TABLE IF NOT EXISTS project_sources (
      source_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      repository_root TEXT NOT NULL,
      created_at TEXT NOT NULL,
      machine_id TEXT,
      removed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS project_sources_created ON project_sources (created_at DESC);`);
    const columns = this.db.prepare('PRAGMA table_info(project_sources)').all() as unknown as Array<{ name: string }>;
    if (!columns.some(column => column.name === 'machine_id')) this.db.exec('ALTER TABLE project_sources ADD COLUMN machine_id TEXT');
    if (!columns.some(column => column.name === 'removed_at')) this.db.exec('ALTER TABLE project_sources ADD COLUMN removed_at TEXT');
  }

  /** 默认只返回未移除的仓库；管理员回收站需要显式传入 includeRemoved。 */
  list(includeRemoved = false): SourceRecord[] {
    const query = includeRemoved
      ? 'SELECT * FROM project_sources ORDER BY created_at DESC'
      : 'SELECT * FROM project_sources WHERE removed_at IS NULL ORDER BY created_at DESC';
    return this.db.prepare(query).all() as unknown as SourceRecord[];
  }

  byId(sourceId: string): SourceRecord | undefined {
    return this.db.prepare('SELECT * FROM project_sources WHERE source_id = ?').get(sourceId) as SourceRecord | undefined;
  }

  byRoot(repositoryRoot: string): SourceRecord | undefined {
    return this.db.prepare('SELECT * FROM project_sources WHERE repository_root = ?').get(repositoryRoot) as SourceRecord | undefined;
  }

  insert(record: SourceRecord): void {
    this.db.prepare('INSERT INTO project_sources (source_id, name, repository_root, created_at, machine_id, removed_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(record.source_id, record.name, record.repository_root, record.created_at, record.machine_id, record.removed_at);
  }

  /** 软移除：只记录时间，不删除目录，也不删除行。 */
  setRemoved(sourceId: string, removedAt: string | null): boolean {
    return this.db.prepare('UPDATE project_sources SET removed_at = ? WHERE source_id = ?').run(removedAt, sourceId).changes > 0;
  }

  remove(sourceId: string): boolean {
    return this.db.prepare('DELETE FROM project_sources WHERE source_id = ?').run(sourceId).changes > 0;
  }
}