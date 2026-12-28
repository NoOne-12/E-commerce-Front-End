import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  CatalogErrorState,
  ProductDetailSkeleton,
} from '../components/catalog/CatalogState.tsx';
import { ProductImageGallery } from '../components/catalog/ProductImageGallery.tsx';
import { ProductVariantSelector } from '../components/catalog/ProductVariantSelector.tsx';
import { ApiError } from '../services/apiClient.ts';
import { getProductByIdentifier } from '../services/catalogApi.ts';
import type { PublicProductDetailDto } from '../types/catalog.ts';
import { formatMinorCurrency, parseMinorUnitsToBigInt } from '../utils/currency.ts';

function shouldShowCompareAtPrice(
  priceMinor: string,
  compareAtPriceMinor: string | null,
): compareAtPriceMinor is string {
  if (!compareAtPriceMinor) {
    return false;
  }
  const price = parseMinorUnitsToBigInt(priceMinor);
  const compareAt = parseMinorUnitsToBigInt(compareAtPriceMinor);
  return price !== null && compareAt !== null && compareAt > price;
}

function resolveInitialVariantId(product: PublicProductDetailDto): string | null {
  if (product.variants.length === 0) {
    return null;
  }
  if (
    product.defaultVariantId &&
    product.variants.some((variant) => variant.id === product.defaultVariantId)
  ) {
    return product.defaultVariantId;
  }
  const flaggedDefault = product.variants.find((variant) => variant.isDefault);
  return flaggedDefault ? flaggedDefault.id : product.variants[0].id;
}

