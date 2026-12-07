import { modelReasoningEffort } from '../model/model-reasoning.js';
import { budgetedFetch } from '../model/model-budget.js';
import path from 'node:path';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Type } from 'typebox';
import type { CreateTestingTask, TestingAnalysis, TestingPlanRef, TestingPlanPreview, TestingRequestStatus, TestingTaskDetails, TestingTaskRecord } from '../contracts/testing.js';
import type { ResolvedExecutionMachine } from '../contracts/execution-machine.js';
import type { ControlIdentity } from '../contracts/control-identity.js';
import type { ProjectRecord } from '../contracts/project.js';
import { ApiError } from '../core/api-error.js';
import { isRunnerSubmissionRejected } from '../core/experiment-execution-backend.js';
import { RunnerClient, RunnerClientError } from '../client/runner-client.js';
import { loadOptimizationConfig, resolveOptimizationApiKey, resolveOptimizationProxy, resolveRunnerConfig, type OptimizationConfig } from '../config/optimization-config.js';
import { LibraryPackageLoader } from '../library-package/loader.js';
import { stageTestingBundleViaRunner } from '../workspace/testing-bundle-staging.js';
import { requireTestingRequestControl, testingRequestIdentity, TestingStore } from '../storage/testing-store.js';
import { TestingAssetService } from './testing-assets.js';
import { previewTestingPlan } from './testing-plan.js';
import { parseTestingInput, testingRequestDigest } from './testing-input.js';
import { snapshotValidationAssets } from './validation-asset-files.js';
import { assertGeneratedHarnessApis, assertGeneratedHarnessIndependent, assertGeneratedHarnessResolution } from '../evaluator/generated-harness-compatibility.js';
import { hasTestingIllegalInstruction } from '../contracts/testing.js';
import { summarizeTestingTask } from './testing-results.js';
import { prepareTestingExecution, reusableBuild, testingConnectionKey } from './testing-execution.js';
import type { TestingBinaryStager, TestingRunner } from './testing-subjects.js';
import { COREPILOT_PI_PROVIDER_ID, createPiModels, createPiToolSubmissionStream } from '../model/pi-provider.js';
import { modelErrorMessage } from '../model/model-error-message.js';
import { createModelTransport, withModelAbortSignal, withModelInactivityTimeout } from '../model/model-transport.js';
import { runPiAgentRuntime, type AgentTool } from '../agent/pi-agent-runtime.js';
import { observeGenerationModel } from '../model/generation-observer.js';
import { createModelUsageRecorder } from '../model/model-usage-store.js';
import { diagnosticProbePlan, type DiagnosticProbeRequest } from './precision-diagnostic-probe.js';
import { precisionCaptureReferences } from '../contracts/precision-capture.js';
import { createPrecisionRecordReader, precisionEvidenceIndex } from './precision-result-evidence.js';
import { ulpEvidence, validateUlpClaims } from './precision-ulp-claims.js';
import type { ModelUsageObservation } from '../contracts/model-usage.js';
import type { ExperimentStatusResponse } from '../contracts/runner-rpc.js';

interface DiagnosticReceipt {
  schema_version: 1;
  experiment_id: string;
  parent_task_id: string;
  control_identity: ControlIdentity;
  state: 'SUBMISSION_PENDING' | 'SUBMITTED' | 'NOT_SUBMITTED' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNKNOWN';
  request: DiagnosticProbeRequest;
  created_at: string;
  formal_evidence: false;
  status?: ExperimentStatusResponse;
  output?: string;
}

function diagnosticStopConfirmed(status: ExperimentStatusResponse): status is ExperimentStatusResponse & { status: 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNKNOWN' } {
  return !!status.queue?.released_at && (terminal.has(status.status) || status.status === 'UNKNOWN' && !!status.queue.stop_confirmation);
}

function analysisFactsDigest(task: TestingTaskRecord, summary: TestingTaskDetails['summary'], measurements: TestingTaskDetails['measurements']): string {
  return createHash('sha256').update(JSON.stringify({ task_id: task.task_id, execution: task.execution, summary, measurements })).digest('hex');
}
function staleAnalysisReason(analysis: TestingAnalysis | null, task: TestingTaskRecord, summary: TestingTaskDetails['summary'], measurements: TestingTaskDetails['measurements']): string | undefined {
  if (!analysis) return undefined;
  if (validateUlpClaims([analysis.interpretation, analysis.possible_causes, analysis.next_checks].join('\n'), ulpEvidence(task.task_id, summary), false)) return '原模型分析的 ULP 数值缺少当前可核验的用例记录或与记录不符，请基于当前事实重新生成。';
  if (analysis.facts_digest && analysis.facts_digest !== analysisFactsDigest(task, summary, measurements)) return '测试记录或核验结果已变化，原模型分析已保留，请基于当前事实重新生成。';
  if (!analysis.facts_digest && (summary.library_signals?.length || summary.unattributed_sigill)) return '已核对到测试进程非法指令或退出码 132，原分析未绑定当前命令记录。';
  if (!analysis.facts_digest && summary.provenance_issues?.some(issue => issue.includes('实际输入参数与已保存的测试方案不一致'))) return '已发现实际输入与测试方案不一致，原模型分析已保留，不能作为当前结论。';
  return undefined;
}

export interface TestingServiceOptions {
  dataDir: string;
  projects: { get(id: string): ProjectRecord };
  machines: { resolve(id: string): ResolvedExecutionMachine };
  catalog?: LibraryPackageLoader;
  runnerFactory?: (machine: ResolvedExecutionMachine) => TestingRunner;
  stageBinary?: TestingBinaryStager;
}
const terminal = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED']);

