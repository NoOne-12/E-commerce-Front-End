import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

export interface PagePlaceholderProps {
  title: string;
  description: string;
  accessBadge: 'Public' | 'Protected · Customer' | 'Protected · Admin';
  deferredNotice?: string;
  children?: ReactNode;
}

/**
 * Reusable placeholder section for Stage 1.1 routes whose full functionality is deferred.
 */
export function PagePlaceholder({
  title,
  description,
  accessBadge,
  deferredNotice,
  children,
}: PagePlaceholderProps) {
  const isProtected = accessBadge.startsWith('Protected');

  return (
    <section className="mx-auto max-w-3xl rounded-2xl bg-[var(--color-surface-muted)] p-6 sm:p-10">
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={[
            'inline-flex items-center rounded-full px-3 py-1 text-xs font-semibold',
            isProtected
              ? 'bg-black text-white'
              : 'bg-[var(--color-surface-subtle)] text-neutral-800',
          ].join(' ')}
        >
          {accessBadge}
        </span>
        <span className="text-xs font-medium text-neutral-500">Stage 1.1 Placeholder</span>
      </div>

      <h1 className="mt-4 text-2xl font-bold tracking-tight text-black sm:text-3xl">{title}</h1>
      <p className="mt-3 text-sm leading-relaxed text-neutral-700 sm:text-base">{description}</p>

      {deferredNotice && (
        <div
          role="note"
          className="mt-6 rounded-xl border border-neutral-300 bg-white px-4 py-3 text-sm text-neutral-700"
        >
          <span className="font-semibold text-[var(--color-brand-accent)]">Deferred: </span>
          {deferredNotice}
        </div>
      )}

      {children && <div className="mt-6">{children}</div>}

      <div className="mt-8 flex flex-wrap gap-3">
        <Link
          to="/"
          className="rounded-full bg-black px-5 py-2 text-sm font-medium text-white hover:bg-[var(--color-brand-accent)] transition-colors"
        >
          Back to Home
        </Link>
        <Link
          to="/shop"
          className="rounded-full border border-neutral-300 bg-white px-5 py-2 text-sm font-medium text-neutral-900 hover:border-black transition-colors"
        >
          Browse Shop
        </Link>
      </div>
    </section>
  );
}

export default PagePlaceholder;
