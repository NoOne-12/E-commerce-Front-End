import { Link } from 'react-router-dom';
import type { CartDto } from '../../types/cart.ts';
import { formatMinorCurrency } from '../../utils/currency.ts';

export interface CartSummaryProps {
  cart: CartDto;
}

/**
 * Displays the authoritative cart subtotal, item count, and pre-checkout notices.
 */
export function CartSummary({ cart }: CartSummaryProps) {
  const subtotalFormatted = formatMinorCurrency(
    cart.subtotalMinor,
    cart.currencyCode,
    cart.currencyExponent,
  );

  const itemCountLabel = cart.itemCount === 1 ? '1 item' : `${cart.itemCount} items`;

  return (
    <aside
      aria-labelledby="cart-summary-heading"
      className="rounded-2xl border border-neutral-200 bg-white p-5 sm:p-6"
    >
      <h2
        id="cart-summary-heading"
        className="text-lg font-bold tracking-tight text-black"
      >
        Order Summary
      </h2>

      <dl className="mt-4 space-y-3 border-b border-neutral-200 pb-4 text-sm">
        <div className="flex items-center justify-between gap-4 text-neutral-700">
          <dt>Items ({itemCountLabel})</dt>
          <dd className="font-medium text-neutral-900">{subtotalFormatted}</dd>
        </div>

        <div className="flex items-baseline justify-between gap-4 pt-1">
          <dt className="text-base font-bold text-black">Subtotal</dt>
          <dd className="text-xl font-bold tracking-tight text-black">
            {subtotalFormatted}
          </dd>
        </div>
      </dl>

      <p className="mt-3 text-xs leading-relaxed text-neutral-600">
        Subtotal reflects current cart items in {cart.currencyCode}. Shipping, taxes,
        and final order totals are calculated at checkout.
      </p>

      {cart.hasUnavailableItems && (
        <div
          role="note"
          className="mt-4 rounded-xl border border-[var(--color-brand-accent)]/30 bg-[var(--color-surface-muted)] px-3.5 py-2.5 text-xs font-medium text-[var(--color-brand-accent)]"
        >
          Some items in your cart are unavailable or exceed current stock. Adjust or
          remove them before checkout.
        </div>
      )}

      {cart.hasPriceChanges && (
        <div
          role="note"
          className="mt-3 rounded-xl border border-neutral-300 bg-[var(--color-surface-muted)] px-3.5 py-2.5 text-xs text-neutral-800"
        >
          One or more item prices have changed since being added. Review updated prices
          in your cart.
        </div>
      )}

      <div className="mt-5 space-y-3">
        {cart.checkoutEligible && cart.items.length > 0 ? (
          <Link
            to="/checkout"
            className="inline-flex min-h-[44px] w-full items-center justify-center rounded-full bg-black px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[var(--color-brand-accent)]"
          >
            Proceed to Checkout
          </Link>
        ) : (
          <div className="rounded-xl bg-[var(--color-surface-muted)] px-4 py-3 text-center text-xs font-medium text-neutral-700">
            Resolve unavailable items before proceeding to checkout.
          </div>
        )}

        <Link
          to="/shop"
          className="inline-flex min-h-[44px] w-full items-center justify-center rounded-full border border-neutral-300 bg-white px-5 py-2.5 text-sm font-semibold text-neutral-900 transition-colors hover:border-black"
        >
          Continue Shopping
        </Link>
      </div>
    </aside>
  );
}

export default CartSummary;
