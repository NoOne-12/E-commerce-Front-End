import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { prisma as defaultPrisma } from '../config/prisma.js';
import { AppError } from '../middleware/errorHandler.js';
import { serializeMinorUnits, serializeOptionalMinorUnits } from '../utils/money.js';
import {
  buildPaginationMeta,
  getPaginationOffset,
  type PaginationMeta,
} from '../utils/pagination.js';
import {
  type CategoryViewMode,
  isVariantInStock,
  type ListProductsQuery,
  type PublicCategoryBreadcrumbDto,
  type PublicCategoryDetailDto,
  type PublicCategoryDto,
  type PublicCategoryTreeNodeDto,
  type PublicProductDetailDto,
  type PublicProductListItemDto,
  selectPrimaryImage,
  toPublicProductImageDto,
  toPublicProductVariantDto,
} from '../utils/publicCatalogValidation.js';

const uuidSchema = z.string().uuid();

export interface StoreCurrencyConfig {
  currencyCode: string;
  currencyExponent: number;
}

interface ActiveCategoryRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  parentId: string | null;
  sortOrder: number;
  productCount: number;
}

interface ProductListSqlRow {
  id: string;
  categoryId: string;
  categoryName: string;
  categorySlug: string;
  name: string;
  slug: string;
  subtitle: string | null;
  brand: string | null;
  isFeatured: boolean;
  basePriceMinor: bigint;
  compareAtPriceMinor: bigint | null;
  currencyCode: string;
  currencyExponent: number;
}

function escapeLikePattern(value: string): string {
  return value.replace(/[!%_]/g, (ch) => `!${ch}`);
}

/**
 * Resolves the store's authoritative currency code and exponent from StoreConfig (`id = 'default'`),
 * falling back to USD (exponent 2) when no row exists. Never infers exponent from product rows.
 */
export async function resolveStoreCurrency(
  db: PrismaClient = defaultPrisma,
): Promise<StoreCurrencyConfig> {
  const config = await db.storeConfig.findUnique({
    where: { id: 'default' },
    select: {
      defaultCurrencyCode: true,
      defaultCurrencyExponent: true,
    },
  });

  return {
    currencyCode: config?.defaultCurrencyCode ?? 'USD',
    currencyExponent: config?.defaultCurrencyExponent ?? 2,
  };
}

/**
 * Fetches all active categories whose entire ancestor chain is active,
 * along with direct active product counts only.
 */
async function fetchActiveCategoryRows(db: PrismaClient): Promise<ActiveCategoryRow[]> {
  return db.$queryRaw<ActiveCategoryRow[]>(Prisma.sql`
    WITH RECURSIVE active_tree AS (
      SELECT
        c.id,
        c.name,
        c.slug,
        c.description,
        c.parent_id,
        c.sort_order,
        ARRAY[c.id] AS path
      FROM categories c
      WHERE c.parent_id IS NULL AND c.is_active = true
      UNION ALL
      SELECT
        c.id,
        c.name,
        c.slug,
        c.description,
        c.parent_id,
        c.sort_order,
        at.path || c.id
      FROM categories c
      INNER JOIN active_tree at ON c.parent_id = at.id
      WHERE c.is_active = true AND NOT (c.id = ANY(at.path))
    )
    SELECT
      at.id::text AS id,
      at.name,
      at.slug,
      at.description,
      at.parent_id::text AS "parentId",
      at.sort_order AS "sortOrder",
      COALESCE(pc.product_count, 0)::int AS "productCount"
    FROM active_tree at
    LEFT JOIN (
      SELECT p.category_id, COUNT(*)::int AS product_count
      FROM products p
      WHERE p.is_active = true
      GROUP BY p.category_id
    ) pc ON pc.category_id = at.id
    ORDER BY at.sort_order ASC, at.name ASC, at.id ASC
  `);
}

function toPublicCategoryDto(row: ActiveCategoryRow): PublicCategoryDto {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    parentId: row.parentId,
    sortOrder: row.sortOrder,
    productCount: row.productCount,
  };
}

function buildCategoryBreadcrumbs(
  targetId: string,
  byId: Map<string, ActiveCategoryRow>,
): PublicCategoryBreadcrumbDto[] {
  const chain: PublicCategoryBreadcrumbDto[] = [];
  const visited = new Set<string>();
  let currentId: string | null = targetId;

  while (currentId !== null && !visited.has(currentId)) {
    visited.add(currentId);
    const node = byId.get(currentId);
    if (!node) break;
    chain.push({
      id: node.id,
      name: node.name,
      slug: node.slug,
    });
    currentId = node.parentId;
  }

  return chain.reverse();
}

