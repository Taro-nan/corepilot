import React, { useEffect, useRef, useState } from 'react';
import { Feedback, Icon, Modal } from '../components';
import { machinesApi, type Machine } from '../machines/api';
import { ASSET_UPLOAD_ROOT, type AssetArchiveFormat } from '../../../src/contracts/source-library';
import { sourceLibraryApi } from './api';
import {
  archiveFormat, buildZipArchive, packageNameValid, packageVersionValid, parsePackageName,
  sourceFolderName, sourceRelativePath,
  type ArchiveEntry, type ArchiveProgress,
} from './archive';

type Picked =
  | { kind: 'folder'; name: string; entries: ArchiveEntry[] }
  | { kind: 'archive'; name: string; file: File; format: AssetArchiveFormat }
  | null;
type UploadProgress = ArchiveProgress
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
  if (progress.phase === 'compressing') return '正在压缩文件夹…';
  if (progress.phase === 'uploading') {
    const percent = progressPercent(progress);
    return percent === null ? '正在上传库包…' : '正在上传库包 ' + Math.round(percent) + '%';
  }
  return '上传完成，正在服务器上解压并解析…';
}

async function readDirectoryEntries(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  const entries: FileSystemEntry[] = [];
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) return entries;
    entries.push(...batch);
  }
}

