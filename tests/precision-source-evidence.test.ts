import test from 'node:test';
import assert from 'node:assert/strict';
import { implementationEvidence } from '../src/application/precision-oracle-planning.js';

const COMMIT = '0'.repeat(40);

test('a wrapper that forwards to a same-file template also reports the rule it forwards to', () => {
  const content = [
    'template <class T1, class T2>',
    'static IppStatus ippiConvert(const T1* pSrc, int srcStep, T2* pDst, int dstStep, IppiSize roiSize, int channels)',
    '{',
    '    for (int y = 0; y < roiSize.height; y++) {',
    '        double value = std::min(std::max(double(srcRow[x]), (double)IPP_MIN_8U), (double)IPP_MAX_8U);',
    '    }',
    '    return ippStsNoErr;',
    '}',
    '',
    'IppStatus ippiConvert_16s8u_C1R(const Ipp16s* pSrc, int srcStep, Ipp8u* pDst, int dstStep, IppiSize roiSize)',
    '{',
    '    return ippiConvert(pSrc, srcStep, pDst, dstStep, roiSize, 1);',
    '}',
    '',
    'IppStatus ippiConvert_8u16u_C1R(const Ipp8u* pSrc, int srcStep, Ipp16u* pDst, int dstStep, IppiSize roiSize)',
    '{',
    '    return ippiConvert(pSrc, srcStep, pDst, dstStep, roiSize, 1);',
    '}',
  ].join('\n');
  const evidence = implementationEvidence(content, 'ippiConvert_16s8u_C1R', COMMIT);
  assert.equal(evidence.length, 2);
  assert.match(evidence[0].detail, /return ippiConvert\(pSrc/);
  assert.equal(evidence[1].source, '固定源码实现（被调）');
  // The saturation rule is the whole point of following the call.
  assert.match(evidence[1].detail, /IPP_MIN_8U/);
  assert.match(evidence[1].detail, /调用链 ippiConvert_16s8u_C1R:12 → ippiConvert:2/);
  // A body that ran past its closing brace would swallow the next definition.
  assert.equal(evidence[1].detail.includes('ippiConvert_8u16u_C1R'), false);
});

test('a self-contained function reports only its own body', () => {
  const content = [
    'IppStatus ippiCountInRange_8u_C1R(const Ipp8u* pSrc, int srcStep, IppiSize roiSize)',
    '{',
    '    for (int y = 0; y < roiSize.height; y++) {',
    '        if (lower <= v && v <= upper) { count++; }',
    '    }',
    '    return ippStsNoErr;',
    '}',
  ].join('\n');
  const evidence = implementationEvidence(content, 'ippiCountInRange_8u_C1R', COMMIT);
  assert.equal(evidence.length, 1);
  assert.match(evidence[0].detail, /count\+\+/);
});

test('control keywords never become a followed callee', () => {
  const content = [
    'int target(int a)',
    '{',
    '    if (a) { return 1; }',
    '    while (a) { a--; }',
    '    return 0;',
    '}',
  ].join('\n');
  const evidence = implementationEvidence(content, 'target', COMMIT);
  assert.equal(evidence.length, 1);
});

test('a long body is cut at a line boundary, never mid-statement', () => {
  const filler = Array.from({ length: 200 }, (_, index) => `    total += ${index}; // padding line ${index}`);
  const content = ['int target(int a)', '{', '    int total = a;', ...filler, '    return total;', '}'].join('\n');
  const evidence = implementationEvidence(content, 'target', COMMIT);
  assert.equal(evidence.length, 1);
  assert.match(evidence[0].detail, /…（节选）$/);
  const lastLine = evidence[0].detail.split('\n').pop()!.replace(/ …（节选）$/, '');
  // The final excerpted line must exist verbatim in the source, so no half statement is implied.
  assert.equal(content.includes(lastLine), true, `截断行不在源码中：${lastLine}`);
});

test('an unknown symbol yields no evidence instead of an empty entry', () => {
  assert.deepEqual(implementationEvidence('int other(void) { return 0; }', 'target', COMMIT), []);
});

test('a commented-out forwarding call does not pull unrelated code into evidence', () => {
  const content = [
    'int helper(int a) { return a + 1; }',
    'int target(int a)',
    '{',
    '    // return helper(a);',
    '    return a;',
    '}',
  ].join('\n');
  const evidence = implementationEvidence(content, 'target', COMMIT);
  assert.equal(evidence.length, 1);
});