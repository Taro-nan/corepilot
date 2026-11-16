const MAX_DECIMAL_PLACES = 323;
const MAX_POINT_DIFFERENCES = 4096;

export interface PrecisionPointDifference {
  index: number;
  x: number;
  y: number;
  reference_value: number;
  actual_value: number;
  absolute_error: number;
  relative_error: number | null;
  ulp_error: string;
}

/**
 * Return the largest non-negative decimal precision whose half-unit contains
 * the observed absolute error. The half-unit boundary is inclusive: this is
 * a numeric bound, not a claim that an arbitrary formatter uses the same
 * tie-breaking rule. A zero error is represented by null because every
 * decimal precision is exact in that case.
 */
export function decimalPlacesForAbsoluteError(absoluteError: number): number | null {
  if (!Number.isFinite(absoluteError) || absoluteError < 0) {
    throw new Error('absolute error must be a finite non-negative number');
  }
  if (absoluteError === 0) return null;

  // The logarithm is a useful starting point, while the direct half-unit
  // checks below make values immediately on either side of a decimal power
  // deterministic despite binary floating-point representation.
  const logarithm = -Math.log10(2 * absoluteError);
  let places = Math.max(0, Math.min(MAX_DECIMAL_PLACES, Math.floor(logarithm)));
  const halfUnit = (digits: number) => 0.5 * 10 ** -digits;
  while (places > 0 && absoluteError > halfUnit(places)) places--;
  while (places < MAX_DECIMAL_PLACES && absoluteError <= halfUnit(places + 1)) places++;
  return places;
}

/** Independent reference for signed int8 to IEEE-754 binary64 conversion. */
export function compareSigned8ToFloat64(input: Uint8Array, output: Uint8Array, width: number, height: number, sourceStep: number) {
  if (![width, height, sourceStep].every(Number.isSafeInteger) || width < 1 || height < 1 || sourceStep < width ||
      width > 4096 || height > 4096 || sourceStep > 1_000_000 || input.length !== sourceStep * height || output.length !== width * height * 8) {
    throw new Error('精度测试输入或输出长度与固定布局不一致');
  }
  const view = new DataView(output.buffer, output.byteOffset, output.byteLength);
  const reference = new DataView(new ArrayBuffer(8));
  const sign = 1n << 63n, mask = (1n << 64n) - 1n;
  const ordered = (bits: bigint) => bits & sign ? (~bits & mask) : (bits | sign);
  let maxAbsolute = 0, maxRelative = 0, maxUlp = 0n, mismatches = 0, zeroReferenceMismatches = 0, nonzeroReferences = 0;
  const pointDifferences: PrecisionPointDifference[] = [];
  let minimumDecimalPlaces: number | null = null, decimalExact = true;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const byte = input[y * sourceStep + x], expected = byte < 128 ? byte : byte - 256;
    const offset = (y * width + x) * 8, actual = view.getFloat64(offset, true);
    if (!Number.isFinite(actual)) throw new Error('库输出包含非有限值或未写入值，不能计算有效精度结果');
    reference.setFloat64(0, expected, true);
    const actualBits = view.getBigUint64(offset, true), expectedBits = reference.getBigUint64(0, true);
    if (actualBits !== expectedBits) mismatches++;
    const error = Math.abs(actual - expected);
    maxAbsolute = Math.max(maxAbsolute, error);
    if (error !== 0) {
      decimalExact = false;
      const places = decimalPlacesForAbsoluteError(error)!;
      minimumDecimalPlaces = minimumDecimalPlaces === null ? places : Math.min(minimumDecimalPlaces, places);
    }
    if (expected === 0) { if (actual !== 0) zeroReferenceMismatches++; }
    else { nonzeroReferences++; maxRelative = Math.max(maxRelative, error / Math.abs(expected)); }
    const a = ordered(actualBits), b = ordered(expectedBits), distance = a > b ? a - b : b - a;
    if (distance > maxUlp) maxUlp = distance;
    if (actualBits !== expectedBits && pointDifferences.length < MAX_POINT_DIFFERENCES) pointDifferences.push({ index: y * width + x, x, y,
      reference_value: expected, actual_value: actual, absolute_error: error,
      relative_error: expected === 0 ? null : error / Math.abs(expected), ulp_error: distance.toString() });
  }
  return { elements: width * height, valid_samples: width * height, mismatches, max_absolute_error: maxAbsolute,
    max_relative_error: zeroReferenceMismatches || nonzeroReferences === 0 ? null : maxRelative, zero_reference_mismatches: zeroReferenceMismatches,
    max_ulp_error: maxUlp.toString(), point_differences: pointDifferences, point_differences_truncated: mismatches > MAX_POINT_DIFFERENCES,
    minimum_decimal_places: minimumDecimalPlaces,
    decimal_exact: decimalExact, reference: 'signed int8 exact value converted to binary64' as const };
}
