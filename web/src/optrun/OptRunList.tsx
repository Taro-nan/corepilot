import React, { useEffect, useState } from 'react';
import { Feedback, Icon } from '../components';
import { optApi } from './api';
import { optRunPath, optStatus } from './state';
import type { OptRun, OptRunStatus, OptServer } from './types';

const STATUS_TONE: Record<OptRunStatus, string> = {
  RUNNING: 'info', INTERRUPTED: 'warn', SUCCEEDED: 'ok', FAILED: 'bad', UNKNOWN: 'warn',
};

function formatRunWhen(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  const clock = pad(date.getHours()) + ':' + pad(date.getMinutes());
  const today = new Date();
  const start = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  if (start(date) === start(today)) return '今天 ' + clock;
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  if (start(date) === start(yesterday)) return '昨天 ' + clock;
  if (date.getFullYear() === today.getFullYear()) return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + clock;
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + clock;
}

export function OptRunList({ projectId }: { projectId?: string }) {
  const [runs, setRuns] = useState<OptRun[] | null>(null);
  const [servers, setServers] = useState<OptServer[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const read = () => void optApi.list(projectId).then(result => {
      if (active) { setRuns(result.runs); setError(''); }
    }).catch(failure => { if (active) setError(failure.message); });
    read();
    if (projectId) void optApi.servers().then(result => { if (active) setServers(result.servers); }).catch(() => {});
    const interval = window.setInterval(read, 4000);
    const onFocus = () => { if (document.visibilityState === 'visible') read(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => { active = false; window.clearInterval(interval); window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onFocus); };
  }, [projectId]);

  return <section className="panel">
    <div className="heading">
      <h2><Icon name="clock" />优化记录</h2>
      <small>{runs?.length ?? 0} 次运行</small>
    </div>
    {error && <div className="pad"><Feedback text={error} bad /></div>}
    {!runs && !error && <div className="empty" role="status">正在读取优化记录…</div>}
    {runs?.length === 0 && <div className="empty">
      <Icon name="clock" size={28} /><b>还没有优化记录</b>
      <span>在「新建优化」里上传函数清单并启动一次运行。</span>
    </div>}
    {!!runs?.length && <div className="tablewrap">
      <table>
        <thead>
          <tr>
            <th scope="col">运行 ID</th>
            <th scope="col">执行机器</th>
            <th scope="col">模型</th>
            <th scope="col">函数进度</th>
            <th scope="col">运行状态</th>
            <th scope="col">更新时间</th>
            <th scope="col">详情</th>
          </tr>
        </thead>
        <tbody>
          {runs.map(run => <tr key={run.id} className="run-row" onClick={() => { window.location.hash = optRunPath(run.id); }}>
            <td><code title={run.id}>{run.id.slice(0, 8)}</code></td>
            <td>{servers.find(server => server.id === run.machine)?.name ?? run.machine}</td>
            <td>{run.model_name.replace(/^openai\//, '')}</td>
            <td><div className="progress"><progress value={Math.min(run.done_count, Math.max(1, run.function_count))} max={Math.max(1, run.function_count)} />{run.done_count} / {run.function_count}</div></td>
            <td><span className={'tag ' + STATUS_TONE[run.status]}>{optStatus[run.status].text}</span></td>
            <td><time dateTime={run.update_time}>{formatRunWhen(run.update_time)}</time></td>
            <td><a className="link view-link" href={optRunPath(run.id)} onClick={event => event.stopPropagation()}>
              查看<Icon name="arrow" size={14} />
            </a></td>
          </tr>)}
        </tbody>
      </table>
    </div>}
  </section>;
}
