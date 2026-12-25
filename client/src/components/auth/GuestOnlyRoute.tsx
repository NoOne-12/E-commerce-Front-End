import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../../hooks/useAuth.ts';
import { AuthLoadingState } from './AuthLoadingState.tsx';

interface LocationStateWithFrom {
  from?: {
    pathname?: string;
    search?: string;
    hash?: string;
  };
}

function resolveSafeDestination(state: unknown): string {
  if (typeof state !== 'object' || state === null || !('from' in state)) {
    return '/account';
  }

  const from = (state as LocationStateWithFrom).from;
  if (!from || typeof from.pathname !== 'string') {
    return '/account';
  }

  const { pathname, search = '', hash = '' } = from;
  if (
    !pathname.startsWith('/') ||
    pathname.startsWith('//') ||
    pathname === '/login' ||
    pathname === '/register'
  ) {
    return '/account';
  }

  return `${pathname}${search}${hash}`;
}

/**
 * Restricts login and registration routes to unauthenticated visitors.
 */
export function GuestOnlyRoute() {
  const { status } = useAuth();
  const location = useLocation();

  if (status === 'loading') {
    return <AuthLoadingState label="Checking your session..." />;
  }

  if (status === 'authenticated') {
    const destination = resolveSafeDestination(location.state);
    return <Navigate to={destination} replace />;
  }

  return <Outlet />;
}

export default GuestOnlyRoute;
