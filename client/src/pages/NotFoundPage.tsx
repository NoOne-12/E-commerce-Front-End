import { Link } from 'react-router-dom';

export function NotFoundPage() {
  return (
    <section className="mx-auto max-w-xl rounded-2xl bg-[var(--color-surface-muted)] p-8 text-center sm:p-12">
      <p className="text-sm font-semibold uppercase tracking-wider text-[var(--color-brand-accent)]">
        404
      </p>
      <h1 className="mt-2 text-2xl font-bold tracking-tight text-black sm:text-3xl">
        Page not found
      </h1>
      <p className="mt-3 text-sm text-neutral-600 sm:text-base">
        The page you requested does not exist or may have been moved.
      </p>
      <div className="mt-6">
        <Link
          to="/"
          className="inline-block rounded-full bg-black px-6 py-2.5 text-sm font-medium text-white hover:bg-[var(--color-brand-accent)] transition-colors"
        >
          Return Home
        </Link>
      </div>
    </section>
  );
}

export default NotFoundPage;
