import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Experiment } from '../src/contracts/optimization-domain.js';
import { OPTIMIZATION_DOMAIN_SCHEMA_VERSION } from '../src/contracts/optimization-domain.js';
import type { ExperimentExecutionPlan, ExperimentStatusResponse } from '../src/contracts/runner-rpc.js';
import { RunnerClient, RunnerClientError } from '../src/client/runner-client.js';
import { startRunnerHttpServer, type RunningRunnerServer } from '../src/runner/http-server.js';
import { SqliteRunnerStore } from '../src/runner/sqlite-runner-store.js';
import { ExperimentExecutor } from '../src/runner/experiment-executor.js';
import { MachineCoordinator } from '../src/runner/machine-coordinator.js';
import { sourceTreeSha256 } from '../src/core/source-identity.js';
import { evaluatorBundleSha256, loadFormalEvaluatorBundle } from '../src/evaluator/formal-evaluator.js';
import { createFormalEvaluatorSteps } from '../src/evaluator/formal-plan.js';
import { parseValidationQuality, validationQualityResult } from '../src/evaluator/validation-quality.js';
import { createFormalEvaluatorFixture } from './formal-evaluator-fixture.js';
import { fakeEnforcedResourceRunner, fixtureResourceContext } from './formal-resource-fixture.js';
import { buildSshCommandArgs, serializeRemoteArgv } from '../src/testpack/remote-transport.js';
import { runValidationCommand } from '../src/workspace/validation-runner.js';
import { exportGitSourceArchive } from '../src/workspace/git-source-archive.js';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { sourceTreeSha256Async } from '../src/core/source-identity.js';
import { VALIDATION_PYTHON_HARNESS } from '../src/application/validation-python-harness.js';
import { stageContentTreeViaRunner } from '../src/workspace/runner-content-staging.js';

const TOKEN = 'runner-test-token-not-a-secret';

test('testing assets and pinned library files stage through Runner RPC without SSH', async () => {
  const item = await harness();
  try {
    const local = path.join(item.root, 'local-assets');
    fs.mkdirSync(path.join(local, 'include'), { recursive: true });
    fs.writeFileSync(path.join(local, 'manifest.json'), '{"version":1}\n');
    fs.writeFileSync(path.join(local, 'include', 'api.h'), 'int api(void);\n');
    const remote = path.join(item.root, 'run', 'development', 'assets', 'source').replaceAll('\\', '/');
    const staged = await stageContentTreeViaRunner({ localRoot: local, remoteRoot: remote, runner: item.client });
    assert.equal(staged.content_sha256, sourceTreeSha256(local));
    assert.equal(fs.readFileSync(path.join(staged.remote_root, 'include', 'api.h'), 'utf8'), 'int api(void);\n');

    const pinned = path.join(item.root, 'local-bundle');
    fs.mkdirSync(path.join(pinned, 'lib'), { recursive: true });
    const library = Buffer.from('library and dependency bytes');
    fs.writeFileSync(path.join(pinned, 'lib', 'libfixture.so'), library);
    const file = { path: 'lib/libfixture.so', bytes: library.length, sha256: createHash('sha256').update(library).digest('hex') };
    const bundleRoot = path.join(item.root, 'run', 'subjects', 'baseline', 'source').replaceAll('\\', '/');
    await stageContentTreeViaRunner({ localRoot: pinned, remoteRoot: bundleRoot, runner: item.client, files: [file] });
    assert.deepEqual(fs.readFileSync(path.join(bundleRoot, 'lib', 'libfixture.so')), library);
    await assert.rejects(stageContentTreeViaRunner({ localRoot: pinned,
      remoteRoot: path.join(item.root, 'run', 'subjects', 'changed', 'source').replaceAll('\\', '/'),
      runner: item.client, files: [{ ...file, sha256: '0'.repeat(64) }] }), /内容已变化/);
  } finally { await item.server.close(); fs.rmSync(item.root, { recursive: true, force: true }); }
});

test('Runner serves only recorded precision files and the client verifies their complete bytes', async () => {
  const item = await harness();
  try {
    const raw = Buffer.alloc(200_000, 7), digest = createHash('sha256').update(raw).digest('hex');
    const diagnosticBytes = Buffer.from(JSON.stringify({ actual_values: [1, 2], reference_values: [1, 2] }));
    const diagnosticDigest = createHash('sha256').update(diagnosticBytes).digest('hex');
    const runRoot = path.join(item.root, 'run'), directory = path.join(runRoot, 'development', 'runtime', 'precision-captures');
    fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(path.join(directory, `${digest}.bin`), raw);
    fs.writeFileSync(path.join(directory, `${diagnosticDigest}.bin`), diagnosticBytes);
    const capture = { name: 'y', dtype: 'f32', byte_order: 'little', size: raw.length, sha256: digest, file_sha256: digest };
    const observation = { kind: 'CORRECTNESS_CASE', role: 'CANDIDATE', subject_id: 'case', sample_index: null, value: 'PASS', unit: null, validity: 'VALID',
      domain_payload: { precision_call: { input_buffers: [], output_buffers: [capture] }, diagnostics: { full_record_file:
        { sha256: diagnosticDigest, file_sha256: diagnosticDigest, size: diagnosticBytes.length, format: 'json-utf8' } } } };
    const run = plan(item.root, 'capture:recorded', `console.log(${JSON.stringify('COREPILOT_MEASUREMENT ' + JSON.stringify(observation))})`, { measurements: true });
    run.output_directory = path.join(runRoot, 'logs'); run.experiment.declared_context = { classification: 'INDEPENDENT_TEST' };
    const capabilities = (await item.client.probe()).health.capabilities;
    assert.equal(capabilities?.precision_capture_files_v1, 1);
    assert.equal(capabilities?.input_preflight_resources_v1, 1);
    await item.client.submitExperiment(run); await waitForStatus(item.client, run.experiment.experiment_id, ['SUCCEEDED']);
    const target = path.join(item.root, 'download', 'capture.bin');
    await item.client.downloadPrecisionCapture(run.experiment.experiment_id, digest, raw.length, target);
    assert.deepEqual(fs.readFileSync(target), raw);
    const diagnosticsTarget = path.join(item.root, 'download', 'diagnostics.json');
    await item.client.downloadPrecisionCapture(run.experiment.experiment_id, diagnosticDigest, diagnosticBytes.length, diagnosticsTarget);
    assert.deepEqual(fs.readFileSync(diagnosticsTarget), diagnosticBytes);
    await assert.rejects(item.client.downloadPrecisionCapture(run.experiment.experiment_id, '0'.repeat(64), raw.length, path.join(item.root, 'missing.bin')));
    fs.writeFileSync(path.join(directory, `${digest}.bin`), Buffer.alloc(raw.length, 8));
    await assert.rejects(item.client.downloadPrecisionCapture(run.experiment.experiment_id, digest, raw.length, path.join(item.root, 'changed.bin')), /SHA-256 mismatch/);
    assert.equal(fs.existsSync(path.join(item.root, 'changed.bin')), false);
  } finally { await item.server.close(); fs.rmSync(item.root, { recursive: true, force: true }); }
});

test('Runner executes both real fixture libraries through the generated adapter', async t => {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  if (spawnSync(python, ['--version'], { windowsHide: true }).status !== 0 || spawnSync('gcc', ['--version'], { windowsHide: true }).status !== 0) return t.skip('Python or C compiler unavailable');
  const item = await harness();
  try {
    const root = item.root, support = path.join(root, 'support');
    fs.mkdirSync(support); fs.mkdirSync(path.join(root, 'correctness'));
    fs.writeFileSync(path.join(support, 'corepilot_test.py'), VALIDATION_PYTHON_HARNESS);
    fs.writeFileSync(path.join(root, 'test-plan.json'), JSON.stringify({ candidate_api: 'unused', baseline_api: 'unused' }));
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ correctness: { tolerance: {} } }));
    fs.writeFileSync(path.join(root, 'correctness', 'cases.json'), JSON.stringify({ cases: [{ case_id: 'fixed', parameters: { n: 4 } }] }));
    const script = path.join(support, 'test.py');
    fs.writeFileSync(script, `import os\nfrom corepilot_test import TestContext\nc=TestContext.for_correctness(__file__)\nl=c.load_library()\na=c.plan['baseline_api'] if c.role=='BASELINE' else c.plan['candidate_api']\nv=l[a]()\nc.emit_correctness(v==9, {'actual':v,'pid':os.getpid()})\n`);
    const run = plan(root, 'independent:loaded-pair', '');
    run.experiment.declared_context = { classification: 'INDEPENDENT_TEST' };
    run.steps = (['CANDIDATE', 'BASELINE'] as const).map((role, index) => {
      const api = index ? 'other_symbol' : 'candidate_symbol', source = path.join(root, role + '.c');
      const artifact = path.join(root, role + (process.platform === 'win32' ? '.dll' : '.so'));
      fs.writeFileSync(source, `#if defined(_WIN32)\n__declspec(dllexport)\n#endif\nint ${api}(void){return ${index ? 9 : 7};}\n`);
      const compiled = spawnSync('gcc', ['-shared', '-fPIC', '-o', artifact, source], { encoding: 'utf8', windowsHide: true });
      assert.equal(compiled.status, 0, compiled.stderr);
      return { step: 'CORRECTNESS' as const, independent_correctness: true as const,
        command: { executable: python, args: [script, 'fixed', artifact, '1', root], cwd: root, timeout_ms: 5000,
          environment: { COREPILOT_TEST_ASSETS_ROOT: root, COREPILOT_TEST_SEED: '5', COREPILOT_INNER_ITERATIONS: '1', COREPILOT_TIMING_SCOPE: 'kernel',
            COREPILOT_CORRECTNESS_ROLE: role, COREPILOT_CANDIDATE_API: 'candidate_symbol', COREPILOT_BASELINE_API: 'other_symbol' } },
        formal_context: { phase: 'CORRECTNESS_CASE' as const, subject_id: 'fixed', role, iteration_index: null, parameters: { n: 4 },
          artifact: { artifact_id: role, path: artifact, sha256: createHash('sha256').update(fs.readFileSync(artifact)).digest('hex') }, resources: { threads: 1, cpu_set: '0', numa_node: 0 } } };
    });
    await item.client.submitExperiment(run);
    assert.equal((await waitForStatus(item.client, run.experiment.experiment_id, ['FAILED'])).failure_category, 'CORRECTNESS_FAILURE');
    const rows = (await item.client.getMeasurements(run.experiment.experiment_id)).measurements;
    assert.equal(rows.length, 2);
    for (const row of rows) {
      const baseline = row.role === 'BASELINE';
      assert.equal((row.domain_payload.diagnostics as { actual: number }).actual, baseline ? 9 : 7);
      assert.equal(row.value, baseline ? 'PASS' : 'FAIL');
      assert.equal((row.domain_payload.symbol_resolution as { api: string }).api, baseline ? 'other_symbol' : 'candidate_symbol');
      assert.ok(row.domain_payload.runner_artifact_path_check);
    }
    assert.notEqual((rows[0].domain_payload.diagnostics as { pid: number }).pid, (rows[1].domain_payload.diagnostics as { pid: number }).pid);
  } finally { await item.server.close(); fs.rmSync(item.root, { recursive: true, force: true }); }
});

