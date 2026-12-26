import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  CatalogEmptyState,
  CatalogErrorState,
  ProductGridSkeleton,
} from '../components/catalog/CatalogState.tsx';
import { ProductCard } from '../components/catalog/ProductCard.tsx';
import { ApiError } from '../services/apiClient.ts';
import { getCategories, listProducts } from '../services/catalogApi.ts';
import type { PaginationMeta } from '../types/api.ts';
import type {
  PublicCategoryTreeNodeDto,
  PublicProductListItemDto,
} from '../types/catalog.ts';

const QUICK_LINKS = [
  {
    to: '/shop',
    title: 'Shop Catalog',
    description: 'Browse products, categories, and availability.',
  },
  {
    to: '/account',
    title: 'Customer Account',
    description: 'Manage your profile, password, and active session.',
  },
  {
    to: '/orders',
    title: 'Order History',
    description: 'Track recent purchases and order statuses.',
  },
  {
    to: '/admin',
    title: 'Admin Console',
    description: 'Manage products, orders, and inventory levels.',
  },
];

export function HomePage() {
  const [categories, setCategories] = useState<PublicCategoryTreeNodeDto[]>([]);
  const [isLoadingCategories, setIsLoadingCategories] = useState(true);
  const [categoriesError, setCategoriesError] = useState<string | null>(null);
  const [categoriesRetryKey, setCategoriesRetryKey] = useState(0);

  const [featuredProducts, setFeaturedProducts] = useState<PublicProductListItemDto[]>([]);
  const [featuredPagination, setFeaturedPagination] = useState<PaginationMeta | null>(null);
  const [isLoadingFeatured, setIsLoadingFeatured] = useState(true);
  const [featuredError, setFeaturedError] = useState<string | null>(null);
  const [featuredRetryKey, setFeaturedRetryKey] = useState(0);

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
          err instanceof Error ? err.message : 'Failed to load categories.',
        );
        setIsLoadingCategories(false);
      });

    return () => {
      controller.abort();
    };
  }, [categoriesRetryKey]);

  useEffect(() => {
    const controller = new AbortController();
    setIsLoadingFeatured(true);
    setFeaturedError(null);

    listProducts({ featured: true, limit: 4 }, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) {
          return;
        }
        setFeaturedProducts(result.items);
        setFeaturedPagination(result.pagination);
        setIsLoadingFeatured(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || (err instanceof ApiError && err.isAborted)) {
          return;
        }
        setFeaturedError(
          err instanceof Error ? err.message : 'Failed to load featured products.',
        );
        setIsLoadingFeatured(false);
      });

    return () => {
      controller.abort();
    };
  }, [featuredRetryKey]);

  return (
    <div className="space-y-12">
      <section className="rounded-2xl bg-[var(--color-surface-muted)] px-6 py-12 sm:px-12 sm:py-16">
        <div className="max-w-2xl">
          <p className="text-xs font-semibold uppercase tracking-wider text-[var(--color-brand-accent)]">
            Storefront Foundation
          </p>
          <h1 className="mt-3 text-3xl font-bold tracking-tight text-black sm:text-4xl">
            Everyday essentials, curated for modern shopping.
          </h1>
          <p className="mt-4 text-sm leading-relaxed text-neutral-700 sm:text-base">
            Explore our catalog, manage your cart, and track orders through a unified
            customer and admin experience.
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            <Link
              to="/shop"
              className="rounded-full bg-black px-6 py-2.5 text-sm font-medium text-white hover:bg-[var(--color-brand-accent)] transition-colors"
            >
              Shop Now
            </Link>
            <Link
              to="/login"
              className="rounded-full border border-neutral-300 bg-white px-6 py-2.5 text-sm font-medium text-neutral-900 hover:border-black transition-colors"
            >
              Sign In
            </Link>
          </div>
        </div>
      </section>

      <section aria-labelledby="shop-by-category-heading">
        <div className="flex items-center justify-between gap-4">
          <h2 id="shop-by-category-heading" className="text-lg font-bold tracking-tight text-black">
            Shop by Category
          </h2>
          <Link
            to="/shop"
            className="text-sm font-medium text-neutral-700 hover:text-[var(--color-brand-accent)] transition-colors"
          >
            Browse all
          </Link>
        </div>

        <div className="mt-4">
          {isLoadingCategories ? (
            <div
              role="status"
              aria-live="polite"
              aria-busy="true"
              className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3"
            >
              <span className="sr-only">Loading categories...</span>
              {Array.from({ length: 3 }, (_, index) => (
                <div
                  key={index}
                  aria-hidden="true"
                  className="h-28 animate-pulse rounded-2xl bg-[var(--color-surface-muted)]"
                />
              ))}
            </div>
          ) : categoriesError ? (
            <CatalogErrorState
              compact
              title="Unable to load categories"
              message={categoriesError}
              onRetry={() => setCategoriesRetryKey((prev) => prev + 1)}
            />
          ) : categories.length === 0 ? (
            <CatalogEmptyState
              title="No categories available"
              description="Categories will appear here once active catalog sections are published."
            />
          ) : (
            <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {categories.map((category) => (
                <li key={category.id}>
                  <Link
                    to={`/shop?category=${encodeURIComponent(category.slug)}`}
                    className="group flex h-full flex-col justify-between rounded-2xl bg-[var(--color-surface-muted)] p-5 transition-colors hover:bg-[var(--color-surface-subtle)]"
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-base font-semibold text-black group-hover:text-[var(--color-brand-accent)] transition-colors">
                          {category.name}
                        </h3>
                        <span className="rounded-full bg-white px-2.5 py-0.5 text-xs font-medium text-neutral-700">
                          {category.productCount}
                        </span>
                      </div>
                      {category.description && (
                        <p className="mt-1.5 text-sm text-neutral-600 line-clamp-2">
                          {category.description}
                        </p>
                      )}
                    </div>
                    <span className="mt-4 text-xs font-semibold text-black group-hover:text-[var(--color-brand-accent)] transition-colors">
                      Explore category &rarr;
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      <section aria-labelledby="featured-products-heading">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2
              id="featured-products-heading"
              className="text-lg font-bold tracking-tight text-black"
            >
              Featured Products
            </h2>
            {!isLoadingFeatured && featuredPagination && featuredPagination.total > featuredProducts.length && (
              <p className="mt-0.5 text-xs text-neutral-600">
                Showing {featuredProducts.length} of {featuredPagination.total} featured products
              </p>
            )}
          </div>
          <Link
            to="/shop"
            className="text-sm font-medium text-neutral-700 hover:text-[var(--color-brand-accent)] transition-colors"
          >
            View full catalog
          </Link>
        </div>

        <div className="mt-4">
          {isLoadingFeatured ? (
            <ProductGridSkeleton
              count={4}
              columnsClassName="grid-cols-1 sm:grid-cols-2 lg:grid-cols-4"
            />
          ) : featuredError ? (
            <CatalogErrorState
              compact
              title="Unable to load featured products"
              message={featuredError}
              onRetry={() => setFeaturedRetryKey((prev) => prev + 1)}
            />
          ) : featuredProducts.length === 0 ? (
            <CatalogEmptyState
              title="No featured products yet"
              description="Browse the full shop catalog to explore all available products."
            />
          ) : (
            <ul className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-4">
              {featuredProducts.map((product) => (
                <li key={product.id}>
                  <ProductCard product={product} />
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      <section aria-labelledby="explore-routes-heading">
        <h2 id="explore-routes-heading" className="text-lg font-bold tracking-tight text-black">
          Explore Sections
        </h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {QUICK_LINKS.map((item) => (
            <Link
              key={item.to}
              to={item.to}
              className="group rounded-2xl bg-[var(--color-surface-muted)] p-5 transition-colors hover:bg-[var(--color-surface-subtle)]"
            >
              <h3 className="text-base font-semibold text-black group-hover:text-[var(--color-brand-accent)] transition-colors">
                {item.title}
              </h3>
              <p className="mt-1.5 text-sm text-neutral-600">{item.description}</p>
            </Link>
          ))}
        </div>
      </section>
    </div>
  );
}

export default HomePage;
