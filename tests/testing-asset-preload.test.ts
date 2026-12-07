import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ApiClient } from '../src/client/api-client.js';
import { startWebFixture } from './web-fixture.js';

test('asset HTTP preserves ordered preload identity and legacy compatibility', async () => {
  const fixture = await startWebFixture();
  try {
    const api = new ApiClient(fixture.url, { token: fixture.token });
    const prepare = async (name: string) => {
      const { asset } = await api.testing.createAsset({ name, category: 'test' });
      for (const file of ['lib/main.so', 'lib/a.so', 'lib/b.so', 'include/a.h'])
        await api.testing.uploadAssetFile(asset.asset_id, file, new TextEncoder().encode(file));
      return asset.asset_id;
    };
    const id = await prepare('ordered');
    const rawFinalize = (preload_paths: unknown) => fetch(`${fixture.url}/v1/testing-assets/${id}/finalize`, {
      method: 'POST', headers: { authorization: `Bearer ${fixture.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ entry_path: 'lib/main.so', preload_paths }),
    });
    for (const invalid of [null, 'lib/a.so', [7], ['../a.so'], ['/tmp/a.so'], ['lib/main.so'], ['include/a.h'], ['lib/no.so'], ['lib/a.so', 'lib/a.so']])
      assert.equal((await rawFinalize(invalid)).status, 400, JSON.stringify(invalid));
    const { asset } = await api.testing.finalizeAsset(id, 'lib/main.so', ['lib/b.so', 'lib/a.so']);
    assert.deepEqual(asset.preload_paths, ['lib/b.so', 'lib/a.so']);
    assert.deepEqual((await api.testing.listAssets()).assets.find(item => item.asset_id === id)?.preload_paths, asset.preload_paths);
    assert.deepEqual((await fixture.testing.assets.verify(id)).preload_paths, asset.preload_paths);
    assert.equal((await api.testing.finalizeAsset(id, 'lib/main.so', asset.preload_paths)).asset.sha256, asset.sha256);
    assert.equal((await rawFinalize(['lib/a.so', 'lib/b.so'])).status, 409);
    assert.equal((await rawFinalize([])).status, 409);
    assert.equal((await api.testing.finalizeAsset(id, 'lib/main.so')).asset.sha256, asset.sha256);

    const reversed = (await api.testing.finalizeAsset(await prepare('reversed'), 'lib/main.so', ['lib/a.so', 'lib/b.so'])).asset;
    assert.notEqual(reversed.sha256, asset.sha256);
    const legacy = (await api.testing.finalizeAsset(await prepare('legacy'), 'lib/main.so')).asset;
    const legacyHash = createHash('sha256').update('lib/main.so').update('\0');
    for (const file of legacy.files) legacyHash.update(file.path).update('\0').update(file.sha256).update('\0');
    assert.equal(legacy.sha256, legacyHash.digest('hex'));
    assert.equal(legacy.preload_paths, undefined);
    const empty = (await api.testing.finalizeAsset(await prepare('empty'), 'lib/main.so', [])).asset;
    assert.equal(empty.sha256, legacy.sha256);
    assert.equal((await fixture.testing.assets.verify(legacy.asset_id)).sha256, legacy.sha256);
    const metadata = path.join(fixture.dataDir, 'testing', 'assets', id, 'asset.json');
    const original = fs.readFileSync(metadata, 'utf8');
    fs.writeFileSync(metadata, JSON.stringify({ ...JSON.parse(original), preload_paths: ['lib/a.so', 'lib/b.so'] }));
    await assert.rejects(fixture.testing.assets.verify(id), /配置或身份已变化/);
    fs.writeFileSync(metadata, JSON.stringify({ ...JSON.parse(original), sha256: '0'.repeat(64) }));
    await assert.rejects(fixture.testing.assets.verify(id), /配置或身份已变化/);
    fs.writeFileSync(metadata, JSON.stringify({ ...JSON.parse(original), preload_paths: [] }));
    await assert.rejects(fixture.testing.assets.verify(id), /配置或身份已变化/);
    fs.writeFileSync(metadata, original);
    const legacyMetadata = path.join(fixture.dataDir, 'testing', 'assets', legacy.asset_id, 'asset.json');
    const legacyOriginal = fs.readFileSync(legacyMetadata, 'utf8');
    fs.writeFileSync(legacyMetadata, JSON.stringify({ ...JSON.parse(legacyOriginal), preload_paths: [] }));
    assert.equal((await fixture.testing.assets.verify(legacy.asset_id)).sha256, legacy.sha256);
    assert.equal(fixture.modelRequests.inference, 0);
  } finally { await fixture.close(); }
});
