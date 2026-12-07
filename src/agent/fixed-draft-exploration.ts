import { createHash } from 'node:crypto';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolResultMessage } from '@earendil-works/pi-ai';
import type { FixedDraftStage } from '../contracts/validation-assets.js';

export interface FixedDraftEvidenceTools {
  reads: readonly string[];
  submit: string;
  writes?: readonly string[];
  /** Replace broad read tools with a tool that performs one named lookup. */
  focusedReads?: readonly string[];
  contextRequest?: string;
}

/** Before the first code submission, open exploration gives way to drafting or a lookup for a named gap. */
export class FixedDraftExploration {
  private readTurns = 0;
  private returningTurns = 0;
  private unproductiveLookups = 0;
  private submissionFailed = false;
  private editingRepeatTurns = 0;
  private readonly files = new Set<string>();
  private readonly observations = new Set<string>();
  private lastLocatedReadNewEvidence: boolean | null = null;
  constructor(private readonly policy: FixedDraftEvidenceTools, private stage: FixedDraftStage = 'open',
    private readonly onStageChange?: () => void, private readonly purpose: 'code' | 'plan' = 'code') {}

  get currentStage(): FixedDraftStage { return this.stage; }
  /** Null means this turn did not consist exclusively of located source lines. */
  get locatedReadNewEvidence(): boolean | null { return this.lastLocatedReadNewEvidence; }

  private advance(stage: FixedDraftStage) {
    this.stage = stage;
    this.onStageChange?.();
  }

  observe(message: AssistantMessage, results: ToolResultMessage[]): boolean {
    this.lastLocatedReadNewEvidence = null;
    const calls = message.content.filter(block => block.type === 'toolCall');
    if (calls.some(call => this.policy.writes?.includes(call.name) &&
      results.some(result => result.toolCallId === call.id && !result.isError))) {
      this.editingRepeatTurns = 0;
      if (this.stage !== 'editing') this.advance('editing');
      return false;
    }
    // Submission can retain the code even if validation returns an error. Leave further inspection and repair to the draft tools.
    if (calls.some(call => call.name === this.policy.submit && Array.isArray(call.arguments.supporting_files) &&
        call.arguments.supporting_files.some(file => typeof file?.content === 'string' && file.content.trim()) &&
        results.some(result => result.toolCallId === call.id && (!result.isError ||
          result.content.some(block => block.type === 'text' && /\b(?:draft|files|code)\b[^\n]*\b(?:saved|retained)\b|\b(?:saved|retained)\b[^\n]*\b(?:draft|files|code)\b/i.test(block.text)))))) {
      this.advance('editing');
      return false;
    }
    if (this.stage === 'submit' && results.some(result => result.toolName === this.policy.submit && result.isError &&
        !result.content.some(block => block.type === 'text' && /^Validation failed for tool /.test(block.text)))) {
      // Execution may fail either before or after saving files. Offer the
      // ordinary tools without claiming that a draft was retained.
      this.submissionFailed = true;
    }
    if (!results.length || !results.every(r => this.policy.reads.includes(r.toolName))) return false;

    this.readTurns++;
    let newFile = false, newEvidence = false, allLocated = true;
    for (const result of results) {
      if (result.isError) continue;
      const invocation = calls.find(c => c.id === result.toolCallId)?.arguments;
      const args = invocation?.lookup && typeof invocation.lookup === 'object' && !Array.isArray(invocation.lookup)
        ? invocation.lookup as Record<string, unknown> : invocation;
      const lookupName = typeof args?.tool === 'string' ? args.tool : result.toolName;
      const body = result.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n');
      const matches = [...body.matchAll(/^(?:[a-f0-9]{40,64}):([^\n]+?):\d+:/gm)];
      const paths = matches.length ? matches.map(m => m[1]) : typeof args?.path === 'string' ? [args.path] : [];
      for (const path of paths) {
        const key = JSON.stringify([args?.asset_id, path]);
        if (!this.files.has(key)) newFile = true;
        this.files.add(key);
      }
      // Source reads and git grep overlap even when a new query or a shifted start line changes the tool response.
      const locations = body.split('\n').flatMap(line => {
        const source = line.match(/^[a-f0-9]{40,64}:([^\n]+?):(\d+):/);
        if (source) return [JSON.stringify([undefined, source[1], source[2]])];
        const numbered = line.match(/^(\d+):/);
        const fileKey = lookupName === 'read_test_protocol' || lookupName === 'search_test_protocol'
          ? 'platform/test-protocol' : typeof args?.path === 'string' ? args.path : `tool:${lookupName}`;
        return numbered ? [JSON.stringify(result.details?.sha256
          ? [args?.asset_id, fileKey, numbered[1], result.details.sha256] : [args?.asset_id, fileKey, numbered[1]])] : [];
      });
      const noMatches = /^\s*No (?:matching|tracked|matches)\b/i.test(body) ||
        /^File [^\n]*;\s*query [^\n]*;\s*no matches(?:\r?\n|$)/i.test(body);
      const emptyProtocolRead = lookupName === 'read_test_protocol' &&
        typeof args?.start_line === 'number' && typeof result.details?.total_lines === 'number' &&
        args.start_line > result.details.total_lines;
      const alreadyInspectedProtocol = (lookupName === 'read_test_protocol' || lookupName === 'search_test_protocol') &&
        result.details?.new_lines === 0;
      if (!locations.length && (emptyProtocolRead || alreadyInspectedProtocol)) {
        // Different invalid pages and already-retained ranges do not provide
        // new evidence, whether requested directly or through the wrapper.
      } else if (!locations.length && noMatches) {
        // A failed query is useful once for that exact selection and revision.
        // Ignore missing_fact, which describes why a lookup is needed rather
        // than changing what the search actually returns.
        const query = args && Object.fromEntries(Object.entries(args).filter(([key, value]) =>
          key !== 'missing_fact' && key !== 'tool' && !(key === 'revision' && value === 'current')).sort(([a], [b]) => a.localeCompare(b)));
        locations.push(JSON.stringify(['no-match', lookupName, query, result.details?.sha256]));
      } else if (!locations.length) allLocated = false;
      if (!locations.length && body.trim() && !emptyProtocolRead && !alreadyInspectedProtocol) {
        locations.push(createHash('sha256').update(JSON.stringify([lookupName, args?.asset_id, args?.path, body])).digest('hex'));
      }
      for (const location of locations) {
        if (!this.observations.has(location)) newEvidence = true;
        this.observations.add(location);
      }
    }
    this.lastLocatedReadNewEvidence = allLocated ? newEvidence : null;
    if (this.stage === 'editing') {
      this.editingRepeatTurns = newEvidence ? 0 : this.editingRepeatTurns + 1;
      return true;
    }
    if (this.stage === 'submit') return false;
    this.returningTurns = newFile ? 0 : this.returningTurns + 1;
    if (this.stage === 'focused') {
      this.unproductiveLookups = newEvidence ? 0 : this.unproductiveLookups + 1;
      if (this.unproductiveLookups >= 2) this.advance('submit');
    } else if (this.stage === 'prompt') {
      if (this.returningTurns >= 2 || this.readTurns >= 6) this.advance('focused');
    } else if (this.returningTurns >= 2 || this.readTurns >= 4) this.advance('prompt');
    return true;
  }

