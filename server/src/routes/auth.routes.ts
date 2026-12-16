import type { PrismaClient } from '@prisma/client';
import { Router } from 'express';
import {
  changePasswordBodySchema,
  createAuthController,
  loginBodySchema,
  registerBodySchema,
} from '../controllers/auth.controller.js';
import { createRequireAuth } from '../middleware/auth.middleware.js';
import { createRequireCsrf } from '../middleware/csrf.middleware.js';
import {
  type AuthRateLimitConfig,
  createAuthRateLimiters,
} from '../middleware/rateLimit.middleware.js';
import { validateRequest } from '../middleware/validate.js';
import type { AuthServiceDeps } from '../services/auth.service.js';
import type { AuthCookiePolicy } from '../utils/cookies.js';

export interface CreateAuthRouterOptions {
  db?: PrismaClient;
  allowedOrigins?: string[];
  rateLimits?: AuthRateLimitConfig;
  serviceDeps?: AuthServiceDeps;
  cookiePolicy?: AuthCookiePolicy;
}

export function createAuthRouter(options: CreateAuthRouterOptions = {}): Router {
  const router = Router();
  const db = options.db;
  const controller = createAuthController({
    db,
    serviceDeps: options.serviceDeps,
    cookiePolicy: options.cookiePolicy,
  });
  const requireAuth = createRequireAuth(db);
  const requirePreCsrf = createRequireCsrf('pre', {
    db,
    allowedOrigins: options.allowedOrigins,
  });
  const requireFamCsrf = createRequireCsrf('fam', {
    db,
    allowedOrigins: options.allowedOrigins,
  });
  const requireLogoutCsrf = createRequireCsrf('logout', {
    db,
    allowedOrigins: options.allowedOrigins,
  });
  const limiters = createAuthRateLimiters(options.rateLimits);

  router.get('/csrf', limiters.csrf, controller.getCsrf);
  router.post(
    '/register',
    limiters.register,
    requirePreCsrf,
    validateRequest({ body: registerBodySchema }),
    controller.register,
  );
  router.post(
    '/login',
    limiters.login,
    requirePreCsrf,
    validateRequest({ body: loginBodySchema }),
    controller.login,
  );
  router.post('/refresh', limiters.refresh, requireFamCsrf, controller.refresh);
  router.post('/logout', requireLogoutCsrf, controller.logout);
  router.get('/me', requireAuth, controller.me);
  router.post(
    '/change-password',
    limiters.changePassword,
    requireAuth,
    requireFamCsrf,
    validateRequest({ body: changePasswordBodySchema }),
    controller.changePassword,
  );

  return router;
}
