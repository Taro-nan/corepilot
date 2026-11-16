import assert from 'node:assert/strict';
import test from 'node:test';
import type { PrecisionLocalService } from '../src/application/precision-local-service.js';
import { startWebFixture } from './web-fixture.js';

test('public ARM manifest preflight validates declarations without executing a Runner', async () => {
  const fixture = await startWebFixture({ precisionLocal: (): PrecisionLocalService => { throw new Error('preflight must not create an executor'); } });
  try {
    const item = (name: string) => ({ path: `/runtime/${name}`, sha256: 'a'.repeat(64) });
    const manifest = { driver: item('driver'), ft: item('ft.so'), hmppi: item('hm.so'), loader: item('ld.so'),
      runtime_dir: '/runtime', preloads: ['core.so'], dependencies: [item('core.so')] };
    const send = (value: unknown) => fetch(`${fixture.url}/v1/precision/arm-assets/validate`, { method: 'POST',
      headers: { authorization: `Bearer ${fixture.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ manifest: value }) });
    const good = await send(manifest);
    assert.equal(good.status, 200);
    const response = await good.json() as { valid: boolean; note: string; dependencies: number };
    assert.equal(response.valid, true); assert.equal(response.dependencies, 1); assert.match(response.note, /尚未检查目标机/);
    const bad = await send({ ...manifest, preloads: ['missing.so'] });
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as { error: { code: string } }).error.code, 'PRECISION_ARM_ASSETS_INVALID');
  } finally { await fixture.close(); }
});
