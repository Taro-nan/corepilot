import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Feedback, Icon, Modal } from '../components';
import { readPromptProjectLocation } from '../../../src/optrun/prompt-location';
import { optApi } from './api';
import { PromptUpload } from './PromptUpload';
import { RunConfig } from './RunConfig';
import { optRunPath, pendingKey } from './state';
import type { NumaInventory, NumaMode, OptUpload, SourceRepository } from './types';

type Catalog = Awaited<ReturnType<typeof optApi.servers>>;
interface PromptDraft { file: File; originalLocation: string }
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function pendingRequest(project: string): string {
  try { return localStorage.getItem(pendingKey(project)) ?? ''; } catch { return ''; }
}

export function OptRunCreate({ projectId }: { projectId: string }) {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [sources, setSources] = useState<SourceRepository[]>([]);
  const [sourcesLoading, setSourcesLoading] = useState(false);
  const [server, setServer] = useState('');
  const [model, setModel] = useState('');
  const [sourceId, setSourceId] = useState('');
  const [branches, setBranches] = useState<string[]>([]);
  const [branch, setBranch] = useState('');
  const [currentBranch, setCurrentBranch] = useState<string | null>(null);
  const [branchLoading, setBranchLoading] = useState(false);
  const [branchError, setBranchError] = useState('');
  const [thinking, setThinking] = useState<'enabled' | 'disabled'>('enabled');
  const [mode, setMode] = useState<NumaMode>('AUTO');
  const [node, setNode] = useState<number | null>(null);
  const [inventory, setInventory] = useState<NumaInventory | null>(null);
  const [numaError, setNumaError] = useState('');
  const [upload, setUpload] = useState<OptUpload | null>(null);
  const [promptDraft, setPromptDraft] = useState<PromptDraft | null>(null);
  const [projectLocation, setProjectLocation] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [pending, setPending] = useState(() => pendingRequest(projectId));
  const [query, setQuery] = useState('');
  const [rawOpen, setRawOpen] = useState(false);
  const [retry, setRetry] = useState(0);
  const catalogRequest = useRef(0);

  useEffect(() => {
    let active = true;
    const read = () => {
      const request = ++catalogRequest.current;
      setLoadError('');
      void optApi.servers().then(result => {
        if (!active || request !== catalogRequest.current) return;
        setCatalog(result);
        setModel(current => result.models.some(item => item.id === current) ? current : result.models[0]?.id || '');
        setServer(current => result.servers.some(item => item.id === current) ? current : result.servers.find(item => item.online)?.id || '');
      }).catch(failure => { if (active && request === catalogRequest.current) setLoadError(message(failure)); });
    };
    const onVisible = () => { if (document.visibilityState === 'visible') read(); };
    read();
    const interval = window.setInterval(onVisible, 10_000);
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [projectId, retry]);

  useEffect(() => {
    setInventory(null);
    setNumaError('');
    if (!server) return;
    const controller = new AbortController();
    void optApi.numa(server, controller.signal).then(result => {
      if (!controller.signal.aborted) setInventory(result);
    }).catch(failure => { if (!controller.signal.aborted) setNumaError(message(failure)); });
    return () => controller.abort();
  }, [server, retry]);

  useEffect(() => {
    let active = true;
    setSources([]);
    if (!server) { setSourceId(''); setSourcesLoading(false); return; }
    setSourcesLoading(true);
    void optApi.sources(server).then(result => {
      if (!active) return;
      setSources(result.sources);
      setSourceId(current => result.sources.some(item => item.source_id === current) ? current : result.sources[0]?.source_id ?? '');
    }).catch(failure => {
      if (!active) return;
      setSources([]);
      setError(message(failure));
    }).finally(() => { if (active) setSourcesLoading(false); });
    return () => { active = false; };
  }, [server, retry]);

  useEffect(() => {
    let active = true;
    setBranches([]);
    setCurrentBranch(null);
    setBranchError('');
    setBranch('');
    setBranchLoading(false);
    if (!sourceId || !server) return;
    setBranchLoading(true);
    void optApi.branches(server, sourceId).then(result => {
      if (!active) return;
      setBranches(result.branches);
      setCurrentBranch(result.current);
      setBranch(result.current && result.branches.includes(result.current) ? result.current : result.branches[0] ?? '');
    }).catch(failure => { if (active) setBranchError(message(failure)); })
      .finally(() => { if (active) setBranchLoading(false); });
    return () => { active = false; };
  }, [sourceId, server]);

  const functions = upload?.functions ?? [];
  const filtered = useMemo(() => functions
    .map((name, index) => ({ name, index }))
    .filter(item => !query.trim() || item.name.toLowerCase().includes(query.trim().toLowerCase())), [functions, query]);

  const selectedNuma = mode === 'AUTO' ? inventory?.recommended ?? null : node;
  const numaReady = !!inventory?.online && selectedNuma !== null
    && inventory.nodes.some(item => item.id === selectedNuma && !item.busy && item.freeMem > 0);
  const selectedSource = sources.find(item => item.source_id === sourceId);
  const sourceProjectRoot = (selectedSource?.repository_root ?? '').replace(/\/+$/, '');
  const normalizedProjectLocation = projectLocation.trim().replace(/\/+$/, '');
  const projectLocationMismatch = !!promptDraft && normalizedProjectLocation !== sourceProjectRoot;
  const matches = !!upload && upload.machine === server && upload.source_id === sourceId
    && upload.project_location.replace(/\/+$/, '') === sourceProjectRoot;
  const ready = !pending && !!server && !!sourceId && !!branch && matches && !promptDraft && !!model && numaReady;
  const missing = !server ? '请选择可用的 Linux 服务器'
    : sourcesLoading ? '正在读取服务器上的源码仓库…'
    : !sources.length ? '当前服务器没有可用源码仓库，请先在「源码与库包」上传'
    : !sourceId ? '请先选择源码仓库'
    : !branch ? '请先选择分支'
    : promptDraft ? (projectLocationMismatch ? '项目位置与当前算法库路径不一致，请先修正。' : '请确认项目位置并上传清单。')
    : upload && !matches ? '清单与当前服务器或源码仓库不一致，请重新上传。'
    : !matches ? '请先上传 prompt.txt'
    : !model ? '请先在模型中心添加模型'
    : !inventory?.online ? (numaError || '无法通过 SSH 连接所选服务器。')
    : !numaReady ? '所选 NUMA 不可用，请更换节点或服务器。'
    : '';
  const hint = pending ? '先核对上次启动请求' : missing || `${functions.length} 个函数 · ${mode === 'AUTO' ? '自动分配节点' : 'NUMA ' + (node ?? '—')}`;
  const sourceDirectory = selectedSource?.repository_root?.replace(/\/+$/, '').split('/').pop()?.toLowerCase() ?? '';
  const today = new Date();
  const dateLabel = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
  const expectedPath = sourceDirectory ? '/home/chenmn/phyopt-work/prompt/' + sourceDirectory + '/' + dateLabel + '/prompt.txt' : '';
  const path = upload && matches ? upload.path : (expectedPath || upload?.path || '/home/chenmn/phyopt-work/prompt/<源码仓库>/<日期>/prompt.txt');
  const fileName = promptDraft?.file.name ?? (upload ? upload.path.split('/').pop() || 'prompt.txt' : 'prompt.txt');

  async function perform(operation: string, work: () => Promise<void>) {
    if (busy) return;
    setBusy(operation);
    setError('');
    try { await work(); }
    catch (failure) { setError(message(failure)); }
    finally { setBusy(''); }
  }

  const clearPrompt = () => {
    setPromptDraft(null);
    setProjectLocation('');
    setUpload(null);
  };

  const changeServer = (next: string) => {
    if (next === server) return;
    setServer(next);
    setMode('AUTO');
    setNode(null);
    setSourceId('');
    setSources([]);
    setBranch('');
    setBranchError('');
    clearPrompt();
    setError('');
  };

  const pickSource = (id: string) => {
    if (id === sourceId) return;
    setSourceId(id);
    setBranch('');
    setBranchError('');
    clearPrompt();
  };

  const chooseUpload = (file: File) => {
    if (!catalog || !server) return;
    if (!sourceId || !selectedSource) { setError('请先选择源码仓库，再上传 prompt.txt。'); return; }
    if (file.name !== 'prompt.txt') { setError('请选择名为 prompt.txt 的文件。'); return; }
    if (file.size > 128 * 1024) { setError('清单不能超过 128 KiB。'); return; }
    setError('');
    void file.text().then(text => {
      const originalLocation = readPromptProjectLocation(text) ?? '';
      setPromptDraft({ file, originalLocation });
      setProjectLocation(originalLocation || sourceProjectRoot);
      setUpload(null);
    }).catch(() => setError('无法读取清单文件。'));
  };

  const uploadPrompt = () => {
    if (!promptDraft || !server || !sourceId || projectLocationMismatch) return;
    void perform('upload', async () => {
      const result = await optApi.upload(server, sourceId, promptDraft.file, projectLocation.trim());
      setUpload(result);
      setProjectLocation(result.project_location);
      setPromptDraft(null);
    });
  };

  const start = () => {
    if (!ready || !upload || !catalog) return;
    void perform('run', async () => {
      const requestId = crypto.randomUUID();
      localStorage.setItem(pendingKey(projectId), requestId);
      setPending(requestId);
      const result = await optApi.start({
        requestId, projectId, machine: server, credentialId: model, sourceId: sourceId || undefined, branch: branch || undefined,
        thinking, numaMode: mode, numaNode: mode === 'MANUAL' ? node : null, path: upload.path, uploadId: upload.uploadId,
      });
      localStorage.removeItem(pendingKey(projectId));
      setPending('');
      window.location.hash = optRunPath(result.run.id);
    });
  };

  const checkPending = () => {
    void perform('check', async () => {
      const result = await optApi.byRequest(pending);
      localStorage.removeItem(pendingKey(projectId));
      setPending('');
      window.location.hash = optRunPath(result.run.id);
    });
  };

  if (!catalog) return <section className="panel">
    <div className="body optrun-empty">
      {loadError ? <><Feedback text={loadError} bad /><button type="button" onClick={() => setRetry(value => value + 1)}>重新读取</button></>
        : <p role="status">正在读取服务器与模型配置…</p>}
    </div>
  </section>;

  return <>
    {pending && <div className="notice warn" role="status">
      <Icon name="clock" size={18} />
      <span>上次启动请求尚未确认，请先核对原请求。</span>
      <button type="button" className="link" disabled={!!busy} onClick={checkPending}>
        <Icon name="reload" size={16} />核对运行
      </button>
    </div>}
    <div className="split">
      <section className="panel files">
        <div className="heading">
          <h2><Icon name="list" />函数清单 <span className="count">{functions.length}</span></h2>
          <button type="button" className="link" disabled={!upload} onClick={() => setRawOpen(true)}>
            <Icon name="file" size={17} />查看原文
          </button>
        </div>
        <div className="pad">
          <PromptUpload disabled={!!pending || !!busy || !server || !sourceId} busy={busy === 'upload'} uploaded={matches}
            pending={!!promptDraft} mismatch={!!upload && !matches} fileName={fileName} count={functions.length}
            hint={!server ? '先选择执行服务器' : !sourceId ? '先选择源码仓库' : undefined} choose={chooseUpload} />
          {promptDraft && <div className="project-location">
            <div className="field-title">
              <span>项目位置</span>
              <button type="button" className="link" disabled={!!pending || !!busy} onClick={() => setProjectLocation(sourceProjectRoot)}>
                <Icon name="folder" size={15} />使用当前算法库路径
              </button>
            </div>
            <input aria-label="项目位置" value={projectLocation} placeholder={sourceProjectRoot} disabled={!!pending || !!busy}
              onChange={event => setProjectLocation(event.target.value)} />
            {!promptDraft.originalLocation && <small>文件中未找到“项目位置”，上传时会补上当前算法库路径。</small>}
            {promptDraft.originalLocation && promptDraft.originalLocation !== sourceProjectRoot
              && <small>文件原值：{promptDraft.originalLocation}</small>}
            <small>当前算法库路径：{sourceProjectRoot || '—'}</small>
            {projectLocationMismatch && <div className="field-note">项目位置必须与当前算法库路径一致才能上传。</div>}
            <div className="project-location-actions">
              <button type="button" className="primary" disabled={!!pending || !!busy || projectLocationMismatch} onClick={uploadPrompt}>
                <Icon name="upload" size={16} />{busy === 'upload' ? '正在上传…' : '上传并解析清单'}
              </button>
            </div>
          </div>}
          {upload && matches && <div className="project-location-saved"><span>项目位置</span><code>{upload.project_location}</code></div>}
          <div className="search">
            <Icon name="search" size={18} />
            <input type="search" aria-label="搜索函数名" placeholder="搜索函数名" value={query} onChange={event => setQuery(event.target.value)} />
          </div>
          {upload && filtered.length > 0 && <ol className="functions" tabIndex={0}>
            {filtered.map(item => <li key={item.name}>
              <span>{String(item.index + 1).padStart(2, '0')}</span><code>{item.name}</code>
            </li>)}
          </ol>}
          {upload && filtered.length === 0 && <div className="empty">
            <Icon name="search" size={26} /><b>没有匹配的函数</b><span>换个关键字试试。</span>
          </div>}
          {!upload && <div className="empty">
            <Icon name="file" size={28} /><b>尚未上传函数清单</b><span>选择 prompt.txt 后在这里查看函数。</span>
          </div>}
        </div>
      </section>
      <RunConfig servers={catalog.servers} server={server} changeServer={changeServer}
        inventory={inventory} numaError={numaError} mode={mode}
        chooseAuto={() => { setMode('AUTO'); setNode(null); }} chooseNode={id => { setMode('MANUAL'); setNode(id); }} node={node}
        sources={sources} sourcesLoading={sourcesLoading} sourceId={sourceId} pickSource={pickSource}
        branch={branch} branches={branches} currentBranch={currentBranch} branchLoading={branchLoading}
        branchError={branchError} changeBranch={setBranch}
        models={catalog.models} model={model} changeModel={setModel}
        thinking={thinking} toggleThinking={() => setThinking(value => value === 'enabled' ? 'disabled' : 'enabled')}
        locked={!!pending} busy={busy}
        error={error} action="启动优化" onAction={start} ready={ready} hint={hint} count={functions.length} path={path} />
    </div>
    {rawOpen && <Modal title="prompt.txt" wide onClose={() => setRawOpen(false)}>
      <pre className="optrun-raw" tabIndex={0}>{upload?.text ?? '原始文件内容暂不可用。'}</pre>
    </Modal>}
  </>;
}
