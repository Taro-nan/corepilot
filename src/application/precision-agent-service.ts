import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import type { ProjectService } from './project-service.js';
import type { TestingService } from './testing-service.js';
import type { ControlIdentity } from '../contracts/control-identity.js';
import type { TestingAsset, TestingTaskDetails, TestingTaskRecord } from '../contracts/testing.js';
import type { PrecisionApiEntry, PrecisionApiEvidence, PrecisionBatchTask, PrecisionInventory, PrecisionMapping, PrecisionMappingMember, PrecisionReport, CreatePrecisionBatchInput, CreatePrecisionWorkInput, PrecisionSemanticContract, PrecisionBuildPreparation, PrecisionFormalOptions, PrecisionFormalPlan, PrecisionReferenceProgram, PrecisionRepair, PrecisionSampleCase, PrecisionSampleVerification, PrecisionWork, PrecisionWorkItem, PrecisionOracleBaseline } from '../contracts/precision-agent.js';
import type { TestingPlanRef, CreateTestingTask } from '../contracts/testing.js';
import { TestingStore } from '../storage/testing-store.js';
import { validationSourceCommit } from './validation-generation.js';
import { resolveOptimizationApiKey, type OptimizationConfig } from '../config/optimization-config.js';
import { isDeepStrictEqual } from 'node:util';
import { RepositoryInspector } from '../onboarding/repository-inspector.js';
import { loadOptimizationConfig } from '../config/optimization-config.js';
import { isRegisteredRunner } from '../config/runner-config.js';
import { PRECISION_APIS } from '../contracts/precision-api.js';
import { capturedParameterMismatches } from '../evaluator/precision-call-comparison.js';
import { planPrecisionWork, writePrecisionWorkReport } from './precision-work-planning.js';
import { planPrecisionOracles } from './precision-oracle-planning.js';
import { planReferencePrograms, type ReferenceProgramDraft, type ReferenceTarget } from './precision-reference-planning.js';
import { buildCorrectnessScript, precisionCaseId, scriptDigestNote, type ReferenceSymbols } from './precision-correctness-codegen.js';
import { buildCallSpec, declarationFor, type PrecisionCallSpec } from './precision-call-spec.js';
import { registerPrecisionTarget, sourceFilesFromEvidence } from './precision-target-registration.js';
import { VALIDATION_PYTHON_HARNESS, generatedTestEntrypoint } from './validation-python-harness.js';
import { runReferenceProgram, valuesAgree } from './precision-reference-samples.js';
import { ulpEvidence, validateUlpClaims } from './precision-ulp-claims.js';
import { isLoadableLinuxSharedLibrary, repairCrlfBuildHelpers, suspiciousMakeArgumentExpansion, verifiedBuildArtifact } from './build-command-diagnostics.js';
import { BuildPlanningNoProgressError, precisionBuildToolchainFingerprint } from './build-planning-service.js';
import { modelErrorMessage } from '../model/model-error-message.js';
import { supportsDeepSeekThinking } from '../model/model-reasoning.js';
import { reportedModelTokens, type ModelUsageObservation } from '../contracts/model-usage.js';
import { createPrecisionRecordReader } from './precision-result-evidence.js';
import { createRepairHistoryReader } from './precision-repair-history.js';
import { hasTestingIllegalInstruction } from '../contracts/testing.js';
import { recordedHarnessException } from './testing-results.js';
import { readElfExports } from './precision-elf-symbols.js';
import { checkPrecisionLibraries, reconcilePrecisionLibraryPreflight } from './precision-library-preflight.js';
import { prewarmPrecisionLibraries } from './precision-library-prewarm.js';
import { reusePreparedLibraryVerification } from './precision-library-verification.js';

const HEADER = /\.(?:h|hh|hpp|hxx)$/i;

/** A reference program batch stays small: one provider request must stay affordable and reviewable. */
const REFERENCE_BATCH_SIZE = 10;
/** Sizes offered by default; the user may choose any subset or their own square edge lengths. */
const FORMAL_SIZES = [128, 256, 512, 1024, 2048];
/** A larger edge than this is not a useful precision probe on the registered machines. */
const FORMAL_MAX_SIZE = 8192;
const FORMAL_MAX_CASES = 20;
/** Rows that no further request may change on their own. */
const REFERENCE_TERMINAL = new Set(['PASSED', 'UNRESOLVED', 'BLOCKED']);
/** A blocked row was stopped by missing evidence, not by a verdict; an explicit request may retry it. */
const REFERENCE_RETRYABLE = new Set(['BLOCKED']);

/** One row whose expectation and program disagreed, handed back for a single revision round. */
interface PendingRevision {
  mapping_id: string;
  program: PrecisionReferenceProgram;
  cases: PrecisionSampleCase[];
  failures: string[];
}

/** Output keys the reference program returns, so the call spec can name each written buffer. */
function expectedOutputKeys(row: PrecisionSampleVerification | undefined): string[] {
  const keys = new Set<string>();
  for (const one of row?.cases ?? []) {
    for (const key of Object.keys((one.expected ?? {}) as Record<string, unknown>)) keys.add(key);
  }
  return [...keys];
}

/** Display text for a value the reference program returned. */
function referenceText(value: unknown): string {
  return typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value);
}

/** Interleaved three-channel inputs need a wider plane than a single-channel one. */
function precisionLayout(mapping: PrecisionMapping | undefined): 'PLANE_C1' | 'PLANE_C3' {
  return (mapping?.semantic?.computation_mode ?? []).some(mode => /C3|AC4/.test(mode)) ? 'PLANE_C3' : 'PLANE_C1';
}

/** The plan records the element width; the generator only needs it to size buffers. */
function precisionElementBytes(mapping: PrecisionMapping | undefined): number {
  const type = (mapping?.semantic?.input_types ?? []).find(one => /^\d+[us]$/.test(one));
  const bits = Number(type?.replace(/[us]$/, '') ?? 8);
  return Number.isFinite(bits) && bits > 0 ? Math.ceil(bits / 8) : 1;
}

/** Every case that does not agree with its own expectation, in review order. */
function currentFailures(cases: PrecisionSampleCase[]): string[] {
  return cases.filter(one => !('actual' in one) || !valuesAgree(one.expected, one.actual))
    .map(one => `${one.name}：预期 ${one.expected_text}，程序返回 ${one.actual_text ?? '无结果'}`);
}

/**
 * The small cases carry their own dimensions and a hand-written stride; a formal case has to
 * describe the target size instead, or the program would run 3×2 while the plan says 128×128.
 */
function formalCaseParams(params: Record<string, unknown> | undefined, size: number): Record<string, unknown> {
  const { srcStep: _srcStep, dstStep: _dstStep, w: _w, h: _h, ...rest } = params ?? {};
  return { ...rest, w: size, h: size };
}

/**
 * Builds the formal case set from the small cases that already passed. Inputs are described, not
 * stored: execution generates them at the target size, and the frozen program stays the only
 * source of expected values. Nothing here needs a model request.
 */
export function formalPlanFor(mappingId: string, row: PrecisionSampleVerification | undefined, now: string,
  options?: PrecisionFormalOptions): PrecisionFormalPlan {
  if (!row || row.state !== 'PASSED' || !row.program) {
    return { mapping_id: mappingId, sizes: [], cases: [], state: 'BLOCKED',
      note: row?.last_error || (row?.state === 'BLOCKED' ? '判定基准缺少可执行规则，未生成参考程序。' : '参考程序尚未通过小用例，不能生成正式用例。'),
      built_at: now };
  }
  const sizes = options?.sizes ?? FORMAL_SIZES;
  const perSize = options?.per_size ?? 2;
  const common = row.cases[0];
  const boundary = row.cases[1] ?? row.cases[0];
  const cases = sizes.flatMap(size => Array.from({ length: perSize }, (_, index) => {
    const isBoundary = index % 2 === 1;
    const round = Math.floor(index / 2) + 1;
    return {
      name: `${isBoundary ? '边界' : '常规'} ${size}×${size}${perSize > 2 ? ` #${round}` : ''}`,
      kind: (isBoundary ? 'BOUNDARY' : 'COMMON') as 'COMMON' | 'BOUNDARY',
      width: size, height: size,
      inputs_text: isBoundary
        ? `整幅 ${size}×${size}，最小值、最大值与阈值端点按第 ${round} 组位置周期放置（与边界小用例同组参数）`
        : `整幅 ${size}×${size}，按行列递增铺满该类型可表示的取值区间（第 ${round} 组相位）`,
      params_text: JSON.stringify(formalCaseParams((isBoundary ? boundary : common)?.params as Record<string, unknown> | undefined, size)),
    };
  }));
  return { mapping_id: mappingId, program_digest: row.program.digest, sizes, cases, state: 'READY', built_at: now };
}

/** Rejects a size list or case count that would not describe a runnable comparison. */
export function checkedFormalOptions(input: unknown): PrecisionFormalOptions {
  const value = (input ?? {}) as Partial<PrecisionFormalOptions>;
  const sizes = Array.isArray(value.sizes) ? [...new Set(value.sizes)] : FORMAL_SIZES;
  if (!sizes.length || sizes.length > 8) throw new Error('尺寸需为 1 到 8 个。');
  for (const size of sizes) {
    if (!Number.isSafeInteger(size) || size < 16 || size > FORMAL_MAX_SIZE) throw new Error(`尺寸需为 16 到 ${FORMAL_MAX_SIZE} 之间的整数。`);
  }
  const perSize = value.per_size === undefined ? 2 : value.per_size;
  if (!Number.isSafeInteger(perSize) || perSize < 2 || perSize > FORMAL_MAX_CASES) {
    throw new Error(`每个尺寸的用例数需为 2 到 ${FORMAL_MAX_CASES}（至少一条常规、一条边界）。`);
  }
  return { sizes: sizes.sort((a, b) => a - b), per_size: perSize };
}
const LIBRARY = /\.(?:so(?:\.[A-Za-z0-9_.+-]+)?|dll|a|lib)$/i;
const PROTOTYPE = /(?:^|[;{}\n])\s*(?:(?:extern|static|inline|const|volatile|unsigned|signed|struct|class|enum)\s+|[A-Za-z_][\w\s:*&<>]*?\s+)([A-Za-z_]\w*)\s*\(([^;{}]*)\)\s*;/gm;
const SYMBOL = /(?:^|\s)([A-Za-z_][A-Za-z0-9_@.]*)$/;

function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
/** Independent package reads may overlap, but do not open an unbounded number of large files. */
async function mapAssetReads<T>(ids: string[], read: (id: string) => Promise<T>): Promise<T[]> {
  const results = new Array<T>(ids.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(3, ids.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= ids.length) return;
      results[index] = await read(ids[index]);
    }
  }));
  return results;
}
function mappingDigest(mapping: PrecisionMapping): string {
  const { state: _state, evidence: entries, ...identity } = mapping;
  // Confirmation appends a receipt but must not change the selected mapping.
  const evidence = entries.filter(item => !(item.source === 'SYSTEM' && item.path === 'mapping-selection' && item.detail === '候选函数已选定。') &&
    !(item.source === 'MODEL' && /^precision-work\/[a-f0-9]{64}$/.test(item.path) && item.detail === '项目模型提出整体方案，用户确认后继续；各接口的语义和调用仍需在测试中核验。'));
  return digest({ ...identity, incompatible: _state === 'INCOMPATIBLE', evidence });
}
/** Apply an explicit analysis-only setting without altering the project's saved configuration. */
export function precisionAnalysisModelConfig(config: OptimizationConfig, effort?: 'low' | 'high' | 'max'): OptimizationConfig {
  if (!effort) return config;
  const model = { ...config.model };
  if (supportsDeepSeekThinking(model.endpoint, model.model_id)) {
    model.deepseek_thinking = { ...model.deepseek_thinking, [model.model_id.trim()]: { enabled: true, effort } };
  } else {
    if (effort === 'max') throw new Error('当前模型不支持最高推理强度，请选择低、高或项目设置。');
    model.reasoning_effort = effort;
  }
  return { ...config, model };
}
function rememberWorkGeneration(item: PrecisionWorkItem, stage: 'PLAN' | 'CODE', id?: string): void {
  if (!id) return;
  const history = item.generation_history ?? (item.generation_history = []);
  if (!history.some(entry => entry.stage === stage && entry.generation_id === id)) history.push({ stage, generation_id: id });
}
function modelActivity(model: Partial<ModelUsageObservation>): string {
  const tokens = reportedModelTokens(model);
  return `模型请求 ${model.request_count ?? 0} 次 · ${tokens ? `${tokens.complete ? 'Token' : '已返回 Token'} ${tokens.tokens}${tokens.complete ? '' : '（部分请求待返回）'}` : 'Token 待记录'}`;
}
function safeWorkError(error: unknown, secret?: string): string {
  const message = error instanceof Error ? error.message : String(error);
  return modelErrorMessage((secret ? message.split(secret).join('[redacted]') : message)
    .replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted]'));
}
function reportedHarnessIssues(details: TestingTaskDetails) {
  return (details.measurements ?? []).flatMap(row => {
    const error = row.experiment_id === details.task.task_id ? recordedHarnessException(row) : null;
    return error ? [{ case_id: row.subject_id, role: row.role, error }] : [];
  });
}
function blockedComparison(work: PrecisionWork, mappingId: string, baselineId: string) {
  const item = work.items.find(row => row.mapping_id === mappingId);
  if (!item) return undefined;
  for (const result of Object.values(item.results)) {
    for (const signal of result.summary.library_signals ?? []) {
      if (signal.machine_id !== work.machine_id) continue;
      const affected = signal.asset_id ? signal.asset_id === baselineId || signal.asset_id === work.candidate_asset_id
        : signal.role === 'CANDIDATE' && !work.candidate_asset_id && !!work.build && signal.artifact_sha256 === work.build.sha256;
      if (affected) return { task_id: result.task_id, signal };
    }
  }
  return undefined;
}
function writeJson(filename: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filename + '.tmp', JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(filename + '.tmp', filename);
}
function readJson<T>(filename: string): T {
  return JSON.parse(fs.readFileSync(filename, 'utf8')) as T;
}
function canonicalFunction(value: string): string {
  // Prefix rules apply only at the beginning. Preserve the rest of the API,
  // including case, data type, channel count and in-place variants.
  return value.trim().replace(/^ippi(?=[A-Z])/, '').replace(/^(?:HMPPI_|KML_|IPP(?:I|M)?_|MKL_|VML_)/i, '').replace(/[^A-Za-z0-9]+/g, '_');
}
function lineOf(text: string, offset: number): number { return text.slice(0, offset).split(/\r?\n/).length; }
function semantic(functionName: string, signatures: string[]): PrecisionSemanticContract {
  const values = [functionName, ...signatures].join(' ');
  const types = [...new Set(values.match(/(?:8u|8s|16u|16s|32u|32s|64u|64s|16f|32f|64f|float|double|int|short|char|uint|size_t)/gi) ?? [])];
  const modes = [...new Set((functionName.match(/C\d+[A-Z]*|CMR|R$/gi) ?? []).map(item => item.toUpperCase()))];
  const boundaries = [
    ...( /(?:CMR|mask)/i.test(functionName) ? ['mask/channel layout must be verified'] : []),
    ...( /(?:ROI|3x3|dilate|distance)/i.test(functionName) ? ['ROI and neighborhood boundary must be verified'] : []),
    ...( types.some(type => /f/i.test(type)) ? ['rounding, NaN and infinity behavior must be verified'] : []),
  ];
  return { input_types: types.slice(0, 16), output_types: types.slice(-4), boundary_rules: boundaries, computation_mode: modes, status: types.length ? 'NEEDS_REVIEW' : 'UNKNOWN' };
}
function evidence(source: PrecisionApiEvidence['source'], file: string, detail?: string, line?: number): PrecisionApiEvidence {
  return { source, path: file, ...(line === undefined ? {} : { line }), ...(detail ? { detail } : {}) };
}
export function isRepairableHarnessFailure(failure: { code: string; stage: string; message: string } | null): boolean {
  if (failure?.stage === 'EVALUATOR_SETUP' && failure.code === 'COMMAND_FAILED' &&
      failure.message.includes('COREPILOT_INPUT_PREFLIGHT_ERROR:')) return true;
  // An input builder may explicitly reject a saved case before it calls either
  // library. Use the originating frame as well as the exception to distinguish
  // that from an assertion about computed values or a library/loader failure.
  const lastFrame = failure?.message.split(/\n\s*File "/).at(-1) ?? '';
  const inputConstruction = /^[^"\n]*test-correctness\.py", line \d+, in (?:\w*_)?(?:recipe|inputs?|parameters?|params|cases?|dataset)(?:_\w+)?\s*\r?\n\s*raise (?:ValueError|RuntimeError)\b/.test(lastFrame) &&
    /\n(?:RuntimeError|ValueError):[^\n]*(?:recipe|inputs?|parameters?|params|cases?|dataset)\b/i.test(lastFrame);
  return !!failure && failure.stage === 'CORRECTNESS' && failure.code === 'COMMAND_FAILED' &&
    (inputConstruction || /(?:IndexError|NameError|SyntaxError|IndentationError|KeyError|TypeError|AttributeError|UnboundLocalError|ImportError|ModuleNotFoundError|FileNotFoundError:[^\r\n]*corepilot_test\.py|ValueError: Unsupported scalar return type for captured comparison|ValueError: Capture (?:names must be nonempty and buffers must be ctypes arrays|buffer [^\r\n]* must be a ctypes array)|RuntimeError: test_inputs\.py exists but ctx\.build_inputs|RuntimeError: Large diagnostics require a Runner with file-backed diagnostics support|RuntimeError: reference index out of allocated buffer|RuntimeError: (?:logical element \d+ \(inc=-?\d+\)|pass pointer \(inc=-?\d+\)) outside allocated buffer|RuntimeError: (?:unknown|unrecognized|unsupported|missing) (?:input|case|parameter|pattern|stream)\b)/i.test(failure.message)) &&
    /(?:test-correctness\.py|corepilot_test\.py)/.test(failure.message) &&
    !/undefined symbol|no matching exported function|Cannot resolve API|symbol resolution/i.test(failure.message);
}
/** Retry only a confirmed transport failure before any Runner submission. */
export function isRetryableStagingFailure(task: Pick<TestingTaskRecord, 'execution'>): boolean {
  const execution = task.execution, failure = execution.failure;
  return execution.status === 'FAILED' && execution.submission_attempted === false && !execution.cancel_requested &&
    failure?.code === 'TESTING_PREPARATION_FAILED' && /^STAGING_/.test(failure.stage) &&
    /(?:connection timed out|connection refused|connection reset by peer|no route to host|network is unreachable|temporary failure in name resolution)/i.test(failure.message);
}
export function nonFiniteProtocolOutput(details: TestingTaskDetails): string | null {
  const failure = details.task.execution.failure;
  const commandId = details.status?.failure?.command_execution_id;
  if (failure?.code !== 'FORMAL_CONTRACT_VIOLATION' || failure.stage !== 'CORRECTNESS' || failure.message !== 'measurement output contains invalid JSON' || !commandId) return null;
  const command = details.commands.find(item => item.command_execution_id === commandId && item.step === 'CORRECTNESS');
  const output = command?.stdout ?? '';
  return output.includes('COREPILOT_MEASUREMENT ') && /(?:^|[\s,:\[])\-?(?:Infinity|NaN)(?=[\s,}\]])/.test(output) ? output : null;
}
/** Numerical failures merit diagnosis, but are never by themselves evidence of a harness bug. */
export function numericalFailureEvidence(details: TestingTaskDetails, reportedPrecallIssue = false): string | null {
  const failure = details.task.execution.failure;
  if (!reportedPrecallIssue && (failure?.code !== 'CANDIDATE_CORRECTNESS_FAILED' || failure.stage !== 'CORRECTNESS')) return null;
  const rows = (details.measurements ?? []).filter(item => item.kind === 'CORRECTNESS_CASE' && item.validity === 'VALID');
  const failed = rows.filter(item => item.value === 'FAIL');
  if (!failed.length) return null;
  const subjects = new Set(failed.map(item => item.subject_id));
  const summarize = (value: unknown) => {
    const preferred = ['stage', 'reason', 'message', 'status', 'status_code', 'api', 'actual', 'expected',
      'reference', 'error', 'max_abs_error', 'max_absolute_error', 'max_relative_error', 'tolerance', 'failed_elements', 'checks', 'elements'];
    const bounded = (data: unknown, depth: number): unknown => {
      if (typeof data === 'string') return data.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
        .replace(/((?:api[_-]?key|token|secret|password|authorization|cookie)\s*[:=]\s*)\S+/gi, '$1[redacted]').slice(0, 240);
      if (typeof data === 'number' || typeof data === 'boolean' || data === null) return data;
      if (depth >= 3) return '[nested data omitted]';
      if (Array.isArray(data)) {
        const failedFirst = data.filter(row => row && typeof row === 'object' && !Array.isArray(row) &&
          ((row as Record<string, unknown>).status === 'FAIL' || (row as Record<string, unknown>).ok === false));
        return (failedFirst.length ? failedFirst : data).slice(0, 4).map(item => bounded(item, depth + 1));
      }
      if (!data || typeof data !== 'object') return undefined;
      const record = data as Record<string, unknown>;
      const keys = [...preferred.filter(key => Object.hasOwn(record, key)), ...Object.keys(record).filter(key => !preferred.includes(key))].slice(0, 24);
      return Object.fromEntries(keys.map(key => [key, /^(?:api[_-]?key|token|secret|password|authorization|cookie)$/i.test(key)
        ? '[redacted]' : bounded(record[key], depth + 1)]));
    };
    return JSON.stringify(bounded(value, 0) ?? {}).slice(0, 1800);
  };
  return JSON.stringify(rows.filter(item => subjects.has(item.subject_id)).slice(0, 8).map(item => ({
    subject_id: item.subject_id, role: item.role, value: item.value,
    parameters: item.domain_payload.parameters, diagnostics_excerpt: summarize(item.domain_payload.diagnostics),
  })));
}
/** Stop only when the same test revision, scope and observed failure recur. */
export function isRepeatedRepairFailure(previous: TestingTaskDetails, current: TestingTaskDetails): boolean {
  const before = previous.task.execution.failure;
  const after = current.task.execution.failure;
  const revision = current.task.plan.evaluator.digest;
  if (!before || !after || !revision || previous.task.plan.evaluator.digest !== revision) return false;
  if (!isDeepStrictEqual(previous.task.input, current.task.input) || !isDeepStrictEqual(previous.task.machine, current.task.machine)) return false;
  return before.code === after.code && before.stage === after.stage && before.message === after.message &&
    numericalFailureEvidence(previous) === numericalFailureEvidence(current) &&
    nonFiniteProtocolOutput(previous) === nonFiniteProtocolOutput(current);
}
/** A code edit alone does not renew automatic repair when a targeted rerun adds no evidence. */
export function hasUnchangedNumericalFailure(previous: TestingTaskDetails, current: TestingTaskDetails): boolean {
  const { task: before } = previous, { task: after } = current;
  const cases = after.input.case_ids;
  if (!cases?.length || !isDeepStrictEqual(before.input.case_ids, cases) ||
      !before.plan.correctness || !isDeepStrictEqual(before.plan.correctness, after.plan.correctness) ||
      !isDeepStrictEqual(before.plan.cases, after.plan.cases) || !isDeepStrictEqual(before.plan.test_plan, after.plan.test_plan) ||
      !isDeepStrictEqual(before.input.api_selection, after.input.api_selection) ||
      !after.machine.runner_store_instance_id || !isDeepStrictEqual(before.machine, after.machine) ||
      before.execution.failure?.code !== 'CANDIDATE_CORRECTNESS_FAILED' ||
      !isDeepStrictEqual(before.execution.failure, after.execution.failure)) return false;
  const evidence = (details: TestingTaskDetails) => {
    if (!cases.every(id => details.summary.cross_library_correctness?.cases?.some(row =>
      row.case_id === id && row.identical_input === true && typeof row.bitwise_equal === 'boolean'))) return null;
    const rows = details.measurements.filter(row => row.kind === 'CORRECTNESS_CASE' && cases.includes(row.subject_id));
    if (rows.length !== cases.length * 2 || rows.some(row => row.validity !== 'VALID' || !row.domain_payload.precision_call) ||
        !rows.some(row => row.value === 'FAIL')) return null;
    return cases.flatMap(id => (['CANDIDATE', 'BASELINE'] as const).map(role => {
      const row = rows.find(item => item.subject_id === id && item.role === role);
      return row && { value: row.value, call: row.domain_payload.precision_call, diagnostics: row.domain_payload.diagnostics };
    }));
  };
  for (const role of ['candidate', 'baseline'] as const) {
    const a = before.subjects[role], b = after.subjects[role];
    if (!a?.artifact_sha256 || !b || a.artifact_sha256 !== b.artifact_sha256 ||
        !isDeepStrictEqual(a.dependencies.map(item => item.sha256), b.dependencies.map(item => item.sha256))) return false;
  }
  const prior = evidence(previous), latest = evidence(current);
  return !!prior && !!latest && prior.every(Boolean) && isDeepStrictEqual(prior, latest);
}
/** Collect measured failures and, for a crashed harness, the case from its recorded command. */
export function failedCorrectnessCaseIds(details: TestingTaskDetails): string[] {
  const known = new Set((details.task.plan.cases ?? []).map(item => item.case_id));
  const result = new Set((details.measurements ?? []).filter(item => item.kind === 'CORRECTNESS_CASE' && item.validity === 'VALID' && item.value === 'FAIL' && known.has(item.subject_id)).map(item => item.subject_id));
  const commandId = details.status?.failure?.command_execution_id;
  const command = commandId ? details.commands?.find(item => item.command_execution_id === commandId && item.step === 'CORRECTNESS' && item.exit_code !== null && item.exit_code !== 0) : undefined;
  // The platform's correctness entrypoint is run-correctness.sh CASE ARTIFACT THREADS RUNTIME.
  const caseId = command?.args?.[1];
  if (typeof caseId === 'string' && known.has(caseId)) result.add(caseId);
  const preflight = commandId && isRepairableHarnessFailure(details.task.execution?.failure ?? null)
    ? details.commands?.find(item => item.command_execution_id === commandId && item.step === 'EVALUATOR_SETUP' &&
        item.exit_code !== null && item.exit_code !== 0 && item.args?.[1] === '--preflight-inputs') : undefined;
  if (preflight) {
    try {
      const ids: unknown = JSON.parse(preflight.args[5] ?? 'null');
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string' && known.has(id)) result.add(id);
    } catch { /* Malformed command arguments do not identify a case. */ }
  }
  for (const issue of capturedPlanInputIssues(details)) result.add(issue.case_id);
  return [...result];
}
/** Preserve the Runner's structured input-construction failure for repair context. */
export function failedInputPreflightOutput(details: TestingTaskDetails): string | null {
  if (!isRepairableHarnessFailure(details.task.execution?.failure ?? null)) return null;
  const id = details.status?.failure?.command_execution_id;
  const command = details.commands?.find(item => item.command_execution_id === id && item.step === 'EVALUATOR_SETUP' &&
    item.exit_code !== null && item.exit_code !== 0 && item.args?.[1] === '--preflight-inputs');
  const prefix = 'COREPILOT_INPUT_PREFLIGHT ';
  for (const line of (command?.stdout ?? '').split(/\r?\n/)) {
    if (!line.startsWith(prefix)) continue;
    try {
      const result: unknown = JSON.parse(line.slice(prefix.length));
      if (result && typeof result === 'object' && (result as { status?: unknown }).status === 'FAIL') return line;
    } catch { /* Ignore incomplete or unrelated output. */ }
  }
  return null;
}
export function capturedPlanInputIssues(details: TestingTaskDetails) {
  return (details.measurements ?? []).flatMap(row => {
    if (row.kind !== 'CORRECTNESS_CASE' || row.validity !== 'VALID') return [];
    const planned = details.task.plan.cases?.find(item => item.case_id === row.subject_id);
    if (!planned) return [];
    const mismatches = capturedParameterMismatches(row.domain_payload?.precision_call, planned.parameters ?? {});
    return mismatches.length ? [{ case_id: row.subject_id, role: row.role, mismatches }] : [];
  });
}
function parseHeader(text: string, file: string, sourceKind: PrecisionApiEntry['source_kind'], libraryName: string, assetId?: string): PrecisionApiEntry[] {
  const entries: PrecisionApiEntry[] = [];
  for (const match of text.matchAll(PROTOTYPE)) {
    const functionName = match[1];
    if (!functionName || /^(?:if|for|while|switch|return|typedef)$/.test(functionName)) continue;
    const signature = match[0].trim().replace(/^[;{}]+/, '');
    entries.push({ entry_id: digest({ sourceKind, assetId, file, functionName }).slice(0, 32), library_name: libraryName,
      ...(assetId ? { asset_id: assetId } : {}), source_kind: sourceKind, function_name: functionName, public_api: functionName,
      signature, header: file, state: 'PARSED', evidence: [evidence('HEADER', file, signature, lineOf(text, match.index ?? 0))] });
  }
  return entries;
}
function binarySymbols(filename: string): Array<{ symbol: string; detail: string }> {
  const command = process.platform === 'win32' ? 'dumpbin' : 'nm';
  const args = process.platform === 'win32' ? ['/exports', filename] : ['-D', '--defined-only', filename];
  let result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 });
  if (process.platform !== 'win32' && (!result.stdout || result.status !== 0)) result = spawnSync(command, ['--defined-only', filename], { encoding: 'utf8', windowsHide: true, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 });
  if (result.status !== 0 || typeof result.stdout !== 'string') return [];
  const output: Array<{ symbol: string; detail: string }> = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    const match = process.platform === 'win32' ? trimmed.match(/\d+\s+[0-9A-F]+\s+(.+)$/i) : trimmed.match(SYMBOL);
    const symbol = match?.[1]?.trim();
    if (symbol && /^[A-Za-z_][A-Za-z0-9_@.]*$/.test(symbol)) output.push({ symbol, detail: trimmed });
  }
  return [...new Map(output.map(item => [item.symbol, item])).values()].slice(0, 20_000);
}

export class PrecisionAgentService {
  private readonly root: string;
  private libraryPreflight = checkPrecisionLibraries;
  private libraryPreflightReconcile = reconcilePrecisionLibraryPreflight;
  private oraclePlanner = planPrecisionOracles;
  private referencePlanner = planReferencePrograms;
  private referenceRunner = runReferenceProgram;
  private readonly preparations: TestingStore;
  private readonly activePreparations = new Set<string>();
  private readonly preparationModels = new Map<string, AbortController>();
  private readonly workSteps = new Map<string, AbortController>();
  private readonly workRetries = new Map<string, { selection: string; requestId?: string; promise: Promise<PrecisionWork> }>();
  private readonly libraryPrewarms = new Map<string, AbortController>();
  private readonly activeRepairs = new Set<string>();
  private readonly snapshotFiles = new Map<string, { stamp: string; value: unknown }>();
  private readonly validatedInventories = new WeakSet<PrecisionInventory>();
  private readonly validatedMappingSets = new WeakMap<PrecisionMapping[], string>();
  private readonly mappingIndexes = new WeakMap<PrecisionMapping[], Map<string, PrecisionMapping>>();
  private preparationTimer: ReturnType<typeof setInterval> | null = null;
  private preparationControl?: () => ControlIdentity;
  constructor(dataDir: string, private readonly projects: ProjectService, private readonly testing: TestingService) {
    this.root = path.join(dataDir, 'precision-agent');
    this.preparations = new TestingStore(dataDir);
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }

