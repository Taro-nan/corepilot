import React, { useEffect, useId, useState } from 'react';
import { INITIAL_PASSWORD, type UserIdentity, type UserRole, type UserStatus, type UserSummary, type UserUpdate } from '../../../src/contracts/auth';
import { Feedback, Icon, Modal } from '../components';
import { AccountAvatar, roleLabel } from './AccountMenu';
import { AuthField } from './AuthField';
import { authApi } from './session';

const dateTime = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const statusLabel = (status: UserStatus) => status === 'ACTIVE' ? '已启用' : '已禁用';
type Editor = { kind: 'new' } | { kind: 'manage'; record: UserSummary };

function sorted(rows: UserSummary[]): UserSummary[] {
  return [...rows].sort((a, b) => Number(b.email === 'root') - Number(a.email === 'root') || a.email.localeCompare(b.email));
}

function Identity({ record, current }: { record: UserSummary; current?: UserIdentity }) {
  const detail = [record.email === 'root' && '系统账号', record.id === current?.id && '当前账号'].filter(Boolean).join(' · ');
  return <div className="users-identity"><AccountAvatar email={record.email} /><span><strong>{record.email}</strong>{detail && <small>{detail}</small>}</span></div>;
}

export function UserManagement({ user, onBack, signedOut }: { user: UserIdentity; onBack: () => void; signedOut: (notice: string) => void }) {
  const [rows, setRows] = useState<UserSummary[] | null>(null);
  const [error, setError] = useState<{ message: string; code?: string }>();
  const [notice, setNotice] = useState('');
  const [search, setSearch] = useState('');
  const [role, setRole] = useState('');
  const [status, setStatus] = useState('');
  const [editor, setEditor] = useState<Editor | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (user.role !== 'ADMIN') return;
    const controller = new AbortController();
    setError(undefined);
    void authApi.users(controller.signal).then(result => { if (!controller.signal.aborted) setRows(sorted(result.users)); })
      .catch(failure => { if (!controller.signal.aborted) setError(failure); });
    return () => controller.abort();
  }, [user.role, reload]);

  if (user.role !== 'ADMIN' || error?.code === 'FORBIDDEN') {
    return <div className="page-heading"><div><h1>访问受限</h1><p>只有管理员可以查看用户管理。</p><button onClick={onBack}>返回项目概览</button></div></div>;
  }

  const accounts = rows ?? [];
  const filtered = accounts.filter(account => account.email.includes(search.trim().toLowerCase())
    && (!role || role === account.role) && (!status || status === account.status));
  const enabled = accounts.filter(account => account.status === 'ACTIVE').length;
  const metrics = [
    { label: '全部用户', value: accounts.length, icon: 'users', tone: 'blue' },
    { label: '已启用', value: enabled, icon: 'check', tone: 'green' },
    { label: '已禁用', value: accounts.length - enabled, icon: 'lock', tone: 'slate' },
    { label: '管理员', value: accounts.filter(account => account.role === 'ADMIN').length, icon: 'shield', tone: 'violet' },
  ];
  const clear = () => { setSearch(''); setRole(''); setStatus(''); };
  function completed(record: UserSummary, message: string) {
    setRows(previous => sorted([...(previous ?? []).filter(row => row.id !== record.id), record]));
    if (editor?.kind === 'new') clear();
    setEditor(null);
    setNotice(message);
  }

  return <section className="users-page">
    <div className="page-heading"><div><h1>用户管理</h1></div>
      <button className="primary" disabled={!rows || !!error} onClick={() => setEditor({ kind: 'new' })}><Icon name="plus" size={17} />新建用户</button>
    </div>
    {notice && <Feedback text={notice} />}
    {error && <div className="users-retry"><Feedback text={error.message} bad /><button onClick={() => setReload(n => n + 1)}>重新读取用户</button></div>}
    {!rows && !error && <p role="status">正在读取用户列表…</p>}
    {rows && !error && <>
      <dl className="users-metrics">{metrics.map(item => <div key={item.label}><div><dt>{item.label}</dt><dd>{item.value}</dd></div>
        <span className="users-metric-icon" data-tone={item.tone}><Icon name={item.icon} size={20} /></span></div>)}</dl>
      <section className="panel users-panel" aria-label="用户列表">
        <div className="panel-head users-panel-head"><h2>用户列表</h2><div className="users-filters">
          <label className="users-search"><Icon name="search" size={16} /><input type="search" aria-label="搜索账号" placeholder="搜索账号" value={search} onChange={event => setSearch(event.target.value)} /></label>
          <select aria-label="筛选角色" value={role} onChange={event => setRole(event.target.value)}><option value="">全部角色</option><option value="ADMIN">管理员</option><option value="USER">普通用户</option></select>
          <select aria-label="筛选状态" value={status} onChange={event => setStatus(event.target.value)}><option value="">全部状态</option><option value="ACTIVE">已启用</option><option value="DISABLED">已禁用</option></select>
        </div></div>
        {filtered.length ? <div className="table-scroll"><table className="users-table">
          <thead><tr>{['账号', '角色', '状态', '最近登录', '更新时间', '操作'].map(column => <th scope="col" key={column}>{column}</th>)}</tr></thead>
          <tbody>{filtered.map(record => <tr key={record.id}>
            <td><Identity record={record} current={user} /></td>
            <td><span className={record.role === 'ADMIN' ? 'users-admin' : 'users-role'}><Icon name={record.role === 'ADMIN' ? 'shield' : 'user'} size={14} />{roleLabel(record.role)}</span></td>
            <td><span className="users-state" data-status={record.status}>{statusLabel(record.status)}</span></td>
            <td data-column="最近登录">{record.login_at ? <time dateTime={record.login_at}>{dateTime.format(new Date(record.login_at))}</time> : <span className="muted">尚未登录</span>}</td>
            <td data-column="更新时间"><time dateTime={record.update_time}>{dateTime.format(new Date(record.update_time))}</time></td>
            <td><button className="text-btn" aria-label={'管理 ' + record.email} onClick={() => setEditor({ kind: 'manage', record })}>管理<Icon name="arrow" size={13} /></button></td>
          </tr>)}</tbody></table></div> : <div className="users-empty"><p>没有匹配的用户</p><button className="text-btn" onClick={clear}>清除筛选</button></div>}
        <p className="users-total" role="status">显示 {filtered.length} / {accounts.length} 个账号</p>
      </section>
    </>}
    {editor?.kind === 'new' && <NewUser close={() => setEditor(null)} completed={completed} />}
    {editor?.kind === 'manage' && <ManageUser record={editor.record} current={user}
      close={() => setEditor(null)} completed={completed} signedOut={signedOut} />}
  </section>;
}

