import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { readOracleHeaderEvidence } from '../src/application/precision-oracle-header-evidence.js';
import { TestingAssetService } from '../src/application/testing-assets.js';
import { TestingStore } from '../src/storage/testing-store.js';

const headerPath = 'include/ops.h';
async function fixture(t: TestContext, header: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oracle-headers-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new TestingStore(dir);
  const assets = new TestingAssetService(store);
  const assetId = assets.create({ name: 'offline headers' }).asset_id;
  for (const [relative, content] of [[headerPath, header], ['lib/main.so', 'entry'], ['lib/first.so', 'dependency']]) {
    await assets.upload(assetId, relative, (async function* () { yield Buffer.from(content); })());
  }
  const record = await assets.finalize(assetId, { entry_path: 'lib/main.so', preload_paths: ['lib/first.so'] });
  const input = { assets, assetId, assetDigest: record.sha256! };
  function read(...symbols: string[]) {
    return readOracleHeaderEvidence({ ...input, declarations: symbols.map(symbol => ({ symbol, path: headerPath, mapping_id: symbol })) });
  }
  return { input, read, dir, store, root: assets.filesRoot(assetId) };
}

test('a shared block follows the complete family through multiline declarations and blank lines', async t => {
  const header = [
    '/** Other operation. */',
    'int Pixel_Range_Less_8u_C1(const char *src);',
    '/**',
    ' * @brief The upper and lower thresholds apply independently.',
    ' * @param[out] dst Receives the result.',
    ' */',
    'int Pixel_Range_LessGreater_8u_C1(const char *src,',
    '                                 char *dst);',
    '',
    'int Pixel_Range_LessGreater_16s_C3(const short *src, short dst[3]);',
    'int Pixel_Range_LessGreaterEqual_16s_C3(const short *src, short dst[3]);',
    'int Pixel_Range_LessGreater_32f_C3(const float *src, float dst[3]);',
  ].join('\r\n');
  const { input, read } = await fixture(t, header);
  const [direct, inherited, other, afterOther] = await read('Pixel_Range_LessGreater_8u_C1',
    'Pixel_Range_LessGreater_16s_C3', 'Pixel_Range_LessGreaterEqual_16s_C3', 'Pixel_Range_LessGreater_32f_C3');
  assert.equal(direct.documentation?.scope, 'declaration');
  assert.deepEqual(inherited.declaration, { line: 10, text: header.split('\r\n')[9] });
  assert.deepEqual(inherited.documentation, { line: 3, text: header.split('\r\n').slice(2, 6).join('\r\n'), scope: 'overload_family' });
  assert.equal(inherited.asset_id, input.assetId);
  assert.equal(inherited.path, headerPath);
  assert.equal(inherited.sha256, createHash('sha256').update(header).digest('hex'));
  for (const row of [other, afterOther]) {
    assert.ok(row.declaration);
    assert.equal(row.documentation, undefined);
    assert.ok(row.limitation);
  }
});

test('exact declarations exclude comments, macros, strings, duplicate declarations and documentation for a named sibling', async t => {
  const { read } = await fixture(t, [
    '// int ghost(int p);',
    '#define CALL(x) macro_call(x);',
    'const char *sample = "int quoted(int p);";',
    'void dup(int p);',
    'void dup(float p);',
    '/// Exact declaration.',
    '/// @return a count',
    'int direct(int arg);',
    '/** @fn int Kernel_Add_8u(int p) */',
    'int Kernel_Add_8u(int p);',
    'int Kernel_Add_16s(int p);',
    '/** A declaration in a different conditional branch. */',
    '#ifdef SOMETHING',
    'int conditional(int p);',
    '#endif',
    '#define EXAMPLE(x) \\',
    '  int macro_continuation(int p);',
    '/** @file Example header. */',
    'int undocumented(int p);',
    '/** Only a variant with a different trailing operation. */',
    'int Pixel_Compute_8u_extract(int p);',
    'int Pixel_Compute_16s_restore(int p);',
  ].join('\n'));
  const [ghost, macro, quoted, dup, direct, named, conditional, continuation, fileDoc, otherOperation] = await read(
    'ghost', 'macro_call', 'quoted', 'dup', 'direct', 'Kernel_Add_16s', 'conditional', 'macro_continuation',
    'undocumented', 'Pixel_Compute_16s_restore');
  for (const row of [ghost, macro, quoted, dup, continuation]) {
    assert.equal(row.declaration, undefined);
    assert.ok(row.limitation);
  }
  assert.deepEqual(direct.documentation, { line: 6, text: '/// Exact declaration.\n/// @return a count', scope: 'declaration' });
  for (const row of [named, conditional, fileDoc, otherOperation]) {
    assert.ok(row.declaration);
    assert.equal(row.documentation, undefined);
    assert.ok(row.limitation);
  }
});

test('rejects changed bytes, replaced manifest and mismatched package pin', async t => {
  const header = '/** First. */\nint op(void);';
  const { input, read, root, store } = await fixture(t, header);
  const declarations = [{ mapping_id: 'm', symbol: 'op', path: headerPath }];
  await assert.rejects(readOracleHeaderEvidence({ ...input, declarations, assetDigest: '0'.repeat(64) }), /身份/);
  const changed = header.replace('First', 'Other');
  await fs.writeFile(path.join(root, headerPath), changed);
  await assert.rejects(read('op'), /变化/);
  const manifest = store.asset(input.assetId);
  manifest.files.find(file => file.path === headerPath)!.sha256 = createHash('sha256').update(changed).digest('hex');
  store.saveAsset(manifest);
  await assert.rejects(read('op'), /清单摘要/);
});

test('only selected manifest headers can yield evidence and a directory link is rejected even for identical bytes', async t => {
  const { input, root, read, dir } = await fixture(t, 'int op(void);');
  for (const relative of ['../include/ops.h', 'include/../ops.h', 'C:/outside.h']) {
    await assert.rejects(readOracleHeaderEvidence({ ...input, declarations: [{ mapping_id: 'm', symbol: 'op', path: relative }] }), /路径/);
  }
  for (const relative of ['include/absent.h', 'lib/main.so']) {
    const [row] = await readOracleHeaderEvidence({ ...input, declarations: [{ mapping_id: 'm', symbol: 'op', path: relative }] });
    assert.ok(row.limitation);
    assert.equal(row.sha256, undefined);
  }
  const outside = path.join(dir, 'outside');
  await fs.rename(path.join(root, 'include'), outside);
  await fs.symlink(outside, path.join(root, 'include'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(read('op'), /普通文件或目录/);
});

test('output and input are bounded and cancellation propagates', async t => {
  const { read, input } = await fixture(t, '/**' + '汉'.repeat(4000) + '*/\nint op(void);');
  const [row] = await read('op');
  assert.equal(row.documentation?.truncated, true);
  assert.ok(Buffer.byteLength(row.documentation!.text) <= 6144);
  assert.ok(!row.documentation!.text.includes('\uFFFD'));
  assert.ok(row.limitation);
  await assert.rejects(readOracleHeaderEvidence({ ...input, declarations: [], signal: AbortSignal.abort() }), { name: 'AbortError' });
  const large = await fixture(t, 'int op(void);\n' + ' '.repeat(4 * 1024 * 1024));
  const [limited] = await large.read('op');
  assert.equal(limited.sha256, undefined);
  assert.match(limited.limitation!, /上限/);
});
