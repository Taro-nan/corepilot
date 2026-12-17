import React, { useEffect, useState } from 'react';
import { Feedback, Icon, Modal } from '../components';
import { brandIcon } from '../model/brandIcons';
import { MODEL_SOURCES } from '../../../src/model/model-sources';
import { optApi } from './api';
import { emptyTerminal, RunTerminal, TerminalBuffer } from './RunTerminal';
import { optRunPath, optStatus } from './state';
import type { OptRun, OptRunStatus, OptServer } from './types';

type Manifests = Awaited<ReturnType<typeof optApi.manifests>>;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function formatMoment(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function brandOf(endpoint: string | undefined): string {
  const key = (endpoint ?? '').replace(/\/+$/, '');
  if (!key) return 'custom';
  return MODEL_SOURCES.find(item => item.endpoint && item.endpoint.replace(/\/+$/, '') === key)?.id ?? 'custom';
}

const STATUS_TONE: Record<OptRunStatus, string> = {
  RUNNING: 'info', INTERRUPTED: 'warn', SUCCEEDED: 'ok', FAILED: 'bad', UNKNOWN: 'warn',
};

/** 单次运行：运行信息、进度、实时输出，以及中断 / 继续 / 核对操作。 */
export function OptRunDetail({ id }: { id: string }) {
  const [run, setRun] = useState<OptRun | null>(null);
  const [servers, setServers] = useState<OptServer[]>([]);
  const [manifests, setManifests] = useState<Manifests | undefined>(undefined);
  const [manifestError, setManifestError] = useState('');
  const [output, setOutput] = useState(emptyTerminal);
  const [reconnecting, setReconnecting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [retry, setRetry] = useState(0);
  const [streamVersion, setStreamVersion] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [showLog, setShowLog] = useState(false);

  useEffect(() => {
    let active = true;
    setLoadError('');
    void optApi.get(id).then(result => { if (active) setRun(result.run); })
      .catch(failure => { if (active) setLoadError(message(failure)); });
    void optApi.servers().then(result => { if (active) setServers(result.servers); }).catch(() => {});
    return () => { active = false; };
  }, [id, retry]);

  const stage = run?.status;
  const terminal = !!run && run.status !== 'RUNNING' && run.status !== 'UNKNOWN';
  const watchOutput = !!run && (!terminal || showLog);
  useEffect(() => {
    if (!id || !stage) return;
    let active = true;
    setManifestError('');
    void optApi.manifests(id).then(result => { if (active) setManifests(result); })
      .catch(failure => { if (active) setManifestError(message(failure)); });
    return () => { active = false; };
  }, [id, stage, retry]);

  useEffect(() => {
    if (!watchOutput) {
      setOutput(emptyTerminal);
      setReconnecting(false);
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let remoteAttempt = '';
    let offset = 0;
    let tail = true;
    let finished = false;
    let waitingUnknown = false;
    let terminal = new TerminalBuffer();
    async function connect() {
      try {
        await optApi.stream(id, remoteAttempt, offset, controller.signal, event => {
          if (controller.signal.aborted) return;
          if (event.run.status !== 'UNKNOWN') tail = false;
          waitingUnknown = event.run.status === 'UNKNOWN';
          if (remoteAttempt && event.attempt !== remoteAttempt) {
            terminal = new TerminalBuffer();
            setOutput(emptyTerminal);
          }
          if (event.output) setOutput(terminal.write(event.output));
          offset = event.offset;
          remoteAttempt = event.attempt;
          setRun(event.run);
          if (event.run.status !== 'RUNNING') setStopping(false);
          setReconnecting(false);
          finished = event.run.status !== 'RUNNING' && event.run.status !== 'UNKNOWN' && !event.more;
        }, tail);
      } catch (failure) {
        if ([401, 403, 404].includes((failure as { status?: number }).status ?? 0)) return;
      }
      if (!controller.signal.aborted && !finished) {
        setReconnecting(!waitingUnknown);
        timer = setTimeout(() => void connect(), 1500);
      }
    }
    setOutput(emptyTerminal);
    void connect();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [id, streamVersion, watchOutput]);

  async function perform(operation: string, work: () => Promise<void>) {
    if (busy) return;
    setBusy(operation);
    setError('');
    try { await work(); }
    catch (failure) { setError(message(failure)); }
    finally { setBusy(''); }
  }

  const interrupt = () => {
    setConfirming(false);
    void perform('interrupt', async () => {
      const result = await optApi.action(id, 'interrupt');
      setRun(result.run);
      setStopping(result.run.status === 'RUNNING');
    });
  };

  const resume = () => {
    void perform('resume', async () => {
      const result = await optApi.action(id, 'resume');
      setRun(result.run);
      setStopping(false);
      setStreamVersion(value => value + 1);
    });
  };

  const reconcile = () => {
    void perform('reconcile', async () => {
      const result = await optApi.action(id, 'reconcile');
      setRun(result.run);
      setStreamVersion(value => value + 1);
    });
  };

  const back = <a className="link" href={optRunPath('records')}><Icon name="back" size={16} />返回记录</a>;

  if (!run) return <section className="panel">
    <div className="heading"><h2><Icon name="terminal" />运行详情</h2>{back}</div>
    <div className="body optrun-empty">
      {loadError ? <><Feedback text={loadError} bad /><button type="button" onClick={() => setRetry(value => value + 1)}>重新读取</button></>
        : <p role="status">正在读取运行记录…</p>}
    </div>
  </section>;

  const status = optStatus[run.status];
  const server = servers.find(item => item.id === run.machine);
  const remainingCount = manifests?.remaining?.count ?? 0;
  const loadingRemaining = run.status === 'INTERRUPTED' && manifests === undefined && !manifestError;
  const canResume = run.status === 'INTERRUPTED' && remainingCount > 0;
  const numa = run.numa_node !== null ? String(run.numa_node) : run.numa_mode === 'AUTO' ? '自动' : '—';
  const percent = run.function_count > 0 ? Math.round(run.done_count / run.function_count * 100) : null;
  const hint = run.status === 'RUNNING' ? (stopping ? '正在等待服务器确认中断…' : '离开页面后任务仍在服务器上运行。')
    : run.status === 'INTERRUPTED'
      ? loadingRemaining ? '正在读取服务器上的剩余清单…'
        : canResume ? '继续将读取服务器上的剩余清单。'
        : (manifestError || manifests?.warning || '服务器上没有本次中断的剩余清单，请新建优化。')
    : run.status === 'UNKNOWN' ? '服务器状态未确认，请核对原运行。'
    : run.status === 'SUCCEEDED' ? '运行已完成。'
    : run.error || '运行失败，可查看历史运行日志。';
  const action = run.status === 'RUNNING'
    ? <button type="button" className="danger" disabled={!!busy || stopping} onClick={() => setConfirming(true)}>
        <Icon name="pause" size={18} />{stopping ? '等待进程停止' : '中断运行'}
      </button>
    : canResume
      ? <button type="button" className="primary large" disabled={!!busy || loadingRemaining} onClick={resume}>
          <Icon name="play" className="icon-fill" size={17} />继续（剩余清单）
        </button>
    : run.status === 'UNKNOWN'
      ? <button type="button" className="primary" disabled={!!busy} onClick={reconcile}><Icon name="reload" size={17} />核对运行</button>
      : null;
  const logEmpty = run.status === 'RUNNING' ? '等待服务器输出…' : '服务器未返回可显示的运行输出。';
  const remainingFunctions = Math.max(0, run.function_count - run.done_count);
  const endedTitle = run.status === 'INTERRUPTED' ? '运行已中断' : run.status === 'FAILED' ? '运行失败' : '运行已完成';
  const endedIcon = run.status === 'INTERRUPTED' ? 'pause' : run.status === 'FAILED' ? 'report' : 'check';
  const endedMessage = run.status === 'INTERRUPTED'
    ? `已处理 ${run.done_count} / ${run.function_count} 个函数，剩余 ${remainingFunctions} 个。已完成的进度会保留。`
    : run.status === 'FAILED'
      ? `本次已处理 ${run.done_count} / ${run.function_count} 个函数。`
      : `本次优化已处理 ${run.done_count} / ${run.function_count} 个函数。`;
  return <>
    <section className="panel">
      <div className="heading">
        <h2><Icon name="terminal" /><span title={run.id}>运行 {run.id.slice(0, 8)}</span>
          <span className={'tag ' + STATUS_TONE[run.status]}>{status.text}</span></h2>
        {back}
      </div>
      <div className="pad stack">
        <div className="runInfo">
          <span><Icon name="server" size={18} />{server?.name ?? run.machine}</span>
          {run.source_branch && <span><Icon name="branch" size={18} />{run.source_branch}</span>}
          <span><img className="run-info-model-icon" src={brandIcon(brandOf(run.model_base_url))} alt="" />{run.model_name.replace(/^openai\//, '')}</span>
          <span><Icon name="chip" size={18} />NUMA {numa}</span>
        </div>
        <div>
          <div className="progress-title">函数进度 <b>{run.done_count} / {run.function_count}</b>{percent !== null && <small>· {percent}%</small>}</div>
          <progress className="big" aria-label="函数进度" value={run.done_count} max={Math.max(1, run.function_count)} />
        </div>
        {run.error && <div className="notice warn" role="alert"><Icon name="notice" size={18} /><span>{run.error}</span></div>}
        {run.status === 'INTERRUPTED' && manifests?.warning && <div className="notice" role="status"><Icon name="notice" size={18} /><span>{manifests.warning}</span></div>}
        {error && <Feedback text={error} bad />}
        {terminal && <div className={'run-summary ' + STATUS_TONE[run.status]}>
          <div className="run-summary-icon"><Icon name={endedIcon} size={20} /></div>
          <div className="run-summary-copy">
            <strong>{endedTitle}</strong>
            <p>{endedMessage}</p>
          </div>
          <div className="run-summary-stats">
            <div><span>已处理</span><b>{run.done_count}</b></div>
            <div><span>剩余</span><b>{remainingFunctions}</b></div>
            <div><span>{run.status === 'INTERRUPTED' ? '中断时间' : '结束时间'}</span><b>{formatMoment(run.update_time)}</b></div>
          </div>
          <button type="button" className="button" onClick={() => setShowLog(value => !value)}>
            <Icon name="terminal" size={17} />{showLog ? '收起运行日志' : '查看历史运行日志'}
          </button>
        </div>}
        {(!terminal || showLog) && <RunTerminal output={output} status={status.text} id={run.id} reconnecting={reconnecting}
          running={run.status === 'RUNNING'} title={terminal ? '历史运行输出' : '运行输出'} empty={logEmpty} />}
      </div>
      <footer>
        <span>{hint}</span>
        <div className="actions">
          <a className="button" href={optRunPath('new')}><Icon name="plus" size={17} />新建优化</a>
          {action}
        </div>
      </footer>
    </section>
    {confirming && <Modal title="中断本次优化？" onClose={() => setConfirming(false)}
      footer={<><button type="button" onClick={() => setConfirming(false)}>取消</button>
        <button type="button" className="danger" disabled={!!busy} onClick={interrupt}><Icon name="pause" size={17} />确认中断</button></>}>
      <p>保留已处理的进度，后续可以使用剩余清单继续。</p>
    </Modal>}
  </>;
}
