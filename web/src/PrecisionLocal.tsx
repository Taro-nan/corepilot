import React, { useEffect, useMemo, useState } from 'react';
import { api, request } from './api';
import { Feedback, Icon, Modal } from './components';
import { Art, toneAt } from './precision/art';
import { PrecisionStepper } from './precision/PrecisionStepper';
import { PrecisionWorkList } from './testing/PrecisionWorkList';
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

const unclassified = '__phyopt_unclassified__';
const categoryKey = (value?: string) => value?.trim() ? `category:${value.trim().toLowerCase()}` : unclassified;

export function PrecisionLocal({ projects, projectId, projectsChanged, projectSelected }: { projects: ProjectRecord[]; projectId?: string; projectsChanged: () => Promise<ProjectRecord[]>; projectSelected: (id: string) => void }) {
  const [project, setProject] = useState(projectId ?? projects[0]?.project_id ?? '');
  const [view, setView] = useState<'new' | 'runs'>('new');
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
  const [loading, setLoading] = useState(false);
  const submitting = React.useRef(false);
  const [showPackageDetails, setShowPackageDetails] = useState(false);
  const [mappingConfirmed, setMappingConfirmed] = useState(false);
  const [machines, setMachines] = useState<ExecutionMachineSummary[]>([]);
  const [projectConfig, setProjectConfig] = useState<{ model?: { model_id?: string }; runner?: { machine_id?: string } } | null>(null);

  async function loadAssets() {
    try { setAssets((await request<{ assets: TestingAsset[] }>('/v1/assets')).assets); }
    catch (failure) { setError((failure as Error).message); }
  }

  useEffect(() => {
    void loadAssets();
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
  const readyAssets = assets.filter(a => { const raw = a as TestingAsset & { sha256?: string | null }; return raw.sha256 !== null && raw.sha256 !== undefined && !a.archived; });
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
    const result = await request<{ assets: TestingAsset[] }>('/v1/assets');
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
      const key = `phyopt-oracle-baseline-request:${Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, '0')).join('')}`;
      const existing = localStorage.getItem(key);
      const pending = existing ? JSON.parse(existing) as { requestId: string; identity: typeof identity } : { requestId: crypto.randomUUID(), identity };
      if (!pending.requestId || !isControlIdentity(pending.identity) || pending.identity.database_id !== identity.database_id || pending.identity.data_root_id !== identity.data_root_id) throw new Error('原精度方案请求的控制端身份无法核对，请恢复原服务后重试。');
      if (!existing) localStorage.setItem(key, JSON.stringify(pending));
      const result = await request<{ work: PrecisionWork }>(controlRoute(identity, '/precision-agent/work'), 'POST', body, undefined,
        { [CONTROL_GUARD_HEADER]: '1', 'idempotency-key': pending.requestId });
      if (result.work.workflow !== 'ORACLE_BASELINE') throw new Error('控制端未返回精度对比方案记录，请核对服务版本。');
      localStorage.setItem(`phyopt-precision-work:${result.work.work_id}`, JSON.stringify(identity));
      location.hash = `/precision/${encodeURIComponent(result.work.work_id)}`;
      localStorage.removeItem(key);
    } catch (failure) { setError((failure as Error).message); }
    finally { submitting.current = false; setLoading(false); }
  }
  const candidateAsset = candidateKind === 'asset' ? assets.find(item => item.asset_id === candidateAssetId) ?? null : null;
  const candidateTitle = candidateKind === 'asset'
    ? (candidateAsset ? assetName(candidateAsset.asset_id) : '尚未选择库包')
    : (selectedProject?.name ?? '尚未选择源码');
  const candidateSubtitle = candidateKind === 'asset'
    ? ([candidateAsset?.version, candidateAsset?.category].filter(Boolean).join(' · ') || '请选择待测库包')
    : ([selectedProject?.source_branch ?? '当前检出版本', selectedProject?.repository_root].filter(Boolean).join(' · '));

  useEffect(() => { setMappingConfirmed(false); }, [selectedApis.join(','), candidateChoices, selectedAssets.join(','), candidateKind, candidateAssetId, project]);

  return <div className="precision-v2">
    <div className="page-head">
      <div className="row"><h1>精度对比</h1></div>
      <span className="project">
        <Icon name="folder" size={18} />{selectedProject?.name ?? '未选择项目'}
        {selectedProject?.source_branch && <span><Icon name="branch" size={15} />{selectedProject.source_branch}</span>}
      </span>
    </div>
    <div className="tabs" role="tablist" aria-label="精度对比">
      <button type="button" role="tab" aria-selected={view === 'new'} className={view === 'new' ? 'selected' : ''} onClick={() => setView('new')}>新建对比</button>
      <button type="button" role="tab" aria-selected={view === 'runs'} className={view === 'runs' ? 'selected' : ''} onClick={() => setView('runs')}>运行记录</button>
    </div>
    {view === 'runs'
      ? <PrecisionWorkList projectId={project} open={id => { location.hash = '#/precision/' + encodeURIComponent(id); }} />
      : <section className="panel">
        <PrecisionStepper current={step} />
        <div className="pad precision-body">
          {step === 1 && <div className="precision-stack">
            <div>
              <div className="field-title">待测对象</div>
              <div className="subject">
                <div className="cube" aria-hidden="true"><Art kind={candidateKind === 'asset' ? 'box' : 'folder'} /></div>
                <div className="grow"><h3>{candidateTitle}</h3><small>{candidateSubtitle}</small></div>
                <label className="select subject-select">
                  <select aria-label="待测对象" className="precision-candidate-select"
                    value={candidateKind === 'asset' ? 'asset:' + candidateAssetId : 'source:' + project}
                    onChange={event => {
                      const [kind, id] = event.target.value.split(':');
                      if (kind === 'source') { selectSource(id); return; }
                      setCandidateKind('asset'); setCandidateAssetId(id);
                      setSelectedAssets(current => current.filter(assetId => assetId !== id));
                    }}>
                    <optgroup label="源码">
                      {sourceProjects.map(source => <option key={source.project_id} value={'source:' + source.project_id}>{source.name} · {source.source_branch ?? '当前检出版本'}</option>)}
                    </optgroup>
                    <optgroup label="二进制库包">
                      {readyAssets.map(asset => <option key={asset.asset_id} value={'asset:' + asset.asset_id}>{assetName(asset.asset_id)}{asset.version ? ' · ' + asset.version : ''}</option>)}
                    </optgroup>
                  </select>
                  <Icon name="down" size={16} />
                </label>
              </div>
            </div>
            <div>
              <div className="field-title">比较库包 <small>已选 {baselineAssetIds.length} 个，可多选</small></div>
              <div className="packages">
                {readyAssets.filter(asset => !(candidateKind === 'asset' && asset.asset_id === candidateAssetId)).map(asset => {
                  const checked = baselineAssetIds.includes(asset.asset_id);
                  return <label key={asset.asset_id} className={'package' + (checked ? ' checked' : '')}>
                    <input type="checkbox" className="sr-only" checked={checked}
                      onChange={event => setSelectedAssets(current => event.target.checked
                        ? [...new Set([...current, asset.asset_id])]
                        : current.filter(id => id !== asset.asset_id))} />
                    <span className="checkbox" aria-hidden="true">{checked && <Icon name="check" size={14} />}</span>
                    <span className="package-art" aria-hidden="true"><Art kind="box" tone={toneAt(assets.findIndex(entry => entry.asset_id === asset.asset_id))} /></span>
                    <span className="package-text"><b>{assetName(asset.asset_id)}</b><small>{asset.version || '未指定版本'} · {asset.category ?? '未分类'}</small></span>
                  </label>;
                })}
                {readyAssets.length === 0 && <p className="hint">还没有可用于比较的二进制库包。</p>}
              </div>
            </div>
            <div className="environment">
              <Icon name="server" size={18} /><b>执行环境</b>
              <span>{selectedMachine?.name ?? (projectConfig?.runner?.machine_id ? '机器记录不可用' : '未绑定执行机器')}</span>
              <span>{[selectedMachine?.hardware?.architecture, projectConfig?.model?.model_id || '未配置模型', projectConfig?.runner?.machine_id ? machineStatus : null].filter(Boolean).join(' · ') || '—'}</span>
            </div>
            {projectConfig?.runner?.machine_id && <details className="precision-env-id"><summary>查看机器标识</summary><p>{projectConfig.runner.machine_id}</p></details>}
            {error && <Feedback text={error} bad />}
          </div>}

          {step === 2 && <>
            <div className="tools">
              <label className="search">
                <Icon name="search" size={18} />
                <input className="precision-api-search" aria-label="搜索函数名" placeholder="搜索函数名" value={search} onChange={event => setSearch(event.target.value)} />
              </label>
              <span className="select precision-filter">
                <select aria-label="按对应函数数量筛选" value={matchFilter} onChange={event => setMatchFilter(event.target.value)}>
                  <option value="all">全部对应情况</option>
                  {Array.from({ length: participantCount + 1 }, (_, count) => <option value={String(count)} key={count}>{count} 个对应函数</option>)}
                  <option value="complete">全部对象均有对应函数</option>
                </select>
                <Icon name="down" size={16} />
              </span>
              <span className="muted">已选 {selected.length} 个</span>
              <button type="button" className="link" onClick={toggleVisibleApis} disabled={!visibleApis.length}>
                {allVisibleSelected ? '取消可见选择' : '全选可见接口'}
              </button>
            </div>
            {loading && <p className="hint" role="status">正在扫描库包接口...</p>}
            <div className="api-list" role="group" aria-label="接口列表">
              {visibleApis.map(api => <label key={api.id} className={selectedApis.includes(api.id) ? 'selected' : ''}>
                <input type="checkbox" checked={selectedApis.includes(api.id)}
                  onChange={event => setSelectedApis(current => event.target.checked ? [...new Set([...current, api.id])] : current.filter(id => id !== api.id))} />
                <span className="api-main"><code>{displayName(api)}</code><small className={mappingStatusClass(api)}>{mappingSummary(api)}</small></span>
              </label>)}
            </div>
            {!loading && !visibleApis.length && <div className="empty"><Icon name="search" size={26} /><b>没有符合条件的接口</b><span>换个搜索词或筛选条件试试。</span></div>}
            {filtered.length > apiPageSize && <nav className="precision-pagination" aria-label="逻辑接口分页">
              <button type="button" className="link" disabled={apiPage <= 1} onClick={() => setApiPage(current => current - 1)}>上一页</button>
              <span>第 {apiPage} / {apiPageCount} 页</span>
              <button type="button" className="link" disabled={apiPage >= apiPageCount} onClick={() => setApiPage(current => current + 1)}>下一页</button>
            </nav>}
            {error && <Feedback text={error} bad />}
          </>}

          {step === 3 && <>
            <p className="hint">核对每个接口在待测对象和比较库包中的对应函数；匹配依据可展开查看。</p>
            <div className="mapping precision-mapping-card">
              <div className="mapping-head">
                <h2>对应函数</h2>
                <span className={'tag ' + (ambiguousMappings.length ? 'warn' : missingMappings.length ? 'warn' : 'ok')}>
                  {ambiguousMappings.length ? '请选择候选函数' : missingMappings.length ? '部分函数未找到' : '对应函数已找到'}
                </span>
              </div>
              <div className="table-scroll">
                <table>
                  <thead><tr><th>接口</th><th>待测对象 · {candidateName}</th>{baselineAssetIds.map(id => <th key={id}>{assetName(id)}</th>)}<th>状态</th><th>操作</th></tr></thead>
                  <tbody>{selected.map(api => {
                    const open = expandedMappingId === api.id;
                    const evidenceId = 'precision-mapping-evidence-' + api.id;
                    const action = open ? '收起匹配依据' : '查看匹配依据';
                    return <React.Fragment key={api.id}>
                      <tr>
                        <td><strong>{displayName(api)}</strong></td>
                        <td>{mappingCell(api, candidateKind === 'asset' ? candidateAssetId : undefined)}</td>
                        {baselineAssetIds.map(id => <td key={id}>{mappingCell(api, id)}</td>)}
                        <td>{ambiguousMappings.includes(api) ? <span className="tag warn">请选择候选函数</span> : missingMappings.includes(api) ? <span className="tag warn">未找到</span> : <span className="tag ok">已匹配</span>}</td>
                        <td><button type="button" className="link mapping-evidence-toggle" aria-label={action + ' · ' + displayName(api)} aria-expanded={open} aria-controls={evidenceId} onClick={() => setExpandedMappingId(open ? null : api.id)}>{action}</button></td>
                      </tr>
                      <tr hidden={!open} className="precision-mapping-evidence-row"><td colSpan={baselineAssetIds.length + 4}>
                        <div id={evidenceId} role="region" aria-label={displayName(api) + ' 的匹配依据'} className="precision-mapping-evidence">
                          {open && mappingEvidence(api)}
                        </div>
                      </td></tr>
                    </React.Fragment>;
                  })}</tbody>
                </table>
              </div>
            </div>
            <label className="consent">
              <input type="checkbox" checked={mappingConfirmed} onChange={event => setMappingConfirmed(event.target.checked)} />
              我已核对函数映射和参数约束
            </label>
            {error && <Feedback text={error} bad />}
          </>}
        </div>
        <footer>
          {step === 1
            ? <button type="button" className="link" disabled={!displayedAssets.length} onClick={() => setShowPackageDetails(true)}><Icon name="box" size={17} />查看库包详情</button>
            : <button type="button" className="link" onClick={() => { setError(''); setStep(step === 3 ? 2 : 1); }}><Icon name="back" size={16} />{step === 3 ? '修改接口' : '上一步'}</button>}
          {step === 1
            ? <button type="button" className="primary" disabled={packageIssues.length > 0 || loading} onClick={nextFromPackages}>下一步：选择接口<Icon name="arrow" size={18} /></button>
            : step === 2
              ? <button type="button" className="primary" disabled={!selected.length} onClick={nextFromApis}>下一步：检查对应函数<Icon name="arrow" size={18} /></button>
              : <button type="button" className="primary" disabled={issues.length > 0 || loading || !mappingConfirmed} onClick={() => void start()}>{loading ? '正在确认映射…' : '制定精度对比方案'}<Icon name="arrow" size={18} /></button>}
        </footer>
      </section>}

    {showPackageDetails && <Modal title="已选库包详情" wide onClose={() => setShowPackageDetails(false)}>
      <div className="precision-package-details">
        {displayedAssets.map(asset => <div key={asset.asset_id} className="precision-package-detail">
          <div className="subject">
            <div className="cube" aria-hidden="true"><Art kind="box" tone={toneAt(assets.findIndex(entry => entry.asset_id === asset.asset_id))} /></div>
            <div><h3>{assetName(asset.asset_id)}</h3><small>{asset.version || '未指定版本'} · {asset.category ?? '未分类'}</small></div>
          </div>
          <dl className="params">
            <div>标识<span>{asset.asset_id}</span></div>
            <div>上传时间<span>{asset.created_at ? new Date(asset.created_at).toLocaleString('zh-CN', { hour12: false }) : '未记录'}</span></div>
            <div>文件摘要<span>{asset.sha256 || '未记录'}</span></div>
            <div>文件<span>{asset.files.map(file => file.path).join(' · ') || '—'}</span></div>
          </dl>
        </div>)}
      </div>
    </Modal>}
  </div>;
}
