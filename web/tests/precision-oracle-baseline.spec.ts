import { expect, test } from '@playwright/test';
import type { CreatePrecisionWorkInput, PrecisionMapping, PrecisionOracleBaseline, PrecisionWork } from '../../src/contracts/precision-agent.js';
import { startWebFixture } from '../../tests/web-fixture.js';

for (const count of [1, 2]) test(`generate one baseline-only plan for ${count} selected mapping(s)`, async ({ page }, testInfo) => {
  const fixture = await startWebFixture({ webRoot: process.env.COREPILOT_PRECISION_WEBROOT });
  try {
    const project = fixture.projects.add({ name: 'IPPI-FT', repository_root: fixture.repo, config_path: fixture.configPath });
    const addAsset = async (name: string) => {
      const record = fixture.testing.assets.create({ name });
      await fixture.testing.assets.upload(record.asset_id, 'lib.so', (async function* () { yield Buffer.from('offline'); })());
      return fixture.testing.assets.finalize(record.asset_id, { entry_path: 'lib.so' });
    };
    const baseline = await addAsset('HMPPI 2.5.2');
    const candidate = count === 1 ? await addAsset('待测库包 1.0') : null;
    const inventory = 'fixed-inventory';
    const mappings: PrecisionMapping[] = [
      ['加常量边框', 'ippiCopyConstBorder_8u_C1R'],
      ['HMPPI_RGBToYUV_8u_C3R', 'ippiRGBToYUV_8u_C3R'],
    ].map(([label, name], index) => ({
      label, logical_api: name, mapping_id: 'mapping-' + index, inventory_id: inventory, normalized_key: name, state: 'CANDIDATE', confidence: 'MEDIUM',
      members: [{ entry_id: name, library_name: candidate?.name ?? project.name, function_name: name, asset_id: candidate?.asset_id },
        { entry_id: 'header-' + name, library_name: candidate?.name ?? project.name, function_name: name, asset_id: candidate?.asset_id },
        { entry_id: 'base-' + name, library_name: baseline.name, function_name: index ? name.replace('ippi', 'HMPPI_') : name, asset_id: baseline.asset_id },
        { entry_id: 'base-header-' + name, library_name: baseline.name, function_name: index ? name.replace('ippi', 'HMPPI_') : name, asset_id: baseline.asset_id },
        { entry_id: 'unselected-asset', library_name: '未选择库包', function_name: 'unselected_asset_function', asset_id: 'unselected-asset' },
        ...(candidate ? [{ entry_id: 'unselected-source', library_name: '项目源码', function_name: 'unselected_source_function' }] : [])],
      semantic: { input_types: [], output_types: [], boundary_rules: [], computation_mode: [], status: 'NEEDS_REVIEW' }, evidence: [], blockers: [],
    }));
    const selected = mappings.slice(0, count);
    const rules: PrecisionOracleBaseline[] = selected.map((mapping, i) => ({ mapping_id: mapping.mapping_id,
      ...(i ? {} : {
        summary: { operation: '加常量边框', reference: '按坐标复制并填充边框。', pass: '有效区域逐像素一致。' },
        reference_profile: { id: 'border-reference', revision: '1', scope: '参考规则适用于固定的边框接口。',
          matches: [{ source_symbol: mapping.logical_api, comparison_symbol: mapping.logical_api, comparison_asset_id: baseline.asset_id }] },
        criterion_provenance: { source: 'LOCAL' as const, review: 'REVIEWED_PROFILE' as const, scope: '仅适用于固定对象的 8u 单通道有效 ROI。' },
      }),
      reference_rule: i ? '不得以比较库充当参考；按公式计算各通道。' : '完整参考规则：复制原图并填充边框，不得改变输入图像。',
      outputs: [i ? '目标图的 Y、U、V 三个通道' : '目标图像有效区域'], pass_criteria: i ? ['逐通道与参考值比较。', '不得忽略溢出。'] : ['有效区域逐像素与独立参考值一致。'],
      evidence: [{ source: '厂商文档', path: 'include/' + mapping.logical_api + '.h', line: 23, detail: '接口文档中的计算规则' }],
      unresolved: i ? ['取整规则缺少文档依据。'] : [],
    }));
    const assets = candidate ? [candidate, baseline] : [baseline];
    const identity = fixture.controlIdentity.current();
    const work: PrecisionWork = {
      schema_version: 1, workflow: 'ORACLE_BASELINE', work_id: 'b'.repeat(64), request_id: 'fixture', input_digest: 'inputs', control_identity: identity,
      project_id: project.project_id, project_name: project.name, machine_id: 'fixture-machine', branch: 'main', source_commit: candidate ? null : fixture.git('rev-parse', 'HEAD'),
      configuration_digest: 'config', inventory_id: inventory, inventory_digest: 'a'.repeat(64), candidate_asset_id: candidate?.asset_id,
      asset_names: Object.fromEntries(assets.map(asset => [asset.asset_id, asset.name])), asset_ids: assets.map(asset => asset.asset_id),
      asset_digests: Object.fromEntries(assets.map(asset => [asset.asset_id, asset.sha256!])), baseline_asset_ids: [baseline.asset_id],
      oracle_mappings: selected, mapping_digests: Object.fromEntries(selected.map(mapping => [mapping.mapping_id, 'c'.repeat(64)])),
      model: 'fixture-model', phase: 'PLAN_IN_FLIGHT', message: '正在制定判定基准。', events: [], created_at: '', updated_at: '',
      items: selected.map(mapping => ({ mapping_id: mapping.mapping_id, function_name: mapping.logical_api, phase: 'PENDING', message: '', analysis: {}, results: {}, task_ids: {}, repair_ids: {} })),
    };
    const base = `/v1/control-identities/${identity.database_id}/${identity.data_root_id}/precision-agent/work`;
    const keys: string[] = [], unexpected: string[] = [];
    await page.route('**/v1/**', async route => {
      const req = route.request(), path = new URL(req.url()).pathname;
      if (req.method() === 'POST' && path.endsWith('/inventory')) return route.fulfill({ json: { inventory: { inventory_id: inventory, entries: [] }, mappings } });
      if (req.method() === 'POST' && path === base) {
        const body: CreatePrecisionWorkInput = req.postDataJSON();
        expect(body).toEqual({ project_id: project.project_id, workflow: 'ORACLE_BASELINE', asset_ids: work.asset_ids, baseline_asset_ids: [baseline.asset_id],
          inventory_id: inventory, mapping_ids: selected.map(m => m.mapping_id), ...(candidate ? { candidate_asset_id: candidate.asset_id } : {}) });
        expect(req.headers()['x-corepilot-control-guard']).toBe('1');
        keys.push(req.headers()['idempotency-key']);
        if (count === 1 && keys.length === 1) return route.abort('failed');
        return route.fulfill({ status: 202, json: { work } });
      }
      if (req.method() === 'GET' && path === base + '/' + work.work_id) return route.fulfill({ json: { work } });
      if (req.method() !== 'GET' && path !== '/v1/session') { unexpected.push(path); return route.abort(); }
      return route.continue();
    });
    await page.goto(fixture.url);
    await page.getByLabel('管理员访问凭据').fill(fixture.token);
    await page.getByRole('button', { name: '进入工作台' }).click();
    await page.getByRole('navigation').getByRole('button', { name: '精度对比', exact: true }).click();
    if (candidate) await page.getByRole('radio', { name: /待测库包 1.0/ }).check();
    await page.getByRole('checkbox', { name: /HMPPI/ }).check();
    await page.getByRole('button', { name: '下一步：选择接口' }).click();
    for (const m of selected) await page.getByRole('checkbox', { name: new RegExp(m.logical_api) }).check();
    await page.getByRole('button', { name: '检查对应函数' }).click();
    // Isolate application scroll resets from Chromium's native anchoring when the status banner disappears.
    const longPage = await page.addStyleTag({ content: 'html { overflow-anchor: none; } body { min-height: 2200px; } .precision-submit { margin-top: 1100px; }' });
    const submit = page.getByRole('button', { name: '制定精度对比方案' });
    await submit.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await submit.click();
    if (count === 1) { await expect(page.getByRole('alert')).toBeVisible(); await submit.click(); }
    await expect(page.getByRole('heading', { name: '精度对比方案', exact: true })).toBeVisible();
    await expect(page.locator('[aria-current=step]')).toHaveText('4精度对比方案');
    await expect(page.getByText('正在制定判定基准。')).toBeVisible();
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await page.evaluate(() => window.scrollTo(0, 300));
    work.phase = 'AWAITING_APPROVAL'; work.oracle_baselines = [...rules].reverse();
    const table = page.getByRole('region', { name: '测试判定基准' });
    await expect(table.getByRole('columnheader')).toHaveText(['接口', '参考结果怎么算', '怎样算通过']);
    await expect(table.getByText(rules[0].summary!.reference)).toBeVisible();
    await expect(table.getByText('方案模型：fixture-model；逐项规则、来源和适用范围见展开内容。')).toBeVisible();
    expect(await page.evaluate(() => window.scrollY)).toBe(300);
    await longPage.evaluate(style => style.parentNode?.removeChild(style));
    await page.reload();
    await expect(page.locator('.precision-baseline-facts dd')).toHaveText([candidate?.name ?? 'IPPI-FT', baseline.name, count + ' 个接口']);
    await expect(page.getByText(work.inventory_digest, { exact: true })).toBeHidden();
    const first = table.getByRole('row').filter({ hasText: mappings[0].logical_api });
    await expect(first.getByRole('rowheader').locator('strong')).toHaveText('加常量边框');
    await expect(first.getByRole('rowheader').getByText(mappings[0].logical_api, { exact: true })).toHaveCount(1);
    await expect(first.getByText(rules[0].summary!.reference, { exact: true })).toBeVisible();
    await expect(first.getByText(rules[0].summary!.pass, { exact: true })).toBeVisible();
    await expect(first.getByText(rules[0].reference_rule, { exact: true })).toBeHidden();
    await expect(first.getByText('本次测试判据的来源', { exact: true })).toBeHidden();
    await expect(first.getByText(rules[0].criterion_provenance!.scope!, { exact: true })).toBeHidden();
    await expect(first.getByText(rules[0].outputs[0], { exact: true })).toBeHidden();
    await expect(first.getByText(rules[0].pass_criteria[0], { exact: true })).toBeHidden();
    await expect(first.locator('details')).toHaveCount(1);
    await expect(table.getByText('查看对应函数')).toHaveCount(0);
    await expect(first.locator('.precision-baseline-gap')).toHaveCount(0);
    await first.getByText('规则依据/说明').click();
    await expect(first.getByText('本次测试判据的来源', { exact: true })).toBeVisible();
    await expect(first.getByText('CorePilot 选定的工程判据。 已审阅的参考规则。', { exact: true })).toBeVisible();
    await expect(first.getByText('参考规则适用范围', { exact: true })).toBeVisible();
    await expect(first.getByText(rules[0].reference_profile!.scope!, { exact: true })).toBeVisible();
    await expect(first.getByText('本次测试判据适用范围', { exact: true })).toBeVisible();
    await expect(first.getByText(rules[0].criterion_provenance!.scope!, { exact: true })).toBeVisible();
    await expect(first.getByText(rules[0].reference_profile!.id, { exact: true })).toBeVisible();
    await expect(first.getByText(baseline.asset_id, { exact: true })).toBeVisible();
    await expect(first.getByText('厂商文档')).toBeVisible();
    await expect(first.getByText(rules[0].reference_rule, { exact: true })).toBeVisible();
    await expect(first.getByText(rules[0].outputs[0], { exact: true })).toBeVisible();
    await expect(first.getByText(rules[0].pass_criteria[0], { exact: true })).toBeVisible();
    await expect(first.getByText(rules[0].evidence[0].path + ':23')).toBeVisible();
    await expect(first.getByText(rules[0].evidence[0].detail)).toBeVisible();
    await first.getByText('规则依据/说明').click();
    if (count === 2) {
      const second = table.getByRole('row').filter({ hasText: mappings[1].logical_api });
      await expect(second.getByRole('rowheader').locator('strong')).toHaveText(mappings[1].logical_api);
      await expect(second.getByText(mappings[1].logical_api, { exact: true })).toHaveCount(1);
      await expect(second.getByText(mappings[1].label, { exact: true })).toHaveCount(0);
      await expect(second.getByText(rules[1].reference_rule, { exact: true }).first()).toBeVisible();
      await expect(second.locator('td').nth(1)).toHaveText(rules[1].pass_criteria.join('；'));
      await expect(second.locator('details')).toHaveCount(1);
      await expect(second.getByText('1 项待核对')).toBeVisible();
      await expect(second.getByText(rules[1].unresolved[0])).toBeHidden();
      await second.locator('summary').filter({ hasText: '规则依据/说明' }).click();
      await expect(second.getByText(rules[1].unresolved[0])).toBeVisible();
      await expect(second.getByText('未单独记录判据来源。', { exact: true })).toBeVisible();
      await expect(second.getByText('未单独记录，请核对原文和待核对项。', { exact: true })).toBeVisible();
      for (const criterion of rules[1].pass_criteria) await expect(second.locator('details').getByText(criterion, { exact: true })).toBeVisible();
      await second.locator('summary').filter({ hasText: '规则依据/说明' }).click();
      await page.screenshot({ path: testInfo.outputPath('desktop.png') });
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(second.locator('td').nth(0).locator(':scope > .precision-baseline-prose')).toHaveText(rules[1].reference_rule);
      await expect(page.locator('[aria-current=step]')).toBeInViewport();
      const bounds = await table.boundingBox();
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(391);
      expect(await table.locator('.table-scroll').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await page.screenshot({ path: testInfo.outputPath('mobile.png'), fullPage: true });
    }
    await page.getByText('查看固定对象和映射身份').click();
    await expect(page.getByText(work.inventory_digest, { exact: true })).toBeVisible();
    const identities = page.locator('.precision-baseline-identities');
    const selectedSymbols = selected.flatMap((mapping, index) => [
      `${candidate?.name ?? project.name}：${mapping.logical_api}`,
      `${baseline.name}：${index ? mapping.logical_api.replace('ippi', 'HMPPI_') : mapping.logical_api}`,
    ]);
    await expect(identities.locator('ul > li')).toHaveText(selectedSymbols);
    await expect(identities.getByText('unselected_source_function')).toHaveCount(0);
    await expect(identities.getByText('unselected_asset_function')).toHaveCount(0);

    if (count === 2) {
      // A legacy record has no saved summary. Do not show an apparently complete
      // excerpt if a later condition or a separate criterion would be lost.
      const longReference = `不得把比较库视作正确性参考。${'这是必须保留的参考条件；'.repeat(12)}参考输出应独立计算。`;
      const longCriteria = ['数值输出一致。', `${'需要满足全部输入约束；'.repeat(12)}不得忽略状态差异。`];
      work.oracle_baselines = [rules[0], { ...rules[1], reference_rule: longReference, pass_criteria: longCriteria }];
      await page.reload();
      const second = table.getByRole('row').filter({ hasText: mappings[1].logical_api });
      await expect(second.getByText('此记录未保存简短参考说明，请展开查看原文。')).toBeVisible();
      await expect(second.getByText('此记录未保存简短通过说明，请展开查看原文。')).toBeVisible();
      expect(await second.locator('td').nth(0).innerText()).not.toContain('比较库视作正确性参考');
      expect(await second.locator('td').nth(1).innerText()).not.toContain(longCriteria[0]);
      await expect(second.getByText(longReference, { exact: true })).toBeHidden();
      await second.getByText('规则依据/说明').click();
      await expect(second.getByText(longReference, { exact: true })).toBeVisible();
      for (const criterion of longCriteria) await expect(second.getByText(criterion, { exact: true })).toBeVisible();
      await expect(second.getByText(rules[1].outputs[0], { exact: true })).toBeVisible();
      await expect(second.getByText(rules[1].unresolved[0], { exact: true })).toBeVisible();

      // New reviewed rules carry their provenance independently from the text;
      // older summaries are preserved verbatim, even when they contain qualifiers.
      const historical: PrecisionOracleBaseline = { ...rules[0], reference_profile: undefined, criterion_provenance: undefined,
        summary: { operation: '旧方案', reference: '拟按：若边界规则成立则复制；本次证据未明确偏移。',
          pass: '建议：确认偏移后比较，无法确认时不得判定通过。' },
        unresolved: ['偏移仍需核对。'] };
      const sameNameAssetId = 'unmatched-same-name-asset';
      work.asset_names = { ...work.asset_names, [sameNameAssetId]: baseline.name };
      work.asset_ids.push(sameNameAssetId);
      work.baseline_asset_ids.push(sameNameAssetId);
      const rgb: PrecisionOracleBaseline = { ...rules[1],
        summary: { operation: 'RGB 转 YUV', reference: '按手册公式独立计算并夹紧各通道。',
          pass: '手册样例逐值相等；其他像素每通道只接受参考值上下相邻的整数。' },
        reference_profile: { id: 'fixed-rgb-reference', revision: '1', scope: '固定接口及对应库包的合法 8u RGB。',
          matches: [{ source_symbol: mappings[1].logical_api, comparison_symbol: 'HMPPI_RGBToYUV_8u_C3R', comparison_asset_id: baseline.asset_id }] },
        criterion_provenance: { source: 'LOCAL', review: 'REVIEWED_PROFILE', scope: '固定对象的合法 8u RGB，有效 ROI；不比较 padding。' },
        reference_rule: 'Y、U、V 按手册的 /1000 有理公式与偏置独立计算并夹紧。',
        pass_criteria: ['手册 4×4 样例的 48 个值逐值相等；其他像素每通道在 floor(z) 到 ceil(z) 之间，整数值必须相等。',
          '区间是本次测试判据，并非厂商容差；后续报告实际差异。'],
        evidence: [{ source: '厂商文档', path: 'manual/rgb.pdf', line: 5, detail: '公式及 4×4 样例。' },
          { source: '本次测试判据', path: 'profiles/rgb', detail: '选择上下相邻整数作为本次通过区间。' }],
        unresolved: ['输入输出重叠行为仍待核对。', '另一同名库包尚未匹配参考规则。', '各库错误状态码的对应关系仍需核对。'] };
      work.oracle_baselines = [historical, rgb];
      await page.reload();
      const historicalRow = table.getByRole('row').filter({ hasText: mappings[0].logical_api });
      const rgbRow = table.getByRole('row').filter({ hasText: mappings[1].logical_api });
      await expect(historicalRow.locator('td').nth(0).locator(':scope > .precision-baseline-prose')).toHaveText(historical.summary!.reference);
      await expect(historicalRow.locator('td').nth(1).locator(':scope > .precision-baseline-prose')).toHaveText(historical.summary!.pass);
      await expect(historicalRow.getByText('1 项待核对')).toBeVisible();
      await expect(rgbRow.locator('td').nth(0).locator(':scope > .precision-baseline-prose')).toHaveText(rgb.summary!.reference);
      await expect(rgbRow.locator('td').nth(1).locator(':scope > .precision-baseline-prose')).toHaveText(rgb.summary!.pass);
      await expect(rgbRow.locator('details > summary')).toHaveText('规则依据/说明');
      await expect(rgbRow.locator('.precision-baseline-gap')).toHaveCount(0);
      expect(rgb.summary!.reference + rgb.summary!.pass).not.toMatch(/建议|本次证据未明确/);
      await expect(rgbRow.getByText(rgb.criterion_provenance!.scope!, { exact: true })).toBeHidden();
      await rgbRow.getByText('规则依据/说明').click();
      await expect(rgbRow.getByText(rgb.criterion_provenance!.scope!, { exact: true })).toBeVisible();
      await expect(rgbRow.getByText(rgb.reference_profile!.scope!, { exact: true })).toBeVisible();
      await expect(rgbRow.getByText('HMPPI_RGBToYUV_8u_C3R', { exact: true })).toBeVisible();
      await expect(rgbRow.getByText(baseline.asset_id, { exact: true })).toBeVisible();
      await expect(rgbRow.locator('details').getByText(sameNameAssetId, { exact: true })).toHaveCount(0);
      await expect(rgbRow.getByText('CorePilot 选定的工程判据。 已审阅的参考规则。', { exact: true })).toBeVisible();
      for (const evidence of rgb.evidence) await expect(rgbRow.getByText(evidence.detail, { exact: false })).toBeVisible();
      for (const criterion of rgb.pass_criteria) await expect(rgbRow.getByText(criterion, { exact: true })).toBeVisible();
      for (const gap of rgb.unresolved) await expect(rgbRow.getByText(gap, { exact: true })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath('mobile-provenance.png'), fullPage: true });

      const documented: PrecisionOracleBaseline = { ...rgb,
        summary: { ...rgb.summary!, pass: '有效区域逐项与文档规定的参考值相等。' },
        pass_criteria: ['库文档规定有效区域逐项相等。'],
        evidence: [{ source: '库文档', path: 'manual/documented-rule', detail: '文档规定有效区域逐项相等。' }],
        criterion_provenance: { source: 'LIBRARY_DOCUMENT', review: 'REVIEWED_PROFILE', scope: rgb.criterion_provenance!.scope } };
      work.oracle_baselines = [historical, documented];
      await page.reload();
      await expect(rgbRow.locator('details > summary')).toHaveText('规则依据/说明');
      await rgbRow.getByText('规则依据/说明').click();
      await expect(rgbRow.getByText('库文档规定的测试判据；请核对适用范围。 已审阅的参考规则。', { exact: true })).toBeVisible();

      // A model proposal with unresolved semantics stays visible; citations are
      // displayed as claims to review rather than asserted as a vendor standard.
      const unknown: PrecisionOracleBaseline = { ...rgb, reference_profile: undefined,
        summary: { operation: '模型拟定的转换', reference: '若输入范围成立，则逐项计算；边界行为仍待确认。',
          pass: '比较有效输出；允许误差尚未确定。' },
        criterion_provenance: { source: 'DOCUMENTATION_CITED', review: 'MODEL_PROPOSAL' },
        unresolved: ['边界行为和允许误差均待核对。'] };
      work.oracle_baselines = [historical, unknown];
      await page.reload();
      await expect(rgbRow.locator('td').nth(0).locator(':scope > .precision-baseline-prose')).toHaveText(unknown.summary!.reference);
      await expect(rgbRow.locator('td').nth(1).locator(':scope > .precision-baseline-prose')).toHaveText(unknown.summary!.pass);
      await expect(rgbRow.getByText('1 项待核对')).toBeVisible();
      await rgbRow.getByText('规则依据/说明').click();
      await expect(rgbRow.getByText('引用文档拟定的测试判据；请核对文档是否支持。 模型拟定，待审阅。', { exact: true })).toBeVisible();
      await expect(rgbRow.getByText('未单独记录，请核对原文和待核对项。', { exact: true })).toBeVisible();
      await expect(rgbRow.getByText(unknown.unresolved[0], { exact: true })).toBeVisible();
    }
    await expect(page.getByRole('button', { name: /确认方案并开始测试|立即暂停|继续未完成/ })).toHaveCount(0);
    expect(keys).toHaveLength(count === 1 ? 2 : 1); expect(keys[0]).toBeTruthy(); expect(new Set(keys).size).toBe(1);
    expect(unexpected).toEqual([]); expect(fixture.modelRequests.inference).toBe(0);
  } finally { await fixture.close(); }
});
