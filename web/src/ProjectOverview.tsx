import React, { useEffect, useMemo, useState } from 'react';
import type { ProjectRecord } from '../../src/contracts/project';
import type { ProjectOverview as ProjectOverviewData, OverviewRun } from '../../src/contracts/project-overview';
import { request } from './api';
import logo from './assets/phytium-logo.png';
import { overviewSilicon } from './overview/silicon';
import { overviewSymbols } from './overview/symbols';
import { Picker } from './overview/Picker';
import './overview/overview.css';

const RUN_STATUS: Record<string, { className: string; label: string }> = {
  RUNNING: { className: 'running', label: '运行中' },
  SUCCEEDED: { className: 'finished', label: '已完成' },
  INTERRUPTED: { className: 'paused', label: '已中断' },
  FAILED: { className: 'failed', label: '失败' },
  UNKNOWN: { className: 'unknown', label: '待核对' },
};

interface SourceOption { source_id: string; name: string; repository_root: string }
interface MachineOption { machine_id: string; name: string; enabled: boolean }
interface Selection { sourceId: string; branch: string; machineId: string }

const EMPTY_SELECTION: Selection = { sourceId: '', branch: '', machineId: '' };

const selectionKey = (projectId: string) => 'phyopt:overview-selection:' + projectId;
const LAST_SELECTION_KEY = 'phyopt:overview-selection:last';

function readSelection(key: string): Selection | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Selection>;
    return { sourceId: String(parsed.sourceId ?? ''), branch: String(parsed.branch ?? ''), machineId: String(parsed.machineId ?? '') };
  } catch { return null; }
}

function saveSelection(projectId: string, selection: Selection): void {
  try {
    localStorage.setItem(selectionKey(projectId), JSON.stringify(selection));
    localStorage.setItem(LAST_SELECTION_KEY, JSON.stringify(selection));
  } catch { /* 忽略存储失败 */ }
}

/** 优先用当前项目上次的选择；新项目没有记录时沿用全局最近一次选择。 */
function loadSelection(projectId: string): Selection {
  return readSelection(selectionKey(projectId)) ?? readSelection(LAST_SELECTION_KEY) ?? EMPTY_SELECTION;
}

function pad(value: number): string { return String(value).padStart(2, '0'); }

