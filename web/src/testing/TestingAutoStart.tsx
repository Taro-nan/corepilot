import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { OptimizationConfig } from '../../../src/config/optimization-config';
import { isRegisteredRunner } from '../../../src/config/runner-config';
import type { ProjectRecord } from '../../../src/contracts/project';
import type { ProjectValidationPlans } from '../../../src/contracts/project-setup';
import type { BuildPlanningActivity, ProjectBuildOptions } from '../../../src/contracts/build-planning';
import type { TestingPlanPreview, TestingPlanRef } from '../../../src/contracts/testing';
import type { ControlIdentity } from '../../../src/contracts/control-identity';
import type { PrecisionBuildPreparation } from '../../../src/contracts/precision-agent';
import type { ValidationAssetDraft, CorrectnessPlanProposal, ValidationAssetEdit, ValidationGenerationRecord } from '../../../src/contracts/validation-assets';
import { api, request } from '../api';
import { Feedback, Icon } from '../components';
import { useTestingRequest } from './useTestingRequest';
import type { TestingOptions } from './useTestingOptions';
import { PrecisionStepper } from '../precision/PrecisionStepper';
import { reportedModelTokens } from '../../../src/contracts/model-usage';

type Phase = 'loading' | 'review' | 'generating' | 'submitting' | 'error';
type BuildDraft = { command: string; cwd: string; artifact: string; timeout_ms: number };
export type VerifiedPrecisionBuild = { build: BuildDraft; commit: string; taskId: string; sha256: string; machineId: string; branch: string; toolchainFingerprint: string };
function toolchainFingerprint(recommended: NonNullable<ProjectBuildOptions['recommended']>): string {
  const toolchain = recommended.toolchain;
  return JSON.stringify({ machine_id: recommended.machine_id, revision: recommended.machine_revision, runner_id: toolchain.runner_id,
    architecture: toolchain.architecture, platform: toolchain.platform, cpu_count: toolchain.cpu_count,
    parallelism: toolchain.available_parallelism, memory: toolchain.memory_total_bytes,
    tools: Object.entries(toolchain.tools).sort(([a], [b]) => a.localeCompare(b)) });
}
type GenerationPurpose = 'TEST_CODE' | 'CORRECTNESS_PLAN';

const codeGenerationInstructions = '本次 scope 仅为 correctness。已有的性能占位 workload 是历史草稿遗留内容，不属于本次任务判定依据。不要因此返回 needs_input，也不要生成、修改或执行性能测试。请按 correctness_plan_to_implement 完整实现输入用例、独立参考和误差判据，只提交正确性测试及所需辅助文件。';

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

