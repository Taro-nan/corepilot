import test from 'node:test';
import assert from 'node:assert/strict';
import type { CorrectnessPlanProposal, ValidationAssetDraft } from '../src/contracts/validation-assets.js';
import { assessSavedValidationDraft } from '../src/application/validation-generation-reuse.js';

test('saved code comparison checks the full plan, framework, API and checkpoint provenance without asserting reuse', () => {
  const cases = Array.from({ length: 17 }, (_, index) => ({ case_id: `case-${index}`, parameters: { width: index + 1, stride: 8 },
    threads: 1, input_generation: `deterministic recipe ${index}` }));
  const savedFiles = [
    { path: 'support/test_inputs.py', content: 'def build_inputs(ctx):\n    return {}\n' },
    { path: 'support/test-correctness.py', content: '# saved test\n' },
    { path: 'support/corepilot_test.py', content: '# historical helper\n' },
  ];
  const draft = { cases, oracle_description: 'independent reference\n', tolerance_rule: 'exact', tolerance_absolute: 0,
    tolerance_relative: 0, supporting_files: savedFiles, test_plan: { candidate_api: 'candidate', baseline_api: 'saved_baseline' } } as unknown as ValidationAssetDraft;
  const plan = { cases: structuredClone(cases), oracle_description: draft.oracle_description.trim(), tolerance_rule: draft.tolerance_rule,
    tolerance_absolute: 0, tolerance_relative: 0 } as CorrectnessPlanProposal;
  const input = { draft, plan, files: structuredClone(savedFiles), platformHelper: '# current helper\n', checkpoint: true,
    selectedCandidate: 'candidate', selectedBaselines: [{ function_name: 'selected_baseline', package_sha256: 'a'.repeat(64) }] };
  const assessment = assessSavedValidationDraft(input);
  assert.equal(assessment.plan.exact_cases_including_parameters_threads_and_recipes, true);
  assert.equal(assessment.plan.saved_case_count, 17);
  assert.equal(assessment.plan.exact_oracle_text, true);
  assert.deepEqual(assessment.plan.tolerance_differences, []);
  assert.equal(assessment.framework.saved_matches_platform, false);
  assert.equal(assessment.api.candidate_matches, true);
  assert.equal(assessment.api.all_baselines_match, false);
  assert.ok(assessment.files.every(file => file.provenance === 'saved_evaluator'));
  assert.equal(assessment.reuse_assessment, 'FOCUSED_REVIEW_REQUIRED');
  assert.match(assessment.pending.join(' '), /artifact identities.*ABI/i);
  assert.match(assessment.pending.join(' '), /ground truth/i);

  const changed = structuredClone(plan);
  changed.cases[4].input_generation = 'different recipe';
  changed.cases[5].parameters.width = 999;
  changed.cases[6].threads = 2;
  changed.oracle_description = 'different reference';
  changed.tolerance_relative = 0.1;
  const different = assessSavedValidationDraft({ ...input, plan: changed,
    files: [savedFiles[0], { ...savedFiles[1], content: '# edited test\n' }, savedFiles[2], { path: 'support/new.py', content: 'x = 1\n' }] });
  assert.equal(different.plan.exact_cases_including_parameters_threads_and_recipes, false);
  assert.deepEqual(different.plan.case_differences.map(row => [row.case_id, row.fields]), [
    ['case-4', ['input_generation']], ['case-5', ['parameters']], ['case-6', ['threads']],
  ]);
  assert.deepEqual(different.plan.case_differences[1].changes, [{ field: 'parameters.width', saved: 6, fixed: 999 }]);
  assert.deepEqual(different.plan.case_differences[2].changes, [{ field: 'threads', saved: 1, fixed: 2 }]);
  assert.equal(different.plan.exact_oracle_text, false);
  assert.equal(different.plan.oracle_first_difference?.saved_excerpt, 'independent reference');
  assert.equal(different.plan.oracle_first_difference?.fixed_excerpt, 'different reference');
  assert.deepEqual(different.plan.tolerance_differences, ['tolerance_relative']);
  assert.deepEqual(different.plan.tolerance_changes, [{ field: 'tolerance_relative', saved: 0, fixed: 0.1 }]);
  assert.equal(different.files.find(file => file.path === 'support/test-correctness.py')?.provenance, 'checkpoint_changed');
  assert.equal(different.files.find(file => file.path === 'support/new.py')?.provenance, 'checkpoint_changed');

  const sameBytesAndNames = assessSavedValidationDraft({ ...input, platformHelper: savedFiles[2].content,
    selectedBaselines: [{ function_name: 'saved_baseline', package_sha256: 'a'.repeat(64) }] });
  assert.equal(sameBytesAndNames.framework.saved_matches_platform, true);
  assert.equal(sameBytesAndNames.api.all_baselines_match, true);
  assert.equal(sameBytesAndNames.reuse_assessment, 'FOCUSED_REVIEW_REQUIRED');
  const empty = assessSavedValidationDraft({ ...input, files: [] });
  assert.equal(empty.available_entrypoint, false);
  assert.equal(empty.available_input_builder, false);
  assert.match(empty.instruction, /No existing correctness entrypoint or input builder/);
  assert.match(empty.instruction, /do not search for a file absent/);
});
