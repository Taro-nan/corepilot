import { testingFailureSignal } from '../contracts/testing.js';
import { illegalInstructionEvidence } from '../contracts/experiment-failure.js';
import type { CommandExecution, Measurement } from '../contracts/optimization-domain.js';
import type { TestingTaskRecord, TestingSummary, TestingComparison, TestingLibrarySignal } from '../contracts/testing.js';
import { evaluateStatisticalPerformance } from '../evaluator/performance-statistics.js';
import { samplingInterleaveSeed } from '../contracts/sampling-order.js';
import { runnerArtifactPathCheckMatches } from '../evaluator/runner-artifact-path-check.js';
import { capturedParameterMismatches, comparePrecisionCalls, type PrecisionCaptureReader } from '../evaluator/precision-call-comparison.js';

const median = (input: number[]) => { const values = [...input].sort((a, b) => a - b), index = values.length >> 1;
  return values.length % 2 ? values[index] : (values[index - 1] + values[index]) / 2; };

/** A generated harness may report a pre-call problem instead of raising an exception. */
export function recordedHarnessException(row: Measurement): string | null {
  if (row.kind !== 'CORRECTNESS_CASE' || row.validity !== 'VALID' || row.value !== 'FAIL' || row.domain_payload?.precision_call) return null;
  const diagnostic = row.domain_payload?.diagnostics as { stage?: unknown; error?: unknown; reason?: unknown } | undefined;
  if (diagnostic?.stage === 'input-or-reference' && typeof diagnostic.error === 'string' &&
      /^(?:KeyError|ValueError|TypeError|RuntimeError|IndexError|AttributeError|NameError)(?:\(|:)/.test(diagnostic.error)) return diagnostic.error.slice(0, 500);
  // This is the script's own report, not proof of a library failure or a completed API call.
  // Keep the classification narrow; a numerical failure with captured calls must remain numerical evidence.
  if (typeof diagnostic?.stage !== 'string' || !/^(?:input[-_ ](?:construction|preparation)|api[-_ ]selection)$/i.test(diagnostic.stage)) return null;
  const reason = typeof diagnostic.reason === 'string' ? diagnostic.reason : diagnostic.error;
  return typeof reason === 'string' && reason.trim() ? `${diagnostic.stage}: ${reason.slice(0, 350)}` : null;
}

function testingSignalFacts(task: TestingTaskRecord, commands: CommandExecution[]) {
  let unattributed: TestingLibrarySignal['confidence'] | undefined;
  const signals: TestingLibrarySignal[] = [];
  for (const command of commands) {
    const evidence = illegalInstructionEvidence(command);
    if (!evidence || command.experiment_id !== task.task_id || command.step !== 'CORRECTNESS' || command.diagnostic_probe) continue;
    const context = command.correctness_subject;
    // Historical commands carry the generated script's CASE and ARTIFACT arguments.
    const knownArguments = !!context || /(?:^|[\\/])run-correctness\.sh$/.test(command.args[0] ?? '');
    const caseId = context?.case_id ?? command.args[1];
    const roles = (['CANDIDATE', 'BASELINE'] as const).filter(role => {
      const subject = role === 'BASELINE' ? task.subjects.baseline : task.subjects.candidate;
      if (!subject || (role === 'BASELINE' && task.correctness_execution !== 'DUAL_V1')) return false;
      return context ? context.role === role && context.artifact_path === subject.artifact_path &&
        /^[a-f0-9]{64}$/.test(context.artifact_sha256) && (!subject.artifact_sha256 || subject.artifact_sha256 === context.artifact_sha256)
        : command.args[2] === subject.artifact_path;
    });
    const confidence = evidence === 'SHELL_EXIT_132' ? 'SUSPECTED' : 'CONFIRMED';
    if (!knownArguments || roles.length !== 1 || !task.plan.cases.some(test => test.case_id === caseId)) {
      if (unattributed !== 'CONFIRMED') unattributed = confidence;
      continue;
    }
    const role = roles[0], key = role === 'CANDIDATE' ? 'candidate' : 'baseline';
    const subject = task.subjects[key]!;
    signals.push({ role, signal: 'SIGILL', confidence, evidence, case_id: caseId, command_execution_id: command.command_execution_id,
      machine_id: task.machine.machine_id, library_name: subject.name, ...(subject.asset_id ? { asset_id: subject.asset_id } : {}),
      artifact_sha256: context?.artifact_sha256 ?? subject.artifact_sha256,
      api: task.input.api_selection?.[key] ?? task.plan.test_plan[key === 'candidate' ? 'candidate_api' : 'baseline_api'] ?? task.plan.function_name });
  }
  if (!signals.length) unattributed ??= testingFailureSignal(task.execution?.failure);
  return { signals, unattributed };
}

/** Derived view only: execution completion never implies correctness, speedup or approval. */
export function summarizeTestingTask(task: TestingTaskRecord, measurements: Measurement[], readCapture?: PrecisionCaptureReader, commands: CommandExecution[] = []): TestingSummary {
  // One summary can inspect the same captured input for both roles and for
  // several checks. Read each file once per summary, while keeping later
  // summaries independent so missing or modified evidence is rechecked.
  const captures = new Map<string, Buffer | null>();
  const maxCachedBytes = 64 * 1024 * 1024;
  let cachedBytes = 0;
  const readSummaryCapture: PrecisionCaptureReader | undefined = readCapture ? (digest, size) => {
    const key = `${digest}:${size}`;
    if (captures.has(key)) return captures.get(key)!;
    const bytes = readCapture(digest, size);
    if (bytes && bytes.length > maxCachedBytes) return bytes;
    while (bytes && cachedBytes + bytes.length > maxCachedBytes && captures.size) {
      const oldest = captures.keys().next().value!;
      cachedBytes -= captures.get(oldest)?.length ?? 0;
      captures.delete(oldest);
    }
    captures.set(key, bytes);
    cachedBytes += bytes?.length ?? 0;
    return bytes;
  } : undefined;
  const { signals, unattributed } = testingSignalFacts(task, commands);
  const signalStatus = (role: TestingLibrarySignal['role']) => {
    const matching = signals.filter(signal => signal.role === role);
    return matching.some(signal => signal.confidence === 'CONFIRMED') ? 'SIGILL' : matching.length ? 'SUSPECTED_SIGILL' : null;
  };
  // A command that crashed after printing output did not finish reporting a verdict.
  if (signals.length) measurements = measurements.filter(row => row.kind !== 'CORRECTNESS_CASE' ||
    !signals.some(signal => signal.case_id === row.subject_id && signal.role === (row.role === 'EVALUATOR' ? 'CANDIDATE' : row.role)));
  const checked = (row: Measurement) => {
    const payload = row.domain_payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
    const identity = payload.artifact_identity;
    if (!identity || typeof identity !== 'object' || Array.isArray(identity) ||
        typeof (identity as Record<string, unknown>).sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/i.test((identity as Record<string, string>).sha256)) return false;
    const subject = row.role === 'BASELINE' ? task.subjects?.baseline : task.subjects?.candidate;
    return !!subject && runnerArtifactPathCheckMatches(identity, payload.runner_artifact_path_check, task.plan.function_name, subject.artifact_path);
  };
  const caseIds = (task.input.mode === 'performance' || task.input.mode === 'build') ? [] : task.plan.cases.map(row => row.case_id);
  const failed: string[] = [], missing: string[] = [], invalid: string[] = []; let passed = 0;
  const inputMismatchCases = new Set<string>();
  const harnessExceptionCases = new Set<string>();
  const harnessException = (row: Measurement, id: string) => {
    if (!recordedHarnessException(row)) return false;
    harnessExceptionCases.add(id);
    return true;
  };
  const inputMismatch = (row: Measurement, id: string) => {
    const parameters = task.plan.cases.find(item => item.case_id === id)?.parameters ?? {};
    const mismatches = capturedParameterMismatches(row.domain_payload.precision_call, parameters, readSummaryCapture);
    if (mismatches.length) inputMismatchCases.add(id);
    return mismatches.length > 0;
  };
  let correctnessUnverified = false, baselineUnverified = false;
  const candidateRole = task.correctness_execution === 'DUAL_V1' ? 'CANDIDATE' : 'EVALUATOR';
  for (const id of caseIds) {
    const matches = measurements.filter(row => row.kind === 'CORRECTNESS_CASE' && row.subject_id === id && row.role === candidateRole && row.sample_index === null);
    if (!matches.length) missing.push(id);
    else if (matches.length !== 1 || matches[0].experiment_id !== task.task_id || matches[0].validity !== 'VALID' || matches[0].unit !== null || !['PASS', 'FAIL'].includes(String(matches[0].value))) invalid.push(id);
    else if (harnessException(matches[0], id) || inputMismatch(matches[0], id)) invalid.push(id);
    else {
      if (!checked(matches[0])) correctnessUnverified = true;
      if (matches[0].value === 'FAIL') failed.push(id); else passed++;
    }
  }
  if (task.input.mode !== 'performance' && task.input.mode !== 'build' && measurements.some(row => row.kind === 'CORRECTNESS_CASE' &&
    (!caseIds.includes(row.subject_id) || (row.role !== candidateRole && !(task.correctness_execution === 'DUAL_V1' && row.role === 'BASELINE')) || row.sample_index !== null))) invalid.push('unexpected-correctness-observation');
  const baselineCorrectness: TestingSummary['correctness'] | undefined = task.correctness_execution !== 'DUAL_V1' ? undefined : (() => {
    const missing: string[] = [], invalid: string[] = []; let passed = 0, failed = 0, unverified = false;
    for (const id of caseIds) {
      const rows = measurements.filter(row => row.kind === 'CORRECTNESS_CASE' && row.subject_id === id && row.role === 'BASELINE' && row.sample_index === null);
      if (!rows.length) missing.push(id);
      else if (rows.length !== 1 || rows[0].experiment_id !== task.task_id || rows[0].validity !== 'VALID' || rows[0].unit !== null || !['PASS', 'FAIL'].includes(String(rows[0].value))) invalid.push(id);
      else if (harnessException(rows[0], id) || inputMismatch(rows[0], id)) invalid.push(id);
      else { if (!checked(rows[0])) unverified = true; if (rows[0].value === 'FAIL') failed++; else passed++; }
    }
    baselineUnverified = unverified;
    return { status: signalStatus('BASELINE') ?? (invalid.length ? 'INVALID' : unverified ? 'UNVERIFIED' : failed ? 'FAILED' : !passed ? 'NOT_MEASURED' : missing.length ? 'INCOMPLETE' : 'PASSED'), planned: caseIds.length, passed, failed, missing, invalid };
  })();
  const requestedPerformance = task.input.mode !== 'correctness' && task.input.mode !== 'build';
  const count = task.plan.test_plan.sampling.sample_count;
  const specs = requestedPerformance ? task.plan.workloads : [];
  const issues: string[] = [];
  let performanceInvalid = false, performanceUnverified = false;
  const comparisons: TestingComparison[] = specs.map(spec => {
    let bad = false, unverified = false;
    const samples = (role: 'BASELINE' | 'CANDIDATE') => {
      const rows = measurements.filter(row => row.kind === 'PERFORMANCE_SAMPLE' && row.subject_id === spec.workload_id && row.role === role);
      const seen = new Set<number>(); const valid: Array<{ index: number; value: number }> = [];
      for (const row of rows) {
        if (row.experiment_id !== task.task_id || row.sample_index === null || !Number.isInteger(row.sample_index) || row.sample_index < 0 || row.sample_index >= count || seen.has(row.sample_index)
          || row.validity !== 'VALID' || row.unit !== 'seconds' || typeof row.value !== 'number' || !Number.isFinite(row.value) || row.value <= 0) bad = true;
        else { seen.add(row.sample_index); valid.push({ index: row.sample_index, value: row.value }); if (!checked(row)) unverified = true; }
      }
      return valid.sort((a, b) => a.index - b.index).map(row => row.value);
    };
    const baseline = samples('BASELINE'), candidate = samples('CANDIDATE');
    const complete = !bad && !unverified && baseline.length === count && candidate.length === count;
    let baselineMedian = complete ? median(baseline) : null;
    let candidateMedian = complete ? median(candidate) : null;
    let speedup = baselineMedian !== null && candidateMedian !== null ? baselineMedian / candidateMedian : null;
    const nonRepresentable = complete && [baselineMedian, candidateMedian, speedup].some(value => value === null || !Number.isFinite(value) || value <= 0);
    if (nonRepresentable) {
      bad = true; baselineMedian = candidateMedian = speedup = null;
      issues.push(`负载 ${spec.workload_id} 的样本数值超出可计算范围；请检查原始计时与单位。`);
    }
    if (bad) { performanceInvalid = true; if (!nonRepresentable) issues.push(`采样无效、重复或实验身份不匹配：${spec.workload_id}`); }
    if (unverified) performanceUnverified = true;
    return { workload_id: spec.workload_id, parameters: spec.parameters, threads: spec.threads, critical: spec.critical,
      baseline_samples: baseline, candidate_samples: candidate, baseline_median: baselineMedian,
      candidate_median: candidateMedian, speedup,
      interval: null, conclusion: bad ? 'INVALID' : unverified ? 'UNVERIFIED' : baseline.length || candidate.length ? 'INCONCLUSIVE' : 'NOT_MEASURED' };
  });
  if (requestedPerformance && measurements.some(row => row.kind === 'PERFORMANCE_SAMPLE' && (!specs.some(spec => spec.workload_id === row.subject_id) || !['BASELINE', 'CANDIDATE'].includes(row.role ?? '')))) {
    performanceInvalid = true; issues.push('出现未声明的性能样本。');
  }
  const measured = comparisons.reduce((sum, row) => sum + row.baseline_samples.length + row.candidate_samples.length, 0);
  const planned = specs.length * count * 2;
  const complete = planned > 0 && comparisons.every(row => row.speedup !== null) && !issues.length;
  let speedup: number | null = null;
  let interval: TestingSummary['performance']['interval'] = null;
  let status: TestingSummary['performance']['status'] = !requestedPerformance ? 'NOT_REQUESTED' : performanceInvalid ? 'INVALID' : performanceUnverified ? 'UNVERIFIED'
    : !measured ? 'NOT_MEASURED' : !complete ? 'INCOMPLETE' : 'INCONCLUSIVE';
  if (complete) {
    const weights = specs.reduce((sum, spec) => sum + spec.weight, 0);
    const aggregate = Math.exp(comparisons.reduce((sum, row, i) => sum + Math.log(row.speedup!) * specs[i].weight, 0) / weights);
    if (!Number.isFinite(aggregate) || aggregate <= 0) {
      status = 'INVALID';
      issues.push('综合性能数值超出可计算范围；请检查原始样本与权重。');
      for (const row of comparisons) row.conclusion = 'INVALID';
    } else {
      speedup = aggregate;
      const policy = task.plan.test_plan.statistics;
      if (!policy) issues.push('测试方案未声明统计规则；仅报告中位数比值，不给出提升或退化结论。');
      else {
        const result = evaluateStatisticalPerformance({ performance: { statistics: policy,
          cases: specs.map(spec => ({ case_id: spec.workload_id, parameters: spec.parameters, threads: spec.threads, critical: spec.critical, weight: spec.weight })),
          sampling: { warmup: task.plan.test_plan.sampling.warmup_count, samples: count, interleave_seed: samplingInterleaveSeed(task.plan.test_plan), bootstrap_iterations: policy.iterations },
          thresholds: { weighted_geomean_min: 1, overall_ci_lower_min: 1, key_case_ci_lower_min: 1, confidence_level: policy.confidence_level }, key_cases: specs.filter(spec => spec.critical).map(spec => spec.workload_id) } },
          comparisons.map(row => ({ case_id: row.workload_id, baseline_samples: row.baseline_samples, candidate_samples: row.candidate_samples,
            sample_indices: { baseline: Array.from({ length: count }, (_, i) => i), candidate: Array.from({ length: count }, (_, i) => i) } })));
        interval = result.statistics?.overall_interval ?? null;
        issues.push(...(result.statistics?.issues ?? []));
        const invalidStatistics = result.statistics?.verdict === 'INVALID';
        if (invalidStatistics) speedup = null;
        for (const row of comparisons) {
          const estimate = result.workloads.find(item => item.case_id === row.workload_id);
          if (estimate?.ci_lower !== undefined && estimate.ci_upper !== undefined) row.interval = { lower: estimate.ci_lower, upper: estimate.ci_upper };
          row.conclusion = invalidStatistics ? 'INVALID' : estimate?.conclusion ?? 'INCONCLUSIVE';
        }
        status = invalidStatistics ? 'INVALID'
          : comparisons.some(row => row.critical && row.conclusion === 'REGRESSED') || (interval && interval.upper < 1) ? 'REGRESSED'
          : interval && interval.lower > 1 ? 'IMPROVED' : 'INCONCLUSIVE';
      }
    }
  }
  const provenanceIssues = [
    ...(harnessExceptionCases.size ? [`测试程序报告调用前准备或参考值异常：${[...harnessExceptionCases].join('、')}。这些用例未形成有效精度结果，需核对测试程序和原始诊断。`] : []),
    ...(correctnessUnverified || baselineUnverified || performanceUnverified ? ['部分历史测量缺少有效的 Runner 库路径核对，无法确认所测库身份。原始记录已保留；请升级 Runner 并创建新测试。'] : []),
    ...(inputMismatchCases.size ? [`实际输入参数与已保存的测试方案不一致：${[...inputMismatchCases].join('、')}。对应结果已标记为无效。`] : []),
  ];
  const crossLibraryCorrectness: NonNullable<TestingSummary['cross_library_correctness']> = (() => {
    if (!task.input.baseline || task.input.mode === 'performance' || task.input.mode === 'build') return { status: 'NOT_REQUESTED', reason: '未请求双库正确性比较。' };
    if (!signals.length && !measurements.some(row => row.kind === 'CORRECTNESS_CASE')) return { status: 'NOT_MEASURED', reason: '尚无正确性测量，无法判定双库比较。' };
    const candidateApi = task.input.api_selection?.candidate ?? task.plan.test_plan.candidate_api;
    const baselineApi = task.input.api_selection?.baseline ?? task.plan.test_plan.baseline_api;
    const cases = caseIds.map(caseId => {
      const candidate = measurements.filter(row => row.kind === 'CORRECTNESS_CASE' && row.subject_id === caseId && row.role === 'CANDIDATE');
      const baseline = measurements.filter(row => row.kind === 'CORRECTNESS_CASE' && row.subject_id === caseId && row.role === 'BASELINE');
      const unavailable = { case_id: caseId, status: 'UNVERIFIED' as const, reason: '缺少两侧有效测量、库身份或同一测试程序的记录。' };
      if (task.correctness_execution !== 'DUAL_V1' || candidate.length !== 1 || baseline.length !== 1 || !checked(candidate[0]) || !checked(baseline[0]) || !candidateApi || !baselineApi || !task.plan.correctness?.tolerance) return unavailable;
      if ([candidate[0], baseline[0]].some(row => row.experiment_id !== task.task_id || row.validity !== 'VALID' || row.sample_index !== null || row.unit !== null || !['PASS', 'FAIL'].includes(String(row.value)))) return unavailable;
      const identity = (row: Measurement) => (row.domain_payload.evaluator_binary_identity as { sha256?: unknown } | undefined)?.sha256;
      const leftHash = identity(candidate[0]), rightHash = identity(baseline[0]);
      if (typeof leftHash !== 'string' || !/^[a-f0-9]{64}$/i.test(leftHash) || leftHash !== rightHash) return unavailable;
      return { case_id: caseId, ...comparePrecisionCalls(candidate[0].domain_payload.precision_call, baseline[0].domain_payload.precision_call,
        { candidate: candidateApi, baseline: baselineApi }, task.plan.correctness.tolerance, task.plan.cases.find(item => item.case_id === caseId)?.parameters ?? {}, readSummaryCapture) };
    });
    const different = cases.some(item => item.status === 'DIFFERENT'), complete = cases.length > 0 && cases.every(item => item.status === 'MATCH');
    const status = different ? 'DIFFERENT' : complete ? 'MATCH' : 'UNVERIFIED';
    const pendingReasons = [...new Set(cases.filter(item => item.status === 'UNVERIFIED').map(item => item.reason))];
    const reason = different ? '框架采集的两侧输出或状态返回值存在差异；具体范围和依据见逐用例记录。' : complete
      ? '框架采集的两侧调用参数和输入一致，已记录的比较结果一致；记录来自测试进程。'
      : pendingReasons.length ? `部分用例待核验：${pendingReasons.join('；')}` : '尚无可核验的双库用例。';
    return { status, reason, cases };
  })();
  return { ...(task.input_preflight ? { input_preflight: task.input_preflight } : {}), ...(unattributed ? { unattributed_sigill: unattributed } : {}), ...(signals.length ? { library_signals: signals } : {}), cross_library_correctness: crossLibraryCorrectness, ...(baselineCorrectness ? { baseline_correctness: baselineCorrectness } : {}), correctness: { status: (task.input.mode === 'performance' || task.input.mode === 'build') ? 'NOT_REQUESTED' : signalStatus('CANDIDATE') ?? (invalid.length ? 'INVALID' : correctnessUnverified ? 'UNVERIFIED' : failed.length ? 'FAILED'
      : !passed ? 'NOT_MEASURED' : missing.length ? 'INCOMPLETE' : 'PASSED'), planned: caseIds.length, passed, failed: failed.length, missing, invalid },
    performance: { status, planned, measured, speedup, interval, issues }, comparisons,
    ...(provenanceIssues.length ? { provenance_issues: provenanceIssues } : {}),
    conclusion_scope: (task.input.case_ids ? '仅复测所选用例，不能代表完整测试。' : '') + (task.input.baseline && task.input.mode !== 'performance'
      ? `单侧正确性由测试程序报告；双库比较以框架采集的调用和缓冲区记录为准（${crossLibraryCorrectness.status}）。记录来自测试进程，不是操作系统级隔离证明。性能结果仅适用于本次测试条件；独立测试不是正式优化证据，也不代表获批或已交付。`
      : '仅适用于本次固定的两端版本、测试方案、目标机器及资源条件；独立测试不是正式优化证据，也不代表获批或已交付。') };
}
