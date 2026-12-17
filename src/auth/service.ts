import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { INITIAL_PASSWORD, type RegisteredUser, type UserIdentity, type UserRole, type UserSummary, type UserUpdate } from '../contracts/auth.js';
import { loadOrCreatePrivateSecret } from '../storage/private-secret.js';
import type { UserRecord, UserStore } from '../storage/user-store.js';
import { AuthError } from './errors.js';
import { hashPassword, verifyPassword } from './password.js';

const workEmail = /^[a-z]+[0-9]+@phytium\.com\.cn$/;
const tokenFormat = /^([a-f0-9-]{36})\.([a-f0-9]{64})$/;
const comparableHash = 'scrypt$16384$8$1$' + '0'.repeat(32) + '$' + '0'.repeat(128);
const now = () => new Date().toISOString();
const normalizeEmail = (email: string) => email.trim().toLowerCase();
const identity = ({ id, email, role }: UserRecord): UserIdentity => ({ id, email, role });
const summary = (user: UserRecord): UserSummary => ({ ...identity(user), status: user.status, login_at: user.login_at, update_time: user.update_time });

export class AuthService {
  private constructor(private readonly users: UserStore, private readonly secret: Buffer) {}

  static async open(store: { users: UserStore }, dataDir: string, configured?: string): Promise<AuthService> {
    const secret = configured ? Buffer.from(configured, 'utf8')
      : Buffer.from(loadOrCreatePrivateSecret(path.join(dataDir, 'auth-secret')), 'hex');
    const service = new AuthService(store.users, secret);
    if (!store.users.byEmail('root')) store.users.insert(await service.newUser('root', 'ADMIN', 'root'));
    return service;
  }

  private async newUser(email: string, role: UserRole, password: string): Promise<UserRecord> {
    const password_hash = await hashPassword(password);
    return { id: randomUUID(), email, role, status: 'ACTIVE', password_hash, login_at: null, update_time: now() };
  }

  private signature(user: UserRecord): Buffer {
    return createHmac('sha256', this.secret).update(user.id + ':' + user.password_hash).digest();
  }

  private sessionUser(session?: string): UserRecord {
    const match = tokenFormat.exec(session ?? '');
    const user = match && this.users.byId(match[1]);
    if (!user || !match || !timingSafeEqual(Buffer.from(match[2], 'hex'), this.signature(user))) throw new AuthError('UNAUTHENTICATED');
    if (user.status !== 'ACTIVE') throw new AuthError('ACCOUNT_DISABLED');
    return user;
  }

  authenticate(session?: string): UserIdentity { return identity(this.sessionUser(session)); }

  private admin(session: string): UserRecord {
    const user = this.sessionUser(session);
    if (user.role !== 'ADMIN') throw new AuthError('FORBIDDEN');
    return user;
  }

  async register(email: string, password = INITIAL_PASSWORD): Promise<RegisteredUser> {
    const user = await this.validUser(email, 'USER', password);
    this.insert(user);
    return { ...identity(user), status: user.status };
  }

  private validUser(email: string, role: UserRole, password: string): Promise<UserRecord> {
    const normalized = normalizeEmail(email);
    if (!workEmail.test(normalized)) throw new AuthError('INVALID_EMAIL');
    if (this.users.byEmail(normalized)) throw new AuthError('EMAIL_EXISTS');
    return this.newUser(normalized, role, password);
  }

  private insert(user: UserRecord): void {
    if (!this.users.insert(user)) throw new AuthError('EMAIL_EXISTS');
  }

  async login(email: string, password: string): Promise<{ user: UserIdentity; session: string }> {
    const initial = this.users.byEmail(normalizeEmail(email));
    const matches = await verifyPassword(password, initial?.password_hash ?? comparableHash);
    if (!initial || !matches) throw new AuthError('INVALID_CREDENTIALS');
    return this.users.transaction(() => {
      const current = this.users.byId(initial.id);
      if (!current || current.password_hash !== initial.password_hash) throw new AuthError('INVALID_CREDENTIALS');
      if (current.status !== 'ACTIVE') throw new AuthError('ACCOUNT_DISABLED');
      const time = now();
      this.users.update({ ...current, login_at: time, update_time: time });
      return { user: identity(current), session: current.id + '.' + this.signature(current).toString('hex') };
    });
  }

  async changePassword(session: string, oldPassword: string, newPassword: string): Promise<void> {
    const initial = this.sessionUser(session);
    if (!await verifyPassword(oldPassword, initial.password_hash)) throw new AuthError('INVALID_OLD_PASSWORD');
    if (newPassword === oldPassword) throw new AuthError('PASSWORD_UNCHANGED');
    const password_hash = await hashPassword(newPassword);
    this.users.transaction(() => {
      const current = this.sessionUser(session);
      this.users.update({ ...current, password_hash, update_time: now() });
    });
  }

  listUsers(session: string): UserSummary[] {
    this.admin(session);
    return this.users.list();
  }

  async createUser(session: string, email: string, role: UserRole = 'USER', password = INITIAL_PASSWORD): Promise<UserSummary> {
    this.admin(session);
    const user = await this.validUser(email, role, password);
    return this.users.transaction(() => {
      this.admin(session);
      this.insert(user);
      return summary(user);
    });
  }

  async updateUser(session: string, id: string, change: UserUpdate): Promise<UserSummary> {
    this.admin(session);
    const resetHash = 'reset_password' in change ? await hashPassword(INITIAL_PASSWORD) : undefined;
    return this.users.transaction(() => {
      const admin = this.admin(session);
      const user = this.users.byId(id);
      if (!user) throw new AuthError('USER_NOT_FOUND');
      if ((user.email === 'root' || user.id === admin.id)
        && (('role' in change && change.role === 'USER') || ('status' in change && change.status === 'DISABLED'))) {
        throw new AuthError('PROTECTED_ACCOUNT');
      }
      if ('role' in change) user.role = change.role;
      if ('status' in change) user.status = change.status;
      if (resetHash) user.password_hash = resetHash;
      user.update_time = now();
      this.users.update(user);
      return summary(user);
    });
  }
}
