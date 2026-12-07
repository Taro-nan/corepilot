import React, { useEffect, useRef, useState } from 'react';
import { hasTestingIllegalInstruction, type TestingTaskDetails } from '../../../src/contracts/testing';
import { api, request } from '../api';
import { Badge, CopyValue, Disclosure, Field, Icon, Panel, download, label, time } from '../components';
import { testingActive, testingPhaseLabel } from './testing-draft';
import { PrecisionStepper } from '../precision/PrecisionStepper';
import { PrecisionVerdict } from './PrecisionVerdict';

const ratio = (value: number | null) => value === null ? '—' : value.toFixed(3) + '×';
const seconds = (value: number | null) => value === null ? '—' : value.toPrecision(5);
const comparisonLabel = (value?: string | null) => value === 'DIFFERENT' ? '存在差异' : value === 'MATCH' ? '记录一致' : value === 'UNVERIFIED' ? '待核验' : label(value);
function DiagnosticObservations({ diagnostics }: { diagnostics?: Array<{ experiment_id: string; hypothesis: string; output: string }> }) {
  if (!diagnostics?.length) return null;
  return <details><summary>查看模型执行的诊断实验（{diagnostics.length} 次）</summary>
    <p className="hint">以下是独立诊断原始输出，用于分析问题；不能作为正式精度通过结论。</p>
    {diagnostics.map(item => <section key={item.experiment_id}><strong>{item.experiment_id}</strong><p>{item.hypothesis}</p><pre className="detail-code">{item.output}</pre></section>)}
  </details>;
}
export function TestingResult({ details, precisionBatchId = '', back, refresh, notify, optimize }: {
  details: TestingTaskDetails; precisionBatchId?: string; back: () => void; refresh: () => void; notify: (text: string, bad?: boolean) => void;
  optimize: (projectId: string, branch: string, functionName: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [commandIndex, setCommandIndex] = useState(0);
  const [analysisBusy, setAnalysisBusy] = useState(false);
  const [analysisError, setAnalysisError] = useState('');
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const { task, summary } = details;
  const localOnly = !!details.observation;
  const hasSignal = hasTestingIllegalInstruction(details);
  const active = testingActive(task.execution.status);
  const source = task.input.candidate.kind === 'source' ? task.input.candidate : null;
  const command = details.commands[commandIndex];
  const analysisProjectId = typeof task.input.analysis_project_id === 'string' ? task.input.analysis_project_id : '';
  // 两侧都跑过同一个用例时才给出结论条；单侧记录仍走下面的详细视图。
  const precisionVerdict = details.measurements.some(row => row.kind === 'CORRECTNESS_CASE' && row.role === 'CANDIDATE')
    && details.measurements.some(row => row.kind === 'CORRECTNESS_CASE' && row.role === 'BASELINE');
  // 有问题或正在执行时技术明细默认展开；正常完成的结论页只留结论。
  async function cancel() {
    setBusy(true);
    try { await api.testing.cancel(task.task_id); refresh(); notify('取消请求已提交，后台确认停止后会更新状态。'); }
    catch (error) { notify((error as Error).message, true); }
    finally { setBusy(false); }
  }
  async function retryAnalysis(regenerate = false) {
    setAnalysisBusy(true); setAnalysisError('');
    try {
      const identity = await api.getControlIdentity();
      await api.testing.analyze(task.task_id, analysisProjectId, identity, { retry: true, regenerate });
      refreshRef.current();
    } catch (error) { setAnalysisError((error as Error).message); }
    finally { setAnalysisBusy(false); }
  }
  return <>
    <PrecisionStepper current={5} />
    {task.input_preflight === 'UNAVAILABLE_RUNNER' && <p className="notice compact" role="status">当前 Runner 未执行输入预检</p>}
    <div className="detail-navigation"><button className="text-btn" onClick={back}><Icon name="back" size={15} />返回测试任务</button></div>
    <div className="page-heading">
      <div><div className="title-row"><h1>{task.name}</h1><Badge value={task.execution.status} /></div></div>
      <div className="actions">
        <button onClick={() => download('corepilot-test-result.json', JSON.stringify(details, null, 2))}><Icon name="download" size={16} />下载结果</button>
        {active && <button disabled={busy || localOnly || task.execution.cancel_requested} onClick={() => void cancel()}>{task.execution.cancel_requested ? '等待停止确认' : '取消测试'}</button>}
        {!active && source && <button className="primary" disabled={localOnly} onClick={() => optimize(source.project_id, source.branch, task.plan.function_name)}>优化待测源码<Icon name="arrow" size={15} /></button>}
      </div>
    </div>
    {details.observation && <p className="notice compact" role="status">{details.observation.message}</p>}
    <dl className="outcome-strip testing-outcomes" aria-label="测试结果">
      <div><dt>执行</dt><dd>{label(task.execution.status)}{!precisionVerdict && <small>{task.execution.cancel_requested ? '已请求取消，终态以 Runner 确认为准' : task.execution.message || '执行状态不代表测试通过'}</small>}</dd></div>
      <div><dt>测试程序正确性</dt><dd>{label(summary.correctness.status)}{!precisionVerdict && <small>{summary.correctness.status === 'NOT_REQUESTED' ? '本次未选择正确性测试' : `${summary.correctness.passed} / ${summary.correctness.planned} 通过 · ${summary.correctness.failed} 失败`}</small>}</dd></div>
      {summary.baseline_correctness && <div><dt>比较库正确性</dt><dd>{label(summary.baseline_correctness.status)}{!precisionVerdict && <small>{summary.baseline_correctness.passed} / {summary.baseline_correctness.planned} 通过 · {summary.baseline_correctness.failed} 失败</small>}</dd></div>}
      {summary.performance.status !== 'NOT_REQUESTED' && <div><dt>性能</dt><dd>{label(summary.performance.status)}<small>{summary.performance.status === 'UNVERIFIED'
        ? `${summary.performance.measured} / ${summary.performance.planned} 条原始样本，库身份待核对`
        : summary.performance.speedup === null ? `${summary.performance.measured} / ${summary.performance.planned} 个有效样本` : `${ratio(summary.performance.speedup)} · 相对比较对象 A`}</small></dd></div>}
    </dl>
    {precisionVerdict && <PrecisionVerdict details={details} />}
    {task.input.baseline && task.input.mode !== 'performance' && !precisionVerdict && <p className="notice compact" role="status">双库精度结论：{comparisonLabel(summary.cross_library_correctness?.status ?? 'UNVERIFIED')}。{summary.cross_library_correctness?.reason ?? '历史记录缺少可核验的双库调用与相同输入证据。'}</p>}
    {hasSignal && <Panel title="非法指令诊断">
      {(summary.unattributed_sigill || !summary.library_signals?.length) && <p>{summary.unattributed_sigill === 'CONFIRMED' ? '已确认 SIGILL' : '疑似 SIGILL'} · 原记录无法确定受影响的库。</p>}
      {summary.library_signals?.map(signal => <div key={signal.command_execution_id}>
        <strong>{signal.role === 'CANDIDATE' ? '待测库' : '比较库'} · {signal.library_name}</strong>
        <p>{signal.api} · {signal.case_id} · {task.machine.name} · {signal.confidence === 'CONFIRMED' ? '已确认 SIGILL' : '疑似 SIGILL'} · {signal.evidence === 'SIGNAL' ? '进程终止信号' : signal.evidence === 'SHELL_DIAGNOSTIC' ? 'Shell 退出码 132 和非法指令诊断' : 'Shell 退出码 132'}</p>
      </div>)}
      <p>请核对该库及其依赖的目标指令集与机器能力。</p>
    </Panel>}
    {active && <section className="run-progress" aria-label="测试执行进展"><div><h2>{localOnly ? '上次保存的执行状态' : task.execution.status}</h2>
      {task.execution.message && <p>{task.execution.message}</p>}
      <p>{testingPhaseLabel(task.execution.phase)}</p></div><small>最近更新 {time(task.updated_at)}</small></section>}
    {task.execution.failure && <div className="notice"><strong>{task.execution.failure.message}</strong><p>{task.execution.failure.stage}</p></div>}
    {!!summary.provenance_issues?.length && <div className="notice compact" role="status"><strong>库身份待核对</strong><p>{summary.provenance_issues.join('；')}</p></div>}
    {!!summary.performance.issues.length && <div className="notice compact"><strong>性能结论的限制</strong><p>{summary.performance.issues.join('；')}</p></div>}
    {(!hasSignal || details.analysis || details.analysis_stale_reason) && <Panel title="模型分析"><div className="testing-analysis" aria-live="polite">
      {analysisBusy && <p role="status">测试已完成，正在调用项目设置中的模型生成分析报告…</p>}
      {!analysisBusy && details.analysis_stale_reason && <><p className="notice compact">{details.analysis_stale_reason}</p>{analysisProjectId && <button type="button" onClick={() => void retryAnalysis(true)}>根据当前记录重新生成分析</button>}</>}
      {!analysisBusy && details.analysis && <><p><strong>模型：</strong>{details.analysis.model}</p><p>{details.analysis.interpretation}</p><p><strong>可能原因（推测）</strong></p><p>{details.analysis.possible_causes}</p><p><strong>建议检查</strong></p><p>{details.analysis.next_checks}</p>{analysisProjectId && <p><button type="button" onClick={() => void retryAnalysis()}>重新生成分析</button></p>}</>}
      {!analysisBusy && !details.analysis && analysisError && <><p className="error-text">模型分析生成失败：{analysisError}</p><button type="button" onClick={() => void retryAnalysis(true)}>重试</button></>}
      {!analysisBusy && !details.analysis && !analysisError && !analysisProjectId && <p className="hint">本次测试未指定模型配置，仅展示真实测试结果。</p>}
      {!analysisBusy && !details.analysis && !details.analysis_stale_reason && !analysisError && analysisProjectId && !localOnly && <p className="hint">查看原始结果不会调用模型。<button type="button" onClick={() => void retryAnalysis()}>生成模型分析</button></p>}
    </div></Panel>}
    <Panel title="比较对象"><div className="testing-subject-identities">{(['candidate', 'baseline'] as const).map(role => {
      const subject = task.subjects[role];
      return <section key={role}><h3>{role === 'candidate' ? '待测对象 B' : '比较对象 A'}</h3>{subject ? <><strong>{subject.name} · {subject.version}</strong>
        {subject.source && <p>分支 {subject.source.branch}</p>}<Disclosure title="对象身份与产物"><dl className="definition">
          <dt>产物</dt><dd><CopyValue value={subject.artifact_path} label="产物位置" /></dd></dl></Disclosure></> : <p className="hint">本次未指定比较对象</p>}</section>;
    })}</div></Panel>
    <Disclosure title="执行日志与诊断">
      {details.commands.length > 0 ? <><Field label="查看执行命令"><select value={commandIndex} onChange={event => setCommandIndex(Number(event.target.value))}>{details.commands.map((item, index) => <option key={item.command_execution_id} value={index}>{item.command_execution_id}</option>)}</select></Field>
        <pre className="detail-code">{JSON.stringify(command, null, 2)}</pre></> : <p className="hint">尚无已执行命令。</p>}
    </Disclosure>
    <Disclosure title="任务与执行机器身份"><dl className="definition"><dt>任务标识</dt><dd><CopyValue value={task.task_id} label="任务标识" /></dd>
      <dt>远端工作目录</dt><dd><CopyValue value={task.workspace.run_root} label="工作目录" /></dd></dl></Disclosure>
  </>;
}