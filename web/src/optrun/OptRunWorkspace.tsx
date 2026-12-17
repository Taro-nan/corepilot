import React from 'react';
import { OptRunCreate } from './OptRunCreate';
import { OptRunDetail } from './OptRunDetail';
import { OptRunList } from './OptRunList';
import { optRunPath } from './state';

/** 源码优化：新建优化 / 优化记录 / 单次运行详情。 */
export function OptRunWorkspace({ projectId, runId }: { projectId: string; runId?: string }) {
  const hashPath = location.hash.split('?')[0];
  const records = !runId && hashPath.endsWith('/records');
  const creating = !runId && !records;
  return <div className="optrun">
    <div className="page-head">
      <div className="row"><h1>源码优化</h1></div>
    </div>
    <div className="tabs" role="tablist" aria-label="源码优化">
      <button type="button" role="tab" aria-selected={creating} className={creating ? 'selected' : ''}
        onClick={() => { if (!creating) location.hash = optRunPath('new'); }}>新建优化</button>
      <button type="button" role="tab" aria-selected={!creating} className={!creating ? 'selected' : ''}
        onClick={() => { if (!records) location.hash = optRunPath('records'); }}>优化记录</button>
    </div>
    {creating ? <OptRunCreate key={projectId + ':new'} projectId={projectId} />
      : runId ? <OptRunDetail key={runId} id={runId} />
      : <OptRunList projectId={projectId} />}
  </div>;
}
