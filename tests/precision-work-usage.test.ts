import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { precisionWorkUsage } from '../src/application/precision-work-usage.js';
import type { PrecisionWork, PrecisionRepair } from '../src/contracts/precision-agent.js';

test('work usage sums linked requests once, retains unknowns and ignores unrelated receipts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-usage-'));
  try {
    const generation = '11111111-1111-4111-8111-111111111111';
    const dir = path.join(root, 'projects', 'project', 'validation-generations'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, generation + '.json'), JSON.stringify({ generation_id: generation, project_id: 'project', model: {
      request_count: 2, usage: { total_tokens: null }, requests: [
        { usage: { total_tokens: 12, input_tokens: 8, output_tokens: 4, cache_hit_tokens: 3 } }, {},
      ],
    } }));
    const receipts = path.join(root, 'model-usage'); fs.mkdirSync(receipts);
    const write = (id: string, record: unknown) => fs.writeFileSync(path.join(receipts, id + '.json'), JSON.stringify(record));
    write('22222222-2222-4222-8222-222222222222', { project_id: 'project', task_id: 'work', stage: 'PRECISION_WORK_PLANNING', observation: { request_count: 1, usage: { total_tokens: 5, input_tokens: 3, output_tokens: 2 } } });
    write('33333333-3333-4333-8333-333333333333', { task_id: 'task', stage: 'TESTING_ANALYSIS', observation: { request_count: 1, requests: [{}] } });
    write('44444444-4444-4444-8444-444444444444', { task_id: 'other', stage: 'TESTING_ANALYSIS', observation: { request_count: 9 } });
    const work = { work_id: 'work', project_id: 'project', items: [{ mapping_id: 'api', plan_generation_id: generation,
      code_generation_id: generation, task_ids: { baseline: 'task' }, repair_ids: { baseline: 'repair' }, results: {} }] } as unknown as PrecisionWork;
    const repair = { work_id: 'work', selection: { mapping_id: 'api' }, task_ids: ['task'], generation_history: [{ generation_id: generation }] } as PrecisionRepair;
    const result = await precisionWorkUsage(root, work, () => repair, () => { throw new Error('unexpected'); });
    assert.equal(result.rows.reduce((sum, row) => sum + row.requests, 0), 4);
    assert.equal(result.rows.reduce((sum, row) => sum + row.total.known, 0), 17);
    assert.equal(result.rows.reduce((sum, row) => sum + row.total.unknown_requests, 0), 2);
    assert.equal(result.rows.reduce((sum, row) => sum + row.cache_hit.known, 0), 3);
    assert.equal(result.rows.reduce((sum, row) => sum + row.cache_hit.unknown_requests, 0), 3);
    assert.equal(result.missing_records, 0);
    const replanned = structuredClone(work);
    const prior = replanned.items[0];
    prior.attempt_history = [{ recorded_at: '2026-01-01', reason: 'correct invalid plan', task_ids: prior.task_ids,
      repair_ids: prior.repair_ids, results: prior.results, analysis: {}, plan_generation_id: prior.plan_generation_id, code_generation_id: prior.code_generation_id }];
    prior.task_ids = {}; prior.repair_ids = {}; prior.results = {}; delete prior.plan_generation_id; delete prior.code_generation_id;
    const retained = await precisionWorkUsage(root, replanned, () => repair, () => { throw new Error('unexpected'); });
    assert.equal(retained.rows.reduce((sum, row) => sum + row.requests, 0), 4);
    assert.equal(retained.rows.reduce((sum, row) => sum + row.total.known, 0), 17);
    assert.equal(retained.missing_records, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('missing legacy records are not represented as zero usage', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-usage-'));
  try {
    const work = { work_id: 'work', project_id: 'project', items: [{ mapping_id: 'api', plan_generation_id: '11111111-1111-4111-8111-111111111111', task_ids: {}, repair_ids: {}, results: {} }] } as unknown as PrecisionWork;
    const result = await precisionWorkUsage(root, work, () => { throw new Error(); }, () => { throw new Error(); });
    assert.equal(result.missing_records, 1);
    assert.deepEqual(result.rows, []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('legacy paused generations require a unique work marker and frozen target, and history counts replaced attempts once', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-usage-'));
  try {
    const dir = path.join(root, 'projects', 'project', 'validation-generations'); fs.mkdirSync(dir, { recursive: true });
    const ids = Array.from({ length: 7 }, (_, index) => `${String(index + 1).repeat(8)}-1111-4111-8111-111111111111`);
    const plan = { package_id: 'pkg', package_version: '1', target_id: 'target' };
    const save = (id: string, extra: object = {}) => fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ generation_id: id, project_id: 'project', ...plan,
      purpose: 'TEST_CODE', instructions: `[precision-work:work:api:${ids[6]}]\nfixture`, model: { request_count: 50, requests: Array.from({ length: 50 }, () => ({})) }, ...extra }));
    save(ids[0]); save(ids[1], { model: { request_count: 1, requests: [{ usage: { total_tokens: 7 } }] } });
    save(ids[2], { target_id: 'other' }); save(ids[3], { project_id: 'other' });
    save(ids[4], { instructions: `[precision-work:another:api:${ids[6]}]\nfixture` });
    save(ids[5], { instructions: `[precision-work:work:api:${ids[6]}]suffix\nfixture` });
    const work = { work_id: 'work', project_id: 'project', paused_generation_ids: [ids[0], ids[0], ids[1], ids[2], ids[3], ids[4], ids[5], ids[6]],
      items: [{ mapping_id: 'api', plan, code_generation_id: ids[1], generation_history: [{ stage: 'CODE', generation_id: ids[1] }, { stage: 'CODE', generation_id: ids[1] }], task_ids: {}, repair_ids: {}, results: {} }] } as unknown as PrecisionWork;
    const result = await precisionWorkUsage(root, work, () => { throw new Error(); }, () => { throw new Error(); });
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].requests, 51);
    assert.equal(result.rows[0].total.known, 7);
    assert.equal(result.rows[0].total.unknown_requests, 50);
    assert.equal(result.missing_records, 5);
    const ambiguous = structuredClone(work);
    ambiguous.items.push({ ...ambiguous.items[0] });
    const unmatched = await precisionWorkUsage(root, ambiguous, () => { throw new Error(); }, () => { throw new Error(); });
    assert.equal(unmatched.rows[0].requests, 1);
    assert.equal(unmatched.missing_records, 6);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a newly created or atomically replaced receipt is read on the next request', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-usage-'));
  try {
    const dir = path.join(root, 'model-usage'); fs.mkdirSync(dir);
    const id = 'aaaaaaaa-1111-4111-8111-111111111111';
    const filename = path.join(dir, id + '.json');
    const work = { work_id: 'work', project_id: 'project', items: [] } as unknown as PrecisionWork;
    const summarize = () => precisionWorkUsage(root, work, () => { throw new Error(); }, () => { throw new Error(); });
    assert.equal((await summarize()).rows.length, 0);
    const receipt = (count: number) => JSON.stringify({ project_id: 'project', task_id: 'work', stage: 'PRECISION_WORK_REPORT', observation: { request_count: count } });
    fs.writeFileSync(filename, receipt(1));
    assert.equal((await summarize()).rows[0].requests, 1);
    fs.writeFileSync(filename + '.tmp', receipt(2)); fs.renameSync(filename + '.tmp', filename);
    assert.equal((await summarize()).rows[0].requests, 2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('build usage retains replans and replaced preparations without counting a CRLF repair as a request', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-build-usage-'));
  try {
    const dir = path.join(root, 'model-usage'); fs.mkdirSync(dir);
    const control = { database_id: 'database', data_root_id: 'root' };
    const work = { work_id: 'work', project_id: 'project', control_identity: control, build_attempt: 1, build_preparation_id: 'new-prep', items: [] } as unknown as PrecisionWork;
    const old = { preparation_id: 'old-prep', work_id: 'work', project_id: 'project', control_identity: control,
      model_operation_id: 'replan', model_operation_history: ['first', 'crlf', 'replan', 'first'], model_operation_history_complete: true };
    const current = { preparation_id: 'new-prep', work_id: 'work', project_id: 'project', control_identity: control,
      model_operation_id: 'replacement', model_operation_history: ['replacement'], model_operation_history_complete: true };
    const foreign = { ...current, preparation_id: 'foreign', work_id: 'other', model_operation_id: 'unrelated', model_operation_history: ['unrelated'] };
    const save = (n: number, operation_id: string, count: number, tokens: number | null, project_id = 'project') => {
      const id = `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
      fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ id, stage: 'BUILD_PLANNING', project_id, operation_id,
        observation: { request_count: count, usage: { total_tokens: tokens } } }));
    };
    save(1, 'first', 1, 100); save(2, 'replan', 2, null); save(3, 'replacement', 1, 30); save(4, 'unrelated', 8, 500); save(5, 'first', 5, 500, 'other');
    const prep = current as unknown as import('../src/contracts/precision-agent.js').PrecisionBuildPreparation;
    const list = [old, current, old, foreign] as unknown as import('../src/contracts/precision-agent.js').PrecisionBuildPreparation[];
    const summary = await precisionWorkUsage(root, work, () => { throw Error(); }, () => prep, () => list);
    assert.equal(summary.rows.length, 1);
    assert.equal(summary.rows[0].stage, '构建准备');
    assert.equal(summary.rows[0].requests, 4);
    assert.equal(summary.rows[0].total.known, 130);
    assert.equal(summary.rows[0].total.unknown_requests, 2);
    assert.equal(summary.missing_records, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('old preparations expose incomplete history and do not infer missing operation identities', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-build-usage-'));
  try {
    const dir = path.join(root, 'model-usage'); fs.mkdirSync(dir);
    const control = { database_id: 'db', data_root_id: 'root' };
    const work = { work_id: 'work', project_id: 'project', control_identity: control, build_attempt: 1, build_preparation_id: 'current', items: [] } as unknown as PrecisionWork;
    const prep = { preparation_id: 'current', work_id: 'work', project_id: 'project', control_identity: control, model_operation_id: 'last' } as unknown as import('../src/contracts/precision-agent.js').PrecisionBuildPreparation;
    for (const [number, operation] of [[1, 'last'], [2, 'lost']] as const) {
      const id = `${String(number).repeat(8)}-1111-4111-8111-111111111111`;
      fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ stage: 'BUILD_PLANNING', project_id: 'project', operation_id: operation, observation: { request_count: 1 } }));
    }
    const result = await precisionWorkUsage(root, work, () => { throw Error(); }, () => prep, () => [prep]);
    assert.equal(result.rows[0].requests, 1);
    assert.equal(result.rows[0].total.unknown_requests, 1);
    assert.equal(result.missing_records, 2, 'history and replaced preparation identities are separately incomplete');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
