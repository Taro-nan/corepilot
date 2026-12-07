import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { ApiError } from '../core/api-error.js';
import type { TestingAnalysis, TestingAsset, TestingTaskDetails, TestingTaskRecord } from '../contracts/testing.js';
import { isControlIdentity, type ControlIdentity } from '../contracts/control-identity.js';
import type { PrecisionBuildPreparation, PrecisionRepair, PrecisionWork } from '../contracts/precision-agent.js';

interface ClosedTestingRequest { schema_version: 1; kind: 'CLOSED_TESTING_REQUEST'; task_id: string; request_key_digest: string; request_control_identity?: ControlIdentity }
type RequestDecision = { state: 'NOT_FOUND' } | { state: 'CLOSED' } | { state: 'CREATED'; task: TestingTaskRecord };

export function testingRequestIdentity(requestId: string): { keyDigest: string; taskId: string } {
  if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 160) throw new ApiError(400, 'INVALID_REQUEST_ID', '请求标识应为 1 到 160 个字符。');
  const keyDigest = createHash('sha256').update('corepilot-testing-request-v1\0').update(requestId).digest('hex');
  const variant = ((Number.parseInt(keyDigest[16], 16) & 3) | 8).toString(16);
  const uuid = `${keyDigest.slice(0, 8)}-${keyDigest.slice(8, 12)}-8${keyDigest.slice(13, 16)}-${variant}${keyDigest.slice(17, 20)}-${keyDigest.slice(20, 32)}`;
  return { keyDigest, taskId: `testing:${uuid}` };
}

function closed(record: TestingTaskRecord | ClosedTestingRequest): record is ClosedTestingRequest {
  return 'kind' in record && record.kind === 'CLOSED_TESTING_REQUEST';
}

/** Historical requests have no identity and cannot be attributed to a Control retroactively. */
export function requireTestingRequestControl(record: TestingTaskRecord | ClosedTestingRequest, expected?: ControlIdentity): void {
  if (!expected) return;
  const actual = record.request_control_identity;
  if (!isControlIdentity(actual)) throw new ApiError(409, 'TESTING_REQUEST_CONTROL_UNKNOWN', '原测试请求没有可核验的控制端身份，请维护者核对原记录。');
  if (actual.database_id !== expected.database_id || actual.data_root_id !== expected.data_root_id) {
    throw new ApiError(409, 'TESTING_REQUEST_CONTROL_MISMATCH', '测试请求属于另一控制端数据库或数据目录，请恢复原控制端后核对。');
  }
}

/** Independent test facts never overwrite project configuration or optimization evidence. */
export class TestingStore {
  readonly root: string;
  constructor(dataDir: string) { this.root = path.resolve(dataDir, 'testing'); }

  private identity(id: string, prefix = ''): string {
    const plain = prefix && id.startsWith(prefix) ? id.slice(prefix.length) : id;
    if ((prefix && !id.startsWith(prefix)) || !/^[a-f0-9-]{36}$/.test(plain)) {
      throw new ApiError(400, 'INVALID_TESTING_ID', '测试记录标识无效，请重新选择。');
    }
    return plain;
  }
  taskRoot(id: string): string { return path.join(this.root, 'tasks', this.identity(id, 'testing:')); }
  assetRoot(id: string): string { return path.join(this.root, 'assets', this.identity(id)); }

