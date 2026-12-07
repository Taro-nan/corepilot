import { Fragment, useMemo, useState } from 'react';
import type { PrecisionWork } from '../../../src/contracts/precision-agent';
import { request } from '../api';

/**
 * Third block of the precision plan page: small cases used to check each interface's reference
 * program before formal testing. One row per interface, details only for the opened row, ten
 * rows per page. Every row comes from the saved work record; nothing here is computed locally.
 */

type RowState = 'passed' | 'unresolved' | 'blocked' | 'pending' | 'running';

const STATE: Record<RowState, { text: string; tone: string }> = {
  unresolved: { text: '无法通过自检', tone: 'red' },
  blocked: { text: '等待判定基准', tone: '' },
  running: { text: '进行中', tone: '' },
  pending: { text: '待生成', tone: '' },
  passed: { text: '通过', tone: 'green' },
};

const DETAIL_TEXT: Record<RowState, string> = {
  unresolved: '重试后仍与预期不一致，需人工判断是判定基准还是程序的问题。',
  blocked: '判定基准未确认，暂不生成用例和参考程序。',
  running: '正在生成或执行参考程序。',
  pending: '尚未生成参考程序。',
  passed: '',
};

const PAGE_SIZE = 10;
/** Mirrors the server batch size so the estimate shown before the request is honest. */
const REFERENCE_BATCH_SIZE = 10;

/** Recommended size sets; picking one fills the checkboxes, which stay editable. */
const PRESETS: Array<{ key: string; title: string; sizes: number[]; per_size: number; note: string }> = [
  { key: 'run128', title: '128×128', sizes: [128], per_size: 2, note: '每尺寸 2 例' },
];
/** Sizes the current execution path supports. Others are added here once they are wired. */
const OPEN_SIZES = [128];
const SIZE_CHOICES = [128];

/** A stored state that has no small-case row yet is still pending work, not a pass. */
function rowState(state: string | undefined): RowState {
  switch (state) {
    case 'PASSED': return 'passed';
    case 'UNRESOLVED': return 'unresolved';
    case 'BLOCKED': return 'blocked';
    case 'GENERATING':
    case 'RUNNING': return 'running';
    default: return 'pending';
  }
}

