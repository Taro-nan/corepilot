import React, { useEffect, useMemo, useState } from 'react';
import { api, request } from './api';
import { Feedback } from './components';
import { TestingAssetUpload } from './testing/TestingAssetUpload';
import { PrecisionStepper } from './precision/PrecisionStepper';
import { PrecisionAssetsManager } from './precision/PrecisionAssetsManager';
import { AddProject } from './SourceProject';
import type { TestingAsset } from '../../src/contracts/testing';
import type { ProjectRecord } from '../../src/contracts/project';
import type { CreatePrecisionWorkInput, PrecisionInventory, PrecisionMapping } from '../../src/contracts/precision-agent';
import type { ExecutionMachineSummary } from '../../src/contracts/execution-machine';
import type { PrecisionWork } from '../../src/contracts/precision-agent';
import { CONTROL_GUARD_HEADER, isControlIdentity } from '../../src/contracts/control-identity';
import { controlRoute } from '../../src/client/control-identity-route';

type Api = { id: string; name: string; logicalApi?: string; mapping_id: string; members: PrecisionMapping['members']; state: PrecisionMapping['state'] };
type CandidateKind = 'source' | 'asset';
type InventoryWithExportScans = PrecisionInventory & { asset_export_scans?: Array<{ asset_id: string; entry_path: string | null; status: 'AVAILABLE' | 'UNAVAILABLE' | 'TRUNCATED'; reason?: string }> };

const unclassified = '__corepilot_unclassified__';
const categoryKey = (value?: string) => value?.trim() ? `category:${value.trim().toLowerCase()}` : unclassified;

