#!/usr/bin/env node
// Diagnostic only: two isolated Runner processes share one local coordinator.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [mode, dist, root, label] = process.argv.slice(2);
if (!path.isAbsolute(dist ?? '') || !path.isAbsolute(root ?? '')) throw new Error('usage: node verify-runner-coordination.mjs run <absolute-dist> <new-absolute-directory>');
const token = 'diagnostic-' + randomUUID();
if (mode === 'worker') {
  const { startRunnerHttpServer } = await import(pathToFileURL(path.join(dist, 'runner/http-server.js')).href);
  const server = await startRunnerHttpServer({ host: '127.0.0.1', port: 0, token: process.env.COORDINATION_SMOKE_TOKEN,
    workspaceRoot: root, dbPath: path.join(root, `${label}.sqlite`), machineCoordinatorPath: path.join(root, 'coordinator.sqlite') });
  process.stdout.write(JSON.stringify({ url: server.url }) + '\n');
  process.stdin.resume();
  process.stdin.once('end', async () => { await server.close(); });
} else if (mode === 'run') {
  fs.mkdirSync(root); // Never reuse a directory or touch an existing Runner database.
  const workers = [];
  const start = id => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [process.argv[1], 'worker', dist, root, id],
      { env: { ...process.env, COORDINATION_SMOKE_TOKEN: token }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    workers.push(child);
    let output = '', errors = '';
    child.stderr.on('data', data => { errors += data; });
    child.once('error', reject);
    child.once('exit', code => { if (!output.includes('\n')) reject(new Error(`worker exited ${code}: ${errors}`)); });
    child.stdout.on('data', data => {
      output += data;
      if (output.includes('\n')) { try { resolve(JSON.parse(output.split('\n')[0]).url); } catch (error) { reject(error); } }
    });
  });
  const request = async (url, route, method = 'GET', body) => {
    const response = await fetch(url + route, { method, headers: { authorization: `Bearer ${token}`,
      ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`Runner returned HTTP ${response.status}: ${await response.text()}`);
    return response.json();
  };
  try {
    const urls = await Promise.all(['a', 'b'].map(start));
    const health = await Promise.all(urls.map(url => request(url, '/health')));
    assert.ok(health[0].machine_coordination?.coordinator_id);
    assert.equal(health[0].machine_coordination.coordinator_id, health[1].machine_coordination?.coordinator_id);
    const now = new Date().toISOString();
    await Promise.all(urls.map((url, i) => request(url, '/experiments', 'POST', {
      experiment: { schema_version: 1, experiment_id: `coordination-smoke-${i}`, task_id: 'diagnostic', candidate_id: `candidate-${i}`,
        type: 'DEVELOPMENT_FEEDBACK', status: 'PENDING', validity: 'UNKNOWN', failure_category: null,
        evaluator: { id: 'diagnostic' }, baseline: { id: 'diagnostic' }, declared_context: {}, observed_context: null,
        evaluation: null, started_at: null, ended_at: null, created_at: now, updated_at: now },
      steps: [{ step: 'BUILD', command: { executable: process.execPath, args: ['-e', 'setTimeout(()=>console.log("done"),600)'],
        cwd: root, environment: {}, timeout_ms: 10000 } }],
    })));
    const results = await Promise.all(urls.map(async (url, i) => {
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        const item = await request(url, `/experiments/coordination-smoke-${i}`);
        if (item.status === 'SUCCEEDED') return (await request(url, `/experiments/coordination-smoke-${i}/commands`)).command_executions[0];
        if (['FAILED', 'UNKNOWN', 'CANCELLED'].includes(item.status)) throw new Error(`experiment ${i}: ${item.status}`);
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error(`experiment ${i} timed out`);
    }));
    const intervals = results.map(result => ({ start: Date.parse(result.start_time), end: Date.parse(result.end_time) })).sort((a, b) => a.start - b.start);
    assert.ok(intervals.every(x => Number.isFinite(x.start) && Number.isFinite(x.end) && x.end >= x.start));
    assert.ok(intervals[0].end <= intervals[1].start, 'Runner commands overlapped');
    console.log(JSON.stringify({ status: 'PASS', coordinator_id: health[0].machine_coordination.coordinator_id, intervals,
      scope: 'Two temporary cooperating Runner processes; not OS isolation or a performance experiment.' }));
  } finally { for (const child of workers) child.stdin.end(); }
} else throw new Error('mode must be run or worker');
