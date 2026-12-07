import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import type { Api, AssistantMessage, AssistantMessageEventStream, Context, Model, Models } from '@earendil-works/pi-ai';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import type { AgentTool, StreamFn } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { createPiRuntimeStream, runPiAgentRuntime } from '../src/agent/pi-agent-runtime.js';
import { FixedDraftExploration } from '../src/agent/fixed-draft-exploration.js';
import { candidateDecisionTool } from '../src/agent/candidate-feedback-tool.js';
import { COREPILOT_PI_PROVIDER_ID, createPiModels, createPiToolSubmissionStream } from '../src/model/pi-provider.js';
import type { CandidateEvaluationFeedback } from '../src/contracts/candidate-evaluation-feedback.js';

const model = {
  id: 'test-model',
  name: 'test-model',
  api: 'openai-completions',
  provider: 'test',
  baseUrl: 'http://test.invalid',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 16_384,
} as Model<Api>;

function assistant(
  content: AssistantMessage['content'] = [{ type: 'text', text: 'done' }],
  stopReason: AssistantMessage['stopReason'] = 'stop',
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'openai-completions',
    provider: 'test',
    model: 'test-model',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

function completedStream(message: AssistantMessage): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  queueMicrotask(() => {
    stream.push({ type: 'start', partial: message });
    if (message.stopReason === 'error' || message.stopReason === 'aborted') {
      stream.push({ type: 'error', reason: message.stopReason, error: message });
    } else if (message.stopReason === 'stop' || message.stopReason === 'length' || message.stopReason === 'toolUse' || message.stopReason === 'deferred') {
      stream.push({ type: 'done', reason: message.stopReason, message });
    }
    stream.end();
  });
  return stream;
}

test('Pi can finish a failed-Candidate decision without a forced mutation or text-only retries', async () => {
  const feedback: CandidateEvaluationFeedback = { schema_version: 1, candidate_id: 'candidate:1', experiment_id: 'experiment:1', experiment_validity: 'INVALID', correctness_status: 'FAILED', correctness_coverage: { planned: 1, executed: 1, passed: 0, failed: 1, complete: true }, failed_cases: [], failure_category: 'CORRECTNESS_FAILURE', failure: null, failure_classification: null, performance_summary: { status: 'NOT_EXECUTED', classification: 'DIAGNOSTIC_ONLY', weighted_geomean: null, overall_ci_lower: null, key_case_ci_lower: null, reason: null, workloads: [] }, development_gate: null, resource_context: { validity: 'VALID', error_reason: null, observed: {} }, recommended_investigation_area: ['SOURCE_SEMANTICS'] };
  for (const action of ['ABANDON', 'NEW_HYPOTHESIS'] as const) {
    let calls = 0;
    let recorded: string | null = null;
    const result = await runPiAgentRuntime('review failed evidence', {
      systemPrompt: 'test', model,
      tools: [candidateDecisionTool(feedback, decision => { recorded = decision.action; })],
      streamFn: () => {
        calls += 1;
        assert.equal(calls, 1);
        return completedStream(assistant([{ type: 'toolCall', id: 'decision', name: 'record_candidate_decision', arguments: { candidate_id: 'candidate:1', experiment_id: 'experiment:1', action, reason: 'Use the observed failure.', ...(action === 'NEW_HYPOTHESIS' ? { hypothesis: 'A revised boundary handling hypothesis.' } : {}) } }], 'toolUse'));
      },
      stopAfterSuccessfulTools: ['replace_text'], requireSuccessfulStopTool: true,
      textOnlyFollowUp: { maxAttempts: 4, message: 'continue' },
    });
    assert.equal(recorded, action);
    assert.equal(result.no_source_mutation, true);
    assert.equal(result.error, 'agent completed without applying a source mutation');
    assert.equal(result.turns, 1);
  }
});

test('immutable read repeats make a stalled precision agent stop with the original evidence intact', async () => {
  let calls = 0;
  const tool: AgentTool = { name: 'read_source', label: 'Read', description: 'Read frozen source',
    parameters: Type.Object({}), execute: async () => ({ content: [{ type: 'text', text: 'verified evidence' }], details: {} }) };
  const result = await runPiAgentRuntime('read evidence', {
    systemPrompt: 'test', model, tools: [tool], deduplicateReadTools: [tool.name],
    maxTurns: Infinity, maxToolCalls: Infinity,
    streamFn: () => {
      assert.ok(++calls < 8, 'duplicate reads must not keep calling the provider');
      return completedStream(assistant([{ type: 'toolCall', id: String(calls), name: tool.name, arguments: {} }], 'toolUse'));
    },
  });
  assert.match(result.error ?? '', /stalled: repeated reads/);
  assert.equal(calls, 5);
  const text = JSON.stringify(result.messages);
  assert.equal(text.match(/verified evidence/g)?.length, 1);
  assert.match(text, /same evidence already present/);
});

test('fixed draft exploration still detects repeated reads after provider context is compacted', async () => {
  let calls = 0;
  const read: AgentTool = { name: 'search', label: 'Search', description: 'Search source',
    parameters: Type.Object({ text: Type.String() }), execute: async () => ({ content: [{ type: 'text', text: 'No matching tracked source found.' }], details: {} }) };
  const run = await runPiAgentRuntime('fixed plan', { systemPrompt: 'test', model, tools: [read],
    fixedDraftEvidence: { reads: ['search'], submit: 'submit' }, deduplicateReadTools: ['search'],
    draftFileContext: { inspections: [], edits: [], submit: 'submit', keepReads: [] },
    streamFn: () => { assert.ok(++calls < 12); return completedStream(assistant([{ type: 'toolCall', id: String(calls), name: 'search', arguments: { text: 'same query' } }], 'toolUse')); } });
  assert.match(run.error ?? '', /stalled: repeated reads/);
  assert.equal(calls, 9);
});

