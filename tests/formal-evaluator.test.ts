import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { RunnerClient, RunnerClientError } from '../src/client/runner-client.js';
import { OPTIMIZATION_DOMAIN_SCHEMA_VERSION, type Experiment } from '../src/contracts/optimization-domain.js';
import type { ExperimentExecutionPlan, ExperimentStatusResponse } from '../src/contracts/runner-rpc.js';
import { sourceTreeSha256 } from '../src/core/source-identity.js';
import { createFormalEvaluatorSteps } from '../src/evaluator/formal-plan.js';
import { evaluatorContentSha256, inspectFormalEvaluatorBundle, loadFormalEvaluatorBundle } from '../src/evaluator/formal-evaluator.js';
import { startRunnerHttpServer } from '../src/runner/http-server.js';
import { SqliteRunnerStore } from '../src/runner/sqlite-runner-store.js';
import { isRunnerSubmissionRejected } from '../src/core/experiment-execution-backend.js';
import { cpuSetIsSubset, type FormalResourceCommandRunner, type FormalResourceContext } from '../src/runner/resource-enforcement.js';
import { runValidationCommand } from '../src/workspace/validation-runner.js';
import { createFormalEvaluatorFixture, type FormalEvaluatorFixtureOptions } from './formal-evaluator-fixture.js';

const TOKEN = 'formal-evaluator-test-token';

test('Runner enforces the frozen balanced order and records the executed samples over RPC', async () => {
  const h = await createHarness();
  try {
    assert.equal((await h.client.probe()).health.capabilities?.balanced_order_v1, 1);
    const { plan } = makePlan(h.root, 'balanced-order', { balancedOrderSeed: 73, warmupCount: 2, sampleCount: 9 }, true);
    const performance = plan.steps.filter(step => step.step === 'PERFORMANCE');
    const samples = performance.filter(step => step.formal_context?.phase === 'PERFORMANCE_SAMPLE');
    assert.equal(samples.length, 18);
    for (let i = 0; i < samples.length; i += 4) {
      if (i + 3 >= samples.length) break;
      assert.notEqual(samples[i].formal_context!.role, samples[i + 2].formal_context!.role);
    }
    const altered = structuredClone(plan);
    altered.experiment.experiment_id = 'experiment:balanced-order-tampered';
    const index = altered.steps.findIndex(step => step.formal_context?.phase === 'PERFORMANCE_SAMPLE');
    [altered.steps[index], altered.steps[index + 1]] = [altered.steps[index + 1], altered.steps[index]];
    await assert.rejects(h.client.submitExperiment(altered), (error: unknown) =>
      error instanceof RunnerClientError && error.status === 400);
    await assert.rejects(h.client.getExperiment(altered.experiment.experiment_id), (error: unknown) =>
      error instanceof RunnerClientError && error.status === 404);
    await h.client.submitExperiment(plan);
    const result = await waitForStatus(h.client, plan.experiment.experiment_id, ['SUCCEEDED', 'FAILED']);
    assert.equal(result.status, 'SUCCEEDED', result.failure?.message);
    const actual = (await h.client.getMeasurements(plan.experiment.experiment_id)).measurements
      .filter(row => row.kind === 'PERFORMANCE_SAMPLE');
    // Measurement retrieval is grouped by role, not execution sequence. The
    // ordered command facts are the source for the actual process order.
    const commands = (await h.client.getCommandExecutions(plan.experiment.experiment_id)).command_executions
      .filter(command => command.step === 'PERFORMANCE');
    assert.deepEqual(commands.map(command => command.args), performance.map(step => step.command.args));
    assert.deepEqual(actual.map(row => `${row.role}:${row.sample_index}`).sort(), samples.map(step =>
      `${step.formal_context!.role}:${step.formal_context!.iteration_index}`).sort());
  } finally { await h.close(); }
});

