import { randomUUID } from 'node:crypto';
import type { AssetArchiveFormat } from '../contracts/source-library.js';
import type { TargetConfig } from '../config/target-config.js';
import { AsyncSshTransport } from '../testpack/remote-transport.js';
import { SourceLibraryError } from './errors.js';

export interface AssetArchiveInfo {
  architecture: string;
  needed: string[];
  sha256: string;
  fileCount: number;
  bytes: number;
}

const REMOTE_SCRIPT = String.raw`
import hashlib, json, os, pathlib, re, shutil, struct, sys, tarfile, zipfile

class AssetFailure(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message

def fail(code, message):
    raise AssetFailure(code, message)

base = pathlib.Path(sys.argv[1])
archive = pathlib.Path(sys.argv[2])
name = sys.argv[3]
version = sys.argv[4]
fmt = sys.argv[5]
work = pathlib.Path(sys.argv[6])
target = base / name / version

MACHINES = {3: 'x86', 40: 'arm', 62: 'x86-64', 183: 'aarch64', 243: 'riscv'}

def read_string(table, offset):
    if offset < 0 or offset >= len(table):
        return ''
    end = table.find(b'\x00', offset)
    if end == -1:
        end = len(table)
    return table[offset:end].decode('utf-8', 'replace')

def parse_elf(data):
    if len(data) < 20 or data[:4] != b'\x7fELF':
        return None
    try:
        is64 = data[4] == 2
        little = data[5] == 1
        endian = '<' if little else '>'
        def u16(at): return struct.unpack_from(endian + 'H', data, at)[0]
        def u32(at): return struct.unpack_from(endian + 'I', data, at)[0]
        def u64(at): return struct.unpack_from(endian + 'Q', data, at)[0]
        machine = u16(18)
        architecture = MACHINES.get(machine, 'machine-0x%x' % machine)
        shoff = u64(0x28) if is64 else u32(0x20)
        shentsize = u16(0x3a) if is64 else u16(0x2e)
        shnum = u16(0x3c) if is64 else u16(0x30)
        needed = []
        if not shoff or not shentsize or not shnum:
            return {'architecture': architecture, 'needed': needed}
        sections = []
        for index in range(shnum):
            start = shoff + index * shentsize
            if start + shentsize > len(data):
                break
            sections.append({
                'type': u32(start + 4),
                'offset': u64(start + 0x18) if is64 else u32(start + 0x10),
                'size': u64(start + 0x20) if is64 else u32(start + 0x14),
                'link': u32(start + (0x28 if is64 else 0x18)),
            })
        for section in sections:
            if section['type'] != 6:
                continue
            if section['link'] >= len(sections):
                continue
            strings = sections[section['link']]
            table = data[strings['offset']:strings['offset'] + strings['size']]
            entry = 16 if is64 else 8
            at = section['offset']
            end = min(section['offset'] + section['size'], len(data))
            while at + entry <= end:
                tag = u64(at) if is64 else u32(at)
                value = u64(at + 8) if is64 else u32(at + 4)
                if tag == 0:
                    break
                if tag == 1:
                    text = read_string(table, value)
                    if text:
                        needed.append(text)
                at += entry
            break
        return {'architecture': architecture, 'needed': sorted(set(needed))}
    except Exception:
        return None

def run():
    if not re.fullmatch(r'[a-z0-9](?:[a-z0-9-]*[a-z0-9])?', name):
        fail('ASSET_INVALID', '库包名称只能使用英文字母、数字和连字符。')
    if not re.fullmatch(r'[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?', version) or '..' in version:
        fail('ASSET_INVALID', '版本号只能使用英文字母、数字、点和连字符。')
    if target.exists():
        fail('ASSET_DUPLICATE', '这台机器上已经存在同名同版本的库包。')
    if work.exists():
        shutil.rmtree(work)
    work.mkdir(parents=True)

    def safe(relative):
        relative = relative.replace('\\', '/')
        pure = pathlib.PurePosixPath(relative)
        if not relative or relative.startswith('/') or '\x00' in relative or any(part in ('', '.', '..') for part in pure.parts):
            fail('ASSET_INVALID', '压缩包内存在非法路径。')
        destination = (work / pure).resolve()
        if destination != work and work not in destination.parents:
            fail('ASSET_INVALID', '压缩包内存在非法路径。')
        return destination

    count = 0
    total = 0

    def admit(relative, size):
        nonlocal count, total
        count += 1
        total += size
        if count > 200000 or total > 4 * 1024 * 1024 * 1024:
            fail('ASSET_INVALID', '库包压缩包过大。')
        return safe(relative)

    if fmt == 'zip':
        with zipfile.ZipFile(archive) as bundle:
            for info in bundle.infolist():
                destination = admit(info.filename, info.file_size)
                mode = (info.external_attr >> 16) & 0o170000
                if mode == 0o120000:
                    fail('ASSET_INVALID', '库包压缩包内包含链接文件，暂不支持。')
                if info.is_dir():
                    destination.mkdir(parents=True, exist_ok=True)
                    continue
                destination.parent.mkdir(parents=True, exist_ok=True)
                with bundle.open(info) as source, open(destination, 'wb') as output:
                    shutil.copyfileobj(source, output)
    elif fmt in ('tar', 'tar.gz'):
        mode = 'r:gz' if fmt == 'tar.gz' else 'r:'
        with tarfile.open(archive, mode) as bundle:
            for member in bundle:
                destination = admit(member.name, member.size)
                if member.isdir():
                    destination.mkdir(parents=True, exist_ok=True)
                    continue
                if not member.isfile():
                    fail('ASSET_INVALID', '库包压缩包内包含链接或特殊文件，暂不支持。')
                destination.parent.mkdir(parents=True, exist_ok=True)
                source = bundle.extractfile(member)
                if source is None:
                    fail('ASSET_INVALID', '库包压缩包内容无法读取。')
                with source, open(destination, 'wb') as output:
                    shutil.copyfileobj(source, output)
    else:
        fail('ASSET_INVALID', '压缩包格式只支持 zip、tar、tar.gz。')

    root = work
    children = list(work.iterdir())
    if len(children) == 1 and children[0].is_dir():
        normalized = children[0].name.lower()
        if normalized in {name, version, name + '-' + version, name + '_' + version}:
            root = children[0]

    files = sorted((path.relative_to(root).as_posix(), path) for path in root.rglob('*') if path.is_file())
    digest = hashlib.sha256()
    architectures = set()
    needed = []
    total_bytes = 0
    for relative, path in files:
        data = path.read_bytes()
        digest.update(relative.encode('utf-8'))
        digest.update(hashlib.sha256(data).hexdigest().encode('utf-8'))
        total_bytes += len(data)
        if data[:4] != b'\x7fELF':
            continue
        info = parse_elf(data)
        if not info:
            continue
        architectures.add(info['architecture'])
        if not needed and info['needed']:
            needed = info['needed']

    if not architectures:
        fail('NO_ELF', '目录里没有可解析的 .so / .a。')
    if len(architectures) > 1:
        fail('ARCH_MISMATCH', '目录内混装架构：' + ' / '.join(sorted(architectures)))

    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        fail('ASSET_DUPLICATE', '这台机器上已经存在同名同版本的库包。')
    os.replace(str(root), str(target))
    return {
        'architecture': next(iter(architectures)),
        'needed': needed,
        'sha256': digest.hexdigest(),
        'file_count': len(files),
        'bytes': total_bytes,
    }

try:
    result = run()
    print(json.dumps({'ok': True, **result}))
except AssetFailure as error:
    print(json.dumps({'error': error.code, 'message': error.message}))
except Exception:
    print(json.dumps({'error': 'ASSET_INVALID', 'message': '库包压缩包无法解压或解析。'}))
finally:
    if work.exists():
        shutil.rmtree(work, ignore_errors=True)
    try:
        archive.unlink()
    except OSError:
        pass
`;

