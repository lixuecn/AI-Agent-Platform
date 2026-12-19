import { randomBytes } from 'node:crypto';
import type { Response } from 'express';
import { CSRF_COOKIE, SESSION_COOKIE } from '@agent-studio/contracts';

/** 设置会话与 CSRF Cookie（02 REQ-002.01）：sid HttpOnly；csrf_token 可被前端读取。 */
export function setAuthCookies(
  res: Response,
  token: string,
  expiresAt: Date,
  secure: boolean,
): void {
  const common = { sameSite: 'lax' as const, secure, path: '/', expires: expiresAt };
  res.cookie(SESSION_COOKIE, token, { ...common, httpOnly: true });
  res.cookie(CSRF_COOKIE, randomBytes(32).toString('hex'), { ...common, httpOnly: false });
}

export function clearAuthCookies(res: Response, secure: boolean): void {
  const common = { sameSite: 'lax' as const, secure, path: '/' };
  res.clearCookie(SESSION_COOKIE, { ...common, httpOnly: true });
  res.clearCookie(CSRF_COOKIE, { ...common, httpOnly: false });
}
