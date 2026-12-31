import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  MAX_CART_ITEM_QUANTITY,
  type CartItemDto,
  type CartItemUnavailableReason,
} from '../../types/cart.ts';
import { formatMinorCurrency } from '../../utils/currency.ts';
import { QuantitySelector } from '../catalog/QuantitySelector.tsx';

export interface CartItemRowProps {
  item: CartItemDto;
  currencyCode: string;
  currencyExponent: number;
  isMutatingItem: boolean;
  isRestricted: boolean;
  onUpdateQuantity: (itemId: string, quantity: number) => Promise<void>;
  onRemoveItem: (itemId: string) => Promise<void>;
}

const QUANTITY_DEBOUNCE_MS = 350;

function getUnavailableMessage(
  reason: CartItemUnavailableReason | null,
  availableQuantity: number,
): string {
  switch (reason) {
    case 'OUT_OF_STOCK':
      return availableQuantity > 0
        ? `Only ${availableQuantity} left in stock. Reduce quantity to continue.`
        : 'Currently out of stock.';
    case 'INACTIVE':
    case 'ARCHIVED':
      return 'This product option is no longer available.';
    case 'UNSUPPORTED_LEGACY_ITEM':
      return 'This legacy item can no longer be purchased. Please remove it from your cart.';
    default:
      return 'Currently unavailable.';
  }
}

/**
 * Displays a single shopping cart line item with image fallback, pricing,
 * availability notices, debounced quantity controls, and removal action.
 */
