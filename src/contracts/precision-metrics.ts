/** Decimal comparisons are bounded observations of recorded finite values. */
export const PRECISION_DECIMAL_LIMIT = 15;

/** Compare rounded decimal values, treating positive and negative rounded zero alike. */
export function roundedPrecisionDecimal(value: number, digits: number): string {
  const result = value.toFixed(digits);
  return /^-0(?:\.0+)?$/.test(result) ? result.slice(1) : result;
}
