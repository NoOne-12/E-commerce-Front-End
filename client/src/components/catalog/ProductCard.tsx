import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { PublicProductListItemDto } from '../../types/catalog.ts';
import { formatMinorCurrency, parseMinorUnitsToBigInt } from '../../utils/currency.ts';

export interface ProductCardProps {
  product: PublicProductListItemDto;
  className?: string;
}

function shouldShowCompareAtPrice(
  basePriceMinor: string,
  compareAtPriceMinor: string | null,
): compareAtPriceMinor is string {
  if (!compareAtPriceMinor) {
    return false;
  }
  const base = parseMinorUnitsToBigInt(basePriceMinor);
  const compareAt = parseMinorUnitsToBigInt(compareAtPriceMinor);
  return base !== null && compareAt !== null && compareAt > base;
}

/**
 * Reusable storefront product card for catalog listings with accessible links to the product detail page.
 */
export function ProductCard({ product, className = '' }: ProductCardProps) {
  const [imageFailed, setImageFailed] = useState(false);

  const productUrl = `/products/${encodeURIComponent(product.slug)}`;

  const formattedPrice = formatMinorCurrency(
    product.basePriceMinor,
    product.currencyCode,
    product.currencyExponent,
  );

  const showCompareAt = shouldShowCompareAtPrice(
    product.basePriceMinor,
    product.compareAtPriceMinor,
  );

  const formattedCompareAt = showCompareAt
    ? formatMinorCurrency(
        product.compareAtPriceMinor,
        product.currencyCode,
        product.currencyExponent,
      )
    : null;

  const hasValidImage = Boolean(product.primaryImage?.url) && !imageFailed;

  return (
    <article
      className={[
        'flex h-full flex-col overflow-hidden rounded-2xl border border-neutral-200 bg-white transition-colors hover:border-neutral-300',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <div className="relative aspect-square w-full overflow-hidden bg-[var(--color-surface-muted)]">
        <Link
          to={productUrl}
          aria-label={`View ${product.name}`}
          className="block h-full w-full"
        >
          {hasValidImage && product.primaryImage ? (
            <img
              src={product.primaryImage.url}
              alt={product.primaryImage.altText ?? product.name}
              loading="lazy"
              onError={() => setImageFailed(true)}
              className="h-full w-full object-contain p-4"
            />
          ) : (
            <div
              aria-hidden="true"
              className="flex h-full w-full items-center justify-center text-sm font-medium text-neutral-500"
            >
              No image available
            </div>
          )}
        </Link>

        {product.isFeatured && (
          <span className="absolute top-3 left-3 rounded-full bg-black px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide text-white">
            Featured
          </span>
        )}
      </div>

      <div className="flex flex-1 flex-col p-4 sm:p-5">
        <div className="flex items-center justify-between gap-2 text-xs text-neutral-500">
          <span className="truncate font-medium uppercase tracking-wide">
            {product.category.name}
          </span>
          {product.brand && <span className="truncate">{product.brand}</span>}
        </div>

        <h3 className="mt-1.5 text-base font-bold tracking-tight text-black line-clamp-2">
          <Link
            to={productUrl}
            className="transition-colors hover:text-[var(--color-brand-accent)]"
          >
            {product.name}
          </Link>
        </h3>

        {product.subtitle && (
          <p className="mt-1 text-sm text-neutral-600 line-clamp-2">{product.subtitle}</p>
        )}

        <div className="mt-auto flex flex-wrap items-baseline justify-between gap-2 pt-4">
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="text-base font-bold text-black">{formattedPrice}</span>
            {formattedCompareAt && (
              <span className="text-xs text-neutral-500 line-through">
                <span className="sr-only">Original price: </span>
                {formattedCompareAt}
              </span>
            )}
          </div>

          <span
            className={[
              'inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold',
              product.inStock
                ? 'bg-[var(--color-surface-muted)] text-neutral-900'
                : 'bg-[var(--color-surface-subtle)] text-neutral-600',
            ].join(' ')}
          >
            {product.inStock ? 'In Stock' : 'Out of Stock'}
          </span>
        </div>
      </div>
    </article>
  );
}

export default ProductCard;
