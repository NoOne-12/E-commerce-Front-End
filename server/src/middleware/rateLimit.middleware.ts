import type { Request, RequestHandler } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';

export interface AuthRateLimitConfig {
  loginMax?: number;
  registerMax?: number;
  refreshMax?: number;
  csrfMax?: number;
  changePasswordMax?: number;
  windowMs?: number;
}

export interface PublicCatalogRateLimitConfig {
  windowMs?: number;
  max?: number;
}

export interface CartRateLimitConfig {
  windowMs?: number;
  csrfMax?: number;
  readMax?: number;
  guestBootstrapMax?: number;
  guestMutationMax?: number;
  customerMutationMax?: number;
  mergeMax?: number;
}

export interface OrderRateLimitConfig {
  windowMs?: number;
  readMax?: number;
  mutationMax?: number;
}

export interface AdminOrderRateLimitConfig {
  windowMs?: number;
  readMax?: number;
  mutationMax?: number;
}

function createRateLimiter(
  windowMs: number,
  max: number,
  keyGenerator?: (req: Request) => string,
): RequestHandler {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    ...(keyGenerator ? { keyGenerator } : {}),
    handler(req, res) {
      res.status(429).json({
        success: false,
        code: 'RATE_LIMITED',
        message: 'Too many requests, please try again later',
        requestId: req.requestId,
      });
    },
  });
}

export function createAuthRateLimiters(config: AuthRateLimitConfig = {}) {
  const windowMs = config.windowMs ?? 15 * 60 * 1000;
  return {
    login: createRateLimiter(windowMs, config.loginMax ?? 10),
    register: createRateLimiter(windowMs, config.registerMax ?? 5),
    refresh: createRateLimiter(config.windowMs ?? 60 * 1000, config.refreshMax ?? 30),
    csrf: createRateLimiter(config.windowMs ?? 60 * 1000, config.csrfMax ?? 60),
    changePassword: createRateLimiter(windowMs, config.changePasswordMax ?? 10),
  };
}

/**
 * Per-IP rate limiter for public storefront catalog endpoints.
 * Relies on Express `trust proxy` (configured via `TRUST_PROXY`) for client IP resolution.
 *
 * NOTE: Uses express-rate-limit's default in-memory MemoryStore. Limits are enforced
 * per Node.js process and are NOT globally shared across multiple server instances.
 */
export function createPublicCatalogRateLimiter(
  config: PublicCatalogRateLimitConfig = {},
): RequestHandler {
  const windowMs = config.windowMs ?? 60 * 1000;
  const max = config.max ?? 120;
  return createRateLimiter(windowMs, max);
}

/**
 * Rate limiters for cart endpoints.
 * Authenticated customer limiters derive keys strictly from verified `req.authUser.id`
 * (never client-supplied headers) with IP fallback via `ipKeyGenerator`.
 */
export function createCartRateLimiters(config: CartRateLimitConfig = {}) {
  const windowMs = config.windowMs ?? 60 * 1000;
  const userOrIpKey = (req: Request): string =>
    req.authUser?.id ? `user:${req.authUser.id}` : `ip:${ipKeyGenerator(req.ip ?? '')}`;

  return {
    csrf: createRateLimiter(windowMs, config.csrfMax ?? 60),
    read: createRateLimiter(windowMs, config.readMax ?? 120),
    guestBootstrap: createRateLimiter(windowMs, config.guestBootstrapMax ?? 15),
    guestMutation: createRateLimiter(windowMs, config.guestMutationMax ?? 30),
    customerMutation: createRateLimiter(windowMs, config.customerMutationMax ?? 60, userOrIpKey),
    merge: createRateLimiter(windowMs, config.mergeMax ?? 10, userOrIpKey),
  };
}

export function createOrderRateLimiters(config: OrderRateLimitConfig = {}) {
  const windowMs = config.windowMs ?? 60 * 1000;
  const userOrIpKey = (req: Request): string =>
    req.authUser?.id ? `user:${req.authUser.id}` : `ip:${ipKeyGenerator(req.ip ?? '')}`;

  return {
    read: createRateLimiter(windowMs, config.readMax ?? 120, userOrIpKey),
    mutation: createRateLimiter(windowMs, config.mutationMax ?? 30, userOrIpKey),
  };
}

export function createAdminOrderRateLimiters(config: AdminOrderRateLimitConfig = {}) {
  const windowMs = config.windowMs ?? 60 * 1000;
  const userOrIpKey = (req: Request): string =>
    req.authUser?.id ? `user:${req.authUser.id}` : `ip:${ipKeyGenerator(req.ip ?? '')}`;

  return {
    read: createRateLimiter(windowMs, config.readMax ?? 120, userOrIpKey),
    mutation: createRateLimiter(windowMs, config.mutationMax ?? 60, userOrIpKey),
  };
}
