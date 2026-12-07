import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiClient } from '../src/client/api-client.js';

test('model analysis is not cut off by the ordinary control request timeout', async () => {
  const originalFetch = globalThis.fetch;
  const signals: Array<AbortSignal | null | undefined> = [];
  globalThis.fetch = (async (_input, init) => {
    signals.push(init?.signal);
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    const api = new ApiClient('http://127.0.0.1:4317');
    await api.testing.analyze('testing:1', 'project');
    await api.testing.list();
    assert.equal(signals[0], undefined);
    assert.ok(signals[1] instanceof AbortSignal);
  } finally { globalThis.fetch = originalFetch; }
});
