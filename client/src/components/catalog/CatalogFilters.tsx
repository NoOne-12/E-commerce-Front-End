import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { MAX_FILTER_IDENTIFIER_LENGTH } from '../../utils/catalogQuery.ts';
import { formatMinorToMajorInput, parseMajorToMinorUnits } from '../../utils/currency.ts';

export interface CatalogCurrencyInfo {
  code: string;
  exponent: number;
}

export interface CatalogFiltersProps {
  hasSelectedCategory: boolean;
  includeSubcategories: boolean;
  onIncludeSubcategoriesChange: (include: boolean) => void;
  selectedBrand: string | null;
  discoveredBrands: readonly string[];
  onBrandChange: (brand: string | null) => void;
  inStockOnly: boolean;
  onInStockChange: (inStock: boolean) => void;
  minPriceMinor: string | null;
  maxPriceMinor: string | null;
  currencyInfo: CatalogCurrencyInfo | null;
  onPriceRangeChange: (minMinor: string | null, maxMinor: string | null) => void;
  hasActiveFilters: boolean;
  onClearAllFilters: () => void;
  mobileOpen: boolean;
}

export function CatalogFilters({
  hasSelectedCategory,
  includeSubcategories,
  onIncludeSubcategoriesChange,
  selectedBrand,
  discoveredBrands,
  onBrandChange,
  inStockOnly,
  onInStockChange,
  minPriceMinor,
  maxPriceMinor,
  currencyInfo,
  onPriceRangeChange,
  hasActiveFilters,
  onClearAllFilters,
  mobileOpen,
}: CatalogFiltersProps) {
  const [brandInput, setBrandInput] = useState(selectedBrand ?? '');
  const [minPriceInput, setMinPriceInput] = useState(() =>
    currencyInfo ? formatMinorToMajorInput(minPriceMinor, currencyInfo.exponent) : '',
  );
  const [maxPriceInput, setMaxPriceInput] = useState(() =>
    currencyInfo ? formatMinorToMajorInput(maxPriceMinor, currencyInfo.exponent) : '',
  );
  const [priceError, setPriceError] = useState<string | null>(null);

  useEffect(() => {
    setBrandInput(selectedBrand ?? '');
  }, [selectedBrand]);

  useEffect(() => {
    if (!currencyInfo) {
      setMinPriceInput('');
      setMaxPriceInput('');
      setPriceError(null);
      return;
    }
    setMinPriceInput(formatMinorToMajorInput(minPriceMinor, currencyInfo.exponent));
    setMaxPriceInput(formatMinorToMajorInput(maxPriceMinor, currencyInfo.exponent));
    setPriceError(null);
  }, [minPriceMinor, maxPriceMinor, currencyInfo]);

  const brandOptions = useMemo(() => {
    const merged = [...discoveredBrands];
    if (
      selectedBrand &&
      !merged.some((item) => item.toLowerCase() === selectedBrand.toLowerCase())
    ) {
      merged.push(selectedBrand);
      merged.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    }
    return merged;
  }, [discoveredBrands, selectedBrand]);

  const handleBrandFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = brandInput.trim();
    onBrandChange(trimmed.length > 0 ? trimmed : null);
  };

  const handlePriceFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!currencyInfo) {
      return;
    }

    const trimmedMin = minPriceInput.trim();
    const trimmedMax = maxPriceInput.trim();

    let parsedMin: string | null = null;
    let parsedMax: string | null = null;

    if (trimmedMin.length > 0) {
      parsedMin = parseMajorToMinorUnits(trimmedMin, currencyInfo.exponent);
      if (parsedMin === null) {
        setPriceError(
          currencyInfo.exponent === 0
            ? `Enter a valid non-negative whole number for minimum price (${currencyInfo.code}).`
            : `Enter a valid non-negative minimum price with up to ${currencyInfo.exponent} decimal places.`,
        );
        return;
      }
    }

    if (trimmedMax.length > 0) {
      parsedMax = parseMajorToMinorUnits(trimmedMax, currencyInfo.exponent);
      if (parsedMax === null) {
        setPriceError(
          currencyInfo.exponent === 0
            ? `Enter a valid non-negative whole number for maximum price (${currencyInfo.code}).`
            : `Enter a valid non-negative maximum price with up to ${currencyInfo.exponent} decimal places.`,
        );
        return;
      }
    }

    if (parsedMin !== null && parsedMax !== null && BigInt(parsedMin) > BigInt(parsedMax)) {
      setPriceError('Minimum price must be less than or equal to maximum price.');
      return;
    }

    setPriceError(null);
    onPriceRangeChange(parsedMin, parsedMax);
  };

  const handleClearPrices = () => {
    setMinPriceInput('');
    setMaxPriceInput('');
    setPriceError(null);
    if (minPriceMinor !== null || maxPriceMinor !== null) {
      onPriceRangeChange(null, null);
    }
  };

  const hasPriceFilter = minPriceMinor !== null || maxPriceMinor !== null;
  const priceStepPlaceholder = currencyInfo
    ? currencyInfo.exponent > 0
      ? `0.${'0'.repeat(currencyInfo.exponent)}`
      : '0'
    : 'Unavailable';

  return (
    <section
      id="shop-filters-panel"
      aria-label="Product filters"
      className={[
        'rounded-2xl border border-neutral-200 bg-white p-4',
        mobileOpen ? 'block' : 'hidden lg:block',
      ].join(' ')}
    >
      <div className="flex items-center justify-between gap-2 pb-3 border-b border-neutral-200">
        <h2 className="text-sm font-bold uppercase tracking-wider text-black">Filters</h2>
        {hasActiveFilters && (
          <button
            type="button"
            onClick={onClearAllFilters}
            className="text-xs font-semibold text-[var(--color-brand-accent)] hover:underline"
          >
            Clear all
          </button>
        )}
      </div>

      <div className="mt-4 space-y-5">
        {hasSelectedCategory && (
          <div className="space-y-1.5">
            <label className="flex min-h-[44px] cursor-pointer items-center gap-2.5 text-sm font-medium text-neutral-900">
              <input
                type="checkbox"
                checked={includeSubcategories}
                onChange={(event) => onIncludeSubcategoriesChange(event.target.checked)}
                className="h-4 w-4 rounded border-neutral-300 accent-black"
              />
              <span>Include subcategories</span>
            </label>
          </div>
        )}

        <div className="space-y-1.5">
          <label className="flex min-h-[44px] cursor-pointer items-center gap-2.5 text-sm font-medium text-neutral-900">
            <input
              type="checkbox"
              checked={inStockOnly}
              onChange={(event) => onInStockChange(event.target.checked)}
              className="h-4 w-4 rounded border-neutral-300 accent-black"
            />
            <span>In stock only</span>
          </label>
        </div>

        <div className="space-y-2 border-t border-neutral-200 pt-4">
          <label
            htmlFor="filter-brand-select"
            className="block text-xs font-bold uppercase tracking-wider text-neutral-700"
          >
            Brand
          </label>
          <select
            id="filter-brand-select"
            value={
              selectedBrand
                ? (brandOptions.find((b) => b.toLowerCase() === selectedBrand.toLowerCase()) ??
                  selectedBrand)
                : ''
            }
            onChange={(event) =>
              onBrandChange(event.target.value ? event.target.value : null)
            }
            className="min-h-[44px] w-full rounded-xl border border-neutral-300 bg-white px-3 py-2 text-sm text-black focus:border-black focus:outline-none"
          >
            <option value="">All brands</option>
            {brandOptions.map((brand) => (
              <option key={brand} value={brand}>
                {brand}
              </option>
            ))}
          </select>

          <form onSubmit={handleBrandFormSubmit} className="flex items-center gap-2 pt-1">
            <label htmlFor="filter-brand-input" className="sr-only">
              Exact brand name
            </label>
            <input
              id="filter-brand-input"
              type="text"
              value={brandInput}
              maxLength={MAX_FILTER_IDENTIFIER_LENGTH}
              onChange={(event) => setBrandInput(event.target.value)}
              placeholder="Or enter exact brand..."
              className="min-h-[40px] min-w-0 flex-1 rounded-xl border border-neutral-300 bg-white px-3 text-xs text-black placeholder:text-neutral-500 focus:border-black focus:outline-none"
            />
            <button
              type="submit"
              className="inline-flex min-h-[40px] shrink-0 items-center justify-center rounded-xl border border-neutral-300 px-3 text-xs font-semibold text-neutral-900 hover:border-black"
            >
              Apply
            </button>
          </form>
          <p className="text-[11px] leading-relaxed text-neutral-500">
            Brand list reflects brands seen in loaded catalog results; exact brand-name match applies.
          </p>
        </div>

        <form onSubmit={handlePriceFormSubmit} className="space-y-3 border-t border-neutral-200 pt-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-bold uppercase tracking-wider text-neutral-700">
              Price Range{currencyInfo ? ` (${currencyInfo.code})` : ''}
            </span>
            {hasPriceFilter && currencyInfo && (
              <button
                type="button"
                onClick={handleClearPrices}
                className="text-xs font-medium text-neutral-600 hover:text-black hover:underline"
              >
                Reset
              </button>
            )}
          </div>

          {!currencyInfo && (
            <p className="text-xs text-neutral-500">
              Price filtering is unavailable until product currency information is loaded.
            </p>
          )}

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label htmlFor="filter-min-price" className="block text-xs text-neutral-600">
                Min
              </label>
              <input
                id="filter-min-price"
                type="text"
                inputMode="decimal"
                disabled={!currencyInfo}
                value={minPriceInput}
                onChange={(event) => {
                  setMinPriceInput(event.target.value);
                  if (priceError) setPriceError(null);
                }}
                placeholder={priceStepPlaceholder}
                className="mt-1 min-h-[44px] w-full rounded-xl border border-neutral-300 bg-white px-3 text-sm text-black placeholder:text-neutral-400 disabled:cursor-not-allowed disabled:bg-[var(--color-surface-muted)] disabled:text-neutral-500 focus:border-black focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor="filter-max-price" className="block text-xs text-neutral-600">
                Max
              </label>
              <input
                id="filter-max-price"
                type="text"
                inputMode="decimal"
                disabled={!currencyInfo}
                value={maxPriceInput}
                onChange={(event) => {
                  setMaxPriceInput(event.target.value);
                  if (priceError) setPriceError(null);
                }}
                placeholder={priceStepPlaceholder}
                className="mt-1 min-h-[44px] w-full rounded-xl border border-neutral-300 bg-white px-3 text-sm text-black placeholder:text-neutral-400 disabled:cursor-not-allowed disabled:bg-[var(--color-surface-muted)] disabled:text-neutral-500 focus:border-black focus:outline-none"
              />
            </div>
          </div>

          {priceError && (
            <p role="alert" className="text-xs font-medium text-[var(--color-brand-accent)]">
              {priceError}
            </p>
          )}

          <button
            type="submit"
            disabled={!currencyInfo}
            className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl bg-black px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-[var(--color-brand-accent)] disabled:cursor-not-allowed disabled:bg-neutral-300 disabled:text-neutral-600"
          >
            Apply Price
          </button>
        </form>
      </div>
    </section>
  );
}

export default CatalogFilters;
