import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadOptimizationConfig } from '../src/config/optimization-config.js';
import type { PrecisionGenerationSelection } from '../src/contracts/precision-agent.js';
import { startWebFixture, type ValidationFixtureRequest } from './web-fixture.js';

test('fixed-plan code generation receives the actual definition and can submit in one model request', async () => {
  let codeCalls = 0;
  const f = await startWebFixture({ validationReply: async body => {
    codeCalls++;
    const message = body.messages.find(item => item.role === 'user')!;
    const prompt = JSON.parse(typeof message.content === 'string' ? message.content
      : Array.isArray(message.content) ? message.content.map(item => item.text ?? '').join('') : '');
    assert.ok(prompt.evidence.some((item: { file: string; content: string }) => item.file === 'kernel.c' && item.content.includes('return 1 + 1')));
    assert.ok(prompt.evidence.every((item: { content: string }) => !item.content.includes('earlier_call_site')));
    assert.ok(prompt.correctness_plan_to_implement.cases.length);
    assert.match(JSON.stringify(body.messages), /do not repeatedly search a missing file/);
    return { name: 'submit_validation_draft', args: { status: 'ready', supporting_files: [
      { path: 'support/corepilot-input-preflight-v1', content: 'COREPILOT_INPUT_PREFLIGHT_V1\n' },
      { path: 'support/test_inputs.py', content: 'def build_inputs(ctx):\n    return {}\n' },
      { path: 'support/test-correctness.py', content: [
        'import ctypes', 'from corepilot_test import TestContext', 'from test_inputs import build_inputs',
        'ctx = TestContext.for_correctness(__file__)', 'inputs = ctx.build_inputs(build_inputs)',
        'lib = ctx.load_library()', 'api = ctx.plan["baseline_api" if ctx.role == "BASELINE" else "candidate_api"]',
        'function = lib[api]', 'function.argtypes = []', 'function.restype = ctypes.c_int',
        'actual = ctx.capture_precision_call(function, (), inputs, {}, return_kind="value")',
        'ctx.emit_correctness(actual == 2, {"actual": actual, "expected": 2})', '',
      ].join('\n') },
    ] } };
  } });
  try {
    fs.writeFileSync(path.join(f.repo, 'kernel.c'), '// kernel is mentioned here but is not defined.\n' +
      'int earlier_call_site(void) { return kernel(); }\n' + '// unrelated source\n'.repeat(1000) +
      'int kernel(void) { return 1 + 1; }\n');
    f.git('add', '.'); f.git('commit', '-m', 'put calls before the selected definition');
    const project = f.projects.add({ name: 'Fixed code savings', repository_root: f.repo, config_path: f.configPath, source_branch: 'main' });
    const discovered = await f.projects.discover(project.project_id, 'kernel');
    const pkg = discovered.evidence.generated, target = discovered.targets[0].target_id;
    const asset = f.testing.assets.create({ name: 'comparison', version: '1' });
    await f.testing.assets.upload(asset.asset_id, 'include/api.h', (async function* () { yield Buffer.from('int kernel(void);\n'); })());
    await f.testing.assets.upload(asset.asset_id, 'lib/comparison.so', (async function* () { yield Buffer.from('fixture library'); })());
    await f.testing.assets.finalize(asset.asset_id, { entry_path: 'lib/comparison.so' });
    const inventory = await f.precisionAgent.inventory(project.project_id, [asset.asset_id]);
    const mapping = f.precisionAgent.mappings(project.project_id).find(item => item.members.some(member => member.function_name === 'kernel'))!;
    f.precisionAgent.confirmMapping(project.project_id, mapping.mapping_id);
    const selection: PrecisionGenerationSelection = { inventory_id: inventory.inventory_id, mapping_id: mapping.mapping_id,
      asset_ids: [asset.asset_id], baseline_asset_ids: [asset.asset_id] };
    const config = loadOptimizationConfig(f.configPath).config, service = f.projects.validationAssets;
    const plan = await service.startGeneration(project, config, pkg.package_id, pkg.version, target,
      'correctness', 'CORRECTNESS_PLAN', '', false, selection);
    await service.generations.wait(project.project_id, plan.generation_id);
    const code = await service.startGeneration(project, config, pkg.package_id, pkg.version, target,
      'correctness', 'TEST_CODE', '', false, selection, undefined, plan.generation_id);
    const generated = await service.generations.wait(project.project_id, code.generation_id);
    assert.ok(!('kind' in generated));
    assert.equal(codeCalls, 1);
    assert.equal(service.generations.get(project.project_id, code.generation_id).model.request_count, 1);
  } finally { await f.close(); }
});

