import { modelReasoningEffort } from '../model/model-reasoning.js';
import { budgetedFetch } from '../model/model-budget.js';
import fs from 'node:fs';
import { applyRepairEdits, failedTestLocation, numberedTestExcerpt, replaceDraftLines, verifyNumericalRepairEvidence } from './precision-repair-evidence.js';
import { modelErrorMessage } from '../model/model-error-message.js';
import { fixedDraftSourceExcerpts, precisionSourceReferences } from './precision-source-references.js';
import { readGitSourceLines } from '../workspace/git-source-lines.js';
import type { DiagnosticProbeRequest } from './precision-diagnostic-probe.js';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Type } from 'typebox';
import type { ProjectRecord } from '../contracts/project.js';
import type { PrecisionGenerationSelection } from '../contracts/precision-agent.js';
import type { TestingPlanRef } from '../contracts/testing.js';
import { precisionGenerationEvidence } from './precision-generation-evidence.js';
import type { ValidationAssetDraft, ValidationAssetEdit, ValidationGenerationScope, ValidationSourceFile, CorrectnessPlanProposal, ValidationGenerationOutcome, ValidationGenerationRecord } from '../contracts/validation-assets.js';
import type { FormalEvaluatorManifest } from '../contracts/formal-evaluator.js';
import type { BinaryBundleBaselineDefinition, LibraryPackageManifest } from '../contracts/library-package.js';
import { validateBinaryBundleBaselineDefinition } from '../library-package/loader.js';
import { evaluatorContentSha256, loadFormalEvaluatorBundle } from '../evaluator/formal-evaluator.js';
import { LibraryPackageLoader } from '../library-package/loader.js';
import { createPiModels, createPiToolSubmissionStream, COREPILOT_PI_PROVIDER_ID } from '../model/pi-provider.js';
import { FORMAL_EVALUATOR_DIGEST_ALGORITHM } from '../contracts/formal-evaluator.js';
import { MEASUREMENT_PREFIX } from '../evaluator/measurement-protocol.js';
import { parseValidationInputs } from '../evaluator/validation-inputs.js';
import { createModelTransport, withModelAbortSignal, withModelInactivityTimeout } from '../model/model-transport.js';
import { resolveOptimizationApiKey, resolveOptimizationProxy, type OptimizationConfig } from '../config/optimization-config.js';
import { isRegisteredRunner } from '../config/runner-config.js';
import { RepositoryInspector } from '../onboarding/repository-inspector.js';
import { parseValidationTestPlan, readValidationTestPlan, TEST_PLAN_FILE } from '../evaluator/validation-test-plan.js';
import { expandValidationInputs, validationInputRows } from '../evaluator/execution-matrix.js';
import type { ExecutionMachineService } from './execution-machine-service.js';
import { validationGenerationContext, validationGenerationPrompt, validationCorrectnessGenerationPrompt, validationFunctionEvidence, validationBaselineHeaders, validationSourceCommit, focusedTypeDeclarations } from './validation-generation.js';
import { assessSavedValidationDraft } from './validation-generation-reuse.js';
import { snapshotValidationAssets, archiveValidationAssets, validationAssetFiles } from './validation-asset-files.js';
import { runPiAgentRuntime, type AgentTool } from '../agent/pi-agent-runtime.js';
import { FixedDraftExploration } from '../agent/fixed-draft-exploration.js';
import { ValidationGenerationRuns, ValidationGenerationNeedsInput, ValidationGenerationExternalStateUnknown, type ValidationGenerationControl } from './validation-generation-runs.js';
import { validationGenerationBlockers } from './validation-generation.js';
import { observeGenerationModel } from '../model/generation-observer.js';
import { generatedTestEntrypoint, VALIDATION_PYTHON_HARNESS } from './validation-python-harness.js';
import { checkGeneratedPython } from './validation-code-check.js';
import { correctnessCaseEditsSchema, correctnessPlanPrompt, correctnessPlanToolSchema, editCorrectnessPlanCases, generatedCorrectnessSchema, type CorrectnessCaseAddition, type CorrectnessCaseEdit } from './correctness-plan-proposal.js';
import { Check, Errors } from 'typebox/value';
import { generatedCorrectnessConditions } from './generated-correctness-conditions.js';
import { generatedPerformanceConditions, generatedPerformanceSchema } from './generated-performance-conditions.js';
import { parseValidationQuality, readValidationQuality, QUALITY_PLAN_FILE } from '../evaluator/validation-quality.js';
import { TestingStore } from '../storage/testing-store.js';
import { TestingAssetService } from './testing-assets.js';

function validCorrectnessProposal(value: unknown): boolean { return Check(correctnessPlanToolSchema, value); }

interface PrecisionRepairRole { role: 'CANDIDATE' | 'BASELINE'; name: string; kind: 'source' | 'binary'; version: string; artifact_sha256: string | null; api: string }
interface RelatedPrecisionTest { mapping_id: string; function_name: string; plan: TestingPlanRef; evaluator_digest: string; comparison: string; task_ids: string[] }
interface PrecisionGenerationContext {
  relatedTests?: RelatedPrecisionTest[]; repairRecords?: AgentTool; historyReader?: AgentTool; beforeStart?: () => void;
  failedInputs?: Array<{ case_id: string; parameters: Record<string, unknown> }>;
  failureMessage?: string;
}
const execFileAsync = promisify(execFile);
export function hasCorrectnessRepair(before: ValidationSourceFile[], after: ValidationSourceFile[]): boolean {
  const old = new Map(before.map(file => [file.path, file.content]));
  return after.some(file => file.path !== 'support/corepilot_test.py' && !file.path.startsWith('support/known_bad/') &&
    file.path !== 'support/test-performance.py' && file.path !== 'support/perf_timer.c' && old.get(file.path) !== file.content);
}
const CORRECTNESS_ARGS = 'case_id,artifact_path,threads,runtime_root';
const PERFORMANCE_ARGS = 'phase,role,workload_id,artifact_path,iteration_index,threads,runtime_root';
const TEST_PACKAGE_README = `# CorePilot test package

This is a versioned evaluator draft, not automatic qualification or optimization evidence.
test-plan.json contains user-owned CPU/NUMA, sampling, seed, inner iterations, timing scope and API mappings.
correctness/cases.json and benchmark/workloads.json contain the exact inputs and thread counts.
correctness/input-generation.json, when present, contains deterministic data recipes keyed by logical input ID.
benchmark/input-generation.json contains equivalent performance input recipes for both library roles.
manifest.json contains the oracle/tolerance and resource/sampling contract. support/ contains test sources.

CorePilot CLI and browser submit this same package to Runner RPC; use project trial --compare to compare both libraries.
Runner applies taskset, NUMA CPU/memory binding and thread environment. It executes build-evaluator.sh before tests.
COREPILOT_TEST_ASSETS_ROOT points to this immutable directory; the runtime_root argument is the writable build/output directory.
COREPILOT_TEST_SEED, COREPILOT_INNER_ITERATIONS and COREPILOT_TIMING_SCOPE carry the exact saved settings.

Script positional arguments:
- scripts/build-evaluator.sh: runtime_root
- scripts/run-correctness.sh: case_id artifact_path threads runtime_root
- scripts/run-performance.sh: phase role workload_id artifact_path iteration_index threads runtime_root

phase is warmup or sample, role is BASELINE or CANDIDATE. Both roles use the same seed, inputs and measurement method.
Report positive seconds per call, dividing the timed inner loop by inner_iterations. Input preparation/conversion
is excluded for kernel timing and included for end-to-end timing. Warmup must not emit retained samples.
Measurements use one COREPILOT_MEASUREMENT JSON line per case/sample with exact inventory parameters,
artifact_identity (sha256, input_path, resolved_symbol_path) and evaluator_binary_identity/benchmark_identity.
CPU/thread/NUMA enforcement and actual command logs remain independently recorded by Runner.
`;

