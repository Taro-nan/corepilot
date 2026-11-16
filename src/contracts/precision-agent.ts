import type { ControlIdentity } from './control-identity.js';
import type { TestingAnalysis, TestingPlanRef, TestingSummary } from './testing.js';

export type PrecisionInventoryEntryState = 'DISCOVERED' | 'PARSED' | 'NEEDS_REVIEW';
export type PrecisionMappingState = 'CANDIDATE' | 'CONFIRMED' | 'INCOMPATIBLE' | 'NEEDS_REVIEW';

export interface PrecisionApiEvidence {
  source: 'HEADER' | 'SYMBOL' | 'REPOSITORY_INSPECTION' | 'MODEL';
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

export interface PrecisionBatchTask {
  task_id: string;
  asset_id: string;
  library_name: string;
  status: string;
  summary?: TestingSummary;
  analysis?: TestingAnalysis | null;
  failure?: string | null;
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
  mode?: 'correctness' | 'performance' | 'both';
  control_identity?: ControlIdentity;
}
