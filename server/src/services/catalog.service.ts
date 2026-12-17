import { Prisma, type PrismaClient } from '@prisma/client';
import { prisma as defaultPrisma } from '../config/prisma.js';
import { AppError } from '../middleware/errorHandler.js';
import {
  type CategoryDto,
  type ProductDto,
  type ProductImageDto,
  type ProductVariantDto,
  toCategoryDto,
  toProductDto,
  toProductImageDto,
  toProductVariantDto,
} from '../utils/catalogValidation.js';
import {
  buildPaginationMeta,
  getPaginationOffset,
  type PaginationMeta,
} from '../utils/pagination.js';
import { type AdminAuditContext, recordAdminAuditLog } from './audit.service.js';

const CATALOG_TX_OPTIONS = {
  maxWait: 2000,
  timeout: 5000,
} as const;

/**
 * Canonical Lock Order for Catalog Mutations:
 *   1. Advisory lock `categories_hierarchy` (category hierarchy mutations only)
 *   2. `categories` rows (`ORDER BY id ASC FOR UPDATE`)
 *   3. `products` row (`FOR UPDATE`)
 *   4. `product_variants` rows (`ORDER BY id ASC FOR UPDATE`)
 *
 * All multi-table catalog mutations must acquire locks in this strict order
 * to prevent deadlocks and READ COMMITTED active-product/archived-category races.
 */

export interface CreateCategoryInput {
  name: string;
  slug: string;
  description?: string | null;
  parentId?: string | null;
  sortOrder?: number;
  isActive?: boolean;
}

export interface UpdateCategoryInput {
  name?: string;
  slug?: string;
  description?: string | null;
  parentId?: string | null;
  sortOrder?: number;
  isActive?: boolean;
}

export interface CreateProductInput {
  categoryId: string;
  name: string;
  slug: string;
  subtitle?: string | null;
  description?: string | null;
  brand?: string | null;
  isActive?: boolean;
  isFeatured?: boolean;
  basePriceMinor: bigint;
  compareAtPriceMinor?: bigint | null;
  currencyCode?: string;
  currencyExponent?: number;
}

export interface UpdateProductInput {
  categoryId?: string;
  name?: string;
  slug?: string;
  subtitle?: string | null;
  description?: string | null;
  brand?: string | null;
  isActive?: boolean;
  isFeatured?: boolean;
  basePriceMinor?: bigint;
  compareAtPriceMinor?: bigint | null;
  currencyCode?: string;
  currencyExponent?: number;
}

export interface CreateProductVariantInput {
  sku: string;
  title: string;
  attributes?: Record<string, unknown> | null;
  priceMinor: bigint;
  compareAtPriceMinor?: bigint | null;
  currencyCode?: string;
  currencyExponent?: number;
  isDefault?: boolean;
  isActive?: boolean;
}

export interface UpdateProductVariantInput {
  sku?: string;
  title?: string;
  attributes?: Record<string, unknown> | null;
  priceMinor?: bigint;
  compareAtPriceMinor?: bigint | null;
  currencyCode?: string;
  currencyExponent?: number;
  isDefault?: boolean;
  isActive?: boolean;
}

export interface CreateProductImageInput {
  variantId?: string | null;
  url: string;
  altText?: string | null;
  sortOrder?: number;
  isPrimary?: boolean;
}

export interface UpdateProductImageInput {
  variantId?: string | null;
  url?: string;
  altText?: string | null;
  sortOrder?: number;
  isPrimary?: boolean;
}

function assertCompareAtPriceValid(
  priceMinor: bigint,
  compareAtPriceMinor: bigint | null | undefined,
): void {
  if (
    compareAtPriceMinor !== null &&
    compareAtPriceMinor !== undefined &&
    compareAtPriceMinor < priceMinor
  ) {
    throw new AppError(
      400,
      'INVALID_PRICE_RANGE',
      'compareAtPriceMinor must be greater than or equal to base/variant price',
    );
  }
}

