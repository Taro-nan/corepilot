import React from 'react';
import type { PrecisionWork } from '../../../src/contracts/precision-agent';

export function PrecisionWorkPlan({ work, candidate, baselines, machine, busy, approving, approve }: {
  work: PrecisionWork;
  candidate: string;
  baselines: string[];
  machine?: string;
  busy: boolean;
  approving: boolean;
  approve: () => void;
}) {
  const groups = work.groups ?? [];
  const names = new Map(work.items.map(item => [item.mapping_id, item.function_name]));
  const details = work.plan_details;
  const showOrder = work.items.length > 1 && groups.some(group => group.mapping_ids.length > 1);
  const historicalTitle = (title: string, first: string) => title.replace(/^组\s*\d+\s*[:：、.\-]?\s*/, '').trim() || first;

  return <section className="precision-card precision-work-plan" aria-labelledby="precision-work-plan-heading">
    <header className="precision-work-plan-heading">
      <h2 id="precision-work-plan-heading">测试安排</h2>
      {work.phase === 'AWAITING_APPROVAL' && <span className="setup-state pending">待确认</span>}
    </header>
    <dl className="precision-work-plan-objects">
      <div><dt>待测对象</dt><dd>{candidate}</dd></div>
      <div><dt>比较库包</dt><dd>{baselines.length ? baselines.join('、') : '见原方案'}</dd></div>
      <div><dt>执行机器</dt><dd>{machine ?? '已选择的执行机器'}</dd></div>
    </dl>
    {work.test_goal && <p className="precision-work-plan-method"><strong>测试目标：</strong>{work.test_goal}</p>}
    {details && <p className="precision-work-plan-method">{details.comparison_method}</p>}
    {groups.map(group => <div className="precision-work-plan-group" key={group.mapping_ids[0]}>
      {groups.length > 1 && <h3>{historicalTitle(group.title, names.get(group.mapping_ids[0]) ?? '测试方法')}</h3>}
      <div className="table-scroll"><table>
        <thead><tr>{showOrder && <th scope="col">准备顺序</th>}<th scope="col">接口</th>{details && <th scope="col">验证重点</th>}</tr></thead>
        <tbody>{group.mapping_ids.map((id, index) => <tr key={id}>
          {showOrder && <td>{group.mapping_ids.length === 1 ? '独立准备' : index === 0 ? '先测' : group.mapping_ids.length === 2 ? '再测' : `第 ${index + 1} 项`}</td>}
          <th scope="row"><code>{names.get(id) ?? '原接口待核对'}</code></th>
          {details && <td>{group.focus?.[id] ?? '按逐接口方案核验'}</td>}
        </tr>)}</tbody>
      </table></div>
      {details && <p className="precision-work-plan-shared"><strong>{group.mapping_ids.length > 1 ? '共用验证' : '验证方法'}</strong> {group.rationale}</p>}
    </div>)}
    {details?.pending_checks.length ? <details className="precision-work-plan-details">
      <summary>待核验事项（{details.pending_checks.length}）</summary>
      <ul>{details.pending_checks.map(check => <li key={check}>{check}</li>)}</ul>
    </details> : null}
    {!details && work.plan_summary && <details className="precision-work-plan-details">
      <summary>查看已保存的原方案</summary>
      <p className="precision-work-plan-original">{work.plan_summary}</p>
      {groups.map(group => <p key={group.mapping_ids[0]} className="precision-work-plan-original">{group.rationale}</p>)}
    </details>}
    {work.phase === 'AWAITING_APPROVAL' && <footer className="precision-work-plan-actions">
      <button type="button" className="primary" disabled={busy} onClick={approve}>{approving ? '正在开始…' : '确认方案并开始测试'}</button>
    </footer>}
  </section>;
}
