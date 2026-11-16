import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { HypothesisOutcome, HypothesisProposal, OptimizationHypothesis, OptimizationReasoningHistory } from '../contracts/optimization-hypothesis.js';
import { candidateEvaluationFeedback } from '../workspace/candidate-evaluation-feedback.js';
import { assessHypothesisOutcome } from './hypothesis-outcome.js';
import type { FrozenEvidenceArtifactIdentity, OptimizationApprovalRecord } from '../contracts/optimization-approval.js';
import { verifyFrozenEvidenceArtifact } from '../workspace/frozen-evidence.js';
import { loadFormalEvaluatorBundle } from '../evaluator/formal-evaluator.js';
import type {
  Candidate,
  CommandExecution,
  DomainIdentity,
  Experiment,
  ExperimentType,
  FailureCategory,
  Measurement,
  OptimizationTask,
  OptimizationTaskStatus,
  RunnerTerminalFacts,
} from '../contracts/optimization-domain.js';
import type { DevelopmentFindings } from '../contracts/development-investigation.js';
import { OPTIMIZATION_DOMAIN_SCHEMA_VERSION } from '../contracts/optimization-domain.js';
import type { CandidateSourceScope } from '../contracts/library-package.js';
import { assertCandidateSourceScope } from '../library-package/candidate-scope.js';
import type { ExperimentStatusResponse } from '../contracts/runner-rpc.js';
import { ExperimentStateChangedError, type LocalExperimentFacts, type OptimizationStore } from '../storage/optimization-store.js';
import type { CandidateCheckpoint, CandidateWorkspaceState } from '../workspace/candidate-workspace.js';
import type {
  CommandRunResult,
  PerformanceGateResult,
  RevalidationCycleResult,
  ValidationCycleResult,
} from '../workspace/validation-runner.js';

export interface OptimizationRuntimeOptions {
  now?: () => Date;
  idFactory?: () => string;
}

export interface CreateOptimizationTaskInput {
  workflowId: string | null;
  libraryPackage?: OptimizationTask['library_package'];
  target: OptimizationTask['target'];
  sourceBaseline: DomainIdentity;
  performanceBaseline: DomainIdentity | null;
  evaluator: DomainIdentity | null;
  declaredContext: Record<string, unknown>;
}

export interface RecordCandidateInput {
  taskId: string;
  hypothesisId: string;
  workspace: CandidateWorkspaceState;
  checkpoint: CandidateCheckpoint;
  hypothesis: string | null;
  developmentFindings?: DevelopmentFindings | null;
  agentIdentity: Record<string, unknown>;
}

/** New tasks own their scope; historical tasks may add a continuation authorization. */
function taskCandidateScope(task: OptimizationTask): CandidateSourceScope | undefined {
  if (task.library_package) return task.target.scope.candidate_scope as CandidateSourceScope;
  const continuation = task.declared_context.source_scope_authorization as { candidate_scope?: CandidateSourceScope } | undefined;
  return (task.target.scope.candidate_scope as CandidateSourceScope | undefined) ?? continuation?.candidate_scope;
}

export interface StartExperimentInput {
  taskId: string;
  candidateId: string;
  type: ExperimentType;
  /** An application-owned, persisted creation intent may supply its stable ID. */
  experimentId?: string;
  evaluator?: DomainIdentity;
  baseline?: DomainIdentity;
  declaredContext?: Record<string, unknown>;
  /** RPC submission starts PENDING; the legacy in-process path starts RUNNING. */
  initialStatus?: 'PENDING' | 'RUNNING';
}

export interface CompleteValidationInput {
  experimentId: string;
  validation: ValidationCycleResult;
  performance: PerformanceGateResult | null;
  observedContext?: Record<string, unknown> | null;
  /** RPC facts were already synchronized from the Execution Plane. */
  factsAlreadyPersisted?: boolean;
}

export interface FailExperimentInput {
  experimentId: string;
  error: string;
  cancelled?: boolean;
  remoteStateUnknown?: boolean;
  /** Fail only this previously checked snapshot; concurrent changes must win. */
  expectedExperiment?: Experiment;
}

export interface ApproveOptimizationCandidateInput {
  taskId: string;
  candidateId: string;
  firstFormalExperimentId: string;
  revalidationExperimentId: string;
  evaluatorRoot: string;
  evidence: FrozenEvidenceArtifactIdentity;
  reviewer: string;
  authorization: OptimizationApprovalRecord['authorization'];
}

export type InspectCandidateApprovalInput = Pick<ApproveOptimizationCandidateInput,
  'taskId' | 'candidateId' | 'firstFormalExperimentId' | 'revalidationExperimentId' | 'evaluatorRoot'>;

/**
 * The durable fact-recording part of the existing Optimization Runtime.
 *
 * This class does not run an Agent or schedule a second workflow. The current
 * OptimizationWorkflowService/public-agent-workflow remain the orchestration
 * path and call this object at their durable lifecycle boundaries.
 */
export class OptimizationRuntime {
  private readonly now: () => Date;
  private readonly idFactory: () => string;

  constructor(private readonly store: OptimizationStore, options: OptimizationRuntimeOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? randomUUID;
  }

  createTask(input: CreateOptimizationTaskInput): OptimizationTask {
    const task = this.prepareTask(input);
    this.store.saveOptimizationTask(task);
    return task;
  }

  /** Prepare the same domain fact for atomic use-case persistence. */
  prepareTask(input: CreateOptimizationTaskInput): OptimizationTask {
    const timestamp = this.timestamp();
    const task: OptimizationTask = {
      schema_version: OPTIMIZATION_DOMAIN_SCHEMA_VERSION,
      task_id: this.id('opt-task'),
      workflow_id: input.workflowId,
      ...(input.libraryPackage ? { library_package: structuredClone(input.libraryPackage) } : {}),
      status: 'CREATED',
      target: input.target,
      source_baseline: input.sourceBaseline,
      performance_baseline: input.performanceBaseline,
      evaluator: input.evaluator,
      declared_context: input.declaredContext,
      created_at: timestamp,
      updated_at: timestamp,
    };
    return task;
  }

  getTask(taskId: string): OptimizationTask {
    const task = this.store.getOptimizationTask(taskId);
    if (!task) throw new Error(`optimization task '${taskId}' not found`);
    return task;
  }

  getCandidate(candidateId: string): Candidate {
    const candidate = this.store.getCandidate(candidateId);
    if (!candidate) throw new Error(`candidate '${candidateId}' not found`);
    return candidate;
  }

