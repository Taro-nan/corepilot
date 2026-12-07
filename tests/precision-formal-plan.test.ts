import test from 'node:test';
import assert from 'node:assert/strict';
import { checkedFormalOptions, formalPlanFor } from '../src/application/precision-agent-service.js';
import type { PrecisionSampleVerification } from '../src/contracts/precision-agent.js';

const NOW = '2026-12-03T00:00:00.000Z';
const program = { language: 'python' as const, entry: 'def reference(params, inputs)', code: 'def reference(p, i):\n    return {}', digest: 'a'.repeat(64) };

const row = (state: PrecisionSampleVerification['state']): PrecisionSampleVerification => ({
  mapping_id: 'm1', state, attempts: 1, updated_at: NOW,
  program: state === 'PASSED' ? program : undefined,
  cases: state === 'PASSED' ? [
    { name: '常规', inputs_text: '', expected_text: '', inputs: {}, params: { value: 20 }, expected: {} },
    { name: '边界', inputs_text: '', expected_text: '', inputs: {}, params: { value: 0 }, expected: {} },
  ] : [],
});

test('a verified program yields one common and one boundary case per size', () => {
  const plan = formalPlanFor('m1', row('PASSED'), NOW);
  assert.equal(plan.state, 'READY');
  assert.deepEqual(plan.sizes, [128, 256, 512, 1024, 2048]);
  assert.equal(plan.cases.length, plan.sizes.length * 2);
  assert.deepEqual(plan.cases.slice(0, 2).map(one => one.kind), ['COMMON', 'BOUNDARY']);
  // The case has to describe its own size: a 3×2 sample must not silently title a 512×512 run.
  assert.equal(plan.cases[0].params_text, JSON.stringify({ value: 20, w: 128, h: 128 }));
  assert.equal(plan.cases[1].params_text, JSON.stringify({ value: 0, w: 128, h: 128 }));
});

test('a sample stride is dropped, because the formal size decides the layout', () => {
  const sample = row('PASSED');
  sample.cases[0].params = { value: 20, w: 3, h: 2, srcStep: 6, flip: 4 };
  const plan = formalPlanFor('m1', sample, NOW, checkedFormalOptions({ sizes: [128], per_size: 2 }));
  assert.equal(plan.cases[0].params_text, JSON.stringify({ value: 20, flip: 4, w: 128, h: 128 }));
});

test('the plan pins the program that must produce every expected value', () => {
  assert.equal(formalPlanFor('m1', row('PASSED'), NOW).program_digest, program.digest);
});

test('a chosen size list and case count replace the recommended defaults', () => {
  const plan = formalPlanFor('m1', row('PASSED'), NOW, checkedFormalOptions({ sizes: [512, 128], per_size: 4 }));
  assert.deepEqual(plan.sizes, [128, 512]);
  assert.equal(plan.cases.length, 8);
  assert.deepEqual(plan.cases.map(one => one.kind),
    ['COMMON', 'BOUNDARY', 'COMMON', 'BOUNDARY', 'COMMON', 'BOUNDARY', 'COMMON', 'BOUNDARY']);
  // The recommended set still applies when the caller chooses nothing.
  assert.deepEqual(formalPlanFor('m1', row('PASSED'), NOW).sizes, [128, 256, 512, 1024, 2048]);
});

test('an unusable size list or case count is refused instead of silently replaced', () => {
  assert.throws(() => checkedFormalOptions({ sizes: [], per_size: 2 }), /尺寸/);
  assert.throws(() => checkedFormalOptions({ sizes: [10], per_size: 2 }), /尺寸/);
  assert.throws(() => checkedFormalOptions({ sizes: [1, 2, 3, 4, 5, 6, 7, 8, 9], per_size: 2 }), /尺寸/);
  assert.throws(() => checkedFormalOptions({ sizes: [128], per_size: 1 }), /用例数/);
  assert.throws(() => checkedFormalOptions({ sizes: [128], per_size: 21 }), /用例数/);
  assert.deepEqual(checkedFormalOptions({ sizes: [256, 256], per_size: 2 }), { sizes: [256], per_size: 2 });
});

test('an interface without a verified program has no runnable formal case', () => {
  const blocked = formalPlanFor('m1', row('BLOCKED'), NOW);
  assert.equal(blocked.state, 'BLOCKED');
  assert.equal(blocked.cases.length, 0);
  assert.match(blocked.note ?? '', /规则/);
  const unresolved = formalPlanFor('m1', row('UNRESOLVED'), NOW);
  assert.equal(unresolved.state, 'BLOCKED');
  assert.match(unresolved.note ?? '', /尚未通过小用例/);
  assert.equal(formalPlanFor('m1', undefined, NOW).state, 'BLOCKED');
});