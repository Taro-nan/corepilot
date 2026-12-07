import React, { useEffect, useId, useRef, useState } from 'react';
import type { ProjectRecord } from '../../../src/contracts/project';
import type { TestingAsset } from '../../../src/contracts/testing';
import { request } from '../api';
import { Feedback, Field, Modal } from '../components';

type Item = { id: string; name: string; type: 'project' | 'asset'; category?: string; archived?: boolean; location: string };

function CategoryEditor({ item, busy, save }: { item: Item; busy: boolean; save: (category: string) => void }) {
  const [value, setValue] = useState(item.category ?? '');
  useEffect(() => setValue(item.category ?? ''), [item.category]);
  return <div className="input-button">
    <input aria-label={`${item.name} 类别`} list="precision-manage-categories" value={value} onChange={event => setValue(event.target.value)} placeholder="填写类别" disabled={busy || item.archived} />
    <button type="button" disabled={busy || !!item.archived || !value.trim() || value.trim() === (item.category ?? '')} onClick={() => save(value.trim())}>保存</button>
  </div>;
}

function RenameAssetDialog({ item, close, saved }: { item: Item; close: () => void; saved: (asset: TestingAsset) => void }) {
  const [name, setName] = useState(item.name);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const formId = useId();
  const nextName = name.trim();
  const canSave = !saving && !!nextName && nextName !== item.name;
  useEffect(() => { input.current?.focus(); input.current?.select(); }, []);

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave) return;
    setSaving(true); setError('');
    try {
      const { asset } = await request<{ asset: TestingAsset }>(`/v1/testing-assets/${encodeURIComponent(item.id)}/name`, 'PUT', { name: nextName });
      saved(asset);
    } catch (failure) {
      const reason = failure as Error & { code?: string };
      if (reason.code === 'TEST_ASSET_DUPLICATE') setError('已有同名同版本的库包，请换一个名称。');
      else if (reason.code === 'TESTING_NOT_FOUND') setError('该库包已不存在，请关闭窗口后重开管理列表。');
      else if (reason.code === 'NOT_FOUND') setError('当前后台缺少库包改名接口，请刷新页面并核对后台版本。');
      else if (failure instanceof TypeError || failure instanceof SyntaxError || reason.name === 'TimeoutError') setError('暂时无法确认保存结果，请重试。');
      else setError(reason.message);
      setSaving(false);
    }
  }

  return <Modal title="重命名库包" onClose={() => { if (!saving) close(); }} footer={<div className="composer-actions">
    <button type="button" disabled={saving} onClick={close}>取消</button>
    <button type="submit" form={formId} className="primary" disabled={!canSave}>{saving ? '正在保存…' : '保存名称'}</button>
  </div>}>
    <form id={formId} onSubmit={save}>
      <Field label="库包名称"><input ref={input} value={name} onChange={event => { setName(event.target.value); setError(''); }} maxLength={160} disabled={saving} /></Field>
      {error && <Feedback text={error} bad />}
    </form>
  </Modal>;
}

export function PrecisionAssetsManager({ close, changed, renamed }: { close: () => void; changed: () => Promise<void>; renamed: (asset: TestingAsset) => void }) {
  const [items, setItems] = useState<Item[]>([]);
  const [rename, setRename] = useState<Item | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const load = async () => {
    const [projects, assets] = await Promise.all([
      request<{ projects: ProjectRecord[] }>('/v1/projects?include_archived=true'),
      request<{ assets: TestingAsset[] }>('/v1/testing-assets?include_archived=true'),
    ]);
    setItems([
      ...projects.projects.map(project => ({ id: project.project_id, name: project.name, type: 'project' as const, category: project.category, archived: project.archived, location: project.repository_root })),
      ...assets.assets.map(asset => ({ id: asset.asset_id, name: asset.name, type: 'asset' as const, category: asset.category, archived: asset.archived, location: asset.entry_path ?? '' })),
    ]);
  };
  useEffect(() => { void load().catch(failure => setError(failure.message)); }, []);
  const categories = [...new Set(items.map(item => item.category?.trim()).filter((value): value is string => !!value))];
  const nameSaved = (asset: TestingAsset) => {
    setItems(current => current.map(item => item.type === 'asset' && item.id === asset.asset_id ? { ...item, name: asset.name } : item));
    renamed(asset);
    setRename(null);
    setNotice(`库包名称已更新为“${asset.name}”。`);
  };
  const updateCategory = async (item: Item, category: string) => {
    setBusy(true); setError(''); setNotice('');
    try {
      const base = item.type === 'project' ? '/v1/projects/' : '/v1/testing-assets/';
      await request(base + encodeURIComponent(item.id) + '/category', 'PUT', { category });
      await Promise.all([load(), changed()]);
    } catch (failure) { setError((failure as Error).message); }
    finally { setBusy(false); }
  };
  const permanentlyDelete = async (item: Item) => {
    const impact = item.type === 'project'
      ? '只删除 CorePilot 中的源码登记，保留电脑上的原始源码目录。'
      : '将永久删除 CorePilot 保存的库包文件及其登记，无法恢复。';
    if (!window.confirm(`确定删除“${item.name}”？\n${impact}\n请先确认相关任务已结束。`)) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const base = item.type === 'project' ? '/v1/projects/' : '/v1/testing-assets/';
      // The legacy DELETE endpoint only archives. The permanent endpoint must
      // explicitly confirm the same object was removed before refreshing.
      const result = await request<{ permanent?: boolean; deleted_id?: string }>(base + encodeURIComponent(item.id) + '/permanent', 'DELETE');
      if (result.permanent !== true || result.deleted_id !== item.id) throw new Error('后台未确认永久删除，结果需要核对。');
      await Promise.all([load(), changed()]);
    } catch (failure) {
      const error = failure as Error & { status?: number };
      setError(error.status === 404 || error.status === 405
        ? '当前后台不支持永久删除，未执行删除；请升级后台后重试。'
        : error.message);
    } finally { setBusy(false); }
  };
  return <><Modal title="管理源码和库包" wide className="precision-assets-manager" onClose={() => { if (!busy) close(); }} footer={<div className="composer-actions"><button type="button" disabled={busy} onClick={close}>关闭</button></div>}>
    <p className="hint">删除源码只移除登记，保留原始源码目录；删除库包会同时删除库包文件和登记，无法恢复。</p>
    {notice && <Feedback text={notice} />}
    <datalist id="precision-manage-categories">{categories.map(category => <option key={category} value={category} />)}</datalist>
    <div className="table-scroll"><table>
      <thead><tr><th>名称</th><th>类型</th><th>类别</th><th>操作</th></tr></thead>
      <tbody>{items.map(item => <tr key={`${item.type}:${item.id}`}>
        <td><strong>{item.name}</strong>{item.archived && <small>（历史记录）</small>}<small>{item.location}</small></td>
        <td>{item.type === 'project' ? '源码' : '库包'}</td>
        <td><CategoryEditor key={`${item.type}:${item.id}`} item={item} busy={busy} save={category => void updateCategory(item, category)} /></td>
        <td><div className="input-button">
          {item.type === 'asset' && <button type="button" className="text-btn" disabled={busy} onClick={() => { setError(''); setNotice(''); setRename(item); }}>重命名</button>}
          <button type="button" disabled={busy} onClick={() => void permanentlyDelete(item)}>删除</button>
        </div></td>
      </tr>)}</tbody>
    </table></div>
    {error && <Feedback text={error} bad />}
  </Modal>{rename && <RenameAssetDialog item={rename} close={() => setRename(null)} saved={nameSaved} />}</>;
}
