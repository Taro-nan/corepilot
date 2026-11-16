import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { OptimizationConfig } from '../../../src/config/optimization-config';
import { isRegisteredRunner } from '../../../src/config/runner-config';
import type { ProjectRecord } from '../../../src/contracts/project';
import type { ProjectValidationPlans } from '../../../src/contracts/project-setup';
import type { TestingPlanPreview, TestingPlanRef } from '../../../src/contracts/testing';
import type { ValidationAssetDraft, CorrectnessPlanProposal, ValidationAssetEdit, ValidationGenerationRecord } from '../../../src/contracts/validation-assets';
import { api, request } from '../api';
import { Feedback, Icon } from '../components';
import { useTestingRequest } from './useTestingRequest';
import type { TestingOptions } from './useTestingOptions';

type Phase = 'loading' | 'review' | 'generating' | 'submitting' | 'error';
type BuildDraft = { command: string; cwd: string; artifact: string };
type GenerationPurpose = 'TEST_CODE' | 'CORRECTNESS_PLAN';

const generationIsActive = (status: ValidationGenerationRecord['status']) => status === 'RUNNING' || status === 'CANCELLING';

class GenerationFailure extends Error {
  constructor(readonly record: ValidationGenerationRecord) {
    super([record.message, ...(record.blockers ?? [])].filter(Boolean).join('\n'));
    this.name = 'GenerationFailure';
  }
}

function waitForGenerationPoll(signal: AbortSignal, milliseconds = 1500): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error('generation polling cancelled')); return; }
    let timer: number;
    const cancel = () => { window.clearTimeout(timer); signal.removeEventListener('abort', cancel); reject(new Error('generation polling cancelled')); };
    timer = window.setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, milliseconds);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

