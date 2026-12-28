import { useRef, type KeyboardEvent } from 'react';
import type { PublicProductVariantDto } from '../../types/catalog.ts';

export interface ProductVariantSelectorProps {
  variants: readonly PublicProductVariantDto[];
  selectedVariantId: string | null;
  onSelectVariant: (variantId: string) => void;
}

interface ReadableAttribute {
  rawKey: string;
  key: string;
  value: string;
}

function formatAttributeLabel(rawKey: string): string {
  const spaced = rawKey.replace(/[_-]+/g, ' ').trim();
  if (!spaced) return rawKey;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function formatPrimitiveAttributeValue(rawValue: unknown): string | null {
  if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof rawValue === 'number') {
    return Number.isFinite(rawValue) ? String(rawValue) : null;
  }
  if (typeof rawValue === 'boolean') {
    return rawValue ? 'Yes' : 'No';
  }
  return null;
}

/**
 * Safely extracts displayable key/value pairs from untyped variant attributes JSON.
 */
function extractReadableAttributes(attributes: unknown): ReadableAttribute[] {
  if (typeof attributes !== 'object' || attributes === null || Array.isArray(attributes)) {
    return [];
  }

  const entries: ReadableAttribute[] = [];
  for (const [key, rawValue] of Object.entries(attributes as Record<string, unknown>)) {
    const formatted = formatPrimitiveAttributeValue(rawValue);
    if (formatted !== null) {
      entries.push({
        rawKey: key,
        key: formatAttributeLabel(key),
        value: formatted,
      });
    }
  }
  return entries;
}

/**
 * Displays variant metadata for single-variant products and an accessible
 * keyboard-navigable radio group for multi-variant products.
 */
export function ProductVariantSelector({
  variants,
  selectedVariantId,
  onSelectVariant,
}: ProductVariantSelectorProps) {
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  if (variants.length === 0) {
    return null;
  }

  const selectedVariant =
    variants.find((variant) => variant.id === selectedVariantId) ?? variants[0];
  const selectedAttributes = extractReadableAttributes(selectedVariant.attributes);

  const handleRadioKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (variants.length <= 1) return;

    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (index + 1) % variants.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (index - 1 + variants.length) % variants.length;
    }

    if (nextIndex !== null) {
      event.preventDefault();
      const targetVariant = variants[nextIndex];
      onSelectVariant(targetVariant.id);
      optionRefs.current[nextIndex]?.focus();
    }
  };

  return (
    <div className="space-y-4">
      {variants.length > 1 ? (
        <div className="space-y-2.5">
          <div className="flex items-baseline justify-between gap-2">
            <span id="product-variant-group-label" className="text-sm font-semibold text-black">
              Select Option
            </span>
            <span className="text-xs text-neutral-600">{selectedVariant.title}</span>
          </div>

          <div
            role="radiogroup"
            aria-labelledby="product-variant-group-label"
            className="flex flex-wrap gap-2.5"
          >
            {variants.map((variant, index) => {
              const isSelected = variant.id === selectedVariant.id;
              return (
                <button
                  key={variant.id}
                  ref={(el) => {
                    optionRefs.current[index] = el;
                  }}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  tabIndex={isSelected ? 0 : -1}
                  onClick={() => onSelectVariant(variant.id)}
                  onKeyDown={(event) => handleRadioKeyDown(event, index)}
                  className={[
                    'inline-flex min-h-[44px] items-center gap-2 rounded-xl border px-4 py-2 text-sm font-medium transition-colors',
                    isSelected
                      ? 'border-black bg-black text-white'
                      : variant.inStock
                        ? 'border-neutral-300 bg-white text-neutral-900 hover:border-black'
                        : 'border-neutral-200 bg-[var(--color-surface-muted)] text-neutral-600 hover:border-neutral-400',
                  ].join(' ')}
                >
                  <span>{variant.title}</span>
                  {!variant.inStock && (
                    <span
                      className={[
                        'rounded-full px-2 py-0.5 text-[11px] font-semibold',
                        isSelected
                          ? 'bg-white/20 text-white'
                          : 'bg-white text-neutral-700',
                      ].join(' ')}
                    >
                      Out of Stock
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="rounded-xl bg-[var(--color-surface-muted)] px-4 py-3">
          <p className="text-xs font-semibold uppercase tracking-wide text-neutral-500">
            Option
          </p>
          <p className="mt-0.5 text-sm font-semibold text-black">{selectedVariant.title}</p>
        </div>
      )}

      <dl className="grid grid-cols-1 gap-x-6 gap-y-2 border-t border-neutral-200 pt-4 text-sm sm:grid-cols-2">
        <div className="flex items-baseline justify-between gap-2 sm:block">
          <dt className="text-xs font-semibold uppercase tracking-wide text-neutral-500">SKU</dt>
          <dd className="mt-0.5 font-mono text-xs text-neutral-900">{selectedVariant.sku}</dd>
        </div>

        {selectedAttributes.map((attr) => (
          <div key={attr.rawKey} className="flex items-baseline justify-between gap-2 sm:block">
            <dt className="text-xs font-semibold uppercase tracking-wide text-neutral-500">
              {attr.key}
            </dt>
            <dd className="mt-0.5 text-sm text-neutral-900">{attr.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export default ProductVariantSelector;
