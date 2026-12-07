import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiClient, ApiClientError } from '../src/client/api-client.js';

test('category is sent for project and asset creation, and legacy errors remain visible', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ path: string; body: unknown }> = [];
  globalThis.fetch = (async (input, init) => {
    requests.push({ path: new URL(String(input)).pathname, body: JSON.parse(String(init?.body)) });
    if (requests.length === 3) return new Response(JSON.stringify({ error: '旧后台拒绝了类别' }), { status: 400 });
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  try {
    const api = new ApiClient('http://127.0.0.1:4317');
    await api.addProject({ name: 'Project', repository_root: '/source', category: '图像处理' });
    await api.testing.createAsset({ name: 'Library', category: '自定义类别' });
    await assert.rejects(api.testing.createAsset({ name: 'Library', category: '图像处理' }), (error: unknown) =>
      error instanceof ApiClientError && error.status === 400 && error.message === '旧后台拒绝了类别');
    assert.deepEqual(requests.slice(0, 2), [
      { path: '/v1/projects', body: { name: 'Project', repository_root: '/source', category: '图像处理' } },
      { path: '/v1/testing-assets', body: { name: 'Library', category: '自定义类别' } },
    ]);
  } finally { globalThis.fetch = originalFetch; }
});