export function CartItemRow({
  item,
  currencyCode,
  currencyExponent,
  isMutatingItem,
  isRestricted,
  onUpdateQuantity,
  onRemoveItem,
}: CartItemRowProps) {
  const [failedImageUrl, setFailedImageUrl] = useState<string | null>(null);
  const [draftQuantity, setDraftQuantity] = useState<number>(item.quantity);
  const [pendingAction, setPendingAction] = useState<'quantity' | 'remove' | null>(null);

  const debounceTimerRef = useRef<number | null>(null);
  const isMountedRef = useRef(true);

  const clearPendingDebounce = () => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  };

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      clearPendingDebounce();
    };
  }, []);

  useEffect(() => {
    clearPendingDebounce();
    setDraftQuantity(item.quantity);
  }, [item.quantity]);

  const identifier = item.productSlug || item.productId;
  const productHref =
    identifier && item.unavailableReason !== 'UNSUPPORTED_LEGACY_ITEM'
      ? `/products/${encodeURIComponent(identifier)}`
      : null;

  const hasValidImage =
    Boolean(item.primaryImageUrl) && failedImageUrl !== item.primaryImageUrl;

  const isLegacyOrRemoved =
    item.unavailableReason === 'INACTIVE' ||
    item.unavailableReason === 'ARCHIVED' ||
    item.unavailableReason === 'UNSUPPORTED_LEGACY_ITEM';

  const maxAllowedQuantity =
    item.availableQuantity > 0
      ? Math.min(MAX_CART_ITEM_QUANTITY, item.availableQuantity)
      : MAX_CART_ITEM_QUANTITY;

  const isRowBusy = isMutatingItem || pendingAction !== null;
  const isQuantityDisabled =
    isRestricted || isRowBusy || isLegacyOrRemoved || item.availableQuantity === 0;
  const isRemoveDisabled = isRestricted || isRowBusy;
  const isRemoving = pendingAction === 'remove';

  const unitPriceFormatted = formatMinorCurrency(
    item.unitPriceMinor,
    currencyCode,
    currencyExponent,
  );
  const lineTotalFormatted = formatMinorCurrency(
    item.lineTotalMinor,
    currencyCode,
    currencyExponent,
  );
  const currentUnitPriceFormatted =
    item.priceChanged && item.currentUnitPriceMinor !== null
      ? formatMinorCurrency(item.currentUnitPriceMinor, currencyCode, currencyExponent)
      : null;

  const itemDisplayName = item.variantTitle
    ? `${item.productName} (${item.variantTitle})`
    : item.productName;

  const handleQuantityChange = (nextQuantity: number) => {
    if (isQuantityDisabled) {
      return;
    }

    setDraftQuantity(nextQuantity);
    clearPendingDebounce();

    if (nextQuantity === item.quantity) {
      return;
    }

    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      if (!isMountedRef.current) {
        return;
      }

      setPendingAction('quantity');
      void onUpdateQuantity(item.id, nextQuantity)
        .catch(() => {
          if (isMountedRef.current) {
            setDraftQuantity(item.quantity);
          }
        })
        .finally(() => {
          if (isMountedRef.current) {
            setPendingAction(null);
          }
        });
    }, QUANTITY_DEBOUNCE_MS);
  };

  const handleRemove = () => {
    clearPendingDebounce();
    if (isRemoveDisabled) {
      return;
    }

    setPendingAction('remove');
    void onRemoveItem(item.id).finally(() => {
      if (isMountedRef.current) {
        setPendingAction(null);
      }
    });
  };

  const imageContent =
    hasValidImage && item.primaryImageUrl ? (
      <img
        src={item.primaryImageUrl}
        alt={item.productName}
        loading="lazy"
        onError={() => setFailedImageUrl(item.primaryImageUrl)}
        className="h-full w-full object-contain p-2"
      />
    ) : (
      <div
        aria-hidden="true"
        className="flex h-full w-full items-center justify-center text-xs font-medium text-neutral-500"
      >
        No image
      </div>
    );

  return (
    <li className="rounded-2xl border border-neutral-200 bg-white p-4 sm:p-5">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:gap-5">
        <div className="h-24 w-24 shrink-0 overflow-hidden rounded-xl bg-[var(--color-surface-muted)] sm:h-28 sm:w-28">
          {productHref ? (
            <Link
              to={productHref}
              aria-label={`View ${item.productName}`}
              className="block h-full w-full"
            >
              {imageContent}
            </Link>
          ) : (
            imageContent
          )}
        </div>

        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-start">
            <div className="min-w-0 space-y-1">
              <h2 className="text-base font-bold tracking-tight text-black">
                {productHref ? (
                  <Link
                    to={productHref}
                    className="transition-colors hover:text-[var(--color-brand-accent)]"
                  >
                    {item.productName}
                  </Link>
                ) : (
                  <span>{item.productName}</span>
                )}
              </h2>

              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-neutral-600">
                <span>{item.variantTitle ?? 'Standard option'}</span>
                {item.sku && (
                  <span className="text-neutral-500">SKU: {item.sku}</span>
                )}
              </div>
            </div>

            <div className="text-left sm:text-right">
              <p className="text-base font-bold text-black">{lineTotalFormatted}</p>
              <p className="text-xs text-neutral-600">{unitPriceFormatted} each</p>
            </div>
          </div>

          {!item.available && (
            <div
              role="note"
              className="rounded-xl border border-[var(--color-brand-accent)]/30 bg-[var(--color-surface-muted)] px-3 py-2 text-xs font-medium text-[var(--color-brand-accent)]"
            >
              {getUnavailableMessage(item.unavailableReason, item.availableQuantity)}
            </div>
          )}

          {item.priceChanged && currentUnitPriceFormatted && (
            <div
              role="note"
              className="rounded-xl border border-neutral-300 bg-[var(--color-surface-muted)] px-3 py-2 text-xs text-neutral-800"
            >
              Price updated from {unitPriceFormatted} to{' '}
              <span className="font-semibold">{currentUnitPriceFormatted}</span>.
            </div>
          )}

          <div className="flex flex-wrap items-end justify-between gap-4 border-t border-neutral-100 pt-3">
            <div className="flex items-end gap-3">
              <QuantitySelector
                id={`cart-item-qty-${item.id}`}
                quantity={draftQuantity}
                onChange={handleQuantityChange}
                min={1}
                max={maxAllowedQuantity}
                disabled={isQuantityDisabled}
              />
              {pendingAction === 'quantity' && (
                <span className="pb-2.5 text-xs font-medium text-neutral-500">
                  Updating...
                </span>
              )}
            </div>

            <button
              type="button"
              onClick={handleRemove}
              disabled={isRemoveDisabled}
              aria-busy={isRemoving}
              aria-label={`Remove ${itemDisplayName} from cart`}
              className="inline-flex min-h-[44px] items-center justify-center rounded-full border border-neutral-300 bg-white px-4 py-2 text-xs font-semibold text-neutral-900 transition-colors hover:border-[var(--color-brand-accent)] hover:text-[var(--color-brand-accent)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isRemoving ? 'Removing...' : 'Remove'}
            </button>
          </div>
        </div>
      </div>
    </li>
  );
}

export default CartItemRow;
