import React, { useLayoutEffect } from 'react';
import type { PrecisionWork } from '../../../src/contracts/precision-agent';
import { PrecisionStepper } from '../precision/PrecisionStepper';
import { Feedback } from '../components';
import { PrecisionOracleSamples } from './PrecisionOracleSamples';

function Lines({ values, empty }: { values: string[] | undefined; empty: string }) {
  return values?.length ? <ul>{values.map((value, index) => <li key={index}>{value}</li>)}</ul> : <span className="hint">{empty}</span>;
}

// Older saved plans have no separate summary. Only reuse a complete saved field;
// taking the first sentence or clipping a rule could remove an essential condition.
function presentText(text: string | undefined): string | undefined {
  return typeof text === 'string' && text.trim() ? text : undefined;
}
function shortSavedText(text: string | undefined): string | undefined {
  const value = presentText(text);
  return value && Array.from(value).length <= 120 ? value : undefined;
}
function shortSavedCriteria(values: string[] | undefined): string | undefined {
  if (!values?.length || values.some(value => !presentText(value))) return undefined;
  return shortSavedText(values.join('；'));
}

export function PrecisionOracleBaseline({ work, refreshError }: { work: PrecisionWork; refreshError: string }) {
  useLayoutEffect(() => { window.scrollTo(0, 0); }, [work.work_id]);
  const planning = work.phase === 'PLANNING' || work.phase === 'PLAN_IN_FLIGHT';
  const ready = work.phase === 'AWAITING_APPROVAL';
  const baselineById = new Map((work.oracle_baselines ?? []).map(baseline => [baseline.mapping_id, baseline]));
  const total = work.items.length;
  const done = baselineById.size;
  const mappings = new Map((work.oracle_mappings ?? []).map(mapping => [mapping.mapping_id, mapping]));
  const assetName = (id: string) => work.asset_names?.[id] || '未记录库包名称';
  const candidateName = work.candidate_asset_id ? assetName(work.candidate_asset_id) : work.project_name || '未记录源码名称';
  const state = ready ? '方案草稿' : planning ? '生成中' : work.phase === 'FAILED' ? '生成未完成' : '状态未知';
  const selectedSymbols: Array<{ key: string; library: string; symbol: string }> = [];
  const seenSymbols = new Set<string>();
  for (const item of work.items) {
    for (const member of mappings.get(item.mapping_id)?.members ?? []) {
      if (member.asset_id ? !work.asset_ids.includes(member.asset_id) : !!work.candidate_asset_id) continue;
      const key = JSON.stringify([member.asset_id ?? null, member.function_name]);
      if (seenSymbols.has(key)) continue;
      seenSymbols.add(key);
      selectedSymbols.push({ key, library: member.asset_id ? assetName(member.asset_id) : candidateName, symbol: member.function_name });
    }
  }

  return <section className="precision-shell precision-baseline precision-v2">
    <div className="page-heading"><div><h1>精度对比方案</h1><p>逐接口给出参考值生成规则、需核对的输出和通过判据。本页为待审阅草稿。</p></div>
      <span className={`setup-state ${ready || !planning ? 'pending' : ''}`} role="status">{state}</span></div>
    <PrecisionStepper current={4} />
    {refreshError && <Feedback text={`方案暂时无法刷新：${refreshError}`} bad />}
    {!ready && <p className="precision-baseline-status" role="status">{work.message || (planning ? '正在生成方案…' : '请核对原工作记录。')}
      {!planning && ' 如需重新生成，请新建方案。'}</p>}
    {planning && <div className="precision-baseline-progress" role="status" aria-label="判定基准生成进度">
      <div className="bar"><i style={{ width: `${total ? Math.round(done * 100 / total) : 0}%` }} /></div>
      <span>已生成 {done} / {total} 个接口的判定基准{total > done ? '，正在逐个生成，完成一个显示一个' : ''}</span>
    </div>}
    <dl className="precision-baseline-facts">
      <div><dt>待测对象</dt><dd>{candidateName}</dd></div>
      <div><dt>比较库包</dt><dd>{work.baseline_asset_ids.map(assetName).join('、') || '未记录'}</dd></div>
      <div><dt>计划覆盖</dt><dd>{work.items.length} 个接口</dd></div>
    </dl>
    <section className="precision-card precision-baseline-table" aria-labelledby="precision-baseline-heading">
      <div className="precision-baseline-card-heading"><div><h2 id="precision-baseline-heading">测试判定基准</h2></div></div>
      <div className="table-scroll"><table><thead><tr><th scope="col">接口</th><th scope="col">说明</th><th scope="col">参考值生成规则</th><th scope="col">通过判据</th></tr></thead>
        <tbody>{work.items.map(item => {
          const baseline = baselineById.get(item.mapping_id);
          const mapping = mappings.get(item.mapping_id);
          const label = mapping?.label?.trim();
          const descriptiveLabel = label && (/[\p{Script=Han}\s]/u.test(label)) && !mapping?.members.some(member => member.function_name === label) ? label : undefined;
          const gaps = baseline?.unresolved ?? [];
          const operation = presentText(baseline?.summary?.operation) || descriptiveLabel;
          const reference = presentText(baseline?.summary?.reference) || shortSavedText(baseline?.reference_rule);
          const pass = presentText(baseline?.summary?.pass) || shortSavedCriteria(baseline?.pass_criteria);
          const provenance = baseline?.criterion_provenance;
          const reviewedProfile = !!baseline?.reference_profile && provenance?.review === 'REVIEWED_PROFILE';
          const criterionSource = !provenance ? (planning ? '生成中' : '未单独记录判据来源。') :
            provenance.source === 'LOCAL' ? 'Phyopt 选定的工程判据。' :
              provenance.source === 'DOCUMENTATION_CITED' ? '引用文档拟定的测试判据；请核对文档是否支持。' :
                provenance.source === 'LIBRARY_DOCUMENT' ? '库文档规定的测试判据；请核对适用范围。' :
                  `未识别的判据来源：${provenance.source}`;
          const criterionReview = !provenance ? undefined : provenance.review === 'REVIEWED_PROFILE' ? '已审阅的参考规则。' :
            provenance.review === 'MODEL_PROPOSAL' ? '模型拟定，待审阅。' : `未识别的审阅状态：${provenance.review}`;
          return <tr key={item.mapping_id}>
            <th scope="row"><code>{item.function_name}</code></th>
            <td data-label="说明">{operation ? <span className="precision-baseline-prose">{operation}</span> : <span className="hint">{planning ? '生成中' : '未记录说明'}</span>}</td>
            <td data-label="参考值生成规则"><span className="precision-baseline-prose">{reference || (planning ? '生成中' : baseline?.reference_rule ? '此记录未保存简短参考说明，请展开查看原文。' : '未记录参考值生成规则')}</span>
              <details className="precision-baseline-details"><summary>规则依据/说明{!reviewedProfile && gaps.length > 0 && <span className="precision-baseline-gap">{gaps.length} 项待核对</span>}</summary>
                <strong>本次测试判据的来源</strong><p className="precision-baseline-prose">{criterionSource}{criterionReview && <> {criterionReview}</>}</p>
                {baseline?.reference_profile && <>
                  <strong>参考规则身份</strong><p><code>{baseline.reference_profile.id}</code> · 版本 <code>{baseline.reference_profile.revision}</code></p>
                  <strong>参考规则适用范围</strong><p className="precision-baseline-prose">{presentText(baseline.reference_profile.scope) || '未单独记录。'}</p>
                  <strong>参考规则匹配对象</strong>{baseline.reference_profile.matches?.length ? <ul>{baseline.reference_profile.matches.map((match, index) =>
                    <li key={index}>待测函数 <code>{match.source_symbol}</code> · 比较库包 {assetName(match.comparison_asset_id)}（标识 <code>{match.comparison_asset_id}</code>） · 比较函数 <code>{match.comparison_symbol}</code></li>)}</ul> : <p className="hint">未单独记录。</p>}
                </>}
                <strong>本次测试判据适用范围</strong><p className="precision-baseline-prose">{presentText(provenance?.scope) || (planning ? '生成中' : '未单独记录，请核对原文和待核对项。')}</p>
                <strong>参考值生成规则原文</strong><p className="precision-baseline-prose">{baseline?.reference_rule || (planning ? '生成中' : '未记录参考值生成规则')}</p>
                <strong>应核对的输出</strong><Lines values={baseline?.outputs} empty={planning ? '生成中' : '未记录应核对的输出'} />
                <strong>通过判据原文</strong><Lines values={baseline?.pass_criteria} empty={planning ? '生成中' : '未记录通过判据'} />
                <strong>来源资料</strong>{baseline?.evidence?.length ? <ul>{baseline.evidence.map((evidence, index) => <li key={index}>{evidence.source} · <code>{evidence.path}{evidence.line != null ? `:${evidence.line}` : ''}</code>{evidence.detail && <> · {evidence.detail}</>}</li>)}</ul> : <p className="hint">未提供依据</p>}
                <strong>待核对</strong><Lines values={gaps} empty={planning ? '生成中' : '未列出待核对项'} />
              </details>
            </td>
            <td data-label="通过判据"><span className="precision-baseline-prose">{pass || (planning ? '生成中' : baseline?.pass_criteria?.length ? '此记录未保存简短通过说明，请展开查看原文。' : '未记录通过判据')}</span></td>
          </tr>;
        })}</tbody>
      </table></div>
    </section>
    <PrecisionOracleSamples work={work} />
    <details className="precision-card precision-baseline-identities"><summary>查看固定对象和映射身份</summary>
      {!work.candidate_asset_id && <p>项目源码：<code>{work.project_id}</code> · 提交：<code>{work.source_commit || '未记录'}</code></p>}
      {work.asset_ids.map(id => <p key={id}>{id === work.candidate_asset_id ? '待测库包' : '比较库包'}：{assetName(id)} · 标识 <code>{id}</code> · 摘要 <code>{work.asset_digests[id] || '未记录'}</code></p>)}
      <p>清单：<code>{work.inventory_id}</code> · 摘要 <code>{work.inventory_digest || '未记录'}</code></p>
      {work.items.map(item => <p key={item.mapping_id}>{item.function_name} · 映射 <code>{item.mapping_id}</code> · 摘要 <code>{work.mapping_digests?.[item.mapping_id] || '未记录'}</code></p>)}
      {selectedSymbols.length > 0 && <><strong>已选库与函数</strong><ul>{selectedSymbols.map(member => <li key={member.key}>{member.library}：<code>{member.symbol}</code></li>)}</ul></>}
    </details>
  </section>;
}
