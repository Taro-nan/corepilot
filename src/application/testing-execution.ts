import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ProjectRecord } from '../contracts/project.js';
import type { ResolvedExecutionMachine } from '../contracts/execution-machine.js';
import type { ExperimentExecutionPlan, ExperimentExecutionStep } from '../contracts/runner-rpc.js';
import { OPTIMIZATION_DOMAIN_SCHEMA_VERSION, type Experiment } from '../contracts/optimization-domain.js';
import type { TestingPreparedSubject, TestingTaskRecord, TestingSubject } from '../contracts/testing.js';
import type { ControlIdentity } from '../contracts/control-identity.js';
import { stageContentTreeViaRunner } from '../workspace/runner-content-staging.js';
import { createFormalEvaluatorSteps } from '../evaluator/formal-plan.js';
import { expandCpuSet } from '../evaluator/validation-test-plan.js';
import { requireTestingRequestControl, type TestingStore } from '../storage/testing-store.js';
import type { TestingAssetService } from './testing-assets.js';
import { freezeSourceSubject, stageBinarySubject, stageSourceSubject, type TestingBinaryStager, type TestingRunner, type TestingSubjectContext } from './testing-subjects.js';
import type { ResolvedTestingPlan } from './testing-plan.js';
import { requireRunnerArtifactPathCheck, requireRunnerSamplingOrder, requireRunnerStoreIdentity } from '../client/runner-client.js';
import { commandForTestingSubject } from './testing-runtime-load.js';

/** Inspect the exported ABI without running library initializers. */
export const CHECK_EXPORTED_API = `import subprocess, sys
p, api, role = sys.argv[1:]
r = subprocess.run(['nm', '-D', '--defined-only', p], capture_output=True, text=True, timeout=20)
if r.returncode: raise RuntimeError('Cannot inspect selected library exports: ' + r.stderr[-1000:])
names = [line.split()[-1].split('@', 1)[0] for line in r.stdout.splitlines() if line.split()]
if api not in names:
    cpp = [name for name in names if name.startswith('_Z')]
    d = subprocess.run(['c++filt'], input='\\n'.join(cpp) + '\\n', capture_output=True, text=True, timeout=20)
    if d.returncode: raise RuntimeError('Cannot inspect C++ exports: ' + d.stderr[-1000:])
    matches = [name for name in d.stdout.splitlines() if name.startswith(api + '(')]
    if len(matches) != 1: raise RuntimeError('Selected API ' + api + ' is missing or ambiguous in ' + role + ' library')
print('Found selected API', api, 'for', role)`;

