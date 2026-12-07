import test from 'node:test';
import assert from 'node:assert/strict';
import { precisionEvidenceIndex } from '../src/application/precision-result-evidence.js';
import type { TestingTaskDetails } from '../src/contracts/testing.js';

test('evidence index keeps captured extents, mapped status and finite scope alongside partial previews', () => {
  const region = { offset_bytes: 8, row_bytes: 24, row_stride_bytes: 40, rows: 3 };
  const comparison = { case_id: 'roi', status: 'UNVERIFIED', reason: 'status unknown', decimal_places: 5,
    evidence: { extent: { buffers: [{ name: 'out', dtype: 'f32', size_bytes: 128, compared_elements: 18, region }] },
      finite_float_pairs: 18, nonfinite_float_pairs: 0, return_comparison: { kind: 'status', status: 'UNVERIFIED', reason: 'no mapping' } } };
  const details = { task: { plan: { cases: [{ case_id: 'roi' }], correctness: {} } }, summary: { cross_library_correctness: { cases: [comparison] } },
    measurements: [{ kind: 'CORRECTNESS_CASE', role: 'CANDIDATE', subject_id: 'roi', value: 'PASS', validity: 'VALID',
      domain_payload: { diagnostics: { roi: { width: 2, height: 3 }, samples: [1, 2, 3] }, precision_call: {
        api: 'operation', arguments: [{ ctype: 'int', value: '2' }, { ctype: 'int', value: '3' }, { ctype: 'int', value: '4' }],
        return_kind: 'status', return_status_codes: { '0': 'SUCCESS' }, input_buffers: [],
        output_buffers: [{ name: 'out', dtype: 'f32', size: 128, sha256: 'f'.repeat(64), base64: 'private-buffer', comparison_region: region }] } } }] } as unknown as TestingTaskDetails;
  const index = precisionEvidenceIndex(details);
  assert.deepEqual(index.cases[0].comparison, comparison);
  assert.match(index.comparison_interpretation.extent, /ROI 未知/);
  assert.match(index.comparison_interpretation.return_status, /不能仅凭原始代码/);
  const call = index.cases[0].records[0].precision_call!;
  assert.deepEqual(call.output_buffers[0].comparison_region, region);
  assert.equal(call.return_kind, 'status');
  assert.deepEqual(call.return_status_codes_preview, { '0': 'SUCCESS' });
  assert.equal((call.arguments_preview as unknown[]).length, 2);
  assert.equal(call.arguments_scope, 'partial_preview');
  assert.equal(index.cases[0].records[0].diagnostics_preview?.scope, 'partial_preview');
  assert.ok(!JSON.stringify(index).includes('private-buffer'));
});
