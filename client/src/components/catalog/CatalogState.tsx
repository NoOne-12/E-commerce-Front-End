export interface ProductGridSkeletonProps {
  count?: number;
  columnsClassName?: string;
}

export function ProductGridSkeleton({
  count = 6,
  columnsClassName = 'grid-cols-1 sm:grid-cols-2 xl:grid-cols-3',
}: ProductGridSkeletonProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      className={`grid gap-5 ${columnsClassName}`}
    >
      <span className="sr-only">Loading products...</span>
      {Array.from({ length: count }, (_, index) => (
        <div
          key={index}
          aria-hidden="true"
          className="flex flex-col overflow-hidden rounded-2xl border border-neutral-200 bg-white p-4"
        >
          <div className="aspect-square w-full animate-pulse rounded-xl bg-[var(--color-surface-muted)]" />
          <div className="mt-4 h-3 w-20 animate-pulse rounded bg-[var(--color-surface-muted)]" />
          <div className="mt-2 h-5 w-3/4 animate-pulse rounded bg-[var(--color-surface-subtle)]" />
          <div className="mt-2 h-4 w-1/2 animate-pulse rounded bg-[var(--color-surface-muted)]" />
          <div className="mt-4 flex items-center justify-between pt-2">
            <div className="h-5 w-20 animate-pulse rounded bg-[var(--color-surface-subtle)]" />
            <div className="h-5 w-16 animate-pulse rounded-full bg-[var(--color-surface-muted)]" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function CategoryNavSkeleton() {
  return (
    <div role="status" aria-live="polite" aria-busy="true" className="space-y-2">
      <span className="sr-only">Loading categories...</span>
      {Array.from({ length: 5 }, (_, index) => (
        <div
          key={index}
          aria-hidden="true"
          className="h-10 w-full animate-pulse rounded-xl bg-[var(--color-surface-muted)]"
        />
      ))}
    </div>
  );
}

export function ProductDetailSkeleton() {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      className="space-y-8"
    >
      <span className="sr-only">Loading product details...</span>
      <div aria-hidden="true" className="h-4 w-64 animate-pulse rounded bg-[var(--color-surface-muted)]" />

      <div aria-hidden="true" className="grid gap-8 lg:grid-cols-2 lg:items-start">
        <div className="space-y-4">
          <div className="aspect-square w-full animate-pulse rounded-2xl bg-[var(--color-surface-muted)]" />
          <div className="grid grid-cols-4 gap-3">
            {Array.from({ length: 4 }, (_, index) => (
              <div
                key={index}
                className="aspect-square w-full animate-pulse rounded-xl bg-[var(--color-surface-muted)]"
              />
            ))}
          </div>
        </div>

        <div className="space-y-5">
          <div className="h-4 w-32 animate-pulse rounded bg-[var(--color-surface-muted)]" />
          <div className="h-8 w-3/4 animate-pulse rounded bg-[var(--color-surface-subtle)]" />
          <div className="h-5 w-1/2 animate-pulse rounded bg-[var(--color-surface-muted)]" />
          <div className="h-7 w-28 animate-pulse rounded bg-[var(--color-surface-subtle)]" />
          <div className="space-y-2 pt-2">
            <div className="h-4 w-24 animate-pulse rounded bg-[var(--color-surface-muted)]" />
            <div className="flex flex-wrap gap-2">
              <div className="h-11 w-24 animate-pulse rounded-xl bg-[var(--color-surface-muted)]" />
              <div className="h-11 w-24 animate-pulse rounded-xl bg-[var(--color-surface-muted)]" />
              <div className="h-11 w-24 animate-pulse rounded-xl bg-[var(--color-surface-muted)]" />
            </div>
          </div>
          <div className="space-y-2 pt-4">
            <div className="h-4 w-full animate-pulse rounded bg-[var(--color-surface-muted)]" />
            <div className="h-4 w-5/6 animate-pulse rounded bg-[var(--color-surface-muted)]" />
            <div className="h-4 w-2/3 animate-pulse rounded bg-[var(--color-surface-muted)]" />
          </div>
        </div>
      </div>
    </div>
  );
}

export interface CatalogEmptyStateProps {
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
}

export function CatalogEmptyState({
  title,
  description,
  actionLabel,
  onAction,
}: CatalogEmptyStateProps) {
  return (
    <div className="rounded-2xl bg-[var(--color-surface-muted)] p-8 text-center sm:p-10">
      <h2 className="text-lg font-bold tracking-tight text-black">{title}</h2>
      <p className="mx-auto mt-2 max-w-md text-sm text-neutral-600">{description}</p>
      {actionLabel && onAction && (
        <button
          type="button"
          onClick={onAction}
          className="mt-5 inline-flex min-h-[44px] items-center justify-center rounded-full bg-black px-5 py-2 text-sm font-medium text-white hover:bg-[var(--color-brand-accent)] transition-colors"
        >
          {actionLabel}
        </button>
      )}
    </div>
  );
}

export interface CatalogErrorStateProps {
  title?: string;
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
  compact?: boolean;
}

export function CatalogErrorState({
  title = 'Unable to load catalog',
  message,
  onRetry,
  retryLabel = 'Try again',
  compact = false,
}: CatalogErrorStateProps) {
  return (
    <div
      role="alert"
      className={
        compact
          ? 'rounded-xl border border-[var(--color-brand-accent)]/30 bg-[var(--color-surface-muted)] p-4'
          : 'rounded-2xl border border-[var(--color-brand-accent)]/30 bg-[var(--color-surface-muted)] p-6 sm:p-8'
      }
    >
      <p className="text-sm font-semibold text-[var(--color-brand-accent)]">{title}</p>
      <p className="mt-1 text-sm text-neutral-700">{message}</p>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="mt-4 inline-flex min-h-[44px] items-center justify-center rounded-full bg-black px-5 py-2 text-sm font-medium text-white hover:bg-[var(--color-brand-accent)] transition-colors"
        >
          {retryLabel}
        </button>
      )}
    </div>
  );
}
