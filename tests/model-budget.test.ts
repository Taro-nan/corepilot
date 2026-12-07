import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ModelBudget, budgetedFetch } from '../src/model/model-budget.js';
import { observeGenerationModel } from '../src/model/generation-observer.js';

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-budget-'));
  const use = <T>(fn: (ledger: ModelBudget) => T) => { const ledger = new ModelBudget(dir); try { return fn(ledger); } finally { ledger.close(); } };
  return { dir, use, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('streamed multi-turn usage, cache inclusion and threshold overshoot survive reopening', async () => {
  const f = fixture(); try {
    f.use(db => db.configure('p', 3, 20)); let calls = 0;
    const fetcher: typeof fetch = async () => { calls++; return new Response(`data: {"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15,"prompt_tokens_details":{"cached_tokens":8}}}\n\n`, { headers: { 'content-type': 'text/event-stream' } }); };
    const build = budgetedFetch(f.dir, 'p', 'BUILD_PLANNING', fetcher);
    const code = budgetedFetch(f.dir, 'p', 'TEST_CODE', fetcher);
    await (await build('https://example.invalid')).text();
    await (await code('https://example.invalid')).text();
    const saved = f.use(db => db.status('p'));
    assert.equal(saved.reported_tokens, 30); assert.equal(saved.request_count, 2); assert.equal(saved.unknown_count, 0);
    await assert.rejects(() => code('https://example.invalid'), /Token/); assert.equal(calls, 2);
    f.use(db => db.configure('p', 2, 100));
    await assert.rejects(() => code('https://example.invalid'), /次数/);
    f.use(db => db.configure('p', 3, 100)); await (await code('https://example.invalid')).text(); assert.equal(calls, 3);
  } finally { f.cleanup(); }
});

test('concurrent requests are fenced; unknown, interrupted and failed requests require explicit recovery', async () => {
  const f = fixture(); try {
    f.use(db => db.configure('p', 5, 100));
    let resolve!: (response: Response) => void;
    let calls = 0;
    const fetcher: typeof fetch = () => { calls++; return new Promise<Response>(r => { resolve = r; }); };
    const controlled = budgetedFetch(f.dir, 'p', 'CORRECTNESS_PLAN', fetcher);
    const pending = controlled('https://example.invalid');
    await assert.rejects(() => controlled('https://example.invalid'), /暂停/); assert.equal(calls, 1);
    resolve(new Response('data: {"choices":[]}\n\n', { headers: { 'content-type': 'text/event-stream' } }));
    await (await pending).text();
    let status = f.use(db => db.status('p')); assert.equal(status.unknown_count, 1); assert.equal(status.receipts[0].state, 'UNKNOWN');
    await assert.rejects(() => controlled('https://example.invalid'), /暂停/);
    f.use(db => db.acknowledge('p', status.receipts[0].id, 17));
    const id = f.use(db => db.admit('p', 'TESTING_ANALYSIS'))!;
    assert.throws(() => f.use(db => db.admit('p', 'TEST_CODE')), /暂停/);
    f.use(db => db.acknowledge('p', id, null));
    status = f.use(db => db.status('p')); assert.equal(status.reported_tokens, 0); assert.equal(status.accounted_tokens, 17); assert.equal(status.unknown_count, 1);
    const failed = budgetedFetch(f.dir, 'p', 'TEST_CODE', async () => { throw new Error('network failure'); });
    await assert.rejects(() => failed('https://example.invalid'), /network failure/);
    assert.equal(f.use(db => db.status('p')).receipts.at(-1)?.state, 'UNKNOWN');
  } finally { f.cleanup(); }
});

test('unconfigured projects remain unlimited and do not gain an arbitrary limit', async () => {
  const f = fixture(); try {
    const controlled = budgetedFetch(f.dir, 'p', 'TEST_CODE', async () => new Response('{}'));
    for (let i = 0; i < 3; i++) await (await controlled('https://example.invalid')).text();
    assert.equal(f.use(db => db.status('p')).enabled, false);
    assert.equal(f.use(db => db.status('p')).request_count, 3);
    assert.equal(f.use(db => db.status('p')).unknown_count, 3);
    const configured = f.use(db => db.configure('p', 2, null));
    assert.equal(configured.request_count, 0);
    assert.equal(configured.lifetime_request_count, 3);
    await (await controlled('https://example.invalid')).text();
    assert.equal(f.use(db => db.status('p')).request_count, 1);
    assert.throws(() => f.use(db => db.configure('p', -1, null)));
  } finally { f.cleanup(); }
});

test('usage is recorded even when no spending limit is configured', async () => {
  const f = fixture(); try {
    const controlled = budgetedFetch(f.dir, 'p', 'TEST_CODE', async () =>
      new Response('data: {"usage":{"total_tokens":42}}\n\n', { headers: { 'content-type': 'text/event-stream' } }));
    await (await controlled('https://example.invalid')).text();
    const status = f.use(db => db.status('p'));
    assert.equal(status.enabled, false);
    assert.equal(status.request_count, 1);
    assert.equal(status.reported_tokens, 42);
    assert.equal(status.unknown_count, 0);
  } finally { f.cleanup(); }
});

test('disabling a budget removes its limits while preserving model usage records', async () => {
  const f = fixture(); try {
    f.use(db => db.configure('p', 1, 100));
    const controlled = budgetedFetch(f.dir, 'p', 'TEST_CODE', async () => new Response('{}'));
    await (await controlled('https://example.invalid')).text();
    await assert.rejects(() => controlled('https://example.invalid'), /暂停|预算/);
    const disabled = f.use(db => db.disable('p'));
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.request_count, 1);
    assert.equal(disabled.unknown_count, 1);
    await (await controlled('https://example.invalid')).text();
    const enabled = f.use(db => db.configure('p', 2, null));
    assert.equal(enabled.request_count, 0);
    assert.equal(enabled.lifetime_request_count, 2);
  } finally { f.cleanup(); }
});

