import { z } from 'zod';
import { env } from '../config/env.js';
import { serializeMinorUnits } from './money.js';

export const PG_INT32_MAX = 2_147_483_647;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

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

export const cartItemIdParamsSchema = z
  .object({
    itemId: z.string().uuid('itemId must be a valid UUID'),
  })
  .strict();

export function createCartQuantitySchema(maxQuantity = env.MAX_CART_ITEM_QUANTITY) {
  const safeMax = Math.min(Math.max(1, maxQuantity), PG_INT32_MAX);
  return z
    .number({
      required_error: 'quantity is required',
      invalid_type_error: 'quantity must be an integer',
    })
    .int('quantity must be an integer')
    .min(1, 'quantity must be greater than 0')
    .max(safeMax, `quantity must not exceed ${safeMax}`);
}

export const expectedVersionSchema = z
  .number({
    required_error: 'expectedVersion is required',
    invalid_type_error: 'expectedVersion must be an integer',
  })
  .int('expectedVersion must be an integer')
  .min(1, 'expectedVersion must be at least 1')
  .max(PG_INT32_MAX, `expectedVersion must not exceed ${PG_INT32_MAX}`);

export function createAddCartItemBodySchema(maxQuantity = env.MAX_CART_ITEM_QUANTITY) {
  return z
    .object({
      variantId: z.string().uuid('variantId must be a valid UUID'),
      quantity: createCartQuantitySchema(maxQuantity),
    })
    .strict();
}

export function createUpdateCartItemBodySchema(maxQuantity = env.MAX_CART_ITEM_QUANTITY) {
  return z
    .object({
      quantity: createCartQuantitySchema(maxQuantity),
      expectedVersion: expectedVersionSchema,
    })
    .strict();
}

export const deleteCartItemQuerySchema = z
  .object({
    expectedVersion: z
      .string()
      .trim()
      .regex(/^\d+$/, 'expectedVersion must be a positive integer')
      .transform((val) => Number(val))
      .pipe(expectedVersionSchema)
      .optional(),
  })
  .strict();

export const idempotencyKeySchema = z
  .string({
    required_error: 'Idempotency-Key header is required',
    invalid_type_error: 'Idempotency-Key must be a string',
  })
  .trim()
  .min(1, 'Idempotency-Key must not be empty')
  .max(
    MAX_IDEMPOTENCY_KEY_LENGTH,
    `Idempotency-Key must not exceed ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
  )
  .regex(
    /^[A-Za-z0-9._:-]+$/,
    'Idempotency-Key may only contain alphanumeric characters, dots, underscores, colons, and hyphens',
  );

export const mergeCartBodySchema = z.object({}).strict();

/**
 * Parses an HTTP `If-Match` header carrying a cart version (e.g. `"3"` or `3` or `W/"3"`).
 * Returns `null` if missing or invalid.
 */
export function parseIfMatchVersion(headerValue: string | undefined): number | null {
  if (!headerValue) {
    return null;
  }
  const stripped = headerValue
    .trim()
    .replace(/^W\//i, '')
    .replace(/^"|"$/g, '')
    .trim();
  if (!/^\d+$/.test(stripped)) {
    return null;
  }
  const parsed = Number(stripped);
  const validated = expectedVersionSchema.safeParse(parsed);
  return validated.success ? validated.data : null;
}

/**
 * Calculates an item line total in integer minor units without floating-point arithmetic.
 */
export function calculateCartLineTotalMinor(unitPriceMinor: bigint, quantity: number): bigint {
  if (unitPriceMinor < 0n) {
    throw new RangeError('unitPriceMinor must be non-negative');
  }
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > PG_INT32_MAX) {
    throw new RangeError('quantity must be a positive 32-bit integer');
  }
  return unitPriceMinor * BigInt(quantity);
}

/**
 * Sums line totals in integer minor units without floating-point arithmetic.
 */
export function calculateCartSubtotalMinor(lineTotals: readonly bigint[]): bigint {
  let total = 0n;
  for (const lineTotal of lineTotals) {
    if (lineTotal < 0n) {
      throw new RangeError('lineTotal must be non-negative');
    }
    total += lineTotal;
  }
  return total;
}

export function buildEmptyCartDto(
  ownership: CartOwnership,
  currencyCode: string,
  currencyExponent: number,
): CartDto {
  return {
    id: null,
    ownership,
    version: 0,
    currencyCode,
    currencyExponent,
    itemCount: 0,
    distinctItemCount: 0,
    subtotalMinor: serializeMinorUnits(0n),
    hasUnavailableItems: false,
    hasPriceChanges: false,
    checkoutEligible: false,
    items: [],
    expiresAt: null,
    updatedAt: null,
  };
}
