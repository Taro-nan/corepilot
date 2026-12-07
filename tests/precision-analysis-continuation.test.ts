import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PrecisionAgentService, precisionAnalysisModelConfig } from '../src/application/precision-agent-service.js';
import { loadOptimizationConfig } from '../src/config/optimization-config.js';
import { TestingStore } from '../src/storage/testing-store.js';
import { precisionWorkUsage } from '../src/application/precision-work-usage.js';
import { createModelUsageRecorder } from '../src/model/model-usage-store.js';
import { startWebFixture } from './web-fixture.js';

test('recorded-result continuation validates evidence, preserves failure, and never calls Runner', async () => {
  const f = await startWebFixture();
  try {
    const project = f.projects.add({ name: 'Recorded analysis', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current(), sourceId = 'a'.repeat(64), now = new Date().toISOString();
    const plan = { package_id: 'p', package_version: '1', target_id: 't' };
    const mapping = { mapping_id: 'm', members: [{ asset_id: 'candidate', function_name: 'candidate_api' }, { asset_id: 'baseline', function_name: 'baseline_api' }] };
    const task = { task_id: 'testing:one', request_control_identity: control,
      input: { analysis_project_id: project.project_id, mode: 'correctness', machine_id: 'machine', plan,
        candidate: { kind: 'binary', asset_id: 'candidate' }, baseline: { kind: 'binary', asset_id: 'baseline' },
        api_selection: { candidate: 'candidate_api', baseline: 'baseline_api' } },
      machine: { machine_id: 'machine', runner_store_instance_id: 'store' },
      subjects: { candidate: { asset_id: 'candidate', artifact_sha256: 'candidate-sha', dependencies: [] },
        baseline: { asset_id: 'baseline', artifact_sha256: 'baseline-sha', dependencies: [] } },
      execution: { status: 'FAILED', failure: null }, plan: { function_name: 'candidate_api', ref: plan, evaluator: { digest: 'eval' }, cases: [{ case_id: 'c1' }] } };
    const summary = { correctness: { status: 'FAILED' }, baseline_correctness: { status: 'FAILED' },
      cross_library_correctness: { status: 'DIFFERENT', cases: [{ case_id: 'c1', identical_input: true, bitwise_equal: false, status: 'DIFFERENT' }] } };
    const detail = { task, summary, analysis: null };
    let analysisCalls = 0, runnerCalls = 0;
    const testing = { get: async () => detail, assets: { get: (id: string) => ({ entry_path: 'lib.so', files: [{ path: 'lib.so', sha256: `${id}-sha` }] }) },
      analyze: async (_task: string, config: any, _control: unknown, options: any) => {
        analysisCalls++; assert.equal(config.model.reasoning_effort, 'low'); assert.ok(options.workId);
        return { model: 'fixture', interpretation: 'different', possible_causes: 'unknown', next_checks: 'review', created_at: now };
      },
      start: () => { runnerCalls++; throw new Error('Runner must not be called'); } };
    const service = new PrecisionAgentService(f.dataDir, f.projects, testing as never);
    const internal = service as any;
    internal.preparationControl = () => control;
    internal.checkWorkIdentity = async () => {};
    internal.workSnapshot = () => ({ mappings: [mapping] });
    internal.libraryPreflight = async () => { runnerCalls++; throw new Error('preflight must not run'); };
    const store = new TestingStore(f.dataDir);
    store.createPrecisionWork({ schema_version: 1, work_id: sourceId, request_id: 'original', input_digest: 'original', control_identity: control,
      project_id: project.project_id, machine_id: 'machine', branch: 'main', source_commit: null, configuration_digest: 'config',
      inventory_id: 'inventory', inventory_digest: 'inventory-digest', asset_ids: ['candidate', 'baseline'], asset_digests: {},
      candidate_asset_id: 'candidate', baseline_asset_ids: ['baseline'], model: 'fixture', phase: 'STOPPED', stop_requested: true, message: 'paused',
      items: [{ mapping_id: 'm', function_name: 'candidate_api', phase: 'FAILED', message: 'failed', plan, evaluator_digest: 'eval',
        task_ids: { baseline: task.task_id }, repair_ids: {}, analysis: {}, results: { baseline: { task_id: task.task_id, repair_status: 'FAILED',
          execution_status: 'FAILED', summary: summary as never } } }], events: [], created_at: now, updated_at: now });
    const originalBytes = fs.readFileSync(path.join(f.dataDir, 'testing', 'precision-work', sourceId + '.json'));
    const create = () => service.continueWithRecordedResults(sourceId, { reasoning_effort: 'low' }, 'same-request', control);
    const continued = await create();
    assert.equal((await create()).work_id, continued.work_id);
    await assert.rejects(service.continueWithRecordedResults(sourceId, { reasoning_effort: 'high' }, 'same-request', control), /请求标识/);
    assert.equal(continued.analysis_continuation?.source_work_id, sourceId);
    assert.equal(continued.items[0].results.baseline.execution_status, 'FAILED');
    assert.equal(continued.items[0].results.baseline.summary.cross_library_correctness?.status, 'DIFFERENT');
    await internal.advanceWork(continued.work_id);
    const after = store.precisionWork(continued.work_id);
    assert.equal(analysisCalls, 1); assert.equal(runnerCalls, 0);
    assert.equal(after.items[0].results.baseline.summary.cross_library_correctness?.status, 'DIFFERENT');
    assert.equal(after.items[0].analysis.baseline, 'COMPLETED');
    assert.deepEqual(fs.readFileSync(path.join(f.dataDir, 'testing', 'precision-work', sourceId + '.json')), originalBytes);
    await internal.advanceWork(continued.work_id);
    store.updatePrecisionWork(continued.work_id, work => { work.phase = 'PARTIAL'; return true; });
    const retried = await service.retryWork(continued.work_id, control);
    assert.equal(retried.phase, 'REPORTING');
    assert.equal(retried.items[0].analysis.baseline, 'COMPLETED');
    assert.equal(analysisCalls, 1); assert.equal(runnerCalls, 0);

    task.machine.runner_store_instance_id = '';
    await assert.rejects(service.continueWithRecordedResults(sourceId, {}, 'wrong-machine', control), /身份无法核对/);
    task.machine.runner_store_instance_id = 'store';
    summary.cross_library_correctness.cases[0].identical_input = false;
    await assert.rejects(service.continueWithRecordedResults(sourceId, {}, 'missing-input', control), /双侧调用或输入记录不完整/);
    summary.cross_library_correctness.cases[0].identical_input = true;
    store.updatePrecisionWork(sourceId, original => { original.paused_task_ids = [task.task_id]; return true; });
    task.execution.status = 'RUNNING';
    await assert.rejects(service.continueWithRecordedResults(sourceId, {}, 'still-running', control), /尚未确认停止/);
    assert.equal(runnerCalls, 0);
  } finally { await f.close(); }
});

test('analysis-only model override does not mutate saved DeepSeek settings', async () => {
  const f = await startWebFixture();
  try {
    const config = loadOptimizationConfig(f.configPath).config;
    config.model.endpoint = 'https://api.deepseek.com/v1'; config.model.model_id = 'deepseek-flash';
    config.model.deepseek_thinking = { 'deepseek-flash': { enabled: true, effort: 'high' } };
    const low = precisionAnalysisModelConfig(config, 'low');
    assert.deepEqual(low.model.deepseek_thinking?.['deepseek-flash'], { enabled: true, effort: 'low' });
    assert.deepEqual(config.model.deepseek_thinking['deepseek-flash'], { enabled: true, effort: 'high' });
  } finally { await f.close(); }
});

test('the guarded HTTP route forwards the idempotent recorded-result request', async () => {
  const f = await startWebFixture();
  try {
    const control = f.controlIdentity.current(), source = 'a'.repeat(64), result = { work_id: 'b'.repeat(64) };
    let captured: unknown[] = [];
    (f.precisionAgent as any).continueWithRecordedResults = async (...args: unknown[]) => { captured = args; return result; };
    const url = `${f.url}/v1/control-identities/${control.database_id}/${control.data_root_id}/precision-agent/work/${source}/continue-analysis`;
    const headers = { authorization: `Bearer ${f.token}`, 'content-type': 'application/json', 'x-corepilot-control-guard': '1', 'idempotency-key': 'one-request' };
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ reasoning_effort: 'low' }) });
    assert.equal(response.status, 202, await response.clone().text());
    assert.deepEqual(await response.json(), { work: result });
    assert.deepEqual(captured, [source, { reasoning_effort: 'low' }, 'one-request', control]);
    const invalid = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ reasoning_effort: 'invalid' }) });
    assert.equal(invalid.status, 400);
    (f.precisionAgent as any).regenerateWorkReport = async (...args: unknown[]) => { captured = args; return result; };
    const revision = await fetch(url.replace('/continue-analysis', '/regenerate-report'), { method: 'POST', headers, body: JSON.stringify({ feedback: '核对误差口径' }) });
    assert.equal(revision.status, 202, await revision.clone().text());
    assert.deepEqual(captured, [source, '核对误差口径', 'one-request', control]);
  } finally { await f.close(); }
});

