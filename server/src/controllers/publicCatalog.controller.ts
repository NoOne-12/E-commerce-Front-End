import type { PrismaClient } from '@prisma/client';
import { prisma as defaultPrisma } from '../config/prisma.js';
import { getValidated } from '../middleware/validate.js';
import {
  getPublicCategoryBySlug,
  getPublicProductByIdentifier,
  listPublicCategories,
  listPublicProducts,
} from '../services/publicCatalog.service.js';
import { asyncHandler, sendSuccess } from '../utils/apiResponse.js';
import type {
  ListCategoriesQuery,
  ListProductsQuery,
} from '../utils/publicCatalogValidation.js';

export function createPublicCatalogController(db: PrismaClient = defaultPrisma) {
  return {
    listCategories: asyncHandler(async (req, res) => {
      const { query } = getValidated<unknown, unknown, ListCategoriesQuery>(req);
      const categories = await listPublicCategories(query.view, db);
      sendSuccess(res, categories, 200, { view: query.view });
    }),

    getCategoryBySlug: asyncHandler(async (req, res) => {
      const { params } = getValidated<unknown, { slug: string }>(req);
      const category = await getPublicCategoryBySlug(params.slug, db);
      sendSuccess(res, category);
    }),

    listProducts: asyncHandler(async (req, res) => {
      const { query } = getValidated<unknown, unknown, ListProductsQuery>(req);
      const { items, meta } = await listPublicProducts(query, db);
      sendSuccess(res, items, 200, meta as unknown as Record<string, unknown>);
    }),

    getProductByIdentifier: asyncHandler(async (req, res) => {
      const { params } = getValidated<unknown, { slugOrId: string }>(req);
      const product = await getPublicProductByIdentifier(params.slugOrId, db);
      sendSuccess(res, product);
    }),
  };
}
