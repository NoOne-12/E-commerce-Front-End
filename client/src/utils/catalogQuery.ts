import {
  PRODUCT_SORT_OPTIONS,
  type ListProductsParams,
  type ProductSortOption,
} from '../types/catalog.ts';
import { MAX_MINOR_DIGITS } from './currency.ts';

export const CATALOG_QUERY_KEYS = [
  'q',
  'category',
  'includeSubcategories',
  'brand',
  'inStock',
  'minPrice',
  'maxPrice',
  'sort',
  'page',
] as const;

export const MAX_SEARCH_QUERY_LENGTH = 200;
export const MAX_FILTER_IDENTIFIER_LENGTH = 120;

export interface ShopQueryState {
  q: string | null;
  category: string | null;
  includeSubcategories: boolean;
  brand: string | null;
  inStock: boolean;
  minPrice: string | null;
  maxPrice: string | null;
  sort: ProductSortOption;
  page: number;
}

const VALID_SORT_SET = new Set<string>(PRODUCT_SORT_OPTIONS);
const CATEGORY_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CATEGORY_SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function normalizeSearchInput(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

function sanitizeSearchQuery(raw: string | null): string | null {
  if (!raw) {
    return null;
  }
  const normalized = normalizeSearchInput(raw);
  if (normalized.length === 0) {
    return null;
  }
  if (normalized.length > MAX_SEARCH_QUERY_LENGTH) {
    const truncated = normalized.slice(0, MAX_SEARCH_QUERY_LENGTH).trim();
    return truncated.length > 0 ? truncated : null;
  }
  return normalized;
}

function sanitizeBoundedString(raw: string | null, maxLength: number): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    return null;
  }
  return trimmed;
}

function sanitizeCategoryParam(raw: string | null): string | null {
  const bounded = sanitizeBoundedString(raw, MAX_FILTER_IDENTIFIER_LENGTH);
  if (!bounded) {
    return null;
  }
  if (CATEGORY_UUID_REGEX.test(bounded) || CATEGORY_SLUG_REGEX.test(bounded)) {
    return bounded;
  }
  return null;
}

function sanitizeMinorPriceParam(raw: string | null): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const normalized = trimmed.replace(/^0+(?=\d)/, '');
  if (normalized.length > MAX_MINOR_DIGITS) {
    return null;
  }
  return normalized;
}

function sanitizeSortParam(raw: string | null): ProductSortOption {
  if (raw && VALID_SORT_SET.has(raw)) {
    return raw as ProductSortOption;
  }
  return 'newest';
}

function sanitizePageParam(raw: string | null): number {
  if (!raw) {
    return 1;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return 1;
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return 1;
  }
  return parsed;
}

/**
 * Parses and deterministically sanitizes catalog URL query parameters.
 * If minPrice exceeds maxPrice, both are discarded from the effective state.
 */
export function parseShopQueryParams(searchParams: URLSearchParams): ShopQueryState {
  const q = sanitizeSearchQuery(searchParams.get('q'));
  const category = sanitizeCategoryParam(searchParams.get('category'));
  const includeSubcategories =
    category !== null ? searchParams.get('includeSubcategories') !== 'false' : true;
  const brand = sanitizeBoundedString(searchParams.get('brand'), MAX_FILTER_IDENTIFIER_LENGTH);
  const inStock = searchParams.get('inStock') === 'true';

  let minPrice = sanitizeMinorPriceParam(searchParams.get('minPrice'));
  let maxPrice = sanitizeMinorPriceParam(searchParams.get('maxPrice'));

  if (minPrice !== null && maxPrice !== null && BigInt(minPrice) > BigInt(maxPrice)) {
    minPrice = null;
    maxPrice = null;
  }

  const sort = sanitizeSortParam(searchParams.get('sort'));
  const page = sanitizePageParam(searchParams.get('page'));

  return {
    q,
    category,
    includeSubcategories,
    brand,
    inStock,
    minPrice,
    maxPrice,
    sort,
    page,
  };
}

/**
 * Serializes ShopQueryState into a cloned URLSearchParams while preserving
 * all unrelated query parameters.
 */
export function serializeShopQueryState(
  current: URLSearchParams,
  state: ShopQueryState,
): URLSearchParams {
  const next = new URLSearchParams(current);

  for (const key of CATALOG_QUERY_KEYS) {
    next.delete(key);
  }

  if (state.q) {
    next.set('q', state.q);
  }
  if (state.category) {
    next.set('category', state.category);
    if (!state.includeSubcategories) {
      next.set('includeSubcategories', 'false');
    }
  }
  if (state.brand) {
    next.set('brand', state.brand);
  }
  if (state.inStock) {
    next.set('inStock', 'true');
  }
  if (state.minPrice !== null) {
    next.set('minPrice', state.minPrice);
  }
  if (state.maxPrice !== null) {
    next.set('maxPrice', state.maxPrice);
  }
  if (state.sort !== 'newest') {
    next.set('sort', state.sort);
  }
  if (state.page > 1) {
    next.set('page', String(state.page));
  }

  return next;
}

export interface BuildNextSearchParamsOptions {
  resetPage?: boolean;
}

export function buildNextShopSearchParams(
  current: URLSearchParams,
  patch: Partial<ShopQueryState>,
  options: BuildNextSearchParamsOptions = { resetPage: true },
): URLSearchParams {
  const currentState = parseShopQueryParams(current);
  const nextCategory =
    patch.category !== undefined ? sanitizeCategoryParam(patch.category) : currentState.category;

  const merged: ShopQueryState = {
    ...currentState,
    ...patch,
    category: nextCategory,
    includeSubcategories:
      nextCategory === null
        ? true
        : patch.includeSubcategories !== undefined
          ? patch.includeSubcategories
          : currentState.includeSubcategories,
    page: options.resetPage ? 1 : (patch.page ?? currentState.page),
  };

  if (
    merged.minPrice !== null &&
    merged.maxPrice !== null &&
    BigInt(merged.minPrice) > BigInt(merged.maxPrice)
  ) {
    merged.minPrice = null;
    merged.maxPrice = null;
  }

  return serializeShopQueryState(current, merged);
}

export function clearCatalogSearchParams(current: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(current);
  for (const key of CATALOG_QUERY_KEYS) {
    next.delete(key);
  }
  return next;
}

export function toListProductsParams(state: ShopQueryState): ListProductsParams {
  const params: ListProductsParams = {
    page: state.page,
    sort: state.sort,
  };

  if (state.q) {
    params.q = state.q;
  }
  if (state.category) {
    params.category = state.category;
    if (!state.includeSubcategories) {
      params.includeSubcategories = false;
    }
  }
  if (state.brand) {
    params.brand = state.brand;
  }
  if (state.inStock) {
    params.inStock = true;
  }
  if (state.minPrice !== null) {
    params.minPrice = state.minPrice;
  }
  if (state.maxPrice !== null) {
    params.maxPrice = state.maxPrice;
  }

  return params;
}

export function countActiveCatalogFilters(state: ShopQueryState): number {
  let count = 0;
  if (state.q) count += 1;
  if (state.category) count += 1;
  if (state.category && !state.includeSubcategories) count += 1;
  if (state.brand) count += 1;
  if (state.inStock) count += 1;
  if (state.minPrice !== null || state.maxPrice !== null) count += 1;
  if (state.sort !== 'newest') count += 1;
  return count;
}

export function hasActiveCatalogFilters(state: ShopQueryState): boolean {
  return countActiveCatalogFilters(state) > 0;
}