async function readFileEntry(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

async function walkEntry(entry: FileSystemEntry, path: string, out: ArchiveEntry[]): Promise<void> {
  if (entry.isFile) {
    out.push({ path, file: await readFileEntry(entry as FileSystemFileEntry) });
    return;
  }
  if (!entry.isDirectory) return;
  const children = await readDirectoryEntries((entry as FileSystemDirectoryEntry).createReader());
  for (const child of children) {
    await walkEntry(child, path ? path + '/' + child.name : child.name, out);
  }
}

/** 上传库包：用户只选机器、选文件夹/压缩包并确认名称、版本号、类别；其余由程序完成。 */
export function AssetUpload({ close, done }: { close: () => void; done: () => Promise<void> }) {
  const [machines, setMachines] = useState<Machine[]>([]);
  const [machineId, setMachineId] = useState('');
  const [name, setName] = useState('');
  const [version, setVersion] = useState('');
  const [category, setCategory] = useState('');
  const [picked, setPicked] = useState<Picked>(null);
  const [loadingMachines, setLoadingMachines] = useState(true);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [error, setError] = useState('');
  const [dragging, setDragging] = useState(false);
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

  const nameValid = packageNameValid(name);
  const versionValid = packageVersionValid(version);
  const busy = !!progress;
  const ready = !!machineId && nameValid && versionValid && !!picked && !busy;
  const directoryName = name.trim().toLowerCase();
  const directoryVersion = version.trim().toLowerCase();

  function closeDialog() {
    controller.current?.abort();
    controller.current = null;
    close();
  }

  function applyParsed(rawName: string, fromArchive: boolean) {
    const parsed = parsePackageName(rawName, fromArchive);
    setName(parsed.name);
    setVersion(parsed.version);
  }

  function takeFolder(folderName: string, entries: ArchiveEntry[]) {
    setPicked({ kind: 'folder', name: folderName, entries });
    applyParsed(folderName, false);
    setError('');
  }

  function takeArchive(file: File) {
    const format = archiveFormat(file.name);
    if (!format) {
      setPicked(null);
      setError('压缩包只支持 .zip、.tar、.tar.gz。');
      return;
    }
    setPicked({ kind: 'archive', name: file.name, file, format });
    applyParsed(file.name, true);
    setError('');
  }

  function chooseFiles(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (file) takeArchive(file);
    event.target.value = '';
  }

  function chooseFolder(event: React.ChangeEvent<HTMLInputElement>) {
    const files = [...(event.target.files ?? [])];
    event.target.value = '';
    if (!files.length) { setError('选择的文件夹是空的。'); return; }
    takeFolder(sourceFolderName(files), files.map(file => ({ path: sourceRelativePath(file), file })));
  }

  async function drop(event: React.DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    const items = [...event.dataTransfer.items].filter(item => item.kind === 'file');
    if (items.length > 1 || (!items.length && event.dataTransfer.files.length > 1)) {
      setError('一次只能上传一个库包文件夹或压缩包。');
      return;
    }
    if (!items.length) {
      const file = event.dataTransfer.files[0];
      if (file) takeArchive(file);
      return;
    }
    const item = items[0];
    const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => FileSystemEntry | null }).webkitGetAsEntry?.() ?? null;
    try {
      if (entry?.isDirectory) {
        const entries: ArchiveEntry[] = [];
        await walkEntry(entry, '', entries);
        if (!entries.length) { setError('拖入的文件夹是空的。'); return; }
        takeFolder(entry.name, entries);
        return;
      }
      const file = entry?.isFile ? await readFileEntry(entry as FileSystemFileEntry) : item.getAsFile() ?? event.dataTransfer.files[0] ?? null;
      if (file) takeArchive(file);
      else setError('请拖入一个文件夹或压缩包。');
    } catch {
      setError('读取拖入的内容失败，请改用「选择文件」或「选择文件夹」。');
    }
  }

  async function submit() {
    if (!ready || !picked) return;
    const abort = new AbortController();
    controller.current = abort;
    setError('');
    setProgress(picked.kind === 'folder'
      ? { phase: 'reading', done: 0, total: picked.entries.length, bytesDone: 0, bytesTotal: picked.entries.reduce((total, entry) => total + entry.file.size, 0) }
      : { phase: 'uploading', loaded: 0, total: picked.file.size });
    try {
      let archive: Blob;
      let format: AssetArchiveFormat;
      if (picked.kind === 'folder') {
        archive = await buildZipArchive(picked.entries, { signal: abort.signal, onProgress: setProgress });
        format = 'zip';
      } else {
        archive = picked.file;
        format = picked.format;
      }
      if (abort.signal.aborted) return;
      setProgress({ phase: 'uploading', loaded: 0, total: archive.size });
      await sourceLibraryApi.uploadAssetArchive({
        name: name.trim(), version: version.trim(), category: category.trim() || undefined,
        machineId, format, archive,
      }, {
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
  const primaryLabel = !progress ? '上传并解析'
    : progress.phase === 'uploading' ? '正在上传…'
      : progress.phase === 'extracting' ? '正在解析…' : '正在压缩…';
  const target = directoryName && directoryVersion
    ? ASSET_UPLOAD_ROOT + '/' + directoryName + '/' + directoryVersion
    : '';

  return <Modal title="上传库包" wide onClose={closeDialog}
    footer={<>
      <button type="button" onClick={closeDialog}>{busy ? '取消上传' : '取消'}</button>
      <button type="button" className="primary" disabled={!ready} onClick={() => void submit()}>{primaryLabel}</button>
    </>}>
    <div className="sl-form">
      <div className={'sl-drop' + (dragging ? ' on' : '')}
        onDragOver={event => { event.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={event => void drop(event)}>
        <Icon name="upload" size={24} />
        <strong>拖入文件夹或压缩包</strong>
        <small>支持 zip、tar、tar.gz；文件夹会自动压缩</small>
        <div className="sl-drop-actions">
          <label className="button">选择文件
            <input type="file" hidden disabled={busy} accept=".zip,.tar,.tar.gz,.tgz" onChange={chooseFiles} /></label>
          <label className="button">选择文件夹
            <input type="file" multiple hidden disabled={busy}
              // @ts-expect-error 目录选择依赖非标准属性
              webkitdirectory="true" directory=""
              onChange={chooseFolder} /></label>
        </div>
      </div>
      {picked && <p className="sl-file-count">
        {picked.kind === 'folder'
          ? '已选文件夹 ' + (picked.name || '未命名') + ' · ' + picked.entries.length + ' 个文件 · ' + formatBytes(picked.entries.reduce((total, entry) => total + entry.file.size, 0))
          : '已选压缩包 ' + picked.name + ' · ' + picked.format + ' · ' + formatBytes(picked.file.size)}
      </p>}

      <div className="sl-form-grid three">
        <label className="sl-field"><span>库包名称</span>
          <input value={name} onChange={event => { setName(event.target.value); setError(''); }} placeholder="例如 HMPPI"
            disabled={busy} aria-invalid={!!name.trim() && !nameValid} autoComplete="off" />
          <small>英文、数字、连字符；目录会转小写</small>
          {name.trim() && !nameValid && <small className="sl-warn">库包名称只能使用英文字母、数字和连字符。</small>}
        </label>
        <label className="sl-field"><span>版本号</span>
          <input value={version} onChange={event => { setVersion(event.target.value); setError(''); }} placeholder="例如 2.5.2"
            disabled={busy} aria-invalid={!!version.trim() && !versionValid} autoComplete="off" />
          <small>英文、数字、点、连字符；目录会转小写</small>
          {version.trim() && !versionValid && <small className="sl-warn">版本号只能使用英文字母、数字、点和连字符。</small>}
        </label>
        <label className="sl-field"><span>类别</span>
          <input value={category} onChange={event => { setCategory(event.target.value); setError(''); }} placeholder="例如 IPPI"
            disabled={busy} autoComplete="off" />
          <small>用户填写，可留空</small>
        </label>
      </div>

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

      {target && <small className="sl-target">目标目录：{target}</small>}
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
