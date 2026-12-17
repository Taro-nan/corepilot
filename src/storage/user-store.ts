import type { DatabaseSync } from 'node:sqlite';
import type { UserSummary } from '../contracts/auth.js';

export interface UserRecord extends UserSummary {
  password_hash: string;
}

const summaryFields = 'id, email, role, status, login_at, update_time';
const recordFields = `${summaryFields}, password_hash`;

export class UserStore {
  constructor(private readonly db: DatabaseSync, readonly transaction: <T>(write: () => T) => T) {}

  init(): void {
    this.db.exec(`CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL DEFAULT 'USER' CHECK (role IN ('ADMIN','USER')),
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','DISABLED')),
      password_hash TEXT NOT NULL,
      login_at TEXT,
      update_time TEXT NOT NULL
    )`);
  }

  byId(id: string): UserRecord | undefined {
    return this.db.prepare(`SELECT ${recordFields} FROM users WHERE id = ?`).get(id) as UserRecord | undefined;
  }

  byEmail(email: string): UserRecord | undefined {
    return this.db.prepare(`SELECT ${recordFields} FROM users WHERE email = ?`).get(email) as UserRecord | undefined;
  }

  list(): UserSummary[] {
    return this.db.prepare(`SELECT ${summaryFields} FROM users ORDER BY (email = 'root') DESC, email`).all() as unknown as UserSummary[];
  }

  insert(user: UserRecord): boolean {
    return this.db.prepare(`INSERT INTO users (${recordFields}) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(email) DO NOTHING`)
      .run(user.id, user.email, user.role, user.status, user.login_at, user.update_time, user.password_hash).changes === 1;
  }

  update(user: UserRecord): void {
    this.db.prepare('UPDATE users SET role = ?, status = ?, login_at = ?, update_time = ?, password_hash = ? WHERE id = ?')
      .run(user.role, user.status, user.login_at, user.update_time, user.password_hash, user.id);
  }
}