export function TestingAutoStart({ projectId, functionName, assetId, assetIds = [assetId], inventoryId = '', mappingId = '', projects, options, created, close }: {
  projectId: string; functionName: string; assetId: string; assetIds?: string[]; inventoryId?: string; mappingId?: string; modelProjectId?: string; projects: ProjectRecord[]; options: TestingOptions;
  created: (taskId: string, batchId?: string) => void; close: () => void;
}) {
  const pending = useTestingRequest();
  const started = useRef(false);
  const [phase, setPhase] = useState<Phase>('loading');
  const [message, setMessage] = useState('正在读取项目、执行机器和测试资产…');
  const [error, setError] = useState('');
  const [modelId, setModelId] = useState('');
  const [machineId, setMachineId] = useState('');
  const [sourceBranch, setSourceBranch] = useState('');
  const [planRef, setPlanRef] = useState<TestingPlanRef | null>(null);
  const [preview, setPreview] = useState<TestingPlanPreview | null>(null);
  const [build, setBuild] = useState<BuildDraft>({ command: '', cwd: '.', artifact: '' });
  const [buildPrompt, setBuildPrompt] = useState('');
  const [planPrompt, setPlanPrompt] = useState('');
  const [proposal, setProposal] = useState<CorrectnessPlanProposal | null>(null);
  const [generated, setGenerated] = useState<ValidationAssetEdit | null>(null);
  const [generating, setGenerating] = useState<'build' | 'plan' | 'code' | null>(null);
  const [generation, setGeneration] = useState<ValidationGenerationRecord | null>(null);
  const [attempt, setAttempt] = useState(0);
  const preparationAbort = useRef<AbortController | null>(null);

  const project = projects.find(item => item.project_id === projectId);
  const selectedAssets = options.assets.filter(item => assetIds.includes(item.asset_id));
  const asset = selectedAssets[0] ?? options.assets.find(item => item.asset_id === assetId);
  const machine = options.machines.find(item => item.machine_id === machineId);
  const planIdentity = useMemo(() => planRef ? `${planRef.package_id}/${planRef.package_version}/${planRef.target_id}` : '', [planRef]);

  async function runGeneration(ref: TestingPlanRef, purpose: GenerationPurpose, scope: 'correctness' | 'performance' | 'both', instructions: string, signal: AbortSignal): Promise<ValidationGenerationRecord> {
    const base = `/v1/projects/${encodeURIComponent(projectId)}/validation-assets/${encodeURIComponent(ref.package_id)}/${encodeURIComponent(ref.package_version)}/${encodeURIComponent(ref.target_id)}`;
    const list = await request<{ generations: ValidationGenerationRecord[] }>(`${base}/generations`, 'GET', undefined, signal);
    let record = list.generations.find(item => generationIsActive(item.status) && item.purpose === purpose && item.scope === scope);
    if (!record) record = await request<ValidationGenerationRecord>(`${base}/generate`, 'POST', {
      purpose, scope, instructions: instructions || undefined, background: true,
    }, signal);
    setGeneration(record);
    while (true) {
      if (!generationIsActive(record.status)) break;
      setMessage(record.message || (purpose === 'CORRECTNESS_PLAN' ? '模型正在起草正确性测试方案…' : '模型正在生成可审阅的测试程序…'));
      await waitForGenerationPoll(signal);
      record = await request<ValidationGenerationRecord>(`${base}/generations/${encodeURIComponent(record.generation_id)}`, 'GET', undefined, signal);
      setGeneration(record);
    }
    if (record.status !== 'SUCCEEDED') throw new GenerationFailure(record);
    return record;
  }

  async function generatePlanAndCode(ref: TestingPlanRef, signal: AbortSignal) {
    setGenerating('plan'); setMessage('模型正在起草正确性测试方案…');
    const planRecord = await runGeneration(ref, 'CORRECTNESS_PLAN', 'correctness', planPrompt.trim(), signal);
    if (!planRecord.proposal) throw new GenerationFailure({ ...planRecord, status: 'FAILED', message: '模型没有返回可审阅的正确性测试方案。' });
    setProposal(planRecord.proposal);
    setGenerating('code'); setMessage('模型正在补齐测试代码并返回草稿…');
    const codeInstructions = [planPrompt.trim(), `请根据以下刚生成的正确性方案编写测试程序，不能忽略其中的输入用例、独立参考和误差判据：${JSON.stringify(planRecord.proposal)}`].filter(Boolean).join('\n\n');
    const codeRecord = await runGeneration(ref, 'TEST_CODE', 'correctness', codeInstructions, signal);
    if (!codeRecord.result) throw new GenerationFailure({ ...codeRecord, status: 'FAILED', message: '模型没有返回可审阅的测试代码草稿。' });
    setGenerated(codeRecord.result); setGenerating(null); setPhase('review'); setMessage('模型草稿已生成，请查看并确认后提交。');
  }

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    let active = true;
    const controller = new AbortController();
    preparationAbort.current = controller;
    async function prepare() {
      try {
        if (!project || !functionName || !asset || asset.state !== 'READY') throw new Error('项目、函数或待比较库包无效，请返回精度对比页重新选择。');
        const [configValue, initialPlans, repository] = await Promise.all([
          api.projectAction(projectId, 'config') as Promise<{ config: OptimizationConfig }>,
          request<ProjectValidationPlans>(`/v1/projects/${encodeURIComponent(projectId)}/validation-plans?function_name=${encodeURIComponent(functionName)}`),
          api.inspectRepository(project.repository_root),
        ]);
        const config = configValue.config;
        const id = config.model.model_id?.trim() ?? '';
        if (!id || id === 'configure-model' || config.model.endpoint === 'https://api.example.com/v1') throw new Error('当前项目尚未在“模型与机器”中配置可调用模型。');
        setModelId(id);
        let plans = initialPlans;
        let selected = plans.plans.find(item => item.current)?.selection ?? plans.plans[0]?.selection;
        if (!selected) {
          setMessage('当前函数还没有测试资产，正在复用项目调查为它建立测试草稿…');
          await api.projectAction(projectId, 'discover', { symbols: [functionName] }, 'POST');
          plans = await request<ProjectValidationPlans>(`/v1/projects/${encodeURIComponent(projectId)}/validation-plans?function_name=${encodeURIComponent(functionName)}`);
          selected = plans.plans.find(item => item.current)?.selection ?? plans.plans[0]?.selection;
        }
        if (!selected) throw new Error('当前函数没有可用的测试方案。请先在项目设置中准备测试方案基础。');
        const plan = await api.testing.preview(selected as TestingPlanRef);
        if (!plan.plan.code.setup || !plan.plan.code.correctness) setMessage('当前测试方案仍有代码缺口，模型会在准备阶段补齐并返回草稿…');
        const branch = project.source_branch ?? repository.current_branch ?? repository.branches[0]?.name;
        if (!branch) throw new Error('当前项目没有可用 Git 分支。');
        if (!isRegisteredRunner(config.runner)) throw new Error('当前项目尚未绑定执行机器，请先在“模型与机器”中配置。');
        const runner = config.runner;
        setMachineId(runner.machine_id); setSourceBranch(branch);
        const selectedMachine = options.machines.find(item => item.machine_id === runner.machine_id);
        if (!selectedMachine || !selectedMachine.enabled) throw new Error('项目绑定的执行机器当前不可用。');
        if (!active) return;
        setPlanRef(selected as TestingPlanRef); setPreview(plan.plan); setPhase('generating');
        setGenerating('build'); setMessage('模型正在生成待测对象构建方案…');
        const buildPlan = await request<{ recommended?: { command: string; build?: { cwd?: string } }; message?: string }>(`/v1/projects/${encodeURIComponent(projectId)}/build-options`, 'POST', { machine_id: runner.machine_id, instructions: '' }, controller.signal);
        if (!buildPlan.recommended?.command) throw new Error(buildPlan.message ?? '模型未生成可执行构建方案。');
        setBuild({ command: buildPlan.recommended.command, cwd: buildPlan.recommended.build?.cwd || plan.plan.build.cwd, artifact: plan.plan.build.artifact });
        setMessage('正在让模型补齐测试方案和代码草稿…');
        await generatePlanAndCode(selected as TestingPlanRef, controller.signal);
      } catch (failure) {
        if (!active || controller.signal.aborted) return;
        setError(failure instanceof GenerationFailure ? failure.message : (failure as Error).message);
        setGenerating(null); setPhase('error');
      }
    }
    void prepare();
    return () => { active = false; controller.abort(); if (preparationAbort.current === controller) preparationAbort.current = null; };
  }, [asset, assetIds.join(','), functionName, project, projectId, attempt]);

  async function regenerate(kind: 'build' | 'plan') {
    if (!planRef) return;
    setGenerating(kind); setError('');
    try {
      if (kind === 'build') {
        // Build planning remains tied to the inspected project and machine; the prompt is retained with this draft.
        const result = await request<{ recommended?: { command: string; build?: { cwd?: string } }; message?: string }>(`/v1/projects/${encodeURIComponent(projectId)}/build-options`, 'POST', { machine_id: machine?.machine_id ?? '', instructions: buildPrompt.trim() });
        if (!result.recommended?.command) throw new Error(result.message ?? '模型无法生成可执行构建建议。');
        setBuild(current => ({ ...current, command: result.recommended!.command, cwd: result.recommended!.build?.cwd ?? current.cwd }));
      } else {
        const controller = new AbortController();
        preparationAbort.current?.abort(); preparationAbort.current = controller;
        await generatePlanAndCode(planRef, controller.signal);
      }
    } catch (failure) { setError((failure as Error).message); setPhase('review'); }
    finally { setGenerating(null); }
  }

  async function cancelGeneration() {
    const record = generation;
    if (!record || !planRef || !generationIsActive(record.status)) return;
    const base = `/v1/projects/${encodeURIComponent(projectId)}/validation-assets/${encodeURIComponent(planRef.package_id)}/${encodeURIComponent(planRef.package_version)}/${encodeURIComponent(planRef.target_id)}`;
    try {
      const cancelled = await request<ValidationGenerationRecord>(`${base}/generations/${encodeURIComponent(record.generation_id)}/cancel`, 'POST', {});
      setGeneration(cancelled); setGenerating(null); setError('已请求停止模型生成。'); setPhase('error');
    } catch (failure) { setError((failure as Error).message); }
  }

  async function submit() {
    if (!preview || !planRef || !project || !asset) return;
    setPhase('submitting'); setError(''); setMessage('正在固定草稿并提交测试任务…');
    try {
      if (pending.loading || pending.id) throw new Error('已有测试创建请求正在核对，请稍后再试。');
      const base = `/v1/projects/${encodeURIComponent(projectId)}/validation-assets/${encodeURIComponent(planRef.package_id)}/${encodeURIComponent(planRef.package_version)}/${encodeURIComponent(planRef.target_id)}`;
      const draft = await request<ValidationAssetDraft>(base);
      let current = draft;
      if (proposal?.generation_id) current = await request<ValidationAssetDraft>(`${base}/generations/${encodeURIComponent(proposal.generation_id)}/adopt`, 'POST', { expected_digest: proposal.expected_digest });
      if (generated) current = await request<ValidationAssetDraft>(base, 'PUT', { ...current, ...generated, source: 'edited', expected_digest: current.evaluator_digest });
      const refreshed = await api.testing.preview(planRef);
      setPreview(refreshed.plan);
      if (mappingId && inventoryId) {
        const batch = await request<{ report: { batch_id: string; tasks: Array<{ task_id: string }> } }>('/v1/precision-agent/batches', 'POST', { project_id: projectId, mapping_id: mappingId, inventory_id: inventoryId, machine_id: machineId, plan: planRef, asset_ids: assetIds, mode: 'correctness' });
        const taskId = batch.report.tasks[0]?.task_id;
        if (!taskId) throw new Error('The batch comparison did not return a testing task ID.');
        created(taskId, batch.report.batch_id); return;
      }
      const identity = await api.getControlIdentity();
      const requestId = await pending.begin(identity);
      const configValue = await api.projectAction(projectId, 'config') as { config: OptimizationConfig };
      const branch = sourceBranch || project.source_branch || '';
      const result = await api.testing.start({ name: `${functionName} precision comparison`, analysis_project_id: projectId, machine_id: isRegisteredRunner(configValue.config.runner) ? configValue.config.runner.machine_id : '',
        plan: planRef, expected_evaluator_digest: refreshed.plan.evaluator.digest, expected_package_digest: refreshed.plan.package_digest, mode: 'correctness',
        candidate: { kind: 'source', project_id: projectId, branch, build: { command: build.command.trim(), cwd: build.cwd.trim() || '.' }, ...(build.artifact.trim() ? { artifact: build.artifact.trim() } : {}) },
        baseline: { kind: 'binary', asset_id: assetId } }, requestId, identity);
      await pending.complete(requestId, identity, result.task.task_id); created(result.task.task_id);
    } catch (failure) { setError((failure as Error).message); setPhase('review'); }
  }

  if (phase === 'error') return <section className="precision-auto-start"><div className="precision-auto-icon"><Icon name="report" size={26} /></div><h1>精度对比准备失败</h1><Feedback text={error} bad />{generation && <div className="precision-generation-status"><strong>模型生成记录</strong><span>{generation.phase} · {generation.status}</span><small>{generation.generation_id}</small>{generation.blockers?.map(blocker => <p key={blocker}>{blocker}</p>)}</div>}<div className="form-actions"><button type="button" onClick={close}>返回精度对比</button><button type="button" className="primary" onClick={() => { started.current = false; setError(''); setGeneration(null); setProposal(null); setGenerated(null); setAttempt(value => value + 1); setPhase('loading'); }}>重新准备</button></div></section>;
  if (phase === 'loading' || phase === 'generating') return <section className="precision-auto-start" aria-live="polite"><div className="precision-auto-icon"><Icon name="server" size={26} /></div><h1>正在准备精度对比</h1><p>{message}</p><p className="hint">当前项目模型：{modelId || '读取中'}{generating ? ` · ${generating === 'build' ? '生成构建方案' : generating === 'plan' ? '生成测试方案' : '补齐测试程序'}` : ''}</p>{generation && <div className="precision-generation-status"><strong>模型生成状态：{generation.status}</strong><span>{generation.phase} · {generation.message}</span><small>记录 ID：{generation.generation_id}</small></div>}{generation && generationIsActive(generation.status) && <button type="button" onClick={() => void cancelGeneration()}>停止模型生成</button>}</section>;

  return <section className="precision-preparation" aria-live="polite">
    <div className="page-heading"><div><h1>审阅精度对比准备</h1><p>模型已根据当前项目、函数、库包和执行机器生成草稿。确认后才会创建测试任务。</p></div><span className="setup-state review">待审阅</span></div>
    {error && <Feedback text={error} bad />}
    <div className="precision-prep-summary"><div><small>逻辑函数</small><strong>{functionName}</strong></div><div><small>待比较库包</small><strong>{asset?.name} · {asset?.version || '未指定版本'}</strong></div><div><small>模型</small><strong>{modelId}</strong></div><div><small>测试方案</small><strong>{planIdentity || '生成中'}</strong></div></div>
    <div className="precision-prep-grid">
      <article className="precision-prep-card"><div className="card-heading"><div><span className="step-index">1</span><h2>构建设置</h2></div><span className="setup-state ready">可编辑</span></div><p className="hint">待测对象使用当前项目源码构建；比较对象使用已固定库包，不重复编译二进制包。</p><label className="field"><span>构建命令</span><textarea rows={4} value={build.command} onChange={event => setBuild(current => ({ ...current, command: event.target.value }))} /></label><div className="field-grid"><label className="field"><span>工作目录</span><input value={build.cwd} onChange={event => setBuild(current => ({ ...current, cwd: event.target.value }))} /></label><label className="field"><span>产物路径</span><input value={build.artifact} onChange={event => setBuild(current => ({ ...current, artifact: event.target.value }))} /></label></div><label className="field"><span>让模型修改构建方案（可选）</span><textarea rows={2} placeholder="例如：使用 Release 构建并启用 ARMv8 优化" value={buildPrompt} onChange={event => setBuildPrompt(event.target.value)} /></label><button type="button" disabled={!!generating} onClick={() => void regenerate('build')}>{generating === 'build' ? '模型修改中…' : '让模型修改构建方案'}<Icon name="arrow" size={14} /></button></article>
      <article className="precision-prep-card"><div className="card-heading"><div><span className="step-index">2</span><h2>测试方案</h2></div><span className={`setup-state ${proposal && generated ? 'ready' : 'pending'}`}>{proposal && generated ? '已生成' : '准备中'}</span></div><p className="hint">模型生成正确性测试程序、独立参考、输入边界和容差规则，内容先作为本次草稿审阅。</p>{proposal && <div className="generated-summary"><strong>{proposal.summary}</strong><p>{proposal.rationale}</p><p><b>覆盖输入：</b>{proposal.cases.length} 个逻辑用例 · <b>容差：</b>{proposal.tolerance_rule}</p></div>}{generated && <details open><summary>查看并修改测试程序</summary><label className="field"><span>正确性测试代码</span><textarea rows={10} value={generated.correctness_script} onChange={event => setGenerated(current => current ? { ...current, correctness_script: event.target.value, source: 'edited' } : current)} /></label></details>}<label className="field"><span>让模型修改测试方案（可选）</span><textarea rows={3} placeholder="例如：增加非连续步长、负数和极小值边界" value={planPrompt} onChange={event => setPlanPrompt(event.target.value)} /></label><div className="form-actions"><button type="button" disabled={!!generating} onClick={() => void regenerate('plan')}>{generating === 'plan' || generating === 'code' ? '模型生成中…' : '让模型重新生成测试方案'}</button></div></article>
    </div>
    <div className="precision-prep-footer"><div><strong>确认后将进入统一测试流程</strong><p className="hint">测试方案、构建命令、库包身份和模型配置会随任务固定。结果完成后由同一模型生成分析报告。</p></div><div className="form-actions"><button type="button" onClick={close} disabled={phase === 'submitting'}>返回修改选择</button><button type="button" className="primary" onClick={() => void submit()} disabled={phase === 'submitting' || !build.command.trim() || !proposal || !generated}>{phase === 'submitting' ? '正在提交…' : '确认并开始精度对比'}<Icon name="arrow" size={15} /></button></div></div>
  </section>;
}