test('disabled Runner rejects new formal work before persistence and does not launch old queued work after restart', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-formal-disabled-'));
  const dbPath = path.join(root, 'runner.sqlite');
  const marker = path.join(root, 'must-not-execute');
  const prepared = makePlan(root, 'disabled', {}, false);
  prepared.plan.steps.unshift({ step: 'BUILD', execution_domain: 'CANDIDATE', command: {
    executable: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'executed')`],
    cwd: prepared.plan.candidate!.workspace_path, environment: {}, timeout_ms: 5000,
  } });
  let server = await startRunnerHttpServer({ host: '127.0.0.1', port: 0, token: TOKEN, dbPath, workspaceRoot: root });
  let client = new RunnerClient({ baseUrl: server.url, token: TOKEN });
  try {
    for (const type of ['FORMAL_EVALUATION', 'REVALIDATION'] as const) {
      const request = structuredClone(prepared.plan);
      request.experiment.type = type;
      request.experiment.experiment_id = `experiment:disabled:${type}`;
      for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(() => client.submitExperiment(request), (error: unknown) =>
          error instanceof RunnerClientError && error.status === 400 && error.code === 'RESOURCE_ENFORCEMENT_REQUIRED'
            && isRunnerSubmissionRejected(error));
      }
      await assert.rejects(() => client.getExperiment(request.experiment.experiment_id), (error: unknown) =>
        error instanceof RunnerClientError && error.status === 404);
    }
    assert.equal(fs.existsSync(marker), false);
    const development = structuredClone(prepared.plan);
    development.experiment.experiment_id = 'experiment:disabled:development';
    development.experiment.type = 'DEVELOPMENT_FEEDBACK';
    delete development.candidate;
    delete development.evaluator;
    development.steps = [{ step: 'BUILD', command: { executable: process.execPath, args: ['-e', 'process.stdout.write("ok")'],
      cwd: root, environment: {}, timeout_ms: 5000 } }];
    await client.submitExperiment(development);
    assert.equal((await waitForStatus(client, development.experiment.experiment_id, ['SUCCEEDED'])).status, 'SUCCEEDED');
    await server.close();

    // Simulate records written by an older Runner before the new rule existed.
    const store = new SqliteRunnerStore(dbPath); store.init();
    const pending = structuredClone(prepared.plan);
    pending.experiment.experiment_id = 'experiment:legacy:pending';
    store.createExecution({ ...pending, current_step: null, cancel_requested: false, failure: null });
    const pendingRevalidation = structuredClone(prepared.plan);
    pendingRevalidation.experiment.experiment_id = 'experiment:legacy:pending-revalidation';
    pendingRevalidation.experiment.type = 'REVALIDATION';
    store.createExecution({ ...pendingRevalidation, current_step: null, cancel_requested: false, failure: null });
    const completed = structuredClone(prepared.plan);
    completed.experiment.experiment_id = 'experiment:legacy:completed';
    completed.experiment.status = 'SUCCEEDED'; completed.experiment.validity = 'VALID';
    store.createExecution({ ...completed, current_step: null, cancel_requested: false, failure: null });
    store.close();
    server = await startRunnerHttpServer({ host: '127.0.0.1', port: 0, token: TOKEN, dbPath, workspaceRoot: root });
    client = new RunnerClient({ baseUrl: server.url, token: TOKEN });
    const blocked = await waitForStatus(client, pending.experiment.experiment_id, ['FAILED']);
    assert.equal(blocked.failure_category, 'RESOURCE_UNAVAILABLE');
    assert.equal(blocked.failure?.code, 'RESOURCE_CONSTRAINT_UNSATISFIED');
    assert.equal((await client.getCommandExecutions(pending.experiment.experiment_id)).command_executions.length, 0);
    const blockedRevalidation = await waitForStatus(client, pendingRevalidation.experiment.experiment_id, ['FAILED']);
    assert.equal(blockedRevalidation.failure_category, 'RESOURCE_UNAVAILABLE');
    assert.equal((await client.getCommandExecutions(pendingRevalidation.experiment.experiment_id)).command_executions.length, 0);
    assert.equal((await client.getExperiment(completed.experiment.experiment_id)).status, 'SUCCEEDED');
    const duplicate = structuredClone(prepared.plan);
    duplicate.experiment.experiment_id = completed.experiment.experiment_id;
    await assert.rejects(() => client.submitExperiment(duplicate), (error: unknown) =>
      error instanceof RunnerClientError && error.status === 409 && error.code === 'EXPERIMENT_ALREADY_EXISTS');
    assert.equal((await client.getExperiment(development.experiment.experiment_id)).status, 'SUCCEEDED');
    assert.equal(fs.existsSync(marker), false);

    await server.close();
    const recoveryStore = new SqliteRunnerStore(dbPath); recoveryStore.init();
    const unknown = structuredClone(prepared.plan);
    unknown.experiment.experiment_id = 'experiment:legacy:unknown';
    unknown.experiment.status = 'UNKNOWN'; unknown.experiment.failure_category = 'UNKNOWN';
    recoveryStore.createExecution({ ...unknown, current_step: 'BUILD', cancel_requested: false,
      failure: { code: 'STATE_UNKNOWN', message: 'historic unresolved execution', step: 'BUILD', command_execution_id: null } });
    recoveryStore.close();
    server = await startRunnerHttpServer({ host: '127.0.0.1', port: 0, token: TOKEN, dbPath, workspaceRoot: root });
    client = new RunnerClient({ baseUrl: server.url, token: TOKEN });
    const recovered = await client.getExperiment(unknown.experiment.experiment_id);
    assert.equal(recovered.status, 'UNKNOWN');
    assert.equal(recovered.failure?.message, 'historic unresolved execution');
    assert.equal(fs.existsSync(marker), false);
  } finally { await server.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('new revalidation binds the saved formal plan and rejects omitted or altered frozen steps over RPC', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-revalidation-plan-'));
  const dbPath = path.join(root, 'runner.sqlite');
  const original = makePlan(root, 'revalidation-origin', {}, true).plan;
  original.steps.unshift({ step: 'BUILD', execution_domain: 'CANDIDATE', command: { executable: process.execPath,
    args: ['-e', 'process.exit(0)'], cwd: original.candidate!.workspace_path, environment: {}, timeout_ms: 5000 } });
  const store = new SqliteRunnerStore(dbPath); store.init();
  store.createExecution({ ...structuredClone(original), experiment: { ...original.experiment, status: 'SUCCEEDED', validity: 'VALID' },
    current_step: null, cancel_requested: false, failure: null });
  const correctnessOnly = makePlan(root, 'correctness-origin', {}, false).plan;
  correctnessOnly.steps.unshift({ step: 'BUILD', execution_domain: 'CANDIDATE', command: { executable: process.execPath,
    args: ['-e', 'process.exit(0)'], cwd: correctnessOnly.candidate!.workspace_path, environment: {}, timeout_ms: 5000 } });
  store.createExecution({ ...structuredClone(correctnessOnly), experiment: { ...correctnessOnly.experiment, status: 'SUCCEEDED', validity: 'VALID' },
    current_step: null, cancel_requested: false, failure: null });
  const failedOrigin = structuredClone(original);
  failedOrigin.experiment.experiment_id = 'experiment:formal:failed-origin';
  failedOrigin.experiment.status = 'FAILED';
  store.createExecution({ ...failedOrigin, current_step: null, cancel_requested: false, failure: null });
  store.close();
  const server = await startRunnerHttpServer({ host: '127.0.0.1', port: 0, token: TOKEN, dbPath, workspaceRoot: root,
    resourceEnforcement: 'REQUIRED', formalResourceCommandRunner: fakeResourceRunner(false) });
  const client = new RunnerClient({ baseUrl: server.url, token: TOKEN });
  try {
    const good = structuredClone(original);
    good.experiment.type = 'REVALIDATION'; good.experiment.experiment_id = 'experiment:revalidation:good';
    good.experiment.declared_context = { revalidation_of: original.experiment.experiment_id };
    const mutations: Array<[string, (plan: ExperimentExecutionPlan) => void]> = [
      ['missing-origin', plan => { delete plan.experiment.declared_context.revalidation_of; }],
      ['wrong-origin', plan => { plan.experiment.declared_context.revalidation_of = 'experiment:unknown'; }],
      ['conflicting-origin', plan => { plan.experiment.declared_context.reproduction_of = 'experiment:unknown'; }],
      ['different-origin', plan => { plan.experiment.declared_context.revalidation_of = correctnessOnly.experiment.experiment_id; }],
      ['failed-origin', plan => { plan.experiment.declared_context.revalidation_of = failedOrigin.experiment.experiment_id; }],
      ['baseline-changed', plan => { plan.experiment.baseline = { id: 'other' }; }],
      ['all-performance-missing', plan => { plan.steps = plan.steps.filter(step => step.step !== 'PERFORMANCE'); }],
      ['one-sample-missing', plan => { plan.steps.pop(); }],
      ['resource-changed', plan => { plan.steps.find(step => step.formal_context)!.formal_context!.resources.cpu_set = '23'; }],
      ['setup-substituted', plan => { plan.steps[1].command.args[0] = path.join(plan.evaluator!.workspace_path, 'fake.sh'); }],
      ['extra-step', plan => { plan.steps.push({ ...structuredClone(plan.steps[0]), step: 'REVALIDATION' }); }],
    ];
    for (const [name, mutate] of mutations) {
      const bad = structuredClone(good); bad.experiment.experiment_id = `experiment:revalidation:${name}`; mutate(bad);
      await assert.rejects(client.submitExperiment(bad), (error: unknown) => error instanceof RunnerClientError && error.status === 400, name);
      await assert.rejects(client.getExperiment(bad.experiment.experiment_id), (error: unknown) => error instanceof RunnerClientError && error.status === 404);
    }
    await client.submitExperiment(good);
    const result = await waitForStatus(client, good.experiment.experiment_id, ['SUCCEEDED', 'FAILED']);
    assert.equal(result.status, 'SUCCEEDED', result.failure?.message);
    assert.equal((await client.getMeasurements(good.experiment.experiment_id)).measurements.filter(item => item.kind === 'PERFORMANCE_SAMPLE').length, 6);
    assert.equal((await client.getExperiment(original.experiment.experiment_id)).status, 'SUCCEEDED');
    const correctnessRepeat = structuredClone(correctnessOnly);
    correctnessRepeat.experiment.type = 'REVALIDATION'; correctnessRepeat.experiment.experiment_id = 'experiment:revalidation:correctness-only';
    // Old delivery reproductions already persisted their original formal ID under this name.
    correctnessRepeat.experiment.declared_context = { reproduction_of: correctnessOnly.experiment.experiment_id };
    await client.submitExperiment(correctnessRepeat);
    assert.equal((await waitForStatus(client, correctnessRepeat.experiment.experiment_id, ['SUCCEEDED', 'FAILED'])).status, 'SUCCEEDED');
    assert.equal((await client.getMeasurements(correctnessRepeat.experiment.experiment_id)).measurements.some(item => item.kind === 'PERFORMANCE_SAMPLE'), false);
    const expanded = structuredClone(correctnessRepeat);
    expanded.experiment.experiment_id = 'experiment:revalidation:expanded';
    const originalArtifact = correctnessOnly.steps.find(step => step.step === 'CORRECTNESS')!.formal_context!.artifact;
    expanded.steps = [correctnessOnly.steps[0], ...createFormalEvaluatorSteps({
      bundle: loadFormalEvaluatorBundle(correctnessOnly.evaluator!.workspace_path, { requireQualified: true }),
      stagedEvaluatorRoot: correctnessOnly.evaluator!.workspace_path, runtimeRoot: correctnessOnly.steps[1].command.args[1],
      candidateArtifact: { artifactId: originalArtifact.artifact_id, path: originalArtifact.path, sha256: originalArtifact.sha256 },
      baselineArtifact: { artifactId: 'baseline:test', path: originalArtifact.path, sha256: correctnessOnly.experiment.baseline.digest! },
      correctnessTimeoutMs: 5000, performanceTimeoutMs: 5000, includePerformance: true,
    })];
    await client.submitExperiment(expanded);
    assert.equal((await waitForStatus(client, expanded.experiment.experiment_id, ['SUCCEEDED', 'FAILED'])).status, 'SUCCEEDED');
    assert.equal((await client.getMeasurements(expanded.experiment.experiment_id)).measurements.filter(item => item.kind === 'PERFORMANCE_SAMPLE').length, 6);
  } finally { await server.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('frozen evaluator namespace drives RPC measurements without changing content or qualification', async () => {
  const harness = await createHarness();
  try {
    for (const correctnessValue of ['PASS', 'FAIL'] as const) {
      const { plan, digest } = makePlan(harness.root, `producer-${correctnessValue}`, { measurementNamespace: 'ARCHIVE', correctnessValue }, true);
      const before = fs.readFileSync(path.join(plan.evaluator!.workspace_path, 'qualification.json'));
      await harness.client.submitExperiment(plan);
      const result = await waitForStatus(harness.client, plan.experiment.experiment_id, [correctnessValue === 'PASS' ? 'SUCCEEDED' : 'FAILED']);
      const measurements = (await harness.client.getMeasurements(plan.experiment.experiment_id)).measurements;
      assert.equal(measurements[0]?.value, correctnessValue);
      if (correctnessValue === 'PASS') assert.ok(measurements.some(row => row.kind === 'PERFORMANCE_SAMPLE'));
      else assert.equal(result.failure_classification?.failure_origin, 'CANDIDATE');
      assert.equal(evaluatorContentSha256(plan.evaluator!.workspace_path), digest);
      assert.deepEqual(fs.readFileSync(path.join(plan.evaluator!.workspace_path, 'qualification.json')), before);
      assert.equal(loadFormalEvaluatorBundle(plan.evaluator!.workspace_path).manifest.digest_algorithm, 'archive-evaluator-content-sha256-v1');
    }
  } finally { await harness.close(); }
});

test('Python imports during evaluator setup, correctness and performance preserve the qualified content identity', async t => {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  if (spawnSync(python, ['--version'], { windowsHide: true }).status !== 0) return t.skip('Python is unavailable; real-target validation covers Python imports separately');
  const h = await createHarness();
  try {
    const { plan, digest } = makePlan(h.root, 'python-imports', { pythonImportExecutable: python }, true);
    const candidateRoot = plan.candidate.workspace_path;
    plan.steps.unshift({ step: 'BUILD', execution_domain: 'CANDIDATE', command: { executable: process.execPath,
      args: ['-e', 'process.exit(0)'], cwd: candidateRoot, environment: {}, timeout_ms: 5000 } });
    for (const step of plan.steps.filter(step => step.execution_domain === 'EVALUATOR')) assert.equal(step.command.environment.PYTHONDONTWRITEBYTECODE, '1');
    await h.client.submitExperiment(plan);
    const result = await waitForStatus(h.client, plan.experiment.experiment_id, ['SUCCEEDED', 'FAILED']);
    assert.equal(result.status, 'SUCCEEDED', JSON.stringify(result.failure));
    assert.equal(evaluatorContentSha256(plan.evaluator!.workspace_path), digest);
    assert.equal(fs.existsSync(path.join(plan.evaluator!.workspace_path, '__pycache__')), false);
    assert.ok((await h.client.getMeasurements(plan.experiment.experiment_id)).measurements.some(m => m.kind === 'PERFORMANCE_SAMPLE'));
  } finally { await h.close(); }
});

test('child CPU affinity may narrow inside but cannot escape the declared taskset envelope', () => {
  assert.equal(cpuSetIsSubset('0', '0-15'), true);
  assert.equal(cpuSetIsSubset('0-7', '0-15'), true);
  assert.equal(cpuSetIsSubset('0,2,4,6', '0-7'), true);
  assert.equal(cpuSetIsSubset('15-16', '0-15'), false);
});

test('checked-in SGEMV-N bundle is explicitly owner-approved and qualified', () => {
  const root = path.resolve('evaluators/sgemv-n/1.0.0');
  const loaded = loadFormalEvaluatorBundle(root);
  const inspection = inspectFormalEvaluatorBundle(root);
  assert.equal(loaded.manifest.evaluator_id, 'sgemv-n');
  assert.equal(loaded.correctness.cases.length, 29);
  assert.equal(loaded.workloads.workloads.length, 18);
  assert.equal(loaded.qualification.status, 'QUALIFIED');
  assert.equal(loaded.qualification.qualification_run.result, 'TARGET_EXECUTION_PASSED');
  assert.equal(loaded.qualification.reviewer, 'Chen Mengnan <1195903721@qq.com>');
  assert.equal(loaded.qualification.approved_at, '2026-09-29T08:06:21.240Z');
  assert.equal(inspection.effective_state, 'QUALIFIED');
  assert.equal(inspection.checks.every((item) => item.status === 'PASS'), true);
  assert.equal(loadFormalEvaluatorBundle(root, { requireQualified: true }).qualification.status, 'QUALIFIED');
  const rawQualification = JSON.parse(fs.readFileSync(path.join(root, 'qualification.json'), 'utf8')) as {
    evidence: { evidence_digest?: string };
  };
  assert.equal(rawQualification.evidence.evidence_digest, '7564170a63bb77350b810943c01b14bb2ba358a498aaa3144d21800b411c479c');
});

test('checked-in SAXPY onboarding bundle uses generic parameters and remains unqualified', () => {
  const root = path.resolve('evaluators/saxpy/0.1.0');
  const loaded = loadFormalEvaluatorBundle(root);
  assert.equal(loaded.manifest.domain.api, 'cblas_saxpy');
  assert.equal(loaded.content_digest, 'd989eb4fae96a316ecfc9cf460146a07b37b7d73be242f1119f3c9ff8370a73f');
  assert.equal(loaded.qualification.status, 'QUALIFICATION_PENDING');
  assert.equal(loaded.correctness.cases.length, 7);
  assert.equal(loaded.workloads.workloads.length, 4);
  assert.deepEqual(loaded.correctness.cases[2].parameters, { n: 17, incx: 1, incy: 1, alpha: 0.75, seed: 103 });
  assert.equal(Object.hasOwn(loaded.workloads.workloads[0].parameters, 'm'), false);
  assert.throws(() => loadFormalEvaluatorBundle(root, { requireQualified: true }), /requires QUALIFIED evaluator/);

  const steps = createFormalEvaluatorSteps({
    bundle: loaded,
    stagedEvaluatorRoot: '/runner/development/saxpy-evaluator',
    runtimeRoot: '/runner/development/saxpy-runtime',
    candidateArtifact: { artifactId: 'candidate:saxpy', path: '/runner/candidate/libsaxpy.so', sha256: 'a'.repeat(64) },
    baselineArtifact: { artifactId: 'baseline:saxpy', path: '/runner/baseline/libopenblas.so', sha256: 'b'.repeat(64) },
    correctnessTimeoutMs: 10_000,
    performanceTimeoutMs: 10_000,
    includePerformance: true,
  });
  const correctness = steps.find((item) => item.step === 'CORRECTNESS');
  assert.deepEqual(correctness?.command.args.slice(1), [
    'n0', '/runner/candidate/libsaxpy.so', '0', '1', '1', '1', '1', '101', '/runner/development/saxpy-runtime',
  ]);
  const sample = steps.find((item) => item.formal_context?.phase === 'PERFORMANCE_SAMPLE');
  assert.deepEqual(sample?.command.args.slice(1), [
    'sample', 'BASELINE', 'saxpy_1024_t1', '/runner/baseline/libopenblas.so',
    '1024', '1', '1', '0.75', '1', '20000', '1001', '0', '/runner/development/saxpy-runtime',
  ]);
});

test('qualification attestation is outside evaluator content identity and binds the exact subject digest', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-attestation-content-'));
  try {
    const fixture = createFormalEvaluatorFixture(root);
    const before = evaluatorContentSha256(root);
    const qualificationPath = path.join(root, 'qualification.json');
    const qualification = JSON.parse(fs.readFileSync(qualificationPath, 'utf8')) as Record<string, unknown>;
    qualification.updated_at = '2026-09-28T01:00:00.000Z';
    fs.writeFileSync(qualificationPath, `${JSON.stringify(qualification, null, 2)}\n`);
    assert.equal(evaluatorContentSha256(root), before);
    const loaded = loadFormalEvaluatorBundle(root, { requireQualified: true });
    assert.equal(loaded.qualification.subject_digest, fixture.digest);
    assert.equal(loaded.content_digest, fixture.digest);

    qualification.subject_digest = 'f'.repeat(64);
    fs.writeFileSync(qualificationPath, `${JSON.stringify(qualification, null, 2)}\n`);
    assert.equal(evaluatorContentSha256(root), before);
    assert.throws(() => loadFormalEvaluatorBundle(root), /qualification subject_digest mismatch/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('target execution facts cannot promote an attestation without explicit owner approval', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-attestation-approval-'));
  try {
    const fixture = createFormalEvaluatorFixture(root, {
      state: 'QUALIFICATION_PENDING',
      targetResult: 'TARGET_EXECUTION_PASSED',
    });
    const loaded = loadFormalEvaluatorBundle(root);
    assert.equal(loaded.qualification.qualification_run.result, 'TARGET_EXECUTION_PASSED');
    assert.equal(loaded.qualification.status, 'QUALIFICATION_PENDING');
    assert.equal(loaded.qualification.reviewer, null);
    assert.equal(loaded.qualification.subject_digest, fixture.digest);
    assert.throws(() => loadFormalEvaluatorBundle(root, { requireQualified: true }), /requires QUALIFIED evaluator/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('changing evaluator content invalidates the prior qualification without changing the attestation', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-attestation-invalidated-'));
  try {
    const fixture = createFormalEvaluatorFixture(root);
    const qualificationBefore = fs.readFileSync(path.join(root, 'qualification.json'), 'utf8');
    fs.writeFileSync(path.join(root, 'oracle.txt'), 'changed immutable oracle\n');
    assert.notEqual(evaluatorContentSha256(root), fixture.digest);
    assert.equal(fs.readFileSync(path.join(root, 'qualification.json'), 'utf8'), qualificationBefore);
    assert.throws(() => loadFormalEvaluatorBundle(root, { requireQualified: true }), /content digest mismatch|subject_digest mismatch/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Runner rejects unqualified, missing-manifest, and digest-mismatched evaluators', async () => {
  const harness = await createHarness();
  try {
    const pending = makePlan(harness.root, 'unqualified', { state: 'QUALIFICATION_PENDING' }, false);
    await assert.rejects(
      () => harness.client.submitExperiment(pending.plan),
      (error: unknown) => error instanceof RunnerClientError && error.status === 400 && /requires QUALIFIED evaluator/.test(error.message),
    );

    const missingEvaluator = path.join(harness.root, 'evaluators', 'missing');
    const missingCandidate = path.join(harness.root, 'candidates', 'missing');
    fs.mkdirSync(missingEvaluator, { recursive: true });
    fs.mkdirSync(missingCandidate, { recursive: true });
    fs.writeFileSync(path.join(missingCandidate, 'candidate.bin'), 'candidate');
    const missingExperiment = pendingExperiment('experiment:missing-manifest', '0'.repeat(64));
    const missingPlan: ExperimentExecutionPlan = {
      experiment: missingExperiment,
      candidate: { candidate_id: missingExperiment.candidate_id, commit: 'commit', tree: 'tree', source_sha256: sourceTreeSha256(missingCandidate), workspace_path: missingCandidate },
      evaluator: { evaluator_id: 'evaluator:test', version: '1.0.0', digest: '0'.repeat(64), workspace_path: missingEvaluator },
      steps: [{ step: 'BUILD', execution_domain: 'CANDIDATE', command: { executable: process.execPath, args: ['-e', 'process.exit(0)'], cwd: missingCandidate, environment: {}, timeout_ms: 5_000 } }],
    };
    await assert.rejects(
      () => harness.client.submitExperiment(missingPlan),
      (error: unknown) => error instanceof RunnerClientError && error.status === 400 && /manifest\.json/.test(error.message),
    );

    const mismatch = makePlan(harness.root, 'digest-mismatch', {}, false);
    mismatch.plan.experiment.evaluator.digest = 'f'.repeat(64);
    if (mismatch.plan.evaluator) mismatch.plan.evaluator.digest = 'f'.repeat(64);
    await assert.rejects(
      () => harness.client.submitExperiment(mismatch.plan),
      (error: unknown) => error instanceof RunnerClientError && error.status === 400 && /digest differs|digest mismatch/.test(error.message),
    );
  } finally {
    await harness.close();
  }
});

test('qualified evaluator preserves raw samples, derives medians, enforces symmetry, and traces identity', async () => {
  const harness = await createHarness();
  try {
    const asymmetric = makePlan(harness.root, 'asymmetric', {}, true);
    asymmetric.plan.steps.pop();
    await assert.rejects(
      () => harness.client.submitExperiment(asymmetric.plan),
      (error: unknown) => error instanceof RunnerClientError && error.status === 400 && /exactly match workload, role, warmup, and sample/.test(error.message),
    );

    const valid = makePlan(harness.root, 'qualified', {}, true);
    await harness.client.submitExperiment(valid.plan);
    const completed = await waitForStatus(harness.client, valid.plan.experiment.experiment_id, ['SUCCEEDED', 'FAILED']);
    assert.equal(completed.status, 'SUCCEEDED', completed.failure?.message);
    assert.deepEqual((completed.observed_context as { evaluator: unknown }).evaluator, {
      id: 'evaluator:test', version: '1.0.0', digest: valid.digest,
    });

    const response = await harness.client.getMeasurements(valid.plan.experiment.experiment_id);
    const raw = response.measurements.filter((item) => item.kind === 'PERFORMANCE_SAMPLE');
    const medians = response.measurements.filter((item) => item.kind === 'PERFORMANCE_MEDIAN');
    assert.equal(raw.length, 6);
    assert.equal(medians.length, 2);
    assert.deepEqual(raw.filter((item) => item.role === 'BASELINE').map((item) => item.value), [9, 3, 6]);
    assert.deepEqual(raw.filter((item) => item.role === 'CANDIDATE').map((item) => item.value), [4, 2, 8]);
    assert.equal(medians.find((item) => item.role === 'BASELINE')?.value, 6);
    assert.equal(medians.find((item) => item.role === 'CANDIDATE')?.value, 4);
    assert.equal(response.measurements.every((item) => item.evaluator?.digest === valid.digest), true);
    assert.equal((raw[0].domain_payload.resource_policy as { enforcement: { cpu_set: string } }).enforcement.cpu_set, 'ENFORCED');
    assert.equal((raw[0].domain_payload.resource_policy as { validity: string }).validity, 'VALID');

    const commands = await harness.client.getCommandExecutions(valid.plan.experiment.experiment_id);
    assert.equal(commands.command_executions.every((item) => item.evaluator?.digest === valid.digest), true);
  } finally {
    await harness.close();
  }
});

test('Runner rejects candidate mutation of evaluator content or attestation and executed-case identity drift', async () => {
  const harness = await createHarness();
  try {
    const mutation = makePlan(harness.root, 'candidate-mutation', {}, false);
    const evaluatorRoot = mutation.plan.evaluator?.workspace_path as string;
    const candidateRoot = mutation.plan.candidate?.workspace_path as string;
    mutation.plan.steps.unshift({
      step: 'BUILD',
      execution_domain: 'CANDIDATE',
      command: {
        executable: process.execPath,
        args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(path.join(evaluatorRoot, 'oracle.txt'))},'candidate mutation')`],
        cwd: candidateRoot,
        environment: {},
        timeout_ms: 5_000,
      },
    });
    await harness.client.submitExperiment(mutation.plan);
    const mutated = await waitForStatus(harness.client, mutation.plan.experiment.experiment_id, ['FAILED']);
    assert.equal(mutated.validity, 'INVALID');
    assert.equal(mutated.failure?.code, 'EVALUATOR_IDENTITY_MISMATCH');

    const attestationMutation = makePlan(harness.root, 'attestation-mutation', {}, false);
    const attestationRoot = attestationMutation.plan.evaluator?.workspace_path as string;
    const attestationCandidate = attestationMutation.plan.candidate?.workspace_path as string;
    const qualificationPath = path.join(attestationRoot, 'qualification.json');
    attestationMutation.plan.steps.unshift({
      step: 'BUILD',
      execution_domain: 'CANDIDATE',
      command: {
        executable: process.execPath,
        args: ['-e', `const fs=require('node:fs');const p=${JSON.stringify(qualificationPath)};const q=JSON.parse(fs.readFileSync(p,'utf8'));q.updated_at='2026-09-28T03:00:00.000Z';fs.writeFileSync(p,JSON.stringify(q,null,2)+'\\n')`],
        cwd: attestationCandidate,
        environment: {},
        timeout_ms: 5_000,
      },
    });
    await harness.client.submitExperiment(attestationMutation.plan);
    const attestationRejected = await waitForStatus(harness.client, attestationMutation.plan.experiment.experiment_id, ['FAILED']);
    assert.equal(attestationRejected.validity, 'INVALID');
    assert.equal(attestationRejected.failure?.code, 'EVALUATOR_IDENTITY_MISMATCH');
    assert.match(attestationRejected.failure?.message ?? '', /qualification attestation changed/);

    const drift = makePlan(harness.root, 'case-drift', { reportedCaseId: 'undeclared-case' }, false);
    await harness.client.submitExperiment(drift.plan);
    const rejected = await waitForStatus(harness.client, drift.plan.experiment.experiment_id, ['FAILED']);
    assert.equal(rejected.failure?.code, 'FORMAL_CONTRACT_VIOLATION');
    assert.match(rejected.failure?.message ?? '', /measurement identity differs/);
  } finally {
    await harness.close();
  }
});

