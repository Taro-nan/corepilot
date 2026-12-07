import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { observeGenerationModel } from '../src/model/generation-observer.js';
import { createModelUsageRecorder } from '../src/model/model-usage-store.js';
import type { ValidationGenerationRecord } from '../src/contracts/validation-assets.js';
import { reportedModelTokens } from '../src/contracts/model-usage.js';

test('model receipts retain each request and do not treat missing usage as zero', async () => {
  const observations: Array<Partial<ValidationGenerationRecord['model']>> = [];
  let calls = 0;
  const fetcher: typeof fetch = async () => {
    calls++;
    const events = calls === 1
      ? 'data: {"model":"example","usage":{"prompt_tokens":10,"completion_tokens":4,"total_tokens":14,"prompt_cache_hit_tokens":6}}\n\n'
      : 'data: {"model":"example"}\n\n';
    return new Response(events, { headers: { 'content-type': 'text/event-stream', 'x-request-id': String(calls) } });
  };
  const observed = observeGenerationModel(fetcher, patch => observations.push(patch));
  const init = { method: 'POST', body: JSON.stringify({ model: 'example' }) };
  await (await observed('https://example.invalid', init)).text();
  await (await observed('https://example.invalid', init)).text();
  const last = observations.at(-1)!;
  assert.equal(last.request_count, 2);
  assert.equal(last.requests?.[0].usage?.cache_hit_tokens, 6);
  assert.equal(last.requests?.[0].usage?.total_tokens, 14);
  assert.equal(last.requests?.[1].usage, undefined);
  assert.equal(last.usage?.total_tokens, null);
  assert.deepEqual(reportedModelTokens(last as ValidationGenerationRecord['model']), { tokens: 14, complete: false });
  assert.equal(reportedModelTokens({ request_count: 1, requests: [{ index: 1, started_at: '' }] }), null);
  assert.deepEqual(reportedModelTokens({ request_count: 1, usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 } }), { tokens: 14, complete: true });
});

test('model receipts record supported reasoning controls from the actual request without storing its content', async () => {
  let latest: Partial<ValidationGenerationRecord['model']> = {};
  const observed = observeGenerationModel(async () => new Response('ok'), patch => { latest = patch; });
  for (const settings of [
    { thinking: { type: 'enabled' }, reasoning_effort: 'low' },
    { thinking: { type: 'disabled' } },
    { thinking: { type: 'private-content' }, reasoning_effort: 'private-content' },
  ]) {
    await observed('https://example.invalid', { method: 'POST', body: JSON.stringify({ model: 'example', messages: ['private-content'], ...settings }) });
  }
  assert.equal(latest.requests?.[0].thinking_mode, 'enabled');
  assert.equal(latest.requests?.[0].reasoning_effort, 'low');
  assert.equal(latest.requests?.[1].thinking_mode, 'disabled');
  assert.equal(latest.requests?.[1].reasoning_effort, undefined);
  assert.equal(latest.requests?.[2].thinking_mode, undefined);
  assert.equal(latest.requests?.[2].reasoning_effort, undefined);
  assert.doesNotMatch(JSON.stringify(latest), /private-content/);
});

test('model receipts observe explicit OpenAI-compatible and DeepSeek cache fields without inferring misses', async () => {
  const usageValues = [
    { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 80, cache_write_tokens: 10 } },
    { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_cache_hit_tokens: 70, prompt_cache_miss_tokens: 30 },
    { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cached_tokens: 60 },
    { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: -1 } },
    { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 80 }, prompt_cache_hit_tokens: 70 },
    { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 101 } },
    { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_cache_hit_tokens: 80, prompt_cache_miss_tokens: 30 },
    { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 0 }, prompt_cache_hit_tokens: 0 },
  ];
  let latest: Partial<ValidationGenerationRecord['model']> = {};
  let index = 0;
  const observed = observeGenerationModel(async () => new Response(`data: ${JSON.stringify({ usage: usageValues[index++] })}\n\n`,
    { headers: { 'content-type': 'text/event-stream' } }), patch => { latest = patch; });
  for (const _ of usageValues) await (await observed('https://example.invalid')).text();
  const usages = latest.requests!.map(request => request.usage!);
  assert.equal(usages[0].cache_hit_tokens, 80);
  assert.equal(usages[0].cache_miss_tokens, undefined);
  assert.equal(usages[1].cache_hit_tokens, 70);
  assert.equal(usages[1].cache_miss_tokens, 30);
  assert.equal(usages[2].cache_hit_tokens, 60);
  assert.equal(usages[2].cache_miss_tokens, undefined);
  assert.equal(usages[3].cache_hit_tokens, undefined);
  assert.equal(usages[3].cache_miss_tokens, undefined);
  for (const invalid of usages.slice(4, 7)) {
    assert.equal(invalid.cache_hit_tokens, null);
    assert.equal(invalid.cache_miss_tokens, undefined);
  }
  assert.equal(usages[7].cache_hit_tokens, null);
  assert.equal(usages[7].cache_miss_tokens, null);
  assert.equal(usages[8].cache_hit_tokens, 0);
  assert.equal(usages[8].cache_miss_tokens, undefined);
});

test('model usage records preserve stage and each request without prompt contents', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-usage-'));
  try {
    const record = createModelUsageRecorder(root, { stage: 'BUILD_PLANNING', model: 'example', project_id: 'project', operation_id: 'operation' });
    record({ request_count: 1, requests: [{ index: 1, started_at: '2026-01-01T00:00:00Z' }] });
    record({ request_count: 1, requests: [{ index: 1, started_at: '2026-01-01T00:00:00Z', usage: {
      input_tokens: 10, output_tokens: 5, total_tokens: 15,
    } }] });
    const files = fs.readdirSync(path.join(root, 'model-usage'));
    assert.equal(files.length, 1);
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'model-usage', files[0]), 'utf8'));
    assert.equal(saved.stage, 'BUILD_PLANNING');
    assert.equal(saved.operation_id, 'operation');
    assert.equal(saved.observation.requests[0].usage.total_tokens, 15);
    assert.equal(saved.prompt, undefined);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
