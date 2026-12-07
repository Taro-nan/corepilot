import { modelReasoningEffort } from '../model/model-reasoning.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Type } from 'typebox';
import type { ControlIdentity } from '../contracts/control-identity.js';
import type { ResolvedExecutionMachine } from '../contracts/execution-machine.js';
import { RunnerClient, requireRunnerStoreIdentity } from '../client/runner-client.js';
import { resolveRunnerConfig } from '../config/optimization-config.js';
import { parsePrecisionArmAssets, type PrecisionArmAssets } from './precision-arm-assets.js';
import { OPTIMIZATION_DOMAIN_SCHEMA_VERSION, type Experiment } from '../contracts/optimization-domain.js';
import { ExperimentExecutor } from '../runner/experiment-executor.js';
import { SqliteRunnerStore } from '../runner/sqlite-runner-store.js';
import { compareSigned8ToFloat64 } from './precision-convert.js';
import { publishPrecisionAnalysis, readPrecisionAnalysis, type PrecisionAnalysis } from './precision-analysis-store.js';
import { runPiAgentRuntime, type AgentTool } from '../agent/pi-agent-runtime.js';
import { createPiModels, createPiToolSubmissionStream, COREPILOT_PI_PROVIDER_ID } from '../model/pi-provider.js';
import { createModelTransport } from '../model/model-transport.js';
import { resolveOptimizationApiKey, resolveOptimizationProxy, type OptimizationConfig } from '../config/optimization-config.js';

const DRIVER_SHA256 = 'a6c710da3fe15f19d252ee4a4dc2980fde3a4871d9427c2eb33ba59607ceeeb3';
const INPUT = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
const HASH_SCRIPT = "const fs=require('node:fs'),crypto=require('node:crypto');const sha=p=>crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');process.stdout.write(JSON.stringify({input_sha256:sha(process.argv[1]),output_sha256:sha(process.argv[2])}));";
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const digestFile = async (filename: string) => {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filename)) hash.update(chunk as Buffer);
  return hash.digest('hex');
};
async function dllHashes(directory: string): Promise<Record<string, string>> {
  const names = (await fs.promises.readdir(directory)).filter(name => name.toLowerCase().endsWith('.dll')).sort();
  if (names.length > 256 || !names.some(name => name.toLowerCase() === 'ippi.dll') || !names.some(name => name.toLowerCase() === 'ippcore.dll')) {
    throw new Error('请选择包含 ippi.dll 和 ippcore.dll 的 Intel IPPI DLL 目录');
  }
  const entries: Array<[string, string]> = [];
  let totalBytes = 0;
  for (const name of names) {
    const file = path.join(directory, name), stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.size > 256 * 1024 * 1024) throw new Error('DLL 必须是可读取的普通文件');
    totalBytes += stat.size;
    if (totalBytes > 1024 * 1024 * 1024) throw new Error('DLL 目录超出本机测试大小限制');
    entries.push([name, await digestFile(file)]);
  }
  return Object.fromEntries(entries);
}
function id(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) throw new Error('精度任务 ID 无效');
  return value.toLowerCase();
}

/** Runs the existing reviewed Windows driver through the existing Runner executor and SQLite store. */
export class PrecisionLocalService {
  private readonly root: string;
  private readonly runner: ExperimentExecutor;
  private readonly store: SqliteRunnerStore;
  private readonly analyses = new Map<string, Promise<PrecisionAnalysis>>();
  constructor(dataDir: string, private readonly machines?: { resolve(id: string): ResolvedExecutionMachine }) {
    this.root = path.resolve(dataDir, 'precision-local');
    fs.mkdirSync(this.root, { recursive: true });
    this.store = new SqliteRunnerStore(path.join(dataDir, 'precision-runner.sqlite'));
    this.runner = new ExperimentExecutor(this.store, { workspaceRoot: this.root });
    try { this.runner.initialize(); } catch (error) { this.runner.closeStore(); throw error; }
  }

