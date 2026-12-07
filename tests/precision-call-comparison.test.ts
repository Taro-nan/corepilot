import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { capturedParameterMismatches, comparePrecisionCalls } from '../src/evaluator/precision-call-comparison.js';

const capture = (name: string, values: number[]) => {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeFloatLE(value, index * 4));
  return { name, dtype: 'f32', byte_order: 'little', size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'), base64: bytes.toString('base64') };
};
const recorded = (api: string, inputs: number[], outputs: number[]) => ({ schema_version: 1, api,
  arguments: [{ ctype: 'c_int', value: '2' }, { buffer: 'input:x', offset: 0 }],
  input_buffers: [capture('input:x', inputs)], output_buffers: [capture('y', outputs)], return_value: null, comparison_rule: 'ABS_PLUS_REL_BASELINE' });
const apis = { candidate: 'candidate_api', baseline: 'baseline_api' };

test('captured calls compare actual outputs under the saved tolerance', () => {
  const a = recorded(apis.candidate, [1, 2], [1, 2.000001]), b = recorded(apis.baseline, [1, 2], [1, 2]);
  const match = comparePrecisionCalls(a, b, apis, { absolute: 1e-5, relative: 0 });
  assert.equal(match.status, 'MATCH'); assert.equal(match.identical_input, true); assert.equal(match.bitwise_equal, false);
  assert.ok(match.max_abs_error! > 0); assert.equal(match.mismatched_elements, 0);
  const different = comparePrecisionCalls(a, b, apis, { absolute: 0, relative: 0 });
  assert.equal(different.status, 'DIFFERENT'); assert.equal(different.mismatched_elements, 1);
  assert.equal(comparePrecisionCalls(recorded(apis.candidate, [1, 2], [1, 2]), b, apis, { absolute: 0, relative: 0 }).bitwise_equal, true);
  const noRule = comparePrecisionCalls({ ...a, comparison_rule: null }, { ...b, comparison_rule: null }, apis, { absolute: 1e-5, relative: 0 });
  assert.equal(noRule.status, 'UNVERIFIED'); assert.ok(noRule.max_abs_error! > 0);
  const equalWithoutRule = comparePrecisionCalls({ ...b, api: apis.candidate, comparison_rule: null }, { ...b, comparison_rule: null }, apis, { absolute: 1e-5, relative: 0 });
  assert.equal(equalWithoutRule.status, 'MATCH'); assert.equal(equalWithoutRule.bitwise_equal, true);
});

test('changed inputs, tampered bytes, missing capture and signed-zero ambiguity remain unverified', () => {
  const a = recorded(apis.candidate, [1, 2], [0, 2]), b = recorded(apis.baseline, [1, 2], [0, 2]);
  assert.equal(comparePrecisionCalls(a, recorded(apis.baseline, [1, 3], [0, 2]), apis, { absolute: 0, relative: 0 }).status, 'UNVERIFIED');
  assert.equal(comparePrecisionCalls({ ...a, output_buffers: [{ ...a.output_buffers[0], sha256: '0'.repeat(64) }] }, b, apis, { absolute: 0, relative: 0 }).status, 'UNVERIFIED');
  assert.equal(comparePrecisionCalls(null, b, apis, { absolute: 0, relative: 0 }).status, 'UNVERIFIED');
  assert.equal(comparePrecisionCalls(recorded(apis.candidate, [1, 2], [-0, 2]), b, apis, { absolute: 0, relative: 0 }).status, 'UNVERIFIED');
});

test('mixed finite differences and non-finite outputs never establish a comparison', () => {
  const tolerance = { absolute: 0.2, relative: 0 };
  const compare = (left: number[], right: number[]) => comparePrecisionCalls(
    recorded(apis.candidate, [1, 2], left), recorded(apis.baseline, [1, 2], right), apis, tolerance);
  for (const nonFinite of [NaN, Infinity, -Infinity]) {
    assert.equal(compare([nonFinite, 1.1], [nonFinite, 1]).status, 'UNVERIFIED');
    assert.equal(compare([1.1, nonFinite], [1, nonFinite]).status, 'UNVERIFIED');
    assert.equal(compare([nonFinite, 1], [nonFinite, 1]).status, 'UNVERIFIED');
    assert.equal(compare([nonFinite, 1.1], [0, 1]).status, 'UNVERIFIED');
    assert.equal(compare([0, 1.1], [nonFinite, 1]).status, 'UNVERIFIED');
  }
  assert.equal(compare([3, 1.1], [3, 1]).status, 'MATCH');
  assert.equal(compare([3, 1.5], [3, 1]).status, 'DIFFERENT');
});

