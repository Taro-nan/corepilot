import { Type } from 'typebox';

export const generatedCorrectnessSchema = {
  cases: Type.Optional(Type.Array(Type.Object({ case_id: Type.String(), parameters: Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()])), input_generation: Type.Optional(Type.String()) }))),
  oracle_description: Type.Optional(Type.String()),
  tolerance_rule: Type.Optional(Type.String()),
  tolerance_absolute: Type.Optional(Type.Number()),
  tolerance_relative: Type.Optional(Type.Number()),
};

export const correctnessPlanToolSchema = Type.Object({
  status: Type.Union([Type.Literal('ready'), Type.Literal('needs_input')]),
  blockers: Type.Optional(Type.Array(Type.String())),
  summary: Type.Optional(Type.String()),
  ...generatedCorrectnessSchema,
  cases: Type.Array(Type.Object({ case_id: Type.String(), parameters: Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()])), input_generation: Type.Optional(Type.String()) })),
  tolerance_absolute: Type.Number({ minimum: 0 }),
  tolerance_relative: Type.Number({ minimum: 0 }),
  rationale: Type.Optional(Type.String()),
  assumptions: Type.Optional(Type.Array(Type.String())),
  evidence_files: Type.Optional(Type.Array(Type.String())),
});

/** Edit a retained proposal without repeatedly sending all logical cases. */
export const correctnessCaseEditsSchema = Type.Object({
  edits: Type.Optional(Type.Array(Type.Object({
    case_id: Type.String({ minLength: 1 }),
    new_case_id: Type.Optional(Type.String({ minLength: 1 })),
    set_parameters: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()]))),
    remove_parameters: Type.Optional(Type.Array(Type.String())),
    input_generation: Type.Optional(Type.String()),
  }), { minItems: 1, maxItems: 200 })),
  add_cases: Type.Optional(Type.Array(Type.Object({ case_id: Type.String({ minLength: 1, maxLength: 200 }),
    parameters: Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()])),
    input_generation: Type.Optional(Type.String({ maxLength: 6000 })) }), { minItems: 1, maxItems: 12 })),
});

export interface CorrectnessCaseEdit {
  case_id: string;
  new_case_id?: string;
  set_parameters?: Record<string, string | number | boolean>;
  remove_parameters?: string[];
  input_generation?: string;
}

export interface CorrectnessCaseAddition {
  case_id: string;
  parameters: Record<string, string | number | boolean>;
  input_generation?: string;
}

/** All edits are applied to a copy; a missing or duplicate identity rejects the batch. */
export function editCorrectnessPlanCases(proposal: Record<string, unknown>, edits: CorrectnessCaseEdit[], additions: CorrectnessCaseAddition[] = []): Record<string, unknown> {
  if (!edits.length && !additions.length) throw new Error('Provide case edits or a batch of new cases.');
  if (additions.length > 12) throw new Error('Add at most 12 cases per batch; existing batches remain retained.');
  if (!Array.isArray(proposal.cases) && !additions.length) throw new Error('No retained cases exist. Add cases first.');
  const cases = Array.isArray(proposal.cases) ? structuredClone(proposal.cases) as Array<Record<string, unknown>> : [];
  for (const edit of edits) {
    const matches = cases.filter(row => row.case_id === edit.case_id);
    if (matches.length !== 1) throw new Error(`Cannot edit ${edit.case_id}: expected exactly one retained case.`);
    const row = matches[0];
    if (edit.new_case_id !== undefined) {
      if (!/^[A-Za-z0-9_.-]{1,200}$/.test(edit.new_case_id) || edit.new_case_id === 'review-required') throw new Error('New case_id must be a non-placeholder ASCII identifier.');
      if (cases.some(other => other !== row && other.case_id === edit.new_case_id)) throw new Error(`Duplicate case_id: ${edit.new_case_id}`);
      row.case_id = edit.new_case_id;
    }
    if (edit.set_parameters || edit.remove_parameters) {
      if (!row.parameters || typeof row.parameters !== 'object' || Array.isArray(row.parameters)) throw new Error(`Case ${edit.case_id} has no editable parameters.`);
      const parameters = { ...row.parameters as Record<string, unknown>, ...edit.set_parameters };
      for (const key of edit.remove_parameters ?? []) delete parameters[key];
      row.parameters = parameters;
    }
    if (edit.input_generation !== undefined) row.input_generation = edit.input_generation;
  }
  for (const addition of additions) {
    if (!/^[A-Za-z0-9_.-]{1,200}$/.test(addition.case_id) || addition.case_id === 'review-required') throw new Error('New case_id must be a non-placeholder ASCII identifier.');
    if (cases.some(row => row.case_id === addition.case_id)) throw new Error(`Duplicate case_id: ${addition.case_id}`);
    if (!addition.parameters || typeof addition.parameters !== 'object' || Array.isArray(addition.parameters) ||
        Object.values(addition.parameters).some(value => typeof value !== 'string' && typeof value !== 'boolean' && !(typeof value === 'number' && Number.isFinite(value)))) {
      throw new Error(`Case ${addition.case_id} requires finite scalar parameters.`);
    }
    if (addition.input_generation !== undefined && (typeof addition.input_generation !== 'string' || addition.input_generation.length > 6000)) throw new Error(`Invalid input recipe for ${addition.case_id}.`);
    cases.push(structuredClone(addition) as unknown as Record<string, unknown>);
  }
  if (cases.length > 200) throw new Error('A correctness plan may contain at most 200 logical cases.');
  return { ...proposal, cases };
}