  approveCandidate(input: ApproveOptimizationCandidateInput): OptimizationApprovalRecord {
    if (!input.reviewer?.trim() || input.reviewer.length > 256 || input.authorization?.kind !== 'EXPLICIT_OWNER_DIRECTIVE' ||
        !input.authorization.reference?.trim() || input.authorization.reference.length > 4096) {
      throw new Error('Candidate approval requires a named reviewer and explicit Owner authorization');
    }
    const existing = this.store.getCandidateApproval(input.candidateId);
    if (existing) {
      if (existing.task_id !== input.taskId || existing.first_formal_experiment_id !== input.firstFormalExperimentId ||
          existing.revalidation_experiment_id !== input.revalidationExperimentId || existing.reviewer !== input.reviewer.trim() ||
          existing.authorization.reference !== input.authorization.reference ||
          JSON.stringify(existing.evidence_artifact_identity) !== JSON.stringify(input.evidence)) {
        throw new Error('Candidate approval cannot change after recording');
      }
      return existing;
    }
    const { task, candidate, first, repeated, firstMachine, machineDigest } = this.inspectCandidateApproval(input);
    if (!task.evaluator) throw new Error('未验证的源码候选不能批准，请先创建独立测试任务完成验证。');
    const evidence = verifyFrozenEvidenceArtifact(input.evidence);
    const baseline = evidence.baseline as DomainIdentity | undefined;
    const evaluator = evidence.evaluator as DomainIdentity | undefined;
    const decision = evidence.acceptance_decision as Record<string, unknown> | undefined;
    if (evidence.task_id !== task.task_id || evidence.workflow_id !== task.workflow_id || evidence.candidate_id !== candidate.candidate_id ||
        evidence.candidate_commit !== candidate.source.commit || evidence.hypothesis_id !== candidate.hypothesis_id ||
        evidence.first_formal_experiment_id !== first.experiment_id || evidence.revalidation_experiment_id !== repeated.experiment_id ||
        evidence.machine_identity_sha256 !== machineDigest || baseline?.id !== task.performance_baseline!.id || baseline.version !== task.performance_baseline!.version || baseline.digest !== task.performance_baseline!.digest ||
        evaluator?.id !== task.evaluator.id || evaluator.version !== task.evaluator.version || evaluator.digest !== task.evaluator.digest ||
        decision?.decision !== 'PASS' || !evidence.claim_scope || typeof evidence.claim_scope !== 'object' || Array.isArray(evidence.claim_scope)) {
      throw new Error('frozen Evidence does not bind the approved Candidate and experiments');
    }
    const record: OptimizationApprovalRecord = {
      schema_version: 1, approval_id: this.id('approval'), task_id: task.task_id, workflow_id: task.workflow_id,
      candidate_id: candidate.candidate_id, candidate_commit: candidate.source.commit, candidate_before: structuredClone(candidate),
      source_baseline_identity: structuredClone(task.source_baseline), baseline_identity: structuredClone(task.performance_baseline!),
      evaluator_identity: structuredClone(task.evaluator), evaluator_digest: task.evaluator.digest as string,
      machine_identity: structuredClone(firstMachine), first_formal_experiment_id: first.experiment_id,
      revalidation_experiment_id: repeated.experiment_id, evidence_artifact_identity: structuredClone(input.evidence),
      evidence_sha256: input.evidence.archive_sha256, approval_status: 'APPROVED', evidence_status_before: 'FROZEN', evidence_status: 'APPROVED',
      claim_scope: structuredClone(evidence.claim_scope as Record<string, unknown>), reviewer: input.reviewer.trim(), approved_at: this.timestamp(),
      authorization: structuredClone(input.authorization),
    };
    this.store.recordCandidateApproval(record);
    return record;
  }

  /** Validate the same domain facts before a user is asked to review Evidence. */
  inspectCandidateApproval(input: InspectCandidateApprovalInput) {
    const task = this.getTask(input.taskId);
    if (!task.evaluator) throw new Error('未验证的源码候选不能批准，请先创建独立测试任务完成验证。');
    const candidate = this.getCandidate(input.candidateId);
    if (candidate.task_id !== task.task_id || candidate.status === 'REJECTED' || candidate.status === 'APPROVED') throw new Error('Candidate is not eligible for approval');
    if (!task.performance_baseline || input.firstFormalExperimentId === input.revalidationExperimentId) throw new Error('approval requires an independent revalidation and frozen performance baseline');
    const evaluatorBundle = loadFormalEvaluatorBundle(input.evaluatorRoot, {
      requireQualified: true,
      expected: { evaluatorId: task.evaluator.id, version: task.evaluator.version as string, digest: task.evaluator.digest as string },
    });
    const first = this.getExperiment(input.firstFormalExperimentId);
    const repeated = this.getExperiment(input.revalidationExperimentId);
    const outcomes = this.store.listHypothesisOutcomes(task.task_id);
    for (const [experiment, type] of [[first, 'FORMAL_EVALUATION'], [repeated, 'REVALIDATION']] as const) {
      const outcome = outcomes.find(item => item.experiment_id === experiment.experiment_id);
      const resources = experiment.observed_context?.resource_policy as Record<string, unknown> | undefined;
      if (experiment.task_id !== task.task_id || experiment.candidate_id !== candidate.candidate_id || experiment.type !== type ||
          experiment.status !== 'SUCCEEDED' || experiment.validity !== 'VALID' || experiment.failure_category !== null ||
          experiment.evaluator.id !== task.evaluator.id || experiment.evaluator.version !== task.evaluator.version || experiment.evaluator.digest !== task.evaluator.digest ||
          experiment.baseline.id !== task.performance_baseline.id || experiment.baseline.version !== task.performance_baseline.version || experiment.baseline.digest !== task.performance_baseline.digest ||
          resources?.validity !== 'VALID' ||
          experiment.evaluation?.build !== 'PASSED' || experiment.evaluation.correctness !== 'PASSED' || experiment.evaluation.performance !== 'PASSED' ||
          outcome?.hypothesis_id !== candidate.hypothesis_id || outcome.candidate_id !== candidate.candidate_id || !outcome.feedback ||
          outcome.status !== 'ACCEPTED' || assessHypothesisOutcome(outcome.feedback).status !== 'ACCEPTED') {
        throw new Error('Candidate approval requires valid Formal and independent revalidation acceptance');
      }
    }
    const firstMachine = first.observed_context?.machine as Record<string, unknown> | undefined;
    const repeatedMachine = repeated.observed_context?.machine as Record<string, unknown> | undefined;
    const machineDigest = firstMachine?.machine_identity_sha256;
    if (typeof machineDigest !== 'string' || !/^[0-9a-f]{64}$/.test(machineDigest) || machineDigest !== repeatedMachine?.machine_identity_sha256) {
      throw new Error('approval experiments do not bind one machine identity');
    }
    return { task, candidate, first, repeated, firstMachine: firstMachine as Record<string, unknown>, machineDigest, evaluatorBundle };
  }