  async startArm(input: { run_id: string; machine_id: string; manifest: unknown }, control: ControlIdentity) {
    if (!this.machines) throw new Error('当前 Control 尚未配置 ARM 执行机器');
    const runId = id(input.run_id), runRoot = path.join(this.root, runId), experimentId = `precision-arm:${runId}`;
    const local = await this.result(runId, control);
    if (!('result' in local) || !local.result) throw new Error('请先完成同一任务的 Windows 本机测试');
    const assets = parsePrecisionArmAssets(input.manifest);
    const machine = this.machines.resolve(input.machine_id), runnerConfig = resolveRunnerConfig({ runner: machine.runner });
    if (runnerConfig.mode !== 'rpc') throw new Error('ARM 执行机器必须使用 Runner RPC');
    const client = new RunnerClient({ baseUrl: runnerConfig.endpoint, token: runnerConfig.token, requestTimeoutMs: runnerConfig.requestTimeoutMs });
    const probed = await client.probe();
    const storeId = requireRunnerStoreIdentity(probed.health); client.bindStoreIdentity(storeId);
    if (probed.machine.architecture !== 'arm64') throw new Error('选中的 Runner 不是 arm64');
    const remoteRoot = path.posix.join(machine.target.workspace_root, 'precision', runId);
    const request = { version: 1, run_id: runId, experiment_id: experimentId, control_identity: control, machine: machine.identity,
      machine_identity_sha256: probed.machine.machine_identity_sha256, runner_store_instance_id: storeId, assets, remote_root: remoteRoot };
    const requestFile = path.join(runRoot, 'arm-request.json');
    if (await publishPrecisionAnalysis(requestFile, request)) {
      const script = armPreparationScript(assets, remoteRoot);
      const now = new Date().toISOString();
      const experiment: Experiment = { schema_version: OPTIMIZATION_DOMAIN_SCHEMA_VERSION, experiment_id: experimentId,
        task_id: `precision-task:${runId}`, candidate_id: `precision-libraries:${runId}`, type: 'DEVELOPMENT_FEEDBACK', status: 'PENDING', validity: 'UNKNOWN', failure_category: null,
        evaluator: { id: 'precision:convert-8s64f' }, baseline: { id: 'mathematical:signed-int8' }, declared_context: { precision_kind: 'convert-8s64f-arm-v1', control_identity: control, machine: machine.identity, machine_identity_sha256: probed.machine.machine_identity_sha256, runner_store_instance_id: storeId, assets, remote_root: remoteRoot }, observed_context: null, evaluation: null, started_at: null, ended_at: null, created_at: now, updated_at: now };
      const common = { cwd: machine.target.workspace_root, environment: {}, timeout_ms: 120_000 };
      const steps = [
        { step: 'CORRECTNESS' as const, command: { executable: '/usr/bin/python3', args: ['-c', script], ...common } },
        { step: 'CORRECTNESS' as const, command: { executable: '/usr/bin/env', args: ['-i', 'PATH=/usr/bin:/bin', 'OMP_NUM_THREADS=1', 'OMP_DYNAMIC=FALSE', 'OPENBLAS_NUM_THREADS=1', 'LC_ALL=C', assets.loader.path, '--inhibit-cache', '--library-path', `${assets.runtime_dir}:${path.posix.dirname(assets.ft.path)}`, '--preload', assets.preloads.map(name => path.posix.join(assets.runtime_dir, name)).join(':'), assets.driver.path, 'arm', assets.ft.path, assets.hmppi.path, path.posix.join(remoteRoot, 'input.i8'), path.posix.join(remoteRoot, 'ft.f64'), path.posix.join(remoteRoot, 'hmppi.f64'), '256', '1', '256', '2048', '64', '64'], cwd: remoteRoot, environment: {}, timeout_ms: 60_000 } },
        { step: 'CORRECTNESS' as const, command: { executable: '/usr/bin/python3', args: ['-c', armResultScript(remoteRoot, assets)], cwd: remoteRoot, environment: {}, timeout_ms: 120_000 } },
      ];
      await client.submitExperiment({ experiment, steps });
    } else {
      const prior = JSON.parse(await fs.promises.readFile(requestFile, 'utf8'));
      if (JSON.stringify(prior) !== JSON.stringify(request)) throw new Error('ARM 任务已绑定其他机器或资产，请核对原任务；不能覆盖或重复提交');
    }
    return { run_id: runId, status: (await client.getExperiment(experimentId)).status, machine_id: machine.identity.machine_id, experiment_id: experimentId };
  }

