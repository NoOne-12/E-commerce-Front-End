import type { FormEvent } from 'react';
import { PRODUCT_SORT_OPTIONS, type ProductSortOption } from '../../types/catalog.ts';
import { MAX_SEARCH_QUERY_LENGTH } from '../../utils/catalogQuery.ts';

const SORT_LABELS: Record<ProductSortOption, string> = {
  newest: 'Newest',
  best_selling: 'Best Selling',
  price_asc: 'Price: Low to High',
  price_desc: 'Price: High to Low',
  name_asc: 'Name: A to Z',
  name_desc: 'Name: Z to A',
};

export interface ShopToolbarProps {
  searchValue: string;
  onSearchInputChange: (value: string) => void;
  onSearchSubmit: () => void;
  onSearchClear: () => void;
  sort: ProductSortOption;
  onSortChange: (sort: ProductSortOption) => void;
  activeFilterCount: number;
  mobileFiltersOpen: boolean;
  onToggleMobileFilters: () => void;
}

export function ShopToolbar({
  searchValue,
  onSearchInputChange,
  onSearchSubmit,
  onSearchClear,
  sort,
  onSortChange,
  activeFilterCount,
  mobileFiltersOpen,
  onToggleMobileFilters,
}: ShopToolbarProps) {
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSearchSubmit();
  };

  return (
    <div className="flex flex-col gap-3 rounded-2xl border border-neutral-200 bg-white p-4 sm:flex-row sm:items-center sm:justify-between">
      <form
        onSubmit={handleSubmit}
        role="search"
        aria-label="Search catalog"
        className="flex flex-1 items-center gap-2"
      >
        <div className="relative flex-1">
          <label htmlFor="shop-search-input" className="sr-only">
            Search products
          </label>
          <input
            id="shop-search-input"
            type="search"
            value={searchValue}
            maxLength={MAX_SEARCH_QUERY_LENGTH}
            onChange={(event) => onSearchInputChange(event.target.value)}
            placeholder="Search products, brands, or descriptions..."
            className="min-h-[44px] w-full rounded-xl border border-neutral-300 bg-white px-3.5 pr-10 text-sm text-black placeholder:text-neutral-500 focus:border-black focus:outline-none"
          />
          {searchValue.length > 0 && (
            <button
              type="button"
              onClick={onSearchClear}
              aria-label="Clear search"
              className="absolute top-1/2 right-1.5 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg text-sm font-semibold text-neutral-500 hover:bg-[var(--color-surface-muted)] hover:text-black"
            >
              ×
            </button>
          )}
        </div>
        <button
          type="submit"
          className="inline-flex min-h-[44px] shrink-0 items-center justify-center rounded-xl bg-black px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-[var(--color-brand-accent)]"
        >
          Search
        </button>
      </form>

      <div className="flex flex-wrap items-center justify-between gap-2 sm:justify-end">
        <button
          type="button"
          aria-expanded={mobileFiltersOpen}
          aria-controls="shop-filters-panel"
          onClick={onToggleMobileFilters}
          className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-neutral-300 bg-white px-3.5 py-2 text-sm font-medium text-neutral-900 transition-colors hover:border-black lg:hidden"
        >
          <span>Filters</span>
          {activeFilterCount > 0 && (
            <span className="inline-flex min-w-[20px] items-center justify-center rounded-full bg-black px-1.5 py-0.5 text-xs font-semibold text-white">
              {activeFilterCount}
            </span>
          )}
        </button>

        <div className="flex items-center gap-2">
          <label htmlFor="shop-sort-select" className="text-xs font-semibold uppercase tracking-wider text-neutral-600">
            Sort
          </label>
          <select
            id="shop-sort-select"
            value={sort}
            onChange={(event) => onSortChange(event.target.value as ProductSortOption)}
            className="min-h-[44px] rounded-xl border border-neutral-300 bg-white px-3 py-2 text-sm font-medium text-black focus:border-black focus:outline-none"
          >
            {PRODUCT_SORT_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {SORT_LABELS[option]}
              </option>
            ))}
          </select>
        </div>
      </div>
    </div>
  );
}

export default ShopToolbar;
