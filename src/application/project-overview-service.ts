import type { ProjectOverview, OverviewTrendPoint, OverviewMetrics, OverviewRun, OverviewSelection } from '../contracts/project-overview.js';
import { OptimizationSummaryReader, type OptimizationSummary } from '../optrun/summary-reader.js';
import type { ProjectService } from './project-service.js';
import type { OptRunStore } from '../storage/opt-run-store.js';
import type { ExecutionMachineStore } from '../storage/execution-machine-store.js';
import type { ProjectSourceStore } from '../storage/project-source-store.js';
import type { StoredOptRun } from '../optrun/contract.js';

function parsePromptNames(json: string | undefined): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch { return []; }
}

function repoFromRemainPath(value: string | undefined): string | null {
  const suffix = '/phy_tests/prompt_remain.txt';
  if (!value || !value.endsWith(suffix)) return null;
  return value.slice(0, value.length - suffix.length);
}

function isOptimized(status: unknown): boolean {
  const value = String(status ?? '').trim().toLowerCase();
  return value === 'valid' || value.startsWith('有效') || value.startsWith('成功');
}

function speedupOf(value: unknown): number | null {
  const numeric = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

function dayOf(text: unknown): string | null {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(text ?? ''));
  return match ? match[1] : null;
}

/** 结果文件里的 updated 是不带时区的本地时间，当前按北京时间解释。 */
function resultTime(value: unknown): number | null {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text)
    ? text.replace(' ', 'T') + '+08:00'
    : text;
  const stamp = Date.parse(normalized);
  return Number.isFinite(stamp) ? stamp : null;
}

