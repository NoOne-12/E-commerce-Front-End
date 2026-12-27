import type { PaginationMeta } from '../../types/api.ts';

export interface PaginationControlsProps {
  pagination: PaginationMeta;
  onPageChange: (page: number) => void;
  disabled?: boolean;
}

type PageToken = number | 'ellipsis-left' | 'ellipsis-right';

function buildPageTokens(currentPage: number, totalPages: number): PageToken[] {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, index) => index + 1);
  }

  const tokens: PageToken[] = [1];
  const windowStart = Math.max(2, currentPage - 1);
  const windowEnd = Math.min(totalPages - 1, currentPage + 1);

  if (windowStart > 2) {
    tokens.push('ellipsis-left');
  }

  for (let page = windowStart; page <= windowEnd; page += 1) {
    tokens.push(page);
  }

  if (windowEnd < totalPages - 1) {
    tokens.push('ellipsis-right');
  }

  tokens.push(totalPages);
  return tokens;
}

export function PaginationControls({
  pagination,
  onPageChange,
  disabled = false,
}: PaginationControlsProps) {
  const { page, totalPages } = pagination;

  if (totalPages <= 1) {
    return null;
  }

  const tokens = buildPageTokens(page, totalPages);
  const canGoPrev = !disabled && page > 1;
  const canGoNext = !disabled && page < totalPages;

  return (
    <nav
      aria-label="Pagination"
      className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-neutral-200 bg-white px-4 py-3"
    >
      <p className="text-xs font-medium text-neutral-600">
        Page {page} of {totalPages}
      </p>

      <ul className="flex flex-wrap items-center gap-1.5">
        <li>
          <button
            type="button"
            disabled={!canGoPrev}
            onClick={() => onPageChange(page - 1)}
            aria-label="Previous page"
            className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-neutral-300 bg-white px-3.5 text-sm font-medium text-neutral-900 transition-colors hover:border-black disabled:cursor-not-allowed disabled:opacity-45"
          >
            Previous
          </button>
        </li>

        {tokens.map((token) => {
          if (token === 'ellipsis-left' || token === 'ellipsis-right') {
            return (
              <li key={token} aria-hidden="true" className="px-2 text-sm text-neutral-500">
                …
              </li>
            );
          }

          const isCurrent = token === page;
          return (
            <li key={token}>
              <button
                type="button"
                disabled={disabled}
                aria-current={isCurrent ? 'page' : undefined}
                aria-label={`Page ${token}`}
                onClick={() => {
                  if (!isCurrent) {
                    onPageChange(token);
                  }
                }}
                className={[
                  'inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl px-3 text-sm font-medium transition-colors',
                  isCurrent
                    ? 'bg-black text-white'
                    : 'border border-neutral-300 bg-white text-neutral-900 hover:border-black',
                ].join(' ')}
              >
                {token}
              </button>
            </li>
          );
        })}

        <li>
          <button
            type="button"
            disabled={!canGoNext}
            onClick={() => onPageChange(page + 1)}
            aria-label="Next page"
            className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-neutral-300 bg-white px-3.5 text-sm font-medium text-neutral-900 transition-colors hover:border-black disabled:cursor-not-allowed disabled:opacity-45"
          >
            Next
          </button>
        </li>
      </ul>
    </nav>
  );
}

export default PaginationControls;
