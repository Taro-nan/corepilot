import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Feedback, Icon, Modal } from '../components';
import { modelApi, type ModelRecord, type ModelSource } from './api';
import { brandIcon } from '../model/brandIcons';
import './model-center.css';

const FALLBACK: ModelSource[] = [{ id: 'deepseek', label: 'DeepSeek - 深度求索', endpoint: 'https://api.deepseek.com/v1' }];

function hostOf(endpoint: string): string {
  return endpoint.replace(/^https?:\/\//, '').replace(/\/+$/, '');
}

function sourceOf(sources: ModelSource[], endpoint: string): ModelSource | undefined {
  const key = endpoint.replace(/\/+$/, '');
  return sources.find(item => item.endpoint && item.endpoint.replace(/\/+$/, '') === key);
}

function brandOf(source?: ModelSource): string {
  return source ? source.label.split(/\s+-\s+/)[0] || source.label : '自定义';
}

function when(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { hour12: false });
}

interface FormState { source: string; endpoint: string; model_id: string; api_key: string }

export function ModelCenter() {
  const [models, setModels] = useState<ModelRecord[]>([]);
  const [sources, setSources] = useState<ModelSource[]>(FALLBACK);
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<ModelRecord | 'new' | null>(null);
  const [form, setForm] = useState<FormState>({ source: 'deepseek', endpoint: '', model_id: '', api_key: '' });
  const [modelIds, setModelIds] = useState<string[]>([]);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const modelPickRef = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState('');
  const [pageError, setPageError] = useState('');
  const [pageNotice, setPageNotice] = useState('');
  const [formError, setFormError] = useState('');
  const [formNotice, setFormNotice] = useState('');

  useEffect(() => {
    void modelApi.list().then(result => setModels(result.models)).catch(failure => setPageError((failure as Error).message));
    void modelApi.sources().then(result => { if (result.sources.length) setSources(result.sources); }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!modelMenuOpen) return;
    const handleOutside = (event: MouseEvent) => {
      if (!modelPickRef.current?.contains(event.target as Node)) setModelMenuOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [modelMenuOpen]);

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    return models.filter(model => !term || model.model_id.toLowerCase().includes(term) || model.endpoint.toLowerCase().includes(term));
  }, [models, query]);

  function openAdd() {
    const first = sources[0];
    setEditing('new');
    setForm({ source: first?.id ?? 'custom', endpoint: first?.endpoint ?? '', model_id: '', api_key: '' });
    setModelIds([]); setModelMenuOpen(false); setFormError(''); setFormNotice('');
  }

  function openEdit(model: ModelRecord) {
    const found = sourceOf(sources, model.endpoint);
    setEditing(model);
    setForm({ source: found?.id ?? 'custom', endpoint: model.endpoint, model_id: model.model_id, api_key: '' });
    setModelIds([]); setModelMenuOpen(false); setFormError(''); setFormNotice('');
  }

  function close() { if (!busy) setEditing(null); }

  function pickSource(id: string) {
    const found = sources.find(item => item.id === id);
    setForm(current => ({ ...current, source: id, endpoint: found?.endpoint ?? (id === 'custom' ? '' : current.endpoint) }));
    setModelIds([]); setModelMenuOpen(false);
  }

  async function discoverModels() {
    const key = form.api_key.trim() || (editing && editing !== 'new' ? editing.api_key : '');
    if (!form.endpoint.trim()) { setFormError('请先填写服务地址。'); return; }
    if (!key) { setFormError('请先填写 API Key。'); return; }
    setBusy('discover'); setModelMenuOpen(false); setFormError(''); setFormNotice('');
    try {
      const result = await modelApi.discover({ endpoint: form.endpoint.trim(), api_key: key });
      setModelIds(result.models);
      // 读取后清空旧值（只有一个模型时才自动填入），避免下拉被旧值过滤成一个选项。
      setForm(current => ({ ...current, model_id: result.models.length === 1 ? result.models[0] : '' }));
      setModelMenuOpen(result.models.length > 0);
      setFormNotice(result.models.length ? `已读取 ${result.models.length} 个模型。` : '该服务商没有返回可用模型。');
    } catch (failure) { setFormError((failure as Error).message); }
    finally { setBusy(''); }
  }

  async function save() {
    if (!form.endpoint.trim() || !form.model_id.trim()) { setFormError('请填写服务地址和模型 ID。'); return; }
    if (editing === 'new' && !form.api_key.trim()) { setFormError('请填写 API Key。'); return; }
    setBusy('save'); setFormError(''); setFormNotice('');
    try {
      if (editing === 'new') {
        const result = await modelApi.save({ endpoint: form.endpoint.trim(), model_id: form.model_id.trim(), api_key: form.api_key.trim() });
        setModels(current => [result.model, ...current]);
        setPageNotice('模型配置已保存。');
      } else if (editing) {
        const patch: { endpoint: string; model_id: string; api_key?: string } = { endpoint: form.endpoint.trim(), model_id: form.model_id.trim() };
        if (form.api_key.trim()) patch.api_key = form.api_key.trim();
        const result = await modelApi.update(editing.id, patch);
        setModels(current => current.map(item => item.id === result.model.id ? result.model : item));
        setPageNotice('模型配置已更新。');
      }
      setEditing(null);
    } catch (failure) { setFormError((failure as Error).message); }
    finally { setBusy(''); }
  }

  async function removeCurrent() {
    if (!editing || editing === 'new') return;
    if (!window.confirm('删除该模型配置？已保存的 API Key 也会删除。')) return;
    setBusy('remove'); setFormError('');
    try {
      await modelApi.remove(editing.id);
      setModels(current => current.filter(item => item.id !== editing.id));
      setPageNotice('模型配置已删除。');
      setEditing(null);
    } catch (failure) { setFormError((failure as Error).message); }
    finally { setBusy(''); }
  }

  async function testModel(model: ModelRecord) {
    setBusy('test:' + model.id); setPageError(''); setPageNotice('');
    try {
      const result = await modelApi.discover({ endpoint: model.endpoint, api_key: model.api_key });
      setPageNotice(`${model.model_id} 连接正常，发现 ${result.models.length} 个可用模型。`);
    } catch (failure) { setPageError(`${model.model_id} 连接失败：${(failure as Error).message}`); }
    finally { setBusy(''); }
  }

  return <div className="mc-v2">
    <div className="page-head">
      <div className="row"><h1>模型中心</h1></div>
      <button type="button" className="primary" onClick={openAdd}><Icon name="plus" size={17} />添加模型</button>
    </div>
    <div className="tools">
      <label className="search"><Icon name="search" size={18} />
        <input type="search" aria-label="搜索模型名称或 ID" placeholder="搜索模型名称或 ID" value={query} onChange={event => setQuery(event.target.value)} />
      </label>
      <span className="muted">共 {models.length} 个模型</span>
    </div>
    {pageError && <Feedback text={pageError} bad />}
    {pageNotice && <Feedback text={pageNotice} />}
    {models.length === 0
      ? <section className="panel"><div className="empty"><Icon name="box" size={28} /><b>尚未配置模型</b><span>添加模型服务和 API Key 后即可在源码优化、精度对比中使用。</span></div></section>
      : filtered.length === 0
        ? <section className="panel"><div className="empty"><Icon name="search" size={28} /><b>没有匹配的模型</b><span>换个关键字试试。</span></div></section>
        : <div className="cards">{filtered.map(model => {
          const source = sourceOf(sources, model.endpoint);
          const brand = brandOf(source);
          const testing = busy === 'test:' + model.id;
          return <article className="panel model-card" key={model.id}>
            <div className="model-top">
              <div className="logo" aria-hidden="true"><img src={brandIcon(source?.id)} alt="" /></div>
              <span className="brand-name">{brand}</span>
            </div>
            <h2 title={model.model_id}>{model.model_id}</h2>
            <code title={model.id}>#{model.id.slice(0, 8)}</code>
            <div className="params">
              <div>服务地址 <span title={model.endpoint}>{hostOf(model.endpoint)}</span></div>
              <div>API Key <span>•••• ••••</span></div>
              <div>更新时间 <span>{when(model.updated_at)}</span></div>
            </div>
            <footer>
              <button type="button" className="link" disabled={!!busy} onClick={() => void testModel(model)}>
                <Icon name="pulse" size={16} />{testing ? '测试中…' : '测试连接'}
              </button>
              <button type="button" className="mc-config" onClick={() => openEdit(model)}><Icon name="settings" size={16} />配置</button>
            </footer>
          </article>;
        })}</div>}

    {editing && <Modal title={editing === 'new' ? '添加模型' : '模型配置'} onClose={close}
      footer={<>
        {editing !== 'new' && <button type="button" className="negative mc-remove" disabled={!!busy} onClick={() => void removeCurrent()}>删除</button>}
        <button type="button" onClick={close} disabled={!!busy}>取消</button>
        <button type="button" className="primary" disabled={!form.endpoint.trim() || !form.model_id.trim() || (editing === 'new' && !form.api_key.trim()) || !!busy} onClick={() => void save()}>
          {busy === 'save' ? '正在保存…' : '保存配置'}
        </button>
      </>}>
      <div className="mc-form">
        <label className="mc-field"><span>模型来源</span><span className="mc-select">
          <select aria-label="模型来源" value={form.source} disabled={!!busy} onChange={event => pickSource(event.target.value)}>
            {sources.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select><Icon name="down" size={16} />
        </span></label>
        <label className="mc-field"><span>服务地址</span>
          <input value={form.endpoint} placeholder="https://api.deepseek.com/v1" autoComplete="off" disabled={!!busy}
            onChange={event => setForm(current => ({ ...current, endpoint: event.target.value }))} /></label>
        <label className="mc-field"><span>API Key</span>
          <input type="password" value={form.api_key} placeholder={editing === 'new' ? 'sk-...' : '留空则保持当前 API Key'} autoComplete="off" disabled={!!busy}
            onChange={event => setForm(current => ({ ...current, api_key: event.target.value }))} /></label>
        {(() => { const source = sources.find(item => item.id === form.source); return source?.developerUrl
          ? <p className="mc-hint">获取密钥：<a href={source.developerUrl} target="_blank" rel="noreferrer">前往服务商控制台</a></p> : null; })()}
        <div className="mc-field"><span>模型 ID</span>
          <div className="mc-id-row">
            <div className="mc-id-box" ref={modelPickRef}>
              <input aria-label="模型 ID" value={form.model_id} placeholder="例如 deepseek-chat" autoComplete="off" disabled={!!busy}
                aria-expanded={modelMenuOpen && modelIds.length > 0}
                onFocus={() => { if (modelIds.length) setModelMenuOpen(true); }}
                onClick={() => { if (modelIds.length) setModelMenuOpen(true); }}
                onChange={event => {
                  setForm(current => ({ ...current, model_id: event.target.value }));
                  if (modelIds.length) setModelMenuOpen(true);
                }} />
              {modelIds.length > 0 && <Icon name="down" size={16} />}
              {modelMenuOpen && modelIds.length > 0 && <div className="mc-id-menu" role="listbox" aria-label="模型 ID 列表">
                {modelIds.map(id => <button type="button" key={id} role="option" aria-selected={form.model_id === id}
                  onClick={() => { setForm(current => ({ ...current, model_id: id })); setModelMenuOpen(false); }}>
                  <span>{id}</span>{form.model_id === id && <Icon name="check" size={15} />}
                </button>)}
              </div>}
            </div>
            <button type="button" disabled={!!busy || !form.endpoint.trim()} onClick={() => void discoverModels()}>
              {busy === 'discover' ? '读取中…' : '读取模型列表'}
            </button>
          </div>
          {modelIds.length > 0 && <small className="mc-id-hint">已从服务商读取 {modelIds.length} 个模型。</small>}
        </div>
        {formError && <Feedback text={formError} bad />}
        {formNotice && <Feedback text={formNotice} />}
      </div>
    </Modal>}
  </div>;
}
