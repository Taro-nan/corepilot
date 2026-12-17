import { randomUUID } from 'node:crypto';
import type { TargetConfig } from '../config/target-config.js';
import { AsyncSshTransport } from '../testpack/remote-transport.js';
import { SourceLibraryError } from './errors.js';
import { SOURCE_UPLOAD_ROOT, type AssetArchiveFormat } from '../contracts/source-library.js';

export { SOURCE_UPLOAD_ROOT };

/** 服务层需要的执行机器与上传能力；server-bootstrap 接入真实 SSH，测试可替换。 */
export interface SourceRemoteBridge {
  root: string;
  machineName(machineId: string): string | null;
  uploadTarget(machineId: string): { name: string; target: TargetConfig } | null;
  install(input: { target: TargetConfig; root: string; directory: string; archivePath: string }): Promise<void>;
  /** 读取远程仓库当前分支与提交；仅详情页按需查询。 */
  inspect?(machineId: string, repositoryRoot: string): Promise<{ branch: string | null; commit: string | null }>;
  /** 远程库包固定根目录。 */
  assetRoot?: string;
  /** 上传、解压并解析 ELF 元数据；成功后目标目录已落在远程。 */
  installAsset?(input: { target: TargetConfig; root: string; name: string; version: string; format: AssetArchiveFormat; archivePath: string }):
    Promise<{ architecture: string; needed: string[]; sha256: string; fileCount: number; bytes: number }>;
  /** 回滚已经落盘的远程库包目录。 */
  removeAsset?(input: { target: TargetConfig; repositoryRoot: string }): Promise<void>;
}

const REMOTE_SCRIPT = String.raw`
import json, os, pathlib, shutil, sys, zipfile

class SourceError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message

def fail(code, message):
    raise SourceError(code, message)

base = pathlib.Path(sys.argv[1])
archive = pathlib.Path(sys.argv[2])
name = sys.argv[3]
work = archive.parent / (archive.stem + '.work')
target = base / name

try:
    if not name or name[0] not in 'abcdefghijklmnopqrstuvwxyz' or any(ch not in 'abcdefghijklmnopqrstuvwxyz-' for ch in name):
        fail('SOURCE_INVALID', '仓库目录名只能包含小写英文字母和连字符。')
    if not archive.is_file():
        fail('SOURCE_INVALID', '服务器上的上传压缩包不存在。')
    if target.exists():
        fail('SOURCE_EXISTS', '这台机器上已经存在同名源码目录。')
    if work.exists():
        shutil.rmtree(work)
    work.mkdir(parents=True)
    total = 0
    count = 0
    root = work
    with zipfile.ZipFile(archive) as bundle:
        for info in bundle.infolist():
            count += 1
            total += info.file_size
            if count > 200000 or total > 4 * 1024 * 1024 * 1024:
                fail('SOURCE_INVALID', '源码压缩包过大。')
            relative = info.filename.replace('\\', '/')
            pure = pathlib.PurePosixPath(relative)
            if not relative or relative.startswith('/') or '\x00' in relative or any(part in ('', '.', '..') for part in pure.parts):
                fail('SOURCE_INVALID', '压缩包内存在非法路径。')
            dest = (work / pure).resolve()
            if dest != work and work not in dest.parents:
                fail('SOURCE_INVALID', '压缩包内存在非法路径。')
            if info.is_dir():
                dest.mkdir(parents=True, exist_ok=True)
                continue
            dest.parent.mkdir(parents=True, exist_ok=True)
            with bundle.open(info) as source, open(dest, 'wb') as output:
                shutil.copyfileobj(source, output)
    if not (root / '.git').exists():
        children = [child for child in root.iterdir() if child.is_dir()]
        if len(children) == 1 and (children[0] / '.git').exists():
            root = children[0]
        else:
            fail('SOURCE_INVALID', '压缩包内没有 .git，请选择 Git 仓库根目录。')
    if target.exists():
        fail('SOURCE_EXISTS', '这台机器上已经存在同名源码目录。')
    os.replace(root, target)
    print(json.dumps({'ok': True}))
except SourceError as error:
    print(json.dumps({'error': error.code, 'message': error.message}))
except Exception:
    print(json.dumps({'error': 'SOURCE_INVALID', 'message': '源码压缩包无法解压或目录写入失败。'}))
finally:
    if work.exists():
        shutil.rmtree(work, ignore_errors=True)
    try:
        archive.unlink()
    except OSError:
        pass
`;

