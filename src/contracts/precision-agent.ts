import type { ControlIdentity } from './control-identity.js';
import type { ModelTokenUsage } from './model-usage.js';
import type { TestingAnalysis, TestingLibrarySignal, TestingPlanRef, TestingSummary } from './testing.js';

export type PrecisionInventoryEntryState = 'DISCOVERED' | 'PARSED' | 'NEEDS_REVIEW';
export type PrecisionMappingState = 'CANDIDATE' | 'CONFIRMED' | 'INCOMPATIBLE' | 'NEEDS_REVIEW';

export interface PrecisionApiEvidence {
  source: 'HEADER' | 'SYMBOL' | 'REPOSITORY_INSPECTION' | 'MODEL' | 'SYSTEM';
  path: string;
  line?: number;
  detail?: string;
}

export interface PrecisionApiEntry {
  entry_id: string;
  library_name: string;
  asset_id?: string;
  source_kind: 'PROJECT_SOURCE' | 'LIBRARY_ASSET';
  function_name: string;
  public_api: string | 'UNKNOWN';
  signature?: string;
  header?: string | null;
  binary_path?: string | null;
  platform?: string;
  state: PrecisionInventoryEntryState;
  evidence: PrecisionApiEvidence[];
}

export interface PrecisionInventory {
  schema_version: 1;
  inventory_id: string;
  project_id: string;
  created_at: string;
  source_commit: string | null;
  asset_ids: string[];
  /** Package identities verified when this inventory was scanned. */
  asset_digests?: Record<string, string>;
  /** Export scan applies only to the selected entry, not its dependency files. */
  asset_export_scans?: Array<{ asset_id: string; entry_path: string | null; status: 'AVAILABLE' | 'UNAVAILABLE' | 'TRUNCATED'; reason?: string }>;
  entries: PrecisionApiEntry[];
  unknowns: string[];
  digest: string;
}

export interface PrecisionSemanticContract {
  input_types: string[];
  output_types: string[];
  boundary_rules: string[];
  computation_mode: string[];
  status: 'DECLARED' | 'NEEDS_REVIEW' | 'UNKNOWN';
}

export interface PrecisionMappingMember {
  entry_id: string;
  library_name: string;
  function_name: string;
  asset_id?: string;
  platform?: string;
}

export interface PrecisionMapping {
  mapping_id: string;
  inventory_id: string;
  logical_api: string;
  label: string;
  normalized_key: string;
  state: PrecisionMappingState;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW' | 'UNKNOWN';
  members: PrecisionMappingMember[];
  semantic: PrecisionSemanticContract;
  evidence: PrecisionApiEvidence[];
  blockers: string[];
}

/** Identities selected in the precision UI; declarations are always resolved on the server. */
export interface PrecisionGenerationSelection {
  inventory_id: string;
  mapping_id: string;
  asset_ids: string[];
  baseline_asset_ids: string[];
  candidate_asset_id?: string;
}

export interface PrecisionBatchTask {
  task_id: string;
  asset_id: string;
  library_name: string;
  status: string;
  summary?: TestingSummary;
  analysis?: TestingAnalysis | null;
  failure?: string | null;
  repair?: { repair_id: string; phase: PrecisionRepair['phase']; message: string; task_ids: string[]; diagnostic_ids?: string[];
    diagnostics?: Array<{ experiment_id: string; hypothesis: string; output: string }> };
}

export interface PrecisionReport {
  schema_version: 1;
  batch_id: string;
  project_id: string;
  logical_api: string;
  mapping_id: string;
  created_at: string;
  updated_at: string;
  status: 'PREPARING' | 'RUNNING' | 'SUCCEEDED' | 'PARTIAL' | 'FAILED' | 'UNKNOWN';
  inventory_digest: string;
  plan: TestingPlanRef;
  tasks: PrecisionBatchTask[];
  facts: { completed: number; failed: number; unknown: number; total: number };
  limitations: string[];
  markdown: string;
}

