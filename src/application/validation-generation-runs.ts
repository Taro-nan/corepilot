import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import type { ValidationGenerationOutcome, ValidationGenerationRecord } from '../contracts/validation-assets.js';
import { ApiError } from '../core/api-error.js';
import { writeFileAtomic } from '../storage/atomic-file.js';

export class ValidationGenerationNeedsInput extends Error {
  constructor(readonly blockers: string[]) { super(blockers.join('；')); }
}
export class ValidationGenerationExternalStateUnknown extends Error {}
export interface ValidationGenerationControl {
  signal: AbortSignal;
  progress(phase: string, message: string): void;
  observation(patch: Partial<ValidationGenerationRecord['model']>): void;
  checkpoint(value: NonNullable<ValidationGenerationRecord['checkpoint']>): void;
}
const active = (status: string) => status === 'RUNNING' || status === 'CANCELLING' || status === 'UNKNOWN';

/** Durable receipts for code drafting; Pi remains the only model/tool runtime. */
export class ValidationGenerationRuns {
  private readonly controllers = new Map<string, AbortController>();
  private readonly pending = new Map<string, Promise<ValidationGenerationOutcome>>();
  private readonly records = new Map<string, ValidationGenerationRecord>();
  /** Terminal receipts this process could not publish; the durable file still holds the previous state. */
  private readonly unpersistedReceipts = new Map<string, ValidationGenerationRecord>();
  private readonly precisionQueue = new Map<string, Promise<void>>();
  constructor(private readonly dataDir: string) {}

  start(input: Omit<ValidationGenerationRecord, 'generation_id' | 'status' | 'phase' | 'message' | 'created_at' | 'updated_at' | 'ended_at'>,
    execute: (control: ValidationGenerationControl) => Promise<ValidationGenerationOutcome>, redact: (text: string) => string,
    reuse = false, serializePrecision = false): ValidationGenerationRecord {
    const existing = this.list(input.project_id);
    if (reuse && input.reuse_key) {
      const prior = existing.find(item => item.status === 'SUCCEEDED' && item.reuse_key === input.reuse_key &&
        (item.purpose === 'CORRECTNESS_PLAN' ? !!item.proposal : !!item.result));
      if (prior) return { ...prior, reused: true };
    }
    // A receipt this process could not publish belongs to a finished run, so it
    // must not block the next generation as if a model request were still live.
    const running = existing.find(item => active(item.status) && !this.unpersistedReceipts.has(item.generation_id)
      && item.package_id === input.package_id && item.package_version === input.package_version && item.target_id === input.target_id);
    if (running && reuse && input.reuse_key && running.reuse_key === input.reuse_key) return running;
    if (running) {
      throw new ApiError(409, 'GENERATION_IN_PROGRESS', '当前函数已有测试代码正在生成，请查看进度或取消后重试');
    }
    const now = new Date().toISOString(), id = randomUUID();
    const previous = serializePrecision ? this.precisionQueue.get(input.project_id) : undefined;
    const record: ValidationGenerationRecord = { ...input, generation_id: id, status: 'RUNNING', phase: previous ? 'QUEUED' : 'PREPARING', owner_pid: process.pid, owner_host: os.hostname(),
      message: previous ? '等待本项目上一项精度模型工作结束' : '正在检查测试条件并准备源码上下文', created_at: now, updated_at: now, ended_at: null };
    const controller = new AbortController(); this.controllers.set(id, controller); this.records.set(id, record); this.write(record);
    const save = () => { record.updated_at = new Date().toISOString(); this.write(record); };
    const progress: ValidationGenerationControl['progress'] = (phase, message) => { if (record.status === 'RUNNING') { record.phase = phase; record.message = message; save(); } };
    const ready = previous ? new Promise<void>((resolve, reject) => {
      const cancelled = () => reject(controller.signal.reason);
      controller.signal.addEventListener('abort', cancelled, { once: true });
      void previous.then(() => { controller.signal.removeEventListener('abort', cancelled); resolve(); });
    }) : Promise.resolve();
    const promise = ready.then(() => {
      controller.signal.throwIfAborted();
      if (previous) progress('PREPARING', '正在检查测试条件并准备源码上下文');
      return execute({ signal: controller.signal, progress,
      observation: patch => { Object.assign(record.model, patch); save(); },
      // A tool may finish its local edit or read while cancellation is being
      // delivered. Retain its completed checkpoint until this run settles so a
      // retry can continue, but never change a settled receipt afterward.
      checkpoint: value => { if (record.status === 'RUNNING' || record.status === 'CANCELLING') { record.checkpoint = structuredClone(value); save(); } },
      });
    }).then(result => {
      controller.signal.throwIfAborted();
      if ('kind' in result) {
        result.generation_id = id; record.proposal = result; record.message = '正确性方案已起草，请查看输入、独立参考和误差建议后采用';
      } else { record.result = result; record.message = '代码草稿已生成，等待查看、保存与目标机试运行'; }
      record.status = 'SUCCEEDED'; record.phase = 'COMPLETED';
      return result;
    }).catch(error => {
      if (controller.signal.aborted) { record.status = 'CANCELLED'; record.message = '已取消生成'; }
      else if (error instanceof ValidationGenerationNeedsInput) { record.status = 'NEEDS_INPUT'; record.blockers = error.blockers; record.message = error.message; }
      else if (error instanceof ValidationGenerationExternalStateUnknown) { record.status = 'UNKNOWN'; record.message = redact(error.message).slice(0, 4000); }
      else { record.status = 'FAILED'; record.message = redact((error as Error).message).slice(0, 4000); }
      record.phase = record.status;
      throw error;
    }).finally(() => {
      record.ended_at = new Date().toISOString();
      try { this.settle(record, redact); }
      finally { this.controllers.delete(id); this.records.delete(id); this.pending.delete(id); }
    });
    this.pending.set(id, promise);
    if (serializePrecision) {
      const finished = promise.then(() => {}, () => {});
      // A cancelled queued draft cannot release the slot held by its predecessor.
      const tail = previous ? previous.then(() => finished) : finished;
      this.precisionQueue.set(input.project_id, tail);
      void tail.then(() => {
        if (this.precisionQueue.get(input.project_id) === tail) this.precisionQueue.delete(input.project_id);
      });
    }
    // Background browser requests observe the receipt; synchronous CLI requests await the same promise.
    void promise.catch(() => {});
    return structuredClone(record);
  }