test('report feedback preserves the old report and resumes only reporting idempotently', async () => {
  const f = await startWebFixture();
  try {
    const project = f.projects.add({ name: 'Report revision', repository_root: f.repo, config_path: f.configPath });
    const control = f.controlIdentity.current(), id = 'f'.repeat(64), store = new TestingStore(f.dataDir), now = new Date().toISOString();
    const old = { text: 'mismatched_elements=0 与 bitwise_equal=false 自相矛盾。', model: 'fixture', created_at: now };
    store.createPrecisionWork({ schema_version: 1, work_id: id, request_id: 'original', input_digest: 'original', control_identity: control,
      project_id: project.project_id, machine_id: 'machine', branch: 'main', source_commit: null, configuration_digest: 'config',
      inventory_id: 'inventory', inventory_digest: 'digest', asset_ids: [], asset_digests: {}, baseline_asset_ids: [], model: 'fixture',
      phase: 'COMPLETED', message: 'done', report: old, items: [{ mapping_id: 'm', function_name: 'api', phase: 'COMPLETED',
        message: 'done', task_ids: {}, repair_ids: {}, analysis: {}, results: {} }], events: [], created_at: now, updated_at: now });
    const service = f.precisionAgent;
    (service as any).checkWorkIdentity = async () => {};
    assert.match(service.getWork(id, control).report_warning ?? '', /区别/);
    const result = await service.regenerateWorkReport(id, '核对原始记录', 'revision-1', control);
    assert.equal(result.phase, 'REPORTING'); assert.equal(result.report, undefined); assert.deepEqual(result.report_history, [old]);
    assert.equal(result.report_revision?.feedback, '核对原始记录');
    assert.equal((await service.regenerateWorkReport(id, '核对原始记录', 'revision-1', control)).phase, 'REPORTING');
    await assert.rejects(service.regenerateWorkReport(id, '其他意见', 'revision-1', control), /请求标识/);
  } finally { await f.close(); }
});

