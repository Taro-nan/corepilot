import React, { useRef, useState } from 'react';
import { INITIAL_PASSWORD, type UserIdentity } from '../../../src/contracts/auth';
import { Feedback, Icon, Modal } from '../components';
import { AuthField } from './AuthField';
import { authApi } from './session';

export interface AuthNotice { text: string; bad?: boolean }
type Screen = 'login' | 'register';

export function LoginPage({ screen, email: prefilled, notice, onNavigate, onLogin, onRegister }: {
  screen: Screen; email: string; notice?: AuthNotice; onNavigate: (screen: Screen, email: string) => void;
  onLogin: (user: UserIdentity) => void; onRegister: (email: string) => void;
}) {
  const [email, setEmail] = useState(prefilled);
  const [password, setPassword] = useState('');
  const [help, setHelp] = useState<'help' | 'forgot' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; field?: 'email' | 'password' }>();
  const emailInput = useRef<HTMLInputElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const registering = screen === 'register';
  const target = registering ? 'login' : 'register';
  const heading = registering ? '注册账号' : '登录工作台';

  function showError(text: string, field?: 'email' | 'password') {
    setError({ text, field });
    if (field) (field === 'email' ? emailInput : passwordInput).current?.focus();
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    const account = email.trim();
    if (!account) { showError('请输入工作邮箱。', 'email'); return; }
    setError(undefined);
    setBusy(true);
    try {
      if (registering) onRegister((await authApi.register(account, password)).user.email);
      else onLogin((await authApi.login(account, password)).user);
    } catch (failure) {
      const { code, message } = failure as Error & { code?: string };
      showError(message, code === 'INVALID_EMAIL' || code === 'EMAIL_EXISTS' || code === 'ACCOUNT_DISABLED' ? 'email'
        : code === 'INVALID_CREDENTIALS' ? 'password' : undefined);
    } finally { setBusy(false); }
  }

  function moveHighlight(event: React.PointerEvent<HTMLElement>) {
    if (event.pointerType === 'touch' || !window.matchMedia('(prefers-reduced-motion: no-preference)').matches) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width;
    const y = (event.clientY - bounds.top) / bounds.height;
    event.currentTarget.style.setProperty('--glint-x', `${22 + 58 * x}%`);
    event.currentTarget.style.setProperty('--glint-y', `${49 + 28 * y}%`);
    event.currentTarget.dataset.lit = '';
  }

  return <div className="auth-page">
    <main className="auth-main">
      <aside className="auth-art" aria-label="飞腾 CPU 性能优化工作台" onPointerMove={moveHighlight}
        onPointerLeave={event => { delete event.currentTarget.dataset.lit; }}
        onPointerCancel={event => { delete event.currentTarget.dataset.lit; }}>
        <div className="auth-art-copy">
          <p className="auth-phytium"><b>Phytium</b><span>飞腾</span></p>
          <p className="auth-art-title">CPU 性能优化</p>
          <p className="auth-art-subtitle" lang="en">Phytium CPU Optimization Workbench</p>
        </div>
        <div className="auth-art-footer"><span><Icon name="code" size={19} />源码优化</span><span><Icon name="check" size={19} />独立测试</span><span><Icon name="compare" size={19} />精度对比</span></div>
      </aside>
      <section className="auth-side" aria-labelledby="auth-title">
        <header className="auth-header"><span>{registering ? '账号注册' : '账号登录'}</span>
          <button className="auth-help" type="button" onClick={() => setHelp('help')}><Icon name="help" size={22} />登录帮助</button>
        </header>
        <div className="auth-form-wrap">
        <h1 id="auth-title">{heading}</h1>
        <p className="auth-intro">{registering ? '请使用飞腾工作邮箱注册' : '使用飞腾工作邮箱'}</p>
        {notice && <Feedback text={notice.text} bad={notice.bad} />}
        <form className="auth-form" onSubmit={e => void submit(e)} noValidate aria-busy={busy}>
          <AuthField label={registering ? '工作邮箱' : '账号'} type={registering ? 'email' : 'text'} value={email} autoComplete="username"
            placeholder={registering ? '例如 linyu1006@phytium.com.cn' : '输入工作邮箱'}
            help={registering ? '邮箱格式为姓名拼音+工号@phytium.com.cn' : undefined}
            inputRef={emailInput} error={error?.field === 'email' ? error.text : undefined} onChange={value => { setEmail(value); setError(undefined); }} />
          <AuthField label="密码" type="password" value={password} onChange={value => { setPassword(value); setError(undefined); }}
            placeholder={registering ? '设置密码' : '输入密码'} autoComplete={registering ? 'new-password' : 'current-password'}
            help={registering ? `留空时使用初始密码 ${INITIAL_PASSWORD}。` : undefined}
            extra={registering ? <small>选填</small> : <button type="button" className="text-btn" onClick={() => setHelp('forgot')}>忘记密码？</button>}
            inputRef={passwordInput} error={error?.field === 'password' ? error.text : undefined} />
          {error && !error.field && <Feedback text={error.text} bad />}
          <button className="primary auth-submit" type="submit" disabled={busy}>{busy ? '正在提交…' : registering ? '注册账号' : '进入工作台'}<Icon name="forward" size={22} /></button>
        </form>
        <p className="auth-switch">{registering ? '已有账号？' : '还没有账号？'} <a href={'/' + target} onClick={e => { e.preventDefault(); onNavigate(target, email); }}>{registering ? '返回登录' : '注册账号'}</a></p>
        </div>
      </section>
    </main>
    {help && <Modal title={help === 'forgot' ? '忘记密码' : '登录帮助'} onClose={() => setHelp(null)}
      footer={<button className="primary" onClick={() => setHelp(null)}>返回表单</button>}>
      {help === 'help' && <p>使用姓名拼音和工号组成的飞腾工作邮箱。没有账号时可以先注册。</p>}
      <p>忘记密码时，请联系工作台管理员重置密码。重置后使用初始密码 <code>{INITIAL_PASSWORD}</code> 登录。</p>
    </Modal>}
  </div>;
}
