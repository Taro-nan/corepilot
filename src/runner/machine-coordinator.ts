import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export interface MachineClaim { store_id: string; experiment_id: string; acquired_at: string }

/** Cooperative whole-machine lane shared by explicitly configured local Runners. */
export class MachineCoordinator {
  private readonly db: DatabaseSync;
  constructor(filename: string) {
    const absolute = path.resolve(filename);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    this.db = new DatabaseSync(absolute);
    // Do not change journal mode while another Runner may be opening the same
    // database. Concurrent PRAGMA journal_mode=WAL can fail with SQLITE_BUSY
    // even when busy_timeout is configured; existing WAL databases keep WAL.
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS machine_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS machine_release_receipts (receipt_id TEXT PRIMARY KEY, store_id TEXT NOT NULL,
        experiment_id TEXT NOT NULL, acquired_at TEXT NOT NULL, reviewer TEXT NOT NULL, reason TEXT NOT NULL, confirmed_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS machine_lane (lane INTEGER PRIMARY KEY CHECK(lane=1), store_id TEXT NOT NULL,
        experiment_id TEXT NOT NULL, acquired_at TEXT NOT NULL);`);
    this.db.prepare("INSERT OR IGNORE INTO machine_metadata(key,value) VALUES('identity',?)").run(randomUUID());
  }
  identity(): string {
    const value = (this.db.prepare("SELECT value FROM machine_metadata WHERE key='identity'").get() as { value: string } | undefined)?.value;
    if (!value || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) throw new Error('invalid machine coordinator identity');
    return value;
  }
  owner(): MachineClaim | null {
    return (this.db.prepare('SELECT store_id, experiment_id, acquired_at FROM machine_lane WHERE lane=1').get() as unknown as MachineClaim | undefined) ?? null;
  }
  acquire(claim: MachineClaim): boolean {
    const result = this.db.prepare('INSERT OR IGNORE INTO machine_lane(lane,store_id,experiment_id,acquired_at) VALUES(1,?,?,?)')
      .run(claim.store_id, claim.experiment_id, claim.acquired_at);
    return Number(result.changes) === 1;
  }
  release(storeId: string, experimentId: string): void {
    const result = this.db.prepare('DELETE FROM machine_lane WHERE lane=1 AND store_id=? AND experiment_id=?').run(storeId, experimentId);
    if (Number(result.changes) !== 1) throw new Error('machine lane owner changed or is unavailable');
  }
  confirmStopped(storeId: string, experimentId: string, reviewer: string, reason: string, confirmedAt: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const owner = this.owner();
      if (!owner || owner.store_id !== storeId || owner.experiment_id !== experimentId) throw new Error('machine lane owner changed or is unavailable');
      this.db.prepare('INSERT INTO machine_release_receipts(receipt_id,store_id,experiment_id,acquired_at,reviewer,reason,confirmed_at) VALUES(?,?,?,?,?,?,?)')
        .run(randomUUID(), storeId, experimentId, owner.acquired_at, reviewer, reason, confirmedAt);
      this.release(storeId, experimentId);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  close(): void { this.db.close(); }
}