  async armResult(runIdValue: string, control: ControlIdentity) {
    if (!this.machines) throw new Error('当前 Control 尚未配置 ARM 执行机器');
    const runId = id(runIdValue), requestFile = path.join(this.root, runId, 'arm-request.json');
    const request = JSON.parse(await fs.promises.readFile(requestFile, 'utf8')) as { experiment_id: string; control_identity: ControlIdentity; machine: { machine_id: string; revision: number }; runner_store_instance_id: string; machine_identity_sha256: string };
    assertPrecisionControl(request.control_identity, control);
    const machine = this.machines.resolve(request.machine.machine_id);
    if (machine.identity.revision !== request.machine.revision) throw new Error('ARM 任务绑定的机器配置已变化，请恢复原机器后核对');
    const runnerConfig = resolveRunnerConfig({ runner: machine.runner }); if (runnerConfig.mode !== 'rpc') throw new Error('ARM 执行机器必须使用 Runner RPC');
    const client = new RunnerClient({ baseUrl: runnerConfig.endpoint, token: runnerConfig.token, requestTimeoutMs: runnerConfig.requestTimeoutMs });
    const health = await client.health(); client.bindStoreIdentity(request.runner_store_instance_id);
    if (health.store_instance_id !== request.runner_store_instance_id) throw new Error('ARM Runner 数据库身份与原任务不一致');
    const status = await client.getExperiment(request.experiment_id), commands = status.status === 'SUCCEEDED' ? await client.getCommandExecutions(request.experiment_id) : null;
    if (status.status !== 'SUCCEEDED') return { run_id: runId, status: status.status, failure: status.failure?.message ?? null };
    if (!commands || commands.command_executions.length !== 3 || commands.command_executions.some(item => item.exit_code !== 0 || item.stdout_truncated !== false)) throw new Error('ARM Runner 命令事实不完整');
    const facts = validateArmPrecisionFacts(commands.command_executions[1].stdout, commands.command_executions[2].stdout);
    return { run_id: runId, status: status.status, machine_identity_sha256: request.machine_identity_sha256, input_sha256: facts.input_sha256,
      libraries: facts.libraries, raw_outputs: facts.raw_outputs.map(item => ({ name: item.name, function_name: item.function_name,
        byte_length: item.bytes.length, sha256: sha(item.bytes), base64: item.bytes.toString('base64') })), note: '真实 ARM Runner 精度诊断；不是正式性能实验。' };
  }
  async start(input: { run_id: string; driver_path: string; dll_directory: string }, control: ControlIdentity) {
    if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('本机测试当前需要 Windows x64；ARM 测试将在后续接入');
    const runId = id(input.run_id), experimentId = `precision:${runId}`;
    if (!path.isAbsolute(input.driver_path) || !path.isAbsolute(input.dll_directory)) throw new Error('请填写绝对路径');
    const driver = await fs.promises.realpath(input.driver_path), dllDirectory = await fs.promises.realpath(input.dll_directory);
    const previous = this.store.getExecution(experimentId)?.experiment;
    if (previous) {
      assertPrecisionControl(previous.declared_context.control_identity, control);
      if (previous.declared_context.precision_kind !== 'convert-8s64f-intel-v1' || previous.declared_context.driver !== driver || previous.declared_context.dll_directory !== dllDirectory) {
        throw new Error('任务 ID 已绑定其他测试配置，请核对原任务');
      }
      return { run_id: runId, status: previous.status };
    }
    const driverStat = await fs.promises.stat(driver);
    if (!driverStat.isFile() || driverStat.size > 64 * 1024 * 1024) throw new Error('专项驱动必须是可读取的普通文件');
    const driverHash = await digestFile(driver);
    if (driverHash !== DRIVER_SHA256) throw new Error('测试驱动身份不匹配：首版仅支持已核对源码的 8s64f 专项驱动');
    const libraries = await dllHashes(dllDirectory);
    const runRoot = path.join(this.root, runId);
    await fs.promises.mkdir(runRoot); // Existing directories are never reused or overwritten.
    await fs.promises.writeFile(path.join(runRoot, 'input.i8'), INPUT, { flag: 'wx' });
    const now = new Date().toISOString();
    const experiment: Experiment = { schema_version: OPTIMIZATION_DOMAIN_SCHEMA_VERSION, experiment_id: experimentId,
      task_id: `precision-task:${runId}`, candidate_id: `precision-library:${runId}`, type: 'DEVELOPMENT_FEEDBACK',
      status: 'PENDING', validity: 'UNKNOWN', failure_category: null, evaluator: { id: 'precision:convert-8s64f' },
      baseline: { id: 'mathematical:signed-int8' }, declared_context: { precision_kind: 'convert-8s64f-intel-v1', driver,
        driver_sha256: driverHash, dll_directory: dllDirectory, dll_sha256: libraries, input_sha256: sha(INPUT), control_identity: control }, observed_context: null,
      evaluation: null, started_at: null, ended_at: null, created_at: now, updated_at: now };
    this.runner.submit({ experiment, steps: [{ step: 'CORRECTNESS', command: { executable: driver,
      args: ['intel', dllDirectory, '-', path.join(runRoot, 'input.i8'), path.join(runRoot, 'intel.f64'), '-', '256', '1', '256', '2048', '64', '64'],
      cwd: runRoot, environment: { OMP_NUM_THREADS: '1', OMP_DYNAMIC: 'FALSE', OPENBLAS_NUM_THREADS: '1' }, timeout_ms: 60_000 } },
      { step: 'CORRECTNESS', command: { executable: process.execPath, args: ['-e', HASH_SCRIPT, path.join(runRoot, 'input.i8'), path.join(runRoot, 'intel.f64')],
        cwd: runRoot, environment: {}, timeout_ms: 10_000 } }] });
    return { run_id: runId, status: 'PENDING' };
  }
  async result(runIdValue: string, control: ControlIdentity) {
    const runId = id(runIdValue), experimentId = `precision:${runId}`, record = this.store.getExecution(experimentId);
    const experiment = record?.experiment;
    if (!experiment || experiment.declared_context.precision_kind !== 'convert-8s64f-intel-v1') throw new Error('精度任务不存在，或尚未确认创建');
    assertPrecisionControl(experiment.declared_context.control_identity, control);
    if (experiment.status !== 'SUCCEEDED') return { run_id: runId, status: experiment.status, failure: record?.failure?.message ?? null };
    const context = experiment.declared_context, runRoot = path.join(this.root, runId);
    const commands = this.runner.getCommandExecutions(experimentId)?.command_executions ?? [];
    if (commands.length !== 2 || commands.some(command => command.exit_code !== 0 || command.stdout_truncated !== false)) throw new Error('测试命令事实不完整，无法形成精度结果');
    const facts = JSON.parse(commands[0].stdout) as { width?: number; height?: number; outputs?: Array<{ status?: number }>; input_unchanged?: boolean; padding_unchanged?: boolean; guards_unchanged?: boolean };
    if (facts.width !== 256 || facts.height !== 1 || facts.outputs?.length !== 1 || facts.outputs[0].status !== 0 ||
      facts.input_unchanged !== true || facts.padding_unchanged !== true || facts.guards_unchanged !== true) throw new Error('测试驱动未确认完整输出和保护区');
    if (typeof context.driver !== 'string' || typeof context.dll_directory !== 'string' || typeof context.driver_sha256 !== 'string' ||
        await digestFile(context.driver) !== context.driver_sha256 || JSON.stringify(await dllHashes(context.dll_directory)) !== JSON.stringify(context.dll_sha256)) {
      throw new Error('测试驱动或 DLL 身份已变化，不能确认本次精度结果');
    }
    const inputFile = path.join(runRoot, 'input.i8'), outputFile = path.join(runRoot, 'intel.f64');
    if ((await fs.promises.stat(inputFile)).size !== 256 || (await fs.promises.stat(outputFile)).size !== 2048) throw new Error('输入或输出文件长度不符合固定测试方案');
    const input = await fs.promises.readFile(inputFile);
    if (sha(input) !== context.input_sha256) throw new Error('测试输入身份已变化');
    const output = await fs.promises.readFile(outputFile);
    const retained = JSON.parse(commands[1].stdout) as { input_sha256?: string; output_sha256?: string };
    if (retained.input_sha256 !== sha(input) || retained.output_sha256 !== sha(output)) throw new Error('原始输入或库输出与 Runner 保存的摘要不一致');
    const outputHash = sha(output);
    const intelResult = compareSigned8ToFloat64(input, output, 256, 1, 256);
    const arm = await this.readArmResultIfPresent(runId, control);
    const libraries = [{ name: 'Intel IPPI', function_name: 'ippiConvert_8s64f_C1R', output_sha256: outputHash, result: intelResult },
      ...(arm?.libraries ?? [])];
    const comparisonHash = comparisonDigest(libraries);
    let analysis: PrecisionAnalysis | null = null, analysisError: string | null = null;
    try { analysis = await readPrecisionAnalysis(analysisFilename(runRoot, comparisonHash, libraries.length), sha(input), comparisonHash); }
    catch (error) { analysisError = (error as Error).message; }
    return { run_id: runId, status: experiment.status, library: 'Intel IPPI', function_name: 'ippiConvert_8s64f_C1R',
      result: intelResult, libraries, comparison_sha256: comparisonHash, arm_status: arm?.status ?? 'NOT_STARTED', arm_failure: arm?.failure ?? null,
      input_sha256: sha(input), output_sha256: outputHash,
      driver_sha256: context.driver_sha256, dll_sha256: context.dll_sha256, command: commands[0], analysis, analysis_error: analysisError,
      note: arm?.libraries?.length ? 'Windows Intel、ARM IPPI-FT 与 ARM HMPPI 已使用同一输入分别与独立数学参考比较；这是精度诊断，不是性能 Evidence。'
        : 'Windows 本机真实库输出与独立数学参考比较；当前仅覆盖 256 个值的单行布局，ARM 两库尚未在本任务中返回结果。' };
  }
  async rawOutput(runIdValue: string, libraryValue: string, control: ControlIdentity) {
    const runId = id(runIdValue), library = libraryValue.trim();
    if (!library) throw new Error('必须指定实际库');
    const summary = await this.result(runId, control);
    if (!('result' in summary) || !summary.result) throw new Error('精度任务尚未完成，不能读取原始输出');
    if (library === 'Intel IPPI') {
      const filename = path.join(this.root, runId, 'intel.f64'), bytes = await fs.promises.readFile(filename);
      if (bytes.length !== 2048 || sha(bytes) !== summary.output_sha256) throw new Error('本机原始输出与已核对摘要不一致');
      return { run_id: runId, library, function_name: 'ippiConvert_8s64f_C1R', format: 'little-endian IEEE-754 binary64',
        byte_length: bytes.length, sha256: sha(bytes), base64: bytes.toString('base64') };
    }
    if (library !== 'IPPI-FT' && library !== 'HMPPI') throw new Error('未记录该实际库的原始输出');
    const arm = await this.readArmResultIfPresent(runId, control), raw = arm?.raw_outputs?.find(item => item.name === library);
    if (!raw) throw new Error('ARM 原始输出尚未由 Runner 返回');
    const bytes = Buffer.from(raw.base64, 'base64');
    if (bytes.length !== raw.byte_length || sha(bytes) !== raw.sha256) throw new Error('ARM Runner 原始输出与摘要不一致');
    return { run_id: runId, library, function_name: raw.function_name, format: 'little-endian IEEE-754 binary64',
      byte_length: raw.byte_length, sha256: raw.sha256, base64: raw.base64 };
  }
  analyze(runIdValue: string, config: OptimizationConfig, control: ControlIdentity): Promise<PrecisionAnalysis> {
    const runId = id(runIdValue), record = this.store.getExecution(`precision:${runId}`);
    if (!record || record.experiment.declared_context.precision_kind !== 'convert-8s64f-intel-v1') throw new Error('精度任务不存在，或尚未确认创建');
    assertPrecisionControl(record.experiment.declared_context.control_identity, control);
    const existing = this.analyses.get(runId);
    if (existing) return existing;
    const operation = this.runAnalysis(runId, config, control).finally(() => this.analyses.delete(runId));
    this.analyses.set(runId, operation);
    return operation;
  }
  private async runAnalysis(runId: string, config: OptimizationConfig, control: ControlIdentity): Promise<PrecisionAnalysis> {
    const facts = await this.result(runId, control);
    if (!('result' in facts) || !facts.result || !facts.input_sha256 || !facts.output_sha256) throw new Error('真实本机测试尚未完成，不能生成分析');
    if (facts.analysis_error) throw new Error(facts.analysis_error);
    if (facts.analysis) return facts.analysis;
    const apiKey = resolveOptimizationApiKey(config).apiKey;
    const model = { endpoint: config.model.endpoint, modelId: config.model.model_id, apiKey,
      reasoningEffort: modelReasoningEffort(config.model), maxOutputTokens: Math.min(config.model.max_output_tokens ?? 2048, 2048) };
    const models = createPiModels(model), selected = models.getModel(COREPILOT_PI_PROVIDER_ID, model.modelId);
    if (!selected) throw new Error('请先配置可用的项目模型');
    const transport = createModelTransport(resolveOptimizationProxy(config)?.proxy);
    try {
      let submitted: { interpretation: string; possible_causes: string; next_checks: string } | null = null;
      const tool: AgentTool = { name: 'submit_precision_analysis', label: '提交精度分析',
        description: 'Submit interpretation and explicitly uncertain hypotheses based only on provided measurements.',
        parameters: Type.Object({ interpretation: Type.String({ minLength: 1, maxLength: 2500 }),
          possible_causes: Type.String({ minLength: 1, maxLength: 2500 }), next_checks: Type.String({ minLength: 1, maxLength: 2500 }) }),
        execute: async (_id, value) => {
          const item = value as { interpretation: string; possible_causes: string; next_checks: string };
          if (![item.interpretation, item.possible_causes, item.next_checks].every(part => typeof part === 'string' && part.trim().length > 0 && part.length <= 2500)) throw new Error('分析内容不完整');
          submitted = { interpretation: item.interpretation.trim(), possible_causes: item.possible_causes.trim(), next_checks: item.next_checks.trim() };
          return { content: [{ type: 'text', text: 'Analysis recorded as model interpretation, not experimental evidence.' }], details: {} };
        } };
      const completedLibraries = Array.isArray((facts as { libraries?: unknown }).libraries) ? (facts as { libraries: unknown[] }).libraries : [{ name: facts.library, result: facts.result, output_sha256: facts.output_sha256 }];
      const prompt = JSON.stringify({ function: facts.function_name, libraries: completedLibraries, input_sha256: facts.input_sha256,
        comparison_sha256: (facts as { comparison_sha256?: string }).comparison_sha256 ?? facts.output_sha256,
        scope: completedLibraries.length >= 3 ? '三个真实算法库已在对应平台执行，同一输入分别与独立数学参考比较。' : '仅已完成的库可作为事实；未执行的库必须明确标为未知。' });
      const reply = await runPiAgentRuntime(prompt, { systemPrompt: 'You are a precision analysis agent. Treat supplied measurements as facts. Do not invent results, platforms, tolerance standards, causes or comparisons. Separate interpretation, possible causes (explicitly hypothetical), and next checks. Submit in Chinese using the tool. Explicitly list which libraries were actually measured and which remain unknown. Never turn a diagnostic result into performance evidence.',
        model: selected, tools: [tool], streamFn: createPiToolSubmissionStream(models, transport.fetch),
        thinkingLevel: modelReasoningEffort(config.model) ?? 'off', signal: config.model.timeout_ms > 0 ? AbortSignal.timeout(config.model.timeout_ms) : undefined,
        maxTurns: Infinity, maxToolCalls: Infinity, stopAfterSuccessfulTools: [tool.name], requireSuccessfulStopTool: true,
        textOnlyFollowUp: { maxAttempts: 1, message: 'Submit the bounded analysis using submit_precision_analysis; keep hypotheses distinct from facts.' } });
      if (!reply.ok || !submitted) throw new Error('模型未提交有效的精度分析，请检查模型服务和工具调用能力');
      const comparisonHash = (facts as { comparison_sha256?: string }).comparison_sha256 ?? facts.output_sha256;
      const analysis: PrecisionAnalysis = { ...(submitted as { interpretation: string; possible_causes: string; next_checks: string }),
        model: model.modelId, input_sha256: facts.input_sha256, output_sha256: comparisonHash, created_at: new Date().toISOString() };
      const filename = analysisFilename(path.join(this.root, runId), comparisonHash, completedLibraries.length);
      if (!await publishPrecisionAnalysis(filename, analysis)) {
        const saved = await this.result(runId, control);
        if ('analysis' in saved && saved.analysis) return saved.analysis;
        throw new Error('已有分析记录与当前原始结果不一致，不能覆盖');
      }
      return analysis;
    } finally { await transport.close(); }
  }
  private async readArmResultIfPresent(runId: string, control: ControlIdentity): Promise<{ status: string; failure?: string | null; libraries?: Array<{ name: string; function_name?: string; output_sha256: string; result: ReturnType<typeof compareSigned8ToFloat64> }>; raw_outputs?: Array<{ name: string; function_name: string; byte_length: number; sha256: string; base64: string }> } | null> {
    const requestFile = path.join(this.root, runId, 'arm-request.json');
    try { await fs.promises.access(requestFile); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    try { return await this.armResult(runId, control); }
    catch (error) { return { status: 'UNKNOWN', failure: (error as Error).message }; }
  }

  async close() { await this.runner.shutdown(); this.runner.closeStore(); }
}

function comparisonDigest(libraries: Array<{ name: string; output_sha256: string }>): string {
  if (libraries.length === 1) return libraries[0].output_sha256;
  return sha(Buffer.from(libraries.map(item => item.name + String.fromCharCode(0) + item.output_sha256).sort().join(String.fromCharCode(10)), 'utf8'));
}

/** Reject incomplete or inconsistent Runner facts before comparing any output. */
export function validateArmPrecisionFacts(driverOutput: string, resultOutput: string) {
  const driver = JSON.parse(driverOutput) as { width?: number; height?: number; outputs?: Array<{ status?: number }>; input_unchanged?: boolean; padding_unchanged?: boolean; guards_unchanged?: boolean };
  if (driver.width !== 256 || driver.height !== 1 || driver.outputs?.length !== 2 || driver.outputs.some(item => item.status !== 0) ||
      driver.input_unchanged !== true || driver.padding_unchanged !== true || driver.guards_unchanged !== true) throw new Error('ARM 驱动未确认两个库的状态、输入及保护区');
  if (!resultOutput.startsWith('CP_PRECISION_RESULT ')) throw new Error('ARM 结果记录缺失');
  const facts = JSON.parse(resultOutput.slice('CP_PRECISION_RESULT '.length)) as { input_base64: string; ft_base64: string; hmppi_base64: string; input_sha256: string; ft_sha256: string; hmppi_sha256: string };
  const decode = (value: unknown, length: number) => {
    if (typeof value !== 'string') throw new Error('ARM 原始输出缺失');
    const bytes = Buffer.from(value, 'base64');
    if (bytes.length !== length || bytes.toString('base64') !== value) throw new Error('ARM 原始输出格式或长度无效');
    return bytes;
  };
  const input = decode(facts.input_base64, 256), ft = decode(facts.ft_base64, 2048), hmppi = decode(facts.hmppi_base64, 2048);
  if (!input.equals(INPUT) || sha(input) !== facts.input_sha256 || sha(ft) !== facts.ft_sha256 || sha(hmppi) !== facts.hmppi_sha256) throw new Error('ARM 输入或输出与固定输入及 Runner 摘要不一致');
  return { input_sha256: facts.input_sha256, libraries: [
    { name: 'IPPI-FT', function_name: 'ippiConvert_8s64f_C1R', output_sha256: facts.ft_sha256, result: compareSigned8ToFloat64(input, ft, 256, 1, 256) },
    { name: 'HMPPI', function_name: 'HMPPI_Convert_8s64f_C1R', output_sha256: facts.hmppi_sha256, result: compareSigned8ToFloat64(input, hmppi, 256, 1, 256) },
  ], raw_outputs: [
    { name: 'IPPI-FT', function_name: 'ippiConvert_8s64f_C1R', bytes: ft },
    { name: 'HMPPI', function_name: 'HMPPI_Convert_8s64f_C1R', bytes: hmppi },
  ] };
}

function analysisFilename(runRoot: string, comparisonHash: string, libraryCount: number): string {
  return libraryCount <= 1 ? path.join(runRoot, 'analysis.json') : path.join(runRoot, 'analysis-comparison-' + comparisonHash.slice(0, 32) + '.json');
}
function assertPrecisionControl(value: unknown, expected: ControlIdentity): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('原精度任务缺少控制端身份，请维护者核对，不能自动补认');
  const saved = value as Partial<ControlIdentity>;
  if (saved.database_id !== expected.database_id || saved.data_root_id !== expected.data_root_id) throw new Error('精度任务绑定的控制端身份不一致，请恢复原控制端后核对');
}

