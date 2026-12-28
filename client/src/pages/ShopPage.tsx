import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  CatalogFilters,
  type CatalogCurrencyInfo,
} from '../components/catalog/CatalogFilters.tsx';
import {
  CatalogEmptyState,
  CatalogErrorState,
  ProductGridSkeleton,
} from '../components/catalog/CatalogState.tsx';
import { CategoryNav } from '../components/catalog/CategoryNav.tsx';
import { PaginationControls } from '../components/catalog/PaginationControls.tsx';
import { ProductCard } from '../components/catalog/ProductCard.tsx';
import { ShopToolbar } from '../components/catalog/ShopToolbar.tsx';
import { useDebouncedCallback } from '../hooks/useDebouncedValue.ts';
import { ApiError } from '../services/apiClient.ts';
import { getCategories, listProducts } from '../services/catalogApi.ts';
import type { PaginationMeta } from '../types/api.ts';
import type {
  ProductSortOption,
  PublicCategoryTreeNodeDto,
  PublicProductListItemDto,
} from '../types/catalog.ts';
import {
  buildNextShopSearchParams,
  clearCatalogSearchParams,
  countActiveCatalogFilters,
  hasActiveCatalogFilters,
  normalizeSearchInput,
  parseShopQueryParams,
  serializeShopQueryState,
  toListProductsParams,
} from '../utils/catalogQuery.ts';

function applySearchParamsIfChanged(
  prev: URLSearchParams,
  next: URLSearchParams,
): URLSearchParams {
  return next.toString() === prev.toString() ? prev : next;
}

function findCategoryBySlug(
  nodes: readonly PublicCategoryTreeNodeDto[],
  slug: string,
): PublicCategoryTreeNodeDto | null {
  for (const node of nodes) {
    if (node.slug === slug) {
      return node;
    }
    if (node.children.length > 0) {
      const nested = findCategoryBySlug(node.children, slug);
      if (nested) {
        return nested;
      }
    }
  }
  return null;
}

function mergeDiscoveredBrands(
  existing: readonly string[],
  items: readonly PublicProductListItemDto[],
): string[] {
  const byLower = new Map<string, string>();
  for (const brand of existing) {
    byLower.set(brand.toLowerCase(), brand);
  }
  let changed = false;
  for (const item of items) {
    if (!item.brand) continue;
    const trimmed = item.brand.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!byLower.has(key)) {
      byLower.set(key, trimmed);
      changed = true;
    }
  }
  if (!changed) {
    return existing as string[];
  }
  return Array.from(byLower.values()).sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: 'base' }),
  );
}

function formatResultSummary(shownCount: number, pagination: PaginationMeta): string {
  if (pagination.total === 0) {
    return 'No products found';
  }
  if (shownCount === 0) {
    return `Page ${pagination.page} of ${pagination.totalPages} (${pagination.total} ${
      pagination.total === 1 ? 'product' : 'products'
    })`;
  }
  const start = (pagination.page - 1) * pagination.limit + 1;
  const end = start + shownCount - 1;
  return `Showing ${start}–${end} of ${pagination.total} ${
    pagination.total === 1 ? 'product' : 'products'
  } (Page ${pagination.page} of ${pagination.totalPages})`;
}

