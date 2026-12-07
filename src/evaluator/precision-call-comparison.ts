import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { PrecisionComparisonEvidence, PrecisionOutputRegion, PrecisionSpecialValues, PrecisionUlp } from '../contracts/testing.js';
import { PRECISION_DECIMAL_LIMIT, roundedPrecisionDecimal } from '../contracts/precision-metrics.js';

type Capture = { name: string; dtype: string; byte_order: 'little' | 'big'; size: number; sha256: string; bytes: Buffer; region?: PrecisionOutputRegion };
type Observation = { api: string; arguments: unknown[]; input_buffers: Capture[]; output_buffers: Capture[]; return_value: string | null;
  return_kind?: 'status' | 'value'; return_status_codes?: Record<string, string>; comparison_rule?: string | null };
export type PrecisionCaptureReader = (sha256: string, size: number) => Buffer | null;
export type PrecisionCallComparison = { status: 'MATCH' | 'DIFFERENT' | 'UNVERIFIED'; reason: string;
  identical_input?: boolean; bitwise_equal?: boolean; max_abs_error?: number | null; max_rel_error?: number | null; mismatched_elements?: number; decimal_places?: number | null; ulp?: PrecisionUlp;
  evidence?: PrecisionComparisonEvidence };
export type CapturedParameterMismatch = { parameter: string; expected: number; actual: number | string };

const widths: Record<string, number> = { f32: 4, f64: 8, i8: 1, u8: 1, i16: 2, u16: 2, i32: 4, u32: 4, i64: 8, u64: 8 };

/** Iterate only the explicitly captured comparison extent, never infer a region from a case name. */
function* ranges(capture: Capture): Generator<[number, number]> {
  if (!capture.region) { yield [0, capture.size]; return; }
  const { offset_bytes, row_bytes, row_stride_bytes, rows } = capture.region;
  for (let row = 0; row < rows; row++) {
    const start = offset_bytes + row * row_stride_bytes;
    yield [start, start + row_bytes];
  }
}

function regionFrom(value: unknown, size: number, dtype: string): PrecisionOutputRegion | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  const { offset_bytes, row_bytes, row_stride_bytes, rows } = item;
  if (![offset_bytes, row_bytes, row_stride_bytes, rows].every(Number.isSafeInteger)) return null;
  const offset = Number(offset_bytes), length = Number(row_bytes), stride = Number(row_stride_bytes), count = Number(rows), width = widths[dtype];
  if (!width || offset < 0 || length <= 0 || count <= 0 || offset % width || length % width || stride % width ||
      (count > 1 && Math.abs(stride) < length)) return null;
  const last = offset + (count - 1) * stride;
  if (!Number.isSafeInteger(last) || Math.min(offset, last) < 0 || Math.max(offset, last) + length > size) return null;
  return { offset_bytes: offset, row_bytes: length, row_stride_bytes: stride, rows: count };
}

function observation(value: unknown, readCapture?: PrecisionCaptureReader): Observation | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (item.schema_version !== 1 || typeof item.api !== 'string' || !Array.isArray(item.arguments) ||
      !Array.isArray(item.input_buffers) || !Array.isArray(item.output_buffers) || !item.output_buffers.length ||
      !(typeof item.return_value === 'string' || item.return_value === null) ||
      !(item.return_kind === undefined || item.return_kind === null || item.return_kind === 'status' || item.return_kind === 'value') ||
      !(item.comparison_rule === undefined || item.comparison_rule === null || item.comparison_rule === 'ABS_PLUS_REL_BASELINE')) return null;
  if (item.return_status_codes !== undefined && item.return_status_codes !== null) {
    if (item.return_kind !== 'status' || typeof item.return_status_codes !== 'object' || Array.isArray(item.return_status_codes)) return null;
    const entries = Object.entries(item.return_status_codes);
    if (entries.length > 256 || entries.some(([code, meaning]) => code.length > 21 || !/^(0|-?[1-9]\d*)$/.test(code) ||
      typeof meaning !== 'string' || !meaning.trim() || meaning !== meaning.trim() || meaning.length > 128)) return null;
  }
  const decode = (buffers: unknown[]): Capture[] | null => {
    const names = new Set<string>();
    const decoded: Capture[] = [];
    for (const value of buffers) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      const b = value as Record<string, unknown>;
      if (typeof b.name !== 'string' || !b.name || names.has(b.name) || typeof b.dtype !== 'string' ||
          !['little', 'big'].includes(String(b.byte_order)) || !Number.isSafeInteger(b.size) || Number(b.size) < 0 ||
          typeof b.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(b.sha256)) return null;
      names.add(b.name);
      let bytes: Buffer | null = null;
      if (typeof b.base64 === 'string' && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(b.base64)) bytes = Buffer.from(b.base64, 'base64');
      else if (b.file_sha256 === b.sha256 && readCapture) bytes = readCapture(b.sha256.toLowerCase(), Number(b.size));
      if (!bytes || bytes.length !== b.size || createHash('sha256').update(bytes).digest('hex') !== b.sha256.toLowerCase()) return null;
      const region = b.comparison_region === undefined ? undefined : regionFrom(b.comparison_region, Number(b.size), b.dtype);
      if (region === null) return null;
      decoded.push({ name: b.name, dtype: b.dtype, byte_order: b.byte_order as 'little' | 'big', size: Number(b.size), sha256: b.sha256.toLowerCase(), bytes, ...(region ? { region } : {}) });
    }
    return decoded;
  };
  const inputs = decode(item.input_buffers), outputs = decode(item.output_buffers);
  if (!inputs || !outputs) return null;
  return { api: item.api, arguments: item.arguments, input_buffers: inputs, output_buffers: outputs,
    return_value: item.return_value as string | null, return_kind: item.return_kind as Observation['return_kind'],
    return_status_codes: item.return_status_codes as Observation['return_status_codes'], comparison_rule: item.comparison_rule as string | null | undefined };
}

