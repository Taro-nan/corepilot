import {
  Agent,
  type AgentEvent,
  type AgentMessage,
  type AgentTool,
  type StreamFn,
  type ThinkingLevel,
} from '@earendil-works/pi-agent-core';
import type { AssistantMessage, Model, Models, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';
import { createHash } from 'node:crypto';
import { FixedDraftExploration, type FixedDraftEvidenceTools } from './fixed-draft-exploration.js';
import type { DevelopmentFindings } from '../contracts/development-investigation.js';
import type { CandidateEvaluationDecision } from '../contracts/candidate-evaluation-feedback.js';

export type { AgentEvent, AgentTool } from '@earendil-works/pi-agent-core';

interface DraftFileContext {
  inspections: readonly string[];
  edits: readonly string[];
  submit: string;
  /** Operational records whose original results must stay visible throughout the repair. */
  keepReads: readonly string[];
}

export interface PiAgentRuntimeResult {
  budget_exhausted?: boolean;
  interrupted?: boolean;
  ok: boolean;
  text: string;
  hypothesis: string | null;
  hypothesis_id?: string;
  development_findings: DevelopmentFindings | null;
  candidate_evaluation_decision?: CandidateEvaluationDecision;
  no_source_mutation: boolean;
  turns: number;
  tool_calls: number;
  messages: AgentMessage[];
  error: string | null;
}

export interface PiAgentRuntimeOptions {
  systemPrompt: string;
  model: Model<any>;
  tools: readonly AgentTool[];
  streamFn: StreamFn;
  thinkingLevel?: ThinkingLevel;
  sessionId?: string;
  maxTurns?: number;
  maxToolCalls?: number;
  /** End this Candidate-editing run after one of these tools succeeds. */
  stopAfterSuccessfulTools?: readonly string[];
  /** Treat a model-complete response without a successful stop tool as a failed editing run. */
  requireSuccessfulStopTool?: boolean;
  /** Read tools whose identical results are already visible in this session. */
  deduplicateReadTools?: readonly string[];
  /** Project older generated-file payloads out of provider requests while retaining Pi's complete history. */
  draftFileContext?: DraftFileContext;
  fixedDraftEvidence?: FixedDraftEvidenceTools | FixedDraftExploration;
  /**
   * Use Pi's native follow-up queue when a provider emits a progress-only,
   * text-only turn before satisfying the run's explicit completion contract.
   */
  textOnlyFollowUp?: {
    maxAttempts: number;
    message: string;
    /** One targeted recovery when output was truncated before any tool ran. */
    onTruncation?: string;
  };
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void | Promise<void>;
}

export interface PiRuntimeStreamOptions {
  fetch?: typeof fetch;
  /** Zero or undefined means that the provider request has no CorePilot time limit. */
  timeoutMs?: number;
}

/**
 * Adapt the configured Pi Models registry to pi-agent-core's StreamFn.
 * Streaming, retries, cancellation, and response assembly remain owned by Pi.
 */
export function createPiRuntimeStream(models: Models, options: PiRuntimeStreamOptions = {}): StreamFn {
  return (model, context, streamOptions) => models.streamSimple(model, context, {
    ...streamOptions,
    maxTokens: model.maxTokens,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.timeoutMs !== undefined && options.timeoutMs > 0 ? { timeoutMs: options.timeoutMs } : {}),
  });
}

function assistantText(messages: readonly AgentMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'assistant') continue;
    const text = (message as AssistantMessage).content
      .filter((item) => item.type === 'text')
      .map((item) => item.text)
      .join('')
      .trim();
    if (text) return text;
  }
  return '';
}

function readFingerprint(name: string, result: Pick<ToolResultMessage, 'content' | 'details'>, args?: unknown): string {
  const negative = result.content.length > 0 && result.content.every(part =>
    part.type === 'text' && /^No (?:matching|tracked|matches)\b/i.test(part.text.trim()));
  // A generic no-match response describes the query too; two distinct
  // negative searches are not interchangeable pieces of evidence.
  return createHash('sha256').update(JSON.stringify([name, result.content, result.details, ...(negative ? [args] : [])])).digest('hex');
}

