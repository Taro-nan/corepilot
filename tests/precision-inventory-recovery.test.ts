import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PrecisionAgentService } from '../src/application/precision-agent-service.js';
import { precisionGenerationEvidence } from '../src/application/precision-generation-evidence.js';
import { TestingStore } from '../src/storage/testing-store.js';
import { startWebFixture } from './web-fixture.js';

test('interleaved identical scans reuse one inventory, while archived work retains its own mappings after restart', async () => {
  const f = await startWebFixture();
  f.precisionAgent.stopBackground();
  try {
    const machine = f.projects.machines.save({ name: 'offline fixture', runner: { mode: 'rpc', endpoint: 'http://127.0.0.1:9', token: 'fixture' },
      target: { ssh_alias: 'fixture', workspace_root: '/tmp/fixture' } });
    const config = JSON.parse(fs.readFileSync(f.configPath, 'utf8'));
    config.runner = { mode: 'rpc', machine_id: machine.machine_id };
    fs.writeFileSync(f.configPath, JSON.stringify(config));
    const project = f.projects.add({ name: 'inventory recovery', repository_root: f.repo, config_path: f.configPath, source_branch: 'main' });
    async function asset(name: string) {
      const created = f.testing.assets.create({ name });
      await f.testing.assets.upload(created.asset_id, 'api.h', (async function* () { yield Buffer.from('int kernel(void);\n'); })());
      await f.testing.assets.upload(created.asset_id, 'lib.so', (async function* () { yield Buffer.from(`fixture-${name}`); })());
      return f.testing.assets.finalize(created.asset_id, { entry_path: 'lib.so' });
    }
    const candidate = await asset('candidate'), baseline = await asset('baseline'), other = await asset('other');
    const ids = [candidate.asset_id, baseline.asset_id];
    const scan = async () => {
      const response = await fetch(`${f.url}/v1/precision-agent/projects/${project.project_id}/inventory`, { method: 'POST',
        headers: { authorization: `Bearer ${f.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ asset_ids: ids }) });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { inventory: Awaited<ReturnType<PrecisionAgentService['inventory']>> }).inventory;
    };
    const [tabA, tabB] = await Promise.all([scan(), scan()]);
    assert.equal(tabA.inventory_id, tabB.inventory_id);
    assert.equal(tabA.digest, tabB.digest);
    assert.deepEqual(tabA.asset_digests, { [candidate.asset_id]: candidate.sha256, [baseline.asset_id]: baseline.sha256 });
    const mapping = f.precisionAgent.mappings(project.project_id).find(item => item.members.some(member => member.function_name === 'kernel'))!;
    assert.ok(mapping);
    const input = { project_id: project.project_id, inventory_id: tabA.inventory_id, mapping_ids: [mapping.mapping_id], asset_ids: ids,
      candidate_asset_id: candidate.asset_id, baseline_asset_ids: [baseline.asset_id] };
    const restarted = new PrecisionAgentService(f.dataDir, f.projects, f.testing);
    const repeated = await restarted.inventory(project.project_id, ids);
    assert.equal(repeated.inventory_id, tabA.inventory_id);
    assert.equal(restarted.mappings(project.project_id).find(item => item.mapping_id === mapping.mapping_id)?.mapping_id, mapping.mapping_id);
    const newer = await restarted.inventory(project.project_id, [...ids, other.asset_id]);
    assert.notEqual(newer.inventory_id, tabA.inventory_id);
    const currentMappings = structuredClone(restarted.mappings(project.project_id));
    const control = f.controlIdentity.current();
    const oldTabWork = await restarted.createWork(input, 'old-tab-after-restart', control);
    assert.equal(oldTabWork.inventory_id, tabA.inventory_id);
    assert.equal(oldTabWork.inventory_digest, tabA.digest);
    assert.ok(oldTabWork.mapping_digests?.[mapping.mapping_id]);
    assert.equal(oldTabWork.items[0].function_name, 'kernel');
    const duplicate = await restarted.createWork(input, 'old-tab-after-restart', control);
    assert.equal(duplicate.work_id, oldTabWork.work_id);
    const response = await fetch(`${f.url}/v1/precision-agent/work`, { method: 'POST', headers: { authorization: `Bearer ${f.token}`,
      'content-type': 'application/json', 'idempotency-key': 'old-tab-http' }, body: JSON.stringify(input) });
    assert.equal(response.status, 202, await response.clone().text());
    assert.equal((await response.json() as { work: { inventory_id: string } }).work.inventory_id, tabA.inventory_id);
    await assert.rejects(restarted.createWork({ ...input, mapping_ids: [currentMappings[0].mapping_id] }, 'wrong-mapping', control), /不属于当前清单/);

    const store = new TestingStore(f.dataDir);
    store.updatePrecisionWork(oldTabWork.work_id, current => {
      current.phase = 'AWAITING_APPROVAL'; current.groups = [{ title: 'fixture', rationale: 'fixture', mapping_ids: [mapping.mapping_id] }];
      current.library_load_preflight = { state: 'PASSED', experiment_id: 'fixture', message: 'offline fixture' }; return true;
    });
    (restarted as any).preparationControl = () => control;
    const approved = await restarted.approveWork(oldTabWork.work_id, control);
    assert.equal(approved.phase, 'RUNNING');
    assert.equal(restarted.getInventory(project.project_id).inventory_id, newer.inventory_id);
    assert.deepEqual(restarted.mappings(project.project_id), currentMappings);
    const oldMappingsPath = path.join(f.dataDir, 'precision-agent', project.project_id, 'inventories', tabA.inventory_id, 'mappings.json');
    const oldMappings = JSON.parse(fs.readFileSync(oldMappingsPath, 'utf8'));
    assert.equal(oldMappings.find((item: any) => item.mapping_id === mapping.mapping_id).state, 'CONFIRMED');
    await (restarted as any).checkWorkIdentity(approved);
    const evidence = await precisionGenerationEvidence(f.dataDir, project.project_id, 'kernel', null,
      { inventory_id: tabA.inventory_id, mapping_id: mapping.mapping_id, asset_ids: ids, candidate_asset_id: candidate.asset_id, baseline_asset_ids: [baseline.asset_id] });
    assert.equal(evidence.inventory_digest, tabA.digest);
    assert.equal(evidence.mapping_id, mapping.mapping_id);

    const pending = await restarted.createWork(input, 'changed-mapping', control);
    store.updatePrecisionWork(pending.work_id, current => {
      current.phase = 'AWAITING_APPROVAL'; current.groups = [{ title: 'fixture', rationale: 'fixture', mapping_ids: [mapping.mapping_id] }];
      current.library_load_preflight = { state: 'PASSED', experiment_id: 'fixture', message: 'offline fixture' }; return true;
    });
    oldMappings.find((item: any) => item.mapping_id === mapping.mapping_id).members.find((member: any) => member.asset_id === baseline.asset_id).function_name = 'other_function';
    fs.writeFileSync(oldMappingsPath, JSON.stringify(oldMappings));
    await assert.rejects(restarted.approveWork(pending.work_id, control), /所选映射无法核对/);
    assert.equal(store.precisionWork(pending.work_id).phase, 'AWAITING_APPROVAL');
    assert.equal(f.modelRequests.inference, 0);
  } finally { await f.close(); }
});

test('an archived legacy inventory without package digests is not silently rebound', async () => {
  const f = await startWebFixture();
  f.precisionAgent.stopBackground();
  try {
    const machine = f.projects.machines.save({ name: 'offline fixture', runner: { mode: 'rpc', endpoint: 'http://127.0.0.1:9', token: 'fixture' },
      target: { ssh_alias: 'fixture', workspace_root: '/tmp/fixture' } });
    const config = JSON.parse(fs.readFileSync(f.configPath, 'utf8'));
    config.runner = { mode: 'rpc', machine_id: machine.machine_id };
    fs.writeFileSync(f.configPath, JSON.stringify(config));
    const project = f.projects.add({ name: 'legacy inventory recovery', repository_root: f.repo, config_path: f.configPath });
    const created = f.testing.assets.create({ name: 'baseline' });
    await f.testing.assets.upload(created.asset_id, 'api.h', (async function* () { yield Buffer.from('int kernel(void);\n'); })());
    await f.testing.assets.upload(created.asset_id, 'lib.so', (async function* () { yield Buffer.from('fixture'); })());
    const asset = await f.testing.assets.finalize(created.asset_id, { entry_path: 'lib.so' });
    const scanned = await f.precisionAgent.inventory(project.project_id, [asset.asset_id]);
    const mapping = f.precisionAgent.mappings(project.project_id).find(item => item.members.some(member => member.function_name === 'kernel'))!;
    const root = path.join(f.dataDir, 'precision-agent', project.project_id);
    const legacy = { ...scanned };
    delete legacy.asset_digests;
    const { createHash } = await import('node:crypto');
    legacy.digest = createHash('sha256').update(JSON.stringify({ ...legacy, digest: undefined })).digest('hex');
    fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify(legacy));
    await f.precisionAgent.inventory(project.project_id, [asset.asset_id]);
    await assert.rejects(f.precisionAgent.createWork({ project_id: project.project_id, inventory_id: legacy.inventory_id,
      mapping_ids: [mapping.mapping_id], asset_ids: [asset.asset_id], baseline_asset_ids: [asset.asset_id] }, 'legacy-tab', f.controlIdentity.current()), /缺少库包固定版本/);
    assert.equal(f.modelRequests.inference, 0);
  } finally { await f.close(); }
});

test('large approval confirms all pinned mappings in one batch and invalidates changed snapshots', async () => {
  const f = await startWebFixture();
  f.precisionAgent.stopBackground();
  try {
    const machine = f.projects.machines.save({ name: 'offline fixture', runner: { mode: 'rpc', endpoint: 'http://127.0.0.1:9', token: 'fixture' },
      target: { ssh_alias: 'fixture', workspace_root: '/tmp/fixture' } });
    const config = JSON.parse(fs.readFileSync(f.configPath, 'utf8'));
    config.runner = { mode: 'rpc', machine_id: machine.machine_id };
    fs.writeFileSync(f.configPath, JSON.stringify(config));
    const project = f.projects.add({ name: 'batch mappings', repository_root: f.repo, config_path: f.configPath });
    const header = Array.from({ length: 40 }, (_, i) => `int api_${String(i).padStart(2, '0')}(void);`).join('\n') + '\n';
    async function asset(name: string) {
      const created = f.testing.assets.create({ name });
      await f.testing.assets.upload(created.asset_id, 'api.h', (async function* () { yield Buffer.from(header); })());
      await f.testing.assets.upload(created.asset_id, 'lib.so', (async function* () { yield Buffer.from(`fixture-${name}`); })());
      return f.testing.assets.finalize(created.asset_id, { entry_path: 'lib.so' });
    }
    const candidate = await asset('candidate'), baseline = await asset('baseline'), ids = [candidate.asset_id, baseline.asset_id];
    const inventory = await f.precisionAgent.inventory(project.project_id, ids);
    const mappings = f.precisionAgent.mappings(project.project_id).filter(item => item.label.startsWith('api_'));
    assert.equal(mappings.length, 40);
    const control = f.controlIdentity.current(), service = new PrecisionAgentService(f.dataDir, f.projects, f.testing);
    const worker = service as any;
    worker.preparationControl = () => control;
    const work = await service.createWork({ project_id: project.project_id, inventory_id: inventory.inventory_id,
      mapping_ids: mappings.map(item => item.mapping_id), asset_ids: ids, candidate_asset_id: candidate.asset_id, baseline_asset_ids: [baseline.asset_id] }, 'large-work', control);
    const store = new TestingStore(f.dataDir);
    store.updatePrecisionWork(work.work_id, current => {
      current.phase = 'AWAITING_APPROVAL'; current.groups = [{ title: 'fixture', rationale: 'fixture', mapping_ids: mappings.map(item => item.mapping_id) }];
      current.library_load_preflight = { state: 'PASSED', experiment_id: 'fixture', message: 'offline fixture' }; return true;
    });
    const before = worker.workSnapshot(work), again = worker.workSnapshot(work);
    assert.strictEqual(before.inventory, again.inventory);
    assert.strictEqual(before.mappings, again.mappings);
    const destination = path.join(f.dataDir, 'precision-agent', project.project_id);
    const writes: string[] = [], rename = fs.renameSync;
    (fs as any).renameSync = (from: fs.PathLike, to: fs.PathLike) => {
      if (String(to).startsWith(destination)) writes.push(String(to));
      return rename(from, to);
    };
    let approved;
    try { approved = await service.approveWork(work.work_id, control); }
    finally { (fs as any).renameSync = rename; }
    assert.equal(approved.phase, 'RUNNING');
    assert.equal(writes.filter(name => name.endsWith('mappings.json')).length, 2);
    assert.equal(writes.filter(name => name.endsWith('inventory.json')).length, 0);
    assert.ok(before.mappings.filter((item: any) => item.label.startsWith('api_')).every((item: any) => item.state !== 'CONFIRMED'));
    const after = worker.workSnapshot(approved);
    assert.notStrictEqual(after.mappings, before.mappings);
    assert.ok(after.mappings.filter((item: any) => item.label.startsWith('api_')).every((item: any) => item.state === 'CONFIRMED'));
    await worker.checkWorkIdentity(approved);
    const currentMappings = path.join(destination, 'mappings.json');
    const changed = JSON.parse(fs.readFileSync(currentMappings, 'utf8'));
    changed.find((item: any) => item.mapping_id === mappings[0].mapping_id).members[0].function_name = 'altered';
    fs.writeFileSync(currentMappings, JSON.stringify(changed));
    await assert.rejects(worker.checkWorkIdentity(approved), /所选映射无法核对/);
    assert.equal(f.modelRequests.inference, 0);
  } finally { await f.close(); }
});
