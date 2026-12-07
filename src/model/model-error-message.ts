/** Translate actionable provider errors without exposing request bodies or credentials. */
export function modelErrorMessage(message: string): string {
  if (/insufficient[_\s-]*balance|余额不足/i.test(message)) return '模型服务返回余额不足（HTTP 402），请检查模型服务账户余额；原任务和草稿已保留。';
  return message;
}