/** Project completed call/result pairs in reverse execution order. Unknown tools (including probes),
 * user messages, assistant reasoning, and error results pass through in full. */
function draftProviderMessages(messages: AgentMessage[], draft: DraftFileContext, reads: ReadonlySet<string>): AgentMessage[] {
  const outbound = [...messages];
  const newestDigest = new Map<string, string>();
  const visibleReads = new Set<string>();
  let latestTurn = true, seenRead = false, seenFileInspection = false;
  // Shared allowance for older retrievable text and editable arguments, in UTF-8 bytes.
  let remaining = 16 * 1024;
  const retain = (size: number, superseded: boolean) => {
    if (superseded || size > remaining) return false;
    remaining -= size;
    return true;
  };
  function compactFileFields(fields: Record<string, unknown>, keys: string[], superseded: boolean) {
    const compact = { ...fields };
    for (const key of keys) {
      const value = fields[key];
      if (typeof value !== 'string') continue;
      const size = Buffer.byteLength(value);
      if (size > 160 && !retain(size, superseded)) {
        const digest = createHash('sha256').update(value).digest('hex');
        compact[key] = `[Earlier call payload omitted: ${size} bytes, SHA-256 ${digest}]`;
      }
    }
    return compact;
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const assistant = messages[i];
    if (assistant.role !== 'assistant') continue;
    const results = new Map<string, number>();
    for (let j = i + 1; j < messages.length; j++) {
      const result = messages[j];
      if (result.role !== 'toolResult') break;
      results.set(result.toolCallId, j);
    }
    if (!results.size) continue;
    const content = [...assistant.content];
    for (let k = content.length - 1; k >= 0; k--) {
      const call = content[k];
      if (call.type !== 'toolCall') continue;
      const index = results.get(call.id);
      if (index === undefined) continue;
      const result = messages[index] as ToolResultMessage;
      if (result.toolName !== call.name) continue;
      const args = call.arguments, file = args.path;
      // Pi validation errors echo the entire call, which is already present in
      // the paired assistant message. Keep the diagnostics and the original
      // transcript; only remove the verified echo from provider requests.
      if (result.isError) {
        const echo = `\n\nReceived arguments:\n${JSON.stringify(args, null, 2)}`;
        const projected = result.content.map(block => block.type === 'text' &&
          block.text.startsWith(`Validation failed for tool "${call.name}":`) && block.text.endsWith(echo)
          ? { ...block, text: block.text.slice(0, -echo.length) + '\n\nArguments are in the paired tool call.' } : block);
        if (projected.some((block, n) => block !== result.content[n])) outbound[index] = { ...result, content: projected };
      }
      const inspection = draft.inspections.includes(call.name), edit = draft.edits.includes(call.name);
      const digest = typeof result.details?.sha256 === 'string' ? result.details.sha256 : undefined;
      const current = (inspection || edit) && typeof file === 'string' && args.revision !== 'original';
      const newer = current ? newestDigest.get(file) : undefined;
      const superseded = !!digest && !!newer && digest !== newer;
      if (current && !result.isError && digest && !newer) newestDigest.set(file, digest);

      if (!result.isError && reads.has(call.name) && !draft.keepReads.includes(call.name)) {
        const fingerprint = readFingerprint(call.name, result, call.arguments);
        const duplicate = visibleReads.has(fingerprint);
        visibleReads.add(fingerprint);
        const lastInspection = !seenRead || (inspection && !seenFileInspection);
        seenRead = true;
        if (inspection) seenFileInspection = true;
        if (!latestTurn && (duplicate || !lastInspection) && result.content.every(block => block.type === 'text')) {
          const size = result.content.reduce((n, block) => n + Buffer.byteLength(block.text), 0);
          if (duplicate || !retain(size, superseded)) {
            const label = duplicate ? 'Duplicate read' : superseded ? 'Superseded file revision' : 'Earlier read';
            const action = duplicate ? 'Identical evidence appears in a later read.' : superseded ? 'Inspect the current revision for edits.' : 'Repeat the paired read to retrieve the excerpt.';
            outbound[index] = { ...result, details: undefined, content: [{ type: 'text',
              text: `[${label}: ${call.name}${typeof file === 'string' ? ' ' + file : ''}, ${size} bytes${digest ? ', SHA-256 ' + digest : ''}. ${action}]` }] };
          }
        }
      }
      if (latestTurn) continue;
      if (edit) {
        content[k] = { ...call, arguments: compactFileFields(args, ['old_text', 'new_text', 'replacement', 'content'], superseded) };
      } else if (call.name === draft.submit) {
        const shortened: ToolCall['arguments'] = { ...args };
        for (const field of ['supporting_files', 'supporting_file_edits']) {
          if (!Array.isArray(args[field])) continue;
          shortened[field] = args[field].map((item: unknown) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
            const entry = item as Record<string, unknown>;
            const latest = typeof entry.path === 'string' ? newestDigest.get(entry.path) : undefined;
            const older = !!latest && typeof entry.content === 'string' && createHash('sha256').update(entry.content).digest('hex') !== latest;
            return compactFileFields(entry, ['content', 'old_text', 'new_text'], older);
          });
        }
        content[k] = { ...call, arguments: shortened };
      }
    }
    outbound[i] = { ...assistant, content };
    latestTurn = false;
  }
  return outbound;
}