test('mixed float and integer outputs keep the first ULP unavailability reason', () => {
  const integer = { ...capture('integer-output', [0]), dtype: 'i32' };
  const left = recorded(apis.candidate, [1, 2], [1, 2]);
  const right = recorded(apis.baseline, [1, 2], [1, 2]);
  left.output_buffers.push(integer); right.output_buffers.push(integer);
  assert.match((comparePrecisionCalls(left, right, apis, { absolute: 0, relative: 0 }).ulp as { reason: string }).reason, /非浮点类型/);
  left.output_buffers[0] = capture('y', [Infinity, 2]);
  right.output_buffers[0] = capture('y', [Infinity, 2]);
  assert.match((comparePrecisionCalls(left, right, apis, { absolute: 0, relative: 0 }).ulp as { reason: string }).reason, /无穷值/);
});

test('big-endian f64 captures reject shared non-finite elements alongside finite differences', () => {
  const capture64 = (values: number[]) => {
    const bytes = Buffer.alloc(values.length * 8);
    values.forEach((value, i) => bytes.writeDoubleBE(value, i * 8));
    return { name: 'y', dtype: 'f64', byte_order: 'big', size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'), base64: bytes.toString('base64') };
  };
  const compare = (left: number[], right: number[]) => comparePrecisionCalls(
    { ...recorded(apis.candidate, [1, 2], [0, 0]), output_buffers: [capture64(left)] },
    { ...recorded(apis.baseline, [1, 2], [0, 0]), output_buffers: [capture64(right)] },
    apis, { absolute: 0.2, relative: 0 });
  assert.equal(compare([NaN, 1.1], [NaN, 1]).status, 'UNVERIFIED');
  assert.equal(compare([Infinity, 1.1], [Infinity, 1]).status, 'UNVERIFIED');
  assert.equal(compare([3, 1.1], [3, 1]).status, 'MATCH');
});

test('ULP statistics count the observed six f32 distances exactly in either byte order', () => {
  for (const order of ['little', 'big'] as const) {
    const raw = (bits: number[]) => {
      const bytes = Buffer.alloc(bits.length * 4);
      bits.forEach((value, i) => order === 'little' ? bytes.writeUInt32LE(value, i * 4) : bytes.writeUInt32BE(value, i * 4));
      return { name: 'y', dtype: 'f32', byte_order: order, size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'), base64: bytes.toString('base64') };
    };
    const base = Array(6).fill(0x3f800000), delta = [0, 0, 4, 6, 2, 3];
    const left = { ...recorded(apis.candidate, [1, 2], [0, 0]), output_buffers: [raw(base.map((value, i) => value + delta[i]))] };
    const right = { ...recorded(apis.baseline, [1, 2], [0, 0]), output_buffers: [raw(base)] };
    const ulp = comparePrecisionCalls(left, right, apis, { absolute: 1, relative: 0 }).ulp;
    assert.deepEqual(ulp, { status: 'AVAILABLE', max_distance: '6', compared_elements: 6,
      buffers: [{ name: 'y', dtype: 'f32', max_distance: '6', compared_elements: 6 }] });
    delta.forEach((expected, i) => {
      const a = { ...left, output_buffers: [raw([base[i] + delta[i]])] }, b = { ...right, output_buffers: [raw([base[i]])] };
      assert.equal((comparePrecisionCalls(a, b, apis, { absolute: 1, relative: 0 }).ulp as { max_distance: string }).max_distance, String(expected));
    });
  }
});

test('ULP distance handles both signs, signed zero, subnormals, non-finite values and exact f64 integers', () => {
  const captureBits = (value: bigint, dtype: 'f32' | 'f64', order: 'little' | 'big') => {
    const width = dtype === 'f32' ? 4 : 8, bytes = Buffer.alloc(width);
    if (width === 4) order === 'little' ? bytes.writeUInt32LE(Number(value)) : bytes.writeUInt32BE(Number(value));
    else order === 'little' ? bytes.writeBigUInt64LE(value) : bytes.writeBigUInt64BE(value);
    return { name: 'y', dtype, byte_order: order, size: width, sha256: createHash('sha256').update(bytes).digest('hex'), base64: bytes.toString('base64') };
  };
  for (const dtype of ['f32', 'f64'] as const) for (const order of ['little', 'big'] as const) {
    const sign = 1n << BigInt(dtype === 'f32' ? 31 : 63);
    const compare = (a: bigint, b: bigint) => comparePrecisionCalls(
      { ...recorded(apis.candidate, [1, 2], [0, 0]), output_buffers: [captureBits(a, dtype, order)] },
      { ...recorded(apis.baseline, [1, 2], [0, 0]), output_buffers: [captureBits(b, dtype, order)] }, apis, { absolute: 0, relative: 0 }).ulp;
    const distance = (a: bigint, b: bigint) => (compare(a, b) as { max_distance: string }).max_distance;
    assert.equal(distance(0n, sign), '0');
    assert.equal(distance(sign | 1n, 0n), '1');
    assert.equal(distance(sign | 1n, 1n), '2');
    assert.equal(distance(sign | 3n, sign | 1n), '2');
    const infinity = dtype === 'f32' ? 0x7f800000n : 0x7ff0000000000000n;
    assert.equal(compare(infinity, infinity)?.status, 'UNAVAILABLE');
    assert.equal(compare(infinity | 1n, 0n)?.status, 'UNAVAILABLE');
    if (dtype === 'f64') {
      const maxFinite = 0x7fefffffffffffffn;
      assert.equal(distance(sign | maxFinite, maxFinite), (2n * maxFinite).toString());
    }
  }
  const integer = { ...recorded(apis.candidate, [1, 2], [0, 0]) };
  integer.output_buffers[0].dtype = 'u32';
  assert.equal(comparePrecisionCalls(integer, { ...integer, api: apis.baseline }, apis, { absolute: 0, relative: 0 }).ulp?.status, 'UNAVAILABLE');
  assert.equal(comparePrecisionCalls(null, null, apis, { absolute: 0, relative: 0 }).ulp, undefined);
});

test('integer outputs report element errors under the declared byte order and tolerance', () => {
  const integerCapture = (values: number[]) => {
    const bytes = Buffer.alloc(values.length * 2);
    values.forEach((value, i) => bytes.writeInt16BE(value, i * 2));
    return { name: 'y', dtype: 'i16', byte_order: 'big', size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'), base64: bytes.toString('base64') };
  };
  const left = { ...recorded(apis.candidate, [1, 2], [0, 0]), output_buffers: [integerCapture([-9, 11])] };
  const right = { ...recorded(apis.baseline, [1, 2], [0, 0]), output_buffers: [integerCapture([-10, 11])] };
  const compared = comparePrecisionCalls(left, right, apis, { absolute: 0, relative: 0 });
  assert.equal(compared.status, 'DIFFERENT');
  assert.equal(compared.mismatched_elements, 1);
  assert.equal(compared.max_abs_error, 1);
  assert.equal(compared.max_rel_error, 0.1);
  assert.equal(compared.decimal_places, null);
  assert.equal(comparePrecisionCalls(left, right, apis, { absolute: 1, relative: 0 }).status, 'MATCH');
});

test('large unequal integer outputs remain unverified when exact arithmetic is unavailable', () => {
  const integerCapture = (value: bigint) => {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(value);
    return { name: 'y', dtype: 'u64', byte_order: 'little', size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'), base64: bytes.toString('base64') };
  };
  const left = { ...recorded(apis.candidate, [1, 2], [0, 0]), output_buffers: [integerCapture(9007199254740993n)] };
  const right = { ...recorded(apis.baseline, [1, 2], [0, 0]), output_buffers: [integerCapture(9007199254740992n)] };
  const compared = comparePrecisionCalls(left, right, apis, { absolute: 0, relative: 0 });
  assert.equal(compared.status, 'UNVERIFIED');
  assert.match(compared.reason, /整数超出精确计算范围/);
  assert.equal(comparePrecisionCalls({ ...left, api: apis.baseline }, left, { candidate: apis.baseline, baseline: apis.candidate }, { absolute: 0, relative: 0 }).bitwise_equal, true);
});

test('captured 64-bit integer differences within the exact range are compared numerically', () => {
  const capture64 = (value: bigint) => {
    const bytes = Buffer.alloc(8);
    bytes.writeBigInt64BE(value);
    return { name: 'y', dtype: 'i64', byte_order: 'big', size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'), base64: bytes.toString('base64') };
  };
  const left = { ...recorded(apis.candidate, [1, 2], [0, 0]), output_buffers: [capture64(-4095n)] };
  const right = { ...recorded(apis.baseline, [1, 2], [0, 0]), output_buffers: [capture64(-4096n)] };
  const compared = comparePrecisionCalls(left, right, apis, { absolute: 0, relative: 0 });
  assert.equal(compared.status, 'DIFFERENT');
  assert.equal(compared.max_abs_error, 1);
  assert.equal(compared.max_rel_error, 1 / 4096);
  assert.equal(compared.mismatched_elements, 1);
});

test('named complex scalar inputs are checked against the saved plan after dtype conversion', () => {
  const a = recorded(apis.candidate, [1, 2], [1, 2]), b = recorded(apis.baseline, [1, 2], [1, 2]);
  a.input_buffers.push(capture('input:coefficient', [2, -0.5])); b.input_buffers.push(capture('input:coefficient', [2, -0.5]));
  const parameters = { coefficient_r: 0, coefficient_i: 0 };
  assert.deepEqual(capturedParameterMismatches(a, parameters), [
    { parameter: 'coefficient_r', expected: 0, actual: 2 }, { parameter: 'coefficient_i', expected: 0, actual: -0.5 },
  ]);
  const result = comparePrecisionCalls(a, b, apis, { absolute: 0, relative: 0 }, parameters);
  assert.equal(result.status, 'UNVERIFIED'); assert.match(result.reason, /实际输入与测试方案不一致/);
  assert.deepEqual(capturedParameterMismatches(a, { coefficient_r: 2, coefficient_i: -0.5 }), []);
});

test('parameter checking avoids reading captured images when the plan has no complex scalar', () => {
  const call = recorded(apis.candidate, [1, 2], [1, 2]);
  const files = new Map<string, Buffer>();
  for (const buffer of [...call.input_buffers, ...call.output_buffers]) {
    files.set(buffer.sha256, Buffer.from(buffer.base64, 'base64'));
    Object.assign(buffer, { file_sha256: buffer.sha256 });
    Reflect.deleteProperty(buffer, 'base64');
  }
  let reads = 0;
  const read = (digest: string) => { reads++; return files.get(digest) ?? null; };
  assert.deepEqual(capturedParameterMismatches(call, { width: 2048, height: 2048 }, read), []);
  assert.equal(reads, 0);
});

test('file-backed capture compares complete bytes and rejects missing or changed files', () => {
  const left = recorded(apis.candidate, [1, 2], [1, 2.000001]), right = recorded(apis.baseline, [1, 2], [1, 2]);
  const files = new Map<string, Buffer>();
  for (const call of [left, right]) for (const buffer of [...call.input_buffers, ...call.output_buffers]) {
    files.set(buffer.sha256, Buffer.from(buffer.base64, 'base64'));
    Object.assign(buffer, { file_sha256: buffer.sha256 });
    Reflect.deleteProperty(buffer, 'base64');
  }
  const read = (digest: string) => files.get(digest) ?? null;
  const compared = comparePrecisionCalls(left, right, apis, { absolute: 1e-5, relative: 0 }, {}, read);
  assert.equal(compared.status, 'MATCH'); assert.equal(compared.identical_input, true); assert.equal(compared.bitwise_equal, false);
  assert.equal(comparePrecisionCalls(left, right, apis, { absolute: 1e-5, relative: 0 }).status, 'UNVERIFIED');
  files.set(left.output_buffers[0].sha256, Buffer.alloc(left.output_buffers[0].size));
  assert.equal(comparePrecisionCalls(left, right, apis, { absolute: 1e-5, relative: 0 }, {}, read).status, 'UNVERIFIED');
});

test('explicit strided output regions exclude padding and compare mapped status semantics independently', () => {
  const status = (code: number) => {
    const bytes = Buffer.alloc(4); bytes.writeInt32LE(code);
    return { name: '$return', dtype: 'i32', byte_order: 'little', size: 4,
      sha256: createHash('sha256').update(bytes).digest('hex'), base64: bytes.toString('base64') };
  };
  const region = { offset_bytes: 4, row_bytes: 8, row_stride_bytes: 16, rows: 2 };
  const a = recorded(apis.candidate, [1, 2], [NaN, 1.234541, 2, 99, NaN, 3, 4, 99]);
  const b = recorded(apis.baseline, [1, 2], [Infinity, 1.234549, 2, 88, Infinity, 3, 4, 88]);
  const left = { ...a, return_kind: 'status', return_status_codes: { '5': 'SUCCESS' },
    output_buffers: [{ ...a.output_buffers[0], comparison_region: region }, status(5)] };
  const right = { ...b, return_kind: 'status', return_status_codes: { '0': 'SUCCESS' },
    output_buffers: [{ ...b.output_buffers[0], comparison_region: region }, status(0)] };
  const compare = (x: unknown, y: unknown) => comparePrecisionCalls(x, y, apis, { absolute: 0.001, relative: 0 });
  const result = compare(left, right);
  assert.equal(result.status, 'MATCH');
  assert.equal(result.decimal_places, 4);
  assert.equal(result.mismatched_elements, 0);
  assert.equal(result.evidence?.finite_float_pairs, 4);
  assert.equal(result.evidence?.nonfinite_float_pairs, 0);
  assert.deepEqual(result.evidence?.extent.buffers[0].region, region);
  assert.equal(result.evidence?.extent.buffers[0].compared_elements, 4);
  assert.equal(result.evidence?.return_comparison?.status, 'MATCH');
  assert.equal(result.evidence?.return_comparison?.candidate_meaning, 'SUCCESS');
  assert.match(result.reason, /每行 8 字节、步长 16 字节、2 行/);
  assert.match(result.reason, /有限浮点数对 4/);
  assert.equal(result.ulp?.status, 'AVAILABLE');
  assert.equal((result.ulp as { compared_elements: number }).compared_elements, 4);
  const different = compare(left, { ...right, return_status_codes: { '0': 'FAILURE' } });
  assert.equal(different.status, 'DIFFERENT');
  assert.equal(different.mismatched_elements, 0);
  assert.equal(different.evidence?.return_comparison?.status, 'DIFFERENT');
  assert.equal(different.max_abs_error, result.max_abs_error);
  const unknown = compare(left, { ...right, return_status_codes: undefined });
  assert.equal(unknown.status, 'UNVERIFIED');
  assert.equal(unknown.decimal_places, result.decimal_places);
  assert.equal(unknown.evidence?.return_comparison?.status, 'UNVERIFIED');
  const numericDifference = compare(left, { ...right, return_status_codes: undefined,
    output_buffers: [{ ...capture('y', [Infinity, 9, 2, 88, Infinity, 3, 4, 88]), comparison_region: region }, status(0)] });
  assert.equal(numericDifference.status, 'DIFFERENT');
  assert.equal(numericDifference.evidence?.return_comparison?.status, 'UNVERIFIED');
  assert.equal(numericDifference.mismatched_elements, 1);
  const shortBytes = Buffer.alloc(2); shortBytes.writeUInt16LE(0);
  const shortStatus = { name: '$return', dtype: 'u16', byte_order: 'little', size: 2,
    sha256: createHash('sha256').update(shortBytes).digest('hex'), base64: shortBytes.toString('base64') };
  const differentAbi = compare(left, { ...right, output_buffers: [right.output_buffers[0], shortStatus] });
  assert.equal(differentAbi.status, 'MATCH'); assert.equal(differentAbi.decimal_places, result.decimal_places);
  const missingKind = compare(left, { ...right, return_kind: undefined, return_status_codes: undefined });
  assert.equal(missingKind.status, 'UNVERIFIED'); assert.equal(missingKind.decimal_places, result.decimal_places);
  assert.equal(compare(left, { ...right, output_buffers: [{ ...b.output_buffers[0], comparison_region: { ...region, row_bytes: 12 } }, status(0)] }).status, 'UNVERIFIED');
  const invalid = { ...left, output_buffers: [{ ...a.output_buffers[0], comparison_region: { ...region, offset_bytes: 2 } }, status(5)] };
  assert.equal(compare(invalid, right).status, 'UNVERIFIED');
  const reverseRegion = { offset_bytes: 20, row_bytes: 8, row_stride_bytes: -16, rows: 2 };
  const reverse = compare({ ...left, output_buffers: [{ ...a.output_buffers[0], comparison_region: reverseRegion }, status(5)] },
    { ...right, output_buffers: [{ ...b.output_buffers[0], comparison_region: reverseRegion }, status(0)] });
  assert.equal(reverse.status, 'MATCH'); assert.equal(reverse.decimal_places, 4);
});

test('finite decimal agreement remains available beside non-finite and signed-zero observations', () => {
  const a = recorded(apis.candidate, [1, 2], [1.234541, NaN, Infinity, -0]);
  const b = recorded(apis.baseline, [1, 2], [1.234549, NaN, Infinity, 0]);
  const result = comparePrecisionCalls(a, b, apis, { absolute: 1, relative: 0 });
  assert.equal(result.status, 'UNVERIFIED'); assert.equal(result.bitwise_equal, false);
  assert.equal(result.decimal_places, 4); assert.ok(result.max_abs_error! > 0);
  assert.equal(result.evidence?.finite_float_pairs, 2); assert.equal(result.evidence?.nonfinite_float_pairs, 2);
  assert.equal(result.evidence?.special_values.candidate.nan, 1);
  assert.equal(result.evidence?.special_values.baseline.positive_infinity, 1);
  assert.equal(result.evidence?.special_values.candidate.negative_zero, 1);
  assert.equal(result.evidence?.special_values.baseline.positive_zero, 1);
  assert.equal(result.ulp?.status, 'UNAVAILABLE');
  const onlySpecial = comparePrecisionCalls(recorded(apis.candidate, [], [NaN]), recorded(apis.baseline, [], [NaN]), apis, { absolute: 0, relative: 0 });
  assert.equal(onlySpecial.max_abs_error, null); assert.equal(onlySpecial.decimal_places, null);
  const equal = comparePrecisionCalls(recorded(apis.candidate, [], [2.5]), recorded(apis.baseline, [], [2.5]), apis, { absolute: 0, relative: 0 });
  assert.equal(equal.decimal_places, 15); assert.equal(equal.bitwise_equal, true);
});

test('unknown or absent return evidence cannot establish status agreement', () => {
  const a = recorded(apis.candidate, [], [1]), b = recorded(apis.baseline, [], [1]);
  const rawReturn = { ...capture('$return', [0]), dtype: 'i32' };
  const left = { ...a, output_buffers: [a.output_buffers[0], rawReturn] };
  const right = { ...b, output_buffers: [b.output_buffers[0], rawReturn] };
  const compare = (x: unknown, y: unknown) => comparePrecisionCalls(x, y, apis, { absolute: 0, relative: 0 });
  assert.equal(compare(left, right).status, 'UNVERIFIED');
  assert.equal(compare({ ...left, return_kind: 'status' }, { ...right, return_kind: 'status' }).status, 'UNVERIFIED');
  const empty = (api: string) => ({ ...recorded(api, [], []), output_buffers: [capture('empty', [])] });
  assert.equal(compare(empty(apis.candidate), empty(apis.baseline)).status, 'UNVERIFIED');
  const emptyReturn = (api: string) => ({ ...recorded(api, [], []), output_buffers: [{ ...capture('$return', []), dtype: 'i32' }], return_kind: 'status' });
  assert.equal(compare(emptyReturn(apis.candidate), emptyReturn(apis.baseline)).status, 'UNVERIFIED');
  const statusOnly = (api: string) => ({ ...recorded(api, [], []), output_buffers: [rawReturn], return_kind: 'status', return_status_codes: { '0': 'SUCCESS' } });
  const statusResult = compare(statusOnly(apis.candidate), statusOnly(apis.baseline));
  assert.equal(statusResult.status, 'MATCH'); assert.equal(statusResult.bitwise_equal, undefined);
  assert.equal(statusResult.max_abs_error, null); assert.match(statusResult.reason, /状态语义一致/);
});
