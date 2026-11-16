import { test, expect } from '@playwright/test';
import { startWebFixture } from '../../tests/web-fixture.js';

test('machine capabilities show observed values and preserve unknown for an older Runner', async ({ page }) => {
  const fixture = await startWebFixture();
  try {
    const hardware = { architecture: 'arm64', cpu_count: 32, numa_summary: { node_count: 2 }, platform: 'linux', os: 'fixture' };
    const machine = (id: string, name: string, extra: object) => ({ machine_id: id, name, status: 'ONLINE', enabled: true,
      setup_complete: true, hardware: { ...hardware, ...extra }, health: { resource_enforcement: 'REQUIRED', ...(id === 'new' ? { machine_coordination: { mode: 'cooperative-whole-machine-v1', coordinator_id: 'fixture-coordinator' } } : {}) }, last_checked_at: null, error: null });
    await page.route('**/v1/machines', route => route.fulfill({ json: { machines: [
      machine('new', '新 Runner', { runtime_cpu_features: { asimd: 'YES', sve: 'NO', sve2: 'UNKNOWN', scope: 'process', source: 'linux-auxv', schema_version: 1 } }),
      machine('old', '旧 Runner', {}),
    ] } }));
    await page.goto(fixture.url);
    await page.getByLabel('管理员访问凭据').fill(fixture.token);
    await page.getByRole('button', { name: '进入工作台' }).click();
    await page.getByRole('navigation').getByRole('button', { name: '执行机器', exact: true }).click();
    const current = page.locator('.machine-card').filter({ hasText: '新 Runner' });
    await expect(current).toContainText('协作式整机通道');
    await expect(current).toContainText('fixture-coordinator');
    await expect(current).toContainText('不能证明外部程序或共享资源已隔离');
    await current.locator('summary').filter({ hasText: '指令集能力' }).click();
    await expect(current.locator('dl').last()).toContainText('ASIMD / NEON可用');
    await expect(current.locator('dl').last()).toContainText('SVE不可用');
    await expect(current.locator('dl').last()).toContainText('SVE2未知');
    await expect(current).toContainText('不代表逐核心检测');
    const old = page.locator('.machine-card').filter({ hasText: '旧 Runner' });
    await expect(old).toContainText('未提供协调信息');
    await old.locator('summary').filter({ hasText: '指令集能力' }).click();
    await expect(old.locator('dl').last()).toContainText('ASIMD / NEON未知');
    await expect(old.locator('dl').last()).toContainText('SVE2未知');
  } finally { await fixture.close(); }
});
