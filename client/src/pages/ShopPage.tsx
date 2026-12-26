import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  CatalogEmptyState,
  CatalogErrorState,
  ProductGridSkeleton,
} from '../components/catalog/CatalogState.tsx';
import { CategoryNav } from '../components/catalog/CategoryNav.tsx';
import { ProductCard } from '../components/catalog/ProductCard.tsx';
import { ApiError } from '../services/apiClient.ts';
import { getCategories, listProducts } from '../services/catalogApi.ts';
import type { PaginationMeta } from '../types/api.ts';
import type {
  PublicCategoryTreeNodeDto,
  PublicProductListItemDto,
} from '../types/catalog.ts';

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

function formatFirstPageSummary(shownCount: number, pagination: PaginationMeta): string {
  if (pagination.total === 0) {
    return 'No products found';
  }
  if (pagination.totalPages > 1 || pagination.total > shownCount) {
    return `Showing first ${shownCount} of ${pagination.total} products (Page ${pagination.page} of ${pagination.totalPages})`;
  }
  return `Showing ${shownCount} of ${pagination.total} ${pagination.total === 1 ? 'product' : 'products'} (Page 1 of 1)`;
}

export function ShopPage() {
  const [searchParams, setSearchParams] = useSearchParams();

  const rawCategory = searchParams.get('category');
  const selectedCategorySlug =
    rawCategory && rawCategory.trim().length > 0 ? rawCategory.trim() : null;

  const [categories, setCategories] = useState<PublicCategoryTreeNodeDto[]>([]);
  const [isLoadingCategories, setIsLoadingCategories] = useState(true);
  const [categoriesError, setCategoriesError] = useState<string | null>(null);
  const [categoriesRetryKey, setCategoriesRetryKey] = useState(0);

  const [products, setProducts] = useState<PublicProductListItemDto[]>([]);
  const [pagination, setPagination] = useState<PaginationMeta | null>(null);
  const [isLoadingProducts, setIsLoadingProducts] = useState(true);
  const [productsError, setProductsError] = useState<string | null>(null);
  const [productsRetryKey, setProductsRetryKey] = useState(0);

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
    // Clear previous items immediately so stale products never appear under a new category.
    setIsLoadingProducts(true);
    setProductsError(null);
    setProducts([]);
    setPagination(null);

    listProducts(
      selectedCategorySlug ? { category: selectedCategorySlug } : undefined,
      controller.signal,
    )
      .then((result) => {
        if (controller.signal.aborted) {
          return;
        }
        setProducts(result.items);
        setPagination(result.pagination);
        setIsLoadingProducts(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || (err instanceof ApiError && err.isAborted)) {
          return;
        }
        setProductsError(err instanceof Error ? err.message : 'Failed to load products.');
        setIsLoadingProducts(false);
      });

    return () => {
      controller.abort();
    };
  }, [selectedCategorySlug, productsRetryKey]);

  const handleSelectCategory = (slug: string | null) => {
    const next = new URLSearchParams(searchParams);
    if (slug && slug.trim().length > 0) {
      next.set('category', slug.trim());
    } else {
      next.delete('category');
    }
    setSearchParams(next);
  };

  const selectedCategory = useMemo(
    () => (selectedCategorySlug ? findCategoryBySlug(categories, selectedCategorySlug) : null),
    [categories, selectedCategorySlug],
  );

  const pageHeading = selectedCategory
    ? selectedCategory.name
    : selectedCategorySlug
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
                ? formatFirstPageSummary(products.length, pagination)
                : ''}
          </p>
        </div>
      </header>

      <div className="grid gap-8 lg:grid-cols-[260px_minmax(0,1fr)] lg:items-start">
        <aside className="lg:sticky lg:top-24">
          <CategoryNav
            categories={categories}
            selectedSlug={selectedCategorySlug}
            onSelectCategory={handleSelectCategory}
            isLoading={isLoadingCategories}
            errorMessage={categoriesError}
            onRetry={() => setCategoriesRetryKey((prev) => prev + 1)}
          />
        </aside>

        <section aria-label="Product catalog results">
          {isLoadingProducts ? (
            <ProductGridSkeleton count={6} />
          ) : productsError ? (
            <div className="space-y-4">
              <CatalogErrorState
                title="Unable to load products"
                message={productsError}
                onRetry={() => setProductsRetryKey((prev) => prev + 1)}
              />
              {selectedCategorySlug && (
                <div>
                  <button
                    type="button"
                    onClick={() => handleSelectCategory(null)}
                    className="inline-flex min-h-[44px] items-center justify-center rounded-full border border-neutral-300 bg-white px-5 py-2 text-sm font-medium text-neutral-900 hover:border-black transition-colors"
                  >
                    View all products
                  </button>
                </div>
              )}
            </div>
          ) : products.length === 0 ? (
            <CatalogEmptyState
              title={
                selectedCategorySlug
                  ? 'No products found in this category'
                  : 'No products available'
              }
              description={
                selectedCategorySlug
                  ? 'This category currently has no active products, or the category filter does not match an active category.'
                  : 'There are currently no active products in the storefront catalog.'
              }
              actionLabel={selectedCategorySlug ? 'View all products' : undefined}
              onAction={selectedCategorySlug ? () => handleSelectCategory(null) : undefined}
            />
          ) : (
            <ul className="grid grid-cols-1 gap-5 sm:grid-cols-2 xl:grid-cols-3">
              {products.map((product) => (
                <li key={product.id}>
                  <ProductCard product={product} />
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

export default ShopPage;