export interface CreatePrecisionBatchInput {
  project_id: string;
  mapping_id: string;
  inventory_id?: string;
  plan: TestingPlanRef;
  machine_id: string;
  asset_ids?: string[];
  /** Optional uploaded package used as the candidate. When omitted, project source is the candidate. */
  candidate_asset_id?: string;
  /** Uploaded packages used as comparison baselines. */
  baseline_asset_ids?: string[];
  /** Build plan confirmed by the model for a source candidate. */
  build?: { command: string; cwd?: string; artifact?: string; timeout_ms?: number; commit?: string; preflight_task_id?: string };
  mode?: 'correctness' | 'performance' | 'both';
  control_identity?: ControlIdentity;
}

/** One user request spanning several interfaces and their individual test records. */
export interface PrecisionWorkItem {
  mapping_id: string;
  function_name: string;
  phase: 'PENDING' | 'PLAN' | 'CODE' | 'SUBMITTING' | 'RUNNING' | 'ANALYZING' | 'COMPLETED' | 'FAILED' | 'UNKNOWN';
  message: string;
  plan?: TestingPlanRef;
  plan_generation_id?: string;
  code_generation_id?: string;
  /** All interface draft attempts, including cancelled or replaced generations. */
  generation_history?: Array<{ stage: 'PLAN' | 'CODE'; generation_id: string }>;
  /** A failed attempt is retained when a user requests a new versioned plan. */
  attempt_history?: Array<{ recorded_at: string; reason: string; plan?: TestingPlanRef; plan_generation_id?: string; code_generation_id?: string;
    evaluator_digest?: string; package_digest?: string; task_ids: Record<string, string>; repair_ids: Record<string, string>;
    analysis: PrecisionWorkItem['analysis']; results: PrecisionWorkItem['results'] }>;
  replan_reason?: string;
  /** Cancelled draft to revisit after an explicit plan correction, without overwriting its receipt. */
  resume_plan_generation_id?: string;
  /** Frozen expanded case chosen when the new draft is ready. */
  preflight_case_id?: string;
  evaluator_digest?: string;
  package_digest?: string;
  task_ids: Record<string, string>;
  repair_ids: Record<string, string>;
  analysis: Record<string, 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'UNKNOWN'>;
  /** Identifies the in-flight analysis checkpoint for each comparison. */
  analysis_attempts?: Record<string, string>;
  analysis_retries?: string[];
  /** No task ran for this comparison. Link to the observed signal on the same pinned library and machine. */
  skipped_comparisons?: Record<string, { task_id: string; signal: TestingLibrarySignal }>;
  results: Record<string, { task_id: string; repair_status: string; execution_status: string; summary: TestingSummary;
    case_ids?: string[]; attempt_ids?: string[]; analysis?: TestingAnalysis | null }>;
}

export interface PrecisionWorkPlanDetails {
  comparison_method: string;
  pending_checks: string[];
}

export interface PrecisionWorkGroup {
  title: string;
  rationale: string;
  /** Also determines the order in which interfaces in this group are prepared. */
  mapping_ids: string[];
  focus?: Record<string, string>;
}

export interface PrecisionWorkPlanningUsage {
  request_count: number;
  usage: ModelTokenUsage | null;
  reported_tokens: { tokens: number; complete: boolean } | null;
}

/** Pinned example data is retained with the draft so later profile changes cannot rewrite it. */
export interface PrecisionOracleReferenceExample {
  name: string;
  symbol: string;
  roi: { width: number; height: number };
  src_step_bytes: number;
  dst_step_bytes: number;
  src_bytes: number[];
  expected_roi_rows: number[][];
}

