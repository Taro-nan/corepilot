import test from 'node:test';
import assert from 'node:assert/strict';
import { programDigest, runReferenceProgram, scanReferenceProgram, valuesAgree } from '../src/application/precision-reference-samples.js';

const program = (code: string) => ({ language: 'python' as const, entry: 'def reference(params, inputs) -> dict', code });

test('a program that reaches the machine is refused before execution', () => {
  assert.throws(() => scanReferenceProgram('import os\ndef reference(p, i):\n  return {}'), /不允许的模块/);
  assert.throws(() => scanReferenceProgram('def reference(p, i):\n  open("/etc/passwd")'), /不允许的调用/);
  assert.throws(() => scanReferenceProgram('def other(p, i):\n  return {}'), /未定义 reference/);
  assert.doesNotThrow(() => scanReferenceProgram('import numpy as np\ndef reference(p, i):\n  return {}'));
});

test('the reference program computes the expected values of every case', async () => {
  const code = [
    'import numpy as np',
    'def reference(params, inputs):',
    '    src = np.asarray(inputs["src"], dtype=np.int16)',
    '    low, high = params["low"], params["high"]',
    '    return {"dst": [int(v) if low <= v <= high else 0 for v in src]}',
  ].join('\n');
  const outcomes = await runReferenceProgram({ program: program(code), cases: [
    { name: 'closed bounds', inputs_text: '', expected_text: '', inputs: { src: [3, 5, 7, 10, 12] }, params: { low: 5, high: 10 }, expected: { dst: [0, 5, 7, 10, 0] } },
    { name: 'mismatch', inputs_text: '', expected_text: '', inputs: { src: [1] }, params: { low: 0, high: 2 }, expected: { dst: [99] } },
  ] });
  assert.deepEqual(outcomes[0].value, { dst: [0, 5, 7, 10, 0] });
  assert.equal(valuesAgree(outcomes[0].value, { dst: [0, 5, 7, 10, 0] }), true);
  assert.deepEqual(outcomes[1].value, { dst: [1] });
  assert.equal(valuesAgree(outcomes[1].value, { dst: [99] }), false);
});

test('a raising program reports the error instead of failing the whole batch', async () => {
  const outcomes = await runReferenceProgram({ program: program('def reference(p, i):\n  return i["missing"]'),
    cases: [{ name: 'x', inputs_text: '', expected_text: '', inputs: {}, params: {}, expected: {} }] });
  assert.match(outcomes[0].error ?? '', /KeyError/);
});

test('a program that never returns is terminated by the timeout', async () => {
  await assert.rejects(runReferenceProgram({ program: program('def reference(p, i):\n  while True:\n    pass'),
    cases: [{ name: 'x', inputs_text: '', expected_text: '', inputs: {}, params: {}, expected: {} }], timeoutMs: 1_500 }),
  /未结束/);
});

test('a changed rule produces a different digest', () => {
  const a = programDigest({ entry: 'reference', code: 'def reference(p, i): return 1' });
  const b = programDigest({ entry: 'reference', code: 'def reference(p, i): return 2' });
  assert.notEqual(a, b);
  assert.equal(a, programDigest({ entry: 'reference', code: 'def reference(p, i): return 1' }));
});

test('numeric agreement keeps signed zero and nesting honest', () => {
  assert.equal(valuesAgree(0, -0), true);
  assert.equal(valuesAgree([1, [2, 3]], [1, [2, 3]]), true);
  assert.equal(valuesAgree([1, [2, 3]], [1, [2, 4]]), false);
  assert.equal(valuesAgree({ a: 1 }, { a: 1, b: 2 }), false);
});