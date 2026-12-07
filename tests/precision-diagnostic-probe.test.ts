import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { diagnosticProbePlan, DIAGNOSTIC_WRAPPER } from '../src/application/precision-diagnostic-probe.js';
import { TestingService } from '../src/application/testing-service.js';
import { PrecisionAgentService } from '../src/application/precision-agent-service.js';
import { TestingStore } from '../src/storage/testing-store.js';
import { startWebFixture } from './web-fixture.js';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const task = () => ({ task_id: 'testing:original', input: { api_selection: { candidate: 'candidate_api', baseline: 'baseline_api' } },
  plan: { test_plan: {} }, workspace: { run_root: '/workspace/original' }, machine: { runner_store_instance_id: 'store', hardware: { machine_identity_sha256: 'machine-hash' } },
  subjects: { candidate: { artifact_path: '/workspace/candidate.so', artifact_sha256: sha('candidate'), library_paths: ['/workspace'], dependencies: [] },
    baseline: { artifact_path: '/workspace/baseline.so', artifact_sha256: sha('baseline'), library_paths: ['/workspace'], dependencies: [] } },
  execution: { status: 'FAILED' } });
const control = { database_id: '11111111-1111-4111-8111-111111111111', data_root_id: '22222222-2222-4222-8222-222222222222' };

test('diagnostic plan binds original libraries and is explicitly development-only', () => {
  const input = task();
  const request = { hypothesis: 'Check the returned values', python_code: 'print("probe")' };
  const plan = diagnosticProbePlan(input as never, control, 'precision-probe:11111111-1111-4111-8111-111111111111', request);
  assert.equal(plan.experiment.declared_context.formal_evidence, false);
  assert.equal(plan.experiment.declared_context.classification, 'PRECISION_DIAGNOSTIC_ONLY');
  assert.equal(plan.steps.length, 2);
  const args = JSON.parse(plan.steps[1].command.args[2]);
  assert.deepEqual(args.roles.map((role: { role: string }) => role.role), ['CANDIDATE', 'BASELINE']);
  assert.equal(args.roles[0].sha256, sha('candidate'));
  assert.equal(args.code, request.python_code);
  input.subjects.baseline.artifact_sha256 = '';
  assert.throws(() => diagnosticProbePlan(input as never, control, 'precision-probe:11111111-1111-4111-8111-111111111111', request));
});