test('resource threads remain Runner-owned when evaluator omits them from domain parameters', async () => {
  const harness = await createHarness();
  try {
    for (const phase of ['CORRECTNESS', 'PERFORMANCE'] as const) {
      const prepared = makePlan(harness.root, `missing-threads-${phase}`, { domain: 'saxpy', omitThreads: phase }, phase === 'PERFORMANCE');
      await harness.client.submitExperiment(prepared.plan);
      const completed = await waitForStatus(harness.client, prepared.plan.experiment.experiment_id, ['SUCCEEDED', 'FAILED']);
      assert.equal(completed.status, 'SUCCEEDED', completed.failure?.message);
      assert.equal(completed.failure_classification?.contract_status, 'VALID');
      const retained = (await harness.client.getMeasurements(prepared.plan.experiment.experiment_id)).measurements;
      assert.equal(retained.filter(item => item.kind === 'PERFORMANCE_SAMPLE').length, phase === 'PERFORMANCE' ? 6 : 0);
      assert.equal(Object.hasOwn(retained[0].domain_payload.parameters as object, 'threads'), phase === 'PERFORMANCE');
    }
  } finally {
    await harness.close();
  }
});

test('missing domain fields and conflicting reported threads violate the Formal measurement contract', async () => {
  const harness = await createHarness();
  try {
    for (const [index, options] of [
      { omitParameter: { phase: 'CORRECTNESS' as const, name: 'n' } },
      { reportedThreads: { phase: 'CORRECTNESS' as const, value: 2 } },
    ].entries()) {
      const prepared = makePlan(harness.root, `invalid-measurement-${index}`, { domain: 'saxpy', ...options }, false);
      await harness.client.submitExperiment(prepared.plan);
      const rejected = await waitForStatus(harness.client, prepared.plan.experiment.experiment_id, ['FAILED']);
      assert.equal(rejected.failure_classification?.failure_origin, 'CONTRACT');
      assert.equal(rejected.failure_classification?.contract_status, 'VIOLATED');
      assert.equal(rejected.failure_classification?.evaluation_status, 'UNKNOWN');
      assert.equal(rejected.failure_classification?.violation_reason, 'omitParameter' in options ? 'MISSING_MEASUREMENT_FIELD' : 'INVALID_EVIDENCE');
      if ('omitParameter' in options) assert.deepEqual(rejected.failure?.missing_fields, ['domain_payload.parameters.n']);
      assert.equal((await harness.client.getMeasurements(prepared.plan.experiment.experiment_id)).measurements.length, 0);
    }
  } finally {
    await harness.close();
  }
});

