import { Router } from 'express';
import { createCartController } from '../controllers/cart.controller.js';
import {
  type CartRateLimitConfig,
  createCartRateLimiters,
} from '../middleware/rateLimit.middleware.js';
import type { AuthCookiePolicy } from '../utils/cookies.js';

export interface CreateCartRouterOptions {
  rateLimits?: CartRateLimitConfig;
  cookiePolicy?: AuthCookiePolicy;
}

export function createCartRouter(options: CreateCartRouterOptions = {}): Router {
  const router = Router();
  const controller = createCartController({ cookiePolicy: options.cookiePolicy });
  const limiters = createCartRateLimiters(options.rateLimits);

  router.get('/csrf', limiters.csrf, controller.getCsrf);

  return router;
}