test('precision planning focuses repeated source searches without disabling investigation', async () => {
  let calls = 0, searches = 0;
  const commit = 'b'.repeat(40);
  const search: AgentTool = { name: 'search_source', label: 'Search', description: 'Search source',
    parameters: Type.Object({ text: Type.String() }), execute: async () => {
      searches++; return { content: [{ type: 'text', text: `${commit}:src/operation.c:12: float result;` }], details: {} };
    } };
  const submit: AgentTool = { name: 'submit_plan', label: 'Submit', description: 'Submit plan',
    parameters: Type.Object({}), execute: async () => ({ content: [{ type: 'text', text: 'plan submitted' }], details: {} }) };
  const exploration = new FixedDraftExploration({ reads: ['search_source'], submit: 'submit_plan' }, 'open', undefined, 'plan');
  const run = await runPiAgentRuntime('prepare plan', { systemPrompt: 'plan', model, tools: [search, submit],
    fixedDraftEvidence: exploration, deduplicateReadTools: ['search_source'],
    draftFileContext: { inspections: [], edits: [], submit: 'submit_plan', keepReads: [] }, stopAfterSuccessfulTools: ['submit_plan'],
    streamFn: (_model, context) => {
      assert.ok(++calls < 12); assert.ok(context.tools?.some(tool => tool.name === 'search_source'));
      assert.doesNotMatch(context.systemPrompt ?? '', /plan is fixed|runnable draft/);
      const ready = context.systemPrompt?.includes('Recent focused lookups returned no new evidence');
      return completedStream(assistant([{ type: 'toolCall', id: String(calls), name: ready ? 'submit_plan' : 'search_source',
        arguments: ready ? {} : { text: `alternative query ${calls}` } }], 'toolUse'));
    } });
  assert.equal(run.ok, true, run.error ?? ''); assert.ok(searches >= 3);
});

test('precision planning can keep reading genuinely new locations before submitting', async () => {
  let calls = 0;
  const search: AgentTool = { name: 'search_source', label: 'Search', description: 'Search source',
    parameters: Type.Object({ text: Type.String() }), execute: async (_id, args) => ({
      content: [{ type: 'text', text: `${'c'.repeat(40)}:src/operation.c:${Number(args.text)}: relevant declaration` }], details: {} }) };
  const submit: AgentTool = { name: 'submit_plan', label: 'Submit', description: 'Submit plan',
    parameters: Type.Object({}), execute: async () => ({ content: [{ type: 'text', text: 'plan submitted' }], details: {} }) };
  const exploration = new FixedDraftExploration({ reads: ['search_source'], submit: 'submit_plan' }, 'open', undefined, 'plan');
  const run = await runPiAgentRuntime('prepare plan', { systemPrompt: 'plan', model, tools: [search, submit],
    fixedDraftEvidence: exploration, deduplicateReadTools: ['search_source'],
    draftFileContext: { inspections: [], edits: [], submit: 'submit_plan', keepReads: [] }, stopAfterSuccessfulTools: ['submit_plan'],
    streamFn: () => { calls++; return completedStream(assistant([{ type: 'toolCall', id: String(calls),
      name: calls <= 14 ? 'search_source' : 'submit_plan', arguments: calls <= 14 ? { text: String(calls) } : {} }], 'toolUse')); } });
  assert.equal(run.ok, true, run.error ?? ''); assert.equal(calls, 15);
});

test('a truncated model response gets one focused recovery and stops if it still makes no progress', async () => {
  let calls = 0;
  const submit: AgentTool = { name: 'submit', label: 'Submit', description: 'Submit', parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: 'text', text: 'done' }], details: {} }) };
  const run = await runPiAgentRuntime('write code', { systemPrompt: 'test', model, tools: [submit],
    requireSuccessfulStopTool: true, stopAfterSuccessfulTools: ['submit'],
    textOnlyFollowUp: { maxAttempts: Infinity, message: 'continue', onTruncation: 'Write one small chunk.' },
    streamFn: (_model, context) => {
      calls++;
      if (calls === 2) assert.match(JSON.stringify(context.messages), /Write one small chunk/);
      return completedStream(assistant([], 'length'));
    } });
  assert.equal(calls, 2); assert.match(run.error ?? '', /output truncated/);
});

test('editing a draft recognizes repeated overlapping lines without hiding the read tools', async () => {
  let calls = 0;
  const digest = 'd'.repeat(64);
  const read: AgentTool = { name: 'read_draft', label: 'Read', description: 'Read draft',
    parameters: Type.Object({ path: Type.String(), start_line: Type.Integer() }), execute: async (_id, args) => ({
      content: [{ type: 'text', text: Array.from({ length: args.start_line === 1 ? 60 : 10 }, (_, n) => `${args.start_line + n}: draft line`).join('\n') }], details: { sha256: digest } }) };
  const submit: AgentTool = { name: 'submit', label: 'Submit', description: 'Submit', parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: 'text', text: 'done' }], details: {} }) };
  const exploration = new FixedDraftExploration({ reads: ['read_draft'], submit: 'submit' }, 'editing');
  const run = await runPiAgentRuntime('complete draft', { systemPrompt: 'test', model, tools: [read, submit], fixedDraftEvidence: exploration,
    deduplicateReadTools: ['read_draft'], draftFileContext: { inspections: ['read_draft'], edits: [], submit: 'submit', keepReads: [] },
    stopAfterSuccessfulTools: ['submit'], streamFn: (_model, context) => {
      calls++; assert.ok(calls < 10); assert.ok(context.tools?.some(tool => tool.name === 'read_draft'));
      const prompted = context.systemPrompt?.includes('Recent draft inspections returned no new lines');
      return completedStream(assistant([{ type: 'toolCall', id: String(calls), name: prompted ? 'submit' : 'read_draft',
        arguments: prompted ? {} : { path: 'support/test.py', start_line: calls === 1 ? 1 : calls * 5 } }], 'toolUse'));
    } });
  assert.equal(run.ok, true, run.error ?? ''); assert.equal(calls, 4);
});

