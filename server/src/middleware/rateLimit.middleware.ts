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

function createAuthRateLimiter(windowMs: number, max: number): RequestHandler {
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
    login: createAuthRateLimiter(windowMs, config.loginMax ?? 10),
    register: createAuthRateLimiter(windowMs, config.registerMax ?? 5),
    refresh: createAuthRateLimiter(config.windowMs ?? 60 * 1000, config.refreshMax ?? 30),
    csrf: createAuthRateLimiter(config.windowMs ?? 60 * 1000, config.csrfMax ?? 60),
    changePassword: createAuthRateLimiter(windowMs, config.changePasswordMax ?? 10),
  };
}
