import React, { useEffect, useMemo, useState } from 'react';
import { Feedback, Icon, Modal } from '../components';
import { sourceLibraryApi, type LibraryAsset, type SourceRepository } from './api';
import { SourceRepoDialog } from './SourceRepoDialog';
import { AssetUpload } from './AssetUpload';
import './source-library.css';

type Detail = { kind: 'source'; id: string } | { kind: 'asset'; id: string } | null;
type Tab = 'sources' | 'assets';
const TONES = ['blue', 'violet', 'mint', 'gold'];

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  const now = new Date();
  return date.getFullYear() === now.getFullYear()
    ? pad(date.getMonth() + 1) + '-' + pad(date.getDate())
    : date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return bytes + ' B';
}

export function SourceLibrary({ isAdmin }: { isAdmin: boolean }) {
  const [tab, setTab] = useState<Tab>('sources');
  const [sources, setSources] = useState<SourceRepository[]>([]);
  const [removedSources, setRemovedSources] = useState<SourceRepository[]>([]);
  const [showRemoved, setShowRemoved] = useState(false);
  const [assets, setAssets] = useState<LibraryAsset[]>([]);
  const [query, setQuery] = useState('');
  const [arch, setArch] = useState('all');
  const [detail, setDetail] = useState<Detail>(null);
  const [dialog, setDialog] = useState<'source' | 'asset' | null>(null);
  const [error, setError] = useState('');
  const [modalError, setModalError] = useState('');
  const [busy, setBusy] = useState('');
  const [fetchedSource, setFetchedSource] = useState<SourceRepository | null>(null);
  const [sourceLoading, setSourceLoading] = useState(false);
  const [sourceError, setSourceError] = useState('');

  async function load() {
    try {
      const [sourceResult, assetResult, removedResult] = await Promise.all([
        sourceLibraryApi.sources(),
        sourceLibraryApi.assets(),
        isAdmin ? sourceLibraryApi.removedSources() : Promise.resolve({ sources: [] as SourceRepository[] }),
      ]);
      setSources(sourceResult.sources);
      setRemovedSources(removedResult.sources);
      setAssets(assetResult.assets);
      setError('');
      setDetail(current => {
        if (!current) return null;
        const exists = current.kind === 'source'
          ? sourceResult.sources.some(item => item.source_id === current.id)
          : assetResult.assets.some(item => item.asset_id === current.id);
        return exists ? current : null;
      });
    } catch (failure) { setError((failure as Error).message); }
  }

  useEffect(() => { void load(); }, []);

  useEffect(() => {
    if (detail?.kind !== 'source') { setFetchedSource(null); setSourceLoading(false); setSourceError(''); return; }
    let active = true;
    setFetchedSource(null); setSourceLoading(true); setSourceError('');
    void sourceLibraryApi.source(detail.id).then(result => { if (active) setFetchedSource(result.source); })
      .catch(failure => { if (active) setSourceError((failure as Error).message); })
      .finally(() => { if (active) setSourceLoading(false); });
    return () => { active = false; };
  }, [detail]);

  const architectures = useMemo(() => [...new Set(assets.map(item => item.architecture).filter((value): value is string => !!value?.trim()))].sort(), [assets]);
  const term = query.trim().toLowerCase();
  const shownSources = sources.filter(item => !term || [item.name, item.repository_root, item.machine_name ?? '', item.branch ?? '', item.commit ?? ''].join(' ').toLowerCase().includes(term));
  const shownRemoved = removedSources.filter(item => !term || [item.name, item.repository_root, item.machine_name ?? ''].join(' ').toLowerCase().includes(term));
  const sourceRows = showRemoved ? shownRemoved : shownSources;
  const shownAssets = assets.filter(item => (arch === 'all' || item.architecture === arch)
    && (!term || [item.name, item.version, item.category ?? '', item.architecture ?? '', item.machine_name ?? ''].join(' ').toLowerCase().includes(term)));
  const source = detail?.kind === 'source' ? sources.find(item => item.source_id === detail.id) ?? null : null;
  const sourceView = detail?.kind === 'source' && fetchedSource?.source_id === detail.id ? fetchedSource : source;
  const asset = detail?.kind === 'asset' ? assets.find(item => item.asset_id === detail.id) ?? null : null;

  async function removeSource(id: string) {
    if (!window.confirm('移除源码仓库？之后可在「已移除」中恢复；服务器上的目录不会删除。')) return;
    setBusy('remove:' + id); setModalError(''); setError('');
    try { await sourceLibraryApi.removeSource(id); setDetail(null); await load(); }
    catch (failure) { setModalError((failure as Error).message); }
    finally { setBusy(''); }
  }

  async function restoreSource(id: string) {
    setBusy('restore:' + id); setError('');
    try { await sourceLibraryApi.restoreSource(id); await load(); }
    catch (failure) { setError((failure as Error).message); }
    finally { setBusy(''); }
  }

  async function removeAsset(id: string) {
    if (!window.confirm('删除库包？会同时清空磁盘目录，不能恢复。')) return;
    setBusy('remove:' + id); setModalError(''); setError('');
    try { await sourceLibraryApi.removeAsset(id); setDetail(null); await load(); }
    catch (failure) { setModalError((failure as Error).message); }
    finally { setBusy(''); }
  }

  async function refreshAfterDialog() { setDialog(null); await load(); }

  return <div className="sl-v2">
    <div className="page-head">
      <div className="row"><h1>源码与库包</h1></div>
    </div>
    <div className="tabs" role="tablist" aria-label="源码与库包">
      <button type="button" role="tab" aria-selected={tab === 'sources'} className={tab === 'sources' ? 'selected' : ''} onClick={() => setTab('sources')}>源码仓库</button>
      <button type="button" role="tab" aria-selected={tab === 'assets'} className={tab === 'assets' ? 'selected' : ''} onClick={() => setTab('assets')}>二进制库包</button>
    </div>
    {error && <Feedback text={error} bad />}
    <div className="tools">
      <label className="search">
        <Icon name="search" size={18} />
        <input type="search" aria-label="搜索源码仓库或库包" placeholder={tab === 'sources' ? (showRemoved ? '搜索已移除仓库' : '搜索仓库名称或目录') : '搜索库包名称或架构'}
          value={query} onChange={event => setQuery(event.target.value)} />
      </label>
      {isAdmin && tab === 'sources' && <button type="button" className={'removed-toggle' + (showRemoved ? ' active' : '')} aria-pressed={showRemoved}
        onClick={() => setShowRemoved(value => !value)}>{showRemoved ? '返回源码仓库' : '已移除 ' + removedSources.length}</button>}
      {tab === 'assets' && <span className="select sl-arch">
        <select aria-label="筛选架构" value={arch} onChange={event => setArch(event.target.value)}>
          <option value="all">全部架构</option>
          {architectures.map(value => <option key={value} value={value}>{value}</option>)}
        </select><Icon name="down" size={16} />
      </span>}
      <div className="grow" />
      {isAdmin && tab === 'sources' && !showRemoved && <button type="button" className="primary" onClick={() => setDialog('source')}><Icon name="plus" size={17} />添加源码仓库</button>}
      {isAdmin && tab === 'assets' && <button type="button" className="primary" onClick={() => setDialog('asset')}><Icon name="upload" size={17} />上传库包</button>}
    </div>
    <section className="panel catalog">
      <div className="heading">
        <h2><Icon name={tab === 'sources' ? 'folder' : 'box'} />{tab === 'sources' ? (showRemoved ? '已移除的源码仓库' : '源码仓库') : '二进制库包'} <span className="count">{tab === 'sources' ? (showRemoved ? removedSources.length : sources.length) : assets.length}</span></h2>
      </div>
      {tab === 'sources' && sourceRows.map((item, index) => {
        const tone = TONES[index % TONES.length];
        const removed = showRemoved;
        return <article className={'asset-row' + (removed ? ' is-removed' : '')} key={item.source_id}>
          <div className="asset-title">
            <div className={'art ' + tone} aria-hidden="true"><Icon name="folder" size={22} /></div>
            <div>
              <h3>{item.name}{removed && <span className="tag quiet">已移除</span>}</h3>
              <small title={item.repository_root}>{item.repository_root}</small>
            </div>
          </div>
          <div className="branch"><Icon name="server" size={17} /><span>{item.machine_name ?? '本机'}</span>{item.branch && <code title={item.branch}>{item.branch}</code>}{!item.branch && item.commit && <code title={item.commit}>{item.commit.slice(0, 7)}</code>}</div>
          <small>{removed && item.removed_at ? '移除于 ' + formatDate(item.removed_at) : formatDate(item.created_at)}</small>
          <div className="row">
            {removed
              ? <button type="button" className="link" disabled={!!busy} onClick={() => void restoreSource(item.source_id)}>恢复</button>
              : <button type="button" className="link" onClick={() => { setModalError(''); setDetail({ kind: 'source', id: item.source_id }); }}>详情<Icon name="arrow" size={14} /></button>}
          </div>
        </article>;
      })}
      {tab === 'assets' && shownAssets.map((item, index) => {
        const tone = TONES[index % TONES.length];
        return <article className="asset-row" key={item.asset_id}>
          <div className="asset-title">
            <div className={'art ' + tone} aria-hidden="true"><Icon name="box" size={22} /></div>
            <div>
              <h3>{item.name}<span className="tag quiet">{item.version}</span></h3>
              <small>{item.file_count} 个文件 · {formatBytes(item.bytes)}{item.machine_name ? ' · ' + item.machine_name : ''}</small>
            </div>
          </div>
          <div className="branch"><Icon name="chip" size={17} /><span>{item.architecture ?? '—'}</span><code>{item.category ?? '未分类'}</code></div>
          <small>{formatDate(item.created_at)}</small>
          <div className="row">
            <button type="button" className="link" onClick={() => { setModalError(''); setDetail({ kind: 'asset', id: item.asset_id }); }}>详情<Icon name="arrow" size={14} /></button>
          </div>
        </article>;
      })}
      {((tab === 'sources' && sourceRows.length === 0) || (tab === 'assets' && shownAssets.length === 0)) && <div className="empty">
        <Icon name={tab === 'sources' ? 'folder' : 'box'} size={28} />
        <b>{tab === 'sources'
          ? (showRemoved ? (removedSources.length ? '没有匹配的已移除仓库' : '没有已移除的源码仓库') : (sources.length ? '没有匹配的源码仓库' : '还没有源码仓库'))
          : (assets.length ? '没有符合条件的库包' : '还没有二进制库包')}</b>
        <span>{tab === 'sources'
          ? (showRemoved ? '移除后的源码仓库会出现在这里，可随时恢复。' : (isAdmin ? '点击「添加源码仓库」上传本地 Git 仓库。' : '由管理员维护源码仓库。'))
          : (isAdmin ? '点击「上传库包」添加二进制库包。' : '由管理员维护二进制库包。')}</span>
      </div>}
    </section>

    {dialog === 'source' && <SourceRepoDialog close={() => setDialog(null)} done={refreshAfterDialog} />}
    {dialog === 'asset' && <AssetUpload close={() => setDialog(null)} done={refreshAfterDialog} />}

    {detail?.kind === 'source' && sourceView && <Modal title="仓库详情" onClose={() => setDetail(null)}
      footer={isAdmin ? <button type="button" className="negative" disabled={!!busy} onClick={() => void removeSource(sourceView.source_id)}>移除</button> : undefined}>
      <div className="sl-detail">
        <div className="subject">
          <div className="art blue" aria-hidden="true"><Icon name="folder" size={30} /></div>
          <div><h3>{sourceView.name}</h3><small>{sourceView.repository_root}</small></div>
        </div>
        <dl className="params">
          <div>所属机器<span>{sourceView.machine_name ?? '本机'}</span></div>
          <div>仓库目录<span>{sourceView.repository_root}</span></div>
          <div>当前分支<span>{sourceLoading ? '读取中…' : (sourceError ? '读取失败' : sourceView.branch ?? '—')}</span></div>
          <div>当前提交<span>{sourceLoading ? '读取中…' : (sourceError ? '读取失败' : <code>{sourceView.commit ?? '—'}</code>)}</span></div>
          <div>登记时间<span>{new Date(sourceView.created_at).toLocaleString('zh-CN', { hour12: false })}</span></div>
        </dl>
        {sourceError && <Feedback text={sourceError} bad />}
        {modalError && <Feedback text={modalError} bad />}
      </div>
    </Modal>}

    {detail?.kind === 'asset' && asset && <Modal title="库包详情" wide onClose={() => setDetail(null)}
      footer={isAdmin ? <button type="button" className="negative" disabled={!!busy} onClick={() => void removeAsset(asset.asset_id)}>删除</button> : undefined}>
      <div className="sl-detail">
        <div className="subject">
          <div className="art violet" aria-hidden="true"><Icon name="box" size={30} /></div>
          <div><h3>{asset.name} · {asset.version}</h3><small>{asset.architecture ?? '未记录架构'} · {formatBytes(asset.bytes)}</small></div>
        </div>
        <dl className="params">
          <div>所属机器<span>{asset.machine_name ?? '本机'}</span></div>
          {asset.repository_root && <div>库包目录<span>{asset.repository_root}</span></div>}
          <div>架构<span>{asset.architecture ?? '—'}</span></div>
          <div>类别<span>{asset.category ?? '—'}</span></div>
          <div>文件<span>{asset.file_count} 个 · {formatBytes(asset.bytes)}</span></div>
          <div>依赖<span>{asset.needed.length ? asset.needed.join(' · ') : '—'}</span></div>
          <div>SHA-256<span title={asset.sha256 ?? ''}>{asset.sha256 ?? '—'}</span></div>
          <div>上传时间<span>{new Date(asset.created_at).toLocaleString('zh-CN', { hour12: false })}</span></div>
        </dl>
        {modalError && <Feedback text={modalError} bad />}
      </div>
    </Modal>}
  </div>;
}