  forTurn(systemPrompt: string, tools: AgentTool[]) {
    if (this.stage === 'open') return { systemPrompt, tools };
    const scoped = this.purpose === 'code' && this.policy.contextRequest && this.policy.focusedReads;
    const available = scoped ? tools.filter(tool => !this.policy.focusedReads!.includes(tool.name)) : tools;
    const contextInstruction = scoped ? ` Use ${this.policy.contextRequest} for one concrete missing fact and a specific source, header, related-test or protocol lookup. The lookup returns evidence directly; ask for a new range when needed.` : '';
    if (this.stage === 'editing') return { systemPrompt: this.editingRepeatTurns >= 2
      ? systemPrompt + '\nRecent draft inspections returned no new lines from the same file revisions. Use the saved draft: make the specific required edit, submit it for checks, or identify a concrete missing fact.' + contextInstruction
      : systemPrompt + contextInstruction, tools: available };
    let instruction = this.purpose === 'plan'
      ? 'Use the inspected declarations and source evidence to prepare the correctness plan. If a concrete contract or input fact is missing, check that fact; otherwise checkpoint the next one to three cases with edit_correctness_plan_cases before submitting the remaining plan fields.'
      : 'The correctness plan is fixed. Use the inspected evidence to submit runnable code now. If a concrete ABI or input fact is missing, check that fact.';
    if (this.stage === 'focused') {
      instruction += ' For further evidence lookups, focus on the unresolved fact and how the answer changes the implementation. Submit needs_input with the specific blocker when the available evidence cannot answer it.';
    } else if (this.stage === 'submit') {
      if (this.submissionFailed) return { systemPrompt: systemPrompt + '\nThe submission failed. Use the tool feedback to correct it; inspect retained files if available, or resubmit the code.' + contextInstruction, tools: available };
      instruction = this.purpose === 'plan'
        ? `Recent focused lookups returned no new evidence. Checkpoint the next one to three cases with edit_correctness_plan_cases, then use ${this.policy.submit} for the remaining plan fields, or report needs_input with the specific missing fact. The other tools remain available when they can resolve a concrete issue.`
        : `Recent focused lookups returned no new evidence. Prefer ${this.policy.submit} with the runnable draft for the fixed plan, or report needs_input with the specific missing fact. The other tools remain available when they can resolve a concrete issue.`;
    }
    return { systemPrompt: systemPrompt + '\n' + instruction + contextInstruction, tools: available };
  }
}
