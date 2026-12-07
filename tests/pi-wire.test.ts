import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { discoverOpenAIModels } from '../src/model/model-discovery.js';
import { verifyToolCalling } from '../src/model/tool-verification.js';
import { createPiModels, createPiToolSubmissionStream, COREPILOT_PI_PROVIDER_ID } from '../src/model/pi-provider.js';
import { runPiAgentRuntime } from '../src/agent/pi-agent-runtime.js';
import { Type } from 'typebox';
import { modelReasoningEffort } from '../src/model/model-reasoning.js';
import { parseOptimizationConfig } from '../src/config/optimization-config.js';

test('DeepSeek profiles validate settings, respect explicit off and isolate legacy settings from other endpoints', () => {
  const model = { endpoint: 'https://api.deepseek.com/v1', model_id: 'deepseek-v4-pro', timeout_ms: 1000 };
  const parse = (fields: object) => parseOptimizationConfig({
    model: { ...model, ...fields },
    target: { ssh_alias: 'target', workspace_root: '/tmp/corepilot' },
    build: { executable: 'make', args: [] }, validation: { testpack: './tests.yaml' }, output_dir: './runs',
  }).model;
  assert.equal(modelReasoningEffort(parse({})), undefined);
  for (const [legacy, expected] of Object.entries({ minimal: 'low', low: 'low', medium: 'high', high: 'high' })) {
    assert.equal(modelReasoningEffort(parse({ reasoning_effort: legacy })), expected);
  }
  const profiles = { [model.model_id]: { enabled: false, effort: 'max' } };
  assert.equal(modelReasoningEffort(parse({ reasoning_effort: 'medium', deepseek_thinking: profiles })), undefined);
  assert.equal(modelReasoningEffort(parse({ endpoint: 'https://gateway.example/v1', reasoning_effort: 'medium', deepseek_thinking: profiles })), 'medium');
  for (const invalid of [{ enabled: 'false', effort: 'low' }, { enabled: true, effort: 'medium' }]) {
    assert.throws(() => parse({ deepseek_thinking: { [model.model_id]: invalid } }), /model\.deepseek_thinking/);
  }
});

