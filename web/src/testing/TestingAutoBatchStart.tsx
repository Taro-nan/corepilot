import React, { useEffect, useRef, useState } from 'react';
import type { ProjectRecord } from '../../../src/contracts/project';
import { TestingAutoStart, type VerifiedPrecisionBuild } from './TestingAutoStart';
import type { TestingOptions } from './useTestingOptions';

type Target = { functionName: string; mappingId: string };

/** Runs the existing per-API preparation flow once for each selected logical API. */
export function TestingAutoBatchStart({ projectId, targets, assetId, assetIds, baselineAssetIds, candidateKind, candidateAssetId, inventoryId, projects, options, created, close }: {
  projectId: string;
  targets: Target[];
  assetId: string;
  assetIds: string[];
  baselineAssetIds: string[];
  candidateKind: 'source' | 'asset';
  candidateAssetId: string;
  inventoryId: string;
  projects: ProjectRecord[];
  options: TestingOptions;
  created: (taskId: string, batchId?: string) => void;
  close: () => void;
}) {
  const [index, setIndex] = useState(0);
  const [completed, setCompleted] = useState<Array<{ taskId: string; batchId?: string; functionName: string }>>([]);
  const [sharedBuild, setSharedBuild] = useState<VerifiedPrecisionBuild | null>(null);
  const finished = useRef(false);
  const target = targets[index];
  useEffect(() => {
    const first = completed[0];
    if (!target && first && !finished.current) { finished.current = true; created(first.taskId, first.batchId); }
  }, [target, completed, created]);
  if (!target) {
    return <section className="precision-auto-start" aria-live="polite"><h1>精度对比任务已创建</h1><p>已为 {completed.length} 个逻辑 API 创建测试任务。</p><button type="button" onClick={close}>查看测试任务</button></section>;
  }
  return <div className="precision-auto-batch"><div className="precision-batch-progress" aria-live="polite"><strong>批量准备进度</strong><span>{index + 1} / {targets.length} · {target.functionName}</span></div><TestingAutoStart key={target.mappingId} projectId={projectId} functionName={target.functionName} assetId={assetId} assetIds={assetIds} baselineAssetIds={baselineAssetIds} candidateKind={candidateKind} candidateAssetId={candidateAssetId} inventoryId={inventoryId} mappingId={target.mappingId} projects={projects} options={options} sharedBuild={sharedBuild} onBuildVerified={setSharedBuild}
    created={(taskId, batchId) => { setCompleted(current => [...current, { taskId, batchId, functionName: target.functionName }]); setIndex(current => current + 1); }} close={close} /></div>;
}
