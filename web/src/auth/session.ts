import type { RegisteredUser, UserIdentity, UserRole, UserSummary, UserUpdate } from '../../../src/contracts/auth';

export const SESSION_EXPIRED = 'phyopt-session-expired';
let sessionVersion = 0;

export function nextSession(): void { sessionVersion++; }

export function isSessionError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === 'UNAUTHENTICATED' || code === 'ACCOUNT_DISABLED';
}

export const sessionFetch: typeof fetch = async (input, init) => {
  const version = sessionVersion;
  const response = await fetch(input, init);
  if (response.status !== 401 && response.status !== 403) return response;
  const pathname = new URL(response.url || (input instanceof Request ? input.url : input), location.href).pathname;
  if (['/v1/auth/login', '/v1/auth/register', '/v1/auth/me', '/v1/health'].includes(pathname)) return response;
  const body = await response.clone().json().catch(() => null);
  if (version === sessionVersion && isSessionError(body?.error)) {
    window.dispatchEvent(new CustomEvent(SESSION_EXPIRED, { detail: body.error }));
  }
  return response;
};

async function authRequest<T>(route: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(15_000);
  let response: Response;
  try {
    response = await sessionFetch('/v1/auth' + route, { method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error('无法连接工作台，请检查服务后重试。');
  }
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw Object.assign(new Error(result?.error?.message ?? '工作台返回异常，请稍后重试。'),
    { code: result?.error?.code, status: response.status });
  return result as T;
}

export const authApi = {
  me: (signal: AbortSignal) => authRequest<UserIdentity>('/me', 'GET', undefined, signal),
  login: (email: string, password: string) => authRequest<{ user: UserIdentity }>('/login', 'POST', { email, password }),
  register: (email: string, password: string) => authRequest<{ user: RegisteredUser }>('/register', 'POST', { email, ...(password ? { password } : {}) }),
  logout: () => authRequest<{ ok: true }>('/logout', 'POST'),
  changePassword: (old_password: string, new_password: string) => authRequest<{ ok: true }>('/change-password', 'POST', { old_password, new_password }),
  users: (signal: AbortSignal) => authRequest<{ users: UserSummary[] }>('/users', 'GET', undefined, signal),
  create: (email: string, role: UserRole, password: string) => authRequest<{ user: UserSummary }>('/users', 'POST', { email, role, ...(password ? { password } : {}) }),
  update: (id: string, change: UserUpdate) => authRequest<{ user: UserSummary }>('/users/' + encodeURIComponent(id), 'PATCH', change),
};
