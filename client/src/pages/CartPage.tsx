import { Link } from 'react-router-dom';
import { CartItemRow } from '../components/cart/CartItemRow.tsx';
import { CartSummary } from '../components/cart/CartSummary.tsx';
import { useAuth } from '../hooks/useAuth.ts';
import { useCart } from '../hooks/useCart.ts';
import { ApiError } from '../services/apiClient.ts';
import type { CartMergeAdjustmentAction } from '../types/cart.ts';

function formatAdjustmentLabel(action: CartMergeAdjustmentAction): string {
  switch (action) {
    case 'QUANTITY_CLAMPED':
      return 'quantity adjusted to available stock or cart limit';
    case 'REMOVED_OUT_OF_STOCK':
      return 'removed because it is out of stock';
    case 'REMOVED_UNAVAILABLE':
      return 'removed because it is no longer available';
  }
}

function CartLoadingSkeleton() {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      className="space-y-6"
    >
      <span className="sr-only">Loading your shopping cart...</span>
      <div
        aria-hidden="true"
        className="h-9 w-56 animate-pulse rounded-lg bg-[var(--color-surface-subtle)]"
      />
      <div aria-hidden="true" className="grid gap-6 lg:grid-cols-12 lg:items-start">
        <div className="space-y-4 lg:col-span-8">
          {Array.from({ length: 2 }, (_, index) => (
            <div
              key={index}
              className="flex gap-4 rounded-2xl border border-neutral-200 bg-white p-5"
            >
              <div className="h-24 w-24 shrink-0 animate-pulse rounded-xl bg-[var(--color-surface-muted)] sm:h-28 sm:w-28" />
              <div className="flex-1 space-y-3">
                <div className="h-5 w-2/3 animate-pulse rounded bg-[var(--color-surface-subtle)]" />
                <div className="h-4 w-1/3 animate-pulse rounded bg-[var(--color-surface-muted)]" />
                <div className="h-10 w-36 animate-pulse rounded-xl bg-[var(--color-surface-muted)]" />
              </div>
            </div>
          ))}
        </div>
        <div className="rounded-2xl border border-neutral-200 bg-white p-6 lg:col-span-4">
          <div className="h-6 w-36 animate-pulse rounded bg-[var(--color-surface-subtle)]" />
          <div className="mt-4 h-4 w-full animate-pulse rounded bg-[var(--color-surface-muted)]" />
          <div className="mt-3 h-6 w-full animate-pulse rounded bg-[var(--color-surface-subtle)]" />
          <div className="mt-6 h-11 w-full animate-pulse rounded-full bg-[var(--color-surface-muted)]" />
        </div>
      </div>
    </div>
  );
}

