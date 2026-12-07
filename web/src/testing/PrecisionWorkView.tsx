import React, { useEffect, useState } from 'react';
import type { PrecisionWork } from '../../../src/contracts/precision-agent';
import type { ControlIdentity } from '../../../src/contracts/control-identity';
import type { TestingAsset } from '../../../src/contracts/testing';
import type { ExecutionMachineSummary } from '../../../src/contracts/execution-machine';
import type { ProjectRecord } from '../../../src/contracts/project';
import { CONTROL_GUARD_HEADER, isControlIdentity } from '../../../src/contracts/control-identity';
import { controlRoute } from '../../../src/client/control-identity-route';
import { api, request } from '../api';
import { Feedback } from '../components';
import { PrecisionStepper } from '../precision/PrecisionStepper';
import { PrecisionWorkPlan } from './PrecisionWorkPlan';
import { PrecisionOracleBaseline } from './PrecisionOracleBaseline';
import type { PrecisionUsageSummary, PrecisionUsageRow } from '../../../src/application/precision-work-usage';

const phases: Record<PrecisionWork['items'][number]['phase'], string> = {
  PENDING: '等待准备', PLAN: '生成方案', CODE: '编写测试', SUBMITTING: '提交测试', RUNNING: '运行和修复',
  ANALYZING: '分析结果', COMPLETED: '已完成', FAILED: '未完成', UNKNOWN: '待核对',
};
const comparisonLabels: Record<string, string> = { MATCH: '满足容限', DIFFERENT: '存在差异', UNVERIFIED: '待核验', NOT_REQUESTED: '未请求', NOT_MEASURED: '未测量' };
const executionLabels: Record<string, string> = { SUCCEEDED: '执行完成', FAILED: '执行失败', CANCELLED: '已取消', UNKNOWN: '执行状态待核对' };
const referenceLabels: Record<string, string> = { SUSPECTED_SIGILL: '疑似 SIGILL（退出码 132）', SIGILL: '已确认 SIGILL', PASSED: '通过', FAILED: '未通过', INVALID: '测试条件无效', INCOMPLETE: '未测全',
  UNVERIFIED: '待核验', NOT_MEASURED: '未测量', NOT_REQUESTED: '未请求' };

