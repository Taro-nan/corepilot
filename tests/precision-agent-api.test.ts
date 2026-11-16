import test from 'node:test';
import assert from 'node:assert/strict';
import { startWebFixture } from './web-fixture.js';

test('precision agent HTTP API exposes inventory and mapping review using existing assets', async () => {
  const fixture = await startWebFixture();
  try {
    const project = fixture.projects.add({ name: 'Precision API fixture', repository_root: fixture.repo, config_path: fixture.configPath });
    const asset = fixture.testing.assets.create({ name: 'comparison', version: '1' });
    await fixture.testing.assets.upload(asset.asset_id, 'include/kernel.h', (async function* () { yield Buffer.from('int kernel(void);\n'); })());
    await fixture.testing.assets.upload(asset.asset_id, 'lib/libcomparison.so', (async function* () { yield Buffer.from('fixture'); })());
    await fixture.testing.assets.finalize(asset.asset_id, { entry_path: 'lib/libcomparison.so' });
    const headers = { authorization: `Bearer ${fixture.token}`, 'content-type': 'application/json' };
    const scan = await fetch(`${fixture.url}/v1/precision-agent/projects/${project.project_id}/inventory`, { method: 'POST', headers, body: JSON.stringify({ asset_ids: [asset.asset_id] }) });
    assert.equal(scan.status, 200);
    const inventory = (await scan.json() as { inventory: { entries: Array<{ function_name: string }> } }).inventory;
    assert.ok(inventory.entries.some(item => item.function_name === 'kernel'));
    const mappingsResponse = await fetch(`${fixture.url}/v1/precision-agent/projects/${project.project_id}/mappings`, { headers: { authorization: `Bearer ${fixture.token}` } });
    assert.equal(mappingsResponse.status, 200);
    const mappings = (await mappingsResponse.json() as { mappings: Array<{ mapping_id: string; state: string }> }).mappings;
    assert.equal(mappings.length, 1);
    const confirm = await fetch(`${fixture.url}/v1/precision-agent/projects/${project.project_id}/mappings/${mappings[0].mapping_id}/confirm`, { method: 'POST', headers, body: '{}' });
    assert.equal(confirm.status, 200);
    assert.equal((await confirm.json() as { mapping: { state: string } }).mapping.state, 'CONFIRMED');
  } finally { await fixture.close(); }
});