test('fixed CODE starts from saved files, handles bounded protocol lookups and resumes the first real edit', { timeout: 60000 }, async () => {
  const waiting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const requests: ValidationFixtureRequest[] = [];
  let turn = 0, resumed = false;
  const script = [
    { name: 'search_generated_test_file', args: { path: 'support/test_inputs.py', text: 'build_inputs' } },
    { name: 'search_generated_test_file', args: { path: 'support/test_inputs.py', text: 'unknown_input_symbol' } },
    { name: 'search_generated_test_file', args: { path: 'support/test_inputs.py', text: 'another specific missing name' } },
    { name: 'read_test_protocol', args: { start_line: 340, line_count: 30 } },
    { name: 'read_test_protocol', args: { start_line: 360, line_count: 30 } },
    { name: 'request_test_context', args: { missing_fact: 'Find the missing protocol detail.', lookup: { tool: 'search_test_protocol', text: 'capture_precision_call', path: 'support/test_inputs.py' } } },
    { name: 'search_test_protocol', args: { text: 'capture_precision_call' } },
    { name: 'request_test_context', args: { missing_fact: 'Recheck the same protocol range.', lookup: { tool: 'read_test_protocol', start_line: 340, line_count: 30 } } },
    { name: 'read_test_protocol', args: { start_line: 9999, line_count: 10 } },
    { name: 'request_test_context', args: { missing_fact: 'Inspect a nonexistent later range.', lookup: { tool: 'read_test_protocol', start_line: 10000, line_count: 10 } } },
    { name: 'read_test_protocol', args: { start_line: 1, line_count: 10 } },
    { name: 'read_test_protocol', args: { start_line: 78, line_count: 8 } },
    { name: 'read_test_protocol', args: { start_line: 183, line_count: 8 } },
    { name: 'search_test_protocol', args: { text: 'selected API' } },
    { name: 'write_generated_test_file', args: { path: 'support/partial.py', mode: 'create', content: 'SAVED_EDIT_MARKER = 1\n' } },
  ];
  const f = await startWebFixture({
    planReply: async () => ({ name: 'submit_correctness_plan', args: { status: 'ready', summary: 'Preserve the saved fixture cases.',
      rationale: 'Use the saved independent integer reference.', evidence_files: ['kernel.c'] } }),
    validationReply: async body => {
      requests.push(body);
      if (resumed) return { name: 'submit_validation_draft', args: { status: 'needs_input', blockers: ['Fixture requires a specific remaining ABI check.'] } };
      if (turn < script.length) return script[turn++];
      waiting.resolve(); await release.promise;
      return { name: 'submit_validation_draft', args: { status: 'needs_input', blockers: ['Fixture interrupted.'] } };
    },
  });
  try {
    const project = f.projects.add({ name: 'Saved code continuation', repository_root: f.repo, config_path: f.configPath, source_branch: 'main' });
    const discovered = await f.projects.discover(project.project_id, 'kernel');
    const pkg = discovered.evidence.generated, target = discovered.targets[0].target_id, service = f.projects.validationAssets;
    const ready = f.readyValidation(project, pkg.package_id, pkg.version, target);
    const cases = Array.from({ length: 17 }, (_, index) => ({ case_id: `case-${index}`, parameters: { size: index + 1 }, threads: 1,
      input_generation: `Use deterministic fixture input ${index}.` }));
    const files = [
      { path: 'support/corepilot-input-preflight-v1', content: 'COREPILOT_INPUT_PREFLIGHT_V1\n' },
      { path: 'support/test_inputs.py', content: 'def build_inputs(ctx):\n    return {}  # EXISTING_BUILDER_MARKER\n' },
      { path: 'support/test-correctness.py', content: 'from corepilot_test import TestContext\nfrom test_inputs import build_inputs\nctx = TestContext.for_correctness(__file__)\ninputs = ctx.build_inputs(build_inputs)\nlib = ctx.load_library()\nctx.emit_correctness(lib.kernel() == 2)\n' },
      { path: 'support/corepilot_test.py', content: '# saved older helper\n' },
    ];
    service.save(project, pkg.package_id, pkg.version, target, { ...ready, source: 'edited', expected_digest: ready.evaluator_digest,
      cases, supporting_files: files, test_plan: { ...ready.test_plan, baseline_api: 'older_symbol' } });
    const asset = f.testing.assets.create({ name: 'comparison', version: '1' });
    await f.testing.assets.upload(asset.asset_id, 'include/api.h', (async function* () { yield Buffer.from('int kernel(void);\n'); })());
    await f.testing.assets.upload(asset.asset_id, 'lib/comparison.so', (async function* () { yield Buffer.from('fixture library'); })());
    await f.testing.assets.finalize(asset.asset_id, { entry_path: 'lib/comparison.so' });
    const inventory = await f.precisionAgent.inventory(project.project_id, [asset.asset_id]);
    const mapping = f.precisionAgent.mappings(project.project_id).find(item => item.members.some(member => member.function_name === 'kernel'))!;
    f.precisionAgent.confirmMapping(project.project_id, mapping.mapping_id);
    const selection: PrecisionGenerationSelection = { inventory_id: inventory.inventory_id, mapping_id: mapping.mapping_id,
      asset_ids: [asset.asset_id], baseline_asset_ids: [asset.asset_id] };
    const machine = f.projects.machines.save({ name: 'reuse target', runner: { mode: 'rpc', endpoint: 'http://127.0.0.1:9', token: 'fixture-token' },
      target: { ssh_alias: 'fixture', workspace_root: '/tmp/fixture' } });
    f.projects.bindMachine(project.project_id, machine.machine_id);
    const config = loadOptimizationConfig(f.configPath).config;
    const plan = await service.startGeneration(project, config, pkg.package_id, pkg.version, target,
      'correctness', 'CORRECTNESS_PLAN', '', false, selection);
    await service.generations.wait(project.project_id, plan.generation_id);
    const code = () => service.startGeneration(project, config, pkg.package_id, pkg.version, target,
      'correctness', 'TEST_CODE', 'offline replay', true, selection, undefined, plan.generation_id);
    const initial = await code(); await waiting.promise;
    service.generations.cancel(project.project_id, initial.generation_id);
    await assert.rejects(service.generations.wait(project.project_id, initial.generation_id));
    release.resolve();
    const checkpoint = service.generations.get(project.project_id, initial.generation_id).checkpoint!;
    assert.equal(checkpoint.fixed_draft_stage, 'editing');
    assert.equal(checkpoint.files.find(file => file.path === 'support/partial.py')?.content, 'SAVED_EDIT_MARKER = 1\n');
    assert.equal(turn, script.length);
    assert.match(JSON.stringify(requests[6].messages), /unexpected path/);
    assert.match(JSON.stringify(requests[8].messages), /already inspected/);
    assert.match(JSON.stringify(requests[11].messages), /1: /);
    const promptOf = (body: ValidationFixtureRequest) => {
      const message = body.messages.find(item => item.role === 'user')!;
      return JSON.parse(typeof message.content === 'string' ? message.content : message.content.map(item => item.text ?? '').join(''));
    };
    const initialPrompt = promptOf(requests[0]);
    assert.equal(initialPrompt.saved_draft_compatibility.plan.exact_cases_including_parameters_threads_and_recipes, true);
    assert.equal(initialPrompt.saved_draft_compatibility.plan.saved_case_count, 17);
    assert.equal(initialPrompt.saved_draft_compatibility.framework.saved_matches_platform, false);
    assert.equal(initialPrompt.saved_draft_compatibility.api.all_baselines_match, false);
    assert.equal(initialPrompt.saved_draft_compatibility.reuse_assessment, 'FOCUSED_REVIEW_REQUIRED');
    assert.ok(initialPrompt.existing_code.supporting_files.every((file: { provenance: string }) => file.provenance === 'saved_evaluator'));
    assert.equal(JSON.stringify(initialPrompt).split('EXISTING_BUILDER_MARKER').length - 1, 1);
    assert.ok(requests[0].tools.some(item => item.function.name === 'request_test_context'));
    assert.ok(requests[0].tools.some(item => item.function.name === 'read_test_protocol'));
    assert.ok(!requests[0].tools.some(item => item.function.name === 'read_source_file'));
    assert.match(JSON.stringify(requests[0].messages), /Use request_test_context with a list_source_files or search_source lookup/);
    resumed = true;
    const retry = await code(); await assert.rejects(service.generations.wait(project.project_id, retry.generation_id));
    const retryPrompt = promptOf(requests.at(-1)!);
    assert.equal(retryPrompt.existing_code.supporting_files.find((file: { path: string }) => file.path === 'support/partial.py').provenance, 'checkpoint_changed');
    assert.equal(JSON.stringify(retryPrompt).split('SAVED_EDIT_MARKER').length - 1, 1);
    assert.equal(retryPrompt.saved_draft_compatibility.files.find((file: { path: string }) => file.path === 'support/test_inputs.py').provenance, 'saved_evaluator');
  } finally { release.resolve(); await f.close(); }
});