test('wrapper runs both roles separately and detects changed artifacts', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-probe-test-'));
  try {
    const a = path.join(root, 'a.so'), b = path.join(root, 'b.so');
    fs.writeFileSync(a, 'candidate'); fs.writeFileSync(b, 'baseline');
    const roles = [{ role: 'CANDIDATE', path: a, sha256: sha('candidate'), dependencies: [], library_paths: [], api: 'a' },
      { role: 'BASELINE', path: b, sha256: sha('baseline'), dependencies: [], library_paths: [], api: 'b' }];
    const execute = (dir: string, code: string) => {
      const result = spawnSync('python', ['-c', DIAGNOSTIC_WRAPPER, JSON.stringify({ probe_dir: path.join(root, dir), code, hypothesis: 'test', roles })], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout);
    };
    const output = execute('clean', 'import os; print(os.environ["COREPILOT_DIAGNOSTIC_ROLE"])');
    assert.equal(output.classification, 'DEVELOPMENT_DIAGNOSTIC_ONLY');
    assert.deepEqual(output.results.map((x: { stdout: { text: string } }) => x.stdout.text.trim()), ['CANDIDATE', 'BASELINE']);
    const changed = execute('changed', 'import os; open(os.environ["COREPILOT_DIAGNOSTIC_LIBRARY"],"w").write("changed")');
    assert.equal(changed.results[0].status, 'ARTIFACT_CHANGED');
    assert.equal(changed.results.length, 1);
    assert.equal(fs.readFileSync(a, 'utf8'), 'candidate');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('an old Runner exit 132 without an attributable command suppresses diagnostic reproduction', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-probe-132-'));
  try {
    const service = new TestingService({ dataDir: root, projects: { get: () => { throw new Error('unused'); } },
      machines: { resolve: () => { throw new Error('diagnostic unexpectedly opened a connection'); } } });
    const original = { ...task(), request_control_identity: control, execution: { status: 'FAILED', failure: {
      code: 'COMMAND_FAILED', stage: 'CORRECTNESS', message: 'command exited with 132' } } };
    service.get = async () => ({ task: original, summary: {}, commands: [], status: { queue: { released_at: 'now' } } } as never);
    await assert.rejects(service.runPrecisionDiagnostic(original.task_id, { hypothesis: 'inspect prior failure', python_code: 'print(1)' },
      control, new AbortController().signal), /SIGILL.*132/);
    assert.equal(fs.existsSync(path.join(root, 'testing', 'precision-probes')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('pausing a diagnostic cancels only its pinned experiment and reconciles uncertain cancellation before resuming repair', async t => {
  const f = await startWebFixture();
  try {
    f.precisionAgent.stopBackground();
    const project = f.projects.add({ name: 'Diagnostic pause', repository_root: f.repo, config_path: f.configPath });
    const identity = f.controlIdentity.current(), workId = 'c'.repeat(64), repairId = 'd'.repeat(64);
    const original = { ...task(), task_id: 'testing:11111111-1111-8111-8111-111111111111', request_control_identity: identity,
      input: { ...task().input, machine_id: 'machine', candidate: { kind: 'binary', asset_id: 'candidate' }, baseline: { kind: 'binary', asset_id: 'base' } } };
    const submitted = Promise.withResolvers<void>(), allowSubmissionReply = Promise.withResolvers<void>();
    let remoteStatus = 'UNKNOWN', released = false, experiment = '', submissions = 0;
    const cancellations: string[] = [];
    const machine = { runner: { token: 'fixture-token' } };
    const runner = { bindStoreIdentity: () => {}, probe: async () => ({ health: { store_instance_id: 'store', capabilities: { exclusive_queue: 1 } }, machine: { machine_identity_sha256: 'machine-hash' } }),
      submitExperiment: async () => { submissions++; submitted.resolve(); await allowSubmissionReply.promise; },
      cancelExperiment: async (id: string) => { cancellations.push(id); throw new Error('lost cancellation response'); },
      getExperiment: async (id: string) => ({ experiment_id: id, task_id: original.task_id, status: remoteStatus,
        queue: { released_at: released ? 'now' : null } }) };
    const testing = new TestingService({ dataDir: f.dataDir, projects: f.projects, machines: { resolve: () => machine as never } });
    testing.localDetails = () => ({ task: original, measurements: [], commands: [], status: { queue: { released_at: 'now' } } } as never);
    testing.get = async () => testing.localDetails(original.task_id);
    const client = testing as unknown as { connection: () => unknown; runnerForExistingTask: () => unknown };
    client.connection = () => machine; client.runnerForExistingTask = () => runner;
    const store = new TestingStore(f.dataDir);
    store.saveTask(original as never);
    const service = new PrecisionAgentService(f.dataDir, f.projects, testing);
    const worker = service as unknown as { advanceRepair: (id: string) => Promise<void>; preparationConfiguration: () => string;
      preparationControl: () => typeof identity; checkWorkIdentity: () => Promise<void> };
    worker.preparationControl = () => identity; worker.checkWorkIdentity = async () => {}; worker.preparationConfiguration = () => 'config';
    const selection = { inventory_id: 'i', mapping_id: 'm', asset_ids: ['candidate', 'base'], baseline_asset_ids: ['base'], candidate_asset_id: 'candidate' };
    store.createPrecisionWork({ schema_version: 1, work_id: workId, request_id: 'batch', input_digest: 'input', control_identity: identity,
      project_id: project.project_id, machine_id: 'machine', branch: 'main', source_commit: null, configuration_digest: 'config', inventory_digest: 'digest',
      ...selection, asset_digests: {}, model: 'fixture', approved_at: 'now', phase: 'RUNNING', message: '', events: [], created_at: '', updated_at: '',
      items: [{ mapping_id: 'm', function_name: 'kernel', phase: 'RUNNING', message: '', task_ids: { base: original.task_id },
        repair_ids: { base: repairId }, analysis: {}, results: {} }] });
    const runs = f.projects.validationAssets.generations;
    const generation = runs.start({ project_id: project.project_id, package_id: 'p', package_version: '1', target_id: 't', scope: 'correctness',
      evaluator_digest: 'rules', model: { endpoint: 'fixture', requested_model: 'fixture', request_count: 0 } }, async ({ signal }) => {
      await testing.runPrecisionDiagnostic(original.task_id, { hypothesis: 'check', python_code: 'print(1)' }, identity, signal, undefined, id => {
        experiment = id; store.updatePrecisionRepair(repairId, r => { r.diagnostic_ids = [id]; return true; });
      });
      throw new Error('probe unexpectedly completed');
    }, s => s);
    store.createPrecisionRepair({ repair_id: repairId, project_id: project.project_id, work_id: workId, selection, control_identity: identity,
      configuration_digest: 'config', phase: 'GENERATING', generation_id: generation.generation_id, diagnostic_ids: [], task_ids: [original.task_id],
      message: '', created_at: '', updated_at: '' });
    await submitted.promise;
    const receipts = testing as unknown as { writeDiagnosticReceipt: (receipt: unknown) => void };
    t.mock.method(receipts, 'writeDiagnosticReceipt', () => { throw new Error('temporary receipt write failure'); }, { times: 1 });
    service.stopWork(workId, identity);
    assert.deepEqual(cancellations, [experiment], 'pause reaches Runner even before submission is acknowledged');
    allowSubmissionReply.resolve();
    await assert.rejects(runs.wait(project.project_id, generation.generation_id));
    const receiptPath = path.join(f.dataDir, 'testing', 'precision-probes', experiment.split(':')[1] + '.json');
    const receipt = () => JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assert.equal(receipt().state, 'UNKNOWN');
    assert.equal(receipt().cancel_requested, true);
    remoteStatus = 'RUNNING';
    await worker.advanceRepair(repairId);
    assert.deepEqual(cancellations, [experiment, experiment], 'a late submission still receives cancellation while the owner is paused');
    assert.equal(submissions, 1);
    assert.equal(f.modelRequests.inference, 0);
    remoteStatus = 'UNKNOWN';
    await service.retryWork(workId, identity);
    await worker.advanceRepair(repairId);
    assert.equal(store.precisionRepair(repairId).phase, 'GENERATING');
    assert.equal(receipt().state, 'UNKNOWN');
    assert.equal(submissions, 1);
    released = true;
    await worker.advanceRepair(repairId);
    assert.equal(store.precisionRepair(repairId).phase, 'GENERATING', 'UNKNOWN with queue release alone cannot authorize another repair');
    released = false;
    remoteStatus = 'CANCELLED';
    fs.writeFileSync(receiptPath, JSON.stringify({ ...receipt(), state: 'CANCELLED' }));
    await worker.advanceRepair(repairId);
    assert.equal(store.precisionRepair(repairId).phase, 'GENERATING', 'a terminal label alone cannot confirm release');
    released = true;
    await worker.advanceRepair(repairId);
    assert.equal(receipt().state, 'CANCELLED');
    assert.equal(store.precisionRepair(repairId).phase, 'WAITING');
    assert.deepEqual(store.precisionRepair(repairId).diagnostic_ids, [experiment]);
    assert.equal(submissions, 1);
    assert.equal(f.modelRequests.inference, 0);
    const beforeSubmit = new AbortController();
    await assert.rejects(testing.runPrecisionDiagnostic(original.task_id, { hypothesis: 'unused', python_code: 'print(1)' },
      identity, beforeSubmit.signal, () => beforeSubmit.abort()));
    assert.equal(submissions, 1);
    assert.deepEqual(cancellations, [experiment, experiment]);
  } finally { await f.close(); }
});

test('unknown diagnostic execution is recorded and never automatically resubmitted', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-probe-state-'));
  try {
    const original = { ...task(), request_control_identity: control }; let submissions = 0;
    const runner = { bindStoreIdentity: () => {}, probe: async () => ({ health: { store_instance_id: 'store', capabilities: { exclusive_queue: 1 } }, machine: { machine_identity_sha256: 'machine-hash' } }),
      submitExperiment: async () => { submissions++; }, getExperiment: async () => ({ status: 'UNKNOWN' }) };
    const machine = { runner: { token: 'secret' } };
    const service = new TestingService({ dataDir: root, projects: { get: () => { throw new Error('unused'); } }, machines: { resolve: () => machine as never } });
    const internal = service as unknown as { get: () => Promise<unknown>; connection: () => unknown; runnerForExistingTask: () => unknown };
    internal.get = async () => ({ task: original, status: { queue: { released_at: 'now' } } });
    internal.connection = () => machine; internal.runnerForExistingTask = () => runner;
    await assert.rejects(service.runPrecisionDiagnostic(original.task_id, { hypothesis: 'test', python_code: 'print(1)' }, control, new AbortController().signal), /状态未知/);
    assert.equal(submissions, 1);
    const files = fs.readdirSync(path.join(root, 'testing', 'precision-probes'));
    assert.equal(files.length, 1);
    const receiptPath = path.join(root, 'testing', 'precision-probes', files[0]);
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assert.equal(receipt.state, 'UNKNOWN');
    assert.equal(service.precisionDiagnosticEvidence(receipt.experiment_id, original.task_id, control), null);
    receipt.state = 'SUCCEEDED'; receipt.output = 'recorded raw output';
    fs.writeFileSync(receiptPath, JSON.stringify(receipt));
    assert.equal(service.precisionDiagnosticEvidence(receipt.experiment_id, 'another-task', control), null);
    assert.equal(service.precisionDiagnosticEvidence(receipt.experiment_id, original.task_id, { ...control, data_root_id: '33333333-3333-4333-8333-333333333333' }), null);
    assert.equal(service.precisionDiagnosticEvidence(receipt.experiment_id, original.task_id, control)?.output, 'recorded raw output');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
