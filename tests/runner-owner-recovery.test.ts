import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { RunnerClient } from '../src/client/runner-client.js';
import { OPTIMIZATION_DOMAIN_SCHEMA_VERSION } from '../src/contracts/optimization-domain.js';
import { startRunnerHttpServer } from '../src/runner/http-server.js';
import { SqliteRunnerStore } from '../src/runner/sqlite-runner-store.js';

const cli = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/runner-entry.ts', ...args],
  { cwd: process.cwd(), windowsHide: true, encoding: 'utf8', timeout: 10_000 });

test('owner maintenance cannot clear a live local Runner or use an unconfirmed request', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-live-owner-recovery-'));
  const dbPath = path.join(root, 'runner.sqlite');
  const runner = await startRunnerHttpServer({ host: '127.0.0.1', port: 0, token: 'fixture-token', dbPath, workspaceRoot: root });
  try {
    const missingDb = path.join(root, 'missing.sqlite');
    assert.notEqual(cli('owner-status', '--db', missingDb).status, 0);
    assert.equal(fs.existsSync(missingDb), false, 'read-only inspection must not create a database');
    const status = cli('owner-status', '--db', dbPath);
    assert.equal(status.status, 0, status.stderr);
    const owner = JSON.parse(status.stdout) as { owner_sha256: string };
    const missingConfirmation = cli('confirm-owner-stopped', '--db', dbPath, '--owner-sha256', owner.owner_sha256,
      '--reviewer', 'Fixture maintainer', '--reason', 'checked');
    assert.notEqual(missingConfirmation.status, 0);
    const active = cli('confirm-owner-stopped', '--db', dbPath, '--owner-sha256', owner.owner_sha256,
      '--reviewer', 'Fixture maintainer', '--reason', 'checked', '--confirmed-stopped');
    assert.notEqual(active.status, 0);
    assert.match(active.stderr, /still active/);
    assert.equal(JSON.parse(cli('owner-status', '--db', dbPath).stdout).owner_sha256, owner.owner_sha256);
    const verify = new DatabaseSync(dbPath);
    try { assert.equal((verify.prepare('SELECT COUNT(*) AS count FROM runner_owner_recoveries').get() as { count: number }).count, 0); }
    finally { verify.close(); }
    assert.equal((await new RunnerClient({ baseUrl: runner.url, token: 'fixture-token' }).health()).status, 'READY');
  } finally { await runner.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('manual owner recovery is identity-bound, audited and never releases UNKNOWN experiments', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-foreign-owner-recovery-'));
  const dbPath = path.join(root, 'runner.sqlite');
  const store = new SqliteRunnerStore(dbPath); store.init();
  const now = new Date().toISOString();
  store.createExecution({ experiment: { schema_version: OPTIMIZATION_DOMAIN_SCHEMA_VERSION, experiment_id: 'old:unknown', task_id: 'task:test',
    candidate_id: 'candidate:test', type: 'DEVELOPMENT_FEEDBACK', status: 'UNKNOWN', validity: 'UNKNOWN', failure_category: 'UNKNOWN',
    evaluator: { id: 'eval' }, baseline: { id: 'baseline' }, declared_context: {}, observed_context: null, evaluation: null,
    started_at: now, ended_at: null, created_at: now, updated_at: now }, steps: [], current_step: null, cancel_requested: false,
    failure: { code: 'RUNNER_RESTART', message: 'prior execution needs reconciliation', step: null, command_execution_id: null },
    queue: { policy: 'runner-exclusive-fifo-v1', sequence: 1, enqueued_at: now, acquired_at: now, released_at: null, wait_ms: 0 } });
  store.close();
  const prior = JSON.stringify({ version: 1, token: '12345678-1234-1234-1234-123456789abc', pid: 7,
    hostname: 'old-host-for-test', platform: process.platform, pid_namespace: null });
  const db = new DatabaseSync(dbPath);
  db.prepare("INSERT INTO runner_metadata(key, value) VALUES ('executor_owner', ?)").run(prior); db.close();
  let runner: Awaited<ReturnType<typeof startRunnerHttpServer>> | undefined;
  try {
    const inspected = cli('owner-status', '--db', dbPath);
    assert.equal(inspected.status, 0, inspected.stderr);
    const owner = JSON.parse(inspected.stdout) as { owner_sha256: string };
    const wrong = cli('confirm-owner-stopped', '--db', dbPath, '--owner-sha256', '0'.repeat(64), '--reviewer', 'Maintainer',
      '--reason', 'verified old host and processes stopped', '--confirmed-stopped');
    assert.notEqual(wrong.status, 0);
    const accepted = cli('confirm-owner-stopped', '--db', dbPath, '--owner-sha256', owner.owner_sha256, '--reviewer', 'Maintainer',
      '--reason', 'verified old host and processes stopped', '--confirmed-stopped');
    assert.equal(accepted.status, 0, accepted.stderr);
    const receipt = JSON.parse(accepted.stdout) as { receipt_id: string; prior_owner_sha256: string };
    assert.equal(receipt.prior_owner_sha256, owner.owner_sha256);
    const verify = new DatabaseSync(dbPath);
    try {
      const saved = verify.prepare('SELECT * FROM runner_owner_recoveries').get() as { receipt_id: string; prior_owner_json: string; reviewer: string; reason: string };
      assert.equal(saved.receipt_id, receipt.receipt_id); assert.equal(saved.prior_owner_json, prior);
      assert.equal(saved.reviewer, 'Maintainer'); assert.match(saved.reason, /old host/);
    } finally { verify.close(); }
    runner = await startRunnerHttpServer({ host: '127.0.0.1', port: 0, token: 'fixture-token', dbPath, workspaceRoot: root });
    const client = new RunnerClient({ baseUrl: runner.url, token: 'fixture-token' });
    const old = await client.getExperiment('old:unknown');
    assert.equal(old.status, 'UNKNOWN'); assert.equal(old.queue?.released_at, null);
  } finally { if (runner) await runner.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