test('editing remains open for new lines and for a changed file revision', async () => {
  let calls = 0;
  const read: AgentTool = { name: 'read_draft', label: 'Read', description: 'Read draft',
    parameters: Type.Object({ path: Type.String(), start_line: Type.Integer() }), execute: async (_id, args) => ({
      content: [{ type: 'text', text: `${args.start_line}: draft line` }], details: { sha256: args.start_line > 10 ? 'e'.repeat(64) : 'd'.repeat(64) } }) };
  const submit: AgentTool = { name: 'submit', label: 'Submit', description: 'Submit', parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: 'text', text: 'done' }], details: {} }) };
  const exploration = new FixedDraftExploration({ reads: ['read_draft'], submit: 'submit' }, 'editing');
  const run = await runPiAgentRuntime('complete draft', { systemPrompt: 'test', model, tools: [read, submit], fixedDraftEvidence: exploration,
    deduplicateReadTools: ['read_draft'], draftFileContext: { inspections: ['read_draft'], edits: [], submit: 'submit', keepReads: [] },
    stopAfterSuccessfulTools: ['submit'], streamFn: () => { calls++; return completedStream(assistant([{ type: 'toolCall', id: String(calls),
      name: calls <= 15 ? 'read_draft' : 'submit', arguments: calls <= 15 ? { path: 'support/test.py', start_line: calls } : {} }], 'toolUse')); } });
  assert.equal(run.ok, true, run.error ?? ''); assert.equal(calls, 16);
});

test('distinct no-match searches remain useful evidence and do not exhaust a fixed turn count', async () => {
  let calls = 0;
  const read: AgentTool = { name: 'search', label: 'Search', description: 'Search source',
    parameters: Type.Object({ text: Type.String() }), execute: async () => ({ content: [{ type: 'text', text: 'No matching tracked source found.' }], details: {} }) };
  const submit: AgentTool = { name: 'submit', label: 'Submit', description: 'Submit', parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: 'text', text: 'done' }], details: {} }) };
  const run = await runPiAgentRuntime('fixed plan', { systemPrompt: 'test', model, tools: [read, submit],
    fixedDraftEvidence: { reads: ['search'], submit: 'submit' }, deduplicateReadTools: ['search'], stopAfterSuccessfulTools: ['submit'],
    draftFileContext: { inspections: [], edits: [], submit: 'submit', keepReads: [] },
    streamFn: (_model, context) => { calls++; assert.doesNotMatch(JSON.stringify(context.messages), /Duplicate read/); return completedStream(assistant([{ type: 'toolCall', id: String(calls), name: calls <= 7 ? 'search' : 'submit',
      arguments: calls <= 7 ? { text: `different query ${calls}` } : {} }], 'toolUse')); } });
  assert.equal(run.ok, true, run.error ?? ''); assert.equal(calls, 8);
});

test('draft no-match searches count once per query and revision and retain useful refinements', async () => {
  let calls = 0;
  let revision = 'a'.repeat(64);
  const read: AgentTool = { name: 'search_generated_test_file', label: 'Search', description: 'Search draft',
    parameters: Type.Object({ path: Type.String(), text: Type.String(), revision: Type.Optional(Type.String()) }), execute: async (_id, args) => ({
      content: [{ type: 'text', text: `File ${args.path}; SHA-256 ${revision}; query ${JSON.stringify(args.text)}; no matches\n` }],
      details: { sha256: revision, lines: [] } }) };
  const submit: AgentTool = { name: 'submit', label: 'Submit', description: 'Submit', parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: 'text', text: 'done' }], details: {} }) };
  const exploration = new FixedDraftExploration({ reads: [read.name], submit: submit.name }, 'editing');
  const run = await runPiAgentRuntime('fixed plan', { systemPrompt: 'test', model, tools: [read, submit],
    fixedDraftEvidence: exploration, deduplicateReadTools: [read.name],
    draftFileContext: { inspections: [read.name], edits: [], submit: submit.name, keepReads: [] },
    stopAfterSuccessfulTools: [submit.name], streamFn: (_model, context) => {
      calls++;
      if (calls === 3) assert.doesNotMatch(context.systemPrompt ?? '', /Recent draft inspections/);
      if (calls === 4) assert.match(context.systemPrompt ?? '', /Recent draft inspections/);
      if (calls >= 5) assert.doesNotMatch(context.systemPrompt ?? '', /Recent draft inspections/);
      if (calls === 5) revision = 'b'.repeat(64);
      const text = calls <= 3 ? 'same query' : calls === 4 || calls === 5 ? 'refined query' : `new query ${calls}`;
      return completedStream(assistant([{ type: 'toolCall', id: String(calls), name: calls <= 12 ? read.name : submit.name,
        arguments: calls <= 12 ? { path: 'support/test-correctness.py', text, ...(calls === 2 ? { revision: 'current' } : {}) } : {} }], 'toolUse'));
    } });
  assert.equal(run.ok, true, run.error ?? '');
  assert.equal(calls, 13);
});

test('overlapping protocol excerpts count as the same evidence even when their starting line changes', async () => {
  let calls = 0;
  const read: AgentTool = { name: 'read_protocol', label: 'Read', description: 'Read protocol',
    parameters: Type.Object({ start_line: Type.Integer() }), execute: async (_id, args) => ({ content: [{ type: 'text',
      text: Array.from({ length: args.start_line === 1 ? 100 : 10 }, (_, i) => `${args.start_line + i}: protocol`).join('\n') }], details: {} }) };
  const exploration = new FixedDraftExploration({ reads: ['read_protocol'], submit: 'submit' }, 'submit');
  const run = await runPiAgentRuntime('fixed plan', { systemPrompt: 'test', model, tools: [read], fixedDraftEvidence: exploration,
    deduplicateReadTools: ['read_protocol'], draftFileContext: { inspections: [], edits: [], submit: 'submit', keepReads: [] },
    streamFn: () => { calls++; return completedStream(assistant([{ type: 'toolCall', id: String(calls), name: 'read_protocol',
      arguments: { start_line: calls === 1 ? 1 : calls * 10 } }], 'toolUse')); } });
  assert.match(run.error ?? '', /stalled: repeated reads/); assert.equal(calls, 5);
});