for (const affected of ['CANDIDATE', 'BASELINE'] as const) test(`SIGILL on ${affected} preserves healthy cases and stops later commands for the affected side`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-sigill-'));
  const store = new SqliteRunnerStore(path.join(root, 'runner.sqlite'));
  const executor = new ExperimentExecutor(store, { workspaceRoot: root, resourceEnforcement: 'REQUIRED',
    formalResourceCommandRunner: async (command, resources) => {
      const [role, caseId, artifact, digest] = command.args;
      const crashed = role === affected;
      const observation = { kind: 'CORRECTNESS_CASE', role, subject_id: caseId, sample_index: null, value: 'PASS', unit: null,
        validity: 'VALID', domain_payload: { parameters: {}, artifact_identity: { sha256: digest, input_path: artifact, resolved_symbol_path: artifact },
          evaluator_binary_identity: { sha256: 'a'.repeat(64) }, diagnostics: { fixture: true } } };
      const resourceContext = fixtureResourceContext(resources);
      if (crashed) resourceContext.observed.child_cpu_set = null;
      return { result: { command: command.executable, args: command.args, cwd: root, timeout_ms: 1000,
        start_time: '', end_time: '', duration_ms: 1, ok: !crashed, timed_out: false, cancelled: false,
        // The crashed command even printed a plausible measurement.
        stdout: 'COREPILOT_MEASUREMENT ' + JSON.stringify(observation), stderr: '',
        exit_code: !crashed ? 0 : affected === 'BASELINE' ? 132 : null,
        ...(crashed && affected === 'CANDIDATE' ? { signal: 'SIGILL' } : {}) }, resourceContext };
    } });
  executor.initialize();
  try {
    const id = 'independent:sigill', run = plan(root, id, '');
    run.experiment.declared_context = { classification: 'INDEPENDENT_TEST' };
    run.steps = ['first', 'second'].flatMap(caseId => (['CANDIDATE', 'BASELINE'] as const).map(role => {
      const artifact = path.join(root, role), digest = createHash('sha256').update(role).digest('hex');
      fs.writeFileSync(artifact, role);
      return { step: 'CORRECTNESS' as const, independent_correctness: true as const,
        command: { executable: 'fixture-command', args: [role, caseId, artifact, digest], cwd: root, timeout_ms: 1000, environment: {} },
        formal_context: { phase: 'CORRECTNESS_CASE' as const, subject_id: caseId, role, iteration_index: null, parameters: {},
          artifact: { artifact_id: role, path: artifact, sha256: digest }, resources: { threads: 1, cpu_set: '0', numa_node: 0 } } };
    }));
    run.steps.push({ step: 'PERFORMANCE', command: run.steps[0].command });
    executor.submit(run);
    for (let i = 0; i < 200 && executor.getExperiment(id)?.status !== 'FAILED'; i++) await new Promise(resolve => setTimeout(resolve, 10));
    const commands = executor.getCommandExecutions(id)!.command_executions;
    const crashed = commands.filter(command => command.correctness_subject?.role === affected);
    assert.equal(commands.length, 3);
    assert.equal(crashed.length, 1);
    assert.equal(crashed[0].correctness_subject?.case_id, 'first');
    assert.equal(crashed[0].signal, affected === 'CANDIDATE' ? 'SIGILL' : undefined);
    assert.equal(crashed[0].exit_code, affected === 'CANDIDATE' ? null : 132);
    const failure = executor.getExperiment(id)?.failure;
    assert.equal(failure?.code, affected === 'CANDIDATE' ? 'ILLEGAL_INSTRUCTION' : 'SUSPECTED_ILLEGAL_INSTRUCTION');
    assert.equal(failure.command_execution_id, crashed[0].command_execution_id);
    assert.deepEqual(executor.getMeasurements(id)!.measurements.map(m => [m.role, m.subject_id]).sort(),
      ['first', 'second'].map(caseId => [affected === 'CANDIDATE' ? 'BASELINE' : 'CANDIDATE', caseId]));
  } finally { await executor.shutdown(); executor.closeStore(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('independent correctness retains both roles after a reported FAIL and skips performance', async () => {
  const item = await harness();
  try {
    const run = plan(item.root, 'independent:pair', '');
    run.experiment.declared_context = { classification: 'INDEPENDENT_TEST' };
    run.steps = (['CANDIDATE', 'BASELINE'] as const).map((role, index) => {
      const artifact = path.join(item.root, `${role}.bin`);
      fs.writeFileSync(artifact, role);
      const digest = createHash('sha256').update(role).digest('hex');
      const observation = { kind: 'CORRECTNESS_CASE', role, subject_id: 'case', sample_index: null, value: index ? 'PASS' : 'FAIL', unit: null, validity: 'VALID',
        domain_payload: { parameters: { n: 3 }, artifact_identity: { sha256: digest, input_path: artifact, resolved_symbol_path: artifact },
          evaluator_binary_identity: { sha256: 'a'.repeat(64) }, diagnostics: { output: index ? 9 : 7 } } };
      return { step: 'CORRECTNESS' as const, independent_correctness: true as const,
        command: { executable: process.execPath, args: ['-e', `console.log(${JSON.stringify('COREPILOT_MEASUREMENT ' + JSON.stringify(observation))});${index ? '' : 'process.exit(1)'}`], cwd: item.root, environment: {}, timeout_ms: 5000 },
        formal_context: { phase: 'CORRECTNESS_CASE' as const, subject_id: 'case', role, iteration_index: null, parameters: { n: 3 },
          artifact: { artifact_id: role, path: artifact, sha256: digest }, resources: { threads: 1, cpu_set: '0', numa_node: 0 } } };
    });
    run.steps.push({ step: 'PERFORMANCE', command: { executable: process.execPath, args: ['-e', "console.log('must not run')"], cwd: item.root, environment: {}, timeout_ms: 5000 } });
    assert.equal((await item.client.health()).capabilities?.independent_correctness_v1, 1);
    await item.client.submitExperiment(run);
    const status = await waitForStatus(item.client, run.experiment.experiment_id, ['FAILED']);
    assert.equal(status.failure_category, 'CORRECTNESS_FAILURE');
    const observations = (await item.client.getMeasurements(run.experiment.experiment_id)).measurements;
    assert.deepEqual(observations.map(row => [row.role, row.value, row.domain_payload.diagnostics]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))), [['BASELINE', 'PASS', { output: 9 }], ['CANDIDATE', 'FAIL', { output: 7 }]]);
    assert.ok(observations.every(row => row.domain_payload.runner_artifact_path_check));
    const commands = (await item.client.getCommandExecutions(run.experiment.experiment_id)).command_executions;
    assert.deepEqual(commands.map(row => row.exit_code).sort(), [0, 1]);
  } finally { await item.server.close(); fs.rmSync(item.root, { recursive: true, force: true }); }
});

test('unchanged correctness code executes known-bad implementations; valid FAIL detects a defect, crashes and self-passing tests do not', async () => {
  const item = await harness();
  try {
    const good = path.join(item.root, 'correct.cjs'), bad = path.join(item.root, 'missing-tail.cjs');
    fs.writeFileSync(good, 'module.exports = a => a.map(x => x * 2);');
    fs.writeFileSync(bad, 'module.exports = a => a.map((x,i) => i < 16 ? x * 2 : 0);');
    const script = path.join(item.root, 'check.cjs');
    fs.writeFileSync(script, `const fs=require('fs'),crypto=require('crypto');const artifact=process.argv[2];
const values=Array.from({length:17},(_,i)=>i+1), result=require(artifact)(values);
const passed=result.length===values.length && result.every((x,i)=>x===values[i]*2);
console.log('COREPILOT_MEASUREMENT '+JSON.stringify({kind:'CORRECTNESS_CASE',role:'EVALUATOR',subject_id:'tail17',sample_index:null,value:passed?'PASS':'FAIL',unit:null,validity:'VALID',domain_payload:{parameters:{length:17},artifact_identity:{sha256:crypto.createHash('sha256').update(fs.readFileSync(artifact)).digest('hex'),input_path:artifact,resolved_symbol_path:artifact},evaluator_binary_identity:{sha256:'${'c'.repeat(64)}'}}}));`);
    for (const [id, artifact, expected] of [['correct', good, 'MISSED'], ['fault', bad, 'DETECTED']] as const) {
      const run = plan(item.root, `sensitivity:${id}`, '');
      run.steps[0] = { step: 'CORRECTNESS', command: { executable: process.execPath, args: [script, artifact], cwd: item.root, environment: {}, timeout_ms: 5000 },
        formal_context: { phase: 'CORRECTNESS_CASE', role: 'EVALUATOR', subject_id: 'tail17', iteration_index: null, parameters: { length: 17 },
          resources: { threads: 1, cpu_set: '0', numa_node: 0 }, artifact: { artifact_id: `sensitivity:${id}`, path: artifact, sha256: null } },
        diagnostic_probe: { probe_id: id, defect: 'omits SIMD tail', input_id: 'tail17' } };
      await item.client.submitExperiment(run);
      assert.equal((await waitForStatus(item.client, run.experiment.experiment_id, ['SUCCEEDED', 'FAILED'])).status, 'SUCCEEDED');
      const measured = (await item.client.getMeasurements(run.experiment.experiment_id)).measurements;
      assert.equal(measured.length, 1); assert.equal(measured[0].kind, 'OBSERVATION'); assert.equal(measured[0].value, expected);
      const commands = (await item.client.getCommandExecutions(run.experiment.experiment_id)).command_executions;
      assert.equal(measured[0].domain_payload.command_execution_id, commands[0].command_execution_id);
      const quality = parseValidationQuality({ schema_version: 1, coverage: [], probes: [{ probe_id: id, defect: 'omits SIMD tail',
        artifact: 'sensitivity/probe.so', input_ids: ['tail17'] }] }, ['tail17']);
      assert.equal(validationQualityResult(quality, [{ input_id: 'tail17' }], measured, commands, ['tail17']).status,
        expected === 'DETECTED' ? 'PASSED' : 'FAILED', 'the original Runner output is independently checked');
    }
    fs.writeFileSync(bad, 'throw new Error("broken ABI")');
    const crash = plan(item.root, 'sensitivity:crash', '');
    crash.steps[0] = { step: 'CORRECTNESS', command: { executable: process.execPath, args: [script, bad], cwd: item.root, environment: {}, timeout_ms: 5000 },
      formal_context: { phase: 'CORRECTNESS_CASE', role: 'EVALUATOR', subject_id: 'tail17', iteration_index: null, parameters: { length: 17 },
        resources: { threads: 1, cpu_set: '0', numa_node: 0 }, artifact: { artifact_id: 'sensitivity:crash', path: bad, sha256: null } },
      diagnostic_probe: { probe_id: 'crash', defect: 'broken ABI', input_id: 'tail17' } };
    await item.client.submitExperiment(crash);
    assert.equal((await waitForStatus(item.client, 'sensitivity:crash', ['FAILED'])).failure_category, 'EVALUATOR_FAILURE');
    assert.equal((await item.client.getMeasurements('sensitivity:crash')).measurements.length, 0);

    // A test program can print FAIL and then crash; that is not a completed
    // diagnostic and must not become evidence that the defect was detected.
    fs.writeFileSync(bad, 'module.exports = a => a.map((x,i) => i < 16 ? x * 2 : 0);');
    const source = fs.readFileSync(script, 'utf8');
    for (const [name, suffix, code] of [['throw', "throw new Error('late failure')", 1], ['exit', 'process.exit(2)', 2]] as const) {
      fs.writeFileSync(script, `${source}\n${suffix};`);
      const lateCrash = structuredClone(crash);
      lateCrash.experiment.experiment_id = `sensitivity:late-${name}`;
      await item.client.submitExperiment(lateCrash);
      assert.equal((await waitForStatus(item.client, lateCrash.experiment.experiment_id, ['FAILED'])).failure_category, 'EVALUATOR_FAILURE');
      assert.equal((await item.client.getMeasurements(lateCrash.experiment.experiment_id)).measurements.length, 0);
      const commands = (await item.client.getCommandExecutions(lateCrash.experiment.experiment_id)).command_executions;
      assert.equal(commands[0].exit_code, code);
      assert.match(commands[0].stdout, /COREPILOT_MEASUREMENT/);
    }
    fs.writeFileSync(script, `${source}\nprocess.stdout.write('x'.repeat(2200000));`);
    const truncated = structuredClone(crash);
    truncated.experiment.experiment_id = 'sensitivity:truncated';
    await item.client.submitExperiment(truncated);
    const truncatedStatus = await waitForStatus(item.client, truncated.experiment.experiment_id, ['FAILED']);
    assert.equal(truncatedStatus.failure_category, 'INVALID_EXPERIMENT');
    assert.equal((await item.client.getMeasurements(truncated.experiment.experiment_id)).measurements.length, 0);
    const truncatedCommands = (await item.client.getCommandExecutions(truncated.experiment.experiment_id)).command_executions;
    assert.equal(truncatedCommands[0].stdout_truncated, true);
  } finally { await item.server.close(); fs.rmSync(item.root, { recursive: true, force: true }); }
});

test('Runner RPC stages pinned source bytes and exports live logs plus new build artifacts in one discoverable run', async () => {
  const item = await harness();
  const repo = path.join(item.root, 'export-repo'); fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  git('init', '--initial-branch=main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'source.c'), 'int answer(void){return 42;}\n');
  fs.writeFileSync(path.join(repo, 'old.so'), 'tracked fixture, not a new build product');
  git('add', '.'); git('commit', '-m', 'pinned source');
  const archive = await exportGitSourceArchive(repo, git('rev-parse', 'HEAD'), path.join(item.root, 'source.tar.gz'));
  const run = path.join(item.root, 'projects', 'fixture', 'branches', 'main', 'runs', 'baseline-1');
  try {
    await assert.rejects(item.client.uploadSourceArchive({ filename: archive.path, sha256: '0'.repeat(64), workspacePath: path.join(run, 'source') }), /SHA-256/);
    const staged = await item.client.uploadSourceArchive({ filename: archive.path, sha256: archive.sha256, workspacePath: path.join(run, 'source') });
    assert.equal(staged.source_sha256, sourceTreeSha256(staged.workspace_path));
    assert.equal(staged.source_sha256, await sourceTreeSha256Async(staged.workspace_path));
    const release = path.join(item.root, 'release-build');
    const buildRoot = path.join(run, 'build');
    const build = plan(item.root, 'experiment:archive-build', `const fs=require('fs');console.log('compile-start');const timer=setInterval(()=>{if(!fs.existsSync(${JSON.stringify(release)}))return;clearInterval(timer);fs.mkdirSync(${JSON.stringify(path.join(buildRoot, 'CMakeFiles'))},{recursive:true});fs.writeFileSync(${JSON.stringify(path.join(buildRoot, 'CMakeFiles', 'compiler-probe.exe'))},'compiler detection');fs.writeFileSync(${JSON.stringify(path.join(buildRoot, 'libfixture.so'))},'new fixture artifact');console.log('compile-done');},25);`);
    build.steps[0].execution_domain = 'CANDIDATE'; build.steps[0].command.cwd = staged.workspace_path;
    build.candidate = { candidate_id: build.experiment.candidate_id, commit: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}'), source_sha256: staged.source_sha256, workspace_path: staged.workspace_path };
    build.output_directory = path.join(run, 'logs');
    build.build_directory = buildRoot;
    await item.client.submitExperiment(build);
    let streaming = false;
    for (let i = 0; i < 80; i++) { if ((await item.client.getExecutionOutput(build.experiment.experiment_id))?.stdout.includes('compile-start')) { streaming = true; break; } await new Promise(resolve => setTimeout(resolve, 25)); }
    assert.equal(streaming, true, 'logs are visible before the command finishes');
    assert.equal((await item.client.getExperiment(build.experiment.experiment_id)).status, 'RUNNING');
    fs.writeFileSync(release, 'done');
    await waitForStatus(item.client, build.experiment.experiment_id, ['SUCCEEDED']);
    const output = await item.client.getExecutionOutput(build.experiment.experiment_id);
    assert.match(output!.stdout, /compile-done/);
    assert.deepEqual(output!.artifacts!.map(file => file.relative_path), ['build/libfixture.so']);
    assert.equal(fs.readFileSync(output!.artifacts![0].path, 'utf8'), 'new fixture artifact');
    assert.equal(JSON.parse(fs.readFileSync(path.join(run, 'run.json'), 'utf8')).experiment.status, 'SUCCEEDED');
    assert.equal(git('worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree ')).length, 1);
  } finally { await item.server.close(); fs.rmSync(item.root, { recursive: true, force: true }); }
});

test('Git archive exports committed long paths without a Control checkout or index mutation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-archive-long-'));
  try {
    execFileSync('git', ['init', '--initial-branch=main', root], { windowsHide: true });
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true }).trim();
    git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
    const blob = spawnSync('git', ['-C', root, 'hash-object', '-w', '--stdin'], { input: 'committed bytes', encoding: 'utf8', windowsHide: true }).stdout.trim();
    const longPath = `ctest/build/${'directory-'.repeat(12)}/${'function-'.repeat(12)}/function.cpp.o.d`;
    git('update-index', '--add', '--cacheinfo', `100644,${blob},${longPath}`); git('commit', '-m', 'long path object');
    const before = git('status', '--porcelain');
    const archive = await exportGitSourceArchive(root, git('rev-parse', 'HEAD'), path.join(root, '.git', 'export.tar.gz'));
    assert.ok(execFileSync('tar', ['-tf', archive.path], { encoding: 'utf8' }).includes(longPath));
    assert.equal(fs.existsSync(path.join(root, 'ctest')), false);
    assert.equal(git('status', '--porcelain'), before);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('SSH transport preserves bash -lc scripts as one quoted remote argv', () => {
  const script = "rm -rf -- '/tmp/a b' && mkdir -p -- '/tmp/a b'";
  const serialized = serializeRemoteArgv(['bash', '-lc', script]);
  assert.equal(serialized, "'bash' '-lc' 'rm -rf -- '\"'\"'/tmp/a b'\"'\"' && mkdir -p -- '\"'\"'/tmp/a b'\"'\"''");
  const args = buildSshCommandArgs('target-alias', ['bash', '-lc', script]);
  assert.deepEqual(args.slice(-2), ['target-alias', serialized]);
});