function json<T>(filename: string): T { return JSON.parse(fs.readFileSync(filename, 'utf8')) as T; }
function encoded(value: unknown): string { return JSON.stringify(value, null, 2) + '\n'; }
function sha(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function content(value: unknown, label: string, max = 96_000): string {
  if (typeof value !== 'string' || value.length > max) throw new Error(`${label} must be text under ${max} characters`);
  return value;
}
function script(value: unknown, label: string, args: string): string {
  const body = content(value, label).trim();
  if (!body) throw new Error(`${label} is required`);
  return `#!/bin/sh\n: COREPILOT_ARGUMENT_CONTRACT: ${args}\n${body.replace(/^#![^\n]*\n?/, '').replace(/^:\s*[A-Z][A-Z0-9_]*_ARGUMENT_CONTRACT:[^\n]*\n?/m, '')}\n`;
}
function relativeArtifact(value: unknown): string {
  const artifact = content(value, 'candidate_artifact', 500).trim().replaceAll('\\', '/');
  if (!artifact || artifact.startsWith('/') || /^[A-Za-z]:/.test(artifact) || artifact.split('/').includes('..') || artifact.includes('\0')) {
    throw new Error('candidate_artifact must be a path relative to the source root');
  }
  return artifact;
}
function parsedEdit(value: unknown, previous?: Pick<ValidationAssetDraft, 'cases' | 'workloads'>): ValidationAssetEdit {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('validation asset edit must be an object');
  const item = value as Record<string, unknown>;
  if (!['ai', 'uploaded', 'edited'].includes(String(item.source))) throw new Error('source must be ai, uploaded or edited');
  if (typeof item.expected_digest !== 'string' || !/^[a-f0-9]{64}$/.test(item.expected_digest)) throw new Error('expected_digest is required');
  const absolute = item.tolerance_absolute;
  const relative = item.tolerance_relative;
  if (typeof absolute !== 'number' || !Number.isFinite(absolute) || absolute < 0 ||
      typeof relative !== 'number' || !Number.isFinite(relative) || relative < 0) throw new Error('tolerances must be non-negative numbers');
  const cases = parseValidationInputs(item.cases, 'cases', previous?.cases);
  return {
    source: item.source as ValidationAssetEdit['source'], expected_digest: item.expected_digest,
    correctness_script: script(item.correctness_script, 'correctness_script', CORRECTNESS_ARGS),
    performance_script: script(item.performance_script, 'performance_script', PERFORMANCE_ARGS),
    cases, workloads: parseValidationInputs(item.workloads, 'workloads', previous?.workloads),
    oracle_description: content(item.oracle_description, 'oracle_description', 10_000).trim() || 'UNKNOWN_REVIEW_REQUIRED',
    benchmark_description: content(item.benchmark_description, 'benchmark_description', 10_000).trim() || 'UNKNOWN_REVIEW_REQUIRED',
    tolerance_rule: content(item.tolerance_rule, 'tolerance_rule', 2_000).trim() || 'UNKNOWN_REVIEW_REQUIRED',
    tolerance_absolute: absolute, tolerance_relative: relative,
    candidate_artifact: relativeArtifact(item.candidate_artifact),
    ...(item.test_plan === undefined ? {} : { test_plan: parseValidationTestPlan(item.test_plan) }),
    ...(item.setup_script === undefined ? {} : { setup_script: script(item.setup_script, 'setup_script', 'runtime_root') }),
    ...(item.supporting_files === undefined ? {} : { supporting_files: parseSupportingFiles(item.supporting_files) }),
    ...(item.generation_notes === undefined ? {} : { generation_notes: content(item.generation_notes, 'generation_notes', 6000) }),
    ...(item.quality === undefined ? {} : { quality: parseValidationQuality(item.quality, cases.map(row => row.case_id)) }),
  };
}

function isCompactedDraftPlaceholder(value: string): boolean {
  return /\[Earlier call payload omitted:\s*\d+ bytes, SHA-256 [a-f0-9]{64}\]/i.test(value);
}

function parseSupportingFiles(value: unknown): ValidationSourceFile[] {
  if (!Array.isArray(value) || value.length > 32) throw new Error('测试支持文件最多 32 份');
  const paths = new Set<string>();
  let bytes = 0;
  return value.map(file => {
    if (!file || typeof file.path !== 'string' || !/^support\/[A-Za-z0-9_./+-]+$/.test(file.path) ||
        file.path.split('/').some((part: string) => !part || part === '.' || part === '..') || paths.has(file.path)) {
      throw new Error('测试支持文件需要唯一的 support/ 相对路径');
    }
    const body = content(file.content, file.path, 200_000);
    if (isCompactedDraftPlaceholder(body)) throw new Error(`文件 ${file.path} 包含对话压缩占位符，不是测试代码。请读取原草稿或重新生成该文件；原文件未覆盖。`);
    bytes += Buffer.byteLength(body);
    if (bytes > 500_000) throw new Error('测试支持文件总计不能超过 500 KB');
    paths.add(file.path);
    return { path: file.path, content: body };
  });
}

export class ValidationAssetsService {
  private readonly catalog: string;
  readonly generations: ValidationGenerationRuns;
  constructor(private readonly dataDir: string, private readonly machines?: ExecutionMachineService) {
    this.catalog = path.join(dataDir, 'catalog'); this.generations = new ValidationGenerationRuns(dataDir);
  }

  private target(project: ProjectRecord, packageId: string, version: string, targetId: string) {
    if (packageId !== `project-${project.project_id.slice(0, 8)}`) throw new Error('this project can only edit its own generated package');
    const resolved = new LibraryPackageLoader({ catalogRoot: this.catalog }).resolveSelection({ package_id: packageId, package_version: version, target_id: targetId });
    const expectedRoot = path.resolve(this.catalog, 'packages', packageId, version);
    if (resolved.loaded.root !== expectedRoot) throw new Error('package is not a project-owned draft');
    return resolved;
  }

  get(project: ProjectRecord, packageId: string, version: string, targetId: string): ValidationAssetDraft {
    const resolved = this.target(project, packageId, version, targetId);
    const root = resolved.bundle.root;
    const history = path.join(resolved.loaded.root, 'onboarding', `validation-${targetId}.json`);
    const source = fs.existsSync(history) ? json<{ source: ValidationAssetDraft['source'] }>(history).source : 'placeholder';
    const generationFile = path.join(root, 'correctness/input-generation.json');
    const inputGeneration = fs.existsSync(generationFile) ? json<{ inputs: Record<string, string> }>(generationFile).inputs : {};
    const performanceGenerationFile = path.join(root, 'benchmark/input-generation.json');
    const performanceGeneration = fs.existsSync(performanceGenerationFile) ? json<{ inputs: Record<string, string> }>(performanceGenerationFile).inputs : {};
    const quality = readValidationQuality(root, resolved.bundle.correctness.cases);
    const baselineSource = resolved.target.domain_payload.baseline_source as { kind?: string; detail?: string } | undefined;
    const draft: ValidationAssetDraft = {
      package_id: packageId, package_version: version, target_id: targetId, function_name: resolved.functionDefinition.api,
      evaluator_id: resolved.bundle.manifest.evaluator_id, evaluator_digest: resolved.bundle.content_digest,
      qualification: resolved.bundle.qualification.status, source,
      comparison_baseline: { library: resolved.target.artifacts.baseline.library, version: resolved.target.artifacts.baseline.version,
        sha256: resolved.target.artifacts.baseline.sha256, source_kind: baselineSource?.kind ?? 'unknown',
        ...(baselineSource?.detail ? { source_detail: baselineSource.detail } : {}) },
      correctness_script: fs.readFileSync(path.join(root, 'scripts', 'run-correctness.sh'), 'utf8'),
      performance_script: fs.readFileSync(path.join(root, 'scripts', 'run-performance.sh'), 'utf8'),
      cases: validationInputRows(resolved.bundle.correctness.cases).map(item => ({ ...item,
        ...(Object.hasOwn(inputGeneration, item.case_id) ? { input_generation: inputGeneration[item.case_id] } : {}) })),
      workloads: validationInputRows(resolved.bundle.workloads.workloads).map(item => ({ ...item,
        ...(Object.hasOwn(performanceGeneration, item.workload_id) ? { input_generation: performanceGeneration[item.workload_id] } : {}) })),
      oracle_description: fs.readFileSync(path.join(root, 'correctness', 'oracle-proposal.txt'), 'utf8'),
      benchmark_description: fs.readFileSync(path.join(root, 'benchmark', 'benchmark-proposal.txt'), 'utf8'),
      tolerance_rule: resolved.bundle.manifest.correctness.tolerance.rule,
      tolerance_absolute: resolved.bundle.manifest.correctness.tolerance.absolute,
      tolerance_relative: resolved.bundle.manifest.correctness.tolerance.relative,
      candidate_artifact: resolved.target.artifacts.candidate.relative_path,
      test_plan: readValidationTestPlan(root, resolved.bundle.manifest, resolved.functionDefinition.api),
      setup_script: fs.existsSync(path.join(root, 'scripts/build-evaluator.sh'))
        ? fs.readFileSync(path.join(root, 'scripts/build-evaluator.sh'), 'utf8') : '#!/bin/sh\nset -eu\nmkdir -p -- "$1"\n',
      supporting_files: fs.existsSync(path.join(root, 'supporting-files.json'))
        ? json<string[]>(path.join(root, 'supporting-files.json')).map(relative => ({ path: relative, content: fs.readFileSync(path.join(root, relative), 'utf8') })) : [],
      ...(quality ? { quality } : {}),
    };
    return { ...draft, correctness_generation_blockers: validationGenerationBlockers(draft, 'correctness') };
  }

  save(project: ProjectRecord, packageId: string, version: string, targetId: string, input: unknown,
    review?: { generation_id: string; source_commit: string | null }): ValidationAssetDraft {
    const resolved = this.target(project, packageId, version, targetId);
    if (!['DRAFT', 'REVIEWED'].includes(resolved.loaded.manifest.qualification.state) || resolved.bundle.qualification.status !== 'DRAFT') {
      throw new Error('only an unqualified project draft can be edited; create a new version for reviewed assets');
    }
    const before = this.get(project, packageId, version, targetId);
    const edit = parsedEdit(input, before);
    if (resolved.bundle.content_digest !== edit.expected_digest) throw new Error('validation draft changed; reload it before saving');
    const root = resolved.bundle.root;
    const packageRoot = resolved.loaded.root;
    const namespaces = [resolved.bundle.manifest.correctness.command.measurement_prefix,
      resolved.bundle.manifest.performance.command.measurement_prefix].map(prefix => prefix.slice(0, -'_MEASUREMENT'.length));
    const normalizeProtocol = (content: string): string => namespaces.reduce((text, namespace) => namespace === 'COREPILOT' ? text
      : text.replace(new RegExp(`\\b${namespace}_(MEASUREMENT|ARGUMENT_CONTRACT|DECLARED_CPU_SET|DECLARED_NUMA_NODE|RESOURCE_ENFORCEMENT|ARTIFACT_SHA256|HARNESS_SHA256)\\b`, 'g'), 'COREPILOT_$1'), content);
    edit.correctness_script = normalizeProtocol(edit.correctness_script);
    edit.performance_script = normalizeProtocol(edit.performance_script);
    const testPlan = edit.test_plan ?? before.test_plan;
    const expandedCases = expandValidationInputs(edit.cases.map(({ input_generation: _recipe, ...item }) => item), testPlan),
      expandedWorkloads = expandValidationInputs(edit.workloads.map(({ input_generation: _recipe, ...item }) => item), testPlan);
    const commandCount = 2 + expandedCases.length + expandedWorkloads.length * 2 * (testPlan.sampling.warmup_count + testPlan.sampling.sample_count);
    if (commandCount > 2048) throw new Error(`当前组合将执行 ${commandCount} 条命令，超过 2048；请减少输入、线程、绑核方案或采样次数`);
    const support = (edit.supporting_files ?? before.supporting_files).map(file => ({ ...file, content: normalizeProtocol(file.content) }));
    this.snapshot(project, packageId, version, targetId);
    const files = new Map<string, string>([
      [path.join(root, 'scripts/run-correctness.sh'), edit.correctness_script],
      [path.join(root, 'scripts/run-performance.sh'), edit.performance_script],
      [path.join(root, 'correctness/cases.json'), encoded({ schema_version: 1, cases: expandedCases })],
      [path.join(root, 'benchmark/workloads.json'), encoded({ schema_version: 1, workloads: expandedWorkloads })],
      [path.join(root, 'correctness/oracle-proposal.txt'), edit.oracle_description + '\n'],
      [path.join(root, 'benchmark/benchmark-proposal.txt'), edit.benchmark_description + '\n'],
      [path.join(root, TEST_PLAN_FILE), encoded(testPlan)],
      [path.join(root, 'scripts/build-evaluator.sh'), normalizeProtocol(edit.setup_script ?? before.setup_script)],
      [path.join(root, 'supporting-files.json'), encoded(support.map(file => file.path))],
      [path.join(root, 'README.md'), TEST_PACKAGE_README],
      ...support.map(file => [path.join(root, file.path), file.content] as [string, string]),
    ]);
    const quality = edit.quality ?? before.quality;
    if (quality) files.set(path.join(root, QUALITY_PLAN_FILE), encoded(parseValidationQuality(quality, edit.cases.map(row => row.case_id))));
    const generationFile = path.join(root, 'correctness/input-generation.json');
    const recipes = Object.fromEntries(edit.cases.filter(item => item.input_generation).map(item => [item.case_id, item.input_generation]));
    if (Object.keys(recipes).length || fs.existsSync(generationFile)) files.set(generationFile, encoded({ schema_version: 1, inputs: recipes }));
    const performanceGenerationFile = path.join(root, 'benchmark/input-generation.json');
    const performanceRecipes = Object.fromEntries(edit.workloads.filter(item => item.input_generation).map(item => [item.workload_id, item.input_generation]));
    if (Object.keys(performanceRecipes).length || fs.existsSync(performanceGenerationFile)) files.set(performanceGenerationFile, encoded({ schema_version: 1, inputs: performanceRecipes }));
    const evaluatorManifest = structuredClone(resolved.bundle.manifest) as FormalEvaluatorManifest;
    evaluatorManifest.digest_algorithm = FORMAL_EVALUATOR_DIGEST_ALGORITHM;
    evaluatorManifest.correctness.command.measurement_prefix = MEASUREMENT_PREFIX;
    evaluatorManifest.performance.command.measurement_prefix = MEASUREMENT_PREFIX;
    const outputSchemaPath = path.join(root, evaluatorManifest.performance.measurement.output_schema);
    files.set(outputSchemaPath, encoded({ ...json<Record<string, unknown>>(outputSchemaPath), line_prefix: MEASUREMENT_PREFIX }));
    evaluatorManifest.correctness.case_ids = expandedCases.map(item => item.case_id);
    evaluatorManifest.performance.workload_ids = expandedWorkloads.map(item => item.workload_id);
    evaluatorManifest.correctness.tolerance = { ...evaluatorManifest.correctness.tolerance, rule: edit.tolerance_rule,
      absolute: edit.tolerance_absolute, relative: edit.tolerance_relative };
    evaluatorManifest.correctness.definition = edit.oracle_description;
    evaluatorManifest.performance.definition = edit.benchmark_description;
    evaluatorManifest.performance.sampling.warmup_count = testPlan.sampling.warmup_count;
    evaluatorManifest.performance.sampling.sample_count = testPlan.sampling.sample_count;
    evaluatorManifest.resource_requirements.cpu_set = testPlan.execution_matrix?.profiles[0].cpu_set ?? (testPlan.resources.cpu_set || 'UNKNOWN_REVIEW_REQUIRED');
    evaluatorManifest.resource_requirements.numa_node = testPlan.execution_matrix?.profiles[0].numa_node ?? testPlan.resources.numa_node;
    evaluatorManifest.resource_requirements.thread_counts = [...new Set([...expandedCases, ...expandedWorkloads].map(item => item.threads))].sort((a, b) => a - b);
    files.set(path.join(root, 'manifest.json'), encoded(evaluatorManifest));
    const packageManifest = structuredClone(resolved.loaded.manifest) as LibraryPackageManifest;
    const target = packageManifest.targets.find(item => item.target_id === targetId)!;
    target.artifacts.candidate.relative_path = edit.candidate_artifact;
    target.development_benchmark.workload_ids = expandedWorkloads.map(item => item.workload_id);
    const qualification = structuredClone(resolved.bundle.qualification);
    const reviewPath = review ? path.join(packageRoot, 'onboarding', `correctness-plan-review-${review.generation_id}.json`) : null;
    if (reviewPath) files.set(reviewPath, '');
    const removed = before.supporting_files.filter(file => !support.some(next => next.path === file.path)).map(file => path.join(root, file.path));
    const originals = new Map([...files.keys(), ...removed, path.join(root, 'qualification.json'), path.join(packageRoot, 'package.json')]
      .map(filename => [filename, fs.existsSync(filename) ? fs.readFileSync(filename, 'utf8') : null]));
    try {
      for (const [filename, value] of files) { fs.mkdirSync(path.dirname(filename), { recursive: true }); fs.writeFileSync(filename, value); }
      for (const filename of removed) fs.rmSync(filename);
      evaluatorManifest.digest = evaluatorContentSha256(root);
      fs.writeFileSync(path.join(root, 'manifest.json'), encoded(evaluatorManifest));
      qualification.subject_digest = evaluatorManifest.digest;
      qualification.updated_at = new Date().toISOString();
      fs.writeFileSync(path.join(root, 'qualification.json'), encoded(qualification));
      packageManifest.formal_evaluators.find(item => item.evaluator_id === evaluatorManifest.evaluator_id)!.digest = evaluatorManifest.digest;
      fs.writeFileSync(path.join(packageRoot, 'package.json'), encoded(packageManifest));
      loadFormalEvaluatorBundle(root);
      new LibraryPackageLoader({ catalogRoot: this.catalog }).resolveSelection({ package_id: packageId, package_version: version, target_id: targetId });
      if (reviewPath && review) fs.writeFileSync(reviewPath, encoded({ ...review, decision: 'ADOPT_DRAFT_PLAN',
        reviewed_at: new Date().toISOString(), previous_digest: before.evaluator_digest, accepted_digest: evaluatorManifest.digest }), { mode: 0o600 });
    } catch (error) {
      for (const [filename, value] of originals) { if (value === null) fs.rmSync(filename, { force: true }); else fs.writeFileSync(filename, value); }
      throw error;
    }
    const history = path.join(packageRoot, 'onboarding', `validation-${targetId}.json`);
    fs.writeFileSync(history, encoded({ source: edit.source, updated_at: new Date().toISOString(), evaluator_digest: evaluatorManifest.digest,
      script_sha256: { correctness: sha(edit.correctness_script), performance: sha(edit.performance_script) } }));
    this.snapshot(project, packageId, version, targetId);
    return this.get(project, packageId, version, targetId);
  }

  snapshot(project: ProjectRecord, packageId: string, version: string, targetId: string) {
    const resolved = this.target(project, packageId, version, targetId);
    const destination = path.join(this.dataDir, 'projects', project.project_id, 'validation-versions',
      packageId, version, targetId, resolved.bundle.content_digest);
    return snapshotValidationAssets(resolved.bundle.root, destination, resolved.bundle.content_digest);
  }

  private versionRoot(project: ProjectRecord, packageId: string, version: string, targetId: string, digest?: string) {
    const current = this.get(project, packageId, version, targetId);
    if (digest !== undefined && !/^[a-f0-9]{64}$/.test(digest)) throw new Error('invalid validation version');
    const root = !digest || digest === current.evaluator_digest ? this.snapshot(project, packageId, version, targetId)
      : path.join(this.dataDir, 'projects', project.project_id, 'validation-versions', packageId, version, targetId, digest);
    return root;
  }

  async download(project: ProjectRecord, packageId: string, version: string, targetId: string, digest?: string) {
    const resolved = this.target(project, packageId, version, targetId);
    const current = !digest || digest === resolved.bundle.content_digest;
    return archiveValidationAssets(this.versionRoot(project, packageId, version, targetId, digest), {
      package_id: packageId, package_version: version, target_id: targetId,
      comparison_binding: current ? resolved.target.artifacts.baseline : null,
      note: 'Evaluator content and the selected comparison binding have separate identities. Trial downloads contain the actual submitted binding.' });
  }

  files(project: ProjectRecord, packageId: string, version: string, targetId: string, digest?: string) {
    return validationAssetFiles(this.versionRoot(project, packageId, version, targetId, digest));
  }

  async context(project: ProjectRecord, config: OptimizationConfig, packageId: string, version: string, targetId: string) {
    return validationGenerationContext(project, config, this.target(project, packageId, version, targetId), this.machines);
  }

  /** Freeze one already-built artifact into an unqualified project Package. */
  baselineSelectionKey(project: ProjectRecord, packageId: string, version: string, targetId: string) {
    const resolved = this.target(project, packageId, version, targetId);
    return sha(encoded({ baseline: resolved.target.artifacts.baseline, source: resolved.target.domain_payload.baseline_source ?? null }));
  }

  async bindSingleBaseline(project: ProjectRecord, packageId: string, version: string, targetId: string, input: {
    artifactPath: string; sha256: string; library: string; versionLabel: string;
    source: { kind: 'branch' | 'upload'; detail: string; sourceCommit?: string; machineId?: string | null; trialId?: string };
  }) {
    const resolved = this.target(project, packageId, version, targetId);
    if (!['DRAFT', 'REVIEWED'].includes(resolved.loaded.manifest.qualification.state) || resolved.bundle.qualification.status !== 'DRAFT') {
      throw new Error('只能修改未获资格的项目草稿基线');
    }
    if (!input.library.trim() || !input.versionLabel.trim()) throw new Error('请填写比较库名称和版本');
    if (!fs.statSync(input.artifactPath).isFile()) throw new Error('比较基线必须是普通文件');
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(input.artifactPath)) hash.update(chunk);
    const digest = hash.digest('hex');
    if (digest !== input.sha256.toLowerCase()) throw new Error('比较基线内容在绑定前发生变化');
    const packageManifest = structuredClone(resolved.loaded.manifest) as LibraryPackageManifest;
    const target = packageManifest.targets.find(item => item.target_id === targetId)!;
    target.artifacts.baseline = { id: `baseline-${digest.slice(0, 12)}`, library: input.library.trim(),
      version: input.versionLabel.trim(), sha256: digest };
    target.domain_payload = { ...target.domain_payload, baseline_source: { ...input.source,
      artifact_path: path.resolve(input.artifactPath), imported_at: new Date().toISOString() } };
    const filename = path.join(resolved.loaded.root, 'package.json');
    const before = fs.readFileSync(filename, 'utf8');
    try {
      fs.writeFileSync(filename, encoded(packageManifest));
      this.target(project, packageId, version, targetId);
    } catch (error) { fs.writeFileSync(filename, before); throw error; }
    return { baseline: target.artifacts.baseline, artifact_path: path.resolve(input.artifactPath),
      package_digest: this.target(project, packageId, version, targetId).loaded.content_digest };
  }

  /** Bind an independently checked multi-file package to a DRAFT target. */
  bindBinaryBundle(project: ProjectRecord, packageId: string, version: string, targetId: string, input: {
    library: string; definition: BinaryBundleBaselineDefinition; bundleRoot: string; entryPath: string;
    machineId: string | null; uploadId: string;
  }) {
    const resolved = this.target(project, packageId, version, targetId);
    if (!['DRAFT', 'REVIEWED'].includes(resolved.loaded.manifest.qualification.state) || resolved.bundle.qualification.status !== 'DRAFT') {
      throw new Error('只能修改未获资格的项目草稿基线');
    }
    const definition = validateBinaryBundleBaselineDefinition(input.definition);
    if (definition.state !== 'VERIFIED') throw new Error('依赖闭包尚未在目标机验证通过');
    if (!input.library.trim()) throw new Error('请填写比较库名称');
    const packageRoot = resolved.loaded.root;
    const definitionPath = `baselines/${targetId}-${definition.sha256.slice(0, 12)}.json`;
    const filename = path.join(packageRoot, ...definitionPath.split('/'));
    const manifestPath = path.join(packageRoot, 'package.json');
    const before = fs.readFileSync(manifestPath, 'utf8');
    const existingDefinition = fs.existsSync(filename) ? fs.readFileSync(filename, 'utf8') : null;
    const manifest = structuredClone(resolved.loaded.manifest) as LibraryPackageManifest;
    const target = manifest.targets.find(item => item.target_id === targetId)!;
    target.artifacts.baseline = { id: definition.baseline_id, library: input.library.trim(),
      version: definition.version, sha256: definition.sha256, kind: 'binary_bundle', definition: definitionPath };
    target.domain_payload = { ...target.domain_payload, baseline_source: { kind: 'upload', detail: input.uploadId,
      bundle_root: path.resolve(input.bundleRoot), entry_path: input.entryPath, machine_id: input.machineId,
      imported_at: new Date().toISOString() } };
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    try {
      fs.writeFileSync(filename, encoded(definition));
      fs.writeFileSync(manifestPath, encoded(manifest));
      this.target(project, packageId, version, targetId);
    } catch (error) {
      fs.writeFileSync(manifestPath, before);
      if (existingDefinition === null) fs.rmSync(filename, { force: true });
      else fs.writeFileSync(filename, existingDefinition);
      throw error;
    }
    return { baseline: target.artifacts.baseline,
      artifact_path: path.join(input.bundleRoot, ...input.entryPath.split('/')),
      bundle_root: path.resolve(input.bundleRoot), entry_path: input.entryPath,
      package_digest: this.target(project, packageId, version, targetId).loaded.content_digest };
  }

  async startGeneration(project: ProjectRecord, config: OptimizationConfig, packageId: string, version: string, targetId: string, scope: ValidationGenerationScope = 'correctness', purpose: 'TEST_CODE' | 'CORRECTNESS_PLAN' = 'TEST_CODE', instructions = '', reuse = false, selection?: PrecisionGenerationSelection, expectedSourceCommit?: string, correctnessPlanGenerationId?: string, reviseOracle = false, repairExecution = false, numericalRepair = false,
    diagnosticProbe?: (request: DiagnosticProbeRequest, signal: AbortSignal, progress: (message: string) => void) => Promise<{ experiment_id: string; output: string }>,
    priorDiagnostics: Array<{ experiment_id: string; hypothesis: string; output: string }> = [], repairRoles?: PrecisionRepairRole[],
    resumeRepairGenerationId?: string, precision: PrecisionGenerationContext = {}) {
    const { relatedTests = [] } = precision;
    if (!['correctness', 'performance', 'both'].includes(scope)) throw new Error('请选择生成正确性、性能或两者的测试代码');
    instructions = content(instructions, 'instructions', 12000).trim();
    const draft = this.get(project, packageId, version, targetId);
    const endpoint = new URL(config.model.endpoint); endpoint.username = ''; endpoint.password = ''; endpoint.search = ''; endpoint.hash = '';
    const secret = resolveOptimizationApiKey(config).apiKey;
    const sourceCommit = validationSourceCommit(project);
    if (expectedSourceCommit && sourceCommit !== expectedSourceCommit) throw new Error('构建预检后源码分支已变化，请重新准备。');
    let correctnessPlan: CorrectnessPlanProposal | undefined;
    let planInspectedEvidence: Array<{ file: string; content: string }> = [];
    if (correctnessPlanGenerationId) {
      const record = this.generations.get(project.project_id, correctnessPlanGenerationId);
      if (purpose !== 'TEST_CODE' || scope !== 'correctness' || record.package_id !== packageId || record.package_version !== version || record.target_id !== targetId || record.purpose !== 'CORRECTNESS_PLAN' || record.status !== 'SUCCEEDED' || !record.proposal || record.evaluator_digest !== draft.evaluator_digest || record.proposal.source_commit !== sourceCommit) throw new Error('正确性方案与当前函数、测试条件或源码版本不一致，请重新准备。');
      correctnessPlan = record.proposal;
      planInspectedEvidence = record.checkpoint?.inspected_evidence ?? [];
    }
    const selectionEvidence = selection
      ? await precisionGenerationEvidence(this.dataDir, project.project_id, draft.function_name, sourceCommit, selection)
      : undefined;
    let reuseKey: string | undefined;
    if (reuse && secret) {
      try {
        const machine = isRegisteredRunner(config.runner) ? this.machines?.resolve(config.runner.machine_id) : null;
        if (sourceCommit && machine) reuseKey = createHash('sha256').update(JSON.stringify({
          workflow_revision: 'validation-draft-20261119-v2', project_id: project.project_id, commit: sourceCommit, packageId, version, targetId,
          package_digest: this.target(project, packageId, version, targetId).loaded.content_digest,
          evaluator_digest: draft.evaluator_digest, scope, purpose, instructions, correctnessPlan, ...(reviseOracle ? { reviseOracle } : {}), selection, selectionEvidence, machine, model: config.model,
          api_key: secret, validation: config.validation, target: config.target, relatedTests,
        })).digest('hex');
      } catch { /* An unresolved identity cannot safely reuse an earlier draft. */ }
    }
    let checkpoint = reuseKey ? this.generations.list(project.project_id).find(record =>
      record.reuse_key === reuseKey && ['FAILED', 'INTERRUPTED', 'CANCELLED'].includes(record.status) && record.checkpoint)?.checkpoint : undefined;
    if (resumeRepairGenerationId && ((repairExecution && purpose === 'TEST_CODE') || (purpose === 'CORRECTNESS_PLAN' && !!selection))) {
      const previous = this.generations.get(project.project_id, resumeRepairGenerationId);
      const reviseCompletedPlan = purpose === 'CORRECTNESS_PLAN' && previous.status === 'SUCCEEDED' && !!previous.proposal && previous.proposal.source_commit === sourceCommit;
      if (previous.package_id !== packageId || previous.package_version !== version || previous.target_id !== targetId ||
          previous.evaluator_digest !== draft.evaluator_digest || previous.scope !== scope || previous.purpose !== purpose ||
          (!reviseCompletedPlan && !['FAILED', 'INTERRUPTED', 'NEEDS_INPUT', 'CANCELLED'].includes(previous.status)) || previous.model.requested_model !== config.model.model_id) {
        throw new Error('此前生成草稿与当前测试身份不一致，不能续用。');
      }
      if (reviseCompletedPlan) {
        const plan = previous.proposal!;
        checkpoint = { files: [], proposal: { status: 'ready', summary: plan.summary, cases: plan.cases, oracle_description: plan.oracle_description,
          tolerance_rule: plan.tolerance_rule, tolerance_absolute: plan.tolerance_absolute, tolerance_relative: plan.tolerance_relative,
          rationale: plan.rationale, evidence_files: plan.evidence_files, assumptions: plan.assumptions ?? [] },
          last_error: 'The user requested a revision of this previously completed proposal. Preserve unaffected cases and recheck the specific feedback.' };
      } else checkpoint = previous.checkpoint ?? checkpoint;
    }
    // Related tests can become available while another interface is running,
    // changing the full reuse key. Only carry their old source/header reads
    // forward after rechecking each excerpt against the current frozen inputs;
    // never carry a proposal or exploration stage across a different identity.
    const priorPlanInspection = !checkpoint && reuse && selection && purpose === 'CORRECTNESS_PLAN'
      ? this.generations.list(project.project_id).find(record => record.package_id === packageId && record.package_version === version &&
          record.target_id === targetId && record.scope === scope && record.purpose === purpose && record.instructions === instructions &&
          record.evaluator_digest === draft.evaluator_digest && ['FAILED', 'INTERRUPTED', 'CANCELLED'].includes(record.status) &&
          record.checkpoint?.inspected_evidence?.length)?.checkpoint?.inspected_evidence ?? []
      : [];
    precision.beforeStart?.();
    return this.generations.start({ project_id: project.project_id, package_id: packageId, package_version: version, target_id: targetId,
      evaluator_digest: draft.evaluator_digest, scope, purpose, instructions, ...(reuseKey ? { reuse_key: reuseKey } : {}), ...(checkpoint ? { checkpoint } : {}), model: { endpoint: endpoint.href.replace(/\/$/, ''), requested_model: config.model.model_id, request_count: 0 } },
      control => this.generateCode(project, config, packageId, version, targetId, scope, control, purpose, instructions, selection, sourceCommit, correctnessPlan, reviseOracle, repairExecution, numericalRepair, diagnosticProbe, priorDiagnostics, repairRoles, checkpoint, precision, planInspectedEvidence, priorPlanInspection),
      text => secret ? text.split(secret).join('[redacted]') : text, reuse, !!selection);
  }

  async generate(project: ProjectRecord, config: OptimizationConfig, packageId: string, version: string, targetId: string, scope: ValidationGenerationScope = 'correctness', instructions = '', selection?: PrecisionGenerationSelection): Promise<ValidationAssetEdit> {
    const record = await this.startGeneration(project, config, packageId, version, targetId, scope, 'TEST_CODE', instructions, false, selection);
    const result = await this.generations.wait(project.project_id, record.generation_id);
    if ('kind' in result) throw new Error('Expected generated test code');
    return result;
  }

  async proposeCorrectness(project: ProjectRecord, config: OptimizationConfig, packageId: string, version: string, targetId: string, instructions = '', selection?: PrecisionGenerationSelection): Promise<CorrectnessPlanProposal> {
    const record = await this.startGeneration(project, config, packageId, version, targetId, 'correctness', 'CORRECTNESS_PLAN', instructions, false, selection);
    const result = await this.generations.wait(project.project_id, record.generation_id);
    if (!('kind' in result)) throw new Error('Expected a correctness plan proposal');
    return result;
  }

  adoptCorrectnessPlan(project: ProjectRecord, packageId: string, version: string, targetId: string, generationId: string, expectedDigest: string): ValidationAssetDraft {
    const record = this.generations.get(project.project_id, generationId);
    if (record.package_id !== packageId || record.package_version !== version || record.target_id !== targetId || record.purpose !== 'CORRECTNESS_PLAN' || record.status !== 'SUCCEEDED' || !record.proposal) throw new Error('请选择当前函数已完成的正确性方案');
    const resolved = this.target(project, packageId, version, targetId);
    const reviewPath = path.join(resolved.loaded.root, 'onboarding', `correctness-plan-review-${generationId}.json`);
    const current = this.get(project, packageId, version, targetId);
    const proposal = record.proposal;
    const sourceCommit = validationSourceCommit(project);
    if (sourceCommit !== proposal.source_commit) throw new Error('源码分支版本已变化，请重新起草方案');
    if (fs.existsSync(reviewPath)) {
      const reviewed = json<{ generation_id: string; accepted_digest: string }>(reviewPath);
      if (reviewed.generation_id === generationId && reviewed.accepted_digest === current.evaluator_digest) return current;
    }
    if (current.evaluator_digest !== expectedDigest || record.evaluator_digest !== current.evaluator_digest) throw new Error('测试条件已变化，请保存当前修改并重新起草方案');
    return this.save(project, packageId, version, targetId, { ...current, source: 'ai', expected_digest: expectedDigest,
      cases: proposal.cases, oracle_description: proposal.oracle_description, tolerance_rule: proposal.tolerance_rule,
      tolerance_absolute: proposal.tolerance_absolute, tolerance_relative: proposal.tolerance_relative },
      { generation_id: generationId, source_commit: sourceCommit });
  }

  private async generateCode(project: ProjectRecord, config: OptimizationConfig, packageId: string, version: string, targetId: string,
    scope: ValidationGenerationScope, control: ValidationGenerationControl, purpose: 'TEST_CODE' | 'CORRECTNESS_PLAN', instructions: string,
    selection: PrecisionGenerationSelection | undefined, expectedSourceCommit: string | null, correctnessPlan?: CorrectnessPlanProposal, reviseOracle = false, repairExecution = false, numericalRepair = false,
    diagnosticProbe?: (request: DiagnosticProbeRequest, signal: AbortSignal, progress: (message: string) => void) => Promise<{ experiment_id: string; output: string }>,
    priorDiagnostics: Array<{ experiment_id: string; hypothesis: string; output: string }> = [], repairRoles?: PrecisionRepairRole[],
    checkpoint?: ValidationGenerationRecord['checkpoint'], precision: PrecisionGenerationContext = {}, planInspectedEvidence: Array<{ file: string; content: string }> = [],
    priorPlanInspection: Array<{ file: string; content: string }> = []): Promise<ValidationGenerationOutcome> {
    const { relatedTests = [], repairRecords, failedInputs, failureMessage } = precision;
    const historyReader = repairExecution && purpose === 'TEST_CODE' && scope === 'correctness' ? precision.historyReader : undefined;
    if (!['correctness', 'performance', 'both'].includes(scope)) throw new Error('请选择生成正确性、性能或两者的测试代码');
    const draft = this.get(project, packageId, version, targetId);
    if (draft.qualification !== 'DRAFT') throw new Error('AI can only propose changes to an unqualified draft');
    const planning = purpose === 'CORRECTNESS_PLAN';
    const resolved = this.target(project, packageId, version, targetId);
    const preparation = await this.context(project, config, packageId, version, targetId);
    if (!planning && scope !== 'correctness') {
      if (!preparation.baseline.configured) throw new Error('请先准备并保存比较基线，再生成两库性能测试代码');
      if (!draft.test_plan.execution_matrix && !draft.test_plan.resources.cpu_set) throw new Error('请先保存 CPU 集合、NUMA、负载和采样条件');
      if (!draft.test_plan.baseline_api || !draft.test_plan.candidate_api) throw new Error('请先填写并保存两端 API 名称');
    }
    const sourceCommit = validationSourceCommit(project);
    if (sourceCommit !== expectedSourceCommit) throw new Error('源码分支版本在准备期间发生变化，请重新发起生成。');
    const precisionEvidence = selection ? await precisionGenerationEvidence(this.dataDir, project.project_id, draft.function_name, sourceCommit, selection) : undefined;
    const inspection = precisionEvidence ? undefined : new RepositoryInspector(project.repository_root).inspect();
    const functionEvidence = precisionEvidence?.source_locations ?? inspection?.functions.find(item => item.symbol === draft.function_name);
    const excerpts = validationFunctionEvidence(project, functionEvidence, inspection?.tests ?? [], inspection?.benchmarks ?? [], draft.function_name, sourceCommit);
    const paths = excerpts.map(item => item.file);
    const canReadSource = !!sourceCommit && !selection?.candidate_asset_id;
    const key = resolveOptimizationApiKey(config).apiKey;
    const model = { endpoint: config.model.endpoint, modelId: config.model.model_id, apiKey: key,
      reasoningEffort: modelReasoningEffort(config.model), maxOutputTokens: config.model.max_output_tokens };
    const models = createPiModels(model);
    const selected = models.getModel(COREPILOT_PI_PROVIDER_ID, model.modelId);
    if (!selected) throw new Error('configured model is unavailable');
    const transport = createModelTransport(resolveOptimizationProxy(config)?.proxy);
    try {
      let submitted: ValidationAssetEdit | null = null;
      let proposedPlan: CorrectnessPlanProposal | null = null;
      let needsInput: string[] | null = null;
      // The approved proposal is the code-generation contract even before it
      // is adopted into the persisted evaluator. Do not send placeholder cases
      // alongside it or validate generated code against those placeholders.
      const codeDraft = correctnessPlan ? { ...draft, cases: correctnessPlan.cases,
        oracle_description: correctnessPlan.oracle_description, tolerance_rule: correctnessPlan.tolerance_rule,
        tolerance_absolute: correctnessPlan.tolerance_absolute, tolerance_relative: correctnessPlan.tolerance_relative } : draft;
      const checkpointFiles = checkpoint?.files ?? (planning ? [] : draft.supporting_files);
      const unavailableCheckpointFiles = checkpointFiles.filter(file => isCompactedDraftPlaceholder(file.content)).map(file => file.path);
      const workingFiles = new Map(checkpointFiles.filter(file => !isCompactedDraftPlaceholder(file.content)).map(file => [file.path, { ...file }]));
      let workingProposal: Record<string, unknown> = { ...checkpoint?.proposal };
      let rejectedOptionalQuality = '';
      if (!planning && !draft.quality && workingProposal.quality !== undefined) {
        try { parseValidationQuality(workingProposal.quality, codeDraft.cases.map(row => row.case_id)); }
        catch (error) {
          rejectedOptionalQuality = (error as Error).message;
          delete workingProposal.quality;
        }
      }
      const fixedPrecisionDraft = !!selection && !!correctnessPlan && scope === 'correctness' && !repairExecution;
      const precisionPlanning = !!selection && planning;
      const priorEvidence = fixedPrecisionDraft || precisionPlanning ? checkpoint?.inspected_evidence : undefined;
      const protocolEvidenceId = 'platform/test-protocol';
      const protocolLines = VALIDATION_PYTHON_HARNESS.split('\n');
      const inspectedSource = new Map(priorEvidence?.filter(item => item.file !== protocolEvidenceId).map(({ file, content }) => [file, content] as const));
      const rememberSearch = (key: string, value: string) => {
        if (!inspectedSource.has(key) && inspectedSource.size >= 32) {
          const oldestSearch = [...inspectedSource.keys()].find(item => item.startsWith('search:'));
          if (!oldestSearch) return;
          inspectedSource.delete(oldestSearch);
        }
        // Keep the most recent search visible in the bounded checkpoint.
        inspectedSource.delete(key);
        inspectedSource.set(key, value.slice(0, 4000));
      };
      const inspectedProtocol = new Map<number, string>();
      for (const line of priorEvidence?.find(item => item.file === protocolEvidenceId)?.content.split('\n') ?? []) {
        const match = /^(\d+): (.*)$/.exec(line);
        if (match && protocolLines[Number(match[1]) - 1] === match[2]) inspectedProtocol.set(Number(match[1]), match[2]);
      }
      const recentEvidence = () => {
        // Keep complete, most recently inspected lines; a partial last line
        // cannot safely stand in for the current protocol after a restart.
        let remaining = 48000;
        const protocol: Array<[number, string]> = [];
        for (const entry of [...inspectedProtocol].reverse()) {
          const size = `${entry[0]}: ${entry[1]}\n`.length;
          if (size > remaining) continue;
          remaining -= size; protocol.push(entry);
        }
        return [
          ...[...inspectedSource].slice(protocol.length ? -7 : -8).map(([file, content]) => ({ file, content })),
          ...(protocol.length ? [{ file: protocolEvidenceId, content: protocol.sort((a, b) => a[0] - b[0]).map(([line, text]) => `${line}: ${text}`).join('\n') }] : []),
        ];
      };
      const saveCheckpoint = (lastError?: string): void => control.checkpoint({ files: [...workingFiles.values()], proposal: workingProposal,
        ...(fixedDraftEvidence ? { fixed_draft_stage: fixedDraftEvidence.currentStage, inspected_evidence: recentEvidence() } : {}),
        ...(lastError ? { last_error: lastError.slice(0, 3000) } : {}) });
      const inspectedPaths = new Set<string>();
      const sourceReads = new Map<string, { path: string; start_line: number }>();
      if (precisionPlanning) for (const item of priorEvidence ?? []) {
        const match = /^(?!package:|search:)(.+):(\d+)$/.exec(item.file);
        if (match && item.content) {
          inspectedPaths.add(match[1]);
          sourceReads.set(match[1], { path: match[1], start_line: Number(match[2]) });
        }
      }
      // The saved plan is also direct evidence when the bug is that a test
      // implements its input recipe or reference incorrectly. It is not proof
      // that the plan agrees with the library's external API contract.
      const savedPlanEvidence = numericalRepair ? [
        { key: 'saved-plan/oracle', text: draft.oracle_description },
        ...draft.cases.map(item => ({ key: `saved-plan/case/${item.case_id}`, text: JSON.stringify(item) })),
      ].filter(item => item.text.length >= 8) : [];
      for (const item of savedPlanEvidence) inspectedSource.set(item.key, item.text);
      if (numericalRepair && sourceCommit && !selection?.candidate_asset_id) for (const excerpt of excerpts) {
        if (!excerpt.content.startsWith('Unavailable in selected source version')) inspectedSource.set(excerpt.file, excerpt.content);
      }
      const sourcePath = (value: string) => {
        if (!value || value.startsWith('/') || value.includes('\\') || value.includes(':') || value.includes('\0') || value.split('/').some(part => part === '..' || part === '')) throw new Error('Invalid repository path.');
        return value;
      };
      const git = async (args: string[]) => (await execFileAsync('git', ['-C', project.repository_root, ...args],
        { encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 2 * 1024 * 1024 })).stdout;
      let trackedSourceFiles: string[] | undefined;
      const sourceFiles = async () => {
        if (!sourceCommit) throw new Error('Selected source commit is unavailable.');
        if (!trackedSourceFiles) trackedSourceFiles = (await git(['ls-tree', '-r', '--name-only', sourceCommit])).split(/\r?\n/).filter(Boolean);
        return trackedSourceFiles;
      };
      const referencedSource: Array<{ key: string; text: string }> = [];
      if ((numericalRepair || selection) && sourceCommit && !selection?.candidate_asset_id) {
        const hints = `${instructions}\n${correctnessPlan?.rationale ?? ''}\n${numericalRepair ? draft.oracle_description : ''}`;
        const planReads = (correctnessPlan?.source_reads ?? []).map(ref => ({ path: ref.path, line: ref.start_line }));
        const refs = [...planReads, ...precisionSourceReferences(hints)];
        for (const ref of refs.slice(0, numericalRepair ? 6 : 4)) {
          try {
            const object = `${sourceCommit}:${sourcePath(ref.path)}`;
            const start = planReads.includes(ref) ? ref.line : Math.max(1, ref.line - 30);
            const lines = await readGitSourceLines(project.repository_root, object, start,
              { lineCount: 70, maxChars: numericalRepair ? 8000 : 2200, signal: control.signal });
            const key = `${ref.path}:${start}`, text = lines.lines.join('\n');
            if (!text) continue;
            inspectedSource.set(key, text); referencedSource.push({ key, text });
            if (text) inspectedPaths.add(ref.path);
          } catch { /* Hints may be stale or unavailable; the model can inspect other source. */ }
        }
      }
      const readSource: AgentTool = { name: 'read_source_file', label: '读取源码',
        description: 'Read up to 100 lines from a file at the selected source commit.',
        parameters: Type.Object({ path: Type.String({ minLength: 1, maxLength: 500 }), start_line: Type.Optional(Type.Integer({ minimum: 1 })) }),
        execute: async (_id, value) => {
          if (!sourceCommit) throw new Error('Selected source commit is unavailable.');
          const { path: file, start_line: startLine = 1 } = value as { path: string; start_line?: number };
          const object = `${sourceCommit}:${sourcePath(file)}`;
          try { await git(['cat-file', '-e', object]); }
          catch {
            const basename = path.posix.basename(file).toLowerCase();
            const suggestions = (await sourceFiles()).filter(item => path.posix.basename(item).toLowerCase() === basename).slice(0, 12);
            throw new Error(`File ${file} does not exist in the selected commit. ${suggestions.length ? `Matching filenames: ${suggestions.join(', ')}` : fixedPrecisionDraft ? 'Use request_test_context with a list_source_files or search_source lookup to discover actual tracked paths.' : 'Use list_source_files or search_source to discover actual tracked paths.'}`);
          }
          const selected = await readGitSourceLines(project.repository_root, object, startLine, { signal: control.signal });
          const excerpt = selected.lines.join('\n');
          inspectedSource.set(`${file}:${startLine}`, excerpt);
          if (excerpt) inspectedPaths.add(file);
          if (planning && excerpt) sourceReads.set(file, { path: file, start_line: startLine });
          if ((precisionPlanning || fixedPrecisionDraft) && excerpt) saveCheckpoint();
          return { content: [{ type: 'text', text: `Evidence key: ${file}:${startLine}\nLines starting at ${startLine}${selected.truncated ? ' (bounded excerpt; request another range if needed)' : ''}\n${selected.lines.map((line, i) => `${startLine + i}: ${line}`).join('\n')}` }], details: {} };
        } };
      const listSourceFiles: AgentTool = { name: 'list_source_files', label: '查找源码路径',
        description: 'Find actual tracked source paths at the selected commit by a case-insensitive path substring; use this before guessing a filename.',
        parameters: Type.Object({ contains: Type.String({ minLength: 1, maxLength: 200 }) }),
        execute: async (_id, value) => {
          const query = (value as { contains: string }).contains.toLowerCase();
          const matches = (await sourceFiles()).filter(file => file.toLowerCase().includes(query));
          return { content: [{ type: 'text', text: matches.length ? `${matches.length} tracked paths; first ${Math.min(matches.length, 150)}:\n${matches.slice(0, 150).join('\n')}` : fixedPrecisionDraft ? 'No tracked source paths match. Try another substring or a scoped search_source lookup.' : 'No tracked source paths match. Try another substring or search_source.' }], details: { total: matches.length } };
        } };
      const searchSource: AgentTool = { name: 'search_source', label: '搜索源码',
        description: 'Search tracked source at the selected commit using literal text and an optional repository path.',
        parameters: Type.Object({ text: Type.String({ minLength: 1, maxLength: 200 }), path: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })) }),
        execute: async (_id, value) => {
          if (!sourceCommit) throw new Error('Selected source commit is unavailable.');
          const query = value as { text: string; path?: string };
          try {
            const output = await git(['grep', '-n', '-F', '-m', '10', '-e', query.text, sourceCommit, '--', ...(query.path ? [sourcePath(query.path)] : [])]);
            rememberSearch(`search:source:${JSON.stringify({ text: query.text, ...(query.path ? { path: query.path } : {}) })}`, output);
            if (precisionPlanning || fixedPrecisionDraft) saveCheckpoint();
            return { content: [{ type: 'text', text: output.slice(0, 12000) }], details: {} };
          } catch (error) {
            if ((error as { code?: number }).code === 1) {
              const result = 'No matching tracked source found.';
              rememberSearch(`search:source:${JSON.stringify({ text: query.text, ...(query.path ? { path: query.path } : {}) })}`, result);
              if (precisionPlanning || fixedPrecisionDraft) saveCheckpoint();
              return { content: [{ type: 'text', text: result }], details: {} };
            }
            throw error;
          }
        } };
      const selectedAssets = new TestingAssetService(new TestingStore(this.dataDir));
      let diagnosticUncertain = false;
      const completedDiagnostics: Array<{ experiment_id: string; hypothesis: string; output: string }> = [];
      const completedPrograms = new Map<string, string>();
      const runDiagnostic: AgentTool = { name: 'run_diagnostic_probe', label: '执行独立诊断实验',
        description: 'Run your small Python diagnostic program separately for the candidate and baseline on the original Runner. In each process read COREPILOT_DIAGNOSTIC_LIBRARY, COREPILOT_DIAGNOSTIC_ROLE and COREPILOT_DIAGNOSTIC_API from the environment. Print concise actual observations. Results are untrusted diagnostic evidence, not correctness or qualification verdicts.',
        parameters: Type.Object({ hypothesis: Type.String({ minLength: 1, maxLength: 1000 }), python_code: Type.String({ minLength: 1, maxLength: 20000 }) }),
        execute: async (_id, value, toolSignal) => {
          if (!diagnosticProbe || diagnosticUncertain) throw new Error('Diagnostic is unavailable or an earlier execution is unconfirmed; do not duplicate an uncertain run.');
          const request = value as DiagnosticProbeRequest;
          const program = sha(request.python_code.trim());
          const previous = completedPrograms.get(program);
          if (previous) throw new Error(`Identical diagnostic program already executed as ${previous}. Use its earlier output or change the experiment to test a new hypothesis.`);
          try {
            const signal = toolSignal ? AbortSignal.any([control.signal, toolSignal]) : control.signal;
            const result = await diagnosticProbe(request, signal, message => control.progress('DIAGNOSTIC_RUNNING', message));
            completedPrograms.set(program, result.experiment_id);
            completedDiagnostics.push({ ...result, hypothesis: request.hypothesis });
            return { content: [{ type: 'text', text: `Untrusted raw diagnostic output, not a correctness verdict. Experiment ${result.experiment_id}:\n${result.output}` }], details: { experiment_id: result.experiment_id } };
          } catch (error) { diagnosticUncertain = true; throw error; }
        } };
      const selectedPackage = (assetId: string) => {
        const chosen = precisionEvidence?.packages.find(item => item.asset_id === assetId);
        if (!chosen) throw new Error('The package was not selected for this precision comparison.');
        const asset = selectedAssets.get(assetId);
        if (asset.state !== 'READY' || asset.sha256 !== chosen.package_sha256) throw new Error('The selected package identity changed.');
        return asset;
      };
      const listHeaders: AgentTool = { name: 'list_selected_headers', label: '查看所选库包头文件',
        description: 'List the immutable header paths of a selected library package.',
        parameters: Type.Object({ asset_id: Type.String({ minLength: 1, maxLength: 64 }) }),
        execute: async (_id, value) => {
          const { asset_id: assetId } = value as { asset_id: string };
          const headers = selectedPackage(assetId).files.filter(file => /\.(?:h|hh|hpp|hxx)$/i.test(file.path)).map(file => file.path);
          return { content: [{ type: 'text', text: headers.length ? headers.join('\n') : 'The selected package has no uploaded headers.' }], details: {} };
        } };
      const loadSelectedHeader = (assetId: string, file: string) => {
          const asset = selectedPackage(assetId);
          const recorded = asset.files.find(item => item.path === file && /\.(?:h|hh|hpp|hxx)$/i.test(item.path));
          if (!recorded || recorded.bytes > 8 * 1024 * 1024) throw new Error('The selected header is missing or exceeds the supported read size.');
          const root = fs.realpathSync(selectedAssets.filesRoot(assetId));
          const filename = path.join(root, ...recorded.path.split('/'));
          const stat = fs.lstatSync(filename);
          if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('The selected header is no longer a regular file.');
          const relative = path.relative(root, fs.realpathSync(filename));
          if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('The selected header is outside its package.');
          const bytes = fs.readFileSync(filename);
          if (bytes.length !== recorded.bytes || createHash('sha256').update(bytes).digest('hex') !== recorded.sha256) throw new Error('The selected header changed after upload.');
          return { lines: bytes.toString('utf8').split('\n'), digest: recorded.sha256 };
      };
      // Recheck earlier plan inspection against the current pinned commit and
      // selected, digest-verified packages before sharing it with the model.
      const verifiedPlanEvidence: Array<{ file: string; content: string }> = [];
      const evidenceToVerify = fixedPrecisionDraft ? planInspectedEvidence : precisionPlanning ? priorPlanInspection : [];
      for (const item of evidenceToVerify.slice(-8)) {
        if (typeof item.file !== 'string' || typeof item.content !== 'string' || !item.content || item.content.length > 12000) continue;
        let valid = false;
        try {
          if (item.file.startsWith('search:header:')) {
            const q = JSON.parse(item.file.slice('search:header:'.length)) as { asset_id: string; path: string; text: string };
            if (typeof q.text !== 'string' || q.text.length > 200) continue;
            const { lines } = loadSelectedHeader(q.asset_id, q.path);
            const matches = lines.flatMap((line, index) => line.includes(q.text) ? [`${index + 1}: ${line.slice(0, 360)}`] : []).slice(0, 20);
            valid = (matches.join('\n') || 'No matching header line.').slice(0, 4000) === item.content;
          } else if (item.file.startsWith('package:')) {
            const match = /^package:([^/]+)\/(.+):(\d+)$/.exec(item.file);
            if (!match || Number(match[3]) < 1) continue;
            const { lines } = loadSelectedHeader(match[1], match[2]);
            const current = lines.slice(Number(match[3]) - 1, Number(match[3]) - 1 + 100).join('\n').slice(0, 8000);
            valid = current === item.content || current.startsWith(item.content + '\n') ||
              item.content.length === 8000 && current.startsWith(item.content);
          } else if (item.file.startsWith('search:') && canReadSource) {
            const q = item.file.startsWith('search:source:')
              ? JSON.parse(item.file.slice('search:source:'.length)) as { text: string; path?: string }
              : { text: item.file.slice('search:'.length) };
            if (typeof q.text !== 'string' || !q.text || q.text.length > 200 || (q.path !== undefined && typeof q.path !== 'string')) continue;
            let output: string;
            try { output = await git(['grep', '-n', '-F', '-m', '10', '-e', q.text, sourceCommit!, '--', ...(q.path ? [sourcePath(q.path)] : [])]); }
            catch (error) {
              if ((error as { code?: number }).code !== 1) throw error;
              output = 'No matching tracked source found.';
            }
            valid = output.slice(0, 4000) === item.content;
          } else if (canReadSource) {
            const match = /^(.+):(\d+)$/.exec(item.file);
            if (!match || Number(match[2]) < 1) continue;
            const current = await readGitSourceLines(project.repository_root, `${sourceCommit}:${sourcePath(match[1])}`, Number(match[2]), { signal: control.signal });
            valid = current.lines.join('\n') === item.content;
          }
        } catch { /* Stale, unselected or unavailable evidence is not reused. */ }
        control.signal.throwIfAborted();
        if (!valid) continue;
        if (precisionPlanning && !item.file.startsWith('search:') && !item.file.startsWith('package:')) {
          const match = /^(.+):(\d+)$/.exec(item.file);
          if (match) {
            inspectedPaths.add(match[1]);
            sourceReads.set(match[1], { path: match[1], start_line: Number(match[2]) });
          }
        }
        const reference = referencedSource.find(entry => entry.key === item.file);
        if (reference) {
          reference.text = item.content;
          inspectedSource.set(item.file, item.content);
        } else if (!priorEvidence?.some(entry => entry.file === item.file && entry.content === item.content)) {
          verifiedPlanEvidence.push(item);
          if (!inspectedSource.has(item.file)) inspectedSource.set(item.file, item.content);
        }
      }
      const readHeader: AgentTool = { name: 'read_selected_header', label: '读取所选库包头文件',
        description: 'Read a focused range (default 30, up to 100 lines) of a frozen selected package header, verifying its content digest. Search for a symbol or type first; request more lines when necessary.',
        parameters: Type.Object({ asset_id: Type.String({ minLength: 1, maxLength: 64 }), path: Type.String({ minLength: 1, maxLength: 500 }),
          start_line: Type.Optional(Type.Integer({ minimum: 1 })), line_count: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }),
        execute: async (_id, value) => {
          const { asset_id: assetId, path: file, start_line: startLine = 1, line_count: lineCount = 30 } = value as { asset_id: string; path: string; start_line?: number; line_count?: number };
          const { lines, digest } = loadSelectedHeader(assetId, file);
          const excerpt = lines.slice(startLine - 1, startLine - 1 + lineCount).join('\n').slice(0, 8000);
          const key = `package:${assetId}/${file}:${startLine}`;
          inspectedSource.set(key, excerpt);
          if ((precisionPlanning || fixedPrecisionDraft) && excerpt) saveCheckpoint();
          return { content: [{ type: 'text', text: `Evidence key: ${key}\nLines starting at ${startLine} of ${lines.length}\n${excerpt.split('\n').map((line, i) => `${startLine + i}: ${line}`).join('\n')}` }], details: { sha256: digest } };
        } };
      const searchHeader: AgentTool = { name: 'search_selected_header', label: '搜索所选库包头文件',
        description: 'Find literal text in one verified selected header. Use the returned line number with read_selected_header to inspect a declaration.',
        parameters: Type.Object({ asset_id: Type.String({ minLength: 1, maxLength: 64 }), path: Type.String({ minLength: 1, maxLength: 500 }),
          text: Type.String({ minLength: 1, maxLength: 200 }) }),
        execute: async (_id, value) => {
          const { asset_id: assetId, path: file, text } = value as { asset_id: string; path: string; text: string };
          const { lines, digest } = loadSelectedHeader(assetId, file);
          const matches: string[] = [];
          for (const [index, line] of lines.entries()) {
            if (line.includes(text)) matches.push(`${index + 1}: ${line.slice(0, 360)}`);
            if (matches.length >= 20) break;
          }
          const result = matches.join('\n') || 'No matching header line.';
          rememberSearch(`search:header:${JSON.stringify({ asset_id: assetId, path: file, text })}`, result);
          if (precisionPlanning || fixedPrecisionDraft) saveCheckpoint();
          return { content: [{ type: 'text', text: result }], details: { sha256: digest } };
        } };
      // Supply only literal declarations verified against frozen files. This is navigation
      // evidence, not proof of ABI compatibility or behavioral semantics.
      const focusedTypes: Array<{ role: string; file: string; sha256?: string; name: string; line: number; declaration: string }> = [];
      const typeEvidenceWarnings: string[] = [];
      if (planning && precisionEvidence) {
        for (const selected of precisionEvidence.packages) {
          const signatures = selected.declarations.flatMap(item => item.declaration ? [item.declaration] : []);
          if (!signatures.length) continue;
          for (const file of selectedPackage(selected.asset_id).files.filter(item => /\.(?:h|hh|hpp|hxx)$/i.test(item.path))) {
            try {
              const { lines, digest } = loadSelectedHeader(selected.asset_id, file.path);
              for (const item of focusedTypeDeclarations(lines.join('\n'), signatures))
                focusedTypes.push({ role: selected.role, file: `package:${selected.asset_id}/${file.path}`, sha256: digest, ...item });
            } catch (error) { typeEvidenceWarnings.push(`${selected.asset_id}/${file.path}: ${(error as Error).message}`); }
          }
        }
        if (canReadSource) {
          const signature = new RegExp(`(?:^|\\n)[^\\n;{}]*\\b${draft.function_name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\([^;{}]*\\)\\s*;`, 'g');
          const signatures = excerpts.flatMap(item => [...item.content.matchAll(signature)].map(match => match[0]));
          const tokens = [...new Set(signatures.flatMap(item => item.match(/[A-Za-z_]\w*/g) ?? []))]
            .filter(item => !['const', 'volatile', 'restrict', 'struct', 'enum', 'int', 'char', 'short', 'long', 'float', 'double', 'void', 'unsigned', 'signed'].includes(item) && item !== draft.function_name);
          const sourceTypeFiles = new Set(excerpts.map(item => item.file));
          if (tokens.length) {
            try {
              const pattern = `(typedef[^;]*|^[[:space:]]*}[[:space:]]*)\\b(${tokens.join('|')})[[:space:]]*(\\[[^]]*\\])?[[:space:]]*;`;
              const found = await git(['grep', '-l', '-E', pattern, sourceCommit!, '--', '*.h', '*.hpp', '*.hh', '*.hxx']);
              for (const item of found.split(/\r?\n/).filter(Boolean)) sourceTypeFiles.add(item.slice(item.indexOf(':') + 1));
            } catch (error) { if ((error as { code?: number }).code !== 1) typeEvidenceWarnings.push(`source type search: ${(error as Error).message}`); }
          }
          for (const file of sourceTypeFiles) {
            try {
              const text = await git(['show', `${sourceCommit}:${sourcePath(file)}`]);
              for (const item of focusedTypeDeclarations(text, signatures)) focusedTypes.push({ role: 'candidate', file, ...item });
            } catch (error) { typeEvidenceWarnings.push(`${file}: ${(error as Error).message}`); }
          }
        }
      }
      const readDraftFile: AgentTool = { name: 'read_generated_test_file', label: '查看生成的测试文件',
        description: 'Read a numbered excerpt from the generated test. Set line_count when you need a whole helper or a larger portion (up to 600 lines). Use revision=original to inspect the unchanged failed test.',
        parameters: Type.Object({ path: Type.String({ minLength: 1, maxLength: 500 }), start_line: Type.Optional(Type.Integer({ minimum: 1 })),
          line_count: Type.Optional(Type.Integer({ minimum: 1, maximum: 600 })),
          revision: Type.Optional(Type.Union([Type.Literal('current'), Type.Literal('original')])) }),
        execute: async (_id, value) => {
          const { path: file, start_line: start = 1, line_count: count = 80, revision = 'current' } = value as { path: string; start_line?: number; line_count?: number; revision?: 'current' | 'original' };
          if (revision === 'original' && !repairExecution) throw new Error('Original failed revision is available only during a repair.');
          const current = revision === 'original' ? draft.supporting_files.find(item => item.path === file) : workingFiles.get(file);
          if (!current) throw new Error(`No generated draft file ${file}; available: ${[...workingFiles.keys()].join(', ')}`);
          const lines = current.content.split('\n');
          const sha256 = createHash('sha256').update(current.content).digest('hex');
          if (start > lines.length) throw new Error(`${file} has ${lines.length} lines; requested line ${start}.`);
          const page = numberedTestExcerpt(lines, start, count);
          return { content: [{ type: 'text', text: `File ${file}; revision ${revision}; SHA-256 ${sha256}; total lines ${lines.length}; excerpt lines ${start}-${page.last_line}\n${page.excerpt}` }], details: { sha256, revision } };
        } };
      const writeDraftFile: AgentTool = { name: 'write_generated_test_file', label: '分段编写测试文件',
        description: 'Create a new unsaved support/ file or append the next small code chunk. For append provide the SHA-256 returned by the preceding write or read. File drafts are checkpointed, not executed or approved; submit_validation_draft only after all required files are complete.',
        parameters: Type.Object({ path: Type.String({ minLength: 1, maxLength: 500 }),
          mode: Type.Union([Type.Literal('create'), Type.Literal('append')]), content: Type.String({ minLength: 1, maxLength: 12000 }),
          expected_sha256: Type.Optional(Type.String({ minLength: 64, maxLength: 64 })) }),
        execute: async (_id, value) => {
          if (diagnosticUncertain) throw new Error('A diagnostic execution is unconfirmed; no test changes can be made.');
          const part = value as { path: string; mode: 'create' | 'append'; content: string; expected_sha256?: string };
          if (part.path === 'support/corepilot_test.py') throw new Error('The platform protocol is provided by CorePilot and cannot be replaced.');
          const current = workingFiles.get(part.path);
          if (part.mode === 'create' && current) throw new Error('File already exists. Read it before applying a targeted edit or appending with its SHA-256.');
          if (part.mode === 'append' && (!current || !part.expected_sha256 || sha(current.content) !== part.expected_sha256)) {
            throw new Error('Append was not applied: read the current file and supply its exact SHA-256.');
          }
          const combined = new Map(workingFiles);
          combined.set(part.path, { path: part.path, content: (current?.content ?? '') + part.content });
          const checked = parseSupportingFiles([...combined.values()]);
          for (const file of checked) workingFiles.set(file.path, file);
          saveCheckpoint();
          const written = workingFiles.get(part.path)!;
          const sha256 = sha(written.content);
          control.progress('CHECKING_CODE', `模型已暂存测试文件 ${part.path}，正在继续编写`);
          return { content: [{ type: 'text', text: `Draft ${part.path} ${part.mode} saved; SHA-256 ${sha256}; ${written.content.length} characters. Append remaining code using this SHA-256, or submit the finished draft.` }], details: { sha256 } };
        } };
      const searchDraftFile: AgentTool = { name: 'search_generated_test_file', label: '搜索生成的测试文件',
        description: 'Search literal text in an unsaved test file and return matching line numbers with surrounding lines. Use it to locate failed case IDs or the helper mentioned in the error.',
        parameters: Type.Object({ path: Type.String({ minLength: 1, maxLength: 500 }), text: Type.String({ minLength: 1, maxLength: 200 }) }),
        execute: async (_id, value) => {
          const { path: file, text: query } = value as { path: string; text: string };
          const current = workingFiles.get(file);
          if (!current) throw new Error(`No generated draft file ${file}; available: ${[...workingFiles.keys()].join(', ')}`);
          const lines = current.content.split('\n'), matches: number[] = [];
          for (let i = 0; i < lines.length && matches.length < 15; i++) if (lines[i].includes(query)) matches.push(i);
          const sha256 = createHash('sha256').update(current.content).digest('hex');
          const snippets = matches.map(i => lines.slice(Math.max(0, i - 2), i + 3).map((line, index) => `${Math.max(0, i - 2) + index + 1}: ${line}`).join('\n')).join('\n---\n');
          return { content: [{ type: 'text', text: `File ${file}; SHA-256 ${sha256}; query ${JSON.stringify(query)}; ${matches.length ? `${matches.length} match(es)` : 'no matches'}\n${snippets}`.slice(0, 12000) }], details: { sha256, lines: matches.map(i => i + 1) } };
        } };
      const editDraftFile: AgentTool = { name: 'edit_generated_test_file', label: '修改生成的测试文件',
        description: 'Apply a unique exact text replacement to an unsaved test file. Use read_generated_test_file to inspect errors; then submit_validation_draft without resending the whole file.',
        parameters: Type.Object({ path: Type.String({ minLength: 1, maxLength: 500 }), old_text: Type.String({ minLength: 8, maxLength: 8000 }), new_text: Type.String({ maxLength: 12000 }) }),
        execute: async (_id, value) => {
          if (diagnosticUncertain) throw new Error('A diagnostic execution is unconfirmed; no test changes can be made.');
          for (const file of parseSupportingFiles(applyRepairEdits([...workingFiles.values()], [value]))) workingFiles.set(file.path, file);
          saveCheckpoint();
          const edited = workingFiles.get((value as { path: string }).path)!;
          const sha256 = createHash('sha256').update(edited.content).digest('hex');
          control.progress('CHECKING_CODE', '模型正在修复生成的测试程序');
          try {
            await checkGeneratedPython([...workingFiles.values()], scope === 'correctness' ? undefined : { timing_scope: draft.test_plan.timing_scope,
              parameter_names: [...new Set(draft.workloads.flatMap(item => Object.keys(item.parameters)))] });
            return { content: [{ type: 'text', text: `Edit applied to unsaved draft. Current SHA-256 ${sha256}; subsequent line numbers may have changed. Python checks pass; submit the draft or inspect the updated file before another edit.` }], details: { sha256 } };
          } catch (error) {
            return { content: [{ type: 'text', text: `Edit applied to unsaved draft; further checks are required: ${(error as Error).message.slice(0, 3000)}` }], details: {} };
          }
        } };
      const replaceDraftFileLines: AgentTool = { name: 'replace_generated_test_lines', label: '按行修复测试文件',
        description: 'Replace a bounded line range in an unsaved generated file. First read_generated_test_file and use its SHA-256; the digest prevents editing a changed file.',
        parameters: Type.Object({ path: Type.String({ minLength: 1, maxLength: 500 }), start_line: Type.Integer({ minimum: 1 }), end_line: Type.Integer({ minimum: 1 }), expected_sha256: Type.String({ minLength: 64, maxLength: 64 }), replacement: Type.String({ maxLength: 200_000 }) }),
        execute: async (_id, value) => {
          if (diagnosticUncertain) throw new Error('A diagnostic execution is unconfirmed; no test changes can be made.');
          const edit = value as Parameters<typeof replaceDraftLines>[1];
          try { for (const file of parseSupportingFiles(replaceDraftLines([...workingFiles.values()], edit))) workingFiles.set(file.path, file); }
          catch (error) {
            const current = workingFiles.get(edit.path);
            if (!current || !(error as Error).message.includes('changed since')) throw error;
            const sha256 = createHash('sha256').update(current.content).digest('hex');
            const lines = current.content.split('\n');
            const start = Math.max(1, edit.start_line - 3), end = Math.min(lines.length, edit.end_line + 3, start + 79);
            return { content: [{ type: 'text', text: `Edit NOT applied: the file changed. Current SHA-256 ${sha256}; inspect these current lines before retrying because line numbers may have shifted:\n${lines.slice(start - 1, end).map((line, index) => `${start + index}: ${line}`).join('\n').slice(0, 12000)}` }], details: { sha256, applied: false } };
          }
          saveCheckpoint();
          const sha256 = createHash('sha256').update(workingFiles.get(edit.path)!.content).digest('hex');
          control.progress('CHECKING_CODE', '模型正在按行修复生成的测试程序');
          try {
            await checkGeneratedPython([...workingFiles.values()], scope === 'correctness' ? undefined : { timing_scope: draft.test_plan.timing_scope,
              parameter_names: [...new Set(draft.workloads.flatMap(item => Object.keys(item.parameters)))] });
            return { content: [{ type: 'text', text: `Line edit applied to the unsaved draft. Current SHA-256 ${sha256}; subsequent line numbers may have changed. Python checks pass; submit the draft or inspect the updated file before another edit.` }], details: { sha256, applied: true } };
          } catch (error) { return { content: [{ type: 'text', text: `Line edit applied; further checks are required: ${(error as Error).message.slice(0, 3000)}` }], details: {} }; }
        } };
      const relatedDraft = (mappingId: string) => {
        const related = relatedTests.find(item => item.mapping_id === mappingId);
        if (!related) throw new Error('The requested test is not in this group.');
        const saved = this.get(project, related.plan.package_id, related.plan.package_version, related.plan.target_id);
        if (saved.function_name !== related.function_name || saved.evaluator_digest !== related.evaluator_digest) throw new Error('The related test changed; do not reuse it.');
        return saved;
      };
      const reusableHelper = (file: ValidationSourceFile) =>
        /^support\/(?:[^/]+\/)*[^/]+\.py$/.test(file.path) &&
        !['support/corepilot_test.py', 'support/test-correctness.py', 'support/test-performance.py'].includes(file.path);
      const reuseHelpers: AgentTool = {
        name: 'reuse_related_precision_helpers', label: '复用同组测试辅助代码',
        description: 'Copy selected verified same-group Python helpers into this unsaved draft. The current interface still needs its own entrypoint and independently checked reference.',
        parameters: Type.Object({ mapping_id: Type.String(), paths: Type.Array(Type.String(), { minItems: 1, maxItems: 12, uniqueItems: true }) }),
        execute: async (_id, value) => {
          const request = value as { mapping_id: string; paths: string[] };
          const saved = relatedDraft(request.mapping_id);
          const helpers = request.paths.map(filePath => {
            const file = saved.supporting_files.find(item => item.path === filePath && reusableHelper(item));
            if (!file) throw new Error(`No reusable helper at ${filePath}.`);
            const existing = workingFiles.get(filePath);
            if (existing && existing.content !== file.content) throw new Error(`The current draft already has different content at ${filePath}.`);
            return file;
          });
          if (helpers.every(file => workingFiles.has(file.path))) throw new Error('These helpers are already in the current draft. Implement or edit the current entrypoint.');
          const combined = new Map(workingFiles);
          for (const file of helpers) combined.set(file.path, file);
          for (const file of parseSupportingFiles([...combined.values()])) workingFiles.set(file.path, file);
          saveCheckpoint();
          return { content: [{ type: 'text', text: `Helpers copied into the unsaved draft: ${request.paths.join(', ')}` }], details: {} };
        },
      };
      const relatedTools: AgentTool[] = relatedTests.length ? [
        { name: 'read_related_precision_plan', label: '查看同组测试方案',
          description: 'Read a verified same-group test plan and available helper filenames. Reuse common setup and input strategies. Confirm the current ABI, reference, and tolerance independently.',
          parameters: Type.Object({ mapping_id: Type.String(), case_offset: Type.Optional(Type.Integer({ minimum: 0 })) }),
          execute: async (_id, value) => {
            const request = value as { mapping_id: string; case_offset?: number };
            const saved = relatedDraft(request.mapping_id), offset = request.case_offset ?? 0;
            return { content: [{ type: 'text', text: JSON.stringify({ function_name: saved.function_name,
              cases: saved.cases.slice(offset, offset + 4), next_case_offset: offset + 4 < saved.cases.length ? offset + 4 : null,
              reference: saved.oracle_description, tolerance: { rule: saved.tolerance_rule, absolute: saved.tolerance_absolute, relative: saved.tolerance_relative },
              files: saved.supporting_files.filter(file => file.path !== 'support/corepilot_test.py').map(file => file.path),
              reusable_helpers: saved.supporting_files.filter(reusableHelper).map(file => file.path) }) }], details: {} };
          } },
        { name: 'read_related_precision_test', label: '读取同组测试程序', description: 'Read a saved same-group test draft by mapping_id and file path. Reuse is optional; verify this interface independently.',
          parameters: Type.Object({ mapping_id: Type.String(), path: Type.String(), start_line: Type.Optional(Type.Integer({ minimum: 1 })) }),
          execute: async (_id, value) => {
            const request = value as { mapping_id: string; path: string; start_line?: number };
            const saved = relatedDraft(request.mapping_id);
            const file = saved.supporting_files.find(item => item.path === request.path);
            if (!file) throw new Error(`No such test file. Available: ${saved.supporting_files.map(item => item.path).join(', ')}`);
            const lines = file.content.split('\n'), start = request.start_line ?? 1;
            return { content: [{ type: 'text', text: lines.slice(start - 1, start + 79).map((line, index) => `${start + index}: ${line}`).join('\n').slice(0, 12000) }], details: { evaluator_digest: saved.evaluator_digest, total_lines: lines.length } };
          } },
      ] : [];
      const helperTools = !planning && !repairExecution && relatedTests.length ? [reuseHelpers] : [];
      const readProtocol: AgentTool = {
        name: 'read_test_protocol', label: '查看测试协议',
        description: 'Read a focused range of the supplied TestContext implementation. Previously inspected lines are retained; request a new range when needed.',
        parameters: Type.Object({ start_line: Type.Optional(Type.Integer({ minimum: 1 })), line_count: Type.Optional(Type.Integer({ minimum: 1, maximum: 80 })) }, { additionalProperties: false }),
        execute: async (_id, value) => {
          const { start_line: start = 1, line_count: count = fixedPrecisionDraft ? 30 : 79 } = value as { start_line?: number; line_count?: number };
          const excerpt = protocolLines.slice(start - 1, start - 1 + count).map((line, index) => [start + index, line] as const);
          if (!excerpt.length) return { content: [{ type: 'text', text: 'No matching test protocol lines in this range.' }], details: { total_lines: protocolLines.length } };
          const fresh = fixedPrecisionDraft ? excerpt.filter(([line]) => !inspectedProtocol.has(line)) : excerpt;
          if (fixedPrecisionDraft && fresh.length) {
            fresh.forEach(([line, text]) => inspectedProtocol.set(line, text));
            saveCheckpoint();
          }
          return { content: [{ type: 'text', text: fresh.length ? fresh.map(([line, text]) => `${line}: ${text}`).join('\n')
            : 'This protocol range was already inspected and is retained. Request a genuinely new range or continue drafting.' }],
            details: { total_lines: protocolLines.length, new_lines: fresh.length } };
        },
      };
      const searchProtocol: AgentTool = {
        name: 'search_test_protocol', label: '搜索测试协议',
        description: 'Find a literal method or field in TestContext and return short surrounding excerpts.',
        parameters: Type.Object({ text: Type.String({ minLength: 1, maxLength: 200 }) }, { additionalProperties: false }),
        execute: async (_id, value) => {
          const query = (value as { text: string }).text;
          if (!query.trim()) throw new Error('Provide a non-empty literal protocol search.');
          const matches = protocolLines.flatMap((line, index) => line.includes(query) ? [index] : []).slice(0, 8);
          if (!matches.length) return { content: [{ type: 'text', text: 'No matching test protocol lines.' }], details: { total_lines: protocolLines.length } };
          const indices = [...new Set(matches.flatMap(index => [index - 1, index, index + 1]).filter(index => index >= 0 && index < protocolLines.length))].sort((a, b) => a - b);
          const fresh = fixedPrecisionDraft ? indices.filter(index => !inspectedProtocol.has(index + 1)) : indices;
          if (fixedPrecisionDraft && fresh.length) {
            fresh.forEach(index => inspectedProtocol.set(index + 1, protocolLines[index]));
            saveCheckpoint();
          }
          return { content: [{ type: 'text', text: fresh.length ? fresh.map(index => `${index + 1}: ${protocolLines[index]}`).join('\n')
            : `Matching lines ${matches.map(index => index + 1).join(', ')} were already inspected and are retained.` }],
            details: { total_lines: protocolLines.length, new_lines: fresh.length } };
        },
      };
      const evidenceTools = repairRecords ? [repairRecords] : [];
      if (historyReader) evidenceTools.push(historyReader);
      const registerEvidence: AgentTool = {
        name: 'register_repair_evidence', label: '核对修复引文',
        description: 'Record source and original test quotations using the absolute line numbers shown by the read tools. Saved-plan quotations start at line 1.',
        parameters: Type.Object({ source_key: Type.String(), source_first: Type.Integer({ minimum: 1 }), source_last: Type.Integer({ minimum: 1 }),
          test_path: Type.String(), test_first: Type.Integer({ minimum: 1 }), test_last: Type.Integer({ minimum: 1 }), explanation: Type.String({ minLength: 8, maxLength: 4000 }) }),
        execute: async (_id, value) => {
          const ref = value as { source_key: string; source_first: number; source_last: number; test_path: string; test_first: number; test_last: number; explanation: string };
          const source = inspectedSource.get(ref.source_key);
          if (!source || ref.source_key.startsWith('search:')) throw new Error('Read the source or use a supplied saved-plan key before citing it.');
          const file = draft.supporting_files.find(item => item.path === ref.test_path);
          if (!file) throw new Error('The test path is not part of the unchanged failed draft.');
          const quote = (label: string, text: string, start: number, first: number, last: number) => {
            const lines = text.split('\n');
            const end = start + lines.length - 1;
            if (first < start || last < first || last > end) throw new Error(`${label}: requested lines ${first}-${last}, available lines ${start}-${end}.`);
            return lines.slice(first - start, last - start + 1).join('\n');
          };
          const sourceStart = Number(/:(\d+)$/.exec(ref.source_key)?.[1] ?? 1);
          const evidence = { source_key: ref.source_key, source_quote: quote(ref.source_key, source, sourceStart, ref.source_first, ref.source_last),
            test_path: ref.test_path, test_quote: quote(file.path, file.content, 1, ref.test_first, ref.test_last), explanation: ref.explanation };
          verifyNumericalRepairEvidence(evidence, inspectedSource, draft.supporting_files);
          workingProposal.repair_evidence = evidence;
          saveCheckpoint();
          return { content: [{ type: 'text', text: 'Evidence saved. After editing, call submit_validation_draft with status ready. Omit any files and evidence already recorded.' }], details: {} };
        },
      };
      if (numericalRepair) evidenceTools.push(registerEvidence);
      const editPlanCases: AgentTool = {
        name: 'edit_correctness_plan_cases', label: '修改方案用例',
        description: 'Checkpoint one to three concise new cases at a time with add_cases (maximum 12), or edit only named retained cases. Earlier batches remain unchanged. This is an unapproved draft; submit_correctness_plan completes validation.',
        parameters: correctnessCaseEditsSchema,
        execute: async (_id, value) => {
          const { edits = [], add_cases: additions = [] } = value as { edits?: CorrectnessCaseEdit[]; add_cases?: CorrectnessCaseAddition[] };
          const savedCases = draft.cases.filter(item => item.case_id !== 'review-required');
          if (savedCases.length && additions.length) throw new Error('Saved correctness cases are fixed; edit their missing recipes instead of adding cases.');
          if (savedCases.length && edits.some(edit => edit.new_case_id !== undefined || edit.set_parameters !== undefined || edit.remove_parameters !== undefined ||
              (edit.input_generation !== undefined && !!savedCases.find(item => item.case_id === edit.case_id)?.input_generation))) {
            throw new Error('Saved correctness cases are fixed; only a missing input recipe may be proposed.');
          }
          const base = Array.isArray(workingProposal.cases) || !savedCases.length ? workingProposal : { ...workingProposal, cases: savedCases };
          workingProposal = editCorrectnessPlanCases(base, edits, additions);
          saveCheckpoint();
          const count = (workingProposal.cases as unknown[]).length;
          control.progress('MODEL_SYNTHESIS', `已暂存 ${count} 个方案用例，等待继续或提交`);
          return { content: [{ type: 'text', text: `Edits retained as an unapproved draft: ${count} cases. Add the next small batch if needed; then submit_correctness_plan with status and remaining fields, without resending retained cases.` }],
            details: { edited_cases: edits.length, added_cases: additions.length, retained_cases: count } };
        },
      };
      const selectedHeaderTools = precisionEvidence ? [listHeaders, readHeader, searchHeader] : [];
      const contextLookupTools = [...(canReadSource ? [readSource, searchSource, listSourceFiles] : []), ...selectedHeaderTools,
        ...relatedTools, readProtocol, searchProtocol];
      const readToolNames = [readSource.name, searchSource.name, listSourceFiles.name, readProtocol.name, searchProtocol.name, ...selectedHeaderTools.map(tool => tool.name),
        ...(repairRecords ? [repairRecords.name] : []),
        ...(historyReader ? [historyReader.name] : []),
        ...relatedTools.map(tool => tool.name), ...(fixedPrecisionDraft ? ['request_test_context'] : [])];
      const tool: AgentTool = { name: planning ? 'submit_correctness_plan' : 'submit_validation_draft', label: planning ? '提交正确性方案建议' : '提交测试代码草稿', description: planning ? 'Propose correctness inputs, reference and tolerance for human review; never save or qualify.' : fixedPrecisionDraft ? 'Implement the fixed correctness plan. The retained files must include support/test-correctness.py, even when it calls native helpers. Submit without resending files if the retained draft is compatible.' : 'Submit a reviewable correctness and benchmark draft, never a qualification decision.',
        ...(planning ? { prepareArguments: (raw: unknown) => {
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw as never;
          const fields = { ...raw as Record<string, unknown> };
          const nested = fields.tolerance;
          if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
            const { rule, absolute, relative } = nested as Record<string, unknown>;
            if (rule !== undefined) fields.tolerance_rule ??= rule;
            if (absolute !== undefined) fields.tolerance_absolute ??= absolute;
            if (relative !== undefined) fields.tolerance_relative ??= relative;
          }
          // Pi validates the complete arguments after this hook. Keep the model's
          // explicit draft even when one field fails that validation.
          if (['ready', 'needs_input'].includes(String(workingProposal.status)) &&
              fields.status !== undefined && fields.status !== workingProposal.status) workingProposal = {};
          for (const name of Object.keys(correctnessPlanToolSchema.properties)) {
            if (fields[name] !== undefined) workingProposal[name] = fields[name];
          }
          const value = { ...workingProposal };
          if (value.status === 'needs_input') { value.cases ??= []; value.tolerance_absolute ??= 0; value.tolerance_relative ??= 0; }
          else {
            if (!Array.isArray(value.cases) && draft.cases.some(item => item.case_id !== 'review-required')) value.cases = draft.cases.filter(item => item.case_id !== 'review-required');
            if (!/UNKNOWN_REVIEW_REQUIRED/i.test(draft.tolerance_rule)) { value.tolerance_absolute ??= draft.tolerance_absolute; value.tolerance_relative ??= draft.tolerance_relative; }
          }
          for (const field of ['tolerance_absolute', 'tolerance_relative']) {
            const candidate = value[field];
            if (typeof candidate === 'string' && /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(candidate.trim())) value[field] = Number(candidate);
          }
          return value as never;
        } } : { prepareArguments: (raw: unknown) => {
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw as never;
          const value = { ...raw as Record<string, unknown> };
          // Clearing an unsaved optional field must not require abandoning the
          // already retained code or alter any quality plan saved by the user.
          if (value.quality === null) { delete workingProposal.quality; delete value.quality; }
          // A code-bearing submission without an explicit status is a draft,
          // not a test pass. All normal plan and code checks still apply.
          if (value.status === undefined && value.blockers === undefined &&
              (typeof value.correctness_script === 'string' || typeof value.performance_script === 'string' ||
                Array.isArray(value.supporting_files) && value.supporting_files.length > 0 ||
                Array.isArray(value.supporting_file_edits) && value.supporting_file_edits.length > 0)) value.status = 'ready';
          return value as never;
        } }),
        parameters: planning ? Type.Partial(correctnessPlanToolSchema) : Type.Object({
          status: Type.Union([Type.Literal('ready'), Type.Literal('needs_input')]),
          blockers: Type.Optional(Type.Array(Type.String())),
          ...(scope !== 'performance' ? { correctness_script: Type.Optional(Type.String()) } : {}),
          ...(scope !== 'correctness' ? { performance_script: Type.Optional(Type.String()) } : {}),
          setup_script: Type.Optional(Type.String()),
          supporting_files: Type.Optional(Type.Array(Type.Object({ path: Type.String(), content: Type.String() }))),
          ...(repairExecution ? { supporting_file_edits: Type.Optional(Type.Array(Type.Object({ path: Type.String(), old_text: Type.String(), new_text: Type.String() }))) } : {}),
          ...(scope !== 'performance' ? generatedCorrectnessSchema : {}),
          ...(scope !== 'correctness' ? generatedPerformanceSchema : {}),
          generation_notes: Type.Optional(Type.String()),
          ...(numericalRepair ? { repair_evidence: Type.Optional(Type.Object({ source_key: Type.String(), source_quote: Type.String(), test_path: Type.String(), test_quote: Type.String(), explanation: Type.String() })) } : {}),
          quality: Type.Optional(Type.Unknown()),
        }),
        execute: async (_id, value) => {
          const proposed = { ...workingProposal, ...value as Record<string, unknown> };
          control.progress('CHECKING_CODE', '正在检查生成内容与测试协议');
          if (planning && !validCorrectnessProposal(proposed)) throw new Error(`Incomplete correctness plan: ${JSON.stringify(Errors(correctnessPlanToolSchema, proposed))}. Retained fields remain available for correction.`);
          if (proposed.status === 'needs_input') {
            needsInput = Array.isArray(proposed.blockers) ? proposed.blockers.filter((item): item is string => typeof item === 'string' && !!item.trim()).slice(0, 12) : [];
            if (!needsInput.length) throw new Error('needs_input must identify specific missing evidence or inputs');
            return { content: [{ type: 'text', text: 'Missing inputs recorded; no executable code or PASS has been accepted.' }], details: {} };
          }
          if (diagnosticUncertain) throw new Error('A diagnostic execution is unconfirmed; no test changes can be submitted until the original Runner task is reconciled.');
          if (planning) {
            const conditions = generatedCorrectnessConditions(draft, proposed);
            if (Array.isArray(conditions.cases) && conditions.cases.some(item => item.case_id === 'review-required')) {
              throw new Error('case_id "review-required" is a reserved placeholder, not a fixed user case. Rename the proposed case with edit_correctness_plan_cases, preserving its parameters and input recipe; the other proposed cases are retained.');
            }
            if (typeof conditions.tolerance_rule !== 'string' || !conditions.tolerance_rule.trim() || /UNKNOWN_REVIEW_REQUIRED/i.test(conditions.tolerance_rule)) {
              throw new Error('Fill tolerance_rule with the actual error formula and include finite nonnegative tolerance_absolute and tolerance_relative. The existing UNKNOWN_REVIEW_REQUIRED value is a placeholder. Keep the other submitted fields.');
            }
            if (reviseOracle) {
              if (typeof proposed.oracle_description !== 'string' || !proposed.oracle_description.trim()) throw new Error('Explicit reference revision requires a complete proposed oracle_description.');
              conditions.oracle_description = proposed.oracle_description;
            }
            const edit = parsedEdit({ ...draft, source: 'ai', expected_digest: draft.evaluator_digest, ...conditions });
            const missing = validationGenerationBlockers({ ...draft, ...edit }, 'correctness');
            if (missing.length) throw new Error(missing.join('；'));
            const expanded = expandValidationInputs(edit.cases, draft.test_plan);
            const commands = 2 + expanded.length + expandValidationInputs(draft.workloads, draft.test_plan).length * 2 * (draft.test_plan.sampling.warmup_count + draft.test_plan.sampling.sample_count);
            if (commands > 2048) throw new Error('Propose fewer correctness cases to stay within the 2048-command execution limit');
            const packageEvidence = new Set<string>();
            for (const item of precisionEvidence?.packages ?? []) {
              if (item.role === 'candidate') for (const header of item.declarations) packageEvidence.add(header.evidence_id);
            }
            if (selection?.candidate_asset_id) for (const inspected of inspectedSource.keys()) {
              const prefix = `package:${selection.candidate_asset_id}/`;
              if (inspected.startsWith(prefix)) packageEvidence.add(inspected.slice(0, inspected.lastIndexOf(':')));
            }
            const evidenceFiles = Array.isArray(proposed.evidence_files) ? proposed.evidence_files.filter((item): item is string =>
              typeof item === 'string' && (packageEvidence.has(item) || (!selection?.candidate_asset_id &&
                (inspectedPaths.has(item) || excerpts.some(e => e.file === item && !e.content.startsWith('Unavailable')))))) : [];
            if (!evidenceFiles.length) throw new Error('Cite at least one supplied source evidence file for the proposed API semantics');
            const citedReads = evidenceFiles.flatMap(file => sourceReads.get(file) ?? []).slice(0, 4);
            if (!String(proposed.summary ?? '').trim() || !String(proposed.rationale ?? '').trim()) throw new Error('Include a readable summary and a rationale for the independent reference and tolerance');
            proposedPlan = { kind: 'CORRECTNESS_PLAN', expected_digest: draft.evaluator_digest, source_commit: sourceCommit,
              summary: content(proposed.summary, 'summary', 2000), cases: edit.cases, oracle_description: edit.oracle_description,
              tolerance_rule: edit.tolerance_rule, tolerance_absolute: edit.tolerance_absolute, tolerance_relative: edit.tolerance_relative,
              rationale: content(proposed.rationale, 'rationale', 6000), evidence_files: evidenceFiles, ...(citedReads.length ? { source_reads: citedReads } : {}),
              assumptions: Array.isArray(proposed.assumptions) ? proposed.assumptions.slice(0, 16).map(item => content(item, 'assumption', 1000)) : [] };
            return { content: [{ type: 'text', text: 'Reviewable plan collected. No conditions saved, no qualification granted.' }], details: {} };
          }
          workingProposal = Object.fromEntries(Object.entries(proposed).filter(([name]) => name !== 'supporting_files' && name !== 'supporting_file_edits'));
          const code = [proposed.correctness_script, proposed.performance_script, ...((proposed.supporting_files ?? []) as ValidationSourceFile[]).map(item => item.content)].join('\n');
          if (/['"]review_required['"]\s*:\s*(?:True|true)|['"]evaluator_binary_identity['"]\s*:\s*(?:None|null)/.test(code)) {
            throw new Error('Code declares review-required or a missing evaluator identity. Submit needs_input with blockers, or implement an actual reference comparison with valid executable identity.');
          }
          const supporting = new Map(workingFiles);
          if (proposed.supporting_files !== undefined) for (const file of parseSupportingFiles(proposed.supporting_files)) {
            if (file.path === 'support/corepilot_test.py') throw new Error('corepilot_test.py is provided by the platform; implement library/reference logic in test-correctness.py or test-performance.py');
            supporting.set(file.path, file);
          }
          if (repairExecution && proposed.supporting_file_edits !== undefined) {
            if (proposed.supporting_files !== undefined && (!Array.isArray(proposed.supporting_files) || proposed.supporting_files.length > 0)) throw new Error('Use either exact edits or replacement files, not both.');
            try { for (const file of applyRepairEdits([...supporting.values()], proposed.supporting_file_edits)) supporting.set(file.path, file); }
            catch (error) { throw new Error(`${(error as Error).message} Read the file with read_generated_test_file, then use replace_generated_test_lines with the returned SHA-256 instead of guessing an exact text anchor.`); }
            if (/[\u0027\"]review_required[\u0027\"]\s*:\s*(?:True|true)|[\u0027\"]evaluator_binary_identity[\u0027\"]\s*:\s*(?:None|null)/.test([...supporting.values()].map(file => file.content).join('\n'))) throw new Error('Code declares review-required or a missing evaluator identity. Submit needs_input instead.');
          }
          for (const file of supporting.values()) workingFiles.set(file.path, file);
          saveCheckpoint();
          if (repairExecution) {
            if (!hasCorrectnessRepair(draft.supporting_files, [...supporting.values()])) throw new Error('The executable correctness test is unchanged from the failed attempt. Inspect the actual failed file and submit a real repair, or report needs_input.');
          }
          let verifiedRepairEvidence: string | undefined;
          if (numericalRepair) {
            try { verifiedRepairEvidence = verifyNumericalRepairEvidence(proposed.repair_evidence, inspectedSource, draft.supporting_files); }
            catch (error) { throw new Error(`${(error as Error).message} Draft changes retained. Call register_repair_evidence to correct only the evidence, then submit with status ready and without resending files.`); }
          }
          for (const kind of scope === 'both' ? ['correctness', 'performance'] : [scope]) {
            if (!supporting.has(`support/test-${kind}.py`)) throw new Error(`Provide support/test-${kind}.py using the supplied TestContext API. Do not implement protocol plumbing or placeholder scripts.`);
          }
          supporting.set('support/corepilot_test.py', { path: 'support/corepilot_test.py', content: VALIDATION_PYTHON_HARNESS });
          if (scope !== 'correctness' && proposed.setup_script === undefined && supporting.has('support/build-evaluator.sh') && !draft.setup_script.includes('support/build-evaluator.sh')) {
            throw new Error('support/build-evaluator.sh is not the Runner build entrypoint. Provide setup_script that invokes it (or builds the native adapter directly). Runner executes scripts/build-evaluator.sh, generated from setup_script; a supporting file alone will never build the timer.');
          }
          const candidate = parsedEdit({ ...draft, source: 'ai', expected_digest: draft.evaluator_digest,
            ...(scope !== 'performance' ? generatedCorrectnessConditions(codeDraft, proposed) : {}),
            ...(scope !== 'correctness' ? generatedPerformanceConditions(draft, proposed) : {}),
            correctness_script: scope === 'performance' ? draft.correctness_script : generatedTestEntrypoint('correctness'),
            performance_script: scope === 'correctness' ? draft.performance_script : generatedTestEntrypoint('performance'),
            setup_script: proposed.setup_script ?? draft.setup_script, supporting_files: [...supporting.values()],
            generation_notes: verifiedRepairEvidence ? `Numerical failure repair evidence (provenance only): ${verifiedRepairEvidence}\n${String(proposed.generation_notes ?? '')}` : proposed.generation_notes ?? '' });
          if (scope !== 'performance' && !draft.quality && proposed.quality !== undefined) {
            try { candidate.quality = parseValidationQuality(proposed.quality, candidate.cases.map(row => row.case_id)); }
            catch (error) {
              const reason = (error as Error).message;
              delete workingProposal.quality;
              saveCheckpoint(`可选测试辨别力方案无效，未保存：${reason}`);
              throw new Error(`可选测试辨别力方案无效，未保存：${reason}。已保留测试代码和固定方案；可不填写 quality 直接重新提交，或按 schema_version、coverage、probes 正确填写。`);
            }
          }
          try { await checkGeneratedPython([...supporting.values()], scope === 'correctness' ? undefined : { timing_scope: draft.test_plan.timing_scope,
            parameter_names: [...new Set(candidate.workloads.flatMap(item => Object.keys(item.parameters)))] }); }
          catch (error) {
            const message = (error as Error).message;
            saveCheckpoint(message);
            throw new Error(`${message}\nThe unsaved files are retained. Use read_generated_test_file and edit_generated_test_file, then submit without resending complete files.`);
          }
          const missing = validationGenerationBlockers({ ...draft, ...candidate }, scope);
          if (missing.length) throw new Error(`Complete the missing draft correctness conditions alongside the code: ${missing.join('；')}`);
          if (scope !== 'correctness' && /No formal benchmark exists|UNKNOWN_REVIEW_REQUIRED/i.test(candidate.benchmark_description)) throw new Error('Provide a concrete benchmark_description explaining the operation, input recipe, timing scope and seconds-per-call normalization alongside the performance code');
          const expanded = expandValidationInputs(candidate.cases, draft.test_plan);
          const commands = 2 + expanded.length + expandValidationInputs(candidate.workloads, draft.test_plan).length * 2 * (draft.test_plan.sampling.warmup_count + draft.test_plan.sampling.sample_count);
          if (commands > 2048) throw new Error('Generated draft exceeds 2048 commands; use fewer new logical inputs while preserving all saved inputs and settings');
          submitted = candidate;
          return { content: [{ type: 'text', text: 'Reviewable code collected. User-owned conditions preserved. Nothing saved or qualified.' }], details: { expected_digest: draft.evaluator_digest } };
        },
      };
      // A retained code submission can precede turn_end (including interruption during syntax checks).
      const retainedSubmission = fixedPrecisionDraft && checkpoint && !unavailableCheckpointFiles.length &&
        hasCorrectnessRepair(draft.supporting_files, checkpoint.files);
      // This protocol tool was available in both legacy CODE sessions until submission became mandatory.
      const legacyStage = checkpoint?.last_error === `${readProtocol.name}: Tool ${readProtocol.name} not found` ? 'submit' : 'focused';
      const incrementalDraft = !planning && scope === 'correctness' && !repairExecution;
      const fixedDraftEvidence: FixedDraftExploration | undefined = fixedPrecisionDraft || precisionPlanning ? new FixedDraftExploration(
        { reads: [...readToolNames, searchDraftFile.name, readDraftFile.name], submit: tool.name,
          ...(incrementalDraft ? { writes: [writeDraftFile.name, editDraftFile.name, replaceDraftFileLines.name, ...helperTools.map(item => item.name)] } : {}),
          ...(fixedPrecisionDraft ? { focusedReads: contextLookupTools.filter(item => item !== readProtocol && item !== searchProtocol).map(item => item.name), contextRequest: 'request_test_context' } : {}) },
        retainedSubmission ? 'editing' : planning ? checkpoint?.fixed_draft_stage :
          checkpoint?.fixed_draft_stage === 'editing' || checkpoint?.fixed_draft_stage === 'submit' ? checkpoint.fixed_draft_stage :
          checkpoint?.fixed_draft_stage ? 'focused' : checkpoint ? legacyStage : 'focused',
        () => saveCheckpoint(lastToolError), planning ? 'plan' : 'code') : undefined;
      if (precisionPlanning && verifiedPlanEvidence.length) saveCheckpoint();
      const mechanicalRepair = repairExecution && !numericalRepair;
      const location = mechanicalRepair && failureMessage ? failedTestLocation(failureMessage, draft.supporting_files, workingFiles) : undefined;
      let retainedDraftCheck: string | undefined;
      if (mechanicalRepair && checkpoint?.files?.length) {
        try { await checkGeneratedPython([...workingFiles.values()]); }
        catch (error) { retainedDraftCheck = (error as Error).message.slice(0, 3000); }
      }
      const resumedDraftFiles = fixedPrecisionDraft && checkpoint && (retainedSubmission || checkpoint.fixed_draft_stage === 'editing')
        ? [...workingFiles.values()].filter(file => file.path !== 'support/corepilot_test.py') : [];
      const resumedDraftSnapshot = resumedDraftFiles.reduce((size, file) => size + Buffer.byteLength(file.content), 0) <= 48 * 1024
        ? resumedDraftFiles : [];
      const savedDraftAssessment = fixedPrecisionDraft && correctnessPlan && precisionEvidence ? assessSavedValidationDraft({
        draft, plan: correctnessPlan, files: [...workingFiles.values()], platformHelper: VALIDATION_PYTHON_HARNESS,
        checkpoint: !!checkpoint, selectedCandidate: precisionEvidence.packages.find(item => item.role === 'candidate')?.function_name ?? draft.function_name,
        selectedBaselines: precisionEvidence.packages.filter(item => item.role === 'baseline').map(item => ({ function_name: item.function_name, package_sha256: item.package_sha256 })),
      }) : undefined;
      let remainingDraftBytes = 48 * 1024;
      const currentDraftFiles = fixedPrecisionDraft ? [...workingFiles.values()]
        .filter(file => !['support/corepilot_test.py', 'support/test-performance.py', 'support/perf_timer.c'].includes(file.path))
        .sort((a, b) => {
          const priority = (name: string) => name === 'support/test-correctness.py' ? 0 : name === 'support/test_inputs.py' ? 1 : 2;
          return priority(a.path) - priority(b.path);
        }).map(file => {
          const bytes = Buffer.byteLength(file.content), include = bytes <= remainingDraftBytes;
          if (include) remainingDraftBytes -= bytes;
          return { path: file.path, bytes, sha256: sha(file.content),
            provenance: draft.supporting_files.find(saved => saved.path === file.path)?.content === file.content ? 'saved_evaluator' : checkpoint ? 'checkpoint_changed' : 'current_draft',
            ...(include ? { content: file.content } : { content_omitted: 'Read a specific range with read_generated_test_file.' }) };
        }) : [];
      const prompt = JSON.stringify({ function_name: draft.function_name,
          ...(unavailableCheckpointFiles.length ? { unavailable_checkpoint_files: { paths: unavailableCheckpointFiles,
            instruction: 'The prior checkpoint contains conversation-compaction placeholders, not code. Recreate these missing files from the fixed plan; do not copy the placeholders. Other retained files remain available.' } } : {}),
          ...(rejectedOptionalQuality ? { rejected_optional_quality: `The unsaved optional quality proposal was invalid and has been discarded: ${rejectedOptionalQuality}. Existing saved quality is unchanged. Omit quality when resubmitting, or supply a valid schema_version/coverage/probes object.` } : {}),
          ...(retainedDraftCheck ? { retained_draft_check: retainedDraftCheck } : {}),
          ...(historyReader ? { historical_test_recovery: 'If a helper was shortened or lost in an earlier repair, compare it using read_repair_history_test. In the focused turn, request that history through request_repair_context to open the reader. Check the old helper against the saved cases and current code before applying a targeted draft edit.' } : {}),
          ...(failedInputs?.length ? { failed_saved_inputs: failedInputs.slice(0, 20) } : {}),
          ...location,
          evidence: fixedPrecisionDraft || precisionPlanning ? (canReadSource ? fixedDraftSourceExcerpts(excerpts, draft.function_name) : [])
            : mechanicalRepair ? excerpts.map(({ file }) => ({ file })) : excerpts, user_instructions: instructions || null,
          ...(relatedTests.length ? { verified_same_group_tests: relatedTests } : {}),
          ...(planning && checkpoint ? { prior_plan_fields: workingProposal, last_submission_error: checkpoint.last_error ?? null } : {}),
          ...(priorEvidence?.length ? { prior_inspected_source: fixedPrecisionDraft ? recentEvidence() : priorEvidence } : {}),
          ...(verifiedPlanEvidence.length ? planning ? { verified_prior_inspection: verifiedPlanEvidence } : { verified_plan_investigation: verifiedPlanEvidence } : {}),
          ...(fixedPrecisionDraft && checkpoint?.fixed_draft_stage === 'submit' && !workingFiles.size ? { prior_investigation: 'The previous attempt inspected the retained evidence but stopped before submitting a test program. Use that evidence and the fixed plan to write the program; inspect a specific missing fact if necessary.' } : {}),
          ...(!planning && checkpoint && (!fixedDraftEvidence || fixedDraftEvidence.currentStage === 'editing') ? { resumed_unsaved_draft: { files: [...workingFiles.keys()], last_error: checkpoint.last_error ?? null,
            ...(!fixedPrecisionDraft && resumedDraftSnapshot.length ? { current_files: resumedDraftSnapshot.map(file => ({ ...file, sha256: sha(file.content) })) } : {}),
            instruction: correctnessPlan && /missing draft correctness conditions/i.test(checkpoint.last_error ?? '')
              ? 'The previous placeholder-condition conflict is resolved by the supplied fixed correctness plan. Inspect the retained test against that plan and submit it; edit only if an actual code issue remains.'
              : fixedPrecisionDraft ? 'The current file contents and their saved-versus-checkpoint provenance are in existing_code.supporting_files. Inspect the compatibility assessment and retain useful work; read only omitted or specifically needed ranges.'
              : resumedDraftSnapshot.length
                ? 'current_files are the complete checkpoint contents with their SHA-256. Use them to inspect the draft and submit it for checks; read or edit only if a specific issue needs attention. Do not regenerate complete files.'
                : 'Read and edit the retained files to fix the last error; do not regenerate complete files.' } } : {}),
          ...(repairRoles ? { authoritative_original_task_roles: repairRoles } : {}),
          ...(priorDiagnostics.length ? { earlier_diagnostic_observations_untrusted: priorDiagnostics } : {}),
          ...(savedPlanEvidence.length ? { saved_plan_evidence: savedPlanEvidence } : {}),
          ...(referencedSource.length ? { referenced_source_hints_from_frozen_commit: referencedSource } : {}),
          ...(correctnessPlan ? { correctness_plan_to_implement: correctnessPlan } : {}),
          ...(savedDraftAssessment ? { saved_draft_compatibility: savedDraftAssessment } : {}),
          ...(precisionEvidence ? { precision_selection_evidence: precisionEvidence } : {}),
          ...(planning && precisionEvidence ? { focused_type_evidence: focusedTypes, focused_type_evidence_warnings: typeEvidenceWarnings } : {}),
          source_commit: sourceCommit, build: resolved.build, scope, test_plan: draft.test_plan,
          // Match the evaluator's real execution-matrix capacity. A smaller
          // hard-coded suggestion can prevent a user-requested test scope.
          ...(planning ? { maximum_new_case_count: Math.max(0, Math.floor(200 / (draft.test_plan.execution_matrix ? draft.test_plan.execution_matrix.thread_counts.length * draft.test_plan.execution_matrix.profiles.length : 1)) -
            draft.cases.filter(item => item.case_id !== 'review-required').length) } : {}),
          input_layout: 'LOGICAL_INPUTS', execution_expansion: { owner: 'COREPILOT', logical_cases: codeDraft.cases.length,
            correctness_executions: correctnessPlan ? expandValidationInputs(codeDraft.cases, draft.test_plan).length : resolved.bundle.correctness.cases.length, performance_executions: resolved.bundle.workloads.workloads.length },
          ...(fixedPrecisionDraft ? {} : { cases: planning ? codeDraft.cases.filter(item => item.case_id !== 'review-required') : codeDraft.cases, oracle: codeDraft.oracle_description,
            tolerance_rule: codeDraft.tolerance_rule, tolerance_absolute: codeDraft.tolerance_absolute, tolerance_relative: codeDraft.tolerance_relative }),
          ...(selection && scope === 'correctness' ? {} : { workloads: draft.workloads, benchmark: draft.benchmark_description }),
          ...(repairRoles ? {} : { candidate_artifact: draft.candidate_artifact }),
          preparation: repairRoles ? { machine: preparation.machine, machine_error: preparation.machine_error, build: preparation.build, package_digest: preparation.package_digest } : preparation,
          baseline_headers: planning || scope === 'correctness' ? [] : validationBaselineHeaders(project, resolved, paths),
          runtime_artifacts: { phase: repairRoles ? 'REPAIR_AFTER_EXECUTION' : 'CODE_DRAFTING_BEFORE_EXECUTION', load_from: 'ctx.artifact_path (Runner runtime argument)',
            candidate: selection?.candidate_asset_id ? 'Runner stages the selected frozen candidate package and passes its target-side path' : 'Runner builds the selected source and passes its produced library path', baseline: 'Runner stages the frozen control-side baseline and passes its target-side path',
            timing_samples: 'Produced only when the generated program is later executed; no samples requested during drafting' },
          ...(planning ? {} : { test_context_api: 'support/corepilot_test.py is supplied by CorePilot. Do not overwrite or load it by filesystem path. Use from corepilot_test import TestContext in the entrypoint.' + (scope !== 'performance' ? ' For new correctness code, provide support/corepilot-input-preflight-v1 with exact UTF-8 content COREPILOT_INPUT_PREFLIGHT_V1 followed by one newline, and provide support/test_inputs.py with build_inputs(ctx); import it with from test_inputs import build_inputs and use inputs = ctx.build_inputs(build_inputs) for the actual API call. Construct inputs there without loading the tested library. Inspect existing files and do not overwrite user assets; targeted repairs of legacy scripts need not introduce the hook. Input preflight is not correctness validation.' : ''),
          ...(scope === 'correctness' && selection ? { test_context_contract: {
            protocol_method_index: VALIDATION_PYTHON_HARNESS.split('\n').flatMap((line, index) => /^    def (?!_)/.test(line) ? [`${index + 1}: ${line.trim()}`] : []),
            initialize: 'ctx = TestContext.for_correctness(__file__); read ctx.parameters, ctx.input_id, ctx.input_generation, ctx.seed, ctx.tolerance and ctx.role',
            input_builder: 'For new correctness code provide support/corepilot-input-preflight-v1 containing exactly COREPILOT_INPUT_PREFLIGHT_V1 and one newline, plus support/test_inputs.py with build_inputs(ctx); in test-correctness.py use from test_inputs import build_inputs followed by inputs = ctx.build_inputs(build_inputs), and use those returned inputs for the actual API call. Return the inputs in a container, including intentional null pointers or an empty container when no inputs are needed. Construct all case inputs there without loading or calling the tested library. Inspect and preserve any existing user-owned file; for a targeted repair preserve legacy scripts unless already opted in. Preflight checks construction only, not correctness.',
            call: 'lib = ctx.load_library(); api = ctx.plan["baseline_api" if ctx.role == "BASELINE" else "candidate_api"]; set the real ctypes prototype on lib[api]. TestContext replaces these plan fields with COREPILOT_BASELINE_API and COREPILOT_CANDIDATE_API when those environment values are set. Verify each selected symbol and ABI; a saved API name alone is not proof.',
            capture: 'ctx.capture_precision_call(function, args, inputs, outputs, comparison_rule=None, output_regions=None, return_kind=None, return_status_codes=None); inputs and outputs map stable names to actual ctypes arrays. output_regions may identify the actual comparison region by offset_bytes, row_bytes, row_stride_bytes and rows; without it the entire captured array is compared. Set return_kind to status or value only when known. For status, return_status_codes maps this library’s decimal code strings to established canonical meanings; without both libraries’ mappings status is unknown. Use ABS_PLUS_REL_BASELINE only for that explicit comparison formula.',
            emit: 'ctx.emit_correctness(bool_result, diagnostics); keep diagnostics small with reference values, errors and case facts. Actual call inputs and outputs are already recorded by capture_precision_call, so do not duplicate large arrays in diagnostics. Use search_test_protocol or a scoped request_test_context lookup for missing implementation details.',
          } } : { test_context_source: VALIDATION_PYTHON_HARNESS }),
          existing_code: { setup_script: draft.setup_script, correctness_script: draft.correctness_script,
            performance_script: scope === 'correctness' ? '(omitted because performance is outside this request)' : draft.performance_script,
            supporting_files: repairExecution ? draft.supporting_files.map(file => ({ path: file.path, bytes: Buffer.byteLength(file.content) }))
              : fixedPrecisionDraft ? currentDraftFiles : scope === 'correctness'
              ? draft.supporting_files.filter(file => !['support/corepilot_test.py', 'support/test-performance.py', 'support/perf_timer.c'].includes(file.path))
              : draft.supporting_files.filter(file => file.path !== 'support/corepilot_test.py') } }) });
      control.signal.throwIfAborted();
      control.progress('CALLING_MODEL', `正在请求 ${config.model.model_id} ${planning ? '起草正确性方案' : '生成测试代码'}`);
      const generationSystemPrompt = `${planning ? correctnessPlanPrompt : scope === 'correctness' ? validationCorrectnessGenerationPrompt : validationGenerationPrompt}\nIf source evidence is incomplete or a claimed contract conflicts with source, inspect the selected commit using the source tools before reporting a blocker. Distinguish the implementation under test from an unverified vendor specification.${relatedTests.length ? '\nEarlier same-group tests are available through related test tools. Reuse common setup when appropriate, but derive this interface’s arguments, independent reference and tolerances from its own evidence.' : ''}${!planning ? '\nIf submit_validation_draft reports a file or syntax error, the generated files are retained as unsaved drafts. Use read_generated_test_file at the reported line, then edit_generated_test_file to make a small exact replacement, and submit_validation_draft with status ready and without resending complete files. Do not regenerate the whole test.' : ''}${incrementalDraft ? '\nYou can build a test incrementally with write_generated_test_file: create a short first part, then append further parts using the returned SHA-256. Each part is saved before the next request. Avoid designing or emitting the entire program in one response. When all files are complete, submit_validation_draft with status ready and no repeated file contents.' : ''}${repairRoles ? '\nThe authoritative_original_task_roles are fixed facts from the original task: do not swap CANDIDATE and BASELINE, and do not substitute stale references from test code, earlier hypotheses, project defaults or model prose. Match diagnostic observations by role and library hash. Diagnostic programs and their expectations can contain bugs; analyze the raw numeric output before trusting their interpretation.' : ''}${diagnosticProbe ? '\nReuse earlier_diagnostic_observations_untrusted before requesting another probe. Design focused diagnostics and avoid repeating an unchanged experiment. If a focused execution can distinguish competing hypotheses, design a minimal diagnostic and call run_diagnostic_probe. Use identical deterministic inputs for both roles and print inputs, outputs and the interpretation needed to assess the hypothesis. Never claim diagnostic output is a formal precision pass. If a run status is unknown, stop and report it; never resubmit.' : ''}${repairExecution ? '\nStart by searching the existing support/test-correctness.py for the failed case IDs or relevant helper with search_generated_test_file. Read the actual surrounding lines and use replace_generated_test_lines with the returned SHA-256 for a minimal fix. Do not guess filenames or text anchors, and do not rewrite unrelated passing cases. The system will retest the failed cases first, then run the full suite.' : ''}${numericalRepair ? '\nA numerical failure alone does not prove a test bug. Before submitting changed code, identify a specific error in the original test and provide repair_evidence with source_key (an inspected frozen source/header key, a referenced source hint, or a supplied saved_plan_evidence key for a plan implementation error), verbatim source_quote, test_path, verbatim test_quote and explanation. Preserve the saved cases, input recipe, oracle definition, tolerance and selected libraries; fix code that misimplements those saved conditions. Never suppress failed checks. If evidence is insufficient or a library defect is plausible without a proven test error, submit needs_input with concise Chinese blockers. Evidence quotations establish provenance, not truth; the new result needs independent validation.' : ''}${reviseOracle ? '\nThe user explicitly requested a revision: you may propose a corrected complete proposed oracle_description for review, while preserving saved inputs and tolerances. Do not retain a known incorrect reference merely because it is saved. No changes are saved until review.' : ''}${precisionEvidence ? '\nUse precision_selection_evidence for the selected package roles and declared APIs. Use the selected-header tools when more type or ABI context is needed. A declaration does not prove behavioral semantics or compatibility; do not infer an ABI from the library name. If required ABI evidence cannot be established, report needs_input. If the candidate is a package, project source is not evidence of its implementation; cite the candidate declaration evidence_id or package:<asset_id>/<header_path> for a header inspected with read_selected_header.' : ''}`;
      const repairClarification = numericalRepair ? '\nKeep the saved cases, seed, input recipe, reference definition and tolerances unchanged. You may correct test code that incorrectly implements those saved conditions; that is not changing the plan. Cite the saved_plan_evidence key and its exact quote in repair_evidence when demonstrating a discrepancy between the saved plan and the original test. A saved plan is not independent evidence of library ABI. If a detail of an input recipe is genuinely unspecified, use and disclose a reproducible interpretation without asserting that the plan mandated it; never hide failures or treat similar output magnitudes as proof of correctness.' : '';
      const sourceNavigation = canReadSource ? fixedPrecisionDraft
        ? '\nUse request_test_context with a list_source_files or search_source lookup to discover tracked paths before opening an unfamiliar file. If a path is missing, use the returned matches; do not guess another path.'
        : '\nUse list_source_files or search_source to discover tracked paths before opening an unfamiliar file. If a path is missing, use the returned matches; do not guess another path.' : '';
      const evidenceNavigation = planning && precisionEvidence ? '\nFirst use the supplied selected declarations and focused_type_evidence, and inspect existing excerpts before searching. These are exact quoted declarations, not behavioral or ABI guarantees. Search only for a specific missing fact; batch independent reads, use focused ranges, and do not repeat unchanged searches. If evidence is insufficient, retain access to all source and header tools and state uncertainty; never invent a type or contract.' : '';
      const batchGuidance = selection && !repairExecution ? (planning
        ? '\nPut a small, hand-checkable case that actually exercises the API first. Case parameters for wider coverage should define the inputs and execution conditions. For new generated, strided or randomized inputs, have the executable independent oracle compute its value from the actual inputs. Do not freeze guessed expected numeric literals or duplicate the oracle with a separately estimated output. Preserve user-specified cases and expected values. Describe each library’s comparison to the independent reference and specify a direct cross-library error rule when the evidence supports one.'
        : '\nWhen useful for the selected group, keep reusable input generation and test utilities in separate Python modules under support/. If a verified compatible helper already exists, copy it with reuse_related_precision_helpers and implement this interface’s own entrypoint.') : '';
      const repairGuidance = repairRecords ? '\nRead the original case and both roles with read_precision_record when measurements exist. If the outputs agree but both fail their reference, check the input and formula using a small hand-checkable case. To cite the unchanged test, read_generated_test_file with revision=original even after editing. For numerical repairs, call register_repair_evidence with the source key and line ranges. If evidence is rejected, correct the evidence only and submit without resending code.' : '';
      const focusedRepair = mechanicalRepair ? 'Fix the recorded test program exception first. Start at failing_test_frame and the failed case parameters. failed_file_outline gives function names and line numbers in the executed file. If the frame revision is original, read the current draft to locate the corresponding code and obtain its edit SHA. A local fix may implement a missing input builder required by a saved case. Use ctx.input_id for case-specific dispatch. Preserve the plan and the independent checks, and submit for a targeted Runner retry. Inspect library source only if the exception depends on API semantics.\n' : '';
      const focusedDraft = correctnessPlan ? 'Implement the fixed plan now. Use common parameter-driven input builders where possible. For case-specific recipes dispatch on ctx.input_id, the saved logical case ID, and cover every saved case. Reuse the declarations and source evidence from the plan, checking only missing ABI or input details. Batch independent source and header reads in one turn. Submit a runnable draft once the API signature, inputs and independent reference are established.\n' : '';
      let receivedModelResponse = false;
      const observedTransport = observeGenerationModel(withModelInactivityTimeout(transport.fetch, config.model.inactivity_timeout_ms), patch => {
        control.observation(patch);
        if (patch.response_model && !receivedModelResponse) {
          receivedModelResponse = true;
          control.progress('RECEIVING', '已收到模型响应数据，等待内容或工具调用');
        }
      });
      const observedFetch = withModelAbortSignal(budgetedFetch(this.dataDir, project.project_id, planning ? 'CORRECTNESS_PLAN' : 'TEST_CODE', observedTransport), control.signal);
      let lastToolError = '';
      let streamedTextCharacters = 0, streamedToolCharacters = 0, lastStreamUpdate = 0, lastThinkingUpdate = 0;
      let toolStreamStarted = false, toolCallSeen = false, thinkingSeen = false;
      const observeTool: NonNullable<Parameters<typeof runPiAgentRuntime>[1]['onEvent']> = event => {
        if (event.type === 'turn_start') {
          streamedTextCharacters = 0; streamedToolCharacters = 0; lastStreamUpdate = 0; lastThinkingUpdate = 0;
          toolStreamStarted = false; toolCallSeen = false; thinkingSeen = false;
        }
        if (event.type === 'message_update' && event.assistantMessageEvent.type === 'thinking_delta' &&
            event.assistantMessageEvent.delta.length > 0 && !toolCallSeen) {
          const now = Date.now();
          if (!thinkingSeen || now - lastThinkingUpdate >= 1000) {
            thinkingSeen = true; lastThinkingUpdate = now;
            control.progress('RECEIVING', '已收到模型推理片段，等待模型提交工具调用');
          }
        }
        if (event.type === 'message_update' && event.assistantMessageEvent.type === 'toolcall_start' && !toolCallSeen) {
          toolCallSeen = true; lastStreamUpdate = Date.now();
          control.progress('RECEIVING', '模型已开始生成工具调用，等待参数完成');
        }
        if (event.type === 'message_update' && ['text_delta', 'toolcall_delta'].includes(event.assistantMessageEvent.type)) {
          const delta = event.assistantMessageEvent as { type: string; delta: string };
          const firstToolDelta = delta.type === 'toolcall_delta' && !toolStreamStarted && delta.delta.length > 0;
          if (delta.type === 'toolcall_delta') {
            streamedToolCharacters += delta.delta.length;
            toolStreamStarted ||= delta.delta.length > 0;
            toolCallSeen ||= delta.delta.length > 0;
          } else streamedTextCharacters += delta.delta.length;
          if ((firstToolDelta || Date.now() - lastStreamUpdate >= 1000) &&
              (delta.type === 'toolcall_delta' ? toolStreamStarted : !toolCallSeen)) {
            lastStreamUpdate = Date.now();
            control.progress('RECEIVING', delta.type === 'toolcall_delta'
              ? `模型正在生成工具调用，已接收 ${streamedToolCharacters} 个字符`
              : `模型正在输出，已接收 ${streamedTextCharacters} 个字符`);
          }
        }
        if (event.type === 'tool_execution_start' && readToolNames.includes(event.toolName)) {
          const raw = event.args as { lookup?: { tool?: unknown; path?: unknown; text?: unknown; contains?: unknown; start_line?: unknown }; path?: unknown; text?: unknown; contains?: unknown; start_line?: unknown } | undefined;
          const args = event.toolName === 'request_test_context' ? raw?.lookup : raw;
          const name = event.toolName === 'request_test_context' && typeof raw?.lookup?.tool === 'string' ? raw.lookup.tool : event.toolName;
          const location = typeof args?.path === 'string' ? ` ${args.path}` : '';
          const line = typeof args?.start_line === 'number' ? `:${args.start_line}` : '';
          const query = typeof args?.text === 'string' ? args.text : typeof args?.contains === 'string' ? args.contains : '';
          control.progress('SOURCE_INSPECTION', `模型正在调用 ${name}${location}${line}${query ? ` · 查询 ${query.slice(0, 100)}` : ''}`.split(key).join('[redacted]'));
        }
        if (event.type === 'tool_execution_start' && ['search_generated_test_file', 'read_generated_test_file', 'edit_generated_test_file', 'replace_generated_test_lines', 'write_generated_test_file'].includes(event.toolName)) {
          const args = event.args as { path?: unknown } | undefined;
          control.progress('TEST_REPAIR', `${['read_generated_test_file', 'search_generated_test_file'].includes(event.toolName) ? '模型正在查找' : '模型正在局部修改'}测试文件${typeof args?.path === 'string' ? ` ${args.path}` : ''}`);
        }
        if (event.type === 'tool_execution_end' && event.isError) {
          const blocks = Array.isArray(event.result?.content) ? event.result.content : [];
          const message = blocks.filter((block: { type?: string; text?: unknown }) => block.type === 'text' && typeof block.text === 'string')
            .map((block: { text: string }) => block.text).join(' ').split(key).join('[redacted]').slice(0, 500);
          lastToolError = `${event.toolName}: ${message || '工具执行失败'}`;
          if (planning ? event.toolName === tool.name && Object.keys(workingProposal).length > 0 : workingFiles.size > 0) saveCheckpoint(lastToolError);
          control.progress('MODEL_TOOL_ERROR', `模型工具反馈：${lastToolError}`);
        }
      };
      const draftFileContext = precisionPlanning ? { inspections: [], edits: [], submit: tool.name, keepReads: [] }
        : !planning && scope === 'correctness' && (selection || repairExecution) ? {
        inspections: [searchDraftFile.name, readDraftFile.name], edits: [editDraftFile.name, replaceDraftFileLines.name, ...(incrementalDraft ? [writeDraftFile.name] : [])],
        submit: tool.name, keepReads: repairRecords ? [repairRecords.name] : [],
      } : undefined;
      const failedFile = location && workingFiles.get(location.failing_test_frame.path);
      let repairFeedback = '';
      const requestDraftContext: AgentTool = { name: 'request_test_context', label: '请求补充测试证据',
        description: 'Use the supplied files and contract first. Look up one concrete missing fact and return its evidence directly. Examples: lookup={tool:"search_test_protocol",text:"capture_precision_call"}; lookup={tool:"read_test_protocol",start_line:120,line_count:30}; lookup={tool:"read_source_file",path:"src/file.c",start_line:1}.',
        parameters: Type.Object({ missing_fact: Type.String({ minLength: 8, maxLength: 1000 }), lookup: Type.Object({
          tool: Type.Union(contextLookupTools.map(item => Type.Literal(item.name))),
          path: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })), asset_id: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
          text: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })), contains: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
          start_line: Type.Optional(Type.Integer({ minimum: 1 })), line_count: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
          mapping_id: Type.Optional(Type.String()), case_offset: Type.Optional(Type.Integer({ minimum: 0 })),
        }, { additionalProperties: false }) }, { additionalProperties: false }),
        execute: async (id, value, signal, onUpdate) => {
          const request = value as { missing_fact: string; lookup: Record<string, unknown> };
          if (request.missing_fact.trim().length < 8) throw new Error('Describe the specific missing fact.');
          const lookup = request.lookup;
          const target = contextLookupTools.find(item => item.name === lookup.tool);
          if (!target) throw new Error('Select an available source, header, related-test or protocol lookup.');
          const { tool: _name, ...args } = lookup;
          const allowed = Object.keys((target.parameters as { properties?: Record<string, unknown> }).properties ?? {});
          const unexpected = Object.keys(args).filter(name => !allowed.includes(name));
          if (unexpected.length) throw new Error(`Invalid ${target.name} lookup arguments: unexpected ${unexpected.join(', ')}; allowed: ${allowed.join(', ')}.`);
          if (!Check(target.parameters, args)) throw new Error(`Invalid ${target.name} lookup arguments: ${JSON.stringify(Errors(target.parameters, args)).slice(0, 1000)}`);
          return target.execute(id, args as never, signal, onUpdate);
        } };
      if (failedFile && Buffer.byteLength(failedFile.content) <= 32 * 1024 && failedInputs?.length) {
        // For a local exception the editable file and exact case often fit in one
        // request. Let the model submit a patch immediately or ask for a specific
        // missing fact. The regular investigation tools remain available afterwards.
        const requestContext: AgentTool = { name: 'request_repair_context', label: '请求补充修复证据',
          description: 'Open the investigation tools for a specific fact absent from the supplied program and fixed parameters.',
          parameters: Type.Object({ missing_fact: Type.String({ minLength: 8, maxLength: 1000 }) }),
          execute: async (_id, value) => {
            repairFeedback = (value as { missing_fact: string }).missing_fact;
            return { content: [{ type: 'text', text: 'Requested focused investigation.' }], details: {} };
          } };
        control.progress('TEST_REPAIR', '模型正在根据完整测试文件、失败用例和异常位置提交修复。');
        const direct = await runPiAgentRuntime(JSON.stringify({ ...JSON.parse(prompt), current_editable_file: failedFile }), {
          systemPrompt: 'Repair the recorded generated test exception. current_editable_file is the complete current file, including every helper. Use failed_saved_inputs and failing_test_frame. Preserve all passing cases, the independent reference and tolerances. Use submit_validation_draft with status ready and supporting_file_edits (unique exact old_text and new_text). If external evidence is needed, use request_repair_context and state the specific fact. A library defect may be reported as needs_input.',
          model: selected, tools: [tool, requestContext], streamFn: createPiToolSubmissionStream(models, observedFetch),
          thinkingLevel: modelReasoningEffort(config.model) ?? 'off', signal: config.model.timeout_ms > 0 ? AbortSignal.any([control.signal, AbortSignal.timeout(config.model.timeout_ms)]) : control.signal,
          maxTurns: 1, stopAfterSuccessfulTools: [tool.name, requestContext.name], onEvent: observeTool });
        control.signal.throwIfAborted();
        if (needsInput) throw new ValidationGenerationNeedsInput(needsInput);
        if (direct.ok && submitted) return submitted;
        if (!lastToolError && !repairFeedback && direct.error && !direct.error.includes('turn limit exceeded')) throw new Error(modelErrorMessage(direct.error));
        repairFeedback ||= lastToolError || 'Inspect the recorded failing path and complete the repair.';
      }
      const latestFailedFile = failedFile && workingFiles.get(failedFile.path);
      const investigation = repairFeedback ? JSON.stringify({ ...JSON.parse(prompt), focused_repair_feedback: repairFeedback,
        ...(latestFailedFile && Buffer.byteLength(latestFailedFile.content) <= 32 * 1024 ? { current_editable_file: latestFailedFile } : {}) }) : prompt;
      const truncationRecovery = planning
        ? 'The previous response reached the output limit before a tool completed. Checkpoint only the next small batch with edit_correctness_plan_cases add_cases, or submit only the remaining non-case fields. Do not resend retained cases.'
        : incrementalDraft ? 'The previous response reached the output limit before a tool completed. Save only the next small, useful part of the test with write_generated_test_file now; do not regenerate the entire program in one response.' : undefined;
      let reply = await runPiAgentRuntime(investigation, { systemPrompt: focusedRepair + focusedDraft + generationSystemPrompt + repairClarification + sourceNavigation + evidenceNavigation + batchGuidance + repairGuidance,
        model: selected, tools: [...(canReadSource ? [readSource, searchSource, listSourceFiles] : []), ...selectedHeaderTools, ...relatedTools, ...helperTools, ...evidenceTools, ...(diagnosticProbe ? [runDiagnostic] : []), ...(planning ? [editPlanCases] : [readProtocol, searchProtocol, ...(fixedPrecisionDraft ? [requestDraftContext] : []), searchDraftFile, readDraftFile, editDraftFile, replaceDraftFileLines, ...(incrementalDraft ? [writeDraftFile] : [])]), tool],
        deduplicateReadTools: [...readToolNames, searchDraftFile.name, readDraftFile.name], draftFileContext, fixedDraftEvidence,
        streamFn: createPiToolSubmissionStream(models, observedFetch, tool.name), thinkingLevel: modelReasoningEffort(config.model) ?? 'off',
        signal: config.model.timeout_ms > 0 ? AbortSignal.any([control.signal, AbortSignal.timeout(config.model.timeout_ms)]) : control.signal,
        // The user's configured timeout and budget govern the session; a
        // hard-coded turn count must not interrupt an active investigation.
        maxTurns: Infinity, maxToolCalls: Infinity, stopAfterSuccessfulTools: [tool.name], requireSuccessfulStopTool: true,
        onEvent: observeTool,
        textOnlyFollowUp: { maxAttempts: Infinity, message: planning ? 'Checkpoint any remaining cases in small batches with edit_correctness_plan_cases, then submit the reviewable plan and cite source evidence.' : 'Submit the actual code using submit_validation_draft now. Keep the given test conditions unchanged. Prose alone does not deliver a draft.',
          ...(truncationRecovery ? { onTruncation: truncationRecovery } : {}) } });
      if (!fixedPrecisionDraft && !numericalRepair && !needsInput && !submitted && !proposedPlan && !control.signal.aborted && (fixedDraftEvidence?.currentStage === 'submit' || inspectedSource.size > 0 || (!planning && workingFiles.size > 0)) &&
          /agent (?:turn limit|tool call limit|completed without|stalled)/.test(reply.error ?? '')) {
        control.progress('MODEL_SYNTHESIS', planning ? '模型输出停滞，正在使用已检查的源码重新整理方案' : '模型输出停滞，正在使用已保存的草稿和反馈继续');
        reply = await runPiAgentRuntime(`${prompt}\nInspected source evidence: ${JSON.stringify(recentEvidence())}${planning ? `\nRetained unapproved plan fields: ${JSON.stringify(workingProposal)}` : ''}\nCompleted diagnostic observations (untrusted, not verdicts): ${JSON.stringify(completedDiagnostics)}\nUnsaved generated files: ${JSON.stringify([...workingFiles.keys()])}\nLast tool feedback: ${lastToolError || 'none'}`, {
          systemPrompt: `${generationSystemPrompt}${evidenceNavigation}${batchGuidance}\n${planning ? 'Use supplied and already inspected evidence first; inspect a specific missing fact if needed, then submit the reviewable plan or report the concrete missing contract.' : ''}`, model: selected, tools: [...(canReadSource ? [readSource, searchSource, listSourceFiles] : []), ...selectedHeaderTools, ...relatedTools, ...helperTools, ...evidenceTools, ...(diagnosticProbe ? [runDiagnostic] : []), ...(planning ? [editPlanCases] : [readProtocol, searchProtocol, searchDraftFile, readDraftFile, editDraftFile, replaceDraftFileLines, ...(incrementalDraft ? [writeDraftFile] : [])]), tool],
          deduplicateReadTools: [...readToolNames, searchDraftFile.name, readDraftFile.name], draftFileContext, fixedDraftEvidence,
          streamFn: createPiToolSubmissionStream(models, observedFetch, tool.name),
          thinkingLevel: modelReasoningEffort(config.model) ?? 'off',
          signal: config.model.timeout_ms > 0 ? AbortSignal.any([control.signal, AbortSignal.timeout(config.model.timeout_ms)]) : control.signal,
          maxTurns: Infinity, maxToolCalls: Infinity, stopAfterSuccessfulTools: [tool.name], requireSuccessfulStopTool: true,
          onEvent: observeTool,
          textOnlyFollowUp: { maxAttempts: Infinity, message: `Submit the result using ${tool.name}.`,
            ...(truncationRecovery ? { onTruncation: truncationRecovery } : {}) },
        });
      }
      if (diagnosticUncertain) throw new ValidationGenerationExternalStateUnknown('诊断实验状态尚未核实，请核对原 Runner 及诊断记录；系统不会自动重复运行或保存修复。');
      if (needsInput) throw new ValidationGenerationNeedsInput(needsInput);
      if (proposedPlan && reply.ok) return proposedPlan;
      if (!submitted || !reply.ok) {
        const providerError = reply.error ? modelErrorMessage(reply.error) : undefined;
        const actionableProviderError = !!providerError && providerError !== reply.error;
        const reason = actionableProviderError ? providerError : reply.error === 'cancelled' ? '已达到配置的模型超时'
          : reply.no_source_mutation ? '只返回了说明文字，尚未提交代码' : providerError ?? '未调用提交工具';
        throw new Error(`模型未提交${planning ? '可审阅的正确性方案' : '可编辑的测试代码'}：${reason}${actionableProviderError ? '' : `。${lastToolError ? `最后一次工具反馈：${lastToolError}` : '请检查模型输出预算或工具调用能力。'}`}`.split(key).join('[redacted]'));
      }
      return submitted;
    } finally { await transport.close(); }
  }
}
