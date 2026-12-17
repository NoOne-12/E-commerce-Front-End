import type { PrismaClient } from '@prisma/client';
import { Router } from 'express';
import {
  categoryIdParamsSchema,
  createAdminCatalogController,
  createCategoryBodySchema,
  createImageBodySchema,
  createProductBodySchema,
  createVariantBodySchema,
  imageParamsSchema,
  productIdParamsSchema,
  updateCategoryBodySchema,
  updateImageBodySchema,
  updateProductBodySchema,
  updateVariantBodySchema,
  variantParamsSchema,
} from '../controllers/adminCatalog.controller.js';
import { createRequireAuth, requireRole } from '../middleware/auth.middleware.js';
import { validateRequest } from '../middleware/validate.js';
import { paginationQuerySchema } from '../utils/pagination.js';

export interface CreateAdminCatalogRouterOptions {
  db?: PrismaClient;
}

export function createAdminCatalogRouter(options: CreateAdminCatalogRouterOptions = {}): Router {
  const router = Router();
  const db = options.db;
  const controller = createAdminCatalogController(db);
  const requireAuth = createRequireAuth(db);

  router.use(requireAuth, requireRole('ADMIN'));

  // Categories
  router.get(
    '/categories',
    validateRequest({ query: paginationQuerySchema }),
    controller.listCategories,
  );
  router.post(
    '/categories',
    validateRequest({ body: createCategoryBodySchema }),
    controller.createCategory,
  );
  router.patch(
    '/categories/:categoryId',
    validateRequest({ params: categoryIdParamsSchema, body: updateCategoryBodySchema }),
    controller.updateCategory,
  );
  router.delete(
    '/categories/:categoryId',
    validateRequest({ params: categoryIdParamsSchema }),
    controller.archiveCategory,
  );

  // Products
  router.get(
    '/products',
    validateRequest({ query: paginationQuerySchema }),
    controller.listProducts,
  );
  router.post(
    '/products',
    validateRequest({ body: createProductBodySchema }),
    controller.createProduct,
  );
  router.patch(
    '/products/:productId',
    validateRequest({ params: productIdParamsSchema, body: updateProductBodySchema }),
    controller.updateProduct,
  );
  router.delete(
    '/products/:productId',
    validateRequest({ params: productIdParamsSchema }),
    controller.archiveProduct,
  );

  // Product Variants
  router.post(
    '/products/:productId/variants',
    validateRequest({ params: productIdParamsSchema, body: createVariantBodySchema }),
    controller.createVariant,
  );
  router.patch(
    '/products/:productId/variants/:variantId',
    validateRequest({ params: variantParamsSchema, body: updateVariantBodySchema }),
    controller.updateVariant,
  );
  router.delete(
    '/products/:productId/variants/:variantId',
    validateRequest({ params: variantParamsSchema }),
    controller.archiveVariant,
  );

  // Product Images
  router.post(
    '/products/:productId/images',
    validateRequest({ params: productIdParamsSchema, body: createImageBodySchema }),
    controller.createImage,
  );
  router.patch(
    '/products/:productId/images/:imageId',
    validateRequest({ params: imageParamsSchema, body: updateImageBodySchema }),
    controller.updateImage,
  );
  router.delete(
    '/products/:productId/images/:imageId',
    validateRequest({ params: imageParamsSchema }),
    controller.deleteImage,
  );

  return router;
}
