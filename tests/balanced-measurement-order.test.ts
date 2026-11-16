import assert from 'node:assert/strict';
import test from 'node:test';
import { parseValidationTestPlan, performanceRoles } from '../src/evaluator/validation-test-plan.js';
import { requireRunnerSamplingOrder, RunnerClientError } from '../src/client/runner-client.js';
import { RUNNER_PROTOCOL_VERSION, type RunnerHealth } from '../src/contracts/runner-rpc.js';

const plan = () => ({ schema_version: 1, resources: { cpu_set: '0', numa_node: 0 },
  sampling: { warmup_count: 2, sample_count: 9, order: 'balanced-random-v1', order_seed: 73 },
  seed: 42, inner_iterations: 1, timing_scope: 'kernel', candidate_api: 'kernel', baseline_api: 'kernel' });

test('balanced randomized order freezes an independent seed and rejects incomplete policies', () => {
  const parsed = parseValidationTestPlan(plan());
  assert.deepEqual(parsed.sampling, plan().sampling);
  assert.equal(parsed.seed, 42, 'input seed stays independent of order seed');
  const missing = plan(); Reflect.deleteProperty(missing.sampling, 'order_seed');
  assert.throws(() => parseValidationTestPlan(missing));
  for (const seed of [-1, 2 ** 32, 0.5]) {
    const invalid = plan(); invalid.sampling.order_seed = seed;
    assert.throws(() => parseValidationTestPlan(invalid));
  }
});

test('each seeded block is symmetric, deterministic and preserves both historical orders', () => {
  const roles = (seed: number, phase: 'warmup' | 'sample', count = 9) => Array.from({ length: count }, (_, index) =>
    performanceRoles('balanced-random-v1', index, { seed, workloadId: 'tail-17', phase }));
  const first = roles(73, 'sample');
  assert.deepEqual(first, roles(73, 'sample'));
  assert.ok([4, 5].includes(first.filter(pair => pair[0] === 'BASELINE').length));
  for (let index = 0; index + 1 < first.length; index += 2) {
    assert.notEqual(first[index][0], first[index + 1][0]);
    assert.deepEqual(new Set(first[index]), new Set(['BASELINE', 'CANDIDATE']));
  }
  assert.notDeepEqual(roles(73, 'sample', 30), roles(74, 'sample', 30));
  assert.deepEqual(performanceRoles('paired', 1), ['BASELINE', 'CANDIDATE']);
  assert.deepEqual(performanceRoles('alternating', 0), ['BASELINE', 'CANDIDATE']);
  assert.deepEqual(performanceRoles('alternating', 1), ['CANDIDATE', 'BASELINE']);
});

test('old Runners retain legacy orders but cannot start a new balanced measurement', () => {
  const old: RunnerHealth = { runner_id: 'old', version: 'fixture', protocol_version: RUNNER_PROTOCOL_VERSION,
    status: 'READY', resource_enforcement: 'REQUIRED', capabilities: { controlled_validation: 1 } };
  for (const order of ['paired', 'alternating']) assert.doesNotThrow(() => requireRunnerSamplingOrder(old, order));
  assert.throws(() => requireRunnerSamplingOrder(old, 'balanced-random-v1'), (error: unknown) =>
    error instanceof RunnerClientError && error.code === 'RUNNER_SAMPLING_ORDER_UNAVAILABLE');
  assert.doesNotThrow(() => requireRunnerSamplingOrder({ ...old, capabilities: { controlled_validation: 1, balanced_order_v1: 1 } }, 'balanced-random-v1'));
});