/** Model-proposed judging basis; evidence is attributable and gaps stay explicit. */
export interface PrecisionOracleBaseline {
  mapping_id: string;
  /** Short display text from the model or a reviewed profile. Absent on historical drafts. */
  summary?: { operation: string; reference: string; pass: string };
  /** A pinned, reviewed reference profile when one matched the selected fixed inputs. */
  reference_profile?: {
    id: string;
    revision: string;
    /** Profile applicability, separate from the local numerical criterion's scope. */
    scope?: string;
    matches?: Array<{ source_symbol: string; comparison_symbol: string; comparison_asset_id: string }>;
    examples?: PrecisionOracleReferenceExample[];
  };
  /** DOCUMENTATION_CITED records a model citation, not independent proof that the document supports it. */
  criterion_provenance?: {
    source: 'LOCAL' | 'DOCUMENTATION_CITED' | 'LIBRARY_DOCUMENT';
    review: 'MODEL_PROPOSAL' | 'REVIEWED_PROFILE';
    scope?: string;
  };
  reference_rule: string;
  outputs: string[];
  pass_criteria: string[];
  evidence: Array<{ source: string; path: string; line?: number; detail: string }>;
  unresolved: string[];
}

/** One tiny hand-checkable case used to prove the reference program before formal testing. */
export interface PrecisionSampleCase {
  /** What this case is meant to catch, in plain words. */
  name: string;
  /** The wrong implementation this case must reject; a case that cannot discriminate proves nothing. */
  catches?: string;
  /** Display text for the reader; never used for the comparison itself. */
  inputs_text: string;
  /** Display text for the reader; never used for the comparison itself. */
  expected_text: string;
  /** Filled after the reference program runs. */
  actual_text?: string;
  /** Structured input handed to the reference program. */
  inputs: unknown;
  params: unknown;
  /** Structured expected value; the comparison uses this, not `expected_text`. */
  expected: unknown;
  /** Structured value the program returned; the comparison uses this, not `actual_text`. */
  actual?: unknown;
}

/** The independent implementation used to produce expected values for every formal case. */
export interface PrecisionReferenceProgram {
  language: 'python';
  /** Frozen entry point, for example `def reference(params, inputs) -> dict`. */
  entry: string;
  code: string;
  /** sha256 of entry and code; a changed rule needs a new draft rather than a silent edit. */
  digest: string;
}

/**
 * Verification state for one interface. `UNRESOLVED` and `BLOCKED` are terminal for this draft:
 * neither is retried automatically, and neither produces formal reference values.
 */
export interface PrecisionSampleVerification {
  mapping_id: string;
  state: 'PENDING' | 'GENERATING' | 'RUNNING' | 'PASSED' | 'UNRESOLVED' | 'BLOCKED';
  program?: PrecisionReferenceProgram;
  cases: PrecisionSampleCase[];
  /** Rounds already spent; the caller stops at the fixed limit instead of retrying forever. */
  attempts: number;
  /** Why the last round did not agree, retained for the reviewer. */
  last_error?: string;
  updated_at: string;
}

/** One formal case the plan will run at a fixed size. Inputs are generated at execution time. */
export interface PrecisionFormalCase {
  name: string;
  kind: 'COMMON' | 'BOUNDARY';
  width: number;
  height: number;
  /** How the input is built; the expected values come from the frozen reference program. */
  inputs_text: string;
  params_text: string;
}

/** What the user chose before the formal list is frozen. Validated on the server. */
export interface PrecisionFormalOptions {
  /** Square edge lengths in pixels; a size is repeated only once. */
  sizes: number[];
  /** Cases per size, split evenly between regular and boundary coverage. */
  per_size: number;
}

/**
 * The formal case set for one interface. It is derived from the small cases that already passed,
 * so no model request is needed and the frozen program stays the only source of expected values.
 */
export interface PrecisionFormalPlan {
  mapping_id: string;
  /** Digest of the reference program that must produce every expected value. */
  program_digest?: string;
  sizes: number[];
  cases: PrecisionFormalCase[];
  state: 'READY' | 'BLOCKED';
  /** Why this interface has no runnable case set. */
  note?: string;
  built_at: string;
}