test('unqualified development comparisons enforce declared resources and reject changed workload parameters', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-controlled-draft-'));
  const artifact = path.join(root, 'artifact.so'); fs.writeFileSync(artifact, 'fixture artifact');
  const digest = createHash('sha256').update(fs.readFileSync(artifact)).digest('hex');
  let enforced = 0;
  const server = await startRunnerHttpServer({ host: '127.0.0.1', port: 0, token: TOKEN, dbPath: path.join(root, 'runner.sqlite'), workspaceRoot: root,
    resourceEnforcement: 'REQUIRED', formalResourceCommandRunner: async (command, resources, signal) => {
      enforced++;
      assert.deepEqual(resources, { threads: 2, cpu_set: '2-3', numa_node: 1 });
      assert.equal(command.environment.OMP_NUM_THREADS, '2');
      return { result: await runValidationCommand(command, command.cwd, { signal }), resourceContext: {
        declared: resources, applied: { cpu_affinity: { mechanism: 'taskset', cpu_set: '2-3' },
          numa_policy: { mechanism: 'numactl', policy: 'bind', cpu_nodes: '1', memory_nodes: '1' },
          thread_configuration: { OMP_NUM_THREADS: '2', OPENBLAS_NUM_THREADS: '2', GOTO_NUM_THREADS: '2' } },
        observed: { cpu_set: '2-3', child_cpu_set: '2-3', mems_allowed_list: '1',
          numa_policy: { policy: 'bind', cpu_nodes: '1', node_bind: '1', memory_nodes: '1' },
          thread_configuration: { OMP_NUM_THREADS: '2', OPENBLAS_NUM_THREADS: '2', GOTO_NUM_THREADS: '2' }, max_runtime_threads: 2, runtime_thread_observation: 'OBSERVED' },
        enforcement: { cpu_set: 'ENFORCED', numa_node: 'ENFORCED', threads: 'ENFORCED' }, validity: 'VALID', errors: [] } };
    } });
  const client = new RunnerClient({ baseUrl: server.url, token: TOKEN });
  try {
    for (const length of [64, 32]) {
      const id = `draft-parameters-${length}`;
      const observation = { kind: 'PERFORMANCE_SAMPLE', role: 'BASELINE', subject_id: 'length-64', sample_index: 0, value: 0.1, unit: 'seconds', validity: 'VALID',
        domain_payload: { parameters: { length }, artifact_identity: { sha256: digest, input_path: artifact, resolved_symbol_path: artifact }, benchmark_identity: { sha256: 'a'.repeat(64) } } };
      const execution = plan(root, id, `console.log(${JSON.stringify('COREPILOT_MEASUREMENT ' + JSON.stringify(observation))})`, { measurements: true });
      execution.steps[0].step = 'PERFORMANCE';
      execution.steps[0].formal_context = { phase: 'PERFORMANCE_SAMPLE', subject_id: 'length-64', role: 'BASELINE', iteration_index: 0,
        parameters: { length: 64, threads: 2 }, artifact: { artifact_id: 'baseline', path: artifact, sha256: digest }, resources: { threads: 2, cpu_set: '2-3', numa_node: 1 } };
      await client.submitExperiment(execution);
      const result = await waitForStatus(client, id, ['SUCCEEDED', 'FAILED']);
      assert.equal(result.status, length === 64 ? 'SUCCEEDED' : 'FAILED');
      if (length === 32) assert.match(result.failure?.message ?? '', /parameters differ/);
      else {
        const env = (result.observed_context as { measurement_environment: { before: { declared_cpu_observations: { scope: string; cpus: Array<{ cpu: number }> } }; after: { declared_cpu_observations: { cpus: Array<{ cpu: number }> } } } }).measurement_environment;
        assert.equal(env.before.declared_cpu_observations.scope, 'declared');
        assert.deepEqual(env.before.declared_cpu_observations.cpus.map(row => row.cpu), [2, 3]);
        assert.deepEqual(env.after.declared_cpu_observations.cpus.map(row => row.cpu), [2, 3]);
        for (const snapshot of [env.before, env.after]) {
          const counters = (snapshot as unknown as { declared_cpu_time_counters: { cpus: Array<{ cpu: number }> } | null }).declared_cpu_time_counters;
          if (process.platform === 'linux') assert.deepEqual(counters?.cpus.map(row => row.cpu), [2, 3]);
          else assert.equal(counters, null);
        }
        const measurements = await client.getMeasurements(id);
        assert.equal(measurements.measurements[0].domain_payload.development_only, true);
        assert.equal(measurements.measurements[0].evaluator, null);
      }
    }
    assert.equal(enforced, 2);
  } finally { await server.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

interface Harness {
  root: string;
  dbPath: string;
  server: RunningRunnerServer;
  client: RunnerClient;
}

async function harness(existing?: { root: string; dbPath: string }, requireResources = false): Promise<Harness> {
  const root = existing?.root ?? fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-runner-'));
  const dbPath = existing?.dbPath ?? path.join(root, 'runner.sqlite');
  const server = await startRunnerHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
    dbPath,
    workspaceRoot: root,
    ...(requireResources ? { resourceEnforcement: 'REQUIRED' as const, formalResourceCommandRunner: fakeEnforcedResourceRunner } : {}),
  });
  return { root, dbPath, server, client: new RunnerClient({ baseUrl: server.url, token: TOKEN }) };
}

