import type { CookieOptions, Response } from 'express';
import { env } from '../config/env.js';

export const REFRESH_COOKIE_NAME = 'cara_rt';
export const CSRF_COOKIE_NAME = 'csrf_sid';
export const AUTH_COOKIE_PATH = '/api/v1/auth';

export interface AuthCookiePolicy {
  secure?: boolean;
  sameSite?: 'lax' | 'strict' | 'none';
  domain?: string;
}

function resolveCookiePolicy(policy?: AuthCookiePolicy): Required<Pick<CookieOptions, 'httpOnly' | 'secure' | 'sameSite' | 'path'>> & { domain?: string } {
  const domain = policy?.domain ?? env.COOKIE_DOMAIN;
  return {
    httpOnly: true,
    secure: policy?.secure ?? env.COOKIE_SECURE,
    sameSite: policy?.sameSite ?? env.COOKIE_SAME_SITE,
    path: AUTH_COOKIE_PATH,
    ...(domain ? { domain } : {}),
  };
}

export function setRefreshCookie(
  res: Response,
  rawRefreshToken: string,
  policy?: AuthCookiePolicy,
): void {
  const maxAge = env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000;
  res.cookie(REFRESH_COOKIE_NAME, rawRefreshToken, {
    ...resolveCookiePolicy(policy),
    maxAge,
  });
}

export function clearRefreshCookie(res: Response, policy?: AuthCookiePolicy): void {
  res.clearCookie(REFRESH_COOKIE_NAME, resolveCookiePolicy(policy));
}

export function setPreAuthCsrfCookie(
  res: Response,
  anonId: string,
  policy?: AuthCookiePolicy,
): void {
  res.cookie(CSRF_COOKIE_NAME, anonId, {
    ...resolveCookiePolicy(policy),
    maxAge: 3600 * 1000,
  });
}

export function clearPreAuthCsrfCookie(res: Response, policy?: AuthCookiePolicy): void {
  res.clearCookie(CSRF_COOKIE_NAME, resolveCookiePolicy(policy));
}
