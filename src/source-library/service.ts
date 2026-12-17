import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { AssetArchiveFormat, AssetDraftInput, AssetListFilter, LibraryAsset, SourceInput, SourceRepository } from '../contracts/source-library.js';
import { ASSET_UPLOAD_ROOT } from '../contracts/source-library.js';
import { looksLikeElf, parseElf } from './elf.js';
import { SourceLibraryError } from './errors.js';
import { SOURCE_UPLOAD_ROOT, type SourceRemoteBridge } from './remote-upload.js';
import type { ProjectSourceStore, SourceRecord } from '../storage/project-source-store.js';
import type { AssetRecord, LibraryAssetStore } from '../storage/library-asset-store.js';

const now = () => new Date().toISOString();
const SOURCE_NAME = /^[A-Za-z](?:[A-Za-z-]{0,62}[A-Za-z])?$/;
const ASSET_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
const ASSET_VERSION = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
const ASSET_FORMATS: AssetArchiveFormat[] = ['zip', 'tar', 'tar.gz'];

function unavailableRemote(): SourceRemoteBridge {
  return {
    root: SOURCE_UPLOAD_ROOT,
    machineName: () => null,
    uploadTarget: () => null,
    install: async () => { throw new SourceLibraryError('SOURCE_UPLOAD_FAILED', '当前未配置远程执行机器。'); },
  };
}

function assertName(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 160) {
    throw new SourceLibraryError('ASSET_INVALID', label + ' 不能为空且不超过 160 字。');
  }
  return value.trim();
}

function gitField(root: string, args: string[]): string | null {
  try {
    const out = execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] });
    const value = out.trim();
    return value || null;
  } catch { return null; }
}

