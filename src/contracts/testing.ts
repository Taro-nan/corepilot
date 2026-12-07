import type { CommandExecution, Measurement } from './optimization-domain.js';
import type { ExperimentStatusResponse, RunnerExecutionOutput, RunnerMachineInfo } from './runner-rpc.js';
import type { ValidationTestPlan } from './validation-assets.js';
import type { ValidationCommand } from './validation-testpack.js';
import type { FormalCaseDefinition, FormalWorkloadDefinition } from './formal-evaluator.js';
import type { ConfidenceInterval } from './performance-statistics.js';
import type { ControlIdentity } from './control-identity.js';

export type TestingMode = 'correctness' | 'performance' | 'both' | 'build';
export type TestingSubject =
  | { kind: 'source'; project_id: string; branch: string; commit?: string;
      build?: { command: string; cwd?: string; timeout_ms?: number }; artifact?: string; reuse_build_task_id?: string }
  | { kind: 'binary'; asset_id: string };
export interface TestingPlanRef { package_id: string; package_version: string; target_id: string }
export interface CreateTestingTask {
  name?: string;
  /** Project whose saved model configuration should analyze this test. */
  analysis_project_id?: string | null;
  machine_id: string;
  plan: TestingPlanRef;
  candidate: TestingSubject;
  baseline?: TestingSubject;
  mode: TestingMode;
  /** Per-command limit for independent correctness execution; recorded with the task. */
  correctness_timeout_ms?: number;
  /** Optional development-only subset; never represents the complete suite. */
  case_ids?: string[];
  expected_evaluator_digest?: string;
  expected_package_digest?: string;
  /** Explicit per-library API selection; the frozen evaluator remains unchanged. */
  api_selection?: { candidate: string; baseline: string };
}
export interface TestingAssetFile { path: string; sha256: string; bytes: number }
export interface TestingAsset {
  schema_version: 1;
  asset_id: string;
  name: string;
  category?: string;
  archived?: boolean;
  version: string;
  state: 'UPLOADING' | 'READY';
  files: TestingAssetFile[];
  entries: string[];
  entry_path: string | null;
  /** Ordered package-relative library paths; absent for legacy assets or an empty configuration. */
  preload_paths?: string[];
  sha256: string | null;
  created_at: string;
  finalized_at: string | null;
}
export interface TestingPlanPreview {
  ref: TestingPlanRef;
  function_name: string;
  package_digest: string;
  evaluator: { id: string; version: string; digest: string; qualification: string };
  build: { command: string; cwd: string; artifact: string };
  code: { setup: boolean; correctness: boolean; performance: boolean; issues: string[] };
  /** Absent only in older persisted previews. */
  correctness?: { definition: string; reference: { implementation: string; accumulation: string };
    tolerance: { rule: string; absolute: number; relative: number } };
  test_plan: ValidationTestPlan;
  cases: FormalCaseDefinition[];
  workloads: FormalWorkloadDefinition[];
  note: string;
}
export interface TestingPreparedSubject {
  kind: 'source' | 'binary';
  name: string;
  version: string;
  artifact_path: string;
  artifact_sha256: string | null;
  library_paths: string[];
  /** Ordered absolute library paths on the selected Runner, not package-relative asset paths. */
  preload_paths?: string[];
  dependencies: Array<{ path: string; sha256: string }>;
  source?: { project_id: string; branch: string; commit: string; tree: string; source_sha256?: string;
    archive_sha256?: string; workspace: string; build_root: string; build: ValidationCommand };
  asset_id?: string;
}
export type TestingExecutionStatus = 'PREPARING' | 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNKNOWN';
export interface TestingTaskRecord {
  schema_version: 1;
  task_id: string;
  name: string;
  request_id: string | null;
  request_digest: string;
  /** Present for requests created with a fixed Control identity; absent on older records. */
  request_control_identity?: ControlIdentity;
  input: CreateTestingTask;
  plan: TestingPlanPreview;
  machine: { machine_id: string; name: string; revision: number; connection_key: string;
    runner_id: string | null; hardware: RunnerMachineInfo | null; runner_store_instance_id?: string };
  subjects: { candidate: TestingPreparedSubject | null; baseline: TestingPreparedSubject | null };
  workspace: { run_root: string; logs_root: string; assets_root: string; runtime_root: string };
  /** An opted-in input preflight may be unavailable on an older Runner. */
  input_preflight?: 'PLANNED' | 'UNAVAILABLE_RUNNER';
  execution: { status: TestingExecutionStatus; phase: string; message: string | null; cancel_requested: boolean;
    submission_attempted: boolean; failure: { code: string; stage: string; message: string } | null };
  created_at: string;
  updated_at: string;
  formal_evidence: false;
  /** Absent on historical single-sided correctness executions. */
  correctness_execution?: 'DUAL_V1';
}
/** A closed request fences only creation; it never cancels an existing task. */
export type TestingRequestStatus = { state: 'NOT_FOUND' | 'CLOSED' } | { state: 'CREATED'; task_id: string };
export interface TestingComparison {
  workload_id: string;
  parameters: Record<string, string | number | boolean>;
  threads: number;
  critical: boolean;
  baseline_samples: number[];
  candidate_samples: number[];
  baseline_median: number | null;
  candidate_median: number | null;
  speedup: number | null;
  interval: ConfidenceInterval | null;
  conclusion: 'IMPROVED' | 'REGRESSED' | 'INCONCLUSIVE' | 'NOT_MEASURED' | 'INVALID' | 'UNVERIFIED';
}
/** Termination of the test process for a pinned library. The faulting instruction's origin is unknown. */
export interface TestingLibrarySignal {
  role: 'CANDIDATE' | 'BASELINE';
  signal: 'SIGILL';
  confidence: 'CONFIRMED' | 'SUSPECTED';
  evidence: 'SIGNAL' | 'SHELL_DIAGNOSTIC' | 'SHELL_EXIT_132';
  case_id: string;
  command_execution_id: string;
  machine_id: string;
  library_name: string;
  asset_id?: string;
  artifact_sha256: string | null;
  api: string;
}