  private write(filename: string, value: unknown, durable = false): void {
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    const temporary = `${filename}.${randomUUID()}.tmp`;
    try {
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); if (durable) fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temporary, filename);
      if (durable && process.platform !== 'win32') {
        const dir = fs.openSync(path.dirname(filename), 'r'); try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
      }
    }
    finally { fs.rmSync(temporary, { force: true }); }
  }
  private read<T>(filename: string): T {
    try { return JSON.parse(fs.readFileSync(filename, 'utf8')) as T; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ApiError(404, 'TESTING_NOT_FOUND', '测试或文件记录不存在，请重新选择。');
      throw error;
    }
  }
  task(id: string): TestingTaskRecord {
    const record = this.read<TestingTaskRecord | ClosedTestingRequest>(path.join(this.taskRoot(id), 'task.json'));
    if (closed(record)) throw new ApiError(404, 'TESTING_NOT_FOUND', '测试记录不存在，该创建请求已关闭。');
    if (record.task_id !== id) throw new Error('testing task identity mismatch');
    return record;
  }
  saveTask(record: TestingTaskRecord): void {
    this.withTaskWriteLock(() => {
      const filename = path.join(this.taskRoot(record.task_id), 'task.json');
      if (fs.existsSync(filename)) throw new ApiError(409, 'TESTING_TASK_EXISTS', '测试记录已存在，请核对原任务。');
      this.replaceTask(filename, record);
    });
  }
  private replaceTask(filename: string, record: TestingTaskRecord): void {
    try { this.write(filename, record, true); }
    catch { throw new ApiError(503, 'TESTING_STATE_UNCONFIRMED', '测试状态的保存结果尚未确认，请检查数据目录并查询原任务。'); }
  }
  /** A short SQLite write transaction serializes file updates across Control processes. */
  private withTaskWriteLock<T>(write: () => T): T {
    let database: DatabaseSync | undefined;
    try {
      fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
      database = new DatabaseSync(path.join(this.root, 'task-write-lock.sqlite'));
      database.exec('PRAGMA busy_timeout = 250; BEGIN IMMEDIATE');
    } catch {
      try { database?.close(); } catch { /* Preserve the lock error. */ }
      throw new ApiError(503, 'TESTING_STATE_LOCK_UNAVAILABLE', '无法锁定测试状态，请检查数据目录权限及文件系统的 SQLite 锁支持后重试。原任务已保留。');
    }
    try {
      const result = write();
      try { database.exec('COMMIT'); }
      catch { throw new ApiError(503, 'TESTING_STATE_UNCONFIRMED', '测试状态的保存结果尚未确认，请查询原任务；不要重复提交。'); }
      return result;
    } catch (error) {
      try { database.exec('ROLLBACK'); } catch { /* The file may already have been replaced; callers must reconcile it. */ }
      throw error;
    } finally {
      try { database.close(); }
      catch { throw new ApiError(503, 'TESTING_STATE_UNCONFIRMED', '测试状态的保存结果尚未确认，请查询原任务；不要重复提交。'); }
    }
  }
  updateTask(id: string, change: (record: TestingTaskRecord) => void): TestingTaskRecord {
    return this.withTaskWriteLock(() => {
      let record: TestingTaskRecord;
      try { record = this.task(id); }
      catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(503, 'TESTING_STATE_UNCONFIRMED', '无法读取测试状态，请检查数据目录并核对原任务。');
      }
      change(record); record.updated_at = new Date().toISOString();
      this.replaceTask(path.join(this.taskRoot(id), 'task.json'), record); return record;
    });
  }
  private precisionPreparationPath(id: string): string {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new ApiError(400, 'INVALID_PREPARATION_ID', '构建准备标识无效。');
    return path.join(this.root, 'precision-preparations', id + '.json');
  }
  precisionPreparation(id: string): PrecisionBuildPreparation {
    const record = this.read<PrecisionBuildPreparation>(this.precisionPreparationPath(id));
    if (record.preparation_id !== id) throw new Error('precision preparation identity mismatch');
    return record;
  }
  precisionPreparations(): PrecisionBuildPreparation[] {
    const directory = path.join(this.root, 'precision-preparations');
    return fs.existsSync(directory) ? fs.readdirSync(directory).filter(file => /^[a-f0-9]{64}\.json$/.test(file))
      .map(file => this.precisionPreparation(file.slice(0, -5))) : [];
  }
  createPrecisionPreparation(record: PrecisionBuildPreparation): PrecisionBuildPreparation {
    return this.withTaskWriteLock(() => {
      const filename = this.precisionPreparationPath(record.preparation_id);
      if (fs.existsSync(filename)) return this.precisionPreparation(record.preparation_id);
      const active = this.precisionPreparations().find(item => item.project_id === record.project_id && item.machine_id === record.machine_id
        && item.function_name === record.function_name && !['SUCCEEDED', 'FAILED'].includes(item.phase) && !this.belongsToSettledPausedWork(item, record));
      if (active) throw new ApiError(409, 'PRECISION_PREPARATION_ACTIVE', `已有尚未确认结束的构建准备 ${active.preparation_id}，请核对原记录。`);
      this.write(filename, record, true); return record;
    });
  }
  private belongsToSettledPausedWork(prior: PrecisionBuildPreparation, next: PrecisionBuildPreparation): boolean {
    if (!next.work_id || !['UNKNOWN', 'NEED_MODEL'].includes(prior.phase) || !isDeepStrictEqual(prior.control_identity, next.control_identity)) return false;
    const owner = this.precisionWorks().find(work => work.build_preparation_id === prior.preparation_id);
    if (!owner || owner.work_id === next.work_id || owner.phase !== 'STOPPED' || !isDeepStrictEqual(owner.control_identity, prior.control_identity)) return false;
    // The retired planning operation may have no model receipt. An independent
    // batch can proceed only when every persisted build request is settled.
    return prior.attempts.every(attempt => {
      const request = this.requestDecision(attempt.request_id, prior.control_identity);
      if (!attempt.task_id) return request.state === 'CLOSED';
      return request.state === 'CREATED' && request.task.task_id === attempt.task_id &&
        ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(request.task.execution.status);
    });
  }
  updatePrecisionPreparation(id: string, update: (record: PrecisionBuildPreparation) => boolean): PrecisionBuildPreparation {
    return this.withTaskWriteLock(() => {
      const record = this.precisionPreparation(id);
      if (update(record)) { record.updated_at = new Date().toISOString(); this.write(this.precisionPreparationPath(id), record, true); }
      return record;
    });
  }
  private precisionWorkPath(id: string): string {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new ApiError(400, 'INVALID_PRECISION_WORK_ID', '精度任务标识无效。');
    return path.join(this.root, 'precision-work', id + '.json');
  }
  precisionWork(id: string): PrecisionWork {
    const record = this.read<PrecisionWork>(this.precisionWorkPath(id));
    if (record.work_id !== id) throw new Error('precision work identity mismatch');
    return record;
  }
  precisionWorks(): PrecisionWork[] {
    const directory = path.join(this.root, 'precision-work');
    return fs.existsSync(directory) ? fs.readdirSync(directory).filter(file => /^[a-f0-9]{64}\.json$/.test(file))
      .map(file => this.precisionWork(file.slice(0, -5))) : [];
  }
  createPrecisionWork(record: PrecisionWork, guard?: () => void): PrecisionWork {
    return this.withTaskWriteLock(() => {
      const filename = this.precisionWorkPath(record.work_id);
      if (fs.existsSync(filename)) return this.precisionWork(record.work_id);
      guard?.();
      this.write(filename, record, true); return record;
    });
  }
  updatePrecisionWork(id: string, update: (record: PrecisionWork) => boolean): PrecisionWork {
    return this.withTaskWriteLock(() => {
      const record = this.precisionWork(id);
      if (update(record)) { record.updated_at = new Date().toISOString(); this.write(this.precisionWorkPath(id), record, true); }
      return record;
    });
  }
  private precisionRepairPath(id: string): string {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new ApiError(400, 'INVALID_REPAIR_ID', '修复任务标识无效。');
    return path.join(this.root, 'precision-repairs', id + '.json');
  }
  precisionRepair(id: string): PrecisionRepair {
    const record = this.read<PrecisionRepair>(this.precisionRepairPath(id));
    if (record.repair_id !== id) throw new Error('precision repair identity mismatch');
    return record;
  }
  precisionRepairs(): PrecisionRepair[] {
    const directory = path.join(this.root, 'precision-repairs');
    return fs.existsSync(directory) ? fs.readdirSync(directory).filter(file => /^[a-f0-9]{64}\.json$/.test(file)).map(file => this.precisionRepair(file.slice(0, -5))) : [];
  }
  createPrecisionRepair(record: PrecisionRepair): PrecisionRepair {
    return this.withTaskWriteLock(() => {
      const filename = this.precisionRepairPath(record.repair_id);
      if (fs.existsSync(filename)) return this.precisionRepair(record.repair_id);
      this.write(filename, record, true); return record;
    });
  }
  updatePrecisionRepair(id: string, update: (record: PrecisionRepair) => boolean): PrecisionRepair {
    return this.withTaskWriteLock(() => {
      const record = this.precisionRepair(id);
      if (update(record)) { record.updated_at = new Date().toISOString(); this.write(this.precisionRepairPath(id), record, true); }
      return record;
    });
  }
  tasks(): TestingTaskRecord[] {
    const root = path.join(this.root, 'tasks');
    if (!fs.existsSync(root)) return [];
    return fs.readdirSync(root).filter(id => /^[a-f0-9-]{36}$/.test(id) && fs.existsSync(path.join(root, id, 'task.json')))
      .flatMap(id => { const record = this.read<TestingTaskRecord | ClosedTestingRequest>(path.join(root, id, 'task.json'));
        if (closed(record)) return [];
        if (record.task_id !== `testing:${id}`) throw new Error('testing task identity mismatch');
        return [record]; }).sort((a, b) => b.created_at.localeCompare(a.created_at));
  }
  requestDecision(requestId: string, expectedControl?: ControlIdentity): RequestDecision {
    const identity = testingRequestIdentity(requestId);
    const filename = path.join(this.taskRoot(identity.taskId), 'task.json');
    const gate = fs.existsSync(filename) ? this.read<TestingTaskRecord | ClosedTestingRequest>(filename) : null;
    if (gate && (gate.task_id !== identity.taskId || (closed(gate) ? gate.request_key_digest !== identity.keyDigest : gate.request_id !== requestId))) {
      throw new ApiError(409, 'TESTING_REQUEST_IDENTITY_CONFLICT', '请求身份与已有记录不一致，请维护者核对。');
    }
    const matches = this.tasks().filter(task => task.request_id === requestId);
    if (matches.length > 1 || gate && closed(gate) && matches.length) {
      throw new ApiError(409, 'TESTING_REQUEST_AMBIGUOUS', '同一请求标识对应多条历史记录，请维护者核对；原记录均已保留。');
    }
    if (gate && closed(gate)) { requireTestingRequestControl(gate, expectedControl); return { state: 'CLOSED' }; }
    if (matches.length === 1) { requireTestingRequestControl(matches[0], expectedControl); return { state: 'CREATED', task: matches[0] }; }
    if (gate) { requireTestingRequestControl(gate, expectedControl); return { state: 'CREATED', task: gate as TestingTaskRecord }; }
    return { state: 'NOT_FOUND' };
  }
  private publishRequestDecision(filename: string, value: TestingTaskRecord | ClosedTestingRequest): boolean {
    const temporary = `${filename}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      try {
        fs.linkSync(temporary, filename);
        if (process.platform !== 'win32') { const dir = fs.openSync(path.dirname(filename), 'r'); try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); } }
        return true;
      } catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
    } catch {
      throw new ApiError(503, 'TESTING_ATOMIC_STORAGE_UNAVAILABLE', '无法确认测试请求是否原子保存；请检查数据目录权限与文件系统是否支持硬链接，并核对原请求。');
    } finally { fs.rmSync(temporary, { force: true }); }
  }
  claimRequest(task: TestingTaskRecord): { created: boolean; decision: RequestDecision } {
    if (!task.request_id) throw new Error('a testing request key is required');
    const identity = testingRequestIdentity(task.request_id);
    if (task.task_id !== identity.taskId) throw new Error('testing request task identity mismatch');
    const prior = this.requestDecision(task.request_id, task.request_control_identity);
    if (prior.state !== 'NOT_FOUND') return { created: false, decision: prior };
    const created = this.publishRequestDecision(path.join(this.taskRoot(task.task_id), 'task.json'), task);
    return { created, decision: this.requestDecision(task.request_id, task.request_control_identity) };
  }
  closeRequest(requestId: string, expectedControl?: ControlIdentity): RequestDecision {
    const identity = testingRequestIdentity(requestId);
    const prior = this.requestDecision(requestId, expectedControl);
    if (prior.state !== 'NOT_FOUND') return prior;
    const marker: ClosedTestingRequest = { schema_version: 1, kind: 'CLOSED_TESTING_REQUEST', task_id: identity.taskId, request_key_digest: identity.keyDigest,
      ...(expectedControl ? { request_control_identity: expectedControl } : {}) };
    this.publishRequestDecision(path.join(this.taskRoot(identity.taskId), 'task.json'), marker);
    return this.requestDecision(requestId, expectedControl);
  }
  asset(id: string): TestingAsset {
    const record = this.read<TestingAsset>(path.join(this.assetRoot(id), 'asset.json'));
    if (record.asset_id !== id) throw new Error('testing asset identity mismatch');
    return record;
  }
  saveAsset(record: TestingAsset): void {
    this.withTaskWriteLock(() => {
      const filename = path.join(this.assetRoot(record.asset_id), 'asset.json');
      // Upload/finalize may have started before a metadata update.
      if (fs.existsSync(filename)) {
        const current = this.asset(record.asset_id);
        record.name = current.name;
        if (current.category === undefined) delete record.category; else record.category = current.category;
        if (current.archived === undefined) delete record.archived; else record.archived = current.archived;
      } else this.assertUniqueAssetName(record.asset_id, record.name, record.version);
      this.write(filename, record, true);
    });
  }
  renameAsset(id: string, name: string): TestingAsset {
    return this.updateAsset(id, asset => {
      if (name !== asset.name) this.assertUniqueAssetName(id, name, asset.version);
      asset.name = name;
    });
  }
  private assertUniqueAssetName(id: string, name: string, version: string): void {
    const key = name.toLowerCase();
    if (this.assets().some(asset => asset.asset_id !== id && asset.name.trim().toLowerCase() === key && asset.version.trim() === version.trim())) {
      throw new ApiError(409, 'TEST_ASSET_DUPLICATE', `库包“${name}${version ? ` ${version}` : ''}”已存在，请使用其他名称。`);
    }
  }
  updateAsset(id: string, change: (record: TestingAsset) => void): TestingAsset {
    return this.withTaskWriteLock(() => {
      const record = this.asset(id);
      change(record);
      this.write(path.join(this.assetRoot(id), 'asset.json'), record, true);
      return record;
    });
  }
  assets(): TestingAsset[] {
    const root = path.join(this.root, 'assets');
    if (!fs.existsSync(root)) return [];
    return fs.readdirSync(root).filter(id => /^[a-f0-9-]{36}$/.test(id) && fs.existsSync(path.join(root, id, 'asset.json')))
      .map(id => this.asset(id)).sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  /** Serialize deletion against persisted test and precision-work creation. */
  withUnusedResource<T>(kind: 'project' | 'asset', id: string, action: () => T): T {
    return this.withTaskWriteLock(() => {
      const active = (status: string) => !['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(status);
      const task = this.tasks().find(item => active(item.execution.status) && (kind === 'project'
        ? item.input.analysis_project_id === id || [item.input.candidate, item.input.baseline].some(subject => subject?.kind === 'source' && subject.project_id === id)
        : [item.input.candidate, item.input.baseline].some(subject => subject?.kind === 'binary' && subject.asset_id === id)));
      if (task) throw new ApiError(409, 'RESOURCE_IN_USE', `该对象关联尚未结束或状态未确认的测试 ${task.task_id}，请先核对任务。`);
      const work = this.precisionWorks().find(item => !['COMPLETED', 'PARTIAL', 'FAILED', 'STOPPED'].includes(item.phase) &&
        !(item.workflow === 'ORACLE_BASELINE' && item.phase === 'AWAITING_APPROVAL' && !item.samples_request &&
          item.items.length > 0 && item.oracle_baselines?.length === item.items.length) &&
        (kind === 'project' ? item.project_id === id : item.asset_ids.includes(id)));
      if (work) throw new ApiError(409, 'RESOURCE_IN_USE', `该对象关联尚未结束或状态未确认的精度任务 ${work.work_id}，请先核对任务。`);
      if (kind === 'project') {
        const preparation = this.precisionPreparations().find(item => item.project_id === id && !['SUCCEEDED', 'FAILED'].includes(item.phase));
        const repair = this.precisionRepairs().find(item => item.project_id === id && !['SUCCEEDED', 'FAILED'].includes(item.phase));
        if (preparation || repair) throw new ApiError(409, 'RESOURCE_IN_USE', '该项目关联尚未结束或状态未确认的准备或修复任务，请先核对任务。');
      } else {
        const repair = this.precisionRepairs().find(item => !['SUCCEEDED', 'FAILED'].includes(item.phase) && item.selection.asset_ids.includes(id));
        if (repair) throw new ApiError(409, 'RESOURCE_IN_USE', '该库包关联尚未结束或状态未确认的修复任务，请先核对任务。');
      }
      return action();
    });
  }

  deleteAsset(id: string): void {
    this.withUnusedResource('asset', id, () => {
      this.asset(id);
      const parent = path.resolve(this.root, 'assets');
      const target = path.resolve(this.assetRoot(id));
      if (path.relative(parent, target) !== id || fs.lstatSync(target).isSymbolicLink()) throw new ApiError(400, 'INVALID_TESTING_ID', '库包存储路径无效。');
      fs.rmSync(target, { recursive: true });
    });
  }
  cache(id: string): TestingTaskDetails | null {
    const filename = path.join(this.taskRoot(id), 'result.json');
    return fs.existsSync(filename) ? this.read<TestingTaskDetails>(filename) : null;
  }
  saveResult(result: TestingTaskDetails): boolean {
    return this.withTaskWriteLock(() => {
      const current = this.task(result.task.task_id);
      if (!isDeepStrictEqual(current.execution, result.task.execution)) return false;
      this.write(path.join(this.taskRoot(result.task.task_id), 'result.json'), result);
      return true;
    });
  }
  analysis(id: string): TestingAnalysis | null {
    const filename = path.join(this.taskRoot(id), 'analysis.json');
    if (!fs.existsSync(filename)) return null;
    return this.read<TestingAnalysis>(filename);
  }
  analysisFailure(id: string): { message: string; created_at: string } | null {
    const directory = path.join(this.taskRoot(id), 'analysis-failures');
    if (!fs.existsSync(directory)) return null;
    const files = fs.readdirSync(directory).filter(name => /^[0-9]{13}-[a-f0-9-]{36}\.json$/.test(name)).sort();
    return files.length ? this.read<{ message: string; created_at: string }>(path.join(directory, files[files.length - 1])) : null;
  }
  saveAnalysisFailure(id: string, message: string): void {
    this.withTaskWriteLock(() => {
      const filename = path.join(this.taskRoot(id), 'analysis-failures', `${Date.now()}-${randomUUID()}.json`);
      this.write(filename, { message, created_at: new Date().toISOString() }, true);
    });
  }
  saveAnalysis(id: string, analysis: TestingAnalysis, replace = false): boolean {
    return this.withTaskWriteLock(() => {
      const filename = path.join(this.taskRoot(id), 'analysis.json');
      if (fs.existsSync(filename)) {
        if (!replace) return false;
        const previous = this.read<TestingAnalysis>(filename);
        this.write(path.join(this.taskRoot(id), 'analysis-history', `${Date.now()}-${randomUUID()}.json`), previous, true);
      }
      this.write(filename, analysis, true);
      return true;
    });
  }
}
