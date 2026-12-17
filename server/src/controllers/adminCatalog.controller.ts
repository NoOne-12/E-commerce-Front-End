import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { prisma as defaultPrisma } from '../config/prisma.js';
import { getValidated } from '../middleware/validate.js';
import { extractAuditContext } from '../services/audit.service.js';
import {
  archiveCategory,
  archiveProduct,
  archiveProductVariant,
  createCategory,
  createProduct,
  createProductImage,
  createProductVariant,
  deleteProductImage,
  listAdminCategories,
  listAdminProducts,
  updateCategory,
  updateProduct,
  updateProductImage,
  updateProductVariant,
} from '../services/catalog.service.js';
import { asyncHandler, sendSuccess } from '../utils/apiResponse.js';
import {
  currencyCodeSchema,
  currencyExponentSchema,
  imageUrlSchema,
  slugSchema,
} from '../utils/catalogValidation.js';
import { minorUnitsInputSchema } from '../utils/money.js';
import { type PaginationQuery } from '../utils/pagination.js';

export const categoryIdParamsSchema = z.object({
  categoryId: z.string().uuid(),
});

export const productIdParamsSchema = z.object({
  productId: z.string().uuid(),
});

export const variantParamsSchema = z.object({
  productId: z.string().uuid(),
  variantId: z.string().uuid(),
});

export const imageParamsSchema = z.object({
  productId: z.string().uuid(),
  imageId: z.string().uuid(),
});

export const createCategoryBodySchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    slug: slugSchema,
    description: z.string().trim().max(2000).nullable().optional(),
    parentId: z.string().uuid().nullable().optional(),
    sortOrder: z.number().int().min(0).max(100000).optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

export const updateCategoryBodySchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    slug: slugSchema.optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    parentId: z.string().uuid().nullable().optional(),
    sortOrder: z.number().int().min(0).max(100000).optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided for update',
  });

export const createProductBodySchema = z
  .object({
    categoryId: z.string().uuid(),
    name: z.string().trim().min(1).max(200),
    slug: slugSchema,
    subtitle: z.string().trim().max(300).nullable().optional(),
    description: z.string().trim().max(10000).nullable().optional(),
    brand: z.string().trim().min(1).max(120).nullable().optional(),
    isActive: z.boolean().optional(),
    isFeatured: z.boolean().optional(),
    basePriceMinor: minorUnitsInputSchema,
    compareAtPriceMinor: minorUnitsInputSchema.nullable().optional(),
    currencyCode: currencyCodeSchema.optional(),
    currencyExponent: currencyExponentSchema.optional(),
  })
  .strict();

export const updateProductBodySchema = z
  .object({
    categoryId: z.string().uuid().optional(),
    name: z.string().trim().min(1).max(200).optional(),
    slug: slugSchema.optional(),
    subtitle: z.string().trim().max(300).nullable().optional(),
    description: z.string().trim().max(10000).nullable().optional(),
    brand: z.string().trim().min(1).max(120).nullable().optional(),
    isActive: z.boolean().optional(),
    isFeatured: z.boolean().optional(),
    basePriceMinor: minorUnitsInputSchema.optional(),
    compareAtPriceMinor: minorUnitsInputSchema.nullable().optional(),
    currencyCode: currencyCodeSchema.optional(),
    currencyExponent: currencyExponentSchema.optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided for update',
  });