test('invalid code submission remains submittable and omits only the validation echo', async () => {
  const policy = { reads: ['read'], submit: 'submit' };
  const exploration = new FixedDraftExploration(policy, 'submit');
  const program = 'print(1)\n'.repeat(3000);
  const submit: AgentTool = { name: 'submit', label: 'Submit', description: 'Submit',
    parameters: Type.Object({ status: Type.String(), supporting_files: Type.Array(Type.Object({ content: Type.String() })) }),
    execute: async () => ({ content: [{ type: 'text', text: 'accepted' }], details: {} }) };
  let step = 0;
  const run = await runPiAgentRuntime('fixed plan', { systemPrompt: 'test', model, tools: [submit], fixedDraftEvidence: exploration,
    draftFileContext: { inspections: [], edits: [], submit: 'submit', keepReads: [] }, stopAfterSuccessfulTools: ['submit'],
    streamFn: (_model, context) => {
      if (++step === 1) return completedStream(assistant([{ type: 'toolCall', id: 'bad', name: 'submit', arguments: { supporting_files: [{ content: program }] } }], 'toolUse'));
      assert.equal(exploration.currentStage, 'submit');
      const error = context.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'bad');
      assert.ok(error?.role === 'toolResult');
      const body = JSON.stringify(error.content);
      assert.match(body, /status/);
      assert.doesNotMatch(body, /print\(1\)/);
      return completedStream(assistant([{ type: 'toolCall', id: 'good', name: 'submit', arguments: { status: 'ready', supporting_files: [{ content: program }] } }], 'toolUse'));
    } });
  assert.equal(run.ok, true, run.error ?? undefined);
  const original = run.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'bad');
  assert.match(JSON.stringify(original), /Received arguments/);
  assert.match(JSON.stringify(original), /print\(1\)/);
});

test('focused evidence recognizes scoped search hits already read', () => {
  const exploration = new FixedDraftExploration({ reads: ['read', 'search'], submit: 'submit' }, 'focused');
  const run = (id: string, name: string, args: Record<string, unknown>, body: string) => exploration.observe(
    assistant([{ type: 'toolCall', id, name, arguments: args }], 'toolUse'),
    [{ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text: body }], details: {}, isError: false, timestamp: Date.now() }]);
  run('1', 'read', { path: 'src/a.c' }, 'Evidence key: src/a.c:12\n12: int x;');
  run('2', 'search', { path: 'src', text: 'x' }, `${'a'.repeat(40)}:src/a.c:12: int x;`);
  assert.equal(exploration.currentStage, 'focused');
  run('3', 'search', { path: 'src', text: 'int' }, `${'a'.repeat(40)}:src/a.c:12: int x;`);
  assert.equal(exploration.currentStage, 'submit');
});

test('failed submission with uncertain retention reopens repair tools without claiming a saved draft', () => {
  const exploration = new FixedDraftExploration({ reads: ['read'], submit: 'submit' }, 'submit');
  const read: AgentTool = { name: 'read', label: 'Read', description: 'Read', parameters: Type.Object({}),
    execute: async () => ({ content: [], details: {} }) };
  const submit: AgentTool = { ...read, name: 'submit' };
  exploration.observe(assistant([{ type: 'toolCall', id: 's', name: 'submit', arguments: { supporting_files: [{ content: 'code' }] } }], 'toolUse'),
    [{ role: 'toolResult', toolCallId: 's', toolName: 'submit', content: [{ type: 'text', text: 'Complete the missing draft conditions.' }], details: {}, isError: true, timestamp: Date.now() }]);
  assert.equal(exploration.currentStage, 'submit');
  assert.deepEqual(exploration.forTurn('system', [read, submit]).tools.map(tool => tool.name), ['read', 'submit']);
});

