import type { DatabaseSync } from 'node:sqlite';

export interface ModelCredentialRecord {
  id: string;
  user_id: string;
  endpoint: string;
  model_id: string;
  api_key: string;
  updated_at: string;
}

/** 每个用户自己配置的模型凭据；key 明文存储，按用户隔离。 */
export class ModelCredentialStore {
  constructor(private readonly db: DatabaseSync) {}

  init(): void {
    this.db.exec(`CREATE TABLE IF NOT EXISTS model_credentials (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      model_id TEXT NOT NULL,
      api_key TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS model_credentials_user ON model_credentials (user_id, updated_at DESC);`);
  }

  list(userId: string): ModelCredentialRecord[] {
    return this.db.prepare('SELECT * FROM model_credentials WHERE user_id = ? ORDER BY updated_at DESC')
      .all(userId) as unknown as ModelCredentialRecord[];
  }

  byId(userId: string, id: string): ModelCredentialRecord | undefined {
    return this.db.prepare('SELECT * FROM model_credentials WHERE user_id = ? AND id = ?')
      .get(userId, id) as ModelCredentialRecord | undefined;
  }

  find(userId: string, endpoint: string, modelId: string): ModelCredentialRecord | undefined {
    return this.db.prepare('SELECT * FROM model_credentials WHERE user_id = ? AND endpoint = ? AND model_id = ? ORDER BY updated_at DESC')
      .get(userId, endpoint, modelId) as ModelCredentialRecord | undefined;
  }

  insert(record: ModelCredentialRecord): void {
    this.db.prepare('INSERT INTO model_credentials (id, user_id, endpoint, model_id, api_key, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(record.id, record.user_id, record.endpoint, record.model_id, record.api_key, record.updated_at);
  }

  update(record: ModelCredentialRecord): void {
    this.db.prepare('UPDATE model_credentials SET endpoint = ?, model_id = ?, api_key = ?, updated_at = ? WHERE id = ? AND user_id = ?')
      .run(record.endpoint, record.model_id, record.api_key, record.updated_at, record.id, record.user_id);
  }

  remove(userId: string, id: string): boolean {
    return this.db.prepare('DELETE FROM model_credentials WHERE id = ? AND user_id = ?').run(id, userId).changes > 0;
  }
}