/** One shared application entry for Web/API/CLI independent tests; Runner owns execution. */
export class TestingService {
  readonly assets: TestingAssetService;
  private readonly store: TestingStore;
  private readonly catalog: LibraryPackageLoader;
  private readonly preparing = new Map<string, AbortController>();
  private readonly activeDiagnostics = new Set<string>();
  private readonly reading = new Map<string, Promise<TestingTaskDetails>>();
  private readonly analyzing = new Map<string, { controller: AbortController; promise: Promise<TestingAnalysis>; workId?: string }>();
  private refreshing: Promise<void> | null = null;
  constructor(private readonly options: TestingServiceOptions) {
    this.store = new TestingStore(options.dataDir); this.assets = new TestingAssetService(this.store);
    this.catalog = options.catalog ?? new LibraryPackageLoader({ catalogRoot: path.join(options.dataDir, 'catalog') });
  }
  plan(ref: TestingPlanRef): TestingPlanPreview {
    try { return previewTestingPlan(this.catalog, ref).preview; }
    catch (error) { if (error instanceof ApiError) throw error; throw new ApiError(400, 'INVALID_TESTING_PLAN', `无法读取测试方案：${(error as Error).message}`); }
  }
  private runner(machine: ResolvedExecutionMachine): TestingRunner {
    if (this.options.runnerFactory) return this.options.runnerFactory(machine);
    const runner = resolveRunnerConfig({ runner: machine.runner });
    if (runner.mode !== 'rpc') throw new ApiError(400, 'TESTING_RUNNER_REQUIRED', '请选择 Runner RPC 执行机器。');
    return new RunnerClient({ baseUrl: runner.endpoint, token: runner.token, requestTimeoutMs: runner.requestTimeoutMs });
  }
  private connection(task: TestingTaskRecord): ResolvedExecutionMachine {
    const machine = this.options.machines.resolve(task.machine.machine_id);
    if (testingConnectionKey(machine) !== task.machine.connection_key) throw new ApiError(409, 'TESTING_MACHINE_CHANGED', '机器连接已变化，无法用新连接核对原作业。请由维护者恢复原连接后查询原任务；系统不会重复提交。');
    return machine;
  }
  private runnerForExistingTask(task: TestingTaskRecord): TestingRunner {
    const instance = task.machine.runner_store_instance_id;
    if (!instance) throw new ApiError(409, 'TESTING_RUNNER_IDENTITY_UNKNOWN', '历史测试没有固定 Runner 数据库身份；请维护者核对原 Runner 和任务，系统不会自动查询或取消。');
    const runner = this.runner(this.connection(task));
    runner.bindStoreIdentity(instance);
    return runner;
  }

  private precisionCapturePath(taskId: string, digest: string): string {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('invalid precision capture digest');
    return path.join(this.store.taskRoot(taskId), 'precision-captures', `${digest}.bin`);
  }

