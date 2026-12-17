import type { PrismaClient } from '@prisma/client';
import { Router } from 'express';
import { createPublicCatalogController } from '../controllers/publicCatalog.controller.js';
import {
  createPublicCatalogRateLimiter,
  type PublicCatalogRateLimitConfig,
} from '../middleware/rateLimit.middleware.js';
import { validateRequest } from '../middleware/validate.js';
import {
  categorySlugParamsSchema,
  listCategoriesQuerySchema,
  listProductsQuerySchema,
  productIdentifierParamsSchema,
} from '../utils/publicCatalogValidation.js';

export interface CreatePublicCatalogRouterOptions {
  db?: PrismaClient;
  rateLimits?: PublicCatalogRateLimitConfig;
}

export function createPublicCatalogRouter(
  options: CreatePublicCatalogRouterOptions = {},
): Router {
  const router = Router();
  const controller = createPublicCatalogController(options.db);
  const rateLimiter = createPublicCatalogRateLimiter(options.rateLimits);

  router.use(['/categories', '/products'], rateLimiter);

  router.get(
    '/categories',
    validateRequest({ query: listCategoriesQuerySchema }),
    controller.listCategories,
  );
  router.get(
    '/categories/:slug',
    validateRequest({ params: categorySlugParamsSchema }),
    controller.getCategoryBySlug,
  );
  router.get(
    '/products',
    validateRequest({ query: listProductsQuerySchema }),
    controller.listProducts,
  );
  router.get(
    '/products/:slugOrId',
    validateRequest({ params: productIdentifierParamsSchema }),
    controller.getProductByIdentifier,
  );

  return router;
}
