import type { PaginationMeta } from './api.ts';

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

export type MinorUnitsQueryValue = string | bigint | number;

export interface ListProductsParams {
  page?: number;
  limit?: number;
  q?: string;
  category?: string;
  includeSubcategories?: boolean;
  brand?: string;
  featured?: boolean;
  inStock?: boolean;
  currency?: string;
  minPrice?: MinorUnitsQueryValue;
  maxPrice?: MinorUnitsQueryValue;
  sort?: ProductSortOption;
}

export interface PaginatedProductsResult {
  items: PublicProductListItemDto[];
  pagination: PaginationMeta;
}
