#!/usr/bin/env node
import path from 'node:path';
import fs from 'node:fs';
import { inspectFormalEvaluatorBundle } from './evaluator/formal-evaluator.js';
import { startRunnerHttpServer } from './runner/http-server.js';
import { RunnerClient } from './client/runner-client.js';
import { SqliteRunnerStore } from './runner/sqlite-runner-store.js';

interface RunnerCliOptions {
  host: string;
  port: number;
  dbPath: string;
  workspaceRoot: string;
  token: string;
  runnerId?: string;
  resourceEnforcement: 'DISABLED' | 'REQUIRED';
  allowTargetValidatedDigest?: string;
  machineCoordinatorPath?: string;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] === 'owner-status' || args[0] === 'confirm-owner-stopped') {
    runOwnerMaintenance(args[0], args.slice(1));
    return;
  }
  if (args[0] === 'confirm-stopped') {
    const options = new Map<string, string>();
    for (let index = 1; index < args.length; index += 2) {
      if (!['--endpoint', '--experiment', '--reviewer', '--reason'].includes(args[index]) || !args[index + 1]) throw new Error('confirm-stopped requires --endpoint --experiment --reviewer --reason');
      options.set(args[index], args[index + 1]);
    }
    for (const key of ['--endpoint', '--experiment', '--reviewer', '--reason']) if (!options.get(key)) throw new Error(`Missing ${key}; confirm only after checking that the previous processes have stopped`);
    const client = new RunnerClient({ baseUrl: options.get('--endpoint')!, token: process.env.COREPILOT_RUNNER_TOKEN ?? '' });
    process.stdout.write(JSON.stringify(await client.confirmExperimentStopped(options.get('--experiment')!, options.get('--reviewer')!, options.get('--reason')!), null, 2) + '\n');
    return;
  }
  if (args[0] === 'qualify-evaluator') {
    runEvaluatorQualification(args.slice(1));
    return;
  }
  const parsed = parseArgs(args);
  if (parsed === null) {
    process.stdout.write('Usage: corepilot-runner [--host 127.0.0.1] [--port 4327] [--db .corepilot/runner.sqlite] [--workspace-root <dir>] [--runner-id <id>] [--token <secret>] [--resource-enforcement disabled|required] [--machine-coordinator-db <shared-local-file>] [--allow-target-validated-digest <sha256>]\n       corepilot-runner qualify-evaluator --bundle <directory>\n       corepilot-runner confirm-stopped --endpoint <url> --experiment <id> --reviewer <name> --reason <termination evidence>\n       corepilot-runner owner-status --db <existing-runner-db>\n       corepilot-runner confirm-owner-stopped --db <existing-runner-db> --owner-sha256 <digest> --reviewer <name> --reason <termination evidence> --confirmed-stopped\n');
    return;
  }
  const server = await startRunnerHttpServer(parsed);
  process.stdout.write(`corepilot-runner ${server.runnerId} listening on ${server.url}\n`);
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void server.close().then(() => { process.exitCode = 0; });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

function runOwnerMaintenance(action: 'owner-status' | 'confirm-owner-stopped', args: string[]): void {
  const values = new Map<string, string>();
  let confirmed = false;
  const allowed = action === 'owner-status' ? new Set(['--db']) : new Set(['--db', '--owner-sha256', '--reviewer', '--reason']);
  for (let index = 0; index < args.length; index++) {
    const key = args[index];
    if (action === 'confirm-owner-stopped' && key === '--confirmed-stopped' && !confirmed) { confirmed = true; continue; }
    if (!allowed.has(key) || values.has(key) || !args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`invalid owner maintenance argument '${key}'`);
    values.set(key, args[++index]);
  }
  const dbPath = values.get('--db');
  if (!dbPath || !fs.existsSync(dbPath) || !fs.statSync(dbPath).isFile()) throw new Error('an existing Runner database is required');
  const store = new SqliteRunnerStore(dbPath);
  try {
    const owner = store.inspectExecutorOwnership();
    if (action === 'owner-status') { process.stdout.write(`${JSON.stringify(owner, null, 2)}\n`); return; }
    if (!owner) throw new Error('Runner owner is absent; inspect the original database');
    if (!confirmed || !values.get('--owner-sha256') || !values.get('--reviewer') || !values.get('--reason')) {
      throw new Error('confirm-owner-stopped requires --owner-sha256, --reviewer, --reason and --confirmed-stopped');
    }
    store.init();
    const receipt = store.confirmExecutorOwnerStopped({ owner_sha256: values.get('--owner-sha256') ?? '', confirmed_stopped: confirmed,
      reviewer: values.get('--reviewer') ?? '', reason: values.get('--reason') ?? '' });
    process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
  } finally { store.close(); }
}

function runEvaluatorQualification(args: string[]): void {
  if (args.length !== 2 || args[0] !== '--bundle' || !args[1]) {
    throw new Error('usage: corepilot-runner qualify-evaluator --bundle <directory>');
  }
  const result = inspectFormalEvaluatorBundle(path.resolve(args[1]));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.checks.some((item) => item.scope === 'STATIC' && item.status === 'FAIL')) process.exitCode = 2;
}

function parseArgs(args: string[]): RunnerCliOptions | null {
  if (args.includes('--help') || args.includes('-h')) return null;
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!key?.startsWith('--') || value === undefined) throw new Error(`invalid runner argument '${key ?? ''}'`);
    values.set(key, value);
  }
  const port = Number(values.get('--port') ?? '4327');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be an integer in 0..65535');
  const token = values.get('--token') ?? process.env.COREPILOT_RUNNER_TOKEN ?? '';
  if (!token) throw new Error('set COREPILOT_RUNNER_TOKEN or pass --token');
  const resourceValue = values.get('--resource-enforcement') ?? 'disabled';
  if (resourceValue !== 'disabled' && resourceValue !== 'required') throw new Error('--resource-enforcement must be disabled or required');
  const allowTargetValidatedDigest = values.get('--allow-target-validated-digest');
  if (allowTargetValidatedDigest !== undefined && !/^[0-9a-f]{64}$/i.test(allowTargetValidatedDigest)) {
    throw new Error('--allow-target-validated-digest must be a SHA-256 digest');
  }
  const known = new Set(['--host', '--port', '--db', '--workspace-root', '--runner-id', '--token', '--resource-enforcement', '--allow-target-validated-digest', '--machine-coordinator-db']);
  for (const key of values.keys()) if (!known.has(key)) throw new Error(`unknown runner argument '${key}'`);
  return {
    host: values.get('--host') ?? '127.0.0.1',
    port,
    dbPath: path.resolve(values.get('--db') ?? '.corepilot/runner.sqlite'),
    workspaceRoot: path.resolve(values.get('--workspace-root') ?? process.cwd()),
    token,
    resourceEnforcement: resourceValue === 'required' ? 'REQUIRED' : 'DISABLED',
    ...(values.get('--runner-id') ? { runnerId: values.get('--runner-id') } : {}),
    ...(allowTargetValidatedDigest ? { allowTargetValidatedDigest: allowTargetValidatedDigest.toLowerCase() } : {}),
    ...(values.get('--machine-coordinator-db') ? { machineCoordinatorPath: path.resolve(values.get('--machine-coordinator-db')!) } : {}),
  };
}

void main().catch((error: unknown) => {
  process.stderr.write(`corepilot-runner: ${(error as Error).message}\n`);
  process.exitCode = 1;
});