function sshMessage(result: { stderr?: string; exit_code: number }, fallback: string): string {
  const detail = (result.stderr ?? '').trim();
  return detail ? fallback + '：' + detail.slice(0, 300) : fallback;
}

function mapError(code: unknown): 'SOURCE_EXISTS' | 'SOURCE_INVALID' | 'SOURCE_UPLOAD_FAILED' {
  return code === 'SOURCE_EXISTS' ? 'SOURCE_EXISTS' : code === 'SOURCE_INVALID' ? 'SOURCE_INVALID' : 'SOURCE_UPLOAD_FAILED';
}

/** 查询远程 Git 仓库的当前分支和短提交。 */
export async function readRemoteSourceStatus(target: TargetConfig, repositoryRoot: string): Promise<{ branch: string | null; commit: string | null }> {
  const transport = new AsyncSshTransport(target);
  const run = (args: string[]) => transport.runRemote(['git', '-C', repositoryRoot, ...args]);
  const [branch, commit] = await Promise.all([
    run(['rev-parse', '--abbrev-ref', 'HEAD']),
    run(['rev-parse', '--short', 'HEAD']),
  ]);
  const failed = [branch, commit].find(item => item.exit_code !== 0 && !/not a git repository|unknown revision|ambiguous argument/i.test(item.stderr ?? ''));
  if (failed) {
    const detail = (failed.stderr ?? '').trim().slice(0, 300);
    throw new SourceLibraryError('SOURCE_UPLOAD_FAILED', detail ? '读取执行机器上的 Git 信息失败：' + detail : '读取执行机器上的 Git 信息失败。');
  }
  return {
    branch: branch.exit_code === 0 ? branch.stdout.trim() || null : null,
    commit: commit.exit_code === 0 ? commit.stdout.trim() || null : null,
  };
}

/** 把一个 zip 传到执行机器并在固定 baselib 根目录下解压到 <小写仓库名>。 */
export async function installSourceArchive(input: {
  target: TargetConfig; root: string; directory: string; archivePath: string;
}): Promise<void> {
  const transport = new AsyncSshTransport(input.target);
  const incoming = input.root.replace(/\/+$/, '') + '/.incoming';
  const identifier = randomUUID();
  const remoteZip = incoming + '/' + identifier + '.zip';
  const work = incoming + '/' + identifier + '.work';
  try {
    const prepared = await transport.runRemote(['mkdir', '-p', incoming]);
    if (prepared.exit_code !== 0) throw new SourceLibraryError('SOURCE_UPLOAD_FAILED', sshMessage(prepared, '无法在执行机器上创建源码目录'));
    const uploaded = await transport.uploadFile(input.archivePath, remoteZip);
    if (uploaded.exit_code !== 0) throw new SourceLibraryError('SOURCE_UPLOAD_FAILED', sshMessage(uploaded, '源码压缩包上传失败'));
    const extracted = await transport.runRemote(['python3', '-c', REMOTE_SCRIPT, input.root, remoteZip, input.directory]);
    const lines = extracted.stdout.trim().split(/\r?\n/).filter(Boolean);
    let parsed: { ok?: boolean; error?: string; message?: string } | null = null;
    try { parsed = JSON.parse(lines[lines.length - 1] ?? '{}') as { ok?: boolean; error?: string; message?: string } | null; } catch { parsed = null; }
    if (!parsed?.ok) {
      throw new SourceLibraryError(mapError(parsed?.error), parsed?.message ?? sshMessage(extracted, '执行机器未能解压源码'));
    }
  } finally {
    try { await transport.runRemote(['rm', '-rf', remoteZip, work]); } catch { /* 清理失败不影响已被确认的结果 */ }
  }
}