export interface TestingPreparation {
  store: TestingStore;
  taskId: string;
  resolved: ResolvedTestingPlan;
  assets: TestingAssetService;
  projects: { get(id: string): ProjectRecord };
  machine: ResolvedExecutionMachine;
  runner: TestingRunner;
  stageBinary: TestingBinaryStager;
  signal: AbortSignal;
}
export function testingConnectionKey(machine: ResolvedExecutionMachine): string {
  return createHash('sha256').update(JSON.stringify({ runner: machine.runner, target: machine.target })).digest('hex');
}
function phase(context: TestingPreparation, name: string, message: string, submission = false): TestingTaskRecord {
  context.signal.throwIfAborted();
  return context.store.updateTask(context.taskId, record => {
    if (record.execution.cancel_requested) throw new Error('测试准备已取消。');
    if (['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(record.execution.status)) throw new Error('测试已结束，不能继续准备。');
    record.execution.phase = name; record.execution.message = message;
    if (submission) record.execution.submission_attempted = true;
  });
}
function subjectIdentity(subject: TestingPreparedSubject) {
  return { id: subject.kind === 'source' ? `source:${subject.version}` : `binary:${subject.asset_id}`, version: subject.version,
    ...(subject.artifact_sha256 ? { digest: subject.artifact_sha256 } : {}) };
}

/** Reuse only a completed preflight bound to the same source, control and Runner connection. */
export function reusableBuild(store: TestingStore, candidate: Extract<TestingSubject, { kind: 'source' }>,
  machine: ResolvedExecutionMachine, controlIdentity?: ControlIdentity): { subject: TestingPreparedSubject; runnerStoreInstanceId: string } {
  if (!candidate.reuse_build_task_id || !candidate.commit || !candidate.build || !candidate.artifact) throw new Error('复用构建需要固定源码、构建配置和预检任务。');
  const prior = store.task(candidate.reuse_build_task_id);
  if (prior.request_control_identity && !controlIdentity) throw new Error('构建预检绑定了原控制端，请使用原控制端身份。');
  requireTestingRequestControl(prior, controlIdentity);
  const { reuse_build_task_id: _reuse, ...expected } = candidate;
  const cached = store.cache(prior.task_id);
  const subject = prior.subjects.candidate;
  if (prior.input.mode !== 'build' || prior.execution.status !== 'SUCCEEDED' || !cached ||
      !isDeepStrictEqual(cached.task.execution, prior.execution) || !isDeepStrictEqual(prior.input.candidate, expected) ||
      prior.machine.machine_id !== machine.identity.machine_id || prior.machine.connection_key !== testingConnectionKey(machine) ||
      !prior.machine.runner_store_instance_id || !subject?.source || subject.source.commit !== candidate.commit) {
    throw new Error('构建预检与本次源码、配置或执行机器不一致，无法复用。');
  }
  const built = cached.commands.some(command => command.step === 'BUILD' && command.exit_code === 0 && !command.timed_out && !command.cancelled);
  const check = cached.commands.find(command => command.step === 'EVALUATOR_SETUP' && command.exit_code === 0 && !command.timed_out && !command.cancelled);
  const hash = check && !check.stdout_truncated ? check.stdout.trimEnd().split(/\r?\n/).at(-1)?.match(/^([a-f0-9]{64})\s+.+$/i)?.[1] : undefined;
  if (!built || !hash) throw new Error('构建预检缺少成功的构建和产物摘要，无法复用。');
  return { subject: { ...structuredClone(subject), artifact_sha256: hash.toLowerCase() }, runnerStoreInstanceId: prior.machine.runner_store_instance_id };
}

/** Prepare two explicit subjects, then submit exactly one existing Runner experiment. */
export async function prepareTestingExecution(context: TestingPreparation): Promise<void> {
  let record = context.store.task(context.taskId);
  const buildSteps: ExperimentExecutionStep[] = [];
  const shared = { projects: context.projects, resolved: context.resolved, assets: context.assets, machine: context.machine,
    runner: context.runner, stageBinary: context.stageBinary, signal: context.signal };
  for (const role of ['candidate', 'baseline'] as const) {
    const subject = record.input[role];
    if (subject?.kind !== 'source') continue;
    if (subject.reuse_build_task_id) continue;
    phase(context, 'FREEZING_SOURCE', `正在固定${role === 'candidate' ? '被测' : '比较'}源码版本`);
    const pinned = await freezeSourceSubject(subject, { ...shared, remoteRoot: path.posix.join(record.workspace.run_root, 'subjects', role) });
    context.signal.throwIfAborted();
    context.store.updateTask(context.taskId, task => { task.subjects[role] = pinned; });
  }
  record = phase(context, 'CHECKING_MACHINE', '正在核对执行机器、资源与 Runner 能力');
  const probe = await context.runner.probe(context.signal);
  const runnerStoreInstanceId = requireRunnerStoreIdentity(probe.health);
  context.runner.bindStoreIdentity(runnerStoreInstanceId);
  if (record.input.candidate.kind === 'source' && record.input.candidate.reuse_build_task_id) {
    const reused = reusableBuild(context.store, record.input.candidate, context.machine, record.request_control_identity);
    if (reused.runnerStoreInstanceId !== runnerStoreInstanceId) throw new Error('构建预检属于不同的 Runner 数据库，无法复用。');
    context.store.updateTask(context.taskId, task => { task.subjects.candidate = reused.subject; });
  }
  requireRunnerArtifactPathCheck(probe.health);
  if (record.input.baseline && record.input.mode !== 'performance' && record.input.mode !== 'build' && probe.health.capabilities?.independent_correctness_v1 !== 1) {
    throw new Error('执行机器 Runner 不支持双库正确性执行，请更新 Runner 后创建新测试。');
  }
  if (probe.health.resource_enforcement !== 'REQUIRED' || probe.health.capabilities?.controlled_validation !== 1) throw new Error('执行机器需要支持受控测试并启用资源约束，请由维护者更新 Runner。');
  if (probe.health.capabilities?.source_archive_upload !== 1) throw new Error('请更新执行机器 Runner，以支持测试文件和库包的 RPC 上传。');
  let testPlan = record.plan.test_plan;
  if (record.input.mode !== 'correctness' && record.input.mode !== 'build') requireRunnerSamplingOrder(probe.health, testPlan.sampling.order);
  if (!testPlan.execution_matrix && !testPlan.resources.cpu_set) {
    const nodeLists = probe.machine.cpu_topology?.node_cpu_lists;
    const nodeCpuSet = nodeLists?.[`node${testPlan.resources.numa_node}`] ?? nodeLists?.[String(testPlan.resources.numa_node)];
    const defaultCpuSet = nodeCpuSet ?? probe.machine.cpu_topology?.online_cpus ?? '';
    if (!defaultCpuSet) throw new Error('测试方案尚未指定 CPU 集合，请先完善测试条件。');
    context.store.updateTask(context.taskId, task => {
      if (!task.plan.test_plan.execution_matrix && !task.plan.test_plan.resources.cpu_set) task.plan.test_plan.resources.cpu_set = defaultCpuSet;
    });
    record = context.store.task(context.taskId);
    testPlan = record.plan.test_plan;
  }
  if (testPlan.execution_matrix && probe.health.capabilities?.resource_matrix !== 1) throw new Error('请更新 Runner，以支持多线程和绑核矩阵。');
  const online = probe.machine.cpu_topology?.online_cpus;
  const available = online ? new Set(expandCpuSet(online)) : null;
  const nodes = probe.machine.cpu_topology?.node_cpu_lists;
  for (const resources of testPlan.execution_matrix?.profiles ?? [testPlan.resources]) {
    if (available && expandCpuSet(resources.cpu_set).some(cpu => !available.has(cpu))) throw new Error('测试 CPU 集合包含目标机器未上线的 CPU，请修改测试条件。');
    if (nodes && Object.keys(nodes).length) {
      const node = nodes[`node${resources.numa_node}`] ?? nodes[String(resources.numa_node)];
      if (!node || expandCpuSet(resources.cpu_set).some(cpu => !new Set(expandCpuSet(node)).has(cpu))) throw new Error('测试 CPU 集合与所选 NUMA 节点不匹配，请修改测试条件。');
    }
  }
  context.store.updateTask(context.taskId, task => { task.machine.hardware = probe.machine; task.machine.runner_id = probe.health.runner_id;
    task.machine.runner_store_instance_id = runnerStoreInstanceId; });
  for (const role of ['candidate', 'baseline'] as const) {
    record = context.store.task(context.taskId);
    const subject = record.input[role]; if (!subject) continue;
    phase(context, 'STAGING_SUBJECTS', `正在准备${role === 'candidate' ? '被测' : '比较'}库及依赖`);
    const subjectContext: TestingSubjectContext = { ...shared, localRoot: path.join(context.store.taskRoot(context.taskId), role),
      remoteRoot: path.posix.join(record.workspace.run_root, 'subjects', role), machineDigest: probe.machine.machine_identity_sha256, runnerStoreInstanceId };
    let prepared = record.subjects[role];
    if (subject.kind === 'source') {
      if (!subject.reuse_build_task_id) buildSteps.push(await stageSourceSubject(prepared!, subjectContext));
    } else prepared = await stageBinarySubject(subject, subjectContext);
    context.signal.throwIfAborted();
    context.store.updateTask(context.taskId, task => { task.subjects[role] = prepared; });
  }
  if (record.input.mode === 'build') {
    record = context.store.task(context.taskId);
    const candidate = record.subjects.candidate!;
    const script = `set -eu
p=$(realpath -e -- "$1")
case "$p" in "$2"/*|"$3"/*) ;; *) echo "artifact escapes isolated build workspace" >&2; exit 1;; esac
test -f "$p" && test -s "$p" || { echo "artifact missing or empty" >&2; exit 1; }
case "$p" in
  *.so|*.so.*)
    python3 -c "$5" "$p" "$4" candidate
    ;;
  *) echo "Non-shared artifact: dynamic loading was not checked." ;;
esac
sha256sum -- "$p"`;
    const experiment: Experiment = { schema_version: OPTIMIZATION_DOMAIN_SCHEMA_VERSION, experiment_id: record.task_id, task_id: record.task_id,
      candidate_id: subjectIdentity(candidate).id, type: 'DEVELOPMENT_FEEDBACK', status: 'PENDING', validity: 'UNKNOWN', failure_category: null,
      evaluator: { id: record.plan.evaluator.id, version: record.plan.evaluator.version, digest: record.plan.evaluator.digest }, baseline: { id: 'none' },
      declared_context: { classification: 'INDEPENDENT_TEST_BUILD_PREFLIGHT', formal_evidence: false, subjects: record.subjects,
        machine_identity_sha256: probe.machine.machine_identity_sha256, runner_store_instance_id: runnerStoreInstanceId },
      observed_context: null, evaluation: null, started_at: null, ended_at: null, created_at: record.created_at, updated_at: new Date().toISOString() };
    const steps: ExperimentExecutionStep[] = [...buildSteps, { step: 'EVALUATOR_SETUP', command: { executable: 'bash',
      args: ['-e', '-o', 'pipefail', '-c', script, 'artifact-check', candidate.artifact_path, candidate.source!.workspace, candidate.source!.build_root, record.plan.function_name, CHECK_EXPORTED_API],
      cwd: candidate.source!.workspace, environment: { LD_LIBRARY_PATH: candidate.library_paths.join(':') }, timeout_ms: 60000 } }];
    phase(context, 'SUBMITTING', '正在向 Runner 提交源码构建预检', true);
    const submitted = await context.runner.submitExperiment({ experiment, steps, output_directory: record.workspace.logs_root });
    if (submitted.experiment_id !== context.taskId) throw new Error('Runner 提交回执与构建预检任务身份不一致。');
    record = context.store.updateTask(context.taskId, task => {
      if (['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(task.execution.status)) return;
      if (task.execution.status === 'PREPARING') task.execution.status = 'PENDING';
      task.execution.phase = 'SUBMITTED'; task.execution.message = '构建预检已提交 Runner。';
    });
    if (record.execution.cancel_requested && !['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(record.execution.status)) await context.runner.cancelExperiment(context.taskId);
    return;
  }
  record = phase(context, 'STAGING_TESTS', '正在上传本次固定版本的测试代码与输入清单');
  const localAssets = path.join(context.store.taskRoot(context.taskId), 'evaluator');
  await stageContentTreeViaRunner({ localRoot: localAssets, remoteRoot: record.workspace.assets_root,
    runner: context.runner, signal: context.signal });
  record = context.store.task(context.taskId);
  const candidate = record.subjects.candidate!, baseline = record.subjects.baseline ?? candidate;
  const correctnessTimeoutMs = record.input.correctness_timeout_ms ?? 120_000;
  const artifact = (subject: TestingPreparedSubject) => ({ artifactId: subjectIdentity(subject).id,
    path: subject.artifact_path, sha256: subject.artifact_sha256, dependencies: subject.dependencies });
  const expanded = createFormalEvaluatorSteps({ bundle: { ...context.resolved.bundle, root: localAssets }, testPlan, stagedEvaluatorRoot: record.workspace.assets_root,
    runtimeRoot: record.workspace.runtime_root, candidateArtifact: artifact(candidate), baselineArtifact: artifact(baseline),
    ...(candidate.source ? { candidateSourceRoot: candidate.source.workspace } : {}), candidateLibraryPaths: candidate.library_paths,
    baselineLibraryPaths: baseline.library_paths, correctnessTimeoutMs, performanceTimeoutMs: 120_000,
    includePerformance: record.input.mode !== 'correctness' });
  const chosenCases = record.input.case_ids ? new Set(record.input.case_ids) : null;
  const includeCase = (step: ExperimentExecutionStep) => step.step !== 'CORRECTNESS' || !chosenCases || chosenCases.has(step.formal_context?.subject_id ?? '');
  const dual = !!record.subjects.baseline && record.input.mode !== 'performance';
  const baselineCorrectness = dual ? createFormalEvaluatorSteps({ bundle: { ...context.resolved.bundle, root: localAssets }, testPlan,
    stagedEvaluatorRoot: record.workspace.assets_root, runtimeRoot: record.workspace.runtime_root,
    candidateArtifact: artifact(baseline), baselineArtifact: artifact(baseline), candidateLibraryPaths: baseline.library_paths,
    correctnessTimeoutMs, performanceTimeoutMs: 120_000, includePerformance: false }).filter(step => step.step === 'CORRECTNESS' && includeCase(step)) : [];
  let baselineIndex = 0;
  const paired = expanded.filter(includeCase).flatMap(step => {
    if (!dual || step.step !== 'CORRECTNESS') return [step];
    const withRole = (item: ExperimentExecutionStep, role: 'CANDIDATE' | 'BASELINE'): ExperimentExecutionStep => ({
      ...item, independent_correctness: true, formal_context: { ...item.formal_context!, role },
      command: { ...item.command, environment: { ...item.command.environment, COREPILOT_CORRECTNESS_ROLE: role } },
    });
    return [withRole(step, 'CANDIDATE'), withRole(baselineCorrectness[baselineIndex++], 'BASELINE')];
  });
  // Inspect exports without loading libraries: initializers can start threads or
  // hang even before a test begins. Execution still resolves the actual symbol.
  const symbolChecks: ExperimentExecutionStep[] = record.input.api_selection && dual
    ? ([['candidate', candidate, record.input.api_selection.candidate], ['baseline', baseline, record.input.api_selection.baseline]] as const).map(([role, subject, api]) => ({
      step: 'EVALUATOR_SETUP', command: { executable: 'python3',
        args: ['-c', CHECK_EXPORTED_API, subject.artifact_path, api, role],
        cwd: record.workspace.assets_root, environment: { LD_LIBRARY_PATH: subject.library_paths.join(':') }, timeout_ms: 60000 },
    })) : [];
  const steps: ExperimentExecutionStep[] = [...buildSteps, ...symbolChecks, ...paired.filter(step => record.input.mode !== 'performance' || step.step !== 'CORRECTNESS')
    .map(step => {
      const subject = step.formal_context?.role === 'BASELINE' ? baseline : candidate;
      const command = step.step === 'CORRECTNESS' || step.step === 'PERFORMANCE'
        ? commandForTestingSubject(step.command, subject) : step.command;
      return { ...step, execution_domain: undefined, command: { ...command, environment: { ...command.environment,
      COREPILOT_TEST_ASSETS_ROOT: record.workspace.assets_root,
      ...(probe.health.capabilities?.precision_capture_files_v1 === 1 ? { COREPILOT_PRECISION_CAPTURE_FILES: '1' } : {}),
      ...(probe.health.capabilities?.precision_diagnostic_files_v1 === 1 ? { COREPILOT_PRECISION_DIAGNOSTIC_FILES: '1' } : {}),
      COREPILOT_CANDIDATE_ARTIFACT: candidate.artifact_path,
      COREPILOT_BASELINE_ARTIFACT: record.subjects.baseline ? baseline.artifact_path : '',
      ...(record.input.api_selection ? { COREPILOT_CANDIDATE_API: record.input.api_selection.candidate, COREPILOT_BASELINE_API: record.input.api_selection.baseline } : {}),
      ...(candidate.source ? { COREPILOT_CANDIDATE_SOURCE_ROOT: candidate.source.workspace } : {}),
      ...(baseline.source ? { COREPILOT_BASELINE_SOURCE_ROOT: baseline.source.workspace } : {}) } } };
    })];
  // Only the frozen, exact protocol marker opts in. Each command inherits the exact
  // role, environment, artifact and thread count of its correctness step.
  const preflightMarker = path.join(localAssets, 'support', 'corepilot-input-preflight-v1');
  if (record.input.mode !== 'performance' && fs.existsSync(preflightMarker) &&
      fs.readFileSync(preflightMarker).equals(Buffer.from('COREPILOT_INPUT_PREFLIGHT_V1\n'))) {
    const available = probe.health.capabilities?.input_preflight_resources_v1 === 1;
    record = context.store.updateTask(context.taskId, task => { task.input_preflight = available ? 'PLANNED' : 'UNAVAILABLE_RUNNER'; });
    if (available) {
      const correctness = steps.filter(step => step.step === 'CORRECTNESS' && step.formal_context);
      const checks: ExperimentExecutionStep[] = correctness.map(step => {
        const context = step.formal_context!;
        const role = context.role;
        step.command.environment.COREPILOT_CORRECTNESS_ROLE = role;
        return { step: 'EVALUATOR_SETUP', input_preflight_resources: { ...context.resources }, command: { executable: 'python3',
          args: [path.posix.join(record.workspace.assets_root, 'support', 'corepilot_test.py'), '--preflight-inputs',
            context.artifact.path, String(context.resources.threads), record.workspace.runtime_root, JSON.stringify([context.subject_id])],
          cwd: step.command.cwd, environment: { ...step.command.environment }, timeout_ms: step.command.timeout_ms } };
      });
      const index = steps.findIndex(step => step.step === 'CORRECTNESS');
      if (index >= 0) steps.splice(index, 0, ...checks);
    }
  }
  if (steps.length > 2048) throw new Error('测试计划超过 2048 条命令，请减少输入、采样或资源矩阵。');
  const experiment: Experiment = { schema_version: OPTIMIZATION_DOMAIN_SCHEMA_VERSION,
    experiment_id: record.task_id, task_id: record.task_id, candidate_id: subjectIdentity(candidate).id, type: 'DEVELOPMENT_FEEDBACK',
    status: 'PENDING', validity: 'UNKNOWN', failure_category: null, evaluator: { id: record.plan.evaluator.id,
      version: record.plan.evaluator.version, digest: record.plan.evaluator.digest }, baseline: record.subjects.baseline ? subjectIdentity(baseline) : { id: 'none' },
    declared_context: { classification: 'INDEPENDENT_TEST', mode: record.input.mode, formal_evidence: false,
      test_plan: record.plan.test_plan, api_selection: record.input.api_selection ?? null, evaluator_digest: record.plan.evaluator.digest,
      machine_identity_sha256: probe.machine.machine_identity_sha256, runner_store_instance_id: runnerStoreInstanceId, subjects: record.subjects },
    observed_context: null, evaluation: null, started_at: null, ended_at: null, created_at: record.created_at, updated_at: new Date().toISOString() };
  const plan: ExperimentExecutionPlan = { experiment, steps, output_directory: record.workspace.logs_root };
  // This arbitration shares the same cross-process lock as cancel().
  phase(context, 'SUBMITTING', '正在向 Runner 提交固定测试计划', true);
  const submitted = await context.runner.submitExperiment(plan);
  if (submitted.experiment_id !== context.taskId) throw new Error('Runner 提交回执与测试任务身份不一致。');
  record = context.store.updateTask(context.taskId, task => {
    if (['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(task.execution.status)) return;
    if (task.execution.status === 'PREPARING') task.execution.status = 'PENDING';
    task.execution.phase = 'SUBMITTED';
    task.execution.message = task.execution.cancel_requested ? '已请求取消，正在等待 Runner 确认停止。' : '测试计划已提交，等待 Runner 执行。';
  });
  if (record.execution.cancel_requested && !['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(record.execution.status)) await context.runner.cancelExperiment(context.taskId);
}
