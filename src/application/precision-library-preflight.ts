import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { RunnerClient, requireRunnerStoreIdentity } from '../client/runner-client.js';
import { OPTIMIZATION_DOMAIN_SCHEMA_VERSION, type Experiment } from '../contracts/optimization-domain.js';
import type { ExperimentExecutionPlan } from '../contracts/runner-rpc.js';
import type { ResolvedExecutionMachine } from '../contracts/execution-machine.js';
import { isControlIdentity, type ControlIdentity } from '../contracts/control-identity.js';
import type { TestingAssetService } from './testing-assets.js';
import { stageContentTreeViaRunner, stagePrecisionLibraryViaRunner } from '../workspace/runner-content-staging.js';
import { verifyPrecisionLibrary } from './precision-library-verification.js';
import { expandCpuSet } from '../evaluator/validation-test-plan.js';
import { commandWithTestingPreloads, resolveTestingPreloads, VERIFY_TESTING_PRELOADS_PYTHON } from './testing-runtime-load.js';

// Loading is deliberately done by a fresh Runner-controlled process per library.
// Constructors run here; success does not establish ABI or numerical correctness.
export const LOAD_PROBE = `import ctypes, json, os, sys
${VERIFY_TESTING_PRELOADS_PYTHON}
try:
    _corepilot_verify_preloads()
except (OSError, ValueError, RuntimeError) as error:
    print('PRELOAD_ERROR: ' + str(error), file=sys.stderr, flush=True)
    sys.exit(3)
try:
    ctypes.CDLL(sys.argv[1], mode=os.RTLD_NOW | os.RTLD_LOCAL)
except OSError as error:
    print('LOAD_ERROR: ' + str(error), file=sys.stderr, flush=True)
    sys.exit(2)
print('LOAD_OK', flush=True)
try:
    with open('/proc/self/maps', encoding='utf-8') as maps:
        paths = sorted({line.split(None, 5)[-1].strip() for line in maps if '/' in line and len(line.split(None, 5)) == 6})
    print('LOADED_PATHS ' + json.dumps(paths[:200]), flush=True)
except OSError as error:
    print('LOADED_PATHS_UNAVAILABLE ' + str(error), flush=True)`;

type Client = Pick<RunnerClient, 'probe' | 'bindStoreIdentity' | 'submitExperiment' | 'getExperiment' | 'getCommandExecutions' | 'cancelExperiment'>;
type Stage = typeof stageContentTreeViaRunner;
export type LibraryPreflightResult = { ok: true; experiment_id: string; checked_assets: string[] } |
  { ok: false; experiment_id: string; message: string; failed_asset_id?: string; illegal_instruction?: true };