function armPreparationScript(assets: PrecisionArmAssets, remoteRoot: string): string {
  const manifest = JSON.stringify({ ...assets, input: path.posix.join(remoteRoot, 'input.i8') });
  return `import hashlib,json,os,pathlib,sys
m=${JSON.stringify(manifest)}
m=json.loads(m)
if sys.byteorder != 'little': raise SystemExit('precision diagnostic requires little-endian output')
root=pathlib.Path(${JSON.stringify(remoteRoot)})
root.mkdir(parents=True,exist_ok=False)
for item in [m['driver'],m['ft'],m['hmppi'],m['loader'],*m['dependencies']]:
 h=hashlib.sha256(pathlib.Path(item['path']).read_bytes()).hexdigest()
 if h != item['sha256']: raise SystemExit('ARM asset identity mismatch: '+item['path'])
for name in m['preloads']:
 p=pathlib.Path(m['runtime_dir'])/name
 h=hashlib.sha256(p.read_bytes()).hexdigest()
 if not any(x['path']==str(p) and x['sha256']==h for x in [m['driver'],m['ft'],m['hmppi'],m['loader'],*m['dependencies']]): raise SystemExit('preload identity mismatch: '+name)
data=bytes(range(256)); pathlib.Path(m['input']).write_bytes(data)
print('CP_PRECISION_PREP '+json.dumps({'input_sha256':hashlib.sha256(data).hexdigest(),'input_bytes':len(data)}))`;
}