export function CartPage() {
  const { status: authStatus } = useAuth();
  const {
    cart,
    status,
    mutatingItemIds,
    isCustomerOnlyRestricted,
    error,
    mergeSummary,
    refreshCart,
    retryMerge,
    updateItemQuantity,
    removeItem,
    clearError,
    dismissMergeSummary,
  } = useCart();

  const isInitializing =
    authStatus === 'loading' ||
    status === 'loading' ||
    (status === 'idle' && !isCustomerOnlyRestricted && cart === null && error === null);

  if (isInitializing) {
    return <CartLoadingSkeleton />;
  }

  if (isCustomerOnlyRestricted) {
    return (
      <section className="mx-auto max-w-2xl rounded-2xl bg-[var(--color-surface-muted)] p-8 text-center sm:p-10">
        <p className="text-xs font-semibold uppercase tracking-wider text-[var(--color-brand-accent)]">
          Customer Accounts Only
        </p>
        <h1 className="mt-2 text-2xl font-bold tracking-tight text-black sm:text-3xl">
          Shopping Cart Unavailable for Admin Accounts
        </h1>
        <p className="mt-3 text-sm text-neutral-700 sm:text-base">
          Shopping carts are restricted to customer and guest sessions. Use the admin
          dashboard to manage catalog and orders, or browse the storefront.
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-3">
          <Link
            to="/admin"
            className="inline-flex min-h-[44px] items-center justify-center rounded-full bg-black px-6 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[var(--color-brand-accent)]"
          >
            Go to Admin Dashboard
          </Link>
          <Link
            to="/shop"
            className="inline-flex min-h-[44px] items-center justify-center rounded-full border border-neutral-300 bg-white px-6 py-2.5 text-sm font-semibold text-neutral-900 transition-colors hover:border-black"
          >
            Browse Shop
          </Link>
        </div>
      </section>
    );
  }

  if (status === 'error' && cart === null) {
    return (
      <section className="mx-auto max-w-2xl space-y-4">
        <div
          role="alert"
          className="rounded-2xl border border-[var(--color-brand-accent)]/30 bg-[var(--color-surface-muted)] p-6 sm:p-8"
        >
          <h1 className="text-xl font-bold tracking-tight text-black sm:text-2xl">
            Unable to load your shopping cart
          </h1>
          <p className="mt-2 text-sm text-neutral-700">
            {error?.message ?? 'An unexpected error occurred while loading your cart.'}
          </p>
          <div className="mt-5 flex flex-wrap gap-3">
            <button
              type="button"
              onClick={() => {
                void refreshCart();
              }}
              className="inline-flex min-h-[44px] items-center justify-center rounded-full bg-black px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-[var(--color-brand-accent)]"
            >
              Try again
            </button>
            <Link
              to="/shop"
              className="inline-flex min-h-[44px] items-center justify-center rounded-full border border-neutral-300 bg-white px-5 py-2 text-sm font-semibold text-neutral-900 transition-colors hover:border-black"
            >
              Continue Shopping
            </Link>
          </div>
        </div>
      </section>
    );
  }

  const handleUpdateQuantity = async (itemId: string, quantity: number) => {
    try {
      await updateItemQuantity(itemId, quantity);
    } catch (err: unknown) {
      if (err instanceof ApiError && err.isAborted) {
        return;
      }
      throw err;
    }
  };

  const handleRemoveItem = async (itemId: string) => {
    try {
      await removeItem(itemId);
    } catch (err: unknown) {
      if (err instanceof ApiError && err.isAborted) {
        return;
      }
    }
  };

  const items = cart?.items ?? [];
  const isEmpty = cart === null || items.length === 0;
  const itemCountText =
    cart && cart.itemCount > 0
      ? `${cart.itemCount} ${cart.itemCount === 1 ? 'item' : 'items'}`
      : '0 items';

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-neutral-200 pb-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-black sm:text-3xl">
            Shopping Cart
          </h1>
          {!isEmpty && (
            <p className="mt-1 text-sm text-neutral-600">{itemCountText} in your cart</p>
          )}
        </div>

        <Link
          to="/shop"
          className="inline-flex min-h-[44px] items-center justify-center rounded-full border border-neutral-300 bg-white px-5 py-2 text-sm font-semibold text-neutral-900 transition-colors hover:border-black"
        >
          Continue Shopping
        </Link>
      </header>

      {mergeSummary && (
        <div
          role="status"
          aria-live="polite"
          className="flex flex-col justify-between gap-3 rounded-2xl border border-neutral-300 bg-[var(--color-surface-muted)] p-4 sm:flex-row sm:items-start"
        >
          <div className="space-y-1 text-sm text-neutral-800">
            <p className="font-semibold text-black">
              Guest cart merged into your account ({mergeSummary.mergedItemCount}{' '}
              {mergeSummary.mergedItemCount === 1 ? 'item' : 'items'}).
            </p>
            {mergeSummary.adjustments.length > 0 && (
              <ul className="list-disc pl-5 text-xs text-neutral-700">
                {mergeSummary.adjustments.map((adj, index) => (
                  <li key={`${adj.productId}-${adj.variantId ?? 'none'}-${index}`}>
                    Item {formatAdjustmentLabel(adj.action)} (requested{' '}
                    {adj.requestedQuantity}, applied {adj.appliedQuantity}).
                  </li>
                ))}
              </ul>
            )}
          </div>

          <button
            type="button"
            onClick={dismissMergeSummary}
            className="inline-flex min-h-[44px] shrink-0 items-center justify-center rounded-full border border-neutral-300 bg-white px-4 py-1.5 text-xs font-semibold text-neutral-900 transition-colors hover:border-black"
          >
            Dismiss
          </button>
        </div>
      )}

      {error && (
        <div
          role="alert"
          aria-live="assertive"
          className="flex flex-col justify-between gap-3 rounded-2xl border border-[var(--color-brand-accent)]/30 bg-[var(--color-surface-muted)] p-4 sm:flex-row sm:items-center"
        >
          <div className="space-y-1 text-sm">
            <p className="font-semibold text-[var(--color-brand-accent)]">
              {error.kind === 'conflict'
                ? 'Your cart was updated elsewhere'
                : 'Cart action could not be completed'}
            </p>
            <p className="text-neutral-800">{error.message}</p>
            {error.kind === 'conflict' && (
              <p className="text-xs text-neutral-600">
                We refreshed your cart with the latest server quantities and prices.
              </p>
            )}
          </div>

          <div className="flex flex-wrap gap-2">
            {authStatus === 'authenticated' && (
              <button
                type="button"
                onClick={() => {
                  void retryMerge();
                }}
                className="inline-flex min-h-[44px] items-center justify-center rounded-full border border-neutral-300 bg-white px-4 py-1.5 text-xs font-semibold text-neutral-900 transition-colors hover:border-black"
              >
                Sync Cart
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                void refreshCart();
              }}
              className="inline-flex min-h-[44px] items-center justify-center rounded-full border border-neutral-300 bg-white px-4 py-1.5 text-xs font-semibold text-neutral-900 transition-colors hover:border-black"
            >
              Refresh
            </button>
            <button
              type="button"
              onClick={clearError}
              className="inline-flex min-h-[44px] items-center justify-center rounded-full bg-black px-4 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[var(--color-brand-accent)]"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {isEmpty ? (
        <section className="rounded-2xl bg-[var(--color-surface-muted)] p-8 text-center sm:p-12">
          <h2 className="text-xl font-bold tracking-tight text-black">
            Your cart is empty
          </h2>
          <p className="mx-auto mt-2 max-w-md text-sm text-neutral-600">
            Looks like you haven&apos;t added any items yet. Explore our catalog to find
            something you love.
          </p>
          <Link
            to="/shop"
            className="mt-6 inline-flex min-h-[44px] items-center justify-center rounded-full bg-black px-6 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[var(--color-brand-accent)]"
          >
            Continue Shopping
          </Link>
        </section>
      ) : (
        <div className="grid gap-6 lg:grid-cols-12 lg:items-start lg:gap-8">
          <section
            aria-labelledby="cart-items-heading"
            className="lg:col-span-8"
          >
            <h2 id="cart-items-heading" className="sr-only">
              Cart items
            </h2>
            <ul className="space-y-4">
              {items.map((item) => (
                <CartItemRow
                  key={item.id}
                  item={item}
                  currencyCode={cart.currencyCode}
                  currencyExponent={cart.currencyExponent}
                  isMutatingItem={mutatingItemIds.includes(item.id)}
                  isRestricted={isCustomerOnlyRestricted}
                  onUpdateQuantity={handleUpdateQuantity}
                  onRemoveItem={handleRemoveItem}
                />
              ))}
            </ul>
          </section>

          <div className="lg:col-span-4 lg:sticky lg:top-24">
            <CartSummary cart={cart} />
          </div>
        </div>
      )}
    </div>
  );
}

export default CartPage;
