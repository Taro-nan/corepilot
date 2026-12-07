import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ApiClient } from '../src/client/api-client.js';
import { PrecisionAgentService } from '../src/application/precision-agent-service.js';
import { precisionGenerationEvidence } from '../src/application/precision-generation-evidence.js';
import { TestingStore } from '../src/storage/testing-store.js';
import { loadOptimizationConfig } from '../src/config/optimization-config.js';
import type { PrecisionGenerationSelection } from '../src/contracts/precision-agent.js';
import type { ValidationGenerationRecord } from '../src/contracts/validation-assets.js';
import { startWebFixture, type ValidationFixtureRequest } from './web-fixture.js';

test('precision drafting resolves selected declarations and safely reuses identical fixed inputs', async t => {
  let headerAssetId = '';
  let validationReply: NonNullable<Parameters<typeof startWebFixture>[0]>['validationReply'];
  let planReply: NonNullable<Parameters<typeof startWebFixture>[0]>['planReply'];
  const f = await startWebFixture({ selectedHeaderFirst: () => ({ asset_id: headerAssetId, path: 'include/api.h' }),
    validationReply: async body => validationReply?.(body), planReply: async body => planReply?.(body) });
  try {
    const project = f.projects.add({ name: 'Precision evidence', repository_root: f.repo, config_path: f.configPath, source_branch: 'main' });
    const discovered = await f.projects.discover(project.project_id, 'kernel');
    const { package_id: pkg, version } = discovered.evidence.generated, target = discovered.targets[0].target_id;
    const assets = [];
    for (const name of ['first', 'second']) {
      const asset = f.testing.assets.create({ name, version: '1' });
      await f.testing.assets.upload(asset.asset_id, 'include/api.h', (async function* () { yield Buffer.from('ResultCode kernel(void);\n/* unrelated-secret-marker */\nint other(void);\n'); })());
      await f.testing.assets.upload(asset.asset_id, 'include/types.h', (async function* () { yield Buffer.from('typedef int ResultCode;\ntypedef double UnrelatedType;\n'); })());
      await f.testing.assets.upload(asset.asset_id, `lib/${name}.so`, (async function* () { yield Buffer.from('not a real library'); })());
      assets.push(await f.testing.assets.finalize(asset.asset_id, { entry_path: `lib/${name}.so` }));
    }
    headerAssetId = assets[0].asset_id;
    const precision = new PrecisionAgentService(f.dataDir, f.projects, f.testing);
    const inventory = await precision.inventory(project.project_id, assets.map(a => a.asset_id));
    const mapping = precision.mappings(project.project_id).find(m => m.members.some(e => e.function_name === 'kernel'))!;
    precision.confirmMapping(project.project_id, mapping.mapping_id);
    const selection: PrecisionGenerationSelection = { inventory_id: inventory.inventory_id, mapping_id: mapping.mapping_id,
      asset_ids: assets.map(a => a.asset_id), baseline_asset_ids: assets.map(a => a.asset_id) };
    const binarySelection = { ...selection, candidate_asset_id: assets[0].asset_id, baseline_asset_ids: [assets[1].asset_id] };
    const binaryEvidence = await precisionGenerationEvidence(f.dataDir, project.project_id, 'kernel', inventory.source_commit, binarySelection);
    assert.deepEqual(binaryEvidence.packages.map(item => item.role), ['candidate', 'baseline']);
    const unchanged = await precision.inventory(project.project_id, assets.map(a => a.asset_id));
    assert.equal(unchanged.inventory_id, inventory.inventory_id);
    const newer = await precision.inventory(project.project_id, assets.toReversed().map(a => a.asset_id));
    assert.notEqual(newer.inventory_id, inventory.inventory_id);
    const archivedEvidence = await precisionGenerationEvidence(f.dataDir, project.project_id, 'kernel', inventory.source_commit, binarySelection);
    assert.equal(archivedEvidence.inventory_digest, inventory.digest);
    await assert.rejects(precisionGenerationEvidence(f.dataDir, project.project_id, 'other', inventory.source_commit, binarySelection), /函数与选中的待测接口不一致/);
    await assert.rejects(precisionGenerationEvidence(f.dataDir, project.project_id, 'kernel', 'changed-source-commit', selection), /源码版本与接口清单不一致/);
    const api = new ApiClient(f.url, { token: f.token }), endpoint = `validation-assets/${pkg}/${version}/${target}/generate`;
    for (const purpose of ['CORRECTNESS_PLAN', 'TEST_CODE']) {
      await api.projectAction(project.project_id, endpoint, { purpose, precision_selection: selection, reuse: true });
      const bodies = purpose === 'CORRECTNESS_PLAN' ? f.modelRequests.planBodies : f.modelRequests.validationBodies;
      const body = bodies.at(-1) as { messages: Array<{ role: string; content: string | Array<{ text: string }> }> };
      const content = body.messages.find(m => m.role === 'user')!.content;
      const prompt = JSON.parse(typeof content === 'string' ? content : content.map(c => c.text).join(''));
      assert.equal(prompt.precision_selection_evidence.inventory_digest, inventory.digest);
      assert.equal(prompt.precision_selection_evidence.packages.length, 2);
      for (const [index, item] of prompt.precision_selection_evidence.packages.entries()) {
        assert.equal(item.package_sha256, assets[index].sha256);
        assert.deepEqual(item.declarations.map((d: { declaration: string }) => d.declaration), ['ResultCode kernel(void);']);
      }
      assert.ok(!JSON.stringify(prompt.precision_selection_evidence).includes('unrelated-secret-marker'));
      if (purpose === 'CORRECTNESS_PLAN') {
        assert.deepEqual(prompt.focused_type_evidence.map((item: { declaration: string }) => item.declaration), ['typedef int ResultCode;', 'typedef int ResultCode;']);
        assert.ok(prompt.focused_type_evidence.every((item: { line: number; sha256: string }) => item.line === 1 && item.sha256.length === 64));
        assert.ok(!JSON.stringify(prompt.focused_type_evidence).includes('UnrelatedType'));
      }
      assert.ok(!JSON.stringify(prompt).includes('fixture-model-secret'));
    }
    assert.ok(f.modelRequests.planBodies.length >= 2);
    assert.match(JSON.stringify(f.modelRequests.planBodies[1]), /ResultCode kernel\(void\)/);
    const machine = f.projects.machines.save({ name: 'precision-reuse', runner: { mode: 'rpc', endpoint: 'http://127.0.0.1:9', token: 'fixture-token' },
      target: { ssh_alias: 'fixture', workspace_root: '/tmp/fixture' } });
    f.projects.bindMachine(project.project_id, machine.machine_id);
    const generate = () => api.projectAction(project.project_id, endpoint, { purpose: 'CORRECTNESS_PLAN', background: true, reuse: true, precision_selection: selection }) as Promise<ValidationGenerationRecord>;
    const first = await generate();
    await f.projects.validationAssets.generations.wait(project.project_id, first.generation_id);
    const second = await generate();
    await f.projects.validationAssets.generations.wait(project.project_id, second.generation_id);
    assert.equal(first.generation_id, second.generation_id);
    assert.equal(second.reused, true);
    assert.ok(second.reuse_key);

    await t.test('explicit plan revision retains a completed proposal while preserving its original receipt', async () => {
      const runs = f.projects.validationAssets.generations, original = runs.get(project.project_id, first.generation_id);
      let seen: ValidationFixtureRequest | undefined;
      planReply = async body => { seen = body; return { name: 'submit_correctness_plan', args: { status: 'ready', summary: '修订后的说明' } }; };
      try {
        const config = loadOptimizationConfig(project.config_path).config;
        const revised = await f.projects.validationAssets.startGeneration(project, config, pkg, version, target, 'correctness', 'CORRECTNESS_PLAN',
          'Recheck the requested seed.', true, selection, inventory.source_commit ?? undefined, undefined, false, false, false,
          undefined, [], undefined, first.generation_id);
        const result = await runs.wait(project.project_id, revised.generation_id);
        assert.equal('kind' in result && result.kind, 'CORRECTNESS_PLAN');
        assert.match(JSON.stringify(seen?.messages), /prior_plan_fields/);
        assert.deepEqual(runs.get(project.project_id, first.generation_id).proposal, original.proposal);
        assert.equal(runs.get(project.project_id, revised.generation_id).proposal?.summary, '修订后的说明');
        assert.deepEqual(runs.get(project.project_id, revised.generation_id).proposal?.cases, original.proposal?.cases);
      } finally { planReply = undefined; }
    });

    await t.test('a timed-out plan resumes its checkpointed case batches and inspected source', async () => {
      const waiting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const runs = f.projects.validationAssets.generations;
      const config = loadOptimizationConfig(project.config_path).config;
      config.model.timeout_ms = 3000;
      let turns = 0;
      planReply = async () => {
        if (++turns === 1) return { name: 'read_source_file', args: { path: 'kernel.c', start_line: 1 } };
        if (turns === 2) return { name: 'edit_correctness_plan_cases', args: { add_cases: [
          { case_id: 'first-case', parameters: { n: 1 }, input_generation: 'One finite integer.' },
          { case_id: 'second-case', parameters: { n: 2 }, input_generation: 'Two finite integers.' },
        ] } };
        waiting.resolve(); await release.promise;
        return { name: 'submit_correctness_plan', args: { status: 'needs_input', blockers: ['Fixture timed out.'] } };
      };
      const start = () => f.projects.validationAssets.startGeneration(project, config, pkg, version, target,
        'correctness', 'CORRECTNESS_PLAN', 'incremental timeout recovery fixture', true, selection);
      try {
        const initial = await start(); await waiting.promise;
        await assert.rejects(runs.wait(project.project_id, initial.generation_id));
        const failed = runs.get(project.project_id, initial.generation_id);
        assert.equal(failed.status, 'FAILED');
        assert.deepEqual((failed.checkpoint?.proposal.cases as Array<{ case_id: string }>).map(item => item.case_id), ['first-case', 'second-case']);
        assert.ok(failed.checkpoint?.inspected_evidence?.some(item => item.file === 'kernel.c:1' && item.content.includes('return')));
        release.resolve();
        let retryTurns = 0;
        planReply = async body => {
          if (++retryTurns === 1) {
            const message = body.messages.find(item => item.role === 'user')!.content;
            const prompt = JSON.parse(typeof message === 'string' ? message : Array.isArray(message) ? message.map(item => item.text ?? '').join('') : '');
            assert.deepEqual(prompt.prior_plan_fields.cases.map((item: { case_id: string }) => item.case_id), ['first-case', 'second-case']);
            assert.ok(prompt.prior_inspected_source.some((item: { file: string; content: string }) => item.file === 'kernel.c:1' && item.content.includes('return')));
            return { name: 'edit_correctness_plan_cases', args: { add_cases: [
              { case_id: 'third-case', parameters: { n: 3 }, input_generation: 'Three finite integers.' },
            ] } };
          }
          return { name: 'submit_correctness_plan', args: { status: 'ready', summary: '核对整数结果',
            oracle_description: '独立整数参考计算输出。', tolerance_rule: 'exact', tolerance_absolute: 0, tolerance_relative: 0,
            rationale: '整数结果精确比较。', evidence_files: ['kernel.c'] } };
        };
        const retry = await start();
        assert.notEqual(retry.generation_id, initial.generation_id);
        const result = await runs.wait(project.project_id, retry.generation_id);
        assert.ok('kind' in result);
        assert.deepEqual(result.cases.map(item => item.case_id), ['first-case', 'second-case', 'third-case']);
        assert.equal(retryTurns, 2);
        assert.equal(config.model.timeout_ms, 3000);
        assert.equal(runs.get(project.project_id, initial.generation_id).status, 'FAILED');
      } finally { release.resolve(); planReply = undefined; }
    });

    await t.test('ordinary continue unfinished reselects a timed-out plan checkpoint', async () => {
      f.precisionAgent.stopBackground();
      const waiting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const originalConfig = fs.readFileSync(project.config_path, 'utf8');
      const config = loadOptimizationConfig(project.config_path).config;
      config.model.timeout_ms = 3000;
      const runs = f.projects.validationAssets.generations, store = new TestingStore(f.dataDir);
      const control = f.controlIdentity.current(), workId = 'a'.repeat(64), now = new Date().toISOString();
      const worker = precision as unknown as { preparationControl?: () => typeof control; preparationConfiguration: (projectId: string, machineId: string) => string;
        advanceWorkItems: (work: ReturnType<TestingStore['precisionWork']>) => Promise<void> };
      const originalControl = worker.preparationControl;
      worker.preparationControl = () => control;
      let turns = 0;
      planReply = async () => {
        if (++turns === 1) return { name: 'read_source_file', args: { path: 'kernel.c', start_line: 1 } };
        if (turns === 2) return { name: 'edit_correctness_plan_cases', args: { add_cases: [
          { case_id: 'retained-case', parameters: { n: 1 }, input_generation: 'One finite integer.' },
        ] } };
        waiting.resolve(); await release.promise;
        return { name: 'submit_correctness_plan', args: { status: 'needs_input', blockers: ['Fixture timed out.'] } };
      };
      try {
        f.projects.saveConfig(project.project_id, config);
        store.createPrecisionWork({ schema_version: 1, work_id: workId, request_id: 'ordinary-retry-fixture', input_digest: 'fixture', control_identity: control,
          project_id: project.project_id, machine_id: machine.machine_id, branch: 'main', source_commit: inventory.source_commit,
          configuration_digest: worker.preparationConfiguration(project.project_id, machine.machine_id), inventory_id: inventory.inventory_id, inventory_digest: inventory.digest,
          asset_ids: selection.asset_ids, asset_digests: Object.fromEntries(assets.map(asset => [asset.asset_id, asset.sha256])),
          baseline_asset_ids: selection.baseline_asset_ids, model: config.model.model_id, phase: 'RUNNING', message: 'started',
          groups: [{ title: 'fixture group', rationale: 'inspect the selected API', mapping_ids: [selection.mapping_id] }],
          build: { command: 'make', cwd: '.', artifact: 'lib.so', timeout_ms: 1000, commit: inventory.source_commit!, task_id: 'build-task', sha256: 'fixture' },
          items: [{ mapping_id: selection.mapping_id, function_name: 'kernel', phase: 'PENDING', message: '',
            plan: { package_id: pkg, package_version: version, target_id: target }, task_ids: {}, repair_ids: {}, analysis: {}, results: {} }],
          events: [], created_at: now, updated_at: now });
        await worker.advanceWorkItems(store.precisionWork(workId));
        await waiting.promise;
        const failedId = store.precisionWork(workId).items[0].plan_generation_id!;
        await assert.rejects(runs.wait(project.project_id, failedId));
        await worker.advanceWorkItems(store.precisionWork(workId));
        assert.equal(store.precisionWork(workId).items[0].phase, 'FAILED');
        const originalReceipt = runs.get(project.project_id, failedId);
        assert.equal(originalReceipt.status, 'FAILED');
        assert.ok(originalReceipt.checkpoint?.inspected_evidence?.some(item => item.file === 'kernel.c:1'));
        store.updatePrecisionWork(workId, work => { work.phase = 'PARTIAL'; return true; });
        release.resolve();
        planReply = async body => {
          const message = body.messages.find(item => item.role === 'user')!.content;
          const prompt = JSON.parse(typeof message === 'string' ? message : Array.isArray(message) ? message.map(item => item.text ?? '').join('') : '');
          assert.equal(prompt.prior_plan_fields.cases[0].case_id, 'retained-case');
          assert.ok(prompt.prior_inspected_source.some((item: { file: string }) => item.file === 'kernel.c:1'));
          return { name: 'submit_correctness_plan', args: { status: 'ready', summary: '核对整数结果',
            oracle_description: '独立整数参考计算输出。', tolerance_rule: 'exact', tolerance_absolute: 0, tolerance_relative: 0,
            rationale: '整数结果精确比较。', evidence_files: ['kernel.c'] } };
        };
        const resumed = await precision.retryWork(workId, control);
        assert.equal(resumed.phase, 'RUNNING');
        assert.equal(resumed.items[0].phase, 'PENDING');
        assert.equal(resumed.items[0].resume_plan_generation_id, undefined);
        await worker.advanceWorkItems(store.precisionWork(workId));
        const retryId = store.precisionWork(workId).items[0].plan_generation_id!;
        assert.notEqual(retryId, failedId);
        assert.equal(runs.get(project.project_id, retryId).reuse_key, originalReceipt.reuse_key);
        const result = await runs.wait(project.project_id, retryId);
        assert.ok('kind' in result);
        assert.deepEqual(result.cases.map(item => item.case_id), ['retained-case']);
        assert.deepEqual(runs.get(project.project_id, failedId), originalReceipt);
        assert.ok(store.precisionWork(workId).items[0].generation_history?.some(entry => entry.generation_id === failedId));
      } finally {
        release.resolve(); planReply = undefined;
        worker.preparationControl = originalControl;
        fs.writeFileSync(project.config_path, originalConfig);
      }
    });

    await t.test('inspection-only timeout revalidates evidence when related tests change', async () => {
      const waiting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const runs = f.projects.validationAssets.generations;
      const config = loadOptimizationConfig(project.config_path).config;
      config.model.timeout_ms = 3000;
      const lookups = [
        { name: 'read_source_file', args: { path: 'kernel.c', start_line: 1 } },
        { name: 'search_source', args: { text: 'kernel', path: 'kernel.c' } },
        { name: 'search_source', args: { text: 'no_such_source_marker', path: 'kernel.c' } },
        { name: 'read_selected_header', args: { asset_id: assets[0].asset_id, path: 'include/types.h', start_line: 1 } },
        { name: 'search_selected_header', args: { asset_id: assets[0].asset_id, path: 'include/types.h', text: 'ResultCode' } },
        { name: 'search_selected_header', args: { asset_id: assets[0].asset_id, path: 'include/types.h', text: 'no_such_type_marker' } },
      ];
      let turns = 0;
      planReply = async () => {
        if (turns < lookups.length) return lookups[turns++];
        waiting.resolve(); await release.promise;
        return { name: 'submit_correctness_plan', args: { status: 'needs_input', blockers: ['Fixture timed out.'] } };
      };
      const relatedTests = [{ mapping_id: 'later-related-test', function_name: 'other',
        plan: { package_id: pkg, package_version: version, target_id: target }, evaluator_digest: 'later-digest',
        comparison: 'fixture', task_ids: ['later-task'] }];
      const start = (related = false) => f.projects.validationAssets.startGeneration(project, config, pkg, version, target,
        'correctness', 'CORRECTNESS_PLAN', 'inspection-only timeout recovery fixture', true, selection, undefined, undefined,
        false, false, false, undefined, [], undefined, undefined, { relatedTests: related ? relatedTests : [] });
      let savedFile = '', originalReceipt = '';
      try {
        const initial = await start(); await waiting.promise;
        await assert.rejects(runs.wait(project.project_id, initial.generation_id));
        const failed = runs.get(project.project_id, initial.generation_id);
        assert.equal(failed.status, 'FAILED');
        assert.equal(failed.checkpoint?.proposal.cases, undefined);
        assert.equal(failed.checkpoint?.inspected_evidence?.length, 6);
        savedFile = path.join(f.dataDir, 'projects', project.project_id, 'validation-generations', initial.generation_id + '.json');
        originalReceipt = fs.readFileSync(savedFile, 'utf8');
        const forged = JSON.parse(originalReceipt) as ValidationGenerationRecord;
        forged.checkpoint!.proposal.cases = [{ case_id: 'wrong-identity', parameters: {} }];
        forged.checkpoint!.inspected_evidence!.push(
          { file: 'kernel.c:1', content: 'forged source content' },
          { file: `package:${assets[0].asset_id}/include/types.h:1`, content: 'forged header content' });
        fs.writeFileSync(savedFile, JSON.stringify(forged));
        release.resolve();
        let retryTurns = 0;
        planReply = async body => {
          if (++retryTurns === 1) {
            const message = body.messages.find(item => item.role === 'user')!.content;
            const prompt = JSON.parse(typeof message === 'string' ? message : Array.isArray(message) ? message.map(item => item.text ?? '').join('') : '');
            assert.equal(prompt.prior_plan_fields, undefined);
            assert.ok(prompt.verified_prior_inspection.some((item: { file: string; content: string }) => item.file === 'kernel.c:1' && item.content.includes('return')));
            assert.ok(prompt.verified_prior_inspection.some((item: { file: string; content: string }) => item.file.includes('include/types.h') && item.content.includes('ResultCode')));
            assert.doesNotMatch(JSON.stringify(prompt), /forged source content|forged header content|wrong-identity/);
            return { name: 'edit_correctness_plan_cases', args: { add_cases: [
              { case_id: 'resumed-case', parameters: { n: 1 }, input_generation: 'One finite integer.' },
            ] } };
          }
          return { name: 'submit_correctness_plan', args: { status: 'ready', summary: '核对整数结果',
            oracle_description: '独立整数参考计算输出。', tolerance_rule: 'exact', tolerance_absolute: 0, tolerance_relative: 0,
            rationale: '整数结果精确比较。', evidence_files: ['kernel.c'] } };
        };
        const retry = await start(true);
        assert.notEqual(retry.reuse_key, initial.reuse_key);
        const result = await runs.wait(project.project_id, retry.generation_id);
        assert.ok('kind' in result);
        assert.deepEqual(result.cases.map(item => item.case_id), ['resumed-case']);
        assert.equal(retryTurns, 2);
        assert.equal(config.model.timeout_ms, 3000);
      } finally {
        release.resolve(); planReply = undefined;
        if (savedFile && originalReceipt) fs.writeFileSync(savedFile, originalReceipt);
      }
    });

    await t.test('a completed plan supplies only reverified source and selected-header investigations to CODE', async () => {
      const runs = f.projects.validationAssets.generations;
      const config = loadOptimizationConfig(project.config_path).config;
      let planTurns = 0;
      planReply = async () => {
        if (++planTurns === 1) return { name: 'read_source_file', args: { path: 'kernel.c', start_line: 1 } };
        if (planTurns === 2) return { name: 'read_selected_header', args: { asset_id: assets[0].asset_id, path: 'include/types.h', start_line: 1 } };
        if (planTurns === 3) return { name: 'search_source', args: { text: 'return', path: 'kernel.c' } };
        if (planTurns === 4) return { name: 'search_selected_header', args: { asset_id: assets[0].asset_id, path: 'include/types.h', text: 'ResultCode' } };
      };
      let savedFile = '', before = '';
      try {
        const plan = await f.projects.validationAssets.startGeneration(project, config, pkg, version, target,
          'correctness', 'CORRECTNESS_PLAN', 'inspect source and types for this plan', false, selection);
        await runs.wait(project.project_id, plan.generation_id);
        assert.ok(runs.get(project.project_id, plan.generation_id).checkpoint?.inspected_evidence?.some(entry => entry.file.includes('include/types.h')));
        savedFile = path.join(f.dataDir, 'projects', project.project_id, 'validation-generations', plan.generation_id + '.json');
        before = fs.readFileSync(savedFile, 'utf8');
        const record = JSON.parse(before) as ValidationGenerationRecord;
        record.checkpoint!.inspected_evidence!.push(
          { file: 'kernel.c:1', content: 'forged source content' },
          { file: `package:${assets[0].asset_id}/include/types.h:1`, content: 'forged selected header' },
          { file: 'package:not-selected/include/other.h:1', content: 'forged unselected header' });
        fs.writeFileSync(savedFile, JSON.stringify(record));
        let body: ValidationFixtureRequest | undefined;
        validationReply = async request => { body = request; return { name: 'submit_validation_draft', args: { status: 'needs_input', blockers: ['Fixture stops after inspection.'] } }; };
        const code = await f.projects.validationAssets.startGeneration(project, config, pkg, version, target,
          'correctness', 'TEST_CODE', 'use inspected plan evidence', false, selection, undefined, plan.generation_id);
        await assert.rejects(runs.wait(project.project_id, code.generation_id));
        const message = body!.messages.find(item => item.role === 'user')!.content;
        const prompt = JSON.parse(typeof message === 'string' ? message : Array.isArray(message) ? message.map(item => item.text ?? '').join('') : '');
        assert.ok(prompt.referenced_source_hints_from_frozen_commit.some((entry: { key: string; text: string }) => entry.key === 'kernel.c:1' && entry.text.includes('return 1 + 1')));
        assert.ok(prompt.verified_plan_investigation.some((entry: { file: string; content: string }) => entry.file.includes('include/types.h') && entry.content.includes('typedef int ResultCode')));
        assert.ok(prompt.verified_plan_investigation.some((entry: { file: string; content: string }) => entry.file.startsWith('search:source:') && entry.content.includes('kernel.c:1')));
        assert.ok(prompt.verified_plan_investigation.some((entry: { file: string; content: string }) => entry.file.startsWith('search:header:') && entry.content.includes('ResultCode')));
        assert.doesNotMatch(JSON.stringify(prompt), /forged source content|forged selected header|forged unselected header/);
      } finally {
        if (savedFile && before) fs.writeFileSync(savedFile, before);
        planReply = undefined; validationReply = undefined;
      }
    });

    for (const lookup of [
      { name: 'source read', tool: 'read_source_file', args: { path: 'kernel.c', start_line: 1 }, key: 'kernel.c:1', content: 'return 1 + 1' },
      { name: 'source search', tool: 'search_source', args: { text: 'kernel', path: 'kernel.c' }, key: 'search:source:', content: 'kernel.c:1' },
      { name: 'source miss', tool: 'search_source', args: { text: 'missing_evidence_marker', path: 'kernel.c' }, key: 'search:source:', content: 'No matching tracked source found' },
      { name: 'header read', tool: 'read_selected_header', args: { asset_id: assets[0].asset_id, path: 'include/types.h', start_line: 1 }, key: `package:${assets[0].asset_id}/include/types.h:1`, content: 'typedef int ResultCode' },
      { name: 'header miss', tool: 'search_selected_header', args: { asset_id: assets[0].asset_id, path: 'include/types.h', text: 'missing_evidence_marker' }, key: 'search:header:', content: 'No matching header line' },
    ]) await t.test(`${lookup.name} is checkpointed before a stage change and restored after cancellation`, async () => {
      const waiting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      let turns = 0;
      validationReply = async () => {
        if (++turns === 1) return { name: 'request_test_context', args: { missing_fact: 'Inspect this specific selected fact.', lookup: { tool: lookup.tool, ...lookup.args } } };
        waiting.resolve(); await release.promise;
        return { name: 'submit_validation_draft', args: { status: 'needs_input', blockers: ['Fixture cancelled.'] } };
      };
      const code = () => api.projectAction(project.project_id, endpoint, { purpose: 'TEST_CODE', scope: 'correctness', background: true,
        instructions: `early checkpoint ${lookup.name}`, reuse: true, precision_selection: selection,
        correctness_plan_generation_id: first.generation_id }) as Promise<ValidationGenerationRecord>;
      const runs = f.projects.validationAssets.generations;
      try {
        const initial = await code(); await waiting.promise;
        runs.cancel(project.project_id, initial.generation_id);
        await assert.rejects(runs.wait(project.project_id, initial.generation_id));
        const saved = runs.get(project.project_id, initial.generation_id).checkpoint;
        assert.equal(saved?.fixed_draft_stage, 'focused');
        assert.ok(saved.inspected_evidence?.some(item => item.file.includes(lookup.key) && item.content.includes(lookup.content)));
        release.resolve();
        let resumed: ValidationFixtureRequest | undefined;
        validationReply = async body => { resumed = body; return { name: 'submit_validation_draft', args: { status: 'needs_input', blockers: ['Fixture stops after recovery.'] } }; };
        const retry = await code(); await assert.rejects(runs.wait(project.project_id, retry.generation_id));
        assert.match(JSON.stringify(resumed?.messages), /prior_inspected_source/);
        assert.ok(JSON.stringify(resumed?.messages).includes(lookup.content));
      } finally { release.resolve(); validationReply = undefined; }
    });

    await t.test('fixed CODE keeps scoped lookup and submission available after cancellation', async () => {
      const submit = 'submit_validation_draft';
      const synthesis = Promise.withResolvers<ValidationFixtureRequest>(), release = Promise.withResolvers<void>();
      const runs = f.projects.validationAssets.generations;
      let initialId = '';
      validationReply = async body => {
        const source = body.tools.find(tool => tool.function.name === 'read_source_file');
        if (source) return { name: source.function.name, args: { path: 'kernel.c' } };
        if (initialId && runs.get(project.project_id, initialId).checkpoint?.fixed_draft_stage === 'submit') {
          synthesis.resolve(body);
          await release.promise;
          return { name: 'request_test_context', args: { missing_fact: 'Need the ABI declaration from the source.', lookup: { tool: 'read_source_file', path: 'kernel.c' } } };
        }
        return { name: 'request_test_context', args: { missing_fact: 'Need the ABI declaration from the source.', lookup: { tool: 'read_source_file', path: 'kernel.c' } } };
      };
      const code = () => api.projectAction(project.project_id, endpoint, { purpose: 'TEST_CODE', scope: 'correctness', background: true,
        reuse: true, precision_selection: selection, correctness_plan_generation_id: first.generation_id }) as Promise<ValidationGenerationRecord>;
      try {
        const initial = await code();
        initialId = initial.generation_id;
        const body = await Promise.race([synthesis.promise, runs.wait(project.project_id, initial.generation_id).then(() => {
          throw new Error('Expected a synthesis request after the withdrawn calls');
        })]);
        assert.ok(body.tools.some(tool => tool.function.name === submit));
        assert.ok(body.tools.some(tool => tool.function.name === 'request_test_context'));
        assert.equal(body.tool_choice, 'required');
        runs.cancel(project.project_id, initial.generation_id);
        await assert.rejects(runs.wait(project.project_id, initial.generation_id));
        const saved = runs.get(project.project_id, initial.generation_id).checkpoint;
        assert.equal(saved?.fixed_draft_stage, 'submit');
        assert.ok(saved.inspected_evidence?.some(item => item.file === 'kernel.c:1' && item.content.includes('return')));
        release.resolve();

        const resumedBodies: ValidationFixtureRequest[] = [];
        validationReply = async request => {
          resumedBodies.push(request);
          if (resumedBodies.length === 1) return { name: 'request_test_context', args: { missing_fact: 'Need the ABI declaration from the source.', lookup: { tool: 'read_source_file', path: 'kernel.c' } } };
          return { name: submit, args: { status: 'needs_input', blockers: ['Specify the missing ABI detail.'] } };
        };
        const resumed = await code();
        await assert.rejects(runs.wait(project.project_id, resumed.generation_id));
        assert.equal(runs.get(project.project_id, resumed.generation_id).status, 'NEEDS_INPUT');
        assert.equal(resumedBodies.length, 2);
        assert.ok(resumedBodies[0].tools.some(tool => tool.function.name === submit));
        assert.ok(resumedBodies[0].tools.some(tool => tool.function.name === 'request_test_context'));
        assert.ok(resumedBodies.every(body => body.tools.some(tool => tool.function.name === 'read_test_protocol') && !body.tools.some(tool => tool.function.name === 'read_source_file')));
        assert.equal(resumedBodies[0].tool_choice, 'required');
        assert.match(JSON.stringify(resumedBodies[0].messages), /prior_inspected_source/);

        // Older receipts had only draft files, proposal fields and the last tool error.
        const filename = path.join(f.dataDir, 'projects', project.project_id, 'validation-generations', initial.generation_id + '.json');
        const legacy = runs.get(project.project_id, initial.generation_id);
        legacy.checkpoint = { files: saved.files, proposal: saved.proposal, last_error: 'read_test_protocol: Tool read_test_protocol not found' };
        fs.writeFileSync(filename, JSON.stringify(legacy));
        const legacyResume = await code();
        await assert.rejects(runs.wait(project.project_id, legacyResume.generation_id));
        assert.equal(resumedBodies.length, 3);
        assert.ok(resumedBodies[2].tools.some(tool => tool.function.name === 'submit_validation_draft'));
        assert.ok(resumedBodies[2].tools.some(tool => tool.function.name === 'request_test_context'));
        assert.ok(resumedBodies[2].tools.some(tool => tool.function.name === 'read_test_protocol'));
        assert.equal(resumedBodies[2].tool_choice, 'required');
      } finally { release.resolve(); validationReply = undefined; }
    });

    await t.test('protocol excerpts survive cancellation and are available to the resumed model', async () => {
      const waiting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      let turns = 0;
      validationReply = async () => {
        if (++turns === 1) return { name: 'read_test_protocol', args: { start_line: 120 } };
        waiting.resolve(); await release.promise;
        return { name: 'read_test_protocol', args: { start_line: 120 } };
      };
      const code = () => api.projectAction(project.project_id, endpoint, { purpose: 'TEST_CODE', scope: 'correctness', background: true,
        instructions: 'checkpoint protocol evidence', reuse: true, precision_selection: selection,
        correctness_plan_generation_id: first.generation_id }) as Promise<ValidationGenerationRecord>;
      const runs = f.projects.validationAssets.generations;
      try {
        const initial = await code(); await waiting.promise;
        runs.cancel(project.project_id, initial.generation_id);
        await assert.rejects(runs.wait(project.project_id, initial.generation_id));
        const saved = runs.get(project.project_id, initial.generation_id).checkpoint;
        const protocol = saved?.inspected_evidence?.find(item => item.file === 'platform/test-protocol');
        assert.match(protocol?.content ?? '', /^120: /m);
        release.resolve();
        let resumedBody: ValidationFixtureRequest | undefined;
        validationReply = async body => { resumedBody = body; return { name: 'submit_validation_draft', args: { status: 'needs_input', blockers: ['Need an ABI detail.'] } }; };
        const resumed = await code(); await assert.rejects(runs.wait(project.project_id, resumed.generation_id));
        assert.match(JSON.stringify(resumedBody?.messages), /platform\/test-protocol/);
        assert.match(JSON.stringify(resumedBody?.messages), /120: /);
      } finally { release.resolve(); validationReply = undefined; }
    });

    await t.test('normal fixed CODE narrows repeated protocol reads but permits novel ranges', { timeout: 30000 }, async () => {
      const waiting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const runs = f.projects.validationAssets.generations;
      const ranges = [236, 242, 248, 254, 260, 266, 339, 417];
      let turns = 0;
      validationReply = async body => {
        turns++;
        if (turns <= 2) return { name: 'read_test_protocol', args: { start_line: 79, line_count: 10 } };
        assert.ok(body.tools.some(item => item.function.name === 'request_test_context'));
        assert.ok(body.tools.some(item => item.function.name === 'read_test_protocol'));
        if (turns <= 10) return { name: 'request_test_context', args: { missing_fact: 'Inspect the next distinct protocol range.',
          lookup: { tool: 'read_test_protocol', start_line: ranges[turns - 3], line_count: 5 } } };
        if (turns === 11) return { name: 'write_generated_test_file', args: { path: 'support/input-fragment.py', mode: 'create',
          content: 'def build_inputs(ctx):\n    return {}\n' } };
        waiting.resolve(); await release.promise;
        return { name: 'submit_validation_draft', args: { status: 'needs_input', blockers: ['Fixture interrupted.'] } };
      };
      const code = () => api.projectAction(project.project_id, endpoint, { purpose: 'TEST_CODE', scope: 'correctness', background: true,
        instructions: 'normal scoped protocol fixture', reuse: true, precision_selection: selection,
        correctness_plan_generation_id: first.generation_id }) as Promise<ValidationGenerationRecord>;
      try {
        const initial = await code(); await waiting.promise;
        runs.cancel(project.project_id, initial.generation_id);
        await assert.rejects(runs.wait(project.project_id, initial.generation_id));
        const checkpoint = runs.get(project.project_id, initial.generation_id).checkpoint!;
        assert.equal(turns, 12);
        assert.equal(checkpoint.files.find(file => file.path === 'support/input-fragment.py')?.content, 'def build_inputs(ctx):\n    return {}\n');
        const protocol = checkpoint.inspected_evidence?.find(item => item.file === 'platform/test-protocol')?.content ?? '';
        assert.match(protocol, /^79: /m);
        assert.match(protocol, /^417: /m);
      } finally { release.resolve(); validationReply = undefined; }
    });

    await t.test('repeated scoped protocol reads settle without reopening broad investigation', { timeout: 20000 }, async () => {
      const runs = f.projects.validationAssets.generations;
      let turns = 0, narrowed = false;
      validationReply = async body => {
        turns++;
        narrowed ||= body.tools.some(item => item.function.name === 'request_test_context');
        if (turns % 2) return { name: 'read_test_protocol', args: { start_line: 79, line_count: 10 } };
        return { name: 'request_test_context', args: { missing_fact: `Recheck the same protocol page, attempt ${turns}.`,
          lookup: { tool: 'read_test_protocol', start_line: 79, line_count: 10 } } };
      };
      try {
        const initial = await api.projectAction(project.project_id, endpoint, { purpose: 'TEST_CODE', scope: 'correctness', background: true,
          instructions: 'repeated scoped protocol fixture', reuse: true, precision_selection: selection,
          correctness_plan_generation_id: first.generation_id }) as ValidationGenerationRecord;
        await assert.rejects(runs.wait(project.project_id, initial.generation_id), /stalled/i);
        const record = runs.get(project.project_id, initial.generation_id);
        assert.equal(record.status, 'FAILED');
        assert.equal(record.checkpoint?.fixed_draft_stage, 'submit');
        assert.ok(record.checkpoint?.inspected_evidence?.some(item => item.file === 'platform/test-protocol' && item.content.includes('79: ')));
        assert.equal(narrowed, true);
        assert.ok(turns < 15, `repeated reads should settle, got ${turns} model requests`);
      } finally { validationReply = undefined; }
    });

    await t.test('resumed fixed CODE scopes protocol lookups and retains partial files', { timeout: 30000 }, async () => {
      const runs = f.projects.validationAssets.generations;
      const waiting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const waitingAgain = Promise.withResolvers<void>(), releaseAgain = Promise.withResolvers<void>();
      const chunk = ['import ctypes', 'from corepilot_test import TestContext', 'from test_inputs import build_inputs',
        'ctx = TestContext.for_correctness(__file__)', 'inputs = ctx.build_inputs(build_inputs)',
        'lib = ctx.load_library()', 'api = ctx.plan["baseline_api" if ctx.role == "BASELINE" else "candidate_api"]', ''].join('\n');
      const append = ['function = lib[api]', 'function.argtypes = []', 'function.restype = ctypes.c_int',
        'actual = ctx.capture_precision_call(function, (), inputs, {}, return_kind="value")',
        'ctx.emit_correctness(actual == 2, {"actual": actual, "expected": 2})', ''].join('\n');
      const originalReceipts = new Map<string, string>();
      const code = () => api.projectAction(project.project_id, endpoint, { purpose: 'TEST_CODE', scope: 'correctness', background: true,
        instructions: 'scoped protocol continuation fixture', reuse: true, precision_selection: selection,
        correctness_plan_generation_id: first.generation_id }) as Promise<ValidationGenerationRecord>;
      const markSubmit = (id: string) => {
        const filename = path.join(f.dataDir, 'projects', project.project_id, 'validation-generations', id + '.json');
        const original = fs.readFileSync(filename, 'utf8'); originalReceipts.set(filename, original);
        const record = JSON.parse(original) as ValidationGenerationRecord;
        record.checkpoint!.fixed_draft_stage = 'submit';
        fs.writeFileSync(filename, JSON.stringify(record));
      };
      const scoped = (tool: string, args: Record<string, unknown>, missing_fact: string) =>
        ({ name: 'request_test_context', args: { missing_fact, lookup: { tool, ...args } } });
      const toolText = (body: ValidationFixtureRequest) => JSON.stringify(body.messages.findLast(item => item.role === 'tool')?.content);
      let initialTurns = 0;
      validationReply = async () => {
        if (++initialTurns === 1) return { name: 'read_test_protocol', args: { start_line: 79, line_count: 30 } };
        waiting.resolve(); await release.promise;
        return { name: 'submit_validation_draft', args: { status: 'needs_input', blockers: ['Fixture interrupted.'] } };
      };
      try {
        const initial = await code(); await waiting.promise;
        runs.cancel(project.project_id, initial.generation_id);
        await assert.rejects(runs.wait(project.project_id, initial.generation_id));
        release.resolve(); markSubmit(initial.generation_id);
        let turns = 0;
        validationReply = async body => {
          turns++;
          assert.ok(body.tools.some(item => item.function.name === 'request_test_context'));
          assert.ok(body.tools.some(item => item.function.name === 'write_generated_test_file'));
          assert.ok(body.tools.some(item => item.function.name === 'read_test_protocol'));
          assert.ok(!body.tools.some(item => ['read_source_file', 'read_selected_header'].includes(item.function.name)));
          if (turns === 1) {
            assert.match(JSON.stringify(body.messages), /79: /);
            return scoped('read_test_protocol', { start_line: 79, line_count: 30 }, 'Check the previously inspected protocol range.');
          }
          if (turns === 2) {
            assert.match(toolText(body), /already inspected/);
            return scoped('read_test_protocol', { start_line: 100, line_count: 30 }, 'Check the next protocol lines after the retained range.');
          }
          if (turns === 3) {
            assert.match(toolText(body), /109: /);
            assert.doesNotMatch(toolText(body), /100: /);
            return scoped('read_source_file', { path: 'kernel.c', start_line: 1 }, 'Check the selected source declaration.');
          }
          if (turns === 4) {
            assert.match(toolText(body), /return 1 \+ 1/);
            return scoped('read_selected_header', { asset_id: assets[0].asset_id, path: 'include/types.h', start_line: 1 }, 'Check the selected header type.');
          }
          if (turns === 5) {
            assert.match(toolText(body), /ResultCode/);
            return scoped('search_test_protocol', { text: 'capture_precision_call' }, 'Find the capture method required by the test.');
          }
          if (turns === 6) {
            assert.match(toolText(body), /capture_precision_call/);
            return scoped('read_test_protocol', { start_line: 417, line_count: 15 }, 'Inspect the later protocol helper needed for this test.');
          }
          if (turns === 7) {
            assert.match(toolText(body), /417: /);
            return { name: 'write_generated_test_file', args: { path: 'support/test-correctness.py', mode: 'create', content: chunk } };
          }
          waitingAgain.resolve(); await releaseAgain.promise;
          return { name: 'submit_validation_draft', args: { status: 'needs_input', blockers: ['Fixture interrupted.'] } };
        };
        const resumed = await code(); await waitingAgain.promise;
        runs.cancel(project.project_id, resumed.generation_id);
        await assert.rejects(runs.wait(project.project_id, resumed.generation_id));
        releaseAgain.resolve();
        const saved = runs.get(project.project_id, resumed.generation_id).checkpoint!;
        assert.equal(saved.fixed_draft_stage, 'editing');
        assert.equal(saved.files.find(file => file.path === 'support/test-correctness.py')?.content, chunk);
        assert.match(saved.inspected_evidence?.find(item => item.file === 'platform/test-protocol')?.content ?? '', /^129: /m);
        assert.match(saved.inspected_evidence?.find(item => item.file === 'platform/test-protocol')?.content ?? '', /^417: /m);
        // Simulate cancellation after the file checkpoint but before turn-end
        // advances the persisted stage from submit to editing.
        markSubmit(resumed.generation_id);
        let finalTurns = 0;
        validationReply = async body => {
          if (++finalTurns === 1) {
            assert.match(JSON.stringify(body.messages), /ctx = TestContext.for_correctness/);
            assert.match(JSON.stringify(body.messages), /417: /);
            assert.ok(body.tools.some(item => item.function.name === 'read_test_protocol'));
            return { name: 'write_generated_test_file', args: { path: 'support/test-correctness.py', mode: 'append', content: append,
              expected_sha256: createHash('sha256').update(chunk).digest('hex') } };
          }
          return { name: 'submit_validation_draft', args: { status: 'ready', supporting_files: [
            { path: 'support/corepilot-input-preflight-v1', content: 'COREPILOT_INPUT_PREFLIGHT_V1\n' },
            { path: 'support/test_inputs.py', content: 'def build_inputs(ctx):\n    return {}\n' },
          ] } };
        };
        const final = await code();
        const result = await runs.wait(project.project_id, final.generation_id);
        assert.ok(!('kind' in result));
        assert.equal(result.supporting_files?.find(file => file.path === 'support/test-correctness.py')?.content, chunk + append);
        const finalCheckpoint = runs.get(project.project_id, final.generation_id).checkpoint!;
        assert.equal(finalCheckpoint.fixed_draft_stage, 'editing');
        assert.equal(finalCheckpoint.files.find(file => file.path === 'support/test-correctness.py')?.content, chunk + append);
      } finally {
        release.resolve(); releaseAgain.resolve(); validationReply = undefined;
        for (const [filename, original] of originalReceipts) fs.writeFileSync(filename, original);
      }
    });

    await t.test('incremental code chunks are checked, checkpointed and recovered after cancellation', async () => {
      const waiting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const firstChunk = 'VALUE = 1\n', secondChunk = 'VALUE += 2\n';
      const digest = createHash('sha256').update(firstChunk).digest('hex');
      let turn = 0, mismatchReported = false;
      validationReply = async body => {
        turn++;
        assert.ok(body.tools.some(tool => tool.function.name === 'write_generated_test_file'));
        if (turn === 1) return { name: 'write_generated_test_file', args: { path: 'support/chunks.py', mode: 'create', content: firstChunk } };
        if (turn === 2) return { name: 'write_generated_test_file', args: { path: 'support/chunks.py', mode: 'append', content: 'SHOULD_NOT_EXIST\n', expected_sha256: '0'.repeat(64) } };
        if (turn === 3) {
          mismatchReported = JSON.stringify(body.messages).includes('Append was not applied');
          return { name: 'write_generated_test_file', args: { path: 'support/chunks.py', mode: 'append', content: secondChunk, expected_sha256: digest } };
        }
        waiting.resolve(); await release.promise;
        return { name: 'submit_validation_draft', args: { status: 'needs_input', blockers: ['Fixture interrupted.'] } };
      };
      const code = () => api.projectAction(project.project_id, endpoint, { purpose: 'TEST_CODE', scope: 'correctness', background: true,
        instructions: 'incremental fixture', reuse: true, precision_selection: selection,
        correctness_plan_generation_id: first.generation_id }) as Promise<ValidationGenerationRecord>;
      const runs = f.projects.validationAssets.generations;
      try {
        const initial = await code(); await waiting.promise;
        runs.cancel(project.project_id, initial.generation_id);
        await assert.rejects(runs.wait(project.project_id, initial.generation_id));
        const saved = runs.get(project.project_id, initial.generation_id).checkpoint;
        assert.equal(mismatchReported, true);
        assert.equal(saved?.fixed_draft_stage, 'editing');
        assert.equal(saved?.files.find(file => file.path === 'support/chunks.py')?.content, firstChunk + secondChunk);
        release.resolve();
        let resumedBody: ValidationFixtureRequest | undefined;
        validationReply = async body => { resumedBody = body; return { name: 'submit_validation_draft', args: { status: 'needs_input', blockers: ['Fixture stops after recovery.'] } }; };
        const resumed = await code(); await assert.rejects(runs.wait(project.project_id, resumed.generation_id));
        assert.match(JSON.stringify(resumedBody?.messages), /support\/chunks.py/);
        assert.match(JSON.stringify(resumedBody?.messages), /VALUE = 1/);
        assert.match(JSON.stringify(resumedBody?.messages), /VALUE \+= 2/);
      } finally { release.resolve(); validationReply = undefined; }
    });

    const before = f.modelRequests.inference;
    for (const bad of [
      { ...selection, inventory_id: '00000000' },
      { ...selection, mapping_id: '00000000' },
      { ...selection, asset_ids: [assets[0].asset_id], baseline_asset_ids: [assets[0].asset_id] },
      { ...selection, candidate_asset_id: assets[0].asset_id },
    ]) await assert.rejects(api.projectAction(project.project_id, endpoint, { purpose: 'CORRECTNESS_PLAN', precision_selection: bad }));
    assert.equal(f.modelRequests.inference, before);
    fs.writeFileSync(path.join(f.testing.assets.filesRoot(assets[0].asset_id), 'include/api.h'), 'int kernel(int changed);\n');
    await assert.rejects(api.projectAction(project.project_id, endpoint, { purpose: 'CORRECTNESS_PLAN', precision_selection: selection }));
    assert.equal(f.modelRequests.inference, before);
  } finally { await f.close(); }
});
