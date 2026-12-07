import { Type } from 'typebox';
import type { AgentTool } from '../agent/pi-agent-runtime.js';
import type { TestingTaskDetails } from '../contracts/testing.js';

function correctnessRows(details: TestingTaskDetails) {
  return details.measurements.filter(row => row.kind === 'CORRECTNESS_CASE');
}

/** A compact, explicitly partial view; full records remain available on request. */
function previewValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return value.length <= 256 ? value : `${value.slice(0, 256)}…`;
  if (depth >= 3) return undefined;
  if (Array.isArray(value)) return value.slice(0, 2).map(item => previewValue(item, depth + 1));
  if (typeof value !== 'object') return undefined;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !/base64|password|secret|token/i.test(key)).slice(0, 24)
    .map(([key, item]) => [key, previewValue(item, depth + 1)]));
}

function diagnosticsPreview(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const diagnostic = value as Record<string, unknown>;
  const fields = ['roi', 'image_width', 'image_height', 'elements_checked', 'sample_count', 'mismatch_count', 'max_abs_error', 'max_rel_error',
    'return_status', 'return_status_expected', 'status', 'verdict', 'reference', 'tolerance', 'first_expected_values', 'first_actual_values', 'samples'];
  const values = Object.fromEntries(fields.filter(key => key in diagnostic).map(key => [key, previewValue(diagnostic[key])]));
  return Object.keys(values).length ? { scope: 'partial_preview', array_limit: 2, values } : null;
}

export function precisionEvidenceIndex(details: TestingTaskDetails, offset = 0) {
  const rows = correctnessRows(details);
  const cases = [...new Set([...(details.task.plan.cases ?? []).map(row => row.case_id), ...rows.map(row => row.subject_id)])];
  const page = cases.slice(offset, offset + 24).map(case_id => ({
    case_id,
    records: rows.filter(row => row.subject_id === case_id).map(row => ({
      role: row.role, value: row.value, validity: row.validity,
      parameters_preview: previewValue(row.domain_payload.parameters),
      diagnostics_preview: diagnosticsPreview(row.domain_payload.diagnostics),
      full_diagnostics_file_sha256: fullRecordDigest(row.domain_payload.diagnostics),
      precision_call: precisionCallIndex(row.domain_payload.precision_call),
    })),
    comparison: details.summary.cross_library_correctness?.cases?.find(row => row.case_id === case_id),
  }));
  return { ...(details.summary.library_signals?.length ? { library_signals: details.summary.library_signals } : {}),
    comparison_interpretation: {
      extent: '以 comparison.evidence.extent 为准；只声明完整缓冲区时 ROI 未知，不能用计划尺寸或部分样本推断。',
      finite_values: '小数位仅覆盖所记录的有限浮点数对，最多 15 位；数值误差仅覆盖可计算的有限数值，特殊值计数及 ULP 另看证据。',
      return_status: '返回值单独记录；状态码必须有两侧实际代码到共同语义的映射才能判断，不能仅凭原始代码相同或不同下结论。',
      difference: 'DIFFERENT 可由数值超容差或状态语义不一致导致，应按逐例原因和证据分别说明。',
    },
    reference_and_tolerance: details.task.plan.correctness ?? null, cases: page, total_cases: cases.length,
    next_case_offset: offset + page.length < cases.length ? offset + page.length : null };
}

/** Describe recorded capture metadata without sending image-sized buffer contents to the model. */
function precisionCallIndex(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const call = value as Record<string, unknown>;
  const buffers = (input: unknown) => Array.isArray(input) ? input.flatMap(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    const item = value as Record<string, unknown>;
    if (typeof item.name !== 'string' || typeof item.dtype !== 'string' || typeof item.sha256 !== 'string' ||
        typeof item.size !== 'number') return [];
    return [{ name: item.name, dtype: item.dtype, size: item.size, sha256: item.sha256,
      ...(item.comparison_region === undefined ? {} : { comparison_region: previewValue(item.comparison_region) }),
      storage: item.file_sha256 === item.sha256 ? 'file' : typeof item.base64 === 'string' ? 'inline' : 'unknown' }];
  }) : [];
  return { api: typeof call.api === 'string' ? call.api : null, return_kind: call.return_kind ?? null,
    return_status_codes_preview: previewValue(call.return_status_codes),
    arguments_preview: previewValue(call.arguments), arguments_scope: 'partial_preview',
    input_buffers: buffers(call.input_buffers), output_buffers: buffers(call.output_buffers) };
}

