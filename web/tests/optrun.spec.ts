import { expect, test } from '@playwright/test';
import { OPT_REMAIN } from '../../src/config/optrun-config.js';
import type { RemoteOptState } from '../../src/optrun/contract.js';
import { OptRunError } from '../../src/optrun/errors.js';
import type { OptLaunch } from '../../src/optrun/executor.js';
import { startWebFixture } from '../../tests/web-fixture.js';
import { loginAsRoot } from './auth-fixture.js';

test('logged-in batch console uploads, starts, reconnects and resumes the same run from the remote remaining list', async ({ page }) => {
  const files = new Map<string, Buffer>();
  const plans: OptLaunch[] = [];
  const states = new Map<string, RemoteOptState>();
  const banner = '\x1b[48;5;160m\x1b[38;5;231m 飞腾天码 \x1b[0m │ 批量优化模式\r\n';
  const firstFrame = banner + '[2/3] ippiSecond  \x1b[38;5;196m正在分析\x1b[0m';
  const nextFrame = '\r\x1b[K[2/3] ippiSecond  \x1b[38;5;203m编译中 ⣾ 4s\x1b[0m';
  const firstOffset = Buffer.byteLength(firstFrame);
  let redraw = false;
  const fixture = await startWebFixture({ webRoot: 'web/dist', optExecutor: {
    online: async () => true,
    probe: async () => ({ online: true, nodes: [{ id: 2, freeMem: 1024, busy: false }], recommended: 2 }),
    branches: async () => ({ branches: ['main'], current: 'main' }),
    upload: async (_, path, bytes) => { files.set(path, bytes); },
    read: async (_, path) => {
      if (!files.has(path)) throw new OptRunError('SETUP_REQUIRED', '清单不存在');
      return files.get(path)!;
    },
    launch: async (_, plan) => {
      plans.push(plan);
      states.set(plan.attempt, plans.length === 1 ? { status: 'RUNNING', pid: 31, exit: null, done: 1 }
        : { status: 'SUCCEEDED', pid: 32, exit: 0, done: 2 });
      return { node: 2 };
    },
    inspect: async (_, attempt, offset) => {
      const state = states.get(attempt) ?? null;
      if (offset === 0) return { state, output: firstFrame, offset: firstOffset, more: true };
      if (offset === firstOffset && redraw) return { state, output: nextFrame, offset: offset + Buffer.byteLength(nextFrame), more: false };
      return { state, output: '', offset, more: false };
    },
    interrupt: async (_, id) => {
      files.set(OPT_REMAIN, Buffer.from('函数列表:\n  -ippiSecond: 优化\n  -ippiThird: 优化\n'));
      states.set(id, { status: 'INTERRUPTED', pid: 31, exit: 130, done: 1 });
    },
  } });
  try {
    fixture.projects.add({ name: 'IPPI facility', config_path: fixture.configPath, repository_root: fixture.repo });
    const machine = fixture.projects.machines.save({ name: 'S5000C test', runner: { mode: 'rpc', endpoint: 'http://127.0.0.1:9', token: 'fixture' },
      target: { ssh_alias: 'fixture', workspace_root: '/tmp/fixture' } });
    fixture.store.projectSources.insert({ source_id: 'fixture-source', name: 'IPPI-FT',
      repository_root: '/home/chenmn/phyopt-work/baselib/ippi-ft', created_at: new Date().toISOString(), machine_id: machine.machine_id, removed_at: null });
    expect((await page.request.get(fixture.url + '/v1/opt-runs')).status()).toBe(401);
    const oldReads: string[] = [];
    page.on('request', request => { if (/\/v1\/workflows(?:[/?]|$)/.test(request.url())) oldReads.push(request.url()); });
    await page.goto(fixture.url + '/#/opt-runs');
    await loginAsRoot(page);
    await page.getByRole('link', { name: '创建优化任务' }).click();
    await expect(page.getByRole('heading', { name: '函数批量优化' })).toBeVisible();
    await expect(page.locator('.optrun-config')).toContainText('IPPI-FT');
    await expect(page.getByRole('button', { name: '启动优化' })).toBeDisabled();
    await page.locator('input[type=file]').setInputFiles({ name: 'prompt.txt', mimeType: 'text/plain',
      buffer: Buffer.from('项目位置: /home/chenmn/phyopt-work/ippi-ft-261124/ippi-ft\n函数列表:\n  -ippiFirst: 优化\n  -ippiSecond: 优化\n  -ippiThird: 优化\n') });
    await expect(page.getByText('3 个函数', { exact: true })).toBeVisible();
    await expect(page.getByText('ippiThird', { exact: true })).toBeHidden();
    await page.locator('summary').filter({ hasText: '函数清单' }).click();
    await expect(page.getByText('ippiThird', { exact: true })).toBeVisible();
    await page.getByRole('combobox', { name: 'NUMA 分配方式' }).selectOption('MANUAL');
    await page.getByRole('combobox', { name: 'NUMA 节点', exact: true }).selectOption('2');
    const today = new Date();
    const dateLabel = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
    const promptPath = '/home/chenmn/phyopt-work/prompt/ippi-ft/' + dateLabel + '/prompt.txt';
    await expect(page.getByText('uv run phy-agent-optimize --numa 2 < ' + promptPath)).toBeVisible();
    expect(plans.length).toBe(0);
    await page.getByRole('button', { name: '模型设置' }).click();
    await page.getByLabel('模型名称').selectOption('deepseek-v4-pro');
    await expect(page.getByLabel('API Key 引用')).toHaveValue('env:CODE_OPT_MAIN_API_KEY');
    await page.route(/\/v1\/opt-runs\/[^/]+\/stream/, route => route.abort(), { times: 1 });
    await page.getByRole('button', { name: '启动优化' }).click();
    await expect(page.getByText('日志连接中断，正在重连')).toBeVisible();
    const terminal = page.getByRole('log');
    await expect(terminal.getByText('飞腾天码', { exact: true })).toHaveCSS('background-color', 'rgb(215, 0, 0)');
    await expect(terminal.getByText('正在分析', { exact: true })).toHaveCSS('color', 'rgb(255, 0, 0)');
    redraw = true;
    await expect(terminal).toContainText('[2/3] ippiSecond');
    await expect(terminal).toContainText('编译中 ⣾ 4s');
    await expect(terminal).not.toContainText('正在分析');
    expect((await terminal.textContent())?.match(/\[2\/3\]/g)).toHaveLength(1);
    const runURL = page.url();
    expect(plans[0].model.name).toBe('openai/deepseek-flash');
    await page.getByRole('button', { name: '中断运行' }).click();
    await expect(page.getByRole('button', { name: '继续（剩余清单）' })).toBeEnabled();
    await page.reload();
    await expect(page.getByRole('button', { name: '继续（剩余清单）' })).toBeEnabled();
    await expect(page.getByText('2 个函数', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '继续（剩余清单）' }).click();
    await expect(page.getByText('已完成', { exact: true })).toBeVisible();
    expect(page.url()).toBe(runURL);
    expect(plans[1].path).toBe(OPT_REMAIN);
    expect(fixture.store.optRuns.list()).toHaveLength(1);
    expect(oldReads).toEqual([]);
    await page.setViewportSize({ width: 390, height: 830 });
    await expect(page.locator('.optrun-terminal')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  } finally {
    await page.goto('about:blank');
    await fixture.close();
  }
});