export const createVariantBodySchema = z
  .object({
    sku: z.string().trim().min(1).max(80),
    title: z.string().trim().min(1).max(160),
    attributes: z.record(z.unknown()).nullable().optional(),
    priceMinor: minorUnitsInputSchema,
    compareAtPriceMinor: minorUnitsInputSchema.nullable().optional(),
    currencyCode: currencyCodeSchema.optional(),
    currencyExponent: currencyExponentSchema.optional(),
    isDefault: z.boolean().optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

export const updateVariantBodySchema = z
  .object({
    sku: z.string().trim().min(1).max(80).optional(),
    title: z.string().trim().min(1).max(160).optional(),
    attributes: z.record(z.unknown()).nullable().optional(),
    priceMinor: minorUnitsInputSchema.optional(),
    compareAtPriceMinor: minorUnitsInputSchema.nullable().optional(),
    currencyCode: currencyCodeSchema.optional(),
    currencyExponent: currencyExponentSchema.optional(),
    isDefault: z.boolean().optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided for update',
  });

export const createImageBodySchema = z
  .object({
    variantId: z.string().uuid().nullable().optional(),
    url: imageUrlSchema,
    altText: z.string().trim().max(255).nullable().optional(),
    sortOrder: z.number().int().min(0).max(100000).optional(),
    isPrimary: z.boolean().optional(),
  })
  .strict();

export const updateImageBodySchema = z
  .object({
    variantId: z.string().uuid().nullable().optional(),
    url: imageUrlSchema.optional(),
    altText: z.string().trim().max(255).nullable().optional(),
    sortOrder: z.number().int().min(0).max(100000).optional(),
    isPrimary: z.boolean().optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided for update',
  });

export function createAdminCatalogController(db: PrismaClient = defaultPrisma) {
  return {
    listCategories: asyncHandler(async (req, res) => {
      const { query } = getValidated<unknown, unknown, PaginationQuery>(req);
      const result = await listAdminCategories(db, query.page, query.limit);
      sendSuccess(res, result.items, 200, { pagination: result.pagination });
    }),

    createCategory: asyncHandler(async (req, res) => {
      const { body } = getValidated<z.infer<typeof createCategoryBodySchema>>(req);
      const category = await createCategory(body, extractAuditContext(req), db);
      sendSuccess(res, category, 201);
    }),

    updateCategory: asyncHandler(async (req, res) => {
      const { params, body } = getValidated<
        z.infer<typeof updateCategoryBodySchema>,
        z.infer<typeof categoryIdParamsSchema>
      >(req);
      const category = await updateCategory(
        params.categoryId,
        body,
        extractAuditContext(req),
        db,
      );
      sendSuccess(res, category, 200);
    }),

    archiveCategory: asyncHandler(async (req, res) => {
      const { params } = getValidated<unknown, z.infer<typeof categoryIdParamsSchema>>(req);
      const category = await archiveCategory(params.categoryId, extractAuditContext(req), db);
      sendSuccess(res, category, 200);
    }),

    listProducts: asyncHandler(async (req, res) => {
      const { query } = getValidated<unknown, unknown, PaginationQuery>(req);
      const result = await listAdminProducts(db, query.page, query.limit);
      sendSuccess(res, result.items, 200, { pagination: result.pagination });
    }),

    createProduct: asyncHandler(async (req, res) => {
      const { body } = getValidated<z.infer<typeof createProductBodySchema>>(req);
      const product = await createProduct(body, extractAuditContext(req), db);
      sendSuccess(res, product, 201);
    }),

    updateProduct: asyncHandler(async (req, res) => {
      const { params, body } = getValidated<
        z.infer<typeof updateProductBodySchema>,
        z.infer<typeof productIdParamsSchema>
      >(req);
      const product = await updateProduct(
        params.productId,
        body,
        extractAuditContext(req),
        db,
      );
      sendSuccess(res, product, 200);
    }),

    archiveProduct: asyncHandler(async (req, res) => {
      const { params } = getValidated<unknown, z.infer<typeof productIdParamsSchema>>(req);
      const product = await archiveProduct(params.productId, extractAuditContext(req), db);
      sendSuccess(res, product, 200);
    }),

    createVariant: asyncHandler(async (req, res) => {
      const { params, body } = getValidated<
        z.infer<typeof createVariantBodySchema>,
        z.infer<typeof productIdParamsSchema>
      >(req);
      const variant = await createProductVariant(
        params.productId,
        body,
        extractAuditContext(req),
        db,
      );
      sendSuccess(res, variant, 201);
    }),

    updateVariant: asyncHandler(async (req, res) => {
      const { params, body } = getValidated<
        z.infer<typeof updateVariantBodySchema>,
        z.infer<typeof variantParamsSchema>
      >(req);
      const variant = await updateProductVariant(
        params.productId,
        params.variantId,
        body,
        extractAuditContext(req),
        db,
      );
      sendSuccess(res, variant, 200);
    }),

    archiveVariant: asyncHandler(async (req, res) => {
      const { params } = getValidated<unknown, z.infer<typeof variantParamsSchema>>(req);
      const variant = await archiveProductVariant(
        params.productId,
        params.variantId,
        extractAuditContext(req),
        db,
      );
      sendSuccess(res, variant, 200);
    }),

    createImage: asyncHandler(async (req, res) => {
      const { params, body } = getValidated<
        z.infer<typeof createImageBodySchema>,
        z.infer<typeof productIdParamsSchema>
      >(req);
      const image = await createProductImage(
        params.productId,
        body,
        extractAuditContext(req),
        db,
      );
      sendSuccess(res, image, 201);
    }),

    updateImage: asyncHandler(async (req, res) => {
      const { params, body } = getValidated<
        z.infer<typeof updateImageBodySchema>,
        z.infer<typeof imageParamsSchema>
      >(req);
      const image = await updateProductImage(
        params.productId,
        params.imageId,
        body,
        extractAuditContext(req),
        db,
      );
      sendSuccess(res, image, 200);
    }),

    deleteImage: asyncHandler(async (req, res) => {
      const { params } = getValidated<unknown, z.infer<typeof imageParamsSchema>>(req);
      const result = await deleteProductImage(
        params.productId,
        params.imageId,
        extractAuditContext(req),
        db,
      );
      sendSuccess(res, result, 200);
    }),
  };
}