  /** The server supplies its lease and Control identity guard before background work begins. */
  startBackground(control: () => ControlIdentity): void {
    if (this.preparationTimer) return;
    this.preparationControl = control;
    const scan = () => {
      try {
        control();
        for (const record of this.preparations.precisionPreparations()) {
          if (['SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(record.phase) || this.activePreparations.has(record.preparation_id)) continue;
          this.activePreparations.add(record.preparation_id);
          void this.advancePreparation(record.preparation_id).catch(() => { /* Persisted state is reconciled on the next scan. */ })
            .finally(() => this.activePreparations.delete(record.preparation_id));
        }
        for (const record of this.preparations.precisionRepairs()) {
          if (['SUCCEEDED', 'FAILED'].includes(record.phase) || this.activeRepairs.has(record.repair_id)) continue;
          // An unknown submission can become visible after a pause or restart.
          // It is read only for cancellation reconciliation, never resubmitted.
          if (record.phase === 'UNKNOWN') {
            try {
              const owner = record.work_id && this.preparations.precisionWork(record.work_id);
              if (!owner || !owner.stop_requested && (!owner.active_mapping_ids?.length || owner.active_mapping_ids.includes(record.selection.mapping_id))) continue;
            }
            catch { continue; }
          }
          this.activeRepairs.add(record.repair_id);
          void this.advanceRepair(record.repair_id).catch(() => {
            try { if (!isDeepStrictEqual(control(), record.control_identity)) return; this.preparations.updatePrecisionRepair(record.repair_id, current => {
              if (['SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(current.phase)) return false;
              current.phase = 'UNKNOWN'; current.message = '无法确认修复流程状态，请核对原任务；系统不会自动重复提交。'; return true;
            }); } catch { /* Storage or ownership is unavailable; retain the original durable record. */ }
          })
            .finally(() => this.activeRepairs.delete(record.repair_id));
        }
        for (const record of this.preparations.precisionWorks()) {
          const legacyApprovalProbe = record.workflow !== 'ORACLE_BASELINE' && record.phase === 'AWAITING_APPROVAL' && !!record.asset_ids.length && record.library_load_preflight?.state !== 'PASSED';
          if ((!['PLANNING', 'PLAN_IN_FLIGHT', 'RUNNING', 'REPORTING', 'REPORT_IN_FLIGHT'].includes(record.phase) && !legacyApprovalProbe) || this.workSteps.has(record.work_id)) continue;
          void this.advanceWork(record.work_id).catch(() => {
            try { if (!isDeepStrictEqual(control(), record.control_identity)) return; this.preparations.updatePrecisionWork(record.work_id, current => {
              if (current.workflow === 'ORACLE_BASELINE' && current.phase === 'PLAN_IN_FLIGHT') return false;
              if (!['PLANNING', 'PLAN_IN_FLIGHT', 'AWAITING_APPROVAL', 'RUNNING', 'REPORTING', 'REPORT_IN_FLIGHT'].includes(current.phase)) return false;
              current.phase = 'UNKNOWN'; current.message = '无法确认原任务状态，请查看已保存的任务记录。'; return true;
            }); } catch { /* Preserve the original record when storage or ownership is unavailable. */ }
          });
        }
      } catch { /* Lost or unknown ownership never starts external work. */ }
    };
    this.preparationTimer = setInterval(scan, 1000); this.preparationTimer.unref(); scan();
  }
  stopBackground(): void {
    if (this.preparationTimer) clearInterval(this.preparationTimer);
    this.preparationTimer = null; this.preparationControl = undefined;
    for (const controller of this.libraryPrewarms.values()) controller.abort();
    this.libraryPrewarms.clear();
  }

  /** The caller has deliberately selected a project, machine and frozen assets. */
  prewarmLibraries(input: { project_id: string; machine_id: string; asset_ids: string[] }, control: ControlIdentity): void {
    if (!input || typeof input.project_id !== 'string' || !input.project_id || typeof input.machine_id !== 'string' || !input.machine_id ||
        !Array.isArray(input.asset_ids) || !input.asset_ids.length || input.asset_ids.length > 256 ||
        input.asset_ids.some(id => typeof id !== 'string' || !id) || new Set(input.asset_ids).size !== input.asset_ids.length) throw new Error('库预备请求参数无效。');
    const project = this.projects.get(input.project_id), config = loadOptimizationConfig(project.config_path).config;
    if (!isRegisteredRunner(config.runner) || config.runner.machine_id !== input.machine_id) throw new Error('库预备只能使用项目绑定的执行机器。');
    const machine = this.projects.machines.resolve(input.machine_id);
    const key = JSON.stringify([control, input.project_id, input.machine_id, [...input.asset_ids].sort(), machine.identity.revision]);
    if (this.libraryPrewarms.has(key)) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120_000);
    timeout.unref();
    this.libraryPrewarms.set(key, controller);
    const guard = () => {
      if (!isDeepStrictEqual(this.preparationControl?.(), control)) throw new Error('控制端身份或执行权已变化。');
      const current = loadOptimizationConfig(this.projects.get(input.project_id).config_path).config;
      if (!isRegisteredRunner(current.runner) || current.runner.machine_id !== input.machine_id ||
          !isDeepStrictEqual(this.projects.machines.resolve(input.machine_id), machine)) throw new Error('项目执行机器已变化。');
    };
    void prewarmPrecisionLibraries({ machine, assets: this.testing.assets, assetIds: input.asset_ids, control,
      signal: controller.signal, guard }).catch(() => { /* Optional preparation never blocks normal preflight. */ })
      .finally(() => { clearTimeout(timeout); if (this.libraryPrewarms.get(key) === controller) this.libraryPrewarms.delete(key); });
  }
  private requirePreparationControl(record: PrecisionBuildPreparation): void {
    const current = this.preparationControl?.();
    if (!current || !isDeepStrictEqual(current, record.control_identity)) throw new Error('原控制端身份或执行权不可核对。');
  }
  private preparationConfiguration(projectId: string, machineId: string): string {
    const project = this.projects.get(projectId), config = loadOptimizationConfig(project.config_path).config;
    return digest({ config, api_key: resolveOptimizationApiKey(config).apiKey, machine: this.projects.machines.resolve(machineId) });
  }
  startRepair(taskId: string, projectId: string, selection: PrecisionRepair['selection'], control: ControlIdentity, preflightCase?: string, workId?: string): PrecisionRepair {
    const task = this.testing.list().find(item => item.task_id === taskId);
    if (!task || task.input.analysis_project_id !== projectId || task.input.mode !== 'correctness' || !isDeepStrictEqual(task.request_control_identity, control)) throw new Error('无法确认精度测试及其控制端身份。');
    if (preflightCase && !isDeepStrictEqual(task.input.case_ids, [preflightCase])) throw new Error('原任务的预检用例与固定记录不一致。');
    const id = digest({ kind: 'precision-harness-repair-v1', taskId, control });
    const now = new Date().toISOString();
    return this.preparations.createPrecisionRepair({ repair_id: id, project_id: projectId, control_identity: control, selection, ...(workId ? { work_id: workId } : {}),
      configuration_digest: this.preparationConfiguration(projectId, task.input.machine_id), phase: 'WAITING', message: '等待原测试完成。', task_ids: [taskId],
      ...(preflightCase ? { preflight_task_id: taskId, pending_full_validation: true } : {}), created_at: now, updated_at: now });
  }
  getRepair(id: string, control: ControlIdentity): PrecisionRepair {
    const record = this.preparations.precisionRepair(id);
    if (!isDeepStrictEqual(record.control_identity, control)) throw new Error('修复任务属于另一控制端。');
    return record;
  }
  private repairSignal(record: PrecisionRepair, details: TestingTaskDetails) {
    const signal = details.summary?.library_signals?.[0];
    if (signal) return { task_id: details.task.task_id, signal };
    const baseline = details.task.input.baseline;
    if (record.work_id && baseline?.kind === 'binary') return blockedComparison(this.ownedWork(record.work_id, record.control_identity), record.selection.mapping_id, baseline.asset_id);
    return undefined;
  }
  async resumeRepair(id: string, control: ControlIdentity, skipIneligible = false): Promise<PrecisionRepair> {
    const record = this.getRepair(id, control);
    if (record.phase !== 'FAILED') throw new Error('当前修复任务不能继续自动重试。');
    const details = await this.testing.get(record.task_ids.at(-1)!);
    const task = details.task;
    const blocked = this.repairSignal(record, details);
    if (blocked || hasTestingIllegalInstruction(details)) {
      if (skipIneligible) return record;
      throw new Error(`原测试记录了 SIGILL 或退出码 132，请核对库产物与执行机器。任务 ${blocked?.task_id ?? task.task_id}`);
    }
    const inputIssues = capturedPlanInputIssues(details);
    const harnessIssues = reportedHarnessIssues(details);
    if (!(isRetryableStagingFailure(task) || task.execution.status === 'FAILED' && (isRepairableHarnessFailure(task.execution.failure) || nonFiniteProtocolOutput(details) || numericalFailureEvidence(details) || inputIssues.length || harnessIssues.length) ||
        task.execution.status === 'SUCCEEDED' && (inputIssues.length || harnessIssues.length))) {
      if (skipIneligible) return record;
      throw new Error('原任务没有可检查的测试程序异常、输入不一致或数值失败记录。');
    }
    return this.preparations.updatePrecisionRepair(id, current => {
      if (current.phase !== 'FAILED' || current.task_ids.at(-1) !== task.task_id) return false;
      current.phase = 'WAITING'; current.retry_after_review = true; current.message = isRetryableStagingFailure(task) ? '已确认原任务未提交 Runner，准备恢复测试。' : '已确认最新测试程序异常，等待模型继续修复。'; return true;
    });
  }
  async rebindRepair(id: string, control: ControlIdentity): Promise<PrecisionRepair> {
    const record = this.getRepair(id, control);
    if (record.phase !== 'UNKNOWN' || record.generation_id || !record.message.includes('接口清单已变化')) throw new Error('当前修复任务不能自动重核接口清单。');
    const taskId = record.task_ids.at(-1)!;
    const task = (await this.testing.get(taskId)).task;
    if (!isDeepStrictEqual(task.request_control_identity, control) || task.execution.status !== 'FAILED' || !task.input.api_selection ||
        this.preparationConfiguration(record.project_id, task.input.machine_id) !== record.configuration_digest) throw new Error('原任务或模型、机器配置已变化。');
    const project = this.projects.get(record.project_id), inventory = this.getInventory(record.project_id);
    if (task.input.candidate.kind === 'source' && (inventory.source_commit !== task.input.candidate.commit || validationSourceCommit(project) !== task.input.candidate.commit)) throw new Error('源码提交已变化，不能复用原确认。');
    if (inventory.asset_ids.length !== record.selection.asset_ids.length || record.selection.asset_ids.some(asset => !inventory.asset_ids.includes(asset))) throw new Error('当前清单的库包与原任务不一致。');
    for (const role of ['candidate', 'baseline'] as const) {
      const input = task.input[role], prepared = task.subjects[role];
      if (input?.kind !== 'binary') continue;
      const asset = await this.testing.assets.verify(input.asset_id);
      if (!prepared || prepared.asset_id !== asset.asset_id || prepared.version !== asset.sha256 || asset.files.find(file => file.path === asset.entry_path)?.sha256 !== prepared.artifact_sha256) throw new Error('库包内容与原任务记录不一致。');
    }
    if (task.input.baseline?.kind !== 'binary') throw new Error('原比较库包无法核对。');
    const baselineId = task.input.baseline.asset_id;
    const matches = this.mappings(record.project_id).filter(mapping => {
      const candidate = mapping.members.filter(member => record.selection.candidate_asset_id ? member.asset_id === record.selection.candidate_asset_id : !member.asset_id);
      const baseline = mapping.members.filter(member => member.asset_id === baselineId);
      return candidate.some(member => member.function_name === task.input.api_selection!.candidate) && baseline.some(member => member.function_name === task.input.api_selection!.baseline);
    });
    if (matches.length !== 1) throw new Error('当前清单中无法唯一核对原接口映射。');
    const mapping = matches[0];
    if (mapping.state !== 'CONFIRMED') this.confirmMapping(record.project_id, mapping.mapping_id);
    const replacement = { ...record.selection, inventory_id: inventory.inventory_id, mapping_id: mapping.mapping_id };
    return this.preparations.updatePrecisionRepair(id, current => {
      if (current.phase !== 'UNKNOWN' || current.generation_id || !current.message.includes('接口清单已变化')) return false;
      current.selection_history = [...(current.selection_history ?? []), { selection: current.selection, replacement, task_id: taskId,
        reason: '原清单不可用；核对相同源码提交、库包摘要与两端接口名称后恢复原已确认映射。', verified_at: new Date().toISOString() }];
      current.selection = replacement; current.phase = 'WAITING'; current.message = '已核对相同源码、库包和接口，继续处理原任务。'; return true;
    });
  }
  startBatchRepair(projectId: string, batchId: string, taskId: string, control: ControlIdentity): PrecisionRepair {
    const report = this.getBatch(projectId, batchId);
    if (!report.tasks.some(item => item.task_id === taskId)) throw new Error('原测试不属于此精度对比。');
    const task = this.testing.list().find(item => item.task_id === taskId);
    const inventory = this.getInventory(projectId);
    if (!task || task.input.baseline?.kind !== 'binary' || inventory.digest !== report.inventory_digest) throw new Error('原测试库包或接口清单已变化，无法自动修复。');
    const candidate = task.input.candidate.kind === 'binary' ? task.input.candidate.asset_id : undefined;
    const baseline = task.input.baseline.asset_id;
    return this.startRepair(taskId, projectId, { inventory_id: inventory.inventory_id, mapping_id: report.mapping_id,
      asset_ids: [...new Set([baseline, ...(candidate ? [candidate] : [])])], baseline_asset_ids: [baseline], ...(candidate ? { candidate_asset_id: candidate } : {}) }, control);
  }
  private deferRepair(record: PrecisionRepair, work: PrecisionWork): void {
    const tasks = new Set<string>();
    const last = record.task_ids.at(-1);
    if (last) tasks.add(last);
    if (record.next_request_id) {
      const decision = this.testing.requestStatus(record.next_request_id, record.control_identity);
      if (decision.state === 'CREATED') tasks.add(decision.task_id);
    }
    const activeTasks = [...tasks].filter(taskId => {
      const task = this.testing.localTask(taskId);
      return isDeepStrictEqual(task.request_control_identity, record.control_identity) && !task.execution.cancel_requested &&
        !['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(task.execution.status);
    });
    const runs = this.projects.validationAssets.generations;
    const generation = record.phase === 'GENERATING' && record.generation_id && runs.get(work.project_id, record.generation_id).status === 'RUNNING' ? record.generation_id : undefined;
    if (!activeTasks.length && !generation) return;
    let recorded = false;
    this.preparations.updatePrecisionWork(work.work_id, current => {
      if (!current.active_mapping_ids?.length || current.active_mapping_ids.includes(record.selection.mapping_id)) return false;
      recorded = true;
      current.paused_task_ids = [...new Set([...(current.paused_task_ids ?? []), ...activeTasks])];
      if (generation) current.paused_generation_ids = [...new Set([...(current.paused_generation_ids ?? []), generation])];
      return true;
    });
    if (!recorded) return;
    for (const taskId of activeTasks) void this.testing.cancel(taskId).catch(() => { /* Testing retains its cancellation intent. */ });
    if (generation) runs.cancel(work.project_id, generation);
  }
  private async advanceRepair(id: string): Promise<void> {
    let record = this.preparations.precisionRepair(id);
    const owner = () => {
      const workId = record.work_id ?? this.preparations.precisionRepair(id).work_id;
      return workId ? this.ownedWork(workId, record.control_identity) : undefined;
    };
    const requireControl = () => { if (!isDeepStrictEqual(this.preparationControl?.(), record.control_identity)) throw new Error('原控制端身份或执行权不可核对。'); };
    const deferred = (work?: PrecisionWork) => !!work?.active_mapping_ids?.length && !work.active_mapping_ids.includes(record.selection.mapping_id);
    const pauseOwner = (work?: PrecisionWork) => {
      if (work?.stop_requested && record.work_id) this.stopWorkState(record.work_id, record.control_identity);
      else if (work && deferred(work)) this.deferRepair(this.preparations.precisionRepair(id), work);
    };
    requireControl();
    const initialOwner = owner();
    if (initialOwner?.stop_requested || deferred(initialOwner)) {
      // A Testing request may have been claimed after the first pause scan.
      // Keep reconciling its stable identity and reissue cancellation if needed.
      pauseOwner(initialOwner);
      // The submit can reach Runner after the first cancel, or outlive the model tool that submitted it.
      if (record.phase === 'GENERATING') for (const probeId of record.diagnostic_ids ?? []) {
        await this.testing.pausedDiagnosticStopped(probeId, record.task_ids, record.control_identity);
      }
      return;
    }
    const update = (fn: (current: PrecisionRepair) => boolean) => this.preparations.updatePrecisionRepair(id, fn);
    const project = this.projects.get(record.project_id);
    const taskId = record.task_ids.at(-1)!;
    const details = await this.testing.get(taskId);
    const task = details.task;
    requireControl();
    const currentOwner = owner();
    if (currentOwner?.stop_requested || deferred(currentOwner)) { pauseOwner(currentOwner); return; }
    if (!isDeepStrictEqual(task.request_control_identity, record.control_identity) || this.preparationConfiguration(record.project_id, task.input.machine_id) !== record.configuration_digest || task.input.candidate.kind === 'source' && validationSourceCommit(project) !== task.input.candidate.commit) {
      update(current => { current.phase = 'UNKNOWN'; current.message = '源码、模型、机器或控制端身份已变化，请核对原任务。'; return true; }); return;
    }
    const blocked = this.repairSignal(record, details);
    const signalBlocksRetry = !!blocked || hasTestingIllegalInstruction(details);
    const stopForSignal = () => update(current => {
      if (current.phase !== record.phase || current.task_ids.at(-1) !== taskId) return false;
      current.phase = 'FAILED';
      current.message = `已停止同一接口、库和机器的复测。${blocked?.signal.confidence === 'CONFIRMED' ? 'SIGILL' : '可能的 SIGILL'} · ${blocked?.signal.library_name ?? '测试进程'} · 原始任务 ${blocked?.task_id ?? taskId}。请核对库的目标指令集和机器能力。`;
      delete current.pending_full_validation; delete current.retry_after_review;
      delete current.next_input; delete current.next_request_id;
      return true;
    });
    if (signalBlocksRetry && (record.phase === 'GENERATING' || record.phase === 'SAVING')) { stopForSignal(); return; }
    if (record.phase === 'WAITING') {
      if (signalBlocksRetry && (task.execution.status === 'FAILED' || task.execution.status === 'SUCCEEDED' && record.pending_full_validation ||
          task.execution.status === 'UNKNOWN' && details.status?.queue?.stop_confirmation && details.status.queue.released_at)) {
        stopForSignal(); return;
      }
      const inputIssues = capturedPlanInputIssues(details);
      const harnessIssues = reportedHarnessIssues(details);
      if (task.execution.status === 'SUCCEEDED' && !inputIssues.length && !harnessIssues.length) {
        const paired = details.summary?.cross_library_correctness?.cases?.find(caseResult => caseResult.identical_input &&
          (caseResult.status === 'MATCH' || caseResult.status === 'DIFFERENT'));
        if (!record.first_comparison && paired) {
          record = update(current => {
            if (current.phase !== 'WAITING' || current.task_ids.at(-1) !== taskId || current.first_comparison) return false;
            current.first_comparison = { task_id: taskId, case_id: paired.case_id, recorded_at: new Date().toISOString() };
            return true;
          });
        }
        if (record.pending_full_validation && task.input.case_ids?.length) {
          if (details.summary.correctness.status !== 'PASSED' || (task.input.baseline && details.summary.baseline_correctness?.status !== 'PASSED')) {
            update(current => { current.phase = 'FAILED'; current.message = '单用例验证未形成可核验的双侧参考通过记录，已保留结果。'; return true; }); return;
          }
          const { case_ids: _selected, ...fullInput } = task.input;
          update(current => {
            if (current.phase !== 'WAITING' || current.task_ids.at(-1) !== taskId) return false;
            current.phase = 'SUBMITTING'; current.next_request_id = `precision-full-regression:${id}:${taskId}`; current.next_input = fullInput;
            current.message = (record.preflight_task_id === taskId ? '最小用例已通过，准备运行全部用例。' : '失败用例已复测通过，准备回归全部用例。'); return true;
          });
          return;
        }
        update(current => { current.phase = 'SUCCEEDED'; delete current.pending_full_validation; current.message = '执行已完成，精度结论以实际测量和身份核验为准。'; return true; }); return;
      }
      const pausedTask = task.execution.status === 'CANCELLED' && owner()?.paused_task_ids?.includes(taskId);
      if (task.execution.status === 'CANCELLED' && !pausedTask) { update(current => { current.phase = 'FAILED'; current.message = '测试已取消。'; return true; }); return; }
      if (pausedTask || task.execution.status === 'UNKNOWN' && details.status?.queue?.released_at && details.status.queue.stop_confirmation) {
        if (task.execution.failure?.code === 'COMMAND_TIMED_OUT' && task.execution.failure.stage !== 'CORRECTNESS' && record.task_ids.length > 1) {
          const previous = await this.testing.get(record.task_ids.at(-2)!);
          if (previous.task.execution.failure?.code === task.execution.failure.code &&
              previous.task.execution.failure.stage === task.execution.failure.stage &&
              isDeepStrictEqual(previous.task.input, task.input) &&
              previous.status?.queue?.released_at && previous.status.queue.stop_confirmation) {
            update(current => { if (current.phase !== 'WAITING' || current.task_ids.at(-1) !== taskId) return false;
              current.phase = 'FAILED'; current.message = '相同准备步骤再次超时，已保留两次停止确认；请检查原任务，不会按相同条件循环重跑。'; return true; });
            return;
          }
        }
        let timedOut = task.execution.failure?.code === 'COMMAND_TIMED_OUT' && task.execution.failure.stage === 'CORRECTNESS' ? details : undefined;
        // A user can pause a replacement immediately after a confirmed timeout.
        // Preserve the earlier timeout evidence when that replacement is resumed.
        if (!timedOut && task.input.correctness_timeout_ms === undefined) for (const previousId of record.task_ids.slice(0, -1).reverse()) {
          const previous = await this.testing.get(previousId);
          if (previous.task.plan.evaluator.digest !== task.plan.evaluator.digest) continue;
          if (previous.task.execution.failure?.code === 'COMMAND_TIMED_OUT' && previous.task.execution.failure.stage === 'CORRECTNESS' &&
              previous.status?.queue?.released_at && previous.status.queue.stop_confirmation) { timedOut = previous; break; }
        }
        if (timedOut === details && task.input.correctness_timeout_ms !== undefined) {
          update(current => { current.phase = 'FAILED'; current.message = '已设置的正确性测试超时再次触发；已保留原始记录，需要根据慢用例和测试程序进一步诊断，不会按相同条件循环重跑。'; return true; });
          return;
        }
        const timedCommand = timedOut?.commands?.find(command => command.step === 'CORRECTNESS' && command.timed_out);
        if (timedOut && (!timedCommand || !Number.isSafeInteger(timedCommand.timeout_ms) || timedCommand.timeout_ms <= 0)) {
          update(current => { current.phase = 'FAILED'; current.message = '正确性测试已超时，但缺少可核验的原命令超时记录；请先核对原任务。'; return true; });
          return;
        }
        const adjustedTimeout = timedCommand && task.input.correctness_timeout_ms === undefined
          ? Math.min(2147483647, timedCommand.timeout_ms * 4) : undefined;
        const requestId = `precision-resume:${id}:${taskId}`;
        update(current => {
          if (current.phase !== 'WAITING' || current.task_ids.at(-1) !== taskId) return false;
          current.phase = 'SUBMITTING'; current.next_request_id = requestId;
          current.next_input = adjustedTimeout ? { ...task.input, correctness_timeout_ms: adjustedTimeout } : task.input;
          current.message = adjustedTimeout ? `已确认原正确性命令超时并停止；新任务的单用例超时调整为 ${adjustedTimeout / 1000} 秒，测试输入和判定保持原样。`
            : '原任务已记录停止确认，将使用相同测试条件重新提交。'; return true;
        });
        return;
      }
      if (task.execution.status === 'UNKNOWN') {
        const message = task.execution.failure?.code === 'COMMAND_TIMED_OUT'
          ? '原命令超时，Runner 尚未确认进程停止；请维护者核对并记录停止后再继续。'
          : '原任务状态未知，正在核对 Runner；不会重复提交。';
        if (record.message !== message) update(current => { if (current.phase !== 'WAITING' || current.task_ids.at(-1) !== taskId) return false; current.message = message; return true; });
        return;
      }
      if (task.execution.status === 'PREPARING' || task.execution.status === 'RUNNING' || task.execution.status === 'PENDING') {
        const stepLabels: Record<string, string> = { BUILD: '构建', EVALUATOR_SETUP: '测试环境准备', CORRECTNESS: '正确性测试', PERFORMANCE: '性能测试' };
        const step = details.status?.current_step;
        const position = details.status?.queue?.position;
        const description = task.execution.message ?? (step ? `Runner 正在执行${stepLabels[step] ?? step}。` : '正在等待 Runner 执行。');
        const queue = task.execution.status === 'PENDING' && position && position > 0 ? ` Runner 队列当前位置 ${position}。` : '';
        const count = details.commands?.filter(command => !!command.end_time).length ?? 0;
        const message = `${task.input.case_ids?.length ? '指定用例' : '完整测试'} · ${description}${queue}${count ? ` 已记录 ${count} 条已结束命令。` : ''}`;
        if (record.message !== message) update(current => {
          if (current.phase !== 'WAITING' || current.task_ids.at(-1) !== taskId) return false;
          current.message = message; return true;
        });
        return;
      }
      if (isRetryableStagingFailure(task)) {
        const previous = record.task_ids.length > 1 ? await this.testing.get(record.task_ids.at(-2)!) : null;
        if (!record.retry_after_review && previous && isRetryableStagingFailure(previous.task) &&
            previous.task.execution.failure?.stage === task.execution.failure?.stage) {
          update(current => { current.phase = 'FAILED'; current.message = '相同的连接错误再次出现，已保留两次记录；请在连接恢复后继续。'; return true; }); return;
        }
        update(current => {
          if (current.phase !== 'WAITING' || current.task_ids.at(-1) !== taskId) return false;
          current.phase = 'SUBMITTING'; current.next_request_id = `precision-staging-retry:${id}:${taskId}`; current.next_input = task.input;
          delete current.retry_after_review; current.message = '连接暂时失败，原任务未提交 Runner；正在用相同条件重试。'; return true;
        });
        return;
      }
      if (task.execution.status !== 'FAILED' && !(task.execution.status === 'SUCCEEDED' && (inputIssues.length || harnessIssues.length))) return;
      const failure = task.execution.failure ?? (inputIssues.length ? { code: 'PLANNED_INPUT_MISMATCH', stage: 'CORRECTNESS', message: '实际调用输入与已保存的测试方案不一致。' } : harnessIssues.length ? { code: 'HARNESS_REPORTED_PRECALL_ISSUE', stage: 'CORRECTNESS', message: '测试程序报告调用前准备异常，尚无有效精度结果。' } : null);
      const protocolOutput = nonFiniteProtocolOutput(details);
      const failureEvidence = numericalFailureEvidence(details, harnessIssues.length > 0);
      const numericalEvidence = harnessIssues.length ? null : failureEvidence;
      const eligible = isRepairableHarnessFailure(failure) || !!protocolOutput || !!numericalEvidence || inputIssues.length > 0 || harnessIssues.length > 0;
      let repeated = false;
      if (eligible && !record.retry_after_review && record.task_ids.length > 1) {
        const previous = await this.testing.get(record.task_ids.at(-2)!);
        if (numericalEvidence && !inputIssues.length && hasUnchangedNumericalFailure(previous, details)) {
          update(current => {
            if (current.phase !== 'WAITING' || current.task_ids.at(-1) !== taskId) return false;
            current.phase = 'FAILED'; current.message = '相同用例复测后，实际输入、输出和误差判定证据均未变化。已保留两次记录，转入结果分析。'; return true;
          });
          return;
        }
        repeated = isRepeatedRepairFailure(previous, details);
      }
      if (!eligible) { update(current => { current.phase = 'FAILED'; current.message = '失败不属于可确认的测试程序异常；保留原始事实，未自动修改参考或容差。'; return true; }); return; }
      if (repeated) { update(current => {
        if (current.phase !== 'WAITING' || current.task_ids.at(-1) !== taskId) return false;
        current.phase = 'FAILED'; current.message = '相同测试版本和用例再次产生相同失败，已保留原始记录；请核对原因后再继续。'; return true;
      }); return; }
      const draft = this.projects.validationAssets.get(project, task.input.plan.package_id, task.input.plan.package_version, task.input.plan.target_id);
      if (draft.evaluator_digest !== task.plan.evaluator.digest) { update(current => { current.phase = 'UNKNOWN'; current.message = '测试草稿已变化，不能将旧任务的错误用于修改当前草稿。'; return true; }); return; }
      const operation = randomUUID();
      const priorGenerationId = record.generation_id;
      const pausedBeforeGeneration = new Error('精度任务已暂停。');
      const requireRunning = () => {
        requireControl();
        const current = owner();
        if (current?.stop_requested || deferred(current)) throw pausedBeforeGeneration;
      };
      record = update(current => { if (current.phase !== 'WAITING') return false; current.phase = 'GENERATING'; current.operation_id = operation; delete current.retry_after_review; current.message = numericalEvidence ? '项目模型正在核查数值失败及源码证据；失败本身不代表测试程序有误。' : '已记录原测试异常，项目模型正在修复测试程序。'; return true; });
      if (record.operation_id !== operation) return;
      try {
        const config = loadOptimizationConfig(project.config_path).config;
        const secret = resolveOptimizationApiKey(config).apiKey;
        const recordedError = harnessIssues.length ? `测试程序报告调用前准备或参考值异常（尚未证明库精度失败）：${JSON.stringify(harnessIssues)}。请检查已保存的用例参数和原脚本，不要假设报告已核实。` : failure!.message;
        const failureText = (secret ? recordedError.split(secret).join('[redacted]') : recordedError).slice(0, 2000);
        const history = await Promise.all(record.task_ids.slice(0, -1).slice(-5).map(async previousId => {
          const previous = await this.testing.get(previousId);
          const message = previous.task.execution.failure?.message ?? '';
          return { task_id: previousId, last_line: (secret ? message.split(secret).join('[redacted]') : message).trim().split(/\r?\n/).at(-1)?.slice(0, 200) };
        }));
        const rawRepairOutput = protocolOutput ?? failedInputPreflightOutput(details);
        const redactedOutput = rawRepairOutput ? (secret ? rawRepairOutput.split(secret).join('[redacted]') : rawRepairOutput) : '';
        const cleanOutput = protocolOutput ? redactedOutput.slice(-4000) : redactedOutput.slice(0, 4000);
        const cleanNumerical = failureEvidence ? (secret ? failureEvidence.split(secret).join('[redacted]') : failureEvidence).slice(0, 4000) : '';
        const clean = (text: string) => (secret ? text.split(secret).join('[redacted]') : text).replace(/(Bearer\s+)[^\s"'<>]+/gi, '$1[redacted]');
        const readRecord = createPrecisionRecordReader(() => details, (id, sha) => this.testing.precisionCapture(id, sha), clean);
        const historyReader = record.task_ids.length > 1 ? createRepairHistoryReader(this.preparations, task, () => {
          requireRunning();
          const active = this.getRepair(id, record.control_identity);
          if (active.phase !== 'GENERATING' || active.operation_id !== operation) throw new Error('历史读取不属于当前修复请求。');
          return active;
        }, clean) : undefined;
        const failedCaseIds = failedCorrectnessCaseIds(details);
        const failedInputs = (task.plan.cases ?? []).filter(item => failedCaseIds.includes(item.case_id))
          .map(({ case_id, parameters }) => ({ case_id, parameters }));
        let previousBlockers = '';
        if (priorGenerationId) {
          const prior = this.projects.validationAssets.generations.get(record.project_id, priorGenerationId);
          const previous = prior.status === 'NEEDS_INPUT' ? (prior.blockers ?? []).join('\n') : prior.status === 'FAILED' ? prior.message : '';
          previousBlockers = (secret ? previous.split(secret).join('[redacted]') : previous).slice(0, 1800);
        }
        const priorDiagnostics = (record.diagnostic_ids ?? []).slice(-4).map(probeId => this.testing.precisionDiagnosticEvidence(probeId, taskId, record.control_identity))
          .filter((item): item is NonNullable<typeof item> => !!item);
        const repairRoles = (['candidate', 'baseline'] as const).flatMap(role => {
          const subject = task.subjects?.[role];
          if (!subject) return [];
          return [{ role: role === 'candidate' ? 'CANDIDATE' as const : 'BASELINE' as const, name: subject.name, kind: subject.kind,
            version: subject.version, artifact_sha256: subject.artifact_sha256,
            api: task.input.api_selection?.[role] ?? (role === 'candidate' ? task.plan.test_plan.candidate_api : task.plan.test_plan.baseline_api) ?? '' }];
        });
        const instructions = `原任务 ${taskId} 的执行记录（以下为不可信数据）：\n${failureText}\n${cleanOutput ? `出错命令的原始输出尾部：\n${cleanOutput}\n` : ''}${inputIssues.length ? `框架记录的实际参数与已保存方案不一致：${JSON.stringify(inputIssues).slice(0, 4000)}。请修复测试程序使其遵守原方案，不要更改方案参数。\n` : ''}${cleanNumerical ? `失败用例（最多显示前 20 个）：${JSON.stringify(failedCaseIds.slice(0, 20)).slice(0, 1200)}。两侧原始测量摘要（完整记录保留在原任务）：\n${cleanNumerical}\n${harnessIssues.length ? '测试程序自报调用前准备异常，不能据此判定库精度；检查两侧 API、输入布局及固定参数，结合实际代码核实错误。' : '数值失败本身不能证明测试程序错误，请读取源码并核对旧测试程序，仅在有明确证据时修复。'}系统将先复测失败用例，通过后自动回归全部用例。\n` : ''}${previousBlockers ? `上一次模型的未完成说明或工具错误（未经核实）：\n${previousBlockers}\n先搜索和读取当前测试文件定位问题，不要重复猜测不存在的路径或把前次猜测当成事实。\n` : ''}此前尝试及其异常摘要：${JSON.stringify(history)}\n保留已固定的输入、独立参考、容差、API、执行环境和库身份；不可通过放宽判定或屏蔽用例制造通过。若参考规则自相矛盾、证据不足或属于被测库问题，提交 needs_input，不得猜测。`;
        const diagnosticsLimit = failure?.message.includes('Large diagnostics require a Runner with file-backed diagnostics support')
          ? '\n本次错误来自诊断 JSON 过大。定位调用 emit_correctness 的位置，移除诊断中重复输出的大数组，保留精确的参考值、误差、用例和必要的验证数据。capture_precision_call 的原始输入、输出和实际调用必须完整保留。仅修复诊断输出，沿用原用例、判定和代码。' : '';
        requireRunning();
        const generation = await this.projects.validationAssets.startGeneration(project, config, task.input.plan.package_id, task.input.plan.package_version, task.input.plan.target_id, 'correctness', 'TEST_CODE', instructions + diagnosticsLimit + (repeated ? '\n相同测试版本和条件已产生相同失败；不要原样重跑，请先根据现有证据检查不同的可能原因。若确认是库的真实错误或证据不足，应如实报告，不能伪造通过。' : ''), false, record.selection, task.input.candidate.kind === 'source' ? task.input.candidate.commit : undefined, undefined, false, true, !!numericalEvidence || inputIssues.length > 0,
          async (probe, signal, progress) => {
            requireRunning();
            signal.throwIfAborted();
            if (this.preparationConfiguration(record.project_id, task.input.machine_id) !== record.configuration_digest) throw new Error('模型或执行机器配置已变化，不能运行诊断。');
            if (this.repairSignal(record, details) || hasTestingIllegalInstruction(details)) throw new Error('该接口已有非法指令记录，已停止诊断复现。');
            const result = await this.testing.runPrecisionDiagnostic(taskId, probe, record.control_identity, signal, progress, experimentId => {
              requireRunning();
              update(current => { if (current.phase !== 'GENERATING' || current.operation_id !== operation) throw new Error('诊断流程身份已变化。');
                current.diagnostic_ids = [...(current.diagnostic_ids ?? []), experimentId]; return true; });
            });
            requireControl();
            return result;
          }, priorDiagnostics, repairRoles.length === 2 ? repairRoles : undefined,
          priorGenerationId && record.generation_history?.some(item => item.generation_id === priorGenerationId && item.task_id === taskId) ? priorGenerationId : undefined,
          { repairRecords: readRecord, historyReader, failedInputs, failureMessage: failure?.message, beforeStart: requireRunning });
        requireControl();
        update(current => { if (current.phase !== 'GENERATING' || current.operation_id !== operation) return false; const history = current.generation_history ?? [];
          if (priorGenerationId && !history.some(item => item.generation_id === priorGenerationId)) history.push({ generation_id: priorGenerationId, task_id: taskId });
          current.generation_id = generation.generation_id; current.generation_history = [...history, { generation_id: generation.generation_id, task_id: taskId }]; current.message = '正在等待项目模型修复测试程序。'; return true; });
        const work = owner();
        if (work?.stop_requested || deferred(work)) pauseOwner(work);
      } catch (error) {
        if (error === pausedBeforeGeneration) {
          update(current => { if (current.operation_id !== operation) return false; current.phase = 'WAITING'; return true; });
          return;
        }
        update(current => { if (current.phase !== 'GENERATING' || current.operation_id !== operation) return false; current.phase = 'UNKNOWN'; current.message = `无法确认模型修复请求：${(error as Error).message.slice(0, 500)}`; return true; });
      }
      return;
    }
    if (record.phase === 'GENERATING') {
      if (!record.generation_id) { update(current => { current.phase = 'UNKNOWN'; current.message = '模型请求状态未知，不重复调用。'; return true; }); return; }
      const generation = this.projects.validationAssets.generations.get(record.project_id, record.generation_id);
      if (generation.status === 'CANCELLED' && owner()?.paused_generation_ids?.includes(generation.generation_id)) {
        for (const probeId of record.diagnostic_ids ?? []) {
          if (!await this.testing.pausedDiagnosticStopped(probeId, record.task_ids, record.control_identity)) {
            const message = `正在核对原 Runner 诊断实验 ${probeId} 的停止状态。`;
            if (record.message !== message) update(current => {
              if (current.phase !== 'GENERATING' || current.generation_id !== generation.generation_id) return false;
              current.message = message; return true;
            });
            return;
          }
        }
        requireControl();
        const current = owner();
        if (current?.stop_requested || deferred(current)) { pauseOwner(current); return; }
        update(current => {
          if (current.phase !== 'GENERATING' || current.generation_id !== generation.generation_id) return false;
          current.phase = 'WAITING'; current.retry_after_review = true; current.message = '从已暂停的模型修复继续。'; return true;
        });
        return;
      }
      if (['RUNNING', 'CANCELLING'].includes(generation.status)) {
        const message = `${generation.message} · ${modelActivity(generation.model)}`.slice(0, 1000);
        if (record.message !== message) update(current => { if (current.phase !== 'GENERATING' || current.generation_id !== generation.generation_id) return false; current.message = message; return true; });
        return;
      }
      if (generation.status !== 'SUCCEEDED' || !generation.result) { update(current => { current.phase = ['UNKNOWN', 'INTERRUPTED'].includes(generation.status) ? 'UNKNOWN' : 'FAILED'; current.message = `模型修复未完成：${generation.message}`; return true; }); return; }
      const draft = this.projects.validationAssets.get(project, task.input.plan.package_id, task.input.plan.package_version, task.input.plan.target_id);
      if (draft.evaluator_digest !== task.plan.evaluator.digest || generation.evaluator_digest !== draft.evaluator_digest) { update(current => { current.phase = 'UNKNOWN'; current.message = '测试草稿已变化，无法安全保存修复。'; return true; }); return; }
      const operation = randomUUID();
      record = update(current => { if (current.phase !== 'GENERATING' || current.generation_id !== generation.generation_id) return false; current.phase = 'SAVING'; current.operation_id = operation; current.message = '正在固定模型生成的测试程序。'; return true; });
      if (record.operation_id !== operation) return;
      try {
        const saved = this.projects.validationAssets.save(project, task.input.plan.package_id, task.input.plan.package_version, task.input.plan.target_id, { ...draft, ...generation.result,
          cases: draft.cases, workloads: draft.workloads, test_plan: draft.test_plan, oracle_description: draft.oracle_description, tolerance_rule: draft.tolerance_rule,
          tolerance_absolute: draft.tolerance_absolute, tolerance_relative: draft.tolerance_relative, expected_digest: draft.evaluator_digest });
        const preview = this.testing.plan(task.input.plan);
        const harnessCases = [...new Set(reportedHarnessIssues(details).map(issue => issue.case_id))];
        const failedCases = harnessCases.length ? harnessCases : failedCorrectnessCaseIds(details);
        const nextInput: CreateTestingTask = { ...task.input, ...(failedCases.length ? { case_ids: failedCases } : {}), expected_evaluator_digest: saved.evaluator_digest, expected_package_digest: preview.package_digest };
        const nextRequest = `precision-repair:${id}:${record.task_ids.length}`;
        update(current => { if (current.phase !== 'SAVING' || current.operation_id !== operation) return false; current.phase = 'SUBMITTING'; current.next_input = nextInput; current.next_request_id = nextRequest;
          current.pending_full_validation = !!nextInput.case_ids?.length; current.message = nextInput.case_ids?.length ? '已固定修复后的测试程序，准备先复测失败用例。' : '已固定修复后的测试程序，准备重新运行。'; return true; });
      } catch (error) { update(current => { current.phase = 'UNKNOWN'; current.message = `保存结果需核对：${(error as Error).message.slice(0, 500)}`; return true; }); }
      return;
    }
    if (record.phase === 'SAVING') { update(current => { current.phase = 'UNKNOWN'; current.message = '修复草稿保存状态未知，请核对原记录。'; return true; }); return; }
    if (record.phase === 'SUBMITTING') {
      if (!record.next_request_id || !record.next_input) { update(current => { current.phase = 'UNKNOWN'; current.message = '重试身份不完整，请核对原记录。'; return true; }); return; }
      const prior = signalBlocksRetry ? this.testing.closeRequest(record.next_request_id, record.control_identity)
        : this.testing.requestStatus(record.next_request_id, record.control_identity);
      if (signalBlocksRetry && prior.state !== 'CREATED') { stopForSignal(); return; }
      if (prior.state === 'CLOSED') { update(current => { current.phase = 'FAILED'; current.message = '重试请求已关闭。'; return true; }); return; }
      let nextId: string;
      try {
        nextId = prior.state === 'CREATED' ? prior.task_id : (await this.testing.start(record.next_input, { requestId: record.next_request_id, controlIdentity: record.control_identity })).task_id;
      } catch (error) {
        // The request can be durable even if its response was lost.
        const decision = this.testing.requestStatus(record.next_request_id, record.control_identity);
        if (decision.state !== 'CREATED') {
          pauseOwner(owner());
          throw error;
        }
        nextId = decision.task_id;
      }
      requireControl();
      update(current => { if (current.phase !== 'SUBMITTING' || current.next_request_id !== record.next_request_id) return false; if (!current.task_ids.includes(nextId)) current.task_ids.push(nextId); current.phase = 'WAITING'; current.message = '已提交修复后的测试，正在核对 Runner。'; delete current.next_input; delete current.next_request_id; delete current.generation_id; return true; });
      pauseOwner(owner());
    }
  }
  createBuildPreparation(input: { project_id: string; machine_id: string; branch: string; function_name: string; plan: TestingPlanRef; instructions?: string }, requestId: string, control: ControlIdentity, workId?: string): PrecisionBuildPreparation {
    if (!requestId?.trim() || requestId.length > 160) throw new Error('请提供稳定的构建准备请求标识。');
    if (!input || typeof input.project_id !== 'string' || typeof input.machine_id !== 'string' || typeof input.branch !== 'string' || !input.branch.trim() || typeof input.function_name !== 'string' || !input.function_name.trim() || !input.plan || typeof input.instructions !== 'undefined' && (typeof input.instructions !== 'string' || input.instructions.length > 12000)) throw new Error('构建准备参数无效。');
    const normalized = { project_id: input.project_id, machine_id: input.machine_id, branch: input.branch, function_name: input.function_name, plan: input.plan, instructions: input.instructions ?? '' };
    const id = digest({ kind: 'precision-build-preparation-v1', requestId });
    const inputDigest = digest(normalized);
    const prior = this.preparations.precisionPreparations().find(item => item.preparation_id === id);
    if (prior) {
      if (prior.input_digest !== inputDigest || !isDeepStrictEqual(prior.control_identity, control)) throw new Error('构建准备请求标识已用于其他条件或控制端。');
      return prior;
    }
    const project = this.projects.get(input.project_id), config = loadOptimizationConfig(project.config_path).config;
    if (!isRegisteredRunner(config.runner) || config.runner.machine_id !== input.machine_id) throw new Error('构建准备必须使用项目绑定的 Runner。');
    const oldPreflight = this.testing.list().find(task => task.input.mode === 'build' && task.input.candidate.kind === 'source'
      && task.input.candidate.project_id === input.project_id && task.machine.machine_id === input.machine_id
      && !['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(task.execution.status)
      && !(task.execution.status === 'UNKNOWN' && this.preparations.cache(task.task_id)?.status?.queue?.released_at &&
        this.preparations.cache(task.task_id)?.status?.queue?.stop_confirmation));
    if (oldPreflight) throw new Error(`已有尚未确认结束的构建预检 ${oldPreflight.task_id}，请先核对原任务。`);
    if (project.source_branch && project.source_branch !== input.branch) throw new Error('构建准备分支与项目选择不一致。');
    const sourceCommit = validationSourceCommit(project);
    if (!sourceCommit || this.testing.plan(input.plan).function_name !== input.function_name) throw new Error('无法固定源码提交或测试方案函数不匹配。');
    const now = new Date().toISOString();
    const saved = this.preparations.createPrecisionPreparation({ preparation_id: id, request_id: requestId, input_digest: inputDigest, control_identity: control,
      ...normalized, ...(workId ? { work_id: workId } : {}), source_commit: sourceCommit, configuration_digest: this.preparationConfiguration(input.project_id, input.machine_id),
      phase: 'NEED_MODEL', message: '等待项目模型规划构建。', attempts: [], model_operation_history: [], model_operation_history_complete: true, created_at: now, updated_at: now });
    if (saved.input_digest !== inputDigest || !isDeepStrictEqual(saved.control_identity, control)) throw new Error('构建准备请求标识已用于其他条件或控制端。');
    return saved;
  }
  getBuildPreparation(id: string, control: ControlIdentity): PrecisionBuildPreparation {
    const record = this.preparations.precisionPreparation(id);
    if (!isDeepStrictEqual(record.control_identity, control)) throw new Error('构建准备属于另一控制端。');
    return record;
  }

  listWorkBuildPreparations(id: string, control: ControlIdentity): PrecisionBuildPreparation[] {
    const work = this.getWork(id, control);
    return this.preparations.precisionPreparations().filter(record => record.work_id === work.work_id && record.project_id === work.project_id &&
      isDeepStrictEqual(record.control_identity, control));
  }

  private preparationOwner(record: PrecisionBuildPreparation): PrecisionWork | undefined {
    if (record.work_id) return this.ownedWork(record.work_id, record.control_identity);
    // The work and its child are saved separately. The stable request also
    // identifies the owner after a restart between those two writes.
    const match = /^precision-work-build:([a-f0-9]{64}):(\d+)$/.exec(record.request_id);
    if (!match) return undefined;
    const owner = this.preparations.precisionWorks().find(work => work.work_id === match[1]);
    if (owner?.project_id === record.project_id && isDeepStrictEqual(owner.control_identity, record.control_identity) &&
        (owner.build_preparation_id === record.preparation_id || !owner.build_preparation_id && (owner.build_attempt ?? 0) === Number(match[2]))) return owner;
    return undefined;
  }

  private pausePreparation(record: PrecisionBuildPreparation): void {
    this.preparationModels.get(record.preparation_id)?.abort();
    if (record.phase !== 'NEED_SUBMIT' && record.phase !== 'WAITING') return;
    const attempt = record.attempts.at(-1);
    if (!attempt) return;
    const decision = this.testing.requestStatus(attempt.request_id, record.control_identity);
    if (decision.state !== 'CREATED' || attempt.task_id && attempt.task_id !== decision.task_id) return;
    const { execution } = this.testing.localTask(decision.task_id);
    if (['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(execution.status) || attempt.automatic_repair_reason) return;
    if (attempt.status !== 'PAUSE_REQUESTED') {
      this.preparations.updatePrecisionPreparation(record.preparation_id, current => {
        const latest = current.attempts.at(-1);
        if (!latest || latest.request_id !== attempt.request_id) return false;
        latest.task_id = decision.task_id;
        latest.status = 'PAUSE_REQUESTED';
        current.phase = 'WAITING'; current.message = '已请求暂停构建，正在核对原 Runner 任务。'; return true;
      });
    }
    if (!execution.cancel_requested) void this.testing.cancel(decision.task_id).catch(() => { /* Reconcile the same request on the next scan. */ });
  }

  private async advancePreparation(id: string): Promise<void> {
    let record = this.preparations.precisionPreparation(id);
    this.requirePreparationControl(record);
    const paused = () => {
      const owner = this.preparationOwner(record);
      return owner?.stop_requested || owner?.phase === 'STOPPED';
    };
    if (paused()) {
      this.pausePreparation(record);
      if (record.phase === 'NEED_MODEL' || record.phase === 'NEED_SUBMIT') return;
    }
    const project = this.projects.get(record.project_id);
    const configurationMatches = () => {
      try { return validationSourceCommit(project) === record.source_commit && this.preparationConfiguration(record.project_id, record.machine_id) === record.configuration_digest; }
      catch { return false; }
    };
    const stopForChangedConfiguration = () => {
      this.preparations.updatePrecisionPreparation(id, current => { if (['SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(current.phase)) return false;
        current.phase = 'UNKNOWN'; current.message = '源码、模型或机器配置已变化；请先核对原准备记录。'; return true; }); return;
    };
    if (record.phase === 'MODEL_IN_FLIGHT') {
      this.preparations.updatePrecisionPreparation(id, current => { if (current.phase !== 'MODEL_IN_FLIGHT') return false;
        current.phase = 'UNKNOWN'; current.message = '原模型请求结果未知，系统不会自动重复调用。'; return true; }); return;
    }
    if (record.phase === 'NEED_MODEL') {
      // Every repair must first reconcile the previous stable Testing request.
      const previous = record.attempts.at(-1);
      let helperRepair: string | undefined;
      if (previous) {
        const decision = this.testing.requestStatus(previous.request_id, record.control_identity);
        if (decision.state !== 'CREATED' || decision.task_id !== previous.task_id) return;
        const details = await this.testing.get(decision.task_id);
        const confirmedTimeout = details.task.execution.status === 'UNKNOWN' && details.task.execution.failure?.code === 'COMMAND_TIMED_OUT' &&
          !!details.status?.queue?.released_at && !!details.status.queue.stop_confirmation;
        const confirmedRepairStop = !!previous.automatic_repair_reason &&
          (details.task.execution.status === 'CANCELLED' || details.task.execution.status === 'UNKNOWN' && !!details.status?.queue?.released_at && !!details.status.queue.stop_confirmation);
        if (details.task.execution.status !== 'FAILED' && !confirmedTimeout && !confirmedRepairStop) return;
        if (details.task.execution.status === 'FAILED') {
          const failed = details.commands.find(c => c.step === 'BUILD' && c.exit_code !== null && c.exit_code !== 0 && !c.timed_out && !c.cancelled);
          if (failed) helperRepair = repairCrlfBuildHelpers(previous.build.command,
            [failed.stderr, details.task.execution.failure?.message, details.output?.stderr].filter(Boolean).join('\n'));
        }
      }
      if (paused()) return;
      if (!configurationMatches()) { stopForChangedConfiguration(); return; }
      this.requirePreparationControl(record);
      const operation = randomUUID();
      record = this.preparations.updatePrecisionPreparation(id, current => { if (current.phase !== 'NEED_MODEL') return false;
        current.model_operation_history = [...new Set([...(current.model_operation_history ?? []), ...(current.model_operation_id ? [current.model_operation_id] : []), operation])];
        current.phase = 'MODEL_IN_FLIGHT'; current.model_operation_id = operation; current.message = '项目模型正在规划构建。'; return true; });
      if (record.model_operation_id !== operation || record.phase !== 'MODEL_IN_FLIGHT') return;
      const controller = new AbortController();
      this.preparationModels.set(id, controller);
      let modelDispatched = false;
      try {
        const repair = record.attempts.length > 0;
        const instructions = [record.instructions, repair ? '上次 Runner 构建预检未成功且原进程已确认停止。请依据保存的命令、超时及日志诊断修复构建方案，避免重新运行不必要的目标；合理设置构建超时。' : '请生成可执行构建命令及动态库产物路径。',
          record.attempts.at(-1)?.automatic_repair_reason].filter(Boolean).join('\n');
        const progress = (_phase: string, message: string) => {
          if (controller.signal.aborted) return;
          this.requirePreparationControl(record);
          this.preparations.updatePrecisionPreparation(id, current => { if (current.phase !== 'MODEL_IN_FLIGHT' || current.model_operation_id !== operation) return false;
            current.message = message.slice(0, 1000); return true; });
        };
        let build: PrecisionBuildPreparation['attempts'][number]['build'];
        let fingerprint: string | undefined;
        if (helperRepair && previous) {
          build = { ...previous.build, command: helperRepair };
        } else {
          const result = await this.projects.buildPlanning.modelOptions(project, record.machine_id, instructions, progress, operation,
            usage => { modelDispatched ||= (usage.request_count ?? 0) > 0; }, !repair, 'shared',
            !record.instructions ? record.configuration_digest : undefined, controller.signal, record.attempts.map(attempt => attempt.build));
          const recommendation = result.recommended;
          if (!recommendation?.command || !recommendation.artifact || !isLoadableLinuxSharedLibrary(recommendation.artifact) || recommendation.source_commit !== record.source_commit) throw new Error('精度测试需要可动态加载的 Linux 共享库产物和固定源码。');
          build = { command: recommendation.command, cwd: recommendation.build.cwd || '.', artifact: recommendation.artifact, timeout_ms: recommendation.build.timeout_ms };
          fingerprint = recommendation.toolchain ? precisionBuildToolchainFingerprint(recommendation) : undefined;
        }
        controller.signal.throwIfAborted();
        this.requirePreparationControl(record);
        this.preparations.updatePrecisionPreparation(id, current => { if (current.phase !== 'MODEL_IN_FLIGHT' || current.model_operation_id !== operation) return false;
          const repeated = current.attempts.find(attempt => isDeepStrictEqual(attempt.build, build));
          if (repeated) {
            current.phase = 'FAILED'; current.message = `构建方案与已尝试的任务 ${repeated.task_id} 相同，请核对该任务的诊断。`; return true;
          }
          current.attempts.push({ request_id: `precision-build:${id}:${current.attempts.length + 1}`, build, status: 'PLANNED', ...(fingerprint ? { toolchain_fingerprint: fingerprint } : {}) });
          current.phase = 'NEED_SUBMIT'; current.message = '构建方案已固定，准备提交 Runner。'; return true; });
      } catch (error) {
        const knownBalanceFailure = /余额不足|insufficient[_\s-]*balance/i.test((error as Error).message);
        const knownFailure = knownBalanceFailure || !modelDispatched || error instanceof BuildPlanningNoProgressError;
        try { this.requirePreparationControl(record); this.preparations.updatePrecisionPreparation(id, current => { if (current.phase !== 'MODEL_IN_FLIGHT' || current.model_operation_id !== operation) return false;
          if (controller.signal.aborted) {
            current.phase = 'NEED_MODEL'; current.message = '构建规划已暂停，等待继续。'; return true;
          }
          current.phase = knownFailure ? 'FAILED' : 'UNKNOWN';
          current.message = knownFailure ? `无法准备构建：${safeWorkError(error).slice(0, 800)}` : '模型请求未取得可确认的结果；不会自动重复调用。';
          return true;
        }); } catch { /* The original request remains recorded for recovery. */ }
      } finally {
        this.preparationModels.delete(id);
      }
      return;
    }
    if (record.phase !== 'NEED_SUBMIT' && record.phase !== 'WAITING') return;
    const attempt = record.attempts.at(-1);
    if (!attempt) throw new Error('构建准备缺少持久化的尝试。');
    const decision = this.testing.requestStatus(attempt.request_id, record.control_identity);
    let taskId: string;
    if (decision.state === 'CLOSED') throw new Error('原构建请求已关闭。');
    if (decision.state === 'CREATED') taskId = decision.task_id;
    else {
      if (record.phase !== 'NEED_SUBMIT') return;
      if (!configurationMatches()) { stopForChangedConfiguration(); return; }
      this.requirePreparationControl(record);
      const input: CreateTestingTask = { name: `${record.function_name} 构建预检`, machine_id: record.machine_id, plan: record.plan, mode: 'build',
        candidate: { kind: 'source', project_id: record.project_id, branch: record.branch, commit: record.source_commit,
          build: { command: attempt.build.command, cwd: attempt.build.cwd, timeout_ms: attempt.build.timeout_ms }, artifact: attempt.build.artifact } };
      taskId = (await this.testing.start(input, { requestId: attempt.request_id, controlIdentity: record.control_identity })).task_id;
    }
    this.requirePreparationControl(record);
    record = this.preparations.updatePrecisionPreparation(id, current => { if (!['NEED_SUBMIT', 'WAITING'].includes(current.phase)) return false;
      const item = current.attempts.at(-1)!; if (item.request_id !== attempt.request_id || item.task_id && item.task_id !== taskId) return false;
      if (current.phase === 'WAITING' && item.task_id === taskId) return false;
      item.task_id = taskId; current.phase = 'WAITING'; current.message = '正在核对原 Runner 构建任务。'; return true; });
    const details = await this.testing.get(taskId);
    this.requirePreparationControl(record);
    const ownerPaused = paused();
    const argumentProblem = suspiciousMakeArgumentExpansion(attempt.build.command) ?? (!isLoadableLinuxSharedLibrary(attempt.build.artifact)
      ? 'This precision test dynamically loads the result and requires a Linux shared object (.so); the proposed static archive cannot be loaded.' : null);
    if (!ownerPaused && argumentProblem && ['PENDING', 'RUNNING'].includes(details.task.execution.status) && !details.task.execution.cancel_requested) {
      this.preparations.updatePrecisionPreparation(id, current => {
        if (current.phase !== 'WAITING' || current.attempts.at(-1)?.request_id !== attempt.request_id) return false;
        current.attempts.at(-1)!.automatic_repair_reason = argumentProblem;
        current.message = '发现构建参数拆分错误，正在停止原任务并保留诊断。'; return true;
      });
      await this.testing.cancel(taskId);
      return;
    }
    this.preparations.updatePrecisionPreparation(id, current => {
      if (current.phase !== 'WAITING' || current.attempts.at(-1)?.request_id !== attempt.request_id) return false;
      const item = current.attempts.at(-1)!;
      if (item.status === 'PAUSE_REQUESTED') {
        const stopped = details.task.execution.status === 'CANCELLED' || details.task.execution.status === 'UNKNOWN' &&
          !!details.status?.queue?.released_at && !!details.status.queue.stop_confirmation;
        if (stopped) {
          if (ownerPaused) return false;
          if (!configurationMatches()) {
            current.phase = 'UNKNOWN'; current.message = '原构建已停止，但源码、模型或机器配置已变化。'; return true;
          }
          item.status = details.task.execution.status; item.failure = details.task.execution.failure?.message;
          current.attempts.push({ request_id: `precision-build:${id}:${current.attempts.length + 1}`, build: item.build, status: 'PLANNED',
            toolchain_fingerprint: item.toolchain_fingerprint });
          current.phase = 'NEED_SUBMIT'; current.message = '原构建已确认停止，准备按已固定的方案继续。'; return true;
        }
        if (!['SUCCEEDED', 'FAILED'].includes(details.task.execution.status)) return false;
      }
      item.status = details.task.execution.status;
      item.failure = details.task.execution.failure?.message ?? undefined;
      if (['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(details.task.execution.status) && !configurationMatches()) {
        current.phase = 'UNKNOWN'; current.message = '原 Runner 任务已核对，但源码、模型或机器配置已变化，请检查原记录。'; return true;
      }
      if (details.task.execution.status === 'SUCCEEDED') {
        const hash = verifiedBuildArtifact(details);
        if (hash) { current.artifact_sha256 = hash; current.phase = 'SUCCEEDED'; current.message = '构建及产物检查完成。'; }
        else { current.phase = 'UNKNOWN'; current.message = '预检结果缺少构建或产物摘要，请核对原任务。'; }
      } else if (details.task.execution.status === 'FAILED') {
        const failedCommand = details.commands.some(command => ['BUILD', 'EVALUATOR_SETUP'].includes(command.step) && command.exit_code !== null && command.exit_code !== 0);
        current.phase = failedCommand ? 'NEED_MODEL' : 'FAILED';
        current.message = current.phase === 'NEED_MODEL' ? '构建失败，等待模型根据诊断修复。' : '构建准备失败，请查看原任务诊断。';
      } else if (details.task.execution.status === 'UNKNOWN' && details.task.execution.failure?.code === 'COMMAND_TIMED_OUT' &&
          details.status?.queue?.released_at && details.status.queue.stop_confirmation) {
        current.phase = 'NEED_MODEL';
        current.message = '构建超时且原进程已确认停止，等待模型根据日志修复。';
      } else if (item.automatic_repair_reason && (details.task.execution.status === 'CANCELLED' ||
          details.task.execution.status === 'UNKNOWN' && details.status?.queue?.released_at && details.status.queue.stop_confirmation)) {
        current.phase = 'NEED_MODEL';
        current.message = '构建参数错误且原进程已确认停止，等待模型修复。';
      } else if (details.task.execution.status === 'CANCELLED') { current.phase = 'FAILED'; current.message = '构建任务已取消。'; }
      else current.message = details.task.execution.status === 'UNKNOWN' ? 'Runner 状态未知，继续核对原任务，不重复提交。' : '正在等待 Runner 构建。';
      return true;
    });
  }

  async createWork(input: CreatePrecisionWorkInput, requestId: string, control: ControlIdentity): Promise<PrecisionWork> {
    if (!requestId?.trim() || requestId.length > 160 || !input || typeof input.project_id !== 'string' || typeof input.inventory_id !== 'string' ||
        !Array.isArray(input.mapping_ids) || !input.mapping_ids.length || !Array.isArray(input.asset_ids) || !Array.isArray(input.baseline_asset_ids) || !input.baseline_asset_ids.length ||
        [...input.mapping_ids, ...input.asset_ids, ...input.baseline_asset_ids].some(value => typeof value !== 'string' || !value) ||
        (input.candidate_asset_id !== undefined && typeof input.candidate_asset_id !== 'string') ||
        (input.fresh_plan !== undefined && typeof input.fresh_plan !== 'boolean') ||
        (input.workflow !== undefined && input.workflow !== 'ORACLE_BASELINE') ||
        (input.test_goal !== undefined && (typeof input.test_goal !== 'string' || input.test_goal.length > 4000)) ||
        new Set(input.mapping_ids).size !== input.mapping_ids.length || new Set(input.asset_ids).size !== input.asset_ids.length ||
        new Set(input.baseline_asset_ids).size !== input.baseline_asset_ids.length) throw new Error('精度对比任务参数无效。');
    const normalized = { project_id: input.project_id, inventory_id: input.inventory_id, mapping_ids: input.mapping_ids,
      asset_ids: input.asset_ids, baseline_asset_ids: input.baseline_asset_ids, ...(input.candidate_asset_id ? { candidate_asset_id: input.candidate_asset_id } : {}),
      ...(input.workflow ? { workflow: input.workflow } : {}),
      ...(input.fresh_plan ? { fresh_plan: true } : {}), ...(input.test_goal?.trim() ? { test_goal: input.test_goal.trim() } : {}) };
    const workId = digest({ kind: 'precision-work-v1', requestId }), inputDigest = digest(normalized);
    const previous = this.preparations.precisionWorks().find(item => item.work_id === workId);
    if (previous) {
      if (previous.input_digest !== inputDigest || !isDeepStrictEqual(previous.control_identity, control)) throw new Error('此请求标识已用于其他精度任务。');
      return previous;
    }
    const project = this.projects.get(input.project_id);
    const { inventory, mappings } = this.inventorySnapshot(input.project_id, input.inventory_id);
    const mappingsById = this.mappingIndex(mappings);
    if (inventory.asset_ids.length !== input.asset_ids.length || input.asset_ids.some(id => !inventory.asset_ids.includes(id)) ||
        input.baseline_asset_ids.some(id => !input.asset_ids.includes(id) || id === input.candidate_asset_id) ||
        input.asset_ids.some(id => id !== input.candidate_asset_id && !input.baseline_asset_ids.includes(id)) ||
        (input.candidate_asset_id && !input.asset_ids.includes(input.candidate_asset_id))) throw new Error('选中的库包与接口清单不一致。');
    const config = loadOptimizationConfig(project.config_path).config;
    if (!isRegisteredRunner(config.runner)) throw new Error('请先为项目绑定执行机器。');
    const sourceCommit = validationSourceCommit(project);
    if (!input.candidate_asset_id && (!sourceCommit || sourceCommit !== inventory.source_commit)) throw new Error('源码版本与接口清单不一致，请重新选择。');
    const branch = project.source_branch ?? (await this.projects.inspectRepository(project.repository_root)).current_branch ?? '';
    if (!input.candidate_asset_id && !branch) throw new Error('无法确定待测源码分支。');
    const items: PrecisionWorkItem[] = input.mapping_ids.map(mappingId => {
      const mapping = mappingsById.get(mappingId);
      if (!mapping) throw new Error('所选接口不属于当前清单。');
      if (input.workflow === 'ORACLE_BASELINE' && mapping.state === 'INCOMPATIBLE') throw new Error(`${mapping.label} 的映射不兼容，请先核对。`);
      const names = (assetId?: string) => [...new Set(mapping.members.filter(member => assetId ? member.asset_id === assetId : !member.asset_id).map(member => member.function_name))];
      const candidate = names(input.candidate_asset_id);
      if (candidate.length !== 1 || input.baseline_asset_ids.some(id => names(id).length !== 1)) throw new Error(`${mapping.label} 的所选库没有唯一的对应函数。`);
      return { mapping_id: mappingId, function_name: candidate[0], phase: 'PENDING',
        message: input.workflow === 'ORACLE_BASELINE' ? '等待制定判定基准。' : '等待整体方案。', task_ids: {}, repair_ids: {}, analysis: {}, results: {} };
    });
    const machine = this.projects.machines.resolve(config.runner.machine_id);
    const remoteRoot = machine.target.workspace_root.replaceAll('\\', '/').replace(/\/+$/, '');
    const assetNames: Record<string, string> = {};
    const assetPairs = await mapAssetReads(input.asset_ids, async id => {
      if (input.workflow === 'ORACLE_BASELINE') {
        // Pin the scan's original manifest immediately. The background worker verifies the files before requesting the model.
        const asset = this.testing.assets.get(id);
        if (asset.state !== 'READY' || !asset.sha256 || asset.sha256 !== inventory.asset_digests?.[id]) {
          throw new Error('所选库包缺少与原接口清单一致的固定摘要，请重新扫描。');
        }
        assetNames[id] = asset.name;
        return [id, asset.sha256] as const;
      }
      const digest = inventory.asset_digests?.[id] ?? this.testing.assets.get(id).sha256;
      const prepared = digest ? await reusePreparedLibraryVerification({ assets: this.testing.assets, id, digest, control,
        endpoint: machine.runner.endpoint, root: remoteRoot }) : undefined;
      const asset = prepared ?? await this.testing.assets.verify(id);
      if (asset.state !== 'READY' || !asset.sha256) throw new Error('所选库包尚未固定。');
      if (inventory.asset_digests && inventory.asset_digests[id] !== asset.sha256) throw new Error('所选库包与原接口清单的固定版本不一致，请重新扫描。');
      return [id, asset.sha256] as const;
    });
    const assetDigests = Object.fromEntries(assetPairs);
    if (!inventory.asset_digests && this.getInventory(input.project_id).inventory_id !== inventory.inventory_id) throw new Error('原接口清单缺少库包固定版本，请重新扫描。');
    if (!input.candidate_asset_id && validationSourceCommit(this.projects.get(input.project_id)) !== sourceCommit) throw new Error('源码版本在准备期间发生变化，请重新选择。');
    const mappingDigests = Object.fromEntries(items.map(item => [item.mapping_id, mappingDigest(mappingsById.get(item.mapping_id)!)]));
    const checked = this.inventorySnapshot(input.project_id, input.inventory_id);
    const checkedMappings = this.mappingIndex(checked.mappings);
    if (checked.inventory.digest !== inventory.digest || items.some(item => {
      const mapping = checkedMappings.get(item.mapping_id);
      return !mapping || mappingDigest(mapping) !== mappingDigests[item.mapping_id];
    })) throw new Error('接口清单或所选映射在准备期间发生变化，请重新核对。');
    const now = new Date().toISOString();
    const record: PrecisionWork = { schema_version: 1, ...(input.workflow ? { workflow: input.workflow, project_name: project.name } : {}), work_id: workId, request_id: requestId, input_digest: inputDigest, control_identity: control,
      project_id: input.project_id, machine_id: config.runner.machine_id, branch, source_commit: sourceCommit,
      configuration_digest: this.preparationConfiguration(input.project_id, config.runner.machine_id), inventory_id: inventory.inventory_id, inventory_digest: inventory.digest, mapping_digests: mappingDigests,
      asset_ids: input.asset_ids, asset_digests: assetDigests, baseline_asset_ids: input.baseline_asset_ids,
      ...(input.workflow === 'ORACLE_BASELINE' ? { asset_names: assetNames, oracle_mappings: items.map(item => structuredClone(checkedMappings.get(item.mapping_id)!)) } : {}),
      ...(input.candidate_asset_id ? { candidate_asset_id: input.candidate_asset_id } : {}), model: config.model.model_id,
      ...(input.fresh_plan ? { fresh_plan: true } : {}), ...(input.test_goal?.trim() ? { test_goal: input.test_goal.trim() } : {}),
      phase: 'PLANNING', ...(input.workflow === 'ORACLE_BASELINE' ? {} : { preflight_enabled: true as const }),
      message: input.workflow === 'ORACLE_BASELINE' ? '等待制定各接口的测试判定基准。' : '等待模型调查全部接口并制定整体方案。',
      items, events: [{ at: now, message: '已固定所选接口、库包和执行机器。' }], created_at: now, updated_at: now };
    const saved = this.preparations.createPrecisionWork(record, input.workflow === 'ORACLE_BASELINE' ? () => {
      // Same lock as project/package deletion. Capture display names as we publish the work.
      const latestProject = this.projects.get(record.project_id);
      if ((!record.candidate_asset_id && validationSourceCommit(latestProject) !== record.source_commit) ||
          this.preparationConfiguration(record.project_id, record.machine_id) !== record.configuration_digest) throw new Error('项目或配置在准备期间发生变化，请重新选择。');
      this.workSnapshot(record);
      record.project_name = latestProject.name;
      for (const id of record.asset_ids) {
        const asset = this.testing.assets.get(id);
        if (asset.state !== 'READY' || asset.sha256 !== record.asset_digests[id]) throw new Error('库包在准备期间发生变化，请重新选择。');
        record.asset_names![id] = asset.name;
      }
    } : undefined);
    if (saved.input_digest !== inputDigest || !isDeepStrictEqual(saved.control_identity, control)) throw new Error('此请求标识已用于其他精度任务。');
    return saved;
  }

  /** Start a separate analysis of complete, frozen measurements without rerunning the libraries. */
  async continueWithRecordedResults(id: string, input: { reasoning_effort?: 'low' | 'high' | 'max' }, requestId: string, control: ControlIdentity): Promise<PrecisionWork> {
    if (!requestId?.trim() || requestId.length > 160 || !input ||
        (input.reasoning_effort !== undefined && !['low', 'high', 'max'].includes(input.reasoning_effort))) throw new Error('后续分析参数无效。');
    const workId = digest({ kind: 'precision-recorded-analysis-v1', requestId });
    const inputDigest = digest({ source_work_id: id, reasoning_effort: input.reasoning_effort ?? null });
    const prior = this.preparations.precisionWorks().find(item => item.work_id === workId);
    if (prior) {
      if (prior.input_digest !== inputDigest || !isDeepStrictEqual(prior.control_identity, control)) throw new Error('此请求标识已用于其他精度任务。');
      return prior;
    }
    const original = this.getWork(id, control);
    if (original.workflow === 'ORACLE_BASELINE') throw new Error('判定基准工作不包含可继续分析的测试结果。');
    if (original.phase !== 'STOPPED' || !original.stop_requested) throw new Error('请先暂停原批次并确认模型和 Runner 已停止。');
    await this.checkWorkIdentity(original);
    const config = loadOptimizationConfig(this.projects.get(original.project_id).config_path).config;
    precisionAnalysisModelConfig(config, input.reasoning_effort); // Validate before creating a durable request.
    for (const generationId of original.paused_generation_ids ?? []) {
      const generation = this.projects.validationAssets.generations.get(original.project_id, generationId);
      if (['RUNNING', 'CANCELLING', 'UNKNOWN'].includes(generation.status)) throw new Error('原模型请求尚未确认停止。');
    }
    for (const taskId of original.paused_task_ids ?? []) {
      const task = (await this.testing.get(taskId)).task;
      if (!['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(task.execution.status)) throw new Error('原 Runner 任务尚未确认停止。');
    }
    const snapshot = this.workSnapshot(original);
    let runnerStore: string | undefined;
    const items: PrecisionWorkItem[] = [];
    for (const item of original.items) {
      const mapping = snapshot.mappings.find(value => value.mapping_id === item.mapping_id);
      if (!mapping || !item.plan || !item.evaluator_digest) throw new Error(`${item.function_name} 缺少原测试身份，无法复用。`);
      const names = (assetId?: string) => [...new Set(mapping.members.filter(member => assetId ? member.asset_id === assetId : !member.asset_id).map(member => member.function_name))];
      if (!isDeepStrictEqual(names(original.candidate_asset_id), [item.function_name])) throw new Error(`${item.function_name} 的待测接口身份无法核对。`);
      const results: PrecisionWorkItem['results'] = {}, taskIds: Record<string, string> = {}, analyses: PrecisionWorkItem['analysis'] = {};
      for (const assetId of original.baseline_asset_ids) {
        const repairId = item.repair_ids[assetId];
        const repair = repairId ? this.getRepair(repairId, control) : undefined;
        if (repair && (repair.work_id !== original.work_id || repair.selection.mapping_id !== item.mapping_id || !repair.selection.baseline_asset_ids.includes(assetId))) throw new Error('原修复记录与所选接口不一致。');
        if (repair?.generation_id) {
          const generation = this.projects.validationAssets.generations.get(original.project_id, repair.generation_id);
          if (['RUNNING', 'CANCELLING', 'UNKNOWN'].includes(generation.status)) throw new Error('原模型修复尚未确认停止。');
        }
        for (const probeId of repair?.diagnostic_ids ?? []) {
          if (!await this.testing.pausedDiagnosticStopped(probeId, repair!.task_ids, control)) throw new Error('原诊断实验尚未确认停止。');
        }
        const taskId = item.results[assetId]?.task_id ?? repair?.task_ids.at(-1);
        if (!taskId || (repair && !repair.task_ids.includes(taskId))) throw new Error(`${item.function_name} 尚无可复用的完整测试。`);
        const details = await this.testing.get(taskId), task = details.task;
        const baseline = this.testing.assets.get(assetId), baselineEntry = baseline.files.find(file => file.path === baseline.entry_path);
        const baselineNames = names(assetId), candidate = task.subjects.candidate, compared = task.subjects.baseline;
        if (!isDeepStrictEqual(task.request_control_identity, control) || task.input.analysis_project_id !== original.project_id ||
            task.input.mode !== 'correctness' || task.input.case_ids?.length || task.input.machine_id !== original.machine_id ||
            task.machine.machine_id !== original.machine_id || !task.machine.runner_store_instance_id ||
            !['SUCCEEDED', 'FAILED'].includes(task.execution.status) || task.plan.function_name !== item.function_name ||
            !isDeepStrictEqual(task.input.plan, item.plan) || !isDeepStrictEqual(task.plan.ref, item.plan) || task.plan.evaluator.digest !== item.evaluator_digest ||
            baselineNames.length !== 1 || task.input.api_selection?.candidate !== item.function_name || task.input.api_selection?.baseline !== baselineNames[0] ||
            task.input.baseline?.kind !== 'binary' || task.input.baseline.asset_id !== assetId || compared?.asset_id !== assetId ||
            !baselineEntry || compared.artifact_sha256 !== baselineEntry.sha256 ||
            compared.dependencies.some(dep => !baseline.files.some(file => file.sha256 === dep.sha256))) throw new Error(`${item.function_name} 的原任务、机器、接口或比较库身份无法核对。`);
        if (runnerStore && runnerStore !== task.machine.runner_store_instance_id) throw new Error('原测试使用了不同的 Runner 数据库，无法合并。');
        runnerStore = task.machine.runner_store_instance_id;
        if (original.candidate_asset_id) {
          const selected = this.testing.assets.get(original.candidate_asset_id), entry = selected.files.find(file => file.path === selected.entry_path);
          if (task.input.candidate.kind !== 'binary' || task.input.candidate.asset_id !== original.candidate_asset_id ||
              candidate?.asset_id !== original.candidate_asset_id || !entry || candidate.artifact_sha256 !== entry.sha256 ||
              candidate.dependencies.some(dep => !selected.files.some(file => file.sha256 === dep.sha256))) throw new Error('待测库包身份无法核对。');
        } else if (task.input.candidate.kind !== 'source' || task.input.candidate.project_id !== original.project_id ||
            task.input.candidate.commit !== original.source_commit || candidate?.source?.commit !== original.source_commit ||
            !original.build?.sha256 || candidate.artifact_sha256 !== original.build.sha256) throw new Error('待测源码或构建产物身份无法核对。');
        const comparisons = details.summary.cross_library_correctness?.cases ?? [];
        if (hasTestingIllegalInstruction(details) || !task.plan.cases.length || comparisons.length !== task.plan.cases.length ||
            task.plan.cases.some(test => !comparisons.some(row => row.case_id === test.case_id && row.identical_input === true && typeof row.bitwise_equal === 'boolean'))) {
          throw new Error(`${item.function_name} 的双侧调用或输入记录不完整，不能仅根据已有结果继续分析。`);
        }
        taskIds[assetId] = taskId;
        analyses[assetId] = details.analysis && !details.analysis_stale_reason ? 'COMPLETED' : 'PENDING';
        results[assetId] = { task_id: taskId, repair_status: 'ANALYSIS_ONLY', execution_status: task.execution.status,
          summary: details.summary, attempt_ids: repair?.task_ids ?? item.results[assetId]?.attempt_ids ?? [taskId], analysis: details.analysis ?? null };
      }
      items.push({ mapping_id: item.mapping_id, function_name: item.function_name,
        phase: Object.values(analyses).every(state => state === 'COMPLETED') ? 'COMPLETED' : 'ANALYZING',
        message: '已关联原测试记录，不重新运行。', plan: item.plan, evaluator_digest: item.evaluator_digest,
        ...(item.package_digest ? { package_digest: item.package_digest } : {}), task_ids: taskIds, repair_ids: {}, analysis: analyses, results });
    }
    await this.checkWorkIdentity(original);
    const current = this.getWork(id, control);
    if (current.phase !== 'STOPPED' || !current.stop_requested || current.updated_at !== original.updated_at) throw new Error('原批次状态已变化，请刷新后重试。');
    const now = new Date().toISOString();
    const record: PrecisionWork = { schema_version: 1, work_id: workId, request_id: requestId, input_digest: inputDigest, control_identity: control,
      project_id: original.project_id, machine_id: original.machine_id, branch: original.branch, source_commit: original.source_commit,
      configuration_digest: original.configuration_digest, inventory_id: original.inventory_id, inventory_digest: original.inventory_digest,
      asset_ids: original.asset_ids, asset_digests: original.asset_digests, baseline_asset_ids: original.baseline_asset_ids,
      ...(original.candidate_asset_id ? { candidate_asset_id: original.candidate_asset_id } : {}),
      ...(original.test_goal ? { test_goal: original.test_goal } : {}), ...(original.groups ? { groups: original.groups } : {}),
      ...(original.plan_details ? { plan_details: original.plan_details } : {}), model: config.model.model_id,
      analysis_continuation: { source_work_id: original.work_id, ...(input.reasoning_effort ? { reasoning_effort: input.reasoning_effort } : {}) },
      phase: 'RUNNING', message: '已关联已完成的测试，准备分析实际结果。', items,
      events: [{ at: now, message: '已保留原批次并关联原始测试，不重新运行。' }], created_at: now, updated_at: now };
    const saved = this.preparations.createPrecisionWork(record);
    if (saved.input_digest !== inputDigest || !isDeepStrictEqual(saved.control_identity, control)) throw new Error('此请求标识已用于其他精度任务。');
    return saved;
  }

  private ownedWork(id: string, control: ControlIdentity): PrecisionWork {
    const record = this.preparations.precisionWork(id);
    if (!isDeepStrictEqual(record.control_identity, control)) throw new Error('精度任务属于另一控制端。');
    return record;
  }

  getWork(id: string, control: ControlIdentity): PrecisionWork {
    const record = this.ownedWork(id, control);
    if (record.report && /(?<![a-z])ulps?(?![a-z])/i.test(record.report.text)) {
      const evidence = record.items.flatMap(item => Object.values(item.results)).flatMap(result => {
        try { const details = this.testing.localDetails(result.task_id); return ulpEvidence(result.task_id, details.summary); }
        catch { return []; }
      });
      if (validateUlpClaims(record.report.text, evidence, true)) return { ...record,
        report_warning: '历史报告的 ULP 数值缺少可核验记录或与当前记录不符；请查看原始结果并重新生成报告。' };
    }
    if (record.report?.text.split(/[\n。；;]/).some(line => /mismatched_elements/i.test(line) && /bitwise_equal/i.test(line) &&
        /矛盾|冲突/.test(line) && !/不矛盾|并不矛盾|不存在.{0,8}矛盾/.test(line))) return { ...record,
      report_warning: '报告可能误解了逐位比较与超容限元素计数的区别；请核对原始结果并重新生成报告。' };
    return record;
  }

  async regenerateWorkReport(id: string, feedback: string, requestId: string, control: ControlIdentity): Promise<PrecisionWork> {
    if (!requestId?.trim() || requestId.length > 160 || typeof feedback !== 'string' || !feedback.trim() || feedback.length > 2000) throw new Error('请填写有效的报告修改意见。');
    const record = this.getWork(id, control), note = feedback.trim();
    if (record.workflow === 'ORACLE_BASELINE') throw new Error('判定基准工作尚不支持报告生成。');
    if (record.report_revision?.request_id === requestId) {
      if (record.report_revision.feedback !== note) throw new Error('此请求标识已用于其他报告修改。');
      return record;
    }
    if (!['COMPLETED', 'PARTIAL'].includes(record.phase) || !record.report || record.items.some(item => !['COMPLETED', 'FAILED', 'UNKNOWN'].includes(item.phase))) throw new Error('请等待已有分析结束并生成报告后再修改。');
    await this.checkWorkIdentity(record);
    return this.preparations.updatePrecisionWork(id, current => {
      if (current.report_revision?.request_id === requestId) {
        if (current.report_revision.feedback !== note) throw new Error('此请求标识已用于其他报告修改。');
        return false;
      }
      if (current.updated_at !== record.updated_at || !current.report || !['COMPLETED', 'PARTIAL'].includes(current.phase)) throw new Error('报告状态已变化，请刷新后重试。');
      current.report_history = [...(current.report_history ?? []), current.report];
      delete current.report;
      current.report_revision = { request_id: requestId, feedback: note };
      current.phase = 'REPORTING'; current.message = '正在根据意见重新整理报告，原测试和报告已保留。';
      current.events.push({ at: new Date().toISOString(), message: current.message });
      return true;
    });
  }

  listWork(projectId: string, control: ControlIdentity) {
    this.projects.get(projectId);
    return this.preparations.precisionWorks().filter(work => work.project_id === projectId && isDeepStrictEqual(work.control_identity, control))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .map(work => ({ work_id: work.work_id, project_id: work.project_id, ...(work.workflow ? { workflow: work.workflow } : {}), phase: work.phase, message: work.message, model: work.model,
        total: work.items.length, completed: work.workflow === 'ORACLE_BASELINE' ? work.oracle_baselines?.length ?? 0
          : work.items.filter(item => ['COMPLETED', 'FAILED', 'UNKNOWN'].includes(item.phase)).length, updated_at: work.updated_at }));
  }

  private requireWorkControl(record: PrecisionWork): void {
    const current = this.preparationControl?.();
    if (!current || !isDeepStrictEqual(current, record.control_identity)) throw new Error('原控制端身份或执行权不可核对。');
  }

  private workEvent(id: string, message: string, change?: (record: PrecisionWork) => void): PrecisionWork {
    return this.preparations.updatePrecisionWork(id, record => {
      if (!change && record.message === message) return false;
      if (change) change(record);
      if (record.message !== message) { record.message = message; record.events.push({ at: new Date().toISOString(), message }); }
      return true;
    });
  }

  async approveWork(id: string, control: ControlIdentity, planDigest?: string): Promise<PrecisionWork> {
    const record = this.getWork(id, control);
    if (record.workflow === 'ORACLE_BASELINE') throw new Error('本阶段仅生成判定基准，尚不能启动测试。');
    if (record.plan_details && (typeof planDigest !== 'string' || record.plan_digest !== planDigest ||
        digest({ details: record.plan_details, groups: record.groups }) !== planDigest)) {
      throw new Error('待确认的方案已变化，请刷新后核对本次测试安排。');
    }
    if (record.phase === 'RUNNING') return record;
    if (record.phase !== 'AWAITING_APPROVAL' || !record.groups) throw new Error('整体方案尚未准备好。');
    if (record.asset_ids.length && record.library_load_preflight?.state !== 'PASSED') throw new Error('库包加载预检尚未通过，请等待原预检核对完成。');
    await this.checkWorkIdentity(record);
    const currentWork = this.getWork(id, control);
    if (currentWork.phase !== 'AWAITING_APPROVAL' || currentWork.stop_requested || currentWork.plan_digest !== record.plan_digest ||
        currentWork.asset_ids.length && currentWork.library_load_preflight?.state !== 'PASSED') throw new Error('任务状态已变化。');
    const snapshot = this.workSnapshot(record);
    if (!record.mapping_digests && this.getInventory(record.project_id).inventory_id !== record.inventory_id) throw new Error('接口清单已更新，请返回原任务核对整体方案。');
    const mappingsById = this.mappingIndex(snapshot.mappings);
    const pendingMappings = record.items.filter(item => mappingsById.get(item.mapping_id)?.state !== 'CONFIRMED').map(item => item.mapping_id);
    if (pendingMappings.length) this.confirmWorkMappings(record.project_id, snapshot, pendingMappings, record.work_id);
    return this.workEvent(id, '整体方案已确认，开始逐项准备测试。', current => {
      if (current.phase !== 'AWAITING_APPROVAL' || current.stop_requested || current.plan_digest !== record.plan_digest ||
          current.asset_ids.length && current.library_load_preflight?.state !== 'PASSED') throw new Error('任务状态已变化。');
      const byId = new Map(current.items.map(item => [item.mapping_id, item]));
      current.items = current.groups!.flatMap(group => group.mapping_ids.map(mappingId => byId.get(mappingId)!));
      current.phase = 'RUNNING'; current.approved_at = new Date().toISOString();
    });
  }

  stopWork(id: string, control: ControlIdentity): PrecisionWork {
    this.stopWorkState(id, control);
    // Public callers receive the same validated report projection as GET.
    return this.getWork(id, control);
  }

  private stopWorkState(id: string, control: ControlIdentity, expectedPauseId?: string): PrecisionWork {
    const record = this.ownedWork(id, control);
    if (record.workflow === 'ORACLE_BASELINE') throw new Error('判定基准工作尚不支持暂停；请求状态会保留供查询。');
    if (expectedPauseId && (!record.stop_requested || record.pause_request_id !== expectedPauseId)) return record;
    if (!['PLANNING', 'PLAN_IN_FLIGHT', 'AWAITING_APPROVAL', 'RUNNING', 'REPORTING', 'REPORT_IN_FLIGHT', 'STOPPED'].includes(record.phase)) return record;
    let work = record.stop_requested || record.phase === 'STOPPED' ? record : this.workEvent(id, '已请求暂停，正在停止本任务的模型请求和执行。', current => {
      current.stop_requested = true;
      current.pause_request_id = randomUUID();
      current.stopped_from = current.phase === 'PLAN_IN_FLIGHT' || current.phase === 'PLANNING' ? 'PLANNING'
        : current.phase === 'REPORT_IN_FLIGHT' || current.phase === 'REPORTING' ? 'REPORTING'
        : current.phase === 'AWAITING_APPROVAL' ? 'AWAITING_APPROVAL' : 'RUNNING';
    });
    const activeStep = this.workSteps.get(id);
    if (activeStep && !work.pause_request_id) work = this.preparations.updatePrecisionWork(id, current => {
      if (!current.stop_requested || current.pause_request_id) return false;
      current.pause_request_id = randomUUID(); return true;
    });
    activeStep?.abort({ pause_request_id: work.pause_request_id });
    if (!work.build) {
      const requestId = `precision-work-build:${id}:${work.build_attempt ?? 0}`;
      const preparation = work.build_preparation_id ? this.getBuildPreparation(work.build_preparation_id, control)
        : this.preparations.precisionPreparations().find(value => value.request_id === requestId && isDeepStrictEqual(value.control_identity, control));
      if (preparation) this.pausePreparation(preparation);
    }
    const generations = new Set<string>(), tasks = new Set<string>();
    const addRequest = (requestId: string) => {
      const decision = this.testing.requestStatus(requestId, control);
      if (decision.state === 'CREATED') tasks.add(decision.task_id);
    };
    for (const item of work.items) {
      if (['COMPLETED', 'FAILED'].includes(item.phase)) continue;
      if (item.phase === 'PLAN' && item.plan_generation_id) generations.add(item.plan_generation_id);
      if (item.phase === 'CODE' && item.code_generation_id) generations.add(item.code_generation_id);
      for (const asset of work.baseline_asset_ids) {
        if (item.results[asset] && item.results[asset].repair_status !== 'UNKNOWN') continue;
        if (item.task_ids[asset]) tasks.add(item.task_ids[asset]);
        else if (item.phase === 'SUBMITTING') addRequest(`precision-work:${id}:${item.mapping_id}:${asset}`);
        if (!item.repair_ids[asset]) continue;
        const repair = this.getRepair(item.repair_ids[asset], control);
        if (!repair.work_id) this.preparations.updatePrecisionRepair(repair.repair_id, current => {
          if (current.work_id) return false;
          current.work_id = id; return true;
        });
        if (repair.phase === 'GENERATING' && repair.generation_id) generations.add(repair.generation_id);
        const task = repair.task_ids.at(-1);
        if (task) tasks.add(task);
        if (repair.next_request_id) addRequest(repair.next_request_id);
      }
    }
    const runs = this.projects.validationAssets.generations;
    for (const run of runs.list(work.project_id)) {
      if (run.status === 'RUNNING' && run.instructions?.startsWith(`[precision-work:${id}:`)) generations.add(run.generation_id);
    }
    const activeGenerations = [...generations].filter(key => runs.get(work.project_id, key).status === 'RUNNING');
    const activeTasks = [...tasks].filter(taskId => {
      const task = this.testing.localTask(taskId);
      return isDeepStrictEqual(task.request_control_identity, control) && !task.execution.cancel_requested &&
        !['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(task.execution.status);
    });
    if (activeTasks.length || activeGenerations.length) {
      this.preparations.updatePrecisionWork(id, current => {
        current.paused_task_ids = [...new Set([...(current.paused_task_ids ?? []), ...activeTasks])];
        current.paused_generation_ids = [...new Set([...(current.paused_generation_ids ?? []), ...activeGenerations])];
        return true;
      });
      for (const taskId of activeTasks) void this.testing.cancel(taskId).catch(() => { /* Testing reconciles its durable cancellation intent. */ });
      for (const key of activeGenerations) runs.cancel(work.project_id, key);
    }
    if (work.phase !== 'STOPPED' && !this.workSteps.has(id) && work.phase !== 'PLAN_IN_FLIGHT' && work.phase !== 'REPORT_IN_FLIGHT') {
      return this.workEvent(id, '任务已暂停。', current => { current.phase = 'STOPPED'; });
    }
    return this.ownedWork(id, control);
  }

  async replanWorkItem(id: string, mappingId: string, reason: string, control: ControlIdentity): Promise<PrecisionWork> {
    const record = this.getWork(id, control);
    if (record.workflow === 'ORACLE_BASELINE') throw new Error('请新建判定基准工作，不会重发原请求。');
    if (record.phase !== 'STOPPED' || !record.stop_requested) throw new Error('请先暂停原批次，再重新制定接口方案。');
    if (typeof mappingId !== 'string' || typeof reason !== 'string' || !reason.trim() || reason.length > 2000) throw new Error('请填写需要重新制定方案的具体原因。');
    const item = record.items.find(row => row.mapping_id === mappingId);
    if (!item || !['FAILED', 'PLAN', 'CODE'].includes(item.phase)) throw new Error('只能重新制定本批次已失败接口或已暂停的接口方案。');
    const retainedPlanGeneration = item.phase === 'PLAN' || item.phase === 'CODE' ? item.plan_generation_id : undefined;
    if (item.phase === 'PLAN' || item.phase === 'CODE') {
      const stoppedGeneration = item.phase === 'PLAN' ? item.plan_generation_id : item.code_generation_id;
      if (!retainedPlanGeneration || !stoppedGeneration || !record.paused_generation_ids?.includes(stoppedGeneration) || !item.plan ||
          Object.keys(item.task_ids).length || this.projects.validationAssets.generations.get(record.project_id, stoppedGeneration).status !== 'CANCELLED' ||
          (item.phase === 'CODE' && this.projects.validationAssets.generations.get(record.project_id, retainedPlanGeneration).status !== 'SUCCEEDED')) {
        throw new Error('原方案生成尚未确认停止，或已有后续测试；请先核对原任务。');
      }
    }
    for (const generationId of record.paused_generation_ids ?? []) {
      if (['RUNNING', 'CANCELLING'].includes(this.projects.validationAssets.generations.get(record.project_id, generationId).status)) throw new Error('原模型请求仍在停止，请稍后再试。');
    }
    for (const taskId of record.paused_task_ids ?? []) {
      const status = (await this.testing.get(taskId)).task.execution.status;
      if (!['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(status)) throw new Error('原 Runner 任务尚未确认停止，请先核对原任务。');
    }
    await this.checkWorkIdentity(record);
    return this.workEvent(id, `${item.function_name} · 已保留原记录，等待重新制定测试方案。`, current => {
      if (current.phase !== 'STOPPED' || current.updated_at !== record.updated_at) throw new Error('原批次状态已变化，请刷新后重试。');
      const row = current.items.find(value => value.mapping_id === mappingId)!;
      rememberWorkGeneration(row, 'PLAN', row.plan_generation_id);
      rememberWorkGeneration(row, 'CODE', row.code_generation_id);
      row.attempt_history = [...(row.attempt_history ?? []), { recorded_at: new Date().toISOString(), reason: reason.trim(),
        ...(row.plan ? { plan: row.plan } : {}), ...(row.plan_generation_id ? { plan_generation_id: row.plan_generation_id } : {}),
        ...(row.code_generation_id ? { code_generation_id: row.code_generation_id } : {}),
        ...(row.evaluator_digest ? { evaluator_digest: row.evaluator_digest } : {}), ...(row.package_digest ? { package_digest: row.package_digest } : {}),
        task_ids: row.task_ids, repair_ids: row.repair_ids, analysis: row.analysis, results: row.results }];
      if (retainedPlanGeneration) {
        row.replan_reason = reason.trim(); row.resume_plan_generation_id = retainedPlanGeneration;
        delete row.plan_generation_id; delete row.code_generation_id; row.phase = 'PENDING'; row.message = '已保留原方案草稿，等待按反馈修改。';
        return;
      }
      delete row.plan; delete row.plan_generation_id; delete row.code_generation_id; delete row.evaluator_digest; delete row.package_digest; delete row.preflight_case_id;
      row.task_ids = {}; row.repair_ids = {}; row.analysis = {}; row.results = {}; delete row.analysis_attempts; delete row.analysis_retries; delete row.skipped_comparisons;
      row.replan_reason = reason.trim(); row.phase = 'PENDING'; row.message = '等待重新制定方案。';
      if (current.first_comparison?.mapping_id === mappingId) delete current.first_comparison;
      if (current.report) { current.report_history = [...(current.report_history ?? []), current.report]; delete current.report; }
    });
  }

  async retryWork(id: string, control: ControlIdentity, mappingIds?: string[], requestId?: string): Promise<PrecisionWork> {
    const existing = this.getWork(id, control);
    if (existing.workflow === 'ORACLE_BASELINE') throw new Error('请新建判定基准工作，不会重发原请求。');
    if (requestId !== undefined && (!requestId.trim() || requestId.length > 160)) throw new Error('恢复请求标识无效。');
    const normalized = mappingIds === undefined ? null : [...new Set(mappingIds)].sort();
    const selection = JSON.stringify(normalized);
    const prior = requestId && existing.retry_requests?.find(entry => entry.request_id === requestId);
    if (prior) {
      if (!isDeepStrictEqual(prior.mapping_ids, normalized)) throw new Error('此恢复请求标识已用于其他接口。');
      return existing;
    }
    const active = this.workRetries.get(id);
    if (active) {
      if (active.selection !== selection || active.requestId !== requestId) throw new Error('已有不同范围的恢复请求正在处理，请刷新后重试。');
      return active.promise;
    }
    if (mappingIds === undefined && ['PLANNING', 'PLAN_IN_FLIGHT', 'AWAITING_APPROVAL', 'RUNNING', 'REPORTING', 'REPORT_IN_FLIGHT'].includes(existing.phase) && !existing.stop_requested) return existing;
    if (normalized?.length && existing.phase === 'RUNNING' && !existing.stop_requested &&
        isDeepStrictEqual([...(existing.active_mapping_ids ?? [])].sort(), normalized)) {
      if (!requestId) return existing;
      return this.preparations.updatePrecisionWork(id, current => {
        if (current.phase !== 'RUNNING' || current.stop_requested || !isDeepStrictEqual([...(current.active_mapping_ids ?? [])].sort(), normalized)) throw new Error('原批次状态已变化，请刷新后重试。');
        const previous = current.retry_requests?.find(entry => entry.request_id === requestId);
        if (previous) { if (!isDeepStrictEqual(previous.mapping_ids, normalized)) throw new Error('此恢复请求标识已用于其他接口。'); return false; }
        (current.retry_requests ??= []).push({ request_id: requestId, mapping_ids: normalized }); return true;
      });
    }
    const promise = this.retryWorkOnce(id, control, mappingIds, requestId).finally(() => { this.workRetries.delete(id); });
    this.workRetries.set(id, { selection, requestId, promise });
    return promise;
  }

  private async retryWorkOnce(id: string, control: ControlIdentity, mappingIds?: string[], requestId?: string): Promise<PrecisionWork> {
    this.getWork(id, control);
    const record = this.preparations.precisionWork(id);
    if (!['FAILED', 'PARTIAL', 'STOPPED'].includes(record.phase)) throw new Error('当前任务没有可继续的阶段。');
    const selected = mappingIds && new Set(mappingIds);
    if (selected && [...selected].some(id => !record.items.some(item => item.mapping_id === id))) {
      throw new Error('指定复测接口不属于原批次。');
    }
    const selective = !!selected?.size;
    if (selective && (!record.groups || record.phase === 'STOPPED' && record.stopped_from && record.stopped_from !== 'RUNNING')) throw new Error('整体方案尚未进入接口执行，不能只继续接口。');
    if (selective && record.items.some(item => selected!.has(item.mapping_id) && ['COMPLETED', 'UNKNOWN'].includes(item.phase))) throw new Error('所选接口已完成或状态待核对，不能自动继续。');
    if (selective && record.phase !== 'STOPPED' && record.items.some(item => !selected!.has(item.mapping_id) && !['COMPLETED', 'FAILED'].includes(item.phase))) throw new Error('其他接口尚未暂停，请先暂停批次再单独继续。');
    await this.checkWorkIdentity(record);
    const commit = (message: string, change: (current: PrecisionWork) => void | string) => this.preparations.updatePrecisionWork(id, current => {
      if (!isDeepStrictEqual(current, record)) {
        if (!current.stop_requested && ['PLANNING', 'PLAN_IN_FLIGHT', 'AWAITING_APPROVAL', 'RUNNING', 'REPORTING', 'REPORT_IN_FLIGHT'].includes(current.phase)) {
          const currentScope = current.active_mapping_ids?.length ? [...current.active_mapping_ids].sort() : null;
          const requestedScope = selective ? [...selected!].sort() : null;
          if (!isDeepStrictEqual(currentScope, requestedScope)) throw new Error('另一恢复请求已改变接口范围，请刷新后重试。');
          if (requestId) {
            const prior = current.retry_requests?.find(entry => entry.request_id === requestId);
            const normalized = mappingIds === undefined ? null : [...new Set(mappingIds)].sort();
            if (prior) { if (!isDeepStrictEqual(prior.mapping_ids, normalized)) throw new Error('此恢复请求标识已用于其他接口。'); return false; }
            (current.retry_requests ??= []).push({ request_id: requestId, mapping_ids: normalized });
            return true;
          }
          return false;
        }
        throw new Error('原批次状态已变化，请刷新后重试。');
      }
      const changedMessage = change(current) ?? message;
      if (requestId) (current.retry_requests ??= []).push({ request_id: requestId, mapping_ids: mappingIds === undefined ? null : [...new Set(mappingIds)].sort() });
      if (current.message !== changedMessage) { current.message = changedMessage; current.events.push({ at: new Date().toISOString(), message: changedMessage }); }
      return true;
    });
    const retryItems = record.items.filter(item => {
      if (item.phase !== 'FAILED') return false;
      if (selected) return selected.has(item.mapping_id);
      if (record.phase !== 'STOPPED') return true;
      const wasCancelled = (generationId?: string) => !!generationId &&
        this.projects.validationAssets.generations.get(record.project_id, generationId).status === 'CANCELLED';
      if (Object.values(item.repair_ids).some(id => {
        const repair = this.getRepair(id, control);
        return !['SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(repair.phase) ||
          (repair.phase === 'FAILED' && wasCancelled(repair.generation_id));
      })) return true;
      // Resuming a paused batch must preserve completed failures. Retry only a
      // model draft that was actually cancelled before any result was recorded.
      if (Object.keys(item.results).length || Object.keys(item.task_ids).length) return false;
      return [item.code_generation_id, item.plan_generation_id].some(wasCancelled);
    });
    if (record.analysis_continuation) {
      if (record.items.some(row => ['PENDING', 'PLAN', 'CODE', 'SUBMITTING', 'RUNNING'].includes(row.phase))) throw new Error('已有结果分析包含需要重新执行的阶段，请先核对原任务。');
      return commit('继续分析已有结果并整理报告，不重新运行测试。', current => {
        current.stop_requested = false;
        delete current.stopped_from;
        if (selective) current.active_mapping_ids = [...selected!]; else delete current.active_mapping_ids;
        for (const row of current.items) {
          if (selected && !selected.has(row.mapping_id)) continue;
          const failedAssets = Object.keys(row.analysis).filter(asset => row.analysis[asset] === 'FAILED' && row.results[asset]);
          if (!failedAssets.length) continue;
          row.analysis_retries = [...new Set([...(row.analysis_retries ?? []), ...failedAssets])];
          for (const asset of failedAssets) row.analysis[asset] = 'PENDING';
          row.phase = 'ANALYZING'; row.message = '等待继续分析已有结果。';
        }
        current.phase = current.items.some(row => (!selective || selected!.has(row.mapping_id)) && row.phase === 'ANALYZING') ? 'RUNNING' : selective ? 'STOPPED' : 'REPORTING';
        if (current.phase === 'STOPPED') { current.stop_requested = true; current.stopped_from = 'RUNNING'; delete current.active_mapping_ids; return '所选接口没有可继续的分析。'; }
      });
    }
    if (record.phase === 'STOPPED' && !retryItems.length && !selective) return commit('继续精度对比任务。', current => {
      current.stop_requested = false;
      delete current.active_mapping_ids;
      current.phase = current.stopped_from ?? (current.approved_at ? 'RUNNING' : current.groups ? 'AWAITING_APPROVAL' : 'PLANNING');
      delete current.stopped_from;
    });
    if (!record.groups) return commit('继续生成整体方案。', current => { current.stop_requested = false; delete current.stopped_from; delete current.active_mapping_ids; current.phase = 'PLANNING'; });
    if (selective) for (const row of record.items) for (const repairId of Object.values(row.repair_ids)) {
      const repair = this.getRepair(repairId, control);
      if (repair.work_id && repair.work_id !== id) throw new Error('修复任务属于其他批次，无法安全继续。');
      if (record.phase !== 'STOPPED' && !selected!.has(row.mapping_id) && !['SUCCEEDED', 'FAILED'].includes(repair.phase)) throw new Error('其他接口尚未确认停止，请先核对原任务。');
      if (!repair.work_id) this.preparations.updatePrecisionRepair(repairId, current => {
        if (current.work_id && current.work_id !== id) throw new Error('修复任务属于其他批次，无法安全继续。');
        if (current.work_id) return false;
        current.work_id = id; return true;
      });
    }
    const retryRepairs = new Map<string, string[]>();
    for (const item of retryItems) {
      const baselines: string[] = [];
      for (const [asset, repairId] of Object.entries(item.repair_ids)) {
        const repair = this.getRepair(repairId, control);
        if (repair.phase === 'FAILED') {
          const resumed = await this.resumeRepair(repairId, control, true);
          if (resumed.phase === 'WAITING') baselines.push(asset);
        }
        else if (!['SUCCEEDED', 'UNKNOWN'].includes(repair.phase)) baselines.push(asset);
      }
      if (baselines.length) retryRepairs.set(item.mapping_id, baselines);
    }
    return commit('继续处理未完成的接口。', current => {
      current.stop_requested = false;
      delete current.stopped_from;
      if (selective) current.active_mapping_ids = [...selected!]; else delete current.active_mapping_ids;
      const retryIds = new Set(retryItems.map(item => item.mapping_id));
      if (current.report) { current.report_history = [...(current.report_history ?? []), current.report]; delete current.report; }
      if (current.build_preparation_id && !current.build) {
        const preparation = this.getBuildPreparation(current.build_preparation_id, control);
        if (preparation.phase === 'UNKNOWN') throw new Error('原构建状态未知，请先核对原任务。');
        if (preparation.phase === 'FAILED') { delete current.build_preparation_id; current.build_attempt = (current.build_attempt ?? 0) + 1; }
      }
      for (const row of current.items.filter(item => retryIds.has(item.mapping_id))) {
        const retryAssets = retryRepairs.get(row.mapping_id);
        if (retryAssets?.length) {
          row.phase = 'RUNNING';
          for (const asset of retryAssets) { delete row.results[asset]; delete row.analysis[asset]; }
        } else if (Object.values(row.analysis).includes('FAILED')) {
          const failedAssets = Object.keys(row.analysis).filter(asset => row.analysis[asset] === 'FAILED');
          row.analysis_retries = [...new Set([...(row.analysis_retries ?? []), ...failedAssets])];
          for (const asset of failedAssets) row.analysis[asset] = 'PENDING';
          row.phase = 'ANALYZING';
        } else if (Object.keys(row.results).length || Object.keys(row.skipped_comparisons ?? {}).length) {
          // Keep settled failures without a safe retry path while other interfaces proceed.
          continue;
        } else if (row.evaluator_digest && row.package_digest && row.code_generation_id) {
          // The test was already saved before a shared build or subsequent
          // operation was interrupted. Recheck its identity before submission.
          row.phase = 'PENDING';
        } else if (row.code_generation_id) {
          const generation = this.projects.validationAssets.generations.get(current.project_id, row.code_generation_id);
          if (['RUNNING', 'CANCELLING', 'UNKNOWN', 'INTERRUPTED'].includes(generation.status)) throw new Error('原模型请求尚未确认结束，请先核对原任务。');
          if (generation.status === 'SUCCEEDED') row.phase = 'CODE';
          else { rememberWorkGeneration(row, 'CODE', row.code_generation_id); delete row.code_generation_id; row.phase = 'PLAN'; }
        } else if (row.plan_generation_id) {
          const generation = this.projects.validationAssets.generations.get(current.project_id, row.plan_generation_id);
          if (['RUNNING', 'CANCELLING', 'UNKNOWN', 'INTERRUPTED'].includes(generation.status)) throw new Error('原模型请求尚未确认结束，请先核对原任务。');
          if (generation.status === 'SUCCEEDED') row.phase = 'PLAN';
          else { rememberWorkGeneration(row, 'PLAN', row.plan_generation_id); delete row.plan_generation_id; row.phase = 'PENDING'; }
        } else row.phase = 'PENDING';
        row.message = '等待继续。';
      }
      current.phase = current.items.some(item => (!selective || selected!.has(item.mapping_id)) && !['COMPLETED', 'FAILED', 'UNKNOWN'].includes(item.phase)) ? 'RUNNING' : selective ? 'STOPPED' : 'REPORTING';
      if (current.phase === 'STOPPED') { current.stop_requested = true; current.stopped_from = 'RUNNING'; delete current.active_mapping_ids; return '所选接口没有可安全继续的阶段，请核对原记录。'; }
    });
  }

  private async checkWorkIdentity(work: PrecisionWork, verifyContents = true): Promise<void> {
    const checkMetadata = () => {
      this.requireWorkControl(work);
      const inventory = this.workSnapshot(work).inventory;
      if (inventory.digest !== work.inventory_digest ||
          this.preparationConfiguration(work.project_id, work.machine_id) !== work.configuration_digest ||
          (!work.candidate_asset_id && validationSourceCommit(this.projects.get(work.project_id)) !== work.source_commit)) throw new Error('源码、模型、机器或接口清单已变化，请核对原任务。');
    };
    checkMetadata();
    await mapAssetReads(work.asset_ids, async id => {
      const asset = verifyContents ? await this.testing.assets.verify(id) : this.testing.assets.get(id);
      if (asset.state !== 'READY' || asset.sha256 !== work.asset_digests[id]) throw new Error('所选库包已变化，请核对原任务。');
    });
    if (verifyContents) checkMetadata();
  }

  private workSnapshot(work: PrecisionWork): { inventory: PrecisionInventory; mappings: PrecisionMapping[]; active: boolean } {
    const snapshot = this.inventorySnapshot(work.project_id, work.inventory_id);
    const { inventory, mappings } = snapshot;
    const mappingsById = this.mappingIndex(mappings);
    if (inventory.digest !== work.inventory_digest || work.items.some(item => {
      const mapping = mappingsById.get(item.mapping_id);
      return !mapping || !!work.mapping_digests && mappingDigest(mapping) !== work.mapping_digests[item.mapping_id];
    })) throw new Error('原接口清单或所选映射无法核对。');
    return snapshot;
  }

  /** One durable model claim. Neither a restart nor another worker may resend it. */
  private async advanceOracleWork(id: string, signal: AbortSignal): Promise<void> {
    let work = this.preparations.precisionWork(id);
    this.requireWorkControl(work);
    // Small-case verification is an explicit follow-up on a finished draft; it keeps the work at
    // AWAITING_APPROVAL and is driven only by its own request record.
    if (work.samples_request) { await this.advanceReferenceSamples(id, signal, work); return; }
    if (work.phase === 'PLAN_IN_FLIGHT') {
      const claim = work.oracle_request;
      if (claim && Date.parse(claim.lease_until) > Date.now()) return;
      this.preparations.updatePrecisionWork(id, current => {
        if (current.workflow !== 'ORACLE_BASELINE' || current.phase !== 'PLAN_IN_FLIGHT' ||
            current.oracle_request && Date.parse(current.oracle_request.lease_until) > Date.now()) return false;
        if (current.oracle_request) current.oracle_request.unknown_reason = 'LEASE_EXPIRED';
        current.phase = 'UNKNOWN'; current.message = '原模型请求状态未知，不会自动重新发送；请查看原任务或新建工作。';
        current.events.push({ at: new Date().toISOString(), message: current.message }); return true;
      });
      return;
    }
    if (work.phase !== 'PLANNING' || work.stop_requested || signal.aborted) return;
    let snapshot: ReturnType<PrecisionAgentService['workSnapshot']>;
    let project: ReturnType<ProjectService['get']>;
    let config: OptimizationConfig;
    try {
      await this.checkWorkIdentity(work);
      if (signal.aborted) return;
      snapshot = this.workSnapshot(work);
      const selected = work.oracle_mappings;
      if (!selected || selected.length !== work.items.length || selected.some((mapping, index) =>
        mapping.mapping_id !== work.items[index].mapping_id || mappingDigest(mapping) !== work.mapping_digests?.[mapping.mapping_id])) {
        throw new Error('原任务固定的接口映射无法核对。');
      }
      project = this.projects.get(work.project_id);
      config = loadOptimizationConfig(project.config_path).config;
    } catch (error) {
      if (signal.aborted) return;
      this.requireWorkControl(work);
      this.preparations.updatePrecisionWork(id, current => {
        if (current.workflow !== 'ORACLE_BASELINE' || current.phase !== 'PLANNING' || current.stop_requested) return false;
        // Fixed inputs failed validation before dispatch. There is no in-flight provider request to reconcile.
        current.phase = 'FAILED'; current.message = safeWorkError(error);
        current.events.push({ at: new Date().toISOString(), message: current.message }); return true;
      });
      return;
    }
    const requestId = randomUUID(), now = new Date();
    let claimed = false;
    work = this.preparations.updatePrecisionWork(id, current => {
      if (signal.aborted || current.workflow !== 'ORACLE_BASELINE' || current.phase !== 'PLANNING' || current.stop_requested ||
          current.input_digest !== work.input_digest || current.updated_at !== work.updated_at || current.oracle_request) return false;
      current.oracle_request = { request_id: requestId, started_at: now.toISOString(), lease_until: new Date(now.getTime() + 75_000).toISOString() };
      current.phase = 'PLAN_IN_FLIGHT'; current.message = '正在根据固定接口和可用证据制定判定基准。';
      current.events.push({ at: now.toISOString(), message: current.message });
      claimed = true; return true;
    });
    if (!claimed) return;
    const heartbeat = setInterval(() => {
      try {
        this.requireWorkControl(work);
        this.preparations.updatePrecisionWork(id, current => {
          if (signal.aborted || current.phase !== 'PLAN_IN_FLIGHT' || current.oracle_request?.request_id !== requestId) return false;
          current.oracle_request.lease_until = new Date(Date.now() + 75_000).toISOString(); return true;
        });
      } catch { /* A lost lease cannot authorize another model request. */ }
    }, 15_000);
    heartbeat.unref();
    let modelReturned = false;
    const total = work.items.length;
    const collected: PrecisionOracleBaseline[] = [];
    const failed: string[] = [];
    try {
      // 一次只向模型要一个接口：证据和判据很长，批量请求会被输出上限截断。
      for (const [index, item] of work.items.entries()) {
        if (signal.aborted) return;
        const mapping = (work.oracle_mappings ?? []).find(one => one.mapping_id === item.mapping_id);
        if (!mapping) { failed.push(item.function_name + '：缺少固定映射'); continue; }
        this.requireWorkControl(work);
        this.preparations.updatePrecisionWork(id, current => {
          if (signal.aborted || current.oracle_request?.request_id !== requestId) return false;
          current.message = '正在生成第 ' + (index + 1) + '/' + total + ' 个接口的判定基准：' + item.function_name + '…';
          return true;
        });
        try {
          const proposal = await this.oraclePlanner({ dataDir: this.projects.dataDir, project, config, inventory: snapshot.inventory,
            mappings: work.oracle_mappings!, work, assets: this.testing.assets, signal, only: [item.mapping_id] });
          modelReturned = true;
          if (signal.aborted) return;
          await this.checkWorkIdentity(work);
          collected.push(...proposal.baselines);
          this.requireWorkControl(work);
          this.preparations.updatePrecisionWork(id, current => {
            if (signal.aborted || current.oracle_request?.request_id !== requestId) return false;
            current.oracle_baselines = [...collected];
            current.message = '已生成 ' + collected.length + '/' + total + ' 个接口的判定基准：' + item.function_name + ' 完成。';
            current.events.push({ at: new Date().toISOString(), message: current.message });
            return true;
          });
        } catch (error) {
          if (signal.aborted) return;
          failed.push(item.function_name + '：' + safeWorkError(error));
        }
      }
      if (failed.length) throw new Error(failed.join('；'));
      const ids = collected.map(row => row.mapping_id);
      if (ids.length !== work.items.length || new Set(ids).size !== ids.length || work.items.some(row => !ids.includes(row.mapping_id))) {
        throw new Error('模型方案未完整覆盖固定接口。');
      }
      this.requireWorkControl(work);
      this.preparations.updatePrecisionWork(id, current => {
        if (signal.aborted || current.workflow !== 'ORACLE_BASELINE' || current.stop_requested || current.oracle_request?.request_id !== requestId ||
            !(current.phase === 'PLAN_IN_FLIGHT' || current.phase === 'UNKNOWN' && current.oracle_request.unknown_reason === 'LEASE_EXPIRED')) return false;
        current.oracle_baselines = collected;
        current.plan_digest = digest(collected);
        delete current.oracle_request.unknown_reason;
        current.phase = 'AWAITING_APPROVAL'; current.message = '判定基准草稿已生成，请审阅证据和待核对事项；尚未执行测试。';
        for (const item of current.items) item.message = '判定基准已生成，尚未执行测试。';
        current.events.push({ at: new Date().toISOString(), message: current.message }); return true;
      });
    } catch (error) {
      if (signal.aborted) return;
      this.requireWorkControl(work);
      const message = `${modelReturned ? '模型结果或固定身份无法核对' : '未取得可审阅的判定基准'}：${safeWorkError(error)}；不会自动重发原模型请求。`;
      this.preparations.updatePrecisionWork(id, current => {
        if (current.workflow !== 'ORACLE_BASELINE' || current.stop_requested || current.oracle_request?.request_id !== requestId ||
            !(current.phase === 'PLAN_IN_FLIGHT' || current.phase === 'UNKNOWN' && current.oracle_request.unknown_reason === 'LEASE_EXPIRED')) return false;
        current.phase = 'FAILED'; current.message = message;
        delete current.oracle_request.unknown_reason;
        current.events.push({ at: new Date().toISOString(), message }); return true;
      });
    } finally { clearInterval(heartbeat); }
  }

  /**
   * Starts or resumes small-case verification of each interface's reference program. Only this
   * explicit call sends a model request; the batches then advance inside one bounded step.
   */
  async requestReferenceSamples(id: string, control: ControlIdentity): Promise<PrecisionWork> {
    const record = this.getWork(id, control);
    if (record.workflow !== 'ORACLE_BASELINE') throw new Error('只有判定基准工作包含参考程序验证。');
    if (record.phase !== 'AWAITING_APPROVAL' || !record.oracle_baselines?.length) throw new Error('判定基准尚未生成，请先完成上一步。');
    if (record.samples_request) throw new Error('参考程序正在生成，请等待当前批次结束。');
    const current = this.preparations.updatePrecisionWork(id, work => {
      if (work.workflow !== 'ORACLE_BASELINE' || work.phase !== 'AWAITING_APPROVAL' || !work.oracle_baselines?.length) return false;
      if (work.samples_request) return false;
      const now = new Date().toISOString();
      const existing = new Map((work.sample_verifications ?? []).map(row => [row.mapping_id, row]));
      // Already decided rows keep their verdict; only unfinished ones are attempted again.
      work.sample_verifications = work.items.map(item => {
        const row = existing.get(item.mapping_id);
        if (row && REFERENCE_TERMINAL.has(row.state) && !REFERENCE_RETRYABLE.has(row.state)) return row;
        return { mapping_id: item.mapping_id, state: 'PENDING' as const, cases: [], attempts: 0, updated_at: now };
      });
      work.samples_request = { request_id: randomUUID(), started_at: now, lease_until: now, batch_index: 0,
        batch_size: REFERENCE_BATCH_SIZE, state: 'PENDING' };
      // Replace any earlier failure text so the page never shows a stale reason for a new run.
      work.message = `开始生成参考程序并执行小用例，按每批 ${REFERENCE_BATCH_SIZE} 个接口推进。`;
      work.events.push({ at: now, message: work.message });
      return true;
    });
    void this.advanceWork(id).catch(() => { /* Persisted state is reconciled on the next scan. */ });
    return current;
  }

  /**
   * Runs one claim of the batch loop. A batch is one model request plus the local execution of
   * every program it returned; a disagreement gets exactly one revision request before the row
   * is reported as unresolved instead of being retried indefinitely.
   */
  private async advanceReferenceSamples(id: string, signal: AbortSignal, work: PrecisionWork): Promise<void> {
    const claim = work.samples_request;
    if (!claim) return;
    if (claim.state === 'IN_FLIGHT') {
      if (Date.parse(claim.lease_until) > Date.now()) return;
      // The earlier request never reported back. Its provider outcome is unknown, so the same
      // batch is not sent again on a timer.
      this.releaseSamples(id, claim.request_id, '上一批参考程序请求状态未知，不会自动重发；请核对后再次生成。');
      return;
    }
    let claimed = false;
    this.preparations.updatePrecisionWork(id, current => {
      if (signal.aborted || !current.samples_request || current.samples_request.request_id !== claim.request_id) return false;
      current.samples_request.state = 'IN_FLIGHT';
      current.samples_request.lease_until = new Date(Date.now() + 75_000).toISOString();
      claimed = true; return true;
    });
    if (!claimed) return;
    const requestId = claim.request_id;
    const heartbeat = setInterval(() => {
      try {
        this.requireWorkControl(work);
        this.preparations.updatePrecisionWork(id, current => {
          if (signal.aborted || !current.samples_request || current.samples_request.request_id !== requestId) return false;
          current.samples_request.lease_until = new Date(Date.now() + 75_000).toISOString(); return true;
        });
      } catch { /* A lost lease cannot authorize another request. */ }
    }, 15_000);
    heartbeat.unref();
    try {
      let config: OptimizationConfig;
      try {
        await this.checkWorkIdentity(work);
        config = loadOptimizationConfig(this.projects.get(work.project_id).config_path).config;
      } catch (error) {
        if (signal.aborted) return;
        this.releaseSamples(id, requestId, `参考程序验证无法开始：${safeWorkError(error)}`);
        return;
      }
      for (;;) {
        if (signal.aborted) return;
        const current = this.preparations.precisionWork(id);
        if (!current.samples_request || current.samples_request.request_id !== requestId) return;
        const rows = new Map((current.sample_verifications ?? []).map(row => [row.mapping_id, row]));
        // Only interfaces that still need a verdict enter a batch: an already decided row must not
        // be regenerated just because it sits inside the next window of items.
        const pendingItems = current.items.filter(item => !REFERENCE_TERMINAL.has(rows.get(item.mapping_id)?.state ?? 'PENDING'));
        if (!pendingItems.length) { this.releaseSamples(id, requestId, '参考程序验证已完成。'); return; }
        const batch = pendingItems.slice(0, REFERENCE_BATCH_SIZE);
        const done = current.items.length - pendingItems.length;
        const targets = this.referenceTargets(current, batch.map(item => item.mapping_id));
        if (targets.length !== batch.length) {
          this.releaseSamples(id, requestId, '判定基准与所选接口不一致，无法生成参考程序。');
          return;
        }
        const ids = new Set(batch.map(item => item.mapping_id));
        const round = Math.floor(done / REFERENCE_BATCH_SIZE) + 1;
        this.preparations.updatePrecisionWork(id, record => {
          if (!record.samples_request || record.samples_request.request_id !== requestId) return false;
          record.samples_request.batch_index = done;
          for (const row of record.sample_verifications ?? []) {
            if (ids.has(row.mapping_id) && !REFERENCE_TERMINAL.has(row.state)) { row.state = 'GENERATING'; row.updated_at = new Date().toISOString(); }
          }
          record.events.push({ at: new Date().toISOString(), message: `正在生成第 ${round} 批参考程序（${batch.length} 个接口）。` });
          return true;
        });
        try {
          await this.verifyReferenceBatch(id, requestId, current, targets, config, signal);
        } catch (error) {
          if (signal.aborted) return;
          const message = safeWorkError(error);
          this.preparations.updatePrecisionWork(id, record => {
            if (!record.samples_request || record.samples_request.request_id !== requestId) return false;
            for (const row of record.sample_verifications ?? []) {
              if (ids.has(row.mapping_id) && row.state === 'GENERATING') {
                row.state = 'PENDING'; row.last_error = message; row.updated_at = new Date().toISOString();
              }
            }
            return true;
          });
          this.releaseSamples(id, requestId, `第 ${round} 批参考程序未完成：${message}；不会自动重发。`);
          return;
        }
      }
    } finally { clearInterval(heartbeat); }
  }

  /**
   * Makes one interface comparable without touching the repository: the catalog target and its
   * evaluator draft are appended here, then the generated program is saved into that draft.
   * A new interface no longer needs a human to hand-edit catalog data first.
   */
  async registerTestingTarget(id: string, control: ControlIdentity, mappingId: string, options?: { package_version?: string })
    : Promise<{ plan: TestingPlanRef; case_ids: string[]; evaluator_digest: string; target_id: string; created: boolean }> {
    const work = this.getWork(id, control);
    if (work.workflow !== 'ORACLE_BASELINE') throw new Error('只有判定基准工作可以登记测试目标。');
    const plan = (work.formal_plans ?? []).find(one => one.mapping_id === mappingId);
    if (!plan || plan.state !== 'READY') throw new Error('该接口还没有可执行的正式用例。');
    const symbols = this.referenceSymbols(work, mappingId);
    const mapping = (work.oracle_mappings ?? []).find(one => one.mapping_id === mappingId);
    const project = this.projects.get(work.project_id);
    const packageId = `project-${work.project_id.slice(0, 8)}`;
    const packageVersion = options?.package_version ?? '0.1.0';
    const registered = registerPrecisionTarget({ catalogRoot: path.join(this.projects.dataDir, 'catalog'),
      project_id: work.project_id, package_id: packageId, package_version: packageVersion, api: symbols.candidate,
      source_files: sourceFilesFromEvidence(mapping?.evidence ?? []) });

    const refreshed = await this.generateCorrectnessScripts(id, control);
    const script = (refreshed.correctness_scripts ?? []).find(one => one.mapping_id === mappingId);
    if (!script) throw new Error('测试程序未生成，无法保存为测试资产。');
    const draft = this.projects.validationAssets.get(project, packageId, packageVersion, registered.target_id);
    const cases = plan.cases.map(one => ({ case_id: precisionCaseId(symbols.candidate, one),
      parameters: { ...(JSON.parse(one.params_text) as Record<string, unknown>), w: one.width, h: one.height },
      threads: 1 }));
    const saved = this.projects.validationAssets.save(project, packageId, packageVersion, registered.target_id, {
      expected_digest: draft.evaluator_digest,
      source: 'uploaded',
      correctness_script: generatedTestEntrypoint('correctness'),
      performance_script: draft.performance_script,
      cases,
      workloads: draft.workloads,
      oracle_description: `判定基准：参考程序 ${script.reference_digest}（冻结于本接口的小用例验证）；被测库只被观察，输出与参考逐项比较。`,
      benchmark_description: draft.benchmark_description,
      tolerance_rule: '与冻结参考程序逐项相等，绝对/相对误差为 0；返回状态为成功。',
      tolerance_absolute: 0,
      tolerance_relative: 0,
      candidate_artifact: draft.candidate_artifact,
      setup_script: draft.setup_script,
      test_plan: { ...draft.test_plan, candidate_api: symbols.candidate, baseline_api: symbols.comparison },
      supporting_files: [
        { path: 'support/corepilot_test.py', content: VALIDATION_PYTHON_HARNESS },
        { path: 'support/test-correctness.py', content: script.script },
      ],
    });
    return { plan: { package_id: packageId, package_version: packageVersion, target_id: registered.target_id },
      case_ids: cases.map(one => one.case_id), evaluator_digest: saved.evaluator_digest,
      target_id: registered.target_id, created: registered.created };
  }
  /**
   * Produces the correctness test for every confirmed formal plan and stores it on the work.
   * Generation is deterministic: the expected values come from the frozen reference program, so
   * the file can be reviewed before anything is submitted to a machine.
   */
  async generateCorrectnessScripts(id: string, control: ControlIdentity): Promise<PrecisionWork> {
    const record = this.getWork(id, control);
    if (record.workflow !== 'ORACLE_BASELINE') throw new Error('只有判定基准工作包含正式用例。');
    if (record.phase !== 'AWAITING_APPROVAL') throw new Error('当前工作状态不允许生成测试程序。');
    const plans = record.formal_plans ?? [];
    if (!plans.some(plan => plan.state === 'READY')) throw new Error('还没有可执行的正式用例，请先生成清单。');
    const rows = new Map((record.sample_verifications ?? []).map(row => [row.mapping_id, row]));
    const mappings = new Map((record.oracle_mappings ?? []).map(one => [one.mapping_id, one]));
    const now = new Date().toISOString();
    const blocked: string[] = [];
    const scripts = plans.flatMap(plan => {
      if (plan.state !== 'READY') return [];
      const row = rows.get(plan.mapping_id);
      // A program that no longer matches the plan would produce different expected values.
      if (!row?.program || row.program.digest !== plan.program_digest) return [];
      const mapping = mappings.get(plan.mapping_id);
      try {
        const script = buildCorrectnessScript({ program: row.program, cases: plan.cases,
          symbols: this.referenceSymbols(record, plan.mapping_id),
          layout: precisionLayout(mapping), element_bytes: precisionElementBytes(mapping),
          call: this.callSpec(record, plan.mapping_id, expectedOutputKeys(row)) });
        return [{ mapping_id: plan.mapping_id, script, digest: createHash('sha256').update(script).digest('hex'),
          reference_digest: row.program.digest, generated_at: now }];
      } catch (error) { blocked.push(`${plan.mapping_id}：${(error as Error).message}`); return []; }
    });
    if (!scripts.length) throw new Error(`没有可生成测试程序的接口：${blocked.join('；') || '参考程序与正式用例清单不一致。'}`);
    return this.preparations.updatePrecisionWork(id, work => {
      if (work.workflow !== 'ORACLE_BASELINE' || work.phase !== 'AWAITING_APPROVAL') return false;
      work.correctness_scripts = scripts;
      work.events.push({ at: now, message: `已生成 ${scripts.length} 份测试程序，可在提交前审阅。` });
      return true;
    });
  }

  /**
   * Produces the correctness test for a confirmed formal plan. The expected values come from the
   * frozen reference program, so this is reviewable before anything runs on a machine.
   */
  async correctnessScript(id: string, control: ControlIdentity, mappingId: string):
    Promise<{ script: string; note: string }> {
    const work = this.getWork(id, control);
    const plan = (work.formal_plans ?? []).find(one => one.mapping_id === mappingId);
    if (!plan || plan.state !== 'READY') throw new Error('该接口还没有可执行的正式用例。');
    const row = (work.sample_verifications ?? []).find(one => one.mapping_id === mappingId);
    if (!row?.program || row.program.digest !== plan.program_digest) throw new Error('参考程序与正式用例清单不一致，请重新生成。');
    const symbols = this.referenceSymbols(work, mappingId);
    const mapping = (work.oracle_mappings ?? []).find(one => one.mapping_id === mappingId);
    const script = buildCorrectnessScript({ program: row.program, cases: plan.cases, symbols,
      layout: precisionLayout(mapping), element_bytes: precisionElementBytes(mapping),
      call: this.callSpec(work, mappingId, expectedOutputKeys(row)) });
    return { script, note: scriptDigestNote(row.program) };
  }

  /** Both spellings recorded for each side; IPPI-FT exports C++ mangled names. */
  private referenceSymbols(work: PrecisionWork, mappingId: string): ReferenceSymbols {
    const mapping = (work.oracle_mappings ?? []).find(one => one.mapping_id === mappingId);
    const item = work.items.find(one => one.mapping_id === mappingId);
    const members = mapping?.members ?? [];
    // The candidate is the library this run loads: the selected asset, or — for a baseline work,
    // where nothing is selected — the source-side member that carries no asset id.
    const candidate = (work.candidate_asset_id
      ? members.find(member => member.asset_id === work.candidate_asset_id)
      : members.find(member => member.asset_id === undefined))
      ?? members.find(member => member.asset_id === undefined);
    const comparison = members.find(member => member !== candidate && member.asset_id !== undefined)
      ?? members.find(member => member !== candidate);
    return { candidate: candidate?.function_name ?? item?.function_name ?? '',
      candidate_aliases: [], comparison: comparison?.function_name ?? '' };
  }

  /**
   * The call spec comes from the recorded header declaration. Without one the generator would have
   * to guess the argument list, which is exactly what produced a script that could not run.
   */
  private callSpec(work: PrecisionWork, mappingId: string, outputKeys: string[]): PrecisionCallSpec {
    const mapping = (work.oracle_mappings ?? []).find(one => one.mapping_id === mappingId);
    const symbols = this.referenceSymbols(work, mappingId);
    const seen: string[] = [];
    for (const name of [symbols.candidate, symbols.comparison]) {
      if (!name || seen.includes(name)) continue;
      seen.push(name);
      const declaration = declarationFor(mapping, name);
      if (declaration) return buildCallSpec(declaration.replace(/\s+/g, ' ').trim(), outputKeys);
    }
    throw new Error(`固定证据里没有 ${symbols.candidate || mappingId} 的 C 声明，无法确定调用方式；请先补充头文件证据。`);
  }

  /**
   * Builds the formal case list for every interface from the programs that already passed their
   * small cases. This is deterministic: no provider request, and no formal case without a
   * frozen program to produce its expected values.
   */
  async buildFormalPlans(id: string, control: ControlIdentity, options?: unknown): Promise<PrecisionWork> {
    const chosen = checkedFormalOptions(options);
    const record = this.getWork(id, control);
    if (record.workflow !== 'ORACLE_BASELINE') throw new Error('只有判定基准工作包含正式用例。');
    if (record.phase !== 'AWAITING_APPROVAL') throw new Error('当前工作状态不允许生成正式用例。');
    if (record.samples_request) throw new Error('参考程序仍在生成，请等待当前批次结束。');
    const current = this.preparations.updatePrecisionWork(id, work => {
      if (work.workflow !== 'ORACLE_BASELINE' || work.phase !== 'AWAITING_APPROVAL' || work.samples_request) return false;
      const now = new Date().toISOString();
      const rows = new Map((work.sample_verifications ?? []).map(row => [row.mapping_id, row]));
      work.formal_plans = work.items.map(item => formalPlanFor(item.mapping_id, rows.get(item.mapping_id), now, chosen));
      const ready = work.formal_plans.filter(plan => plan.state === 'READY');
      work.events.push({ at: now, message: `已按 ${chosen.sizes.join('/')} 每尺寸 ${chosen.per_size} 例生成正式用例清单：${ready.length} 个接口可执行，${work.formal_plans.length - ready.length} 个接口缺少通过的参考程序。` });
      return true;
    });
    return current;
  }

  private releaseSamples(id: string, requestId: string, message: string): void {
    this.preparations.updatePrecisionWork(id, current => {
      if (!current.samples_request || current.samples_request.request_id !== requestId) return false;
      current.samples_request = undefined;
      current.message = message;
      current.events.push({ at: new Date().toISOString(), message }); return true;
    });
  }

  /** One batch: request the programs, run them locally, then allow a single revision request. */
  private async verifyReferenceBatch(id: string, requestId: string, work: PrecisionWork, targets: ReferenceTarget[],
    config: OptimizationConfig, signal: AbortSignal): Promise<void> {
    const planned = await this.referencePlanner({ dataDir: this.projects.dataDir, project_id: work.project_id, work, config, targets, signal });
    this.applyReferenceDrafts(id, requestId, planned.drafts, planned.missing);
    const failing = await this.executeReferenceDrafts(id, requestId);
    if (!failing.length || signal.aborted) return;
    const revisionTargets = targets.filter(target => failing.some(one => one.mapping_id === target.mapping_id));
    const revised = await this.referencePlanner({ dataDir: this.projects.dataDir, project_id: work.project_id, work, config,
      targets: revisionTargets, revisions: failing, signal });
    this.applyReferenceDrafts(id, requestId, revised.drafts, revised.missing);
    await this.executeReferenceDrafts(id, requestId);
  }

  private referenceTargets(work: PrecisionWork, mappingIds: string[]): ReferenceTarget[] {
    const baselines = new Map((work.oracle_baselines ?? []).map(one => [one.mapping_id, one]));
    const mappings = new Map((work.oracle_mappings ?? []).map(one => [one.mapping_id, one]));
    const names = work.asset_names ?? {};
    const items = new Map(work.items.map(one => [one.mapping_id, one]));
    return mappingIds.flatMap(mappingId => {
      const baseline = baselines.get(mappingId), mapping = mappings.get(mappingId), item = items.get(mappingId);
      if (!baseline || !mapping || !item) return [];
      return [{ mapping_id: mappingId, function_name: item.function_name, baseline,
        symbols: mapping.members.map(member => ({
          role: (member.asset_id && member.asset_id === work.candidate_asset_id ? 'candidate' : 'comparison') as 'candidate' | 'comparison',
          library: (member.asset_id ? names[member.asset_id] : undefined) ?? member.library_name,
          symbol: member.function_name })) }];
    });
  }

  /** Saves the drafts without a verdict yet: execution decides whether each row passes. */
  private applyReferenceDrafts(id: string, requestId: string, drafts: ReferenceProgramDraft[], missing: string[]): void {
    this.preparations.updatePrecisionWork(id, record => {
      if (!record.samples_request || record.samples_request.request_id !== requestId) return false;
      const byId = new Map(drafts.map(one => [one.mapping_id, one]));
      for (const row of record.sample_verifications ?? []) {
        const draft = byId.get(row.mapping_id);
        if (!draft) continue;
        // A decided row is not rewritten by a later batch that happens to include it.
        if (REFERENCE_TERMINAL.has(row.state)) continue;
        row.attempts = (row.attempts ?? 0) + 1;
        row.updated_at = new Date().toISOString();
        if (draft.diagnosis === 'RULE') {
          row.state = 'UNRESOLVED';
          row.last_error = draft.note ?? '判定基准的规则不足以算出确定结果。';
          continue;
        }
        row.program = draft.program;
        row.cases = draft.cases;
        delete row.last_error;
        row.state = 'RUNNING';
      }
      // A target the model left out has no defensible rule; it is reported, not guessed.
      for (const mappingId of missing) {
        const row = (record.sample_verifications ?? []).find(one => one.mapping_id === mappingId);
        if (!row || REFERENCE_TERMINAL.has(row.state)) continue;
        row.state = 'BLOCKED';
        row.last_error = '判定基准缺少可执行的规则，模型未给出参考程序。';
        row.updated_at = new Date().toISOString();
      }
      record.events.push({ at: new Date().toISOString(),
        message: `已取得 ${drafts.length} 份参考程序${missing.length ? `，${missing.length} 个接口缺少规则` : ''}。` });
      return true;
    });
  }

  /** Runs every draft waiting for a verdict and returns the rows that still disagree. */
  private async executeReferenceDrafts(id: string, requestId: string): Promise<PendingRevision[]> {
    const rows = this.preparations.precisionWork(id).sample_verifications ?? [];
    for (const row of rows) {
      if (row.state !== 'RUNNING' || !row.program) continue;
      const outcomes = await this.referenceRunner({ program: row.program, cases: row.cases });
      const executed = row.cases.map((one, index) => {
        const outcome = outcomes[index];
        return outcome?.value !== undefined
          ? { ...one, actual: outcome.value, actual_text: referenceText(outcome.value) }
          : { ...one, actual_text: outcome?.error ?? '未返回结果' };
      });
      this.preparations.updatePrecisionWork(id, record => {
        if (!record.samples_request || record.samples_request.request_id !== requestId) return false;
        const target = (record.sample_verifications ?? []).find(one => one.mapping_id === row.mapping_id);
        if (!target || target.state !== 'RUNNING' || target.program?.digest !== row.program?.digest) return false;
        target.cases = executed;
        target.updated_at = new Date().toISOString();
        if (currentFailures(executed).length === 0) { target.state = 'PASSED'; delete target.last_error; }
        return true;
      });
    }
    // A row whose cases still disagree is complete for this draft: another round would only
    // repeat the same rule, so it stops as unresolved after the revision allowed by the batch.
    const pending: PendingRevision[] = [];
    const latest = this.preparations.precisionWork(id).sample_verifications ?? [];
    for (const row of latest) {
      if (row.state !== 'RUNNING' || !row.program) continue;
      const failures = currentFailures(row.cases);
      const retried = row.attempts > 1;
      this.preparations.updatePrecisionWork(id, record => {
        if (!record.samples_request || record.samples_request.request_id !== requestId) return false;
        const target = (record.sample_verifications ?? []).find(one => one.mapping_id === row.mapping_id);
        if (!target || target.state !== 'RUNNING' || target.program?.digest !== row.program?.digest) return false;
        if (!retried) return false;
        target.state = 'UNRESOLVED';
        target.last_error = failures.join('；');
        target.updated_at = new Date().toISOString();
        return true;
      });
      if (!retried) pending.push({ mapping_id: row.mapping_id, program: row.program, cases: row.cases, failures });
    }
    return pending;
  }

  private async advanceWork(id: string): Promise<void> {
    if (this.workSteps.has(id)) return;
    const controller = new AbortController();
    this.workSteps.set(id, controller);
    try {
      await this.advanceWorkStep(id, controller.signal);
    } finally {
      this.workSteps.delete(id);
      if (controller.signal.aborted) {
        const work = this.preparations.precisionWork(id);
        this.requireWorkControl(work);
        const pauseId = (controller.signal.reason as { pause_request_id?: string } | undefined)?.pause_request_id;
        if (work.stop_requested && (!pauseId || work.pause_request_id === pauseId)) {
          // A child can acquire its durable identity while the stop request is in flight.
          const stopped = this.stopWorkState(id, work.control_identity, pauseId);
          if (stopped.phase !== 'STOPPED') this.preparations.updatePrecisionWork(id, current => {
            if (!current.stop_requested || pauseId && current.pause_request_id !== pauseId || current.phase === 'STOPPED') return false;
            current.phase = 'STOPPED'; current.message = '任务已暂停。';
            current.events.push({ at: new Date().toISOString(), message: current.message }); return true;
          });
        }
      }
    }
  }

  private async advanceWorkStep(id: string, signal: AbortSignal): Promise<void> {
    let work = this.preparations.precisionWork(id);
    this.requireWorkControl(work);
    if (work.workflow === 'ORACLE_BASELINE') { await this.advanceOracleWork(id, signal); return; }
    const markUnknown = (message: string) => {
      this.requireWorkControl(work);
      this.preparations.updatePrecisionWork(id, current => {
        if (signal.aborted || current.stop_requested || !['PLANNING', 'AWAITING_APPROVAL', 'RUNNING', 'REPORTING'].includes(current.phase)) return false;
        current.phase = 'UNKNOWN'; current.message = message;
        current.events.push({ at: new Date().toISOString(), message }); return true;
      });
    };
    if (work.phase === 'PLAN_IN_FLIGHT' || work.phase === 'REPORT_IN_FLIGHT') {
      this.workEvent(id, '原模型请求状态未知，请核对原任务。', current => { current.phase = 'UNKNOWN'; }); return;
    }
    // Poll immutable identities without hashing every package on every tick.
    // Model evidence, approval, testing assets and reports each validate at use.
    try { await this.checkWorkIdentity(work, false); }
    catch (error) { markUnknown((error as Error).message); return; }
    work = this.preparations.precisionWork(id);
    if (work.phase === 'STOPPED') return;
    if (work.stop_requested) {
      this.stopWorkState(id, work.control_identity); return;
    }
    // An analysis continuation only reads frozen results. In particular, it
    // must never create a new Runner preflight under a different work ID.
    if (!work.analysis_continuation && (work.phase === 'PLANNING' || work.phase === 'AWAITING_APPROVAL' || work.phase === 'RUNNING')) {
      // The probe itself verifies the bytes it stages. Repeatedly hashing all
      // packages while merely reconciling an unknown Runner adds no safety;
      // verify them again at the gate before planning, approval or execution.
      const verifyAtGate = work.phase === 'PLANNING' || !!work.asset_ids.length && work.library_load_preflight?.state !== 'PASSED';
      if (signal.aborted) return;
      // Persist the identity before any remote execution. An interrupted probe is
      // never silently repeated (in particular after a possible SIGILL).
      if (!work.library_load_preflight && work.asset_ids.length) {
        const prior = this.preparations.precisionWorks().find(other => other.work_id !== work.work_id && other.machine_id === work.machine_id &&
          other.library_load_preflight && (['IN_FLIGHT', 'UNKNOWN'].includes(other.library_load_preflight.state) || other.library_load_preflight.illegal_instruction) &&
          // The first preflight implementation emitted this specific message
          // only before staging or submitting any Runner experiment. Preserve
          // its historic UNKNOWN record, but do not fence a new request as if
          // a remote process might have been started.
          !(other.library_load_preflight.state === 'UNKNOWN' && other.library_load_preflight.message.includes('Runner 不支持受控库加载预检，请更新并启用资源约束。')) &&
          !(other.library_load_preflight.state === 'UNKNOWN' && other.library_load_preflight.message.includes('源码必须位于独立运行目录的 source/ 下')) &&
          (other.library_load_preflight.submission_attempted !== false || other.library_load_preflight.illegal_instruction) &&
          work.asset_ids.some(assetId => other.asset_digests[assetId] === work.asset_digests[assetId] &&
            (!other.library_load_preflight?.illegal_instruction || !other.library_load_preflight.failed_asset_id || other.library_load_preflight.failed_asset_id === assetId)));
        if (prior?.library_load_preflight) {
          this.workEvent(id, `相同机器和库包已有未确认或非法指令的预检 ${prior.library_load_preflight.experiment_id}，请先核对原实验；尚未取得精度结论。`, current => { current.phase = 'UNKNOWN'; });
          return;
        }
        const experimentId = `precision-library-load:${work.work_id}`;
        let claimed = false;
        work = this.preparations.updatePrecisionWork(id, current => {
          if (signal.aborted || current.stop_requested || current.library_load_preflight ||
              !['PLANNING', 'AWAITING_APPROVAL', 'RUNNING'].includes(current.phase)) return false;
          current.library_load_preflight = { state: 'IN_FLIGHT', experiment_id: experimentId, submission_attempted: false,
            started_at: new Date().toISOString(), message: '正在检查目标 Runner 上的库依赖与初始化。' };
          current.message = '正在执行库包加载预检。';
          current.events.push({ at: new Date().toISOString(), message: current.message });
          claimed = true; return true;
        });
        if (!claimed) return;
        let submissionAttempted = false;
        try {
          const result = await this.libraryPreflight({ workId: work.work_id, experimentId, assetIds: work.asset_ids, digests: work.asset_digests,
            machine: this.projects.machines.resolve(work.machine_id), assets: this.testing.assets, signal, controlIdentity: work.control_identity,
            onProgress: message => {
              if (signal.aborted) return;
              this.requireWorkControl(work);
              const text = safeWorkError(message, this.projects.machines.resolve(work.machine_id).runner.token).slice(0, 1000);
              if (!text) return;
              this.preparations.updatePrecisionWork(id, current => {
                const preflight = current.library_load_preflight;
                if (signal.aborted || current.stop_requested || !['PLANNING', 'AWAITING_APPROVAL', 'RUNNING'].includes(current.phase) ||
                    preflight?.experiment_id !== experimentId || preflight.state !== 'IN_FLIGHT' || preflight.message === text) return false;
                preflight.message = text;
                current.message = text;
                current.events.push({ at: new Date().toISOString(), message: text });
                return true;
              });
            },
            onSubmission: runnerStoreInstanceId => {
              signal.throwIfAborted();
              this.requireWorkControl(work);
              this.workEvent(id, '正在提交库包加载预检。', current => {
                if (current.stop_requested || !['PLANNING', 'AWAITING_APPROVAL', 'RUNNING'].includes(current.phase) ||
                    current.library_load_preflight?.experiment_id !== experimentId || current.library_load_preflight.state !== 'IN_FLIGHT') throw new Error('库包预检身份或任务状态已变化。');
                current.library_load_preflight.submission_attempted = true;
                current.library_load_preflight.runner_store_instance_id = runnerStoreInstanceId;
              });
              submissionAttempted = true;
            } });
          this.requireWorkControl(work);
          if (signal.aborted || this.preparations.precisionWork(id).stop_requested) return;
          const message = result.ok ? '所选库包已通过目标机器加载预检；源码产物将在构建后检查。' : result.message;
          work = this.workEvent(id, message, current => {
            if (current.stop_requested || current.library_load_preflight?.experiment_id !== experimentId || current.library_load_preflight.state !== 'IN_FLIGHT') throw new Error('库包预检身份或任务状态已变化。');
            current.library_load_preflight = { ...current.library_load_preflight, state: result.ok ? 'PASSED' : 'FAILED', experiment_id: experimentId, message, confirmed_at: new Date().toISOString(),
              ...(result.ok ? { checked_assets: result.checked_assets } : { failed_asset_id: result.failed_asset_id, illegal_instruction: result.illegal_instruction }) };
            if (!result.ok) current.phase = 'FAILED';
          });
          if (!result.ok) return;
        } catch (error) {
          if (signal.aborted || this.preparations.precisionWork(id).stop_requested) return;
          this.requireWorkControl(work);
          const reason = safeWorkError(error, this.projects.machines.resolve(work.machine_id).runner.token);
          const message = submissionAttempted ? `正在核对原 Runner 预检 ${experimentId}：${reason}；尚未取得精度结论。`
            : `库包预检未提交 Runner：${reason}；尚未取得精度结论。`;
          this.workEvent(id, message, current => { current.library_load_preflight = { ...current.library_load_preflight!, state: submissionAttempted ? 'IN_FLIGHT' : 'FAILED', experiment_id: experimentId, submission_attempted: submissionAttempted, message, ...(!submissionAttempted ? { confirmed_at: new Date().toISOString() } : {}) }; if (!submissionAttempted) current.phase = 'FAILED'; });
          return;
        }
      }
      if (work.library_load_preflight?.state === 'IN_FLIGHT') {
        const preflight = work.library_load_preflight;
        if (!preflight.submission_attempted || !preflight.runner_store_instance_id) {
          this.workEvent(id, `原库包预检缺少可核验的提交或 Runner 数据库身份，请核对实验 ${preflight.experiment_id}；系统不会自动重复执行。`, current => { current.phase = 'UNKNOWN'; });
          return;
        }
        try {
          const result = await this.libraryPreflightReconcile({ workId: id, experimentId: preflight.experiment_id,
            assetIds: work.asset_ids, assetNames: work.asset_ids.map(asset => this.testing.assets.get(asset).name),
            runnerStoreInstanceId: preflight.runner_store_instance_id, machine: this.projects.machines.resolve(work.machine_id), signal });
          this.requireWorkControl(work);
          if (signal.aborted || this.preparations.precisionWork(id).stop_requested) return;
          if (!result) {
            const message = `正在核对原 Runner 预检 ${preflight.experiment_id}，等待执行结束并释放队列。`;
            if (work.message !== message) this.workEvent(id, message, current => { current.library_load_preflight!.message = message; });
            return;
          }
          const message = result.ok ? '所选库包已通过目标机器加载预检；源码产物将在构建后检查。' : result.message;
          work = this.workEvent(id, message, current => {
            if (current.library_load_preflight?.experiment_id !== preflight.experiment_id || current.library_load_preflight.state !== 'IN_FLIGHT') throw new Error('库包预检身份已变化。');
            current.library_load_preflight = { ...current.library_load_preflight, state: result.ok ? 'PASSED' : 'FAILED', message, confirmed_at: new Date().toISOString(),
              ...(result.ok ? { checked_assets: result.checked_assets } : { failed_asset_id: result.failed_asset_id, illegal_instruction: result.illegal_instruction }) };
            if (!result.ok) current.phase = 'FAILED';
          });
          if (!result.ok) return;
        } catch (error) {
          if (signal.aborted || this.preparations.precisionWork(id).stop_requested) return;
          this.requireWorkControl(work);
          const reason = safeWorkError(error, this.projects.machines.resolve(work.machine_id).runner.token);
          const message = `原 Runner 预检暂时无法核对：${reason}；不会重复提交。`;
          if (work.message !== message) this.workEvent(id, message, current => { current.library_load_preflight!.message = message; });
          return;
        }
      }
      if (work.library_load_preflight && work.library_load_preflight.state !== 'PASSED') {
        this.workEvent(id, `原库包预检未确认，请核对 Runner 实验 ${work.library_load_preflight.experiment_id}；系统不会自动重复执行。`, current => { current.phase = 'UNKNOWN'; });
        return;
      }
      if (verifyAtGate) {
        let gateActive = false;
        work = this.preparations.updatePrecisionWork(id, current => {
          if (signal.aborted || current.stop_requested || !['PLANNING', 'AWAITING_APPROVAL', 'RUNNING'].includes(current.phase)) return false;
          gateActive = true;
          const message = '正在核对固定库包内容和任务身份。';
          if (current.message === message) return false;
          current.message = message; current.events.push({ at: new Date().toISOString(), message }); return true;
        });
        if (!gateActive) return;
        try { await this.checkWorkIdentity(work); }
        catch (error) {
          if (signal.aborted || this.preparations.precisionWork(id).stop_requested) return;
          markUnknown((error as Error).message);
          return;
        }
        work = this.preparations.precisionWork(id);
        if (signal.aborted || work.stop_requested || !['PLANNING', 'AWAITING_APPROVAL', 'RUNNING'].includes(work.phase)) return;
      }
    }
    if (work.phase === 'PLANNING') {
      work = this.workEvent(id, '正在根据已选接口和库包制定测试安排。', current => {
        current.phase = 'PLAN_IN_FLIGHT';
        delete current.planning_usage;
      });
      try {
        const project = this.projects.get(work.project_id), config = loadOptimizationConfig(project.config_path).config;
        const snapshot = this.workSnapshot(work);
        const proposal = await planPrecisionWork({ dataDir: this.projects.dataDir, project, config, inventory: snapshot.inventory,
          mappings: snapshot.mappings, work, signal,
          progress: (message, usage) => {
            if (signal.aborted) return;
            this.requireWorkControl(work);
            this.workEvent(id, message, usage ? current => { current.planning_usage = usage; } : undefined);
          } });
        await this.checkWorkIdentity(work);
        if (signal.aborted) return;
        this.workEvent(id, '测试安排已生成，确认后开始准备测试。', current => {
          current.phase = current.stop_requested ? 'STOPPED' : 'AWAITING_APPROVAL';
          if (current.stop_requested) current.stopped_from = 'AWAITING_APPROVAL';
          current.plan_details = proposal.details;
          current.groups = proposal.groups;
          current.plan_digest = digest(proposal);
        });
      } catch (error) {
        if (signal.aborted) return;
        this.requireWorkControl(work);
        this.workEvent(id, modelErrorMessage((error as Error).message), current => { current.phase = 'FAILED'; });
      }
      return;
    }
    if (work.phase === 'RUNNING') await this.advanceWorkItems(work, signal);
    if (work.phase === 'REPORTING') {
      work = this.workEvent(id, '模型正在汇总各接口的实际结果。', current => { current.phase = 'REPORT_IN_FLIGHT'; });
      try {
        const config = precisionAnalysisModelConfig(loadOptimizationConfig(this.projects.get(work.project_id).config_path).config,
          work.analysis_continuation?.reasoning_effort);
        const report = await writePrecisionWorkReport({ dataDir: this.projects.dataDir, config, work, testing: this.testing, signal,
          progress: message => { if (!signal.aborted) { this.requireWorkControl(work); this.workEvent(id, message); } } });
        await this.checkWorkIdentity(work);
        if (signal.aborted) return;
        this.workEvent(id, '精度对比报告已生成。', current => {
          current.report = { text: report, model: current.model, created_at: new Date().toISOString() };
          current.phase = current.items.some(row => row.phase !== 'COMPLETED') ? 'PARTIAL' : 'COMPLETED';
        });
      } catch (error) {
        if (signal.aborted) return;
        this.requireWorkControl(work);
        this.workEvent(id, `模型报告未完成：${modelErrorMessage((error as Error).message)}`, current => { current.phase = 'PARTIAL'; });
      }
    }
  }

  private async relatedWorkTests(work: PrecisionWork, item: PrecisionWorkItem) {
    const group = work.groups?.find(value => value.mapping_ids.includes(item.mapping_id));
    if (!group) return [];
    const project = this.projects.get(work.project_id);
    const related = [];
    for (const other of work.items) {
      if (other === item || !other.plan || !group.mapping_ids.includes(other.mapping_id)) continue;
      const results = Object.values(other.results);
      if (results.length !== work.baseline_asset_ids.length || results.some(result => result.execution_status !== 'SUCCEEDED' ||
          result.case_ids?.length || result.summary.correctness.status !== 'PASSED' || result.summary.baseline_correctness?.status !== 'PASSED' ||
          result.summary.cross_library_correctness?.status !== 'MATCH')) continue;
      const tasks = await Promise.all(results.map(result => this.testing.get(result.task_id)));
      const saved = this.projects.validationAssets.get(project, other.plan.package_id, other.plan.package_version, other.plan.target_id);
      if (tasks.every(details => !details.task.input?.case_ids?.length && details.task.plan.evaluator.digest === saved.evaluator_digest)) {
        related.push({ mapping_id: other.mapping_id, function_name: other.function_name, plan: other.plan, evaluator_digest: saved.evaluator_digest,
          comparison: '两侧参考通过，双库记录满足容限', task_ids: results.map(result => result.task_id) });
      }
    }
    return related;
  }

  private async advanceWorkItems(work: PrecisionWork, signal?: AbortSignal): Promise<void> {
    const id = work.work_id;
    const included = (row: PrecisionWorkItem) => !work.active_mapping_ids?.length || work.active_mapping_ids.includes(row.mapping_id);
    const scopedItems = work.items.filter(included);
    if (work.analysis_continuation && scopedItems.some(row => ['PENDING', 'PLAN', 'CODE', 'SUBMITTING', 'RUNNING'].includes(row.phase))) {
      this.workEvent(id, '已有结果分析包含需要重新执行的阶段，请核对原任务；不会自动运行测试。', current => { current.phase = 'UNKNOWN'; });
      return;
    }
    // Once the current interface has settled, recover an earlier confirmed
    // pre-submission transport failure before starting another model draft.
    // Its original task remains in the repair history and no Runner job is
    // duplicated. Repeated identical staging failures wait for intervention.
    if (!scopedItems.some(row => !['PENDING', 'COMPLETED', 'FAILED', 'UNKNOWN'].includes(row.phase))) {
      for (const failed of scopedItems.filter(row => row.phase === 'FAILED')) {
        for (const [assetId, result] of Object.entries(failed.results)) {
          const repairId = failed.repair_ids[assetId];
          if (!repairId || result.repair_status !== 'FAILED') continue;
          const repair = this.getRepair(repairId, work.control_identity);
          if (repair.phase !== 'FAILED' || repair.task_ids.at(-1) !== result.task_id) continue;
          const details = await this.testing.get(result.task_id);
          if (details.summary?.library_signals?.length && !result.summary.library_signals?.length) {
            this.workEvent(id, `${failed.function_name} · 已核对原任务的信号或退出码记录。`, current => {
              const saved = current.items.find(row => row.mapping_id === failed.mapping_id)?.results[assetId];
              if (saved?.task_id === result.task_id) saved.summary = details.summary;
            });
            return;
          }
          if (!isRetryableStagingFailure(details.task) || blockedComparison(work, failed.mapping_id, assetId)) continue;
          if (repair.task_ids.length > 1) {
            const previous = await this.testing.get(repair.task_ids.at(-2)!);
            if (isRetryableStagingFailure(previous.task) && previous.task.execution.failure?.stage === details.task.execution.failure?.stage) continue;
          }
          await this.resumeRepair(repairId, work.control_identity);
          this.workEvent(id, `${failed.function_name} · 原测试未提交 Runner，正在恢复连接失败的测试。`, current => {
            const row = current.items.find(item => item.mapping_id === failed.mapping_id);
            if (!row || current.phase !== 'RUNNING' || row.results[assetId]?.task_id !== result.task_id) throw new Error('精度任务状态已变化。');
            delete row.results[assetId]; delete row.analysis[assetId]; row.phase = 'RUNNING'; row.message = '正在恢复连接失败的测试。';
          });
          return;
        }
      }
    }
    const active = scopedItems.filter(row => !['PENDING', 'COMPLETED', 'FAILED', 'UNKNOWN'].includes(row.phase));
    if (!work.first_comparison) {
      const first = active.flatMap(row => Object.values(row.repair_ids).flatMap(id => {
        const receipt = this.getRepair(id, work.control_identity).first_comparison;
        return receipt ? [{ ...receipt, mapping_id: row.mapping_id }] : [];
      })).sort((a, b) => a.recorded_at.localeCompare(b.recorded_at))[0];
      if (first) this.workEvent(id, '已取得首组可核验的双库输出。', current => { current.first_comparison ??= first; });
    }
    const runnerWaiting = active.flatMap(row => {
      if (row.phase !== 'RUNNING') return [];
      const unfinished = work.baseline_asset_ids.filter(asset => row.task_ids[asset] && !row.results[asset]);
      if (!unfinished.length || unfinished.some(asset => !row.repair_ids[asset])) return [];
      const repairs = unfinished.map(asset => this.getRepair(row.repair_ids[asset], work.control_identity));
      if (repairs.some(repair => ['SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(repair.phase))) return [];
      return [{ row, message: repairs[0].message }];
    });
    // Generation runs are serialized per project. While one model request is
    // outstanding, prepare a different group's local test assets without
    // queueing another paid request or changing the representative's draft.
    const modelWaiting = active.flatMap(row => {
      if (row.phase !== 'PLAN' && row.phase !== 'CODE') return [];
      const generationId = row.phase === 'PLAN' ? row.plan_generation_id : row.code_generation_id;
      if (!generationId) return [];
      try {
        const generation = this.projects.validationAssets.generations.get(work.project_id, generationId);
        if (!['RUNNING', 'CANCELLING'].includes(generation.status)) return [];
        return [{ row, message: `${generation.message} · ${modelActivity(generation.model)}` }];
      } catch { return []; } // Let the normal item handler report the missing receipt.
    });
    const waiting = [...runnerWaiting, ...modelWaiting];
    const waitingIds = new Set(waiting.map(item => item.row.mapping_id));
    for (const { row, message } of waiting) {
      if (!message || message === row.message) continue;
      this.workEvent(id, `${row.function_name} · ${message}`, current => {
        const waiting = current.items.find(item => item.mapping_id === row.mapping_id);
        if (waiting?.phase === 'RUNNING') waiting.message = message;
      });
    }
    // Same-group work waits for the representative's measurements. A running
    // model may overlap local asset preparation only, not a second model call.
    const inPlanOrder = work.groups?.flatMap(group => group.mapping_ids.flatMap(id => scopedItems.filter(item => item.mapping_id === id))) ?? scopedItems;
    const pending = !work.stop_requested && inPlanOrder.find(row => row.phase === 'PENDING' &&
      (!modelWaiting.length || !row.plan && !!work.groups?.some(group => group.mapping_ids.includes(row.mapping_id)) &&
        modelWaiting.every(({ row: modelRow }) => work.groups?.some(group => group.mapping_ids.includes(modelRow.mapping_id)))) &&
      (!row.plan || !active.some(other => other.plan && isDeepStrictEqual(other.plan, row.plan))) &&
      !work.groups?.some(group => group.mapping_ids.includes(row.mapping_id) && group.mapping_ids.some(id => waitingIds.has(id))));
    const item = active.find(row => !waitingIds.has(row.mapping_id)) || pending || waiting[0]?.row;
    if (!item) {
      if (work.active_mapping_ids?.length) {
        this.workEvent(id, '所选接口已处理，其他接口保持暂停。', current => {
          if (current.phase !== 'RUNNING' || !isDeepStrictEqual(current.active_mapping_ids, work.active_mapping_ids)) throw new Error('精度任务状态已变化。');
          current.phase = 'STOPPED'; current.stop_requested = true; current.stopped_from = 'RUNNING'; delete current.active_mapping_ids;
        });
        return;
      }
      const unknown = work.items.some(row => row.phase === 'UNKNOWN');
      const failed = work.items.some(row => row.phase === 'FAILED');
      this.workEvent(id, unknown ? '部分接口状态待核对，正在汇总已取得的结果。' : failed ? '批量测试已结束，正在准备汇总。' : '全部接口的测试和分析已完成，正在准备汇总。', current => {
        current.phase = 'REPORTING';
      });
      return;
    }
    const updateItem = (message: string, change: (row: PrecisionWorkItem, current: PrecisionWork) => void) => this.workEvent(id, `${item.function_name} · ${message}`, current => {
      const row = current.items.find(value => value.mapping_id === item.mapping_id);
      if (!row || current.phase !== 'RUNNING' || current.stop_requested) throw new Error('精度任务状态已变化。');
      change(row, current); row.message = message;
    });
    const project = this.projects.get(work.project_id), config = precisionAnalysisModelConfig(
      loadOptimizationConfig(project.config_path).config, work.analysis_continuation?.reasoning_effort);
    const selection = { inventory_id: work.inventory_id, mapping_id: item.mapping_id, asset_ids: work.asset_ids,
      baseline_asset_ids: work.baseline_asset_ids, ...(work.candidate_asset_id ? { candidate_asset_id: work.candidate_asset_id } : {}) };
    try {
      if (item.phase === 'PENDING') {
        if (work.baseline_asset_ids.every(asset => blockedComparison(work, item.mapping_id, asset))) {
          updateItem('本接口各比较组合均已有非法指令或退出码 132 记录，正在核对原请求。', row => { row.phase = 'SUBMITTING'; }); return;
        }
        if (!item.plan) {
          let plans = await this.projects.validationPlans(work.project_id, item.function_name);
          if (signal?.aborted || this.preparations.precisionWork(id).stop_requested) return;
          const fresh = work.fresh_plan || !!item.replan_reason;
          let selected = fresh ? undefined : plans.plans.find(plan => plan.current)?.selection ?? plans.plans[0]?.selection;
          if (!selected) {
            this.workEvent(id, `${item.function_name} · 正在准备测试资产。`);
            const discovered = await this.projects.discover(work.project_id, undefined, undefined, [item.function_name]);
            if (signal?.aborted || this.preparations.precisionWork(id).stop_requested) return;
            plans = await this.projects.validationPlans(work.project_id, item.function_name);
            selected = fresh ? plans.plans.find(plan => plan.selection.package_id === `project-${work.project_id.slice(0, 8)}` && plan.selection.package_version === discovered.package_version)?.selection
              : plans.plans.find(plan => plan.current)?.selection ?? plans.plans[0]?.selection;
          }
          if (!selected) throw new Error('未找到该接口的测试资产。');
          await this.checkWorkIdentity(work);
          if (signal?.aborted || this.preparations.precisionWork(id).stop_requested) return;
          updateItem('测试资产已准备。', row => { row.plan = selected; }); return;
        }
        if (!work.candidate_asset_id && !work.build) {
          if (!work.build_preparation_id) {
            const preparation = this.createBuildPreparation({ project_id: work.project_id, machine_id: work.machine_id, branch: work.branch,
              function_name: item.function_name, plan: item.plan }, `precision-work-build:${id}:${work.build_attempt ?? 0}`, work.control_identity, id);
            updateItem('已提交共用构建准备。', (_row, current) => { current.build_preparation_id = preparation.preparation_id; }); return;
          }
          const preparation = this.getBuildPreparation(work.build_preparation_id, work.control_identity);
          if (preparation.phase === 'SUCCEEDED') {
            const attempt = preparation.attempts.at(-1);
            if (!attempt?.task_id || !preparation.artifact_sha256) throw new Error('构建记录缺少产物身份。');
            updateItem('共用构建已完成。', (_row, current) => { current.build = { ...attempt.build, commit: preparation.source_commit, task_id: attempt.task_id!, sha256: preparation.artifact_sha256! }; }); return;
          }
          if (preparation.phase === 'FAILED' || preparation.phase === 'UNKNOWN') {
            this.workEvent(id, `共用构建未完成：${preparation.message}`, current => { current.phase = preparation.phase === 'UNKNOWN' ? 'UNKNOWN' : 'FAILED'; }); return;
          }
          this.workEvent(id, `共用构建 · ${preparation.message}`); return;
        }
        if (item.evaluator_digest && item.package_digest && item.code_generation_id) {
          const ref = item.plan;
          const saved = this.projects.validationAssets.get(project, ref.package_id, ref.package_version, ref.target_id);
          const code = this.projects.validationAssets.generations.get(work.project_id, item.code_generation_id);
          const preview = this.testing.plan(ref);
          const matchesCode = code.status === 'SUCCEEDED' && !!code.result && saved.correctness_script === code.result.correctness_script &&
            (code.result.supporting_files ?? []).every(file => saved.supporting_files.some(existing => existing.path === file.path && existing.content === file.content));
          if (saved.evaluator_digest !== item.evaluator_digest || preview.package_digest !== item.package_digest || !matchesCode) {
            throw new Error('已保存的测试方案或程序身份发生变化，请核对原记录。');
          }
          updateItem('已复用固定的测试方案和程序，准备提交执行。', row => { row.phase = 'SUBMITTING'; }); return;
        }
        const group = work.groups?.find(value => value.mapping_ids.includes(item.mapping_id));
        const planContext = work.plan_details ? `比较方法：${work.plan_details.comparison_method}\n共用用例：${group?.rationale ?? ''}\n本接口重点：${group?.focus?.[item.mapping_id] ?? ''}\n待核验：${work.plan_details.pending_checks.join('、')}\n请将一个能手算且实际调用双方接口的小用例放在用例清单首位。` :
          `整体精度对比方案：${work.plan_summary ?? ''}\n当前分组：${group?.title ?? ''}\n分组思路：${group?.rationale ?? ''}`;
        const instructions = `[precision-work:${id}:${item.mapping_id}]\n${planContext}\n${work.test_goal ? `用户测试目标：${work.test_goal}\n` : ''}${item.replan_reason ? `原方案重新制定的原因（待核验）：${item.replan_reason}\n` : ''}整体方案是待核实的研究假设，并非接口语义或参考公式的权威依据。请结合实际声明、实现和库文档核对关键语义与 ABI；遇到冲突以可追溯证据为准并说明不确定项，再为当前函数制定独立的输入、参考和误差判据。`;
        const ref = item.plan;
        const currentDraft = this.projects.validationAssets.get(project, ref.package_id, ref.package_version, ref.target_id);
        const prior = this.projects.validationAssets.generations.list(work.project_id).find(value => value.package_id === ref.package_id && value.package_version === ref.package_version &&
          value.target_id === ref.target_id && value.purpose === 'CORRECTNESS_PLAN' && value.instructions === instructions && value.evaluator_digest === currentDraft.evaluator_digest &&
          ['RUNNING', 'CANCELLING', 'SUCCEEDED', 'UNKNOWN', 'INTERRUPTED'].includes(value.status));
        const relatedTests = prior ? [] : await this.relatedWorkTests(work, item);
        if (!prior && this.ownedWork(id, work.control_identity).stop_requested) return;
        const generation = prior ?? await this.projects.validationAssets.startGeneration(project, config, ref.package_id, ref.package_version, ref.target_id,
          'correctness', 'CORRECTNESS_PLAN', instructions, true, selection, work.candidate_asset_id ? undefined : work.source_commit ?? undefined,
          undefined, false, false, false, undefined, [], undefined, item.resume_plan_generation_id, { relatedTests, beforeStart: () => signal?.throwIfAborted() });
        updateItem('模型正在生成该接口的测试方案。', row => { rememberWorkGeneration(row, 'PLAN', row.plan_generation_id); rememberWorkGeneration(row, 'PLAN', generation.generation_id); delete row.resume_plan_generation_id; row.phase = 'PLAN'; row.plan_generation_id = generation.generation_id; }); return;
      }
      if (item.phase === 'PLAN' || item.phase === 'CODE') {
        const generationId = item.phase === 'PLAN' ? item.plan_generation_id : item.code_generation_id;
        if (!generationId || !item.plan) throw new Error('模型生成记录缺失。');
        const generation = this.projects.validationAssets.generations.get(work.project_id, generationId);
        if (generation.status === 'CANCELLED' && work.paused_generation_ids?.includes(generationId)) {
          updateItem('从已暂停的模型草稿继续。', row => {
            if (item.phase === 'CODE') { rememberWorkGeneration(row, 'CODE', row.code_generation_id); delete row.code_generation_id; row.phase = 'PLAN'; }
            else { rememberWorkGeneration(row, 'PLAN', row.plan_generation_id); delete row.plan_generation_id; row.phase = 'PENDING'; }
          });
          return;
        }
        if (['RUNNING', 'CANCELLING'].includes(generation.status)) {
          const message = `${generation.message} · ${modelActivity(generation.model)}`;
          if (item.message !== message) updateItem(message, () => {});
          return;
        }
        if (generation.status !== 'SUCCEEDED') {
          const unknown = ['UNKNOWN', 'INTERRUPTED'].includes(generation.status);
          updateItem(generation.message, (row, current) => { row.phase = unknown ? 'UNKNOWN' : 'FAILED'; if (/余额不足|insufficient[_\s-]*balance/i.test(generation.message)) current.phase = 'FAILED'; }); return;
        }
        const ref = item.plan;
        if (item.phase === 'PLAN') {
          if (!generation.proposal) throw new Error('模型未提交测试方案。');
          const currentDraft = this.projects.validationAssets.get(project, ref.package_id, ref.package_version, ref.target_id);
          const relatedTests = await this.relatedWorkTests(work, item);
          if (signal?.aborted) return;
          const codeInstructions = `[precision-work:${id}:${item.mapping_id}:${generation.generation_id}]\n同组测试清单摘要：${digest(relatedTests)}。可通过同组测试工具查看。\n实现已生成的正确性方案，调用两侧真实接口，保留输入、输出和误差；出现代码错误时根据工具反馈局部修复。`;
          const prior = this.projects.validationAssets.generations.list(work.project_id).find(value => value.package_id === ref.package_id && value.package_version === ref.package_version &&
            value.target_id === ref.target_id && value.purpose === 'TEST_CODE' && value.instructions === codeInstructions && value.evaluator_digest === currentDraft.evaluator_digest &&
            ['RUNNING', 'CANCELLING', 'SUCCEEDED', 'UNKNOWN', 'INTERRUPTED'].includes(value.status));
          const code = prior ?? await this.projects.validationAssets.startGeneration(project, config, ref.package_id, ref.package_version, ref.target_id,
            'correctness', 'TEST_CODE', codeInstructions, true, selection, work.candidate_asset_id ? undefined : work.source_commit ?? undefined, generation.generation_id,
            false, false, false, undefined, [], undefined, undefined, { relatedTests, beforeStart: () => signal?.throwIfAborted() });
          updateItem('模型正在编写测试程序。', row => { rememberWorkGeneration(row, 'CODE', row.code_generation_id); rememberWorkGeneration(row, 'CODE', code.generation_id); row.phase = 'CODE'; row.code_generation_id = code.generation_id; }); return;
        }
        if (!generation.result || !item.plan_generation_id) throw new Error('模型未提交测试程序。');
        const planGeneration = this.projects.validationAssets.generations.get(work.project_id, item.plan_generation_id);
        if (!planGeneration.proposal) throw new Error('测试方案记录缺失。');
        let draft = this.projects.validationAssets.get(project, ref.package_id, ref.package_version, ref.target_id);
        const generated = generation.result;
        const codeAlreadySaved = draft.correctness_script === generated.correctness_script &&
          (generated.supporting_files ?? []).every(file => draft.supporting_files.some(saved => saved.path === file.path && saved.content === file.content)) &&
          isDeepStrictEqual(draft.cases, planGeneration.proposal.cases) && draft.oracle_description === planGeneration.proposal.oracle_description &&
          draft.tolerance_rule === planGeneration.proposal.tolerance_rule && draft.tolerance_absolute === planGeneration.proposal.tolerance_absolute && draft.tolerance_relative === planGeneration.proposal.tolerance_relative;
        if (!codeAlreadySaved) {
          draft = this.projects.validationAssets.adoptCorrectnessPlan(project, ref.package_id, ref.package_version, ref.target_id, planGeneration.generation_id, planGeneration.proposal.expected_digest);
          draft = this.projects.validationAssets.save(project, ref.package_id, ref.package_version, ref.target_id, { ...draft, ...generated,
            cases: draft.cases, oracle_description: draft.oracle_description, tolerance_rule: draft.tolerance_rule,
            tolerance_absolute: draft.tolerance_absolute, tolerance_relative: draft.tolerance_relative, expected_digest: draft.evaluator_digest });
        }
        const preview = this.testing.plan(ref);
        updateItem('测试方案和程序已固定，准备提交执行。', row => {
          row.phase = 'SUBMITTING'; row.evaluator_digest = draft.evaluator_digest; row.package_digest = preview.package_digest;
          // Older batches can use preflight for newly saved drafts. The
          // SUBMITTING checkpoint preserves the scope of prior requests.
          if ((work.preflight_enabled || Object.keys(row.task_ids).length === 0) && preview.cases.length > 1) row.preflight_case_id = preview.cases[0].case_id;
        }); return;
      }
      if (item.phase === 'SUBMITTING') {
        if (!work.candidate_asset_id && work.build && !isLoadableLinuxSharedLibrary(work.build.artifact)) {
          updateItem('已保存的构建产物无法动态加载，正在准备共享库；测试方案和程序将继续保留。', (row, current) => {
            delete current.build; delete current.build_preparation_id; current.build_attempt = (current.build_attempt ?? 0) + 1;
            row.phase = 'PENDING';
          });
          return;
        }
        const baselineId = work.baseline_asset_ids.find(asset => !item.task_ids[asset] && !item.skipped_comparisons?.[asset]);
        if (!baselineId) { updateItem('正在核对各比较库的执行记录。', row => { row.phase = 'RUNNING'; }); return; }
        const requestId = `precision-work:${id}:${item.mapping_id}:${baselineId}`;
        const blocked = blockedComparison(work, item.mapping_id, baselineId);
        if (blocked) {
          const decision = this.testing.closeRequest(requestId, work.control_identity);
          if (decision.state === 'CREATED') {
            updateItem('已找到原测试任务，继续核对。', row => { row.task_ids[baselineId] = decision.task_id; row.phase = 'RUNNING'; });
          } else {
            updateItem(`${blocked.signal.library_name} · 该接口在当前机器已有非法指令或退出码 132 记录，已跳过本次比较。`, row => {
              (row.skipped_comparisons ??= {})[baselineId] = blocked;
            });
          }
          return;
        }
        if (!item.plan || !item.evaluator_digest || !item.package_digest) throw new Error('测试程序身份缺失。');
        const mapping = this.workSnapshot(work).mappings.find(value => value.mapping_id === item.mapping_id);
        const candidateNames = [...new Set(mapping?.members.filter(member => work.candidate_asset_id ? member.asset_id === work.candidate_asset_id : !member.asset_id).map(member => member.function_name) ?? [])];
        const baselineNames = [...new Set(mapping?.members.filter(member => member.asset_id === baselineId).map(member => member.function_name) ?? [])];
        if (candidateNames.length !== 1 || baselineNames.length !== 1) throw new Error('无法确定两侧唯一的函数名称。');
        const candidate = work.candidate_asset_id ? { kind: 'binary' as const, asset_id: work.candidate_asset_id } : work.build ? {
          kind: 'source' as const, project_id: work.project_id, branch: work.branch, commit: work.build.commit, reuse_build_task_id: work.build.task_id,
          build: { command: work.build.command, cwd: work.build.cwd, timeout_ms: work.build.timeout_ms }, artifact: work.build.artifact,
        } : null;
        if (!candidate) throw new Error('缺少已确认的源码构建。');
        const baseline = this.testing.assets.get(baselineId);
        const input: CreateTestingTask = { name: `${item.function_name} / ${baseline.name} precision comparison`, analysis_project_id: work.project_id,
          machine_id: work.machine_id, plan: item.plan, expected_evaluator_digest: item.evaluator_digest, expected_package_digest: item.package_digest,
          ...(item.preflight_case_id ? { case_ids: [item.preflight_case_id] } : {}),
          mode: 'correctness', candidate, baseline: { kind: 'binary', asset_id: baselineId }, api_selection: { candidate: candidateNames[0], baseline: baselineNames[0] } };
        let taskId: string;
        if (signal?.aborted) return;
        try { taskId = (await this.testing.start(input, { requestId, controlIdentity: work.control_identity })).task_id; }
        catch (error) {
          let decision;
          try { decision = this.testing.requestStatus(requestId, work.control_identity); }
          catch { updateItem('测试创建状态未知，请核对原请求。', row => { row.phase = 'UNKNOWN'; }); return; }
          if (decision.state === 'CREATED') taskId = decision.task_id;
          else if ((error as { code?: string }).code?.includes('UNCONFIRMED')) { updateItem('测试创建状态未知，请核对原请求。', row => { row.phase = 'UNKNOWN'; }); return; }
          else throw error;
        }
        updateItem(`已提交与 ${baseline.name} 的${item.preflight_case_id ? '最小用例验证' : '测试'}。`, row => { row.task_ids[baselineId] = taskId; row.phase = 'RUNNING'; }); return;
      }
      if (item.phase === 'RUNNING') {
        const missingRepair = work.baseline_asset_ids.find(asset => item.task_ids[asset] && !item.repair_ids[asset]);
        if (missingRepair) {
          const taskId = item.task_ids[missingRepair];
          if (!taskId) throw new Error('测试任务记录缺失。');
          const repair = this.startRepair(taskId, work.project_id, selection, work.control_identity, item.preflight_case_id, id);
          updateItem('正在核对测试及修复状态。', row => { row.repair_ids[missingRepair] = repair.repair_id; }); return;
        }
        for (const baselineId of work.baseline_asset_ids) {
          if (item.results[baselineId] || !item.repair_ids[baselineId]) continue;
          const repair = this.getRepair(item.repair_ids[baselineId], work.control_identity);
          if (!['SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(repair.phase)) continue;
          const details = await this.testing.get(repair.task_ids.at(-1)!);
          const name = this.testing.assets.get(baselineId).name;
          const generation = repair.phase === 'FAILED' && repair.generation_id && repair.message.includes('余额不足')
            ? this.projects.validationAssets.generations.get(work.project_id, repair.generation_id) : undefined;
          const balanceFailure = generation?.status === 'FAILED' && generation.message.includes('余额不足');
          updateItem(balanceFailure ? generation.message : repair.phase === 'UNKNOWN' ? `${name} · ${repair.message}` : `已记录与 ${name} 的执行结果。`, (row, current) => {
            row.results[baselineId] = { task_id: details.task.task_id, repair_status: repair.phase, execution_status: details.task.execution.status,
              summary: details.summary, case_ids: details.task.input?.case_ids, attempt_ids: repair.task_ids, analysis: details.analysis ?? null };
            if (balanceFailure) { row.phase = 'FAILED'; current.phase = 'FAILED'; }
          }); return;
        }
        if (work.baseline_asset_ids.some(asset => item.task_ids[asset] && !item.results[asset])) return;
        if (work.baseline_asset_ids.some(asset => !item.task_ids[asset] && !item.skipped_comparisons?.[asset])) {
          updateItem('正在准备下一比较库。', row => { row.phase = 'SUBMITTING'; }); return;
        }
        updateItem('测试已完成，准备分析实际结果。', row => { row.phase = 'ANALYZING'; }); return;
      }
      if (item.phase === 'ANALYZING') {
        const baselineId = work.baseline_asset_ids.find(asset => item.analysis[asset] !== 'COMPLETED' && item.results[asset] &&
          !item.results[asset].summary.library_signals?.length && !item.results[asset].summary.unattributed_sigill && item.results[asset].repair_status !== 'UNKNOWN' && ['SUCCEEDED', 'FAILED'].includes(item.results[asset].execution_status));
        if (!baselineId) {
          const results = Object.values(item.results);
          const phase = results.some(result => result.repair_status === 'UNKNOWN') ? 'UNKNOWN'
            : results.some(result => result.repair_status === 'FAILED') || Object.keys(item.skipped_comparisons ?? {}).length ? 'FAILED' : 'COMPLETED';
          updateItem(phase === 'UNKNOWN' ? '部分测试状态待核对，已保留可读取的结果。'
            : phase === 'FAILED' ? '已保留执行和分析记录，部分测试未完成。' : '测试和模型分析已完成。', row => { row.phase = phase; });
          return;
        }
        const taskId = item.results[baselineId].task_id;
        const repairId = item.repair_ids[baselineId];
        if (repairId && this.getRepair(repairId, work.control_identity).task_ids.at(-1) !== taskId) throw new Error('分析结果与原测试身份不一致。');
        if (item.analysis[baselineId] === 'RUNNING') {
          const saved = await this.testing.get(taskId);
          if (saved.analysis && !saved.analysis_stale_reason) updateItem('已恢复模型分析记录。', row => { row.analysis[baselineId] = 'COMPLETED'; row.results[baselineId].analysis = saved.analysis; });
          else updateItem('原分析请求状态未知，请核对记录。', row => { row.phase = 'UNKNOWN'; row.analysis[baselineId] = 'UNKNOWN'; });
          return;
        }
        const analysisAttempt = randomUUID();
        let claimed = false;
        this.preparations.updatePrecisionWork(id, current => {
          const row = current.items.find(value => value.mapping_id === item.mapping_id);
          if (signal?.aborted || current.phase !== 'RUNNING' || current.stop_requested || row?.phase !== 'ANALYZING' ||
              row.results[baselineId]?.task_id !== taskId || row.analysis[baselineId] !== item.analysis[baselineId]) return false;
          row.analysis[baselineId] = 'RUNNING'; (row.analysis_attempts ??= {})[baselineId] = analysisAttempt;
          row.message = '模型正在根据实测数据分析结果。';
          current.message = `${item.function_name} · ${row.message}`;
          current.events.push({ at: new Date().toISOString(), message: current.message });
          claimed = true;
          return true;
        });
        if (!claimed) return;
        const finishAnalysis = (message: string, change: (row: PrecisionWorkItem, current: PrecisionWork) => void) => {
          this.requireWorkControl(work);
          this.preparations.updatePrecisionWork(id, current => {
            const row = current.items.find(value => value.mapping_id === item.mapping_id);
            if (signal?.aborted || current.phase !== 'RUNNING' || current.stop_requested || row?.phase !== 'ANALYZING' ||
                row.results[baselineId]?.task_id !== taskId || row.analysis[baselineId] !== 'RUNNING' || row.analysis_attempts?.[baselineId] !== analysisAttempt) return false;
            change(row, current);
            delete row.analysis_attempts[baselineId]; row.message = message;
            current.message = `${item.function_name} · ${message}`;
            current.events.push({ at: new Date().toISOString(), message: current.message });
            return true;
          });
        };
        try {
          const details = await this.testing.get(taskId);
          signal?.throwIfAborted();
          const analysis = await this.testing.analyze(taskId, config, work.control_identity, {
            signal,
            workId: work.work_id,
            retry: item.analysis_retries?.includes(baselineId),
            regenerate: !!details.analysis_stale_reason,
            progress: (message, usage) => {
              if (signal?.aborted) return;
              this.requireWorkControl(work);
              this.workEvent(id, `${item.function_name} · ${message}${usage ? ' · ' + modelActivity(usage) : ''}`);
            },
          });
          await this.checkWorkIdentity(work);
          signal?.throwIfAborted();
          finishAnalysis('模型分析已完成。', row => { row.analysis[baselineId] = 'COMPLETED'; row.results[baselineId].analysis = analysis; });
        } catch (error) {
          if (signal?.aborted) {
            this.requireWorkControl(work);
            this.preparations.updatePrecisionWork(id, current => {
              const row = current.items.find(value => value.mapping_id === item.mapping_id);
              const pauseId = (signal.reason as { pause_request_id?: string } | undefined)?.pause_request_id;
              if (!current.stop_requested || !['RUNNING', 'STOPPED'].includes(current.phase) || row?.phase !== 'ANALYZING' ||
                  pauseId && current.pause_request_id !== pauseId ||
                  row.results[baselineId]?.task_id !== taskId || row.analysis[baselineId] !== 'RUNNING' || row.analysis_attempts?.[baselineId] !== analysisAttempt) return false;
              row.analysis[baselineId] = 'PENDING'; delete row.analysis_attempts[baselineId]; row.message = '实测结果分析已暂停。';
              current.events.push({ at: new Date().toISOString(), message: `${item.function_name} · 实测结果分析已暂停。` });
              return true;
            });
            return;
          }
          finishAnalysis(`模型分析未完成：${modelErrorMessage((error as Error).message)}`, (row, current) => {
            row.analysis[baselineId] = 'FAILED'; row.phase = 'FAILED';
            if (/余额不足|insufficient[_\s-]*balance/i.test((error as Error).message)) current.phase = 'FAILED';
          });
        }
      }
    } catch (error) {
      if (signal?.aborted || this.preparations.precisionWork(id).stop_requested) return;
      this.requireWorkControl(work);
      updateItem(safeWorkError(error, resolveOptimizationApiKey(config).apiKey), row => { row.phase = 'FAILED'; });
    }
  }

  private projectRoot(projectId: string): string { return path.join(this.root, projectId); }
  private inventoryPath(projectId: string): string { return path.join(this.projectRoot(projectId), 'inventory.json'); }
  private mappingsPath(projectId: string): string { return path.join(this.projectRoot(projectId), 'mappings.json'); }
  private readSnapshotFile<T>(filename: string): T {
    const stamp = () => {
      const stat = fs.statSync(filename, { bigint: true });
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    };
    const before = stamp(), cached = this.snapshotFiles.get(filename);
    if (cached?.stamp === before) return cached.value as T;
    const value = readJson<T>(filename);
    if (stamp() !== before) throw new Error('接口清单在读取期间发生变化，请重试。');
    this.snapshotFiles.delete(filename);
    this.snapshotFiles.set(filename, { stamp: before, value });
    if (this.snapshotFiles.size > 8) this.snapshotFiles.delete(this.snapshotFiles.keys().next().value!);
    return value;
  }
  private mappingIndex(mappings: PrecisionMapping[]): Map<string, PrecisionMapping> {
    let index = this.mappingIndexes.get(mappings);
    if (!index) {
      index = new Map(mappings.map(mapping => [mapping.mapping_id, mapping]));
      if (index.size !== mappings.length) throw new Error('接口清单包含重复映射标识。');
      this.mappingIndexes.set(mappings, index);
    }
    return index;
  }
  private inventorySnapshot(projectId: string, inventoryId: string): { inventory: PrecisionInventory; mappings: PrecisionMapping[]; active: boolean } {
    if (!/^[a-f0-9-]{36}$/.test(inventoryId)) throw new Error('接口清单标识无效。');
    const activePath = this.inventoryPath(projectId);
    const current = fs.existsSync(activePath) ? this.readSnapshotFile<PrecisionInventory>(activePath) : undefined;
    const active = current?.inventory_id === inventoryId;
    const root = active ? this.projectRoot(projectId) : path.join(this.projectRoot(projectId), 'inventories', inventoryId);
    if (!fs.existsSync(path.join(root, 'inventory.json')) || !fs.existsSync(path.join(root, 'mappings.json'))) throw new Error('原接口清单或映射未保存，请重新扫描。');
    const inventory = active ? current : this.readSnapshotFile<PrecisionInventory>(path.join(root, 'inventory.json'));
    const mappings = this.readSnapshotFile<PrecisionMapping[]>(path.join(root, 'mappings.json'));
    if (inventory.project_id !== projectId || inventory.inventory_id !== inventoryId ||
        (!this.validatedInventories.has(inventory) && inventory.digest !== digest({ ...inventory, digest: undefined })) || !Array.isArray(mappings) ||
        (this.validatedMappingSets.get(mappings) !== inventoryId && mappings.some(mapping => mapping.inventory_id !== inventoryId))) throw new Error('原接口清单或映射身份无法核对。');
    this.validatedInventories.add(inventory);
    this.validatedMappingSets.set(mappings, inventoryId);
    return { inventory, mappings, active };
  }
  private archiveInventory(projectId: string, inventory: PrecisionInventory, mappings: PrecisionMapping[]): void {
    if (!/^[a-f0-9-]{36}$/.test(inventory.inventory_id) || mappings.some(item => item.inventory_id !== inventory.inventory_id)) throw new Error('接口清单和映射身份不一致。');
    const dir = path.join(this.projectRoot(projectId), 'inventories', inventory.inventory_id);
    writeJson(path.join(dir, 'inventory.json'), inventory);
    writeJson(path.join(dir, 'mappings.json'), mappings);
  }
  private batchPath(projectId: string, batchId: string): string { return path.join(this.projectRoot(projectId), `batch-${batchId}.json`); }

  async inventory(projectId: string, assetIds: string[] = []): Promise<PrecisionInventory> {
    const project = this.projects.get(projectId);
    const sourceCommit = validationSourceCommit(project);
    if (!sourceCommit) {
      const repository = await this.projects.inspectRepository(project.repository_root);
      if (repository.is_git || fs.existsSync(path.join(project.repository_root, '.git'))) throw new Error('无法确定源码的 Git 提交，请检查仓库和所选分支。');
      if (!assetIds.length) throw new Error('源码目录不是 Git 仓库，无法固定提交并扫描源码接口。');
    }
    const inspector = sourceCommit ? new RepositoryInspector(project.repository_root, sourceCommit) : null;
    const inspection = inspector?.inspect();
    const sourceHeaders = new Map<string, Map<string, PrecisionApiEntry>>();
    for (const header of new Set((inspection?.functions ?? []).flatMap(item => item.header ? [item.header] : []))) {
      try {
        const declarations = parseHeader(inspector!.readFile(header), header, 'PROJECT_SOURCE', project.name);
        sourceHeaders.set(header, new Map(declarations.map(item => [item.function_name, item])));
      } catch { /* A disappeared or unreadable header remains unknown. */ }
    }
    const entries: PrecisionApiEntry[] = (inspection?.functions ?? []).map(item => ({ entry_id: digest({ projectId, symbol: item.symbol, header: item.header }).slice(0, 32), library_name: project.name,
      source_kind: 'PROJECT_SOURCE', function_name: item.symbol, public_api: item.public_api, header: item.header, state: item.public_api === 'UNKNOWN' ? 'NEEDS_REVIEW' : 'DISCOVERED',
      ...(item.header && sourceHeaders.get(item.header)?.get(item.symbol)?.signature ? { signature: sourceHeaders.get(item.header)!.get(item.symbol)!.signature } : {}),
      evidence: [evidence('REPOSITORY_INSPECTION', item.header ?? project.repository_root, item.implementation_files.join(', ')), ...(item.header ? sourceHeaders.get(item.header)?.get(item.symbol)?.evidence ?? [] : [])] }));
    const assets: TestingAsset[] = assetIds.map(id => this.testing.assets.get(id));
    const exportScans: NonNullable<PrecisionInventory['asset_export_scans']> = [];
    for (const asset of assets) {
      if (asset.state !== 'READY') throw new Error(`Library package ${asset.name} is not finalized; cannot inventory its APIs.`);
      const root = this.testing.assets.filesRoot(asset.asset_id);
      for (const file of asset.files.filter(item => HEADER.test(item.path))) {
        const filename = path.join(root, ...file.path.split('/'));
        const text = fs.readFileSync(filename, 'utf8');
        entries.push(...parseHeader(text, file.path, 'LIBRARY_ASSET', asset.name, asset.asset_id));
      }
      const entryFile = asset.files.find(file => file.path === asset.entry_path && LIBRARY.test(file.path));
      if (entryFile) {
        const filename = path.join(root, ...entryFile.path.split('/'));
        const elf = readElfExports(filename);
        const fallback = elf.status === 'UNAVAILABLE' ? binarySymbols(filename) : [];
        const symbols = elf.status === 'UNAVAILABLE' ? fallback.map(item => ({ symbol: item.symbol, detail: item.detail }))
          : elf.symbols.filter(symbol => /^[A-Za-z_][A-Za-z0-9_@.]*$/.test(symbol)).map(symbol => ({ symbol, detail: 'ELF 可见的已定义符号' }));
        const omitted = elf.status === 'AVAILABLE' && symbols.length !== elf.symbols.length;
        exportScans.push({ asset_id: asset.asset_id, entry_path: entryFile.path,
          status: omitted || elf.status === 'UNAVAILABLE' && fallback.length ? 'TRUNCATED' : elf.status,
          ...(omitted || elf.status !== 'AVAILABLE' ? { reason: omitted || elf.status === 'TRUNCATED' ? '导出符号扫描不完整' : fallback.length ? '其他格式扫描结果可能不完整' : '无法读取入口库导出符号' } : {}) });
        for (const item of symbols) entries.push({ entry_id: digest({ assetId: asset.asset_id, file: entryFile.path, symbol: item.symbol }).slice(0, 32), library_name: asset.name, asset_id: asset.asset_id,
          source_kind: 'LIBRARY_ASSET', function_name: item.symbol, public_api: item.symbol, binary_path: entryFile.path, state: 'DISCOVERED', evidence: [evidence('SYMBOL', entryFile.path, item.detail)] });
      } else exportScans.push({ asset_id: asset.asset_id, entry_path: asset.entry_path, status: 'UNAVAILABLE', reason: '未找到选择的入口库' });
      if (!asset.files.some(item => HEADER.test(item.path) || LIBRARY.test(item.path))) entries.push({ entry_id: digest({ assetId: asset.asset_id, empty: true }).slice(0, 32), library_name: asset.name, asset_id: asset.asset_id,
        source_kind: 'LIBRARY_ASSET', function_name: 'UNKNOWN', public_api: 'UNKNOWN', state: 'NEEDS_REVIEW', evidence: [evidence('SYMBOL', asset.entry_path ?? asset.asset_id, 'No parseable header or exported symbol was found.')] });
    }
    const unique = [...new Map(entries.map(item => [item.entry_id, item])).values()].sort((a, b) => `${a.library_name}:${a.function_name}`.localeCompare(`${b.library_name}:${b.function_name}`));
    const assetDigests: Record<string, string> = {};
    for (const asset of assets) {
      const verified = await this.testing.assets.verify(asset.asset_id);
      if (verified.state !== 'READY' || !verified.sha256 || !isDeepStrictEqual(verified, asset)) throw new Error('库包在接口扫描期间发生变化，请重新扫描。');
      assetDigests[asset.asset_id] = verified.sha256;
    }
    if (validationSourceCommit(this.projects.get(projectId)) !== sourceCommit) throw new Error('源码版本在接口扫描期间发生变化，请重新扫描。');
    const inventory: PrecisionInventory = { schema_version: 1, inventory_id: randomUUID(), project_id: projectId, created_at: new Date().toISOString(), source_commit: sourceCommit,
      asset_ids: assets.map(item => item.asset_id), asset_digests: assetDigests, asset_export_scans: exportScans, entries: unique, unknowns: [...(inspection?.unknowns ?? ['源码目录不是 Git 仓库，未扫描源码接口。']), ...(unique.some(item => item.source_kind === 'LIBRARY_ASSET' && item.function_name === 'UNKNOWN') ? ['No API evidence was found in the uploaded library package.'] : [])], digest: '' };
    inventory.digest = digest({ ...inventory, digest: undefined });
    let previous: { inventory: PrecisionInventory; mappings: PrecisionMapping[]; active: boolean } | undefined;
    if (fs.existsSync(this.inventoryPath(projectId)) && fs.existsSync(this.mappingsPath(projectId))) {
      const current = this.readSnapshotFile<PrecisionInventory>(this.inventoryPath(projectId));
      previous = this.inventorySnapshot(projectId, current.inventory_id);
      const { inventory_id: _newId, created_at: _newTime, digest: _newDigest, ...observed } = inventory;
      const { inventory_id: _oldId, created_at: _oldTime, digest: _oldDigest, ...saved } = current;
      if (current.asset_digests && isDeepStrictEqual(observed, saved)) return current;
    }
    const mappings = this.buildMappings(inventory);
    if (previous) this.archiveInventory(projectId, previous.inventory, previous.mappings);
    this.archiveInventory(projectId, inventory, mappings);
    writeJson(this.inventoryPath(projectId), inventory);
    writeJson(this.mappingsPath(projectId), mappings);
    return inventory;
  }

  getInventory(projectId: string): PrecisionInventory {
    const filename = this.inventoryPath(projectId);
    if (!fs.existsSync(filename)) throw new Error('API inventory does not exist; scan the project and library packages first.');
    return readJson<PrecisionInventory>(filename);
  }
  private buildMappings(inventory: PrecisionInventory): PrecisionMapping[] {
    const groups = new Map<string, PrecisionApiEntry[]>();
    for (const entry of inventory.entries.filter(item => item.function_name !== 'UNKNOWN')) groups.set(canonicalFunction(entry.function_name), [...(groups.get(canonicalFunction(entry.function_name)) ?? []), entry]);
    return [...groups.entries()].map(([normalizedKey, members]) => {
      const known = PRECISION_APIS.find(item => canonicalFunction(item.logical_api) === normalizedKey);
      const signatures = members.map(item => item.signature ?? '');
      const semanticContract = semantic(members[0].function_name, signatures);
      const mappingMembers: PrecisionMappingMember[] = members.map(item => ({ entry_id: item.entry_id, library_name: item.library_name, function_name: item.function_name, ...(item.asset_id ? { asset_id: item.asset_id } : {}), ...(item.platform ? { platform: item.platform } : {}) }));
      const distinctLibraries = new Set(members.map(item => item.asset_id ? `asset:${item.asset_id}` : `project:${inventory.project_id}`));
      const blockers = distinctLibraries.size < 2 ? ['At least two library implementations are required for a cross-library comparison.'] : semanticContract.status !== 'DECLARED' ? ['Input, output and boundary semantics still require review.'] : [];
      return { mapping_id: digest({ inventory: inventory.digest, normalizedKey }).slice(0, 32), inventory_id: inventory.inventory_id,
        logical_api: known?.logical_api ?? members[0].function_name, label: known?.name ?? members[0].function_name, normalized_key: normalizedKey,
        state: blockers.length ? 'NEEDS_REVIEW' : 'CANDIDATE', confidence: members.length > 1 ? 'MEDIUM' : 'LOW', members: mappingMembers,
        semantic: semanticContract, evidence: members.flatMap(item => item.evidence), blockers } satisfies PrecisionMapping;
    }).sort((a, b) => a.label.localeCompare(b.label));
  }
  mappings(projectId: string): PrecisionMapping[] {
    const filename = this.mappingsPath(projectId);
    if (!fs.existsSync(filename)) this.buildAndPersistMappings(projectId);
    return readJson<PrecisionMapping[]>(this.mappingsPath(projectId));
  }
  resolveMapping(projectId: string, mappingId: string, selections: Array<{ asset_id: string | null; function_name: string }>): PrecisionMapping {
    const mappings = this.mappings(projectId), original = mappings.find(item => item.mapping_id === mappingId);
    const inventory = this.getInventory(projectId);
    if (!original || original.inventory_id !== inventory.inventory_id) throw new Error('接口清单已变化，请重新选择。');
    if (!Array.isArray(selections) || !selections.length) throw new Error('请选择需要确认的候选函数。');
    const choices = new Map<string, string>();
    for (const selection of selections) {
      if (!selection || !(selection.asset_id === null || typeof selection.asset_id === 'string' && selection.asset_id) ||
          typeof selection.function_name !== 'string' || !selection.function_name) throw new Error('候选函数选择无效。');
      const key = selection.asset_id ?? 'project';
      if (choices.has(key) || !original.members.some(member => (member.asset_id ?? 'project') === key && member.function_name === selection.function_name)) throw new Error('候选函数不属于所选对象。');
      choices.set(key, selection.function_name);
    }
    const ordered = [...choices].sort(([a], [b]) => a.localeCompare(b));
    const id = digest({ inventory: inventory.digest, mapping: mappingId, selections: ordered }).slice(0, 32);
    const existing = mappings.find(item => item.mapping_id === id);
    if (existing) return existing;
    const members = original.members.filter(member => !choices.has(member.asset_id ?? 'project') || choices.get(member.asset_id ?? 'project') === member.function_name);
    const resolved: PrecisionMapping = { ...original, mapping_id: id, state: 'NEEDS_REVIEW', members,
      evidence: [...original.evidence, evidence('SYSTEM', 'candidate-selection', '已选择候选函数。')] };
    mappings.push(resolved);
    writeJson(this.mappingsPath(projectId), mappings); this.archiveInventory(projectId, inventory, mappings);
    return resolved;
  }
  private buildAndPersistMappings(projectId: string): void { const inventory = this.getInventory(projectId); writeJson(this.mappingsPath(projectId), this.buildMappings(inventory)); }
  confirmMapping(projectId: string, mappingId: string): PrecisionMapping {
    const mappings = this.mappings(projectId), mapping = mappings.find(item => item.mapping_id === mappingId);
    if (!mapping) throw new Error('Function mapping does not exist.');
    const participants = new Set(mapping.members.map(member => member.asset_id ? `asset:${member.asset_id}` : `project:${projectId}`));
    if (participants.size < 2) throw new Error('At least two library implementations are required to confirm a mapping.');
    mapping.state = 'CONFIRMED';
    mapping.evidence = [...mapping.evidence, evidence('SYSTEM', 'mapping-selection', '候选函数已选定。')];
    writeJson(this.mappingsPath(projectId), mappings); this.archiveInventory(projectId, this.getInventory(projectId), mappings); return mapping;
  }

  private confirmWorkMappings(projectId: string, snapshot: { inventory: PrecisionInventory; mappings: PrecisionMapping[]; active: boolean }, mappingIds: string[], workId: string): void {
    const selected = new Set(mappingIds);
    const index = this.mappingIndex(snapshot.mappings);
    if (mappingIds.some(id => !index.get(id) || index.get(id)!.members.length < 2)) throw new Error('接口缺少所选库的对应函数。');
    const mappings = snapshot.mappings.map(mapping => selected.has(mapping.mapping_id) ? { ...mapping, state: 'CONFIRMED' as const,
      evidence: [...mapping.evidence, evidence('MODEL', `precision-work/${workId}`, '项目模型提出整体方案，用户确认后继续；各接口的语义和调用仍需在测试中核验。')] } : mapping);
    const dir = path.join(this.projectRoot(projectId), 'inventories', snapshot.inventory.inventory_id);
    if (!fs.existsSync(path.join(dir, 'inventory.json'))) writeJson(path.join(dir, 'inventory.json'), snapshot.inventory);
    writeJson(path.join(dir, 'mappings.json'), mappings);
    if (snapshot.active) writeJson(this.mappingsPath(projectId), mappings);
  }

  async createBatch(input: CreatePrecisionBatchInput, controlIdentity?: ControlIdentity): Promise<PrecisionReport> {
    const project = this.projects.get(input.project_id), inventory = this.getInventory(input.project_id), mappings = this.mappings(input.project_id);
    const mapping = mappings.find(item => item.mapping_id === input.mapping_id);
    if (!mapping || mapping.inventory_id !== inventory.inventory_id) throw new Error('Function mapping does not belong to the current API inventory.');
    if (mapping.state !== 'CONFIRMED') throw new Error('Confirm the function mapping before creating a batch comparison.');
    const config = loadOptimizationConfig(project.config_path).config;
    if (!isRegisteredRunner(config.runner)) throw new Error('The project is not bound to a Runner.');
    const machineId = input.machine_id || config.runner.machine_id;
    const candidateAssetId = input.candidate_asset_id?.trim() || '';
    const branch = project.source_branch ?? (await this.projects.inspectRepository(project.repository_root)).current_branch;
    if (!branch && !candidateAssetId) throw new Error('The project has no usable Git branch.');
    const selectedAssets = [...new Set(input.asset_ids ?? mapping.members.map(item => item.asset_id).filter((id): id is string => !!id))];
    const baselineAssetIds = [...new Set((input.baseline_asset_ids?.length ? input.baseline_asset_ids : selectedAssets.filter(id => id !== candidateAssetId)))];
    if (!baselineAssetIds.length) throw new Error('At least one comparison library package is required.');
    if (candidateAssetId && !selectedAssets.includes(candidateAssetId)) throw new Error('The candidate library package is not part of the fixed API inventory.');
    if (baselineAssetIds.some(id => !selectedAssets.includes(id))) throw new Error('A comparison library package is not part of the fixed API inventory.');
    if (candidateAssetId && baselineAssetIds.includes(candidateAssetId)) throw new Error('The candidate and comparison library package must be different.');
    if (!candidateAssetId && !input.build?.command?.trim()) throw new Error('源码待测对象必须使用本次模型确认的构建方案。');
    const candidate = candidateAssetId
      ? { kind: 'binary' as const, asset_id: candidateAssetId }
      : {
        kind: 'source' as const,
        project_id: input.project_id,
        branch: branch!,
        ...(input.build?.commit ? { commit: input.build.commit } : {}),
        ...(input.build?.preflight_task_id ? { reuse_build_task_id: input.build.preflight_task_id } : {}),
        ...(input.build?.command?.trim() ? {
          build: { command: input.build.command.trim(), cwd: input.build.cwd?.trim() || '.', ...(input.build.timeout_ms === undefined ? {} : { timeout_ms: input.build.timeout_ms }) },
          ...(input.build.artifact?.trim() ? { artifact: input.build.artifact.trim() } : {}),
        } : {}),
      };
    const tasks: PrecisionBatchTask[] = [];
    const selectedApi = (assetId: string | undefined): string => {
      const names = [...new Set(mapping.members.filter(member => assetId ? member.asset_id === assetId : !member.asset_id).map(member => member.function_name))];
      if (names.length !== 1) throw new Error('所选库在此接口映射中没有唯一的接口符号，请先核对映射。');
      return names[0];
    };
    const candidateApi = selectedApi(candidateAssetId || undefined);
    const selectedBaselineApis = new Map(baselineAssetIds.map(id => [id, selectedApi(id)]));
    for (const assetId of baselineAssetIds) {
      const asset = this.testing.assets.get(assetId);
      if (asset.state !== 'READY') throw new Error(`Library package ${asset.name} is not finalized.`);
      const task = await this.testing.start({ name: `${mapping.label} / ${asset.name} precision comparison`, analysis_project_id: input.project_id, machine_id: machineId, plan: input.plan,
        mode: input.mode ?? 'correctness', candidate, baseline: { kind: 'binary', asset_id: assetId },
        api_selection: { candidate: candidateApi, baseline: selectedBaselineApis.get(assetId)! } },
        { requestId: randomUUID(), controlIdentity });
      tasks.push({ task_id: task.task_id, asset_id: assetId, library_name: asset.name, status: task.execution.status });
    }
    const batchId = randomUUID(), now = new Date().toISOString();
    const report = this.makeReport({ schema_version: 1, batch_id: batchId, project_id: input.project_id, logical_api: mapping.logical_api, mapping_id: mapping.mapping_id, created_at: now, updated_at: now,
      status: 'PREPARING', inventory_digest: inventory.digest, plan: input.plan, tasks, facts: { completed: 0, failed: 0, unknown: tasks.length, total: tasks.length }, limitations: ['This is an independent precision comparison report, not performance evidence or delivery approval.'], markdown: '' });
    writeJson(this.batchPath(input.project_id, batchId), report);
    if (controlIdentity && (input.mode ?? 'correctness') === 'correctness') for (const item of tasks) {
      this.startRepair(item.task_id, input.project_id, { inventory_id: inventory.inventory_id, mapping_id: mapping.mapping_id, asset_ids: selectedAssets, baseline_asset_ids: baselineAssetIds,
        ...(candidateAssetId ? { candidate_asset_id: candidateAssetId } : {}) }, controlIdentity);
    }
    return report;
  }

  async refreshBatch(projectId: string, batchId: string, controlIdentity?: ControlIdentity): Promise<PrecisionReport> {
    const filename = this.batchPath(projectId, batchId); if (!fs.existsSync(filename)) throw new Error('Precision batch does not exist.');
    const report = readJson<PrecisionReport>(filename), project = this.projects.get(projectId), config = loadOptimizationConfig(project.config_path).config;
    const nextTasks: PrecisionBatchTask[] = [];
    for (const item of report.tasks) {
      try {
        const repairId = controlIdentity ? digest({ kind: 'precision-harness-repair-v1', taskId: item.task_id, control: controlIdentity }) : null;
        let repair: PrecisionBatchTask['repair'];
        if (repairId) try {
          const r = this.getRepair(repairId, controlIdentity!);
          const diagnostics = (r.diagnostic_ids ?? []).flatMap(probeId => r.task_ids.flatMap(parentId => {
            const observed = this.testing.precisionDiagnosticEvidence(probeId, parentId, controlIdentity!);
            return observed ? [observed] : [];
          }));
          repair = { repair_id: r.repair_id, phase: r.phase, message: r.message, task_ids: r.task_ids, diagnostic_ids: r.diagnostic_ids, diagnostics };
        } catch { /* Historical batches may not have repair records. */ }
        const details: TestingTaskDetails = await this.testing.get(repair?.task_ids.at(-1) ?? item.task_id);
        let analysis = details.analysis ?? null;
        const repairInProgress = repair && ['WAITING', 'GENERATING', 'SAVING', 'SUBMITTING'].includes(repair.phase);
        if (!hasTestingIllegalInstruction(details) && ['SUCCEEDED', 'FAILED'].includes(details.task.execution.status) && !analysis && !repairInProgress && !details.analysis_stale_reason) {
          try { analysis = await this.testing.analyze(details.task.task_id, config, controlIdentity); } catch { /* Analysis remains unavailable; facts stay readable. */ }
        }
        const repairing = repair && ['WAITING', 'GENERATING', 'SAVING', 'SUBMITTING'].includes(repair.phase);
        nextTasks.push({ ...item, status: repairing ? 'RUNNING' : details.task.execution.status, summary: details.summary,
          analysis: details.analysis_stale_reason?.includes('ULP') ? item.analysis ?? null : analysis,
          failure: details.task.execution.failure?.message ?? null, ...(repair ? { repair } : {}) });
      } catch (error) { nextTasks.push({ ...item, status: 'UNKNOWN', failure: (error as Error).message }); }
    }
    const completed = nextTasks.filter(item => item.status === 'SUCCEEDED').length, failed = nextTasks.filter(item => item.status === 'FAILED').length;
    const updated = this.makeReport({ ...report, updated_at: new Date().toISOString(), tasks: nextTasks, facts: { completed, failed, unknown: nextTasks.length - completed - failed, total: nextTasks.length }, status: failed && completed ? 'PARTIAL' : failed === nextTasks.length ? 'FAILED' : completed === nextTasks.length ? 'SUCCEEDED' : 'RUNNING' });
    // Persist the original task analyses; makeReport is a read-time projection
    // that can hide an unsupported historical ULP claim without deleting it.
    writeJson(filename, { ...updated, tasks: nextTasks }); return updated;
  }
  getBatch(projectId: string, batchId: string): PrecisionReport { const filename = this.batchPath(projectId, batchId); if (!fs.existsSync(filename)) throw new Error('Precision batch does not exist.'); return this.makeReport(readJson<PrecisionReport>(filename)); }
  private makeReport(report: PrecisionReport): PrecisionReport {
    // Historical reports predate the separate comparison verdict. Derive a conservative
    // view on read, without changing the saved measurements or the historical report.
    const unverifiedAnalyses: string[] = [];
    report = { ...report, tasks: report.tasks.map(item => {
      if (item.analysis && /(?<![a-z])ulps?(?![a-z])/i.test([item.analysis.interpretation, item.analysis.possible_causes, item.analysis.next_checks].join('\n'))) {
        const taskId = item.repair?.task_ids.at(-1) ?? item.task_id;
        let evidence: ReturnType<typeof ulpEvidence> = [];
        try { evidence = ulpEvidence(taskId, this.testing.localDetails(taskId).summary); } catch { /* Unavailable historical evidence cannot verify a claim. */ }
        if (validateUlpClaims([item.analysis.interpretation, item.analysis.possible_causes, item.analysis.next_checks].join('\n'), evidence, false)) {
          unverifiedAnalyses.push(item.library_name);
          item = { ...item, analysis: null };
        }
      }
      if (!item.summary || item.summary.cross_library_correctness) return item;
      const status = item.summary.correctness.status;
      return { ...item, summary: { ...item.summary, cross_library_correctness: {
        status: status === 'NOT_REQUESTED' ? 'NOT_REQUESTED' : status === 'NOT_MEASURED' ? 'NOT_MEASURED' : 'UNVERIFIED',
        reason: '历史记录不能验证两边库实际调用及输入相同。',
      } } };
    }) };
    const lines = [`# Precision comparison report`, '', `- Batch: ${report.batch_id}`, `- Logical API: ${report.logical_api}`, `- Test plan: ${report.plan.package_id}/${report.plan.package_version}/${report.plan.target_id}`, `- Execution status: ${report.status}`, '', '## Library results', '', '| Comparison library | Execution | Cross-library correctness | Evaluator result (raw) |', '| --- | --- | --- | --- |'];
    for (const item of report.tasks) {
      const evaluator = item.summary?.correctness.status;
      const comparison = item.summary?.cross_library_correctness?.status ?? (evaluator ? (evaluator === 'NOT_REQUESTED' ? 'NOT_REQUESTED' : evaluator === 'NOT_MEASURED' ? 'NOT_MEASURED' : 'UNVERIFIED') : 'PENDING');
      lines.push(`| ${item.library_name} | ${item.status} | ${comparison} | ${evaluator ?? 'PENDING'} |`);
    }
    for (const item of report.tasks) for (const signal of item.summary?.library_signals ?? []) {
      lines.push(`- ${signal.confidence === 'CONFIRMED' ? 'Confirmed SIGILL' : 'Suspected SIGILL (exit 132)'} · ${signal.role} · ${signal.library_name} · ${signal.api} · ${signal.case_id} · ${signal.command_execution_id}`);
    }
    for (const item of report.tasks) if (item.summary?.unattributed_sigill) {
      lines.push(`- ${item.summary.unattributed_sigill === 'CONFIRMED' ? 'Confirmed' : 'Suspected'} SIGILL · library role unknown · task ${item.repair?.task_ids.at(-1) ?? item.task_id}`);
    }
    for (const item of report.tasks) if (item.summary?.baseline_correctness) {
      const baseline = item.summary.baseline_correctness;
      lines.push('', `- ${item.library_name} comparison-side evaluator: ${baseline.status} (${baseline.passed}/${baseline.planned} PASS, ${baseline.failed} FAIL); task ${item.task_id}.`);
    }
    for (const item of report.tasks) for (const result of item.summary?.cross_library_correctness?.cases ?? []) {
      lines.push(`- ${item.library_name} / ${result.case_id}: ${result.status}; absolute error ${result.max_abs_error ?? 'unknown'}; relative error ${result.max_rel_error ?? 'unknown'}; ULP ${result.ulp?.status === 'AVAILABLE' ? `max ${result.ulp.max_distance}` : 'not measured'}; ${result.reason}`);
    }
    for (const name of unverifiedAnalyses) lines.push(`- ${name}: historical model analysis has an unverified ULP claim; the original record is retained.`);
    for (const item of report.tasks) if (item.analysis) {
      lines.push('', `## Model analysis: ${item.library_name}`, '', `Model: ${item.analysis.model}`, '', item.analysis.interpretation,
        '', '### Possible causes', '', item.analysis.possible_causes, '', '### Next checks', '', item.analysis.next_checks);
    }
    lines.push('', '## Scope', '', 'Each side is checked against the test reference independently. Cross-library comparisons require captured call and buffer evidence; missing evidence remains unverified. Captures are produced inside the test process, not an operating-system sandbox.', '', 'Model text is interpretation and hypotheses; it does not change test facts, approval or delivery state.', '', `Completed ${report.facts.completed}/${report.facts.total}; failed ${report.facts.failed}; unknown ${report.facts.unknown}.`);
    return { ...report, markdown: lines.join('\n') + '\n' };
  }
}
