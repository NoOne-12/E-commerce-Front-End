import type { CookieOptions, Response } from 'express';
import { env } from '../config/env.js';

export const REFRESH_COOKIE_NAME = 'cara_rt';
export const CSRF_COOKIE_NAME = 'csrf_sid';
export const AUTH_COOKIE_PATH = '/api/v1/auth';

export const GUEST_CART_COOKIE_NAME = 'cara_gc';
export const CART_CSRF_COOKIE_NAME = 'cara_cart_csrf';
export const CART_COOKIE_PATH = '/api/v1/cart';

export interface AuthCookiePolicy {
  secure?: boolean;
  sameSite?: 'lax' | 'strict' | 'none';
  domain?: string;
}

function resolveCookiePolicy(
  policy?: AuthCookiePolicy,
  path: string = AUTH_COOKIE_PATH,
): Required<Pick<CookieOptions, 'httpOnly' | 'secure' | 'sameSite' | 'path'>> & { domain?: string } {
  const domain = policy?.domain ?? env.COOKIE_DOMAIN;
  return {
    httpOnly: true,
    secure: policy?.secure ?? env.COOKIE_SECURE,
    sameSite: policy?.sameSite ?? env.COOKIE_SAME_SITE,
    path,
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

export function setGuestCartCookie(
  res: Response,
  rawGuestToken: string,
  policy?: AuthCookiePolicy,
): void {
  const maxAge = env.GUEST_CART_TTL_DAYS * 24 * 60 * 60 * 1000;
  res.cookie(GUEST_CART_COOKIE_NAME, rawGuestToken, {
    ...resolveCookiePolicy(policy, CART_COOKIE_PATH),
    maxAge,
  });
}

export function clearGuestCartCookie(res: Response, policy?: AuthCookiePolicy): void {
  res.clearCookie(GUEST_CART_COOKIE_NAME, resolveCookiePolicy(policy, CART_COOKIE_PATH));
}

export function setCartCsrfCookie(
  res: Response,
  cartCsrfSessionId: string,
  policy?: AuthCookiePolicy,
): void {
  const maxAge = env.GUEST_CART_TTL_DAYS * 24 * 60 * 60 * 1000;
  res.cookie(CART_CSRF_COOKIE_NAME, cartCsrfSessionId, {
    ...resolveCookiePolicy(policy, CART_COOKIE_PATH),
    maxAge,
  });
}

export function clearCartCsrfCookie(res: Response, policy?: AuthCookiePolicy): void {
  res.clearCookie(CART_CSRF_COOKIE_NAME, resolveCookiePolicy(policy, CART_COOKIE_PATH));
}