  getHypothesis(hypothesisId: string): OptimizationHypothesis {
    if (typeof hypothesisId !== 'string' || !hypothesisId.trim()) throw new Error('Candidate requires a hypothesis_id');
    const hypothesis = this.store.getHypothesis(hypothesisId);
    if (!hypothesis) throw new Error(`optimization hypothesis '${hypothesisId}' not found`);
    return hypothesis;
  }

  proposeHypothesis(input: { taskId: string; parentHypothesisId: string | null; proposal: HypothesisProposal; agentIdentity: Record<string, unknown> }): OptimizationHypothesis {
    const task = this.getTask(input.taskId);
    if (input.parentHypothesisId && this.getHypothesis(input.parentHypothesisId).task_id !== task.task_id) throw new Error('Hypothesis parent belongs to another task');
    const proposal = structuredClone(input.proposal);
    if (Object.keys(proposal).some(key => !['description', 'motivation', 'evidence', 'expected_effect', 'risk', 'affected_scope'].includes(key))) throw new Error('unknown Hypothesis proposal field');
    for (const field of ['description', 'motivation', 'expected_effect', 'risk'] as const) {
      if (typeof proposal[field] !== 'string' || !proposal[field].trim() || proposal[field].length > 8192) throw new Error(`Hypothesis ${field} must be bounded and non-empty`);
    }
    if (!Array.isArray(proposal.affected_scope) || proposal.affected_scope.length === 0 || proposal.affected_scope.length > 64 || proposal.affected_scope.some(scope => typeof scope !== 'string' || !scope.trim() || scope.length > 1024 || /^[\\/]|:|[*?]/.test(scope) || scope.replace(/\\/g, '/').split('/').some(part => !part || part === '.' || part === '..'))) throw new Error('Hypothesis affected_scope must contain relative source file paths');
    const taskScope = taskCandidateScope(task);
    if (task.target.scope.verification_mode === 'source_only' && !taskScope) throw new Error('历史源码任务尚未授权继续时的修改范围。');
    if (taskScope) assertCandidateSourceScope(taskScope, proposal.affected_scope);
    if (!Array.isArray(proposal.evidence) || proposal.evidence.length === 0 || proposal.evidence.length > 64) throw new Error('Hypothesis requires bounded investigation evidence');
    for (const evidence of proposal.evidence) {
      if (!evidence || !['SOURCE_INSPECTION', 'DEVELOPMENT_FEEDBACK', 'EXPERIMENT_FEEDBACK'].includes(evidence.kind) || typeof evidence.summary !== 'string' || !evidence.summary.trim() || evidence.summary.length > 8192) throw new Error('Hypothesis evidence is invalid');
      if (evidence.experiment_id && this.getExperiment(evidence.experiment_id).task_id !== task.task_id) throw new Error('Hypothesis evidence belongs to another task');
      if (evidence.command_execution_id && (!evidence.experiment_id || !this.store.listCommandExecutions(evidence.experiment_id).some(command => command.command_execution_id === evidence.command_execution_id))) throw new Error('Hypothesis evidence command is not part of the declared Experiment');
    }
    const timestamp = this.timestamp();
    const hypothesis: OptimizationHypothesis = { ...proposal, schema_version: 1, hypothesis_id: this.id('hypothesis'), task_id: task.task_id, parent_hypothesis_id: input.parentHypothesisId, status: 'PROPOSED', agent_identity: { ...input.agentIdentity }, abandonment: null, created_at: timestamp, updated_at: timestamp };
    this.store.createHypothesis(hypothesis);
    return hypothesis;
  }

  abandonHypothesis(taskId: string, hypothesisId: string, reason: string): void {
    if (this.getHypothesis(hypothesisId).task_id !== taskId) throw new Error('Hypothesis belongs to another task');
    if (!reason.trim() || reason.length > 4096) throw new Error('Hypothesis abandonment requires a bounded reason');
    this.store.abandonHypothesis(hypothesisId, reason, this.timestamp());
  }

  reasoningHistory(taskId: string): OptimizationReasoningHistory {
    this.getTask(taskId);
    const candidates = this.store.listCandidates(taskId);
    const experiments = this.store.listExperiments(taskId);
    const outcomes = this.store.listHypothesisOutcomes(taskId);
    return { task_id: taskId, hypotheses: this.store.listHypotheses(taskId).map(hypothesis => {
      const associated = candidates.filter(candidate => candidate.hypothesis_id === hypothesis.hypothesis_id);
      const ids = new Set(associated.map(candidate => candidate.candidate_id));
      return {
        hypothesis,
        candidates: associated.map(candidate => ({ candidate_id: candidate.candidate_id, parent_candidate_id: candidate.parent_candidate_id, hypothesis_id: candidate.hypothesis_id, hypothesis: candidate.hypothesis, source: candidate.source })),
        experiments: experiments.filter(experiment => ids.has(experiment.candidate_id)).map(experiment => ({ experiment_id: experiment.experiment_id, candidate_id: experiment.candidate_id, type: experiment.type, status: experiment.status, validity: experiment.validity, failure_category: experiment.failure_category, evaluation: experiment.evaluation })),
        outcomes: outcomes.filter(outcome => outcome.hypothesis_id === hypothesis.hypothesis_id),
      };
    }) };
  }

  getExperiment(experimentId: string): Experiment {
    const experiment = this.store.getExperiment(experimentId);
    if (!experiment) throw new Error(`experiment '${experimentId}' not found`);
    return experiment;
  }

  /** Keep the already-staged submission so recovery never rebuilds a live remote directory. */
  recordRemoteExecutionPlan(experimentId: string, plan: Record<string, unknown>, runnerStoreInstanceId?: string): void {
    const experiment = this.getExperiment(experimentId);
    const existing = experiment.declared_context.runner_execution_plan;
    if (experiment.status !== 'PENDING' || existing) throw new ExperimentStateChangedError(experimentId);
    this.store.saveExperimentIfCurrent(experiment, { ...experiment, declared_context: { ...experiment.declared_context, runner_execution_plan: structuredClone(plan),
      ...(runnerStoreInstanceId ? { runner_store_instance_id: runnerStoreInstanceId } : {}) } });
  }

  updateTask(taskId: string, patch: Partial<Pick<OptimizationTask,
    'status' | 'source_baseline' | 'performance_baseline' | 'evaluator' | 'declared_context'>>): OptimizationTask {
    const current = this.getTask(taskId);
    const next: OptimizationTask = { ...current, ...patch, updated_at: this.timestamp() };
    this.store.saveOptimizationTask(next);
    return next;
  }

  setTaskStatus(taskId: string, status: OptimizationTaskStatus): OptimizationTask {
    return this.updateTask(taskId, { status });
  }