/** Exact IEEE representable-step distance; both zero encodings share one position. */
export type PrecisionUlp =
  | { status: 'AVAILABLE'; max_distance: string; compared_elements: number;
      buffers: Array<{ name: string; dtype: 'f32' | 'f64'; max_distance: string; compared_elements: number }> }
  | { status: 'UNAVAILABLE'; reason: string };

/** An explicitly recorded strided region, expressed in bytes within a captured buffer. */
export interface PrecisionOutputRegion {
  offset_bytes: number; row_bytes: number; row_stride_bytes: number; rows: number;
}
export interface PrecisionComparisonEvidence {
  extent: { buffers: Array<{ name: string; dtype: string; size_bytes: number; compared_elements: number | null;
    region?: PrecisionOutputRegion }> };
  finite_float_pairs: number;
  nonfinite_float_pairs: number;
  special_values: { candidate: PrecisionSpecialValues; baseline: PrecisionSpecialValues };
  return_comparison: { kind: 'status' | 'value' | 'unknown'; status: 'MATCH' | 'DIFFERENT' | 'UNVERIFIED';
    reason: string; candidate?: string; baseline?: string; candidate_meaning?: string; baseline_meaning?: string } | null;
}
export interface PrecisionSpecialValues {
  nan: number; positive_infinity: number; negative_infinity: number; positive_zero: number; negative_zero: number;
}

export interface TestingSummary {
  /** Planning/capability fact, not an assertion that preflight ran or passed. */
  input_preflight?: TestingTaskRecord['input_preflight'];
  library_signals?: TestingLibrarySignal[];
  /** The old Runner failure identifies the termination but cannot identify the library. */
  unattributed_sigill?: TestingLibrarySignal['confidence'];
  correctness: { status: 'SIGILL' | 'SUSPECTED_SIGILL' | 'NOT_REQUESTED' | 'NOT_MEASURED' | 'PASSED' | 'FAILED' | 'INCOMPLETE' | 'INVALID' | 'UNVERIFIED';
    planned: number; passed: number; failed: number; missing: string[]; invalid: string[] };
  baseline_correctness?: TestingSummary['correctness'];
  /** Separate from each side's own reference comparison. */
  cross_library_correctness?: { status: 'NOT_REQUESTED' | 'NOT_MEASURED' | 'UNVERIFIED' | 'MATCH' | 'DIFFERENT'; reason: string;
    cases?: Array<{ case_id: string; status: 'MATCH' | 'DIFFERENT' | 'UNVERIFIED'; reason: string; identical_input?: boolean;
      bitwise_equal?: boolean; max_abs_error?: number | null; max_rel_error?: number | null; mismatched_elements?: number; decimal_places?: number | null; ulp?: PrecisionUlp;
      evidence?: PrecisionComparisonEvidence }> };
  performance: { status: 'NOT_REQUESTED' | 'NOT_MEASURED' | 'IMPROVED' | 'REGRESSED' | 'INCONCLUSIVE' | 'INCOMPLETE' | 'INVALID' | 'UNVERIFIED';
    planned: number; measured: number; speedup: number | null; interval: ConfidenceInterval | null; issues: string[] };
  comparisons: TestingComparison[];
  /** Raw historical measurements remain available when a newer identity check is absent. */
  provenance_issues?: string[];
  conclusion_scope: string;
}
export interface TestingTaskDetails {
  task: TestingTaskRecord;
  status: ExperimentStatusResponse | null;
  summary: TestingSummary;
  commands: CommandExecution[];
  measurements: Measurement[];
  output: RunnerExecutionOutput | null;
  analysis?: TestingAnalysis | null;
  /** A retained historical analysis no longer matches the current verified facts. */
  analysis_stale_reason?: string;
  formal_evidence: false;
  /** The saved facts are readable, but this Control cannot reconcile Runner. */
  observation?: { status: 'LOCAL_ONLY'; code: 'CONTROL_LEASE_LOST' | 'CONTROL_LEASE_UNKNOWN'; message: string };
}

export function testingFailureSignal(failure: TestingTaskRecord['execution']['failure']): TestingLibrarySignal['confidence'] | undefined {
  if (failure?.stage !== 'CORRECTNESS') return;
  if (failure.code === 'ILLEGAL_INSTRUCTION') return 'CONFIRMED';
  if (failure.code === 'SUSPECTED_ILLEGAL_INSTRUCTION') return 'SUSPECTED';
  if (failure.code === 'COMMAND_FAILED' && /^command exited with 132(?:\r?\n|$)/.test(failure.message)) {
    // Old failure messages can include stdout. Corroboration requires the command's own stderr.
    return 'SUSPECTED';
  }
}

export function hasTestingIllegalInstruction(details: Pick<TestingTaskDetails, 'task' | 'summary'>): boolean {
  return !!(details.summary?.library_signals?.length || details.summary?.unattributed_sigill || testingFailureSignal(details.task.execution.failure));
}

export interface TestingAnalysis {
  interpretation: string;
  possible_causes: string;
  next_checks: string;
  model: string;
  created_at: string;
  facts_digest?: string;
}
