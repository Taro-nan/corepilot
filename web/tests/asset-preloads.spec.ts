import { test, expect } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';
import path from 'node:path';

let server: ViteDevServer;
let url: string;
test.beforeAll(async () => {
  server = await createServer({ configFile: false, root: path.resolve('web'), server: { host: '127.0.0.1', port: 0 } });
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === 'string') throw new Error('Vite server did not bind');
  url = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => { await server?.close(); });

test('upload lets users add, reorder, remove and submit preloads', async ({ page }) => {
  await page.route('**/preload-harness', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script type="module" src="/tests/preload-harness.tsx"></script>' }));
  await page.goto(url + '/preload-harness');
  const dialog = page.getByRole('dialog', { name: '上传测试库包' });
  await dialog.getByLabel('库包名称').fill('example');
  await dialog.getByLabel('选择库包文件', { exact: true }).setInputFiles(['main.so', 'a.so', 'b.so'].map(name => ({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(name) })));
  await expect(dialog.getByText('按提供的顺序添加依赖', { exact: false })).toBeVisible();
  const choices = dialog.getByLabel('选择预加载库');
  await expect(choices.locator('option[value="main.so"]')).toHaveCount(0);
  await choices.selectOption('a.so');
  await dialog.getByRole('button', { name: '添加预加载库' }).click();
  await expect(choices.locator('option[value="a.so"]')).toHaveCount(0);
  await choices.selectOption('b.so');
  await dialog.getByRole('button', { name: '添加预加载库' }).click();
  await dialog.getByRole('button', { name: '上移 b.so' }).click();
  await expect(dialog.getByRole('list', { name: '预加载顺序' }).locator('li').first()).toContainText('b.so');
  await dialog.getByRole('button', { name: '移除 a.so' }).click();
  await choices.selectOption('a.so');
  await dialog.getByRole('button', { name: '添加预加载库' }).click();
  await dialog.getByLabel('动态库入口').selectOption('b.so');
  await expect(dialog.getByRole('button', { name: '移除 b.so' })).toHaveCount(0);
  await dialog.getByLabel('动态库入口').selectOption('main.so');
  await choices.selectOption('b.so');
  await dialog.getByRole('button', { name: '添加预加载库' }).click();
  await dialog.getByRole('button', { name: '上移 b.so' }).click();
  await dialog.getByRole('button', { name: '上传并固定版本' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).preloadCalls.find((item: string[]) => item[0] === 'finalize')))
    .toEqual(['finalize', 'fixture', 'main.so', ['b.so', 'a.so']]);
});