export function TestingAutoStart({ projectId, functionName, assetId, assetIds = [assetId], baselineAssetIds = [], candidateKind = 'source', candidateAssetId = '', inventoryId = '', mappingId = '', projects, options, created, close, sharedBuild, onBuildVerified }: {
  projectId: string; functionName: string; assetId: string; assetIds?: string[]; baselineAssetIds?: string[]; candidateKind?: 'source' | 'asset'; candidateAssetId?: string; inventoryId?: string; mappingId?: string; modelProjectId?: string; projects: ProjectRecord[]; options: TestingOptions;
  created: (taskId: string, batchId?: string) => void; close: () => void;
  sharedBuild?: VerifiedPrecisionBuild | null; onBuildVerified?: (build: VerifiedPrecisionBuild) => void;
}) {
  const pending = useTestingRequest();
  const started = useRef(false);
  const retryFailedPreparation = useRef(false);
  const [phase, setPhase] = useState<Phase>('loading');
  const [message, setMessage] = useState('正在读取项目、执行机器和测试资产…');
  const [error, setError] = useState('');
  const [modelId, setModelId] = useState('');
  const [machineId, setMachineId] = useState('');
  const [sourceBranch, setSourceBranch] = useState('');
  const [planRef, setPlanRef] = useState<TestingPlanRef | null>(null);
  const [preview, setPreview] = useState<TestingPlanPreview | null>(null);
  const [build, setBuild] = useState<BuildDraft>({ command: '', cwd: '.', artifact: '', timeout_ms: 600000 });
  const [verifiedBuild, setVerifiedBuild] = useState<VerifiedPrecisionBuild | null>(null);
  const [buildPrompt, setBuildPrompt] = useState('');
  const [planPrompt, setPlanPrompt] = useState('');
  const [proposal, setProposal] = useState<CorrectnessPlanProposal | null>(null);
  const [generated, setGenerated] = useState<ValidationAssetEdit | null>(null);
  const [generating, setGenerating] = useState<'build' | 'preflight' | 'plan' | 'code' | null>(null);
  const [generation, setGeneration] = useState<ValidationGenerationRecord | null>(null);
  const [buildActivity, setBuildActivity] = useState<BuildPlanningActivity | null>(null);
  const [activityEvents, setActivityEvents] = useState<Array<{ id: number; at: number; message: string }>>([]);
  const lastActivity = useRef('');
  const [attempt, setAttempt] = useState(0);
  const [preparationStartedAt, setPreparationStartedAt] = useState<number | null>(null);
  const [preparationElapsed, setPreparationElapsed] = useState(0);
  const preparationAbort = useRef<AbortController | null>(null);

  const project = projects.find(item => item.project_id === projectId);
  const selectedAssets = options.assets.filter(item => assetIds.includes(item.asset_id));
  const baselineAssetId = baselineAssetIds[0] ?? assetId ?? selectedAssets.find(item => item.asset_id !== candidateAssetId)?.asset_id ?? '';
  const asset = options.assets.find(item => item.asset_id === baselineAssetId) ?? selectedAssets[0];
  const sourceCandidate = candidateKind !== 'asset' && !candidateAssetId;
  const machine = options.machines.find(item => item.machine_id === machineId);
  const planIdentity = useMemo(() => planRef ? `${planRef.package_id}/${planRef.package_version}/${planRef.target_id}` : '', [planRef]);
  const currentModelUsage = generating === 'build' ? buildActivity?.model_usage
    : generating === 'plan' || generating === 'code' ? generation?.model : undefined;
  const preparationStage = generating === 'build' ? '正在向模型请求构建方案'
    : generating === 'preflight' ? '正在 Runner 构建并检查源码产物'
    : generating === 'plan' ? '正在让模型起草正确性测试方案'
    : generating === 'code' ? '正在让模型生成测试代码'
    : phase === 'loading' ? '正在读取项目、测试方案和执行机器' : '准备完成，等待审阅';

  useEffect(() => {
    const message = generation && (generating === 'plan' || generating === 'code')
      ? `${generation.phase} · ${generation.message}`
      : buildActivity && (generating === 'build' || generating === 'preflight')
        ? `${buildActivity.phase} · ${buildActivity.message}` : preparationStage;
    if (!message || lastActivity.current === message) return;
    lastActivity.current = message;
    setActivityEvents(events => [...events.slice(-39), { id: (events.at(-1)?.id ?? 0) + 1, at: Date.now(), message }]);
  }, [buildActivity?.phase, buildActivity?.message, generation?.generation_id, generation?.phase, generation?.message, generating, preparationStage]);

  useEffect(() => {
    if (!preparationStartedAt || phase === 'review' || phase === 'error') return;
    const update = () => setPreparationElapsed(Math.floor((Date.now() - preparationStartedAt) / 1000));
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [preparationStartedAt, phase]);

  async function runGeneration(ref: TestingPlanRef, purpose: GenerationPurpose, scope: 'correctness' | 'performance' | 'both', instructions: string, signal: AbortSignal, reuse: boolean, expectedSourceCommit?: string, correctnessPlanGenerationId?: string, reviseOracle = false): Promise<ValidationGenerationRecord> {
    const base = `/v1/projects/${encodeURIComponent(projectId)}/validation-assets/${encodeURIComponent(ref.package_id)}/${encodeURIComponent(ref.package_version)}/${encodeURIComponent(ref.target_id)}`;
    if (!!inventoryId !== !!mappingId) throw new Error('精度接口清单或映射不完整，请返回重新选择。');
    const precisionSelection = inventoryId && mappingId ? { inventory_id: inventoryId, mapping_id: mappingId, asset_ids: assetIds,
      baseline_asset_ids: baselineAssetIds.length ? baselineAssetIds : [baselineAssetId], ...(candidateKind === 'asset' ? { candidate_asset_id: candidateAssetId } : {}) } : undefined;
    let record = await request<ValidationGenerationRecord>(`${base}/generate`, 'POST', {
      purpose, scope, instructions: instructions || undefined, background: true, reuse,
      ...(expectedSourceCommit ? { expected_source_commit: expectedSourceCommit } : {}),
      ...(correctnessPlanGenerationId ? { correctness_plan_generation_id: correctnessPlanGenerationId } : {}),
      ...(reviseOracle ? { revise_oracle: true } : {}),
      ...(precisionSelection ? { precision_selection: precisionSelection } : {}),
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
    if (record.reused) setMessage('已复用条件相同的历史草稿，本阶段没有新增模型调用。');
    return record;
  }

  async function generatePlanAndCode(ref: TestingPlanRef, signal: AbortSignal, selectedBuild: BuildDraft, reuse = true, evidence?: { commit: string; taskId: string; sha256: string }) {
    setGenerating('plan'); setMessage('模型正在起草正确性测试方案…');
    const correctnessInstructions = [
      planPrompt.trim(),
      '本次任务范围仅为正确性测试，不生成也不要求性能 workload。已有的 review-required 占位 workload 不属于本次任务判定依据。',
      sourceCandidate ? `本次待测对象使用的构建方案：${JSON.stringify({ ...selectedBuild, command: selectedBuild.command.slice(0, 3000), command_truncated: selectedBuild.command.length > 3000 })}。旧测试草稿中的构建字段不代表本次实际构建。` : '',
      evidence ? `Runner 构建预检事实：${JSON.stringify(evidence)}。这是构建及产物摘要，不代表正确性通过。` : '',
    ].filter(Boolean).join('\n\n');
    const planRecord = await runGeneration(ref, 'CORRECTNESS_PLAN', 'correctness', correctnessInstructions, signal, reuse, evidence?.commit, undefined, !reuse && !!planPrompt.trim());
    if (!planRecord.proposal) throw new GenerationFailure({ ...planRecord, status: 'FAILED', message: '模型没有返回可审阅的正确性测试方案。' });
    if (evidence && planRecord.proposal.source_commit !== evidence.commit) throw new Error('构建预检后源码分支已变化，请重新准备。');
    setProposal(planRecord.proposal);
    setGenerating('code'); setMessage('模型正在补齐测试代码并返回草稿…');
    const codeRecord = await runGeneration(ref, 'TEST_CODE', 'correctness', codeGenerationInstructions, signal, reuse, evidence?.commit, planRecord.generation_id);
    if (!codeRecord.result) throw new GenerationFailure({ ...codeRecord, status: 'FAILED', message: '模型没有返回可审阅的测试代码草稿。' });
    setGenerated(codeRecord.result); setGenerating(null); setPhase('review'); setMessage('模型草稿已生成，请查看并确认后提交。');
  }

  async function runBackgroundBuild(ref: TestingPlanRef, machineId: string, branch: string, signal: AbortSignal, forceNew = false, instructions = '') {
    const key = `corepilot-build-preparation:${projectId}:${functionName}:${machineId}:${JSON.stringify(ref)}`;
    const legacyKey = `corepilot-build-preflight:${projectId}:${functionName}:${machineId}`;
    if (localStorage.getItem(legacyKey)) throw new Error('检测到旧版构建预检请求，请先使用原请求标识核对其状态；后台不会重复提交。');
    if (!navigator.locks) throw new Error('浏览器无法安全协调构建准备，请使用支持跨页面锁的浏览器。');
    const identity = await api.getControlIdentity();
    const base = '/v1/precision-agent/build-preparations';
    type Pending = { requestId: string; identity: ControlIdentity; instructions: string };
    const post = (pending: Pending) => request<{ preparation: PrecisionBuildPreparation }>(base, 'POST', {
      project_id: projectId, machine_id: machineId, branch, function_name: functionName, plan: ref, instructions: pending.instructions,
    }, signal, { 'idempotency-key': pending.requestId });
    let record = await navigator.locks.request(key, { signal }, async () => {
      const saved = localStorage.getItem(key);
      let pending: Pending = saved ? JSON.parse(saved) as Pending : { requestId: crypto.randomUUID(), identity, instructions };
      if (pending.identity.database_id !== identity.database_id || pending.identity.data_root_id !== identity.data_root_id) throw new Error('无法核对原控制端身份，请恢复原控制端。');
      if (!saved) localStorage.setItem(key, JSON.stringify(pending));
      let current = (await post(pending)).preparation;
      if (forceNew && saved) {
        if (!['SUCCEEDED', 'FAILED'].includes(current.phase)) throw new Error(`原构建准备 ${current.preparation_id} 尚未确认结束。`);
        pending = { requestId: crypto.randomUUID(), identity, instructions };
        localStorage.setItem(key, JSON.stringify(pending));
        current = (await post(pending)).preparation;
      }
      return current;
    });
    while (true) {
      setGenerating(record.phase === 'NEED_MODEL' || record.phase === 'MODEL_IN_FLIGHT' ? 'build' : 'preflight');
      setMessage(record.message);
      setBuildActivity({ activity_id: record.preparation_id, project_id: projectId, status: record.phase === 'SUCCEEDED' ? 'SUCCEEDED' : ['FAILED', 'UNKNOWN'].includes(record.phase) ? 'FAILED' : 'RUNNING',
        phase: record.phase, message: record.message, model: '', created_at: record.created_at, updated_at: record.updated_at, ended_at: null,
        events: record.attempts.map(item => ({ at: record.updated_at, phase: item.status, message: item.task_id || item.request_id })) });
      if (record.phase === 'SUCCEEDED') {
        const item = record.attempts.at(-1);
        if (!item?.task_id || !record.artifact_sha256) throw new Error('构建准备缺少原任务或产物摘要，请核对记录。');
        const verified: VerifiedPrecisionBuild = { build: item.build, commit: record.source_commit, taskId: item.task_id, sha256: record.artifact_sha256,
          machineId, branch, toolchainFingerprint: item.toolchain_fingerprint ?? '' };
        setBuild(verified.build); setVerifiedBuild(verified);
        if (verified.toolchainFingerprint) onBuildVerified?.(verified);
        return verified;
      }
      if (record.phase === 'FAILED' || record.phase === 'UNKNOWN') throw new Error(`${record.message} (${record.preparation_id})`);
      await waitForGenerationPoll(signal);
      record = (await request<{ preparation: PrecisionBuildPreparation }>(`${base}/${record.preparation_id}`, 'GET', undefined, signal)).preparation;
    }
  }

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    let active = true;
    const controller = new AbortController();
    preparationAbort.current = controller;
    setPreparationStartedAt(Date.now());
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
        const branch = project.source_branch ?? repository.current_branch ?? repository.branches[0]?.name ?? '';
        if (candidateKind === 'source' && !branch) throw new Error('当前项目没有可用 Git 分支。');
        if (!isRegisteredRunner(config.runner)) throw new Error('当前项目尚未绑定执行机器，请先在“模型与机器”中配置。');
        const runner = config.runner;
        setMachineId(runner.machine_id); setSourceBranch(branch);
        const selectedMachine = options.machines.find(item => item.machine_id === runner.machine_id);
        if (!selectedMachine || !selectedMachine.enabled) throw new Error('项目绑定的执行机器当前不可用。');
        if (!active) return;
        setPlanRef(selected as TestingPlanRef); setPreview(plan.plan); setPhase('generating');
        let selectedBuild: BuildDraft;
        let buildEvidence: { commit: string; taskId: string; sha256: string } | undefined;
        if (candidateKind === 'source') {
          let reusable: VerifiedPrecisionBuild | null = null;
          if (sharedBuild && sharedBuild.machineId === runner.machine_id && sharedBuild.branch === branch) {
            const currentCommit = repository.branches.find(item => item.name === branch)?.commit ??
              (repository.current_branch === branch ? repository.head_commit : null);
            if (currentCommit === sharedBuild.commit) {
              const current = await request<ProjectBuildOptions>(`/v1/projects/${encodeURIComponent(projectId)}/build-options?machine_id=${encodeURIComponent(runner.machine_id)}`, 'GET', undefined, controller.signal);
              if (current.recommended && toolchainFingerprint(current.recommended) === sharedBuild.toolchainFingerprint) reusable = sharedBuild;
            }
          }
          if (reusable) {
            setMessage('已复用相同源码和工具链下验证过的构建产物。');
            setVerifiedBuild(reusable); selectedBuild = reusable.build; buildEvidence = reusable; setBuild(selectedBuild);
          } else {
          setGenerating('build'); setMessage('模型正在生成待测对象构建方案…');
          const verified = await runBackgroundBuild(selected as TestingPlanRef, runner.machine_id, branch, controller.signal, retryFailedPreparation.current);
          retryFailedPreparation.current = false;
          buildEvidence = verified;
          selectedBuild = verified.build; setBuild(selectedBuild);
          }
        } else {
          selectedBuild = { command: '已选择固定库包，无需源码构建', cwd: '.', artifact: '', timeout_ms: 600000 };
          setBuild(selectedBuild);
          setMessage('待测对象为已固定库包，正在准备测试方案和代码草稿…');
        }
        setMessage('正在让模型补齐测试方案和代码草稿…');
        await generatePlanAndCode(selected as TestingPlanRef, controller.signal, selectedBuild, true, buildEvidence);
      } catch (failure) {
        if (!active || controller.signal.aborted) return;
        setError(failure instanceof GenerationFailure ? failure.message : (failure as Error).message);
        setGenerating(null); setPhase('error');
      }
    }
    void prepare();
    return () => { active = false; controller.abort(); started.current = false; if (preparationAbort.current === controller) preparationAbort.current = null; };
  }, [baselineAssetId, assetIds.join(','), candidateAssetId, candidateKind, functionName, projectId, attempt]);

  async function regenerate(kind: 'build' | 'plan') {
    if (!planRef) return;
    setGenerating(kind); setError(''); setGenerated(null);
    try {
      if (kind === 'build') {
        setVerifiedBuild(null);
        const controller = new AbortController();
        preparationAbort.current?.abort(); preparationAbort.current = controller;
        const verified = await runBackgroundBuild(planRef, machineId, sourceBranch, controller.signal, true, buildPrompt.trim());
        setBuild(verified.build);
        await generatePlanAndCode(planRef, controller.signal, verified.build, false, verified);
      } else {
        const controller = new AbortController();
        preparationAbort.current?.abort(); preparationAbort.current = controller;
        if (sourceCandidate && (!verifiedBuild || JSON.stringify(verifiedBuild.build) !== JSON.stringify(build))) throw new Error('构建设置尚未通过预检，请重新准备。');
        await generatePlanAndCode(planRef, controller.signal, build, false, verifiedBuild ?? undefined);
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
    if (generating || !preview || !planRef || !project || !asset) return;
    if (sourceCandidate && (!verifiedBuild || JSON.stringify(verifiedBuild.build) !== JSON.stringify(build))) { setError('构建设置尚未通过预检，请重新准备后提交。'); return; }
    setPhase('submitting'); setError(''); setMessage('正在固定草稿并提交测试任务…');
    try {
      if (pending.loading || pending.id) throw new Error('已有测试创建请求正在核对，请稍后再试。');
      const base = `/v1/projects/${encodeURIComponent(projectId)}/validation-assets/${encodeURIComponent(planRef.package_id)}/${encodeURIComponent(planRef.package_version)}/${encodeURIComponent(planRef.target_id)}`;
      const draft = await request<ValidationAssetDraft>(base);
      let current = draft;
      if (proposal?.generation_id) current = await request<ValidationAssetDraft>(`${base}/generations/${encodeURIComponent(proposal.generation_id)}/adopt`, 'POST', { expected_digest: proposal.expected_digest });
      if (generated) current = await request<ValidationAssetDraft>(base, 'PUT', { ...current, ...generated, cases: current.cases, oracle_description: current.oracle_description, tolerance_rule: current.tolerance_rule, tolerance_absolute: current.tolerance_absolute, tolerance_relative: current.tolerance_relative, expected_digest: current.evaluator_digest });
      const refreshed = await api.testing.preview(planRef);
      setPreview(refreshed.plan);
      if (mappingId && inventoryId) {
        const batch = await request<{ report: { batch_id: string; tasks: Array<{ task_id: string }> } }>('/v1/precision-agent/batches', 'POST', {
          project_id: projectId,
          mapping_id: mappingId,
          inventory_id: inventoryId,
          machine_id: machineId,
          plan: planRef,
          asset_ids: assetIds,
          ...(candidateKind === 'asset' && candidateAssetId ? { candidate_asset_id: candidateAssetId } : {}),
          ...(baselineAssetIds.length ? { baseline_asset_ids: baselineAssetIds } : {}),
          ...(sourceCandidate ? { build: { command: build.command.trim(), cwd: build.cwd.trim() || '.', timeout_ms: build.timeout_ms, commit: verifiedBuild!.commit, preflight_task_id: verifiedBuild!.taskId, ...(build.artifact.trim() ? { artifact: build.artifact.trim() } : {}) } } : {}),
          mode: 'correctness',
        });
        const taskId = batch.report.tasks[0]?.task_id;
        if (!taskId) throw new Error('The batch comparison did not return a testing task ID.');
        created(taskId, batch.report.batch_id); return;
      }
      const identity = await api.getControlIdentity();
      const requestId = await pending.begin(identity);
      const configValue = await api.projectAction(projectId, 'config') as { config: OptimizationConfig };
      const branch = sourceBranch || project.source_branch || '';
      const candidate = candidateKind === 'asset'
        ? { kind: 'binary' as const, asset_id: candidateAssetId }
        : { kind: 'source' as const, project_id: projectId, branch, ...(verifiedBuild ? { commit: verifiedBuild.commit, reuse_build_task_id: verifiedBuild.taskId } : {}), build: { command: build.command.trim(), cwd: build.cwd.trim() || '.', timeout_ms: build.timeout_ms }, ...(build.artifact.trim() ? { artifact: build.artifact.trim() } : {}) };
      const result = await api.testing.start({ name: `${functionName} precision comparison`, analysis_project_id: projectId, machine_id: isRegisteredRunner(configValue.config.runner) ? configValue.config.runner.machine_id : '',
        plan: planRef, expected_evaluator_digest: refreshed.plan.evaluator.digest, expected_package_digest: refreshed.plan.package_digest, mode: 'correctness',
        candidate, baseline: { kind: 'binary', asset_id: baselineAssetId } }, requestId, identity);
      await pending.complete(requestId, identity, result.task.task_id); created(result.task.task_id);
    } catch (failure) { setError((failure as Error).message); setPhase('review'); }
  }

  if (phase === 'error') return <section className="precision-shell"><PrecisionStepper current={4} /><div className="precision-auto-start"><div className="precision-auto-icon"><Icon name="report" size={26} /></div><h1>精度对比准备失败</h1><Feedback text={error} bad />{buildActivity && <div className="precision-generation-status"><strong>Agent 构建方案记录：{buildActivity.status}</strong><span>当前阶段：{buildActivity.phase} · {buildActivity.message}</span>{buildActivity.events.map(event => <span key={`${event.at}-${event.phase}`}>[{event.phase}] {event.message}</span>)}</div>}{generation && <div className="precision-generation-status"><strong>模型生成记录</strong><span>{generation.phase} · {generation.status}</span><small>{generation.generation_id}</small>{generation.blockers?.map(blocker => <p key={blocker}>{blocker}</p>)}</div>}<div className="form-actions"><button type="button" onClick={close}>返回精度对比</button><button type="button" className="primary" onClick={() => { started.current = false; retryFailedPreparation.current = buildActivity?.phase === 'FAILED'; setError(''); setBuildActivity(null); setGeneration(null); setProposal(null); setGenerated(null); setAttempt(value => value + 1); setPhase('loading'); }}>重新准备</button></div></div></section>;
  if (phase === 'loading' || phase === 'generating') return <section className="precision-shell"><PrecisionStepper current={4} /><section className="precision-auto-start precision-agent-screen" aria-live="polite"><div className="page-heading"><div><div className="eyebrow">PRECISION COMPARISON / 04</div><h1>Agent 正在准备精度测试</h1><p>实时展示模型、Runner 和测试方案的处理过程。</p></div><span className="badge orange">准备中 · {preparationElapsed} 秒</span></div><div className="precision-agent-grid"><div className="precision-prototype-card"><h2>当前模型</h2><div className="metric">{modelId || '读取中'}</div><p>{preparationStage}</p>{currentModelUsage && <p>{generating !== 'build' && generation?.reused ? '历史用量（本次未新增调用）：' : '本阶段模型请求：'}{currentModelUsage.request_count ?? 0} 次 · Token：{(() => { const total = reportedModelTokens(currentModelUsage); return total ? `${total.tokens}${total.complete ? '' : ' （部分请求待返回）'}` : '等待服务商返回'; })()}</p>}<div className="footerhint">本页面展示执行状态，不展示模型内部隐藏思维过程。</div></div><div className="precision-prototype-card"><h2>Agent 执行阶段</h2><div className="timeline"><div className="event done"><b>读取项目与测试资产</b><small>已完成 · {functionName}</small></div><div className={`event ${generating === 'build' ? '' : 'done'}`}><b>探测 Runner 与编译工具链</b><small>{machineId || '正在读取执行机器'}</small></div><div className={`event ${generating === 'plan' ? '' : generating === 'code' ? 'done' : ''}`}><b>调用模型生成正确性方案</b><small>{generating === 'plan' ? '正在处理输入边界和误差容限' : generating === 'code' ? '方案已生成' : '等待处理'}</small></div><div className="event"><b>生成可审阅测试程序</b><small>{generating === 'code' ? '正在生成' : '等待上一步完成'}</small></div></div></div><div className="precision-prototype-card"><h2>实时事件</h2><div className="log">{activityEvents.map(event => <React.Fragment key={event.id}>[{new Date(event.at).toLocaleTimeString('zh-CN', { hour12: false })}] {event.message}{'\n'}</React.Fragment>)}<span>等待下一事件…</span></div></div></div><div className="actions"><button type="button" className="btn ghost" disabled={generating === 'build' || generating === 'preflight'} onClick={() => void cancelGeneration()}>停止模型生成</button></div></section></section>;

  return <section className="precision-shell" aria-live="polite"><PrecisionStepper current={4} /><section className="precision-preparation">
    <div className="page-heading"><div><h1>审阅精度对比准备</h1><p>模型已根据当前项目、函数、库包和执行机器生成草稿。确认后才会创建测试任务。</p></div><span className="setup-state review">待审阅</span></div>
    {error && <Feedback text={error} bad />}
    <div className="precision-prep-summary"><div><small>逻辑函数</small><strong>{functionName}</strong></div><div><small>待测对象</small><strong>{candidateKind === 'asset' ? (options.assets.find(item => item.asset_id === candidateAssetId)?.name ?? candidateAssetId) : `${project?.name ?? '源码'} · ${sourceBranch || '当前分支'}`}</strong></div><div><small>比较对象</small><strong>{asset?.name} · {asset?.version || '未指定版本'}</strong></div><div><small>模型</small><strong>{modelId}</strong></div><div><small>测试方案</small><strong>{planIdentity || '生成中'}</strong></div></div>
    <div className="precision-prep-grid precision-review-grid">
      <article className="precision-prep-card"><div className="card-heading"><div><span className="step-index">1</span><h2>输入覆盖</h2></div><span className="setup-state ready">已覆盖</span></div><p className="hint">模型将提出可复现的输入方案，实际执行情况以测试记录为准。</p><div className="review-check"><div><strong>正常输入</strong><small>固定 seed · 连续步长 · {proposal?.cases.length ?? '未记录'} 个逻辑用例</small></div><span className="badge green">{proposal ? '已覆盖' : '未记录'}</span></div><div className="review-check"><div><strong>边界和特殊值</strong><small>由模型方案列出，执行结果以原始日志为准</small></div><span className="badge orange">{proposal ? '待确认' : '未记录'}</span></div><details><summary>查看输入用例</summary><ul className="compact-list">{proposal?.cases.map(item => <li key={item.case_id}>{item.case_id}</li>) ?? <li>未记录</li>}</ul></details></article>
      <article className="precision-prep-card"><div className="card-heading"><div><span className="step-index">2</span><h2>独立参考</h2></div><span className="setup-state ready">已生成</span></div><p className="hint">参考值由独立计算规则生成，不从任何被测库复制。</p><div className="metric review-metric">{proposal ? '独立参考规则' : '未记录'}</div><p className="review-copy">{proposal?.oracle_description ?? '模型尚未返回独立参考说明。'}</p><div className="footerhint">参考值和实际值会在结果页分别展示，并保留原始输出证据。</div></article>
      <article className="precision-prep-card"><div className="card-heading"><div><span className="step-index">3</span><h2>容差</h2></div><span className="setup-state ready">可编辑</span></div><p className="hint">本次测试使用以下判定规则，提交前可以重新生成方案调整。</p><div className="tolerance-values"><div><small>绝对容差</small><strong>{proposal ? proposal.tolerance_absolute : '未记录'}</strong></div><div><small>相对容差</small><strong>{proposal ? proposal.tolerance_relative : '未记录'}</strong></div></div><p className="review-copy">{proposal?.tolerance_rule ?? '未记录容差规则。'}</p><span className="badge orange">提交前可复核</span></article>
    </div>
    <article className="precision-prep-card precision-generated-card"><div className="card-heading"><div><span className="step-index">4</span><h2>生成的测试程序</h2></div><span className={`setup-state ${generated ? 'ready' : 'pending'}`}>{generated ? '可审阅' : '准备中'}</span></div><p className="hint">请检查模型生成的程序是否加载所选库、使用相同输入，并记录输出和误差。</p>{generated && <details open><summary>查看并修改测试程序</summary><label className="field"><span>正确性测试代码</span><textarea rows={10} value={generated.correctness_script} onChange={event => setGenerated(current => current ? { ...current, correctness_script: event.target.value, source: 'edited' } : current)} /></label>{(generated.supporting_files ?? []).length > 0 && <p className="hint">辅助文件：{(generated.supporting_files ?? []).map(file => file.path).join('、')}</p>}</details>}{candidateKind === 'source' ? <details className="precision-build-details"><summary>查看或修改构建设置</summary><p className="hint">构建设置用于固定待测源码产物，比较库包不会被重新编译。</p><label className="field"><span>构建命令</span><textarea rows={3} value={build.command} onChange={event => setBuild(current => ({ ...current, command: event.target.value }))} /></label><div className="field-grid"><label className="field"><span>工作目录</span><input value={build.cwd} onChange={event => setBuild(current => ({ ...current, cwd: event.target.value }))} /></label><label className="field"><span>产物路径</span><input value={build.artifact} onChange={event => setBuild(current => ({ ...current, artifact: event.target.value }))} /></label><label className="field"><span>构建超时（秒）</span><input type="number" min="1" value={build.timeout_ms / 1000} onChange={event => setBuild(current => ({ ...current, timeout_ms: Math.max(1, Number(event.target.value)) * 1000 }))} /></label></div><label className="field"><span>让模型修改构建方案（可选）</span><textarea rows={2} placeholder="例如：使用 Release 构建并启用 ARMv8 优化" value={buildPrompt} onChange={event => setBuildPrompt(event.target.value)} /></label><button type="button" disabled={!!generating} onClick={() => void regenerate('build')}>{generating === 'build' ? '模型修改中…' : '让模型修改构建方案'}<Icon name="arrow" size={14} /></button></details> : <div className="generated-summary"><strong>待测对象已固定</strong><p>本次使用已上传并固定版本的库包，不执行源码构建。</p></div>}<label className="field"><span>让模型修改测试方案（可选）</span><textarea rows={3} placeholder="例如：增加非连续步长、负数和极小值边界" value={planPrompt} onChange={event => setPlanPrompt(event.target.value)} /></label><div className="form-actions"><button type="button" disabled={!!generating} onClick={() => void regenerate('plan')}>{generating === 'plan' || generating === 'code' ? '模型生成中…' : '让模型重新生成测试方案'}</button></div></article>
    <div className="precision-prep-footer"><div><strong>确认后将进入统一测试流程</strong><p className="hint">测试方案、构建命令、库包身份和模型配置会随任务固定。结果完成后由同一模型生成分析报告。</p></div><div className="form-actions"><button type="button" onClick={close} disabled={phase === 'submitting' || !!generating}>返回修改选择</button><button type="button" className="primary" onClick={() => void submit()} disabled={phase === 'submitting' || !!generating || !build.command.trim() || !proposal || !generated}>{phase === 'submitting' ? '正在提交…' : '确认并开始精度对比'}<Icon name="arrow" size={15} /></button></div></div>
  </section></section>;
}
