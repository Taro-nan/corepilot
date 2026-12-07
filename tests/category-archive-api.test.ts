import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { TestingStore } from '../src/storage/testing-store.js';
import { createTestingFixture, testingPlanRef, waitTestingPreparation } from './testing-fixture.js';
import { startWebFixture } from './web-fixture.js';

test('categories and permanent deletion preserve source files and protect active tests', async () => {
  const fixture = createTestingFixture();
  const web = await startWebFixture({ testingService: fixture.service });
  const request = async (url: string, method = 'GET', body?: unknown) => {
    const res = await fetch(web.url + url, { method, headers: { authorization: `Bearer ${web.token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json() as any };
  };
  try {
    for (const category of [undefined, '', '  ', 1, null]) {
      assert.equal((await request('/v1/projects', 'POST', { name: 'source', repository_root: web.repo, category })).status, 400);
      assert.equal((await request('/v1/testing-assets', 'POST', { name: 'binary', category })).status, 400);
    }
    const created = await request('/v1/projects', 'POST', { name: 'source', repository_root: web.repo, category: ' BLAS ' });
    assert.equal(created.status, 201);
    const project = created.body.project, id = project.project_id;
    assert.equal(project.category, ' BLAS ');
    assert.equal((await request('/v1/projects', 'POST', { name: 'different', repository_root: web.repo, category: 'blas' })).body.project.project_id, id);
    assert.equal((await request('/v1/projects', 'POST', { name: 'different', repository_root: web.repo, category: 'image' })).status, 409);
    assert.equal((await request(`/v1/projects/${id}/category`, 'PUT', { category: '  ' })).status, 400);
    assert.equal((await request(`/v1/projects/${id}/category`, 'PUT', { category: 'Image' })).body.project.category, 'Image');
    const assetResult = await request('/v1/testing-assets', 'POST', { name: 'binary', version: '1', category: ' BLAS ' });
    assert.equal(assetResult.status, 201);
    const assetId = assetResult.body.asset.asset_id;
    const renamePath = `/v1/testing-assets/${assetId}/name`;
    for (const name of ['', '  ', 42, 'a'.repeat(161)]) assert.equal((await request(renamePath, 'PUT', { name })).status, 400);
    await fixture.service.assets.upload(assetId, 'libbinary.so', (async function* () { yield Buffer.from('binary content'); })());
    const originalAsset = await fixture.service.assets.finalize(assetId, { entry_path: 'libbinary.so' });
    const task = await fixture.service.start({ machine_id: fixture.machine.identity.machine_id, plan: testingPlanRef, mode: 'correctness',
      candidate: { kind: 'binary', asset_id: assetId }, baseline: await fixture.binary('baseline') });
    const prepared = await waitTestingPreparation(fixture.service, task.task_id);
    assert.equal(prepared.execution.status, 'PENDING');
    await request('/v1/testing-assets', 'POST', { name: 'Occupied', version: '1', category: 'BLAS' });
    await request('/v1/testing-assets', 'POST', { name: 'Friendly package', version: '2', category: 'BLAS' });
    assert.equal((await request(renamePath, 'PUT', { name: ' occupied ' })).status, 409);
    const renamed = await request(renamePath, 'PUT', { name: ' Friendly package ' });
    assert.equal(renamed.status, 200);
    assert.deepEqual(renamed.body.asset, { ...originalAsset, name: 'Friendly package' });
    assert.deepEqual(await fixture.service.assets.verify(assetId), renamed.body.asset);
    assert.ok((await request('/v1/testing-assets')).body.assets.some((asset: { asset_id: string; name: string }) => asset.asset_id === assetId && asset.name === 'Friendly package'));
    assert.equal((await request('/v1/testing-assets', 'POST', { name: 'FRIENDLY PACKAGE', version: '1', category: 'BLAS' })).status, 409);
    assert.equal((await request(`/v1/testing-assets/${assetId}/permanent`, 'DELETE')).status, 409);
    assert.equal(fs.readFileSync(path.join(web.repo, 'kernel.c'), 'utf8'), 'int kernel(void) { return 1 + 1; }\n');
    assert.equal(fs.readFileSync(path.join(fixture.root, 'testing', 'assets', assetId, 'files', 'libbinary.so'), 'utf8'), 'binary content');
    assert.ok(['PENDING', 'RUNNING'].includes((await fixture.service.get(task.task_id)).task.execution.status));
    assert.equal(new TestingStore(fixture.root).task(task.task_id).subjects.candidate?.asset_id, assetId);
    assert.equal(new TestingStore(fixture.root).task(task.task_id).subjects.candidate?.name, 'binary');
    new TestingStore(fixture.root).updateTask(task.task_id, item => { item.execution.status = 'FAILED'; });
    assert.equal((await request(`/v1/testing-assets/${assetId}/permanent`, 'DELETE')).status, 200);
    assert.equal(fs.existsSync(path.join(fixture.root, 'testing', 'assets', assetId)), false);
    assert.equal((await request(`/v1/testing-assets/${assetId}`)).status, 404);
    assert.equal(new TestingStore(fixture.root).task(task.task_id).input.candidate.kind, 'binary');
    assert.equal((await request('/v1/testing-assets', 'POST', { name: 'binary', version: '1', category: 'BLAS' })).status, 201);
    const projectTasks = new TestingStore(web.dataDir);
    projectTasks.saveTask({ ...prepared, input: { ...prepared.input, analysis_project_id: id } });
    assert.equal((await request(`/v1/projects/${id}/permanent`, 'DELETE')).status, 409);
    projectTasks.updateTask(task.task_id, item => { item.execution.status = 'FAILED'; });
    assert.equal((await request(`/v1/projects/${id}/permanent`, 'DELETE')).status, 200);
    assert.equal(web.store.getProject(id), null);
    assert.equal(fs.existsSync(path.join(web.repo, 'kernel.c')), true);
    assert.equal((await request('/v1/projects', 'POST', { name: 'source', repository_root: web.repo, category: 'Image' })).status, 201);
    const legacyDir = path.join(web.root, 'legacy-source'); fs.mkdirSync(legacyDir);
    const legacy = web.projects.add({ name: 'legacy', repository_root: legacyDir });
    assert.equal(legacy.category, undefined);
    assert.equal((await request('/v1/projects', 'POST', { name: 'legacy', repository_root: legacyDir, category: 'new' })).status, 409);
    assert.equal((await request(`/v1/projects/${legacy.project_id}/category`, 'PUT', { category: 'new' })).body.project.category, 'new');
    assert.equal(web.store.getProject(legacy.project_id)?.category, 'new');

  } finally { await web.close(); fixture.close(); }
});

test('legacy records and an upload overlapping metadata updates retain data', async () => {
  const f = createTestingFixture();
  try {
    const legacy = f.service.assets.create({ name: 'legacy' });
    assert.equal(legacy.category, undefined);
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const begun = new Promise<void>(resolve => { started = resolve; });
    const upload = f.service.assets.upload(legacy.asset_id, 'lib.so', (async function* () { started(); await gate; yield Buffer.from('payload'); })());
    await begun;
    f.service.assets.rename(legacy.asset_id, 'new name');
    f.service.assets.assignCategory(legacy.asset_id, ' A ');
    f.service.assets.setArchived(legacy.asset_id, true);
    release(); await upload;
    const asset = new TestingStore(f.root).asset(legacy.asset_id);
    assert.equal(asset.name, 'new name');
    assert.equal(asset.category, ' A '); assert.equal(asset.archived, true); assert.equal(asset.files.length, 1);
    assert.equal(f.service.assets.list().length, 0);
    assert.equal(f.service.assets.list(true).length, 1);
  } finally { f.close(); }
});