function formatShort(ts: string): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '—';
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function todayLocal(): string {
  const date = new Date();
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function smoothPath(values: number[], yMax: number): string {
  if (!values.length) return '';
  const count = values.length;
  const points = values.map((value, index) => ({
    x: count === 1 ? 300 : (index / (count - 1)) * 600,
    y: 200 - Math.max(0, Math.min(1, value / yMax)) * 200,
  }));
  let path = `M ${points[0].x} ${points[0].y}`;
  for (let index = 0; index < points.length - 1; index += 1) {
    const previous = points[Math.max(0, index - 1)];
    const current = points[index];
    const next = points[index + 1];
    const following = points[Math.min(points.length - 1, index + 2)];
    const cp1x = current.x + (next.x - previous.x) / 6;
    const cp1y = current.y + (next.y - previous.y) / 6;
    const cp2x = next.x - (following.x - current.x) / 6;
    const cp2y = next.y - (following.y - current.y) / 6;
    path += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${next.x.toFixed(1)} ${next.y.toFixed(1)}`;
  }
  return path;
}

function runRowOpen(run: OverviewRun): void {
  window.location.hash = '#/opt-runs/' + encodeURIComponent(run.id);
}

export function ProjectOverview({ project }: { project: ProjectRecord }) {
  const [data, setData] = useState<ProjectOverviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selection, setSelection] = useState<Selection>(() => loadSelection(project.project_id));
  const [sources, setSources] = useState<SourceOption[]>([]);
  const [machines, setMachines] = useState<MachineOption[]>([]);
  const [branches, setBranches] = useState<string[]>([]);
  const [repositoryCurrent, setRepositoryCurrent] = useState('');

  const update = (patch: Partial<Selection>) => {
    setSelection(current => {
      const next = { ...current, ...patch };
      saveSelection(project.project_id, next);
      return next;
    });
  };

  useEffect(() => {
    let active = true;
    setSelection(loadSelection(project.project_id));
    void Promise.all([
      request<{ sources: SourceOption[] }>('/v1/sources').catch(() => ({ sources: [] as SourceOption[] })),
      request<{ machines: MachineOption[] }>('/v1/machines').catch(() => ({ machines: [] as MachineOption[] })),
    ]).then(([sourceData, machineData]) => {
      if (!active) return;
      setSources(sourceData.sources);
      setMachines(machineData.machines.filter(item => item.enabled));
    });
    return () => { active = false; };
  }, [project.project_id]);

  const branchRepository = useMemo(() => {
    const chosen = sources.find(item => item.source_id === selection.sourceId);
    return chosen?.repository_root ?? project.repository_root;
  }, [sources, selection.sourceId, project.repository_root]);

  useEffect(() => {
    let active = true;
    setBranches([]);
    setRepositoryCurrent('');
    if (!branchRepository) return;
    void request<{ is_git: boolean; current_branch: string | null; branches: Array<{ name: string }> }>(
      '/v1/repository?path=' + encodeURIComponent(branchRepository),
    ).then(report => {
      if (!active) return;
      const names = report.is_git ? report.branches.map(item => item.name) : [];
      if (report.current_branch && !names.includes(report.current_branch)) names.unshift(report.current_branch);
      setRepositoryCurrent(report.current_branch ?? '');
      setBranches(names);
    }).catch(() => { if (active) { setBranches([]); setRepositoryCurrent(''); } });
    return () => { active = false; };
  }, [branchRepository]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    const query = new URLSearchParams();
    if (selection.sourceId) query.set('source_id', selection.sourceId);
    if (selection.branch) query.set('branch', selection.branch);
    if (selection.machineId) query.set('machine_id', selection.machineId);
    const url = `/v1/projects/${encodeURIComponent(project.project_id)}/overview${query.size ? '?' + query.toString() : ''}`;
    const load = () => {
      request<ProjectOverviewData>(url)
        .then(result => { if (active) { setData(result); setError(''); } })
        .catch((failure: Error) => { if (active) setError(failure.message); })
        .finally(() => { if (active) setLoading(false); });
    };
    load();
    const timer = window.setInterval(load, 5_000);
    const onFocus = () => { if (document.visibilityState === 'visible') load(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => { active = false; window.clearInterval(timer); window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onFocus); };
  }, [project.project_id, selection.sourceId, selection.branch, selection.machineId]);

  // 去掉「自动选择」后，首次进入或旧记录为空时补齐成实际可选项：优先沿用上次选择，其次用项目默认和最近运行解析出的值。
  useEffect(() => {
    if (!data || data.project.project_id !== project.project_id) return;
    const next = { ...selection };
    let changed = false;
    const machineIds = new Set(machines.map(item => item.machine_id));
    if (machines.length && (!next.machineId || !machineIds.has(next.machineId))) {
      next.machineId = data.selection.machine_id && machineIds.has(data.selection.machine_id)
        ? data.selection.machine_id
        : machines[0].machine_id;
      changed = true;
    }
    const sourceIds = new Set(sources.map(item => item.source_id));
    if (sources.length && (!next.sourceId || !sourceIds.has(next.sourceId))) {
      next.sourceId = project.source_id && sourceIds.has(project.source_id)
        ? project.source_id
        : data.selection.source_id && sourceIds.has(data.selection.source_id)
          ? data.selection.source_id
          : sources[0].source_id;
      changed = true;
    }
    if (branches.length && next.branch && !branches.includes(next.branch)) {
      next.branch = (repositoryCurrent && branches.includes(repositoryCurrent) ? repositoryCurrent : '')
        || branches[0];
      changed = true;
    }
    if (!next.branch) {
      const candidate = data.project.source_branch || repositoryCurrent || branches[0] || '';
      if (candidate) { next.branch = candidate; changed = true; }
    }
    if (changed) {
      setSelection(next);
      saveSelection(project.project_id, next);
    }
  }, [data, machines, sources, branches, repositoryCurrent, selection, project.project_id, project.source_id]);

  const metrics = data?.metrics;
  const trend = data?.trend ?? [];
  const trendMax = useMemo(() => {
    const values = trend.map(point => point.processed);
    const max = Math.max(0, ...values);
    return max <= 0 ? 50 : Math.max(50, Math.ceil(max / 50) * 50);
  }, [trend]);
  const ticks = useMemo(() => [0, 1, 2, 3, 4, 5].map(index => Math.round(trendMax * (1 - index / 5))), [trendMax]);
  const line = smoothPath(trend.map(point => point.processed), trendMax);
  const area = line ? `${line} L 600 200 L 0 200 Z` : '';
  const total = metrics?.total ?? 0;
  const ringTotal = total > 0 ? total : 1;
  const optimized = metrics?.optimized ?? 0;
  const failed = metrics?.failed ?? 0;
  const pending = metrics?.pending ?? 0;
  const optimizedPct = total > 0 ? (optimized / total * 100).toFixed(1) : '0.0';
  const trendAnchor = data?.trend_anchor ?? todayLocal();
  const addedLabel = trendAnchor === todayLocal() ? '今日新增' : '最近新增';
  const branchValue = selection.branch || data?.project.source_branch || '';

  return <div className="ov-page">
    <span className="ov-symbols" aria-hidden="true" dangerouslySetInnerHTML={{ __html: overviewSymbols }} />

    {error && <div className="ov-error">{error}</div>}
    {!data && loading && <div className="panel ov-loading">正在读取项目概览…</div>}

    {data && <>
      <section className="panel project" aria-labelledby="project-name">
        <div className="identity">
          <div className="silicon-wrap" aria-hidden="true" dangerouslySetInnerHTML={{ __html: overviewSilicon.replace('__PHYOPT_LOGO__', logo) }} />
          <div className="identity-text">
            <div className="project-heading">
              <h2 id="project-name">{data.selection.source_name ?? data.project.name}</h2>
            </div>
            <div className="context pickers">
              <Picker icon="chip" label="机器" value={selection.machineId} placeholder="选择机器"
                options={machines.map(item => ({ value: item.machine_id, label: item.name }))}
                onChange={next => update({ machineId: next })} />
              <Picker icon="folder" label="算法库" value={selection.sourceId} placeholder="选择算法库"
                options={sources.map(item => ({ value: item.source_id, label: item.name }))}
                onChange={next => update({ sourceId: next })} />
              <Picker icon="git" label="分支" value={branchValue} placeholder="选择分支"
                options={branches.some(name => name === branchValue) || !branchValue
                  ? branches.map(name => ({ value: name, label: name }))
                  : [{ value: branchValue, label: branchValue }, ...branches.map(name => ({ value: name, label: name }))]}
                onChange={next => update({ branch: next })} />
            </div>
          </div>
        </div>
        <dl className="metrics">
          <div className="processed">
            <dt><svg aria-hidden="true"><use href="#ov-code" /></svg>已优化函数</dt>
            <dd>{metrics?.optimized ?? 0}<span className="total">/ {total}</span></dd>
          </div>
          <div className="gain">
            <dt><svg aria-hidden="true"><use href="#ov-speed" /></svg>平均加速比</dt>
            <dd>{metrics?.avg_speedup == null ? '—' : metrics.avg_speedup.toFixed(2)}{metrics?.avg_speedup != null && <span className="times">×</span>}</dd>
          </div>
          <div className="attention">
            <dt><svg aria-hidden="true"><use href="#ov-notice" /></svg>需关注函数</dt>
            <dd>{metrics?.attention ?? 0}<span>个</span></dd>
          </div>
        </dl>
      </section>

      <div className="charts">
        <section className="panel trend" aria-labelledby="trend-title">
          <header className="panel-heading">
            <h2 id="trend-title">函数处理趋势</h2>
            <p className="today">{addedLabel} <strong>{metrics?.today_added ?? 0}</strong> 个</p>
          </header>
          <p className="subhead">近 7 天累计处理数量（个）</p>
          <div className="plot">
            <div className="scale" aria-hidden="true">
              {ticks.map((tick, index) => <span key={index}>{tick}</span>)}
            </div>
            <svg className="curves" viewBox="0 0 600 200" preserveAspectRatio="none" aria-hidden="true">
              <defs>
                <linearGradient id="ov-blue-fill" x2="0" y2="1">
                  <stop stopColor="#386ffe" stopOpacity=".18" />
                  <stop offset="1" stopColor="#386ffe" stopOpacity=".01" />
                </linearGradient>
              </defs>
              {area && <path fill="url(#ov-blue-fill)" d={area} />}
              {line && <path className="line" d={line} />}
            </svg>
            <ol className="dates" aria-label="每日累计处理数量与优化结果">
              {trend.map(point => {
                const done = Math.max(0, Math.min(100, point.processed / trendMax * 100));
                return <li key={point.day} tabIndex={0} style={{ '--done': `${done.toFixed(1)}%` } as React.CSSProperties}>
                  <time dateTime={point.day}>{point.day.slice(5).replace('-', '/')}</time>
                  <span className="tip">已处理 {point.processed}<br />已优化 {point.optimized}<br />优化失败 {point.failed}</span>
                </li>;
              })}
            </ol>
          </div>
        </section>

        <section className="panel outcomes" aria-labelledby="outcome-title">
          <header className="panel-heading"><h2 id="outcome-title">优化结果分布</h2></header>
          <p className="subhead">已优化 {optimizedPct}%，剩余 {pending} 个函数</p>
          <div className="outcome-body">
            <div className="ring">
              <svg viewBox="0 0 180 180" fill="none" strokeWidth="20" aria-hidden="true">
                <g transform="rotate(-90 90 90)">
                  <circle cx="90" cy="90" r="78" pathLength={ringTotal} stroke="var(--pending)" strokeDasharray={`${ringTotal} 0`} />
                  {optimized > 0 && <circle cx="90" cy="90" r="78" pathLength={ringTotal} stroke="var(--teal)" strokeDasharray={`${optimized} ${ringTotal - optimized}`} />}
                  {failed > 0 && <circle cx="90" cy="90" r="78" pathLength={ringTotal} stroke="var(--red)" strokeDasharray={`${failed} ${ringTotal - failed}`} strokeDashoffset={-optimized} />}
                  {pending > 0 && <circle cx="90" cy="90" r="78" pathLength={ringTotal} stroke="var(--pending-fill)" strokeDasharray={`${pending} ${ringTotal - pending}`} strokeDashoffset={-(optimized + failed)} />}
                </g>
              </svg>
              <div className="ring-caption"><strong>{total}</strong>函数总数</div>
            </div>
            <dl className="breakdown">
              <div><dt><i className="dot teal" />已优化</dt><dd>{optimized} <span>{total > 0 ? (optimized / total * 100).toFixed(1) : '0.0'}%</span></dd></div>
              <div><dt><i className="dot red" />优化失败</dt><dd>{failed} <span>{total > 0 ? (failed / total * 100).toFixed(1) : '0.0'}%</span></dd></div>
              <div><dt><i className="dot pending" />未处理</dt><dd>{pending} <span>{total > 0 ? (pending / total * 100).toFixed(1) : '0.0'}%</span></dd></div>
            </dl>
          </div>
        </section>
      </div>

      <section className="panel runs" aria-labelledby="runs-title">
        <header className="panel-heading">
          <h2 id="runs-title">最近运行</h2>
          <span className="run-summary">{data.runs.length} 个优化批次</span>
        </header>
        <table aria-labelledby="runs-title">
          <thead>
            <tr><th scope="col">运行 ID</th><th scope="col">执行机器</th><th scope="col">NUMA 节点</th><th scope="col">函数进度</th><th scope="col">运行状态</th><th scope="col">更新时间</th></tr>
          </thead>
          <tbody>
            {data.runs.length === 0 && <tr><td colSpan={6} className="ov-empty">暂无优化运行。</td></tr>}
            {data.runs.map(run => {
              const status = RUN_STATUS[run.status] ?? RUN_STATUS.UNKNOWN;
              const max = Math.max(1, run.function_count);
              return <tr key={run.id} className="ov-run-row" tabIndex={0}
                onClick={() => runRowOpen(run)}
                onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); runRowOpen(run); } }}>
                <th scope="row"><code>{run.id.slice(0, 8)}</code></th>
                <td data-label="执行机器">{run.machine_name}</td>
                <td data-label="NUMA 节点">{run.numa_node ?? '—'}</td>
                <td data-label="函数进度"><div className="progress"><progress value={Math.min(run.done_count, max)} max={max} aria-label={`运行 ${run.id.slice(0, 8)} 的处理进度`} />{run.done_count} / {run.function_count}</div></td>
                <td data-label="运行状态"><span className={`state ${status.className}`}>{status.label}</span></td>
                <td data-label="更新时间"><time dateTime={run.updated_at}>{formatShort(run.updated_at)}</time></td>
              </tr>;
            })}
          </tbody>
        </table>
      </section>

      {data.warning && <div className="ov-warning">{data.warning}</div>}
    </>}
  </div>;
}