/** Check explicitly named complex scalar buffers against saved real/imaginary parameters. */
export function capturedParameterMismatches(value: unknown, parameters: Record<string, string | number | boolean>, readCapture?: PrecisionCaptureReader): CapturedParameterMismatch[] {
  // Image and tensor cases commonly have no named complex scalar parameters.
  // Decoding their complete captured buffers cannot produce a mismatch here.
  const hasComplexPair = Object.keys(parameters).some(key =>
    [['_r', '_i'], ['_real', '_imag'], ['_re', '_im']].some(([real, imaginary]) => key.endsWith(real) &&
      typeof parameters[key] === 'number' && typeof parameters[key.slice(0, -real.length) + imaginary] === 'number'));
  if (!hasComplexPair) return [];
  const call = observation(value, readCapture);
  if (!call) return [];
  return parameterMismatches(call, parameters);
}

function parameterMismatches(call: Observation, parameters: Record<string, string | number | boolean>): CapturedParameterMismatch[] {
  const mismatches: CapturedParameterMismatch[] = [];
  for (const buffer of call.input_buffers) {
    if (!buffer.name.startsWith('input:') || !['f32', 'f64'].includes(buffer.dtype)) continue;
    const name = buffer.name.slice('input:'.length), width = buffer.dtype === 'f32' ? 4 : 8;
    if (buffer.size !== 2 * width) continue;
    const pair = [['_r', '_i'], ['_real', '_imag'], ['_re', '_im']].find(([real, imaginary]) =>
      typeof parameters[name + real] === 'number' && typeof parameters[name + imaginary] === 'number');
    if (!pair) continue;
    const bytes = buffer.bytes;
    pair.forEach((suffix, index) => {
      const expected = parameters[name + suffix] as number;
      const rounded = buffer.dtype === 'f32' ? Math.fround(expected) : expected;
      const actual = buffer.dtype === 'f32' ? (buffer.byte_order === 'little' ? bytes.readFloatLE(index * width) : bytes.readFloatBE(index * width))
        : (buffer.byte_order === 'little' ? bytes.readDoubleLE(index * width) : bytes.readDoubleBE(index * width));
      if (Number.isFinite(rounded) && (!Number.isFinite(actual) || rounded !== actual)) mismatches.push({ parameter: name + suffix, expected: rounded, actual: Number.isFinite(actual) ? actual : String(actual) });
    });
  }
  return mismatches;
}

function readNumber(capture: Capture, offset: number): number | null {
  const { bytes, dtype, byte_order: order } = capture, width = widths[dtype], little = order === 'little';
  if (dtype === 'f32') return little ? bytes.readFloatLE(offset) : bytes.readFloatBE(offset);
  if (dtype === 'f64') return little ? bytes.readDoubleLE(offset) : bytes.readDoubleBE(offset);
  if (dtype === 'i64' || dtype === 'u64') {
    const value = dtype === 'i64' ? (little ? bytes.readBigInt64LE(offset) : bytes.readBigInt64BE(offset))
      : (little ? bytes.readBigUInt64LE(offset) : bytes.readBigUInt64BE(offset));
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
  }
  if (!width) return null;
  return dtype.startsWith('i') ? (little ? bytes.readIntLE(offset, width) : bytes.readIntBE(offset, width))
    : (little ? bytes.readUIntLE(offset, width) : bytes.readUIntBE(offset, width));
}

