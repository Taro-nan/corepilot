import assert from 'node:assert/strict';
import test from 'node:test';
import { matchPrecisionReferenceRule, type PrecisionReferenceMatchInput } from '../src/library-package/precision-reference.js';

const sourceCommit = '0e31ec2eb2934ae5b8ccc794fce1024f644e49d0';
const assetDigest = 'ba67223277bc11a63bd595c7c4f2e9ccf7d9aa20044d2ea624c19db40f22ce82';
const headerDigest = '6ba2f249b3a0fcc18de3685547bf132c574ced4c800604d8b674f86963d49a50';

// Declarations from the selected inventory/header, intentionally independent of profile data.
const mappings: PrecisionReferenceMatchInput[] = [
  {
    source: { commit: sourceCommit, header_path: 'src/header/armi.h', symbol: 'ippiCopyConstBorder_8u_C1R',
      signature: 'IppStatus ippiCopyConstBorder_8u_C1R(const Ipp8u* pSrc, int srcStep, IppiSize srcRoiSize, Ipp8u* pDst, int dstStep, IppiSize dstRoiSize, int topBorderHeight,int leftBorderWidth, Ipp8u value);' },
    comparison: { asset_digest: assetDigest, header_sha256: headerDigest, symbol: 'HMPPI_CopyConstBorder_8u_C1R',
      signature: 'HmppResult HMPPI_CopyConstBorder_8u_C1R(const uint8_t *src, int32_t srcStep, HmppiSize srcRoiSize, uint8_t *dst,\n  int32_t dstStep, HmppiSize dstRoiSize, int32_t topBorderHeight, int32_t leftBorderWidth, uint8_t value);' },
  },
  {
    source: { commit: sourceCommit, header_path: 'src/header/armi.h', symbol: 'ippiRGBToYUV_8u_C3R',
      signature: 'IppStatus ippiRGBToYUV_8u_C3R(const Ipp8u* pSrc, int srcStep, Ipp8u* pDst, int dstStep, IppiSize roiSize);' },
    comparison: { asset_digest: assetDigest, header_sha256: headerDigest, symbol: 'HMPPI_RGBToYUV_8u_C3R',
      signature: 'HmppResult HMPPI_RGBToYUV_8u_C3R(const uint8_t *src, int32_t srcStep, uint8_t *dst, int32_t dstStep, HmppiSize roiSize);' },
  },
  {
    source: { commit: sourceCommit, header_path: 'src/header/armi.h', symbol: 'ippiThreshold_LTValGTVal_16s_C1R',
      signature: 'IppStatus ippiThreshold_LTValGTVal_16s_C1R(const Ipp16s* pSrc, int srcStep, Ipp16s* pDst, int dstStep, IppiSize roiSize, Ipp16s thresholdLT, Ipp16s valueLT, Ipp16s thresholdGT, Ipp16s valueGT);' },
    comparison: { asset_digest: assetDigest, header_sha256: headerDigest, symbol: 'HMPPI_Threshold_LTValGTVal_16s_C1R',
      signature: 'HmppResult HMPPI_Threshold_LTValGTVal_16s_C1R(const int16_t *src, int32_t srcStep, int16_t *dst, int32_t dstStep, HmppiSize roiSize, int16_t thresholdLT, int16_t valueLT, int16_t thresholdGT, int16_t valueGT);' },
  },
];