export function PrecisionLocal({ projects, projectId, projectsChanged, projectSelected }: { projects: ProjectRecord[]; projectId?: string; projectsChanged: () => Promise<ProjectRecord[]>; projectSelected: (id: string) => void }) {
  const [project, setProject] = useState(projectId ?? projects[0]?.project_id ?? '');
  const [category, setCategory] = useState(() => categoryKey(projects.find(item => item.project_id === (projectId ?? projects[0]?.project_id))?.category));
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [assets, setAssets] = useState<TestingAsset[]>([]);
  const [selectedAssets, setSelectedAssets] = useState<string[]>([]);
  const [candidateKind, setCandidateKind] = useState<CandidateKind>('source');
  const [candidateAssetId, setCandidateAssetId] = useState('');
  const [apis, setApis] = useState<Api[]>([]);
  const [selectedApis, setSelectedApis] = useState<string[]>([]);
  const [candidateChoices, setCandidateChoices] = useState<Record<string, string>>({});
  const [expandedMappingId, setExpandedMappingId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [matchFilter, setMatchFilter] = useState('all');
  const [apiPage, setApiPage] = useState(1);
  const [inventory, setInventory] = useState<InventoryWithExportScans | null>(null);
  const [error, setError] = useState('');
  const [uploadRole, setUploadRole] = useState<'candidate' | 'baseline' | null>(null);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const submitting = React.useRef(false);
  const [showPackageDetails, setShowPackageDetails] = useState(false);
  const [machines, setMachines] = useState<ExecutionMachineSummary[]>([]);
  const [projectConfig, setProjectConfig] = useState<{ model?: { model_id?: string }; runner?: { machine_id?: string } } | null>(null);

  useEffect(() => {
    request<{ assets: TestingAsset[] }>('/v1/testing-assets').then(r => setAssets(r.assets)).catch(e => setError(e.message));
    let cancelled = false;
    setProjectConfig(null);
    if (project) request<{ config: typeof projectConfig }>(`/v1/projects/${encodeURIComponent(project)}/config`).then(r => { if (!cancelled) setProjectConfig(r.config); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [project]);
  useEffect(() => {
    let cancelled = false;
    const loadMachines = () => request<{ machines: ExecutionMachineSummary[] }>('/v1/machines')
      .then(result => { if (!cancelled) setMachines(result.machines); })
      .catch(() => { if (!cancelled) setMachines([]); });
    void loadMachines();
    const timer = setInterval(() => void loadMachines(), 10000);
    return () => { cancelled = true; clearInterval(timer); };
  }, []);
  useEffect(() => {
    if (!project || !selectedAssets.length) { setInventory(null); setApis([]); setLoading(false); return; }
    let cancelled = false;
    setLoading(true); setError('');
    request<{ inventory: InventoryWithExportScans; mappings?: PrecisionMapping[] }>(`/v1/precision-agent/projects/${encodeURIComponent(project)}/inventory`, 'POST', { asset_ids: selectedAssets })
      .then(async r => ({ ...r, mappings: r.mappings ?? (await request<{ mappings: PrecisionMapping[] }>(`/v1/precision-agent/projects/${encodeURIComponent(project)}/mappings`)).mappings }))
      .then(r => { if (cancelled) return; setInventory(r.inventory); const next = r.mappings.map(m => ({ id: m.mapping_id, name: m.label, logicalApi: m.logical_api, mapping_id: m.mapping_id, members: m.members, state: m.state })); setApis(next); setSelectedApis(current => current.filter(id => next.some(a => a.id === id))); })
      .catch(e => { if (!cancelled) setError(e.message); }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [project, selectedAssets.join(',')]);

  const selected = useMemo(() => apis.filter(a => selectedApis.includes(a.id)), [apis, selectedApis]);
  const entries = useMemo(() => new Map((inventory?.entries ?? []).map(e => [e.entry_id, e])), [inventory]);
  const categories = [...new Map([...projects.map(item => item.category), ...assets.map(item => item.category)]
    .filter((value): value is string => !!value?.trim()).map(value => [categoryKey(value), value.trim()])).entries()];
  const categoryName = categories.find(([key]) => key === category)?.[1] ?? '';
  const sourceProjects = projects.filter(item => !item.archived && categoryKey(item.category) === category);
  const readyAssets = assets.filter(a => a.state === 'READY' && !a.archived && categoryKey(a.category) === category);
  const baselineAssetIds = selectedAssets.filter(id => candidateKind !== 'asset' || id !== candidateAssetId);
  const participantCount = 1 + baselineAssetIds.length;
  const participants: Array<string | undefined> = [candidateKind === 'asset' ? candidateAssetId : undefined, ...baselineAssetIds];
  const membersFor = (api: Api, asset?: string) => api.members.filter(m => asset ? m.asset_id === asset : !m.asset_id);
  const namesFor = (api: Api, asset?: string) => [...new Set(membersFor(api, asset).map(m => m.function_name).filter(Boolean))];
  const choiceKey = (api: Api, asset?: string) => `${api.mapping_id}:${asset ?? 'project'}`;
  const foundCount = (api: Api) => participants.filter((asset, index) => !(index === 0 && candidateKind === 'asset' && !asset) && namesFor(api, asset).length > 0).length;
  const hasAmbiguousNames = (api: Api) => participants.some((asset, index) => !(index === 0 && candidateKind === 'asset' && !asset) && namesFor(api, asset).length > 1);
  const filtered = apis.filter(api => {
    const query = search.trim().toLowerCase();
    const matchesSearch = !query || api.name.toLowerCase().includes(query) || api.members.some(member => member.function_name.toLowerCase().includes(query));
    const count = foundCount(api);
    const matchesCount = matchFilter === 'all'
      ? true
      : matchFilter === 'complete'
        ? count === participantCount
        : count === Number(matchFilter);
    return matchesSearch && matchesCount;
  });
  const apiPageSize = 12;
  const apiPageCount = Math.max(1, Math.ceil(filtered.length / apiPageSize));
  const visibleApis = useMemo(() => filtered.slice((apiPage - 1) * apiPageSize, apiPage * apiPageSize), [filtered, apiPage]);
  const visibleApiIds = visibleApis.map(api => api.id);
  const allVisibleSelected = visibleApiIds.length > 0 && visibleApiIds.every(id => selectedApis.includes(id));
  const inventoryAssetIds = candidateKind === 'asset' && candidateAssetId ? [...new Set([candidateAssetId, ...baselineAssetIds])] : baselineAssetIds;
  const candidateMember = (api: Api) => membersFor(api, candidateKind === 'asset' ? candidateAssetId : undefined)[0];
  const displayName = (api: Api) => api.logicalApi ? candidateMember(api)?.function_name ?? api.name : api.name;
  const missingMappings = selected.filter(api => foundCount(api) !== participantCount);
  const ambiguousMappings = selected.filter(api => participants.some((asset, index) => !(index === 0 && candidateKind === 'asset' && !asset) && namesFor(api, asset).length > 1 && !namesFor(api, asset).includes(candidateChoices[choiceKey(api, asset)])));
  const mappingProblems = [...new Set([...missingMappings, ...ambiguousMappings])];
  const packageIssues = [
    !projects.some(item => item.project_id === project && !item.archived) && '请选择一个配置了模型和执行机器的项目',
    candidateKind === 'source' && !sourceProjects.some(item => item.project_id === project) && '请选择待测源码',
    candidateKind === 'asset' && !candidateAssetId && '请选择一个待测库包',
    !baselineAssetIds.length && '请至少选择一个比较库包',
    candidateKind === 'asset' && candidateAssetId && baselineAssetIds.includes(candidateAssetId) && '待测库包不能同时作为比较库包',
  ].filter(Boolean) as string[];
  const issues = [
    ...packageIssues,
    !selected.length && '请至少选择一个逻辑接口',
    missingMappings.length > 0 && '部分接口没有映射到待测对象或比较库包',
    ambiguousMappings.length > 0 && '部分对象存在多个候选函数，请先核对映射',
  ].filter(Boolean) as string[];
  const selectedProject = projects.find(item => item.project_id === project);
  const assetIdentifier = (asset: TestingAsset) => {
    const short = asset.asset_id.slice(0, 8);
    return assets.some(other => other.asset_id !== asset.asset_id && other.asset_id.startsWith(short)) ? asset.asset_id : short;
  };
  const assetName = (id: string) => {
    const asset = assets.find(item => item.asset_id === id);
    if (!asset) return id;
    return assets.some(other => other.asset_id !== id && other.name === asset.name) ? `${asset.name} · 编号 ${assetIdentifier(asset)}` : asset.name;
  };
  const candidateName = candidateKind === 'asset' ? assetName(candidateAssetId) : selectedProject?.name ?? project;
  const selectedMachine = machines.find(machine => machine.machine_id === projectConfig?.runner?.machine_id);
  const machineStatus = selectedMachine ? ({ ONLINE: '在线', OFFLINE: '离线', DISABLED: '已停用', UNKNOWN: '待核验', STALE: '待核验' } as const)[selectedMachine.status] : '待核验';
  const displayedAssets = readyAssets.filter(asset => baselineAssetIds.includes(asset.asset_id) || (candidateKind === 'asset' && candidateAssetId === asset.asset_id));
  const mappingSummary = (api: Api) => `已找到 ${foundCount(api)}/${participantCount}${hasAmbiguousNames(api) ? ' · 请选择候选函数' : ''}`;
  const mappingStatusClass = (api: Api) => foundCount(api) === participantCount && !hasAmbiguousNames(api)
    ? 'precision-match-complete'
    : foundCount(api) === 0
      ? 'precision-match-missing'
      : 'precision-match-partial';
  const mappingCell = (api: Api, asset?: string) => {
    const names = namesFor(api, asset);
    return names.length === 0 ? <span className="precision-unmapped">未找到</span>
      : names.length === 1 ? names[0] : <label>候选函数
        <select aria-label={`${displayName(api)} ${asset ? assetName(asset) : candidateName} 候选函数`} value={candidateChoices[choiceKey(api, asset)] ?? ''}
          onChange={event => setCandidateChoices(current => ({ ...current, [choiceKey(api, asset)]: event.target.value }))}>
          <option value="">请选择</option>{names.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
      </label>;
  };
  const mappingEvidence = (api: Api) => participants.map((asset, index) => {
    const participantMembers = membersFor(api, asset);
    const resolved = [...new Map(participantMembers.flatMap(m => {
      const entry = entries.get(m.entry_id);
      return entry && entry.function_name === m.function_name && (asset ? entry.asset_id === asset : entry.source_kind === 'PROJECT_SOURCE') ? [[entry.entry_id, entry] as const] : [];
    })).values()];
    const scan = asset ? inventory?.asset_export_scans?.find(item => item.asset_id === asset) : undefined;
    const participantNames = namesFor(api, asset);
    const exportStatus = (name: string) => {
      const matching = resolved.filter(entry => entry.function_name === name);
      const exported = scan?.status !== 'UNAVAILABLE' && !!scan?.entry_path && matching.some(entry => entry.binary_path === scan.entry_path && (entry.evidence ?? []).some(item => item.source === 'SYMBOL' && item.path === scan.entry_path));
      const allResolved = participantMembers.filter(m => m.function_name === name).every(m => !!m.entry_id && matching.some(entry => entry.entry_id === m.entry_id));
      return exported ? '已导出' : scan?.status === 'AVAILABLE' && scan.entry_path && allResolved ? '未导出' : '未核验';
    };
    return <div key={index === 0 ? 'candidate' : asset}>
      <h3>{index === 0 ? `待测对象 · ${candidateName}` : assetName(asset!)}</h3>
      <p>候选函数：{participantNames.join('、') || '未找到'}</p>
      {asset && participantNames.map(name => <p key={name}>入口库导出{participantNames.length > 1 ? `（${name}）` : ''}：{exportStatus(name)}{scan?.entry_path ? ` · ${scan.entry_path}` : ''}{scan?.reason ? ` · ${scan.reason}` : ''}</p>)}
      {resolved.length === 0 && <p>清单条目证据未提供或无法解析。</p>}
      {resolved.map(entry => <div key={entry.entry_id}>
        <p>{entry.function_name}{entry.header ? ` · 头文件：${entry.header}` : ''}{entry.binary_path ? ` · 二进制：${entry.binary_path}` : ''}</p>
        {entry.signature && <p>声明：<code>{entry.signature}</code></p>}
        {(entry.evidence ?? []).filter(item => item.source === 'HEADER' || item.source === 'SYMBOL' || item.source === 'REPOSITORY_INSPECTION').map((item, evidenceIndex) => <p key={evidenceIndex}>
          {item.source === 'HEADER' ? '头文件证据' : item.source === 'SYMBOL' ? '导出证据' : '源码检查证据'}：{item.path}{item.line != null ? `:${item.line}` : ''}{item.detail && item.detail !== entry.signature ? ` · ${item.detail}` : ''}
        </p>)}
      </div>)}
      {resolved.length > 0 && participantMembers.some(m => !resolved.some(entry => entry.entry_id === m.entry_id)) && <p>部分清单条目证据未提供或无法解析。</p>}
    </div>;
  });
  useEffect(() => {
    setApiPage(current => Math.min(current, apiPageCount));
  }, [apiPageCount]);
  useEffect(() => {
    setApiPage(1);
  }, [matchFilter, search]);
  function toggleVisibleApis() {
    setSelectedApis(current => allVisibleSelected
      ? current.filter(id => !visibleApiIds.includes(id))
      : [...new Set([...current, ...visibleApiIds])]);
  }
  function selectCategory(value: string) {
    setCategory(value); setSelectedAssets([]); setCandidateAssetId(''); setCandidateKind('source');
    setSelectedApis([]); setCandidateChoices({}); setInventory(null); setApis([]); setError('');
    const source = projects.find(item => !item.archived && categoryKey(item.category) === value);
    if (source) { setProject(source.project_id); projectSelected(source.project_id); }
  }
  function selectSource(id: string) {
    setSelectedAssets(current => current.filter(assetId => assetId !== candidateAssetId));
    setCandidateKind('source'); setCandidateAssetId(''); setProject(id); projectSelected(id);
  }
  async function refreshObjects() {
    const result = await request<{ assets: TestingAsset[] }>('/v1/testing-assets');
    setAssets(result.assets);
    setSelectedAssets(current => current.filter(id => result.assets.some(asset => asset.asset_id === id && categoryKey(asset.category) === category)));
    if (candidateAssetId && !result.assets.some(asset => asset.asset_id === candidateAssetId && categoryKey(asset.category) === category)) { setCandidateAssetId(''); setCandidateKind('source'); }
    const updated = await projectsChanged();
    if (!updated.some(item => item.project_id === project)) {
      const next = updated.find(item => categoryKey(item.category) === category) ?? updated[0];
      setProject(next?.project_id ?? ''); projectSelected(next?.project_id ?? '');
    }
  }
  function nextFromPackages() {
    if (packageIssues[0]) return setError(packageIssues[0]);
    setError(''); setStep(2);
  }
  function nextFromApis() { if (!selected.length) return setError('请至少选择一个逻辑接口'); setError(''); setExpandedMappingId(null); setStep(3); }
  async function start() {
    if (submitting.current) return;
    if (issues.length) return setError(issues[0]);
    submitting.current = true;
    setLoading(true); setError('');
    try {
      const resolved: Api[] = [];
      for (const item of selected) {
        const selections = participants.flatMap((asset, index) => {
          if (index === 0 && candidateKind === 'asset' && !asset || namesFor(item, asset).length < 2) return [];
          return [{ asset_id: asset ?? null, function_name: candidateChoices[choiceKey(item, asset)] }];
        });
        if (!selections.length) { resolved.push(item); continue; }
        const result = await request<{ mapping: PrecisionMapping }>(`/v1/precision-agent/projects/${encodeURIComponent(project)}/mappings/${encodeURIComponent(item.mapping_id)}/resolve`, 'POST', { selections });
        resolved.push({ ...item, id: result.mapping.mapping_id, mapping_id: result.mapping.mapping_id, members: result.mapping.members, state: result.mapping.state });
      }
      if (!inventory) throw new Error('接口清单尚未准备完成，请稍后重试。');
      const identity = await api.getControlIdentity();
      const body: CreatePrecisionWorkInput = { workflow: 'ORACLE_BASELINE', project_id: project, inventory_id: inventory.inventory_id, mapping_ids: resolved.map(item => item.mapping_id),
        asset_ids: inventoryAssetIds, baseline_asset_ids: baselineAssetIds, ...(candidateKind === 'asset' ? { candidate_asset_id: candidateAssetId } : {}) };
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(body)));
      const key = `corepilot-oracle-baseline-request:${Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, '0')).join('')}`;
      const existing = localStorage.getItem(key);
      const pending = existing ? JSON.parse(existing) as { requestId: string; identity: typeof identity } : { requestId: crypto.randomUUID(), identity };
      if (!pending.requestId || !isControlIdentity(pending.identity) || pending.identity.database_id !== identity.database_id || pending.identity.data_root_id !== identity.data_root_id) throw new Error('原精度方案请求的控制端身份无法核对，请恢复原服务后重试。');
      if (!existing) localStorage.setItem(key, JSON.stringify(pending));
      const result = await request<{ work: PrecisionWork }>(controlRoute(identity, '/precision-agent/work'), 'POST', body, undefined,
        { [CONTROL_GUARD_HEADER]: '1', 'idempotency-key': pending.requestId });
      if (result.work.workflow !== 'ORACLE_BASELINE') throw new Error('控制端未返回精度对比方案记录，请核对服务版本。');
      localStorage.setItem(`corepilot-precision-work:${result.work.work_id}`, JSON.stringify(identity));
      location.hash = `/precision/${encodeURIComponent(result.work.work_id)}`;
      localStorage.removeItem(key);
    } catch (failure) { setError((failure as Error).message); }
    finally { submitting.current = false; setLoading(false); }
  }
  return <section className="precision-page">
    <div className="page-heading"><div><h1>{step === 1 ? "选择精度对比对象" : step === 2 ? "选择要比较的接口" : "确认函数映射"}</h1></div><span className="badge green">项目：{selectedProject?.name ?? project}</span></div>
    <PrecisionStepper current={step} />
    {step === 1 && <>
      <section className="precision-card">
        <label>类别 <select aria-label="类别" value={category} onChange={event => selectCategory(event.target.value)}>
          {categories.map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          <option value={unclassified}>未分类</option>
        </select></label>
        <button type="button" className="btn ghost" onClick={() => setManageOpen(true)}>管理源码和库包</button>
      </section>
      <div className="precision-object-grid">
        <section className="precision-card">
          <h2>待测对象</h2>
          {sourceProjects.map(source => <label key={source.project_id} className={`precision-check ${candidateKind === 'source' && project === source.project_id ? 'selected' : ''}`}>
            <input type="radio" name="precision-candidate" checked={candidateKind === 'source' && project === source.project_id} onChange={() => selectSource(source.project_id)} />
            <div><b>{source.name}</b><small>源码 · {source.source_branch ?? '当前检出版本'}</small></div>
          </label>)}
          {readyAssets.map(asset => <label className={`precision-check ${candidateKind === 'asset' && candidateAssetId === asset.asset_id ? 'selected' : ''}`} key={`candidate-${asset.asset_id}`}>
            <input type="radio" name="precision-candidate" checked={candidateKind === 'asset' && candidateAssetId === asset.asset_id} onChange={() => { setCandidateKind('asset'); setSelectedAssets(current => [...new Set([...current.filter(id => id !== candidateAssetId), asset.asset_id])]); setCandidateAssetId(asset.asset_id); }} />
            <div><b>{assetName(asset.asset_id)}</b><small>库包{asset.version ? ` · ${asset.version}` : ''}</small></div>
          </label>)}
          <button type="button" className="btn ghost" onClick={() => setSourceOpen(true)}>添加源码</button>
          <button type="button" className="btn ghost" onClick={() => setUploadRole('candidate')}>上传待测库包</button>
        </section>
        <section className="precision-card">
          <h2>比较库包</h2>
          <p className="hint">至少选择一个比较库包</p>
          <div className="precision-package-grid">
            {readyAssets.filter(asset => !(candidateKind === 'asset' && asset.asset_id === candidateAssetId)).map(asset => <label className={`precision-check ${baselineAssetIds.includes(asset.asset_id) ? 'selected' : ''}`} key={asset.asset_id}>
              <input type="checkbox" checked={baselineAssetIds.includes(asset.asset_id)} onChange={e => setSelectedAssets(current => e.target.checked ? [...new Set([...current, asset.asset_id])] : current.filter(id => id !== asset.asset_id))} />
              <div><b>{assetName(asset.asset_id)}</b><small>{asset.version || '未指定版本'} · 可用</small></div>
            </label>)}
          </div>
          <button type="button" className="btn ghost" onClick={() => setUploadRole('baseline')}>上传新的库包</button>
        </section>
        <section className="precision-card">
          <h2>当前执行环境</h2>
          {candidateKind === 'asset' && selectedProject && <p className="hint">模型与执行环境来自项目：{selectedProject.name}</p>}
          <div className="precision-check selected">
            <input type="checkbox" checked readOnly aria-label="项目执行环境" />
            <div><b>{selectedMachine?.name ?? (projectConfig?.runner?.machine_id ? '机器记录不可用' : '未绑定执行机器')}</b>
              <small>{[selectedMachine?.hardware?.architecture, projectConfig?.model?.model_id || '未配置模型', projectConfig?.runner?.machine_id ? machineStatus : null].filter(Boolean).join(' · ')}</small>
            </div>
          </div>
          {projectConfig?.runner?.machine_id && <details><summary>查看机器标识</summary><p>{projectConfig.runner.machine_id}</p></details>}
        </section>
      </div>
      {showPackageDetails && displayedAssets.length > 0 && <section className="precision-card">
        <h2>已选库包详情</h2>
        {displayedAssets.map(asset => <div key={asset.asset_id}>
          <h3>{assetName(asset.asset_id)}</h3>
          <p>版本：{asset.version || '未指定'} · 标识：{asset.asset_id}</p>
          <p>上传时间：{asset.created_at ? new Date(asset.created_at).toLocaleString() : '未记录'}</p>
          <p>文件摘要：{asset.sha256 || '未记录'}</p>
          <ul>{asset.files.map(file => <li key={file.path}>{file.path}</li>)}</ul>
        </div>)}
      </section>}
      {error && <Feedback text={error} bad />}
      <div className="actions">
        <button type="button" className="btn ghost" disabled={!displayedAssets.length} onClick={() => setShowPackageDetails(current => !current)}>{showPackageDetails ? '收起库包详情' : '查看库包详情'}</button>
        <button className="btn primary" disabled={packageIssues.length > 0 || loading} onClick={nextFromPackages}>下一步：选择接口 <span>→</span></button>
      </div>
    </>}
{step === 2 && <>
      <div className="precision-comparison-summary">
        <div className="precision-summary-item"><span className="precision-summary-dot" /><strong>待测对象</strong> {candidateName}</div>
        {baselineAssetIds.map(id => <div className="precision-summary-item" key={id}><span className="precision-summary-dot" /><strong>比较库包</strong> {assetName(id)}</div>)}
      </div>
      <section className="precision-card">
        <div className="precision-list-heading">
          <h2>接口列表</h2>
          <span className="badge">已选择 {selected.length} / {apis.length}</span>
        </div>
        <div className="precision-api-toolbar">
          <input className="precision-api-search" aria-label="搜索函数名" placeholder="搜索函数名" value={search} onChange={e => setSearch(e.target.value)} />
          <select aria-label="按对应函数数量筛选" value={matchFilter} onChange={e => setMatchFilter(e.target.value)}>
            <option value="all">全部对应情况</option>
            {Array.from({ length: participantCount + 1 }, (_, count) => <option value={String(count)} key={count}>{count} 个对应函数</option>)}
            <option value="complete">全部对象均有对应函数</option>
          </select>
        </div>
        {loading && <p role="status" className="hint">正在扫描库包接口...</p>}
        <div className="precision-selection-toolbar">
          <button type="button" className="btn ghost" onClick={toggleVisibleApis} disabled={!visibleApis.length}>
            {allVisibleSelected ? '取消当前页选择' : '全选当前页'}
          </button>
        </div>
        <div className="precision-interface-grid">
          {visibleApis.map(api => <label key={api.id} className={`precision-check ${selectedApis.includes(api.id) ? 'selected' : ''}`}>
            <input type="checkbox" checked={selectedApis.includes(api.id)} onChange={e => setSelectedApis(current => e.target.checked ? [...new Set([...current, api.id])] : current.filter(id => id !== api.id))} />
            <div><b>{displayName(api)}</b><small className={mappingStatusClass(api)}>{mappingSummary(api)}</small></div>
          </label>)}
          {!visibleApis.length && <p className="hint">没有符合当前筛选条件的接口。</p>}
        </div>
        {filtered.length > apiPageSize && <nav className="precision-pagination" aria-label="逻辑接口分页">
          <button type="button" className="btn ghost" disabled={apiPage <= 1} onClick={() => setApiPage(current => current - 1)}>上一页</button>
          <span>第 {apiPage} / {apiPageCount} 页</span>
          <button type="button" className="btn ghost" disabled={apiPage >= apiPageCount} onClick={() => setApiPage(current => current + 1)}>下一页</button>
        </nav>}
      </section>
      <div className="actions"><button type="button" className="btn ghost" onClick={() => setStep(1)}>← 上一步</button><div className="precision-action-group"><button type="button" className="btn ghost" onClick={() => setSelectedApis([])}>清空选择</button><button type="button" className="btn primary" disabled={!selected.length} onClick={nextFromApis}>检查对应函数 →</button></div></div>
    </>}    {step === 3 && <>
      <section className="precision-card precision-mapping-matrix">
        <div className="card-heading">
          <h2>对应函数</h2>
          <span className={`setup-state ${mappingProblems.length ? 'pending' : 'ready'}`}>{ambiguousMappings.length ? '请选择候选函数' : missingMappings.length ? '部分函数未找到' : '对应函数已找到'}</span>
        </div>
        <div className="table-scroll">
          <table>
            <thead><tr><th>接口</th><th>待测对象 · {candidateName}</th>{baselineAssetIds.map(id => <th key={id}>{assetName(id)}</th>)}<th>状态</th><th>操作</th></tr></thead>
            <tbody>{selected.map(api => {
              const open = expandedMappingId === api.id;
              const evidenceId = `precision-mapping-evidence-${api.id}`;
              const action = open ? '收起匹配依据' : '查看匹配依据';
              return <React.Fragment key={api.id}>
                <tr>
                  <td><strong>{displayName(api)}</strong></td>
                  <td>{mappingCell(api, candidateKind === 'asset' ? candidateAssetId : undefined)}</td>
                  {baselineAssetIds.map(id => <td key={id}>{mappingCell(api, id)}</td>)}
                  <td>{ambiguousMappings.includes(api) ? <span className="badge orange">请选择候选函数</span> : missingMappings.includes(api) ? <span className="badge orange">未找到</span> : <span className="badge green">已找到</span>}</td>
                  <td><button type="button" className="text-btn mapping-evidence-toggle" aria-label={`${action} · ${displayName(api)}`} aria-expanded={open} aria-controls={evidenceId} onClick={() => setExpandedMappingId(open ? null : api.id)}>{action}</button></td>
                </tr>
                <tr hidden={!open} className="precision-mapping-evidence-row"><td colSpan={baselineAssetIds.length + 4}>
                  <div id={evidenceId} role="region" aria-label={`${displayName(api)} 的匹配依据`} className="precision-mapping-evidence">
                    {open && mappingEvidence(api)}
                  </div>
                </td></tr>
              </React.Fragment>;
            })}</tbody>
          </table>
        </div>
      </section>
      {error && <Feedback text={error} bad />}
      <div className="precision-submit">
        <button type="button" onClick={() => setStep(2)}>← 修改接口</button>
        <button type="button" className="primary" disabled={issues.length > 0 || loading} onClick={() => void start()}>{loading ? '正在确认映射…' : '制定精度对比方案'} <span>→</span></button>
      </div>
    </>}
    {uploadRole && <TestingAssetUpload categories={categories.map(([, name]) => name)} initialCategory={categoryName} close={() => setUploadRole(null)} added={asset => {
      const nextCategory = categoryKey(asset.category);
      const sameCategory = nextCategory === category;
      setAssets(current => [asset, ...current.filter(item => item.asset_id !== asset.asset_id)]);
      if (!sameCategory) selectCategory(nextCategory);
      if (uploadRole === 'candidate') {
        setSelectedAssets(current => [...new Set([...(sameCategory ? current.filter(id => id !== candidateAssetId) : []), asset.asset_id])]);
        setCandidateKind('asset'); setCandidateAssetId(asset.asset_id);
      } else {
        setSelectedAssets(current => [...new Set([...(sameCategory ? current : []), asset.asset_id])]);
      }
      setUploadRole(null);
    }} />}
    {sourceOpen && <AddProject projects={projects} categories={categories.map(([, name]) => name)} initialCategory={categoryName} close={() => setSourceOpen(false)} added={source => { setProject(source.project_id); projectSelected(source.project_id); setCategory(categoryKey(source.category)); setCandidateKind('source'); setCandidateAssetId(''); setSelectedAssets([]); setSourceOpen(false); void projectsChanged(); }} />}
    {manageOpen && <PrecisionAssetsManager close={() => setManageOpen(false)} changed={refreshObjects} renamed={asset => {
      setAssets(current => current.map(item => item.asset_id === asset.asset_id ? { ...item, name: asset.name } : item));
    }} />}
  </section>;
}