export function PrecisionOracleSamples({ work }: { work: PrecisionWork }) {
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');

  const rows = useMemo(() => {
    const byMapping = new Map((work.sample_verifications ?? []).map(row => [row.mapping_id, row]));
    return work.items.map(item => {
      const record = byMapping.get(item.mapping_id);
      return {
        key: item.mapping_id,
        symbol: item.function_name,
        state: rowState(record?.state),
        cases: record?.cases ?? [],
        attempts: record?.attempts ?? 0,
        lastError: record?.last_error,
      };
    });
  }, [work.items, work.sample_verifications]);

  const passed = rows.filter(row => row.state === 'passed').length;
  const matched = rows.filter(row => !query || row.symbol.toLowerCase().includes(query.toLowerCase()));
  const attention = matched.filter(row => row.state !== 'passed').length;
  const pageCount = Math.max(1, Math.ceil(matched.length / PAGE_SIZE));
  const current = Math.min(page, pageCount - 1);
  const visible = matched.slice(current * PAGE_SIZE, current * PAGE_SIZE + PAGE_SIZE);
  const inFlight = !!work.samples_request;
  // A blocked row can be attempted again on an explicit request, so it counts as remaining work.
  const remaining = rows.filter(row => row.state === 'pending' || row.state === 'blocked').length;
  const batches = Math.ceil(remaining / REFERENCE_BATCH_SIZE);
  const formal = work.formal_plans ?? [];
  const readyCount = formal.filter(plan => plan.state === 'READY').length;
  const [preset, setPreset] = useState('run128');
  const [sizes, setSizes] = useState<number[]>(PRESETS[0].sizes);
  const [perSize, setPerSize] = useState(PRESETS[0].per_size);

  const choosePreset = (key: string) => {
    const found = PRESETS.find(one => one.key === key);
    setPreset(key);
    if (found) { setSizes(found.sizes.filter(size => OPEN_SIZES.includes(size))); setPerSize(found.per_size); }
  };
  const toggleSize = (size: number) => {
    setPreset('custom');
    setSizes(current => current.includes(size) ? current.filter(one => one !== size) : [...current, size].sort((a, b) => a - b));
  };
  const [expandedSetup, setExpandedSetup] = useState(false);
  // A confirmed list stays editable: the user may change sizes or case count and confirm again.
  const editable = true;

  const start = async (action: 'samples' | 'formal-plan', body: Record<string, unknown> = {}) => {
    setStarting(true); setError('');
    try {
      await request(`/v1/precision-agent/work/${encodeURIComponent(work.work_id)}/${action}`, 'POST', body);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally { setStarting(false); }
  };

  return <>
    <section className="precision-card precision-samples" aria-labelledby="precision-samples-heading">
      <div className="precision-baseline-card-heading">
        <div><h2 id="precision-samples-heading">小用例验证参考程序</h2></div>
      </div>

      <div className="precision-samples-summary">
        <p><strong>{passed}</strong> / {rows.length} 通过{attention > 0 && <>，<b>{attention}</b> 个需处理</>}</p>
        <div className="precision-samples-bar" role="img" aria-label={`通过 ${passed} / ${rows.length}`}>
          <i className="seg-passed" style={{ width: `${rows.length ? (passed / rows.length) * 100 : 0}%` }} />
        </div>
      </div>

      <div className="precision-samples-toolbar">
        <input type="search" placeholder="搜索函数名" value={query}
          onChange={event => { setQuery(event.target.value); setPage(0); }} aria-label="搜索函数名" />
        {remaining > 0 && <button type="button" className="primary" disabled={inFlight || starting} onClick={() => void start('samples')}>
          {inFlight ? '正在生成…' : `生成参考程序 · ${remaining} 个接口 · 约 ${batches} 次模型请求`}
        </button>}
      </div>
      {error && <p className="precision-samples-error">{error}</p>}

      <div className="table-scroll precision-samples-table">
        <table>
          <thead><tr><th scope="col">接口</th><th scope="col">状态</th><th scope="col">详情</th></tr></thead>
          <tbody>{visible.map(item => <Fragment key={item.key}>
            <tr className={open === item.key ? 'open' : ''}>
              <td data-label="接口"><code>{item.symbol}</code></td>
              <td data-label="状态"><span className={`badge ${STATE[item.state].tone}`}><i />{STATE[item.state].text}</span></td>
              <td data-label="详情"><button type="button" className="link-button"
                onClick={() => setOpen(open === item.key ? null : item.key)}>{open === item.key ? '收起' : '展开'}</button></td>
            </tr>
            {open === item.key && <tr className="precision-samples-detail-row"><td colSpan={3}>
              {item.cases.length === 0
                ? <p className="precision-samples-empty">{item.lastError || DETAIL_TEXT[item.state]}</p>
                : <>
                  {item.attempts > 1 && <p className="precision-samples-attempts">已重试 {item.attempts - 1} 次，以下为最后一轮。</p>}
                  {item.cases.map((one, index) => <div key={`${one.name}-${index}`} className="precision-samples-case">
                    <div className="precision-samples-case-head">
                      <h3>{one.name}</h3>
                      <span className={`badge ${item.state === 'unresolved' ? 'red' : 'green'}`}><i />
                        {item.state === 'unresolved' ? '与预期不一致' : '与预期一致'}</span>
                    </div>
                    <div className="precision-samples-cols">
                      <div><strong>输入与参数</strong><p>{one.inputs_text}</p></div>
                      <div><strong>预期结果</strong><p>{one.expected_text}</p></div>
                      <div><strong>参考程序实际输出</strong><p>{one.actual_text ?? '未执行'}</p></div>
                    </div>
                    {one.catches && <p className="precision-samples-catches">能挡住：{one.catches}</p>}
                  </div>)}
                </>}
            </td></tr>}
          </Fragment>)}
          </tbody>
        </table>
      </div>

      <div className="precision-samples-pager">
        <button type="button" disabled={current === 0} onClick={() => { setPage(current - 1); setOpen(null); }}>上一页</button>
        <span>第 {current + 1} / {pageCount} 页 · 共 {matched.length} 个</span>
        <button type="button" disabled={current >= pageCount - 1} onClick={() => { setPage(current + 1); setOpen(null); }}>下一页</button>
      </div>
    </section>

    <section className="precision-card precision-samples" aria-labelledby="precision-scale-heading">
      <div className="precision-baseline-card-heading">
        <div><h2 id="precision-scale-heading">正式测试用例与规模</h2></div>
        {formal.length === 0 && <span className="badge">未生成</span>}
        {formal.length > 0 && <span className="badge green"><i />{readyCount} / {formal.length} 个接口就绪</span>}
      </div>

      {formal.length > 0 && <div className="precision-samples-scale">
          {formal[0].sizes.map(size => <span key={size}>{size}×{size}</span>)}
          <span>每尺寸 {formal[0].cases.length / formal[0].sizes.length} 例</span>
        </div>}
      {formal.length > 0 && !expandedSetup
        ? <div className="precision-samples-toolbar">
          <button type="button" onClick={() => setExpandedSetup(true)}>调整尺寸与规模</button>
          <span className="hint">当前：{formal[0].sizes.join(' / ')} · 每尺寸 {formal[0].cases.length / formal[0].sizes.length} 例</span>
        </div>
        : editable && <div className="precision-formal-setup">
          <div className="precision-formal-presets" role="radiogroup" aria-label="推荐方案">
            {PRESETS.map(one => <button key={one.key} type="button" role="radio" aria-checked={preset === one.key}
              className={preset === one.key ? 'active' : ''} onClick={() => choosePreset(one.key)}>
              <strong>{one.title}</strong><span>{one.note}</span>
            </button>)}
          </div>
          <div className="precision-formal-sizes">
            <span className="hint">尺寸</span>
            {SIZE_CHOICES.map(size => {
              const open = OPEN_SIZES.includes(size);
              return <label key={size} className={open ? undefined : 'disabled'}>
                <input type="checkbox" checked={sizes.includes(size)} disabled={!open}
                  onChange={() => toggleSize(size)} />{size}×{size}{open ? '' : '（待开放）'}
              </label>;
            })}
          </div>
          <div className="precision-formal-count">
            <span className="hint">每尺寸用例数</span>
            <input type="number" min={2} max={20} value={perSize} aria-label="每尺寸用例数"
              onChange={event => { setPreset('custom'); setPerSize(Math.max(2, Math.min(20, Number(event.target.value) || 2))); }} />
          </div>
          <div className="precision-samples-toolbar">
            <button type="button" className="primary" disabled={starting || !sizes.length}
              onClick={() => void start('formal-plan', { sizes, per_size: perSize })}>确定并生成清单</button>
            {formal.length > 0 && <button type="button" onClick={() => setExpandedSetup(false)}>取消</button>}
            {formal.length > 0 && <span className="hint">确定后会替换现有清单。</span>}
          </div>
        </div>}
      {formal.length > 0 && <>
          <div className="table-scroll precision-samples-table precision-samples-formal">
            <table>
              <thead><tr><th scope="col">接口</th><th scope="col">用例数</th><th scope="col">参考程序</th><th scope="col">状态</th></tr></thead>
              <tbody>{formal.map(plan => {
                const name = work.items.find(item => item.mapping_id === plan.mapping_id)?.function_name ?? plan.mapping_id;
                return <tr key={plan.mapping_id}>
                  <td data-label="接口"><code>{name}</code></td>
                  <td data-label="用例数">{plan.cases.length} 例</td>
                  <td data-label="参考程序">{plan.program_digest ? <code>{plan.program_digest.slice(0, 10)}</code> : '—'}</td>
                  <td data-label="状态"><span className={`badge ${plan.state === 'READY' ? 'green' : 'red'}`}><i />
                    {plan.state === 'READY' ? '就绪' : '缺少参考程序'}</span>
                    {plan.note && <span className="precision-samples-plan-note">{plan.note}</span>}</td>
                </tr>;
              })}
              </tbody>
            </table>
          </div>
      </>}
    </section>
  </>;
}