/** Read an existing probe from its original Runner database; never stage or submit. */
export async function reconcilePrecisionLibraryPreflight(input: {
  workId: string; experimentId: string; assetIds: string[]; assetNames: string[];
  runnerStoreInstanceId: string; machine: ResolvedExecutionMachine; signal: AbortSignal;
  client?: Pick<Client, 'bindStoreIdentity' | 'getExperiment' | 'getCommandExecutions'>;
}): Promise<LibraryPreflightResult | null> {
  const runner = input.client ?? new RunnerClient({ baseUrl: input.machine.runner.endpoint, token: input.machine.runner.token,
    requestTimeoutMs: input.machine.runner.request_timeout_ms });
  runner.bindStoreIdentity(input.runnerStoreInstanceId);
  const status = await runner.getExperiment(input.experimentId, input.signal);
  if (status.experiment_id !== input.experimentId || status.task_id !== input.workId) throw new Error('Runner 预检状态身份不一致。');
  if (!['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(status.status) || !status.queue?.released_at) return null;
  const result = await runner.getCommandExecutions(input.experimentId, input.signal);
  if (result.experiment_id !== input.experimentId || result.command_executions.some(command => command.experiment_id !== input.experimentId)) {
    throw new Error('Runner 预检日志身份不一致。');
  }
  const commands = result.command_executions.filter(item => item.step === 'EVALUATOR_SETUP').sort((a, b) => a.sequence - b.sequence);
  if (commands.some((command, index) => command.sequence !== index) || commands.length > input.assetIds.length) throw new Error('Runner 预检日志顺序不一致。');
  if (status.status === 'SUCCEEDED' && commands.length === input.assetIds.length &&
      commands.every(command => command.exit_code === 0 && !command.timed_out && !command.cancelled && command.stdout.includes('LOAD_OK'))) {
    return { ok: true, experiment_id: input.experimentId, checked_assets: input.assetIds };
  }
  const failed = commands.find(command => command.exit_code !== 0 || command.timed_out || command.cancelled || !command.stdout.includes('LOAD_OK'));
  const idx = failed ? commands.indexOf(failed) : commands.length;
  const reason = failed ? [failed.signal && `信号 ${failed.signal}`, failed.timed_out && '加载超时', failed.exit_code !== null && `退出码 ${failed.exit_code}`, failed.stderr.trim().slice(-1200)].filter(Boolean).join('；') : status.failure?.message ?? '缺少完整加载记录';
  return { ok: false, experiment_id: input.experimentId, message: `${input.assetNames[idx] ?? '库加载预检'}未完成：${reason}。尚未取得精度结论。`,
    ...(failed && input.assetIds[idx] ? { failed_asset_id: input.assetIds[idx] } : {}),
    ...((failed && (failed.signal === 'SIGILL' || failed.exit_code === 132) || status.failure?.code === 'ILLEGAL_INSTRUCTION') ? { illegal_instruction: true as const } : {}) };
}

/** Uses only the pinned assets and authenticated RPC; no model, SSH, or precision measurements. */
export async function checkPrecisionLibraries(input: {
  workId: string; experimentId: string; assetIds: string[]; digests: Record<string, string>;
  machine: ResolvedExecutionMachine; assets: Pick<TestingAssetService, 'verify' | 'filesRoot'> & Partial<Pick<TestingAssetService, 'get'>>;
  signal: AbortSignal; controlIdentity?: ControlIdentity; onSubmission?: (runnerStoreInstanceId: string) => void; onProgress?: (message: string) => void; client?: Client; stage?: Stage;
}): Promise<LibraryPreflightResult> {
  const { machine, signal } = input;
  const runner = input.client ?? new RunnerClient({ baseUrl: machine.runner.endpoint, token: machine.runner.token,
    requestTimeoutMs: machine.runner.request_timeout_ms });
  input.onProgress?.('正在探测目标 Runner。');
  const probe = await runner.probe(signal);
  const store = requireRunnerStoreIdentity(probe.health);
  runner.bindStoreIdentity(store);
  if (probe.health.resource_enforcement !== 'REQUIRED' || probe.health.capabilities?.controlled_validation !== 1 ||
      probe.health.capabilities?.exclusive_queue !== 1 || probe.health.capabilities?.source_archive_upload !== 1) {
    return { ok: false, experiment_id: input.experimentId, message: 'Runner 不支持受控库加载预检；未提交预检作业，尚未取得精度结论。' };
  }
  const controlledSetup = probe.health.capabilities?.input_preflight_resources_v1 === 1;
  // Older Runners can execute a single-CPU loading diagnostic under their
  // exclusive queue, using the machine's own taskset rather than claiming
  // that the newer resource-observation protocol exists.
  if (!controlledSetup && !probe.machine.resource_capabilities?.taskset) {
    return { ok: false, experiment_id: input.experimentId, message: '当前 Runner 缺少受控加载能力，且目标机器没有 taskset；未提交预检作业，尚未取得精度结论。' };
  }
  const nodeLists = probe.machine.cpu_topology?.node_cpu_lists ?? {};
  const firstNode = Object.entries(nodeLists).find(([key, cpus]) => /^(?:node)?\d+$/.test(key) && !!cpus);
  const numaNode = firstNode ? Number(firstNode[0].replace('node', '')) : 0;
  const cpus = firstNode?.[1] ?? probe.machine.cpu_topology?.online_cpus;
  if (!cpus) throw new Error('Runner 未提供可用 CPU，无法执行受控库加载预检。');
  const cpu = expandCpuSet(cpus)[0];
  if (!Number.isInteger(cpu)) throw new Error('Runner 返回的 CPU 信息无效。');
  const root = machine.target.workspace_root.replaceAll('\\', '/').replace(/\/+$/, '');
  if (!path.posix.isAbsolute(root) || !/^[a-f0-9]{64}$/.test(input.workId)) throw new Error('预检工作区身份无效。');
  const control = isControlIdentity(input.controlIdentity) ? input.controlIdentity : undefined;
  const reuse = probe.health.capabilities?.precision_library_staging_v1 === 1 && !!control;
  // New staging isolates runnable paths across Runner and Control stores even
  // if two stores happen to use the same work ID. Legacy paths stay unchanged.
  const runDirectory = reuse ? createHash('sha256').update(JSON.stringify(['precision-library-work-v1', store,
    control!.database_id, control!.data_root_id, input.workId])).digest('hex') : input.workId;
  const runRoot = path.posix.join(root, 'precision-library-preflight', runDirectory);
  const steps: ExperimentExecutionPlan['steps'] = [];
  const names: string[] = [];
  for (const [index, id] of input.assetIds.entries()) {
    signal.throwIfAborted();
    input.onProgress?.(`正在校验固定库包（${index + 1}/${input.assetIds.length}）。`);
    const asset = await verifyPrecisionLibrary({ assets: input.assets, id, digest: input.digests[id], signal,
      ...(reuse && control && probe.health.capabilities?.precision_library_prewarm_v1 === 1 ? { scope: { control, endpoint: machine.runner.endpoint, store, root } } : {}) });
    if (asset.state !== 'READY' || !asset.entry_path || !asset.sha256 || asset.sha256 !== input.digests[id]) throw new Error(`库包 ${id} 已变化或尚未就绪。`);
    const remote = path.posix.join(runRoot, `asset-${index}`, 'source');
    const preloads = resolveTestingPreloads(asset, remote);
    if (preloads.length && probe.health.capabilities?.bundle_preload_inspection_v1 !== 1) {
      return { ok: false, experiment_id: input.experimentId, failed_asset_id: id,
        message: '当前 Runner 不支持所选库包的预加载检查，请更新 Runner；尚未取得精度结论。' };
    }
    // Stage all files for dependency resolution, but load only the selected entry.
    // Inspecting or loading unrelated libraries can produce a false failure.
    input.onProgress?.(`正在准备目标机器上的库包文件（${index + 1}/${input.assetIds.length}）。`);
    if (reuse && control) {
      await stagePrecisionLibraryViaRunner({ localRoot: input.assets.filesRoot(id), remoteRoot: remote, files: asset.files,
        controlIdentity: control, runnerScope: { endpoint: machine.runner.endpoint, store }, runner: runner as RunnerClient, stage: input.stage, signal });
    } else {
      await (input.stage ?? stageContentTreeViaRunner)({ localRoot: input.assets.filesRoot(id), remoteRoot: remote,
        files: asset.files, runner: runner as RunnerClient, signal });
    }
    const entry = asset.files.find(file => file.path === asset.entry_path);
    if (!entry) throw new Error('库入口不在固定的文件清单中。');
    const paths = [...new Set(asset.files.filter(file => /\.so(?:\..*)?$/.test(file.path)).map(file => path.posix.dirname(path.posix.join(remote, file.path))))];
    const command = commandWithTestingPreloads('python3', ['-I', '-c', LOAD_PROBE, path.posix.join(remote, asset.entry_path)], preloads);
    names.push(asset.name);
    steps.push({ step: 'EVALUATOR_SETUP', ...(controlledSetup ? { input_preflight_resources: { threads: 1, cpu_set: String(cpu), numa_node: numaNode } } : {}),
      command: { executable: controlledSetup ? command.executable : 'taskset', args: controlledSetup ? command.args : ['-c', String(cpu), command.executable, ...command.args], cwd: remote,
        environment: { LD_LIBRARY_PATH: paths.join(':'), OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1',
          ...(preloads.length ? { LD_PRELOAD: '', COREPILOT_EXPECTED_PRELOADS: JSON.stringify(preloads) } : {}) }, timeout_ms: 30000 } });
  }
  if (!steps.length) return { ok: true, experiment_id: input.experimentId, checked_assets: [] };
  const now = new Date().toISOString();
  const experiment: Experiment = { schema_version: OPTIMIZATION_DOMAIN_SCHEMA_VERSION, experiment_id: input.experimentId, task_id: input.workId,
    candidate_id: input.workId, type: 'DEVELOPMENT_FEEDBACK', status: 'PENDING', validity: 'UNKNOWN', failure_category: null,
    evaluator: { id: 'library-load-preflight', version: '1', digest: 'none' }, baseline: { id: 'none' },
    declared_context: { classification: 'INDEPENDENT_TEST', purpose: 'LIBRARY_LOAD_PREFLIGHT', formal_evidence: false },
    observed_context: null, evaluation: null, started_at: null, ended_at: null, created_at: now, updated_at: now };
  let submitted = false;
  try {
    signal.throwIfAborted();
    input.onProgress?.('正在提交库包加载预检。');
    input.onSubmission?.(store);
    submitted = true; // A lost submission response must never cause an automatic retry.
    signal.throwIfAborted();
    const ack = await runner.submitExperiment({ experiment, steps, output_directory: path.posix.join(runRoot, 'logs') }, signal);
    if (ack.experiment_id !== input.experimentId) throw new Error('Runner 预检回执身份不一致。');
    input.onProgress?.('库包加载预检已提交，正在等待 Runner 队列和加载结果。');
    let progressPhase = '';
    for (;;) {
      signal.throwIfAborted();
      const status = await runner.getExperiment(input.experimentId, signal);
      if (status.experiment_id !== input.experimentId || status.task_id !== input.workId || status.status === 'UNKNOWN') throw new Error('Runner 预检状态无法确认。');
      const phase = status.status === 'RUNNING' || status.queue?.acquired_at ? 'loading' : 'queue';
      if (phase !== progressPhase && !['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(status.status)) {
        progressPhase = phase;
        input.onProgress?.(phase === 'loading' ? 'Runner 正在加载库包并检查依赖。' : '库包加载预检正在等待 Runner 队列。');
      }
      if (['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(status.status) && status.queue?.released_at) {
        const result = await runner.getCommandExecutions(input.experimentId, signal);
        if (result.experiment_id !== input.experimentId) throw new Error('Runner 预检日志身份不一致。');
        const commands = result.command_executions.filter(item => item.step === 'EVALUATOR_SETUP').sort((a, b) => a.sequence - b.sequence);
        if (status.status === 'SUCCEEDED' && commands.length === steps.length && commands.every(c => c.exit_code === 0 && !c.timed_out && !c.cancelled && c.stdout.includes('LOAD_OK'))) {
          return { ok: true, experiment_id: input.experimentId, checked_assets: input.assetIds };
        }
        const failed = commands.find(c => c.exit_code !== 0 || c.timed_out || c.cancelled || !c.stdout.includes('LOAD_OK'));
        const idx = failed ? commands.indexOf(failed) : commands.length;
        const reason = failed ? [failed.signal && `信号 ${failed.signal}`, failed.timed_out && '加载超时', failed.exit_code !== null && `退出码 ${failed.exit_code}`, failed.stderr.trim().slice(-1200)].filter(Boolean).join('；') : status.failure?.message ?? '缺少完整加载记录';
        return { ok: false, experiment_id: input.experimentId, message: `${names[idx] ?? '库加载预检'}未完成：${reason}。尚未取得精度结论。`,
          ...(failed && input.assetIds[idx] ? { failed_asset_id: input.assetIds[idx] } : {}),
          ...((failed && (failed.signal === 'SIGILL' || failed.exit_code === 132) || status.failure?.code === 'ILLEGAL_INSTRUCTION') ? { illegal_instruction: true as const } : {}) };
      }
      await delay(Math.max(250, machine.runner.poll_interval_ms), undefined, { signal });
    }
  } catch (error) {
    if (submitted && signal.aborted) { try { await runner.cancelExperiment(input.experimentId); } catch { /* Original experiment remains the recovery identity. */ } }
    throw error;
  }
}
