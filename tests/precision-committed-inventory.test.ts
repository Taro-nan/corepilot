import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { PrecisionInventory } from '../src/contracts/precision-agent.js';
import { startWebFixture } from './web-fixture.js';

test('precision inventory scans the selected commit, ignores dirty checkout and preserves mappings and snapshots', async () => {
  const f = await startWebFixture();
  try {
    const header = path.join(f.repo, 'include', 'kernel.h');
    fs.writeFileSync(header, 'int main_only(int value);\n');
    f.git('add', '.'); f.git('commit', '-m', 'main API');
    const mainCommit = f.git('rev-parse', 'HEAD').trim();
    f.git('checkout', '-b', 'selected');
    fs.writeFileSync(header, 'double selected_only(double value);\n');
    f.git('add', '.'); f.git('commit', '-m', 'selected API');
    const selectedCommit = f.git('rev-parse', 'HEAD').trim();
    f.git('checkout', 'main');
    fs.writeFileSync(header, 'int dirty_only(void);\n');
    fs.writeFileSync(path.join(f.repo, 'untracked.h'), 'int untracked_only(void);\n');
    const beforeStatus = f.git('status', '--porcelain');
    const machine = f.projects.machines.save({ name: 'offline fixture', runner: { mode: 'rpc', endpoint: 'http://127.0.0.1:9', token: 'fixture' }, target: { ssh_alias: 'fixture', workspace_root: '/tmp/fixture' } });
    const config = JSON.parse(fs.readFileSync(f.configPath, 'utf8'));
    config.runner = { mode: 'rpc', machine_id: machine.machine_id };
    fs.writeFileSync(f.configPath, JSON.stringify(config));
    const project = f.projects.add({ name: 'branch inventory', repository_root: f.repo, config_path: f.configPath, source_branch: 'selected' });
    const asset = f.testing.assets.create({ name: 'comparison' });
    await f.testing.assets.upload(asset.asset_id, 'include/kernel.h', (async function* () { yield Buffer.from('double selected_only(double value);\n'); })());
    await f.testing.assets.upload(asset.asset_id, 'lib/kernel.so', (async function* () { yield Buffer.from('fixture'); })());
    await f.testing.assets.finalize(asset.asset_id, { entry_path: 'lib/kernel.so' });
    const response = await fetch(`${f.url}/v1/precision-agent/projects/${project.project_id}/inventory`, {
      method: 'POST', headers: { authorization: `Bearer ${f.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ asset_ids: [asset.asset_id] }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    const first = (await response.json() as { inventory: PrecisionInventory }).inventory;
    assert.equal(first.source_commit, selectedCommit);
    const source = first.entries.filter(entry => entry.source_kind === 'PROJECT_SOURCE');
    assert.ok(source.some(entry => entry.function_name === 'selected_only' && /double selected_only\s*\(double value\)/.test(entry.signature ?? '')));
    assert.ok(!source.some(entry => ['main_only', 'dirty_only', 'untracked_only'].includes(entry.function_name)));
    const mapping = f.precisionAgent.mappings(project.project_id).find(item => item.members.some(member => member.function_name === 'selected_only'))!;
    assert.equal(mapping.members.length, 2);
    f.precisionAgent.confirmMapping(project.project_id, mapping.mapping_id);
    const input = { project_id: project.project_id, inventory_id: first.inventory_id, mapping_ids: [mapping.mapping_id], asset_ids: [asset.asset_id], baseline_asset_ids: [asset.asset_id] };
    const work = await f.precisionAgent.createWork(input, 'fixed-commit-work', f.controlIdentity.current());
    assert.equal(work.source_commit, selectedCommit);
    assert.equal(work.branch, 'selected');
    assert.equal(f.modelRequests.inference, 0);
    f.git('update-ref', 'refs/heads/selected', mainCommit, selectedCommit);
    await assert.rejects(f.precisionAgent.createWork(input, 'moved-branch-work', f.controlIdentity.current()), /源码版本与接口清单不一致/);
    f.git('update-ref', 'refs/heads/selected', selectedCommit, mainCommit);
    f.projects.updateDefaults(project.project_id, { source_branch: 'main' });
    await assert.rejects(f.precisionAgent.createWork(input, 'stale-commit-work', f.controlIdentity.current()), /源码版本与接口清单不一致/);
    const second = await f.precisionAgent.inventory(project.project_id, [asset.asset_id]);
    assert.equal(second.source_commit, mainCommit);
    assert.ok(second.entries.some(entry => entry.source_kind === 'PROJECT_SOURCE' && entry.function_name === 'main_only'));
    assert.ok(!second.entries.some(entry => entry.source_kind === 'PROJECT_SOURCE' && entry.function_name === 'dirty_only'));
    const archive = path.join(f.dataDir, 'precision-agent', project.project_id, 'inventories', first.inventory_id);
    assert.equal(JSON.parse(fs.readFileSync(path.join(archive, 'inventory.json'), 'utf8')).digest, first.digest);
    assert.equal(JSON.parse(fs.readFileSync(path.join(archive, 'mappings.json'), 'utf8')).find((item: { mapping_id: string }) => item.mapping_id === mapping.mapping_id).state, 'CONFIRMED');
    assert.equal(f.git('status', '--porcelain'), beforeStatus);
    assert.equal(f.git('branch', '--show-current').trim(), 'main');
    assert.equal(fs.readFileSync(header, 'utf8'), 'int dirty_only(void);\n');
    f.projects.updateDefaults(project.project_id, { source_branch: 'selected' });
    f.git('branch', '-D', 'selected');
    await assert.rejects(f.precisionAgent.inventory(project.project_id, [asset.asset_id]), /找不到本地 Git 分支/);
    assert.equal(f.precisionAgent.getInventory(project.project_id).inventory_id, second.inventory_id);
  } finally { await f.close(); }
});

test('non-Git projects do not claim a source commit while binary package scans remain available', async () => {
  const f = await startWebFixture();
  try {
    const root = path.join(path.dirname(f.repo), 'not-a-repository');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'api.h'), 'int unpinned(void);\n');
    const project = f.projects.add({ name: 'non-git', repository_root: root, config_path: f.configPath });
    const asset = f.testing.assets.create({ name: 'binary package' });
    await f.testing.assets.upload(asset.asset_id, 'api.h', (async function* () { yield Buffer.from('int package_api(void);\n'); })());
    await f.testing.assets.upload(asset.asset_id, 'lib.so', (async function* () { yield Buffer.from('fixture'); })());
    await f.testing.assets.finalize(asset.asset_id, { entry_path: 'lib.so' });
    await assert.rejects(f.precisionAgent.inventory(project.project_id), /不是 Git 仓库/);
    const result = await f.precisionAgent.inventory(project.project_id, [asset.asset_id]);
    assert.equal(result.source_commit, null);
    assert.ok(result.entries.some(entry => entry.function_name === 'package_api'));
    assert.ok(!result.entries.some(entry => entry.source_kind === 'PROJECT_SOURCE'));
    assert.ok(result.unknowns.some(item => item.includes('未扫描源码接口')));
  } finally { await f.close(); }
});
