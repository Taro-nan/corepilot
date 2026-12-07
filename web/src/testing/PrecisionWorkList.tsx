import React, { useEffect, useState } from 'react';
import { CONTROL_GUARD_HEADER } from '../../../src/contracts/control-identity';
import { controlRoute } from '../../../src/client/control-identity-route';
import { api, request } from '../api';
import { Panel, time } from '../components';

type WorkSummary = { work_id: string; workflow?: 'ORACLE_BASELINE'; phase: string; message: string; model: string; total: number; completed: number; updated_at: string };

export function PrecisionWorkList({ projectId, open }: { projectId?: string; open: (id: string) => void }) {
  const [works, setWorks] = useState<WorkSummary[]>([]);
  useEffect(() => {
    if (!projectId) { setWorks([]); return; }
    let active = true;
    async function refresh() {
      try {
        const identity = await api.getControlIdentity();
        const result = await request<{ works: WorkSummary[] }>(`${controlRoute(identity, '/precision-agent/work')}?project_id=${encodeURIComponent(projectId!)}`,
          'GET', undefined, undefined, { [CONTROL_GUARD_HEADER]: '1' });
        if (active) setWorks(result.works);
      } catch { if (active) setWorks([]); }
    }
    void refresh(); const timer = window.setInterval(() => void refresh(), 10000);
    return () => { active = false; window.clearInterval(timer); };
  }, [projectId]);
  if (!works.length) return null;
  return <Panel title="精度对比方案与任务"><div className="table-scroll"><table><thead><tr><th>接口进度</th><th>当前状态</th><th>更新时间</th><th /></tr></thead><tbody>
    {works.map(work => <tr key={work.work_id}><td>{work.completed} / {work.total}<small>{work.model}</small></td><td>{work.message}</td><td>{time(work.updated_at)}</td>
      <td>{work.workflow === 'ORACLE_BASELINE' ? <a href={`#/precision/${encodeURIComponent(work.work_id)}`}>查看方案</a>
        : <button type="button" className="text-btn" onClick={() => open(work.work_id)}>查看任务</button>}</td></tr>)}
  </tbody></table></div></Panel>;
}
