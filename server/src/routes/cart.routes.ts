import type { PrismaClient } from '@prisma/client';
import { Router } from 'express';
import {
  addCartItemBodySchema,
  createCartController,
  strictEmptyMergeBodySchema,
  updateCartItemBodySchema,
} from '../controllers/cart.controller.js';
import { createRequireAuth, requireRole } from '../middleware/auth.middleware.js';
import { createRequireCsrf, createRequireOriginOrReferer } from '../middleware/csrf.middleware.js';
import {
  type CartRateLimitConfig,
  createCartRateLimiters,
} from '../middleware/rateLimit.middleware.js';
import { validateRequest } from '../middleware/validate.js';
import {
  cartItemIdParamsSchema,
  deleteCartItemQuerySchema,
} from '../utils/cartValidation.js';
import type { AuthCookiePolicy } from '../utils/cookies.js';

export interface CreateCartRouterOptions {
  db?: PrismaClient;
  allowedOrigins?: string[];
  rateLimits?: CartRateLimitConfig;
  cookiePolicy?: AuthCookiePolicy;
}

export function createCartRouter(options: CreateCartRouterOptions = {}): Router {
  const router = Router();
  const db = options.db;
  const controller = createCartController({ db, cookiePolicy: options.cookiePolicy });
  const requireAuth = createRequireAuth(db);
  const requireCustomer = requireRole('CUSTOMER');
  const requireOriginOrReferer = createRequireOriginOrReferer(options.allowedOrigins);
  const requireCartCsrf = createRequireCsrf('cart', { allowedOrigins: options.allowedOrigins });
  const limiters = createCartRateLimiters(options.rateLimits);

  router.get('/csrf', limiters.csrf, controller.getCsrf);

  router.get('/', requireAuth, requireCustomer, limiters.read, controller.getCart);

  router.post(
    '/items',
    requireAuth,
    requireCustomer,
    limiters.customerMutation,
    requireOriginOrReferer,
    validateRequest({ body: addCartItemBodySchema }),
    controller.addItem,
  );

  router.patch(
    '/items/:itemId',
    requireAuth,
    requireCustomer,
    limiters.customerMutation,
    requireOriginOrReferer,
    validateRequest({ params: cartItemIdParamsSchema, body: updateCartItemBodySchema }),
    controller.updateItem,
  );

  router.delete(
    '/items/:itemId',
    requireAuth,
    requireCustomer,
    limiters.customerMutation,
    requireOriginOrReferer,
    validateRequest({ params: cartItemIdParamsSchema, query: deleteCartItemQuerySchema }),
    controller.deleteItem,
  );

  router.post(
    '/merge',
    requireAuth,
    requireCustomer,
    limiters.merge,
    requireCartCsrf,
    validateRequest({ body: strictEmptyMergeBodySchema }),
    controller.mergeCart,
  );

  router.get('/guest', limiters.read, controller.getGuestCart);

  router.post(
    '/guest/items',
    limiters.guestMutation,
    requireCartCsrf,
    validateRequest({ body: addCartItemBodySchema }),
    controller.addGuestItem,
  );

  router.patch(
    '/guest/items/:itemId',
    limiters.guestMutation,
    requireCartCsrf,
    validateRequest({ params: cartItemIdParamsSchema, body: updateCartItemBodySchema }),
    controller.updateGuestItem,
  );

  router.delete(
    '/guest/items/:itemId',
    limiters.guestMutation,
    requireCartCsrf,
    validateRequest({ params: cartItemIdParamsSchema, query: deleteCartItemQuerySchema }),
    controller.deleteGuestItem,
  );

  return router;
}
