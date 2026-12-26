import { useState } from 'react';
import type { PublicCategoryTreeNodeDto } from '../../types/catalog.ts';
import { CategoryNavSkeleton, CatalogErrorState } from './CatalogState.tsx';

export interface CategoryNavProps {
  categories: PublicCategoryTreeNodeDto[];
  selectedSlug: string | null;
  onSelectCategory: (slug: string | null) => void;
  isLoading?: boolean;
  errorMessage?: string | null;
  onRetry?: () => void;
}

interface CategoryBranchProps {
  nodes: PublicCategoryTreeNodeDto[];
  selectedSlug: string | null;
  onSelectCategory: (slug: string | null) => void;
  depth?: number;
}

function CategoryBranch({
  nodes,
  selectedSlug,
  onSelectCategory,
  depth = 0,
}: CategoryBranchProps) {
  return (
    <ul className={depth > 0 ? 'mt-1 space-y-1 border-l border-neutral-200 pl-3' : 'space-y-1'}>
      {nodes.map((node) => {
        const isSelected = selectedSlug === node.slug;
        return (
          <li key={node.id}>
            <button
              type="button"
              aria-current={isSelected ? 'true' : undefined}
              onClick={() => onSelectCategory(node.slug)}
              className={[
                'flex min-h-[44px] w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-sm font-medium transition-colors',
                isSelected
                  ? 'bg-black text-white'
                  : 'text-neutral-800 hover:bg-[var(--color-surface-muted)] hover:text-[var(--color-brand-accent)]',
              ].join(' ')}
            >
              <span className="truncate">{node.name}</span>
              <span
                className={[
                  'shrink-0 rounded-full px-2 py-0.5 text-xs',
                  isSelected
                    ? 'bg-white/20 text-white'
                    : 'bg-[var(--color-surface-muted)] text-neutral-600',
                ].join(' ')}
              >
                {node.productCount}
              </span>
            </button>

            {node.children.length > 0 && (
              <CategoryBranch
                nodes={node.children}
                selectedSlug={selectedSlug}
                onSelectCategory={onSelectCategory}
                depth={depth + 1}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Hierarchical category navigation for the storefront catalog.
 */
export function CategoryNav({
  categories,
  selectedSlug,
  onSelectCategory,
  isLoading = false,
  errorMessage = null,
  onRetry,
}: CategoryNavProps) {
  const [mobileOpen, setMobileOpen] = useState(false);

  const handleSelect = (slug: string | null) => {
    setMobileOpen(false);
    onSelectCategory(slug);
  };

  const content = (
    <>
      {isLoading ? (
        <CategoryNavSkeleton />
      ) : errorMessage ? (
        <CatalogErrorState
          compact
          title="Categories unavailable"
          message={errorMessage}
          onRetry={onRetry}
          retryLabel="Retry categories"
        />
      ) : (
        <div className="space-y-1">
          <button
            type="button"
            aria-current={selectedSlug === null ? 'true' : undefined}
            onClick={() => handleSelect(null)}
            className={[
              'flex min-h-[44px] w-full items-center justify-between rounded-xl px-3 py-2 text-left text-sm font-medium transition-colors',
              selectedSlug === null
                ? 'bg-black text-white'
                : 'text-neutral-800 hover:bg-[var(--color-surface-muted)] hover:text-[var(--color-brand-accent)]',
            ].join(' ')}
          >
            <span>All Products</span>
          </button>

          {categories.length > 0 ? (
            <CategoryBranch
              nodes={categories}
              selectedSlug={selectedSlug}
              onSelectCategory={handleSelect}
            />
          ) : (
            <p className="px-3 py-2 text-xs text-neutral-500">No categories available.</p>
          )}
        </div>
      )}
    </>
  );

  return (
    <nav aria-label="Product categories" className="rounded-2xl border border-neutral-200 bg-white p-4">
      <div className="flex items-center justify-between gap-2 lg:mb-3">
        <h2 className="text-sm font-bold uppercase tracking-wider text-black">Categories</h2>
        <button
          type="button"
          aria-expanded={mobileOpen}
          aria-controls="shop-category-list"
          onClick={() => setMobileOpen((prev) => !prev)}
          className="inline-flex min-h-[44px] items-center rounded-lg border border-neutral-300 px-3 py-1.5 text-xs font-medium text-neutral-800 hover:border-black lg:hidden"
        >
          {mobileOpen ? 'Hide' : 'Browse'}
        </button>
      </div>

      <div
        id="shop-category-list"
        className={mobileOpen ? 'mt-3 block lg:mt-0 lg:block' : 'hidden lg:block'}
      >
        {content}
      </div>
    </nav>
  );
}

export default CategoryNav;