test('precision repair reduces serialized provider requests and an evicted excerpt can be read again', async t => {
  const path = 'support/test-correctness.py', prompt = 'Frozen plan: test edge-7 with the saved inputs and 1e-6 tolerance.';
  const lines = Array.from({ length: 500 }, (_, i) => `    expected[${i}] = reference(seed, case_id, inputs[${i}], stride, precision)`);
  const initial = lines.join('\n');
  const source = (page: number) => Array.from({ length: 80 }, (_, i) => `/* frozen header page ${page}, line ${i}: independently specified reference and input dimensions */`).join('\n');
  const sha = (value: string) => createHash('sha256').update(value).digest('hex');
  const text = (value: string, details = {}) => ({ content: [{ type: 'text' as const, text: value }], details });
  const call = (id: string, name: string, args: Record<string, unknown> = {}) => ({ id, type: 'function',
    function: { name, arguments: JSON.stringify(args) } });
  const reads = ['read_source', 'read_file', 'read_record'];
  const script = [
    [call('record', 'read_record'), call('original-source', 'read_source', { page: 0 })],
    [call('draft', 'submit', { supporting_files: [{ path, content: initial }] })],
  ];
  const revisions = [initial];
  for (let version = 0; version < 5; version++) {
    const replacement = lines.slice(0, 80).map(line => line + ` # revision ${version + 1}`).join('\n');
    script.push([call(`inspect-${version}`, 'read_file', { path, start_line: 1 })],
      [call(`edit-${version}`, 'edit', { path, start_line: 1, end_line: 80, expected_sha256: sha(revisions[version]), replacement })]);
    revisions.push([replacement, ...lines.slice(80)].join('\n'));
  }
  script.push([call('old-page', 'read_file', { path, start_line: 241 })],
    [call('last-inspection', 'read_file', { path, start_line: 1 })], [call('probe', 'run_probe')]);
  for (let page = 1; page <= 4; page++) script.push([call('source-' + page, 'read_source', { page })]);
  script.push([call('retrieve', 'read_source', { page: 0 }), call('retrieve-page', 'read_file', { path, start_line: 241 })], [call('finish', 'finish')]);

  type WireMessage = { role: string; content: string; tool_call_id?: string; tool_calls?: ReturnType<typeof call>[] };
  async function run(reduce: boolean) {
    let current = initial;
    const tools: AgentTool[] = [
      { name: 'read_file', label: 'Read draft', description: 'Read 80 lines', parameters: Type.Object({ path: Type.String(), start_line: Type.Integer() }),
        execute: async (_id, args) => text(current.split('\n').slice(args.start_line - 1, args.start_line + 79).join('\n'), { sha256: sha(current) }) },
      { name: 'edit', label: 'Edit draft', description: 'Replace lines', parameters: Type.Object({ path: Type.String(), start_line: Type.Integer(), end_line: Type.Integer(), expected_sha256: Type.String(), replacement: Type.String() }),
        execute: async (_id, args) => {
          assert.equal(args.expected_sha256, sha(current));
          current = [args.replacement, ...current.split('\n').slice(80)].join('\n');
          return text('Updated draft', { sha256: sha(current), applied: true });
        } },
      { name: 'read_source', label: 'Read source', description: 'Read frozen source', parameters: Type.Object({ page: Type.Integer() }),
        execute: async (_id, args) => text(source(args.page)) },
      { name: 'read_record', label: 'Read record', description: 'Read original execution record', parameters: Type.Object({}),
        execute: async () => text('Original experiment E17 failed edge-7: observed 2.5, reference 2.0.') },
      { name: 'run_probe', label: 'Probe', description: 'Recorded probe', parameters: Type.Object({}),
        execute: async () => text('Experiment D42 recorded status 132.', { experiment_id: 'D42' }) },
      { name: 'submit', label: 'Submit draft', description: 'Submit for checks', parameters: Type.Object({ supporting_files: Type.Array(Type.Object({ path: Type.String(), content: Type.String() })) }),
        execute: async (_id, args) => { assert.equal(args.supporting_files[0].content, initial); throw new Error('Draft saved: missing independent reference at line 74'); } },
      { name: 'finish', label: 'Finish', description: 'Finish', parameters: Type.Object({}), execute: async () => text('ready') },
    ];
    const sizes: number[] = [], requests: WireMessage[][] = [];
    const models = createPiModels({ modelId: 'fixture', endpoint: 'http://fixture.invalid/v1', apiKey: 'offline-fixture' });
    const fetcher: typeof fetch = async (_url, init) => {
      const body = String(init?.body), step = script[requests.length];
      assert.ok(step, 'unexpected extra provider request');
      requests.push(JSON.parse(body).messages);
      sizes.push(Buffer.byteLength(body));
      const delta = { role: 'assistant', tool_calls: step.map((item, index) => ({ ...item, index })) };
      const chunk = (delta: object, finish_reason: string | null) => 'data: ' + JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
      return new Response(chunk(delta, null) + chunk({}, 'tool_calls') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    };
    const result = await runPiAgentRuntime(prompt, { systemPrompt: 'Retain the frozen plan.', model: models.getModel(COREPILOT_PI_PROVIDER_ID, 'fixture')!,
      tools, streamFn: createPiToolSubmissionStream(models, fetcher), stopAfterSuccessfulTools: ['finish'], deduplicateReadTools: reads,
      draftFileContext: reduce ? { inspections: ['read_file'], edits: ['edit'], submit: 'submit', keepReads: ['read_record'] } : undefined });
    assert.equal(result.ok, true, result.error ?? undefined);
    assert.equal(sizes.length, script.length);
    assert.equal(current, revisions.at(-1));
    return { sizes, requests, result };
  }
  const original = await run(false), reduced = await run(true);
  const last = reduced.requests.at(-1)!;
  const receipt = (id: string) => last.find(m => m.tool_call_id === id)!.content;
  assert.equal(receipt('retrieve'), source(0));
  const beforeRetrieval = (id: string) => reduced.requests.at(-2)!.find(m => m.tool_call_id === id)!.content;
  assert.match(beforeRetrieval('original-source'), /Repeat the paired read/);
  assert.match(beforeRetrieval('old-page'), /Repeat the paired read/);
  assert.equal(receipt('retrieve-page'), revisions.at(-1)!.split('\n').slice(240, 320).join('\n'));
  assert.match(receipt('original-source'), /Duplicate read.*Identical evidence/);
  assert.match(receipt('inspect-0'), new RegExp('Superseded file revision.*' + sha(initial)));
  assert.equal(beforeRetrieval('last-inspection'), revisions.at(-1)!.split('\n').slice(0, 80).join('\n'));
  assert.match(receipt('draft'), /missing independent reference at line 74/);
  assert.match(receipt('probe'), /D42 recorded status 132/);
  assert.match(receipt('record'), /E17 failed edge-7/);
  const instructions = (messages: WireMessage[]) => messages.filter(m => m.role === 'user' || m.role === 'system');
  assert.deepEqual(instructions(last), instructions(original.requests.at(-1)!));
  assert.ok(JSON.stringify(instructions(last)).includes(prompt));
  for (const request of reduced.requests) {
    const calls = request.flatMap(message => message.tool_calls?.map(tool => tool.id) ?? []);
    assert.deepEqual(request.filter(message => message.role === 'tool').map(message => message.tool_call_id), calls);
  }
  const saved = reduced.result.messages.find(m => m.role === 'assistant' && m.content.some(b => b.type === 'toolCall' && b.id === 'draft'));
  assert.ok(saved?.role === 'assistant' && saved.content.some(b => b.type === 'toolCall' && b.arguments.supporting_files[0].content === initial));
  const oldRead = reduced.result.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'inspect-0');
  assert.ok(oldRead?.role === 'toolResult' && oldRead.content[0].type === 'text' && oldRead.content[0].text === lines.slice(0, 80).join('\n'));
  const total = (sizes: number[]) => sizes.reduce((sum, size) => sum + size, 0);
  assert.ok(total(reduced.sizes) < total(original.sizes) * 0.65);
  t.diagnostic(`${script.length} provider requests: ${total(original.sizes)} → ${total(reduced.sizes)} bytes; final request ${original.sizes.at(-1)} → ${reduced.sizes.at(-1)} bytes`);
});

