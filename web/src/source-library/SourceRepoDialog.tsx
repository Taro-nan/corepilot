import React, { useEffect, useRef, useState } from 'react';
import { Feedback, Icon, Modal } from '../components';
import { machinesApi, type Machine } from '../machines/api';
import { SOURCE_UPLOAD_ROOT } from '../../../src/contracts/source-library';
import { sourceLibraryApi } from './api';
import { buildSourceArchive, type SourceArchiveProgress, sourceFolderBytes, sourceFolderName, sourceHasGit } from './archive';

const SOURCE_NAME = /^[A-Za-z](?:[A-Za-z-]{0,62}[A-Za-z])?$/;

type UploadProgress = SourceArchiveProgress
  | { phase: 'uploading'; loaded: number; total: number }
  | { phase: 'extracting' };

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return bytes + ' B';
}

function machineSuffix(machine: Machine): string {
  if (machine.status === 'ONLINE') return '';
  return ' · ' + (machine.status === 'OFFLINE' ? '离线' : '未检测');
}

function progressPercent(progress: UploadProgress): number | null {
  if (progress.phase === 'reading') {
    if (progress.bytesTotal > 0) return Math.min(100, progress.bytesDone / progress.bytesTotal * 100);
    return progress.total > 0 ? progress.done / progress.total * 100 : null;
  }
  if (progress.phase === 'uploading') return progress.total > 0 ? Math.min(100, progress.loaded / progress.total * 100) : null;
  return null;
}

function progressText(progress: UploadProgress): string {
  if (progress.phase === 'reading') return '正在读取文件 ' + progress.done + ' / ' + progress.total;
  if (progress.phase === 'compressing') return '正在压缩源码…';
  if (progress.phase === 'uploading') {
    const percent = progressPercent(progress);
    return percent === null ? '正在上传源码…' : '正在上传源码 ' + Math.round(percent) + '%';
  }
  return '上传完成，正在服务器上解压…';
}

