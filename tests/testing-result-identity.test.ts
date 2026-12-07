import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeTestingTask } from '../src/application/testing-results.js';
import { DEFAULT_STATISTICS } from '../src/contracts/performance-statistics.js';
import type { Measurement } from '../src/contracts/optimization-domain.js';
import type { TestingTaskRecord } from '../src/contracts/testing.js';
import { createHash } from 'node:crypto';

const task = { task_id: 'testing:fixture', input: { mode: 'both' }, subjects: {
  candidate: { artifact_path: '/fixture/CANDIDATE.so' }, baseline: { artifact_path: '/fixture/BASELINE.so' } }, plan: { function_name: 'kernel',
  cases: [{ case_id: 'case' }], workloads: [{ workload_id: 'load', parameters: {}, threads: 1, critical: true, weight: 1 }],
  test_plan: { sampling: { sample_count: 9, warmup_count: 0 }, statistics: DEFAULT_STATISTICS, seed: 1 } } } as unknown as TestingTaskRecord;

function observation(kind: 'CORRECTNESS_CASE' | 'PERFORMANCE_SAMPLE', role: 'EVALUATOR' | 'BASELINE' | 'CANDIDATE', index: number | null): Measurement {
  const input = `/fixture/${role === 'EVALUATOR' ? 'CANDIDATE' : role}.so`, fileId = { device: '1', inode: role === 'BASELINE' ? '1' : '2' };
  return { schema_version: 1, measurement_id: `${kind}-${role}-${index}`, experiment_id: task.task_id, kind, role,
    subject_id: kind === 'CORRECTNESS_CASE' ? 'case' : 'load', sample_index: index, value: kind === 'CORRECTNESS_CASE' ? 'PASS' : role === 'BASELINE' ? 2 : 1,
    unit: kind === 'CORRECTNESS_CASE' ? null : 'seconds', validity: 'VALID', evaluator: null, recorded_at: '2026-11-09T00:00:00Z',
    domain_payload: { artifact_identity: { input_path: input, resolved_symbol_path: input, sha256: 'a'.repeat(64) },
      runner_artifact_path_check: { planned_path: input, input_realpath: input, input_file_id: fileId,
        reported_paths: [{ field: 'input_path', path: input, realpath: input, file_id: fileId },
          { field: 'resolved_symbol_path', path: input, realpath: input, file_id: fileId }] } } };
}

test('independent testing does not claim a pass or improvement for historical unchecked identities', () => {
  const rows = [observation('CORRECTNESS_CASE', 'EVALUATOR', null),
    ...Array.from({ length: 9 }, (_, index) => [observation('PERFORMANCE_SAMPLE', 'BASELINE', index), observation('PERFORMANCE_SAMPLE', 'CANDIDATE', index)]).flat()];
  const current = summarizeTestingTask(task, rows);
  assert.equal(current.correctness.status, 'PASSED');
  assert.equal(current.performance.status, 'IMPROVED');
  assert.equal(current.performance.speedup, 2);
  const historical = structuredClone(rows);
  for (const row of historical) delete row.domain_payload.runner_artifact_path_check;
  const before = structuredClone(historical);
  const result = summarizeTestingTask(task, historical);
  assert.equal(result.correctness.status, 'UNVERIFIED');
  assert.equal(result.correctness.passed, 1, 'the recorded evaluator result remains visible');
  assert.equal(result.performance.status, 'UNVERIFIED');
  assert.equal(result.performance.speedup, null);
  assert.equal(result.comparisons[0].conclusion, 'UNVERIFIED');
  assert.equal(result.comparisons[0].baseline_samples.length, 9);
  assert.match(result.provenance_issues?.[0] ?? '', /原始记录已保留/);
  assert.deepEqual(historical, before);
});

test('input preflight planning and unavailable Runner facts remain distinct in the summary', () => {
  assert.equal(summarizeTestingTask({ ...task, input_preflight: 'PLANNED' }, []).input_preflight, 'PLANNED');
  assert.equal(summarizeTestingTask({ ...task, input_preflight: 'UNAVAILABLE_RUNNER' }, []).input_preflight, 'UNAVAILABLE_RUNNER');
  assert.equal(summarizeTestingTask(task, []).input_preflight, undefined);
});

