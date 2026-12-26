import type { ApiResponseMeta, PaginationMeta, QueryParamValue } from '../types/api.ts';
import type {
  CategoryViewMode,
  ListProductsParams,
  MinorUnitsQueryValue,
  PaginatedProductsResult,
  PublicCategoryDetailDto,
  PublicCategoryDto,
  PublicCategoryTreeNodeDto,
  PublicProductDetailDto,
  PublicProductListItemDto,
} from '../types/catalog.ts';
import { ApiError, apiClient } from './apiClient.ts';

function normalizeOptionalString(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function serializeMinorUnitsParam(value: MinorUnitsQueryValue | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === 'bigint') {
    return value.toString(10);
  }
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? String(value) : undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function buildListProductsQuery(params?: ListProductsParams): Record<string, QueryParamValue> | undefined {
  if (!params) {
    return undefined;
  }

  const query: Record<string, QueryParamValue> = {};

  if (params.page !== undefined) {
    query.page = params.page;
  }
  if (params.limit !== undefined) {
    query.limit = params.limit;
  }

  const q = normalizeOptionalString(params.q);
  if (q !== undefined) {
    query.q = q;
  }

  const category = normalizeOptionalString(params.category);
  if (category !== undefined) {
    query.category = category;
  }

  if (typeof params.includeSubcategories === 'boolean') {
    query.includeSubcategories = params.includeSubcategories ? 'true' : 'false';
  }

  const brand = normalizeOptionalString(params.brand);
  if (brand !== undefined) {
    query.brand = brand;
  }

  if (typeof params.featured === 'boolean') {
    query.featured = params.featured ? 'true' : 'false';
  }

  if (typeof params.inStock === 'boolean') {
    query.inStock = params.inStock ? 'true' : 'false';
  }

  const currency = normalizeOptionalString(params.currency);
  if (currency !== undefined) {
    query.currency = currency;
  }

  const minPrice = serializeMinorUnitsParam(params.minPrice);
  if (minPrice !== undefined) {
    query.minPrice = minPrice;
  }

  const maxPrice = serializeMinorUnitsParam(params.maxPrice);
  if (maxPrice !== undefined) {
    query.maxPrice = maxPrice;
  }

  if (params.sort !== undefined) {
    query.sort = params.sort;
  }

  return Object.keys(query).length > 0 ? query : undefined;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function extractPaginationMeta(
  meta: ApiResponseMeta | undefined,
  requestId?: string,
): PaginationMeta {
  const source: unknown =
    meta && isPositiveInt(meta.page) ? meta : meta?.pagination;

  if (typeof source !== 'object' || source === null) {
    throw new ApiError({
      status: 200,
      code: 'INVALID_RESPONSE',
      message: 'Product listing response is missing valid pagination metadata',
      requestId,
    });
  }

  const candidate = source as Record<string, unknown>;
  if (
    !isPositiveInt(candidate.page) ||
    !isPositiveInt(candidate.limit) ||
    !isNonNegativeInt(candidate.total) ||
    !isNonNegativeInt(candidate.totalPages)
  ) {
    throw new ApiError({
      status: 200,
      code: 'INVALID_RESPONSE',
      message: 'Product listing response contains malformed pagination metadata',
      requestId,
    });
  }

  return {
    page: candidate.page,
    limit: candidate.limit,
    total: candidate.total,
    totalPages: candidate.totalPages,
  };
}

export function getCategories(
  view?: 'tree',
  signal?: AbortSignal,
): Promise<PublicCategoryTreeNodeDto[]>;
export function getCategories(
  view: 'flat',
  signal?: AbortSignal,
): Promise<PublicCategoryDto[]>;
export function getCategories(
  view: CategoryViewMode,
  signal?: AbortSignal,
): Promise<PublicCategoryTreeNodeDto[] | PublicCategoryDto[]>;
export function getCategories(
  view: CategoryViewMode = 'tree',
  signal?: AbortSignal,
): Promise<PublicCategoryTreeNodeDto[] | PublicCategoryDto[]> {
  return apiClient.get<PublicCategoryTreeNodeDto[] | PublicCategoryDto[]>('/categories', {
    query: { view },
    includeAuth: false,
    skipAuthRefresh: true,
    signal,
  });
}

export function getCategoryBySlug(
  slug: string,
  signal?: AbortSignal,
): Promise<PublicCategoryDetailDto> {
  return apiClient.get<PublicCategoryDetailDto>(`/categories/${encodeURIComponent(slug)}`, {
    includeAuth: false,
    skipAuthRefresh: true,
    signal,
  });
}

export async function listProducts(
  params?: ListProductsParams,
  signal?: AbortSignal,
): Promise<PaginatedProductsResult> {
  const result = await apiClient.requestWithMeta<PublicProductListItemDto[]>('/products', {
    method: 'GET',
    query: buildListProductsQuery(params),
    includeAuth: false,
    skipAuthRefresh: true,
    signal,
  });

  return {
    items: result.data,
    pagination: extractPaginationMeta(result.meta, result.requestId),
  };
}

export function getProductByIdentifier(
  slugOrId: string,
  signal?: AbortSignal,
): Promise<PublicProductDetailDto> {
  return apiClient.get<PublicProductDetailDto>(`/products/${encodeURIComponent(slugOrId)}`, {
    includeAuth: false,
    skipAuthRefresh: true,
    signal,
  });
}