export function ShopPage() {
  const [searchParams, setSearchParams] = useSearchParams();

  const queryState = useMemo(() => parseShopQueryParams(searchParams), [searchParams]);
  const queryParamsKey = useMemo(
    () => serializeShopQueryState(new URLSearchParams(), queryState).toString(),
    [queryState],
  );

  // Sanitize malformed or non-canonical catalog URL parameters via replace.
  useEffect(() => {
    const canonical = serializeShopQueryState(searchParams, queryState);
    if (canonical.toString() !== searchParams.toString()) {
      setSearchParams(canonical, { replace: true });
    }
  }, [searchParams, queryState, setSearchParams]);

  const [searchInput, setSearchInput] = useState<string>(() => queryState.q ?? '');
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);

  const [categories, setCategories] = useState<PublicCategoryTreeNodeDto[]>([]);
  const [isLoadingCategories, setIsLoadingCategories] = useState(true);
  const [categoriesError, setCategoriesError] = useState<string | null>(null);
  const [categoriesRetryKey, setCategoriesRetryKey] = useState(0);

  const [products, setProducts] = useState<PublicProductListItemDto[]>([]);
  const [pagination, setPagination] = useState<PaginationMeta | null>(null);
  const [isLoadingProducts, setIsLoadingProducts] = useState(true);
  const [productsError, setProductsError] = useState<string | null>(null);
  const [productsRetryKey, setProductsRetryKey] = useState(0);

  const [discoveredBrands, setDiscoveredBrands] = useState<string[]>([]);
  const [lastKnownCurrency, setLastKnownCurrency] = useState<CatalogCurrencyInfo | null>(null);

  const productsRequestIdRef = useRef(0);

  const commitDebouncedSearch = useCallback(
    (rawValue: string) => {
      const normalized = normalizeSearchInput(rawValue);
      const nextQ = normalized.length > 0 ? normalized : null;
      setSearchParams(
        (prev) => {
          const current = parseShopQueryParams(prev);
          if (current.q === nextQ) {
            return prev;
          }
          return buildNextShopSearchParams(prev, { q: nextQ }, { resetPage: true });
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const { schedule: scheduleSearchDebounce, cancel: cancelSearchDebounce } =
    useDebouncedCallback(commitDebouncedSearch, 300);

  // Sync local search input when URL `q` changes externally (Back/Forward, Clear All).
  useEffect(() => {
    cancelSearchDebounce();
    setSearchInput(queryState.q ?? '');
  }, [queryState.q, cancelSearchDebounce]);

  useEffect(() => {
    const controller = new AbortController();
    setIsLoadingCategories(true);
    setCategoriesError(null);

    getCategories('tree', controller.signal)
      .then((data) => {
        if (controller.signal.aborted) {
          return;
        }
        setCategories(data);
        setIsLoadingCategories(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || (err instanceof ApiError && err.isAborted)) {
          return;
        }
        setCategoriesError(
          err instanceof Error ? err.message : 'Failed to load product categories.',
        );
        setIsLoadingCategories(false);
      });

    return () => {
      controller.abort();
    };
  }, [categoriesRetryKey]);

  useEffect(() => {
    const controller = new AbortController();
    const requestId = productsRequestIdRef.current + 1;
    productsRequestIdRef.current = requestId;

    // Clear previous items immediately so stale products never appear under new filters.
    setIsLoadingProducts(true);
    setProductsError(null);
    setProducts([]);
    setPagination(null);

    const requestParams = toListProductsParams(queryState);

    listProducts(requestParams, controller.signal)
      .then((result) => {
        if (controller.signal.aborted || requestId !== productsRequestIdRef.current) {
          return;
        }
        setProducts(result.items);
        setPagination(result.pagination);
        setDiscoveredBrands((prev) => mergeDiscoveredBrands(prev, result.items));
        if (result.items.length > 0) {
          const first = result.items[0];
          setLastKnownCurrency({
            code: first.currencyCode,
            exponent: first.currencyExponent,
          });
        }
        setIsLoadingProducts(false);
      })
      .catch((err: unknown) => {
        if (
          controller.signal.aborted ||
          (err instanceof ApiError && err.isAborted) ||
          requestId !== productsRequestIdRef.current
        ) {
          return;
        }
        setProductsError(err instanceof Error ? err.message : 'Failed to load products.');
        setIsLoadingProducts(false);
      });

    return () => {
      controller.abort();
    };
    // queryParamsKey deterministically tracks all sanitized catalog query parameters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryParamsKey, productsRetryKey]);

  const handleSearchInputChange = (value: string) => {
    setSearchInput(value);
    scheduleSearchDebounce(value);
  };

  const handleSearchSubmit = () => {
    cancelSearchDebounce();
    const normalized = normalizeSearchInput(searchInput);
    const nextQ = normalized.length > 0 ? normalized : null;
    setSearchInput(normalized);
    setSearchParams((prev) => {
      const current = parseShopQueryParams(prev);
      if (current.q === nextQ) {
        return prev;
      }
      return buildNextShopSearchParams(prev, { q: nextQ }, { resetPage: true });
    });
  };

  const handleSearchClear = () => {
    cancelSearchDebounce();
    setSearchInput('');
    setSearchParams((prev) => {
      const current = parseShopQueryParams(prev);
      if (current.q === null) {
        return prev;
      }
      return buildNextShopSearchParams(prev, { q: null }, { resetPage: true });
    });
  };

  const handleSelectCategory = (slug: string | null) => {
    const normalized = slug && slug.trim().length > 0 ? slug.trim() : null;
    setSearchParams((prev) =>
      applySearchParamsIfChanged(
        prev,
        buildNextShopSearchParams(prev, { category: normalized }, { resetPage: true }),
      ),
    );
  };

  const handleIncludeSubcategoriesChange = (include: boolean) => {
    setSearchParams((prev) =>
      applySearchParamsIfChanged(
        prev,
        buildNextShopSearchParams(
          prev,
          { includeSubcategories: include },
          { resetPage: true },
        ),
      ),
    );
  };

  const handleBrandChange = (brand: string | null) => {
    const normalized = brand && brand.trim().length > 0 ? brand.trim() : null;
    setSearchParams((prev) =>
      applySearchParamsIfChanged(
        prev,
        buildNextShopSearchParams(prev, { brand: normalized }, { resetPage: true }),
      ),
    );
  };

  const handleInStockChange = (inStock: boolean) => {
    setSearchParams((prev) =>
      applySearchParamsIfChanged(
        prev,
        buildNextShopSearchParams(prev, { inStock }, { resetPage: true }),
      ),
    );
  };

  const handlePriceRangeChange = (minMinor: string | null, maxMinor: string | null) => {
    setSearchParams((prev) =>
      applySearchParamsIfChanged(
        prev,
        buildNextShopSearchParams(
          prev,
          { minPrice: minMinor, maxPrice: maxMinor },
          { resetPage: true },
        ),
      ),
    );
  };

  const handleSortChange = (sort: ProductSortOption) => {
    setSearchParams((prev) =>
      applySearchParamsIfChanged(
        prev,
        buildNextShopSearchParams(prev, { sort }, { resetPage: true }),
      ),
    );
  };

  const handlePageChange = (page: number) => {
    setSearchParams((prev) =>
      applySearchParamsIfChanged(
        prev,
        buildNextShopSearchParams(prev, { page }, { resetPage: false }),
      ),
    );
  };

  const handleClearAllFilters = () => {
    cancelSearchDebounce();
    setSearchInput('');
    setSearchParams((prev) =>
      applySearchParamsIfChanged(prev, clearCatalogSearchParams(prev)),
    );
  };

  const selectedCategory = useMemo(
    () =>
      queryState.category ? findCategoryBySlug(categories, queryState.category) : null,
    [categories, queryState.category],
  );

  const activeFilters = hasActiveCatalogFilters(queryState);
  const activeFilterCount = countActiveCatalogFilters(queryState);

  const isOutOfRangePage =
    !isLoadingProducts &&
    !productsError &&
    pagination !== null &&
    pagination.total > 0 &&
    products.length === 0 &&
    queryState.page > pagination.totalPages;

  const pageHeading = selectedCategory
    ? selectedCategory.name
    : queryState.category
      ? 'Category Products'
      : 'All Products';

  return (
    <div className="space-y-8">
      <header className="rounded-2xl bg-[var(--color-surface-muted)] px-6 py-8 sm:px-10">
        <p className="text-xs font-semibold uppercase tracking-wider text-[var(--color-brand-accent)]">
          Storefront Catalog
        </p>
        <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-black sm:text-3xl">
              {pageHeading}
            </h1>
            {selectedCategory?.description && (
              <p className="mt-2 max-w-2xl text-sm text-neutral-700">
                {selectedCategory.description}
              </p>
            )}
          </div>

          <p role="status" aria-live="polite" className="text-sm font-medium text-neutral-700">
            {isLoadingProducts
              ? 'Loading products...'
              : pagination
                ? formatResultSummary(products.length, pagination)
                : ''}
          </p>
        </div>
      </header>

      <ShopToolbar
        searchValue={searchInput}
        onSearchInputChange={handleSearchInputChange}
        onSearchSubmit={handleSearchSubmit}
        onSearchClear={handleSearchClear}
        sort={queryState.sort}
        onSortChange={handleSortChange}
        activeFilterCount={activeFilterCount}
        mobileFiltersOpen={mobileFiltersOpen}
        onToggleMobileFilters={() => setMobileFiltersOpen((prev) => !prev)}
      />

      <div className="grid gap-8 lg:grid-cols-[260px_minmax(0,1fr)] lg:items-start">
        <aside className="space-y-6 lg:sticky lg:top-24">
          <CategoryNav
            categories={categories}
            selectedSlug={queryState.category}
            onSelectCategory={handleSelectCategory}
            isLoading={isLoadingCategories}
            errorMessage={categoriesError}
            onRetry={() => setCategoriesRetryKey((prev) => prev + 1)}
          />

          <CatalogFilters
            hasSelectedCategory={queryState.category !== null}
            includeSubcategories={queryState.includeSubcategories}
            onIncludeSubcategoriesChange={handleIncludeSubcategoriesChange}
            selectedBrand={queryState.brand}
            discoveredBrands={discoveredBrands}
            onBrandChange={handleBrandChange}
            inStockOnly={queryState.inStock}
            onInStockChange={handleInStockChange}
            minPriceMinor={queryState.minPrice}
            maxPriceMinor={queryState.maxPrice}
            currencyInfo={lastKnownCurrency}
            onPriceRangeChange={handlePriceRangeChange}
            hasActiveFilters={activeFilters}
            onClearAllFilters={handleClearAllFilters}
            mobileOpen={mobileFiltersOpen}
          />
        </aside>

        <section aria-label="Product catalog results" className="space-y-6">
          {isLoadingProducts ? (
            <ProductGridSkeleton count={6} />
          ) : productsError ? (
            <div className="space-y-4">
              <CatalogErrorState
                title="Unable to load products"
                message={productsError}
                onRetry={() => setProductsRetryKey((prev) => prev + 1)}
              />
              {activeFilters && (
                <div>
                  <button
                    type="button"
                    onClick={handleClearAllFilters}
                    className="inline-flex min-h-[44px] items-center justify-center rounded-full border border-neutral-300 bg-white px-5 py-2 text-sm font-medium text-neutral-900 transition-colors hover:border-black"
                  >
                    Clear all filters
                  </button>
                </div>
              )}
            </div>
          ) : isOutOfRangePage && pagination ? (
            <CatalogEmptyState
              title="Page out of range"
              description={`Page ${queryState.page} does not exist. There ${
                pagination.totalPages === 1 ? 'is' : 'are'
              } ${pagination.totalPages} ${
                pagination.totalPages === 1 ? 'page' : 'pages'
              } of matching results.`}
              actionLabel="Go to last page"
              onAction={() => handlePageChange(pagination.totalPages)}
            />
          ) : products.length === 0 ? (
            <CatalogEmptyState
              title={
                activeFilters
                  ? 'No matching products found'
                  : 'No products available'
              }
              description={
                activeFilters
                  ? 'Try adjusting or clearing your active search, category, or filter selections.'
                  : 'There are currently no active products in the storefront catalog.'
              }
              actionLabel={activeFilters ? 'Clear all filters' : undefined}
              onAction={activeFilters ? handleClearAllFilters : undefined}
            />
          ) : (
            <>
              <ul className="grid grid-cols-1 gap-5 sm:grid-cols-2 xl:grid-cols-3">
                {products.map((product) => (
                  <li key={product.id}>
                    <ProductCard product={product} />
                  </li>
                ))}
              </ul>

              {pagination && (
                <PaginationControls
                  pagination={pagination}
                  onPageChange={handlePageChange}
                />
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}

export default ShopPage;
