import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCallSpec, declarationFor } from '../src/application/precision-call-spec.js';

const maxDecl = 'HmppResult HMPPI_Max_16u_C1R(const uint16_t *src, int32_t srcStep, HmppiSize roiSize, uint16_t *max);';
const minDecl = 'IppStatus ippiMin_8u_C3R(const Ipp8u* pSrc, int srcStep, IppiSize roiSize, Ipp8u min[3]);';
const mirrorDecl = 'IppStatus ippiMirror_16s_C1R(const Ipp16s* pSrc, int srcStep, Ipp16s* pDst,int dstStep, IppiSize roiSize, IppiAxis flip);';

test('a scalar output pointer is bound to the reference key it carries', () => {
  const spec = buildCallSpec(maxDecl, ['pMax', 'status']);
  assert.deepEqual(spec.params.map(param => param.role), ['src', 'src_step', 'roi', 'out']);
  assert.equal(spec.params[0].ctype, 'uint16');
  assert.equal(spec.params[3].out_key, 'pMax');
  assert.equal(spec.params[3].out_elements, 1);
  assert.equal(spec.roi_struct, 'HmppiSize');
  assert.equal(spec.state, 'UNREVIEWED');
});

test('an output array keeps its declared element count', () => {
  const spec = buildCallSpec(minDecl, ['min', 'status']);
  const out = spec.params.find(param => param.role === 'out');
  assert.equal(out?.out_key, 'min');
  assert.equal(out?.out_elements, 3);
  assert.equal(spec.params[0].ctype, 'uint8');
});

test('a source and destination pair is separated from the axis argument', () => {
  const spec = buildCallSpec(mirrorDecl, ['dst', 'status']);
  assert.deepEqual(spec.params.map(param => param.role), ['src', 'src_step', 'dst', 'dst_step', 'roi', 'axis']);
  assert.equal(spec.params[2].out_key, 'dst');
  assert.equal(spec.params[5].ctype, 'int32');
  assert.equal(spec.params[0].ctype, 'int16');
});

test('a parameter shape that cannot be driven safely is refused, not guessed', () => {
  assert.throws(() => buildCallSpec('void f(const uint8_t *src, int srcStep, IppiSize roiSize, float alpha);', ['dst']),
    /暂不支持的参数形态/);
  assert.throws(() => buildCallSpec('void f(const uint8_t *src, int srcStep, IppiSize roiSize, uint8_t *out);', ['dst']),
    /没有对应的输出键/);
});

test('the recorded header evidence is what the spec is read from', () => {
  const mapping = { evidence: [
    { source: 'HEADER', path: 'hmppi.h', detail: maxDecl },
    { source: 'HEADER', path: 'armi.h', detail: 'HmppResult HMPPI_Max_16u_C1R(not a declaration)' },
  ] } as never;
  assert.equal(declarationFor(mapping, 'HMPPI_Max_16u_C1R'), maxDecl);
  assert.equal(declarationFor(mapping, 'ippiMax_16u_C1R'), undefined);
});