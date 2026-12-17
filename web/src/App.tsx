import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectRecord } from '../../src/contracts/project';
import { api, request } from './api';
import { Brand, Empty, Icon, Modal, Feedback } from './components';
import type { CatalogItem, ConfigDraft } from './Configuration';
import { AddProject } from './SourceProject';
import { ProjectOverview } from './ProjectOverview';
import { OptRunWorkspace } from './optrun/OptRunWorkspace';
import { optRunPath } from './optrun/state';
import type { TaskPreparationContext } from './optrun/types';
import { TaskPreparation } from './TaskPreparation';
import type { SavedProjectContext } from './ProjectContextPicker';
import type { ValidationEditorDraft } from './ValidationAssetsEditor';
import { ModelCenter } from './model-center/ModelCenter';
import { SourceLibrary } from './source-library/SourceLibrary';
import { MachineAdmin } from './machines/MachineAdmin';
import type { UserIdentity } from '../../src/contracts/auth';
import { AuthGate } from './auth/AuthGate';
import { AccountMenu } from './auth/AccountMenu';
import { UserManagement } from './auth/UserManagement';
import { authApi } from './auth/session';

import { PrecisionLocal } from './PrecisionLocal';
const PrecisionWorkView = lazy(async () => ({ default: (await import('./testing/PrecisionWorkView')).PrecisionWorkView }));

const menus = [{ id: 'overview', title: '项目概览', icon: 'home' }, { id: 'tasks', title: '源码优化', icon: 'tasks' }, { id: 'precision', title: '精度对比', icon: 'check' }, { id: 'sources', title: '源码与库包', icon: 'folder' }, { id: 'models', title: '模型中心', icon: 'code' }, { id: 'machines', title: '执行机器', icon: 'server' }];
const route = () => {
  const [pathname, query = ''] = location.hash.split('?');
  const [, requestedPage = 'overview', segment = ''] = pathname.split('/');
  const page = requestedPage === 'opt-runs' ? 'tasks' : requestedPage === 'settings' && segment === 'validation' ? 'validation' : requestedPage === 'tasks' && segment === 'prepare' ? 'task-setup' : requestedPage;
  const params = new URLSearchParams(query);
  const preparation: TaskPreparationContext | null = page === 'task-setup' ? { projectId: params.get('project') ?? '', functionName: params.get('function') ?? '',
    sourceBranch: params.get('source_branch') ?? '', machineId: params.get('machine') ?? '', returnTo: params.get('return') === 'testing' ? 'testing' : params.get('return') === 'task' ? 'task' : 'overview',
    ...(params.get('test_return')?.startsWith('/testing/new') ? { returnPath: params.get('test_return')! } : {}) } : null;
  return { page, preparation, precisionWork: page === 'precision' ? segment : '', testingTask: page === 'testing' ? decodeURIComponent(segment) : '', testingAssetId: page === 'testing' ? params.get('asset') ?? '' : '', optRun: requestedPage === 'opt-runs' ? segment : '' };
};

export function App() {
  return <AuthGate>{(user, onSignedOut) => <AuthenticatedApp key={user.id} user={user} onSignedOut={onSignedOut} />}</AuthGate>;
}

