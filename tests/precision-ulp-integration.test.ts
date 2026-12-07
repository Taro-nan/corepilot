import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { loadOptimizationConfig } from '../src/config/optimization-config.js';
import { writePrecisionWorkReport } from '../src/application/precision-work-planning.js';
import { TestingStore } from '../src/storage/testing-store.js';
import type { PrecisionWork } from '../src/contracts/precision-agent.js';
import { createTestingFixture, testingPlanRef, waitTestingPreparation } from './testing-fixture.js';
import { startWebFixture } from './web-fixture.js';

function requestInput(value: unknown) {
  const request = value as { messages: Array<{ role: string; content: string | Array<{ text?: string }> }> };
  const content = request.messages.find(message => message.role === 'user')!.content;
  return JSON.parse(typeof content === 'string' ? content : content.map(part => part.text ?? '').join(''));
}

test('analysis and work report reject an invented ULP and let the model correct it using recorded facts', { timeout: 30000 }, async () => {
  const testing = createTestingFixture({ inputHook: true, oldInputPreflightRunner: true });
  let taskId = '', analysisCalls = 0, reportCalls = 0;
  const web = await startWebFixture({ testingService: testing.service, analysisRequest: async () => {}, precisionWorkReport: true,
    precisionModelReply: async (stage, body) => {
      const call = stage === 'analysis' ? ++analysisCalls : ++reportCalls;
      if (call > 1) assert.match(JSON.stringify(body.messages), /量化 ULP 只能引用/);
      const statement = `${stage === 'report' ? taskId + ' ' : ''}case-1 最大 ${call === 1 ? '1ULP' : '6 ULP'}`;
      return stage === 'analysis'
        ? { name: 'submit_testing_analysis', args: { interpretation: statement, possible_causes: '原因待查', next_checks: '核对记录' } }
        : { name: 'submit_precision_work_report', args: { report: `cblas_saxpy ${statement}` } };
    } });
  try {
    const project = web.projects.add({ name: 'ULP fixture', repository_root: web.repo, config_path: web.configPath });
    const control = web.controlIdentity.current();
    const task = await testing.service.start({ machine_id: testing.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness',
      candidate: await testing.binary('candidate'), baseline: await testing.binary('baseline'), analysis_project_id: project.project_id },
      { controlIdentity: control, requestId: 'ulp-integration' });
    taskId = task.task_id;
    const prepared = await waitTestingPreparation(testing.service, taskId);
    assert.equal(prepared.input_preflight, 'UNAVAILABLE_RUNNER');
    const capture = (values: number[]) => {
      const bytes = Buffer.alloc(values.length * 4); values.forEach((bits, index) => bytes.writeUInt32LE(bits, index * 4));
      return { name: 'y', dtype: 'f32', byte_order: 'little', size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'), base64: bytes.toString('base64') };
    };
    const rows = (['CANDIDATE', 'BASELINE'] as const).map(role => {
      const row = testing.measurement(prepared, { kind: 'CORRECTNESS_CASE', role, subject_id: 'case-1', sample_index: null, value: 'PASS', unit: null });
      row.domain_payload.evaluator_binary_identity = { sha256: 'f'.repeat(64) };
      row.domain_payload.precision_call = { schema_version: 1, api: 'cblas_saxpy', arguments: [], input_buffers: [],
        output_buffers: [capture((role === 'CANDIDATE' ? [0, 0, 4, 6, 2, 3] : [0, 0, 0, 0, 0, 0]).map(n => 0x3f800000 + n))], return_value: null };
      return row;
    });
    testing.setMeasurements(rows); testing.setStatus('SUCCEEDED');
    const details = await testing.service.get(taskId);
    assert.equal(details.summary.input_preflight, 'UNAVAILABLE_RUNNER');
    assert.equal(details.summary.cross_library_correctness?.cases?.[0].ulp?.status, 'AVAILABLE');
    assert.equal((details.summary.cross_library_correctness?.cases?.[0].ulp as { max_distance: string }).max_distance, '6');
    const config = loadOptimizationConfig(project.config_path).config;
    const analysis = await testing.service.analyze(taskId, config, control);
    assert.equal(analysis.interpretation, 'case-1 最大 6 ULP');
    assert.equal(analysisCalls, 2);
    assert.match(JSON.stringify(web.modelRequests.precisionBodies[0]), /max_distance.*6/);
    assert.equal(requestInput(web.modelRequests.precisionBodies[0]).input_preflight, 'UNAVAILABLE_RUNNER');
    const work = { work_id: 'a'.repeat(64), project_id: project.project_id, machine_id: 'fixture', source_commit: null,
      model: config.model.model_id, baseline_asset_ids: ['base'], items: [{ mapping_id: 'm', function_name: 'cblas_saxpy', phase: 'COMPLETED',
        results: { base: { task_id: taskId, execution_status: 'SUCCEEDED', summary: details.summary, analysis } } }] } as unknown as PrecisionWork;
    work.report_revision = { request_id: 'revision-1', feedback: '请核对两个误差指标的口径' };
    work.report_history = [{ text: '## 测试记录\n旧的确定性表格\n\n## 模型分析\n\n旧的模型报告', model: 'previous', created_at: '' }];
    const report = await writePrecisionWorkReport({ dataDir: web.dataDir, config, work, testing: testing.service, progress: () => {} });
    assert.match(report, /case-1 最大 6 ULP/);
    assert.doesNotMatch(report, /case-1 最大 1 ULP/);
    assert.equal(reportCalls, 2);
    assert.match(JSON.stringify(web.modelRequests.precisionBodies[2]), /max_distance.*6/);
    assert.match(report, /当前 Runner 未执行输入预检/);
    assert.equal(requestInput(web.modelRequests.precisionBodies[2]).items[0].results[0].input_preflight, 'UNAVAILABLE_RUNNER');
    assert.equal(requestInput(web.modelRequests.precisionBodies[2]).report_feedback, '请核对两个误差指标的口径');
    assert.equal(requestInput(web.modelRequests.precisionBodies[2]).previous_model_report.text, '旧的模型报告');
    assert.equal(requestInput(web.modelRequests.precisionBodies[2]).previous_model_report.truncated, false);
    assert.match(JSON.stringify(web.modelRequests.precisionBodies[2]), /超限元素数/);
    const taskStore = new TestingStore(testing.options.dataDir);
    taskStore.saveAnalysis(taskId, { ...analysis, interpretation: 'case-1 最大 1 ULP', facts_digest: undefined }, true);
    const historical = testing.service.localDetails(taskId);
    assert.equal(historical.analysis, null);
    assert.match(historical.analysis_stale_reason ?? '', /ULP/);
    assert.equal(taskStore.analysis(taskId)?.interpretation, 'case-1 最大 1 ULP');
    const workStore = new TestingStore(web.dataDir);
    const oldReport = `cblas_saxpy ${taskId} case-1 最大 1 ULP`;
    workStore.createPrecisionWork({ ...work, control_identity: control, report: { text: oldReport, model: 'old', created_at: '' } });
    assert.match(web.precisionAgent.getWork(work.work_id, control).report_warning ?? '', /ULP/);
    assert.equal(workStore.precisionWork(work.work_id).report?.text, oldReport);
  } finally { await web.close(); testing.close(); }
});