test('a budget-denied attempt is not reported as a dispatched model request', async () => {
  const f = fixture(); try {
    f.use(db => db.configure('p', 0, null));
    let observed = 0;
    const observedFetch = observeGenerationModel(async () => new Response('{}'), () => { observed++; });
    const controlled = budgetedFetch(f.dir, 'p', 'TEST_CODE', observedFetch);
    await assert.rejects(() => controlled('https://example.invalid'), /预算/);
    assert.equal(observed, 0);
    assert.equal(f.use(db => db.status('p')).request_count, 0);
  } finally { f.cleanup(); }
});

test('existing budget databases retain limits and previously recorded usage during migration', () => {
  const f = fixture(); try {
    const db = new DatabaseSync(path.join(f.dir, 'model-budget.sqlite'));
    db.exec(`CREATE TABLE budget (project TEXT PRIMARY KEY, requests INTEGER, tokens INTEGER);
      CREATE TABLE receipt (id TEXT PRIMARY KEY, project TEXT NOT NULL, stage TEXT NOT NULL, state TEXT NOT NULL, total INTEGER, created TEXT NOT NULL);
      INSERT INTO budget VALUES ('p', 4, 100);
      INSERT INTO receipt VALUES ('old', 'p', 'TEST_CODE', 'COMPLETE', 30, '2026-01-01');`);
    db.close();
    const status = f.use(ledger => ledger.status('p'));
    assert.equal(status.request_limit, 4);
    assert.equal(status.token_threshold, 100);
    assert.equal(status.request_count, 1);
    assert.equal(status.accounted_tokens, 30);
  } finally { f.cleanup(); }
});
import { startWebFixture } from './web-fixture.js';
import { commandBuild } from '../src/config/build-command.js';
import type { ProjectBuildOptions, RunnerToolchain } from '../src/contracts/build-planning.js';

test('HTTP budget controls the normal build planning entry and cache reuse sends no request', async () => {
  const f = await startWebFixture({ buildPlanProposal: { command: 'make -j2', cwd: '.', artifact: 'libkernel.so', rationale: 'fixture' } });
  try {
    const project = f.projects.add({ name: 'Budget fixture', repository_root: f.repo, config_path: f.configPath, source_branch: 'main' });
    const toolchain: RunnerToolchain = { runner_id: 'fixture', checked_at: new Date().toISOString(), architecture: 'aarch64', platform: 'linux', available_parallelism: 2, cpu_count: 2, memory_total_bytes: 1024, tools: { make: { status: 'AVAILABLE', version: '4.0' } } };
    const base: ProjectBuildOptions = { recent: null, message: null, recommended: { command: 'make -j2', build: commandBuild('make -j2', { executable: '', args: [], cwd: '.', environment: {}, timeout_ms: 600000 }), machine_id: 'fixture', machine_revision: 1, machine_name: 'fixture', toolchain, inspected_at: new Date().toISOString(), source_commit: null, reasons: [], evidence: [], status: 'NOT_BUILT' } };
    f.projects.buildPlanning.options = async () => base;
    const url = `${f.url}/v1/projects/${project.project_id}`;
    const call = (suffix: string, method = 'GET', body?: unknown) => fetch(url + suffix, { method, headers: { authorization: `Bearer ${f.token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.equal((await call('/model-budget', 'PUT', { request_limit: 0, token_threshold: null })).status, 200);
    const blocked = await call('/build-options', 'POST', { machine_id: 'fixture', instructions: 'same' });
    assert.notEqual(blocked.status, 200); assert.equal(f.modelRequests.inference, 0);
    await call('/model-budget', 'PUT', { request_limit: 1, token_threshold: null });
    const generated = await call('/build-options', 'POST', { machine_id: 'fixture', instructions: 'same' });
    assert.equal(generated.status, 200, await generated.text()); assert.equal(f.modelRequests.inference, 1);
    const status = await (await call('/model-budget')).json() as { request_count: number; receipts: Array<{ state: string }> };
    assert.equal(status.request_count, 1);
    // Fixture responses may omit usage; cached plans never dispatch another request.
    const reused = await f.projects.buildPlanning.modelOptions(project, 'fixture', 'same', undefined, undefined, undefined, true);
    assert.equal(reused.ai?.reused, true); assert.equal(f.modelRequests.inference, 1);
    assert.notEqual((await call('/build-options', 'POST', { machine_id: 'fixture', instructions: 'another' })).status, 200);
    const disabled = await call('/model-budget', 'DELETE');
    assert.equal(disabled.status, 200);
    const afterDisable = await disabled.json() as { enabled: boolean; lifetime_request_count: number };
    assert.equal(afterDisable.enabled, false);
    assert.equal(afterDisable.lifetime_request_count, 1);
  } finally { await f.close(); }
});
