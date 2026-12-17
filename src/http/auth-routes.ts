import type http from 'node:http';
import { AuthError } from '../auth/errors.js';
import type { AuthService } from '../auth/service.js';
import { ApiError } from '../core/api-error.js';
import type { UserRole, UserUpdate } from '../contracts/auth.js';
import { checkRequestOrigin, hasServerToken } from './access.js';
import { readJson, sendJson } from './json.js';

const cookieName = 'phyopt_session';

function sessionCookie(req: http.IncomingMessage): string | undefined {
  const prefix = cookieName + '=';
  return req.headers.cookie?.split(';').map(part => part.trim())
    .find(part => part.startsWith(prefix))?.slice(prefix.length);
}

function setSession(req: http.IncomingMessage, res: http.ServerResponse, session?: string): void {
  const secure = req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie', cookieName + '=' + (session ?? '') + '; HttpOnly; SameSite=Lax; Path=/'
    + (session === undefined ? '; Max-Age=0' : '') + (secure ? '; Secure' : ''));
}

function stringField(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== 'string') throw new ApiError(400, 'INVALID_ARGUMENT', key + ' 必须是字符串。');
  return value;
}

function emailField(body: Record<string, unknown>): string {
  if (typeof body.email !== 'string') throw new AuthError('INVALID_EMAIL');
  return body.email;
}

function roleField(value: unknown): UserRole {
  if (value === 'ADMIN' || value === 'USER') return value;
  throw new ApiError(400, 'INVALID_ARGUMENT', '请选择有效的角色。');
}

function parseUpdate(body: Record<string, unknown>): UserUpdate {
  if (Object.keys(body).length === 1) {
    if ('role' in body) return { role: roleField(body.role) };
    if (body.status === 'ACTIVE' || body.status === 'DISABLED') return { status: body.status };
    if (body.reset_password === true) return { reset_password: true };
  }
  throw new ApiError(400, 'INVALID_ARGUMENT', '每次只能提交角色、状态或密码重置中的一项。');
}

/** The task API receives an already authorized request. Account routes always need a browser identity. */
export async function authRoutes(req: http.IncomingMessage, res: http.ServerResponse, pathname: string,
  auth: AuthService, serverToken?: string): Promise<boolean> {
  const method = req.method ?? 'GET';
  checkRequestOrigin(req);
  if (method === 'GET' && pathname === '/v1/health') return false;
  const authPath = pathname === '/v1/auth' || pathname.startsWith('/v1/auth/');
  if (!authPath) {
    if (pathname !== '/v1' && !pathname.startsWith('/v1/')) return false;
    if (!hasServerToken(req, serverToken)) Object.assign(req, { auth: auth.authenticate(sessionCookie(req)) });
    return false;
  }
  if (method === 'POST' && pathname === '/v1/auth/register') {
    const body = await readJson(req);
    const user = await auth.register(emailField(body), body.password === undefined ? undefined : stringField(body, 'password'));
    sendJson(res, 201, { user });
    return true;
  }
  if (method === 'POST' && pathname === '/v1/auth/login') {
    const body = await readJson(req);
    if (typeof body.email !== 'string' || typeof body.password !== 'string') throw new AuthError('INVALID_CREDENTIALS');
    const { user, session } = await auth.login(body.email, body.password);
    setSession(req, res, session);
    sendJson(res, 200, { user });
    return true;
  }

  const session = sessionCookie(req) ?? '';
  const user = auth.authenticate(session);
  Object.assign(req, { auth: user });
  if (method === 'GET' && pathname === '/v1/auth/me') sendJson(res, 200, user);
  else if (method === 'POST' && pathname === '/v1/auth/logout') {
    setSession(req, res);
    sendJson(res, 200, { ok: true });
  } else if (method === 'POST' && pathname === '/v1/auth/change-password') {
    const body = await readJson(req);
    await auth.changePassword(session, stringField(body, 'old_password'), stringField(body, 'new_password'));
    setSession(req, res);
    sendJson(res, 200, { ok: true });
  } else if (pathname === '/v1/auth/users' || pathname.startsWith('/v1/auth/users/')) {
    if (user.role !== 'ADMIN') throw new AuthError('FORBIDDEN');
    const match = /^\/v1\/auth\/users\/([a-f0-9-]{36})$/.exec(pathname);
    if (method === 'GET' && pathname === '/v1/auth/users') sendJson(res, 200, { users: auth.listUsers(session) });
    else if (method === 'POST' && pathname === '/v1/auth/users') {
      const body = await readJson(req);
      const created = await auth.createUser(session, emailField(body), body.role === undefined ? undefined : roleField(body.role),
        body.password === undefined ? undefined : stringField(body, 'password'));
      sendJson(res, 201, { user: created });
    } else if (method === 'PATCH' && match) {
      const change = parseUpdate(await readJson(req));
      const changed = await auth.updateUser(session, match[1], change);
      if (changed.id === user.id && 'reset_password' in change) setSession(req, res);
      sendJson(res, 200, { user: changed });
    } else throw new ApiError(404, 'NOT_FOUND', '用户管理接口不存在。');
  } else throw new ApiError(404, 'NOT_FOUND', '认证接口不存在。');
  return true;
}