test('copying a related helper as the first edit is checkpointed and resumed', { timeout: 60000 }, async () => {
  const waiting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const requests: ValidationFixtureRequest[] = [];
  let resumed = false;
  const helper = 'def shared_inputs(ctx):\n    return {}\n';
  const f = await startWebFixture({ validationReply: async body => {
    requests.push(body);
    if (resumed) return { name: 'submit_validation_draft', args: { status: 'needs_input', blockers: ['Fixture stops after checking helper recovery.'] } };
    if (requests.length === 1) return { name: 'reuse_related_precision_helpers', args: { mapping_id: 'related-fixture', paths: ['support/shared_inputs.py'] } };
    waiting.resolve(); await release.promise;
    return { name: 'submit_validation_draft', args: { status: 'needs_input', blockers: ['Fixture interrupted.'] } };
  } });
  try {
    fs.appendFileSync(path.join(f.repo, 'include', 'kernel.h'), '\nint kernel_extra(void);\n');
    fs.appendFileSync(path.join(f.repo, 'kernel.c'), '\nint kernel_extra(void) { return 3; }\n');
    f.git('add', '.'); f.git('commit', '-m', 'add related fixture');
    const project = f.projects.add({ name: 'Helper continuation', repository_root: f.repo, config_path: f.configPath, source_branch: 'main' });
    const discovered = await f.projects.discover(project.project_id, undefined, undefined, ['kernel', 'kernel_extra']);
    const pkg = discovered.evidence.generated, target = discovered.targets.find(item => item.symbol === 'kernel')!.target_id;
    const relatedTarget = discovered.targets.find(item => item.symbol === 'kernel_extra')!.target_id;
    const service = f.projects.validationAssets;
    const relatedBefore = f.readyValidation(project, pkg.package_id, pkg.version, relatedTarget);
    const related = service.save(project, pkg.package_id, pkg.version, relatedTarget, { ...relatedBefore, source: 'edited', expected_digest: relatedBefore.evaluator_digest,
      supporting_files: [...relatedBefore.supporting_files, { path: 'support/shared_inputs.py', content: helper }] });
    const asset = f.testing.assets.create({ name: 'comparison', version: '1' });
    await f.testing.assets.upload(asset.asset_id, 'include/api.h', (async function* () { yield Buffer.from('int kernel(void);\n'); })());
    await f.testing.assets.upload(asset.asset_id, 'lib/comparison.so', (async function* () { yield Buffer.from('fixture library'); })());
    await f.testing.assets.finalize(asset.asset_id, { entry_path: 'lib/comparison.so' });
    const inventory = await f.precisionAgent.inventory(project.project_id, [asset.asset_id]);
    const mapping = f.precisionAgent.mappings(project.project_id).find(item => item.members.some(member => member.function_name === 'kernel'))!;
    f.precisionAgent.confirmMapping(project.project_id, mapping.mapping_id);
    const selection: PrecisionGenerationSelection = { inventory_id: inventory.inventory_id, mapping_id: mapping.mapping_id,
      asset_ids: [asset.asset_id], baseline_asset_ids: [asset.asset_id] };
    const machine = f.projects.machines.save({ name: 'helper target', runner: { mode: 'rpc', endpoint: 'http://127.0.0.1:9', token: 'fixture-token' },
      target: { ssh_alias: 'fixture', workspace_root: '/tmp/fixture' } });
    f.projects.bindMachine(project.project_id, machine.machine_id);
    const config = loadOptimizationConfig(f.configPath).config;
    const plan = await service.startGeneration(project, config, pkg.package_id, pkg.version, target,
      'correctness', 'CORRECTNESS_PLAN', '', false, selection);
    await service.generations.wait(project.project_id, plan.generation_id);
    const relatedTests = [{ mapping_id: 'related-fixture', function_name: 'kernel_extra',
      plan: { package_id: pkg.package_id, package_version: pkg.version, target_id: relatedTarget }, evaluator_digest: related.evaluator_digest,
      comparison: 'offline verified fixture', task_ids: ['fixture-task'] }];
    const code = () => service.startGeneration(project, config, pkg.package_id, pkg.version, target,
      'correctness', 'TEST_CODE', 'helper first', true, selection, undefined, plan.generation_id,
      false, false, false, undefined, [], undefined, undefined, { relatedTests });
    const initial = await code(); await waiting.promise;
    service.generations.cancel(project.project_id, initial.generation_id);
    await assert.rejects(service.generations.wait(project.project_id, initial.generation_id));
    release.resolve();
    const checkpoint = service.generations.get(project.project_id, initial.generation_id).checkpoint!;
    assert.equal(checkpoint.fixed_draft_stage, 'editing');
    assert.equal(checkpoint.files.find(file => file.path === 'support/shared_inputs.py')?.content, helper);
    assert.ok(!checkpoint.files.some(file => file.path === 'support/test-correctness.py'));
    assert.ok(requests[0].tools.some(item => item.function.name === 'reuse_related_precision_helpers'));
    resumed = true;
    const retry = await code(); await assert.rejects(service.generations.wait(project.project_id, retry.generation_id));
    const message = requests.at(-1)!.messages.find(item => item.role === 'user')!;
    const prompt = JSON.parse(typeof message.content === 'string' ? message.content : message.content.map(item => item.text ?? '').join(''));
    assert.equal(prompt.existing_code.supporting_files.find((file: { path: string }) => file.path === 'support/shared_inputs.py').content, helper);
    assert.equal(prompt.existing_code.supporting_files.find((file: { path: string }) => file.path === 'support/shared_inputs.py').provenance, 'checkpoint_changed');
  } finally { release.resolve(); await f.close(); }
});
