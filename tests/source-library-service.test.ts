import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ProjectSourceStore } from '../src/storage/project-source-store.js';
import { LibraryAssetStore } from '../src/storage/library-asset-store.js';
import { SourceLibraryService } from '../src/source-library/service.js';
import { SourceLibraryError } from '../src/source-library/errors.js';
import { SOURCE_UPLOAD_ROOT, type SourceRemoteBridge } from '../src/source-library/remote-upload.js';
import { ASSET_UPLOAD_ROOT } from '../src/contracts/source-library.js';

function fakeElf(machine: number, needed: string[]): Buffer {
  const shoff = 64, shentsize = 64, shnum = 3;
  const dynOffset = shoff + shentsize * shnum;
  const dynamic = Buffer.alloc(16 * (needed.length + 1));
  const names = ['', ...needed];
  const strings = Buffer.from(names.join('\0') + '\0');
  const strOffset = dynOffset + dynamic.length;
  let cursor = 1;
  needed.forEach((name, index) => {
    dynamic.writeBigUInt64LE(1n, index * 16);
    dynamic.writeBigUInt64LE(BigInt(cursor), index * 16 + 8);
    cursor += Buffer.byteLength(name) + 1;
  });
  dynamic.writeBigUInt64LE(0n, needed.length * 16);
  const buffer = Buffer.alloc(strOffset + strings.length);
  buffer.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
  buffer.writeUInt16LE(machine, 18);
  buffer.writeBigUInt64LE(BigInt(shoff), 0x28);
  buffer.writeUInt16LE(shentsize, 0x3a);
  buffer.writeUInt16LE(shnum, 0x3c);
  buffer.set(dynamic, dynOffset);
  buffer.set(strings, strOffset);
  const section = (index: number, type: number, offset: number, size: number, link: number) => {
    const base = shoff + index * shentsize;
    buffer.writeUInt32LE(type, base + 4);
    buffer.writeBigUInt64LE(BigInt(offset), base + 0x18);
    buffer.writeBigUInt64LE(BigInt(size), base + 0x20);
    buffer.writeUInt32LE(link, base + 0x28);
  };
  section(1, 6, dynOffset, dynamic.length, 2);
  section(2, 3, strOffset, strings.length, 0);
  return buffer;
}

const remote: SourceRemoteBridge = {
  root: SOURCE_UPLOAD_ROOT,
  machineName: id => id === 'machine-1' ? 'S5000C' : null,
  uploadTarget: id => id === 'machine-1' ? { name: 'S5000C', target: { host: '10.31.31.65', port: 22, username: 'chenmn', workspace_root: '/home/chenmn/phyopt-work' } } : null,
  install: async () => {},
};

function setup(overrides: Partial<SourceRemoteBridge> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-'));
  const db = new DatabaseSync(':memory:');
  const sources = new ProjectSourceStore(db);
  const assets = new LibraryAssetStore(db);
  sources.init(); assets.init();
  const service = new SourceLibraryService(sources, assets, {
    source: path.join(root, 'source-code'),
    asset: path.join(root, 'binary-package'),
  }, () => 0, { ...remote, ...overrides });
  return { root, db, service };
}