test('cross-library result requires captured calls, matching inputs and verified identities for both roles', () => {
  const dual = { ...task, correctness_execution: 'DUAL_V1', input: { ...task.input, mode: 'correctness', baseline: { kind: 'binary', asset_id: 'baseline' }, api_selection: { candidate: 'kernel', baseline: 'kernel' } },
    plan: { ...task.plan, correctness: { tolerance: { absolute: 0, relative: 0, rule: 'exact' } }, test_plan: { ...task.plan.test_plan, candidate_api: 'kernel', baseline_api: 'kernel' } } } as unknown as TestingTaskRecord;
  const capture = (name: string, value: number) => { const bytes = Buffer.alloc(4); bytes.writeFloatLE(value); return { name, dtype: 'f32', byte_order: 'little', size: 4, sha256: createHash('sha256').update(bytes).digest('hex'), base64: bytes.toString('base64') }; };
  const rows = (['CANDIDATE', 'BASELINE'] as const).map(role => { const row = observation('CORRECTNESS_CASE', role, null); row.domain_payload.evaluator_binary_identity = { sha256: 'f'.repeat(64) };
    row.domain_payload.precision_call = { schema_version: 1, api: 'kernel', arguments: [{ ctype: 'int', value: '1' }], input_buffers: [capture('input:x', 1)], output_buffers: [capture('y', 1)], return_value: null }; return row; });
  const equal = summarizeTestingTask(dual, rows);
  assert.equal(equal.cross_library_correctness?.status, 'MATCH');
  assert.deepEqual(equal.cross_library_correctness?.cases?.[0].ulp, { status: 'AVAILABLE', max_distance: '0', compared_elements: 1,
    buffers: [{ name: 'y', dtype: 'f32', max_distance: '0', compared_elements: 1 }] });
  const changedInput = structuredClone(rows); (changedInput[0].domain_payload.precision_call as { input_buffers: unknown[] }).input_buffers = [capture('input:x', 2)];
  assert.equal(summarizeTestingTask(dual, changedInput).cross_library_correctness?.status, 'UNVERIFIED');
  const changedOutput = structuredClone(rows); (changedOutput[0].domain_payload.precision_call as { output_buffers: unknown[] }).output_buffers = [capture('y', 2)];
  const different = summarizeTestingTask(dual, changedOutput).cross_library_correctness;
  assert.equal(different?.status, 'DIFFERENT');
  assert.equal((different?.cases?.[0].ulp as { max_distance: string }).max_distance, '8388608');
  const statusRows = structuredClone(rows);
  for (const row of statusRows) {
    const code = row.role === 'CANDIDATE' ? 5 : 0, bytes = Buffer.alloc(4); bytes.writeInt32LE(code);
    const call = row.domain_payload.precision_call as { return_kind: string; return_status_codes: Record<string, string>; output_buffers: unknown[] };
    call.return_kind = 'status'; call.return_status_codes = { [String(code)]: code ? 'FAILURE' : 'SUCCESS' };
    call.output_buffers.push({ name: '$return', dtype: 'i32', byte_order: 'little', size: 4,
      sha256: createHash('sha256').update(bytes).digest('hex'), base64: bytes.toString('base64') });
  }
  const statusDifference = summarizeTestingTask(dual, statusRows).cross_library_correctness;
  assert.equal(statusDifference?.status, 'DIFFERENT');
  assert.equal(statusDifference?.cases?.[0].mismatched_elements, 0);
  assert.equal(statusDifference?.cases?.[0].evidence?.return_comparison?.status, 'DIFFERENT');
  assert.doesNotMatch(statusDifference?.reason ?? '', /超过.*容差/);
  const missingIdentity = structuredClone(rows); delete missingIdentity[0].domain_payload.runner_artifact_path_check;
  assert.equal(summarizeTestingTask(dual, missingIdentity).cross_library_correctness?.status, 'UNVERIFIED');
  assert.equal(summarizeTestingTask(dual, missingIdentity).cross_library_correctness?.cases?.[0].ulp, undefined);
  const planned = { ...dual, plan: { ...dual.plan, cases: [{ ...dual.plan.cases[0], parameters: { coefficient_r: 0, coefficient_i: 0 } }] } };
  const mismatchedInput = structuredClone(rows);
  const coefficient = Buffer.alloc(8); coefficient.writeFloatLE(1, 0); coefficient.writeFloatLE(1, 4);
  for (const row of mismatchedInput) (row.domain_payload.precision_call as { input_buffers: unknown[] }).input_buffers.push({ ...capture('input:coefficient', 1), size: 8, base64: coefficient.toString('base64'), sha256: createHash('sha256').update(coefficient).digest('hex') });
  const invalid = summarizeTestingTask(planned, mismatchedInput);
  assert.equal(invalid.correctness.status, 'INVALID'); assert.equal(invalid.baseline_correctness?.status, 'INVALID');
  assert.equal(invalid.cross_library_correctness?.status, 'UNVERIFIED'); assert.match(invalid.provenance_issues?.[0] ?? '', /实际输入参数与已保存的测试方案不一致/);
});

