import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { PrecisionAgentService } from '../src/application/precision-agent-service.js';
import type { CreatePrecisionWorkInput, PrecisionOracleBaseline, PrecisionWork } from '../src/contracts/precision-agent.js';
import { CONTROL_GUARD_HEADER } from '../src/contracts/control-identity.js';
import { TestingStore } from '../src/storage/testing-store.js';
import { startWebFixture } from './web-fixture.js';
import { addFixtureMachine } from './helpers/machine-fixture.js';

async function fixture() {
  const f = await startWebFixture();
  f.precisionAgent.stopBackground();
  try {
    const machine = addFixtureMachine(f.store, { name: 'offline', runner: { endpoint: 'http://127.0.0.1:9', token: 'fixture' } });
    const config = JSON.parse(fs.readFileSync(f.configPath, 'utf8'));
    config.runner = { mode: 'rpc', machine_id: machine.machine_id };
    fs.writeFileSync(f.configPath, JSON.stringify(config));
    fs.appendFileSync(path.join(f.repo, 'include', 'kernel.h'), 'int other(int input);\n');
    f.git('commit', '-am', 'add a second interface');
    const project = f.projects.add({ name: 'IPPI-FT', repository_root: f.repo, config_path: f.configPath, source_branch: 'main' });
    const { asset_id } = f.testing.assets.create({ name: 'comparison library' });
    const upload = (name: string, content: string) => f.testing.assets.upload(asset_id, name, (async function* () { yield Buffer.from(content); })());
    await upload('api.h', 'int kernel(void);\nint other(int input);\n');
    await upload('lib.so', 'offline-library');
    const asset = await f.testing.assets.finalize(asset_id, { entry_path: 'lib.so' });
    const inventory = await f.precisionAgent.inventory(project.project_id, [asset_id]);
    const selected = f.precisionAgent.mappings(project.project_id).filter(mapping => ['kernel', 'other'].includes(mapping.label));
    assert.equal(selected.length, 2);
    const input: CreatePrecisionWorkInput = { workflow: 'ORACLE_BASELINE', project_id: project.project_id, inventory_id: inventory.inventory_id,
      asset_ids: [asset_id], baseline_asset_ids: [asset_id], mapping_ids: selected.map(mapping => mapping.mapping_id) };
    const control = f.controlIdentity.current();
    const base = f.url + '/v1/control-identities/' + control.database_id + '/' + control.data_root_id + '/precision-agent/work';
    const api = (suffix = '', body?: unknown, key = 'fixed-request') => fetch(base + suffix, {
      method: body === undefined ? 'GET' : 'POST', headers: { authorization: 'Bearer ' + f.token, [CONTROL_GUARD_HEADER]: '1',
        'content-type': 'application/json', 'idempotency-key': key }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    async function read(res: Response, status: number) {
      assert.equal(res.status, status, await res.clone().text());
      return ((await res.json()) as { work: PrecisionWork }).work;
    }
    const store = new TestingStore(f.dataDir);
    return { ...f, asset, project, input, selected, inventory, control, store, api, read };
  } catch (error) { await f.close(); throw error; }
}

function baseline(mapping_id: string): PrecisionOracleBaseline {
  return { mapping_id, summary: { operation: '操作语义待核实', reference: '未确定，请先核对接口的计算语义。',
    pass: '未确定，请先确认比较输出和允许误差。' }, reference_rule: '待核对', outputs: ['integer'], pass_criteria: ['待核对返回语义'],
    evidence: [{ source: 'HEADER', path: 'api.h', detail: '固定包的接口声明' }], unresolved: ['声明未规定返回语义'] };
}

function worker(service: PrecisionAgentService) {
  return service as unknown as {
    preparationControl: () => PrecisionWork['control_identity'];
    oraclePlanner(input: { work: PrecisionWork; mappings: PrecisionWork['oracle_mappings']; only: string[] }): Promise<{ baselines: PrecisionOracleBaseline[] }>;
    advanceWork(id: string): Promise<void>;
    libraryPreflight(): never;
    advanceWorkItems(): never;
  };
}

for (const count of [1, 2]) test('guarded oracle entry pins ' + count + ' mapping(s), persists/replays one claim and ends at review', async () => {
  const f = await fixture();
  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  try {
    const selected = f.selected.slice(0, count);
    const input = { ...f.input, mapping_ids: selected.map(mapping => mapping.mapping_id) };
    const [created, duplicate] = await Promise.all([f.api('', input), f.api('', input)].map(async res => f.read(await res, 202)));
    assert.equal(created.phase, 'PLANNING');
    assert.equal(created.work_id, duplicate.work_id);
    assert.equal(created.project_name, 'IPPI-FT');
    assert.equal(created.source_commit, f.inventory.source_commit);
    assert.deepEqual(created.asset_names, { [f.asset.asset_id]: 'comparison library' });
    assert.deepEqual(created.asset_digests, { [f.asset.asset_id]: f.asset.sha256 });
    assert.deepEqual(created.oracle_mappings, selected);
    assert.deepEqual(Object.keys(created.mapping_digests!).sort(), input.mapping_ids.toSorted());
    assert.ok((await f.api('', { ...input, workflow: undefined })).status >= 400, 'same key cannot switch to legacy');
    assert.ok((await f.api('', { ...input, workflow: 'unknown' }, 'wrong-workflow')).status >= 400);
    assert.equal(f.store.precisionWorks().length, 1);
    let calls = 0, runnerCalls = 0;
    const one = worker(f.precisionAgent);
    const two = worker(new PrecisionAgentService(f.dataDir, f.projects, f.testing));
    for (const w of [one, two]) {
      w.preparationControl = () => f.control;
      w.libraryPreflight = w.advanceWorkItems = () => { runnerCalls++; throw new Error('unexpected execution'); };
      // 模型按接口逐个出方案：每次请求只覆盖被要求核对的那一个接口。
      w.oraclePlanner = async ({ work, mappings, only }) => {
        calls++; assert.equal(work.work_id, created.work_id); assert.deepEqual(mappings, selected);
        entered.resolve(); await gate.promise;
        return { baselines: selected.filter(mapping => only.includes(mapping.mapping_id)).map(mapping => baseline(mapping.mapping_id)) };
      };
    }
    const active = one.advanceWork(created.work_id);
    await entered.promise;
    await two.advanceWork(created.work_id);
    assert.equal(f.store.precisionWork(created.work_id).phase, 'PLAN_IN_FLIGHT');
    assert.throws(() => f.projects.delete(f.project.project_id), /精度任务/);
    assert.throws(() => f.testing.assets.delete(f.asset.asset_id), /精度任务/);
    if (count === 2) {
      f.store.updatePrecisionWork(created.work_id, work => { work.oracle_request!.lease_until = new Date(0).toISOString(); return true; });
      await two.advanceWork(created.work_id);
      assert.equal(f.store.precisionWork(created.work_id).phase, 'UNKNOWN');
      assert.throws(() => f.testing.assets.delete(f.asset.asset_id), /精度任务/);
    }
    gate.resolve(); await active;
    await two.advanceWork(created.work_id);
    const draft = await f.read(await f.api('/' + created.work_id), 200);
    assert.equal(draft.phase, 'AWAITING_APPROVAL', draft.message);
    assert.deepEqual(draft.oracle_baselines, input.mapping_ids.map(baseline));
    for (const action of ['approve', 'retry', 'stop', 'replan', 'regenerate-report', 'continue-analysis']) {
      const response = await f.api('/' + draft.work_id + '/' + action, { mapping_id: input.mapping_ids[0], reason: 'test', feedback: 'test' });
      assert.equal(response.status, 400, action);
    }
    assert.equal(runnerCalls, 0);
    assert.equal(calls, count);
    assert.equal(f.modelRequests.inference, 0);
    assert.deepEqual(f.testing.list(), []);
    f.testing.assets.rename(f.asset.asset_id, 'renamed');
    f.store.deleteAsset(f.asset.asset_id);
    f.projects.delete(f.project.project_id);
    assert.deepEqual(await f.read(await f.api('/' + draft.work_id), 200), draft);
    assert.deepEqual(await f.read(await f.api('', input), 202), draft);
    if (count === 1) {
      // Simulate a record created before the optional display summary existed.
      f.store.updatePrecisionWork(draft.work_id, historical => { delete historical.oracle_baselines![0].summary; return true; });
      const historical = await f.read(await f.api('/' + draft.work_id), 200);
      assert.equal(historical.oracle_baselines![0].summary, undefined);
      assert.equal(historical.oracle_baselines![0].reference_rule, '待核对');
      assert.deepEqual(historical.oracle_baselines![0].unresolved, ['声明未规定返回语义']);
      assert.deepEqual(await f.read(await f.api('', input), 202), historical);
    }
  } finally { gate.resolve(); await f.close(); }
});

test('legacy review still protects resources and a changed pinned package prevents the oracle request', async () => {
  const f = await fixture();
  try {
    const legacy = await f.read(await f.api('', { ...f.input, workflow: undefined }, 'legacy'), 202);
    f.store.updatePrecisionWork(legacy.work_id, work => { work.phase = 'AWAITING_APPROVAL'; return true; });
    assert.throws(() => f.testing.assets.delete(f.asset.asset_id), /精度任务/);
    assert.throws(() => f.projects.delete(f.project.project_id), /精度任务/);
    const work = await f.read(await f.api('', f.input), 202);
    fs.writeFileSync(path.join(f.testing.assets.filesRoot(f.asset.asset_id), 'lib.so'), 'changed-library');
    const w = worker(f.precisionAgent);
    w.preparationControl = () => f.control;
    let calls = 0;
    w.oraclePlanner = async () => { calls++; throw new Error('unexpected model'); };
    await w.advanceWork(work.work_id); await w.advanceWork(work.work_id);
    const after = f.store.precisionWork(work.work_id);
    assert.equal(after.phase, 'FAILED');
    assert.equal(after.oracle_request, undefined);
    assert.equal(after.oracle_baselines, undefined);
    assert.equal(calls, 0);
  } finally { await f.close(); }
});

test('background dispatches one text request per interface to the configured fixture model for a binary-to-binary plan', async () => {
  const f = await fixture();
  const requests: Array<{ model: string; tools?: unknown; ids: string[] }> = [];
  const model = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const content = body.messages.findLast((row: { role: string }) => row.role === 'user').content;
    const { interfaces: rows } = JSON.parse(typeof content === 'string' ? content : content.map((part: { text: string }) => part.text).join(''));
    const baselines = rows.map((row: { mapping_id: string; evidence: Array<{ key: string }> }) =>
      ({ ...baseline(row.mapping_id), summary_semantic_evidence: [], summary_criterion_evidence: [],
        evidence: row.evidence.map(item => item.key) }));
    requests.push({ model: body.model, tools: body.tools, ids: baselines.map((b: PrecisionOracleBaseline) => b.mapping_id) });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ id: 'one-request', model: body.model, choices: [{ index: 0, delta: {
      role: 'assistant', content: JSON.stringify({ baselines }) }, finish_reason: null }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve));
  try {
    const address = model.address();
    assert.ok(address && typeof address === 'object');
    const config = JSON.parse(fs.readFileSync(f.configPath, 'utf8'));
    config.model.endpoint = 'http://127.0.0.1:' + address.port + '/v1';
    fs.writeFileSync(f.configPath, JSON.stringify(config));
    const candidate = f.testing.assets.create({ name: 'candidate package' });
    for (const [name, value] of [['api.h', 'int kernel(void);\nint other(int input);\n'], ['lib.so', 'candidate library']]) {
      await f.testing.assets.upload(candidate.asset_id, name, (async function* () { yield Buffer.from(value); })());
    }
    await f.testing.assets.finalize(candidate.asset_id, { entry_path: 'lib.so' });
    const ids = [candidate.asset_id, f.asset.asset_id];
    const inventory = await f.precisionAgent.inventory(f.project.project_id, ids);
    const mappings = f.precisionAgent.mappings(f.project.project_id).filter(m => ['kernel', 'other'].includes(m.label));
    assert.equal(mappings.length, 2);
    const input = { ...f.input, inventory_id: inventory.inventory_id, mapping_ids: mappings.map(m => m.mapping_id),
      candidate_asset_id: candidate.asset_id, asset_ids: ids };
    const created = await f.read(await f.api('', input), 202);
    assert.equal(requests.length, 0);
    f.precisionAgent.startBackground(() => f.control);
    const start = Date.now();
    let work;
    do {
      work = await f.read(await f.api('/' + created.work_id), 200);
      if (!['PLANNING', 'PLAN_IN_FLIGHT'].includes(work.phase)) break;
      assert.ok(Date.now() - start < 15_000, work.message);
      await delay(80);
    } while (true);
    assert.equal(work.phase, 'AWAITING_APPROVAL', work.message);
    // 每个接口单独一次文本请求；不批量发送，避免超长判据被输出上限截断。
    assert.equal(requests.length, input.mapping_ids.length);
    assert.ok(requests.every(request => request.model === config.model.model_id && request.tools === undefined && request.ids.length === 1));
    assert.deepEqual(requests.map(request => request.ids[0]).sort(), input.mapping_ids.toSorted());
    assert.equal(work.oracle_baselines?.length, 2);
    assert.ok(work.oracle_baselines!.every(row => row.evidence.length > 0 && row.unresolved.length > 0));
    assert.ok(work.oracle_baselines!.every(row => row.summary?.operation === '操作语义待核实' &&
      !('summary_semantic_evidence' in row) && !('summary_criterion_evidence' in row)));
    assert.equal(work.library_load_preflight, undefined);
    assert.equal(work.build_preparation_id, undefined);
    assert.deepEqual(f.testing.list(), []);
    f.precisionAgent.stopBackground();
    f.precisionAgent.startBackground(() => f.control); // Startup scan must leave the review draft alone.
    assert.deepEqual(await f.read(await f.api('/' + created.work_id), 200), work);
    assert.equal(requests.length, input.mapping_ids.length);
  } finally {
    f.precisionAgent.stopBackground();
    await new Promise<void>(resolve => model.close(() => resolve()));
    await f.close();
  }
});