function pendingExperiment(id: string): Experiment {
  const now = new Date().toISOString();
  return {
    schema_version: OPTIMIZATION_DOMAIN_SCHEMA_VERSION,
    experiment_id: id,
    task_id: 'opt-task:test',
    candidate_id: `candidate:${id}`,
    type: 'DEVELOPMENT_FEEDBACK',
    status: 'PENDING',
    validity: 'UNKNOWN',
    failure_category: null,
    evaluator: { id: 'evaluator:test' },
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

function plan(root: string, id: string, script: string, options: { measurements?: boolean; timeoutMs?: number } = {}): ExperimentExecutionPlan {
  return {
    experiment: pendingExperiment(id),
    steps: [{
      step: 'BUILD',
      command: {
        executable: process.execPath,
        args: ['-e', script],
        cwd: root,
        environment: {},
        timeout_ms: options.timeoutMs ?? 5_000,
      },
      ...(options.measurements ? { measurements_from_stdout: true } : {}),
    }],
  };
}

async function waitForStatus(client: RunnerClient, id: string, statuses: readonly ExperimentStatusResponse['status'][], timeoutMs = 5_000): Promise<ExperimentStatusResponse> {
  const deadline = Date.now() + timeoutMs;
  let latest: ExperimentStatusResponse | null = null;
  while (Date.now() < deadline) {
    latest = await client.getExperiment(id);
    if (statuses.includes(latest.status)) return latest;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`experiment ${id} did not reach ${statuses.join('/')} (last=${latest?.status ?? 'none'})`);
}

test('Runner owns one durable FIFO lane across builds and measurements, queued cancellation never starts a process', async () => {
  const item = await harness();
  try {
    await item.client.submitExperiment(plan(item.root, 'queue:first', "setTimeout(()=>console.log('first finished'),350)"));
    await waitForStatus(item.client, 'queue:first', ['RUNNING']);
    await item.client.submitExperiment(plan(item.root, 'queue:cancel', "console.log('must never execute')"));
    await item.client.submitExperiment(plan(item.root, 'queue:last', "console.log('last finished')"));
    const queued = await item.client.getExperiment('queue:last');
    assert.equal(queued.status, 'PENDING'); assert.equal(queued.queue?.position, 2);
    assert.equal(queued.queue?.waiting_for, 'queue:first');
    assert.equal((await item.client.getCommandExecutions('queue:last')).command_executions.length, 0);
    await item.client.cancelExperiment('queue:cancel');
    await waitForStatus(item.client, 'queue:last', ['SUCCEEDED']);
    assert.equal((await item.client.getCommandExecutions('queue:cancel')).command_executions.length, 0);
    const first = (await item.client.getCommandExecutions('queue:first')).command_executions[0];
    const last = (await item.client.getCommandExecutions('queue:last')).command_executions[0];
    assert.ok(Date.parse(last.start_time) >= Date.parse(first.end_time));
    assert.ok(((await item.client.getExperiment('queue:last')).queue?.wait_ms ?? 0) > 0);
    assert.ok((await item.client.getExperiment('queue:last')).observed_context?.measurement_environment);
  } finally { await item.server.close(); fs.rmSync(item.root, { recursive: true, force: true }); }
});

test('separate Runner databases coordinate a shared machine lane and preserve unknown ownership', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-shared-machine-'));
  const common = { host: '127.0.0.1', port: 0, token: TOKEN, workspaceRoot: root, machineCoordinatorPath: path.join(root, 'machine.sqlite') };
  const first = await startRunnerHttpServer({ ...common, dbPath: path.join(root, 'runner-a.sqlite') });
  const second = await startRunnerHttpServer({ ...common, dbPath: path.join(root, 'runner-b.sqlite') });
  const a = new RunnerClient({ baseUrl: first.url, token: TOKEN });
  const b = new RunnerClient({ baseUrl: second.url, token: TOKEN });
  try {
    const [aInfo, bInfo] = await Promise.all([a.probe(), b.probe()]);
    assert.equal(aInfo.health.machine_coordination?.mode, 'cooperative-whole-machine-v1');
    assert.equal(aInfo.health.machine_coordination?.coordinator_id, bInfo.health.machine_coordination?.coordinator_id);
    await a.submitExperiment(plan(root, 'machine:a', "setTimeout(()=>console.log('done'),700)"));
    await waitForStatus(a, 'machine:a', ['RUNNING']);
    await b.submitExperiment(plan(root, 'machine:b', "console.log('second')"));
    const waiting = await b.getExperiment('machine:b');
    assert.equal(waiting.status, 'PENDING'); assert.equal(waiting.queue?.waiting_for, 'machine:a');
    assert.equal((await b.getCommandExecutions('machine:b')).command_executions.length, 0);
    const completedA = await waitForStatus(a, 'machine:a', ['SUCCEEDED']); await waitForStatus(b, 'machine:b', ['SUCCEEDED']);
    const observation = completedA.observed_context?.machine_coordination as { coordinator_id: string; scope: string; claim_acquired_at: string };
    assert.equal(observation.coordinator_id, aInfo.health.machine_coordination?.coordinator_id);
    assert.equal(observation.scope, 'cooperating-runners-only'); assert.ok(observation.claim_acquired_at);
    const ac = (await a.getCommandExecutions('machine:a')).command_executions[0];
    const bc = (await b.getCommandExecutions('machine:b')).command_executions[0];
    assert.ok(Date.parse(bc.start_time) >= Date.parse(ac.end_time));
    await a.submitExperiment(plan(root, 'machine:unknown', 'setInterval(()=>{},1000)', { timeoutMs: 30_000 }));
    await waitForStatus(a, 'machine:unknown', ['RUNNING']);
    await b.submitExperiment(plan(root, 'machine:after', "console.log('after')"));
    await a.cancelExperiment('machine:unknown');
    await waitForStatus(a, 'machine:unknown', ['UNKNOWN']);
    assert.equal((await b.getExperiment('machine:after')).status, 'PENDING');
    assert.equal((await b.getCommandExecutions('machine:after')).command_executions.length, 0);
    for (let i = 0; i < 50; i++) {
      try { await a.confirmExperimentStopped('machine:unknown', 'test-maintainer', 'Fixture process termination verified'); break; }
      catch (error) { if (i === 49) throw error; await new Promise(resolve => setTimeout(resolve, 20)); }
    }
    await waitForStatus(b, 'machine:after', ['SUCCEEDED']);
  } finally { await first.close(); await second.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('a crash after shared lane acquisition preserves the pending job as unknown until confirmation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-machine-recovery-'));
  const dbPath = path.join(root, 'runner.sqlite'), machinePath = path.join(root, 'machine.sqlite');
  const store = new SqliteRunnerStore(dbPath); store.init();
  const pending = plan(root, 'machine:interrupted', "console.log('must not run')");
  store.createExecution({ ...pending, current_step: null, cancel_requested: false, failure: null });
  const storeId = store.resolveStoreInstanceId(); store.close();
  const coordinator = new MachineCoordinator(machinePath);
  assert.equal(coordinator.acquire({ store_id: storeId, experiment_id: pending.experiment.experiment_id, acquired_at: new Date().toISOString() }), true);
  coordinator.close();
  const server = await startRunnerHttpServer({ host: '127.0.0.1', port: 0, token: TOKEN, workspaceRoot: root, dbPath, machineCoordinatorPath: machinePath });
  const client = new RunnerClient({ baseUrl: server.url, token: TOKEN });
  try {
    const recovered = await client.getExperiment(pending.experiment.experiment_id);
    assert.equal(recovered.status, 'UNKNOWN'); assert.ok(recovered.queue?.acquired_at); assert.equal(recovered.queue?.released_at, null);
    assert.equal((await client.getCommandExecutions(pending.experiment.experiment_id)).command_executions.length, 0);
    await client.confirmExperimentStopped(pending.experiment.experiment_id, 'test-maintainer', 'Fixture confirms no process started');
    await client.submitExperiment(plan(root, 'machine:next', "console.log('ok')"));
    await waitForStatus(client, 'machine:next', ['SUCCEEDED']);
  } finally { await server.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('a configured Runner cannot restart without its original coordinator database identity', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-machine-binding-'));
  const dbPath = path.join(root, 'runner.sqlite'), machinePath = path.join(root, 'machine.sqlite');
  const common = { host: '127.0.0.1', port: 0, token: TOKEN, workspaceRoot: root, dbPath };
  let server = await startRunnerHttpServer({ ...common, machineCoordinatorPath: machinePath });
  try {
    const client = new RunnerClient({ baseUrl: server.url, token: TOKEN });
    await client.submitExperiment(plan(root, 'machine:binding', "console.log('ok')"));
    await waitForStatus(client, 'machine:binding', ['SUCCEEDED']);
    await server.close();
    await assert.rejects(startRunnerHttpServer(common), /bound to a different machine coordinator/);
    await assert.rejects(startRunnerHttpServer({ ...common, machineCoordinatorPath: path.join(root, 'wrong.sqlite') }), /bound to a different machine coordinator/);
    server = await startRunnerHttpServer({ ...common, machineCoordinatorPath: machinePath });
    assert.equal((await new RunnerClient({ baseUrl: server.url, token: TOKEN }).getExperiment('machine:binding')).status, 'SUCCEEDED');
  } finally { await server.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('a terminal job with a stale machine claim requires an audited human stop confirmation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-machine-terminal-'));
  const dbPath = path.join(root, 'runner.sqlite'), machinePath = path.join(root, 'machine.sqlite');
  const store = new SqliteRunnerStore(dbPath); store.init();
  const saved = plan(root, 'machine:completed-stale', "console.log('already completed')");
  saved.experiment.status = 'SUCCEEDED'; saved.experiment.validity = 'VALID';
  const now = new Date().toISOString();
  store.createExecution({ ...saved, current_step: null, cancel_requested: false, failure: null,
    queue: { policy: 'runner-exclusive-fifo-v1', sequence: 1, enqueued_at: now, acquired_at: now, released_at: now, wait_ms: 0 } });
  const storeId = store.resolveStoreInstanceId(); store.close();
  const coordinator = new MachineCoordinator(machinePath);
  assert.equal(coordinator.acquire({ store_id: storeId, experiment_id: saved.experiment.experiment_id, acquired_at: now }), true);
  coordinator.close();
  const server = await startRunnerHttpServer({ host: '127.0.0.1', port: 0, token: TOKEN, workspaceRoot: root, dbPath, machineCoordinatorPath: machinePath });
  const client = new RunnerClient({ baseUrl: server.url, token: TOKEN });
  try {
    await client.submitExperiment(plan(root, 'machine:after-stale', "console.log('next')"));
    assert.equal((await client.getExperiment('machine:after-stale')).status, 'PENDING');
    await assert.rejects(client.confirmExperimentStopped(saved.experiment.experiment_id, '', 'no reviewer'), /reviewer/);
    assert.equal((await client.getExperiment('machine:after-stale')).status, 'PENDING');
    const confirmed = await client.confirmExperimentStopped(saved.experiment.experiment_id, 'maintainer', 'Verified prior process tree stopped');
    assert.equal(confirmed.status, 'SUCCEEDED');
    await waitForStatus(client, 'machine:after-stale', ['SUCCEEDED']);
    const db = new DatabaseSync(machinePath);
    try {
      const receipt = db.prepare('SELECT store_id,experiment_id,reviewer,reason FROM machine_release_receipts').get();
      assert.deepEqual({ ...receipt }, { store_id: storeId, experiment_id: saved.experiment.experiment_id, reviewer: 'maintainer', reason: 'Verified prior process tree stopped' });
    } finally { db.close(); }
  } finally { await server.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('loss of the shared claim during a command preserves facts and blocks the local queue', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-machine-claim-loss-'));
  const machinePath = path.join(root, 'machine.sqlite'), marker = path.join(root, 'started');
  const server = await startRunnerHttpServer({ host: '127.0.0.1', port: 0, token: TOKEN, workspaceRoot: root,
    dbPath: path.join(root, 'runner.sqlite'), machineCoordinatorPath: machinePath });
  const client = new RunnerClient({ baseUrl: server.url, token: TOKEN });
  try {
    await client.submitExperiment(plan(root, 'machine:lost', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'started');setTimeout(()=>console.log('finished'),600)`));
    for (let i = 0; i < 100 && !fs.existsSync(marker); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(fs.existsSync(marker), true);
    const coordinator = new MachineCoordinator(machinePath);
    try { const owner = coordinator.owner()!; coordinator.release(owner.store_id, owner.experiment_id); }
    finally { coordinator.close(); }
    const result = await waitForStatus(client, 'machine:lost', ['UNKNOWN']);
    assert.match(result.failure?.message ?? '', /machine lane ownership/);
    assert.equal(result.queue?.released_at, null);
    assert.equal((await client.getCommandExecutions('machine:lost')).command_executions.length, 1);
    await client.submitExperiment(plan(root, 'machine:after-loss', "console.log('next')"));
    assert.equal((await client.getExperiment('machine:after-loss')).status, 'PENDING');
    await client.confirmExperimentStopped('machine:lost', 'maintainer', 'Fixture process has exited');
    await waitForStatus(client, 'machine:after-loss', ['SUCCEEDED']);
  } finally { await server.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('a second live Runner cannot take over the same database or rewrite its running job as interrupted', async () => {
  const item = await harness();
  let competing: RunningRunnerServer | undefined;
  let replacement: RunningRunnerServer | undefined;
  try {
    await item.client.submitExperiment(plan(item.root, 'queue:live-owner', 'setInterval(()=>{},1000)', { timeoutMs: 30_000 }));
    await waitForStatus(item.client, 'queue:live-owner', ['RUNNING']);
    await assert.rejects(async () => {
      competing = await startRunnerHttpServer({ host: '127.0.0.1', port: 0, token: TOKEN, dbPath: item.dbPath, workspaceRoot: item.root });
    }, /active Runner/);
    assert.equal((await item.client.getExperiment('queue:live-owner')).status, 'RUNNING');
    await item.server.close();
    replacement = await startRunnerHttpServer({ host: '127.0.0.1', port: 0, token: TOKEN, dbPath: item.dbPath, workspaceRoot: item.root });
    const replacementClient = new RunnerClient({ baseUrl: replacement.url, token: TOKEN });
    const recovered = await replacementClient.getExperiment('queue:live-owner');
    assert.equal(recovered.status, 'UNKNOWN');
    assert.equal(recovered.queue?.released_at, null);
  } finally {
    if (competing) await competing.close();
    if (replacement) await replacement.close();
    await item.server.close();
    fs.rmSync(item.root, { recursive: true, force: true });
  }
});

test('Runner ownership blocks another process and permits recovery only after its owner exits', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-runner-owner-'));
  const dbPath = path.join(root, 'runner.sqlite');
  const child = spawn(process.execPath, ['--import', 'tsx', path.resolve('tests/runner-owner-worker.ts'), root],
    { cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let runner: RunningRunnerServer | undefined;
  let competing: RunningRunnerServer | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('owner fixture did not start')), 10_000);
      child.stdout.on('data', chunk => { if (String(chunk).includes('ready')) { clearTimeout(timer); resolve(); } });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`owner fixture exited early: ${code}`)); });
    });
    await assert.rejects(async () => {
      competing = await startRunnerHttpServer({ host: '127.0.0.1', port: 0, token: TOKEN, dbPath, workspaceRoot: root });
    }, /active Runner/);
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    child.kill();
    await exited;
    runner = await startRunnerHttpServer({ host: '127.0.0.1', port: 0, token: TOKEN, dbPath, workspaceRoot: root });
    const client = new RunnerClient({ baseUrl: runner.url, token: TOKEN });
    assert.equal((await client.health()).status, 'READY');
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
      child.kill(); await exited;
    }
    if (competing) await competing.close();
    if (runner) await runner.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('simultaneous Runner processes cannot both acquire the same database', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-runner-owner-race-'));
  const store = new SqliteRunnerStore(path.join(root, 'runner.sqlite')); store.init(); store.close();
  const children = [0, 1].map(() => spawn(process.execPath, ['--import', 'tsx', path.resolve('tests/runner-owner-worker.ts'), root],
    { cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }));
  const outcome = (child: typeof children[number]) => new Promise<{ status: 'ready' | 'rejected'; error: string }>((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error('owner race fixture timed out')), 10_000);
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.stdout.on('data', chunk => { if (String(chunk).includes('ready')) { clearTimeout(timer); resolve({ status: 'ready', error: stderr }); } });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', () => { clearTimeout(timer); resolve({ status: 'rejected', error: stderr }); });
  });
  try {
    const outcomes = await Promise.all(children.map(outcome));
    assert.equal(outcomes.filter(item => item.status === 'ready').length, 1);
    const rejected = outcomes.find(item => item.status === 'rejected');
    assert.ok(rejected); assert.match(rejected.error, /active Runner/);
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
      child.kill(); await exited;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Runner refuses an unverified owner without clearing or rewriting its database record', async () => {
  let pidNamespace: string | null = null;
  if (process.platform === 'linux') { try { pidNamespace = fs.readlinkSync('/proc/self/ns/pid'); } catch { /* explicitly unknown */ } }
  const missingToken = JSON.stringify({ version: 1, pid: 2147483647, hostname: os.hostname(), platform: process.platform, pid_namespace: pidNamespace });
  for (const owner of ['{broken', JSON.stringify({ version: 1, token: 'old', pid: 1, hostname: 'another-host-for-test', platform: process.platform }), missingToken]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-unknown-owner-'));
    const dbPath = path.join(root, 'runner.sqlite');
    const store = new SqliteRunnerStore(dbPath); store.init(); store.close();
    const db = new DatabaseSync(dbPath);
    db.prepare("INSERT INTO runner_metadata(key, value) VALUES ('executor_owner', ?)").run(owner);
    db.close();
    let unexpected: RunningRunnerServer | undefined;
    try {
      await assert.rejects(async () => {
        unexpected = await startRunnerHttpServer({ host: '127.0.0.1', port: 0, token: TOKEN, dbPath, workspaceRoot: root });
      }, /ownership/);
      const verify = new DatabaseSync(dbPath);
      try { assert.equal((verify.prepare("SELECT value FROM runner_metadata WHERE key = 'executor_owner'").get() as { value: string }).value, owner); }
      finally { verify.close(); }
    } finally {
      if (unexpected) await unexpected.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

for (const priorStatus of ['RUNNING', 'UNKNOWN'] as const) test(`${priorStatus} process ownership blocks recovered pending work until an explicit stopped receipt, without rewriting historical failure`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-queue-restart-'));
  const dbPath = path.join(root, 'runner.sqlite');
  const store = new SqliteRunnerStore(dbPath); store.init();
  const unknown = plan(root, 'queue:unknown', "console.log('never replay')");
  unknown.experiment.status = priorStatus; unknown.experiment.started_at = new Date().toISOString();
  store.createExecution({ ...unknown, current_step: 'BUILD', cancel_requested: false, failure: null });
  const pending = plan(root, 'queue:pending', "console.log('pending resumed')");
  store.createExecution({ ...pending, current_step: null, cancel_requested: false, failure: null }); store.close();
  const item = await harness({ root, dbPath });
  try {
    const history = await item.client.getExperiment('queue:unknown');
    assert.equal(history.status, 'UNKNOWN');
    const waiting = await item.client.getExperiment('queue:pending');
    assert.equal(waiting.status, 'PENDING'); assert.equal(waiting.queue?.waiting_for, 'queue:unknown');
    await item.client.confirmExperimentStopped('queue:unknown', 'maintainer', 'Verified no old process or process group remains');
    await waitForStatus(item.client, 'queue:pending', ['SUCCEEDED']);
    const released = await item.client.getExperiment('queue:unknown');
    assert.equal(released.status, 'UNKNOWN'); assert.equal(released.failure?.code, history.failure?.code);
    assert.ok(released.queue?.stop_confirmation); assert.equal((await item.client.getCommandExecutions('queue:unknown')).command_executions.length, 0);
  } finally { await item.server.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('acquired pending work becomes UNKNOWN on restart and blocks the queue until stopped confirmation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-queue-acquired-'));
  const dbPath = path.join(root, 'runner.sqlite');
  const store = new SqliteRunnerStore(dbPath); store.init();
  const acquired = plan(root, 'queue:acquired-before-start', "console.log('must not replay')");
  const acquiredAt = new Date().toISOString();
  store.createExecution({ ...acquired, current_step: null, cancel_requested: false, failure: null,
    queue: { policy: 'runner-exclusive-fifo-v1', sequence: store.allocateQueueSequence(), enqueued_at: acquiredAt,
      acquired_at: acquiredAt, released_at: null, wait_ms: 0 } });
  const pending = plan(root, 'queue:after-acquired', "console.log('pending resumed')");
  store.createExecution({ ...pending, current_step: null, cancel_requested: false, failure: null });
  store.close();
  let item = await harness({ root, dbPath });
  try {
    const history = await item.client.getExperiment('queue:acquired-before-start');
    assert.equal(history.status, 'UNKNOWN');
    assert.equal(history.queue?.acquired_at, acquiredAt);
    assert.equal(history.queue?.released_at, null);
    assert.equal((await item.client.getExperiment('queue:after-acquired')).queue?.waiting_for, 'queue:acquired-before-start');
    assert.equal((await item.client.getCommandExecutions('queue:acquired-before-start')).command_executions.length, 0);
    await item.server.close();
    item = await harness({ root, dbPath });
    assert.equal((await item.client.getExperiment('queue:acquired-before-start')).status, 'UNKNOWN');
    assert.equal((await item.client.getExperiment('queue:after-acquired')).queue?.waiting_for, 'queue:acquired-before-start');
    await item.client.confirmExperimentStopped('queue:acquired-before-start', 'maintainer', 'Verified no old process remains');
    await waitForStatus(item.client, 'queue:after-acquired', ['SUCCEEDED']);
    const released = await item.client.getExperiment('queue:acquired-before-start');
    assert.equal(released.status, 'UNKNOWN');
    assert.equal(released.failure?.code, 'RUNNER_RESTART');
    assert.ok(released.queue?.stop_confirmation);
  } finally { await item.server.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

for (const preflightFails of [false, true]) test(`pending cancellation survives asynchronous candidate preflight ${preflightFails ? 'failure' : 'success'}`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-cancel-preflight-'));
  const store = new SqliteRunnerStore(path.join(root, 'runner.sqlite'));
  const executor = new ExperimentExecutor(store, { workspaceRoot: root });
  let release!: () => void;
  let entered!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const preflightEntered = new Promise<void>(resolve => { entered = resolve; });
  const states: string[] = [];
  const save = store.saveExecution.bind(store);
  store.saveExecution = record => { if (record.experiment.experiment_id === 'queue:cancel-preflight') states.push(record.experiment.status); save(record); };
  (executor as unknown as { verifyCandidate: () => Promise<void> }).verifyCandidate = async () => {
    entered(); await pending;
    if (preflightFails) throw new Error('candidate verification failed after cancellation');
  };
  executor.initialize();
  const first = plan(root, 'queue:cancel-preflight', "throw new Error('must not run')");
  first.candidate = { candidate_id: first.experiment.candidate_id!, commit: 'candidate-commit', tree: 'candidate-tree',
    source_sha256: 'a'.repeat(64), workspace_path: root };
  try {
    executor.submit(first);
    await preflightEntered;
    assert.equal(executor.cancel(first.experiment.experiment_id)?.status, 'CANCELLED');
    executor.submit(plan(root, 'queue:after-cancel-preflight', "console.log('next')"));
    const afterCancel = states.length;
    release();
    for (let attempt = 0; attempt < 200; attempt++) {
      if (executor.getExperiment('queue:after-cancel-preflight')?.status === 'SUCCEEDED') break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(executor.getExperiment('queue:after-cancel-preflight')?.status, 'SUCCEEDED');
    const final = executor.getExperiment(first.experiment.experiment_id);
    assert.equal(final?.status, 'CANCELLED');
    assert.equal(final?.failure, null);
    assert.equal(executor.getCommandExecutions(first.experiment.experiment_id)?.command_executions.length, 0);
    assert.ok(!states.slice(afterCancel).some(status => status === 'RUNNING' || status === 'FAILED'), 'cancelled preflight must not revive or fail the original task');
  } finally { release(); await executor.shutdown(); executor.closeStore(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('shutdown during asynchronous preflight retains UNKNOWN ownership until explicit reconciliation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-shutdown-preflight-'));
  const store = new SqliteRunnerStore(path.join(root, 'runner.sqlite'));
  const executor = new ExperimentExecutor(store, { workspaceRoot: root });
  let release!: () => void;
  let entered!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const preflightEntered = new Promise<void>(resolve => { entered = resolve; });
  (executor as unknown as { verifyCandidate: () => Promise<void> }).verifyCandidate = async () => { entered(); await pending; };
  executor.initialize();
  const first = plan(root, 'queue:shutdown-preflight', "throw new Error('must not run')");
  first.candidate = { candidate_id: first.experiment.candidate_id!, commit: 'candidate-commit', tree: 'candidate-tree',
    source_sha256: 'a'.repeat(64), workspace_path: root };
  try {
    executor.submit(first);
    await preflightEntered;
    const shutdown = executor.shutdown();
    assert.equal(executor.getExperiment(first.experiment.experiment_id)?.status, 'UNKNOWN');
    release(); await shutdown;
    const final = executor.getExperiment(first.experiment.experiment_id);
    assert.equal(final?.status, 'UNKNOWN');
    assert.ok(final?.queue?.acquired_at);
    assert.equal(final?.queue?.released_at, null);
    assert.equal(executor.getCommandExecutions(first.experiment.experiment_id)?.command_executions.length, 0);
  } finally { release(); await executor.shutdown(); executor.closeStore(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('runner health, machine probe, authentication, and missing experiment responses are real HTTP RPC', async () => {
  const item = await harness();
  try {
    const health = await item.client.health();
    assert.equal(health.runner_id, item.server.runnerId);
    assert.equal(health.protocol_version, 1);
    assert.equal(health.status, 'READY');

    const machine = await item.client.machine();
    assert.equal(machine.hostname, os.hostname());
    assert.equal(machine.architecture, os.arch());
    assert.equal(machine.kernel, os.release());
    assert.ok(machine.cpu_count >= 1);
    assert.equal(machine.runtime_cpu_features?.scope, 'process');
    assert.ok(['YES', 'NO', 'UNKNOWN'].includes(machine.runtime_cpu_features?.asimd ?? ''));

    const unauthenticated = new RunnerClient({ baseUrl: item.server.url, token: 'wrong-token' });
    await assert.rejects(() => unauthenticated.health(), (error: unknown) => error instanceof RunnerClientError && error.status === 401 && error.code === 'UNAUTHORIZED');
    await assert.rejects(() => item.client.getExperiment('missing'), (error: unknown) => error instanceof RunnerClientError && error.status === 404 && error.code === 'EXPERIMENT_NOT_FOUND');
  } finally {
    await item.server.close();
    fs.rmSync(item.root, { recursive: true, force: true });
  }
});

test('POST returns while the command is RUNNING, then retains command output and measurements', async () => {
  const item = await harness();
  const release = path.join(item.root, 'release-command');
  const measurement = {
    kind: 'PERFORMANCE_SAMPLE',
    role: 'CANDIDATE',
    subject_id: 'workload-1',
    sample_index: 0,
    value: 12.5,
    unit: 'ms',
    validity: 'VALID',
    domain_payload: { threads: 1 },
  };
  const script = [
    "const fs=require('node:fs')",
    `const release=${JSON.stringify(release)}`,
    "console.log('command-started')",
    "const timer=setInterval(()=>{if(fs.existsSync(release)){clearInterval(timer);console.log('COREPILOT_MEASUREMENT '+JSON.stringify(" + JSON.stringify(measurement) + "));console.error('retained-stderr')}},20)",
  ].join(';');
  try {
    const submitted = await item.client.submitExperiment(plan(item.root, 'experiment:async', script, { measurements: true }));
    assert.equal(submitted.experiment_id, 'experiment:async');
    assert.equal(submitted.status, 'PENDING');

    const running = await waitForStatus(item.client, submitted.experiment_id, ['RUNNING']);
    assert.equal(running.current_step, 'BUILD');
    assert.equal(fs.existsSync(release), false, 'HTTP submission returned before the command was allowed to finish');

    fs.writeFileSync(release, 'continue');
    const completed = await waitForStatus(item.client, submitted.experiment_id, ['SUCCEEDED']);
    assert.equal(completed.current_step, null);
    assert.equal(completed.failure_category, null);
    const observedMachine = (completed.observed_context as { machine: { runtime_cpu_features?: { scope: string } } }).machine;
    assert.equal(observedMachine.runtime_cpu_features?.scope, 'process');

    const commands = await item.client.getCommandExecutions(submitted.experiment_id);
    assert.equal(commands.command_executions.length, 1);
    assert.match(commands.command_executions[0].stdout, /command-started/);
    assert.match(commands.command_executions[0].stdout, /COREPILOT_MEASUREMENT/);
    assert.match(commands.command_executions[0].stderr, /retained-stderr/);
    assert.equal(commands.command_executions[0].exit_code, 0);

    const measurements = await item.client.getMeasurements(submitted.experiment_id);
    assert.equal(measurements.measurements.length, 1);
    assert.equal(measurements.measurements[0].subject_id, 'workload-1');
    assert.equal(measurements.measurements[0].value, 12.5);
    assert.deepEqual(measurements.measurements[0].domain_payload, { threads: 1 });
  } finally {
    await item.server.close();
    fs.rmSync(item.root, { recursive: true, force: true });
  }
});

test('multiple identities are independent and a failed command produces FAILED', async () => {
  const item = await harness();
  try {
    const first = await item.client.submitExperiment(plan(item.root, 'experiment:first', "console.log('first')"));
    const second = await item.client.submitExperiment(plan(item.root, 'experiment:second', "console.log('second')"));
    assert.notEqual(first.experiment_id, second.experiment_id);
    await waitForStatus(item.client, first.experiment_id, ['SUCCEEDED']);
    await waitForStatus(item.client, second.experiment_id, ['SUCCEEDED']);

    await item.client.submitExperiment(plan(item.root, 'experiment:failed', "console.error('expected failure');process.exit(7)"));
    const failed = await waitForStatus(item.client, 'experiment:failed', ['FAILED']);
    assert.equal(failed.failure_category, 'BUILD_FAILURE');
    assert.equal(failed.failure?.code, 'COMMAND_FAILED');
    const commands = await item.client.getCommandExecutions('experiment:failed');
    assert.equal(commands.command_executions[0].exit_code, 7);
    assert.match(commands.command_executions[0].stderr, /expected failure/);
  } finally {
    await item.server.close();
    fs.rmSync(item.root, { recursive: true, force: true });
  }
});

test('cancel request remains unresolved until the process tree is independently checked', async () => {
  const item = await harness();
  try {
    await item.client.submitExperiment(plan(item.root, 'experiment:cancel', 'setInterval(()=>{},1000)', { timeoutMs: 10_000 }));
    await waitForStatus(item.client, 'experiment:cancel', ['RUNNING']);
    const requested = await item.client.cancelExperiment('experiment:cancel');
    assert.equal(requested.cancel_requested, true);
    assert.equal(requested.status, 'RUNNING', 'cancel acknowledgement is not terminal confirmation');
    const cancelled = await waitForStatus(item.client, 'experiment:cancel', ['UNKNOWN']);
    assert.equal(cancelled.queue?.released_at, null);
    const commands = await item.client.getCommandExecutions('experiment:cancel');
    assert.equal(commands.command_executions.length, 1);
    assert.equal(commands.command_executions[0].cancelled, true);
    await item.client.confirmExperimentStopped('experiment:cancel', 'maintainer', 'Verified the controlled test process stopped');
    const reconciled = await item.client.getExperiment('experiment:cancel');
    assert.equal(reconciled.status, 'UNKNOWN');
    assert.ok(reconciled.queue?.stop_confirmation);
  } finally {
    await item.server.close();
    fs.rmSync(item.root, { recursive: true, force: true });
  }
});

test('a cancelled command cannot release the runner while an unverified descendant may still run', async () => {
  const item = await harness();
  const pidFile = path.join(item.root, 'descendant.pid');
  let childPid: number | undefined;
  try {
    const script = `const fs=require('fs'),cp=require('child_process');` +
      `const child=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});` +
      `child.unref();fs.writeFileSync(${JSON.stringify(pidFile)},String(child.pid));setInterval(()=>{},1000);`;
    await item.client.submitExperiment(plan(item.root, 'experiment:descendant', script, { timeoutMs: 30_000 }));
    await waitForStatus(item.client, 'experiment:descendant', ['RUNNING']);
    for (let i = 0; i < 200 && !fs.existsSync(pidFile); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(fs.existsSync(pidFile), 'the test process started its descendant');
    childPid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(Number.isInteger(childPid) && childPid > 0);
    await item.client.submitExperiment(plan(item.root, 'experiment:after-descendant', "console.log('next')"));
    await item.client.cancelExperiment('experiment:descendant');
    const state = await waitForStatus(item.client, 'experiment:descendant', ['UNKNOWN', 'CANCELLED']);
    assert.equal(process.kill(childPid, 0), true, 'the descendant is still running after its parent was cancelled');
    assert.equal(state.status, 'UNKNOWN', 'the parent exit does not prove its descendant stopped');
    assert.equal(state.queue?.released_at, null);
    assert.equal((await item.client.getExperiment('experiment:after-descendant')).status, 'PENDING');
    process.kill(childPid);
    let descendantStopped = false;
    for (let i = 0; i < 100; i++) {
      try { process.kill(childPid, 0); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') { descendantStopped = true; break; }
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(descendantStopped, true, 'the test confirms the descendant has actually stopped');
    childPid = undefined;
    await item.client.confirmExperimentStopped('experiment:descendant', 'maintainer', 'Stopped the test descendant');
    await waitForStatus(item.client, 'experiment:after-descendant', ['SUCCEEDED']);
  } finally {
    if (childPid !== undefined) { try { process.kill(childPid); } catch { /* already exited */ } }
    await item.server.close();
    fs.rmSync(item.root, { recursive: true, force: true });
  }
});

test('a timed-out command keeps the queue reserved while its descendant is unverified', async () => {
  const item = await harness();
  const pidFile = path.join(item.root, 'timeout-descendant.pid');
  let childPid: number | undefined;
  try {
    const script = `const fs=require('fs'),cp=require('child_process');` +
      `const child=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});` +
      `child.unref();fs.writeFileSync(${JSON.stringify(pidFile)},String(child.pid));setInterval(()=>{},1000);`;
    await item.client.submitExperiment(plan(item.root, 'experiment:timeout-descendant', script, { timeoutMs: 1500 }));
    await waitForStatus(item.client, 'experiment:timeout-descendant', ['RUNNING']);
    for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(fs.existsSync(pidFile), 'the test process started its descendant');
    childPid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(Number.isInteger(childPid) && childPid > 0);
    await item.client.submitExperiment(plan(item.root, 'experiment:after-timeout', "console.log('next')"));
    const state = await waitForStatus(item.client, 'experiment:timeout-descendant', ['UNKNOWN', 'FAILED']);
    assert.equal(process.kill(childPid, 0), true, 'the descendant is still running after its parent timed out');
    assert.equal(state.status, 'UNKNOWN');
    assert.equal(state.failure?.code, 'COMMAND_TIMED_OUT');
    assert.equal(state.queue?.released_at, null);
    assert.equal((await item.client.getExperiment('experiment:after-timeout')).status, 'PENDING');
    assert.equal((await item.client.getCommandExecutions('experiment:timeout-descendant')).command_executions[0].timed_out, true);
    process.kill(childPid);
    for (let i = 0; i < 100; i++) {
      try { process.kill(childPid, 0); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') { childPid = undefined; break; }
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(childPid, undefined, 'the test confirms the descendant has actually stopped');
    await item.client.confirmExperimentStopped('experiment:timeout-descendant', 'maintainer', 'Stopped the test descendant');
    await waitForStatus(item.client, 'experiment:after-timeout', ['SUCCEEDED']);
  } finally {
    if (childPid !== undefined) { try { process.kill(childPid); } catch { /* already exited */ } }
    await item.server.close();
    fs.rmSync(item.root, { recursive: true, force: true });
  }
});

test('completed facts survive restart and an interrupted RUNNING record recovers as UNKNOWN', async () => {
  let item = await harness();
  const root = item.root;
  const dbPath = item.dbPath;
  try {
    await item.client.submitExperiment(plan(root, 'experiment:persisted', "console.log('persisted-output')"));
    await waitForStatus(item.client, 'experiment:persisted', ['SUCCEEDED']);
    await item.server.close();

    item = await harness({ root, dbPath });
    const persisted = await item.client.getExperiment('experiment:persisted');
    assert.equal(persisted.status, 'SUCCEEDED');
    const commands = await item.client.getCommandExecutions('experiment:persisted');
    assert.match(commands.command_executions[0].stdout, /persisted-output/);
    await item.server.close();

    const store = new SqliteRunnerStore(dbPath);
    store.init();
    const interrupted = pendingExperiment('experiment:interrupted');
    interrupted.status = 'RUNNING';
    interrupted.started_at = new Date().toISOString();
    store.createExecution({
      experiment: interrupted,
      steps: plan(root, interrupted.experiment_id, 'setInterval(()=>{},1000)').steps,
      current_step: 'BUILD',
      cancel_requested: false,
      failure: null,
    });
    store.close();

    item = await harness({ root, dbPath });
    const recovered = await item.client.getExperiment(interrupted.experiment_id);
    assert.equal(recovered.status, 'UNKNOWN');
    assert.equal(recovered.failure_category, 'UNKNOWN');
    assert.equal(recovered.failure?.code, 'RUNNER_RESTART');
    assert.equal(recovered.current_step, 'BUILD');
    assert.equal(recovered.ended_at, null);
  } finally {
    await item.server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('formal execution isolates and verifies evaluator content before and after use', async () => {
  const item = await harness(undefined, true);
  const candidateRoot = path.join(item.root, 'candidates', 'candidate-1');
  const evaluatorRoot = path.join(item.root, 'evaluators', 'evaluator-1');
  fs.mkdirSync(candidateRoot, { recursive: true });
  fs.mkdirSync(evaluatorRoot, { recursive: true });
  fs.writeFileSync(path.join(candidateRoot, 'candidate.txt'), 'candidate source\n');
  const fixture = createFormalEvaluatorFixture(evaluatorRoot);
  const bundle = loadFormalEvaluatorBundle(evaluatorRoot, { requireQualified: true });
  const candidateDigest = sourceTreeSha256(candidateRoot);
  const evaluatorDigest = fixture.digest;
  const experiment = pendingExperiment('experiment:formal-isolation');
  experiment.type = 'FORMAL_EVALUATION';
  experiment.evaluator = { id: 'evaluator:test', version: '1.0.0', digest: evaluatorDigest };
  const formalPlan: ExperimentExecutionPlan = {
    experiment,
    candidate: {
      candidate_id: experiment.candidate_id,
      commit: 'candidate-commit',
      tree: 'candidate-tree',
      source_sha256: candidateDigest,
      workspace_path: candidateRoot,
    },
    evaluator: {
      evaluator_id: 'evaluator:test',
      version: '1.0.0',
      digest: evaluatorDigest,
      workspace_path: evaluatorRoot,
    },
    steps: [{
      step: 'BUILD',
      execution_domain: 'CANDIDATE',
      command: { executable: process.execPath, args: ['-e', "require('node:fs').readFileSync('candidate.txt')"], cwd: candidateRoot, environment: {}, timeout_ms: 5_000 },
    }, ...createFormalEvaluatorSteps({
      bundle,
      stagedEvaluatorRoot: evaluatorRoot,
      runtimeRoot: path.join(candidateRoot, '.formal-runtime'),
      candidateArtifact: { artifactId: 'candidate:test', path: path.join(candidateRoot, 'candidate.txt'), sha256: createHash('sha256').update(fs.readFileSync(path.join(candidateRoot, 'candidate.txt'))).digest('hex') },
      baselineArtifact: { artifactId: 'baseline:test', path: path.join(candidateRoot, 'candidate.txt'), sha256: createHash('sha256').update(fs.readFileSync(path.join(candidateRoot, 'candidate.txt'))).digest('hex') },
      correctnessTimeoutMs: 5_000,
      performanceTimeoutMs: 5_000,
      includePerformance: false,
    })],
  };
  try {
    await item.client.submitExperiment(formalPlan);
    const completed = await waitForStatus(item.client, experiment.experiment_id, ['SUCCEEDED']);
    assert.deepEqual((completed.observed_context as { evaluator: unknown }).evaluator, {
      id: 'evaluator:test',
      version: '1.0.0',
      digest: evaluatorDigest,
    });
    assert.equal(evaluatorBundleSha256(evaluatorRoot), evaluatorDigest);
    // Changing a runtime dependency must invalidate the next experiment even when the main artifact matches.
    const dependency = path.join(item.root, 'baseline-runtime.so');
    fs.writeFileSync(dependency, 'changed dependency bytes');
    const withDependency = structuredClone(formalPlan);
    withDependency.experiment.experiment_id = 'experiment:dependency-drift';
    for (const step of withDependency.steps) {
      if (step.formal_context) step.formal_context.artifact.dependencies = [{ path: dependency,
        sha256: createHash('sha256').update('original dependency bytes').digest('hex') }];
    }
    await item.client.submitExperiment(withDependency);
    const invalid = await waitForStatus(item.client, withDependency.experiment.experiment_id, ['FAILED']);
    assert.equal(invalid.validity, 'INVALID');
    assert.match(invalid.failure?.message ?? '', /dependency differs from frozen identity/);
  } finally {
    await item.server.close();
    fs.rmSync(item.root, { recursive: true, force: true });
  }
});

test('formal execution rejects the wrong domain and records evaluator tampering as invalid', async () => {
  const item = await harness(undefined, true);
  const candidateRoot = path.join(item.root, 'candidates', 'candidate-2');
  const evaluatorRoot = path.join(item.root, 'evaluators', 'evaluator-2');
  fs.mkdirSync(candidateRoot, { recursive: true });
  fs.mkdirSync(evaluatorRoot, { recursive: true });
  fs.writeFileSync(path.join(candidateRoot, 'candidate.txt'), 'candidate source\n');
  const fixture = createFormalEvaluatorFixture(evaluatorRoot, { tamperOnCorrectness: true });
  const bundle = loadFormalEvaluatorBundle(evaluatorRoot, { requireQualified: true });
  const candidateDigest = sourceTreeSha256(candidateRoot);
  const evaluatorDigest = fixture.digest;
  const experiment = pendingExperiment('experiment:evaluator-tamper');
  experiment.type = 'FORMAL_EVALUATION';
  experiment.evaluator = { id: 'evaluator:test', version: '1.0.0', digest: evaluatorDigest };
  const base: ExperimentExecutionPlan = {
    experiment,
    candidate: { candidate_id: experiment.candidate_id, commit: 'commit', tree: 'tree', source_sha256: candidateDigest, workspace_path: candidateRoot },
    evaluator: { evaluator_id: 'evaluator:test', version: '1.0.0', digest: evaluatorDigest, workspace_path: evaluatorRoot },
    steps: createFormalEvaluatorSteps({
      bundle,
      stagedEvaluatorRoot: evaluatorRoot,
      runtimeRoot: path.join(candidateRoot, '.formal-runtime'),
      candidateArtifact: { artifactId: 'candidate:test', path: path.join(candidateRoot, 'candidate.txt'), sha256: createHash('sha256').update(fs.readFileSync(path.join(candidateRoot, 'candidate.txt'))).digest('hex') },
      baselineArtifact: { artifactId: 'baseline:test', path: path.join(candidateRoot, 'candidate.txt'), sha256: createHash('sha256').update(fs.readFileSync(path.join(candidateRoot, 'candidate.txt'))).digest('hex') },
      correctnessTimeoutMs: 5_000,
      performanceTimeoutMs: 5_000,
      includePerformance: false,
    }),
  };
  try {
    const wrongDomain = structuredClone(base);
    wrongDomain.experiment.experiment_id = 'experiment:wrong-domain';
    const wrongCorrectness = wrongDomain.steps.find((item) => item.step === 'CORRECTNESS');
    assert.ok(wrongCorrectness);
    wrongCorrectness.execution_domain = 'CANDIDATE';
    await assert.rejects(
      () => item.client.submitExperiment(wrongDomain),
      (error: unknown) => error instanceof RunnerClientError && error.status === 400 && /CORRECTNESS must execute in the EVALUATOR domain/.test(error.message),
    );

    await item.client.submitExperiment(base);
    const failed = await waitForStatus(item.client, experiment.experiment_id, ['FAILED']);
    assert.equal(failed.validity, 'INVALID');
    assert.equal(failed.failure_category, 'EVALUATOR_FAILURE');
    assert.equal(failed.failure?.code, 'EVALUATOR_IDENTITY_MISMATCH');
    const commands = await item.client.getCommandExecutions(experiment.experiment_id);
    assert.equal(commands.command_executions.length, 2, 'setup and the tampering command remain auditable facts');
  } finally {
    await item.server.close();
    fs.rmSync(item.root, { recursive: true, force: true });
  }
});
