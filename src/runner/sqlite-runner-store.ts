import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import type { CommandExecution, ExperimentStatus, Measurement } from '../contracts/optimization-domain.js';
import type { ExecutionStateRecord, RunnerStore } from './runner-store.js';

interface JsonRow { record_json: string }

function readPidNamespace(): string | null {
  try { return fs.readlinkSync('/proc/self/ns/pid'); } catch { return null; }
}

/** Minimal runner-local SQLite store. It persists shared Domain records verbatim. */
export class SqliteRunnerStore implements RunnerStore {
  private readonly db: DatabaseSync;
  private closed = false;
  private executorOwner: string | null = null;

  constructor(dbPath: string) {
    const absolute = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    this.db = new DatabaseSync(absolute);
  }

  init(): void {
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS runner_metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runner_owner_recoveries (
        receipt_id TEXT PRIMARY KEY,
        prior_owner_sha256 TEXT NOT NULL,
        prior_owner_json TEXT NOT NULL,
        reviewer TEXT NOT NULL,
        reason TEXT NOT NULL,
        confirmed_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runner_executions (
        experiment_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        current_step TEXT,
        cancel_requested INTEGER NOT NULL,
        record_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS runner_executions_status
        ON runner_executions(status, created_at);
      CREATE TABLE IF NOT EXISTS runner_command_executions (
        command_execution_id TEXT PRIMARY KEY,
        experiment_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        record_json TEXT NOT NULL,
        FOREIGN KEY(experiment_id) REFERENCES runner_executions(experiment_id),
        UNIQUE(experiment_id, sequence)
      );
      CREATE INDEX IF NOT EXISTS runner_commands_experiment_sequence
        ON runner_command_executions(experiment_id, sequence);
      CREATE TABLE IF NOT EXISTS runner_measurements (
        measurement_id TEXT PRIMARY KEY,
        experiment_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        role TEXT,
        sample_index INTEGER,
        recorded_at TEXT NOT NULL,
        record_json TEXT NOT NULL,
        FOREIGN KEY(experiment_id) REFERENCES runner_executions(experiment_id)
      );
      CREATE INDEX IF NOT EXISTS runner_measurements_experiment
        ON runner_measurements(experiment_id, kind, subject_id, role, sample_index);
      INSERT OR IGNORE INTO runner_metadata(key, value)
        SELECT 'queue_sequence', CAST(COALESCE(MAX(json_extract(record_json, '$.queue.sequence')), 0) AS TEXT) FROM runner_executions;
    `);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  acquireExecutorOwnership(): void {
    if (this.executorOwner) throw new Error('Runner store ownership has already been acquired');
    const namespace = process.platform === 'linux' ? readPidNamespace() : null;
    const owner = JSON.stringify({ version: 1, token: randomUUID(), pid: process.pid, hostname: os.hostname(),
      platform: process.platform, pid_namespace: namespace });
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const previous = this.db.prepare("SELECT value FROM runner_metadata WHERE key = 'executor_owner'").get() as { value: string } | undefined;
      if (previous) {
        let value: unknown;
        try { value = JSON.parse(previous.value); } catch { throw new Error('Runner ownership record cannot be verified'); }
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Runner ownership record cannot be verified');
        const prior = value as Record<string, unknown>;
        if (prior.version !== 1 || typeof prior.token !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(prior.token) ||
            prior.hostname !== os.hostname() || prior.platform !== process.platform ||
            !Number.isSafeInteger(prior.pid) || (prior.pid as number) <= 0 ||
            process.platform === 'linux' && (!namespace || prior.pid_namespace !== namespace)) {
          throw new Error('Runner ownership belongs to an unverified host or process namespace');
        }
        let absent = false;
        try { process.kill(prior.pid as number, 0); } catch (error) { absent = (error as NodeJS.ErrnoException).code === 'ESRCH'; }
        if (!absent) throw new Error('Runner database already has an active Runner or an owner whose process cannot be verified');
      }
      this.db.prepare("INSERT INTO runner_metadata(key, value) VALUES ('executor_owner', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(owner);
      this.db.exec('COMMIT');
      this.executorOwner = owner;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  releaseExecutorOwnership(): void {
    if (!this.executorOwner) return;
    const result = this.db.prepare("DELETE FROM runner_metadata WHERE key = 'executor_owner' AND value = ?").run(this.executorOwner);
    if (Number(result.changes) !== 1) throw new Error('Runner ownership changed before release');
    this.executorOwner = null;
  }

  bindMachineCoordinatorIdentity(identity?: string): void {
    const previous = this.db.prepare("SELECT value FROM runner_metadata WHERE key='machine_coordinator_id'").get() as { value: string } | undefined;
    if (previous && previous.value !== identity) throw new Error('Runner is bound to a different machine coordinator; restore the original before recovery');
    if (!previous && identity) this.db.prepare("INSERT INTO runner_metadata(key,value) VALUES('machine_coordinator_id',?)").run(identity);
  }

  inspectExecutorOwnership(): { owner_sha256: string; owner: unknown } | null {
    const row = this.db.prepare("SELECT value FROM runner_metadata WHERE key = 'executor_owner'").get() as { value: string } | undefined;
    if (!row) return null;
    let owner: unknown = null;
    try { owner = JSON.parse(row.value) as unknown; } catch { /* preserve malformed data; fingerprint still identifies it */ }
    return { owner_sha256: createHash('sha256').update(row.value).digest('hex'), owner };
  }

  confirmExecutorOwnerStopped(input: { owner_sha256: string; confirmed_stopped: boolean; reviewer: string; reason: string }):
    { receipt_id: string; prior_owner_sha256: string; confirmed_at: string } {
    if (input.confirmed_stopped !== true || !/^[0-9a-f]{64}$/i.test(input.owner_sha256) ||
        typeof input.reviewer !== 'string' || !input.reviewer.trim() || input.reviewer.length > 160 ||
        typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 2000) {
      throw new Error('Confirm that the previous Runner and its processes stopped, and provide owner digest, reviewer and reason');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare("SELECT value FROM runner_metadata WHERE key = 'executor_owner'").get() as { value: string } | undefined;
      const digest = row && createHash('sha256').update(row.value).digest('hex');
      if (!row || digest !== input.owner_sha256.toLowerCase()) throw new Error('Runner owner changed or is absent; inspect it again');
      let prior: unknown = null;
      try { prior = JSON.parse(row.value) as unknown; } catch { /* explicit human confirmation handles an unparseable record */ }
      if (prior && typeof prior === 'object' && !Array.isArray(prior)) {
        const owner = prior as Record<string, unknown>;
        // A PID visible on the same host may be unrelated when namespaces
        // differ, but rejecting it is safer than clearing a live owner.
        const sameScope = owner.hostname === os.hostname() && owner.platform === process.platform;
        if (sameScope && Number.isSafeInteger(owner.pid) && (owner.pid as number) > 0) {
          let alive = false;
          try { process.kill(owner.pid as number, 0); alive = true; }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw new Error('Runner owner process state cannot be checked'); }
          if (alive) throw new Error('Runner owner process is still active; do not clear ownership');
        }
      }
      const receipt = { receipt_id: `runner-owner-recovery:${randomUUID()}`, prior_owner_sha256: digest, confirmed_at: new Date().toISOString() };
      this.db.prepare('INSERT INTO runner_owner_recoveries(receipt_id, prior_owner_sha256, prior_owner_json, reviewer, reason, confirmed_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(receipt.receipt_id, digest, row.value, input.reviewer.trim(), input.reason.trim(), receipt.confirmed_at);
      const deleted = this.db.prepare("DELETE FROM runner_metadata WHERE key = 'executor_owner' AND value = ?").run(row.value);
      if (Number(deleted.changes) !== 1) throw new Error('Runner owner changed during confirmation');
      this.db.exec('COMMIT');
      return receipt;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  resolveRunnerIdentity(preferredId?: string): string {
    const preferred = preferredId?.trim();
    this.db.prepare("INSERT OR IGNORE INTO runner_metadata (key, value) VALUES ('runner_id', ?)").run(preferred || `runner:${randomUUID()}`);
    const row = this.db.prepare("SELECT value FROM runner_metadata WHERE key = 'runner_id'").get() as { value: string };
    if (preferred && preferred !== row.value) throw new Error(`runner database belongs to '${row.value}', not '${preferred}'`);
    return row.value;
  }

  resolveStoreInstanceId(): string {
    // The winning INSERT is authoritative even when two processes upgrade an old database concurrently.
    this.db.prepare("INSERT OR IGNORE INTO runner_metadata (key, value) VALUES ('store_instance_id', ?)").run(randomUUID());
    const row = this.db.prepare("SELECT value FROM runner_metadata WHERE key = 'store_instance_id'").get() as { value: string };
    return row.value;
  }

  createExecution(record: ExecutionStateRecord): void {
    this.db.prepare(`
      INSERT INTO runner_executions
        (experiment_id, status, current_step, cancel_requested, record_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.experiment.experiment_id,
      record.experiment.status,
      record.current_step,
      record.cancel_requested ? 1 : 0,
      JSON.stringify(record),
      record.experiment.created_at,
      record.experiment.updated_at,
    );
  }

  allocateQueueSequence(): number {
    const row = this.db.prepare("UPDATE runner_metadata SET value = CAST(value AS INTEGER) + 1 WHERE key = 'queue_sequence' RETURNING value").get() as { value: string };
    return Number(row.value);
  }

  saveExecution(record: ExecutionStateRecord): void {
    const result = this.db.prepare(`
      UPDATE runner_executions
      SET status = ?, current_step = ?, cancel_requested = ?, record_json = ?, updated_at = ?
      WHERE experiment_id = ?
    `).run(
      record.experiment.status,
      record.current_step,
      record.cancel_requested ? 1 : 0,
      JSON.stringify(record),
      record.experiment.updated_at,
      record.experiment.experiment_id,
    );
    if (Number(result.changes) !== 1) throw new Error(`runner experiment '${record.experiment.experiment_id}' not found`);
  }

  getExecution(experimentId: string): ExecutionStateRecord | null {
    const row = this.db.prepare('SELECT record_json FROM runner_executions WHERE experiment_id = ?').get(experimentId) as JsonRow | undefined;
    return row ? JSON.parse(row.record_json) as ExecutionStateRecord : null;
  }

  listExecutions(statuses: readonly ExperimentStatus[] = []): ExecutionStateRecord[] {
    const rows = this.db.prepare(`SELECT record_json FROM runner_executions ${statuses.length ? `WHERE status IN (${statuses.map(() => '?').join(',')})` : ''} ORDER BY created_at, experiment_id`).all(...statuses) as unknown as JsonRow[];
    return rows.map((row) => JSON.parse(row.record_json) as ExecutionStateRecord);
  }

  recoverInterruptedExecutions(timestamp: string): number {
    // Upgrading a pre-queue Runner must also preserve already-UNKNOWN ownership.
    for (const record of this.listExecutions(['UNKNOWN'])) {
      if (record.queue) continue;
      record.queue = { policy: 'runner-exclusive-fifo-v1', sequence: 0, enqueued_at: record.experiment.created_at,
        acquired_at: record.experiment.started_at ?? record.experiment.created_at, released_at: null, wait_ms: null };
      this.saveExecution(record);
    }
    // Dispatch persists ownership while the execution is still PENDING, before
    // its asynchronous start writes RUNNING. A crash in that window leaves an
    // owner whose process state is not provable. Keep the lane reserved and
    // require the same explicit reconciliation as any interrupted execution.
    const interrupted = [...this.listExecutions(['RUNNING']),
      ...this.listExecutions(['PENDING']).filter(record => record.queue?.acquired_at && !record.queue.released_at)];
    for (const record of interrupted) {
      const wasPending = record.experiment.status === 'PENDING';
      record.queue ??= { policy: 'runner-exclusive-fifo-v1', sequence: 0, enqueued_at: record.experiment.created_at,
        acquired_at: record.experiment.started_at ?? record.experiment.created_at, released_at: null, wait_ms: null };
      record.experiment = {
        ...record.experiment,
        status: 'UNKNOWN',
        validity: 'UNKNOWN',
        failure_category: 'UNKNOWN',
        ended_at: null,
        updated_at: timestamp,
      };
      record.failure = {
        code: 'RUNNER_RESTART',
        message: wasPending
          ? 'runner restarted after the experiment acquired resources but before its start was recorded; prior process state cannot be confirmed'
          : 'runner restarted while the experiment was running; prior process state cannot be confirmed',
        step: null,
        command_execution_id: null,
      };
      this.saveExecution(record);
    }
    return interrupted.length;
  }

  appendCommandExecution(execution: CommandExecution): void {
    this.db.prepare(`
      INSERT INTO runner_command_executions
        (command_execution_id, experiment_id, sequence, record_json)
      VALUES (?, ?, ?, ?)
    `).run(execution.command_execution_id, execution.experiment_id, execution.sequence, JSON.stringify(execution));
  }

  listCommandExecutions(experimentId: string): CommandExecution[] {
    const rows = this.db.prepare(`
      SELECT record_json FROM runner_command_executions
      WHERE experiment_id = ? ORDER BY sequence
    `).all(experimentId) as unknown as JsonRow[];
    return rows.map((row) => JSON.parse(row.record_json) as CommandExecution);
  }

  appendMeasurement(measurement: Measurement): void {
    this.db.prepare(`
      INSERT INTO runner_measurements
        (measurement_id, experiment_id, kind, subject_id, role, sample_index, recorded_at, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      measurement.measurement_id,
      measurement.experiment_id,
      measurement.kind,
      measurement.subject_id,
      measurement.role,
      measurement.sample_index,
      measurement.recorded_at,
      JSON.stringify(measurement),
    );
  }

  listMeasurements(experimentId: string): Measurement[] {
    const rows = this.db.prepare(`
      SELECT record_json FROM runner_measurements
      WHERE experiment_id = ?
      ORDER BY kind, subject_id, COALESCE(role, ''), COALESCE(sample_index, -1), recorded_at
    `).all(experimentId) as unknown as JsonRow[];
    return rows.map((row) => JSON.parse(row.record_json) as Measurement);
  }
}