/** 递归列出目录内所有普通文件，返回相对路径。 */
function walk(root: string, current = ''): string[] {
  const directory = path.join(root, current);
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const relative = current ? current + '/' + entry.name : entry.name;
    if (entry.isDirectory()) files.push(...walk(root, relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files.sort();
}

function safeRelative(input: string): string {
  const cleaned = input.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('..') || cleaned.includes('\0')) {
    throw new SourceLibraryError('ASSET_INVALID', '文件路径不合法。');
  }
  return cleaned;
}

export class SourceLibraryService {
  constructor(
    private readonly sources: ProjectSourceStore,
    private readonly assets: LibraryAssetStore,
    private readonly roots: { source: string; asset: string },
    private readonly references: (assetId: string) => number = () => 0,
    private readonly remote: SourceRemoteBridge = unavailableRemote(),
  ) {
    this.startSweep();
  }

  /** 每小时清理一次超时未完成的草稿（sha256 为空且超过 24 小时）。 */
  private startSweep(): void {
    const sweep = () => { try { this.sweepDrafts(); } catch { /* 下一轮再试 */ } };
    sweep();
    const timer = setInterval(sweep, 60 * 60 * 1000);
    timer.unref?.();
  }

  sweepDrafts(maxAgeMs = 24 * 60 * 60 * 1000): number {
    const cutoff = Date.now() - maxAgeMs;
    let removed = 0;
    for (const record of this.assets.list()) {
      if (record.sha256) continue;
      if (Date.parse(record.created_at) > cutoff) continue;
      this.assets.remove(record.asset_id);
      fs.rmSync(path.join(this.roots.asset, record.asset_id), { recursive: true, force: true });
      removed += 1;
    }
    return removed;
  }

  rootsInfo() { return { sourceRoot: this.roots.source, assetRoot: this.roots.asset }; }

  // ---------- 源码仓库 ----------

  listSources(): SourceRepository[] {
    return this.sources.list().map(record => this.publicSource(record));
  }

  /** 管理员回收站：只返回已软移除的仓库。 */
  listRemovedSources(): SourceRepository[] {
    return this.sources.list(true).filter(record => !!record.removed_at).map(record => this.publicSource(record));
  }

  getSource(sourceId: string): SourceRepository {
    const record = this.sources.byId(sourceId);
    if (!record) throw new SourceLibraryError('SOURCE_NOT_FOUND', '源码仓库不存在。');
    return this.publicSource(record);
  }

  /** 详情页按需读取远程仓库的当前分支与提交，避免列表加载时为每个仓库发起 SSH。 */
  async getSourceDetail(sourceId: string): Promise<SourceRepository> {
    const record = this.sources.byId(sourceId);
    if (!record) throw new SourceLibraryError('SOURCE_NOT_FOUND', '源码仓库不存在。');
    const base = this.publicSource(record);
    if (!record.machine_id || !this.remote.inspect) return base;
    try {
      const status = await this.remote.inspect(record.machine_id, record.repository_root);
      return { ...base, branch: status.branch, commit: status.commit };
    } catch (error) {
      if (error instanceof SourceLibraryError) throw error;
      throw new SourceLibraryError('SOURCE_UPLOAD_FAILED', error instanceof Error ? error.message : '无法读取远程仓库信息。');
    }
  }

  /** 为某个项目取源码仓库：全局共用，返回第一条；页面用它渲染只读信息。 */
  sourceForProject(): SourceRepository | null {
    const record = this.sources.list()[0];
    return record ? this.publicSource(record) : null;
  }

  createSource(input: SourceInput): SourceRepository {
    const name = assertName(input.name, '仓库名称');
    const sourceId = randomUUID();
    const root = input.repository_root
      ? path.resolve(input.repository_root)
      : path.join(this.roots.source, sourceId);
    if (this.sources.byRoot(root)) throw new SourceLibraryError('SOURCE_EXISTS', '这个目录已经登记过了。');
    if (input.repository_root) {
      let stat: fs.Stats;
      try { stat = fs.statSync(root); } catch { throw new SourceLibraryError('SOURCE_INVALID', '目录不存在。'); }
      if (!stat.isDirectory()) throw new SourceLibraryError('SOURCE_INVALID', '不是目录。');
    } else {
      fs.mkdirSync(root, { recursive: true });
    }
    const record: SourceRecord = { source_id: sourceId, name, repository_root: root, created_at: now(), machine_id: null, removed_at: null };
    this.sources.insert(record);
    return this.publicSource(record);
  }

  /**
   * 上传源码到指定执行机器的固定目录；只有压缩包上传并解压成功后才写入数据库。
   * 用户填写的名称只允许英文和连字符，目标目录统一转成小写。
   */
  async importSourceArchive(input: { name: string; machineId: string; archivePath: string }): Promise<SourceRepository> {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!SOURCE_NAME.test(name)) throw new SourceLibraryError('SOURCE_INVALID', '仓库名称只能使用英文字母和连字符，例如 ippi-ft。');
    const directory = name.toLowerCase();
    const machine = this.remote.uploadTarget(input.machineId);
    if (!machine) throw new SourceLibraryError('SOURCE_INVALID', '请选择一台可用的远程执行机器。');
    const root = this.remote.root.replace(/\/+$/, '');
    const repositoryRoot = root + '/' + directory;
    const duplicate = this.sources.list(true).find(item => item.repository_root === repositoryRoot || (item.machine_id === input.machineId && item.name.toLowerCase() === directory));
    if (duplicate) {
      throw new SourceLibraryError('SOURCE_EXISTS', duplicate.removed_at
        ? '这台机器上已有同名的已移除仓库，请先恢复或改名。'
        : '这台机器上已经存在同名源码仓库。');
    }
    await this.remote.install({ target: machine.target, root, directory, archivePath: input.archivePath });
    const record: SourceRecord = { source_id: randomUUID(), name, repository_root: repositoryRoot, created_at: now(), machine_id: input.machineId, removed_at: null };
    this.sources.insert(record);
    return this.publicSource(record);
  }

  /** 上传目录中的一个文件；浏览器按文件逐个 PUT。 */
  writeSourceFile(sourceId: string, relativePath: string, bytes: Buffer): void {
    const record = this.sources.byId(sourceId);
    if (!record) throw new SourceLibraryError('SOURCE_NOT_FOUND', '源码仓库不存在。');
    const target = path.join(record.repository_root, safeRelative(relativePath));
    if (!target.startsWith(record.repository_root + path.sep)) {
      throw new SourceLibraryError('SOURCE_INVALID', '文件路径越界。');
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
  }

  /** 软移除：只写 removed_at，保留记录和目录，管理员可恢复。 */
  removeSource(sourceId: string): void {
    const record = this.sources.byId(sourceId);
    if (!record) throw new SourceLibraryError('SOURCE_NOT_FOUND', '源码仓库不存在。');
    if (!record.removed_at) this.sources.setRemoved(sourceId, now());
  }

  /** 管理员恢复已移除仓库：清掉 removed_at，记录重新回到正常列表。 */
  restoreSource(sourceId: string): SourceRepository {
    const record = this.sources.byId(sourceId);
    if (!record) throw new SourceLibraryError('SOURCE_NOT_FOUND', '源码仓库不存在。');
    if (record.removed_at) this.sources.setRemoved(sourceId, null);
    return this.publicSource({ ...record, removed_at: null });
  }

  private publicSource(record: SourceRecord): SourceRepository {
    const remote = !!record.machine_id;
    return {
      ...record,
      machine_name: record.machine_id ? this.remote.machineName(record.machine_id) : null,
      branch: remote ? null : gitField(record.repository_root, ['rev-parse', '--abbrev-ref', 'HEAD']),
      commit: remote ? null : gitField(record.repository_root, ['rev-parse', '--short', 'HEAD']),
    };
  }

  // ---------- 二进制库包 ----------

  listAssets(filter: AssetListFilter = {}): LibraryAsset[] {
    return this.assets.list(filter.architecture).map(record => this.publicAsset(record));
  }

  getAsset(assetId: string): LibraryAsset {
    const record = this.assets.byId(assetId);
    if (!record) throw new SourceLibraryError('ASSET_NOT_FOUND', '库包不存在。');
    return this.publicAsset(record);
  }

  createAsset(input: AssetDraftInput): LibraryAsset {
    const assetId = randomUUID();
    const record: AssetRecord = {
      asset_id: assetId,
      name: assertName(input.name, '库包名称'),
      version: assertName(input.version, '版本号'),
      category: input.category?.trim() || null,
      sha256: null, architecture: null, needed_json: '[]', created_at: now(),
      machine_id: null, repository_root: null, file_count: null, bytes: null,
    };
    fs.mkdirSync(path.join(this.roots.asset, assetId), { recursive: true });
    this.assets.insert(record);
    return this.publicAsset(record);
  }

  writeAssetFile(assetId: string, relativePath: string, bytes: Buffer): void {
    const record = this.assets.byId(assetId);
    if (!record) throw new SourceLibraryError('ASSET_NOT_FOUND', '库包不存在。');
    const directory = path.join(this.roots.asset, assetId);
    const target = path.join(directory, safeRelative(relativePath));
    if (!target.startsWith(directory + path.sep)) throw new SourceLibraryError('ASSET_INVALID', '文件路径越界。');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
  }

  finalizeAsset(assetId: string): LibraryAsset {
    const record = this.assets.byId(assetId);
    if (!record) throw new SourceLibraryError('ASSET_NOT_FOUND', '库包不存在。');
    const directory = path.join(this.roots.asset, assetId);
    if (!fs.existsSync(directory)) throw new SourceLibraryError('ASSET_INCOMPLETE', '库包目录已丢失。');

    const files = walk(directory);
    const digest = createHash('sha256');
    const architectures = new Set<string>();
    let needed: string[] = [];
    let totalBytes = 0;

    for (const relative of files) {
      const bytes = fs.readFileSync(path.join(directory, relative));
      totalBytes += bytes.length;
      digest.update(relative);
      digest.update(createHash('sha256').update(bytes).digest('hex'));
      if (!looksLikeElf(bytes)) continue;
      let info;
      try { info = parseElf(bytes); } catch { continue; }
      architectures.add(info.architecture);
      if (!needed.length) needed = info.needed;
    }

    if (!architectures.size) {
      fs.rmSync(directory, { recursive: true, force: true });
      this.assets.remove(assetId);
      throw new SourceLibraryError('NO_ELF', '目录里没有可解析的 .so / .a。');
    }
    if (architectures.size > 1) {
      fs.rmSync(directory, { recursive: true, force: true });
      this.assets.remove(assetId);
      throw new SourceLibraryError('ARCH_MISMATCH', '目录内混装架构：' + [...architectures].join(' / '));
    }

    const sha256 = digest.digest('hex');
    const duplicate = this.assets.byDigest(sha256);
    if (duplicate && duplicate.asset_id !== assetId) {
      fs.rmSync(directory, { recursive: true, force: true });
      this.assets.remove(assetId);
      throw new SourceLibraryError('ASSET_DUPLICATE', '这个二进制已经登记过。', { asset_id: duplicate.asset_id });
    }

    const next: AssetRecord = { ...record, sha256, architecture: [...architectures][0], needed_json: JSON.stringify(needed), file_count: files.length, bytes: totalBytes };
    this.assets.finalize(next);
    return this.publicAsset(next);
  }

  removeAsset(assetId: string): void {
    const record = this.assets.byId(assetId);
    if (!record) throw new SourceLibraryError('ASSET_NOT_FOUND', '库包不存在。');
    const used = this.references(assetId);
    if (used > 0) throw new SourceLibraryError('ASSET_INVALID', '有 ' + used + ' 条对比记录正在使用这个库包，不能删除。', { references: used });
    this.assets.remove(assetId);
    fs.rmSync(path.join(this.roots.asset, assetId), { recursive: true, force: true });
  }

  /**
   * 上传库包到执行机器的固定 libpkg 目录；解压、ELF 解析都成功后写数据库。
   * 名称/版本号只允许英文、数字、连字符（版本号额外允许点），目录统一转小写。
   */
  async importAssetArchive(input: { name: string; version: string; category?: string; machineId: string; format: string; archivePath: string }): Promise<LibraryAsset> {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    const version = typeof input.version === 'string' ? input.version.trim() : '';
    if (!ASSET_NAME.test(name)) throw new SourceLibraryError('ASSET_INVALID', '库包名称只能使用英文字母、数字和连字符。');
    if (!ASSET_VERSION.test(version) || version.includes('..')) throw new SourceLibraryError('ASSET_INVALID', '版本号只能使用英文字母、数字、点和连字符。');
    if (!ASSET_FORMATS.includes(input.format as AssetArchiveFormat)) throw new SourceLibraryError('ASSET_INVALID', '压缩包格式只支持 zip、tar、tar.gz。');
    const format = input.format as AssetArchiveFormat;
    const machine = this.remote.uploadTarget(input.machineId);
    if (!machine) throw new SourceLibraryError('ASSET_INVALID', '请选择一台可用的远程执行机器。');
    if (!this.remote.installAsset) throw new SourceLibraryError('ASSET_INVALID', '当前未配置远程库包上传。');
    const root = (this.remote.assetRoot ?? ASSET_UPLOAD_ROOT).replace(/\/+$/, '');
    const directoryName = name.toLowerCase();
    const directoryVersion = version.toLowerCase();
    const repositoryRoot = root + '/' + directoryName + '/' + directoryVersion;
    const category = typeof input.category === 'string' ? input.category.trim() || null : null;
    const duplicate = this.assets.list().find(item => item.machine_id === input.machineId
      && item.name.toLowerCase() === directoryName && item.version.toLowerCase() === directoryVersion);
    if (duplicate) throw new SourceLibraryError('ASSET_DUPLICATE', '这台机器上已经存在同名同版本的库包。');
    const info = await this.remote.installAsset({ target: machine.target, root, name: directoryName, version: directoryVersion, format, archivePath: input.archivePath });
    const discard = async () => {
      if (this.remote.removeAsset) await this.remote.removeAsset({ target: machine.target, repositoryRoot }).catch(() => {});
    };
    const duplicateDigest = this.assets.byDigest(info.sha256);
    if (duplicateDigest) {
      await discard();
      throw new SourceLibraryError('ASSET_DUPLICATE', '这个二进制已经登记过。', { asset_id: duplicateDigest.asset_id });
    }
    const record: AssetRecord = {
      asset_id: randomUUID(), name, version, category, sha256: info.sha256, architecture: info.architecture,
      needed_json: JSON.stringify(info.needed), created_at: now(), machine_id: input.machineId,
      repository_root: repositoryRoot, file_count: info.fileCount, bytes: info.bytes,
    };
    try { this.assets.insert(record); }
    catch (error) {
      await discard();
      if (error instanceof Error && /unique|constraint/i.test(error.message)) {
        throw new SourceLibraryError('ASSET_DUPLICATE', '这个二进制已经登记过。');
      }
      throw error;
    }
    return this.publicAsset(record);
  }

  private publicAsset(record: AssetRecord): LibraryAsset {
    let fileCount = record.file_count ?? 0;
    let bytes = record.bytes ?? 0;
    if (record.file_count == null || record.bytes == null) {
      fileCount = 0; bytes = 0;
      const directory = path.join(this.roots.asset, record.asset_id);
      if (fs.existsSync(directory)) {
        for (const relative of walk(directory)) {
          fileCount += 1;
          try { bytes += fs.statSync(path.join(directory, relative)).size; } catch { /* 忽略竞态 */ }
        }
      }
    }
    let needed: string[] = [];
    try { const parsed = JSON.parse(record.needed_json); if (Array.isArray(parsed)) needed = parsed.filter(item => typeof item === 'string'); } catch { /* 保持空 */ }
    return {
      asset_id: record.asset_id,
      name: record.name,
      version: record.version,
      category: record.category,
      sha256: record.sha256,
      architecture: record.architecture,
      needed,
      created_at: record.created_at,
      file_count: fileCount,
      bytes,
      machine_id: record.machine_id,
      machine_name: record.machine_id ? this.remote.machineName(record.machine_id) : null,
      repository_root: record.repository_root,
    };
  }
}