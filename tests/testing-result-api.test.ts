import assert from 'node:assert/strict';
import test from 'node:test';
import type { CommandExecution } from '../src/contracts/optimization-domain.js';
import { TestingService } from '../src/application/testing-service.js';
import { ApiClient } from '../src/client/api-client.js';
import { createTestingFixture, testingPlanRef, waitTestingPreparation } from './testing-fixture.js';
import { startWebFixture } from './web-fixture.js';

test('independent testing API preserves a malformed sample without claiming a performance result', async () => {
  const fixture = createTestingFixture();
  const web = await startWebFixture({ testingService: fixture.service });
  try {
    const api = new ApiClient(web.url, { token: web.token });
    const { task } = await api.testing.start({ machine_id: fixture.machine.identity.machine_id, plan: testingPlanRef, mode: 'both',
      candidate: await fixture.binary('candidate'), baseline: await fixture.binary('baseline') });
    const prepared = await waitTestingPreparation(fixture.service, task.task_id);
    fixture.complete(prepared);
    const measurements = Array.from({ length: 9 }, (_, index) => (['BASELINE', 'CANDIDATE'] as const).map(role =>
      fixture.measurement(prepared, { role, sample_index: role === 'CANDIDATE' && index === 1 ? 0.5 : index, value: role === 'BASELINE' ? 2 : 1 }))).flat();
    for (const role of ['CANDIDATE', 'BASELINE'] as const) measurements.push(fixture.measurement(prepared, { kind: 'CORRECTNESS_CASE', role, subject_id: 'case-1',
      sample_index: null, value: 'PASS', unit: null }));
    fixture.setMeasurements(measurements);
    const result = await api.testing.get(task.task_id);
    assert.equal(result.task.execution.status, 'SUCCEEDED', JSON.stringify(result.task.execution));
    assert.equal(result.summary.correctness.status, 'PASSED');
    assert.equal(result.summary.performance.status, 'INVALID');
    assert.equal(result.summary.performance.speedup, null);
    assert.equal(result.formal_evidence, false);
    assert.ok(result.measurements.some(row => row.sample_index === 0.5));
  } finally { await web.close(); fixture.close(); }
});

for (const corroborated of [true, false]) test(`legacy exit 132 is ${corroborated ? 'confirmed' : 'suspected'} SIGILL and blocks diagnostic reproduction`, async () => {
  const fixture = createTestingFixture();
  const web = await startWebFixture({ testingService: fixture.service });
  try {
    const api = new ApiClient(web.url, { token: web.token });
    const { task } = await api.testing.start({ machine_id: fixture.machine.identity.machine_id, plan: testingPlanRef,
      mode: 'correctness', candidate: await fixture.binary('healthy'), baseline: await fixture.binary('reference') }, 'legacy-signal', web.controlIdentity.current());
    const ready = await waitTestingPreparation(fixture.service, task.task_id);
    const subject = ready.subjects.baseline!;
    // An older Runner exposed the shell status and the fixed arguments, without role metadata.
    const command: CommandExecution = { schema_version: 1, command_execution_id: 'command:crash', experiment_id: task.task_id,
      step: 'CORRECTNESS', sequence: 1, command: 'bash', args: ['/tests/run-correctness.sh', 'case-1', subject.artifact_path, '1', '/runtime'],
      cwd: '/tests', evaluator: null, start_time: '', end_time: '', duration_ms: 10, timeout_ms: 1000,
      exit_code: 132, timed_out: false, cancelled: false, stdout: '', stderr: corroborated ? 'run.sh: line 27:  1234 Illegal instruction (core dumped) python3 harness.py' : '' };
    const wrongDigest = { role: 'BASELINE' as const, case_id: 'case-1', artifact_path: subject.artifact_path, artifact_sha256: '0'.repeat(64) };
    fixture.setCommands(task.task_id, [command,
      { ...command, command_execution_id: 'other-signal', signal: 'SIGTERM' },
      { ...command, command_execution_id: 'timeout', timed_out: true },
      { ...command, command_execution_id: 'text-only', exit_code: 1, stderr: 'SIGILL (Illegal instruction)' },
      { ...command, command_execution_id: 'wrong-identity', correctness_subject: wrongDigest }]);
    fixture.setMeasurements([fixture.measurement(ready, { kind: 'CORRECTNESS_CASE', role: 'CANDIDATE', subject_id: 'case-1',
      value: 'PASS', unit: null, sample_index: null })]);
    fixture.setOutcome('FAILED', { code: 'COMMAND_FAILED', step: 'CORRECTNESS', message: 'command exited with 132', command_execution_id: command.command_execution_id });
    const result = await api.testing.get(task.task_id, web.controlIdentity.current());
    assert.deepEqual(result.summary.library_signals, [{ role: 'BASELINE', signal: 'SIGILL', confidence: corroborated ? 'CONFIRMED' : 'SUSPECTED', evidence: corroborated ? 'SHELL_DIAGNOSTIC' : 'SHELL_EXIT_132',
      machine_id: ready.machine.machine_id, api: ready.plan.test_plan.baseline_api ?? ready.plan.function_name, case_id: 'case-1',
      command_execution_id: command.command_execution_id, library_name: 'reference', asset_id: subject.asset_id, artifact_sha256: subject.artifact_sha256 }]);
    // A second crashed command with conflicting artifact metadata stays unattributed.
    assert.equal(result.summary.unattributed_sigill, corroborated ? 'CONFIRMED' : 'SUSPECTED');
    assert.equal(result.summary.correctness.status, 'PASSED');
    assert.equal(result.summary.baseline_correctness?.status, corroborated ? 'SIGILL' : 'SUSPECTED_SIGILL');
    assert.equal(result.summary.baseline_correctness.failed, 0);
    assert.equal(result.summary.cross_library_correctness?.status, 'UNVERIFIED');
    const control = ready.request_control_identity ?? web.controlIdentity.current();
    await assert.rejects(fixture.service.runPrecisionDiagnostic(task.task_id, {} as never, control, new AbortController().signal), /SIGILL.*132/);
    assert.equal(fixture.plans.length, 1);
    assert.deepEqual(new TestingService(fixture.options).localDetails(task.task_id).summary, result.summary);
  } finally { await web.close(); fixture.close(); }
});
