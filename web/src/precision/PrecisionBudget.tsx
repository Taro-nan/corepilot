import React, { useEffect, useState } from 'react';
import { request } from '../api';

type Receipt = { id: string; stage: string; state: string; total: number | null; created: string };
type Status = { enabled: boolean; request_limit: number | null; token_threshold: number | null; request_count: number; reported_tokens: number; accounted_tokens: number; unknown_count: number; lifetime_request_count: number; lifetime_reported_tokens: number; receipts: Receipt[] };

export function PrecisionBudget({ project }: { project: string }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [requests, setRequests] = useState('');
  const [tokens, setTokens] = useState('');
  const [receiptTokens, setReceiptTokens] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  const base = `/v1/projects/${encodeURIComponent(project)}/model-budget`;
  const refresh = async () => { const value = await request<Status>(base); setStatus(value); return value; };
  useEffect(() => { if (project) void refresh().then(value => { setRequests(value.request_limit?.toString() ?? ''); setTokens(value.token_threshold?.toString() ?? ''); }).catch(e => setMessage(e.message)); }, [project]);
  const number = (value: string) => value.trim() === '' ? null : Number(value);
  const save = async () => {
    try { const next = await request<Status>(base, 'PUT', { request_limit: number(requests), token_threshold: number(tokens) }); setStatus(next); setMessage('预算已保存。'); }
    catch (e) { setMessage((e as Error).message); }
  };
  const disable = async () => {
    try {
      setStatus(await request<Status>(base, 'DELETE'));
      setRequests(''); setTokens(''); setMessage('预算已关闭，历史用量记录仍可查看。');
    } catch (e) { setMessage((e as Error).message); }
  };
  const acknowledge = async (id: string) => {
    if (!window.confirm('请先确认该请求已停止，或已向供应商核对。继续后只解除预算门禁；生成记录若仍为 UNKNOWN，还需核对原进程。未知用量不会计入已报告总量。确定继续？')) return;
    try { setStatus(await request<Status>(`${base}/${encodeURIComponent(id)}/acknowledge`, 'POST', { total_tokens: number(receiptTokens[id] ?? '') })); setMessage('已记录人工处理结果。'); }
    catch (e) { setMessage((e as Error).message); }
  };
  return <section className="precision-card"><h2>模型用量与预算</h2>
    <p>查看项目模型用量，可按需设置请求次数和 Token 上限。</p>
    <details><summary>查看预算说明</summary><p>启用预算后，从启用时开始计数，达到阈值后暂停下一次请求，最后一次请求可能超出阈值。同一项目的受控请求串行执行；用量未知时需要核对。供应商未报告用量的请求计为未知，费用以供应商账单为准。</p></details>
    <label>请求次数上限（留空不限） <input type="number" min="0" step="1" value={requests} onChange={e => setRequests(e.target.value)} /></label>{' '}
    <label>Token 停止阈值（留空不限） <input type="number" min="0" step="1" value={tokens} onChange={e => setTokens(e.target.value)} /></label>{' '}
    <button type="button" onClick={() => void save()}>保存并启用预算</button>{' '}
    {status?.enabled && <button type="button" onClick={() => void disable()}>关闭预算</button>}{' '}
    <button type="button" onClick={() => void refresh().catch(e => setMessage(e.message))}>刷新用量</button>
    {status && <p>{status.enabled ? '已启用' : '尚未启用'} · 请求 {status.request_count} · 供应商报告 Token {status.reported_tokens} · 计入阈值（含人工补录） {status.accounted_tokens} · 未知用量 {status.unknown_count}</p>}
    {status?.enabled && <p>项目记录累计请求 {status.lifetime_request_count} · 累计供应商报告 Token {status.lifetime_reported_tokens}</p>}
    {status?.enabled && status.receipts.filter(r => r.state === 'ACTIVE' || r.state === 'UNKNOWN').map(r => <div key={r.id}>
      <p>{r.stage} · {r.state === 'ACTIVE' ? '运行中或中断后状态未知' : '用量未知'} · {r.created} · {r.id}</p>
      <label>供应商总 Token（未知可留空） <input type="number" min="0" step="1" value={receiptTokens[r.id] ?? ''} onChange={e => setReceiptTokens({ ...receiptTokens, [r.id]: e.target.value })} /></label>{' '}
      <button type="button" onClick={() => void acknowledge(r.id)}>核对后恢复</button>
    </div>)}
    {message && <p role="status">{message}</p>}
  </section>;
}
