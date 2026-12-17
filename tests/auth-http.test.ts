import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AuthService } from '../src/auth/service.js';
import { SqliteTaskStore } from '../src/storage/sqlite-task-store.js';
import { startWebFixture } from './web-fixture.js';

test('HTTP accounts enforce browser identity, role and state before business routes', async () => {
  const fixture = await startWebFixture();
  const auth = (route: string, method = 'GET', body?: unknown, cookie?: string, headers: Record<string, string> = {}) =>
    fetch(fixture.url + route, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(cookie ? { cookie } : {}), ...headers,
    } });
  async function code(response: Promise<Response> | Response, status: number, expected: string) {
    const received = await response;
    assert.equal(received.status, status, expected);
    assert.equal((await received.json()).error.code, expected);
  }
  async function login(email: string, password: string) {
    const response = await auth('/v1/auth/login', 'POST', { email, password });
    assert.equal(response.status, 200);
    const value = response.headers.get('set-cookie')!;
    assert.match(value, /^phyopt_session=[a-f0-9-]+\.[a-f0-9]+; HttpOnly; SameSite=Lax; Path=\/$/);
    const { user } = await response.json();
    assert.deepEqual(Object.keys(user).sort(), ['email', 'id', 'role']);
    return { user, cookie: value.split(';')[0] };
  }
  try {
    assert.equal((await auth('/v1/health')).status, 200);
    await code(auth('/v1/testing-tasks'), 401, 'UNAUTHENTICATED');
    await code(auth('/v1/testing-tasks', 'GET', undefined, undefined, { 'x-phyopt-control-guard': '1' }), 401, 'UNAUTHENTICATED');
    const bearer = { authorization: 'Bearer ' + fixture.token };
    assert.equal((await auth('/v1/testing-tasks', 'GET', undefined, undefined, bearer)).status, 200);
    await code(auth('/v1/auth/users', 'GET', undefined, undefined, bearer), 401, 'UNAUTHENTICATED');
    await code(auth('/v1/auth/login', 'POST', { email: 'root', password: 'root' }, undefined, { origin: 'https://other.invalid' }), 403, 'INVALID_ORIGIN');
    await code(auth('/v1/auth/login', 'POST', { email: 'root', password: 'incorrect' }), 401, 'INVALID_CREDENTIALS');
    await code(auth('/v1/auth/register', 'POST', { email: 'root' }), 400, 'INVALID_EMAIL');
    await code(auth('/v1/auth/register', 'POST', { email: 'li@phytium.com.cn' }), 400, 'INVALID_EMAIL');
    const root = await login('ROOT', 'root');
    await code(auth('/v1/auth/me', 'GET', undefined, root.cookie + '0'), 401, 'UNAUTHENTICATED');
    const email = 'lijing123@phytium.com.cn';
    const register = await auth('/v1/auth/register', 'POST', { email: ' LIJING123@Phytium.com.cn ', role: 'ADMIN' });
    assert.equal(register.status, 201);
    assert.equal(register.headers.get('set-cookie'), null);
    const { user: registered } = await register.json();
    assert.deepEqual(registered, { id: registered.id, email, role: 'USER', status: 'ACTIVE' });
    await code(auth('/v1/auth/register', 'POST', { email }), 409, 'EMAIL_EXISTS');
    const ordinary = await login(email, '123456');
    await code(auth('/v1/auth/users', 'GET', undefined, ordinary.cookie), 403, 'FORBIDDEN');
    await code(auth('/v1/auth/users', 'POST', { email: 'other123@phytium.com.cn' }, ordinary.cookie), 403, 'FORBIDDEN');
    const rootPath = '/v1/auth/users/' + root.user.id;
    const userPath = '/v1/auth/users/' + ordinary.user.id;
    await code(auth(rootPath, 'PATCH', { status: 'DISABLED' }, root.cookie), 400, 'PROTECTED_ACCOUNT');
    await code(auth(rootPath, 'PATCH', { role: 'USER' }, root.cookie), 400, 'PROTECTED_ACCOUNT');
    await code(auth(rootPath, 'DELETE', undefined, root.cookie), 404, 'NOT_FOUND');
    await code(auth(userPath, 'PATCH', { role: 'ADMIN', status: 'ACTIVE' }, root.cookie), 400, 'INVALID_ARGUMENT');
    assert.equal((await auth(userPath, 'PATCH', { role: 'ADMIN' }, root.cookie)).status, 200);
    assert.equal((await (await auth('/v1/auth/me', 'GET', undefined, ordinary.cookie)).json()).role, 'ADMIN');
    await code(auth(userPath, 'PATCH', { role: 'USER' }, ordinary.cookie), 400, 'PROTECTED_ACCOUNT');
    assert.equal((await auth(userPath, 'PATCH', { role: 'USER' }, root.cookie)).status, 200);
    await code(auth('/v1/auth/users', 'GET', undefined, ordinary.cookie), 403, 'FORBIDDEN');

    const before = await (await auth('/v1/auth/users', 'GET', undefined, root.cookie)).json();
    const previously = before.users.find((row: { id: string }) => row.id === ordinary.user.id);
    assert.deepEqual(Object.keys(previously).sort(), ['email', 'id', 'login_at', 'role', 'status', 'update_time']);
    assert.ok(previously.login_at);
    assert.equal((await auth(userPath, 'PATCH', { status: 'DISABLED' }, root.cookie)).status, 200);
    await code(auth('/v1/testing-tasks', 'GET', undefined, ordinary.cookie), 403, 'ACCOUNT_DISABLED');
    await code(auth('/v1/auth/login', 'POST', { email, password: '123456' }), 403, 'ACCOUNT_DISABLED');
    assert.equal((await auth(userPath, 'PATCH', { status: 'ACTIVE' }, root.cookie)).status, 200);
    await code(auth('/v1/auth/change-password', 'POST', { old_password: 'wrong', new_password: 'x' }, ordinary.cookie), 400, 'INVALID_OLD_PASSWORD');
    await code(auth('/v1/auth/change-password', 'POST', { old_password: '123456', new_password: '123456' }, ordinary.cookie), 400, 'PASSWORD_UNCHANGED');
    const changes = await Promise.all(['x', 'y'].map(new_password =>
      auth('/v1/auth/change-password', 'POST', { old_password: '123456', new_password }, ordinary.cookie)));
    assert.deepEqual(changes.map(response => response.status).sort(), [200, 401]);
    assert.match(changes.find(response => response.ok)!.headers.get('set-cookie')!, /Max-Age=0/);
    await code(auth('/v1/testing-tasks', 'GET', undefined, ordinary.cookie), 401, 'UNAUTHENTICATED');
    const changed = await login(email, changes[0].ok ? 'x' : 'y');
    const reset = await auth(userPath, 'PATCH', { reset_password: true }, root.cookie);
    assert.equal(reset.status, 200);
    assert.notEqual((await reset.json()).user.login_at, null);
    await code(auth('/v1/auth/me', 'GET', undefined, changed.cookie), 401, 'UNAUTHENTICATED');
    const restored = await login(email, '123456');
    assert.equal((await auth('/v1/testing-tasks', 'GET', undefined, restored.cookie)).status, 200);
    const logout = await auth('/v1/auth/logout', 'POST', undefined, restored.cookie);
    assert.match(logout.headers.get('set-cookie')!, /^phyopt_session=;.*Max-Age=0/);
  } finally { await fixture.close(); }
});

