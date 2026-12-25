import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth.ts';

export function AccountPage() {
  const { user, logout, logoutError } = useAuth();
  const [isLoggingOut, setIsLoggingOut] = useState(false);

  if (!user) {
    return null;
  }

  const handleLogout = async () => {
    setIsLoggingOut(true);
    try {
      await logout();
    } finally {
      setIsLoggingOut(false);
    }
  };

  return (
    <section className="mx-auto max-w-3xl rounded-2xl bg-[var(--color-surface-muted)] p-6 sm:p-10">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <span className="inline-flex items-center rounded-full bg-black px-3 py-1 text-xs font-semibold text-white">
            {user.role} · {user.status}
          </span>
          <h1 className="mt-3 text-2xl font-bold tracking-tight text-black sm:text-3xl">
            My Account
          </h1>
          <p className="mt-1 text-sm text-neutral-700">
            Signed-in profile and active session controls.
          </p>
        </div>

        <button
          type="button"
          disabled={isLoggingOut}
          onClick={() => {
            void handleLogout();
          }}
          className="rounded-full bg-black px-5 py-2 text-sm font-medium text-white hover:bg-[var(--color-brand-accent)] disabled:cursor-not-allowed disabled:opacity-60 transition-colors"
        >
          {isLoggingOut ? 'Signing out...' : 'Sign out'}
        </button>
      </div>

      {logoutError && (
        <div
          role="alert"
          aria-live="assertive"
          className="mt-6 rounded-xl border border-[var(--color-brand-accent)] bg-white px-4 py-3 text-sm text-[var(--color-brand-accent)]"
        >
          <span className="font-semibold">Logout warning: </span>
          {logoutError.message}
        </div>
      )}

      <dl className="mt-8 grid gap-4 rounded-xl bg-white p-6 sm:grid-cols-2">
        <div>
          <dt className="text-xs font-semibold uppercase tracking-wider text-neutral-500">
            Full Name
          </dt>
          <dd className="mt-1 text-sm font-medium text-black">{user.fullName}</dd>
        </div>

        <div>
          <dt className="text-xs font-semibold uppercase tracking-wider text-neutral-500">
            Email Address
          </dt>
          <dd className="mt-1 text-sm font-medium text-black">{user.email}</dd>
        </div>

        <div>
          <dt className="text-xs font-semibold uppercase tracking-wider text-neutral-500">
            Phone
          </dt>
          <dd className="mt-1 text-sm font-medium text-black">
            {user.phone ?? 'Not provided'}
          </dd>
        </div>

        <div>
          <dt className="text-xs font-semibold uppercase tracking-wider text-neutral-500">
            Role &amp; Status
          </dt>
          <dd className="mt-1 text-sm font-medium text-black">
            {user.role} · {user.status}
          </dd>
        </div>
      </dl>

      <div className="mt-8 flex flex-wrap gap-3">
        <Link
          to="/orders"
          className="rounded-full border border-neutral-300 bg-white px-5 py-2 text-sm font-medium text-neutral-900 hover:border-black transition-colors"
        >
          View Orders
        </Link>
        {user.role === 'ADMIN' && (
          <Link
            to="/admin"
            className="rounded-full border border-neutral-300 bg-white px-5 py-2 text-sm font-medium text-neutral-900 hover:border-black transition-colors"
          >
            Admin Console
          </Link>
        )}
      </div>
    </section>
  );
}

export default AccountPage;
