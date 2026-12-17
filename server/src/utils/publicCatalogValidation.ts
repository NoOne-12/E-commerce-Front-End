import type { ProductImage, ProductVariant } from '@prisma/client';
import { z } from 'zod';
import { currencyCodeSchema, slugSchema } from './catalogValidation.js';
import { minorUnitsInputSchema, serializeMinorUnits, serializeOptionalMinorUnits } from './money.js';
import { paginationQuerySchema } from './pagination.js';

export const CATEGORY_VIEW_MODES = ['tree', 'flat'] as const;
export type CategoryViewMode = (typeof CATEGORY_VIEW_MODES)[number];

export const PRODUCT_SORT_OPTIONS = [
  'newest',
  'price_asc',
  'price_desc',
  'name_asc',
  'name_desc',
  'best_selling',
] as const;
export type ProductSortOption = (typeof PRODUCT_SORT_OPTIONS)[number];

const uuidSchema = z.string().uuid();

const strictBooleanQuerySchema = z.enum(['true', 'false']).transform((val) => val === 'true');

/**
 * Normalizes a storefront search query by trimming surrounding whitespace
 * and collapsing internal whitespace runs to a single space.
 */
export function normalizeSearchQuery(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

export const categorySlugParamsSchema = z
  .object({
    slug: slugSchema,
  })
  .strict();

export const listCategoriesQuerySchema = z
  .object({
    view: z.enum(CATEGORY_VIEW_MODES).default('tree'),
  })
  .strict();

export const productIdentifierParamsSchema = z
  .object({
    slugOrId: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .refine(
        (val) => uuidSchema.safeParse(val).success || slugSchema.safeParse(val).success,
        'Identifier must be a valid UUID or slug',
      ),
  })
  .strict();

export const listProductsQuerySchema = paginationQuerySchema
  .extend({
    q: z
      .string()
      .max(200, 'Search query must not exceed 200 characters')
      .transform(normalizeSearchQuery)
      .transform((val) => (val.length === 0 ? undefined : val))
      .optional(),
    category: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .refine(
        (val) => uuidSchema.safeParse(val).success || slugSchema.safeParse(val).success,
        'Category filter must be a valid UUID or slug',
      )
      .optional(),
    includeSubcategories: strictBooleanQuerySchema.default('true'),
    brand: z
      .string()
      .trim()
      .min(1, 'Brand filter must not be empty')
      .max(120, 'Brand filter must not exceed 120 characters')
      .optional(),
    featured: strictBooleanQuerySchema.optional(),
    inStock: strictBooleanQuerySchema.optional(),
    currency: currencyCodeSchema.optional(),
    minPrice: minorUnitsInputSchema.optional(),
    maxPrice: minorUnitsInputSchema.optional(),
    sort: z.enum(PRODUCT_SORT_OPTIONS).default('newest'),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (
      data.minPrice !== undefined &&
      data.maxPrice !== undefined &&
      data.minPrice > data.maxPrice
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['minPrice'],
        message: 'minPrice must be less than or equal to maxPrice',
      });
    }
  });

export type ListCategoriesQuery = z.infer<typeof listCategoriesQuerySchema>;
export type ListProductsQuery = z.infer<typeof listProductsQuerySchema>;

// ============================================================================
// Public Storefront DTOs (strictly separated from admin DTOs)
// ============================================================================

export interface PublicCategoryBreadcrumbDto {
  id: string;
  name: string;
  slug: string;
}

export interface PublicCategoryDto {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  parentId: string | null;
  sortOrder: number;
  productCount: number;
}

export interface PublicCategoryTreeNodeDto extends PublicCategoryDto {
  children: PublicCategoryTreeNodeDto[];
}

export interface PublicCategoryDetailDto extends PublicCategoryDto {
  breadcrumbs: PublicCategoryBreadcrumbDto[];
  children: PublicCategoryDto[];
}

export interface PublicProductImageDto {
  id: string;
  variantId: string | null;
  url: string;
  altText: string | null;
  sortOrder: number;
  isPrimary: boolean;
}

export interface PublicProductVariantDto {
  id: string;
  sku: string;
  title: string;
  attributes: unknown;
  priceMinor: string;
  compareAtPriceMinor: string | null;
  currencyCode: string;
  currencyExponent: number;
  inStock: boolean;
  isDefault: boolean;
}

export interface PublicProductCategoryRefDto {
  id: string;
  name: string;
  slug: string;
}

export interface PublicProductListItemDto {
  id: string;
  categoryId: string;
  category: PublicProductCategoryRefDto;
  name: string;
  slug: string;
  subtitle: string | null;
  brand: string | null;
  isFeatured: boolean;
  basePriceMinor: string;
  compareAtPriceMinor: string | null;
  currencyCode: string;
  currencyExponent: number;
  inStock: boolean;
  defaultVariantId: string | null;
  primaryImage: PublicProductImageDto | null;
}

export interface PublicProductDetailDto extends PublicProductListItemDto {
  description: string | null;
  breadcrumbs: PublicCategoryBreadcrumbDto[];
  variants: PublicProductVariantDto[];
  images: PublicProductImageDto[];
  createdAt: string;
  updatedAt: string;
}

export function isVariantInStock(stockQuantity: number, reservedQuantity: number): boolean {
  return stockQuantity - reservedQuantity > 0;
}

export function toPublicProductVariantDto(
  variant: Pick<
    ProductVariant,
    | 'id'
    | 'sku'
    | 'title'
    | 'attributes'
    | 'priceMinor'
    | 'compareAtPriceMinor'
    | 'currencyCode'
    | 'currencyExponent'
    | 'stockQuantity'
    | 'reservedQuantity'
    | 'isDefault'
  >,
): PublicProductVariantDto {
  return {
    id: variant.id,
    sku: variant.sku,
    title: variant.title,
    attributes: variant.attributes,
    priceMinor: serializeMinorUnits(variant.priceMinor),
    compareAtPriceMinor: serializeOptionalMinorUnits(variant.compareAtPriceMinor),
    currencyCode: variant.currencyCode,
    currencyExponent: variant.currencyExponent,
    inStock: isVariantInStock(variant.stockQuantity, variant.reservedQuantity),
    isDefault: variant.isDefault,
  };
}

export function toPublicProductImageDto(
  image: Pick<ProductImage, 'id' | 'variantId' | 'url' | 'altText' | 'sortOrder' | 'isPrimary'>,
): PublicProductImageDto {
  return {
    id: image.id,
    variantId: image.variantId,
    url: image.url,
    altText: image.altText,
    sortOrder: image.sortOrder,
    isPrimary: image.isPrimary,
  };
}

/**
 * Selects the primary image from an already-filtered list of eligible images
 * (`variantId IS NULL OR linked variant is active`) using deterministic ordering:
 * `isPrimary DESC, sortOrder ASC, id ASC`.
 */
export function selectPrimaryImage<
  T extends Pick<ProductImage, 'id' | 'variantId' | 'url' | 'altText' | 'sortOrder' | 'isPrimary'>,
>(eligibleImages: readonly T[]): PublicProductImageDto | null {
  if (eligibleImages.length === 0) {
    return null;
  }

  const sorted = [...eligibleImages].sort((a, b) => {
    if (a.isPrimary !== b.isPrimary) {
      return a.isPrimary ? -1 : 1;
    }
    if (a.sortOrder !== b.sortOrder) {
      return a.sortOrder - b.sortOrder;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return toPublicProductImageDto(sorted[0]);
}