  recordCandidate(input: RecordCandidateInput): Candidate {
    const candidate = this.prepareCandidate(input);
    this.store.createCandidate(candidate);
    return candidate;
  }

  /** Build a validated Candidate fact for a caller that must atomically link it to a workflow. */
  prepareCandidate(input: RecordCandidateInput): Candidate {
    const task = this.getTask(input.taskId);
    const hypothesis = this.getHypothesis(input.hypothesisId);
    if (hypothesis.task_id !== input.taskId || hypothesis.status === 'ABANDONED') throw new Error('Candidate requires an active Hypothesis from the same task');
    assertCandidateSourceScope({ include: hypothesis.affected_scope, exclude: [] }, input.checkpoint.files.map(item => item.path));
    const taskScope = taskCandidateScope(task);
    if (task.target.scope.verification_mode === 'source_only' && !taskScope) throw new Error('历史源码任务尚未授权继续时的修改范围。');
    if (taskScope) assertCandidateSourceScope(taskScope, input.checkpoint.files.map((item) => item.path));
    const existing = this.store.listCandidates(input.taskId);
    const parent = existing.at(-1) ?? null;
    const candidate: Candidate = {
      schema_version: OPTIMIZATION_DOMAIN_SCHEMA_VERSION,
      candidate_id: this.id('candidate'),
      task_id: input.taskId,
      hypothesis_id: hypothesis.hypothesis_id,
      parent_candidate_id: parent?.candidate_id ?? null,
      sequence: (parent?.sequence ?? 0) + 1,
      status: 'FROZEN',
      source: {
        repository: input.workspace.repository,
        commit: input.checkpoint.commit,
        tree: input.checkpoint.tree,
        archive_sha256: input.checkpoint.source_archive_sha256,
        changed_files: input.checkpoint.files.map((item) => ({ ...item })),
      },
      hypothesis: hypothesis.description,
      development_findings: input.developmentFindings ? structuredClone(input.developmentFindings) : null,
      agent_identity: { ...input.agentIdentity },
      created_at: this.timestamp(),
    };
    return candidate;
  }

  startExperiment(input: StartExperimentInput): Experiment {
    const experiment = this.prepareExperiment(input);
    this.store.createExperiment(experiment);
    return experiment;
  }

  /** Prepare the same validated fact for a caller that must persist it with another record. */
  prepareExperiment(input: StartExperimentInput): Experiment {
    if (input.experimentId !== undefined && !/^experiment:[A-Za-z0-9_-]{1,128}$/.test(input.experimentId)) throw new Error('invalid experiment creation identity');
    const task = this.getTask(input.taskId);
    const evaluator = input.evaluator ?? task.evaluator;
    if (!task.evaluator || !evaluator) throw new Error('当前任务未绑定测试方案，请创建独立测试任务验证此源码候选。');
    const candidate = this.store.getCandidate(input.candidateId);
    if (!candidate || candidate.task_id !== input.taskId) {
      throw new Error(`candidate '${input.candidateId}' does not belong to task '${input.taskId}'`);
    }
    const timestamp = this.timestamp();
    const status = input.initialStatus ?? 'RUNNING';
    const experiment: Experiment = {
      schema_version: OPTIMIZATION_DOMAIN_SCHEMA_VERSION,
      experiment_id: input.experimentId ?? this.id('experiment'),
      task_id: input.taskId,
      candidate_id: input.candidateId,
      type: input.type,
      status,
      validity: 'UNKNOWN',
      failure_category: null,
      evaluator,
      baseline: input.baseline ?? task.performance_baseline ?? task.source_baseline,
      declared_context: input.declaredContext ?? task.declared_context,
      observed_context: null,
      evaluation: null,
      started_at: status === 'RUNNING' ? timestamp : null,
      ended_at: null,
      created_at: timestamp,
      updated_at: timestamp,
    };
    return experiment;
  }

  completeValidationExperiment(input: CompleteValidationInput): Experiment {
    const experiment = input.factsAlreadyPersisted
      ? this.getExperiment(input.experimentId)
      : this.requireRunningExperiment(input.experimentId);
    if (input.factsAlreadyPersisted && !isConfirmedTerminal(experiment.status)) throw new Error('原实验终态尚未确认，不能保存评价。');
    const localFacts = input.factsAlreadyPersisted ? undefined : this.prepareValidationFacts(experiment, input.validation, input.performance, '', 0);
    const commands = localFacts?.commands ?? this.store.listCommandExecutions(experiment.experiment_id);
    const cancelled = commands.some((item) => item.cancelled);
    const timedOut = commands.some((item) => item.timed_out);
    const evaluation = validationEvaluation(input.validation, input.performance);
    const invalidPerformance = input.performance?.statistics?.verdict === 'INVALID';
    const formalIncomplete = input.validation.build.ok
      && input.validation.correctness !== null
      && !input.validation.formal_correctness_complete;
    const failureCategory = validationFailure(input.validation, input.performance, { cancelled, timedOut, formalIncomplete });
    const timestamp = this.timestamp();
    const executionStatus = input.factsAlreadyPersisted
      ? experiment.status
      : cancelled ? 'CANCELLED' : timedOut ? 'FAILED' : 'SUCCEEDED';
    const completed: Experiment = {
      ...experiment,
      status: executionStatus,
      // Previously recorded evaluations retain their original validity on replay.
      validity: experiment.evaluation && invalidPerformance ? experiment.validity
        : executionStatus === 'UNKNOWN' ? 'UNKNOWN'
        : executionStatus === 'FAILED' || executionStatus === 'CANCELLED' || timedOut || formalIncomplete || invalidPerformance
          ? 'INVALID'
          : 'VALID',
      failure_category: experiment.failure_category ?? failureCategory,
      observed_context: input.observedContext ?? experiment.observed_context,
      evaluation,
      ended_at: input.factsAlreadyPersisted ? experiment.ended_at : experiment.ended_at ?? timestamp,
      updated_at: timestamp,
    };
    return this.store.commitExperimentResult(experiment, completed, this.prepareHypothesisOutcome(completed, input.validation, input.performance), localFacts);
  }