function sshMessage(result: { stderr?: string }, fallback: string): string {
  const detail = (result.stderr ?? '').trim();
  return detail ? fallback + '：' + detail.slice(0, 300) : fallback;
}

function errorCode(code: unknown): 'ASSET_INVALID' | 'ASSET_DUPLICATE' | 'NO_ELF' | 'ARCH_MISMATCH' {
  return code === 'ASSET_DUPLICATE' || code === 'NO_ELF' || code === 'ARCH_MISMATCH' ? code : 'ASSET_INVALID';
}

/** 把库包压缩包上传到执行机器固定 libpkg 目录，解压并解析 ELF 元数据。 */
export async function installAssetArchive(input: {
  target: TargetConfig; root: string; name: string; version: string; format: AssetArchiveFormat; archivePath: string;
}): Promise<AssetArchiveInfo> {
  const transport = new AsyncSshTransport(input.target);
  const incoming = input.root.replace(/\/+$/, '') + '/.incoming';
  const identifier = randomUUID();
  const remoteArchive = incoming + '/' + identifier + '.upload';
  const remoteWork = incoming + '/' + identifier + '.work';
  try {
    const prepared = await transport.runRemote(['mkdir', '-p', incoming]);
    if (prepared.exit_code !== 0) throw new SourceLibraryError('ASSET_INVALID', sshMessage(prepared, '无法在执行机器上创建库包目录'));
    const uploaded = await transport.uploadFile(input.archivePath, remoteArchive);
    if (uploaded.exit_code !== 0) throw new SourceLibraryError('ASSET_INVALID', sshMessage(uploaded, '库包压缩包上传失败'));
    const extracted = await transport.runRemote(['python3', '-c', REMOTE_SCRIPT, input.root, remoteArchive,
      input.name, input.version, input.format, remoteWork]);
    const lines = extracted.stdout.trim().split(/\r?\n/).filter(Boolean);
    type RemoteAssetResult = { ok?: boolean; error?: string; message?: string; architecture?: string; needed?: unknown; sha256?: string; file_count?: number; bytes?: number };
    let parsed: RemoteAssetResult | null = null;
    try { parsed = JSON.parse(lines[lines.length - 1] ?? '{}') as RemoteAssetResult; } catch { parsed = null; }
    if (!parsed || !parsed.ok) {
      throw new SourceLibraryError(errorCode(parsed?.error), parsed?.message ?? sshMessage(extracted, '执行机器未能解析库包'));
    }
    return {
      architecture: String(parsed.architecture ?? ''),
      needed: Array.isArray(parsed.needed) ? parsed.needed.filter((item): item is string => typeof item === 'string') : [],
      sha256: String(parsed.sha256 ?? ''),
      fileCount: Number(parsed.file_count ?? 0),
      bytes: Number(parsed.bytes ?? 0),
    };
  } finally {
    try { await transport.runRemote(['rm', '-rf', remoteArchive, remoteWork]); } catch { /* 清理失败不影响已确认的结果 */ }
  }
}

/** 删除远程库包目录（用于数据库重复等需要回滚的情况）。 */
export async function removeRemoteAssetDirectory(input: { target: TargetConfig; repositoryRoot: string }): Promise<void> {
  const transport = new AsyncSshTransport(input.target);
  const result = await transport.runRemote(['rm', '-rf', input.repositoryRoot]);
  if (result.exit_code !== 0) throw new SourceLibraryError('ASSET_INVALID', sshMessage(result, '无法清理远程库包目录'));
}