function collectDescendantCategoryIds(
  rootId: string,
  rows: readonly ActiveCategoryRow[],
): string[] {
  const childrenByParent = new Map<string, string[]>();
  for (const row of rows) {
    if (row.parentId) {
      const list = childrenByParent.get(row.parentId);
      if (list) {
        list.push(row.id);
      } else {
        childrenByParent.set(row.parentId, [row.id]);
      }
    }
  }

  const result: string[] = [];
  const visited = new Set<string>();
  const queue: string[] = [rootId];

  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    result.push(id);
    const children = childrenByParent.get(id);
    if (children) {
      queue.push(...children);
    }
  }

  return result;
}

export async function listPublicCategories(
  view: CategoryViewMode,
  db: PrismaClient = defaultPrisma,
): Promise<PublicCategoryDto[] | PublicCategoryTreeNodeDto[]> {
  const rows = await fetchActiveCategoryRows(db);

  if (view === 'flat') {
    return rows.map(toPublicCategoryDto);
  }

  const nodeMap = new Map<string, PublicCategoryTreeNodeDto>();
  for (const row of rows) {
    nodeMap.set(row.id, {
      ...toPublicCategoryDto(row),
      children: [],
    });
  }

  const roots: PublicCategoryTreeNodeDto[] = [];
  for (const row of rows) {
    const node = nodeMap.get(row.id)!;
    if (row.parentId && nodeMap.has(row.parentId)) {
      nodeMap.get(row.parentId)!.children.push(node);
    } else if (row.parentId === null) {
      roots.push(node);
    }
  }

  return roots;
}

export async function getPublicCategoryBySlug(
  slug: string,
  db: PrismaClient = defaultPrisma,
): Promise<PublicCategoryDetailDto> {
  const rows = await fetchActiveCategoryRows(db);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const target = rows.find((r) => r.slug === slug);

  if (!target) {
    throw new AppError(404, 'NOT_FOUND', 'Category not found');
  }

  const children = rows
    .filter((r) => r.parentId === target.id)
    .map(toPublicCategoryDto);

  return {
    ...toPublicCategoryDto(target),
    breadcrumbs: buildCategoryBreadcrumbs(target.id, byId),
    children,
  };
}

function getOrderBySql(sort: ListProductsQuery['sort']): Prisma.Sql {
  switch (sort) {
    case 'price_asc':
      return Prisma.sql`ORDER BY p.base_price_minor ASC, p.id ASC`;
    case 'price_desc':
      return Prisma.sql`ORDER BY p.base_price_minor DESC, p.id ASC`;
    case 'name_asc':
      return Prisma.sql`ORDER BY p.name ASC, p.id ASC`;
    case 'name_desc':
      return Prisma.sql`ORDER BY p.name DESC, p.id ASC`;
    case 'best_selling':
      return Prisma.sql`ORDER BY p.sold_count DESC, p.id ASC`;
    case 'newest':
    default:
      return Prisma.sql`ORDER BY p.created_at DESC, p.id ASC`;
  }
}