test('库包：远程上传解析成功后才写入数据库', async () => {
  const installs: Array<{ name: string; version: string; format: string }> = [];
  const { root, db, service } = setup({
    assetRoot: ASSET_UPLOAD_ROOT,
    installAsset: async input => {
      installs.push({ name: input.name, version: input.version, format: input.format });
      return { architecture: 'aarch64', needed: ['libc.so.6'], sha256: 'a'.repeat(64), fileCount: 3, bytes: 456 };
    },
    removeAsset: async () => {},
  });
  try {
    const asset = await service.importAssetArchive({ name: 'HMPPI', version: '2.5.2', category: 'IPPI', machineId: 'machine-1', format: 'zip', archivePath: 'archive.zip' });
    assert.equal(asset.repository_root, ASSET_UPLOAD_ROOT + '/hmppi/2.5.2');
    assert.equal(asset.name, 'HMPPI');
    assert.equal(asset.machine_name, 'S5000C');
    assert.equal(asset.architecture, 'aarch64');
    assert.deepEqual(asset.needed, ['libc.so.6']);
    assert.equal(asset.file_count, 3);
    assert.equal(asset.bytes, 456);
    assert.deepEqual(installs, [{ name: 'hmppi', version: '2.5.2', format: 'zip' }]);
    assert.equal(service.listAssets().length, 1);

    await assert.rejects(service.importAssetArchive({ name: 'HMPPI', version: '2.5.2', machineId: 'machine-1', format: 'zip', archivePath: 'again.zip' }), (error) =>
      error instanceof SourceLibraryError && error.code === 'ASSET_DUPLICATE');
    await assert.rejects(service.importAssetArchive({ name: 'bad_name', version: '1.0.0', machineId: 'machine-1', format: 'zip', archivePath: 'bad.zip' }), (error) =>
      error instanceof SourceLibraryError && error.code === 'ASSET_INVALID');
    await assert.rejects(service.importAssetArchive({ name: 'valid', version: '1..0', machineId: 'machine-1', format: 'zip', archivePath: 'bad.zip' }), (error) =>
      error instanceof SourceLibraryError && error.code === 'ASSET_INVALID');
    await assert.rejects(service.importAssetArchive({ name: 'valid', version: '1.0.0', machineId: 'machine-1', format: 'rar', archivePath: 'bad.zip' }), (error) =>
      error instanceof SourceLibraryError && error.code === 'ASSET_INVALID');
  } finally { db.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('库包：远程解析失败不写数据库；重复摘要回滚远程目录', async () => {
  let removed = 0;
  const failing = setup({ assetRoot: ASSET_UPLOAD_ROOT, installAsset: async () => { throw new SourceLibraryError('NO_ELF', '目录里没有可解析的 .so / .a。'); } });
  try {
    await assert.rejects(failing.service.importAssetArchive({ name: 'missing', version: '1.0.0', machineId: 'machine-1', format: 'tar.gz', archivePath: 'bad.tgz' }), (error) =>
      error instanceof SourceLibraryError && error.code === 'NO_ELF');
    assert.equal(failing.service.listAssets().length, 0);
  } finally { failing.db.close(); fs.rmSync(failing.root, { recursive: true, force: true }); }

  const duplicate = setup({
    assetRoot: ASSET_UPLOAD_ROOT,
    installAsset: async () => ({ architecture: 'aarch64', needed: [], sha256: 'b'.repeat(64), fileCount: 1, bytes: 1 }),
    removeAsset: async () => { removed += 1; },
  });
  try {
    await duplicate.service.importAssetArchive({ name: 'first-pkg', version: '1.0.0', machineId: 'machine-1', format: 'tar', archivePath: 'one.tar' });
    await assert.rejects(duplicate.service.importAssetArchive({ name: 'second-pkg', version: '1.0.0', machineId: 'machine-1', format: 'tar', archivePath: 'two.tar' }), (error) =>
      error instanceof SourceLibraryError && error.code === 'ASSET_DUPLICATE');
    assert.equal(duplicate.service.listAssets().length, 1);
    assert.equal(removed, 1);
  } finally { duplicate.db.close(); fs.rmSync(duplicate.root, { recursive: true, force: true }); }
});

test('库包：上传解析后写入架构与依赖，重复上传被拒', () => {
  const { root, db, service } = setup();
  try {
    const draft = service.createAsset({ name: 'blas-ft', version: '1.2.0', category: 'BLAS' });
    service.writeAssetFile(draft.asset_id, 'lib/libblas.so', fakeElf(0xb7, ['libc.so.6']));
    const done = service.finalizeAsset(draft.asset_id);
    assert.equal(done.architecture, 'aarch64');
    assert.deepEqual(done.needed, ['libc.so.6']);
    assert.equal(done.sha256?.length, 64);

    const again = service.createAsset({ name: 'blas-ft', version: '1.2.0' });
    service.writeAssetFile(again.asset_id, 'lib/libblas.so', fakeElf(0xb7, ['libc.so.6']));
    assert.throws(() => service.finalizeAsset(again.asset_id), (error) =>
      error instanceof SourceLibraryError && error.code === 'ASSET_DUPLICATE');
  } finally { db.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('库包：架构混装与无 ELF 均被拒绝并清空草稿', () => {
  const { root, db, service } = setup();
  try {
    const mixed = service.createAsset({ name: 'mixed', version: '1.0.0' });
    service.writeAssetFile(mixed.asset_id, 'a.so', fakeElf(0xb7, []));
    service.writeAssetFile(mixed.asset_id, 'b.so', fakeElf(0x3e, []));
    assert.throws(() => service.finalizeAsset(mixed.asset_id), (error) =>
      error instanceof SourceLibraryError && error.code === 'ARCH_MISMATCH');

    const empty = service.createAsset({ name: 'empty', version: '1.0.0' });
    service.writeAssetFile(empty.asset_id, 'readme.txt', Buffer.from('hello'));
    assert.throws(() => service.finalizeAsset(empty.asset_id), (error) =>
      error instanceof SourceLibraryError && error.code === 'NO_ELF');
  } finally { db.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('源码仓库：上传成功后才写入数据库，目录名转小写', async () => {
  const installs: Array<{ directory: string; root: string }> = [];
  const { root, db, service } = setup({ install: async input => { installs.push(input); } });
  try {
    const source = await service.importSourceArchive({ name: 'IPPI-FT', machineId: 'machine-1', archivePath: 'archive.zip' });
    assert.equal(source.repository_root, SOURCE_UPLOAD_ROOT + '/ippi-ft');
    assert.equal(source.machine_id, 'machine-1');
    assert.equal(source.machine_name, 'S5000C');
    assert.equal(installs.length, 1);
    assert.equal(installs[0].directory, 'ippi-ft');
    assert.equal(installs[0].root, SOURCE_UPLOAD_ROOT);
    assert.equal(service.listSources().length, 1);

    await assert.rejects(service.importSourceArchive({ name: 'ippi-ft', machineId: 'machine-1', archivePath: 'again.zip' }), (error) =>
      error instanceof SourceLibraryError && error.code === 'SOURCE_EXISTS');
    assert.equal(installs.length, 1);
    await assert.rejects(service.importSourceArchive({ name: '无效名称', machineId: 'machine-1', archivePath: 'bad.zip' }), (error) =>
      error instanceof SourceLibraryError && error.code === 'SOURCE_INVALID');
    await assert.rejects(service.importSourceArchive({ name: 'ippi-ft', machineId: 'missing', archivePath: 'bad.zip' }), (error) =>
      error instanceof SourceLibraryError && error.code === 'SOURCE_INVALID');

    service.removeSource(source.source_id);
    assert.equal(service.listSources().length, 0);
    assert.equal(service.listRemovedSources().length, 1);
    assert.ok(service.listRemovedSources()[0].removed_at);
    await assert.rejects(service.importSourceArchive({ name: 'ippi-ft', machineId: 'machine-1', archivePath: 'again.zip' }), (error) =>
      error instanceof SourceLibraryError && error.code === 'SOURCE_EXISTS' && /已移除/.test(error.message));
    service.restoreSource(source.source_id);
    assert.equal(service.listSources().length, 1);
    assert.equal(service.listRemovedSources().length, 0);
  } finally { db.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('源码仓库：远程解压失败时不写数据库', async () => {
  const { root, db, service } = setup({ install: async () => { throw new SourceLibraryError('SOURCE_UPLOAD_FAILED', '上传失败'); } });
  try {
    await assert.rejects(service.importSourceArchive({ name: 'ippi-ft', machineId: 'machine-1', archivePath: 'archive.zip' }), (error) =>
      error instanceof SourceLibraryError && error.code === 'SOURCE_UPLOAD_FAILED');
    assert.equal(service.listSources().length, 0);
  } finally { db.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('源码仓库：创建、写文件、软移除与恢复', () => {
  const { root, db, service } = setup();
  try {
    const source = service.createSource({ name: 'blas-ft' });
    assert.match(source.repository_root, /source-code/);
    service.writeSourceFile(source.source_id, 'src/main.c', Buffer.from('int main(){}'));
    assert.equal(fs.readFileSync(path.join(source.repository_root, 'src/main.c'), 'utf8'), 'int main(){}');
    assert.equal(service.listSources().length, 1);
    service.removeSource(source.source_id);
    assert.equal(service.listSources().length, 0);
    assert.equal(service.listRemovedSources().length, 1);
    assert.ok(service.listRemovedSources()[0].removed_at);
    assert.equal(fs.existsSync(source.repository_root), true);
    service.restoreSource(source.source_id);
    assert.equal(service.listSources().length, 1);
    assert.equal(service.listRemovedSources().length, 0);
  } finally { db.close(); fs.rmSync(root, { recursive: true, force: true }); }
});