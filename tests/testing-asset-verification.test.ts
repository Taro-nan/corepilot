import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TestingAssetService } from '../src/application/testing-assets.js';
import { ApiError } from '../src/core/api-error.js';
import { TestingStore } from '../src/storage/testing-store.js';

test('asset verification hashes every byte across chunk boundaries and detects same-size changes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-asset-verify-'));
  try {
    const service = new TestingAssetService(new TestingStore(root));
    const asset = service.create({ name: 'offline chunk fixture' });
    const data = [Buffer.alloc(64 * 1024 + 7, 3), Buffer.alloc(1024 * 1024 + 19, 5), Buffer.alloc(2 * 1024 * 1024 + 31, 9)];
    const paths = ['lib/entry.so', 'lib/dependency.so', 'include/fixture.h'];
    for (let index = 0; index < data.length; index++) {
      const bytes = data[index];
      const file = await service.upload(asset.asset_id, paths[index], (async function* () {
        for (let offset = 0; offset < bytes.length; offset += 128 * 1024) yield bytes.subarray(offset, offset + 128 * 1024);
      })());
      assert.equal(file.bytes, bytes.length);
      assert.equal(file.sha256, createHash('sha256').update(bytes).digest('hex'));
    }
    const fixed = await service.finalize(asset.asset_id, { entry_path: paths[0] });
    assert.equal((await service.verify(asset.asset_id)).sha256, fixed.sha256);
    const filename = path.join(service.filesRoot(asset.asset_id), ...paths[1].split('/'));
    const descriptor = fs.openSync(filename, 'r+');
    try { fs.writeSync(descriptor, Buffer.from([0xff]), 0, 1, 1024 * 1024); } finally { fs.closeSync(descriptor); }
    await assert.rejects(service.verify(asset.asset_id), error => error instanceof ApiError && error.code === 'TEST_ASSET_CHANGED');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