  completeRevalidationExperiment(input: {
    experimentId: string;
    revalidation: RevalidationCycleResult;
    observedContext?: Record<string, unknown> | null;
    factsAlreadyPersisted?: boolean;
  }): Experiment {
    const experiment = input.factsAlreadyPersisted
      ? this.getExperiment(input.experimentId)
      : this.requireRunningExperiment(input.experimentId);
    if (input.factsAlreadyPersisted && !isConfirmedTerminal(experiment.status)) throw new Error('原实验终态尚未确认，不能保存评价。');
    const localFacts: LocalExperimentFacts | undefined = input.factsAlreadyPersisted ? undefined : { commands: [], measurements: [] };
    if (localFacts) {
      for (const [prefix, validation] of [['formal', input.revalidation.formal], ['independent', input.revalidation.independent]] as const) {
        if (!validation) continue;
        const facts = this.prepareValidationFacts(experiment, validation, null, prefix, localFacts.commands.length);
        localFacts.commands.push(...facts.commands);
        localFacts.measurements.push(...facts.measurements);
      }
    }
    const commands = localFacts?.commands ?? this.store.listCommandExecutions(experiment.experiment_id);
    const cancelled = commands.some((item) => item.cancelled);
    const timedOut = commands.some((item) => item.timed_out);
    const cycles = [input.revalidation.formal, input.revalidation.independent].filter((item): item is ValidationCycleResult => item !== null);
    const cycleFeedback = cycles.map(validation => candidateEvaluationFeedback({ validation }));
    const completeCorrectness = cycles.length > 0 && cycleFeedback.every(item => item.correctness_coverage.complete);
    const allBuilds = cycles.length > 0 && cycles.every((item) => item.build.ok);
    const allCorrectness = cycles.length > 0 && cycles.every((item, index) => item.correctness?.ok === true
      && cycleFeedback[index].correctness_status !== 'FAILED' && cycleFeedback[index].correctness_status !== 'INVALID');
    const invalidCorrectness = cycleFeedback.some(item => item.correctness_status === 'INVALID');
    const performanceGate = input.revalidation.performance_gate;
    const savedGate = experiment.evaluation?.details?.performance_gate as PerformanceGateResult | null | undefined;
    // Preserve the former v3 revalidation result only when replaying a saved
    // invalid gate; new evaluations must not turn invalid data into a regression.
    const historicalInvalidV3 = performanceGate?.gate_version === 3 && performanceGate.statistics?.verdict === 'INVALID' &&
      savedGate?.gate_version === 3 && savedGate.statistics?.verdict === 'INVALID' && experiment.evaluation?.performance === 'FAILED';
    const invalidPerformance = cycleFeedback.some(item => item.performance_summary.status === 'INVALID') ||
      (performanceGate?.statistics?.verdict === 'INVALID' && !historicalInvalidV3);
    const allPerformance = performanceGate?.passed ?? cycles.every((item) => item.performance === null || item.performance.ok);
    const performanceFailure = performanceGate?.gate_version === 4 &&
      performanceGate.statistics?.comparison !== 'REGRESSED' && !performanceGate.workloads.some(row => row.regression)
      ? 'PERFORMANCE_TARGET_NOT_MET' : 'PERFORMANCE_REGRESSION';
    const timestamp = this.timestamp();
    const executionStatus = input.factsAlreadyPersisted
      ? experiment.status
      : cancelled ? 'CANCELLED' : timedOut ? 'FAILED' : 'SUCCEEDED';
    const completed: Experiment = {
      ...experiment,
      status: executionStatus,
      validity: experiment.evaluation && performanceGate?.statistics?.verdict === 'INVALID' ? experiment.validity
        : executionStatus === 'UNKNOWN' ? 'UNKNOWN'
          : executionStatus === 'FAILED' || executionStatus === 'CANCELLED' || timedOut || !completeCorrectness || invalidPerformance ? 'INVALID' : 'VALID',
      failure_category: experiment.failure_category ?? (cancelled
        ? 'CANCELLED'
        : timedOut
          ? 'INFRASTRUCTURE_FAILURE'
          : !allBuilds
            ? 'BUILD_FAILURE'
            : !allCorrectness
              ? 'CORRECTNESS_FAILURE'
            : !completeCorrectness
              ? 'INVALID_EXPERIMENT'
              : !allPerformance && performanceGate?.statistics?.verdict !== 'INCONCLUSIVE' && !invalidPerformance
                ? performanceFailure
              : null),
      observed_context: input.observedContext ?? experiment.observed_context,
      evaluation: {
        build: allBuilds ? 'PASSED' : 'FAILED',
        correctness: invalidCorrectness ? 'INVALID' : !allCorrectness ? 'FAILED' : completeCorrectness ? 'PASSED' : 'INCOMPLETE',
        performance: cycles.some((item) => item.performance !== null) || input.revalidation.performance_gate
          ? invalidPerformance ? 'INVALID' : allPerformance ? 'PASSED' : input.revalidation.performance_gate?.statistics?.verdict === 'INCONCLUSIVE' ? 'INCONCLUSIVE' : 'FAILED'
          : 'NOT_EXECUTED',
        ...(cycleFeedback.length ? { correctness_coverage: {
          planned: cycleFeedback.reduce((sum, item) => sum + item.correctness_coverage.planned, 0),
          executed: cycleFeedback.reduce((sum, item) => sum + item.correctness_coverage.executed, 0),
          passed: cycleFeedback.reduce((sum, item) => sum + item.correctness_coverage.passed, 0),
          failed: cycleFeedback.reduce((sum, item) => sum + item.correctness_coverage.failed, 0),
          complete: cycleFeedback.every(item => item.correctness_coverage.complete),
        } } : {}),
        details: {
          formal_passed: input.revalidation.formal?.passed ?? null,
          independent_passed: input.revalidation.independent?.passed ?? null,
          legacy_revalidation_passed: input.revalidation.passed,
          performance_gate: input.revalidation.performance_gate ?? null,
        },
      },
      ended_at: input.factsAlreadyPersisted ? experiment.ended_at : experiment.ended_at ?? timestamp,
      updated_at: timestamp,
    };
    const validation = input.revalidation.formal?.passed === false ? input.revalidation.formal : input.revalidation.independent?.passed === false ? input.revalidation.independent : input.revalidation.formal;
    return this.store.commitExperimentResult(experiment, completed, this.prepareHypothesisOutcome(completed, validation ?? undefined, input.revalidation.performance_gate ?? null), localFacts);
  }