function armResultScript(remoteRoot: string, assets: PrecisionArmAssets): string {
  return `import base64,hashlib,json,pathlib
root=pathlib.Path(${JSON.stringify(remoteRoot)})
assets=json.loads(${JSON.stringify(JSON.stringify([assets.driver, assets.ft, assets.hmppi, assets.loader, ...assets.dependencies]))})
for item in assets:
 if hashlib.sha256(pathlib.Path(item['path']).read_bytes()).hexdigest() != item['sha256']: raise SystemExit('ARM asset changed during execution: '+item['path'])
inp=root/'input.i8'; ft=root/'ft.f64'; hm=root/'hmppi.f64'
for p in (inp,ft,hm):
 if not p.is_file(): raise SystemExit('missing ARM result: '+str(p))
def b(p): return base64.b64encode(p.read_bytes()).decode('ascii')
def h(p): return hashlib.sha256(p.read_bytes()).hexdigest()
if inp.stat().st_size != 256 or ft.stat().st_size != 2048 or hm.stat().st_size != 2048: raise SystemExit('unexpected ARM result size')
print('CP_PRECISION_RESULT '+json.dumps({'input_base64':b(inp),'ft_base64':b(ft),'hmppi_base64':b(hm),'input_sha256':h(inp),'ft_sha256':h(ft),'hmppi_sha256':h(hm)}))`;
}
