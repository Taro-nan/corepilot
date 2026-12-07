import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { planPrecisionWork, writePrecisionWorkReport } from '../src/application/precision-work-planning.js';
import { loadOptimizationConfig } from '../src/config/optimization-config.js';
import type { PrecisionInventory, PrecisionMapping, PrecisionWork } from '../src/contracts/precision-agent.js';
import type { TestingSummary } from '../src/contracts/testing.js';
import type { TestingService } from '../src/application/testing-service.js';
import { startWebFixture, type ValidationFixtureRequest } from './web-fixture.js';

function contentText(content: unknown): string {
  return typeof content === 'string' ? content : Array.isArray(content) ? content.map(item => item.text ?? '').join('') : '';
}

function userInput(body: ValidationFixtureRequest) {
  const message = body.messages.find(item => item.role === 'user')!;
  return JSON.parse(contentText(message.content));
}

function latestToolResult(body: ValidationFixtureRequest) {
  const message = body.messages.findLast(item => item.role === 'tool')!;
  return JSON.parse(contentText(message.content));
}

test('overall planning retains verified source quotations and leaves semantics pending', async () => {
  const requests: ValidationFixtureRequest[] = [];
  const group = (focus: string) => [{ title: '数值验证', rationale: '使用非对称输入核对接口。',
    interfaces: [{ mapping_id: 'mapping', focus }] }];
  const quote = 'out[0] = right[0] - left[0];';
  const unrelated = 'out[0] = left[0] - right[0];';
  const comment = 'alpha[0] - beta[0]';
  const indexed = 'out[1] = array[0] - array[1];';
  const model = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ValidationFixtureRequest & { model: string };
      requests.push(body);
      const step = requests.length;
      const name = step === 2 || step === 3 || step === 8 ? 'inspect_selected_interface' : 'submit_precision_work_plan';
      const args = step === 2 ? { mapping_id: 'mapping', path: '../other.c', start_line: 1 }
        : step === 3 || step === 8 ? { mapping_id: 'mapping', path: 'src/calculate.c', start_line: 1 }
        : { comparison_method: step === 7 ? '以 |candidate - baseline| 检查跨库误差。' : '两侧使用相同输入并核对独立参考。', pending_checks: [],
          groups: group(step === 6 ? '使用 alpha 与 beta 的非对称输入核对方向。' : '用非对称输入区分不同操作数顺序。'),
          ...(step === 1 || step === 4 || step === 5 || step === 6 ? { semantic_evidence: [{ mapping_id: 'mapping',
            path: step === 5 ? 'src/missing.c' : 'src/calculate.c', quote: step === 4 ? 'not in the pinned source' : step === 5 ? comment : quote }] } : {}) };
      response.setHeader('content-type', 'text/event-stream');
      response.write(`data: ${JSON.stringify({ id: `plan-${step}`, model: body.model, choices: [{ index: 0,
        delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call-${step}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 50, completion_tokens: 25, total_tokens: 75 }, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      response.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve));
  const address = model.address(); assert.ok(address && typeof address === 'object');
  const f = await startWebFixture();
  try {
    fs.mkdirSync(path.join(f.repo, 'src'));
    fs.writeFileSync(path.join(f.repo, 'src', 'calculate.c'), `void other(const int *left, const int *right, int *out) {\n  ${unrelated}\n}\n` +
      `void calculate(const int *left, const int *right, int *out, const int *array) {\n  // Not evidence of an operation: ${comment}\n  ${quote}\n  ${indexed}\n}\n`);
    fs.writeFileSync(path.join(f.repo, 'include', 'calculate.h'), '// calculate(int bogus);\nvoid calculate(const int *left, const int *right, int *out, const int *array);\n');
    f.git('add', '.'); f.git('commit', '-m', 'fixture directional behavior');
    const commit = f.git('rev-parse', 'HEAD');
    // Dirty working-tree changes must not become evidence for the pinned plan.
    fs.writeFileSync(path.join(f.repo, 'src', 'calculate.c'), 'void calculate(void) { /* different uncommitted body */ }\n');
    const project = f.projects.add({ name: 'Plan semantics', repository_root: f.repo, config_path: f.configPath, source_branch: 'main' });
    const config = loadOptimizationConfig(f.configPath).config;
    config.model.endpoint = `http://127.0.0.1:${address.port}/v1`;
    const inventory = { entries: [
      { entry_id: 'source', header: 'include/calculate.h', evidence: [{ source: 'REPOSITORY_INSPECTION', path: 'include/calculate.h', detail: 'src/calculate.c' }] },
      { entry_id: 'baseline', signature: 'void calculate(const int *left, const int *right, int *out);', evidence: [] },
    ] } as unknown as PrecisionInventory;
    const mapping = { mapping_id: 'mapping', label: 'calculate', members: [
      { entry_id: 'source', function_name: 'calculate', library_name: 'source' },
      { entry_id: 'baseline', function_name: 'calculate', library_name: 'baseline', asset_id: 'baseline' },
    ] } as unknown as PrecisionMapping;
    const work = { work_id: 'plan-work', project_id: project.project_id, machine_id: 'machine', model: config.model.model_id,
      source_commit: commit, baseline_asset_ids: ['baseline'], test_goal: '例子假设 left-right，请检查源码确认操作数顺序。',
      items: [{ mapping_id: 'mapping', function_name: 'calculate', results: {} }] } as unknown as PrecisionWork;
    const progress: string[] = [];
    const input = { dataDir: f.dataDir, project, config, inventory, mappings: [mapping], work, progress: (message: string) => progress.push(message) };
    const sourced = await planPrecisionWork(input);
    assert.equal(requests.length, 6);
    assert.match(JSON.stringify(requests[1].messages), /inspected source excerpt/);
    assert.match(JSON.stringify(requests[2].messages), /not a recorded implementation/);
    assert.match(JSON.stringify(requests[3].messages), /right\[0\] - left\[0\]/);
    assert.doesNotMatch(JSON.stringify(requests[3].messages), /different uncommitted body/);
    assert.match(JSON.stringify(requests[4].messages), /inspected source excerpt/);
    assert.match(JSON.stringify(requests[5].messages), /inspected source excerpt/);
    assert.match(JSON.stringify(requests[0].messages), /整体方案只描述比较和检查方法/);
    assert.equal(sourced.groups[0].focus?.mapping, '使用 alpha 与 beta 的非对称输入核对方向。');
    assert.ok(sourced.details.pending_checks.some(item => item.includes('src/calculate.c') && item.includes(quote) && item.includes('仅证明来源')));
    const observations = userInput(requests[0]).selected_interfaces[0].observations;
    assert.deepEqual(observations[0].declarations, ['void calculate(const int *left, const int *right, int *out, const int *array);']);
    assert.match(observations[0].declaration_scope, /not established/);
    assert.ok(progress.some(message => /固定源码.*src\/calculate\.c:1.*SHA-256/.test(message)));
    const unresolved = await planPrecisionWork(input);
    assert.equal(requests.length, 7);
    assert.match(unresolved.details.comparison_method, /candidate - baseline/);
    assert.match(unresolved.groups[0].focus?.mapping ?? '', /区分/);
    assert.ok(unresolved.details.pending_checks.some(item => /待依据固定实现|待验证假设/.test(item)));
    const binary = await planPrecisionWork({ ...input, work: { ...work, candidate_asset_id: 'baseline', baseline_asset_ids: ['other'] } });
    assert.equal(requests.length, 9);
    assert.match(JSON.stringify(requests[8].messages), /not a recorded implementation/);
    assert.ok(binary.details.pending_checks.some(item => /待依据固定实现|待验证假设/.test(item)));
  } finally {
    await f.close();
    await new Promise<void>(resolve => model.close(() => resolve()));
  }
});

test('report revisions send bounded case previews and can page each baseline on demand', async () => {
  let calls = 0;
  const f = await startWebFixture({ precisionWorkReport: true, precisionModelReply: async (_stage, body) => {
    calls++;
    if (calls === 1) {
      const input = userInput(body);
      const comparison = input.items[0].results[0].comparison;
      assert.equal(comparison.case_count, 40);
      assert.equal(comparison.cases.length, 3);
      assert.equal(comparison.cases_truncated, true);
      assert.deepEqual(comparison.evidence_summary, { cases_with_evidence: 1, cases_without_evidence: 39,
        cases_with_recorded_region: 1, cases_with_extent_but_no_region: 0, cases_without_extent: 39,
        return_comparisons: [{ kind: 'status', status: 'DIFFERENT', cases: 1 }], cases_without_return_comparison: 39 });
      assert.deepEqual(comparison.cases.slice(0, 2).map((item: { status: string }) => item.status), ['DIFFERENT', 'UNVERIFIED']);
      const evidence = comparison.cases[2].evidence;
      assert.equal(evidence.extent.total_buffers, 200);
      assert.equal(evidence.extent.buffers_truncated, true);
      assert.equal(evidence.extent.buffers.length, 4);
      assert.deepEqual(evidence.extent.buffers[0].region, { offset_bytes: 4, row_bytes: 8, row_stride_bytes: 16, rows: 2 });
      assert.equal(evidence.finite_float_pairs, 200);
      assert.equal(evidence.nonfinite_float_pairs, 1);
      assert.equal(evidence.special_values.candidate.nan, 1);
      assert.deepEqual(evidence.return_comparison, { kind: 'status', status: 'DIFFERENT', reason: 'different status',
        candidate: '1', baseline: '0', candidate_meaning: 'failure', baseline_meaning: 'success' });
      assert.equal(input.previous_model_report.text, '已有分析');
      assert.equal(input.report_feedback, '修正措辞');
      return { name: 'read_interface_results', args: { mapping_id: 'mapping' } };
    }
    if (calls === 2) {
      const result = latestToolResult(body);
      assert.equal(result.next_asset_id, 'second');
      assert.equal(result.results.first.case_evidence_index.cases.length, 6);
      assert.equal(result.results.first.case_evidence_index.next_case_offset, 6);
      assert.match(result.results.first.case_evidence_index.cases[0].details_omitted, /read_precision_record/);
      assert.ok(JSON.stringify(result).length < 15000, 'a large case cannot flood the model context');
      assert.ok(!JSON.stringify(result).includes('unrelated historical attempt'));
      return { name: 'read_interface_results', args: { mapping_id: 'mapping', asset_id: 'first', case_offset: 6 } };
    }
    if (calls === 3) {
      const result = latestToolResult(body);
      assert.equal(result.results.first.case_evidence_index.cases[0].case_id, 'case-6');
      return { name: 'read_interface_results', args: { mapping_id: 'mapping', asset_id: 'second' } };
    }
    const result = latestToolResult(body);
    assert.equal(result.results.second.task_id, 'task-second');
    assert.equal(result.next_asset_id, null);
    return { name: 'submit_precision_work_report', args: { report: 'kernel：保留已有分析并修正措辞。' } };
  } });
  try {
    const project = f.projects.add({ name: 'Report evidence', repository_root: f.repo, config_path: f.configPath });
    const config = loadOptimizationConfig(project.config_path).config;
    const cases = Array.from({ length: 40 }, (_, i) => ({ case_id: `case-${i}`,
      status: i === 15 ? 'DIFFERENT' as const : i === 16 ? 'UNVERIFIED' as const : 'MATCH' as const,
      reason: 'recorded comparison', max_abs_error: i,
      ...(i === 0 ? { evidence: { extent: { buffers: Array.from({ length: 200 }, (_, n) => ({ name: `buffer-${n}`, dtype: 'f32', size_bytes: 32, compared_elements: 4,
        ...(n === 0 ? { region: { offset_bytes: 4, row_bytes: 8, row_stride_bytes: 16, rows: 2 } } : {}) })) },
        finite_float_pairs: 200, nonfinite_float_pairs: 1,
        special_values: { candidate: { nan: 1, positive_infinity: 0, negative_infinity: 0, positive_zero: 0, negative_zero: 0 },
          baseline: { nan: 0, positive_infinity: 0, negative_infinity: 0, positive_zero: 0, negative_zero: 0 } },
        return_comparison: { kind: 'status' as const, status: 'DIFFERENT' as const, reason: 'different status',
          candidate: '1', baseline: '0', candidate_meaning: 'failure', baseline_meaning: 'success' } } } : {}) }));
    const correctness = { status: 'PASSED' as const, planned: 40, passed: 40, failed: 0, missing: [], invalid: [] };
    const summary: TestingSummary = { correctness, baseline_correctness: correctness,
      cross_library_correctness: { status: 'DIFFERENT', reason: 'different cases', cases },
      performance: { status: 'NOT_REQUESTED', planned: 0, measured: 0, speedup: null, interval: null, issues: [] },
      comparisons: [], conclusion_scope: 'fixture' };
    const snapshots = new Map(['first', 'second'].map(asset => [`task-${asset}`, {
      task: { task_id: `task-${asset}`, input_preflight: 'PLANNED', plan: { cases, correctness: {} } },
      summary, measurements: [], analysis: { interpretation: '已有分析', possible_causes: '', next_checks: '' },
    }]));
    const testing = { localDetails: (id: string) => snapshots.get(id)!, precisionCapture: () => Buffer.alloc(0) } as unknown as Pick<TestingService, 'localDetails' | 'precisionCapture'>;
    const work = { work_id: 'work', project_id: project.project_id, machine_id: 'machine', model: config.model.model_id,
      source_commit: null, baseline_asset_ids: ['first', 'second'], report_revision: { request_id: 'r', feedback: '修正措辞' },
      report_history: [{ text: '## 测试记录\nold\n\n## 模型分析\n\n已有分析', model: 'old', created_at: '' }],
      items: [{ mapping_id: 'mapping', function_name: 'kernel', phase: 'COMPLETED', message: 'done',
        attempt_history: [{ reason: 'unrelated historical attempt' }],
        results: Object.fromEntries(['first', 'second'].map(asset => [asset, { task_id: `task-${asset}`, execution_status: 'SUCCEEDED', summary }])) }] } as unknown as PrecisionWork;
    const report = await writePrecisionWorkReport({ dataDir: f.dataDir, config, work, testing, progress: () => {} });
    assert.match(report, /kernel/);
    assert.equal(calls, 4);
  } finally { await f.close(); }
});

test('a long report revision continues after its existing preview without resending it', async () => {
  let calls = 0;
  const previous = 'x'.repeat(11999) + '😀 tail';
  const f = await startWebFixture({ precisionWorkReport: true, precisionModelReply: async (_stage, body) => {
    if (++calls === 1) {
      const report = userInput(body).previous_model_report;
      assert.equal(report.text.length, 11999);
      assert.equal(report.next_offset, 11999);
      assert.equal(report.truncated, true);
      return { name: 'read_previous_work_report', args: {} };
    }
    const page = latestToolResult(body);
    assert.equal(page.offset, 11999);
    assert.equal(page.record, '😀 tail');
    assert.equal(page.next_offset, null);
    return { name: 'submit_precision_work_report', args: { report: 'kernel：已修订。' } };
  } });
  try {
    const project = f.projects.add({ name: 'Long report revision', repository_root: f.repo, config_path: f.configPath });
    const config = loadOptimizationConfig(project.config_path).config;
    const work = { work_id: 'work', project_id: project.project_id, machine_id: 'machine', model: config.model.model_id,
      baseline_asset_ids: [], report_revision: { request_id: 'r', feedback: '修正措辞' },
      report_history: [{ text: previous, model: 'old', created_at: '' }],
      items: [{ mapping_id: 'mapping', function_name: 'kernel', phase: 'FAILED', message: 'no results', results: {} }] } as unknown as PrecisionWork;
    assert.match(await writePrecisionWorkReport({ dataDir: f.dataDir, config, work, progress: () => {} }), /kernel/);
    assert.equal(calls, 2);
  } finally { await f.close(); }
});
