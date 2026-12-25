import { useState } from 'react';
import { Link, Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../../hooks/useAuth.ts';
import type { UserRole } from '../../types/auth.ts';
import { AuthLoadingState } from './AuthLoadingState.tsx';

export interface ProtectedRouteProps {
  allowedRoles?: UserRole[];
}

/**
 * Guards authenticated routes and optional role-restricted sections.
 * Backend authorization remains authoritative for all protected API requests.
 */
export function ProtectedRoute({ allowedRoles }: ProtectedRouteProps) {
  const { status, user, bootstrapError, retryBootstrap } = useAuth();
  const location = useLocation();
  const [isRetrying, setIsRetrying] = useState(false);

  if (status === 'loading') {
    return <AuthLoadingState label="Verifying your session..." />;
  }

  if (status === 'unauthenticated' || !user) {
    if (bootstrapError) {
      const handleRetry = async () => {
        setIsRetrying(true);
        try {
          await retryBootstrap();
        } finally {
          setIsRetrying(false);
        }
      };

      return (
        <section
          role="alert"
          aria-live="assertive"
          className="mx-auto max-w-lg rounded-2xl bg-[var(--color-surface-muted)] p-6 sm:p-8"
        >
          <span className="inline-flex items-center rounded-full bg-black px-3 py-1 text-xs font-semibold text-white">
            Session Verification Error
          </span>
          <h1 className="mt-4 text-xl font-bold tracking-tight text-black sm:text-2xl">
            Unable to verify your session
          </h1>
          <p className="mt-2 text-sm text-neutral-700">{bootstrapError.message}</p>
          <div className="mt-6 flex flex-wrap gap-3">
            <button
              type="button"
              disabled={isRetrying}
              onClick={() => {
                void handleRetry();
              }}
              className="rounded-full bg-black px-5 py-2 text-sm font-medium text-white hover:bg-[var(--color-brand-accent)] disabled:cursor-not-allowed disabled:opacity-60 transition-colors"
            >
              {isRetrying ? 'Retrying...' : 'Retry Session Check'}
            </button>
            <Link
              to="/login"
              state={{ from: location }}
              className="rounded-full border border-neutral-300 bg-white px-5 py-2 text-sm font-medium text-neutral-900 hover:border-black transition-colors"
            >
              Go to Sign In
            </Link>
          </div>
        </section>
      );
    }

    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  if (allowedRoles && !allowedRoles.includes(user.role)) {
    return (
      <section
        role="alert"
        className="mx-auto max-w-lg rounded-2xl bg-[var(--color-surface-muted)] p-6 sm:p-8"
      >
        <span className="inline-flex items-center rounded-full bg-[var(--color-brand-accent)] px-3 py-1 text-xs font-semibold text-white">
          403 · Access Denied
        </span>
        <h1 className="mt-4 text-xl font-bold tracking-tight text-black sm:text-2xl">
          Insufficient permissions
        </h1>
        <p className="mt-2 text-sm text-neutral-700">
          Your account ({user.role}) does not have permission to view this section.
        </p>
        <div className="mt-6 flex flex-wrap gap-3">
          <Link
            to="/account"
            className="rounded-full bg-black px-5 py-2 text-sm font-medium text-white hover:bg-[var(--color-brand-accent)] transition-colors"
          >
            Go to Account
          </Link>
          <Link
            to="/"
            className="rounded-full border border-neutral-300 bg-white px-5 py-2 text-sm font-medium text-neutral-900 hover:border-black transition-colors"
          >
            Back to Home
          </Link>
        </div>
      </section>
    );
  }

  return <Outlet />;
}

export default ProtectedRoute;
