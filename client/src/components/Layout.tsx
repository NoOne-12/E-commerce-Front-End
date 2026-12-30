import { useState } from 'react';
import { Link, NavLink, Outlet } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth.ts';
import { useCart } from '../hooks/useCart.ts';

interface NavItem {
  to: string;
  label: string;
  end?: boolean;
}

const BASE_NAV_ITEMS: NavItem[] = [
  { to: '/', label: 'Home', end: true },
  { to: '/shop', label: 'Shop' },
  { to: '/cart', label: 'Cart' },
  { to: '/orders', label: 'Orders' },
  { to: '/account', label: 'Account' },
];

const GUEST_AUTH_NAV_ITEMS: NavItem[] = [
  { to: '/login', label: 'Log in' },
  { to: '/register', label: 'Register' },
];

function navLinkClassName({ isActive }: { isActive: boolean }): string {
  return [
    'rounded-full px-3 py-1.5 text-sm font-medium transition-colors',
    isActive
      ? 'bg-black text-white'
      : 'text-neutral-800 hover:text-[var(--color-brand-accent)]',
  ].join(' ');
}

/**
 * Shared responsive application shell with auth-aware header navigation, main outlet, and footer.
 */
export function Layout() {
  const { status, user, logout, logoutError } = useAuth();
  const { itemCount, isCustomerOnlyRestricted } = useCart();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [isLoggingOut, setIsLoggingOut] = useState(false);

  const closeMobileMenu = () => setMobileMenuOpen(false);

  const showCartBadge = !isCustomerOnlyRestricted && itemCount > 0;
  const cartBadgeText = itemCount > 99 ? '99+' : String(itemCount);
  const cartAriaLabel = showCartBadge
    ? `Cart, ${itemCount} ${itemCount === 1 ? 'item' : 'items'}`
    : 'Cart';

  const primaryNavItems: NavItem[] =
    status === 'authenticated' && user?.role === 'ADMIN'
      ? [...BASE_NAV_ITEMS, { to: '/admin', label: 'Admin' }]
      : BASE_NAV_ITEMS;

  const handleLogout = async () => {
    setIsLoggingOut(true);
    closeMobileMenu();
    try {
      await logout();
    } finally {
      setIsLoggingOut(false);
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-white text-neutral-900">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-full focus:bg-black focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-white"
      >
        Skip to main content
      </a>

      <header className="sticky top-0 z-40 border-b border-neutral-200 bg-white/95 backdrop-blur-sm">
        <div className="border-b border-neutral-100 bg-neutral-50">
          <div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-1.5 text-xs text-neutral-500 sm:px-6 lg:px-8">
            <span>Free standard shipping on qualifying orders</span>
            <span className="hidden sm:inline">Customer Support · ENG</span>
          </div>
        </div>

        <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-4 py-3 sm:px-6 lg:px-8">
          <Link
            to="/"
            onClick={closeMobileMenu}
            className="text-lg font-bold tracking-tight text-black hover:text-[var(--color-brand-accent)] transition-colors"
          >
            CARA<span className="text-[var(--color-brand-accent)]">.</span>
          </Link>

          <nav aria-label="Primary navigation" className="hidden md:flex md:items-center md:gap-1">
            {primaryNavItems.map((item) => {
              const isCartLink = item.to === '/cart';
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.end}
                  aria-label={isCartLink ? cartAriaLabel : undefined}
                  className={navLinkClassName}
                >
                  {isCartLink ? (
                    <span className="inline-flex items-center gap-1.5">
                      <span>{item.label}</span>
                      {showCartBadge && (
                        <span
                          aria-hidden="true"
                          className="inline-flex min-w-[1.25rem] items-center justify-center rounded-full bg-[var(--color-brand-accent)] px-1.5 py-0.5 text-[11px] font-bold leading-none text-white"
                        >
                          {cartBadgeText}
                        </span>
                      )}
                    </span>
                  ) : (
                    item.label
                  )}
                </NavLink>
              );
            })}
          </nav>

          <div className="hidden md:flex md:items-center md:gap-2">
            {status === 'loading' && (
              <span className="px-3 py-1.5 text-xs font-medium text-neutral-500">
                Checking session...
              </span>
            )}
            {status === 'unauthenticated' && (
              <>
                <Link
                  to="/login"
                  className="rounded-full px-4 py-1.5 text-sm font-medium text-neutral-800 hover:text-[var(--color-brand-accent)] transition-colors"
                >
                  Log in
                </Link>
                <Link
                  to="/register"
                  className="rounded-full bg-black px-4 py-1.5 text-sm font-medium text-white hover:bg-[var(--color-brand-accent)] transition-colors"
                >
                  Register
                </Link>
              </>
            )}
            {status === 'authenticated' && user && (
              <>
                <Link
                  to="/account"
                  className="rounded-full px-3 py-1.5 text-sm font-medium text-neutral-800 hover:text-[var(--color-brand-accent)] transition-colors"
                >
                  {user.fullName}
                </Link>
                <button
                  type="button"
                  disabled={isLoggingOut}
                  onClick={() => {
                    void handleLogout();
                  }}
                  className="rounded-full border border-neutral-300 bg-white px-4 py-1.5 text-sm font-medium text-neutral-900 hover:border-black disabled:cursor-not-allowed disabled:opacity-60 transition-colors"
                >
                  {isLoggingOut ? 'Signing out...' : 'Log out'}
                </button>
              </>
            )}
          </div>

          <div className="flex items-center gap-2 md:hidden">
            <Link
              to="/cart"
              onClick={closeMobileMenu}
              aria-label={cartAriaLabel}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-neutral-300 px-3 py-1.5 text-sm font-medium text-neutral-800 hover:border-black transition-colors"
            >
              <span>Cart</span>
              {showCartBadge && (
                <span
                  aria-hidden="true"
                  className="inline-flex min-w-[1.25rem] items-center justify-center rounded-full bg-[var(--color-brand-accent)] px-1.5 py-0.5 text-[11px] font-bold leading-none text-white"
                >
                  {cartBadgeText}
                </span>
              )}
            </Link>

            <button
              type="button"
              className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-neutral-300 px-3 py-1.5 text-sm font-medium text-neutral-800 hover:border-black"
              aria-expanded={mobileMenuOpen}
              aria-controls="mobile-navigation"
              aria-label={mobileMenuOpen ? 'Close navigation menu' : 'Open navigation menu'}
              onClick={() => setMobileMenuOpen((prev) => !prev)}
            >
              {mobileMenuOpen ? 'Close' : 'Menu'}
            </button>
          </div>
        </div>

        {mobileMenuOpen && (
          <nav
            id="mobile-navigation"
            aria-label="Mobile navigation"
            className="border-t border-neutral-200 bg-white px-4 py-3 md:hidden"
          >
            <ul className="flex flex-col gap-1">
              {(status === 'unauthenticated'
                ? [...primaryNavItems, ...GUEST_AUTH_NAV_ITEMS]
                : primaryNavItems
              ).map((item) => {
                const isCartLink = item.to === '/cart';
                return (
                  <li key={item.to}>
                    <NavLink
                      to={item.to}
                      end={item.end}
                      onClick={closeMobileMenu}
                      aria-label={isCartLink ? cartAriaLabel : undefined}
                      className={({ isActive }) =>
                        [
                          'block rounded-lg px-3 py-2 text-sm font-medium transition-colors',
                          isActive
                            ? 'bg-black text-white'
                            : 'text-neutral-800 hover:bg-[var(--color-surface-muted)] hover:text-[var(--color-brand-accent)]',
                        ].join(' ')
                      }
                    >
                      {isCartLink ? (
                        <span className="flex items-center justify-between gap-2">
                          <span>{item.label}</span>
                          {showCartBadge && (
                            <span
                              aria-hidden="true"
                              className="inline-flex min-w-[1.25rem] items-center justify-center rounded-full bg-[var(--color-brand-accent)] px-1.5 py-0.5 text-[11px] font-bold leading-none text-white"
                            >
                              {cartBadgeText}
                            </span>
                          )}
                        </span>
                      ) : (
                        item.label
                      )}
                    </NavLink>
                  </li>
                );
              })}
              {status === 'authenticated' && (
                <li>
                  <button
                    type="button"
                    disabled={isLoggingOut}
                    onClick={() => {
                      void handleLogout();
                    }}
                    className="block w-full rounded-lg px-3 py-2 text-left text-sm font-medium text-[var(--color-brand-accent)] hover:bg-[var(--color-surface-muted)] disabled:cursor-not-allowed disabled:opacity-60 transition-colors"
                  >
                    {isLoggingOut ? 'Signing out...' : 'Log out'}
                  </button>
                </li>
              )}
            </ul>
          </nav>
        )}
      </header>

      <main id="main-content" className="mx-auto w-full max-w-7xl flex-1 px-4 py-8 sm:px-6 lg:px-8">
        {logoutError && (
          <div
            role="alert"
            aria-live="assertive"
            className="mb-6 rounded-xl border border-[var(--color-brand-accent)] bg-[var(--color-surface-muted)] px-4 py-3 text-sm text-[var(--color-brand-accent)]"
          >
            <span className="font-semibold">Logout warning: </span>
            {logoutError.message}
          </div>
        )}
        <Outlet />
      </main>

      <footer className="border-t border-neutral-200 bg-[var(--color-surface-muted)]">
        <div className="mx-auto flex max-w-7xl flex-col gap-6 px-4 py-8 sm:flex-row sm:items-center sm:justify-between sm:px-6 lg:px-8">
          <div>
            <p className="text-sm font-bold tracking-tight text-black">
              CARA<span className="text-[var(--color-brand-accent)]">.</span> E-Commerce
            </p>
            <p className="mt-1 text-xs text-neutral-600">
              Modern storefront &amp; order management platform.
            </p>
          </div>

          <nav aria-label="Footer navigation" className="flex flex-wrap gap-4 text-sm text-neutral-700">
            <Link to="/" className="hover:text-[var(--color-brand-accent)] transition-colors">
              Home
            </Link>
            <Link to="/shop" className="hover:text-[var(--color-brand-accent)] transition-colors">
              Shop
            </Link>
            <Link to="/cart" className="hover:text-[var(--color-brand-accent)] transition-colors">
              Cart
            </Link>
            <Link to="/account" className="hover:text-[var(--color-brand-accent)] transition-colors">
              Account
            </Link>
            {status !== 'authenticated' && (
              <Link to="/login" className="hover:text-[var(--color-brand-accent)] transition-colors">
                Log in
              </Link>
            )}
          </nav>
        </div>
      </footer>
    </div>
  );
}

export default Layout;