async function lockCategoriesHierarchy(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('categories_hierarchy'))`;
}

async function assertNoCategoryCycle(
  tx: Prisma.TransactionClient,
  categoryId: string,
  newParentId: string | null,
): Promise<void> {
  if (newParentId === null) {
    return;
  }
  if (newParentId === categoryId) {
    throw new AppError(400, 'CATEGORY_CYCLE_DETECTED', 'A category cannot be its own parent');
  }

  const visited = new Set<string>([categoryId]);
  let currentId: string | null = newParentId;

  while (currentId !== null) {
    if (visited.has(currentId)) {
      throw new AppError(
        400,
        'CATEGORY_CYCLE_DETECTED',
        'Category parent assignment would create a hierarchy cycle',
      );
    }
    visited.add(currentId);

    const parentRow: { id: string; parentId: string | null } | null =
      await tx.category.findUnique({
        where: { id: currentId },
        select: { id: true, parentId: true },
      });

    if (!parentRow) {
      throw new AppError(404, 'CATEGORY_NOT_FOUND', 'Parent category not found');
    }
    currentId = parentRow.parentId;
  }
}

// ============================================================================
// Category Administration
// ============================================================================

export async function listAdminCategories(
  db: PrismaClient = defaultPrisma,
  page = 1,
  limit = 20,
): Promise<{ items: CategoryDto[]; pagination: PaginationMeta }> {
  const skip = getPaginationOffset(page, limit);
  const [rows, total] = await Promise.all([
    db.category.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      skip,
      take: limit,
    }),
    db.category.count(),
  ]);

  return {
    items: rows.map(toCategoryDto),
    pagination: buildPaginationMeta(page, limit, total),
  };
}

export async function createCategory(
  input: CreateCategoryInput,
  auditContext: AdminAuditContext,
  db: PrismaClient = defaultPrisma,
): Promise<CategoryDto> {
  return db.$transaction(async (tx) => {
    await lockCategoriesHierarchy(tx);

    if (input.parentId) {
      const parent = await tx.category.findUnique({
        where: { id: input.parentId },
        select: { id: true },
      });
      if (!parent) {
        throw new AppError(404, 'CATEGORY_NOT_FOUND', 'Parent category not found');
      }
    }

    const created = await tx.category.create({
      data: {
        name: input.name,
        slug: input.slug,
        description: input.description ?? null,
        parentId: input.parentId ?? null,
        sortOrder: input.sortOrder ?? 0,
        isActive: input.isActive ?? true,
      },
    });

    await recordAdminAuditLog(tx, auditContext, {
      action: 'CATEGORY_CREATED',
      entityType: 'Category',
      entityId: created.id,
      beforeState: null,
      afterState: created,
    });

    return toCategoryDto(created);
  }, CATALOG_TX_OPTIONS);
}

export async function updateCategory(
  categoryId: string,
  input: UpdateCategoryInput,
  auditContext: AdminAuditContext,
  db: PrismaClient = defaultPrisma,
): Promise<CategoryDto> {
  return db.$transaction(async (tx) => {
    await lockCategoriesHierarchy(tx);

    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM categories WHERE id = ${categoryId}::uuid FOR UPDATE
    `;
    if (locked.length === 0) {
      throw new AppError(404, 'CATEGORY_NOT_FOUND', 'Category not found');
    }

    const existing = await tx.category.findUnique({ where: { id: categoryId } });
    if (!existing) {
      throw new AppError(404, 'CATEGORY_NOT_FOUND', 'Category not found');
    }

    if (input.parentId !== undefined) {
      await assertNoCategoryCycle(tx, categoryId, input.parentId);
    }

    if (input.isActive === false && existing.isActive) {
      const [activeChildren, activeProducts] = await Promise.all([
        tx.category.count({ where: { parentId: categoryId, isActive: true } }),
        tx.product.count({ where: { categoryId, isActive: true } }),
      ]);
      if (activeChildren > 0) {
        throw new AppError(
          409,
          'CATEGORY_HAS_ACTIVE_CHILDREN',
          'Cannot archive a category with active child categories',
        );
      }
      if (activeProducts > 0) {
        throw new AppError(
          409,
          'CATEGORY_HAS_ACTIVE_PRODUCTS',
          'Cannot archive a category with active products',
        );
      }
    }

    const updated = await tx.category.update({
      where: { id: categoryId },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.slug !== undefined ? { slug: input.slug } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
        ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      },
    });

    await recordAdminAuditLog(tx, auditContext, {
      action: 'CATEGORY_UPDATED',
      entityType: 'Category',
      entityId: updated.id,
      beforeState: existing,
      afterState: updated,
    });

    return toCategoryDto(updated);
  }, CATALOG_TX_OPTIONS);
}

