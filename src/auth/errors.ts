const errors = {
  INVALID_EMAIL: [400, '请使用 姓名拼音+工号@phytium.com.cn 的格式'],
  EMAIL_EXISTS: [409, '该邮箱已注册'],
  INVALID_CREDENTIALS: [401, '邮箱或密码不正确'],
  ACCOUNT_DISABLED: [403, '账号已禁用，请联系管理员'],
  UNAUTHENTICATED: [401, '请登录工作台'],
  FORBIDDEN: [403, '仅管理员可以访问用户管理'],
  INVALID_OLD_PASSWORD: [400, '原密码不正确'],
  PASSWORD_UNCHANGED: [400, '新密码不能与原密码相同'],
  PROTECTED_ACCOUNT: [400, 'root 和当前管理员均不可禁用或降级'],
  USER_NOT_FOUND: [404, '该账号已不存在'],
} as const;

export class AuthError extends Error {
  readonly statusCode: number;

  constructor(readonly code: keyof typeof errors) {
    super(errors[code][1]);
    this.name = 'AuthError';
    this.statusCode = errors[code][0];
  }
}
