import type http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { ApiError } from '../core/api-error.js';

export function checkRequestOrigin(req: http.IncomingMessage): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method ?? 'GET') || !req.headers.origin) return;
  let origin: URL;
  try { origin = new URL(req.headers.origin); }
  catch { throw new ApiError(403, 'INVALID_ORIGIN', '请求来源无效。'); }
  if (!['http:', 'https:'].includes(origin.protocol) || origin.host !== req.headers.host) {
    throw new ApiError(403, 'INVALID_ORIGIN', '跨来源请求不能修改工作台数据。');
  }
}

export function hasServerToken(req: http.IncomingMessage, expected: string | undefined): boolean {
  const provided = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1];
  if (!provided || !expected) return false;
  const digest = (token: string) => createHash('sha256').update(token).digest();
  return timingSafeEqual(digest(provided), digest(expected));
}
