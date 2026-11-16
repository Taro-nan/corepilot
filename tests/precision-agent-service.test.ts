import test from 'node:test';
import assert from 'node:assert/strict';
import { PrecisionAgentService } from '../src/application/precision-agent-service.js';
import { startWebFixture } from './web-fixture.js';

test('precision agent reuses repository inspection and testing assets for an auditable API inventory', async () => {
  const fixture = await startWebFixture();
  try {
    const project = fixture.projects.add({ name: 'Precision inventory fixture', repository_root: fixture.repo, config_path: fixture.configPath });
    const asset = fixture.testing.assets.create({ name: 'Uploaded comparison library', version: '1.0.0' });
    await fixture.testing.assets.upload(asset.asset_id, 'include/kernel.h', (async function* () { yield Buffer.from('int kernel(void);\n'); })());
    await fixture.testing.assets.upload(asset.asset_id, 'lib/libkernel.so', (async function* () { yield Buffer.from('not a real binary'); })());
    await fixture.testing.assets.finalize(asset.asset_id, { entry_path: 'lib/libkernel.so' });
    const service = new PrecisionAgentService(fixture.dataDir, fixture.projects, fixture.testing);
    const inventory = await service.inventory(project.project_id, [asset.asset_id]);
    assert.ok(inventory.digest.length === 64);
    assert.ok(inventory.entries.some(item => item.source_kind === 'PROJECT_SOURCE' && item.function_name === 'kernel'));
    assert.ok(inventory.entries.some(item => item.source_kind === 'LIBRARY_ASSET' && item.function_name === 'kernel'));
    const mappings = service.mappings(project.project_id);
    assert.equal(mappings.length, 1);
    assert.equal(mappings[0].members.length, 2);
    assert.equal(mappings[0].state, 'NEEDS_REVIEW');
    const confirmed = service.confirmMapping(project.project_id, mappings[0].mapping_id);
    assert.equal(confirmed.state, 'CONFIRMED');
  } finally { await fixture.close(); }
});
