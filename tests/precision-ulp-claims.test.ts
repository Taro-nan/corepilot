import test from 'node:test';
import assert from 'node:assert/strict';
import { ulpEvidence, validateUlpClaims } from '../src/application/precision-ulp-claims.js';
import type { TestingSummary } from '../src/contracts/testing.js';

test('ULP assertions must cite the matching deterministic case and, for reports, task', () => {
  const facts = ulpEvidence('testing:123', { cross_library_correctness: { cases: [
    { case_id: 'case-1', ulp: { status: 'AVAILABLE', max_distance: '6', compared_elements: 6, buffers: [] } },
    { case_id: 'case-2', ulp: { status: 'UNAVAILABLE', reason: 'missing' } },
  ] } } as TestingSummary);
  assert.equal(validateUlpClaims('case-1 的最大 ULP 为 6。', facts, false), null);
  assert.equal(validateUlpClaims('ippsSqrt_32f case-1 最大 6 ULP。', facts, false), null);
  assert.equal(validateUlpClaims('testing:123 case-1 最大 6 ULP。', facts, true), null);
  assert.equal(validateUlpClaims('case-2 ULP 未测。', facts, false), null);
  assert.equal(validateUlpClaims('testing:123 case-2 ULP 未测。', facts, true), null);
  assert.equal(validateUlpClaims('ULP 一致性仍需核对。', facts, false), null);
  assert.equal(validateUlpClaims('6. ULP 逐例记录如下（ULP 未测）。', facts, true), null);
  assert.equal(validateUlpClaims('## 6. ULP 未测。', facts, true), null);
  assert.equal(validateUlpClaims('误差为记录值 0，ULP 未测。', facts, true), null);
  assert.equal(validateUlpClaims('与本次 32f 操作不符，本报告不对其 ULP 做任何量化。', facts, true), null);
  assert.equal(validateUlpClaims('64f 输入的 ULP 尚无可核验记录。', facts, true), null);
  assert.equal(validateUlpClaims('规则 abs(actual-expected) <= max(4*ulp32(expected), 1e-6)，ulp_factor 4。', facts, true), null);
  assert.equal(validateUlpClaims('19 个用例的 ULP 均未测。', facts, true), null);
  assert.equal(validateUlpClaims('- ULP:19 例 ulp.status 均为 UNAVAILABLE，即 ULP 未测。', facts, true), null);
  assert.equal(validateUlpClaims('ULP:两个任务共 23 个用例的 ulp 记录均为 UNAVAILABLE、无 ulp.max_distance，故 **ULP 未测**。', facts, true), null);
  assert.match(validateUlpClaims('ULP:两个任务中最大 1 ULP，ULP 未测。', facts, false) ?? '', /核对记录/);
  assert.match(validateUlpClaims('ULP:19 例均未测，但最大 1 ULP', facts, false) ?? '', /核对记录/);
  assert.match(validateUlpClaims('最大 1 ULP，ULP 未测', facts, false) ?? '', /核对记录/);
  assert.match(validateUlpClaims('ULP 最大为 1，ULP 未测', facts, false) ?? '', /核对记录/);
  assert.match(validateUlpClaims('32f 的最大 ULP 为 1。', facts, false) ?? '', /核对记录/);
  assert.match(validateUlpClaims('6. case-1 最大 1 ULP', facts, false) ?? '', /核对记录/);
  for (const text of ['case-1 最大 1 ULP', 'case-1 最大1ULP', 'case-1 最大1个ULP', 'case-1 ULP值为1', 'case-1 max one ULP', 'case-2 最大 6 ULP', 'case-10 最大 6 ULP', '最大 6 ULP',
    'case-1 最多 6 ULP', 'case-1 最大六 ULP', 'case-1 ULP 差距大概是一', 'case-1 最大 ULP 为 6.0', 'case-1 最大 1-6 ULP']) {
    assert.match(validateUlpClaims(text, facts, false) ?? '', /核对记录/);
  }
  assert.match(validateUlpClaims('case-1 最大 6 ULP', facts, true) ?? '', /任务 ID/);
  assert.match(validateUlpClaims('case-1 最大 6 ULP', [], false) ?? '', /核对记录/);
  const feedback = validateUlpClaims('case-1 最大 1 ULP', facts, false) ?? '';
  assert.match(feedback, /未通过的句子：case-1 最大 1 ULP/);
  assert.match(feedback, /case-1: 最大 ULP 6/);
});