test('Pi Agent runtime owns multi-turn tool execution and stops after a successful source mutation', async () => {
  const responses = [
    assistant([{ type: 'toolCall', id: 'read-1', name: 'read_file', arguments: { path: 'driver.c' } }], 'toolUse'),
    assistant([
      { type: 'text', text: 'Hypothesis: reduce wide single-thread dispatch overhead.' },
      { type: 'toolCall', id: 'edit-1', name: 'replace_text', arguments: { path: 'driver.c', old_text: 'old', new_text: 'new' } },
    ], 'toolUse'),
    assistant([
      { type: 'text', text: 'The exact edit text needs one short retry.' },
      { type: 'toolCall', id: 'edit-2', name: 'replace_text', arguments: { path: 'driver.c', old_text: 'old', new_text: 'new' } },
    ], 'toolUse'),
  ];
  const contexts: Context[] = [];
  const streamFn: StreamFn = (_model, context) => {
    contexts.push({ ...context, messages: [...context.messages] });
    const response = responses.shift();
    assert.ok(response, 'unexpected extra model turn');
    return completedStream(response);
  };
  const executed: string[] = [];
  let editAttempts = 0;
  const tools: AgentTool[] = [
    {
      name: 'read_file',
      label: 'Read file',
      description: 'read',
      parameters: Type.Object({ path: Type.String() }),
      executionMode: 'sequential',
      execute: async () => {
        executed.push('read_file');
        return { content: [{ type: 'text', text: 'old' }], details: {} };
      },
    },
    {
      name: 'replace_text',
      label: 'Replace text',
      description: 'replace',
      parameters: Type.Object({ path: Type.String(), old_text: Type.String(), new_text: Type.String() }),
      executionMode: 'sequential',
      execute: async () => {
        executed.push('replace_text');
        editAttempts += 1;
        if (editAttempts === 1) throw new Error('old_text must occur exactly once');
        return { content: [{ type: 'text', text: 'changed' }], details: {} };
      },
    },
  ];
  const events: string[] = [];

  const result = await runPiAgentRuntime('optimize', {
    systemPrompt: 'test',
    model,
    tools,
    streamFn,
    stopAfterSuccessfulTools: ['replace_text'],
    requireSuccessfulStopTool: true,
    onEvent: (event) => { events.push(event.type); },
  });

  assert.equal(result.ok, true, result.error ?? undefined);
  assert.equal(result.turns, 3);
  assert.equal(result.tool_calls, 3);
  assert.equal(result.text, 'The exact edit text needs one short retry.');
  assert.equal(result.hypothesis, 'reduce wide single-thread dispatch overhead.');
  assert.equal(result.no_source_mutation, false);
  assert.deepEqual(executed, ['read_file', 'replace_text', 'replace_text']);
  assert.equal(contexts.length, 3);
  assert.ok(contexts[1]?.messages.some((message) => message.role === 'toolResult'));
  assert.ok(contexts[2]?.messages.some((message) => message.role === 'toolResult' && message.isError));
  assert.equal(events.filter((event) => event === 'turn_start').length, 3);
  assert.equal(events.filter((event) => event === 'tool_execution_start').length, 3);
  assert.equal(events.at(-1), 'agent_end');
});

test('fixed-plan CODE converges on submission after searches circle the same source lines; a rejected draft can still be repaired', async () => {
  const file = 'interface/zgemv.c', text = '199: void cblas_cgemv(void);', commit = 'a'.repeat(40);
  const result = (value: string) => ({ content: [{ type: 'text' as const, text: value }], details: {} });
  let lookups = 0, submissions = 0, turns = 0, focused = 0;
  const tools: AgentTool[] = [
    { name: 'search_source', label: 'Search', description: 'Search source', parameters: Type.Object({ text: Type.String() }),
      execute: async (_id, args) => { lookups++; assert.equal(args.missing_fact, undefined); return result(`${commit}:${file}:${text}`); } },
    { name: 'read_source', label: 'Read', description: 'Read source', parameters: Type.Object({ path: Type.String() }),
      execute: async () => { lookups++; return result('Evidence key: ' + file + ':199\n' + text); } },
    { name: 'submit', label: 'Submit', description: 'Submit draft or blocker', parameters: Type.Object({ supporting_files: Type.Array(Type.Object({ content: Type.String() })) }),
      execute: async () => { if (!submissions++) throw new Error('Draft files retained. Fix draft syntax at line 5'); return result('draft ready'); } },
  ];
  const reads = ['search_source', 'read_source'];
  const run = await runPiAgentRuntime('Use fixed CGEMV plan', { systemPrompt: 'implement saved cases', model, tools,
    fixedDraftEvidence: { reads, submit: 'submit' }, deduplicateReadTools: reads,
    draftFileContext: { inspections: [], edits: [], submit: 'submit', keepReads: [] }, stopAfterSuccessfulTools: ['submit'],
    streamFn: (_model, context) => {
      assert.ok(++turns < 14);
      const read = context.tools?.find(tool => tool.name === 'read_source');
      const gap = context.systemPrompt?.includes('For further evidence lookups');
      if (gap) focused++;
      assert.ok(read && !('missing_fact' in read.parameters.properties), 'inspection remains available with its original schema');
      const offer = !!context.systemPrompt?.includes('Recent focused lookups returned no new evidence') || submissions > 0;
      const search = turns % 2 === 1;
      return completedStream(assistant([{ type: 'toolCall', id: String(turns), name: offer ? 'submit' : search ? 'search_source' : 'read_source',
        arguments: offer ? { supporting_files: [{ content: 'print(1)' }] } : { ...(search ? { text: 'query-' + turns } : { path: file }),
          } }], 'toolUse'));
    } });
  assert.equal(run.ok, true, run.error ?? undefined);
  assert.equal(focused, 2);
  assert.ok(lookups <= 8);
  assert.equal(submissions, 2);
});

test('fixed-plan CODE permits successive new evidence for a named gap and an explicit needs_input submission', async () => {
  let calls = 0, focused = 0;
  const read: AgentTool = { name: 'read', label: 'Read', description: 'Read range', parameters: Type.Object({ path: Type.String(), start_line: Type.Integer() }),
    execute: async (_id, args) => ({ content: [{ type: 'text', text: args.start_line + ': source at this offset' }], details: {} }) };
  const submit: AgentTool = { name: 'submit', label: 'Submit', description: 'Submit', parameters: Type.Object({ status: Type.String(), blockers: Type.Array(Type.String()) }),
    execute: async (_id, args) => { assert.equal(args.status, 'needs_input'); assert.ok(args.blockers[0].includes('ABI')); return { content: [], details: {} }; } };
  const run = await runPiAgentRuntime('frozen plan', { systemPrompt: 'implement', model, tools: [read, submit], fixedDraftEvidence: { reads: ['read'], submit: 'submit' },
    deduplicateReadTools: ['read'], stopAfterSuccessfulTools: ['submit'], streamFn: (_model, context) => {
      const tool = context.tools?.find(tool => tool.name === 'read');
      assert.ok(tool, 'genuinely new ranges remain available');
      const gap = context.systemPrompt?.includes('For further evidence lookups');
      if (gap) focused++;
      const id = String(++calls);
      return completedStream(assistant([{ type: 'toolCall', id, name: calls <= 16 ? 'read' : 'submit',
        arguments: calls <= 16 ? { path: 'include/api.h', start_line: calls * 100 }
          : { status: 'needs_input', blockers: ['Selected header omits the concrete complex buffer ABI.'] } }], 'toolUse'));
    } });
  assert.equal(run.ok, true, run.error ?? undefined);
  assert.equal(calls, 17);
  assert.ok(focused > 5);
});

