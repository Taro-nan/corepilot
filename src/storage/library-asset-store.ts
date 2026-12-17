import type { DatabaseSync } from 'node:sqlite';

export interface AssetRecord {
  asset_id: string;
  name: string;
  version: string;
  category: string | null;
  sha256: string | null;
  architecture: string | null;
  needed_json: string;
  created_at: string;
  machine_id: string | null;
  repository_root: string | null;
  file_count: number | null;
  bytes: number | null;
}

/** library_assets：二进制库包（全局共用）。文件本体在磁盘，库里只有元数据。 */
export class LibraryAssetStore {
  constructor(private readonly db: DatabaseSync) {}

  init(): void {
    this.db.exec(`CREATE TABLE IF NOT EXISTS library_assets (
      asset_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      version TEXT NOT NULL,
      category TEXT,
      sha256 TEXT,
      architecture TEXT,
      needed_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      machine_id TEXT,
      repository_root TEXT,
      file_count INTEGER,
      bytes INTEGER
    );
    CREATE INDEX IF NOT EXISTS library_assets_created ON library_assets (created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS library_assets_digest ON library_assets (sha256) WHERE sha256 IS NOT NULL;`);
    const columns = this.db.prepare('PRAGMA table_info(library_assets)').all() as unknown as Array<{ name: string }>;
    if (!columns.some(column => column.name === 'machine_id')) this.db.exec('ALTER TABLE library_assets ADD COLUMN machine_id TEXT');
    if (!columns.some(column => column.name === 'repository_root')) this.db.exec('ALTER TABLE library_assets ADD COLUMN repository_root TEXT');
    if (!columns.some(column => column.name === 'file_count')) this.db.exec('ALTER TABLE library_assets ADD COLUMN file_count INTEGER');
    if (!columns.some(column => column.name === 'bytes')) this.db.exec('ALTER TABLE library_assets ADD COLUMN bytes INTEGER');
  }

  list(architecture?: string): AssetRecord[] {
    return (architecture
      ? this.db.prepare('SELECT * FROM library_assets WHERE architecture = ? ORDER BY created_at DESC').all(architecture)
      : this.db.prepare('SELECT * FROM library_assets ORDER BY created_at DESC').all()) as unknown as AssetRecord[];
  }

  byId(assetId: string): AssetRecord | undefined {
    return this.db.prepare('SELECT * FROM library_assets WHERE asset_id = ?').get(assetId) as AssetRecord | undefined;
  }

  byDigest(sha256: string): AssetRecord | undefined {
    return this.db.prepare('SELECT * FROM library_assets WHERE sha256 = ?').get(sha256) as AssetRecord | undefined;
  }

  insert(record: AssetRecord): void {
    this.db.prepare('INSERT INTO library_assets (asset_id, name, version, category, sha256, architecture, needed_json, created_at, machine_id, repository_root, file_count, bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(record.asset_id, record.name, record.version, record.category, record.sha256, record.architecture, record.needed_json, record.created_at, record.machine_id, record.repository_root, record.file_count, record.bytes);
  }

  finalize(record: AssetRecord): void {
    this.db.prepare('UPDATE library_assets SET sha256 = ?, architecture = ?, needed_json = ?, file_count = ?, bytes = ? WHERE asset_id = ?')
      .run(record.sha256, record.architecture, record.needed_json, record.file_count, record.bytes, record.asset_id);
  }

  remove(assetId: string): boolean {
    return this.db.prepare('DELETE FROM library_assets WHERE asset_id = ?').run(assetId).changes > 0;
  }
}