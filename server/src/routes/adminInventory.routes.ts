import type { PrismaClient } from '@prisma/client';
import { Router } from 'express';
import {
  createAdminInventoryController,
  inventoryVariantParamsSchema,
} from '../controllers/adminInventory.controller.js';
import { createRequireAuth, requireRole } from '../middleware/auth.middleware.js';
import { validateRequest } from '../middleware/validate.js';
import {
  adjustInventoryBodySchema,
  restockInventoryBodySchema,
} from '../utils/inventoryValidation.js';
import { paginationQuerySchema } from '../utils/pagination.js';

export interface CreateAdminInventoryRouterOptions {
  db?: PrismaClient;
}

export function createAdminInventoryRouter(
  options: CreateAdminInventoryRouterOptions = {},
): Router {
  const router = Router();
  const db = options.db;
  const controller = createAdminInventoryController(db);
  const requireAuth = createRequireAuth(db);

  router.use(requireAuth, requireRole('ADMIN'));

  router.get(
    '/variants/:variantId',
    validateRequest({ params: inventoryVariantParamsSchema }),
    controller.getVariantInventory,
  );

  router.post(
    '/variants/:variantId/restock',
    validateRequest({
      params: inventoryVariantParamsSchema,
      body: restockInventoryBodySchema,
    }),
    controller.restockVariant,
  );

  router.post(
    '/variants/:variantId/adjust',
    validateRequest({
      params: inventoryVariantParamsSchema,
      body: adjustInventoryBodySchema,
    }),
    controller.adjustVariantStock,
  );

  router.get(
    '/variants/:variantId/movements',
    validateRequest({
      params: inventoryVariantParamsSchema,
      query: paginationQuerySchema,
    }),
    controller.listVariantMovements,
  );

  return router;
}