function returnText(capture: Capture): string | undefined {
  const width = widths[capture.dtype];
  if (!width || capture.size !== width) return undefined;
  if (capture.dtype === 'i64' || capture.dtype === 'u64') {
    const little = capture.byte_order === 'little';
    return String(capture.dtype === 'i64' ? (little ? capture.bytes.readBigInt64LE() : capture.bytes.readBigInt64BE())
      : (little ? capture.bytes.readBigUInt64LE() : capture.bytes.readBigUInt64BE()));
  }
  const value = readNumber(capture, 0);
  return value === null ? undefined : Object.is(value, -0) ? '-0' : String(value);
}

function countSpecial(counts: PrecisionSpecialValues, value: number) {
  if (Number.isNaN(value)) counts.nan++;
  else if (value === Infinity) counts.positive_infinity++;
  else if (value === -Infinity) counts.negative_infinity++;
  else if (value === 0) counts[Object.is(value, -0) ? 'negative_zero' : 'positive_zero']++;
}

/** Compare captured call data, keeping absent, malformed or incomparable evidence unverified. */
export function comparePrecisionCalls(candidate: unknown, baseline: unknown, expectedApis: { candidate: string; baseline: string },
  tolerance: { absolute: number; relative: number }, parameters: Record<string, string | number | boolean> = {}, readCapture?: PrecisionCaptureReader): PrecisionCallComparison {
  const a = observation(candidate, readCapture), b = observation(baseline, readCapture);
  let ulp: PrecisionUlp | undefined;
  const unknown = (reason: string): PrecisionCallComparison => ({ status: 'UNVERIFIED', reason, ...(ulp ? { ulp } : {}) });
  if (!a || !b || a.api !== expectedApis.candidate || b.api !== expectedApis.baseline) return unknown('缺少有效的两侧调用与缓冲区记录。');
  // Both observations are already decoded and verified above. Reuse them so
  // large file-backed inputs are not read and hashed a second time.
  const parameterMismatch = [...parameterMismatches(a, parameters), ...parameterMismatches(b, parameters)];
  if (parameterMismatch.length) return unknown(`实际输入与测试方案不一致：${parameterMismatch.map(item => `${item.parameter}（方案 ${item.expected}，实际 ${item.actual}）`).join('；')}`);
  if (!Number.isFinite(tolerance.absolute) || tolerance.absolute < 0 || !Number.isFinite(tolerance.relative) || tolerance.relative < 0) return unknown('测试容差无效。');
  const descriptors = (items: Capture[]) => items.map(({ name, dtype, byte_order, size, region }) => ({ name, dtype, byte_order, size, region }));
  if (!isDeepStrictEqual(a.arguments, b.arguments) || !isDeepStrictEqual(descriptors(a.input_buffers), descriptors(b.input_buffers)) ||
      !isDeepStrictEqual(a.input_buffers.map(x => x.sha256), b.input_buffers.map(x => x.sha256))) return unknown('两侧记录的实际参数或输入缓冲区不一致。');
  const leftData = a.output_buffers.filter(item => item.name !== '$return'), rightData = b.output_buffers.filter(item => item.name !== '$return');
  if (!isDeepStrictEqual(descriptors(leftData), descriptors(rightData))) return unknown('两侧输出类型、大小或布局不一致。');
  if ((a.comparison_rule ?? null) !== (b.comparison_rule ?? null)) return unknown('两侧记录的双库比较规则不一致。');
  const returned = a.output_buffers.find(item => item.name === '$return');
  const otherReturn = b.output_buffers.find(item => item.name === '$return');
  const kindMismatch = (a.return_kind ?? null) !== (b.return_kind ?? null);
  const kind = kindMismatch ? 'unknown' : a.return_kind ?? 'unknown';
  const returnCompatible = !!returned && !!otherReturn && isDeepStrictEqual(descriptors([returned]), descriptors([otherReturn]));
  // Old captures did not distinguish status codes from numerical returns. Keep
  // return bytes separate from other outputs unless their meaning is explicit.
  const includeReturn = returnCompatible && (kind === 'value' || (kind === 'unknown' && !leftData.length));
  const left = [...leftData, ...(includeReturn && returned ? [returned] : [])];
  const right = [...rightData, ...(includeReturn && otherReturn ? [otherReturn] : [])];
  let returnComparison: PrecisionComparisonEvidence['return_comparison'] = null;
  if (returned && otherReturn) {
    const equal = returnCompatible && returned.bytes.equals(otherReturn.bytes);
    const scalarStatus = (item: Capture) => /^[iu](8|16|32|64)$/.test(item.dtype) && item.size === widths[item.dtype] && !item.region;
    const validStatus = kind !== 'status' || (scalarStatus(returned) && scalarStatus(otherReturn));
    const candidateText = returnText(returned), baselineText = returnText(otherReturn);
    const candidateMeaning = candidateText !== undefined && a.return_status_codes && Object.hasOwn(a.return_status_codes, candidateText) ? a.return_status_codes[candidateText] : undefined;
    const baselineMeaning = baselineText !== undefined && b.return_status_codes && Object.hasOwn(b.return_status_codes, baselineText) ? b.return_status_codes[baselineText] : undefined;
    const mapped = kind === 'status' && validStatus && candidateMeaning !== undefined && baselineMeaning !== undefined;
    returnComparison = { kind, status: kind === 'value' && returnCompatible ? (equal ? 'MATCH' : 'DIFFERENT') : !mapped ? 'UNVERIFIED' : candidateMeaning === baselineMeaning ? 'MATCH' : 'DIFFERENT',
      reason: kindMismatch ? '两侧返回值语义记录不一致。' : !validStatus ? '状态返回值不是可比较的整数标量。' : kind === 'unknown' ? '已记录返回值字节，但返回值语义未知。' : kind === 'value' && !returnCompatible ? '数值返回值类型或布局不一致。' : kind === 'status' && !mapped
        ? '缺少两侧实际状态码的结构化语义映射，无法判断状态是否一致。' : kind === 'status' ? (candidateMeaning === baselineMeaning ? '两侧状态码映射为相同语义。' : '两侧状态码映射为不同语义。')
        : equal ? '数值返回值字节一致。' : '数值返回值字节不同。',
      ...(candidateText === undefined ? {} : { candidate: candidateText }), ...(baselineText === undefined ? {} : { baseline: baselineText }),
      ...(candidateMeaning === undefined ? {} : { candidate_meaning: candidateMeaning }), ...(baselineMeaning === undefined ? {} : { baseline_meaning: baselineMeaning }) };
  } else if (returned || otherReturn || a.return_value !== null || b.return_value !== null || a.return_kind || b.return_kind) {
    returnComparison = { kind, status: 'UNVERIFIED', reason: '返回值缺失或类型无法核验。',
      ...(a.return_value === null ? {} : { candidate: a.return_value }), ...(b.return_value === null ? {} : { baseline: b.return_value }) };
  }
  const emptySpecial = (): PrecisionSpecialValues => ({ nan: 0, positive_infinity: 0, negative_infinity: 0, positive_zero: 0, negative_zero: 0 });
  const evidence: PrecisionComparisonEvidence = { extent: { buffers: left.map(item => ({ name: item.name, dtype: item.dtype, size_bytes: item.size,
    compared_elements: widths[item.dtype] && item.size % widths[item.dtype] === 0
      ? (item.region ? item.region.rows * item.region.row_bytes : item.size) / widths[item.dtype] : null,
    ...(item.region ? { region: item.region } : {}) })) }, finite_float_pairs: 0, nonfinite_float_pairs: 0,
    special_values: { candidate: emptySpecial(), baseline: emptySpecial() }, return_comparison: returnComparison };
  let bitwiseEqual = true, mismatches = 0, maxAbs = 0, maxRel = 0, numericPairs = 0, unknownRelative = false, errorUnavailable = false;
  let numericalIssue: string | null = null, ulpIssue: string | null = null, ulpMaximum = 0n, ulpCount = 0;
  const ulpBuffers: Extract<PrecisionUlp, { status: 'AVAILABLE' }>['buffers'] = [];
  const roundedMatches = Array<boolean>(PRECISION_DECIMAL_LIMIT + 1).fill(true);
  for (let i = 0; i < left.length; i++) {
    const ca = left[i], cb = right[i], width = widths[ca.dtype];
    const floating = ca.dtype === 'f32' || ca.dtype === 'f64';
    if (!floating) ulpIssue ??= '输出包含非浮点类型，不能计算完整的浮点 ULP 统计。';
    if (width && ca.size % width) {
      numericalIssue ??= '输出字节长度与数值类型不匹配。'; errorUnavailable = true;
      if (floating) ulpIssue ??= '浮点输出字节长度无效。';
      continue;
    }
    let bufferUlp32 = 0, bufferUlp64 = 0n, bufferCount = 0;
    for (const [start, end] of ranges(ca)) {
      // Compare each contiguous row once. Equal integer rows need no element
      // scan; equal float rows need only one scan for NaN/Inf and signed zero.
      const equalRange = ca.bytes.subarray(start, end).equals(cb.bytes.subarray(start, end));
      if (!equalRange) bitwiseEqual = false;
      if (!width) { if (!equalRange) numericalIssue ??= '输出字节不同，当前尚不能按该数据类型计算误差。'; continue; }
      if (equalRange && !floating) { numericPairs += (end - start) / width; continue; }
      for (let offset = start; offset < end; offset += width) {
        const x = readNumber(ca, offset), y = equalRange ? x : readNumber(cb, offset);
        if (x === null || y === null) {
          // 64-bit integers can be byte-equal outside Number's exact range.
          const equal = width === 8 && ca.bytes.readUInt32LE(offset) === cb.bytes.readUInt32LE(offset) &&
            ca.bytes.readUInt32LE(offset + 4) === cb.bytes.readUInt32LE(offset + 4);
          if (equal) { numericPairs++; continue; }
          numericalIssue ??= '64 位整数超出精确计算范围，需要使用整数比较规则。'; errorUnavailable = true; continue;
        }
        if (floating) {
          bufferCount++;
          countSpecial(evidence.special_values.candidate, x); countSpecial(evidence.special_values.baseline, y);
          if (!Number.isFinite(x) || !Number.isFinite(y)) {
            evidence.nonfinite_float_pairs++; numericalIssue ??= '输出包含非有限值，需要单独确认比较规则。';
            ulpIssue ??= '输出包含 NaN 或无穷值，未定义 ULP 距离。'; continue;
          }
          evidence.finite_float_pairs++;
          if (x !== y) {
            for (let digits = 0; digits < roundedMatches.length; digits++) {
              if (roundedMatches[digits] && roundedPrecisionDecimal(x, digits) !== roundedPrecisionDecimal(y, digits)) roundedMatches[digits] = false;
            }
            // Equal finite pairs, including opposite signed zeros, have ULP 0.
            // For f32 all ranks fit safely in Number; f64 needs BigInt only for
            // unequal pairs, never for a matched image.
            if (!ulpIssue) {
              const little = ca.byte_order === 'little';
              if (ca.dtype === 'f32') {
                const bits = (buffer: Buffer) => little ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset);
                const rank = (value: number) => value >= 0x80000000 ? -(value - 0x80000000) : value;
                bufferUlp32 = Math.max(bufferUlp32, Math.abs(rank(bits(ca.bytes)) - rank(bits(cb.bytes))));
              } else {
                const bits = (buffer: Buffer) => little ? buffer.readBigUInt64LE(offset) : buffer.readBigUInt64BE(offset);
                const sign = 1n << 63n, mask = sign - 1n;
                const rank = (value: bigint) => value & sign ? -(value & mask) : value;
                const delta = rank(bits(ca.bytes)) - rank(bits(cb.bytes)), distance = delta < 0n ? -delta : delta;
                if (distance > bufferUlp64) bufferUlp64 = distance;
              }
            }
          }
        }
        numericPairs++;
        if (x === y) {
          if (!Object.is(x, y)) numericalIssue ??= '输出数值相等但位模式不同，需要确认符号零或位级比较规则。';
          continue;
        }
        const abs = Math.abs(x - y), rel = y === 0 ? (abs === 0 ? 0 : null) : abs / Math.abs(y);
        if ((!floating && !Number.isSafeInteger(abs)) || !Number.isFinite(abs) || (rel !== null && !Number.isFinite(rel))) {
          numericalIssue ??= '数值差异超出精确计算范围。'; errorUnavailable = true; continue;
        }
        const bound = tolerance.absolute + tolerance.relative * Math.abs(y);
        if (!Number.isFinite(bound)) { numericalIssue ??= '容差计算超出可计算范围。'; errorUnavailable = true; continue; }
        maxAbs = Math.max(maxAbs, abs);
        if (rel === null) unknownRelative = true; else maxRel = Math.max(maxRel, rel);
        if (abs > bound) mismatches++;
      }
    }
    if (floating) {
      const distance = ca.dtype === 'f32' ? BigInt(bufferUlp32) : bufferUlp64;
      if (distance > ulpMaximum) ulpMaximum = distance;
      ulpCount += bufferCount;
      ulpBuffers.push({ name: ca.name, dtype: ca.dtype as 'f32' | 'f64', max_distance: distance.toString(), compared_elements: bufferCount });
    }
  }
  ulp = ulpIssue ? { status: 'UNAVAILABLE', reason: ulpIssue }
    : ulpCount ? { status: 'AVAILABLE', max_distance: ulpMaximum.toString(), compared_elements: ulpCount, buffers: ulpBuffers }
    : { status: 'UNAVAILABLE', reason: '没有可比较的浮点输出元素。' };
  const decimalPlaces = roundedMatches.lastIndexOf(true);
  const needsRule = !bitwiseEqual && (tolerance.absolute !== 0 || tolerance.relative !== 0) && a.comparison_rule !== 'ABS_PLUS_REL_BASELINE';
  const returnDifferent = kind === 'status' && returnComparison?.status === 'DIFFERENT';
  const returnUnknown = returnComparison?.status === 'UNVERIFIED';
  const hasComparedBytes = left.some(item => item.region ? item.region.rows * item.region.row_bytes > 0 : item.size > 0);
  const hasStatusEvidence = kind === 'status' && !!returned && !!otherReturn && returnComparison?.status === 'MATCH';
  const issue = numericalIssue ?? (a.return_value !== b.return_value ? '两侧返回值记录不一致。' : null)
    ?? (returnUnknown ? returnComparison!.reason : null) ?? (!hasComparedBytes && !hasStatusEvidence ? '没有可比较的输出或状态返回值。' : null)
    ?? (needsRule ? '已计算双库误差，非零容差缺少明确的双库比较公式。' : null);
  const numericDifferent = !numericalIssue && !needsRule && !errorUnavailable && mismatches > 0;
  const status = returnDifferent || numericDifferent ? 'DIFFERENT' : issue ? 'UNVERIFIED' : 'MATCH';
  const conclusion = returnDifferent ? '两侧状态返回值映射为不同语义。' : numericDifferent ? '框架记录的输出超过双库比较容差。' : issue
    ?? (!hasComparedBytes ? '已记录的状态语义一致。' : bitwiseEqual ? '框架记录的比较范围内输出逐位一致。' : '框架记录的输出在双库比较容差内。');
  // The compact report overview preserves reason even when it omits detailed
  // evidence, so keep the scope and separate return finding visible there too.
  const extent = evidence.extent.buffers.slice(0, 2).map(buffer => {
    const name = buffer.name.length > 64 ? `${buffer.name.slice(0, 64)}…` : buffer.name;
    return buffer.region
      ? `${name}：偏移 ${buffer.region.offset_bytes} 字节、每行 ${buffer.region.row_bytes} 字节、步长 ${buffer.region.row_stride_bytes} 字节、${buffer.region.rows} 行`
      : `${name}：完整捕获 ${buffer.size_bytes} 字节，ROI 未声明`;
  }).join('；');
  const extentTail = evidence.extent.buffers.length > 2 ? `；另有 ${evidence.extent.buffers.length - 2} 个输出，详见完整证据` : '';
  const reason = `${conclusion} 比较范围：${extent || '无数值输出'}${extentTail}。有限浮点数对 ${evidence.finite_float_pairs}，含非有限值的数对 ${evidence.nonfinite_float_pairs}。${returnComparison ? ` 返回值：${returnComparison.reason}` : ''}`;
  return { status, reason, identical_input: true, ...(left.length ? { bitwise_equal: bitwiseEqual } : {}),
    max_abs_error: numericPairs && !errorUnavailable ? maxAbs : null, max_rel_error: numericPairs && !errorUnavailable && !unknownRelative ? maxRel : null,
    ...(numericPairs && !errorUnavailable ? { mismatched_elements: mismatches } : {}),
    decimal_places: evidence.finite_float_pairs && decimalPlaces >= 0 ? decimalPlaces : null, ulp, evidence };
}