/** The discriminator is omitted by legacy callers, which retain their existing workflow. */
export interface CreatePrecisionWorkInput {
  workflow?: 'ORACLE_BASELINE';
  project_id: string;
  inventory_id: string;
  mapping_ids: string[];
  asset_ids: string[];
  baseline_asset_ids: string[];
  candidate_asset_id?: string;
  fresh_plan?: boolean;
  test_goal?: string;
}

/** Earliest recorded comparison with verifiable outputs from both libraries. */
export interface PrecisionComparisonReceipt {
  task_id: string;
  case_id: string;
  recorded_at: string;
}

export interface PrecisionWork {
  schema_version: 1;
  /** The baseline-only entry has no automatic execution or legacy approval stage. */
  workflow?: 'ORACLE_BASELINE';
  work_id: string;
  request_id: string;
  input_digest: string;
  control_identity: ControlIdentity;
  project_id: string;
  /** Display name captured at creation, independent of later project renames. */
  project_name?: string;
  machine_id: string;
  branch: string;
  source_commit: string | null;
  configuration_digest: string;
  inventory_id: string;
  inventory_digest: string;
  /** Selected mappings, excluding confirmation-only annotations, fixed at creation. */
  mapping_digests?: Record<string, string>;
  asset_ids: string[];
  asset_digests: Record<string, string>;
  /** Creation-time display names and exact selected mapping snapshots. */
  asset_names?: Record<string, string>;
  oracle_mappings?: PrecisionMapping[];
  oracle_baselines?: PrecisionOracleBaseline[];
  /** Small-case verification of each interface's reference program, one row per interface. */
  sample_verifications?: PrecisionSampleVerification[];
  /** Formal case sets built from the verified programs; no formal case exists without one. */
  formal_plans?: PrecisionFormalPlan[];
  /** The generated correctness test per interface, pinned by digest for review before any run. */
  correctness_scripts?: Array<{ mapping_id: string; script: string; digest: string; reference_digest: string;
    generated_at: string }>;
  /** Persisted before a batch request; a lost response is unknown, never resubmitted blindly. */
  samples_request?: { request_id: string; started_at: string; lease_until: string; batch_index: number; batch_size: number;
    state: 'PENDING' | 'IN_FLIGHT' };
  /** Persisted before the only model request; lease expiry means unknown, never resubmission. */
  oracle_request?: { request_id: string; started_at: string; lease_until: string; unknown_reason?: 'LEASE_EXPIRED' };
  baseline_asset_ids: string[];
  candidate_asset_id?: string;
  /** A new work item may request a new versioned plan rather than reuse a prior draft. */
  fresh_plan?: true;
  /** User-specified test scope, passed to planning without granting authority over the libraries. */
  test_goal?: string;
  model: string;
  /** A new analysis of frozen results; the source work and its model settings remain unchanged. */
  analysis_continuation?: { source_work_id: string; reasoning_effort?: 'low' | 'high' | 'max' };
  phase: 'PLANNING' | 'PLAN_IN_FLIGHT' | 'AWAITING_APPROVAL' | 'RUNNING' | 'REPORTING' | 'REPORT_IN_FLIGHT' | 'COMPLETED' | 'PARTIAL' | 'FAILED' | 'UNKNOWN' | 'STOPPED';
  message: string;
  stop_requested?: boolean;
  /** Identifies the current pause request so an older cancelled step cannot stop a resumed run. */
  pause_request_id?: string;
  /** When present, only these interfaces may advance until the work pauses again. */
  active_mapping_ids?: string[];
  /** Durable request identities prevent a lost retry response from starting another attempt. */
  retry_requests?: Array<{ request_id: string; mapping_ids: string[] | null }>;
  /** Child operations this work explicitly asked to cancel. Retain their identities across resume. */
  paused_task_ids?: string[];
  paused_generation_ids?: string[];
  /** Legacy work keeps the exact input of its existing idempotent requests. */
  preflight_enabled?: true;
  /** A load probe is not a numerical accuracy result. IN_FLIGHT is never automatically re-submitted. */
  library_load_preflight?: { state: 'IN_FLIGHT' | 'PASSED' | 'FAILED' | 'UNKNOWN'; experiment_id: string; message: string;
    /** Control-side timestamps; confirmation can include queueing, recovery and downtime. */
    started_at?: string; confirmed_at?: string; submission_attempted?: boolean; runner_store_instance_id?: string;
    checked_assets?: string[]; failed_asset_id?: string; illegal_instruction?: true };
  stopped_from?: 'PLANNING' | 'AWAITING_APPROVAL' | 'RUNNING' | 'REPORTING';
  approved_at?: string;
  groups?: PrecisionWorkGroup[];
  plan_details?: PrecisionWorkPlanDetails;
  plan_digest?: string;
  planning_usage?: PrecisionWorkPlanningUsage;
  first_comparison?: PrecisionComparisonReceipt & { mapping_id: string };
  /** Original prose for plans saved before structured review was introduced. */
  plan_summary?: string;
  report?: { text: string; model: string; created_at: string };
  /** Feedback and idempotency for a report-only revision; tests remain unchanged. */
  report_revision?: { request_id: string; feedback: string };
  /** Read-time warning; the original report is retained unchanged. */
  report_warning?: string;
  report_history?: Array<{ text: string; model: string; created_at: string }>;
  build_preparation_id?: string;
  build_attempt?: number;
  build?: { command: string; cwd: string; artifact: string; timeout_ms: number; commit: string; task_id: string; sha256: string };
  items: PrecisionWorkItem[];
  events: Array<{ at: string; message: string }>;
  created_at: string;
  updated_at: string;
}