test('an unlimited precision session can inspect beyond old turn limits before submitting', async () => {
  let calls = 0;
  const inspect: AgentTool = { name: 'inspect', label: 'Inspect', description: 'inspect evidence', parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: 'text', text: 'evidence' }], details: {} }) };
  const submit: AgentTool = { name: 'submit', label: 'Submit', description: 'submit result', parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: 'text', text: 'submitted' }], details: {} }) };
  const result = await runPiAgentRuntime('investigate', { systemPrompt: 'test', model, tools: [inspect, submit],
    maxTurns: Infinity, maxToolCalls: Infinity, stopAfterSuccessfulTools: ['submit'], requireSuccessfulStopTool: true,
    streamFn: () => { calls++; return completedStream(assistant([{ type: 'toolCall', id: `call-${calls}`, name: calls <= 24 ? 'inspect' : 'submit', arguments: {} }], 'toolUse')); } });
  assert.equal(result.ok, true, result.error ?? undefined);
  assert.equal(result.turns, 25);
  assert.equal(result.tool_calls, 25);
});

test('precision follow-up continues text-only progress but does not retry a provider error', async () => {
  const submit: AgentTool = { name: 'submit', label: 'Submit', description: 'submit result', parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: 'text', text: 'submitted' }], details: {} }) };
  let calls = 0;
  const result = await runPiAgentRuntime('plan', { systemPrompt: 'test', model, tools: [submit], maxTurns: Infinity, maxToolCalls: Infinity,
    stopAfterSuccessfulTools: ['submit'], requireSuccessfulStopTool: true, textOnlyFollowUp: { maxAttempts: Infinity, message: 'continue' },
    streamFn: () => { calls++; return completedStream(calls <= 3 ? assistant([{ type: 'text', text: 'Continuing investigation.' }])
      : assistant([{ type: 'toolCall', id: 'submit', name: 'submit', arguments: {} }], 'toolUse')); } });
  assert.equal(result.ok, true); assert.equal(calls, 4);
  let failedCalls = 0;
  const failed = await runPiAgentRuntime('plan', { systemPrompt: 'test', model, tools: [submit], maxTurns: Infinity, maxToolCalls: Infinity,
    stopAfterSuccessfulTools: ['submit'], requireSuccessfulStopTool: true, textOnlyFollowUp: { maxAttempts: Infinity, message: 'continue' },
    streamFn: () => { failedCalls++; const message = assistant([], 'error'); message.errorMessage = '402 Insufficient Balance'; return completedStream(message); } });
  assert.equal(failed.ok, false); assert.equal(failedCalls, 1);
});

test('empty or repeated text-only responses stop a stalled session without limiting productive tools', async () => {
  for (const text of ['', 'Still working on it.']) {
    let calls = 0;
    const result = await runPiAgentRuntime('prepare test', { systemPrompt: 'test', model, tools: [],
      maxTurns: Infinity, maxToolCalls: Infinity, requireSuccessfulStopTool: true,
      textOnlyFollowUp: { maxAttempts: Infinity, message: 'continue' },
      streamFn: () => { calls++; return completedStream(assistant([{ type: 'text', text }])); } });
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /agent stalled/);
    assert.equal(calls, text ? 4 : 2);
  }
});

test('tool exceptions become Pi tool-result errors and are returned to the next model turn', async () => {
  const responses = [
    assistant([{ type: 'toolCall', id: 'read-1', name: 'read_file', arguments: { path: 'missing.c' } }], 'toolUse'),
    assistant([{ type: 'text', text: 'Recovered after inspecting the tool error.' }]),
  ];
  let observedErrorResult = false;
  const streamFn: StreamFn = (_model, context) => {
    if (context.messages.some((message) => message.role === 'toolResult' && message.isError)) observedErrorResult = true;
    const response = responses.shift();
    assert.ok(response, 'unexpected extra model turn');
    return completedStream(response);
  };
  const tool: AgentTool = {
    name: 'read_file',
    label: 'Read file',
    description: 'read',
    parameters: Type.Object({ path: Type.String() }),
    execute: async () => { throw new Error('file not found: missing.c'); },
  };

  const result = await runPiAgentRuntime('inspect', {
    systemPrompt: 'test',
    model,
    tools: [tool],
    streamFn,
  });

  assert.equal(result.ok, true, result.error ?? undefined);
  assert.equal(observedErrorResult, true);
  assert.ok(result.messages.some((message) => message.role === 'toolResult' && message.isError));
  assert.equal(result.text, 'Recovered after inspecting the tool error.');
  assert.equal(result.hypothesis, 'Recovered after inspecting the tool error.');
  assert.equal(result.no_source_mutation, false);
});

test('external AbortSignal cancels the active Pi Agent provider turn', async () => {
  const streamFn: StreamFn = (_model, _context, options) => {
    const stream = createAssistantMessageEventStream();
    const abort = () => {
      const message = assistant([{ type: 'text', text: '' }], 'aborted');
      message.errorMessage = 'Operation aborted';
      stream.push({ type: 'error', reason: 'aborted', error: message });
      stream.end();
    };
    if (options?.signal?.aborted) queueMicrotask(abort);
    else options?.signal?.addEventListener('abort', abort, { once: true });
    return stream;
  };
  const controller = new AbortController();
  const started = Date.now();
  const pending = runPiAgentRuntime('wait', {
    systemPrompt: 'test',
    model,
    tools: [],
    streamFn,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 10);

  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error, 'cancelled');
  assert.ok(Date.now() - started < 500);
});

test('model completion without a required source mutation is a distinct non-crash outcome', async () => {
  const result = await runPiAgentRuntime('optimize', {
    systemPrompt: 'test',
    model,
    tools: [],
    streamFn: () => completedStream(assistant([{ type: 'text', text: 'No defensible change remains.' }])),
    requireSuccessfulStopTool: true,
  });

  assert.equal(result.ok, false);
  assert.equal(result.no_source_mutation, true);
  assert.equal(result.error, 'agent completed without applying a source mutation');
});