function RoleSelect({ value, onChange, disabled, id }: { value: UserRole; onChange: (value: UserRole) => void; disabled?: boolean; id: string }) {
  return <select id={id} disabled={disabled} value={value} onChange={event => onChange(event.target.value as UserRole)}>
    <option value="USER">普通用户</option><option value="ADMIN">管理员</option>
  </select>;
}

function NewUser({ close, completed }: { close: () => void; completed: (record: UserSummary, message: string) => void }) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<UserRole>('USER');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<{ message: string; code?: string }>();
  const [busy, setBusy] = useState(false);
  const id = useId();
  const fieldError = error && ['INVALID_EMAIL', 'EMAIL_EXISTS'].includes(error.code ?? '');
  async function create(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError(undefined);
    setBusy(true);
    try {
      const { user } = await authApi.create(email, role, password);
      completed(user, '已创建 ' + user.email + '。');
    } catch (failure) { setError(failure as Error); }
    finally { setBusy(false); }
  }
  return <Modal title="新建用户" className="account-dialog" onClose={() => { if (!busy) close(); }}
    footer={<><button onClick={close} disabled={busy}>取消</button><button type="submit" form={id} className="primary" disabled={busy}>创建用户</button></>}>
    <form id={id} className="account-form" onSubmit={e => void create(e)} noValidate>
      <AuthField label="工作邮箱" type="email" value={email} onChange={v => { setEmail(v); setError(undefined); }} placeholder="姓名拼音+工号@phytium.com.cn" error={fieldError ? error?.message : undefined} />
      <div className="auth-field"><label htmlFor={id + '-role'}>角色</label><RoleSelect id={id + '-role'} value={role} onChange={setRole} /></div>
      <AuthField label="初始密码" type="password" value={password} onChange={setPassword} autoComplete="new-password" placeholder={'留空使用 ' + INITIAL_PASSWORD} />
      {error && !fieldError && <Feedback text={error.message} bad />}
    </form>
  </Modal>;
}

