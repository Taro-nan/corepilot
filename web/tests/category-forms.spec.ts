import { test, expect } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';
import path from 'node:path';

let server: ViteDevServer;
let url: string;
test.beforeAll(async () => {
  server = await createServer({ configFile: false, root: path.resolve('web'), server: { host: '127.0.0.1', port: 0 } });
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === 'string') throw new Error('Vite server did not bind a port');
  url = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => { await server?.close(); });

test('forms require a category, offer existing values, submit custom values and preserve legacy errors', async ({ page }) => {
  await page.route('**/category-harness', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script type="module" src="/tests/category-forms-harness.tsx"></script>' }));
  await page.goto(url + '/category-harness');
  const project = page.getByRole('dialog', { name: '添加源码项目' });
  const projectCategory = project.getByLabel('类别');
  await expect(projectCategory).toHaveValue('当前类别');
  await expect(project.locator('datalist option')).toHaveCount(2);
  await expect(project.locator('datalist option').nth(0)).toHaveAttribute('value', '传入类别');
  await expect(project.locator('datalist option').nth(1)).toHaveAttribute('value', '已有项目类别');
  await project.getByLabel('项目名称').fill('项目');
  await project.getByLabel('服务器上的源码目录').fill('/source');
  await projectCategory.fill('   ');
  await project.getByRole('button', { name: '添加项目' }).click();
  expect(await page.evaluate(() => (window as any).categoryRequests.length)).toBe(0);
  await projectCategory.fill(' 自定义类别 ');
  await project.getByRole('button', { name: '添加项目' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).categoryRequests[0]?.category)).toBe('自定义类别');

  await page.evaluate(() => (window as any).showAsset());
  const upload = page.getByRole('dialog', { name: '上传测试库包' });
  await expect(upload.getByLabel('类别')).toHaveValue('当前类别');
  await expect(upload.locator('datalist option')).toHaveAttribute('value', '传入类别');
  await upload.getByLabel('库包名称').fill('库');
  await upload.getByLabel('类别').fill('传入类别');
  await upload.getByLabel('选择库包文件', { exact: true }).setInputFiles({ name: 'lib.so', mimeType: 'application/octet-stream', buffer: Buffer.from('library') });
  await upload.getByRole('button', { name: '上传并固定版本' }).click();
  await expect(upload.getByRole('alert')).toContainText('旧后台拒绝了类别');
  await expect(upload.getByLabel('类别')).toHaveValue('传入类别');
  await expect.poll(() => page.evaluate(() => (window as any).categoryRequests[1]?.category)).toBe('传入类别');
});