  async wait(projectId: string, id: string): Promise<ValidationGenerationOutcome> {
    const pending = this.pending.get(id);
    if (pending) {
      try { return await pending; }
      catch { const record = this.get(projectId, id); throw new ApiError(record.status === 'NEEDS_INPUT' ? 422 : 400,
        record.status === 'NEEDS_INPUT' ? 'GENERATION_NEEDS_INPUT' : 'GENERATION_FAILED', record.message); }
    }
    const record = this.get(projectId, id);
    if (record.proposal && record.status === 'SUCCEEDED') return record.proposal;
    if (record.result && record.status === 'SUCCEEDED') return record.result;
    // The draft itself finished even though its receipt could not be written.
    // Return the generated result instead of reporting a failed generation;
    // the record keeps the explicit UNKNOWN receipt message.
    if (this.unpersistedReceipts.has(id)) {
      const retained = record.proposal ?? record.result;
      if (retained) return retained;
    }
    throw new Error(record.message);
  }
  list(projectId: string): ValidationGenerationRecord[] {
    const directory = this.directory(projectId);
    return fs.existsSync(directory) ? fs.readdirSync(directory).filter(name => /^[a-f0-9-]{36}\.json$/.test(name))
      .map(name => this.get(projectId, name.slice(0, -5))).sort((a, b) => b.created_at.localeCompare(a.created_at)) : [];
  }
  get(projectId: string, id: string): ValidationGenerationRecord {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new ApiError(400, 'INVALID_GENERATION_ID', '生成记录 ID 不正确');
    // The in-memory receipt is newer than a durable file this process failed to replace.
    const unpersisted = this.unpersistedReceipts.get(id);
    if (unpersisted && unpersisted.project_id === projectId) return structuredClone(unpersisted);
    const filename = path.join(this.directory(projectId), id + '.json');
    if (!fs.existsSync(filename)) throw new ApiError(404, 'GENERATION_NOT_FOUND', '未找到生成记录');
    const record = JSON.parse(fs.readFileSync(filename, 'utf8')) as ValidationGenerationRecord;
    if (active(record.status) && !this.controllers.has(id)) {
      if (record.owner_host === os.hostname() && Number.isInteger(record.owner_pid) && record.owner_pid! > 0) {
        try { process.kill(record.owner_pid!, 0); return record; }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
            record.status = 'INTERRUPTED'; record.phase = 'INTERRUPTED'; record.message = '原生成进程已退出，未取得完整结果，可以重新生成。';
            record.ended_at = new Date().toISOString(); this.write(record); return record;
          }
        }
      }
      return { ...record, status: 'UNKNOWN', phase: 'UNKNOWN', message: '无法确认原模型请求是否仍在运行，请核对原进程；系统不会自动重复调用。' };
    }
    return record;
  }
  cancel(projectId: string, id: string): ValidationGenerationRecord {
    const record = this.records.get(id) ?? this.get(projectId, id), controller = this.controllers.get(id);
    if (active(record.status) && !controller) throw new ApiError(409, 'GENERATION_OWNER_UNAVAILABLE', '原生成请求由另一进程持有或状态未知，请核对原进程后取消。');
    if (active(record.status) && controller) { controller.abort(new Error('用户取消生成')); record.status = 'CANCELLING'; record.message = '正在停止模型请求'; this.write(record); }
    return record;
  }
  private directory(projectId: string) { return path.join(this.dataDir, 'projects', projectId, 'validation-generations'); }
  private write(record: ValidationGenerationRecord) {
    const directory = this.directory(record.project_id); fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const filename = path.join(directory, record.generation_id + '.json');
    writeFileAtomic(filename, JSON.stringify(record, null, 2) + '\n');
  }
  /**
   * Publish the terminal receipt. A draft that already finished generating must
   * not turn into a model failure when the receipt cannot be written: the record
   * keeps its generated result, reports the existing UNKNOWN state ("state not
   * confirmed"), and stays readable here for the lifetime of this process. The
   * durable file keeps the previous RUNNING receipt, which another process
   * resolves as INTERRUPTED once this one exits -- never as a generation failure.
   */
  private settle(record: ValidationGenerationRecord, redact: (text: string) => string): void {
    record.updated_at = new Date().toISOString();
    try { this.write(record); return; }
    catch (error) {
      const detail = redact((error as Error).message).slice(0, 400);
      if (record.status === 'SUCCEEDED') {
        record.status = 'UNKNOWN'; record.phase = 'UNKNOWN';
        record.message = `结果已生成，但回执写入失败，请重新读取：${detail}`;
      } else record.message = `${record.message}（回执写入失败：${detail}）`.slice(0, 4000);
      try { this.write(record); return; }
      catch { /* retain the receipt for this process */ }
      this.unpersistedReceipts.set(record.generation_id, structuredClone(record));
      for (const oldest of this.unpersistedReceipts.keys()) {
        if (this.unpersistedReceipts.size <= 64) break;
        this.unpersistedReceipts.delete(oldest);
      }
    }
  }
}