  private readPrecisionCapture(taskId: string, digest: string, size: number): Buffer | null {
    try {
      const filename = this.precisionCapturePath(taskId, digest), stat = fs.lstatSync(filename);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== size) return null;
      return fs.readFileSync(filename);
    } catch { return null; }
  }

  precisionCapture(taskId: string, digest: string): Buffer {
    const details = this.details(this.localRecord(this.store.task(taskId)));
    for (const row of details.measurements) {
      for (const item of precisionCaptureReferences(row.domain_payload)) {
        if (item.sha256 !== digest) continue;
        const bytes = this.readPrecisionCapture(taskId, digest, item.size);
        if (bytes && createHash('sha256').update(bytes).digest('hex') === digest) return bytes;
      }
    }
    throw new ApiError(404, 'PRECISION_CAPTURE_UNAVAILABLE', '原始精度文件不存在或校验不通过。');
  }

  /** Copy complete content-addressed records without embedding large arrays in the result JSON. */
  private async collectPrecisionCaptures(taskId: string, runner: TestingRunner, measurements: TestingTaskDetails['measurements']): Promise<void> {
    const captures = new Map<string, number>();
    for (const measurement of measurements) {
      for (const value of precisionCaptureReferences(measurement.domain_payload)) {
        const old = captures.get(value.sha256);
        if (old !== undefined && old !== value.size) continue;
        captures.set(value.sha256, value.size);
      }
    }
    if (!runner.downloadPrecisionCapture) return;
    for (const [digest, size] of captures) {
      const existing = this.readPrecisionCapture(taskId, digest, size);
      if (existing && createHash('sha256').update(existing).digest('hex') === digest) continue;
      try { await runner.downloadPrecisionCapture(taskId, digest, size, this.precisionCapturePath(taskId, digest)); }
      catch { /* Missing, partial or changed evidence must remain UNVERIFIED. */ }
    }
  }
  private diagnostic(error: unknown, machine?: ResolvedExecutionMachine): string {
    let message = error instanceof Error ? error.message : String(error);
    if (machine?.runner.token) message = message.split(machine.runner.token).join('[redacted]');
    try { const runner = machine && resolveRunnerConfig({ runner: machine.runner }); if (runner?.mode === 'rpc' && runner.token) message = message.split(runner.token).join('[redacted]'); } catch { /* Preserve the original diagnostic. */ }
    return message.slice(0, 6000);
  }
  /** Run a model-authored, development-only probe against the original pinned library artifacts. */
  async runPrecisionDiagnostic(taskId: string, request: DiagnosticProbeRequest, control: ControlIdentity, signal: AbortSignal,
    progress?: (message: string) => void, onCreated?: (id: string) => void): Promise<{ experiment_id: string; output: string }> {
    signal.throwIfAborted();
    const details = await this.get(taskId), task = details.task;
    signal.throwIfAborted();
    requireTestingRequestControl(task, control);
    if (hasTestingIllegalInstruction(details)) throw new Error('该接口已记录 SIGILL 或退出码 132，已停止相同条件的诊断复现。');
    if (!['SUCCEEDED', 'FAILED'].includes(task.execution.status) || !details.status?.queue?.released_at || !task.machine.runner_store_instance_id) throw new Error('原任务或 Runner 队列尚未确认结束，不能启动诊断。');
    const machine = this.connection(task), runner = this.runnerForExistingTask(task);
    const probe = await runner.probe(signal);
    signal.throwIfAborted();
    if (probe.health.store_instance_id !== task.machine.runner_store_instance_id ||
        !task.machine.hardware?.machine_identity_sha256 || probe.machine.machine_identity_sha256 !== task.machine.hardware.machine_identity_sha256 ||
        probe.health.capabilities?.exclusive_queue !== 1) throw new Error('原 Runner、机器身份或独占队列无法核对。');
    const experimentId = `precision-probe:${randomUUID()}`;
    const plan = diagnosticProbePlan(task, control, experimentId, request);
    const filename = this.diagnosticReceiptPath(experimentId);
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    const receipt: DiagnosticReceipt = { schema_version: 1, experiment_id: experimentId, parent_task_id: taskId,
      control_identity: control, state: 'SUBMISSION_PENDING', request, created_at: new Date().toISOString(), formal_evidence: false };
    fs.writeFileSync(filename, JSON.stringify(receipt, null, 2), { flag: 'wx', mode: 0o600 });
    const save = (state: DiagnosticReceipt['state'], extra: Record<string, unknown> = {}) => {
      Object.assign(receipt, extra, { state });
      this.writeDiagnosticReceipt(receipt);
    };
    let submissionAttempted = false;
    let cancellation: Promise<void> | undefined;
    const saveCancellation = (extra: Record<string, unknown> = {}) => {
      try { save('UNKNOWN', { cancel_requested: true, ...extra }); }
      catch { /* The initial receipt pins the experiment for reconciliation even if this update fails. */ }
    };
    const cancel = () => {
      if (!submissionAttempted || cancellation) return;
      saveCancellation();
      cancellation = (async () => {
        try {
          const ack = await runner.cancelExperiment(experimentId);
          if (ack.experiment_id !== experimentId) throw new Error('Runner 取消回执与原诊断实验身份不一致。');
          saveCancellation({ cancellation: ack });
        } catch (error) { saveCancellation({ message: this.diagnostic(error, machine) }); }
      })();
    };
    this.activeDiagnostics.add(experimentId);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      onCreated?.(experimentId);
      progress?.(`已固定诊断程序和库身份，正在提交 Runner：${experimentId}`);
      signal.throwIfAborted();
      submissionAttempted = true;
      await runner.submitExperiment(plan, signal);
      signal.throwIfAborted();
      save('SUBMITTED');
      for (;;) {
        signal.throwIfAborted();
        const status = await runner.getExperiment(experimentId, signal);
        signal.throwIfAborted();
        if (status.status === 'UNKNOWN') throw new Error('诊断任务状态未知，请核对原 Runner，系统不会重复提交。');
        if (status.experiment_id !== experimentId || status.task_id !== taskId) throw new Error('Runner 状态与原诊断实验身份不一致。');
        if (['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(status.status)) {
          if (!status.queue?.released_at) { progress?.('诊断执行已结束，正在等待 Runner 释放执行权'); await delay(1000, undefined, { signal }); continue; }
          const commands = await runner.getCommandExecutions(experimentId, signal);
          signal.throwIfAborted();
          const command = commands.command_executions.find(item => item.step === 'CORRECTNESS');
          if (status.status !== 'SUCCEEDED' || !command || command.stdout_truncated !== false || command.exit_code !== 0) {
            save('FAILED', { status, command });
            throw new Error(`诊断实验未完成：${status.failure?.message ?? '缺少完整诊断输出'}；实验 ${experimentId}`);
          }
          let output = command.stdout;
          const secrets = [machine.runner.token];
          try { const project = this.options.projects.get(task.input.analysis_project_id!); secrets.push(resolveOptimizationApiKey(loadOptimizationConfig(project.config_path).config).apiKey); } catch { /* No model secret was made available to the probe. */ }
          for (const secret of secrets) if (secret) output = output.split(secret).join('[redacted]');
          save('SUCCEEDED', { status, output: output.slice(0, 40000) });
          return { experiment_id: experimentId, output: output.slice(0, 40000) };
        }
        progress?.(`Runner 正在执行独立诊断（${status.status}）`);
        await delay(1000, undefined, { signal });
      }
    } catch (error) {
      if (!submissionAttempted) save('NOT_SUBMITTED', { message: this.diagnostic(error, machine) });
      else if (signal.aborted) {
        await cancellation;
        // A cancel acknowledgement may arrive while the process is still running.
        await this.refreshDiagnosticStop(receipt, runner);
      } else if (receipt.state !== 'FAILED') save('UNKNOWN', { message: this.diagnostic(error, machine) });
      throw new Error(`${this.diagnostic(error, machine)}；诊断实验 ${experimentId}`);
    } finally {
      signal.removeEventListener('abort', cancel);
      this.activeDiagnostics.delete(experimentId);
    }
  }

  private diagnosticReceiptPath(id: string): string {
    return path.join(this.options.dataDir, 'testing', 'precision-probes', id.slice('precision-probe:'.length) + '.json');
  }

  private writeDiagnosticReceipt(receipt: DiagnosticReceipt): void {
    const filename = this.diagnosticReceiptPath(receipt.experiment_id), temporary = filename + '.' + randomUUID() + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify({ ...receipt, updated_at: new Date().toISOString() }, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, filename);
  }

  private diagnosticReceipt(id: string, control: ControlIdentity): DiagnosticReceipt | null {
    if (!/^precision-probe:[0-9a-f-]{36}$/.test(id)) return null;
    const filename = this.diagnosticReceiptPath(id);
    if (!fs.existsSync(filename)) return null;
    const receipt = JSON.parse(fs.readFileSync(filename, 'utf8')) as DiagnosticReceipt;
    return receipt.experiment_id === id && isDeepStrictEqual(receipt.control_identity, control) ? receipt : null;
  }

  private async refreshDiagnosticStop(receipt: DiagnosticReceipt, runner: TestingRunner): Promise<boolean> {
    const id = receipt.experiment_id;
    try {
      const status = await runner.getExperiment(id);
      if (status.experiment_id !== id || status.task_id !== receipt.parent_task_id) return false;
      if (!diagnosticStopConfirmed(status)) {
        if (!status.cancel_requested && ['PENDING', 'RUNNING'].includes(status.status)) await runner.cancelExperiment(id);
        return false;
      }
      this.writeDiagnosticReceipt({ ...receipt, state: status.status, status });
      return true;
    } catch { return false; }
  }

  async pausedDiagnosticStopped(id: string, parentTasks: readonly string[], control: ControlIdentity): Promise<boolean> {
    if (this.activeDiagnostics.has(id)) return false;
    const receipt = this.diagnosticReceipt(id, control);
    if (!receipt || !parentTasks.includes(receipt.parent_task_id)) return false;
    if (receipt.state === 'NOT_SUBMITTED') return true;
    const status = receipt.status;
    if (status && status.experiment_id === id && status.task_id === receipt.parent_task_id && diagnosticStopConfirmed(status)) return true;
    const task = this.store.task(receipt.parent_task_id);
    requireTestingRequestControl(task, control);
    try { return await this.refreshDiagnosticStop(receipt, this.runnerForExistingTask(task)); }
    catch { return false; } // Keep waiting for the original pinned Runner connection.
  }
  /** Read a completed diagnostic only for its original task and control identity. */
  precisionDiagnosticEvidence(id: string, taskId: string, control: ControlIdentity): { experiment_id: string; hypothesis: string; output: string } | null {
    const receipt = this.diagnosticReceipt(id, control);
    if (!receipt || receipt.parent_task_id !== taskId ||
        receipt.state !== 'SUCCEEDED' || typeof receipt.request?.hypothesis !== 'string' || typeof receipt.output !== 'string') return null;
    return { experiment_id: id, hypothesis: receipt.request.hypothesis.slice(0, 1000), output: receipt.output.slice(0, 12000) };
  }
  requestStatus(requestId: string, controlIdentity?: ControlIdentity): TestingRequestStatus {
    const decision = this.store.requestDecision(requestId, controlIdentity);
    return decision.state === 'CREATED' ? { state: 'CREATED', task_id: decision.task.task_id } : { state: decision.state };
  }
  closeRequest(requestId: string, controlIdentity?: ControlIdentity): TestingRequestStatus {
    const decision = this.store.closeRequest(requestId, controlIdentity);
    return decision.state === 'CREATED' ? { state: 'CREATED', task_id: decision.task.task_id } : { state: decision.state };
  }
  async start(value: CreateTestingTask, options: { requestId?: string; controlIdentity?: ControlIdentity } = {}): Promise<TestingTaskRecord> {
    const input = parseTestingInput(value), digest = testingRequestDigest(input);
    const requestId = options.requestId ?? null;
    const identity = requestId === null ? null : testingRequestIdentity(requestId);
    const previous = (decision: ReturnType<TestingStore['requestDecision']>): TestingTaskRecord | null => {
      if (decision.state === 'CLOSED') throw new ApiError(409, 'TESTING_REQUEST_CLOSED', '原测试创建请求已关闭，请使用新的请求标识。');
      if (decision.state === 'NOT_FOUND') return null;
      if (decision.task.request_digest !== digest) throw new ApiError(409, 'TESTING_REQUEST_CONFLICT', '同一请求标识已用于其他测试条件，请核对原请求。');
      return this.localRecord(decision.task);
    };
    const existing = requestId === null ? null : previous(this.store.requestDecision(requestId, options.controlIdentity));
    if (existing) return existing;
    let resolved: ReturnType<LibraryPackageLoader['resolveSelection']>;
    let preview: TestingPlanPreview;
    try { ({ resolved, preview } = previewTestingPlan(this.catalog, input.plan)); }
    catch (error) { throw new ApiError(400, 'INVALID_TESTING_PLAN', `无法读取测试方案：${(error as Error).message}`); }
    if (input.case_ids) {
      const available = new Set(preview.cases.map(item => item.case_id));
      if (input.case_ids.some(id => !available.has(id))) throw new ApiError(400, 'INVALID_TESTING_CASES', '所选复测用例不属于固定测试方案。');
      preview = { ...preview, cases: preview.cases.filter(item => input.case_ids!.includes(item.case_id)) };
    }
    if ((input.expected_evaluator_digest && input.expected_evaluator_digest !== preview.evaluator.digest) ||
      (input.expected_package_digest && input.expected_package_digest !== preview.package_digest)) throw new ApiError(409, 'TESTING_PLAN_CHANGED', '测试方案或构建设置已变化，请重新读取并确认后开始。');
    if (input.mode !== 'build') try {
      assertGeneratedHarnessResolution(resolved.bundle);
      assertGeneratedHarnessApis(resolved.bundle, { correctness: input.mode !== 'performance', performance: input.mode !== 'correctness', baseline: !!input.baseline, apiSelection: input.api_selection });
      if (input.baseline && (input.mode !== 'performance' || input.api_selection)) assertGeneratedHarnessIndependent(resolved.bundle, input.mode !== 'performance', !!input.api_selection);
    } catch (error) { throw new ApiError(400, 'TESTING_GENERATED_HARNESS_UNSAFE', (error as Error).message); }
    if (input.mode !== 'build' && (!preview.code.setup || (input.mode !== 'performance' && !preview.code.correctness) || (input.mode !== 'correctness' && !preview.code.performance))) throw new ApiError(400, 'TESTING_CODE_NOT_READY', '所选测试代码尚未完成，请上传或生成代码后再开始。');
    for (const subject of [input.candidate, input.baseline]) if (subject?.kind === 'binary' && this.assets.get(subject.asset_id).state !== 'READY') throw new ApiError(400, 'TEST_ASSET_NOT_READY', '请先选择上传库的入口并固定版本。');
    const machine = this.options.machines.resolve(input.machine_id), createdAt = new Date().toISOString();
    if (input.candidate.kind === 'source' && input.candidate.reuse_build_task_id) {
      try { reusableBuild(this.store, input.candidate, machine, options.controlIdentity); }
      catch (error) { if (error instanceof ApiError) throw error; throw new ApiError(409, 'TESTING_BUILD_REUSE_INVALID', (error as Error).message); }
    }
    const runner = this.runner(machine);
    const workspaceRoot = machine.target.workspace_root.replaceAll('\\', '/').replace(/\/+$/, '');
    if (!path.posix.isAbsolute(workspaceRoot)) throw new ApiError(400, 'INVALID_TESTING_WORKSPACE', '执行机器需要 Linux 绝对工作目录，请由维护者完成配置。');
    const taskId = identity?.taskId ?? `testing:${randomUUID()}`, label = (input.name ?? preview.function_name).replace(/[^A-Za-z0-9_.-]+/g, '-').slice(0, 48) || 'test';
    const run = path.posix.join(workspaceRoot, 'testing', `${createdAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${label}-${taskId.slice(-8)}`);
    const task: TestingTaskRecord = { schema_version: 1, task_id: taskId, name: input.name ?? `${preview.function_name} 测试`, request_id: requestId,
      request_digest: digest, ...(options.controlIdentity ? { request_control_identity: options.controlIdentity } : {}), input, plan: preview, machine: { ...machine.identity, connection_key: testingConnectionKey(machine), runner_id: null, hardware: null },
      subjects: { candidate: null, baseline: null }, workspace: { run_root: run, logs_root: path.posix.join(run, 'logs'),
        assets_root: path.posix.join(run, 'development', 'assets', 'source'), runtime_root: path.posix.join(run, 'development', 'runtime') },
      execution: { status: 'PREPARING', phase: 'SNAPSHOTTING', message: '正在固定测试方案与两端版本', cancel_requested: false, submission_attempted: false, failure: null },
      created_at: createdAt, updated_at: createdAt, formal_evidence: false,
      ...(input.baseline && input.mode !== 'performance' && input.mode !== 'build' ? { correctness_execution: 'DUAL_V1' as const } : {}) };
    if (requestId === null) this.store.saveTask(task);
    else {
      const claimed = this.store.claimRequest(task);
      if (!claimed.created) {
        const existingTask = previous(claimed.decision);
        if (existingTask) return existingTask;
        throw new ApiError(503, 'TESTING_REQUEST_UNCONFIRMED', '测试请求状态尚未确认，请按原请求标识核对。');
      }
    }
    try { snapshotValidationAssets(resolved.bundle.root, path.join(this.store.taskRoot(taskId), 'evaluator'), preview.evaluator.digest); }
    catch (error) { return this.store.updateTask(taskId, record => { record.execution.status = 'FAILED'; record.execution.failure = {
      code: 'TESTING_SNAPSHOT_FAILED', stage: 'SNAPSHOTTING', message: this.diagnostic(error) }; record.execution.message = '无法固定测试方案，请重新读取方案后创建新的测试。'; }); }
    const controller = new AbortController(); this.preparing.set(taskId, controller);
    void prepareTestingExecution({ store: this.store, taskId, resolved, assets: this.assets, projects: this.options.projects, machine,
      runner,
      stageBinary: this.options.stageBinary ?? stageTestingBundleViaRunner, signal: controller.signal })
      .catch(error => {
        try {
          this.store.updateTask(taskId, record => {
            if (terminal.has(record.execution.status)) return;
            const cancelled = (controller.signal.aborted || record.execution.cancel_requested) && !record.execution.submission_attempted;
            // Only a documented rejection of the submit request proves that the
            // Runner did not store it. A later cancellation error, or a proxy's
            // HTTP response, cannot prove that an accepted job has stopped.
            const rejected = record.execution.phase === 'SUBMITTING' && isRunnerSubmissionRejected(error);
            const storageUnknown = error instanceof ApiError && ['TESTING_STATE_LOCK_UNAVAILABLE', 'TESTING_STATE_UNCONFIRMED'].includes(error.code);
            const unknown = storageUnknown || record.execution.submission_attempted && !rejected;
            record.execution.status = cancelled && !storageUnknown ? 'CANCELLED' : unknown ? 'UNKNOWN' : 'FAILED';
            record.execution.message = cancelled && !storageUnknown ? '准备已取消，未提交 Runner 实验。' : unknown ? '测试状态尚未确认，请查询原任务；系统不会自动重复提交。' : '测试准备失败，请查看原因并修改条件后创建新的测试。';
            record.execution.failure = cancelled && !storageUnknown ? null : { code: storageUnknown ? error.code : unknown ? 'TESTING_SUBMISSION_UNKNOWN' : 'TESTING_PREPARATION_FAILED', stage: record.execution.phase, message: this.diagnostic(error, machine) };
          });
        } catch {
          // A storage failure must not be converted into a test result or an unhandled rejection.
          console.error(`[corepilot-testing] 无法保存测试 ${taskId} 的准备状态，请检查数据目录并核对原任务。`);
        }
      }).finally(() => this.preparing.delete(taskId));
    return task;
  }
  async analyze(taskId: string, config: OptimizationConfig, controlIdentity?: ControlIdentity, options: {
    retry?: boolean; regenerate?: boolean; modelProjectId?: string; workId?: string; signal?: AbortSignal; progress?: (message: string, usage?: Partial<ModelUsageObservation>) => void;
  } = {}): Promise<TestingAnalysis> {
    options.signal?.throwIfAborted();
    const task = this.store.task(taskId);
    requireTestingRequestControl(task, controlIdentity);
    const modelProjectId = options.modelProjectId;
    if (modelProjectId && task.input.analysis_project_id && modelProjectId !== task.input.analysis_project_id) throw new ApiError(409, 'TESTING_ANALYSIS_PROJECT_MISMATCH', '此测试已绑定分析项目，请使用原项目的模型和预算。');
    const existing = this.store.analysis(taskId);
    if (existing && !options.regenerate) {
      const stale = this.details(task).analysis_stale_reason;
      if (stale) throw new ApiError(409, 'TESTING_ANALYSIS_STALE', stale);
      return existing;
    }
    if (!['SUCCEEDED', 'FAILED'].includes(task.execution.status)) throw new ApiError(409, 'TESTING_ANALYSIS_NOT_READY', '测试尚未完成，完成后才能生成模型分析。');
    let attempt = this.analyzing.get(taskId);
    if (attempt && attempt.workId !== options.workId) throw new ApiError(409, 'TESTING_ANALYSIS_IN_PROGRESS', '该测试已有其他模型分析正在运行，请等待原请求完成后查看结果。');
    if (!attempt) {
      const priorFailure = this.store.analysisFailure(taskId);
      if (priorFailure && !options.retry) throw new ApiError(409, 'TESTING_ANALYSIS_PREVIOUS_FAILURE', priorFailure.message);
      const controller = new AbortController();
      const promise = this.generateAnalysis(taskId, config, task, modelProjectId, !!options.regenerate, options.progress, controller.signal, options.workId).catch(error => {
        controller.signal.throwIfAborted();
        let message = this.diagnostic(error);
        try { const secret = resolveOptimizationApiKey(config).apiKey; if (secret) message = message.split(secret).join('[redacted]'); } catch { /* Keep the original diagnostic. */ }
        message = message.replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [redacted]').replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted]')
          .replace(/((?:api[_-]?key|access[_-]?token|password|secret)\s*[:=]\s*)[^\s,"'}]+/gi, '$1[redacted]');
        message = modelErrorMessage(message);
        this.store.saveAnalysisFailure(taskId, message);
        throw new ApiError(502, 'TESTING_ANALYSIS_FAILED', message);
      }).finally(() => this.analyzing.delete(taskId));
      attempt = { controller, promise, ...(options.workId ? { workId: options.workId } : {}) };
      this.analyzing.set(taskId, attempt);
    }
    const { controller, promise } = attempt;
    const abort = () => controller.abort(options.signal?.reason);
    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener('abort', abort, { once: true });
    try { return await promise; }
    finally { options.signal?.removeEventListener('abort', abort); }
  }
  private async generateAnalysis(taskId: string, config: OptimizationConfig, task: TestingTaskRecord, modelProjectId?: string, replace = false,
    progress?: (message: string, usage?: Partial<ModelUsageObservation>) => void, signal?: AbortSignal, workId?: string): Promise<TestingAnalysis> {
    const details = await this.get(taskId), summary = details.summary;
    signal?.throwIfAborted();
    const apiKey = resolveOptimizationApiKey(config).apiKey;
    const model = { endpoint: config.model.endpoint, modelId: config.model.model_id, apiKey,
      reasoningEffort: modelReasoningEffort(config.model), maxOutputTokens: config.model.max_output_tokens };
    const models = createPiModels(model), selected = models.getModel(COREPILOT_PI_PROVIDER_ID, model.modelId);
    if (!selected) throw new Error('请先配置可用的项目模型');
    const transport = createModelTransport(resolveOptimizationProxy(config)?.proxy);
    try {
      const recordUsage = createModelUsageRecorder(this.options.dataDir, {
        stage: 'TESTING_ANALYSIS', model: model.modelId, task_id: taskId,
        ...(task.input.analysis_project_id ? { project_id: task.input.analysis_project_id } : {}),
        ...(workId ? { work_id: workId } : {}),
      });
      const observedTransport = observeGenerationModel(withModelInactivityTimeout(transport.fetch, config.model.inactivity_timeout_ms), usage => {
        recordUsage(usage);
        progress?.('模型正在分析实测结果', usage);
      });
      const observedFetch = (modelProjectId ?? task.input.analysis_project_id)
        ? budgetedFetch(this.options.dataDir, (modelProjectId ?? task.input.analysis_project_id)!, 'TESTING_ANALYSIS', observedTransport)
        : observedTransport;
      const timeout = config.model.timeout_ms > 0 ? AbortSignal.timeout(config.model.timeout_ms) : undefined;
      const modelSignal = signal && timeout ? AbortSignal.any([signal, timeout]) : signal ?? timeout;
      const fetch = withModelAbortSignal(observedFetch, modelSignal);
      let submitted: { interpretation: string; possible_causes: string; next_checks: string } | null = null;
      const tool: AgentTool = { name: 'submit_testing_analysis', label: '提交测试分析',
        description: 'Submit a bounded interpretation of the saved independent testing facts.',
        parameters: Type.Object({ interpretation: Type.String({ minLength: 1, maxLength: 2500 }),
          possible_causes: Type.String({ minLength: 1, maxLength: 2500 }), next_checks: Type.String({ minLength: 1, maxLength: 2500 }) }),
        execute: async (_id, value) => {
          const item = value as { interpretation: string; possible_causes: string; next_checks: string };
          if (![item.interpretation, item.possible_causes, item.next_checks].every(part => typeof part === 'string' && part.trim().length > 0 && part.length <= 2500)) throw new Error('分析内容不完整');
          const ulpError = validateUlpClaims([item.interpretation, item.possible_causes, item.next_checks].join('\n'), ulpEvidence(taskId, summary), false);
          if (ulpError) throw new Error(ulpError);
          submitted = { interpretation: item.interpretation.trim(), possible_causes: item.possible_causes.trim(), next_checks: item.next_checks.trim() };
          return { content: [{ type: 'text', text: 'Analysis recorded as model interpretation, not experimental evidence.' }], details: {} };
        } };
      const comparisons = summary.comparisons.slice(0, 64).map(item => ({ workload_id: item.workload_id, threads: item.threads,
        critical: item.critical, speedup: item.speedup, interval: item.interval, conclusion: item.conclusion,
        baseline_median: item.baseline_median, candidate_median: item.candidate_median }));
      const cleanLog = (text: string) => (apiKey ? text.split(apiKey).join('[redacted]') : text)
        .replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [redacted]')
        .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted]')
        .replace(/((?:api[_-]?key|access[_-]?token|password|secret)\s*[:=]\s*)[^\s,"'}]+/gi, '$1[redacted]');
      const readRecord = createPrecisionRecordReader(() => details, (id, digest) => this.precisionCapture(id, digest), cleanLog);
      const diagnosticOutput = task.execution.status === 'FAILED' && details.output ? {
        stdout_tail: cleanLog(details.output.stdout.slice(-12000)), stderr_tail: cleanLog(details.output.stderr.slice(-6000)),
        truncated: details.output.truncated,
      } : null;
      const correctnessFacts = precisionEvidenceIndex(details);
      const hasCorrectnessMeasurements = details.measurements.some(row => row.kind === 'CORRECTNESS_CASE');
      const crossLibrary = summary.cross_library_correctness;
      const prompt = JSON.stringify({ function: task.plan.function_name, api_selection: task.input.api_selection ?? null, mode: task.input.mode, execution: task.execution,
        input_preflight: task.input_preflight ?? null,
        subjects: { candidate: task.subjects.candidate ? { name: task.subjects.candidate.name, version: task.subjects.candidate.version, kind: task.subjects.candidate.kind, artifact_sha256: task.subjects.candidate.artifact_sha256 } : null,
          baseline: task.subjects.baseline ? { name: task.subjects.baseline.name, version: task.subjects.baseline.version, kind: task.subjects.baseline.kind, artifact_sha256: task.subjects.baseline.artifact_sha256 } : null },
        library_signals: summary.library_signals, unattributed_sigill: summary.unattributed_sigill, evaluator_correctness: summary.correctness, baseline_correctness: summary.baseline_correctness,
        cross_library_correctness: crossLibrary,
        reference_and_tolerance: task.plan.correctness, selected_case_ids: task.input.case_ids,
        correctness_facts: cleanLog(JSON.stringify(correctnessFacts)),
        ...(hasCorrectnessMeasurements ? {} : { correctness_measurements: 'No correctness measurements were saved. Analyze the recorded execution result and failure log only.' }),
        performance: summary.performance, performance_comparisons: comparisons, diagnostic_output: diagnosticOutput });
      const reply = await runPiAgentRuntime(prompt, { systemPrompt: 'You are an independent testing analysis agent. Treat supplied execution, correctness, performance and identity fields as facts. input_preflight UNAVAILABLE_RUNNER means the Runner did not run input preflight; PLANNED means planned only and does not prove execution, non-execution or passing; null means unknown. Do not invent measurements, hardware, causes, tolerances or approvals. Evaluator correctness is not a cross-library comparison: never claim the two libraries were called with the same input or passed comparison unless cross-library evidence verifies that conclusion. cross_library_correctness.cases is the deterministic direct comparison of the two captured calls and their actual buffers, not an inference from two reference PASS results. For numerical ULP claims use only each case’s recorded ulp.max_distance, and explicitly include the case ID and 最大 ULP in the same sentence with the exact integer. Write each numerical ULP claim as its own sentence, without other numerical values. If ulp is absent or unavailable say ULP 未测. Never infer ULP from decimals or use reference errors as cross-library ULP. The supplied index already contains the direct comparison for each case; use the record-reading tool only if you need details not present there. The candidate and baseline correctness commands run as separate test processes; identical_input means their captured argument and input bytes match, not that they share one process or physical buffer. performance_comparisons contains only performance data and may correctly be empty in a correctness-only task; do not use it to deny the direct correctness comparison. A source build artifact path may predate the test execution: do not mistake its directory timestamp for a separate test environment. Concisely summarize the recorded cases and highlight the largest available errors, differing and representative cases with their IDs; the saved test record contains the complete per-case details, so do not repeat every case in the bounded analysis. mismatched_elements counts values exceeding a provisional tolerance, not bitwise differences; zero can coexist with bitwise_equal=false and does not prove an UNVERIFIED case passed. Cross-library relative error uses the baseline output as denominator; reference error uses the reference. Distinguish bitwise equality from rounding to recorded decimal_places; null means no available decimal-place conclusion, and a recorded value is a per-case observation, not a universal precision standard. Mention unavailable values and incomplete or truncated facts explicitly. Base the conclusion on recorded output and error, rather than merely listing a PASS label. Separate interpretation, explicitly hypothetical possible causes, and next checks. Submit in Chinese using the tool. State the scope and limitations of this test. Never turn an independent test into an optimization approval or delivery decision.',
        model: selected, tools: hasCorrectnessMeasurements ? [readRecord, tool] : [tool], streamFn: createPiToolSubmissionStream(models, fetch),
        deduplicateReadTools: [readRecord.name],
        onEvent: event => {
          if (event.type === 'tool_execution_start' && event.toolName === readRecord.name) progress?.('模型正在读取原始精度记录');
        },
        thinkingLevel: modelReasoningEffort(config.model) ?? 'off', signal: modelSignal,
        maxTurns: Infinity, maxToolCalls: Infinity, stopAfterSuccessfulTools: [tool.name], requireSuccessfulStopTool: true,
        textOnlyFollowUp: { maxAttempts: Infinity, message: 'Submit the bounded analysis using submit_testing_analysis; keep hypotheses distinct from facts.' } });
      signal?.throwIfAborted();
      if (!reply.ok || !submitted) {
        // Preserve the actual feedback when the model repeatedly fails the
        // submission contract; a generic stall alone is not actionable.
        const lastToolError = [...reply.messages].reverse().find(message => message.role === 'toolResult' && message.isError);
        const feedback = lastToolError?.role === 'toolResult'
          ? lastToolError.content.filter(part => part.type === 'text').map(part => part.text).join(' ').slice(0, 1200) : '';
        const reason = reply.error ? modelErrorMessage(reply.error) : '模型未提交有效的测试分析，请检查模型服务和工具调用能力';
        throw new Error(feedback ? `${reason}；最后一次工具反馈：${feedback}` : reason);
      }
      const analysis: TestingAnalysis = { ...(submitted as { interpretation: string; possible_causes: string; next_checks: string }), model: model.modelId, created_at: new Date().toISOString(),
        facts_digest: analysisFactsDigest(details.task, summary, details.measurements) };
      if (!this.store.saveAnalysis(taskId, analysis, replace)) return this.store.analysis(taskId) ?? analysis;
      return analysis;
    } finally { await transport.close(); }
  }
  private localRecord(task: TestingTaskRecord): TestingTaskRecord {
    if (task.execution.status === 'PREPARING' && !this.preparing.has(task.task_id)) {
      return { ...task, execution: { ...task.execution, status: 'UNKNOWN', message: task.execution.submission_attempted
        ? '正在核对原 Runner 作业；系统不会重复提交。' : '无法确认原控制进程是否仍在准备；请核对原任务，系统不会自动重试。' } };
    }
    return task;
  }
  list(): TestingTaskRecord[] { return this.store.tasks().map(task => this.localRecord(task)); }
  /** Read only the persisted task and its local status projection, without computing results. */
  localTask(taskId: string): TestingTaskRecord { return this.localRecord(this.store.task(taskId)); }
  /** Read saved facts without contacting Runner or mutating the task. */
  localDetails(taskId: string): TestingTaskDetails { return this.details(this.localTask(taskId)); }
  assertRequestControl(taskId: string, expected: ControlIdentity | undefined, current: () => ControlIdentity): void {
    const task = this.store.task(taskId);
    if (expected) requireTestingRequestControl(task, expected);
    else if ('request_control_identity' in task) requireTestingRequestControl(task, current());
  }
  canReconcile(task: TestingTaskRecord, current?: ControlIdentity): boolean {
    if (!('request_control_identity' in task)) return true;
    if (!current) return false;
    try { requireTestingRequestControl(task, current); return true; } catch { return false; }
  }
  /** Refresh persisted list projections without holding the browser request open. */
  refreshActive(allowed: (task: TestingTaskRecord) => boolean = () => true): void {
    if (this.refreshing) return;
    const ids = this.store.tasks().filter(task => allowed(task) && task.execution.submission_attempted && !terminal.has(task.execution.status)).map(task => task.task_id);
    this.refreshing = (async () => {
      for (let offset = 0; offset < ids.length; offset += 4) await Promise.allSettled(ids.slice(offset, offset + 4).map(id => this.get(id)));
    })().finally(() => { this.refreshing = null; });
  }
  private details(task: TestingTaskRecord): TestingTaskDetails {
    const cached = this.store.cache(task.task_id);
    const currentCache = cached && isDeepStrictEqual(cached.task.execution, task.execution);
    const measurements = cached?.measurements ?? [], summary = summarizeTestingTask(task, measurements, (digest, size) => this.readPrecisionCapture(task.task_id, digest, size), cached?.commands), analysis = this.store.analysis(task.task_id);
    const stale = staleAnalysisReason(analysis, task, summary, measurements);
    return { task, status: currentCache ? cached.status : null, commands: cached?.commands ?? [], measurements: cached?.measurements ?? [], output: cached?.output ?? null,
      analysis: stale ? null : analysis, ...(stale ? { analysis_stale_reason: stale } : {}), summary, formal_evidence: false };
  }
  get(taskId: string): Promise<TestingTaskDetails> {
    const current = this.reading.get(taskId);
    if (current) return current;
    const reading = this.readDetails(taskId).finally(() => { this.reading.delete(taskId); });
    this.reading.set(taskId, reading);
    return reading;
  }
  private async readDetails(taskId: string): Promise<TestingTaskDetails> {
    const observed = this.store.task(taskId);
    let task = this.localRecord(observed);
    const cached = this.store.cache(taskId);
    const currentCache = cached && isDeepStrictEqual(cached.task.execution, task.execution);
    if (!task.execution.submission_attempted || (terminal.has(task.execution.status) && (currentCache || !task.machine.runner_store_instance_id || task.execution.failure?.code === 'TESTING_PREPARATION_FAILED')) ||
      (this.preparing.has(taskId) && task.execution.phase !== 'SUBMITTED')) return this.details(task);
    try {
      const runner = this.runnerForExistingTask(task);
      let status = await runner.getExperiment(taskId);
      if (status.experiment_id !== taskId) throw new Error('Runner 返回了其他测试任务，无法确认本次状态。');
      const current = this.store.task(taskId);
      if (current.execution.cancel_requested && !terminal.has(current.execution.status) && !terminal.has(status.status) && !status.cancel_requested) {
        const receipt = await runner.cancelExperiment(taskId);
        if (receipt.experiment_id !== taskId) throw new Error('Runner 取消回执与测试任务身份不一致。');
        status = await runner.getExperiment(taskId);
        if (status.experiment_id !== taskId) throw new Error('Runner 返回了其他测试任务，无法确认本次状态。');
      }
      const [commands, measurements, output] = await Promise.all([runner.getCommandExecutions(taskId), runner.getMeasurements(taskId), runner.getExecutionOutput(taskId)]);
      if (commands.experiment_id !== taskId || measurements.experiment_id !== taskId ||
        commands.command_executions.some(command => command.experiment_id !== taskId) || measurements.measurements.some(measurement => measurement.experiment_id !== taskId)) throw new Error('Runner 测量或命令记录与测试任务身份不一致。');
      if (terminal.has(status.status)) await this.collectPrecisionCaptures(taskId, runner, measurements.measurements);
      let applied = false;
      task = this.store.updateTask(taskId, record => {
        if (!isDeepStrictEqual(record.execution, observed.execution) || terminal.has(record.execution.status) && record.execution.status !== status.status) return;
        applied = true; record.execution.status = status.status; record.execution.phase = status.current_step ?? status.status;
        record.execution.cancel_requested ||= status.cancel_requested; record.execution.message = status.queue?.reason ?? (status.cancel_requested && !terminal.has(status.status) ? '已请求取消，等待 Runner 确认停止。' : null);
        record.execution.failure = status.failure ? { code: status.failure.code, stage: status.failure.step ?? 'RUNNER', message: status.failure.message } : null; });
      if (!applied) return this.details(this.localRecord(task));
      const details: TestingTaskDetails = { task, status, commands: commands.command_executions, measurements: measurements.measurements, output,
        summary: summarizeTestingTask(task, measurements.measurements, (digest, size) => this.readPrecisionCapture(taskId, digest, size), commands.command_executions), formal_evidence: false };
      if (!this.store.saveResult(details)) return this.details(this.localRecord(this.store.task(taskId)));
      return details;
    } catch (error) {
      const machine = (() => { try { return this.options.machines.resolve(task.machine.machine_id); } catch { return undefined; } })();
      const identityProblem = error instanceof RunnerClientError && ['RUNNER_STORE_MISMATCH', 'RUNNER_STORE_IDENTITY_UNAVAILABLE', 'RUNNER_STORE_GUARD_UNAVAILABLE'].includes(error.code);
      task = this.store.updateTask(taskId, record => {
        if (!isDeepStrictEqual(record.execution, observed.execution) || terminal.has(record.execution.status)) return;
        record.execution.status = 'UNKNOWN'; record.execution.message = error instanceof ApiError ? error.message : identityProblem
        ? this.diagnostic(error, machine) : '暂时无法核对 Runner 状态，请继续查询原任务；系统不会重复提交。';
        record.execution.failure = { code: error instanceof ApiError ? error.code : error instanceof RunnerClientError ? error.code : 'TESTING_RECONCILIATION_FAILED', stage: 'RECONCILE', message: this.diagnostic(error, machine) }; });
      return this.details(task);
    }
  }
  async cancel(taskId: string): Promise<TestingTaskDetails> {
    let task = this.store.updateTask(taskId, record => {
      if (terminal.has(record.execution.status)) return;
      record.execution.cancel_requested = true;
      if (!record.execution.submission_attempted && !this.preparing.has(taskId)) {
        record.execution.status = 'UNKNOWN'; record.execution.message = '已请求取消，无法确认原控制进程是否仍在准备；请继续核对原任务。';
      } else record.execution.message = '已请求取消，正在等待停止确认。';
    });
    if (terminal.has(task.execution.status)) return this.get(taskId);
    if (!task.execution.submission_attempted) {
      const controller = this.preparing.get(taskId);
      if (controller) controller.abort();
      return this.details(task);
    }
    try {
      const receipt = await this.runnerForExistingTask(task).cancelExperiment(taskId);
      if (receipt.experiment_id !== taskId) throw new Error('Runner 取消回执与测试任务身份不一致。');
      task = this.store.updateTask(taskId, record => { if (!terminal.has(record.execution.status)) record.execution.status = receipt.status; record.execution.cancel_requested = true; });
    } catch (error) {
      task = this.store.updateTask(taskId, record => { if (terminal.has(record.execution.status)) return;
        record.execution.status = 'UNKNOWN'; record.execution.message = '取消尚未确认，请继续查询原任务；不会将仍可能运行的作业标成已停止。';
        record.execution.failure = { code: 'TESTING_CANCEL_UNKNOWN', stage: 'CANCEL', message: this.diagnostic(error) }; });
    }
    return this.get(taskId);
  }
}