function fullRecordDigest(diagnostics: unknown): string | null {
  const file = (diagnostics as { full_record_file?: { sha256?: string; format?: string } } | null)?.full_record_file;
  return file?.format === 'json-utf8' && typeof file.sha256 === 'string' ? file.sha256 : null;
}

export function createPrecisionRecordReader(resolve: (taskId?: string) => TestingTaskDetails,
  capture: (taskId: string, digest: string) => Buffer, clean: (text: string) => string, multipleTasks = false): AgentTool {
  return {
    name: 'read_precision_record', label: '读取精度原始记录',
    description: 'The evidence index provides each case, recorded parameters, a clearly partial diagnostics/sample and argument preview, roles, call/buffer metadata and deterministic direct comparison. Comparison evidence names the actual recorded buffer extent: an explicit byte-strided region is distinct from a whole capture, whose ROI is unknown. Decimal agreement and numerical errors cover the recorded finite pairs only; special-value counts and the return/status observation are separate and do not establish their comparison semantics. Preview arrays contain at most two entries and never establish whole-output equality. A null full_diagnostics_file_sha256 only means that no separate diagnostics file was needed. Use the index when sufficient. Without case_id list the next index page. With case_id read both sides, or specify role to read one side. Set section=all to include captured call metadata and buffers, or specify role and sha256 to read a complete diagnostics file. Continue with next_offset.',
    parameters: Type.Object({ ...(multipleTasks ? { task_id: Type.String() } : {}),
      case_id: Type.Optional(Type.String()), role: Type.Optional(Type.String()), sha256: Type.Optional(Type.String()),
      section: Type.Optional(Type.Union([Type.Literal('values'), Type.Literal('all')])),
      case_offset: Type.Optional(Type.Integer({ minimum: 0 })), offset: Type.Optional(Type.Integer({ minimum: 0 })) }),
    execute: async (_id, value) => {
      const request = value as { task_id?: string; case_id?: string; role?: string; sha256?: string; section?: 'values' | 'all'; case_offset?: number; offset?: number };
      const details = resolve(request.task_id);
      if (request.case_id === undefined) {
        return { content: [{ type: 'text', text: clean(JSON.stringify(precisionEvidenceIndex(details, request.case_offset))) }], details: {} };
      }
      const rows = correctnessRows(details).filter(row => row.subject_id === request.case_id && (request.role === undefined || row.role === request.role));
      if (!rows.length || (request.role !== undefined && rows.length !== 1)) throw new Error('The case and role must identify an existing measurement. Omit case_id to read the case index.');
      let record: string;
      if (request.sha256 !== undefined) {
        if (rows.length !== 1) throw new Error('Specify role to identify the full diagnostics file.');
        const row = rows[0];
        if (fullRecordDigest(row.domain_payload.diagnostics) !== request.sha256) throw new Error('The case has no matching full diagnostics file.');
        record = capture(details.task.task_id, request.sha256).toString('utf8');
      } else {
        const measurements = rows.map(row => request.section === 'all' ? row : { subject_id: row.subject_id, role: row.role, value: row.value,
          validity: row.validity, domain_payload: { parameters: row.domain_payload.parameters, input_id: row.domain_payload.input_id,
            seed: row.domain_payload.seed, diagnostics: row.domain_payload.diagnostics } });
        record = JSON.stringify({ ...(request.role === undefined ? { measurements } : { measurement: measurements[0] }),
          planned_case: details.task.plan.cases?.find(item => item.case_id === request.case_id),
          reference_and_tolerance: details.task.plan.correctness,
          comparison: details.summary.cross_library_correctness?.cases?.find(item => item.case_id === request.case_id) });
      }
      // Filter the entire string before paging, so a secret cannot cross a page boundary.
      const cleaned = clean(record), start = request.offset ?? 0;
      if (start > cleaned.length) throw new Error('Offset exceeds record length.');
      const isLowSurrogate = (offset: number) => {
        const code = cleaned.charCodeAt(offset);
        return code >= 0xdc00 && code <= 0xdfff;
      };
      if (isLowSurrogate(start)) throw new Error('Use the next_offset from the previous page.');
      let end = Math.min(start + 12000, cleaned.length);
      if (isLowSurrogate(end)) end--;
      const page = { offset: start, next_offset: end < cleaned.length ? end : null, total_code_units: cleaned.length,
        record: cleaned.slice(start, end) };
      return { content: [{ type: 'text', text: JSON.stringify(page) }], details: {} };
    },
  };
}
