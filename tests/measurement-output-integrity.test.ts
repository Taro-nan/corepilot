import test from 'node:test';
import assert from 'node:assert/strict';
import type { ValidationTestpack } from '../src/contracts/validation-testpack.js';
import type { CommandExecution } from '../src/contracts/optimization-domain.js';
import { runValidationCycle, structuredAgentFeedback, validationCycleFromCommandExecutions } from '../src/workspace/validation-runner.js';

test('a successful correctness process with truncated output cannot pass the local validation cycle', async () => {
  const command = { executable: process.execPath, args: ['-e', "process.stdout.write('x'.repeat(2200000))"],
    cwd: process.cwd(), environment: {}, timeout_ms: 10000 };
  const testpack = { correctness: { command, cases: [{ case_id: 'case', args: [], threads: 1 }], pass_required: 1 } } as unknown as ValidationTestpack;
  const result = await runValidationCycle({ workspace: process.cwd(), testpack,
    build: { ...command, args: ['-e', 'process.exit(0)'] }, includePerformance: false });
  assert.equal(result.correctness?.ok, true);
  assert.equal(result.correctness?.stdout_truncated, true);
  assert.equal(result.correctness_cases[0].status, 'INVALID');
  assert.equal(result.passed, false);
});

test('reconstructed aggregate commands reject repeated observations of one case', () => {
  const base = { command: 'test', args: [], cwd: process.cwd(), start_time: '', end_time: '', timeout_ms: 1000,
    exit_code: 0, timed_out: false, cancelled: false, stdout: '', stderr: '', duration_ms: 1 };
  const facts = [
    { ...base, step: 'BUILD', sequence: 0 },
    { ...base, step: 'CORRECTNESS', sequence: 1, stdout: JSON.stringify({ case_id: 'first', status: 'PASS' }) },
    { ...base, step: 'CORRECTNESS', sequence: 2, stdout: JSON.stringify({ case_id: 'first', status: 'FAIL' }) },
  ] as unknown as CommandExecution[];
  const testpack = { correctness: { command: { executable: 'test', args: [], cwd: process.cwd(), environment: {}, timeout_ms: 1000 },
    cases: [{ case_id: 'first', threads: 1 }, { case_id: 'second', threads: 1 }], pass_required: 2 } } as unknown as ValidationTestpack;
  const result = validationCycleFromCommandExecutions({ testpack, commands: facts, includePerformance: false });
  assert.equal(result.passed, false);
  assert.equal(result.formal_correctness_complete, false);
  assert.equal(result.correctness_cases[0].status, 'INVALID');
});

