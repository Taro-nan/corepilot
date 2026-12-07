import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { PrecisionWork, PrecisionRepair, PrecisionBuildPreparation } from '../contracts/precision-agent.js';
import type { ModelUsageObservation, ModelTokenUsage } from '../contracts/model-usage.js';

type Metric = { known: number; unknown_requests: number };
export type PrecisionUsageRow = { mapping_id: string | null; stage: string; requests: number; total: Metric; input: Metric; output: Metric; cache_hit: Metric; cache_miss: Metric };
export interface PrecisionUsageSummary { rows: PrecisionUsageRow[]; missing_records: number; limitations: string[] }
type Source = { key: string; mapping: string | null; stage: string; observation: Partial<ModelUsageObservation> };

/** Summarize only receipts whose identities are linked to this work. Historical links can be incomplete. */
export async function precisionWorkUsage(dataDir: string, work: PrecisionWork, getRepair: (id: string) => PrecisionRepair,
  getPreparation: (id: string) => PrecisionBuildPreparation, listPreparations: () => PrecisionBuildPreparation[] = () => []): Promise<PrecisionUsageSummary> {
  const sources: Source[] = [], seen = new Set<string>();
  let missing = 0;
  const add = (key: string, mapping: string | null, stage: string, observation: Partial<ModelUsageObservation>) => {
    if (seen.has(key)) return;
    seen.add(key); sources.push({ key, mapping, stage, observation });
  };
  const generations = new Map<string, { mapping: string; stage: string }>();
  const tasks = new Map<string, string>();
  for (const item of work.items) {
    for (const entry of item.generation_history ?? []) {
      if (entry.stage === 'PLAN' || entry.stage === 'CODE') generations.set(entry.generation_id, { mapping: item.mapping_id, stage: entry.stage === 'PLAN' ? '接口方案' : '测试代码' });
    }
    for (const attempt of [item, ...(item.attempt_history ?? [])]) {
      if (attempt.plan_generation_id) generations.set(attempt.plan_generation_id, { mapping: item.mapping_id, stage: '接口方案' });
      if (attempt.code_generation_id) generations.set(attempt.code_generation_id, { mapping: item.mapping_id, stage: '测试代码' });
      for (const id of Object.values(attempt.task_ids ?? {})) tasks.set(id, item.mapping_id);
      for (const result of Object.values(attempt.results ?? {})) for (const id of [result.task_id, ...(result.attempt_ids ?? [])]) tasks.set(id, item.mapping_id);
      for (const id of Object.values(attempt.repair_ids ?? {})) {
        try {
          const repair = getRepair(id);
          if (repair.work_id !== work.work_id || repair.selection.mapping_id !== item.mapping_id) { missing++; continue; }
          for (const task of repair.task_ids ?? []) tasks.set(task, item.mapping_id);
          for (const generation of repair.generation_history ?? []) generations.set(generation.generation_id, { mapping: item.mapping_id, stage: '诊断与修复' });
          if (repair.generation_id) generations.set(repair.generation_id, { mapping: item.mapping_id, stage: '诊断与修复' });
        } catch { missing++; }
      }
    }
  }
  const readGeneration = (id: string): any => {
    if (!/^[a-f0-9-]{36}$/.test(id) || !/^[a-zA-Z0-9_-]+$/.test(work.project_id)) throw new Error('invalid generation identity');
    const record = JSON.parse(fs.readFileSync(path.join(dataDir, 'projects', work.project_id, 'validation-generations', id + '.json'), 'utf8'));
    if (record.generation_id !== id || record.project_id !== work.project_id || !record.model) throw new Error('generation identity mismatch');
    return record;
  };
  // Old work records retain only a global list. Require the original marker and
  // frozen testing target to identify exactly one interface and stage.
  for (const id of new Set(work.paused_generation_ids ?? [])) {
    if (generations.has(id)) continue;
    try {
      const record = readGeneration(id);
      const candidates = work.items.flatMap(item => {
        const ref = item.plan;
        if (!ref || record.package_id !== ref.package_id || record.package_version !== ref.package_version || record.target_id !== ref.target_id || typeof record.instructions !== 'string') return [];
        const firstLine = record.instructions.split(/\r?\n/, 1)[0];
        const prefix = `[precision-work:${work.work_id}:${item.mapping_id}`;
        if (record.purpose === 'CORRECTNESS_PLAN' && firstLine === `${prefix}]`) return [{ mapping: item.mapping_id, stage: '接口方案' }];
        if (record.purpose === 'TEST_CODE' && firstLine.startsWith(`${prefix}:`) && firstLine.endsWith(']') &&
            /^[a-f0-9-]{36}$/.test(firstLine.slice(prefix.length + 1, -1))) return [{ mapping: item.mapping_id, stage: '测试代码' }];
        return [];
      });
      if (candidates.length !== 1) { missing++; continue; }
      generations.set(id, candidates[0]);
    } catch { missing++; }
  }
  for (const [id, info] of generations) {
    try {
      const record = readGeneration(id);
      add('generation:' + id, info.mapping, info.stage, record.model);
    } catch { missing++; }
  }
  const preparations = new Map<string, PrecisionBuildPreparation>();
  for (const prep of listPreparations()) {
    if (prep.work_id === work.work_id && prep.project_id === work.project_id && isDeepStrictEqual(prep.control_identity, work.control_identity)) preparations.set(prep.preparation_id, prep);
  }
  if (work.build_preparation_id) {
    try {
      const prep = getPreparation(work.build_preparation_id);
      if (prep.preparation_id === work.build_preparation_id && (!prep.work_id || prep.work_id === work.work_id) && prep.project_id === work.project_id &&
          isDeepStrictEqual(prep.control_identity, work.control_identity)) preparations.set(prep.preparation_id, prep);
      else missing++;
    }
    catch { missing++; }
  }
  if ((work.build_attempt ?? 0) + (work.build_preparation_id ? 1 : 0) > preparations.size) missing++;
  const operations = new Set<string>();
  for (const prep of preparations.values()) {
    if (!prep.model_operation_history_complete) missing++;
    for (const id of prep.model_operation_history ?? []) operations.add(id);
    if (prep.model_operation_id) operations.add(prep.model_operation_id);
  }
  const directory = path.join(dataDir, 'model-usage');
  let names: string[] = [];
  try { names = (await fs.promises.readdir(directory)).filter(name => /^[a-f0-9-]{36}\.json$/.test(name)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const receipts = new Map<string, { name: string; record: any }>();
  for (let offset = 0; offset < names.length; offset += 32) {
    const batch = names.slice(offset, offset + 32);
    // A reader held open across event-loop turns can block atomic replacement
    // of an actively updated receipt on Windows. Keep these small reads
    // synchronous and yield between batches so the model writer can progress.
    const records = batch.map(name => {
      try { return JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')); } catch { return null; }
    });
    for (let index = 0; index < batch.length; index++) {
    const name = batch[index], record = records[index];
    if (!record) { missing++; continue; }
    const key = record.schema_version === 1 && typeof record.id === 'string' && /^[a-f0-9-]{36}$/.test(record.id) ? `id:${record.id}` : `file:${name}`;
    const previous = receipts.get(key);
    const revision = Number.isSafeInteger(record.revision) ? record.revision : 0;
    const previousRevision = Number.isSafeInteger(previous?.record.revision) ? previous!.record.revision : 0;
    if (!previous || revision > previousRevision || revision === previousRevision && String(record.updated_at ?? '') > String(previous.record.updated_at ?? '')) receipts.set(key, { name, record });
    }
    if (offset + batch.length < names.length) await new Promise<void>(resolve => setImmediate(resolve));
  }
  for (const { name, record } of receipts.values()) {
    let stage: string | undefined, mapping: string | null = null;
    if (record.task_id === work.work_id && record.project_id === work.project_id) {
      if (record.stage === 'PRECISION_WORK_PLANNING') stage = '整体方案';
      if (record.stage === 'PRECISION_WORK_SAMPLES') stage = '小用例验证';
      if (record.stage === 'PRECISION_WORK_REPORT') stage = '汇总报告';
    } else if (record.stage === 'TESTING_ANALYSIS' && tasks.has(record.task_id) &&
        (record.work_id ? record.work_id === work.work_id : !work.analysis_continuation)) {
      mapping = tasks.get(record.task_id)!; stage = '结果分析';
    } else if (record.stage === 'BUILD_PLANNING' && operations.has(record.operation_id) && record.project_id === work.project_id) stage = '构建准备';
    if (stage && record.observation) add('receipt:' + name, mapping, stage, record.observation);
  }
  const rows = new Map<string, PrecisionUsageRow>();
  const keys = [['total', 'total_tokens'], ['input', 'input_tokens'], ['output', 'output_tokens'], ['cache_hit', 'cache_hit_tokens'], ['cache_miss', 'cache_miss_tokens']] as const;
  for (const source of sources) {
    const key = JSON.stringify([source.mapping, source.stage]);
    let row = rows.get(key);
    if (!row) { const metric = () => ({ known: 0, unknown_requests: 0 }); row = { mapping_id: source.mapping, stage: source.stage, requests: 0, total: metric(), input: metric(), output: metric(), cache_hit: metric(), cache_miss: metric() }; rows.set(key, row); }
    const obs = source.observation;
    const count = Number.isSafeInteger(obs.request_count) && obs.request_count! >= 0 ? obs.request_count! : (obs.requests?.length ?? 0);
    const requests = Array.isArray(obs.requests) ? obs.requests.slice(0, count) : [];
    row.requests += count;
    for (const [field, property] of keys) {
      const target = row[field];
      // Older observations may contain only an aggregate; never add it to per-request values.
      const aggregate = obs.usage?.[property];
      if (requests.length !== count && typeof aggregate === 'number' && Number.isFinite(aggregate) && aggregate >= 0) { target.known += aggregate; continue; }
      for (let i = 0; i < count; i++) {
        const n = requests[i]?.usage?.[property as keyof ModelTokenUsage];
        if (typeof n === 'number' && Number.isFinite(n) && n >= 0) target.known += n; else target.unknown_requests++;
      }
    }
  }
  return { rows: [...rows.values()], missing_records: missing, limitations: ['仅统计可关联的已记录请求；旧构建规划、历史重试或复用记录可能缺少关联，不能视为完整账单。', '缓存用量取决于供应商回报，未报告按未知显示。'] };
}