  /** Mirror runner-owned lifecycle facts without inventing a Control result. */
  synchronizeRemoteExperiment(status: ExperimentStatusResponse): Experiment {
    const experiment = this.getExperiment(status.experiment_id);
    if (experiment.task_id !== status.task_id || experiment.candidate_id !== status.candidate_id || experiment.type !== status.type) {
      throw new Error(`remote experiment identity mismatch for '${status.experiment_id}'`);
    }
    if (isConfirmedTerminal(experiment.status)) {
      if (!isConfirmedTerminal(status.status)) return experiment;
      if (experiment.status !== status.status) throw new Error(`conflicting terminal state for experiment '${status.experiment_id}'`);
      if (experiment.runner_terminal_facts) {
        const previous = experiment.runner_terminal_facts;
        const incoming = terminalRunnerFacts(status);
        const { observed_context: previousContext, ...previousFacts } = previous;
        const { observed_context: incomingContext, ...incomingFacts } = incoming;
        const context = mergeTerminalContext(previousContext, incomingContext);
        if (!isDeepStrictEqual(previousFacts, incomingFacts) || context === 'conflict') {
          throw new Error(`conflicting Runner terminal facts for experiment '${status.experiment_id}'`);
        }
        if (context === 'released') {
          const updated = { ...experiment, runner_terminal_facts: incoming,
            observed_context: withReleasedQueue(experiment.observed_context, incomingContext!), updated_at: this.timestamp() };
          this.store.saveExperimentIfCurrent(experiment, updated);
          return updated;
        }
      } else {
        // Old records mix Runner and Control validity/failure fields. Compare only
        // known execution facts, preserving unknowns and all existing results.
        for (const key of ['started_at', 'ended_at'] as const) {
          if (experiment[key] !== null && status[key] !== null && !isDeepStrictEqual(experiment[key], status[key])) {
            throw new Error(`conflicting historical Runner ${key} for experiment '${status.experiment_id}'`);
          }
        }
        if (experiment.observed_context !== null && status.observed_context !== null) {
          const context = mergeTerminalContext(experiment.observed_context, status.observed_context);
          if (context === 'conflict') throw new Error(`conflicting historical Runner observed_context for experiment '${status.experiment_id}'`);
          if (context === 'released') {
            const updated = { ...experiment, observed_context: withReleasedQueue(experiment.observed_context, status.observed_context), updated_at: this.timestamp() };
            this.store.saveExperimentIfCurrent(experiment, updated);
            return updated;
          }
        }
      }
      return experiment;
    }
    const diagnostic = experiment.last_control_diagnostic;
    const synchronized: Experiment = {
      ...experiment,
      status: status.status,
      validity: status.validity,
      failure_category: status.failure_category,
      observed_context: status.observed_context,
      started_at: status.started_at,
      ended_at: status.ended_at,
      updated_at: status.updated_at,
      ...(isConfirmedTerminal(status.status) ? { runner_terminal_facts: terminalRunnerFacts(status) } : {}),
      ...(diagnostic?.code === 'REMOTE_STATE_UNKNOWN' && !diagnostic.resolved_at && isConfirmedTerminal(status.status)
        ? { last_control_diagnostic: { ...diagnostic, resolved_at: status.updated_at } } : {}),
    };
    this.store.saveExperimentIfCurrent(experiment, synchronized);
    return synchronized;
  }

  /** Idempotently copy stable-ID Execution Plane facts into the product store. */
  synchronizeRemoteFacts(input: {
    experimentId: string;
    commandExecutions: readonly CommandExecution[];
    measurements: readonly Measurement[];
  }): { commandsAdded: number; measurementsAdded: number } {
    this.getExperiment(input.experimentId);
    const commands = new Map(this.store.listCommandExecutions(input.experimentId).map((item) => [item.command_execution_id, item]));
    let commandsAdded = 0;
    for (const execution of input.commandExecutions) {
      if (execution.experiment_id !== input.experimentId) throw new Error(`remote command '${execution.command_execution_id}' belongs to another experiment`);
      const existing = commands.get(execution.command_execution_id);
      if (existing) {
        if (!sameFact(existing, execution)) throw new Error(`remote command '${execution.command_execution_id}' changed after synchronization`);
        continue;
      }
      this.store.appendCommandExecution(structuredClone(execution));
      commands.set(execution.command_execution_id, execution);
      commandsAdded += 1;
    }

    const measurements = new Map(this.store.listMeasurements(input.experimentId).map((item) => [item.measurement_id, item]));
    let measurementsAdded = 0;
    for (const measurement of input.measurements) {
      if (measurement.experiment_id !== input.experimentId) throw new Error(`remote measurement '${measurement.measurement_id}' belongs to another experiment`);
      const existing = measurements.get(measurement.measurement_id);
      if (existing) {
        if (!sameFact(existing, measurement)) throw new Error(`remote measurement '${measurement.measurement_id}' changed after synchronization`);
        continue;
      }
      this.store.appendMeasurement(structuredClone(measurement));
      measurements.set(measurement.measurement_id, measurement);
      measurementsAdded += 1;
    }
    return { commandsAdded, measurementsAdded };
  }

  markRemoteStateUnknown(experimentId: string, _error: string): Experiment {
    const experiment = this.getExperiment(experimentId);
    if (isConfirmedTerminal(experiment.status)) return experiment;
    const timestamp = this.timestamp();
    const unknown: Experiment = {
      ...experiment,
      status: 'UNKNOWN',
      validity: 'UNKNOWN',
      failure_category: 'UNKNOWN',
      last_control_diagnostic: { code: 'REMOTE_STATE_UNKNOWN', message: 'Runner 状态尚未确认，请核对原实验。' },
      ended_at: null,
      updated_at: timestamp,
    };
    this.store.saveExperimentIfCurrent(experiment, unknown);
    return unknown;
  }

  failExperiment(input: FailExperimentInput): Experiment {
    const status = input.remoteStateUnknown ? 'UNKNOWN' : input.cancelled ? 'CANCELLED' : 'FAILED';
    const experiment = input.expectedExperiment ?? this.getExperiment(input.experimentId);
    if (experiment.experiment_id !== input.experimentId) throw new Error('experiment identity does not match expected snapshot');
    const diagnosticCode = status === 'UNKNOWN' ? 'REMOTE_STATE_UNKNOWN' : status === 'CANCELLED' ? 'CANCELLED' : 'EXECUTION_FAILED';
    if (experiment.status === status && experiment.last_control_diagnostic?.code === diagnosticCode &&
        experiment.validity === (status === 'UNKNOWN' ? 'UNKNOWN' : 'INVALID') &&
        experiment.failure_category === (status === 'UNKNOWN' ? 'UNKNOWN' : status === 'CANCELLED' ? 'CANCELLED' : 'INFRASTRUCTURE_FAILURE')) {
      return experiment;
    }
    if (experiment.status !== 'RUNNING' && experiment.status !== 'PENDING') throw new Error(`experiment '${input.experimentId}' is already terminal (${experiment.status})`);
    const timestamp = this.timestamp();
    const failed: Experiment = {
      ...experiment,
      status,
      validity: input.remoteStateUnknown ? 'UNKNOWN' : 'INVALID',
      failure_category: input.remoteStateUnknown ? 'UNKNOWN' : input.cancelled ? 'CANCELLED' : 'INFRASTRUCTURE_FAILURE',
      last_control_diagnostic: status === 'UNKNOWN'
        ? { code: 'REMOTE_STATE_UNKNOWN', message: 'Runner 状态尚未确认，请核对原实验。' }
        : status === 'CANCELLED'
          ? { code: 'CANCELLED', message: '实验执行已取消，请查看已有命令记录。' }
          : { code: 'EXECUTION_FAILED', message: '实验执行失败，请查看关联任务诊断和已有命令记录。' },
      ended_at: input.remoteStateUnknown ? null : timestamp,
      updated_at: timestamp,
    };
    return this.store.commitExperimentResult(experiment, failed, this.prepareHypothesisOutcome(failed));
  }

