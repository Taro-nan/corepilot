import React, { useEffect, useState } from 'react';
import { Icon } from '../components';
import { CONTROL_GUARD_HEADER } from '../../../src/contracts/control-identity';
import { controlRoute } from '../../../src/client/control-identity-route';
import { api, request } from '../api';

type WorkSummary = { work_id: string; workflow?: 'ORACLE_BASELINE'; phase: string; message: string; model: string; total: number; completed: number; updated_at: string };

const PHASE: Record<string, { text: string; tone: string }> = {
  PLANNING: { text: '生成中', tone: 'warn' },
  PLAN_IN_FLIGHT: { text: '生成中', tone: 'warn' },
  AWAITING_APPROVAL: { text: '待审阅', tone: 'info' },
  RUNNING: { text: '进行中', tone: 'info' },
  REPORTING: { text: '生成报告', tone: 'warn' },
  REPORT_IN_FLIGHT: { text: '生成报告', tone: 'warn' },
  STOPPED: { text: '已暂停', tone: 'quiet' },
  COMPLETED: { text: '已完成', tone: 'ok' },
  PARTIAL: { text: '部分完成', tone: 'warn' },
  FAILED: { text: '失败', tone: 'bad' },
  UNKNOWN: { text: '待核对', tone: 'warn' },
};

function when(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { hour12: false });
}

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

  return <section className="panel">
    <div className="heading">
      <h2><Icon name="clock" />运行记录</h2>
      <small>{works.length} 条</small>
    </div>
    <div className="pad">
      {!works.length
        ? <div className="empty"><Icon name="clock" size={28} /><b>还没有对比记录</b><span>新建对比后，进度和结果会出现在这里。</span></div>
        : works.map(work => {
          const phase = PHASE[work.phase] ?? { text: work.phase, tone: 'quiet' };
          return <div className="record" key={work.work_id}>
            <div className="record-main">
              <b>{work.workflow === 'ORACLE_BASELINE' ? '精度对比方案' : '精度对比'} · {work.work_id.slice(0, 8)}</b>
              <span>{work.completed} / {work.total} 个接口</span>
              <span className="record-model">{work.model}</span>
            </div>
            <span className={'tag ' + phase.tone} title={work.message}>{phase.text}</span>
            <time dateTime={work.updated_at}>{when(work.updated_at)}</time>
            {work.workflow === 'ORACLE_BASELINE'
              ? <a className="link" href={'#/precision/' + encodeURIComponent(work.work_id)}>查看方案<Icon name="arrow" size={14} /></a>
              : <button type="button" className="link" onClick={() => open(work.work_id)}>查看任务<Icon name="arrow" size={14} /></button>}
          </div>;
        })}
    </div>
  </section>;
}