test('conflicting identity checks suppress conclusions even if the values themselves are valid', () => {
  const row = observation('CORRECTNESS_CASE', 'EVALUATOR', null);
  (row.domain_payload.artifact_identity as { resolved_symbol_path: string }).resolved_symbol_path = '/other/library.so';
  const result = summarizeTestingTask({ ...task, input: { ...task.input, mode: 'correctness' } }, [row]);
  assert.equal(result.correctness.status, 'UNVERIFIED');
  assert.equal(result.performance.status, 'NOT_REQUESTED');
  const wrongSubject = observation('CORRECTNESS_CASE', 'EVALUATOR', null);
  (wrongSubject.domain_payload.runner_artifact_path_check as { planned_path: string }).planned_path = '/other/library.so';
  assert.equal(summarizeTestingTask({ ...task, input: { ...task.input, mode: 'correctness' } }, [wrongSubject]).correctness.status, 'UNVERIFIED');
});

test('independent testing rejects fractional indices and measurements from another experiment', () => {
  const rows = [observation('CORRECTNESS_CASE', 'EVALUATOR', null),
    ...Array.from({ length: 9 }, (_, index) => [observation('PERFORMANCE_SAMPLE', 'BASELINE', index), observation('PERFORMANCE_SAMPLE', 'CANDIDATE', index)]).flat()];
  const fractional = structuredClone(rows);
  fractional.find(row => row.role === 'CANDIDATE' && row.sample_index === 1)!.sample_index = 0.5;
  const indexResult = summarizeTestingTask(task, fractional);
  assert.equal(indexResult.performance.status, 'INVALID');
  assert.equal(indexResult.performance.speedup, null);

  const foreign = structuredClone(rows);
  foreign.find(row => row.kind === 'CORRECTNESS_CASE')!.experiment_id = 'testing:another';
  foreign.find(row => row.role === 'BASELINE')!.experiment_id = 'testing:another';
  const identityResult = summarizeTestingTask(task, foreign);
  assert.equal(identityResult.correctness.status, 'INVALID');
  assert.equal(identityResult.performance.status, 'INVALID');
  assert.equal(identityResult.performance.speedup, null);
});

test('independent testing does not present non-representable numeric results with or without a statistical policy', () => {
  const count = 12;
  const configured = { ...task, input: { ...task.input, mode: 'performance' as const }, plan: { ...task.plan,
    test_plan: { ...task.plan.test_plan, sampling: { ...task.plan.test_plan.sampling, sample_count: count } } } };
  const rows = Array.from({ length: count }, (_, index) => (['BASELINE', 'CANDIDATE'] as const).map(role =>
    ({ ...observation('PERFORMANCE_SAMPLE', role, index), value: 1e308 }))).flat();
  for (const statistics of [DEFAULT_STATISTICS, undefined]) {
    const input = { ...configured, plan: { ...configured.plan, test_plan: { ...configured.plan.test_plan, statistics } } };
    const result = summarizeTestingTask(input, rows);
    assert.equal(result.performance.status, 'INVALID');
    assert.equal(result.performance.speedup, null);
    assert.ok(result.performance.issues.length);
    assert.equal(result.comparisons[0].speedup, null);
    assert.deepEqual(result.comparisons[0].baseline_samples, Array(count).fill(1e308));
  }

  const extremeTail = rows.map(row => ({ ...row, value: row.sample_index! < 7 ? 1 : row.role === 'BASELINE' ? 1e200 : 1e-200 }));
  const bootstrap = summarizeTestingTask(configured, extremeTail);
  assert.equal(bootstrap.performance.status, 'INVALID');
  assert.equal(bootstrap.performance.speedup, null);
  assert.equal(bootstrap.comparisons[0].conclusion, 'INVALID');
});
