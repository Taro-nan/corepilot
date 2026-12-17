import React, { useEffect, useMemo, useState } from 'react';
import { Feedback, Icon, Modal } from '../components';
import { machinesApi, type Machine, type MachineDraft } from './api';
import './machines.css';

const empty: MachineDraft = { name: '', kind: 'SSH', workspace_root: '', host: '', port: 22, username: '', identity_file: '' };
const gb = (bytes: number | null) => bytes ? Math.round(bytes / 1024 / 1024 / 1024) + ' GB' : '—';
const hostLine = (machine: Machine) => machine.kind === 'LOCAL' ? '本机连接' : `${machine.username ?? '—'}@${machine.host ?? '—'}:${machine.port ?? 22}`;
const STATUS: Record<string, { text: string; tone: string }> = { ONLINE: { text: '在线', tone: 'ok' }, OFFLINE: { text: '离线', tone: 'bad' }, UNKNOWN: { text: '未检测', tone: 'quiet' } };
const when = (value: string | null) => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '尚未检测';

export function MachineAdmin({ isAdmin }: { isAdmin: boolean }) {
  const [machines, setMachines] = useState<Machine[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [draft, setDraft] = useState<MachineDraft | null>(null);
  const [editing, setEditing] = useState<Machine | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [formError, setFormError] = useState('');

  async function load() {
    try {
      const result = await machinesApi.list();
      setMachines(result.machines);
      setSelectedId(current => current || result.machines[0]?.machine_id || '');
      setError('');
    } catch (failure) { setError((failure as Error).message); }
  }
  useEffect(() => { void load(); }, []);

  const shown = useMemo(() => {
    const term = query.trim().toLowerCase();
    return machines.filter(machine => {
      const matches = !term || [machine.name, machine.host ?? '', machine.username ?? '', machine.machine_id].join(' ').toLowerCase().includes(term);
      const status = machine.enabled ? machine.status : 'DISABLED';
      const passes = filter === 'all' ? true : filter === 'online' ? status === 'ONLINE' : filter === 'offline' ? status === 'OFFLINE' || status === 'UNKNOWN' : status === 'DISABLED';
      return matches && passes;
    });
  }, [machines, query, filter]);

  const selected = shown.find(machine => machine.machine_id === selectedId) ?? shown[0] ?? null;
  const online = machines.filter(machine => machine.enabled && machine.status === 'ONLINE').length;

  function openAdd() {
    setEditing(null); setDraft({ ...empty }); setFormError(''); setError(''); setNotice('');
  }
  function openEdit(machine: Machine) {
    setEditing(machine);
    setDraft({ name: machine.name, kind: machine.kind, workspace_root: machine.workspace_root, host: machine.host ?? '', port: machine.port ?? 22, username: machine.username ?? '', identity_file: machine.identity_file ?? '' });
    setFormError(''); setError(''); setNotice('');
  }
  function closeForm() { if (!busy) { setDraft(null); setEditing(null); } }

  async function submit() {
    if (!draft) return;
    if (!draft.name.trim() || !draft.workspace_root.trim()) { setFormError('请填写机器名称和工作目录。'); return; }
    if (draft.kind === 'SSH' && (!draft.host?.trim() || !draft.username?.trim())) { setFormError('请填写主机地址和用户名。'); return; }
    setBusy('save'); setFormError('');
    try {
      if (editing) {
        await machinesApi.update(editing.machine_id, draft);
        setNotice('已保存并重新检测。');
      } else {
        await machinesApi.create(draft);
        setNotice('检测通过，机器已登记。');
      }
      setDraft(null); setEditing(null); await load();
    } catch (failure) { setFormError((failure as Error).message); }
    finally { setBusy(''); }
  }

  async function check(machine: Machine) {
    setBusy('check'); setError(''); setNotice('');
    try {
      await machinesApi.check(machine.machine_id);
      setNotice('连接检测完成。');
      await load();
    } catch (failure) { setError((failure as Error).message); await load(); }
    finally { setBusy(''); }
  }

  async function toggle(machine: Machine) {
    setBusy('toggle'); setError(''); setNotice('');
    try {
      await machinesApi.toggle(machine.machine_id, !machine.enabled);
      setNotice(machine.enabled ? '机器已停用。' : '机器已启用。');
      await load();
    } catch (failure) { setError((failure as Error).message); }
    finally { setBusy(''); }
  }

  return <div className="mach-v2">
    <div className="page-head">
      <div className="row"><h1>执行机器</h1></div>
      {isAdmin && <button type="button" className="primary" onClick={openAdd}><Icon name="plus" size={17} />注册机器</button>}
    </div>
    {error && <Feedback text={error} bad />}
    {notice && <Feedback text={notice} />}
    <div className="tools">
      <label className="search"><Icon name="search" size={18} />
        <input type="search" aria-label="搜索机器名称或主机" placeholder="搜索机器名称或主机" value={query} onChange={event => setQuery(event.target.value)} />
      </label>
      <span className="select mach-filter">
        <select aria-label="筛选状态" value={filter} onChange={event => setFilter(event.target.value)}>
          <option value="all">全部状态</option><option value="online">在线</option><option value="offline">离线</option><option value="disabled">已停用</option>
        </select><Icon name="down" size={16} />
      </span>
      <div className="grow" />
      <small className="mach-count">{online} 台在线 / 共 {machines.length} 台</small>
    </div>
    {shown.length === 0
      ? <section className="panel"><div className="empty"><Icon name="server" size={28} /><b>{machines.length ? '没有符合条件的机器' : '还没有登记机器'}</b><span>{machines.length ? '换个筛选条件试试。' : (isAdmin ? '点击「注册机器」登记 Runner 与执行环境。' : '请联系管理员登记执行机器。')}</span></div></section>
      : <div className="split machines">
        <section className="panel">
          <div className="heading"><h2><Icon name="server" />已登记机器 <span className="count">{shown.length}</span></h2><small>{shown.length} 台</small></div>
          <div className="machine-list">
            {shown.map(machine => {
              const status = !machine.enabled ? { text: '已停用', tone: 'quiet' } : STATUS[machine.status] ?? STATUS.UNKNOWN;
              return <button type="button" key={machine.machine_id} aria-pressed={machine.machine_id === selected?.machine_id}
                className={machine.machine_id === selected?.machine_id ? 'selected' : ''} onClick={() => setSelectedId(machine.machine_id)}>
                <span className="tile" aria-hidden="true"><Icon name={machine.kind === 'LOCAL' ? 'screen' : 'server'} size={22} /></span>
                <span className="grow">
                  <b>{machine.name}</b>
                  <small>{hostLine(machine)}</small>
                </span>
                <span className={'tag ' + status.tone}>{status.text}</span>
              </button>;
            })}
          </div>
        </section>
        {selected && <section className="panel inspect">
          <div className="rack-head">
            <div><h2>{selected.name}</h2><p><span className={'tag ' + (selected.enabled ? (STATUS[selected.status]?.tone ?? 'quiet') : 'quiet')}>{selected.enabled ? (STATUS[selected.status]?.text ?? '未检测') : '已停用'}</span>{selected.kind === 'LOCAL' ? '本机连接' : 'SSH 连接'}</p></div>
            <div className="rack-art" aria-hidden="true"><Icon name={selected.kind === 'LOCAL' ? 'screen' : 'server'} size={92} /></div>
          </div>
          <div className="hardware">
            {[['CPU 架构', selected.architecture ?? '—'], ['逻辑核心', selected.cpu_cores != null ? String(selected.cpu_cores) : '—'], ['内存', gb(selected.memory_bytes)], ['连接方式', selected.kind === 'LOCAL' ? '本机' : 'SSH']].map(([label, value]) =>
              <div key={label}><small>{label}</small><b>{value}</b></div>)}
          </div>
          <div className="pad">
            <dl className="params">
              <div>连接地址<span>{hostLine(selected)}</span></div>
              <div>工作目录<span>{selected.workspace_root}</span></div>
              <div>最近检测<span>{when(selected.checked_at)}</span></div>
              {selected.check_error && <div>检测错误<span className="mach-error">{selected.check_error}</span></div>}
            </dl>
            {!selected.enabled && <p className="notice">已停用，无法选择此机器启动新任务。</p>}
            {selected.enabled && selected.status === 'UNKNOWN' && <p className="notice">该机器需要检测后才能用于任务。</p>}
            {selected.enabled && selected.status === 'OFFLINE' && <p className="notice warn">连接超时，请检查网络和 SSH 配置。</p>}
          </div>
          {isAdmin && <footer>
            <button type="button" className="negative" disabled={!!busy} onClick={() => void toggle(selected)}><Icon name={selected.enabled ? 'pause' : 'play'} size={16} />{selected.enabled ? '停用机器' : '启用机器'}</button>
            <div className="row">
              <button type="button" disabled={!!busy} onClick={() => openEdit(selected)}><Icon name="edit" size={16} />编辑</button>
              <button type="button" className="primary" disabled={!!busy || !selected.enabled} onClick={() => void check(selected)}><Icon name="pulse" size={17} />{busy === 'check' ? '检测中…' : '检测连接'}</button>
            </div>
          </footer>}
        </section>}
      </div>}

    {draft && <Modal title={editing ? '编辑机器' : '注册机器'} onClose={closeForm}
      footer={<>
        <button type="button" onClick={closeForm} disabled={!!busy}>取消</button>
        <button type="button" className="primary" disabled={!!busy} onClick={() => void submit()}>{busy === 'save' ? '检测中…' : editing ? '重新检测并保存' : '检测并保存'}</button>
      </>}>
      <div className="mach-form">
        <label className="mach-field"><span>连接方式</span><span className="mach-select">
          <select aria-label="连接方式" value={draft.kind} disabled={!!busy} onChange={event => setDraft(current => current && ({ ...current, kind: event.target.value as MachineDraft['kind'] }))}>
            <option value="SSH">SSH</option><option value="LOCAL">本机</option>
          </select><Icon name="down" size={16} />
        </span></label>
        <label className="mach-field"><span>机器名称</span>
          <input value={draft.name} disabled={!!busy} onChange={event => setDraft(current => current && ({ ...current, name: event.target.value }))} placeholder="例如 飞腾 S5000C" /></label>
        {draft.kind === 'SSH' && <>
          <div className="mach-pair">
            <label className="mach-field"><span>主机地址</span>
              <input value={draft.host ?? ''} disabled={!!busy} onChange={event => setDraft(current => current && ({ ...current, host: event.target.value }))} placeholder="10.31.31.69" /></label>
            <label className="mach-field"><span>端口</span>
              <input type="number" min={1} max={65535} value={draft.port ?? 22} disabled={!!busy} onChange={event => setDraft(current => current && ({ ...current, port: Number(event.target.value) }))} /></label>
          </div>
          <label className="mach-field"><span>用户名</span>
            <input value={draft.username ?? ''} disabled={!!busy} onChange={event => setDraft(current => current && ({ ...current, username: event.target.value }))} placeholder="chenmn" /></label>
          <label className="mach-field"><span>私钥路径</span>
            <input value={draft.identity_file ?? ''} disabled={!!busy} onChange={event => setDraft(current => current && ({ ...current, identity_file: event.target.value }))} placeholder="C:/Users/me/.ssh/id_ed25519" /></label>
        </>}
        <label className="mach-field"><span>工作目录</span>
          <input value={draft.workspace_root} disabled={!!busy} onChange={event => setDraft(current => current && ({ ...current, workspace_root: event.target.value }))} placeholder="/home/chenmn/phyopt-runner/workspace" /></label>
        <p className="mach-hint">保存时会先检测连接；检测不通过不会登记或保存。</p>
        {formError && <Feedback text={formError} bad />}
      </div>
    </Modal>}
  </div>;
}