export function PrecisionWorkView({ id, baselineOnly = false }: { id: string; baselineOnly?: boolean }) {
  const [work, setWork] = useState<PrecisionWork | null>(null);
  const [usage, setUsage] = useState<PrecisionUsageSummary | null>(null);
  const [usageError, setUsageError] = useState(false);
  const [identity, setIdentity] = useState<ControlIdentity | null>(null);
  const [refreshError, setRefreshError] = useState('');
  const [actionError, setActionError] = useState('');
  const [pendingAction, setPendingAction] = useState<'approve' | 'retry' | 'stop' | 'replan' | 'continue-analysis' | 'regenerate-report' | null>(null);
  const [retryMappingId, setRetryMappingId] = useState<string | null>(null);
  const [analysisEffort, setAnalysisEffort] = useState<'project' | 'low' | 'high'>('project');
  const [reportFeedback, setReportFeedback] = useState('');
  const [editingReport, setEditingReport] = useState(false);
  const [replanTarget, setReplanTarget] = useState<string | null>(null);
  const [replanReason, setReplanReason] = useState('');
  const busy = pendingAction !== null;
  const [assets, setAssets] = useState<TestingAsset[]>([]);
  const [machines, setMachines] = useState<ExecutionMachineSummary[]>([]);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  useEffect(() => {
    if (baselineOnly) return;
    void request<{ assets: TestingAsset[] }>('/v1/testing-assets?include_archived=true').then(value => setAssets(value.assets)).catch(() => {});
    void request<{ machines: ExecutionMachineSummary[] }>('/v1/machines').then(value => setMachines(value.machines)).catch(() => {});
    void request<{ projects: ProjectRecord[] }>('/v1/projects?include_archived=true').then(value => setProjects(value.projects)).catch(() => {});
  }, [baselineOnly]);
  useEffect(() => {
    let active = true, loading = false, refreshPending = false, timer: number | null = null;
    const visible = () => document.visibilityState !== 'hidden';
    async function refresh() {
      if (!active || !visible()) return;
      if (loading) { refreshPending = true; return; }
      loading = true;
      try {
        const current = await api.getControlIdentity();
        const saved = localStorage.getItem(`corepilot-precision-work:${id}`);
        const original: unknown = saved ? JSON.parse(saved) : current;
        if (!isControlIdentity(original) || original.database_id !== current.database_id || original.data_root_id !== current.data_root_id) throw new Error('此任务属于另一控制端，请恢复原服务后查看。');
        const result = await request<{ work: PrecisionWork }>(controlRoute(original, `/precision-agent/work/${id}`), 'GET', undefined, undefined, { [CONTROL_GUARD_HEADER]: '1' });
        if (baselineOnly && result.work.workflow !== 'ORACLE_BASELINE') throw new Error('此记录不是精度对比方案，请从测试任务查看原记录。');
        if (active) { setWork(result.work); setIdentity(original); setRefreshError(''); }
        if (result.work.workflow !== 'ORACLE_BASELINE') {
          try {
            const summary = await request<{ usage: PrecisionUsageSummary }>(controlRoute(original, `/precision-agent/work/${id}/usage`), 'GET', undefined, undefined, { [CONTROL_GUARD_HEADER]: '1' });
            if (active) { setUsage(summary.usage); setUsageError(false); }
          } catch { if (active) setUsageError(true); }
        }
      } catch (failure) { if (active) setRefreshError((failure as Error).message); }
      finally {
        loading = false;
        if (active && refreshPending && visible()) { refreshPending = false; void refresh(); }
      }
    }
    const interval = work?.phase === 'COMPLETED' || work?.phase === 'PARTIAL' || (work?.workflow === 'ORACLE_BASELINE' && work.phase === 'AWAITING_APPROVAL') ? 60000
      : work?.phase === 'STOPPED' || work?.phase === 'FAILED' || work?.phase === 'UNKNOWN' ? 15000 : 2500;
    const visibility = () => {
      if (timer !== null) { window.clearInterval(timer); timer = null; }
      if (!visible()) return;
      void refresh();
      timer = window.setInterval(() => void refresh(), interval);
    };
    document.addEventListener('visibilitychange', visibility);
    visibility();
    return () => { active = false; document.removeEventListener('visibilitychange', visibility); if (timer !== null) window.clearInterval(timer); };
  }, [id, baselineOnly, work?.phase]);
  async function act(action: 'approve' | 'retry' | 'stop', mappingId?: string) {
    if (!identity) return;
    setPendingAction(action); setRetryMappingId(mappingId ?? null); setActionError('');
    const slot = mappingId && action === 'retry' ? `corepilot-precision-retry:${id}:${mappingId}` : null;
    const key = slot ? sessionStorage.getItem(slot) ?? crypto.randomUUID() : null;
    if (slot && key) sessionStorage.setItem(slot, key);
    try {
      const body = action === 'approve' && work?.plan_digest ? { plan_digest: work.plan_digest } : mappingId && action === 'retry' ? { mapping_ids: [mappingId] } : {};
      const result = await request<{ work: PrecisionWork }>(controlRoute(identity, `/precision-agent/work/${id}/${action}`), 'POST', body, undefined,
        { [CONTROL_GUARD_HEADER]: '1', ...(key ? { 'idempotency-key': key } : {}) });
      if (slot) sessionStorage.removeItem(slot);
      setWork(result.work);
    } catch (failure) { setActionError((failure as Error).message); }
    finally { setPendingAction(null); setRetryMappingId(null); }
  }
  async function replan() {
    if (!identity || !replanTarget || !replanReason.trim()) return;
    setPendingAction('replan'); setActionError('');
    try {
      const result = await request<{ work: PrecisionWork }>(controlRoute(identity, `/precision-agent/work/${id}/replan`), 'POST',
        { mapping_id: replanTarget, reason: replanReason.trim() }, undefined, { [CONTROL_GUARD_HEADER]: '1' });
      setWork(result.work); setReplanTarget(null); setReplanReason('');
    } catch (failure) { setActionError((failure as Error).message); }
    finally { setPendingAction(null); }
  }
  async function continueAnalysis() {
    if (!identity) return;
    setPendingAction('continue-analysis'); setActionError('');
    const slot = `corepilot-recorded-analysis:${id}:${analysisEffort}`;
    const key = sessionStorage.getItem(slot) ?? crypto.randomUUID();
    sessionStorage.setItem(slot, key);
    try {
      const result = await request<{ work: PrecisionWork }>(controlRoute(identity, `/precision-agent/work/${id}/continue-analysis`), 'POST',
        analysisEffort === 'project' ? {} : { reasoning_effort: analysisEffort }, undefined,
        { [CONTROL_GUARD_HEADER]: '1', 'idempotency-key': key });
      localStorage.setItem(`corepilot-precision-work:${result.work.work_id}`, JSON.stringify(identity));
      sessionStorage.removeItem(slot);
      window.location.hash = `#/testing/new?precision_work=${encodeURIComponent(result.work.work_id)}`;
    } catch (failure) { setActionError((failure as Error).message); }
    finally { setPendingAction(null); }
  }
  async function regenerateReport() {
    if (!identity || !reportFeedback.trim()) return;
    setPendingAction('regenerate-report'); setActionError('');
    const slot = `corepilot-report-revision:${id}`, feedback = reportFeedback.trim();
    let saved: { key: string; feedback: string } | null = null;
    try { saved = JSON.parse(sessionStorage.getItem(slot) ?? 'null'); } catch { /* Create a fresh request identity. */ }
    const key = saved?.feedback === feedback && saved.key ? saved.key : crypto.randomUUID();
    sessionStorage.setItem(slot, JSON.stringify({ key, feedback }));
    try {
      const result = await request<{ work: PrecisionWork }>(controlRoute(identity, `/precision-agent/work/${id}/regenerate-report`), 'POST',
        { feedback }, undefined, { [CONTROL_GUARD_HEADER]: '1', 'idempotency-key': key });
      sessionStorage.removeItem(slot); setWork(result.work); setEditingReport(false); setReportFeedback('');
    } catch (failure) { setActionError((failure as Error).message); }
    finally { setPendingAction(null); }
  }
  if (!work) return <section className="precision-auto-start"><h1>正在读取精度对比任务</h1>{refreshError && <Feedback text={refreshError} bad />}</section>;
  if (work.workflow === 'ORACLE_BASELINE') return <PrecisionOracleBaseline work={work} refreshError={refreshError} />;
  const completed = work.items.filter(item => ['COMPLETED', 'FAILED', 'UNKNOWN'].includes(item.phase)).length;
  const completedFlows = work.items.filter(item => item.phase === 'COMPLETED').length;
  const failedFlows = work.items.filter(item => item.phase === 'FAILED').length;
  const unknownFlows = work.items.filter(item => item.phase === 'UNKNOWN').length;
  const running = ['PLANNING', 'PLAN_IN_FLIGHT', 'RUNNING', 'REPORTING', 'REPORT_IN_FLIGHT'].includes(work.phase);
  const latestEvent = work.events.at(-1);
  const machine = machines.find(item => item.machine_id === work.machine_id);
  const assetName = (assetId: string) => {
    const asset = assets.find(item => item.asset_id === assetId);
    return asset ? [asset.name, asset.version].filter(Boolean).join(' · ') : `库包 ${assetId.slice(0, 8)}`;
  };
  const reviewingPlan = work.phase === 'AWAITING_APPROVAL';
  const draftingPlan = work.phase === 'PLANNING' || work.phase === 'PLAN_IN_FLIGHT';
  const loadFailed = work.library_load_preflight?.state === 'FAILED';
  const loadProbe = work.library_load_preflight;
  const loadGateWaiting = !!work.asset_ids.length && loadProbe?.state !== 'PASSED';
  const preflightRunning = loadProbe?.state === 'IN_FLIGHT' && !work.stop_requested && (running || reviewingPlan);
  const started = loadProbe?.started_at ? Date.parse(loadProbe.started_at) : NaN;
  const ended = loadProbe?.confirmed_at ? Date.parse(loadProbe.confirmed_at) : preflightRunning ? Date.now() : NaN;
  const seconds = Number.isFinite(started) && Number.isFinite(ended) && ended >= started ? Math.floor((ended - started) / 1000) : null;
  const duration = seconds === null ? null : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  function downloadReport() {
    if (!work?.report) return;
    const url = URL.createObjectURL(new Blob([work.report.text], { type: 'text/markdown;charset=utf-8' }));
    const link = document.createElement('a'); link.href = url; link.download = `precision-report-${work.work_id.slice(0, 8)}.md`; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return <section className="precision-shell">
    <PrecisionStepper current={work.report ? 5 : 4} />
    <div className="page-heading"><div><h1>{reviewingPlan ? '整体精度对比方案' : draftingPlan ? loadGateWaiting ? '正在准备精度对比' : '正在生成精度对比方案' : work.report ? '精度对比结果' : '精度对比任务'}</h1></div>
      <span className="badge">{draftingPlan || reviewingPlan ? `${work.items.length} 个接口` : `${completed} / ${work.items.length} 已处理`}</span></div>
    {refreshError && <Feedback text={refreshError} bad />}
    {actionError && <Feedback text={actionError} bad />}
    {!reviewingPlan && <div className="precision-model-status" role="status"><strong>{work.model}</strong><span>
      {work.phase === 'STOPPED' ? '已暂停' : running && work.stop_requested ? '正在暂停任务' : work.message}
      {latestEvent && <> · 最近更新 {new Date(latestEvent.at).toLocaleTimeString()}</>}
    </span></div>}
    {loadProbe && <section className="precision-card" aria-label="库包加载预检">
      <h2>库包加载预检</h2>
      <p>{loadProbe.state === 'PASSED' ? '已通过' : loadProbe.state === 'FAILED' ? '未通过' : loadProbe.state === 'UNKNOWN' ? '状态待核对' : work.stop_requested ? '已请求暂停' : '正在进行'} · {loadProbe.message}</p>
      {loadProbe.started_at && <p>开始于 {new Date(loadProbe.started_at).toLocaleString()}{duration && <> · {loadProbe.confirmed_at ? '开始至确认' : '已等待'} {duration}（含排队和恢复等待）</>}</p>}
    </section>}
    {reviewingPlan && loadGateWaiting && <p>正在核对库包加载预检，通过后才能确认方案。</p>}
    {running && !!work.active_mapping_ids?.length && <p>当前仅继续 {work.items.filter(item => work.active_mapping_ids!.includes(item.mapping_id)).map(item => item.function_name).join('、')}；其他接口保持原状态。</p>}
    {work.analysis_continuation && <p><a href={`#/testing/new?precision_work=${encodeURIComponent(work.analysis_continuation.source_work_id)}`}>查看原批次</a>
      {' · '}复用已有测试和已完成的分析；新增模型请求{work.analysis_continuation.reasoning_effort ? `使用${work.analysis_continuation.reasoning_effort === 'low' ? '低' : work.analysis_continuation.reasoning_effort === 'high' ? '高' : '最高'}推理强度` : '沿用项目设置'}。</p>}
    {(work.plan_details || work.plan_summary || work.groups?.length) && <PrecisionWorkPlan work={work}
      candidate={work.candidate_asset_id ? assetName(work.candidate_asset_id) : projects.find(project => project.project_id === work.project_id)?.name ?? '项目源码'}
      baselines={(work.baseline_asset_ids ?? []).map(assetName)} machine={machine?.name} busy={busy || !!work.stop_requested || loadGateWaiting} approving={pendingAction === 'approve'} approve={() => void act('approve')} />}
    {['FAILED', 'PARTIAL', 'STOPPED'].includes(work.phase) && !loadFailed && <div className="actions"><button type="button" disabled={busy} onClick={() => void act('retry')}>{pendingAction === 'retry' && !retryMappingId ? '正在恢复…' : '继续未完成的工作'}</button></div>}
    {work.phase === 'STOPPED' && !work.analysis_continuation && work.items.every(item => Object.keys(item.task_ids).length > 0) && <div className="actions">
      <label>后续分析推理强度 <select value={analysisEffort} onChange={event => setAnalysisEffort(event.target.value as typeof analysisEffort)}>
        <option value="project">沿用项目设置</option><option value="low">低（low）</option><option value="high">高（high）</option>
      </select></label>
      <button type="button" disabled={busy} onClick={() => void continueAnalysis()}>{pendingAction === 'continue-analysis' ? '正在核对原测试…' : '使用已有结果继续分析'}</button>
    </div>}
    {loadFailed && <p>请核对库包及其依赖后，重新选择比较对象。现有测试记录会保留。</p>}
    {(running || work.phase === 'AWAITING_APPROVAL') && <div className="actions"><button type="button" disabled={busy || work.stop_requested} onClick={() => void act('stop')}>{pendingAction === 'stop' || work.stop_requested ? '正在暂停…' : '立即暂停'}</button></div>}
    {!reviewingPlan && !draftingPlan && <section className="precision-card"><h2>接口进度</h2>
      <p>已处理 {completed} / {work.items.length} · 流程完成 {completedFlows} · 未完成 {failedFlows} · 待核对 {unknownFlows}</p>
      <progress aria-label="接口处理进度" value={completed} max={work.items.length || 1} />
      <div className="table-scroll"><table><thead><tr><th>接口</th><th>阶段</th><th>精度结果</th><th>测试记录</th></tr></thead><tbody>
      {work.items.map(item => <tr key={item.mapping_id}><td><strong>{item.function_name}</strong>
        {!loadFailed && !!work.groups && ['FAILED', 'PARTIAL', 'STOPPED'].includes(work.phase) &&
          (work.phase === 'STOPPED' || work.items.every(other => other.mapping_id === item.mapping_id || ['COMPLETED', 'FAILED'].includes(other.phase))) &&
          (item.phase === 'FAILED' || work.phase === 'STOPPED' && ['PLAN', 'CODE', 'SUBMITTING', 'RUNNING', 'ANALYZING'].includes(item.phase)) &&
          <div><button type="button" disabled={busy} onClick={() => void act('retry', item.mapping_id)}>{pendingAction === 'retry' && retryMappingId === item.mapping_id ? '正在恢复…' : '仅继续此接口'}</button></div>}
        {work.phase === 'STOPPED' && (item.phase === 'FAILED' || item.phase === 'PLAN' || item.phase === 'CODE') && <div><button type="button" disabled={busy} onClick={() => { setReplanTarget(item.mapping_id); setReplanReason(''); }}>重新制定方案</button></div>}
        {replanTarget === item.mapping_id && <div><label>重新制定原因<textarea value={replanReason} maxLength={2000} onChange={event => setReplanReason(event.target.value)} /></label>
          <button type="button" disabled={busy || !replanReason.trim()} onClick={() => void replan()}>保存并重新制定</button>
          <button type="button" disabled={busy} onClick={() => setReplanTarget(null)}>取消</button></div>}
      </td><td>{loadFailed && !['COMPLETED', 'FAILED', 'UNKNOWN'].includes(item.phase) ? '未开始：库包加载失败' : phases[item.phase]}<small>{!loadFailed && item.message}</small></td>
        <td>{Object.entries(item.results).length ? Object.entries(item.results).map(([assetId, result]) => {
          const comparison = result.summary.cross_library_correctness;
          const cases = comparison?.cases ?? [];
          const signals = result.summary.library_signals ?? [];
          const signalLabel = signals.some(s => s.confidence === 'CONFIRMED') || result.summary.unattributed_sigill === 'CONFIRMED'
            ? '已确认 SIGILL' : signals.length || result.summary.unattributed_sigill ? '疑似 SIGILL' : undefined;
          const measured = cases.filter(value => value.status === 'MATCH' || value.status === 'DIFFERENT').length;
          const label = comparison?.status === 'MATCH' && cases.length > 0 && cases.every(item => item.status === 'MATCH' && item.bitwise_equal === true) ? '逐位一致' : comparisonLabels[comparison?.status ?? ''] ?? '待核验';
          return <details key={result.task_id}><summary>{assets.find(asset => asset.asset_id === assetId)?.name ?? assetId.slice(0, 8)} · {result.execution_status !== 'SUCCEEDED' && <>{executionLabels[result.execution_status] ?? result.execution_status} · </>}{signalLabel
            ? `${signalLabel}（非法指令），${measured ? '未取得完整精度结论' : '未取得双库精度结论'}`
            : measured > 0 && measured < cases.length ? `${measured}/${cases.length} 个用例已形成双库判定 · ${label}` : label}</summary>
            <div>{executionLabels[result.execution_status] ?? result.execution_status}
              {result.case_ids?.length ? ' · 仅指定用例' : ''}</div>
            {result.summary.unattributed_sigill && <div>原命令的库身份待核对。</div>}
            {signals.map(signal => <div key={signal.command_execution_id}>
              {signal.library_name} · {signal.api} · {signal.case_id} · {signal.confidence === 'CONFIRMED' ? '已确认 SIGILL' : '疑似 SIGILL（退出码 132）'}</div>)}
            <div>待测库参考判定 · {referenceLabels[result.summary.correctness.status] ?? '待核验'}（{result.summary.correctness.passed}/{result.summary.correctness.planned}）</div>
            <div>比较库参考判定 · {referenceLabels[result.summary.baseline_correctness?.status ?? ''] ?? '待核验'}</div>
            {cases.map(value => <div key={value.case_id}><strong>{value.case_id}</strong> · {comparisonLabels[value.status] ?? '待核验'}
              {value.bitwise_equal === true && <> · 比较范围内输出逐位一致</>}
              {value.max_abs_error != null && <> · 最大绝对误差 {value.max_abs_error}</>}{value.max_rel_error != null && <> · 最大相对误差 {value.max_rel_error}</>}
              {value.mismatched_elements != null && <> · 超容限元素 {value.mismatched_elements}</>}
              {value.status === 'UNVERIFIED' && value.max_abs_error != null && <>（仅覆盖比较范围内可计算的有限数值对；未记录区域时不能推断 ROI，返回值语义需单独核对）</>}
              {value.decimal_places != null && <> · {value.decimal_places === 0 ? '四舍五入至整数一致' : `四舍五入后小数点后 ${value.decimal_places} 位一致`}</>}
              {value.status !== 'MATCH' && value.reason && <small>{value.reason}</small>}</div>)}
          </details>;
        }) : loadFailed || item.phase === 'FAILED' ? '未取得精度结果' : item.phase === 'UNKNOWN' ? '状态待核对' : '等待结果'}
          {Object.entries(item.skipped_comparisons ?? {}).map(([asset, skipped]) => <div key={asset}>
            {assetName(asset)} · 已跳过（{skipped.signal.library_name} · {skipped.signal.confidence === 'CONFIRMED' ? 'SIGILL' : '疑似 SIGILL'}） · <a href={`#/testing/${encodeURIComponent(skipped.task_id)}`}>查看原始信号记录</a>
          </div>)}</td>
        <td>{Object.entries(item.task_ids).map(([asset, taskId]) => {
          const result = item.results[asset], latest = result?.task_id ?? taskId;
          const history = result?.attempt_ids?.filter(id => id !== latest) ?? [];
          return <div key={asset}><a href={`#/testing/${encodeURIComponent(latest)}`}>{result ? '查看原始结果' : '查看执行任务'}</a>
            {history.length > 0 && <details><summary>查看先前轮次</summary>{history.map((id, index) => <div key={id}>
              <a href={`#/testing/${encodeURIComponent(id)}`}>第 {index + 1} 轮</a>
            </div>)}</details>}</div>;
        })}{!!item.attempt_history?.length && <details><summary>查看之前的方案与测试</summary>{item.attempt_history.map((attempt, index) => <div key={`${attempt.recorded_at}-${index}`}>
          <div>{attempt.reason}</div>{[...new Set([...Object.values(attempt.task_ids), ...Object.values(attempt.results).flatMap(result => [result.task_id, ...(result.attempt_ids ?? [])])])].map(taskId => <div key={taskId}><a href={`#/testing/${encodeURIComponent(taskId)}`}>查看原始任务</a></div>)}
        </div>)}</details>}</td></tr>)}
    </tbody></table></div>{work.first_comparison && <p><a href={`#/testing/${encodeURIComponent(work.first_comparison.task_id)}`}>查看首组双库输出</a> · {work.items.find(item => item.mapping_id === work.first_comparison?.mapping_id)?.function_name} · {work.first_comparison.case_id}</p>}</section>}
    <section className="precision-card"><h2>模型用量</h2>
      {usageError ? <p>用量暂时无法读取，请稍后刷新。</p> : usage ? <>
        <p>{usage.rows.length ? usageText(usage.rows) : '尚无可关联的用量记录。'}</p>
        <p>仅统计可关联的已记录请求，历史用量可能不完整。{usage.missing_records > 0 && ` ${usage.missing_records} 条关联记录无法读取或核对。`}</p>
        <details><summary>按接口和阶段查看</summary>
          {work.items.map(item => {
            const rows = usage.rows.filter(row => row.mapping_id === item.mapping_id);
            return rows.length ? <p key={item.mapping_id}><strong>{item.function_name} 合计</strong> · {usageText(rows)}</p> : null;
          })}
          {[...new Set(usage.rows.map(row => row.stage))].map(stage => <p key={stage}><strong>{stage}合计</strong> · {usageText(usage.rows.filter(row => row.stage === stage))}</p>)}
          {usage.rows.map(row => <p key={`${row.mapping_id ?? 'batch'}:${row.stage}`}>
            {row.mapping_id ? work.items.find(item => item.mapping_id === row.mapping_id)?.function_name ?? row.mapping_id : '批次'} · {row.stage} · {usageText([row])}</p>)}
          {usage.limitations.map(text => <p key={text}>{text}</p>)}
        </details></> : <p>正在读取用量…</p>}
    </section>
    <details className="precision-card precision-work-events" open={running}><summary>实时进展</summary>
      <div className="log precision-work-log" aria-live="polite">
      {work.events.slice(-80).reverse().map((event, index) => <div key={`${event.at}-${work.events.length - 1 - index}`}>{new Date(event.at).toLocaleTimeString()} · {event.message}</div>)}
      {running && !work.events.length && <div>等待下一事件…</div>}
    </div>{work.events.length > 80 && <details><summary>查看更早的记录</summary><div className="log precision-work-log">
      {work.events.slice(0, -80).reverse().map((event, index) => <div key={`${event.at}-${work.events.length - 81 - index}`}>{new Date(event.at).toLocaleTimeString()} · {event.message}</div>)}
    </div></details>}</details>
    {work.report && <section className="precision-card"><h2>模型汇总报告</h2>{work.report_warning
      ? <><p className="notice" role="alert">{work.report_warning}</p><details><summary>查看未经核验的历史模型报告</summary><pre className="detail-code">{work.report.text}</pre></details></>
      : <><pre className="detail-code">{work.report.text}</pre><button type="button" onClick={downloadReport}>下载报告</button></>}
      {['COMPLETED', 'PARTIAL'].includes(work.phase) && <div className="actions"><button type="button" disabled={busy} onClick={() => setEditingReport(!editingReport)}>按意见修改报告</button></div>}
      {editingReport && <div><label>报告修改意见<textarea value={reportFeedback} onChange={event => setReportFeedback(event.target.value)} maxLength={2000} /></label>
        <button type="button" disabled={busy || !reportFeedback.trim()} onClick={() => void regenerateReport()}>{pendingAction === 'regenerate-report' ? '正在提交…' : '重新生成报告'}</button></div>}
    </section>}
    {!work.report && !!work.report_history?.length && <details className="precision-card"><summary>查看上一次模型报告（{new Date(work.report_history.at(-1)!.created_at).toLocaleString()}）</summary>
      <pre className="detail-code">{work.report_history.at(-1)!.text}</pre></details>}
  </section>;
}

function usageText(rows: PrecisionUsageRow[]): string {
  const requests = rows.reduce((sum, row) => sum + row.requests, 0);
  const metric = (key: 'total' | 'input' | 'output' | 'cache_hit' | 'cache_miss') => {
    const known = rows.reduce((sum, row) => sum + row[key].known, 0);
    const unknown = rows.reduce((sum, row) => sum + row[key].unknown_requests, 0);
    return `${known.toLocaleString()}${unknown ? `（${unknown} 次未知）` : ''}`;
  };
  return `已记录请求 ${requests} 次 · 已知 Token ${metric('total')} · 输入 ${metric('input')} · 输出 ${metric('output')} · 缓存命中 ${metric('cache_hit')} · 缓存未命中 ${metric('cache_miss')}`;
}