  private prepareHypothesisOutcome(experiment: Experiment, validation?: ValidationCycleResult, performance: PerformanceGateResult | null = null): HypothesisOutcome | null {
    if (!isConfirmedTerminal(experiment.status) || experiment.type === 'DEVELOPMENT_FEEDBACK') return null;
    const candidate = this.getCandidate(experiment.candidate_id);
    if (!candidate.hypothesis_id) return null;
    const feedback = validation ? candidateEvaluationFeedback({
      validation: { ...validation, runner_status: {
        ...experiment,
        current_step: null,
        cancel_requested: false,
        failure: validation.runner_status?.failure ?? null,
      } },
      candidateId: candidate.candidate_id,
      experimentId: experiment.experiment_id,
      performance,
    }) : null;
    // Keep previously persisted feedback reproducible when replaying a legacy
    // invalid gate that was recorded with VALID experiment validity.
    if (feedback && performance?.statistics?.verdict === 'INVALID' && experiment.validity === 'VALID') {
      feedback.experiment_validity = experiment.validity;
      feedback.performance_summary.classification = 'FORMAL';
    }
    const assessment = feedback ? assessHypothesisOutcome(feedback) : { status: 'INCONCLUSIVE' as const, reason: `no complete evaluation feedback: ${experiment.failure_category ?? experiment.status}` };
    return { schema_version: 1, outcome_id: `hypothesis-outcome:${experiment.experiment_id}`, hypothesis_id: candidate.hypothesis_id, task_id: experiment.task_id, candidate_id: candidate.candidate_id, experiment_id: experiment.experiment_id, ...assessment, failure_category: experiment.failure_category, feedback, recorded_at: this.timestamp() };
  }

  private prepareValidationFacts(
    experiment: Experiment,
    validation: ValidationCycleResult,
    performance: PerformanceGateResult | null,
    namePrefix: string,
    startSequence: number,
  ): LocalExperimentFacts {
    const experimentId = experiment.experiment_id;
    const facts: LocalExperimentFacts = { commands: [], measurements: [] };
    const evaluatorTrace = experiment.type === 'DEVELOPMENT_FEEDBACK' ? null : structuredClone(experiment.evaluator);
    const commandFacts: Array<{ step: CommandExecution['step']; result: CommandRunResult }> = [
      { step: namePrefix ? 'REVALIDATION' : 'BUILD', result: validation.build },
    ];
    const caseCommands = validation.correctness_cases.flatMap((item) => item.command ? [item.command] : []);
    if (caseCommands.length > 0) {
      commandFacts.push(...caseCommands.map((result) => ({ step: namePrefix ? 'REVALIDATION' as const : 'CORRECTNESS' as const, result })));
    } else if (validation.correctness) {
      commandFacts.push({ step: namePrefix ? 'REVALIDATION' : 'CORRECTNESS', result: validation.correctness });
    }
    if (validation.performance) commandFacts.push({ step: namePrefix ? 'REVALIDATION' : 'PERFORMANCE', result: validation.performance });

    let sequence = startSequence;
    for (const item of commandFacts) {
      facts.commands.push({
        schema_version: OPTIMIZATION_DOMAIN_SCHEMA_VERSION,
        command_execution_id: this.id('command-execution'),
        experiment_id: experimentId,
        evaluator: evaluatorTrace,
        step: item.step,
        sequence,
        command: item.result.command,
        args: [...item.result.args],
        cwd: item.result.cwd,
        start_time: item.result.start_time,
        end_time: item.result.end_time,
        duration_ms: item.result.duration_ms,
        exit_code: item.result.exit_code,
        stdout: item.result.stdout,
        ...(item.result.stdout_truncated !== undefined ? { stdout_truncated: item.result.stdout_truncated } : {}),
        stderr: item.result.stderr,
        timeout_ms: item.result.timeout_ms,
        timed_out: item.result.timed_out,
        cancelled: item.result.cancelled,
      });
      sequence += 1;
    }

    for (const result of validation.correctness_cases) {
      facts.measurements.push(this.prepareMeasurement(experiment, {
        experimentId,
        kind: 'CORRECTNESS_CASE',
        subjectId: prefixed(namePrefix, result.case_id),
        role: 'EVALUATOR',
        sampleIndex: null,
        value: result.status === 'PASSED',
        unit: null,
        validity: result.status === 'INVALID' || result.status === 'NOT_EXECUTED' ? 'INVALID' : 'VALID',
        domainPayload: { status: result.status, parameters: result.parameters, error: result.error },
      }));
    }
    for (const workload of performance?.workloads ?? []) {
      workload.baseline_samples.forEach((value, index) => facts.measurements.push(this.prepareMeasurement(experiment, {
        experimentId,
        kind: 'PERFORMANCE_SAMPLE',
        subjectId: prefixed(namePrefix, workload.case_id),
        role: 'BASELINE',
        sampleIndex: index,
        value,
        unit: null,
        validity: 'VALID',
        domainPayload: { critical: workload.critical },
      })));
      workload.candidate_samples.forEach((value, index) => facts.measurements.push(this.prepareMeasurement(experiment, {
        experimentId,
        kind: 'PERFORMANCE_SAMPLE',
        subjectId: prefixed(namePrefix, workload.case_id),
        role: 'CANDIDATE',
        sampleIndex: index,
        value,
        unit: null,
        validity: 'VALID',
        domainPayload: { critical: workload.critical },
      })));
      for (const [metric, value] of [
        ['baseline_median', workload.baseline_median],
        ['candidate_median', workload.candidate_median],
        ['speedup', workload.speedup],
      ] as const) {
        facts.measurements.push(this.prepareMeasurement(experiment, {
          experimentId,
          kind: 'OBSERVATION',
          subjectId: prefixed(namePrefix, workload.case_id),
          role: metric === 'baseline_median' ? 'BASELINE' : metric === 'candidate_median' ? 'CANDIDATE' : 'EVALUATOR',
          sampleIndex: null,
          value,
          unit: metric === 'speedup' ? 'ratio' : null,
          validity: 'VALID',
          domainPayload: { metric, critical: workload.critical, regression: workload.regression },
        }));
      }
    }
    return facts;
  }