export async function listPublicProducts(
  query: ListProductsQuery,
  db: PrismaClient = defaultPrisma,
): Promise<{ items: PublicProductListItemDto[]; meta: PaginationMeta }> {
  const storeCurrency = await resolveStoreCurrency(db);

  if (query.currency !== undefined && query.currency !== storeCurrency.currencyCode) {
    throw new AppError(
      400,
      'UNSUPPORTED_CURRENCY',
      `Currency ${query.currency} is not supported; store currency is ${storeCurrency.currencyCode}`,
    );
  }

  let allowedCategoryIds: string[] | null = null;
  if (query.category !== undefined) {
    const activeCategories = await fetchActiveCategoryRows(db);
    const isUuid = uuidSchema.safeParse(query.category).success;
    const matched = activeCategories.find((c) =>
      isUuid ? c.id === query.category : c.slug === query.category,
    );

    if (!matched) {
      return {
        items: [],
        meta: buildPaginationMeta(query.page, query.limit, 0),
      };
    }

    allowedCategoryIds = query.includeSubcategories
      ? collectDescendantCategoryIds(matched.id, activeCategories)
      : [matched.id];
  }

  const conditions: Prisma.Sql[] = [Prisma.sql`p.is_active = true`];

  if (allowedCategoryIds !== null) {
    conditions.push(Prisma.sql`p.category_id = ANY(${allowedCategoryIds}::uuid[])`);
  }

  if (query.q !== undefined) {
    const likePattern = `%${escapeLikePattern(query.q)}%`;
    conditions.push(Prisma.sql`(
      p.name ILIKE ${likePattern} ESCAPE '!'
      OR COALESCE(p.subtitle, '') ILIKE ${likePattern} ESCAPE '!'
      OR COALESCE(p.brand, '') ILIKE ${likePattern} ESCAPE '!'
      OR COALESCE(p.description, '') ILIKE ${likePattern} ESCAPE '!'
    )`);
  }

  if (query.brand !== undefined) {
    conditions.push(Prisma.sql`LOWER(COALESCE(p.brand, '')) = LOWER(${query.brand})`);
  }

  if (query.featured !== undefined) {
    conditions.push(Prisma.sql`p.is_featured = ${query.featured}`);
  }

  if (query.inStock !== undefined) {
    const inStockSubquery = Prisma.sql`EXISTS (
      SELECT 1
      FROM product_variants pv
      WHERE pv.product_id = p.id
        AND pv.is_active = true
        AND (pv.stock_quantity - pv.reserved_quantity) > 0
    )`;
    conditions.push(
      query.inStock ? inStockSubquery : Prisma.sql`NOT ${inStockSubquery}`,
    );
  }

  const requiresPriceCurrencyRestriction =
    query.minPrice !== undefined ||
    query.maxPrice !== undefined ||
    query.sort === 'price_asc' ||
    query.sort === 'price_desc';

  if (query.currency !== undefined) {
    conditions.push(Prisma.sql`p.currency_code = ${storeCurrency.currencyCode}`);
  }

  if (requiresPriceCurrencyRestriction) {
    conditions.push(
      Prisma.sql`p.currency_code = ${storeCurrency.currencyCode} AND p.currency_exponent = ${storeCurrency.currencyExponent}`,
    );
  }

  if (query.minPrice !== undefined) {
    conditions.push(Prisma.sql`p.base_price_minor >= ${query.minPrice}`);
  }

  if (query.maxPrice !== undefined) {
    conditions.push(Prisma.sql`p.base_price_minor <= ${query.maxPrice}`);
  }

  const whereSql = Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`;
  const orderBySql = getOrderBySql(query.sort);
  const offset = getPaginationOffset(query.page, query.limit);

  const activeTreeCte = Prisma.sql`
    WITH RECURSIVE active_tree AS (
      SELECT c.id, c.name, c.slug, ARRAY[c.id] AS path
      FROM categories c
      WHERE c.parent_id IS NULL AND c.is_active = true
      UNION ALL
      SELECT c.id, c.name, c.slug, at.path || c.id
      FROM categories c
      INNER JOIN active_tree at ON c.parent_id = at.id
      WHERE c.is_active = true AND NOT (c.id = ANY(at.path))
    )
  `;

  const [countRows, productRows] = await Promise.all([
    db.$queryRaw<Array<{ total: number }>>(Prisma.sql`
      ${activeTreeCte}
      SELECT COUNT(*)::int AS total
      FROM products p
      INNER JOIN active_tree at ON at.id = p.category_id
      ${whereSql}
    `),
    db.$queryRaw<ProductListSqlRow[]>(Prisma.sql`
      ${activeTreeCte}
      SELECT
        p.id::text AS id,
        p.category_id::text AS "categoryId",
        at.name AS "categoryName",
        at.slug AS "categorySlug",
        p.name,
        p.slug,
        p.subtitle,
        p.brand,
        p.is_featured AS "isFeatured",
        p.base_price_minor AS "basePriceMinor",
        p.compare_at_price_minor AS "compareAtPriceMinor",
        p.currency_code AS "currencyCode",
        p.currency_exponent AS "currencyExponent"
      FROM products p
      INNER JOIN active_tree at ON at.id = p.category_id
      ${whereSql}
      ${orderBySql}
      LIMIT ${query.limit}
      OFFSET ${offset}
    `),
  ]);

  const total = countRows[0]?.total ?? 0;
  const meta = buildPaginationMeta(query.page, query.limit, total);

  if (productRows.length === 0) {
    return { items: [], meta };
  }

  const productIds = productRows.map((p) => p.id);

  const [variants, images] = await Promise.all([
    db.productVariant.findMany({
      where: {
        productId: { in: productIds },
        isActive: true,
      },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        productId: true,
        stockQuantity: true,
        reservedQuantity: true,
      },
    }),
    db.productImage.findMany({
      where: {
        productId: { in: productIds },
        OR: [{ variantId: null }, { variant: { isActive: true } }],
      },
      orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        productId: true,
        variantId: true,
        url: true,
        altText: true,
        sortOrder: true,
        isPrimary: true,
      },
    }),
  ]);

  const variantsByProduct = new Map<string, typeof variants>();
  for (const variant of variants) {
    const list = variantsByProduct.get(variant.productId);
    if (list) {
      list.push(variant);
    } else {
      variantsByProduct.set(variant.productId, [variant]);
    }
  }

  const imagesByProduct = new Map<string, typeof images>();
  for (const image of images) {
    const list = imagesByProduct.get(image.productId);
    if (list) {
      list.push(image);
    } else {
      imagesByProduct.set(image.productId, [image]);
    }
  }

  const items: PublicProductListItemDto[] = productRows.map((row) => {
    const productVariants = variantsByProduct.get(row.id) ?? [];
    const productImages = imagesByProduct.get(row.id) ?? [];

    return {
      id: row.id,
      categoryId: row.categoryId,
      category: {
        id: row.categoryId,
        name: row.categoryName,
        slug: row.categorySlug,
      },
      name: row.name,
      slug: row.slug,
      subtitle: row.subtitle,
      brand: row.brand,
      isFeatured: row.isFeatured,
      basePriceMinor: serializeMinorUnits(row.basePriceMinor),
      compareAtPriceMinor: serializeOptionalMinorUnits(row.compareAtPriceMinor),
      currencyCode: row.currencyCode,
      currencyExponent: row.currencyExponent,
      inStock: productVariants.some((v) => isVariantInStock(v.stockQuantity, v.reservedQuantity)),
      defaultVariantId: productVariants[0]?.id ?? null,
      primaryImage: selectPrimaryImage(productImages),
    };
  });

  return { items, meta };
}

export async function getPublicProductByIdentifier(
  slugOrId: string,
  db: PrismaClient = defaultPrisma,
): Promise<PublicProductDetailDto> {
  const isUuid = uuidSchema.safeParse(slugOrId).success;

  const product = await db.product.findFirst({
    where: {
      ...(isUuid ? { id: slugOrId } : { slug: slugOrId }),
      isActive: true,
    },
    select: {
      id: true,
      categoryId: true,
      name: true,
      slug: true,
      subtitle: true,
      description: true,
      brand: true,
      isFeatured: true,
      basePriceMinor: true,
      compareAtPriceMinor: true,
      currencyCode: true,
      currencyExponent: true,
      createdAt: true,
      updatedAt: true,
      variants: {
        where: { isActive: true },
        orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          sku: true,
          title: true,
          attributes: true,
          priceMinor: true,
          compareAtPriceMinor: true,
          currencyCode: true,
          currencyExponent: true,
          stockQuantity: true,
          reservedQuantity: true,
          isDefault: true,
        },
      },
      images: {
        where: {
          OR: [{ variantId: null }, { variant: { isActive: true } }],
        },
        orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          variantId: true,
          url: true,
          altText: true,
          sortOrder: true,
          isPrimary: true,
        },
      },
    },
  });

  if (!product) {
    throw new AppError(404, 'NOT_FOUND', 'Product not found');
  }

  const activeCategories = await fetchActiveCategoryRows(db);
  const byId = new Map(activeCategories.map((c) => [c.id, c]));
  const category = byId.get(product.categoryId);

  if (!category) {
    throw new AppError(404, 'NOT_FOUND', 'Product not found');
  }

  const publicVariants = product.variants.map(toPublicProductVariantDto);
  const publicImages = product.images.map(toPublicProductImageDto);

  return {
    id: product.id,
    categoryId: product.categoryId,
    category: {
      id: category.id,
      name: category.name,
      slug: category.slug,
    },
    breadcrumbs: buildCategoryBreadcrumbs(category.id, byId),
    name: product.name,
    slug: product.slug,
    subtitle: product.subtitle,
    description: product.description,
    brand: product.brand,
    isFeatured: product.isFeatured,
    basePriceMinor: serializeMinorUnits(product.basePriceMinor),
    compareAtPriceMinor: serializeOptionalMinorUnits(product.compareAtPriceMinor),
    currencyCode: product.currencyCode,
    currencyExponent: product.currencyExponent,
    inStock: product.variants.some((v) => isVariantInStock(v.stockQuantity, v.reservedQuantity)),
    defaultVariantId: publicVariants[0]?.id ?? null,
    primaryImage: selectPrimaryImage(product.images),
    variants: publicVariants,
    images: publicImages,
    createdAt: product.createdAt.toISOString(),
    updatedAt: product.updatedAt.toISOString(),
  };
}