test('continuation usage excludes the original work and includes its own analysis and report', async () => {
  const f = await startWebFixture();
  try {
    const dir = path.join(f.dataDir, 'model-usage'); fs.mkdirSync(dir, { recursive: true });
    const records = [
      { task_id: 'task', stage: 'TESTING_ANALYSIS', observation: { request_count: 1, usage: { total_tokens: 100 } } },
      { task_id: 'task', work_id: 'original', stage: 'TESTING_ANALYSIS', observation: { request_count: 1, usage: { total_tokens: 200 } } },
      { task_id: 'task', work_id: 'continued', stage: 'TESTING_ANALYSIS', observation: { request_count: 1, usage: { total_tokens: 3 } } },
      { task_id: 'continued', project_id: 'p', stage: 'PRECISION_WORK_REPORT', observation: { request_count: 1, usage: { total_tokens: 4 } } },
    ];
    records.forEach((record, index) => fs.writeFileSync(path.join(dir, `${String(index + 1).repeat(8)}-1111-4111-8111-111111111111.json`), JSON.stringify(record)));
    const work = { work_id: 'continued', project_id: 'p', analysis_continuation: { source_work_id: 'original', reasoning_effort: 'low' },
      items: [{ mapping_id: 'm', task_ids: { baseline: 'task' }, repair_ids: {}, results: {} }] } as any;
    const usage = await precisionWorkUsage(f.dataDir, work, () => { throw new Error(); }, () => { throw new Error(); });
    assert.equal(usage.rows.reduce((sum, row) => sum + row.requests, 0), 2);
    assert.equal(usage.rows.reduce((sum, row) => sum + row.total.known, 0), 7);
  } finally { await f.close(); }
});