  private prepareMeasurement(experiment: Experiment, input: {
    experimentId: string;
    kind: Measurement['kind'];
    subjectId: string;
    role: Measurement['role'];
    sampleIndex: number | null;
    value: Measurement['value'];
    unit: string | null;
    validity: Measurement['validity'];
    domainPayload: Record<string, unknown>;
  }): Measurement {
    const measurement: Measurement = {
      schema_version: OPTIMIZATION_DOMAIN_SCHEMA_VERSION,
      measurement_id: this.id('measurement'),
      experiment_id: input.experimentId,
      evaluator: experiment.type === 'DEVELOPMENT_FEEDBACK' ? null : structuredClone(experiment.evaluator),
      kind: input.kind,
      role: input.role,
      subject_id: input.subjectId,
      sample_index: input.sampleIndex,
      value: input.value,
      unit: input.unit,
      validity: input.validity,
      domain_payload: input.domainPayload,
      recorded_at: this.timestamp(),
    };
    return measurement;
  }

  private requireRunningExperiment(experimentId: string): Experiment {
    const experiment = this.store.getExperiment(experimentId);
    if (!experiment) throw new Error(`experiment '${experimentId}' not found`);
    if (experiment.status !== 'RUNNING' && experiment.status !== 'PENDING') {
      throw new Error(`experiment '${experimentId}' is already terminal (${experiment.status})`);
    }
    return experiment;
  }

  private timestamp(): string {
    return this.now().toISOString();
  }

  private id(prefix: string): string {
    return `${prefix}:${this.idFactory()}`;
  }
}

function prefixed(prefix: string, name: string): string {
  return prefix ? `${prefix}.${name}` : name;
}

function isConfirmedTerminal(status: Experiment['status']): status is RunnerTerminalFacts['status'] {
  return status === 'SUCCEEDED' || status === 'FAILED' || status === 'CANCELLED';
}

function terminalRunnerFacts(status: ExperimentStatusResponse): RunnerTerminalFacts {
  if (!isConfirmedTerminal(status.status)) throw new Error('Runner terminal facts require a confirmed terminal status');
  return { status: status.status, validity: status.validity, failure_category: status.failure_category,
    failure: structuredClone(status.failure), observed_context: structuredClone(status.observed_context),
    started_at: status.started_at, ended_at: status.ended_at };
}

/** The Runner records terminal state just before its FIFO lease is released. */
function mergeTerminalContext(previous: Record<string, unknown> | null, incoming: Record<string, unknown> | null): 'same' | 'released' | 'conflict' {
  if (isDeepStrictEqual(previous, incoming)) return 'same';
  if (!previous || !incoming) return 'conflict';
  const { runner_queue: oldQueue, ...oldContext } = previous;
  const { runner_queue: newQueue, ...newContext } = incoming;
  if (!isDeepStrictEqual(oldContext, newContext) || !oldQueue || !newQueue ||
      typeof oldQueue !== 'object' || typeof newQueue !== 'object' || Array.isArray(oldQueue) || Array.isArray(newQueue)) return 'conflict';
  const { released_at: oldRelease, ...oldRest } = oldQueue as Record<string, unknown>;
  const { released_at: newRelease, ...newRest } = newQueue as Record<string, unknown>;
  if (!isDeepStrictEqual(oldRest, newRest)) return 'conflict';
  if (oldRelease === null && typeof newRelease === 'string' && Number.isFinite(Date.parse(newRelease))) return 'released';
  if (typeof oldRelease === 'string' && newRelease === null) return 'same'; // A stale poll cannot revoke a recorded release.
  return 'conflict';
}

function withReleasedQueue(previous: Record<string, unknown> | null, incoming: Record<string, unknown>): Record<string, unknown> {
  return { ...previous, runner_queue: structuredClone(incoming.runner_queue) };
}

function sameFact(left: CommandExecution | Measurement, right: CommandExecution | Measurement): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function validationEvaluation(validation: ValidationCycleResult, performance: PerformanceGateResult | null): Experiment['evaluation'] {
  const feedback = candidateEvaluationFeedback({ validation, performance });
  const correctness = feedback.correctness_status;
  const performanceStatus = validation.performance === null
    ? 'NOT_EXECUTED'
    : feedback.performance_summary.status === 'INVALID'
      ? 'INVALID'
      : feedback.performance_summary.status === 'INCONCLUSIVE' ? 'INCONCLUSIVE'
      : !validation.performance.ok || performance?.passed !== true
        ? 'FAILED'
        : 'PASSED';
  return {
    build: validation.build.ok ? 'PASSED' : 'FAILED',
    correctness,
    performance: performanceStatus,
    correctness_coverage: feedback.correctness_coverage,
    ...(performance ? {
      performance_workloads: performance.workloads.map((item) => ({
        workload_id: item.case_id,
        baseline_samples: [...item.baseline_samples],
        candidate_samples: [...item.candidate_samples],
        baseline_median: item.baseline_median,
        candidate_median: item.candidate_median,
        speedup: item.speedup,
        critical: item.critical,
        regression: item.regression,
        ...(item.ci_lower === undefined ? {} : { ci_lower: item.ci_lower, ci_upper: item.ci_upper, conclusion: item.conclusion }),
      })),
    } : {}),
    details: {
      validation_passed: validation.passed,
      performance_gate_passed: performance?.passed ?? null,
      performance_reason: performance?.reason ?? null,
      performance_gate: performance ? {
        gate_version: performance.gate_version ?? 1,
        passed: performance.passed, weighted_geomean: performance.weighted_geomean,
        overall_ci_lower: performance.overall_ci_lower, key_case_ci_lower: performance.key_case_ci_lower,
        ...(performance.statistics ? { statistics: performance.statistics } : {}),
        statistics_note: performance.statistics ? 'Fixed-sample paired block bootstrap; versioned method, workload-adjusted intervals and raw sample digest retained'
          : 'Historical point-estimate gate; no confidence interval computed',
      } : null,
    },
  };
}

function validationFailure(
  validation: ValidationCycleResult,
  performance: PerformanceGateResult | null,
  state: { cancelled: boolean; timedOut: boolean; formalIncomplete: boolean },
): FailureCategory | null {
  if (state.cancelled) return 'CANCELLED';
  if (state.timedOut) return 'INFRASTRUCTURE_FAILURE';
  if (!validation.build.ok) return 'BUILD_FAILURE';
  if (!validation.correctness?.ok || validation.correctness_coverage.failed > 0) return 'CORRECTNESS_FAILURE';
  if (state.formalIncomplete) return 'INVALID_EXPERIMENT';
  if (validation.performance && !validation.performance.ok) return 'EVALUATOR_FAILURE';
  if (performance && !performance.passed) {
    if (performance.statistics?.verdict === 'INCONCLUSIVE' || performance.statistics?.verdict === 'INVALID') return null;
    return performance.statistics?.comparison === 'REGRESSED' || performance.workloads.some((item) => item.regression)
      ? 'PERFORMANCE_REGRESSION' : 'PERFORMANCE_TARGET_NOT_MET';
  }
  return null;
}