test('aggregate correctness rejects malformed tagged output even alongside a complete PASS', async () => {
  const stdout = '{"case_id":"first","status":"PASS"}\nCOREPILOT_MEASUREMENT {broken';
  const command = { executable: process.execPath, args: ['-e', `process.stdout.write(${JSON.stringify(stdout)})`],
    cwd: process.cwd(), environment: {}, timeout_ms: 10000 };
  const testpack = { correctness: { command, cases: [{ case_id: 'first', threads: 1 }], pass_required: 1 } } as unknown as ValidationTestpack;
  const result = await runValidationCycle({ workspace: process.cwd(), testpack,
    build: { ...command, args: ['-e', 'process.exit(0)'] }, includePerformance: false });
  assert.equal(result.passed, false);
  assert.equal(result.formal_correctness_complete, false);
  assert.equal(result.correctness_coverage.complete, false);
  assert.equal((structuredAgentFeedback(result).correctness as { passed: boolean }).passed, false);
  assert.match(result.correctness?.stdout ?? '', /COREPILOT_MEASUREMENT \{broken/);
  const base = { command: 'test', args: [], cwd: process.cwd(), start_time: '', end_time: '', timeout_ms: 1000,
    exit_code: 0, timed_out: false, cancelled: false, stdout: '', stderr: '', duration_ms: 1 };
  const commands = [{ ...base, step: 'BUILD', sequence: 0 }, { ...base, step: 'CORRECTNESS', sequence: 1, stdout }] as unknown as CommandExecution[];
  const replay = validationCycleFromCommandExecutions({ testpack, commands, includePerformance: false });
  assert.equal(replay.passed, false);
  assert.equal(replay.formal_correctness_complete, false);
});

test('per-case correctness does not turn a structured FAIL with exit code zero into a pass', async () => {
  const stdout = JSON.stringify({ case_id: 'first', status: 'FAIL' });
  const command = { executable: process.execPath, args: ['-e', `process.stdout.write(${JSON.stringify(stdout)})`],
    cwd: process.cwd(), environment: {}, timeout_ms: 10000 };
  const testpack = { correctness: { command, cases: [{ case_id: 'first', args: [], threads: 1 }], pass_required: 1 } } as unknown as ValidationTestpack;
  const result = await runValidationCycle({ workspace: process.cwd(), testpack,
    build: { ...command, args: ['-e', 'process.exit(0)'] }, includePerformance: false });
  assert.equal(result.correctness?.ok, true);
  assert.equal(result.correctness_cases[0].status, 'FAILED');
  assert.equal(result.passed, false);

  const base = { command: 'test', args: [], cwd: process.cwd(), start_time: '', end_time: '', timeout_ms: 1000,
    exit_code: 0, timed_out: false, cancelled: false, stdout: '', stderr: '', duration_ms: 1 };
  const commands = [{ ...base, step: 'BUILD', sequence: 0 }, { ...base, step: 'CORRECTNESS', sequence: 1, stdout }] as unknown as CommandExecution[];
  const replay = validationCycleFromCommandExecutions({ testpack, commands, includePerformance: false });
  assert.equal(replay.correctness_cases[0].status, 'FAILED');
  assert.equal(replay.passed, false);
});

test('per-case correctness rejects ambiguous structured output in local and reconstructed commands', async (t) => {
  const scenarios = [
    { name: 'conflicting fields', stdout: JSON.stringify({ case_id: 'first', passed: true, status: 'FAIL' }) },
    { name: 'duplicate results', stdout: JSON.stringify([{ case_id: 'first', status: 'PASS' }, { case_id: 'first', status: 'FAIL' }]) },
    { name: 'malformed tagged record', stdout: 'COREPILOT_MEASUREMENT {broken' },
  ];
  for (const scenario of scenarios) await t.test(scenario.name, async () => {
    const command = { executable: process.execPath, args: ['-e', `process.stdout.write(${JSON.stringify(scenario.stdout)})`],
      cwd: process.cwd(), environment: {}, timeout_ms: 10000 };
    const testpack = { correctness: { command, cases: [{ case_id: 'first', args: [], threads: 1 }], pass_required: 1 } } as unknown as ValidationTestpack;
    const result = await runValidationCycle({ workspace: process.cwd(), testpack,
      build: { ...command, args: ['-e', 'process.exit(0)'] }, includePerformance: false });
    assert.equal(result.correctness_cases[0].status, 'INVALID');
    assert.equal(result.formal_correctness_complete, false);
    assert.equal(result.passed, false);
    const base = { command: 'test', args: [], cwd: process.cwd(), start_time: '', end_time: '', timeout_ms: 1000,
      exit_code: 0, timed_out: false, cancelled: false, stdout: '', stderr: '', duration_ms: 1 };
    const commands = [{ ...base, step: 'BUILD', sequence: 0 },
      { ...base, step: 'CORRECTNESS', sequence: 1, stdout: scenario.stdout }] as unknown as CommandExecution[];
    const replay = validationCycleFromCommandExecutions({ testpack, commands, includePerformance: false });
    assert.equal(replay.correctness_cases[0].status, 'INVALID');
    assert.equal(replay.formal_correctness_complete, false);
    assert.equal(replay.passed, false);
  });
});

test('aggregate correctness never ignores conflicting, duplicate or partial failed observations', async (t) => {
  const cases = [
    { name: 'duplicate pass then fail', rows: [{ case_id: 'first', status: 'PASS' }, { case_id: 'first', status: 'FAIL' }, { case_id: 'second', status: 'PASS' }] },
    { name: 'contradictory fields', rows: [{ case_id: 'first', passed: true, status: 'FAIL' }, { case_id: 'second', status: 'PASS' }] },
    { name: 'invalid measurement', rows: [{ case_id: 'first', status: 'PASS', validity: 'INVALID' }, { case_id: 'second', status: 'PASS' }] },
    { name: 'partial explicit failure', rows: [{ case_id: 'first', status: 'FAIL' }] },
  ];
  for (const scenario of cases) await t.test(scenario.name, async () => {
    const command = { executable: process.execPath, args: ['-e', `process.stdout.write(${JSON.stringify(JSON.stringify(scenario.rows))})`],
      cwd: process.cwd(), environment: {}, timeout_ms: 10000 };
    const testpack = { correctness: { command, cases: [{ case_id: 'first', threads: 1 }, { case_id: 'second', threads: 1 }], pass_required: 2 } } as unknown as ValidationTestpack;
    const result = await runValidationCycle({ workspace: process.cwd(), testpack,
      build: { ...command, args: ['-e', 'process.exit(0)'] }, includePerformance: false });
    assert.equal(result.correctness?.ok, true, 'the process exited normally');
    assert.equal(result.passed, false);
    assert.ok(result.correctness_coverage.failed > 0);
  });
});