test('a valid Formal FAIL is candidate failure, not evaluator or contract failure', async () => {
  const harness = await createHarness();
  try {
    const prepared = makePlan(harness.root, 'candidate-correctness-fail', { correctnessValue: 'FAIL' }, true);
    await harness.client.submitExperiment(prepared.plan);
    const rejected = await waitForStatus(harness.client, prepared.plan.experiment.experiment_id, ['FAILED']);
    assert.equal(rejected.failure?.code, 'CANDIDATE_CORRECTNESS_FAILED');
    assert.equal(rejected.failure_classification?.failure_origin, 'CANDIDATE');
    assert.equal(rejected.failure_classification?.evaluation_status, 'FAIL');
    assert.equal(rejected.failure_classification?.contract_status, 'VALID');
    const measurements = (await harness.client.getMeasurements(prepared.plan.experiment.experiment_id)).measurements;
    assert.equal(measurements.length, 1);
    assert.equal(measurements[0].value, 'FAIL');
  } finally {
    await harness.close();
  }
});

test('missing measurement fields, evaluator errors, and timeouts stay distinct over RPC', async () => {
  const harness = await createHarness();
  try {
    for (const [index, options] of [
      { omitCorrectnessValue: true },
      { correctnessExitCode: 78 },
      { correctnessHang: true },
    ].entries()) {
      const prepared = makePlan(harness.root, `failure-layer-${index}`, options, false);
      if (options.correctnessHang) {
        const correctness = prepared.plan.steps.find(item => item.step === 'CORRECTNESS');
        if (correctness) correctness.command.timeout_ms = 250;
      }
      await harness.client.submitExperiment(prepared.plan);
      const rejected = await waitForStatus(harness.client, prepared.plan.experiment.experiment_id, options.correctnessHang ? ['UNKNOWN'] : ['FAILED']);
      const classification = rejected.failure_classification;
      if (options.correctnessHang) {
        assert.equal(classification, null, 'unknown process-tree state is not a terminal classification');
        assert.equal(rejected.failure?.code, 'COMMAND_TIMED_OUT');
        assert.equal(rejected.queue?.released_at, null);
        const commands = (await harness.client.getCommandExecutions(prepared.plan.experiment.experiment_id)).command_executions;
        assert.equal(commands.at(-1)?.timed_out, true);
      } else if (options.omitCorrectnessValue) {
        assert.equal(classification?.evaluation_status, 'UNKNOWN');
        assert.equal(classification?.failure_origin, 'CONTRACT');
        assert.equal(classification?.violation_reason, 'MISSING_MEASUREMENT_FIELD');
        assert.deepEqual(rejected.failure?.missing_fields, ['measurement.value']);
      } else {
        assert.equal(classification?.evaluation_status, 'UNKNOWN');
        assert.equal(classification?.failure_origin, 'EVALUATOR');
        assert.equal(classification?.contract_status, 'VALID');
        assert.equal(classification?.execution_status, 'FAILED');
      }
      assert.equal((await harness.client.getMeasurements(prepared.plan.experiment.experiment_id)).measurements.length, 0);
    }
  } finally {
    await harness.close();
  }
});