/** 添加源码仓库：用户只选机器、填名称、选本地 Git 文件夹；压缩和上传由程序完成。 */
export function SourceRepoDialog({ close, done }: { close: () => void; done: () => Promise<void> }) {
  const [machines, setMachines] = useState<Machine[]>([]);
  const [machineId, setMachineId] = useState('');
  const [name, setName] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [folder, setFolder] = useState('');
  const [loadingMachines, setLoadingMachines] = useState(true);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const controller = useRef<AbortController | null>(null);

  useEffect(() => {
    let active = true;
    void machinesApi.list().then(result => {
      if (!active) return;
      setMachines(result.machines.filter(machine => machine.enabled && machine.kind === 'SSH'));
    }).catch(failure => { if (active) setError((failure as Error).message); })
      .finally(() => { if (active) setLoadingMachines(false); });
    return () => { active = false; };
  }, []);

  const trimmedName = name.trim();
  const nameValid = SOURCE_NAME.test(trimmedName);
  const directory = trimmedName.toLowerCase();
  const hasGit = sourceHasGit(files);
  const busy = !!progress;
  const ready = !!machineId && nameValid && files.length > 0 && hasGit && !busy;

  function closeDialog() {
    controller.current?.abort();
    controller.current = null;
    close();
  }

  function choose(event: React.ChangeEvent<HTMLInputElement>) {
    const selected = [...(event.target.files ?? [])];
    setFiles(selected);
    setFolder(sourceFolderName(selected));
    setError('');
    event.target.value = '';
  }

  async function submit() {
    if (!ready) return;
    const abort = new AbortController();
    controller.current = abort;
    setError('');
    setProgress({ phase: 'reading', done: 0, total: files.length, bytesDone: 0, bytesTotal: sourceFolderBytes(files) });
    try {
      const archive = await buildSourceArchive(files, { signal: abort.signal, onProgress: setProgress });
      if (abort.signal.aborted) return;
      setProgress({ phase: 'uploading', loaded: 0, total: archive.size });
      await sourceLibraryApi.uploadSourceArchive({ name: trimmedName, machineId, archive }, {
        signal: abort.signal,
        onProgress: (loaded, total) => setProgress({ phase: 'uploading', loaded, total }),
        onUploaded: () => setProgress({ phase: 'extracting' }),
      });
      if (abort.signal.aborted) return;
      controller.current = null;
      await done();
    } catch (failure) {
      if (abort.signal.aborted) return;
      setError((failure as Error).message);
      setProgress(null);
    }
  }

  const percent = progress ? progressPercent(progress) : null;
  const primaryLabel = !progress ? '上传源码'
    : progress.phase === 'uploading' ? '正在上传…'
      : progress.phase === 'extracting' ? '正在解压…' : '正在压缩…';

  return <Modal title="添加源码仓库" onClose={closeDialog}
    footer={<>
      <button type="button" onClick={closeDialog}>{busy ? '取消上传' : '取消'}</button>
      <button type="button" className="primary" disabled={!ready} onClick={() => void submit()}>{primaryLabel}</button>
    </>}>
    <div className="sl-form">
      <label className="sl-field"><span>执行机器</span>
        <span className="select">
          <select aria-label="执行机器" value={machineId} disabled={busy || loadingMachines} onChange={event => setMachineId(event.target.value)}>
            <option value="">{loadingMachines ? '正在读取执行机器…' : '请选择执行机器'}</option>
            {machines.map(machine => <option key={machine.machine_id} value={machine.machine_id}>{machine.name}{machineSuffix(machine)}</option>)}
          </select>
          <Icon name="down" size={16} />
        </span>
        {!loadingMachines && machines.length === 0 && <small>还没有可用的 SSH 执行机器，请先到「执行机器」登记。</small>}
      </label>
      <label className="sl-field"><span>仓库名称</span>
        <input value={name} onChange={event => { setName(event.target.value); setError(''); }} placeholder="例如 ippi-ft"
          disabled={busy} aria-invalid={!!trimmedName && !nameValid} autoComplete="off" />
        <small>只能使用英文字母和连字符；远程目录会自动转成小写。</small>
        {trimmedName && nameValid && <small>目标目录：{SOURCE_UPLOAD_ROOT}/{directory}</small>}
      </label>
      <div className="sl-field"><span>本地 Git 文件夹</span>
        <div className="sl-folder">
          <button type="button" disabled={busy} onClick={() => input.current?.click()}><Icon name="folder" size={17} />选择 Git 文件夹</button>
          {files.length > 0
            ? <span className="sl-folder-info"><b>{folder || '已选文件夹'}</b><small>{files.length} 个文件 · {formatBytes(sourceFolderBytes(files))}{hasGit ? ' · 含 .git' : ' · 未找到 .git'}</small></span>
            : <span className="sl-folder-hint">请选择包含 .git 的仓库根目录</span>}
        </div>
        <input ref={input} type="file" multiple style={{ display: 'none' }} onChange={choose}
          // @ts-expect-error 目录选择依赖浏览器的非标准属性
          webkitdirectory="true" directory="" />
        {files.length > 0 && !hasGit && <small className="sl-warn">选择的文件夹根目录里没有 .git，请选择 Git 仓库根目录。</small>}
        <small>会自动压缩并上传到所选执行机器的固定目录；压缩在后台线程完成，不会卡住页面。</small>
      </div>
      {progress && <div className={'sl-progress phase-' + progress.phase} role="status" aria-live="polite">
        <div className="sl-progress-label">{progressText(progress)}</div>
        <div className={'sl-progress-track' + (percent === null ? ' indeterminate' : '')}>
          <span style={percent === null ? undefined : { width: percent + '%' }} />
        </div>
      </div>}
      {error && <Feedback text={error} bad />}
    </div>
  </Modal>;
}
