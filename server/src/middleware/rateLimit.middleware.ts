import type { RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';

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

function createRateLimiter(windowMs: number, max: number): RequestHandler {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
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
