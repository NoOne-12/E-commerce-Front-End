import type { PrismaClient } from '@prisma/client';
import { Router } from 'express';
import {
  createOrdersController,
  strictCancelOrderBodySchema,
} from '../controllers/orders.controller.js';
import { createRequireAuth, requireRole } from '../middleware/auth.middleware.js';
import { createRequireOriginOrReferer } from '../middleware/csrf.middleware.js';
import {
  type OrderRateLimitConfig,
  createOrderRateLimiters,
} from '../middleware/rateLimit.middleware.js';
import { validateRequest } from '../middleware/validate.js';
import { checkoutBodySchema, orderIdParamsSchema, orderListQuerySchema } from '../utils/orderValidation.js';

export interface CreateOrdersRouterOptions {
  db?: PrismaClient;
  allowedOrigins?: string[];
  rateLimits?: OrderRateLimitConfig;
}

export function createOrdersRouter(options: CreateOrdersRouterOptions = {}): Router {
  const router = Router();
  const db = options.db;
  const controller = createOrdersController(db);
  const requireAuth = createRequireAuth(db);
  const requireCustomer = requireRole('CUSTOMER');
  const requireOriginOrReferer = createRequireOriginOrReferer(options.allowedOrigins);
  const limiters = createOrderRateLimiters(options.rateLimits);

  router.post(
    '/',
    requireAuth,
    requireCustomer,
    limiters.mutation,
    requireOriginOrReferer,
    validateRequest({ body: checkoutBodySchema }),
    controller.createOrder,
  );

  router.get(
    '/',
    requireAuth,
    requireCustomer,
    limiters.read,
    validateRequest({ query: orderListQuerySchema }),
    controller.listOrders,
  );

  router.get(
    '/:orderId',
    requireAuth,
    requireCustomer,
    limiters.read,
    validateRequest({ params: orderIdParamsSchema }),
    controller.getOrder,
  );

  router.post(
    '/:orderId/cancel',
    requireAuth,
    requireCustomer,
    limiters.mutation,
    requireOriginOrReferer,
    validateRequest({
      params: orderIdParamsSchema,
      body: strictCancelOrderBodySchema,
    }),
    controller.cancelOrder,
  );

  return router;
}