/**
 * Preserve the optimization rationale from Pi's transcript. Agents are asked
 * to emit one `Hypothesis:` line before mutating source. The longest assistant
 * text is a compatibility fallback for providers that omit the marker; using
 * the final text alone can accidentally persist a short tool-retry comment.
 */
function candidateHypothesis(messages: readonly AgentMessage[]): string | null {
  const texts = messages.flatMap((message) => {
    if (message.role !== 'assistant') return [];
    const text = (message as AssistantMessage).content
      .filter((item) => item.type === 'text')
      .map((item) => item.text)
      .join('')
      .trim();
    return text ? [text] : [];
  });
  for (let textIndex = texts.length - 1; textIndex >= 0; textIndex -= 1) {
    const lines = texts[textIndex]?.split(/\r?\n/) ?? [];
    for (const line of lines) {
      const match = line.match(/^\s*(?:hypothesis|\u5047\u8bbe)\s*[:\uff1a]\s*(.+?)\s*$/i);
      if (match?.[1]) return match[1].slice(0, 16_384);
    }
  }
  const fallback = texts.reduce<string | null>((longest, text) => (
    longest === null || text.length > longest.length ? text : longest
  ), null);
  return fallback?.slice(0, 16_384) ?? null;
}

/**
 * Run one Candidate-editing session with the complete pi-agent-core runtime.
 * CorePilot supplies tools and stop policy; Pi owns the model/tool loop and transcript.
 */
