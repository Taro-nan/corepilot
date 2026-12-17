import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { OPT_PROMPT, OPT_PROMPT_ROOT, OPT_REMAIN, validOptPath } from '../config/optrun-config.js';
import type { ExecutionMachineRecord } from '../contracts/execution-machine.js';
import type { TargetConfig } from '../config/target-config.js';
import type { OptModelSummary, OptPrompt, OptRun, OptServer, OptSource, OptStart, OptStreamEvent, OptUpload, StoredOptRun } from './contract.js';
import { OptRunError } from './errors.js';
import { SshOptExecutor, type OptExecutor, type RemoteInspection } from './executor.js';
import { selectNuma } from './numa.js';
import { parsePrompt } from './prompt-parse.js';
import { setPromptProjectLocation } from './prompt-location.js';
import type { OptRunStore } from '../storage/opt-run-store.js';

const now = () => new Date().toISOString();
const POLL_FAILURE_GRACE_MS = 30_000;
const UNKNOWN_RETRY_MS = 5_000;
const HISTORY_OUTPUT_CHUNK = 1024 * 1024;
const describe = (error: unknown) => error instanceof OptRunError ? error.code + ' · ' + error.message : '执行请求未完成，请核对服务器。';

/** 清单按上传当天归档；日期取控制端本地日期，格式 YYYY-MM-DD。 */
function promptDateLabel(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

/**
 * 目录名取源码仓库实际目录名并转小写，例如 /.../baselib/IPPI-FT 或 /.../baselib/ippi-ft
 * 都落到 prompt/ippi-ft/<日期>/prompt.txt。
 */
function promptRepositoryDirectory(source: OptSource): string {
  const root = source.repository_root.replace(/\/+$/, '');
  const name = path.posix.basename(root).toLowerCase();
  if (!name || name === '.' || name === '..' || !/^[a-z0-9][a-z0-9._-]*$/.test(name)) {
    throw new OptRunError('PATH_INVALID', '源码仓库目录名不能用于生成清单路径。');
  }
  return name;
}
const publicRun = ({ attempt, machine_revision, model_id, prompt_json, prompt_sha256, attempt_count, ...run }: StoredOptRun): OptRun => run;

/** 把用户确认的项目位置规范化成可比较的路径。 */
function normalizeProjectLocation(value: string): string {
  const normalized = value.trim().replace(/\/+$/, '') || '/';
  if (/[\x00-\x1f\x7f]/.test(normalized)) throw new OptRunError('INVALID_ARGUMENT', '项目位置包含无效字符。');
  return normalized;
}

/** 剩余清单固定写在项目位置的 phy_tests 目录下，由 agent 生成。 */
function remainPromptPath(projectLocation: string): string {
  return normalizeProjectLocation(projectLocation) + '/phy_tests/prompt_remain.txt';
}

type OptMachine = Pick<ExecutionMachineRecord, 'machine_id' | 'name' | 'target' | 'enabled' | 'revision'>;

export class OptRunService {
  private readonly uploads = new Map<string, OptUpload & { revision: number }>();
  private readonly operations = new Set<string>();
  /** 运行中任务连续读取失败的起点；短暂 SSH 抖动不直接判为 UNKNOWN。 */
  private readonly pollFailures = new Map<string, number>();
  /** UNKNOWN 任务下一次允许自动探测的时间。 */
  private readonly unknownProbeAt = new Map<string, number>();
  private timer?: ReturnType<typeof setInterval>;
  private polling = false;

  constructor(private readonly store: OptRunStore, private readonly machines: () => OptMachine[],
    private readonly hasProject: (id: string) => boolean, private readonly executor: OptExecutor = new SshOptExecutor(),
    private readonly assertOwnership: () => void = () => {},
    private readonly credentials: (userId: string) => OptModelSummary[] = () => [],
    private readonly credential: (userId: string, id: string) => OptModelSummary = () => { throw new OptRunError('INVALID_ARGUMENT', '模型配置不存在或已被删除。'); },
    private readonly sourceRoot: (sourceId: string) => string | null = () => null,
    private readonly sourceList: (machineId?: string) => OptSource[] = () => []) {}

  startMonitoring(): void {
    this.assertOwnership();
    this.store.markRunningUnknown();
    this.timer = setInterval(() => void this.poll(), 1800);
    this.timer.unref();
    // 启动后立即尝试核对上一次的运行，避免服务重启后必须手动点“核对运行”。
    void this.poll();
  }

  stopMonitoring(): void { clearInterval(this.timer); }

  config(userId?: string) {
    return { models: userId ? this.credentials(userId) : [], promptPath: OPT_PROMPT, remainPath: OPT_REMAIN };
  }

  /** 源码仓库下拉：按执行机器筛选已登记源码；不检查 Git 状态或文件内容。 */
  sources(machineId?: string): OptSource[] { return this.sourceList(machineId); }

  private connection(id: string, revision?: number): OptMachine & { target: TargetConfig } {
    const machine = this.machines().find(entry => entry.machine_id === id);
    if (!machine?.enabled || !machine.target) throw new OptRunError('MACHINE_OFFLINE', '执行机器未启用或没有登记 SSH 连接。');
    if (revision !== undefined && revision !== machine.revision) throw new OptRunError('SERVER_MISMATCH', '执行机器登记已变更，请核对原 SSH 连接。');
    return { ...machine, target: machine.target };
  }

  private onlineCache?: { at: number; value: OptServer[]; pending?: Promise<OptServer[]> };
  private serverGeneration = 0;

  /** 执行机器被启用、停用或修改登记后清掉在线缓存，下一次读取立即重新探测。 */
  invalidateServers(): void {
    this.serverGeneration += 1;
    this.onlineCache = undefined;
  }

  /** SSH 探测较慢：首次等待，之后立即返回缓存并在后台刷新，避免每次打开页面都卡住。 */
  async servers(): Promise<OptServer[]> {
    const cache = this.onlineCache;
    if (cache) {
      if (!cache.pending && Date.now() - cache.at >= 15_000) void this.refreshServers();
      return cache.pending ?? cache.value;
    }
    return this.refreshServers();
  }

  private refreshServers(): Promise<OptServer[]> {
    const generation = this.serverGeneration;
    const machines = this.machines().filter(machine => machine.enabled && machine.target);
    const pending = Promise.all(machines.map(async machine => ({
      id: machine.machine_id, name: machine.name, online: await this.executor.online(machine.target!),
    }))).then(value => {
      if (generation === this.serverGeneration) this.onlineCache = { at: Date.now(), value };
      return value;
    }).catch(error => {
      if (generation === this.serverGeneration) this.onlineCache = undefined;
      throw error;
    });
    if (generation === this.serverGeneration) this.onlineCache = { at: Date.now(), value: this.onlineCache?.value ?? [], pending };
    return pending;
  }
  async numa(id: string) {
    try { return await this.executor.probe(this.connection(id).target); }
    catch (error) {
      if (error instanceof OptRunError && error.code === 'MACHINE_OFFLINE') return { online: false, nodes: [], recommended: null };
      throw error;
    }
  }

  async upload(id: string, sourceId: string, bytes: Buffer, projectLocation?: string): Promise<OptUpload> {
    this.assertOwnership();
    const machine = this.connection(id);
    const source = this.sourceList(id).find(item => item.source_id === sourceId);
    if (!source) throw new OptRunError('INVALID_ARGUMENT', '请选择当前执行服务器上的源码仓库。');
    const expectedLocation = normalizeProjectLocation(source.repository_root);
    const requestedLocation = projectLocation?.trim() ? normalizeProjectLocation(projectLocation) : expectedLocation;
    if (requestedLocation !== expectedLocation) {
      throw new OptRunError('INVALID_ARGUMENT', '项目位置必须与所选算法库源码仓库一致。');
    }
    const promptPath = OPT_PROMPT_ROOT + '/' + promptRepositoryDirectory(source) + '/' + promptDateLabel() + '/prompt.txt';
    if (!validOptPath(promptPath)) throw new OptRunError('PATH_INVALID', '无法生成清单路径。');
    const parsed = parsePrompt(promptPath, bytes);
    // agent 以 prompt 里的项目位置为准，必须在保存前改写成所选源码仓库路径。
    const rewritten = Buffer.from(setPromptProjectLocation(parsed.text, expectedLocation), 'utf8');
    const prompt = parsePrompt(promptPath, rewritten);
    try { await this.executor.upload(machine.target, promptPath, rewritten); }
    catch (error) {
      if (error instanceof OptRunError && ['MACHINE_OFFLINE', 'PATH_INVALID', 'NUMA_UNAVAILABLE'].includes(error.code)) throw error;
      throw new OptRunError('UPLOAD_FAILED', '服务器未能写入 prompt.txt。请确认工作目录和写入权限。');
    }
    const receipt = { ...prompt, project_location: expectedLocation, machine: id, source_id: sourceId, uploadId: randomUUID(), revision: machine.revision };
    this.uploads.set(id, receipt);
    const { revision, ...upload } = receipt;
    return upload;
  }

  async parse(id: string, path: string): Promise<OptPrompt> {
    if (![OPT_PROMPT, OPT_REMAIN].includes(path) || !validOptPath(path)) throw new OptRunError('PATH_INVALID', '只能读取已配置的清单路径。');
    const bytes = await this.executor.read(this.connection(id).target, path);
    return parsePrompt(path, bytes, path === OPT_REMAIN);
  }

  list(project?: string): OptRun[] { return this.store.list(project).map(publicRun); }

  get(id: string): OptRun { return publicRun(this.record(id)); }

  byRequest(id: string): OptRun {
    const record = this.store.byRequest(id);
    if (!record) throw new OptRunError('RUN_NOT_FOUND', '尚未找到此次启动请求，请保留原请求标识。');
    return publicRun(record);
  }

  private record(id: string): StoredOptRun {
    const record = this.store.byId(id);
    if (!record) throw new OptRunError('RUN_NOT_FOUND', '运行记录不存在。');
    return record;
  }

  private change(run: StoredOptRun, patch: Partial<StoredOptRun>): StoredOptRun {
    this.assertOwnership();
    this.store.update(run, { ...run, ...patch, update_time: now() });
    return this.record(run.id);
  }

  async start(input: OptStart, userId: string): Promise<OptRun> {
    this.assertOwnership();
    const prior = this.store.byRequest(input.requestId);
    if (prior) return publicRun(prior);
    if (!this.hasProject(input.projectId)) throw new OptRunError('INVALID_ARGUMENT', '请选择有效的项目。');
    const model = this.credential(userId, input.credentialId);
    const sourceId = input.sourceId ?? '';
    if (!sourceId) throw new OptRunError('INVALID_ARGUMENT', '请选择源码仓库。');
    const sourceRoot = this.sourceRoot(sourceId);
    if (!sourceRoot || !this.sourceList(input.machine).some(item => item.source_id === sourceId)) {
      throw new OptRunError('INVALID_ARGUMENT', '所选源码仓库不存在，或不属于这台执行机器。');
    }
    const branch = typeof input.branch === 'string' ? input.branch.trim() : '';
    if (branch && !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch)) throw new OptRunError('BRANCH_UNAVAILABLE', '分支名称无效。');
    const receipt = this.uploads.get(input.machine);
    const machine = this.machines().find(machine => machine.machine_id === input.machine);
    const matches = !!receipt && receipt.uploadId === input.uploadId && receipt.revision === machine?.revision
      && receipt.source_id === sourceId && input.path === receipt.path
      && receipt.project_location === normalizeProjectLocation(sourceRoot);
    const run = this.store.transaction(() => {
      const existing = this.store.byRequest(input.requestId);
      if (existing) return { ...existing, repeat: true };
      const time = now();
      const created: StoredOptRun = {
        id: randomUUID(), project_id: input.projectId, machine: input.machine, machine_revision: machine?.revision ?? -1,
        model_name: model.name, model_base_url: model.baseUrl, model_id: model.id, thinking: input.thinking, credential_id: model.id, user_id: userId, source_id: sourceId, source_branch: branch,
        numa_mode: input.numaMode, numa_node: input.numaNode, list_mode: 'FRESH',
        prompt_path: matches ? receipt.path : (validOptPath(input.path) ? input.path : OPT_PROMPT),
        remain_prompt_path: remainPromptPath(sourceRoot), function_count: matches ? receipt.count : 0, done_count: 0,
        status: 'RUNNING', remote_pid: null, exit_code: null, error: null, request_id: input.requestId,
        created_at: time, update_time: time, attempt: randomUUID(), attempt_count: matches ? receipt.count : 0,
        prompt_json: JSON.stringify(matches ? receipt.functions : []),
        prompt_sha256: matches ? receipt.sha256 : null,
      };
      this.store.insert(created);
      return { ...created, repeat: false };
    });
    if (run.repeat) return this.get(run.id);
    const { repeat, ...created } = run;
    return this.exclusive(created.id, async () => {
      if (!validOptPath(input.path)) {
        return publicRun(this.change(created, { status: 'FAILED', error: describe(new OptRunError('PATH_INVALID', '启动路径必须是有效的 prompt 清单路径。')) }));
      }
      if (!matches) return publicRun(this.change(created, { status: 'FAILED',
        error: describe(new OptRunError('SERVER_MISMATCH', '请先将清单上传到当前执行服务器和源码仓库。')) }));
      return publicRun(await this.launch(created, receipt));
    });
  }

  private async launch(run: StoredOptRun, prompt: OptPrompt, remainFrom?: string): Promise<StoredOptRun> {
    const credential = this.credential(run.user_id, run.credential_id);
    const model = { id: credential.model_id, name: credential.name, baseUrl: credential.baseUrl, apiKey: credential.apiKey };

    try {
      const target = this.connection(run.machine, run.machine_revision).target;
      const inventory = await this.executor.probe(target);
      const chosen = selectNuma(inventory, run.numa_mode === 'MANUAL' ? run.numa_node : null);
      this.assertOwnership();
      try {
        const repo = run.source_id ? this.sourceRoot(run.source_id) ?? undefined : undefined;
        const { node } = await this.executor.launch(target, { attempt: run.attempt, repo, branch: run.source_branch || undefined, path: prompt.path,
          sha256: prompt.sha256, remainFrom, remain: run.remain_prompt_path, model, thinking: run.thinking,
          node: chosen, total: prompt.count });
        return this.change(run, { numa_node: node });
      } catch (error) {
        if (!(error instanceof OptRunError) || error.code === 'MACHINE_OFFLINE') {
          return this.change(run, { status: 'UNKNOWN', error: '启动响应未确认，请核对原运行。' });
        }
        throw error;
      }
    } catch (error) {
      return this.change(run, { status: 'FAILED', error: describe(error) });
    }
  }

  /** 读取所选源码仓库在目标机器上的分支列表；与执行机上的实际仓库一致。 */
  async branches(sourceId: string, machineId: string): Promise<{ branches: string[]; current: string | null }> {
    const repo = this.sourceRoot(sourceId);
    if (!repo || !this.sourceList(machineId).some(item => item.source_id === sourceId)) throw new OptRunError('SOURCE_UNAVAILABLE', '所选源码仓库不存在、已移除，或不属于这台执行机器。');
    const machine = this.connection(machineId);
    if (typeof this.executor.branches !== 'function') throw new OptRunError('SETUP_REQUIRED', '当前执行器不支持读取分支。');
    return this.executor.branches(machine.target, repo);
  }

  async manifests(id: string): Promise<{ functions: string[]; original: OptPrompt | null; remaining: OptPrompt | null; warning?: string }> {
    const run = this.record(id);
    const functions = JSON.parse(run.prompt_json) as string[];
    const empty = { functions, original: null, remaining: null };
    try {
      const target = this.connection(run.machine, run.machine_revision).target;
      const read = async (path: string, previous?: string) => {
        try { return parsePrompt(path, await this.executor.read(target, path, previous), true); }
        catch (error) { if (error instanceof OptRunError && error.code !== 'MACHINE_OFFLINE') return null; throw error; }
      };
      const [original, remaining] = await Promise.all([read(run.prompt_path),
        run.status === 'INTERRUPTED' ? read(run.remain_prompt_path, run.attempt) : Promise.resolve(null)]);
      return { functions, original: original?.sha256 === run.prompt_sha256 ? original : null, remaining,
        ...(run.status === 'INTERRUPTED' && !remaining ? { warning: '服务器未提供本次中断生成的剩余清单。' } : {}) };
    } catch (error) {
      return { ...empty, warning: describe(error) };
    }
  }

  private async exclusive<T>(id: string, work: () => Promise<T>): Promise<T> {
    if (this.operations.has(id)) throw new OptRunError('INVALID_STATE', '正在处理这次运行，请稍后查询。');
    this.operations.add(id);
    try { return await work(); } finally { this.operations.delete(id); }
  }

  async interrupt(id: string): Promise<OptRun> {
    return this.exclusive(id, async () => {
      this.assertOwnership();
      const run = this.record(id);
      if (run.status !== 'RUNNING') throw new OptRunError('INVALID_STATE', '只有运行中的任务可以中断。');
      try { await this.executor.interrupt(this.connection(run.machine, run.machine_revision).target, run.attempt); }
      catch (error) {
        if (error instanceof OptRunError && error.code === 'MACHINE_OFFLINE') {
          return publicRun(this.change(run, { status: 'UNKNOWN', error: '中断响应未确认，请核对原运行。' }));
        }
        throw error;
      }
      return this.get(id);
    });
  }

  async resume(id: string): Promise<OptRun> {
    return this.exclusive(id, async () => {
      this.assertOwnership();
      const run = this.record(id);
      if (run.status !== 'INTERRUPTED') throw new OptRunError('INVALID_STATE', '只有已确认中断的任务可以继续。');
      const target = this.connection(run.machine, run.machine_revision).target;
      const remaining = parsePrompt(run.remain_prompt_path, await this.executor.read(target, run.remain_prompt_path, run.attempt));
      const original = new Set<string>(JSON.parse(run.prompt_json));
      if (remaining.functions.some(name => !original.has(name))) {
        throw new OptRunError('INVALID_STATE', '剩余清单包含原运行以外的函数。');
      }
      const pending = this.change(run, { attempt: randomUUID(), attempt_count: remaining.count, status: 'RUNNING', list_mode: 'REMAIN',
        error: null, remote_pid: null, exit_code: null });
      const result = await this.launch(pending, remaining, run.attempt);
      // 启动失败必须保持 FAILED，不能回退成 INTERRUPTED，否则界面会卡在没有剩余清单的僵尸状态。
      if (result.status === 'FAILED') return publicRun(result);
      return publicRun(result);
    });
  }

  async reconcile(id: string): Promise<OptRun> {
    return this.exclusive(id, async () => {
      const run = this.record(id);
      if (run.status !== 'UNKNOWN') return publicRun(run);
      const result = await this.readState(run, 0);
      return publicRun(this.observe(run, result));
    });
  }

  async stream(id: string, attempt: string, offset: number, tail = false): Promise<OptStreamEvent> {
    const run = this.record(id);
    let result: RemoteInspection;
    if (run.status === 'UNKNOWN' || this.operations.has(id)) result = { state: null, output: '', offset: offset && attempt === run.attempt ? offset : 0, more: false };
    else {
      try {
        const fromEnd = tail && run.status === 'RUNNING';
        const chunk = run.status === 'RUNNING' ? 32768 : HISTORY_OUTPUT_CHUNK;
        result = await this.readState(run, fromEnd ? -1 : attempt === run.attempt ? offset : 0, chunk);
        // 如果在打开瞬间任务刚好结束，退回完整输出，避免已完成的运行只剩空日志。
        if (fromEnd && result.state?.status !== 'RUNNING') result = await this.readState(run, 0, HISTORY_OUTPUT_CHUNK);
      }
      catch { result = { state: null, output: '', offset: attempt === run.attempt ? offset : 0, more: false }; }
    }
    const current = this.get(id);
    const finalOutputPending = result.state?.status === 'RUNNING' && current.status !== 'RUNNING' && current.status !== 'UNKNOWN';
    return { run: current, attempt: run.attempt, output: result.output, offset: result.offset,
      more: finalOutputPending ? true : result.more };
  }

  private readState(run: StoredOptRun, offset: number, limit?: number) {
    return this.executor.inspect(this.connection(run.machine, run.machine_revision).target, run.attempt, offset, limit);
  }

  private observe(snapshot: StoredOptRun, result: RemoteInspection): StoredOptRun {
    const current = this.record(snapshot.id);
    if (current.attempt !== snapshot.attempt || current.status !== snapshot.status) return current;
    const remote = result.state;
    const status = remote?.status ?? 'UNKNOWN';
    const done_count = remote ? Math.max(current.done_count, Math.min(current.function_count,
      current.function_count - current.attempt_count + (remote.done ?? 0))) : current.done_count;
    const error = remote?.error ?? (status === 'UNKNOWN' ? '服务器未返回可确认的进程状态。' : status === 'FAILED' ? 'phy_agent 执行失败，请查看运行输出。' : null);
    const fields = { status: status as StoredOptRun['status'], done_count, error, remote_pid: remote?.pid ?? current.remote_pid, exit_code: remote?.exit ?? null };
    if (Object.entries(fields).every(([key, val]) => current[key as keyof StoredOptRun] === val)) return current;
    return this.change(current, fields);
  }

  private async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      this.assertOwnership();
      const now = Date.now();
      await Promise.allSettled(this.store.monitored().filter(run => !this.operations.has(run.id)).map(async run => {
        if (run.status === 'UNKNOWN') {
          const last = this.unknownProbeAt.get(run.id) ?? 0;
          if (now - last < UNKNOWN_RETRY_MS) return;
          this.unknownProbeAt.set(run.id, now);
        }
        let result: RemoteInspection | null = null;
        try { result = await this.readState(run, Number.MAX_SAFE_INTEGER); }
        catch { result = null; }
        if (this.operations.has(run.id)) return;
        if (!result?.state) {
          if (run.status === 'UNKNOWN') return;
          const started = this.pollFailures.get(run.id);
          if (started === undefined) { this.pollFailures.set(run.id, Date.now()); return; }
          if (Date.now() - started < POLL_FAILURE_GRACE_MS) return;
          // 持续读不到远端状态才转为待核对；之前保持运行中并继续重试。
          this.pollFailures.delete(run.id);
          this.unknownProbeAt.set(run.id, Date.now());
          this.observe(run, result ?? { state: null, output: '', offset: 0, more: false });
          return;
        }
        this.pollFailures.delete(run.id);
        this.unknownProbeAt.delete(run.id);
        this.observe(run, result);
      }));
    } catch { /* Another Control owns execution. */ }
    finally { this.polling = false; }
  }
}
