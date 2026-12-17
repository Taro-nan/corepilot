import React, { useEffect, useRef, useState } from 'react';
import type { UserIdentity } from '../../../src/contracts/auth';
import { Brand, Feedback } from '../components';
import { LoginPage, type AuthNotice } from './LoginPage';
import { authApi, isSessionError, nextSession, SESSION_EXPIRED } from './session';

interface SessionState {
  user: UserIdentity | null;
  connecting: boolean;
  error?: string;
}

function authPath(): 'login' | 'register' | null {
  if (location.pathname === '/register' || location.hash === '#/register') return 'register';
  if (location.pathname === '/login' || location.hash === '#/login') return 'login';
  return null;
}

export function AuthGate({ children }: { children: (user: UserIdentity, signedOut: (text: string) => void) => React.ReactNode }) {
  const [state, setState] = useState<SessionState>({ user: null, connecting: true });
  const [view, setView] = useState(() => authPath() ?? 'login');
  const [email, setEmail] = useState('');
  const [notice, setNotice] = useState<AuthNotice | undefined>();
  const [retry, setRetry] = useState(0);
  const currentUser = useRef<UserIdentity | null>(null);
  const revision = useRef(0);
  const destination = useRef(authPath() ? '' : location.hash);

  function replaceAuthPage(screen: 'login' | 'register') {
    history.replaceState(null, '', '/' + screen);
    setView(screen);
  }

  function signedIn(user: UserIdentity) {
    revision.current++;
    nextSession();
    currentUser.current = user;
    if (authPath()) history.replaceState(null, '', '/' + destination.current);
    destination.current = '';
    setNotice(undefined);
    setState({ user, connecting: false });
  }

  function signedOut(text: string, bad = false) {
    revision.current++;
    nextSession();
    if (currentUser.current) setEmail(currentUser.current.email);
    currentUser.current = null;
    destination.current = '';
    setNotice({ text, bad });
    replaceAuthPage('login');
    setState({ user: null, connecting: false });
  }

  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    const expired = (event: Event) => {
      if (!currentUser.current) return;
      const error = (event as CustomEvent<{ code: string; message: string }>).detail;
      signedOut(error.code === 'ACCOUNT_DISABLED' ? error.message : '登录状态已失效，请重新登录。', true);
    };
    async function probe(initial: boolean) {
      if (pending || (!initial && !currentUser.current)) return;
      pending = true;
      const requested = revision.current;
      try {
        const found = await authApi.me(controller.signal);
        if (controller.signal.aborted || requested !== revision.current) return;
        const old = currentUser.current;
        if (old?.id !== found.id) signedIn(found);
        else if (old.role !== found.role || old.email !== found.email) {
          currentUser.current = found;
          setState({ user: found, connecting: false });
        }
      } catch (error) {
        if (controller.signal.aborted || requested !== revision.current) return;
        if (isSessionError(error)) {
          if (currentUser.current) expired(new CustomEvent(SESSION_EXPIRED, { detail: error }));
          else {
            const disabled = (error as { code?: string }).code === 'ACCOUNT_DISABLED';
            if (disabled) setNotice({ text: (error as Error).message, bad: true });
            replaceAuthPage(disabled ? 'login' : authPath() ?? 'login');
            setState({ user: null, connecting: false });
          }
        } else if (initial) setState({ user: null, connecting: false, error: (error as Error).message });
      } finally { pending = false; }
    }
    const focus = () => { void probe(false); };
    const navigation = () => {
      if (currentUser.current) {
        if (authPath()) history.replaceState(null, '', '/');
      } else replaceAuthPage(authPath() ?? 'login');
    };
    window.addEventListener(SESSION_EXPIRED, expired);
    window.addEventListener('focus', focus);
    window.addEventListener('popstate', navigation);
    const timer = window.setInterval(focus, 5000);
    void probe(true);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener(SESSION_EXPIRED, expired);
      window.removeEventListener('focus', focus);
      window.removeEventListener('popstate', navigation);
    };
  }, [retry]);

  useEffect(() => {
    document.title = state.user || state.connecting || state.error ? 'Phyopt · 性能工程工作台'
      : `${view === 'login' ? '登录工作台' : '注册账号'} · Phyopt`;
  }, [state.user, state.connecting, state.error, view]);

  if (state.connecting || state.error) return <div className="boot"><Brand />
    {state.error ? <><Feedback text={state.error} bad /><button onClick={() => { setState({ user: null, connecting: true }); setRetry(n => n + 1); }}>重新连接</button></>
      : <p role="status">正在连接 Phyopt…</p>}
  </div>;
  if (state.user) return children(state.user, signedOut);
  return <LoginPage key={view} screen={view} email={email} notice={notice} onLogin={signedIn}
    onNavigate={(screen, value) => { setEmail(value); setNotice(undefined); replaceAuthPage(screen); }}
    onRegister={value => { setEmail(value); setNotice({ text: '注册成功，请使用新账号登录。' }); replaceAuthPage('login'); }} />;
}