function AuthenticatedApp({ user, onSignedOut }: { user: UserIdentity; onSignedOut: (text: string) => void }) {
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [projectId, setProjectId] = useState(localStorage.getItem('phyopt-project') ?? '');
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [currentRoute, setRoute] = useState(route);
  const [online, setOnline] = useState(true);
  const [ownershipProblem, setOwnershipProblem] = useState('');
  const [hasLoaded, setHasLoaded] = useState(false);
  const [notice, setNotice] = useState<{ text: string; bad: boolean } | null>(null);
  const [modal, setModal] = useState<'project' | null>(null);
  const [busy, setBusy] = useState(false);
  const [inspection, setInspection] = useState<unknown>(null);
  const [check, setCheck] = useState('');
  const [checkError, setCheckError] = useState(false);
  const drafts = useRef(new Map<string, ConfigDraft>());
  const validationDrafts = useRef(new Map<string, ValidationEditorDraft>());
  const loading = useRef(false);
  const notify = useCallback((text: string, bad = false) => setNotice({ text, bad }), []);
  const project = projects.find(p => p.project_id === projectId) ?? projects[0];
  const navigate = (page: string) => {
    if (page === 'tasks') { location.hash = optRunPath(); return; }
    const params = new URLSearchParams(location.hash.split('?')[1] ?? '');
    if (page !== currentRoute.page) { params.delete('search'); params.delete('branch'); }
    for (const name of ['project', 'function', 'source_branch', 'machine', 'return', 'test_return', 'commit', 'draft_project']) params.delete(name);
    params.delete('status');
    location.hash = '/' + page + (params.size ? '?' + params.toString() : '');
  };
  const openTaskPreparation = (context: TaskPreparationContext) => {
    const params = new URLSearchParams({ project: context.projectId, function: context.functionName, source_branch: context.sourceBranch,
      machine: context.machineId, return: context.returnTo });
    if (context.returnPath) params.set('test_return', context.returnPath);
    setModal(null); location.hash = '/tasks/prepare?' + params.toString();
  };
  const refresh = useCallback(async () => {
    if (loading.current) return;
    loading.current = true;
    try {
      const p = await api.listProjects();
      setProjects(p.projects); setOnline(true); setHasLoaded(true);
    } catch { setOnline(false); }
    finally { loading.current = false; }
  }, [notify]);
  useEffect(() => { const update = () => setRoute(route()); window.addEventListener('hashchange', update); return () => window.removeEventListener('hashchange', update); }, []);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      const pendingConfig = [...drafts.current.values()].some(draft => JSON.stringify(draft.config) !== draft.saved
        || draft.args !== JSON.stringify(draft.config.build.args)
        || draft.section === 'advanced' && draft.advanced !== JSON.stringify(draft.config, null, 2));
      if (pendingConfig || validationDrafts.current.size) { event.preventDefault(); event.returnValue = ''; }
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);
  useEffect(() => {
    void refresh();
    request<{ packages: CatalogItem[] }>('/v1/catalog').then(c => setCatalog(c.packages)).catch(e => notify(e.message, true));
    const timer = setInterval(() => void refresh(), 2500);
    return () => clearInterval(timer);
  }, [refresh]);
  useEffect(() => {
    let active = true, checking = false;
    const inspect = async () => {
      if (checking) return;
      checking = true;
      try { await api.health(AbortSignal.timeout(3000)); if (active) setOwnershipProblem(''); }
      catch (error) {
        const code = (error as { code?: string }).code;
        if (!active) return;
        if (code === 'CONTROL_LEASE_LOST') setOwnershipProblem('当前后台已失去执行权，新请求受阻止；在途 Agent 或 Runner 可能继续。请维护者停止旧后台继续写入，并按原任务 ID 核对。');
        else if (code === 'CONTROL_LEASE_UNKNOWN') setOwnershipProblem('暂时无法确认后台执行权。请维护者检查数据库与后台进程；在途 Agent 或 Runner 可能仍在运行，需核对原任务。');
        else setOwnershipProblem('');
      } finally { checking = false; }
    };
    void inspect(); const timer = setInterval(() => void inspect(), 2500);
    return () => { active = false; clearInterval(timer); };
  }, []);
  useEffect(() => { if (!notice) return; const timer = setTimeout(() => setNotice(null), notice.bad ? 12000 : 7000); return () => clearTimeout(timer); }, [notice]);
  function startRun(selectedProjectId?: string) {
    if (!selectedProjectId && !project) { setModal('project'); return; }
    if (selectedProjectId) { setProjectId(selectedProjectId); localStorage.setItem('phyopt-project', selectedProjectId); }
    location.hash = optRunPath('new');
  }
  function hasUnsavedProjectConfig() {
    const draft = project && drafts.current.get(project.project_id);
    return !!draft && (JSON.stringify(draft.config) !== draft.saved || draft.args !== JSON.stringify(draft.config.build.args)
      || draft.section === 'advanced' && draft.advanced !== JSON.stringify(draft.config, null, 2));
  }
  function contextSaved(result: SavedProjectContext) {
    if (!project) return;
    if (result.project) setProjects(current => current.map(item => item.project_id === project.project_id ? result.project! : item));
    const draft = drafts.current.get(project.project_id);
    if (draft && result.config && !hasUnsavedProjectConfig()) {
      const config = { ...draft.config, runner: result.config.runner };
      drafts.current.set(project.project_id, { ...draft, config, saved: JSON.stringify(config), advanced: JSON.stringify(config, null, 2) });
    }
    notify(({ branch: '默认分支已保存；已有任务不受影响。', machine: '默认执行机器已保存；已有任务不受影响。', function: '目标函数已保存；请确认测试方案与该函数匹配。' })[result.field]);
    void refresh();
  }
  function confirmLeave() {
    const pendingConfig = [...drafts.current.values()].some(draft => JSON.stringify(draft.config) !== draft.saved
      || draft.args !== JSON.stringify(draft.config.build.args)
      || draft.section === 'advanced' && draft.advanced !== JSON.stringify(draft.config, null, 2));
    return (!pendingConfig && !validationDrafts.current.size) || window.confirm('还有未保存的项目配置或测试方案。重新登录后这些修改会丢失，确定继续吗？');
  }
  async function logout() {
    if (!confirmLeave()) return;
    try {
      await authApi.logout();
      onSignedOut('已退出登录。');
    } catch (error) { notify((error as Error).message, true); }
  }
  async function checkProject() {
    if (!project) return;
    setBusy(true); setCheck(''); setCheckError(false);
    try {
      const result = await api.projectAction(project.project_id, 'check', {}) as { message: string };
      setCheck(result.message);
    } catch (e) { setCheck((e as Error).message); setCheckError(true); } finally { setBusy(false); }
  }
  async function discover() { if (!project) return; setBusy(true); try { const result = await api.projectAction(project.project_id, 'discover', {}); setInspection(result); const c = await request<{ packages: CatalogItem[] }>('/v1/catalog'); setCatalog(c.packages); } catch (e) { notify((e as Error).message, true); } finally { setBusy(false); } }
  const active = currentRoute.page === 'project-settings' ? 'settings' : currentRoute.page;
  const title = active === 'sources' ? '源码与库包' : active === 'models' ? '模型中心' : active === 'task-setup' && currentRoute.preparation?.returnTo === 'testing' ? '测试任务 / 构建与验证'
    : active === 'users' ? '用户管理' : active === 'task-setup' || active === 'validation' ? '源码优化 / 构建与验证' : menus.find(m => m.id === active)?.title ?? '项目概览';
  return <div className="app-shell"><a className="skip-link" href="#main-content" onClick={event => { event.preventDefault(); document.getElementById('main-content')?.focus(); }}>跳到主内容</a><aside className="sidebar"><Brand /><nav>{menus.map(m => <React.Fragment key={m.id}><button aria-current={active === m.id || active === 'task-setup' && m.id === 'tasks' ? 'page' : undefined} aria-label={m.title} title={m.title} className={active === m.id || active === 'task-setup' && m.id === 'tasks' ? 'active' : ''} onClick={() => navigate(m.id)}><Icon name={m.icon} /><span>{m.title}</span></button></React.Fragment>)}{user.role === 'ADMIN' && <button aria-current={active === 'users' ? 'page' : undefined} title="用户管理" aria-label="用户管理"
      className={active === 'users' ? 'active' : ''} onClick={() => navigate('users')}><Icon name="users" /><span>用户管理</span></button>}</nav><div className="sidebar-bottom"><AccountMenu user={user} logout={logout} beforeChange={confirmLeave} signedOut={onSignedOut} /></div></aside>
    <div className="app-content">
      <main id="main-content" tabIndex={-1}><Suspense fallback={<p className="muted" role="status">正在加载工作台…</p>}>
        {active === 'users' ? <UserManagement user={user} onBack={() => navigate('overview')} signedOut={onSignedOut} /> : <>
        {!online && <div className="connection-banner" role="alert"><Icon name="server" size={18} /><span>与服务器的连接已中断，正在自动重连。下方保留上次同步的记录。</span><button onClick={() => void refresh()}>立即重连</button></div>}
        {online && ownershipProblem && <div className="connection-banner" role="alert"><Icon name="server" size={18} /><span>{ownershipProblem}</span></div>}
        {!hasLoaded ? <div className="loading" role="status">{online ? '正在读取项目与任务…' : '未能读取工作台数据，请检查服务并重新连接。'}</div> : active === 'precision' && currentRoute.precisionWork ? <PrecisionWorkView key={currentRoute.precisionWork} id={currentRoute.precisionWork} baselineOnly /> : active === 'precision' ? <PrecisionLocal projects={projects} projectId={project?.project_id}
          projectsChanged={async () => { const result = await api.listProjects(); setProjects(result.projects); return result.projects; }}
          projectSelected={id => { setProjectId(id); localStorage.setItem('phyopt-project', id); }} /> : active === 'sources' ? <SourceLibrary isAdmin={user.role === 'ADMIN'} /> : active === 'models' ? <ModelCenter /> : active === 'machines' ? <MachineAdmin isAdmin={user.role === 'ADMIN'} /> : active === 'tasks' ? <OptRunWorkspace projectId={project?.project_id ?? ''} runId={currentRoute.optRun && currentRoute.optRun !== 'new' && currentRoute.optRun !== 'records' ? currentRoute.optRun : undefined} /> : active === 'overview' ? project ? <ProjectOverview key={project.project_id} project={project} /> : <Empty title="从一个项目开始" description="添加源码项目，选择模型和机器，再准备构建与测试方案。已有 CLI 配置可以直接复用。" action={<button className="primary" onClick={() => setModal('project')}><Icon name="plus" size={17} />添加第一个项目</button>} /> : <><PageHeading title={title} /><Empty title="查看批量优化结果" description="运行状态、函数进度和 phy_agent 输出可在优化任务的运行记录中查看。" action={<button onClick={() => navigate('tasks')}>查看优化任务</button>} /></>}
        </>}
      </Suspense></main><footer>Phytium · 真实硬件，可信结果。</footer>
    </div>
    {notice && <div className={`toast ${notice.bad ? 'bad' : ''}`} role="status"><Icon name={notice.bad ? 'report' : 'check'} size={18} /><span>{notice.text}</span><button aria-label="关闭提示" className="icon-btn" onClick={() => setNotice(null)}><Icon name="close" size={15} /></button></div>}
    {modal === 'project' && <AddProject projects={projects} close={() => setModal(null)} added={p => { setProjects(ps => [...ps.filter(x => x.project_id !== p.project_id), p]); setProjectId(p.project_id); localStorage.setItem('phyopt-project', p.project_id); setModal(null); navigate('overview'); notify('项目已添加。首页将引导你配置模型与机器，再准备测试方案。'); void refresh(); }} />}
    {inspection !== null && <Modal title="源码接入调查 · Draft" wide onClose={() => setInspection(null)}><p className="hint">只读调查结果。草稿仍需人工审阅和目标验证，不能作为已 Qualified 的正式 evaluator。</p><pre className="detail-code">{JSON.stringify(inspection, null, 2)}</pre></Modal>}
  </div>;
}

function PageHeading({ title, subtitle, action }: { title: string; subtitle?: string; action?: React.ReactNode }) { return <div className="page-heading"><div><h1>{title}</h1>{subtitle && <p>{subtitle}</p>}</div>{action}</div>; }