test('Pi native follow-up resumes a progress-only text turn without an outer agent loop', async () => {
  const responses = [
    assistant([{ type: 'text', text: 'Let me inspect the final call path.' }]),
    assistant([
      { type: 'text', text: 'Hypothesis: remove one redundant dispatch branch.' },
      { type: 'toolCall', id: 'edit-after-follow-up', name: 'replace_text', arguments: { path: 'driver.c', old_text: 'old', new_text: 'new' } },
    ], 'toolUse'),
  ];
  const contexts: Context[] = [];
  const result = await runPiAgentRuntime('optimize', {
    systemPrompt: 'test',
    model,
    tools: [{
      name: 'replace_text',
      label: 'Replace text',
      description: 'replace',
      parameters: Type.Object({ path: Type.String(), old_text: Type.String(), new_text: Type.String() }),
      execute: async () => ({ content: [{ type: 'text', text: 'changed' }], details: {} }),
    }],
    streamFn: (_model, context) => {
      contexts.push({ ...context, messages: [...context.messages] });
      const response = responses.shift();
      assert.ok(response, 'unexpected extra model turn');
      return completedStream(response);
    },
    stopAfterSuccessfulTools: ['replace_text'],
    requireSuccessfulStopTool: true,
    textOnlyFollowUp: { maxAttempts: 2, message: 'Continue with the next required tool.' },
  });

  assert.equal(result.ok, true, result.error ?? undefined);
  assert.equal(result.turns, 2);
  assert.equal(result.tool_calls, 1);
  assert.equal(contexts[1]?.messages.at(-1)?.role, 'user');
  assert.equal((contexts[1]?.messages.at(-1) as { content?: string }).content, 'Continue with the next required tool.');
});

for (const recovery of ['synthesis', 'checkpoint'] as const) test(`fixed CODE ${recovery} resumes with submission and allows correction of a rejected program`, async () => {
  const output = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {} });
  const protocol: AgentTool = { name: 'read_test_protocol', label: 'Read', description: 'Test protocol', parameters: Type.Object({}),
    execute: async () => output('Use TestContext.for_correctness') };
  const submit: AgentTool = { name: 'submit_validation_draft', label: 'Submit', description: 'Collect program',
    parameters: Type.Object({ status: Type.String(), supporting_files: Type.Optional(Type.Array(Type.Object({ content: Type.String() }))) }),
    execute: async () => { throw new Error('stale submission tool'); } };
  const policy = { reads: [protocol.name], submit: submit.name };
  const exploration = new FixedDraftExploration(policy);
  let turns = 0, withdrawnCalls = 0;
  const invoke = (name: string, args: Record<string, unknown>) => completedStream(assistant([
    { type: 'toolCall', id: String(++turns), name, arguments: args }], 'toolUse'));
  const first = await runPiAgentRuntime('fixed plan', { systemPrompt: 'initial investigation', model, tools: [protocol, submit],
    fixedDraftEvidence: exploration, deduplicateReadTools: policy.reads, draftFileContext: { inspections: [], edits: [], submit: submit.name, keepReads: [] },
    streamFn: (_model, context) => {
      const read = context.tools?.find(tool => tool.name === protocol.name);
      if (!read) withdrawnCalls++;
      return invoke(protocol.name, read?.parameters.properties.missing_fact ? { missing_fact: 'Which ABI argument selects the matrix layout?' } : {});
    } });
  assert.match(first.error ?? '', /stalled/);
  assert.equal(withdrawnCalls, 0);
  assert.equal(exploration.currentStage, 'submit');

  let file = '', step = 0;
  const read: AgentTool = { ...protocol, name: 'read_generated_test_file', execute: async () => output(file) };
  const edit: AgentTool = { ...protocol, name: 'edit_generated_test_file', execute: async () => { file = 'print(1)'; return output(file); } };
  const resumeSubmit: AgentTool = { ...submit, execute: async (_id, args) => {
    if (args.supporting_files?.length) file = args.supporting_files[0].content;
    if (file !== 'print(1)') throw new Error('SyntaxError on line 1. Draft files retained.');
    return output('ready');
  } };
  const resumed = await runPiAgentRuntime('fixed plan and inspected evidence', { systemPrompt: 'resumed session', model,
    tools: [read, edit, resumeSubmit], fixedDraftEvidence: recovery === 'synthesis' ? exploration : new FixedDraftExploration(policy, exploration.currentStage),
    stopAfterSuccessfulTools: [submit.name], requireSuccessfulStopTool: true, streamFn: (_model, context) => {
      step++;
      assert.match(context.systemPrompt!, /resumed session/);
      if (step <= 2) {
        assert.deepEqual(context.tools?.map(tool => tool.name), [read.name, edit.name, submit.name]);
        assert.match(context.systemPrompt!, /other tools remain available/);
        return invoke(submit.name, step === 1 ? {} : { status: 'ready', supporting_files: [{ content: 'print(' }] });
      }
      assert.deepEqual(context.tools?.map(tool => tool.name), [read.name, edit.name, submit.name]);
      if (step === 3) {
        assert.match(JSON.stringify(context.messages.at(-1)), /SyntaxError on line 1/);
        return invoke(read.name, {});
      }
      if (step === 4) {
        assert.match(JSON.stringify(context.messages.at(-1)), /print\(/);
        return invoke(edit.name, {});
      }
      return invoke(submit.name, { status: 'ready' });
    } });
  assert.equal(resumed.ok, true, resumed.error ?? undefined);
  assert.equal(step, 5);
  assert.equal(file, 'print(1)');
});

test('Pi stream adapter preserves the model token budget and omits a zero timeout', () => {
  let observedOptions: Record<string, unknown> | undefined;
  const models = {
    streamSimple: (_model: Model<Api>, _context: Context, options?: Record<string, unknown>) => {
      observedOptions = options;
      return completedStream(assistant());
    },
  } as unknown as Models;
  const streamFn = createPiRuntimeStream(models, { timeoutMs: 0 });

  streamFn(model, { systemPrompt: 'test', messages: [] });

  assert.equal(observedOptions?.maxTokens, 16_384);
  assert.equal('timeoutMs' in (observedOptions ?? {}), false);
});