export interface PrecisionBuildPreparation {
  work_id?: string;
  preparation_id: string;
  request_id: string;
  input_digest: string;
  control_identity: ControlIdentity;
  project_id: string;
  machine_id: string;
  branch: string;
  source_commit: string;
  function_name: string;
  plan: TestingPlanRef;
  instructions: string;
  configuration_digest: string;
  phase: 'NEED_MODEL' | 'MODEL_IN_FLIGHT' | 'NEED_SUBMIT' | 'WAITING' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';
  message: string;
  model_operation_id?: string;
  /** Operation identities retained across retries; an operation can have no model request. */
  model_operation_history?: string[];
  /** Present for preparations created with complete operation tracking. */
  model_operation_history_complete?: true;
  attempts: Array<{ request_id: string; build: { command: string; cwd: string; artifact: string; timeout_ms: number }; task_id?: string; status: string; failure?: string; toolchain_fingerprint?: string; automatic_repair_reason?: string }>;
  artifact_sha256?: string;
  created_at: string;
  updated_at: string;
}

/** Persistent diagnosis and harness repair; numerical failures alone never prove a harness defect. */
export interface PrecisionRepair {
  work_id?: string;
  repair_id: string;
  project_id: string;
  control_identity: ControlIdentity;
  selection: PrecisionGenerationSelection;
  configuration_digest: string;
  phase: 'WAITING' | 'GENERATING' | 'SAVING' | 'SUBMITTING' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';
  message: string;
  task_ids: string[];
  generation_id?: string;
  generation_history?: Array<{ generation_id: string; task_id: string }>;
  diagnostic_ids?: string[];
  operation_id?: string;
  next_request_id?: string;
  next_input?: import('./testing.js').CreateTestingTask;
  retry_after_review?: boolean;
  pending_full_validation?: boolean;
  preflight_task_id?: string;
  first_comparison?: PrecisionComparisonReceipt;
  selection_history?: Array<{ selection: PrecisionGenerationSelection; replacement: PrecisionGenerationSelection; task_id: string; reason: string; verified_at: string }>;
  created_at: string;
  updated_at: string;
}
