import type { PrismaClient } from '@prisma/client';
import { Router } from 'express';
import {
  createAdminOrdersController,
  strictAdminLifecycleBodySchema,
  strictCodCollectBodySchema,
} from '../controllers/adminOrders.controller.js';
import { createRequireAuth, requireRole } from '../middleware/auth.middleware.js';
import {
  type AdminOrderRateLimitConfig,
  createAdminOrderRateLimiters,
} from '../middleware/rateLimit.middleware.js';
import { validateRequest } from '../middleware/validate.js';
import { adminOrderListQuerySchema, orderIdParamsSchema } from '../utils/orderValidation.js';

export interface CreateAdminOrdersRouterOptions {
  db?: PrismaClient;
  rateLimits?: AdminOrderRateLimitConfig;
}

export function createAdminOrdersRouter(options: CreateAdminOrdersRouterOptions = {}): Router {
  const router = Router();
  const db = options.db;
  const controller = createAdminOrdersController(db);
  const requireAuth = createRequireAuth(db);
  const limiters = createAdminOrderRateLimiters(options.rateLimits);

  router.use(requireAuth, requireRole('ADMIN'));

  router.get(
    '/',
    limiters.read,
    validateRequest({ query: adminOrderListQuerySchema }),
    controller.listOrders,
  );

  router.get(
    '/:orderId',
    limiters.read,
    validateRequest({ params: orderIdParamsSchema }),
    controller.getOrder,
  );

  router.post(
    '/:orderId/process',
    limiters.mutation,
    validateRequest({ params: orderIdParamsSchema, body: strictAdminLifecycleBodySchema }),
    controller.processOrder,
  );

  router.post(
    '/:orderId/ship',
    limiters.mutation,
    validateRequest({ params: orderIdParamsSchema, body: strictAdminLifecycleBodySchema }),
    controller.shipOrder,
  );

  router.post(
    '/:orderId/deliver',
    limiters.mutation,
    validateRequest({ params: orderIdParamsSchema, body: strictAdminLifecycleBodySchema }),
    controller.deliverOrder,
  );

  router.post(
    '/:orderId/cancel',
    limiters.mutation,
    validateRequest({ params: orderIdParamsSchema, body: strictAdminLifecycleBodySchema }),
    controller.cancelOrder,
  );

  router.post(
    '/:orderId/cod-collect',
    limiters.mutation,
    validateRequest({ params: orderIdParamsSchema, body: strictCodCollectBodySchema }),
    controller.codCollect,
  );

  return router;
}
