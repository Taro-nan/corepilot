import test from 'node:test';
import assert from 'node:assert/strict';
import { withModelInactivityTimeout } from '../src/model/model-transport.js';

test('abort a model request that stalls before response headers', async () => {
  const fetcher: typeof fetch = async (_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
  });
  await assert.rejects(withModelInactivityTimeout(fetcher, 40)('http://example.test'), /inactive for 40ms/);
});

test('abort a model stream that becomes silent after sending a chunk', async () => {
  let cancelled = false;
  const fetcher: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array([1])); },
    cancel() { cancelled = true; },
  }), { headers: { 'content-type': 'text/event-stream' } });
  const response = await withModelInactivityTimeout(fetcher, 40)('http://example.test');
  const reader = response.body!.getReader();
  assert.equal((await reader.read()).value![0], 1);
  await assert.rejects(reader.read(), /inactive for 40ms/);
  assert.equal(cancelled, true);
});

test('a progressing model stream completes and preserves its response', async () => {
  const fetcher: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array([1])); setTimeout(() => { controller.enqueue(new Uint8Array([2])); controller.close(); }, 15); },
  }), { headers: { 'content-type': 'text/event-stream', 'x-request-id': 'id' } });
  const response = await withModelInactivityTimeout(fetcher, 200)('http://example.test');
  assert.equal(response.headers.get('x-request-id'), 'id');
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2]);
});
