import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SqliteTaskStore } from '../src/storage/sqlite-task-store.js';
import { OptimizationRuntime } from '../src/core/optimization-runtime.js';
import { OptimizationWorkflowService } from '../src/workflow/optimization-workflow-service.js';
import { initialOptimizationWorkflowRecord, SqliteOptimizationWorkflowStore } from '../src/workflow/optimization-workflow.js';
import { buildOptimizationReport, renderOptimizationReport } from '../src/report/optimization-report.js';
import { writeOptimizationReport } from '../src/report/write-report.js';
import { TaskHost } from '../src/core/task-host.js';
import { TEST_ACCESS_TOKEN, testAuthorization, fixtureAccountService } from './auth-fixture.js';
import { createHttpServer } from '../src/http/server.js';
import { ApiClient, ApiClientError } from '../src/client/api-client.js';
import { loadOptimizationConfig } from '../src/config/optimization-config.js';
import { checkOptimization } from '../src/workflow/check-optimization.js';
import { hypothesisProposal } from './hypothesis-fixture.js';

function fixture(store: SqliteTaskStore) {
  const runtime = new OptimizationRuntime(store);
  const task = runtime.createTask({ workflowId: 'workflow:report', target: { kind: 'kernel', name: 'example', scope: {} },
    sourceBaseline: { id: 'git:base' }, performanceBaseline: { id: 'binary:base' }, evaluator: { id: 'evaluator:report' }, declaredContext: { cpu_set: '0' } });
  const hypothesis = runtime.proposeHypothesis({ taskId: task.task_id, parentHypothesisId: null, proposal: hypothesisProposal(), agentIdentity: { model: 'fixture-model' } });
  store.createCandidate({ schema_version: 1, candidate_id: 'candidate:report', task_id: task.task_id, hypothesis_id: hypothesis.hypothesis_id,
    parent_candidate_id: null, sequence: 1, status: 'FROZEN', source: { repository: '/source', commit: '123', tree: '456', archive_sha256: '789', changed_files: [{ path: 'kernel.c', before_sha256: 'before', after_sha256: 'after' }] },
    hypothesis: hypothesis.description, development_findings: null, agent_identity: { model: 'fixture-model' }, created_at: new Date().toISOString() });
  const e = runtime.startExperiment({ taskId: task.task_id, candidateId: 'candidate:report', type: 'FORMAL_EVALUATION' });
  store.saveExperiment({ ...e, status: 'SUCCEEDED', validity: 'INVALID', failure_category: 'INVALID_EXPERIMENT',
    evaluation: { build: 'PASSED', correctness: 'INCOMPLETE', performance: 'NOT_EXECUTED', correctness_coverage: { planned: 2, executed: 1, passed: 1, failed: 0, complete: false } } });
  store.appendCommandExecution({ schema_version: 1, command_execution_id: 'command:report', experiment_id: e.experiment_id, evaluator: null,
    step: 'CORRECTNESS', sequence: 1, command: 'node', args: ['test.js'], cwd: '/source', start_time: e.created_at, end_time: e.created_at,
    duration_ms: 10, exit_code: 0, stdout: '```\nBearer do-not-export\napi_key=hidden-secret', stderr: 'missing case', timeout_ms: 1000, timed_out: false, cancelled: false });
  store.appendMeasurement({ schema_version: 1, measurement_id: 'measurement:report', experiment_id: e.experiment_id, evaluator: null,
    kind: 'PERFORMANCE_SAMPLE', role: 'BASELINE', subject_id: 'tiny', sample_index: 0, value: 12, unit: 'ns', validity: 'INVALID', domain_payload: {}, recorded_at: e.created_at });
  const w = initialOptimizationWorkflowRecord('workflow:report', { functionName: 'example', entryFile: null, repositoryRoot: '/source', configPath: '/config', enablePerformance: true });
  w.optimization_task_id = task.task_id;
  w.status = 'FAILED';
  w.error = 'incomplete evidence';
  new SqliteOptimizationWorkflowStore(store).save(w);
  return w;
}

test('reports persisted facts after restart, retains invalid zero-exit evidence and redacts diagnostic credentials', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'phyopt-report-'));
  let store = new SqliteTaskStore(path.join(root, 'db.sqlite')); store.init();
  const w = fixture(store); store.close();
  store = new SqliteTaskStore(path.join(root, 'db.sqlite')); store.init();
  try {
    const report = buildOptimizationReport(w, store);
    const markdown = renderOptimizationReport(report);
    assert.equal(report.experiments[0].experiment.status, 'SUCCEEDED');
    assert.equal(report.experiments[0].experiment.validity, 'INVALID');
    assert.equal(report.experiments[0].experiment.evaluation?.correctness, 'INCOMPLETE');
    assert.equal(report.experiments[0].measurements[0].unit, 'ns');
    assert.equal(report.candidates[0].approval, null);
    assert.match(markdown, /INVALID/); assert.match(markdown, /INCOMPLETE/);
    assert.match(markdown, /missing case/); assert.match(markdown, /before/);
    assert.match(markdown, /无领域批准记录/); assert.match(markdown, /置信区间/);
    assert.doesNotMatch(JSON.stringify(report), /do-not-export|hidden-secret/);
    assert.match(store.listCommandExecutions(report.experiments[0].experiment.experiment_id)[0].stdout, /do-not-export/);
    const old = buildOptimizationReport({ ...w, optimization_task_id: undefined }, store);
    assert.equal(old.task, null); assert.match(renderOptimizationReport(old), /尚无实验记录/);
  } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('real HTTP API can list workflows and export the same report without approving it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'phyopt-report-api-'));
  const store = new SqliteTaskStore(path.join(root, 'db.sqlite')); store.init();
  const w = fixture(store);
  const host = new TaskHost(store);
  await host.start();
  const service = new OptimizationWorkflowService({ store, transportFactory: () => { throw new Error('reporting must not execute'); } });
  const server = createHttpServer(host, { host: '127.0.0.1', port: 0, workflowService: service, auth: await fixtureAccountService(store, root), accessToken: TEST_ACCESS_TOKEN });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}`;
  const api = new ApiClient(url, { token: TEST_ACCESS_TOKEN });
  try {
    assert.equal((await api.listOptimizationWorkflows()).workflows[0].workflow_id, w.workflow_id);
    await assert.rejects(api.getOptimizationReport('absent'), (error: unknown) => error instanceof ApiClientError && error.status === 404);
    assert.equal((await fetch(`${url}/v1/workflows?limit=1000`, { headers: testAuthorization })).status, 400);
    // Reporting must work without the original configuration file present.
    const exported = await writeOptimizationReport(path.join(root, 'CLI 报告'), await api.getOptimizationReport(w.workflow_id));
    const saved = JSON.parse(fs.readFileSync(exported.json, 'utf8'));
    assert.equal(saved.workflow.workflow_id, w.workflow_id);
    assert.equal(saved.experiments[0].experiment.validity, 'INVALID');
    assert.match(fs.readFileSync(exported.markdown, 'utf8'), /INVALID/);
    assert.equal(saved.workflow.status, 'FAILED');
    assert.equal(service.get(w.workflow_id)?.status, 'FAILED');
    assert.equal(store.getCandidateApproval('candidate:report'), null);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve())); await host.stop(); fs.rmSync(root, { recursive: true, force: true });
  }
});
