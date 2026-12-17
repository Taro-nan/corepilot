import type { OptRunStatus } from './types';
export const optStatus: Record<OptRunStatus, { text: string; tone: string }> = {
  RUNNING: { text: '运行中', tone: 'blue' },
  INTERRUPTED: { text: '已中断', tone: 'amber' },
  SUCCEEDED: { text: '已完成', tone: 'green' },
  FAILED: { text: '失败', tone: 'red' },
  UNKNOWN: { text: '待核对', tone: 'amber' },
};
export const optRunPath = (id?: string) => '#/opt-runs' + (id ? '/' + id : '');
export const pendingKey = (project: string) => 'phyopt:opt-run-request:' + project;
