export const MAX_CART_ITEM_QUANTITY = 99;

export type CartOwnership = 'GUEST' | 'CUSTOMER';

export type CartItemUnavailableReason =
  | 'OUT_OF_STOCK'
  | 'INACTIVE'
  | 'ARCHIVED'
  | 'UNSUPPORTED_LEGACY_ITEM';

export type CartMergeAdjustmentAction =
  | 'QUANTITY_CLAMPED'
  | 'REMOVED_OUT_OF_STOCK'
  | 'REMOVED_UNAVAILABLE';

export interface CartItemDto {
  id: string;
  productId: string;
  variantId: string | null;
  productName: string;
  productSlug: string;
  variantTitle: string | null;
  sku: string | null;
  primaryImageUrl: string | null;
  quantity: number;
  unitPriceMinor: string;
  currentUnitPriceMinor: string | null;
  priceChanged: boolean;
  lineTotalMinor: string;
  available: boolean;
  availableQuantity: number;
  unavailableReason: CartItemUnavailableReason | null;
}

export interface CartDto {
  id: string | null;
  ownership: CartOwnership;
  version: number;
  currencyCode: string;
  currencyExponent: number;
  itemCount: number;
  distinctItemCount: number;
  subtotalMinor: string;
  hasUnavailableItems: boolean;
  hasPriceChanges: boolean;
  checkoutEligible: boolean;
  items: CartItemDto[];
  expiresAt: string | null;
  updatedAt: string | null;
}

export interface CartMergeAdjustmentDto {
  variantId: string | null;
  productId: string;
  action: CartMergeAdjustmentAction;
  requestedQuantity: number;
  appliedQuantity: number;
}

export interface CartMergeSummaryDto {
  mergedItemCount: number;
  adjustments: CartMergeAdjustmentDto[];
}

export interface CartCsrfResponseData {
  csrfToken: string;
}

export interface CartResponseData {
  cart: CartDto;
}

export interface MergeCartResponseData {
  cart: CartDto;
  mergeSummary: CartMergeSummaryDto;
}

export interface AddCartItemInput {
  variantId: string;
  quantity: number;
}

export interface UpdateCartItemInput {
  itemId: string;
  quantity: number;
  expectedVersion: number;
}

export interface DeleteCartItemInput {
  itemId: string;
  expectedVersion: number;
}

export type CartStatus = 'idle' | 'loading' | 'ready' | 'error';

export type CartErrorKind =
  | 'network'
  | 'validation'
  | 'conflict'
  | 'unavailable'
  | 'stock'
  | 'csrf'
  | 'auth'
  | 'forbidden'
  | 'rate_limit'
  | 'server';

export interface CartActionError {
  kind: CartErrorKind;
  code: string;
  message: string;
  status?: number;
  requestId?: string;
}

export interface CartVersionConflictDetails {
  currentVersion: number;
  cart: CartDto;
}

/**
 * Type guard verifying server-supplied `CART_VERSION_CONFLICT` details payload.
 */
export function isCartVersionConflictDetails(
  details: unknown,
): details is CartVersionConflictDetails {
  if (typeof details !== 'object' || details === null) {
    return false;
  }

  const record = details as Record<string, unknown>;
  if (typeof record.currentVersion !== 'number' || !Number.isInteger(record.currentVersion)) {
    return false;
  }

  const cart = record.cart;
  if (typeof cart !== 'object' || cart === null) {
    return false;
  }

  const cartRecord = cart as Record<string, unknown>;
  return (
    typeof cartRecord.version === 'number' &&
    Array.isArray(cartRecord.items) &&
    (cartRecord.ownership === 'GUEST' || cartRecord.ownership === 'CUSTOMER')
  );
}