test('three exact mapped API contracts receive distinct versioned reviewed rules', () => {
  const rules = mappings.map(input => matchPrecisionReferenceRule(input));
  assert.ok(rules.every(Boolean));
  assert.equal(new Set(rules.map(rule => rule!.id)).size, 3);
  for (const rule of rules) {
    assert.equal(rule!.revision, '1');
    assert.equal(rule!.criterion_origin, 'LOCAL');
    assert.match(rule!.scope, new RegExp(sourceCommit));
    assert.ok(rule!.criterion_scope && rule!.reference_rule && rule!.summary.pass);
    assert.ok(rule!.evidence.some(item => item.source.includes('华为')));
    assert.ok(rule!.evidence.some(item => item.detail.includes('180e15de0e56f4eb7175fa4caadb47b784086ebef719802baca024f586601cad')));
    assert.ok(rule!.evidence.every(item => !/(?:^|[\s(])[A-Za-z]:[\\/]/.test(item.path + ' ' + item.detail)));
    assert.ok(rule!.unresolved.some(item => item.includes('状态')));
  }
});

test('implementation commit may change but a full pinned commit and the same API are required', () => {
  const original = mappings[1];
  const later = structuredClone(original);
  later.source.commit = '1234567890abcdef1234567890abcdef12345678';
  assert.equal(matchPrecisionReferenceRule(later)?.id, matchPrecisionReferenceRule(original)?.id);
  assert.match(matchPrecisionReferenceRule(later)!.scope, new RegExp(later.source.commit));
  later.source.commit = 'a'.repeat(64);
  assert.ok(matchPrecisionReferenceRule(later));
  for (const bad of ['', 'HEAD', 'a'.repeat(39), 'x'.repeat(40)]) {
    later.source.commit = bad;
    assert.equal(matchPrecisionReferenceRule(later), undefined);
  }
});

test('other assets, headers, symbols, ABIs and mismatched pairs never inherit a profile', () => {
  const changes: Array<(item: PrecisionReferenceMatchInput) => void> = [
    item => { item.comparison.asset_digest = '0'.repeat(64); },
    item => { item.comparison.header_sha256 = '0'.repeat(64); },
    item => { item.source.header_path = 'other/armi.h'; },
    item => { item.source.symbol += '_L'; },
    item => { item.comparison.symbol = 'HMPPI_RGBToYUV_8u_C3P3R'; },
    item => { item.source.signature = item.source.signature.replace('Ipp8u* pDst', 'Ipp16s* pDst'); },
    item => { item.comparison.signature = item.comparison.signature.replace('int32_t srcStep', 'int64_t srcStep'); },
    item => { item.comparison = structuredClone(mappings[0].comparison); },
    item => { item.comparison.signature += ' void unrelated(void);'; },
    item => { item.comparison.signature = item.comparison.signature.replace('const uint8_t', 'constuint8_t'); },
  ];
  for (const change of changes) {
    const input = structuredClone(mappings[1]);
    change(input);
    assert.equal(matchPrecisionReferenceRule(input), undefined);
  }
});

test('formatting differences are accepted without joining distinct declaration tokens', () => {
  const input = structuredClone(mappings[1]);
  input.source.signature = input.source.signature.replaceAll(' ', '\n  ').replace(/;$/, '');
  input.comparison.signature = input.comparison.signature.replaceAll(' *', '*');
  assert.ok(matchPrecisionReferenceRule(input));
  const rule = matchPrecisionReferenceRule(input)!;
  rule.summary.pass = 'changed by caller';
  assert.notEqual(matchPrecisionReferenceRule(input)!.summary.pass, 'changed by caller');
});

// Integer numerators avoid floating-point ambiguity in the test of the written /1000 rule.
function rgbNumerators(r: number, g: number, b: number): number[] {
  return [299 * r + 587 * g + 114 * b, -147 * r - 289 * g + 436 * b + 128000,
    615 * r - 515 * g - 100 * b + 128000].map(n => Math.max(0, Math.min(255000, n)));
}

test('Huawei 8u_C3R 4×4 example uses byte strides, 48 ROI values and the requested interval', () => {
  const rule = matchPrecisionReferenceRule(mappings[1])!;
  const example = rule.examples?.[0];
  assert.ok(example);
  assert.equal(example.symbol, 'HMPPI_RGBToYUV_8u_C3R');
  assert.deepEqual(example.roi, { width: 4, height: 4 });
  assert.equal(example.src_step_bytes, 20);
  assert.equal(example.dst_step_bytes, 15);
  assert.equal(example.src_bytes.length, 90);
  // Exact published ROI results, excluding the three destination padding bytes per row.
  assert.deepEqual(example.expected_roi_rows, [
    [19, 134, 120, 52, 134, 120, 77, 100, 128, 79, 121, 135],
    [74, 134, 120, 67, 132, 88, 57, 121, 135, 18, 129, 140],
    [68, 121, 135, 33, 116, 136, 30, 134, 120, 63, 134, 120],
    [19, 134, 120, 52, 134, 120, 77, 100, 128, 79, 121, 135],
  ]);
  let values = 0;
  let fractionalDifferences = 0;
  for (let y = 0; y < example.roi.height; y++) {
    for (let x = 0; x < example.roi.width; x++) {
      const offset = y * example.src_step_bytes + x * 3;
      const [r, g, b] = example.src_bytes.slice(offset, offset + 3);
      const numerators = rgbNumerators(r, g, b);
      for (let channel = 0; channel < 3; channel++) {
        const n = numerators[channel];
        const actual = example.expected_roi_rows[y][x * 3 + channel];
        assert.ok(actual >= Math.floor(n / 1000) && actual <= Math.ceil(n / 1000));
        if (actual * 1000 !== n) fractionalDifferences++;
        values++;
      }
    }
  }
  assert.equal(values, 48);
  assert.ok(fractionalDifferences > 0, 'in-range fractional differences must remain observable');
  assert.deepEqual(rgbNumerators(0, 0, 0), [0, 128000, 128000]);
  assert.deepEqual(rgbNumerators(255, 255, 255), [255000, 128000, 128000]);
  assert.match(rule.summary.pass, /整数参考值必须相等/);
  assert.match(rule.summary.pass, /非整数仅接受相邻两整数/);
  assert.match(rule.criterion_scope, /R、G、B 各为 0\.\.255/);
  assert.match(rule.criterion_scope, /源\/目标不重叠/);
  assert.match(rule.unresolved.join(' '), /并非认定重叠非法/);
  assert.match(rule.pass_criteria.join(' '), /不是华为容差/);
  assert.match(rule.pass_criteria.join(' '), /记录实际差异/);
});

test('threshold rule includes equality, limits its scope and preserves the documentation conflict', () => {
  const rule = matchPrecisionReferenceRule(mappings[2])!;
  assert.match(rule.reference_rule, /x < thresholdLT/);
  assert.match(rule.reference_rule, /x > thresholdGT/);
  assert.match(rule.reference_rule, /恰等于任一阈值时保留原值/);
  assert.match(rule.criterion_scope, /thresholdLT < thresholdGT/);
  assert.match(rule.unresolved.join(' '), /矛盾/);
  assert.match(rule.evidence.map(item => item.detail).join(' '), /16u_C3R/);
});