test('accounts migrate an existing SQLite file and a persisted signing key preserves sessions across reopen', { timeout: 20_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'phyopt-auth-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filename = path.join(root, 'control.sqlite');
  const old = new DatabaseSync(filename);
  old.exec("CREATE TABLE existing_data (value TEXT); INSERT INTO existing_data VALUES ('preserved')");
  old.close();
  const store = new SqliteTaskStore(filename);
  store.init();
  const initial = await AuthService.open(store, root);
  const signed = await initial.login('root', 'root');
  await initial.changePassword(signed.session, 'root', 'updated');
  const updated = await initial.login('root', 'updated');
  store.close();
  const restartedStore = new SqliteTaskStore(filename);
  try {
    restartedStore.init();
    const restarted = await AuthService.open(restartedStore, root);
    assert.deepEqual(restarted.authenticate(updated.session), updated.user);
    await assert.rejects(restarted.login('root', 'root'), { code: 'INVALID_CREDENTIALS' });
    assert.equal(restarted.listUsers(updated.session).length, 1);
    assert.ok(fs.existsSync(path.join(root, 'auth-secret')));
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(root, 'auth-secret')).mode & 0o777, 0o600);
    const inspect = new DatabaseSync(filename, { readOnly: true });
    try {
      assert.equal(inspect.prepare('SELECT value FROM existing_data').get()?.value, 'preserved');
      assert.deepEqual(inspect.prepare('PRAGMA table_info(users)').all().map(column => column.name),
        ['id', 'email', 'role', 'status', 'password_hash', 'login_at', 'update_time']);
      assert.match(String(inspect.prepare('SELECT password_hash FROM users').get()?.password_hash), /^scrypt\$16384\$8\$1\$[a-f0-9]{32}\$[a-f0-9]{128}$/);
    } finally { inspect.close(); }
  } finally { restartedStore.close(); }
});