export const correctnessPlanPrompt = `You propose a REVIEWABLE correctness test plan for a CPU library.
Read the supplied selected-version API, implementation and existing test evidence. Missing oracle/cases/tolerance
are the reason for this request: propose them when the function semantics can be established from evidence.
Work efficiently: once the supplied declaration and relevant implementation or trusted test establish the operation,
submit the plan immediately. Do not repeatedly inspect similar tests or search for unrelated files. A reviewable plan
can state specific assumptions and unresolved vendor behavior; do not treat those assumptions as proven facts.
Return a plan in Chinese, NOT executable code and NOT a qualification/approval decision.
Keep existing explicitly configured correctness inputs/reference/tolerances; fill placeholders and explain suggestions.
The special case_id "review-required" is an empty placeholder, not a user-owned case: replace it with an actual case ID.
As soon as the first one to three cases are ready, call edit_correctness_plan_cases with add_cases; do not wait to
design the whole plan. Continue with one to three concise cases per call (at most 12). Each accepted batch is
checkpointed. Append further cases or use edits for only the affected retained cases;
do not resend earlier cases. Keep each case's recipe concise while retaining its actual input rules. Once all cases
are staged, call submit_correctness_plan with status and the remaining non-case fields. A checkpoint is not an approved plan.
If user cases already exist, do not add or change them: use edits only to propose their missing input recipes.
Recheck every retained case's parameters and recipe against the user's explicit test goal before submitting.
When a user specifies a formula, independently recalculate its derived parameters for each affected case;
use the user's stated variables (for example, image width and pixel count are different quantities). Preserve
the specified generator, dtype and operation order when exact input reproduction is requested.
Reuse existing performance input PARAMETERS where relevant; a workload name such as small-64 is not evidence
that width or height equals 64. If parameters are absent, propose concrete sizes as NEW recommendations for review.
Cases should cover a small representative normal input, boundaries relevant to the API, and numerical/layout regimes.
Use the same parameter names and value shapes for the same logical input across cases. State any case-specific inputs explicitly.
Never change thread counts, CPU affinity, NUMA, sampling, random seed, performance workloads or the baseline.
Do not describe or choose any resource profile or thread count in summary/cases/rationale: CorePilot expands
every correctness input over the SAVED execution matrix. A default per-input thread field does not limit that matrix.
The supplied cases are LOGICAL inputs, NOT per-thread executions. CorePilot owns matrix expansion.
maximum_new_case_count applies only when proposing NEW inputs; existing logical inputs must all be preserved.
Cover the user's requested scope, using only the cases needed; the capacity is not a target case count.
Use only scalar case parameters and stable ASCII case IDs.
For each case provide input_generation: a deterministic complete recipe specifying indexing, formula or exact
values, dtype conversion, padding and any random algorithm using the saved seed. Pattern names alone are
labels, not complete recipes. Fill missing recipes as reviewable suggestions without changing saved parameters.
Before submitting, check that each recipe, scalar parameter and declared buffer size describe the same realizable
layout. In particular, where a recipe specifies per-row padding, the stride must accommodate both the valid row
and that padding; a trailing guard after the final row is a different layout and must be named separately.
Do not propose mutually contradictory recipes and parameters. If a saved case is inconsistent, identify the exact
conflict instead of silently reducing padding, changing stride, or omitting the check.
Do not freeze an unverified hand-calculated expected value in a new case: provide the exact small input and have
the independent reference compute its result from the stored input. Preserve numeric expectations supplied by the user
or an established test. Do not guess expected values for larger generated datasets.
An independent reference must derive from the mathematical/API specification, existing trusted tests or an
explicitly documented reference library. Do not copy the optimized implementation as its own oracle.
For numeric functions specify normalization, accumulation precision, finite input distribution/range and comparison
formula. Suggest absolute/relative tolerances with a concrete rationale; exact integer operations may use zero.
Each generated-data case must encode its distinct pattern and finite data range as scalar PARAMETERS, not only
in the case ID or prose. Otherwise the code generator cannot distinguish zeros, mixed signs or cancellation cases.
Use a numerically stable independent reference (e.g. compensated sums, centered two-pass variance, or decimal
arithmetic where appropriate). Avoid subtracting near-equal large moments for a small variance. Do not assume
long double has a particular width or is more accurate on all architectures; describe a portable precision strategy.
The independent reference must evaluate the actual input values after conversion to the declared input dtype.
Derive a tolerance recommendation from input dtype/range/conditioning and the intended API accuracy, not just
the output dtype. Never promise a tolerance is sufficient because a test has few elements; no execution happened.
Input quantization is not an output error: both the library and oracle consume the SAME rounded stored values.
Do not use input quantization or unstable cancellation in the current implementation to justify a large absolute
allowance. A numerically unstable implementation should FAIL the proposed contract, not receive a weaker oracle.
Where supplied tests already use a stricter threshold, preserve that ceiling in your recommendation or ask a
specific compatibility question. Sanity-check the proposed tolerance against zero/constant and small-magnitude
outputs: a grossly wrong result (e.g. output 1 for expected 0) must not pass. Explain the scale of absolute error.
Do not silently relax tolerance for difficult cases or after failures. If observed implementation behavior differs
from the intended mathematical contract, state it as an unresolved compatibility question for user review.
Make undefined API behavior explicit in assumptions. Do not invent error/status semantics or NaN/Inf requirements
without evidence. Explain evidence limits and assumptions in Chinese. Matching API names do not mean shared implementation.
Only claim documents/tests were consulted if they are actually in the supplied evidence. Unseen vendor manuals
are not established evidence. Distinguish mathematical reference PROPOSALS from behavior established by files.
evidence_files must cite the supplied source evidence paths. If semantics cannot be established, submit needs_input
with specific questions about the actual missing API contract, not generic requests to manually design the entire plan.
For status=ready, the completed plan must contain at least one case. After checkpointing the cases, omit them from
the final submission and provide a concrete comparison formula in tolerance_rule and BOTH tolerance_absolute and
tolerance_relative as finite, nonnegative JSON numbers. Replace UNKNOWN_REVIEW_REQUIRED
with the actual rule. Choose and justify the values for this API; do not invent a
default. For status=needs_input, cases may be empty and both numeric tolerance fields may be zero placeholders;
the platform ignores them. Submit the remaining plan fields after staging cases. If validation rejects a field,
the other fields are retained: call submit_correctness_plan with only the corrected fields. Every correction is validated against the complete draft.
The user decides whether to adopt the proposal.`;
