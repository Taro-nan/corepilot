import { createHash } from 'node:crypto';
import type { CorrectnessPlanProposal, ValidationAssetDraft, ValidationSourceFile } from '../contracts/validation-assets.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

// Object key order is not part of a plan; array order and every value are.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}
const equal = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
function boundedValue(value: unknown): unknown {
  if (value === undefined) return '(absent)';
  const text = JSON.stringify(canonical(value));
  return text.length <= 400 ? value : { sha256: digest(text), characters: text.length, preview: text.slice(0, 200) };
}

/** Compare saved material before asking the model to investigate or edit it.
 * Equality of text and bytes is not proof of ABI, identity, or oracle correctness. */
export function assessSavedValidationDraft(input: {
  draft: ValidationAssetDraft;
  plan: CorrectnessPlanProposal;
  files: ValidationSourceFile[];
  platformHelper: string;
  checkpoint: boolean;
  selectedCandidate: string;
  selectedBaselines: Array<{ function_name: string; package_sha256: string }>;
}) {
  const { draft, plan, files, platformHelper, checkpoint } = input;
  const savedCases = new Map(draft.cases.map(row => [row.case_id, row]));
  const plannedCases = new Map(plan.cases.map(row => [row.case_id, row]));
  const caseDifferences: Array<{ case_id: string; difference: string; fields?: string[];
    changes?: Array<{ field: string; saved: unknown; fixed: unknown }>; omitted_changes?: number; saved?: unknown }> = [];
  for (const [id, row] of plannedCases) {
    const saved = savedCases.get(id);
    if (!saved) caseDifferences.push({ case_id: id, difference: 'missing from saved evaluator' });
    else if (!equal(saved, row)) {
      const fields = [...new Set([...Object.keys(saved), ...Object.keys(row)])].filter(key =>
        !equal((saved as unknown as Record<string, unknown>)[key], (row as unknown as Record<string, unknown>)[key]));
      const changes: Array<{ field: string; saved: unknown; fixed: unknown }> = [];
      for (const field of fields) {
        const before = (saved as unknown as Record<string, unknown>)[field], after = (row as unknown as Record<string, unknown>)[field];
        if (field === 'parameters' && before && after && typeof before === 'object' && typeof after === 'object' && !Array.isArray(before) && !Array.isArray(after)) {
          const left = before as Record<string, unknown>, right = after as Record<string, unknown>;
          for (const key of [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()) {
            if (!equal(left[key], right[key])) changes.push({ field: `parameters.${key}`, saved: boundedValue(left[key]), fixed: boundedValue(right[key]) });
          }
        } else changes.push({ field, saved: boundedValue(before), fixed: boundedValue(after) });
      }
      caseDifferences.push({ case_id: id, difference: 'saved values differ', fields, changes: changes.slice(0, 10), omitted_changes: Math.max(0, changes.length - 10) });
    }
  }
  for (const [id, row] of savedCases) if (!plannedCases.has(id)) caseDifferences.push({ case_id: id, difference: 'not in fixed plan', saved: boundedValue(row) });
  const casesMatch = equal(draft.cases, plan.cases);
  // The asset writer trims the proposal and stores it with a final newline.
  const oracleMatch = draft.oracle_description.trim() === plan.oracle_description.trim();
  const savedOracle = draft.oracle_description.trim(), fixedOracle = plan.oracle_description.trim();
  let oracleOffset = 0;
  while (oracleOffset < savedOracle.length && oracleOffset < fixedOracle.length && savedOracle[oracleOffset] === fixedOracle[oracleOffset]) oracleOffset++;
  const toleranceFields = ['tolerance_rule', 'tolerance_absolute', 'tolerance_relative'] as const;
  const toleranceDifferences = toleranceFields.filter(field => draft[field] !== plan[field]);
  const saved = new Map(draft.supporting_files.map(file => [file.path, file]));
  const current = new Map(files.map(file => [file.path, file]));
  const platform = digest(platformHelper);
  const savedHelper = saved.get('support/corepilot_test.py');
  const currentHelper = current.get('support/corepilot_test.py');
  const hasEntrypoint = current.has('support/test-correctness.py');
  const hasBuilder = current.has('support/test_inputs.py');
  const candidateMatches = draft.test_plan.candidate_api === input.selectedCandidate;
  const baselineMatches = input.selectedBaselines.length > 0 && input.selectedBaselines.every(item => item.function_name === draft.test_plan.baseline_api);
  return {
    plan: { exact_cases_including_parameters_threads_and_recipes: casesMatch, saved_case_count: draft.cases.length,
      fixed_case_count: plan.cases.length, case_differences: caseDifferences.slice(0, 12),
      omitted_case_differences: Math.max(0, caseDifferences.length - 12),
      ...(caseDifferences.length === 0 && !casesMatch ? { case_order_or_duplicate_ids_differ: true } : {}),
      exact_oracle_text: oracleMatch, ...(oracleMatch ? {} : { saved_oracle_sha256: digest(savedOracle), fixed_oracle_sha256: digest(fixedOracle),
        oracle_first_difference: { offset: oracleOffset, saved_excerpt: savedOracle.slice(Math.max(0, oracleOffset - 80), oracleOffset + 200),
          fixed_excerpt: fixedOracle.slice(Math.max(0, oracleOffset - 80), oracleOffset + 200) } }),
      tolerance_differences: toleranceDifferences,
      tolerance_changes: toleranceDifferences.map(field => ({ field, saved: boundedValue(draft[field]), fixed: boundedValue(plan[field]) })) },
    framework: { platform_sha256: platform, saved_sha256: savedHelper ? digest(savedHelper.content) : null,
      checkpoint_sha256: currentHelper ? digest(currentHelper.content) : null,
      saved_matches_platform: savedHelper ? digest(savedHelper.content) === platform : null,
      inspect_saved: savedHelper && currentHelper?.content === savedHelper.content ? 'Use read_generated_test_file on support/corepilot_test.py for a specific relevant range.' : null },
    api: { saved_candidate: draft.test_plan.candidate_api, selected_candidate: input.selectedCandidate, candidate_matches: candidateMatches,
      saved_baseline: draft.test_plan.baseline_api, selected_baselines: input.selectedBaselines, all_baselines_match: baselineMatches,
      runtime: 'TestContext applies COREPILOT_CANDIDATE_API and COREPILOT_BASELINE_API overrides when set; verify the actual selected symbols and prototypes.' },
    files: files.map(file => ({ path: file.path, bytes: Buffer.byteLength(file.content), sha256: digest(file.content),
      provenance: saved.get(file.path)?.content === file.content ? 'saved_evaluator' : checkpoint ? 'checkpoint_changed' : 'current_draft',
      saved_sha256: saved.has(file.path) ? digest(saved.get(file.path)!.content) : null })),
    missing_saved_files: draft.supporting_files.filter(file => !current.has(file.path)).map(file => file.path),
    available_entrypoint: hasEntrypoint, available_input_builder: hasBuilder,
    reuse_assessment: 'FOCUSED_REVIEW_REQUIRED',
    pending: [
      'Verify the retained code implements every fixed input recipe, independent oracle and tolerance; matching plan text and historical passes do not prove ground truth.',
      'Verify current source/target, candidate and baseline artifact identities, selected symbols and ABI against the saved code; the saved evaluator alone does not establish all of them.',
      ...(savedHelper && digest(savedHelper.content) !== platform ? ['The saved framework helper differs from the current platform helper; submission supplies the current helper, so inspect relevant contract differences before reuse.'] : []),
      ...(!candidateMatches || !baselineMatches ? ['The saved and selected API names differ; verify runtime role overrides and the code symbol lookup.'] : []),
    ],
    instruction: `${hasEntrypoint || hasBuilder ? 'Inspect whichever of the existing entrypoint and input builder is available against these specific checks first.' : 'No existing correctness entrypoint or input builder is available; implement them from the fixed plan and supplied contract.'}${hasEntrypoint && hasBuilder ? '' : ' Create any missing required file; do not search for a file absent from the current draft.'} Submit the retained code unchanged only when the fixed plan, current code contract, targets, artifact identities, ABI and independent ground truth are supported by evidence. Otherwise make the focused changes or report the specific unverified requirement. Do not infer compatibility from case IDs or a historical pass; a submitted draft still requires review.`,
  };
}
