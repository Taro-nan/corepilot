import React, { useEffect, useRef, useState } from 'react';
import type { UserIdentity, UserRole } from '../../../src/contracts/auth';
import { Feedback, Icon, Modal } from '../components';
import { AuthField } from './AuthField';
import { authApi } from './session';

export function roleLabel(role: UserRole): string { return role === 'ADMIN' ? '管理员' : '普通用户'; }
export function AccountAvatar({ email }: { email: string }) {
  const hue = Array.from(email).reduce((total, char) => total + char.charCodeAt(0), 0) % 5;
  return <span className="account-avatar" data-tone={email === 'root' ? 'root' : hue} aria-hidden="true">{email === 'root' ? 'R' : email.slice(0, 2).toUpperCase()}</span>;
}

export function AccountMenu({ user, logout, beforeChange, signedOut }: {
  user: UserIdentity; logout: () => Promise<void>; beforeChange: () => boolean; signedOut: (text: string) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [changing, setChanging] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => { if (!menu.current?.contains(event.target as Node)) setOpen(false); };
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setOpen(false); trigger.current?.focus(); }
    };
    window.addEventListener('pointerdown', outside);
    window.addEventListener('focusin', outside);
    window.addEventListener('keydown', keydown);
    return () => {
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('focusin', outside);
      window.removeEventListener('keydown', keydown);
    };
  }, [open]);

  return <div className="account-menu" ref={menu}>
    <button className="account-trigger" ref={trigger} type="button" aria-label="账号菜单" aria-expanded={open}
      aria-controls="account-actions" onClick={() => setOpen(!open)}>
      <AccountAvatar email={user.email} /><span className="account-trigger-label"><strong>{user.email.split('@')[0]}</strong><small>{roleLabel(user.role)}</small></span><Icon name="down" size={15} />
    </button>
    <div id="account-actions" className="account-actions" hidden={!open}>
      <div className="account-summary"><strong>{user.email}</strong><small>{roleLabel(user.role)}</small></div>
      <button onClick={() => { if (beforeChange()) { setOpen(false); setChanging(true); } }}><Icon name="key" size={17} />修改密码</button>
      <button disabled={loggingOut} onClick={() => {
        setLoggingOut(true);
        void logout().finally(() => setLoggingOut(false));
      }}><Icon name="logout" size={17} />退出登录</button>
    </div>
    {changing && <ChangePassword close={() => setChanging(false)} returnFocus={trigger.current} signedOut={signedOut} />}
  </div>;
}

function ChangePassword({ close, returnFocus, signedOut }: { close: () => void; returnFocus: HTMLElement | null; signedOut: (text: string) => void }) {
  const [previous, setPrevious] = useState('');
  const [next, setNext] = useState('');
  const [error, setError] = useState<{ text: string; field?: 'old' | 'new' }>();
  const [busy, setBusy] = useState(false);
  const form = React.useId();

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await authApi.changePassword(previous, next);
      signedOut('密码已修改，请使用新密码重新登录。');
    } catch (failure) {
      const { code, message } = failure as Error & { code?: string };
      setError({ text: message, field: code === 'INVALID_OLD_PASSWORD' ? 'old' : code === 'PASSWORD_UNCHANGED' ? 'new' : undefined });
    } finally { setBusy(false); }
  }

  return <Modal title="修改密码" className="account-dialog" returnFocus={returnFocus} onClose={() => { if (!busy) close(); }}
    footer={<><button type="button" disabled={busy} onClick={close}>取消</button><button className="primary" type="submit" form={form} disabled={busy || !previous || !next}>保存新密码</button></>}>
    <form id={form} className="account-form" onSubmit={e => void save(e)}>
      <AuthField type="password" label="原密码" value={previous} onChange={value => { setPrevious(value); setError(undefined); }} autoComplete="current-password" error={error?.field === 'old' ? error.text : undefined} />
      <AuthField type="password" label="新密码" value={next} onChange={value => { setNext(value); setError(undefined); }} autoComplete="new-password" error={error?.field === 'new' ? error.text : undefined} />
      <p className="account-info"><Icon name="shield" size={16} />保存后，当前账号在所有设备上都需要重新登录。</p>
      {error && !error.field && <Feedback text={error.text} bad />}
    </form>
  </Modal>;
}
