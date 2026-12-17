export type UserRole = 'ADMIN' | 'USER';
export type UserStatus = 'ACTIVE' | 'DISABLED';

export interface UserIdentity {
  id: string;
  email: string;
  role: UserRole;
}

export interface RegisteredUser extends UserIdentity {
  status: UserStatus;
}

export interface UserSummary extends RegisteredUser {
  login_at: string | null;
  update_time: string;
}

export type UserUpdate = { role: UserRole } | { status: UserStatus } | { reset_password: true };

export const INITIAL_PASSWORD = '123456';
