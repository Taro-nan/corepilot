import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiClient } from '../src/client/api-client.js';
import { FixedDraftExploration } from '../src/agent/fixed-draft-exploration.js';
import type { ValidationGenerationRecord } from '../src/contracts/validation-assets.js';
import { startWebFixture } from './web-fixture.js';

test('correctness plans checkpoint small case batches and submit without resending them', async () => {
  let turn = 0;
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const f = await startWebFixture({ planReply: async request => {
    turn++;
    let call: { name: string; args: Record<string, unknown> };
    if (turn === 1) call = { name: 'edit_correctness_plan_cases', args: { add_cases: [
      { case_id: 'small', parameters: { n: 2 }, input_generation: 'Two finite integers.' },
      { case_id: 'boundary', parameters: { n: 1 }, input_generation: 'One finite integer.' },
    ] } };
    else if (turn === 2) call = { name: 'edit_correctness_plan_cases', args: { add_cases: [
      { case_id: 'not-committed', parameters: { n: 9 } }, { case_id: 'small', parameters: { n: 3 } },
    ] } };
    else if (turn === 3) {
      assert.match(JSON.stringify(request.messages), /Duplicate case_id: small/);
      call = { name: 'edit_correctness_plan_cases', args: { edits: [{ case_id: 'small', set_parameters: { seed: 7 } }],
        add_cases: [{ case_id: 'large', parameters: { n: 8 }, input_generation: 'Eight finite integers.' }] } };
    } else call = { name: 'submit_correctness_plan', args: { status: 'ready', summary: '核对整数结果',
      oracle_description: '独立整数参考计算输出。', tolerance_rule: 'exact', tolerance_absolute: 0, tolerance_relative: 0,
      rationale: '整数结果精确比较。', evidence_files: ['kernel.c'] } };
    calls.push(call);
    return call;
  } });
  try {
    const project = f.projects.add({ name: 'Incremental plan', repository_root: f.repo, config_path: f.configPath, source_branch: 'main' });
    const discovered = await f.projects.discover(project.project_id, 'kernel');
    const pkg = discovered.evidence.generated, target = discovered.targets[0].target_id;
    const before = f.projects.validationAssets.get(project, pkg.package_id, pkg.version, target);
    const api = new ApiClient(f.url, { token: f.token });
    const endpoint = `validation-assets/${pkg.package_id}/${pkg.version}/${target}`;
    const started = await api.projectAction(project.project_id, endpoint + '/generate', { purpose: 'CORRECTNESS_PLAN', background: true }) as ValidationGenerationRecord;
    const proposal = await f.projects.validationAssets.generations.wait(project.project_id, started.generation_id);
    assert.ok('kind' in proposal);
    assert.deepEqual(proposal.cases.map(item => item.case_id), ['small', 'boundary', 'large']);
    assert.equal(proposal.cases[0].parameters.seed, 7);
    assert.ok(!proposal.cases.some(item => item.case_id === 'not-committed'));
    assert.equal(calls.length, 4);
    assert.equal('cases' in calls[3].args, false);
    const checkpoint = f.projects.validationAssets.generations.get(project.project_id, started.generation_id).checkpoint;
    assert.deepEqual((checkpoint?.proposal.cases as Array<{ case_id: string }>).map(item => item.case_id), ['small', 'boundary', 'large']);
    assert.equal(f.projects.validationAssets.get(project, pkg.package_id, pkg.version, target).evaluator_digest, before.evaluator_digest);
  } finally { await f.close(); }
});

test('incremental case additions cannot silently replace saved user cases', async () => {
  let turn = 0;
  const f = await startWebFixture({ planReply: async request => {
    if (++turn === 1) return { name: 'edit_correctness_plan_cases', args: { add_cases: [{ case_id: 'extra', parameters: {} }] } };
    if (turn === 2) {
      assert.match(JSON.stringify(request.messages), /Saved correctness cases are fixed/);
      return { name: 'edit_correctness_plan_cases', args: { edits: [{ case_id: 'arithmetic', set_parameters: { expected: 9 } }] } };
    }
    assert.match(JSON.stringify(request.messages), /only a missing input recipe may be proposed/);
    return { name: 'submit_correctness_plan', args: { status: 'ready', summary: '核对已保存用例', rationale: '保持固定输入与参考。', evidence_files: ['kernel.c'] } };
  } });
  try {
    const project = f.projects.add({ name: 'Fixed plan cases', repository_root: f.repo, config_path: f.configPath, source_branch: 'main' });
    const discovered = await f.projects.discover(project.project_id, 'kernel');
    const pkg = discovered.evidence.generated, target = discovered.targets[0].target_id;
    const before = f.readyValidation(project, pkg.package_id, pkg.version, target);
    const api = new ApiClient(f.url, { token: f.token });
    const endpoint = `validation-assets/${pkg.package_id}/${pkg.version}/${target}`;
    const started = await api.projectAction(project.project_id, endpoint + '/generate', { purpose: 'CORRECTNESS_PLAN', background: true }) as ValidationGenerationRecord;
    const proposal = await f.projects.validationAssets.generations.wait(project.project_id, started.generation_id);
    assert.ok('kind' in proposal);
    assert.deepEqual(proposal.cases, before.cases);
    assert.equal(f.projects.validationAssets.get(project, pkg.package_id, pkg.version, target).evaluator_digest, before.evaluator_digest);
  } finally { await f.close(); }
});

test('focused plan guidance continues to request incremental checkpoints', () => {
  const exploration = new FixedDraftExploration({ reads: [], submit: 'submit_correctness_plan' }, 'submit', undefined, 'plan');
  const { systemPrompt } = exploration.forTurn('base', []);
  assert.match(systemPrompt, /one to three cases with edit_correctness_plan_cases/);
  assert.match(systemPrompt, /remaining plan fields/);
});
