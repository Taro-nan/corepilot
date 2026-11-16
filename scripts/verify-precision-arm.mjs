#!/usr/bin/env node
// Real ARM diagnostic using the reviewed, existing three-library accuracy driver.
// Usage: node verify-precision-arm.mjs <compiled-dist> <new-workspace> <asset-manifest.json>
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { endianness } from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const [dist, root, manifestPath] = process.argv.slice(2);
if (process.platform !== 'linux' || process.arch !== 'arm64') throw new Error('This diagnostic requires Linux arm64');
if (endianness() !== 'LE') throw new Error('This diagnostic currently requires little-endian binary64 output');
if (![dist, root, manifestPath].every(value => value && path.isAbsolute(value))) throw new Error('Provide absolute dist, new workspace and asset manifest paths');
const { parsePrecisionArmAssets } = await import(pathToFileURL(path.join(dist, 'application/precision-arm-assets.js')).href);
const manifest = parsePrecisionArmAssets(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
const { startRunnerHttpServer } = await import(pathToFileURL(path.join(dist, 'runner/http-server.js')).href);
const { RunnerClient } = await import(pathToFileURL(path.join(dist, 'client/runner-client.js')).href);
const { compareSigned8ToFloat64 } = await import(pathToFileURL(path.join(dist, 'application/precision-convert.js')).href);
const { OPTIMIZATION_DOMAIN_SCHEMA_VERSION } = await import(pathToFileURL(path.join(dist, 'contracts/optimization-domain.js')).href);
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const assets = [manifest.driver, manifest.ft, manifest.hmppi, manifest.loader, ...(manifest.dependencies ?? [])];
for (const asset of assets) {
  if (!asset || !path.isAbsolute(asset.path) || !/^[a-f0-9]{64}$/.test(asset.sha256) || hash(asset.path) !== asset.sha256) throw new Error('Required ARM asset identity mismatch');
}
fs.mkdirSync(root); // A new directory protects all existing experiments and outputs.
const input = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
const inputPath = path.join(root, 'input.i8'), ftOut = path.join(root, 'ft.f64'), hmOut = path.join(root, 'hmppi.f64');
fs.writeFileSync(inputPath, input, { flag: 'wx' });
const token = randomUUID(), runId = `precision-arm-diagnostic:${randomUUID()}`;
const server = await startRunnerHttpServer({ host: '127.0.0.1', port: 0, token, dbPath: path.join(root, 'runner.sqlite'), workspaceRoot: root });
try {
  const client = new RunnerClient({ baseUrl: server.url, token });
  const probe = await client.probe();
  if (probe.machine.architecture !== 'arm64') throw new Error('Runner machine architecture differs from the executing process');
  const now = new Date().toISOString();
  const cleanEnv = ['-i', 'PATH=/usr/bin:/bin', 'OMP_NUM_THREADS=1', 'OMP_DYNAMIC=FALSE', 'OPENBLAS_NUM_THREADS=1', 'LC_ALL=C'];
  const loaderArgs = [manifest.loader.path, '--inhibit-cache', '--library-path', `${manifest.runtime_dir}:${path.dirname(manifest.ft.path)}`,
    '--preload', manifest.preloads.map(name => path.join(manifest.runtime_dir, name)).join(':'), manifest.driver.path,
    'arm', manifest.ft.path, manifest.hmppi.path, inputPath, ftOut, hmOut, '256', '1', '256', '2048', '64', '64'];
  await client.submitExperiment({ experiment: { schema_version: OPTIMIZATION_DOMAIN_SCHEMA_VERSION, experiment_id: runId, task_id: runId,
    candidate_id: runId, type: 'DEVELOPMENT_FEEDBACK', status: 'PENDING', validity: 'UNKNOWN', failure_category: null,
    evaluator: { id: 'precision:convert-8s64f' }, baseline: { id: 'independent:signed-int8' }, declared_context: { purpose: 'precision-diagnostic' },
    observed_context: null, evaluation: null, started_at: null, ended_at: null, created_at: now, updated_at: now },
    steps: [{ step: 'CORRECTNESS', command: { executable: '/usr/bin/env', args: [...cleanEnv, ...loaderArgs], cwd: root, environment: {}, timeout_ms: 60000 } }] });
  let status;
  const deadline = Date.now() + 90000;
  do {
    status = await client.getExperiment(runId);
    if (['SUCCEEDED', 'FAILED', 'UNKNOWN', 'CANCELLED'].includes(status.status)) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  const commands = (await client.getCommandExecutions(runId)).command_executions;
  fs.writeFileSync(path.join(root, 'runner-facts.json'), JSON.stringify({ status, commands, machine: probe.machine, assets }, null, 2) + '\n', { flag: 'wx' });
  if (status.status !== 'SUCCEEDED' || commands.length !== 1 || commands[0].exit_code !== 0 || commands[0].stdout_truncated !== false) throw new Error('Runner did not complete the diagnostic; inspect runner-facts.json');
  const facts = JSON.parse(commands[0].stdout);
  assert.equal(facts.width, 256); assert.equal(facts.height, 1);
  assert.equal(facts.input_unchanged, true); assert.equal(facts.guards_unchanged, true); assert.equal(facts.padding_unchanged, true);
  assert.equal(facts.outputs.length, 2); assert.ok(facts.outputs.every(item => item.status === 0));
  for (const asset of assets) if (hash(asset.path) !== asset.sha256) throw new Error('ARM asset changed while running; raw output retained');
  const after = fs.readFileSync(inputPath);
  assert.deepEqual(after, input);
  const outputs = [ftOut, hmOut].map(file => fs.readFileSync(file));
  const results = outputs.map(output => compareSigned8ToFloat64(input, output, 256, 1, 256));
  const result = { run_id: runId, machine_identity_sha256: probe.machine.machine_identity_sha256, input_sha256: hash(inputPath),
    libraries: [{ name: 'IPPI-FT', output_sha256: hash(ftOut), result: results[0] }, { name: 'HMPPI', output_sha256: hash(hmOut), result: results[1] }],
    scope: 'Real ARM correctness diagnostic; 256 signed-byte values, one row; not a formal performance experiment.' };
  fs.writeFileSync(path.join(root, 'summary.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(result));
} finally { await server.close(); }
