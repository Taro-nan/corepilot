import assert from 'node:assert/strict';
import test from 'node:test';
import { compareSigned8ToFloat64, decimalPlacesForAbsoluteError } from '../src/application/precision-convert.js';

function doubles(values: number[]): Uint8Array {
  const bytes = new Uint8Array(values.length * 8), view = new DataView(bytes.buffer);
  values.forEach((value, i) => view.setFloat64(i * 8, value, true)); return bytes;
}
test('signed int8 reference covers all values and excludes row padding', () => {
  const input = Uint8Array.from([...Array.from({ length: 128 }, (_, i) => i), 99, ...Array.from({ length: 128 }, (_, i) => i + 128), 99]);
  const expected = Array.from({ length: 256 }, (_, i) => i < 128 ? i : i - 256);
  const result = compareSigned8ToFloat64(input, doubles(expected), 128, 2, 129);
  assert.equal(result.elements, 256); assert.equal(result.valid_samples, 256); assert.equal(result.mismatches, 0); assert.equal(result.point_differences.length, 0); assert.equal(result.max_ulp_error, '0');
  assert.equal(result.max_absolute_error, 0); assert.equal(result.max_relative_error, 0);
  assert.equal(result.minimum_decimal_places, null); assert.equal(result.decimal_exact, true);
});
test('decimal places use an inclusive half-unit boundary and remain conservative around it', () => {
  assert.equal(decimalPlacesForAbsoluteError(0), null);
  assert.equal(decimalPlacesForAbsoluteError(0.5), 0);
  assert.equal(decimalPlacesForAbsoluteError(0.5 + Number.EPSILON), 0);
  assert.equal(decimalPlacesForAbsoluteError(0.05), 1);
  assert.equal(decimalPlacesForAbsoluteError(0.05000000000000001), 0);
  assert.equal(decimalPlacesForAbsoluteError(0.005), 2);
  assert.equal(decimalPlacesForAbsoluteError(Number.MIN_VALUE), 323);
  assert.equal(decimalPlacesForAbsoluteError(-0), null);
  assert.throws(() => decimalPlacesForAbsoluteError(Number.NaN), /finite/);
  assert.throws(() => decimalPlacesForAbsoluteError(Number.POSITIVE_INFINITY), /finite/);
  assert.throws(() => decimalPlacesForAbsoluteError(-1), /non-negative/);
});
test('point differences are bounded while aggregate mismatch facts remain complete', () => {
  const width = 4096, height = 2, count = width * height;
  const result = compareSigned8ToFloat64(new Uint8Array(count), doubles(new Array(count).fill(1)), width, height, width);
  assert.equal(result.mismatches, count);
  assert.equal(result.point_differences.length, 4096);
  assert.equal(result.point_differences_truncated, true);
  assert.equal(result.point_differences.at(-1)?.index, 4095);
});
test('mismatches, signed zero and undefined relative error are preserved', () => {
  const result = compareSigned8ToFloat64(Uint8Array.from([0, 1, 255]), doubles([0.5, 2, -0]), 3, 1, 3);
  assert.equal(result.mismatches, 3); assert.equal(result.point_differences.length, 3); assert.deepEqual(result.point_differences.map(item => item.index), [0, 1, 2]);
  assert.equal(result.point_differences[0].relative_error, null); assert.equal(result.point_differences[1].relative_error, 1); assert.equal(result.max_absolute_error, 1); assert.equal(result.max_relative_error, null);
  assert.equal(result.zero_reference_mismatches, 1); assert.notEqual(result.max_ulp_error, '0');
  assert.equal(result.minimum_decimal_places, 0); assert.equal(result.decimal_exact, false);
  const signedZero = compareSigned8ToFloat64(Uint8Array.from([0]), doubles([-0]), 1, 1, 1);
  assert.equal(signedZero.mismatches, 1); assert.equal(signedZero.max_absolute_error, 0); assert.equal(signedZero.max_ulp_error, '1');
  assert.equal(signedZero.max_relative_error, null, 'relative error has no defined denominator when all references are zero');
  const onlyZero = compareSigned8ToFloat64(Uint8Array.from([0]), doubles([0]), 1, 1, 1);
  assert.equal(onlyZero.max_relative_error, null);
  assert.equal(onlyZero.minimum_decimal_places, null); assert.equal(onlyZero.decimal_exact, true);
});
test('incomplete, mis-sized and nonfinite output never becomes an accuracy result', () => {
  assert.throws(() => compareSigned8ToFloat64(Uint8Array.from([0]), doubles([]), 1, 1, 1), /长度/);
  assert.throws(() => compareSigned8ToFloat64(Uint8Array.from([0]), doubles([NaN]), 1, 1, 1), /非有限/);
  assert.throws(() => compareSigned8ToFloat64(Uint8Array.from([0]), doubles([0]), 1, 1, 0), /布局/);
});