export function ProductDetailPage() {
  const { slugOrId } = useParams<{ slugOrId: string }>();
  const trimmedIdentifier = slugOrId?.trim() ?? '';

  const [product, setProduct] = useState<PublicProductDetailDto | null>(null);
  const [selectedVariantId, setSelectedVariantId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isNotFound, setIsNotFound] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [retryKey, setRetryKey] = useState(0);

  const requestIdRef = useRef(0);

  useEffect(() => {
    if (!trimmedIdentifier) {
      setProduct(null);
      setSelectedVariantId(null);
      setIsLoading(false);
      setIsNotFound(true);
      setErrorMessage(null);
      return;
    }

    const controller = new AbortController();
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;

    setIsLoading(true);
    setIsNotFound(false);
    setErrorMessage(null);
    setProduct(null);
    setSelectedVariantId(null);

    getProductByIdentifier(trimmedIdentifier, controller.signal)
      .then((data) => {
        if (controller.signal.aborted || requestId !== requestIdRef.current) {
          return;
        }
        setProduct(data);
        setSelectedVariantId(resolveInitialVariantId(data));
        setIsLoading(false);
      })
      .catch((err: unknown) => {
        if (
          controller.signal.aborted ||
          (err instanceof ApiError && err.isAborted) ||
          requestId !== requestIdRef.current
        ) {
          return;
        }

        if (err instanceof ApiError && (err.status === 404 || err.status === 400)) {
          setIsNotFound(true);
          setIsLoading(false);
          return;
        }

        setErrorMessage(
          err instanceof Error ? err.message : 'Unable to load product details.',
        );
        setIsLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [trimmedIdentifier, retryKey]);

  if (isLoading) {
    return <ProductDetailSkeleton />;
  }

  if (isNotFound) {
    return (
      <section className="mx-auto max-w-xl rounded-2xl bg-[var(--color-surface-muted)] p-8 text-center sm:p-12">
        <p className="text-sm font-semibold uppercase tracking-wider text-[var(--color-brand-accent)]">
          Product Not Found
        </p>
        <h1 className="mt-2 text-2xl font-bold tracking-tight text-black sm:text-3xl">
          We couldn&apos;t find that product
        </h1>
        <p className="mt-3 text-sm text-neutral-600 sm:text-base">
          The product may have been removed, is currently unavailable, or the link is invalid.
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-3">
          <Link
            to="/shop"
            className="inline-flex min-h-[44px] items-center justify-center rounded-full bg-black px-6 py-2.5 text-sm font-medium text-white transition-colors hover:bg-[var(--color-brand-accent)]"
          >
            Back to Shop
          </Link>
          <Link
            to="/"
            className="inline-flex min-h-[44px] items-center justify-center rounded-full border border-neutral-300 bg-white px-6 py-2.5 text-sm font-medium text-neutral-900 transition-colors hover:border-black"
          >
            Return Home
          </Link>
        </div>
      </section>
    );
  }

  if (errorMessage || !product) {
    return (
      <div className="mx-auto max-w-2xl space-y-4">
        <CatalogErrorState
          title="Unable to load product"
          message={errorMessage ?? 'An unexpected error occurred while loading this product.'}
          onRetry={() => setRetryKey((prev) => prev + 1)}
        />
        <div>
          <Link
            to="/shop"
            className="inline-flex min-h-[44px] items-center justify-center rounded-full border border-neutral-300 bg-white px-5 py-2 text-sm font-medium text-neutral-900 transition-colors hover:border-black"
          >
            Back to Shop
          </Link>
        </div>
      </div>
    );
  }

  const selectedVariant =
    product.variants.find((variant) => variant.id === selectedVariantId) ?? null;

  const activePriceMinor = selectedVariant
    ? selectedVariant.priceMinor
    : product.basePriceMinor;
  const activeCompareAtMinor = selectedVariant
    ? selectedVariant.compareAtPriceMinor
    : product.compareAtPriceMinor;
  const activeCurrencyCode = selectedVariant
    ? selectedVariant.currencyCode
    : product.currencyCode;
  const activeCurrencyExponent = selectedVariant
    ? selectedVariant.currencyExponent
    : product.currencyExponent;
  const activeInStock = selectedVariant ? selectedVariant.inStock : product.inStock;

  const formattedPrice = formatMinorCurrency(
    activePriceMinor,
    activeCurrencyCode,
    activeCurrencyExponent,
  );

  const showCompareAt = shouldShowCompareAtPrice(activePriceMinor, activeCompareAtMinor);
  const formattedCompareAt = showCompareAt
    ? formatMinorCurrency(
        activeCompareAtMinor,
        activeCurrencyCode,
        activeCurrencyExponent,
      )
    : null;

  return (
    <div className="space-y-8">
      <nav aria-label="Breadcrumb" className="text-sm text-neutral-600">
        <ol className="flex flex-wrap items-center gap-1.5">
          <li>
            <Link
              to="/"
              className="hover:text-[var(--color-brand-accent)] transition-colors"
            >
              Home
            </Link>
          </li>
          <li aria-hidden="true">/</li>
          <li>
            <Link
              to="/shop"
              className="hover:text-[var(--color-brand-accent)] transition-colors"
            >
              Shop
            </Link>
          </li>
          {product.breadcrumbs.map((crumb) => (
            <li key={crumb.id} className="flex items-center gap-1.5">
              <span aria-hidden="true">/</span>
              <Link
                to={`/shop?category=${encodeURIComponent(crumb.slug)}`}
                className="hover:text-[var(--color-brand-accent)] transition-colors"
              >
                {crumb.name}
              </Link>
            </li>
          ))}
          <li aria-hidden="true">/</li>
          <li aria-current="page" className="font-medium text-black">
            {product.name}
          </li>
        </ol>
      </nav>

      <div className="grid gap-8 lg:grid-cols-2 lg:items-start lg:gap-12">
        <ProductImageGallery
          productId={product.id}
          productName={product.name}
          images={product.images}
          selectedVariantId={selectedVariant?.id ?? null}
        />

        <div className="space-y-6">
          <header className="space-y-2">
            <div className="flex flex-wrap items-center gap-2 text-xs font-semibold uppercase tracking-wider text-neutral-500">
              <Link
                to={`/shop?category=${encodeURIComponent(product.category.slug)}`}
                className="hover:text-[var(--color-brand-accent)] transition-colors"
              >
                {product.category.name}
              </Link>
              {product.brand && (
                <>
                  <span aria-hidden="true">&middot;</span>
                  <span>{product.brand}</span>
                </>
              )}
              {product.isFeatured && (
                <span className="rounded-full bg-black px-2.5 py-0.5 text-[11px] font-semibold text-white">
                  Featured
                </span>
              )}
            </div>

            <h1 className="text-2xl font-bold tracking-tight text-black sm:text-3xl">
              {product.name}
            </h1>

            {product.subtitle && (
              <p className="text-base text-neutral-600">{product.subtitle}</p>
            )}
          </header>

          <div
            aria-live="polite"
            className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-neutral-200 bg-white px-5 py-4"
          >
            <div className="flex flex-wrap items-baseline gap-2.5">
              <span className="text-2xl font-bold tracking-tight text-black">
                {formattedPrice}
              </span>
              {formattedCompareAt && (
                <span className="text-sm text-neutral-500 line-through">
                  <span className="sr-only">Original price: </span>
                  {formattedCompareAt}
                </span>
              )}
            </div>

            <span
              className={[
                'inline-flex items-center rounded-full px-3 py-1 text-xs font-semibold',
                activeInStock
                  ? 'bg-[var(--color-surface-muted)] text-neutral-900'
                  : 'bg-[var(--color-surface-subtle)] text-neutral-700',
              ].join(' ')}
            >
              {activeInStock ? 'In Stock' : 'Out of Stock'}
            </span>
          </div>

          <ProductVariantSelector
            variants={product.variants}
            selectedVariantId={selectedVariant?.id ?? null}
            onSelectVariant={setSelectedVariantId}
          />

          {product.description && (
            <section aria-labelledby="product-description-heading" className="border-t border-neutral-200 pt-6">
              <h2
                id="product-description-heading"
                className="text-sm font-semibold uppercase tracking-wide text-black"
              >
                Description
              </h2>
              <p className="mt-3 whitespace-pre-line text-sm leading-relaxed text-neutral-700 sm:text-base">
                {product.description}
              </p>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

export default ProductDetailPage;