test('uses the Pi OpenAI-compatible wire protocol with an API key', async () => {
  let authorization: string | null = null;
  const requestBodies: string[] = [];
  const server = http.createServer((request, response) => {
    if (request.url === '/v1/models') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data: [{ id: 'wire-model' }] }));
      return;
    }
    if (request.url === '/v1/chat/completions') {
      authorization = request.headers.authorization ?? null;
      const chunks: Buffer[] = [];
      request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      request.on('end', () => {
        requestBodies.push(Buffer.concat(chunks).toString('utf8'));
        response.setHeader('content-type', 'text/event-stream');
        response.write(`data: ${JSON.stringify({ id: 'completion-1', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'corepilot_probe', arguments: '{}' } }] }, finish_reason: null }] })}\n\n`);
        response.write(`data: ${JSON.stringify({ id: 'completion-1', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
        response.end('data: [DONE]\n\n');
      });
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const endpoint = `http://127.0.0.1:${address.port}/v1`;
    assert.deepEqual(await discoverOpenAIModels(endpoint, 'wire-secret'), [{ id: 'wire-model', label: 'wire-model' }]);
    const keyedResult = await verifyToolCalling({ endpoint, modelId: 'wire-model', apiKey: 'wire-secret', maxOutputTokens: 4096 }, { timeoutMs: 3000 });
    assert.equal(keyedResult.ok, true, keyedResult.error ?? 'keyed wire verification failed');
    assert.equal(authorization, 'Bearer wire-secret');
    const deepseekStyleRequest = JSON.parse(requestBodies[0] ?? '{}') as { max_tokens?: number; max_completion_tokens?: number };
    assert.equal(deepseekStyleRequest.max_tokens, 4096);
    assert.equal(deepseekStyleRequest.max_completion_tokens, undefined);

    const reasoningResult = await verifyToolCalling({ endpoint, modelId: 'wire-model', apiKey: 'wire-secret', reasoningEffort: 'high', maxOutputTokens: 321 }, { timeoutMs: 3000 });
    assert.equal(reasoningResult.ok, true, reasoningResult.error ?? 'reasoning wire verification failed');
    const openAiReasoningRequest = JSON.parse(requestBodies[1] ?? '{}') as { reasoning_effort?: string; max_completion_tokens?: number; messages: Array<{ role: string }> };
    assert.equal(openAiReasoningRequest.reasoning_effort, 'high');
    assert.equal(openAiReasoningRequest.max_completion_tokens, 321);
    assert.equal(openAiReasoningRequest.messages[0].role, 'system', 'custom endpoint reasoning does not grant developer-role support');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('DeepSeek uses Pi native thinking controls and preserves max_tokens for tool-only code submission', async () => {
  const requests: Array<Record<string, unknown>> = [];
  const fetcher: typeof fetch = async (_input, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return new Response([
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'draft', type: 'function', function: { name: 'submit', arguments: '{"code":"ready"}' } }] }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`, 'data: [DONE]\n\n',
    ].join(''), { headers: { 'content-type': 'text/event-stream' } });
  };
  const submit = { name: 'submit', label: 'submit', description: 'submit', parameters: Type.Object({ code: Type.String() }),
    execute: async () => ({ content: [{ type: 'text' as const, text: 'ok' }], details: {} }) };
  const repair = { ...submit, name: 'edit_draft' };
  for (const [thinking, tools] of [['off', [submit]], ['high', [submit]], ['off', [repair, submit]]] as const) {
    const models = createPiModels({ endpoint: 'https://api.deepseek.com/v1', modelId: 'test-model', apiKey: 'fixture', maxOutputTokens: 4096,
      ...(thinking === 'high' ? { reasoningEffort: 'high' } : {}) });
    const model = models.getModel(COREPILOT_PI_PROVIDER_ID, 'test-model')!;
    const result = await runPiAgentRuntime('Submit code.', { model, systemPrompt: 'Submit using the tool.', tools,
      thinkingLevel: thinking, streamFn: createPiToolSubmissionStream(models, fetcher, submit.name), stopAfterSuccessfulTools: ['submit'], requireSuccessfulStopTool: true });
    assert.equal(result.ok, true);
  }
  assert.deepEqual(requests[0].thinking, { type: 'disabled' });
  assert.deepEqual(requests[0].tool_choice, { type: 'function', function: { name: submit.name } });
  assert.equal(requests[0].max_tokens, 4096);
  assert.equal(requests[0].max_completion_tokens, undefined);
  assert.deepEqual(requests[1].thinking, { type: 'enabled' });
  assert.ok(requests[1].tool_choice === undefined || requests[1].tool_choice === 'auto');
  assert.equal(requests[1].reasoning_effort, 'high');
  assert.equal(requests[1].max_tokens, 4096);
  assert.equal(requests[2].tool_choice, 'required');
  const profile = { endpoint: 'https://api.deepseek.com/v1', model_id: 'deepseek-flash' };
  for (const effort of ['low', 'high', 'max'] as const) {
    for (const enabled of [true, false]) {
      const reasoningEffort = modelReasoningEffort({ ...profile, deepseek_thinking: { 'deepseek-flash': { enabled, effort } } });
      const models = createPiModels({ endpoint: profile.endpoint, modelId: profile.model_id, apiKey: 'fixture', reasoningEffort });
      const model = models.getModel(COREPILOT_PI_PROVIDER_ID, profile.model_id)!;
      const reply = await runPiAgentRuntime('Submit code.', { model, systemPrompt: 'Submit using the tool.', tools: [submit],
        thinkingLevel: reasoningEffort, streamFn: createPiToolSubmissionStream(models, fetcher, submit.name),
        stopAfterSuccessfulTools: ['submit'], requireSuccessfulStopTool: true });
      assert.equal(reply.ok, true);
      const request = requests.at(-1)!;
      assert.deepEqual(request.thinking, { type: enabled ? 'enabled' : 'disabled' });
      assert.equal(request.reasoning_effort, enabled ? effort : undefined);
      if (enabled) assert.ok(request.tool_choice === undefined || request.tool_choice === 'auto');
    }
  }
});
