import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRepairHistoryReader } from '../src/application/precision-repair-history.js';
import { evaluatorContentSha256 } from '../src/evaluator/formal-evaluator.js';
import { TestingStore } from '../src/storage/testing-store.js';
import type { PrecisionRepair } from '../src/contracts/precision-agent.js';
import type { TestingTaskRecord } from '../src/contracts/testing.js';
import { loadOptimizationConfig } from '../src/config/optimization-config.js';
import { startWebFixture } from './web-fixture.js';

test('a repair can recover a former helper only from its own matching frozen task', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new TestingStore(dir), priorId = 'testing:' + randomUUID(), currentId = 'testing:' + randomUUID();
  const root = path.join(store.taskRoot(priorId), 'evaluator'), file = 'support/nested/inputs.py';
  const script = 'def kept():\n    return 1\n\ndef restored():\n    return kept() + 1\n';
  fs.mkdirSync(path.join(root, 'support/nested'), { recursive: true });
  fs.writeFileSync(path.join(root, file), script);
  fs.writeFileSync(path.join(root, 'support/undeclared.py'), 'not in the index');
  fs.writeFileSync(path.join(root, 'supporting-files.json'), JSON.stringify([file, '../task.json']));
  const digest = evaluatorContentSha256(root);
  const control = { database_id: randomUUID(), data_root_id: randomUUID() };
  const ref = { package_id: 'pkg', package_version: '1', target_id: 'example' };
  const prior = { task_id: priorId, request_control_identity: control, input: { mode: 'correctness', analysis_project_id: 'p',
    plan: ref, machine_id: 'm', candidate: { kind: 'binary', asset_id: 'a' }, baseline: { kind: 'binary', asset_id: 'b' } },
    plan: { function_name: 'example', ref,
      evaluator: { id: 'e', version: '1', digest }, test_plan: { candidate_api: 'example1', baseline_api: 'example2' } },
    subjects: { candidate: { kind: 'binary', asset_id: 'a', version: 'v1', artifact_sha256: '1'.repeat(64) },
      baseline: { kind: 'binary', asset_id: 'b', version: 'v2', artifact_sha256: '2'.repeat(64) } },
    execution: { status: 'FAILED' } } as TestingTaskRecord;
  store.saveTask(prior);
  const current = structuredClone(prior);
  current.task_id = currentId; current.plan.evaluator.digest = '3'.repeat(64);
  const repair = { task_ids: [priorId, currentId], project_id: 'p', control_identity: control,
    selection: { candidate_asset_id: 'a', baseline_asset_ids: ['b'], asset_ids: ['a', 'b'] } } as PrecisionRepair;
  const tool = createRepairHistoryReader(store, current, () => repair, x => x);
  const read = async (query: Record<string, unknown>) => {
    const response = await tool.execute('read', query);
    return JSON.parse((response.content[0] as { text: string }).text);
  };
  const query = { task_id: priorId, path: file };
  assert.deepEqual((await read({})).tasks.map((row: TestingTaskRecord) => row.task_id), [priorId]);
  const scriptDigest = createHash('sha256').update(script).digest('hex');
  assert.deepEqual((await read({ task_id: priorId })).files, [{ path: file, bytes: Buffer.byteLength(script), sha256: scriptDigest }]);
  const old = await read({ ...query, symbol: 'restored', line_count: 2 });
  assert.equal(old.excerpt, '4: def restored():\n5:     return kept() + 1');
  assert.equal(old.next_line, 6);
  assert.equal(old.sha256, scriptDigest);
  assert.equal(old.evaluator_digest, digest);
  const direct = await read({ symbol: 'restored', line_count: 2 });
  assert.equal(direct.task_id, priorId);
  assert.equal(direct.path, file);
  assert.equal(direct.excerpt, old.excerpt);
  assert.equal(direct.sha256, scriptDigest);
  assert.equal((await read({ path: file, start_line: 2, line_count: 1 })).excerpt, '2:     return 1');
  await assert.rejects(read({ symbol: 'gone' }), /not found/);
  assert.equal((await read({ ...query, start_line: 2, line_count: 1 })).excerpt, '2:     return 1');
  await assert.rejects(read({ ...query, start_line: 7 }), /range/);
  await assert.rejects(read({ ...query, line_count: 601 }), /range/);
  await assert.rejects(read({ ...query, symbol: 'gone' }), /not found/);
  for (const invalid of ['../task.json', path.resolve(root, file), 'support/undeclared.py', 'support/nested/../nested/inputs.py']) {
    await assert.rejects(read({ ...query, path: invalid }), /outside/);
  }
  await assert.rejects(read({ ...query, task_id: currentId }), /outside/);
  await assert.rejects(read({ ...query, task_id: 'testing:' + randomUUID() }), /outside/);
  await t.test('the focused repair can request history and the model receives the numbered historical function', async () => {
    const f = await startWebFixture({ repairHistoryRead: { ...query, symbol: 'restored' }, validationReply: async body => {
      if (body.tools.some(t => t.function.name === 'request_repair_context')) {
        return { name: 'request_repair_context', args: { missing_fact: 'Read the complete input helper in the earlier frozen task.' } };
      }
    } });
    try {
      const project = f.projects.add({ name: 'Repair generation', repository_root: f.repo, config_path: f.configPath, source_branch: 'main' });
      const discovery = await f.projects.discover(project.project_id, 'kernel');
      const pkg = discovery.evidence.generated, target = discovery.targets[0].target_id;
      const draft = f.readyValidation(project, pkg.package_id, pkg.version, target);
      const assets = f.projects.validationAssets, entry = 'support/test-correctness.py';
      assets.save(project, pkg.package_id, pkg.version, target, { ...draft, expected_digest: draft.evaluator_digest,
        supporting_files: [{ path: entry, content: 'def restored():\n    pass\n' }] });
      const run = await assets.startGeneration(project, loadOptimizationConfig(f.configPath).config, pkg.package_id, pkg.version, target,
        'correctness', 'TEST_CODE', '', false, undefined, undefined, undefined, false, true, false, undefined, [], undefined, undefined,
        { historyReader: tool, failedInputs: [{ case_id: 'kernel-check', parameters: {} }], failureMessage: `  File "/run/${entry}", line 2, in restored` });
      await assets.generations.wait(project.project_id, run.generation_id);
      const bodies = f.modelRequests.validationBodies as Array<{ messages: unknown[]; tools: Array<{ function: { name: string } }> }>;
      assert.ok(bodies[0].tools.some(t => t.function.name === 'request_repair_context'));
      assert.ok(bodies[1].tools.some(t => t.function.name === tool.name));
      assert.match(JSON.stringify(bodies[1].messages), /Read the complete input helper/);
      assert.match(JSON.stringify(bodies[1].messages), /current_editable_file/);
      assert.match(JSON.stringify(bodies[1].messages), /def restored\(\)/);
      assert.match(JSON.stringify(bodies[2].messages), /5:     return kept\(\) \+ 1/);
      assert.ok(JSON.stringify(bodies[2].messages).includes(scriptDigest));
      assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), script);
    } finally { await f.close(); }
  });
  for (const change of [
    (x: TestingTaskRecord) => { x.plan.test_plan.baseline_api = 'different'; },
    (x: TestingTaskRecord) => { x.subjects.candidate!.artifact_sha256 = '4'.repeat(64); },
    (x: TestingTaskRecord) => { x.request_control_identity = { ...control, database_id: randomUUID() }; },
    (x: TestingTaskRecord) => { x.input.analysis_project_id = 'other'; },
  ]) {
    const other = structuredClone(prior); other.task_id = 'testing:' + randomUUID(); change(other);
    store.saveTask(other); repair.task_ids.unshift(other.task_id);
    await assert.rejects(read({ ...query, task_id: other.task_id }), /could not be verified/);
  }
  fs.appendFileSync(path.join(root, file), '# drift');
  await assert.rejects(read(query), /does not match/);
  await assert.rejects(read({ symbol: 'restored' }), /does not match/);
  fs.truncateSync(path.join(root, file), 9 * 1024 * 1024);
  await assert.rejects(read(query), /read limit/);
  const moved = path.join(dir, 'other-evaluator');
  fs.renameSync(root, moved);
  fs.symlinkSync(moved, root, 'junction');
  await assert.rejects(read(query), /snapshot is unavailable/);
});
