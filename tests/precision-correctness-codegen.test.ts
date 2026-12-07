import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCorrectnessScript, scriptDigestNote } from '../src/application/precision-correctness-codegen.js';
import { buildCallSpec } from '../src/application/precision-call-spec.js';

const program = {
  language: 'python' as const,
  entry: 'def reference(params, inputs)',
  code: 'def reference(params, inputs):\n    return {"pMax": max(inputs["src"][0])}',
  digest: 'b67df5687c8dbef66d5cbb088266d383d4f198cb856260895cbb8d9a0ef3a41a',
};
const cases = [
  { name: '常规 128×128', kind: 'COMMON' as const, width: 128, height: 128, inputs_text: '', params_text: '{"w":128}' },
  { name: '边界 128×128', kind: 'BOUNDARY' as const, width: 128, height: 128, inputs_text: '', params_text: '{"w":128}' },
];
const symbols = { candidate: 'ippiMax_16u_C1R', candidate_aliases: ['_Z15ippiMax_16u_C1RPKti8IppiSizePt'],
  comparison: 'HMPPI_Max_16u_C1R' };

const call = buildCallSpec('IppStatus ippiMax_16u_C1R(const Ipp16u* pSrc, int srcStep, IppiSize roiSize, Ipp16u* pMax);', ['pMax', 'status']);
const script = buildCorrectnessScript({ program, cases, symbols, layout: 'PLANE_C1', element_bytes: 2, call });

test('the reviewed reference program is embedded unchanged', () => {
  assert.equal(script.includes('return {"pMax": max(inputs["src"][0])}'), true);
  assert.equal(script.includes(program.digest), true);
});

test('every planned case appears, so the script cannot silently run fewer cases', () => {
  for (const one of cases) assert.equal(script.includes(one.name), true, one.name);
});

test('both recorded spellings are present, because the libraries disagree on linkage', () => {
  assert.equal(script.includes('_Z15ippiMax_16u_C1RPKti8IppiSizePt'), true);
  assert.equal(script.includes('HMPPI_Max_16u_C1R'), true);
});

test('the script observes the library instead of computing its own expectation', () => {
  // Expected values come from the embedded program, never from the library under test.
  assert.match(script, /expected = reference\(params/);
  assert.match(script, /ctx\.capture_precision_call\(/);
});

test('the script drives the shared harness instead of assuming its API', () => {
  // ctx.library never existed; emit_correctness takes positionals; C++ exports need library[name].
  assert.equal(script.includes('ctx.load_library()'), true);
  assert.equal(/ctx\.library\b/.test(script), false);
  assert.match(script, /ctx\.emit_correctness\(produced == expected,/);
  assert.match(script, /return library\[candidate\]/);
  assert.match(script, /function\.argtypes = types/);
  assert.equal(script.includes('from corepilot_test import TestContext'), true);
});

test('the reference program is embedded once, at module level', () => {
  assert.equal(script.split('def reference(params, inputs):').length, 2);
});

test('the recorded call spec decides the argument list and is marked unreviewed', () => {
  assert.equal(script.includes('"state": "UNREVIEWED"'), true);
  assert.equal(script.includes('"roi_struct": "IppiSize"'), true);
  assert.equal(script.includes('"out_key": "pMax"'), true);
  assert.equal(script.includes('"name": "pSrc"'), true);
});

test('each case carries the id the evaluator inventory will use', () => {
  // One invocation must report exactly one case, so the id has to be stable and shared.
  assert.equal(script.includes('"case_id": "ippi-max-16u-c1r-128-common"'), true);
  assert.equal(script.includes("case['case_id'] == ctx.subject_id"), true);
  assert.match(script, /case id .*is not one of/);
});

test('generation refuses to guess a call spec', () => {
  assert.throws(() => buildCorrectnessScript({ program, cases, symbols, layout: 'PLANE_C1', element_bytes: 2,
    call: { state: 'UNREVIEWED', source: 'HEADER', declaration: '', function_name: '', roi_struct: '', params: [] } }),
  /缺少调用规格/);
});

test('the digest note names what the run is tied to', () => {
  assert.match(scriptDigestNote(program), /b67df5687c8dbef6/);
});