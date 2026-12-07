import React, { useState } from 'react';
import type { TestingAsset } from '../../../src/contracts/testing';
import { api } from '../api';
import { Feedback, Field, Modal } from '../components';

interface UploadFile { file: File; path: string }
const libraryFile = /\.(?:so(?:\.[A-Za-z0-9_.+-]+)?|dll|a|lib)$/i;

export function TestingAssetUpload({ close, added, categories = [], initialCategory = '' }: { close: () => void; added: (asset: TestingAsset) => void; categories?: string[]; initialCategory?: string }) {
  const [name, setName] = useState('');
  const [category, setCategory] = useState(initialCategory);
  const categoryListId = React.useId();
  const availableCategories = [...new Set(categories.filter(value => typeof value === 'string' && !!value.trim()).map(value => value.trim()))];
  const [version, setVersion] = useState('');
  const [files, setFiles] = useState<UploadFile[]>([]);
  const [skipped, setSkipped] = useState(0);
  const [entry, setEntry] = useState('');
  const [preloads, setPreloads] = useState<string[]>([]);
  const [preloadChoice, setPreloadChoice] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  function select(list: FileList | null) {
    const all = Array.from(list ?? []);
    const selected = all.filter(file => libraryFile.test(file.name) || /\.(?:h|hpp|hh)$/i.test(file.name))
      .map(file => ({ file, path: file.webkitRelativePath ? file.webkitRelativePath.split('/').slice(1).join('/') : file.name }));
    setSkipped(all.length - selected.length);
    setFiles(selected); setEntry(selected.find(item => libraryFile.test(item.path))?.path ?? ''); setPreloads([]); setPreloadChoice(''); setError('');
    if (!name && selected.length) setName(selected[0].file.webkitRelativePath.split('/')[0] || selected[0].file.name);
  }
  async function upload(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      if (!category.trim()) throw new Error('请填写库包类别。');
      if (!files.length || !entry) throw new Error('请选择库文件，并指定本次调用的动态库入口。');
      const invalid = files.find(item => !/^[A-Za-z0-9_./+-]+$/.test(item.path) || item.path.startsWith('/') || item.path.split('/').some(part => !part || part === '.' || part === '..'));
      if (invalid) throw new Error(`库包内的路径“${invalid.path}”暂不支持。请使用英文字母、数字、下划线、点、加号或连字符，且不要包含空格。`);
      const { asset } = await api.testing.createAsset({ name: name.trim(), category: category.trim(), version: version.trim() || undefined });
      for (const [index, item] of files.entries()) {
        setProgress(`正在上传 ${index + 1} / ${files.length}：${item.path}`);
        await api.testing.uploadAssetFile(asset.asset_id, item.path, item.file);
      }
      setProgress('正在核对文件和固定库包版本…');
      const result = await api.testing.finalizeAsset(asset.asset_id, entry, preloads); added(result.asset);
    } catch (failure) { setError((failure as Error).message); }
    finally { setBusy(false); setProgress(''); }
  }
  return <Modal title="上传测试库包" onClose={() => { if (!busy) close(); }}>
    <form onSubmit={event => void upload(event)}>
      <fieldset disabled={busy} className="config-fields">
        <div className="field-grid"><Field label="库包名称"><input required maxLength={160} value={name} onChange={event => setName(event.target.value)} placeholder="例如：示例数学库" /></Field>
          <Field label="版本（可选）"><input maxLength={160} value={version} onChange={event => setVersion(event.target.value)} placeholder="用于区分版本" /></Field></div>
        <Field label="类别" help="选择已有类别或输入新类别。"><input required pattern=".*\S.*" list={categoryListId} value={category} onChange={event => setCategory(event.target.value)} placeholder="输入或选择类别" /><datalist id={categoryListId}>{availableCategories.map(value => <option key={value} value={value} />)}</datalist></Field>
        <div className="testing-upload-options">
          <Field label="选择库包文件"><input type="file" multiple onChange={event => select(event.target.files)} /></Field>
          <Field label="或选择已解压的库目录"><input type="file" multiple {...{ webkitdirectory: '' }} onChange={event => select(event.target.files)} /></Field>
        </div>
        <p className="hint">上传动态库、依赖和需要的头文件，保留目录结构。本次固定的文件不会覆盖项目基线。</p>
        {!!skipped && <p className="hint" role="status">已忽略 {skipped} 个其他文件，仅上传库文件与头文件。</p>}
        {!!files.length && <><Field label="动态库入口"><select required value={entry} onChange={event => { const value = event.target.value; setEntry(value); setPreloads(current => current.filter(item => item !== value)); setPreloadChoice(''); }}>
          <option value="" disabled>选择库文件入口</option>{files.filter(item => libraryFile.test(item.path)).map(item => <option key={item.path} value={item.path}>{item.path}</option>)}
        </select></Field>
          <Field label="预加载库（可选）" help="仅在库包有要求时，按提供的顺序添加依赖；固定版本后不可修改。">
            <select aria-label="选择预加载库" value={preloadChoice} onChange={event => setPreloadChoice(event.target.value)}>
              <option value="">选择要添加的库</option>{files.filter(item => libraryFile.test(item.path) && item.path !== entry && !preloads.includes(item.path)).map(item => <option key={item.path} value={item.path}>{item.path}</option>)}
            </select>
          </Field>
          <button type="button" disabled={!preloadChoice} onClick={() => { setPreloads(current => [...current, preloadChoice]); setPreloadChoice(''); }}>添加预加载库</button>
          {!!preloads.length && <ol aria-label="预加载顺序">{preloads.map((item, index) => <li key={item}>
            <span>{item}</span>{' '}
            <button type="button" aria-label={`上移 ${item}`} disabled={index === 0} onClick={() => setPreloads(current => { const next = [...current]; [next[index - 1], next[index]] = [next[index], next[index - 1]]; return next; })}>上移</button>{' '}
            <button type="button" aria-label={`下移 ${item}`} disabled={index === preloads.length - 1} onClick={() => setPreloads(current => { const next = [...current]; [next[index], next[index + 1]] = [next[index + 1], next[index]]; return next; })}>下移</button>{' '}
            <button type="button" aria-label={`移除 ${item}`} onClick={() => setPreloads(current => current.filter(path => path !== item))}>移除</button>
          </li>)}</ol>}
          <p className="hint">已选择 {files.length} 个文件 · {(files.reduce((total, item) => total + item.file.size, 0) / 1024 ** 2).toFixed(1)} MB</p></>}
      </fieldset>
      {progress && <p role="status">{progress}</p>}{error && <Feedback text={error} bad />}
      <div className="form-actions"><button type="button" disabled={busy} onClick={close}>返回</button><button className="primary" disabled={busy || !files.length || !entry}>{busy ? '正在上传…' : '上传并固定版本'}</button></div>
    </form>
  </Modal>;
}