function todayInShanghai(): string {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function shiftDay(day: string, delta: number): string {
  const date = new Date(day + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

function summarize(names: string[], summary: OptimizationSummary | null, runStartedAt: number): { metrics: OverviewMetrics; trend: OverviewTrendPoint[]; anchor: string } {
  const results = summary?.results ?? {};
  const failures = summary?.failures ?? {};
  const belongsToRun = (text: unknown): boolean => {
    const stamp = resultTime(text);
    return Number.isFinite(runStartedAt) && stamp !== null && stamp >= runStartedAt;
  };
  let optimized = 0;
  let failed = 0;
  const speedups: number[] = [];
  const dayCounts = new Map<string, { optimized: number; failed: number }>();
  const addDay = (day: string | null, state: 'optimized' | 'failed') => {
    if (!day) return;
    const entry = dayCounts.get(day) ?? { optimized: 0, failed: 0 };
    entry[state] += 1;
    dayCounts.set(day, entry);
  };
  for (const name of names) {
    const rawResult = results[name];
    const rawFailure = failures[name];
    const result = rawResult && belongsToRun(rawResult.updated) ? rawResult : undefined;
    const failure = rawFailure && belongsToRun(rawFailure.updated) ? rawFailure : undefined;
    if (result) {
      const ok = isOptimized(result.status);
      if (ok) {
        optimized += 1;
        const speedup = speedupOf(result.speedup);
        if (speedup !== null) speedups.push(speedup);
        addDay(dayOf(result.updated), 'optimized');
      } else {
        failed += 1;
        addDay(dayOf(result.updated), 'failed');
      }
    } else if (failure) {
      failed += 1;
      addDay(dayOf(failure.updated), 'failed');
    }
  }
  const processed = optimized + failed;
  const total = names.length;
  const pending = Math.max(0, total - processed);
  const avg_speedup = speedups.length
    ? Number(Math.exp(speedups.reduce((sum, value) => sum + Math.log(value), 0) / speedups.length).toFixed(2))
    : null;
  const days = [...dayCounts.keys()].sort();
  const anchor = days.length ? days[days.length - 1] : todayInShanghai();
  const trend: OverviewTrendPoint[] = [];
  for (let offset = -6; offset <= 0; offset += 1) {
    const day = shiftDay(anchor, offset);
    let dayOptimized = 0;
    let dayFailed = 0;
    for (const [date, count] of dayCounts) {
      if (date <= day) { dayOptimized += count.optimized; dayFailed += count.failed; }
    }
    trend.push({ day, processed: dayOptimized + dayFailed, optimized: dayOptimized, failed: dayFailed });
  }
  const todayEntry = dayCounts.get(anchor);
  const metrics: OverviewMetrics = {
    total, processed, optimized, failed, pending, avg_speedup,
    attention: failed,
    today_added: (todayEntry?.optimized ?? 0) + (todayEntry?.failed ?? 0),
  };
  return { metrics, trend, anchor };
}

/**
 * 项目概览：只读聚合。
 * 筛选维度是「算法库（源码仓库）/ 分支 / 执行机器」：
 * 机器决定读哪台执行机上的结果文件，算法库决定使用哪份运行记录。
 */
export class ProjectOverviewService {
  constructor(
    private readonly projects: ProjectService,
    private readonly optRuns: OptRunStore,
    private readonly machines: ExecutionMachineStore,
    private readonly sources: ProjectSourceStore,
    private readonly reader: OptimizationSummaryReader = new OptimizationSummaryReader(),
  ) {}

  async overview(projectId: string, selection: OverviewSelection = { source_id: null, branch: null, machine_id: null }): Promise<ProjectOverview> {
    const project = this.projects.get(projectId);
    const allRuns = this.optRuns.list(projectId);
    const matched = this.select(allRuns, selection);
    const runs = matched.runs;
    const latest = runs[0] ?? null;
    const source = selection.source_id ? this.sources.byId(selection.source_id) ?? null : null;
    // 回退到全部运行时，机器也必须跟着运行时走，否则会到一台没有结果文件的机器上读空。
    const machineId = matched.fallback ? latest?.machine ?? null : selection.machine_id || latest?.machine || null;
    const machineRecord = machineId ? this.machines.byId(machineId) ?? null : null;
    const promptRun = runs.find(run => run.list_mode === 'FRESH' && !!run.prompt_json) ?? latest;
    const remoteRoot = repoFromRemainPath(promptRun?.remain_prompt_path ?? latest?.remain_prompt_path);
    const repositoryRoot = source?.repository_root ?? project.repository_root;
    let summary: OptimizationSummary | null = null;
    try {
      summary = await this.reader.read({
        cacheKey: [projectId, source?.source_id ?? '', machineRecord?.machine_id ?? '', promptRun?.id ?? '', promptRun?.update_time ?? '', promptRun?.status ?? ''].join('|'),
        repositoryRoot, remoteRoot, machine: machineRecord,
      });
    } catch { summary = null; }
    const promptNames = parsePromptNames(promptRun?.prompt_json);
    // 概览统计只针对最近一次运行；结果文件里的历史结果不能算成当前运行的进度。
    const names = promptNames;
    const runStartedAt = promptRun ? Date.parse(promptRun.created_at) : Number.NaN;
    const { metrics, trend, anchor } = summarize(names, summary, runStartedAt);
    // 最近运行是全局视角：不受上面筛选影响，始终给出该项目所有机器的最新几条。
    const overviewRuns: OverviewRun[] = allRuns.slice(0, 5).map(run => ({
      id: run.id,
      machine_name: this.machines.byId(run.machine)?.name ?? run.machine,
      numa_node: typeof run.numa_node === 'number' ? run.numa_node : null,
      function_count: run.function_count,
      done_count: run.done_count,
      status: run.status,
      updated_at: run.update_time,
    }));
    const modelName = latest ? latest.model_name.replace(/^openai\//, '') : null;
    const branch = selection.branch ?? project.source_branch ?? null;
    const warnings = [matched.note, summary ? null : '尚未读取到该条件下的优化结果文件。'].filter(Boolean) as string[];
    return {
      project: { project_id: project.project_id, name: project.name, category: project.category ?? null, source_branch: branch },
      selection: {
        source_id: source?.source_id ?? null,
        source_name: source?.name ?? null,
        source_root: source?.repository_root ?? null,
        machine_id: machineRecord?.machine_id ?? null,
      },
      machine: machineRecord
        ? { name: machineRecord.name, status: machineRecord.status ?? null }
        : latest ? { name: latest.machine, status: null } : null,
      model: modelName ? { name: modelName } : null,
      metrics, trend, trend_anchor: anchor, runs: overviewRuns,
      captured_at: new Date().toISOString(),
      warning: warnings.length ? warnings.join(' ') : null,
    };
  }

  /** 机器/算法库任一条件都会筛运行记录；筛空时退回全部并把原因交给前端说明。 */
  private select(runs: StoredOptRun[], selection: OverviewSelection): { runs: StoredOptRun[]; note: string | null; fallback: boolean } {
    let filtered = runs;
    if (selection.machine_id) filtered = filtered.filter(run => run.machine === selection.machine_id);
    if (selection.source_id) filtered = filtered.filter(run => run.source_id === selection.source_id);
    if (filtered.length) return { runs: filtered, note: null, fallback: false };
    if (selection.machine_id || selection.source_id) {
      return { runs, note: '该筛选条件没有对应的优化运行，已显示全部运行。', fallback: true };
    }
    return { runs, note: null, fallback: false };
  }
}