export async function archiveCategory(
  categoryId: string,
  auditContext: AdminAuditContext,
  db: PrismaClient = defaultPrisma,
): Promise<CategoryDto> {
  return db.$transaction(async (tx) => {
    await lockCategoriesHierarchy(tx);

    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM categories WHERE id = ${categoryId}::uuid FOR UPDATE
    `;
    if (locked.length === 0) {
      throw new AppError(404, 'CATEGORY_NOT_FOUND', 'Category not found');
    }

    const existing = await tx.category.findUnique({ where: { id: categoryId } });
    if (!existing) {
      throw new AppError(404, 'CATEGORY_NOT_FOUND', 'Category not found');
    }

    const [activeChildren, activeProducts] = await Promise.all([
      tx.category.count({ where: { parentId: categoryId, isActive: true } }),
      tx.product.count({ where: { categoryId, isActive: true } }),
    ]);

    if (activeChildren > 0) {
      throw new AppError(
        409,
        'CATEGORY_HAS_ACTIVE_CHILDREN',
        'Cannot archive a category with active child categories',
      );
    }
    if (activeProducts > 0) {
      throw new AppError(
        409,
        'CATEGORY_HAS_ACTIVE_PRODUCTS',
        'Cannot archive a category with active products',
      );
    }

    const archived = await tx.category.update({
      where: { id: categoryId },
      data: { isActive: false },
    });

    await recordAdminAuditLog(tx, auditContext, {
      action: 'CATEGORY_ARCHIVED',
      entityType: 'Category',
      entityId: archived.id,
      beforeState: existing,
      afterState: archived,
    });

    return toCategoryDto(archived);
  }, CATALOG_TX_OPTIONS);
}

// ============================================================================
// Product Administration
// ============================================================================

export async function listAdminProducts(
  db: PrismaClient = defaultPrisma,
  page = 1,
  limit = 20,
): Promise<{ items: ProductDto[]; pagination: PaginationMeta }> {
  const skip = getPaginationOffset(page, limit);
  const [rows, total] = await Promise.all([
    db.product.findMany({
      include: {
        variants: { orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] },
        images: { orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }] },
      },
      orderBy: [{ createdAt: 'desc' }],
      skip,
      take: limit,
    }),
    db.product.count(),
  ]);

  return {
    items: rows.map(toProductDto),
    pagination: buildPaginationMeta(page, limit, total),
  };
}

export async function createProduct(
  input: CreateProductInput,
  auditContext: AdminAuditContext,
  db: PrismaClient = defaultPrisma,
): Promise<ProductDto> {
  assertCompareAtPriceValid(input.basePriceMinor, input.compareAtPriceMinor);

  return db.$transaction(async (tx) => {
    const categoryRows = await tx.$queryRaw<Array<{ id: string; is_active: boolean }>>`
      SELECT id, is_active FROM categories WHERE id = ${input.categoryId}::uuid FOR UPDATE
    `;
    const category = categoryRows[0];
    if (!category) {
      throw new AppError(404, 'CATEGORY_NOT_FOUND', 'Category not found');
    }
    if (!category.is_active && (input.isActive ?? true)) {
      throw new AppError(
        409,
        'CATEGORY_INACTIVE',
        'Cannot create an active product in an archived category',
      );
    }

    const created = await tx.product.create({
      data: {
        categoryId: input.categoryId,
        name: input.name,
        slug: input.slug,
        subtitle: input.subtitle ?? null,
        description: input.description ?? null,
        brand: input.brand ?? null,
        isActive: input.isActive ?? true,
        isFeatured: input.isFeatured ?? false,
        basePriceMinor: input.basePriceMinor,
        compareAtPriceMinor: input.compareAtPriceMinor ?? null,
        currencyCode: input.currencyCode ?? 'USD',
        currencyExponent: input.currencyExponent ?? 2,
      },
      include: {
        variants: true,
        images: true,
      },
    });

    await recordAdminAuditLog(tx, auditContext, {
      action: 'PRODUCT_CREATED',
      entityType: 'Product',
      entityId: created.id,
      beforeState: null,
      afterState: created,
    });

    return toProductDto(created);
  }, CATALOG_TX_OPTIONS);
}

export async function updateProduct(
  productId: string,
  input: UpdateProductInput,
  auditContext: AdminAuditContext,
  db: PrismaClient = defaultPrisma,
): Promise<ProductDto> {
  return db.$transaction(async (tx) => {
    const initial = await tx.product.findUnique({
      where: { id: productId },
      select: { id: true, categoryId: true },
    });
    if (!initial) {
      throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found');
    }

    const categoryIdsToLock = Array.from(
      new Set([initial.categoryId, ...(input.categoryId ? [input.categoryId] : [])]),
    ).sort();

    const lockedCategories = await tx.$queryRaw<Array<{ id: string; is_active: boolean }>>`
      SELECT id, is_active
      FROM categories
      WHERE id = ANY(${categoryIdsToLock}::uuid[])
      ORDER BY id ASC
      FOR UPDATE
    `;
    const categoryMap = new Map(lockedCategories.map((c) => [c.id, c]));

    const lockedProduct = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM products WHERE id = ${productId}::uuid FOR UPDATE
    `;
    if (lockedProduct.length === 0) {
      throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found');
    }

    const existing = await tx.product.findUnique({ where: { id: productId } });
    if (!existing) {
      throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found');
    }

    if (!categoryMap.has(existing.categoryId)) {
      throw new AppError(
        409,
        'CONCURRENT_UPDATE_CONFLICT',
        'Product category was concurrently modified; please retry',
      );
    }

    const effectiveBasePrice = input.basePriceMinor ?? existing.basePriceMinor;
    const effectiveCompareAt =
      input.compareAtPriceMinor !== undefined
        ? input.compareAtPriceMinor
        : existing.compareAtPriceMinor;
    assertCompareAtPriceValid(effectiveBasePrice, effectiveCompareAt);

    const effectiveCategoryId = input.categoryId ?? existing.categoryId;
    const effectiveIsActive = input.isActive ?? existing.isActive;

    if (input.categoryId !== undefined || input.isActive === true) {
      const category = categoryMap.get(effectiveCategoryId);
      if (!category) {
        throw new AppError(404, 'CATEGORY_NOT_FOUND', 'Category not found');
      }
      if (!category.is_active && effectiveIsActive) {
        throw new AppError(
          409,
          'CATEGORY_INACTIVE',
          'Cannot assign or reactivate an active product in an archived category',
        );
      }
    }

    if (input.isActive === false && existing.isActive) {
      const reservedVariants = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM product_variants
        WHERE product_id = ${productId}::uuid AND reserved_quantity > 0
        ORDER BY id ASC
        FOR UPDATE
      `;
      if (reservedVariants.length > 0) {
        throw new AppError(
          409,
          'PRODUCT_HAS_RESERVED_STOCK',
          'Cannot archive a product while any variant has reserved stock',
        );
      }
    }

    const updated = await tx.product.update({
      where: { id: productId },
      data: {
        ...(input.categoryId !== undefined ? { categoryId: input.categoryId } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.slug !== undefined ? { slug: input.slug } : {}),
        ...(input.subtitle !== undefined ? { subtitle: input.subtitle } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.brand !== undefined ? { brand: input.brand } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        ...(input.isFeatured !== undefined ? { isFeatured: input.isFeatured } : {}),
        ...(input.basePriceMinor !== undefined ? { basePriceMinor: input.basePriceMinor } : {}),
        ...(input.compareAtPriceMinor !== undefined
          ? { compareAtPriceMinor: input.compareAtPriceMinor }
          : {}),
        ...(input.currencyCode !== undefined ? { currencyCode: input.currencyCode } : {}),
        ...(input.currencyExponent !== undefined
          ? { currencyExponent: input.currencyExponent }
          : {}),
      },
      include: {
        variants: { orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] },
        images: { orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }] },
      },
    });

    await recordAdminAuditLog(tx, auditContext, {
      action: 'PRODUCT_UPDATED',
      entityType: 'Product',
      entityId: updated.id,
      beforeState: existing,
      afterState: updated,
    });

    return toProductDto(updated);
  }, CATALOG_TX_OPTIONS);
}

export async function archiveProduct(
  productId: string,
  auditContext: AdminAuditContext,
  db: PrismaClient = defaultPrisma,
): Promise<ProductDto> {
  return db.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM products WHERE id = ${productId}::uuid FOR UPDATE
    `;
    if (locked.length === 0) {
      throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found');
    }

    const existing = await tx.product.findUnique({ where: { id: productId } });
    if (!existing) {
      throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found');
    }

    const reservedVariants = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM product_variants
      WHERE product_id = ${productId}::uuid AND reserved_quantity > 0
      ORDER BY id ASC
      FOR UPDATE
    `;
    if (reservedVariants.length > 0) {
      throw new AppError(
        409,
        'PRODUCT_HAS_RESERVED_STOCK',
        'Cannot archive a product while any variant has reserved stock',
      );
    }

    const archived = await tx.product.update({
      where: { id: productId },
      data: { isActive: false },
      include: {
        variants: { orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] },
        images: { orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }] },
      },
    });

    await recordAdminAuditLog(tx, auditContext, {
      action: 'PRODUCT_ARCHIVED',
      entityType: 'Product',
      entityId: archived.id,
      beforeState: existing,
      afterState: archived,
    });

    return toProductDto(archived);
  }, CATALOG_TX_OPTIONS);
}

// ============================================================================
// Product Variant Administration
// ============================================================================

export async function createProductVariant(
  productId: string,
  input: CreateProductVariantInput,
  auditContext: AdminAuditContext,
  db: PrismaClient = defaultPrisma,
): Promise<ProductVariantDto> {
  assertCompareAtPriceValid(input.priceMinor, input.compareAtPriceMinor);

  return db.$transaction(async (tx) => {
    const lockedProduct = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM products WHERE id = ${productId}::uuid FOR UPDATE
    `;
    if (lockedProduct.length === 0) {
      throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found');
    }

    if (input.isDefault === true) {
      await tx.productVariant.updateMany({
        where: { productId, isDefault: true },
        data: { isDefault: false },
      });
    }

    const created = await tx.productVariant.create({
      data: {
        productId,
        sku: input.sku,
        title: input.title,
        attributes:
          input.attributes === undefined
            ? undefined
            : input.attributes === null
              ? Prisma.JsonNull
              : (input.attributes as Prisma.InputJsonValue),
        priceMinor: input.priceMinor,
        compareAtPriceMinor: input.compareAtPriceMinor ?? null,
        currencyCode: input.currencyCode ?? 'USD',
        currencyExponent: input.currencyExponent ?? 2,
        isDefault: input.isDefault ?? false,
        isActive: input.isActive ?? true,
      },
    });

    await recordAdminAuditLog(tx, auditContext, {
      action: 'PRODUCT_VARIANT_CREATED',
      entityType: 'ProductVariant',
      entityId: created.id,
      beforeState: null,
      afterState: created,
    });

    return toProductVariantDto(created);
  }, CATALOG_TX_OPTIONS);
}

export async function updateProductVariant(
  productId: string,
  variantId: string,
  input: UpdateProductVariantInput,
  auditContext: AdminAuditContext,
  db: PrismaClient = defaultPrisma,
): Promise<ProductVariantDto> {
  return db.$transaction(async (tx) => {
    const lockedProduct = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM products WHERE id = ${productId}::uuid FOR UPDATE
    `;
    if (lockedProduct.length === 0) {
      throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found');
    }

    const existing = await tx.productVariant.findFirst({
      where: { id: variantId, productId },
    });
    if (!existing) {
      throw new AppError(404, 'VARIANT_NOT_FOUND', 'Product variant not found');
    }

    const effectivePrice = input.priceMinor ?? existing.priceMinor;
    const effectiveCompareAt =
      input.compareAtPriceMinor !== undefined
        ? input.compareAtPriceMinor
        : existing.compareAtPriceMinor;
    assertCompareAtPriceValid(effectivePrice, effectiveCompareAt);

    if (input.isActive === false && existing.reservedQuantity > 0) {
      throw new AppError(
        409,
        'VARIANT_HAS_RESERVED_STOCK',
        'Cannot archive a variant while reservedQuantity > 0',
      );
    }

    const effectiveIsDefault = input.isActive === false ? false : input.isDefault;

    if (effectiveIsDefault === true && !existing.isDefault) {
      await tx.productVariant.updateMany({
        where: { productId, isDefault: true, id: { not: variantId } },
        data: { isDefault: false },
      });
    }

    const updated = await tx.productVariant.update({
      where: { id: variantId },
      data: {
        ...(input.sku !== undefined ? { sku: input.sku } : {}),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.attributes !== undefined
          ? {
              attributes:
                input.attributes === null
                  ? Prisma.JsonNull
                  : (input.attributes as Prisma.InputJsonValue),
            }
          : {}),
        ...(input.priceMinor !== undefined ? { priceMinor: input.priceMinor } : {}),
        ...(input.compareAtPriceMinor !== undefined
          ? { compareAtPriceMinor: input.compareAtPriceMinor }
          : {}),
        ...(input.currencyCode !== undefined ? { currencyCode: input.currencyCode } : {}),
        ...(input.currencyExponent !== undefined
          ? { currencyExponent: input.currencyExponent }
          : {}),
        ...(effectiveIsDefault !== undefined ? { isDefault: effectiveIsDefault } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      },
    });

    await recordAdminAuditLog(tx, auditContext, {
      action: 'PRODUCT_VARIANT_UPDATED',
      entityType: 'ProductVariant',
      entityId: updated.id,
      beforeState: existing,
      afterState: updated,
    });

    return toProductVariantDto(updated);
  }, CATALOG_TX_OPTIONS);
}

export async function archiveProductVariant(
  productId: string,
  variantId: string,
  auditContext: AdminAuditContext,
  db: PrismaClient = defaultPrisma,
): Promise<ProductVariantDto> {
  return db.$transaction(async (tx) => {
    const lockedVariants = await tx.$queryRaw<Array<{ id: string; reserved_quantity: number }>>`
      SELECT id, reserved_quantity
      FROM product_variants
      WHERE id = ${variantId}::uuid AND product_id = ${productId}::uuid
      FOR UPDATE
    `;
    if (lockedVariants.length === 0) {
      throw new AppError(404, 'VARIANT_NOT_FOUND', 'Product variant not found');
    }
    if (lockedVariants[0].reserved_quantity > 0) {
      throw new AppError(
        409,
        'VARIANT_HAS_RESERVED_STOCK',
        'Cannot archive a variant while reservedQuantity > 0',
      );
    }

    const existing = await tx.productVariant.findUnique({ where: { id: variantId } });
    if (!existing) {
      throw new AppError(404, 'VARIANT_NOT_FOUND', 'Product variant not found');
    }

    const archived = await tx.productVariant.update({
      where: { id: variantId },
      data: { isActive: false, isDefault: false },
    });

    await recordAdminAuditLog(tx, auditContext, {
      action: 'PRODUCT_VARIANT_ARCHIVED',
      entityType: 'ProductVariant',
      entityId: archived.id,
      beforeState: existing,
      afterState: archived,
    });

    return toProductVariantDto(archived);
  }, CATALOG_TX_OPTIONS);
}

// ============================================================================
// Product Image Administration
// ============================================================================

export async function createProductImage(
  productId: string,
  input: CreateProductImageInput,
  auditContext: AdminAuditContext,
  db: PrismaClient = defaultPrisma,
): Promise<ProductImageDto> {
  return db.$transaction(async (tx) => {
    const lockedProduct = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM products WHERE id = ${productId}::uuid FOR UPDATE
    `;
    if (lockedProduct.length === 0) {
      throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found');
    }

    if (input.variantId) {
      const variant = await tx.productVariant.findFirst({
        where: { id: input.variantId, productId },
        select: { id: true },
      });
      if (!variant) {
        throw new AppError(
          400,
          'INVALID_VARIANT_REFERENCE',
          'Variant does not belong to the specified product',
        );
      }
    }

    if (input.isPrimary === true) {
      await tx.productImage.updateMany({
        where: { productId, isPrimary: true },
        data: { isPrimary: false },
      });
    }

    const created = await tx.productImage.create({
      data: {
        productId,
        variantId: input.variantId ?? null,
        url: input.url,
        altText: input.altText ?? null,
        sortOrder: input.sortOrder ?? 0,
        isPrimary: input.isPrimary ?? false,
      },
    });

    await recordAdminAuditLog(tx, auditContext, {
      action: 'PRODUCT_IMAGE_CREATED',
      entityType: 'ProductImage',
      entityId: created.id,
      beforeState: null,
      afterState: created,
    });

    return toProductImageDto(created);
  }, CATALOG_TX_OPTIONS);
}

export async function updateProductImage(
  productId: string,
  imageId: string,
  input: UpdateProductImageInput,
  auditContext: AdminAuditContext,
  db: PrismaClient = defaultPrisma,
): Promise<ProductImageDto> {
  return db.$transaction(async (tx) => {
    const lockedProduct = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM products WHERE id = ${productId}::uuid FOR UPDATE
    `;
    if (lockedProduct.length === 0) {
      throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found');
    }

    const existing = await tx.productImage.findFirst({
      where: { id: imageId, productId },
    });
    if (!existing) {
      throw new AppError(404, 'IMAGE_NOT_FOUND', 'Product image not found');
    }

    if (input.variantId) {
      const variant = await tx.productVariant.findFirst({
        where: { id: input.variantId, productId },
        select: { id: true },
      });
      if (!variant) {
        throw new AppError(
          400,
          'INVALID_VARIANT_REFERENCE',
          'Variant does not belong to the specified product',
        );
      }
    }

    if (input.isPrimary === true && !existing.isPrimary) {
      await tx.productImage.updateMany({
        where: { productId, isPrimary: true, id: { not: imageId } },
        data: { isPrimary: false },
      });
    }

    const updated = await tx.productImage.update({
      where: { id: imageId },
      data: {
        ...(input.variantId !== undefined ? { variantId: input.variantId } : {}),
        ...(input.url !== undefined ? { url: input.url } : {}),
        ...(input.altText !== undefined ? { altText: input.altText } : {}),
        ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
        ...(input.isPrimary !== undefined ? { isPrimary: input.isPrimary } : {}),
      },
    });

    await recordAdminAuditLog(tx, auditContext, {
      action: 'PRODUCT_IMAGE_UPDATED',
      entityType: 'ProductImage',
      entityId: updated.id,
      beforeState: existing,
      afterState: updated,
    });

    return toProductImageDto(updated);
  }, CATALOG_TX_OPTIONS);
}

export async function deleteProductImage(
  productId: string,
  imageId: string,
  auditContext: AdminAuditContext,
  db: PrismaClient = defaultPrisma,
): Promise<{ deletedId: string }> {
  return db.$transaction(async (tx) => {
    const existing = await tx.productImage.findFirst({
      where: { id: imageId, productId },
    });
    if (!existing) {
      throw new AppError(404, 'IMAGE_NOT_FOUND', 'Product image not found');
    }

    await tx.productImage.delete({ where: { id: imageId } });

    await recordAdminAuditLog(tx, auditContext, {
      action: 'PRODUCT_IMAGE_DELETED',
      entityType: 'ProductImage',
      entityId: imageId,
      beforeState: existing,
      afterState: null,
    });

    return { deletedId: imageId };
  }, CATALOG_TX_OPTIONS);
}
