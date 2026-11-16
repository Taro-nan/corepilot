import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePrecisionArmAssets } from '../src/application/precision-arm-assets.js';

const item = (name: string) => ({ path: `/runtime/${name}`, sha256: 'a'.repeat(64) });
const manifest = () => ({ driver: item('driver'), ft: item('ft.so'), hmppi: item('hm.so'), loader: item('ld.so'),
  runtime_dir: '/runtime', preloads: ['core.so'], dependencies: [item('core.so')] });

test('ARM assets retain explicit target paths and fixed dependency identities', () => {
  const value = manifest(); assert.deepEqual(parsePrecisionArmAssets(value), value);
});
test('ARM assets reject noncanonical paths, invalid hashes and unknown preloads', () => {
  assert.throws(() => parsePrecisionArmAssets({ ...manifest(), ft: item('../other.so') }), /路径/);
  assert.throws(() => parsePrecisionArmAssets({ ...manifest(), runtime_dir: '/runtime:/other' }), /冒号/);
  assert.throws(() => parsePrecisionArmAssets({ ...manifest(), loader: { ...item('ld.so'), sha256: 'wrong' } }), /SHA-256/);
  assert.throws(() => parsePrecisionArmAssets({ ...manifest(), preloads: ['other.so'] }), /缺少固定身份/);
  assert.throws(() => parsePrecisionArmAssets({ ...manifest(), preloads: ['core.so', 'core.so'] }), /重复/);
});
test('ARM assets reject conflicting hashes for the same path and unsupported manifest types', () => {
  assert.throws(() => parsePrecisionArmAssets({ ...manifest(), ft: { ...item('core.so'), sha256: 'b'.repeat(64) } }), /不同摘要/);
  assert.throws(() => parsePrecisionArmAssets({ ...manifest(), preloads: ['../core.so'] }), /名称/);
  assert.throws(() => parsePrecisionArmAssets({ ...manifest(), dependencies: [] }), /清单/);
  assert.throws(() => parsePrecisionArmAssets(null), /对象/);
});