export async function runPiAgentRuntime(prompt: string, options: PiAgentRuntimeOptions): Promise<PiAgentRuntimeResult> {
  const stopTools = new Set(options.stopAfterSuccessfulTools ?? []);
  const maxTurns = options.maxTurns ?? 32;
  const maxToolCalls = options.maxToolCalls ?? 128;
  let turns = 0;
  let toolCalls = 0;
  let successfulStopTool: string | null = null;
  let limitError: string | null = null;
  let cancelled = options.signal?.aborted === true;
  let noSourceMutation = false;
  let textOnlyFollowUps = 0;
  let lastTextOnlyResponse: string | null = null;
  let repeatedTextOnlyResponses = 0;
  let truncatedWithoutProgress = 0;
  const deduplicatedReads = new Set(options.deduplicateReadTools);
  const draftFileContext = options.draftFileContext;
  const policy = options.fixedDraftEvidence;
  const exploration = policy instanceof FixedDraftExploration ? policy : policy && new FixedDraftExploration(policy);
  const readResults = new Set<string>();
  // Provider-context compaction can hide earlier reads, but must not make the
  // same immutable evidence appear new to the no-progress detector.
  const observedReadResults = new Set<string>();
  const readArguments = new Map<string, unknown>();
  const knownErrors = new Set<string>();
  let usefulToolResult = false;
  let stalledToolTurns = 0;
  const tools = options.tools.map(tool => {
    if (draftFileContext || !deduplicatedReads.has(tool.name)) return tool;
    const execute: AgentTool['execute'] = async (...args) => {
      const result = await tool.execute(...args);
      const fingerprint = readFingerprint(tool.name, result, args[1]);
      if (readResults.has(fingerprint)) return {
        content: [{ type: 'text', text: 'This read returned the same evidence already present in this session. Use it, request a different excerpt or page, or submit the result if the evidence suffices.' }],
        details: { repeated_read: true },
      };
      readResults.add(fingerprint);
      return result;
    };
    return { ...tool, execute };
  });

  const agent = new Agent({
    initialState: {
      ...(exploration?.forTurn(options.systemPrompt, tools) ?? { systemPrompt: options.systemPrompt, tools }),
      model: options.model,
      thinkingLevel: options.thinkingLevel ?? 'off',
    },
    streamFn: options.streamFn,
    transformContext: draftFileContext && (async messages => {
      const outbound = draftProviderMessages(messages, draftFileContext, deduplicatedReads);
      // Only evidence still visible to this provider request counts as a repeat.
      readResults.clear();
      const callArguments = new Map(messages.flatMap(message => message.role === 'assistant'
        ? message.content.filter(item => item.type === 'toolCall').map(item => [item.id, item.arguments] as const) : []));
      for (const [i, message] of outbound.entries()) {
        if (message === messages[i] && message.role === 'toolResult' && !message.isError && deduplicatedReads.has(message.toolName)) {
          readResults.add(readFingerprint(message.toolName, message, callArguments.get(message.toolCallId)));
        }
      }
      return outbound;
    }),
    sessionId: options.sessionId,
    toolExecution: 'sequential',
    prepareNextTurnWithContext: exploration && (({ context }) => ({
      context: { ...context, ...exploration.forTurn(options.systemPrompt, tools) },
    })),
    shouldStopAfterTurn: ({ message, toolResults }) => {
      const successfulMutation = toolResults.find((result) => !result.isError && stopTools.has(result.toolName));
      if (successfulMutation) {
        successfulStopTool = successfulMutation.toolName;
        return true;
      }
      if (turns >= maxTurns) {
        limitError = `agent turn limit exceeded (${maxTurns})`;
        return true;
      }
      if (toolCalls >= maxToolCalls) {
        limitError = `agent tool call limit exceeded (${maxToolCalls})`;
        return true;
      }
      const previousStage = exploration?.currentStage;
      exploration?.observe(message, toolResults);
      if (exploration?.locatedReadNewEvidence !== null && exploration?.locatedReadNewEvidence !== undefined) {
        usefulToolResult = exploration.locatedReadNewEvidence;
      }
      // Let the model see the focused drafting prompt before deciding that
      // repeated lookups are stalled. Productive investigation remains open.
      if (exploration && ['open', 'prompt', 'focused'].includes(exploration.currentStage)) return false;
      if (previousStage && previousStage !== 'submit' && exploration?.currentStage === 'submit') { stalledToolTurns = 0; return false; }
      if (deduplicatedReads.size && toolResults.length) {
        stalledToolTurns = usefulToolResult ? 0 : stalledToolTurns + 1;
        if (stalledToolTurns >= 4) {
          limitError = 'agent stalled: repeated reads or tool errors without new evidence';
          return true;
        }
      }
      return false;
    },
  });

  agent.subscribe(async (event) => {
    if (event.type === 'turn_start') {
      turns += 1;
      usefulToolResult = false;
    }
    if (event.type === 'tool_execution_start' && deduplicatedReads.has(event.toolName)) readArguments.set(event.toolCallId, event.args);
    if (deduplicatedReads.size && event.type === 'tool_execution_end') {
      if (event.isError) {
        const fingerprint = createHash('sha256').update(JSON.stringify([event.toolName, event.result?.content])).digest('hex');
        if (!knownErrors.has(fingerprint)) { knownErrors.add(fingerprint); usefulToolResult = true; }
      } else if (draftFileContext && deduplicatedReads.has(event.toolName)) {
        const fingerprint = readFingerprint(event.toolName, event.result, readArguments.get(event.toolCallId));
        if (!observedReadResults.has(fingerprint)) usefulToolResult = true;
        observedReadResults.add(fingerprint);
      } else if (!deduplicatedReads.has(event.toolName) || !event.result?.details?.repeated_read) {
        usefulToolResult = true;
      }
      readArguments.delete(event.toolCallId);
    }
    if (event.type === 'tool_execution_start') {
      toolCalls += 1;
      lastTextOnlyResponse = null;
      repeatedTextOnlyResponses = 0;
      truncatedWithoutProgress = 0;
    }
    if (event.type === 'turn_end' && event.toolResults.length === 0 && event.message.role === 'assistant' &&
        event.message.stopReason === 'length' && options.requireSuccessfulStopTool === true && !cancelled) {
      truncatedWithoutProgress++;
      if (truncatedWithoutProgress === 1 && options.textOnlyFollowUp?.onTruncation) {
        agent.followUp({ role: 'user', content: options.textOnlyFollowUp.onTruncation, timestamp: Date.now() });
      } else {
        limitError = 'agent output truncated before a tool completed; no draft was accepted';
      }
    } else if (event.type === 'turn_end' && event.toolResults.length === 0 &&
        event.message.role === 'assistant' && event.message.stopReason !== 'error' && event.message.stopReason !== 'aborted' &&
        options.requireSuccessfulStopTool === true && successfulStopTool === null &&
        options.textOnlyFollowUp && textOnlyFollowUps < options.textOnlyFollowUp.maxAttempts &&
        turns < maxTurns && toolCalls < maxToolCalls && !cancelled) {
      const response = event.message.content.filter(part => part.type === 'text').map(part => part.text).join('').trim();
      repeatedTextOnlyResponses = response === lastTextOnlyResponse ? repeatedTextOnlyResponses + 1 : 1;
      lastTextOnlyResponse = response;
      // This detects a stalled provider response, not a limit on productive tool
      // calls or investigation. Let the caller recover using its checkpoint.
      if (repeatedTextOnlyResponses >= (response ? 4 : 2)) {
        limitError = 'agent stalled: repeated text-only responses without tool activity';
      } else {
        textOnlyFollowUps += 1;
        agent.followUp({
          role: 'user',
          content: options.textOnlyFollowUp.message,
          timestamp: Date.now(),
        });
      }
    }
    // Observability must not replace or interrupt Pi's execution semantics.
    try {
      await options.onEvent?.(event);
    } catch {
      // The durable Agent result remains authoritative if a progress observer fails.
    }
  });

  const onAbort = () => {
    cancelled = true;
    agent.abort();
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    if (!cancelled) {
      await agent.prompt(prompt);
      await agent.waitForIdle();
    }

    const messages = [...agent.state.messages];
    let error = cancelled ? 'cancelled' : (limitError ?? agent.state.errorMessage ?? null);
    if (!error && options.requireSuccessfulStopTool === true && successfulStopTool === null) {
      error = 'agent completed without applying a source mutation';
      noSourceMutation = true;
    }
    return {
      ok: error === null,
      text: assistantText(messages),
      hypothesis: candidateHypothesis(messages),
      development_findings: null,
      no_source_mutation: noSourceMutation,
      turns,
      tool_calls: toolCalls,
      messages,
      error,
    };
  } catch (error) {
    const messages = [...agent.state.messages];
    return {
      ok: false,
      text: assistantText(messages),
      hypothesis: candidateHypothesis(messages),
      development_findings: null,
      no_source_mutation: false,
      turns,
      tool_calls: toolCalls,
      messages,
      error: cancelled ? 'cancelled' : (error as Error).message,
    };
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
  }
}