test('polling usage while requests update keeps the latest receipt readable', async () => {
  const f = await startWebFixture();
  try {
    const work = { work_id: 'work', project_id: 'p', items: [] } as any;
    const record = createModelUsageRecorder(f.dataDir, { stage: 'PRECISION_WORK_REPORT', model: 'fixture', project_id: 'p', task_id: 'work' });
    const inspect = () => precisionWorkUsage(f.dataDir, work, () => { throw new Error(); }, () => { throw new Error(); });
    await Promise.all([...Array.from({ length: 40 }, (_, index) => new Promise<void>((resolve, reject) => setImmediate(() => {
      try { record({ request_count: 1, usage: { total_tokens: index + 1 } }); resolve(); } catch (error) { reject(error); }
    }))), ...Array.from({ length: 20 }, () => inspect())]);
    const latest = await inspect();
    assert.equal(latest.rows[0].total.known, 40);
    assert.equal(latest.missing_records, 0);
    assert.equal(fs.readdirSync(path.join(f.dataDir, 'model-usage')).filter(name => name.endsWith('.tmp')).length, 0);
  } finally { await f.close(); }
});

test('a temporarily locked receipt uses a new snapshot without duplicating usage', async () => {
  const f = await startWebFixture();
  const rename = fs.renameSync;
  try {
    const dir = path.join(f.dataDir, 'model-usage');
    const work = { work_id: 'work', project_id: 'p', items: [] } as any;
    const record = createModelUsageRecorder(f.dataDir, { stage: 'PRECISION_WORK_REPORT', model: 'fixture', project_id: 'p', task_id: 'work' });
    record({ request_count: 1, usage: { total_tokens: 2 } });
    const locked = path.join(dir, fs.readdirSync(dir)[0]);
    let blocked = false;
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === locked && !blocked) { blocked = true; throw Object.assign(new Error('locked'), { code: 'EPERM' }); }
      return rename(from, to);
    }) as typeof fs.renameSync;
    record({ request_count: 2, usage: { total_tokens: 5 } });
    fs.renameSync = rename;
    let usage = await precisionWorkUsage(f.dataDir, work, () => { throw new Error(); }, () => { throw new Error(); });
    assert.equal(usage.rows.length, 1); assert.equal(usage.rows[0].requests, 2); assert.equal(usage.rows[0].total.known, 5);
    record({ request_count: 3, usage: { total_tokens: 8 } });
    usage = await precisionWorkUsage(f.dataDir, work, () => { throw new Error(); }, () => { throw new Error(); });
    assert.equal(usage.rows.length, 1); assert.equal(usage.rows[0].requests, 3); assert.equal(usage.rows[0].total.known, 8);
  } finally { fs.renameSync = rename; await f.close(); }
});