test('missing required Runner observations report the missing resource fields', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-missing-resource-'));
  const prepared = makePlan(root, 'missing-runtime-threads', {}, false);
  const server = await startRunnerHttpServer({
    host: '127.0.0.1', port: 0, token: TOKEN, dbPath: path.join(root, 'runner.sqlite'), workspaceRoot: root,
    resourceEnforcement: 'REQUIRED',
    formalResourceCommandRunner: async (command, resources, signal) => {
      const constrained = await fakeResourceRunner(false)(command, resources, signal);
      constrained.resourceContext.observed.max_runtime_threads = null;
      constrained.resourceContext.observed.runtime_thread_observation = 'UNKNOWN';
      return constrained;
    },
  });
  try {
    const client = new RunnerClient({ baseUrl: server.url, token: TOKEN });
    await client.submitExperiment(prepared.plan);
    const rejected = await waitForStatus(client, prepared.plan.experiment.experiment_id, ['FAILED']);
    assert.equal(rejected.failure_category, 'RESOURCE_UNAVAILABLE');
    assert.equal(rejected.failure?.code, 'MISSING_RESOURCE_CONTEXT');
    assert.deepEqual(rejected.failure?.missing_fields, ['command.resource_context.observed.max_runtime_threads']);
    assert.equal(rejected.failure_classification?.violation_reason, 'MISSING_RESOURCE_CONTEXT');
    assert.equal((await client.getMeasurements(prepared.plan.experiment.experiment_id)).measurements.length, 0);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('formal execution rejects an unobserved child CPU affinity', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-missing-child-affinity-'));
  const prepared = makePlan(root, 'missing-child-affinity', {}, false);
  const server = await startRunnerHttpServer({
    host: '127.0.0.1', port: 0, token: TOKEN, dbPath: path.join(root, 'runner.sqlite'), workspaceRoot: root,
    resourceEnforcement: 'REQUIRED',
    formalResourceCommandRunner: async (command, resources, signal) => {
      const constrained = await fakeResourceRunner(false)(command, resources, signal);
      constrained.resourceContext.observed.child_cpu_set = null;
      return constrained;
    },
  });
  try {
    const client = new RunnerClient({ baseUrl: server.url, token: TOKEN });
    await client.submitExperiment(prepared.plan);
    const rejected = await waitForStatus(client, prepared.plan.experiment.experiment_id, ['FAILED', 'SUCCEEDED']);
    assert.equal(rejected.status, 'FAILED');
    assert.equal(rejected.failure?.code, 'MISSING_RESOURCE_CONTEXT');
    assert.deepEqual(rejected.failure?.missing_fields, ['command.resource_context.observed.child_cpu_set']);
    assert.equal((await client.getMeasurements(prepared.plan.experiment.experiment_id)).measurements.length, 0);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('missing thread environment in the Runner resource context is not a generic invalid result', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-missing-thread-environment-'));
  const prepared = makePlan(root, 'missing-thread-environment', {}, false);
  const server = await startRunnerHttpServer({
    host: '127.0.0.1', port: 0, token: TOKEN, dbPath: path.join(root, 'runner.sqlite'), workspaceRoot: root,
    resourceEnforcement: 'REQUIRED',
    formalResourceCommandRunner: async (command, resources, signal) => {
      const constrained = await fakeResourceRunner(false)(command, resources, signal);
      constrained.resourceContext.observed.thread_configuration.OMP_NUM_THREADS = null;
      return constrained;
    },
  });
  try {
    const client = new RunnerClient({ baseUrl: server.url, token: TOKEN });
    await client.submitExperiment(prepared.plan);
    const rejected = await waitForStatus(client, prepared.plan.experiment.experiment_id, ['FAILED']);
    assert.equal(rejected.validity, 'INVALID');
    assert.equal(rejected.failure?.code, 'MISSING_RESOURCE_CONTEXT');
    assert.deepEqual(rejected.failure?.missing_fields, ['command.resource_context.observed.thread_configuration.OMP_NUM_THREADS']);
    assert.equal((await client.getMeasurements(prepared.plan.experiment.experiment_id)).measurements.length, 0);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('required resource enforcement records declared/applied/observed facts and rejects mismatch before evidence', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-formal-resources-'));
  const valid = makePlan(root, 'target-validated-resources', { state: 'TARGET_VALIDATED' }, true);
  const validRunner = fakeResourceRunner(false);
  let server = await startRunnerHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
    dbPath: path.join(root, 'valid-runner.sqlite'),
    workspaceRoot: root,
    resourceEnforcement: 'REQUIRED',
    formalResourceCommandRunner: validRunner,
    allowTargetValidatedDigest: valid.digest,
  });
  try {
    const client = new RunnerClient({ baseUrl: server.url, token: TOKEN });
    await client.submitExperiment(valid.plan);
    const completed = await waitForStatus(client, valid.plan.experiment.experiment_id, ['SUCCEEDED', 'FAILED']);
    assert.equal(completed.status, 'SUCCEEDED', completed.failure?.message);
    assert.equal(completed.validity, 'VALID');
    assert.equal((completed.observed_context as { resource_policy: { validity: string } }).resource_policy.validity, 'VALID');
    const commands = await client.getCommandExecutions(valid.plan.experiment.experiment_id);
    const formalCommands = commands.command_executions.filter((item) => item.resource_context !== null);
    assert.equal(formalCommands.length, valid.plan.steps.filter((item) => item.formal_context).length);
    assert.equal(formalCommands.every((item) => item.resource_context?.validity === 'VALID'), true);
    const measurements = await client.getMeasurements(valid.plan.experiment.experiment_id);
    assert.equal(measurements.measurements.every((item) =>
      (item.domain_payload.resource_policy as { validity: string }).validity === 'VALID'), true);
  } finally {
    await server.close();
  }

  const invalid = makePlan(root, 'resource-mismatch', {}, false);
  server = await startRunnerHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
    dbPath: path.join(root, 'invalid-runner.sqlite'),
    workspaceRoot: root,
    resourceEnforcement: 'REQUIRED',
    formalResourceCommandRunner: fakeResourceRunner(true),
  });
  try {
    const client = new RunnerClient({ baseUrl: server.url, token: TOKEN });
    await client.submitExperiment(invalid.plan);
    const rejected = await waitForStatus(client, invalid.plan.experiment.experiment_id, ['FAILED']);
    assert.equal(rejected.validity, 'INVALID');
    assert.equal(rejected.failure_category, 'RESOURCE_UNAVAILABLE');
    assert.equal(rejected.failure?.code, 'RESOURCE_CONSTRAINT_UNSATISFIED');
    assert.equal((await client.getMeasurements(invalid.plan.experiment.experiment_id)).measurements.length, 0);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function makePlan(root: string, name: string, options: FormalEvaluatorFixtureOptions, includePerformance: boolean) {
  const candidateRoot = path.join(root, 'candidates', name);
  const evaluatorRoot = path.join(root, 'evaluators', name);
  fs.mkdirSync(candidateRoot, { recursive: true });
  fs.mkdirSync(evaluatorRoot, { recursive: true });
  const candidateArtifact = path.join(candidateRoot, 'candidate.bin');
  fs.writeFileSync(candidateArtifact, `candidate ${name}`);
  const fixture = createFormalEvaluatorFixture(evaluatorRoot, options);
  const bundle = loadFormalEvaluatorBundle(evaluatorRoot);
  const experiment = pendingExperiment(`experiment:${name}`, fixture.digest);
  const artifactSha256 = createHash('sha256').update(fs.readFileSync(candidateArtifact)).digest('hex');
  experiment.baseline = { id: 'baseline:test', digest: artifactSha256 };
  const plan: ExperimentExecutionPlan = {
    experiment,
    candidate: { candidate_id: experiment.candidate_id, commit: 'commit', tree: 'tree', source_sha256: sourceTreeSha256(candidateRoot), workspace_path: candidateRoot },
    evaluator: { evaluator_id: 'evaluator:test', version: '1.0.0', digest: fixture.digest, workspace_path: evaluatorRoot },
    steps: createFormalEvaluatorSteps({
      bundle,
      stagedEvaluatorRoot: evaluatorRoot,
      runtimeRoot: path.join(candidateRoot, '.formal-runtime'),
      candidateArtifact: { artifactId: 'candidate:test', path: candidateArtifact, sha256: artifactSha256 },
      baselineArtifact: { artifactId: 'baseline:test', path: candidateArtifact, sha256: artifactSha256 },
      correctnessTimeoutMs: 5_000,
      performanceTimeoutMs: 5_000,
      includePerformance,
    }),
  };
  return { plan, digest: fixture.digest };
}

function pendingExperiment(id: string, evaluatorDigest: string): Experiment {
  const now = new Date().toISOString();
  return {
    schema_version: OPTIMIZATION_DOMAIN_SCHEMA_VERSION,
    experiment_id: id,
    task_id: 'opt-task:formal',
    candidate_id: `candidate:${id}`,
    type: 'FORMAL_EVALUATION',
    status: 'PENDING',
    validity: 'UNKNOWN',
    failure_category: null,
    evaluator: { id: 'evaluator:test', version: '1.0.0', digest: evaluatorDigest },
    baseline: { id: 'baseline:test' },
    declared_context: {},
    observed_context: null,
    evaluation: null,
    started_at: null,
    ended_at: null,
    created_at: now,
    updated_at: now,
  };
}

async function createHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-formal-evaluator-'));
  const server = await startRunnerHttpServer({
    host: '127.0.0.1', port: 0, token: TOKEN, dbPath: path.join(root, 'runner.sqlite'), workspaceRoot: root,
    resourceEnforcement: 'REQUIRED', formalResourceCommandRunner: fakeResourceRunner(false),
  });
  return {
    root,
    client: new RunnerClient({ baseUrl: server.url, token: TOKEN }),
    close: async () => { await server.close(); fs.rmSync(root, { recursive: true, force: true }); },
  };
}

function fakeResourceRunner(mismatch: boolean): FormalResourceCommandRunner {
  return async (command, resources, signal) => ({
    result: await runValidationCommand(command, command.cwd, { signal }),
    resourceContext: fakeResourceContext(resources, mismatch),
  });
}

function fakeResourceContext(
  resources: { cpu_set: string; numa_node: number; threads: number },
  mismatch: boolean,
): FormalResourceContext {
  const threads = String(resources.threads);
  const node = String(resources.numa_node);
  return {
    declared: { ...resources },
    applied: {
      cpu_affinity: { mechanism: 'taskset', cpu_set: resources.cpu_set },
      numa_policy: { mechanism: 'numactl', policy: 'bind', cpu_nodes: node, memory_nodes: node },
      thread_configuration: { OMP_NUM_THREADS: threads, OPENBLAS_NUM_THREADS: threads, GOTO_NUM_THREADS: threads },
    },
    observed: {
      cpu_set: mismatch ? '1' : resources.cpu_set,
      child_cpu_set: mismatch ? '1' : resources.cpu_set,
      mems_allowed_list: node,
      numa_policy: { policy: 'bind', cpu_nodes: node, node_bind: node, memory_nodes: node },
      thread_configuration: { OMP_NUM_THREADS: threads, OPENBLAS_NUM_THREADS: threads, GOTO_NUM_THREADS: threads },
      max_runtime_threads: resources.threads,
      runtime_thread_observation: 'OBSERVED',
    },
    enforcement: {
      cpu_set: mismatch ? 'NOT_ENFORCED' : 'ENFORCED',
      numa_node: 'ENFORCED',
      threads: 'ENFORCED',
    },
    validity: mismatch ? 'INVALID' : 'VALID',
    errors: mismatch ? ['observed CPU set differs from declared context'] : [],
  };
}

async function waitForStatus(
  client: RunnerClient,
  id: string,
  statuses: readonly ExperimentStatusResponse['status'][],
): Promise<ExperimentStatusResponse> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const value = await client.getExperiment(id);
    if (statuses.includes(value.status)) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`experiment ${id} did not reach ${statuses.join('/')}`);
}