function ManageUser({ record, current, close, completed, signedOut }: {
  record: UserSummary; current: UserIdentity; close: () => void;
  completed: (record: UserSummary, message: string) => void; signedOut: (notice: string) => void;
}) {
  const [role, setRole] = useState(record.role);
  const [confirm, setConfirm] = useState<'status' | 'reset' | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const roleId = useId();
  const isSelf = current.id === record.id;
  const protectedAccount = isSelf || record.email === 'root';
  const active = record.status === 'ACTIVE';
  const statusAction = active ? '禁用账号' : '启用账号';
  const title = confirm === 'reset' ? '重置密码' : confirm === 'status' ? statusAction : '管理用户';

  async function update(change: UserUpdate, success: string) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await authApi.update(record.id, change);
      if ('reset_password' in change && isSelf) signedOut('密码已重置，请使用初始密码重新登录。');
      else completed(result.user, record.email + ' · ' + success);
    } catch (failure) { setError((failure as Error).message); }
    finally { setBusy(false); }
  }

  return <Modal title={title} className="account-dialog" onClose={() => { if (!busy) close(); }}
    footer={confirm ? <><button disabled={busy} onClick={() => { setConfirm(null); setError(''); }}>返回</button>
      <button className={confirm === 'reset' || active ? 'auth-danger' : 'primary'} disabled={busy} onClick={() => void (confirm === 'reset'
        ? update({ reset_password: true }, '密码已重置，旧会话已失效')
        : update({ status: active ? 'DISABLED' : 'ACTIVE' }, active ? '账号已禁用' : '账号已启用'))}>确认{title}</button></> : undefined}>
    <div className="account-form">
      <div className="managed-identity"><Identity record={record} current={current} /></div>
      {confirm ? <p>{confirm === 'reset' ? `密码将恢复为 ${INITIAL_PASSWORD}，此账号在所有设备上都需要重新登录。`
        : active ? '账号禁用后，使用该账号的请求将被拒绝。恢复启用后可以重新登录。' : '启用后，该用户可以使用原密码登录工作台。'}</p> : <>
        {protectedAccount && <p className="account-info"><Icon name="shield" size={16} />{record.email === 'root' ? 'root 是受保护的系统账号。' : '这是你正在使用的管理员账号。'}账号需保留管理员角色和启用状态。</p>}
        <div className="auth-field"><label htmlFor={roleId}>账号角色</label><div className="managed-role"><RoleSelect id={roleId} value={role} onChange={setRole} disabled={busy || protectedAccount} />
          <button disabled={busy || protectedAccount || role === record.role} onClick={() => void update({ role }, '角色已更新为' + roleLabel(role))}>保存角色</button></div></div>
        <div className="managed-setting"><div><strong>账号状态</strong><p>{active ? '此账号已启用，可以登录。' : '此账号已禁用，无法登录。'}</p></div>
          <button className={active ? 'auth-caution' : undefined} disabled={busy || protectedAccount} onClick={() => { setError(''); setConfirm('status'); }}>{statusAction}</button></div>
        <div className="managed-setting"><div><strong>登录密码</strong><p>恢复初始密码并清空登录状态。</p></div>
          <button disabled={busy} onClick={() => { setError(''); setConfirm('reset'); }}>重置密码</button></div>
      </>}
      {error && <Feedback text={error} bad />}
    </div>
  </Modal>;
}
