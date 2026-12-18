import type { InventoryMovement, InventoryMovementType, ProductVariant } from '@prisma/client';
import { z } from 'zod';
import { AppError } from '../middleware/errorHandler.js';

export const PG_INT32_MIN = -2_147_483_648;
export const PG_INT32_MAX = 2_147_483_647;

export const MAX_OPERATION_ID_LENGTH = 100;
export const MAX_REFERENCE_KEY_LENGTH = 160;
export const MAX_INVENTORY_REASON_LENGTH = 500;
export const MAX_ORDER_INVENTORY_ITEMS = 200;

export const SUPPORTED_INVENTORY_MOVEMENT_TYPES = [
  'RESTOCK',
  'ADJUSTMENT',
  'RESERVE',
  'RELEASE',
  'DEDUCT',
] as const;

export type SupportedInventoryMovementType = (typeof SUPPORTED_INVENTORY_MOVEMENT_TYPES)[number];

export const inventoryMovementTypeSchema = z.enum(SUPPORTED_INVENTORY_MOVEMENT_TYPES, {
  errorMap: () => ({
    message: 'movementType must be one of RESTOCK, ADJUSTMENT, RESERVE, RELEASE, or DEDUCT',
  }),
});

export const variantIdSchema = z.string().uuid('variantId must be a valid UUID');

export const positiveInt32Schema = z
  .number({
    required_error: 'quantity is required',
    invalid_type_error: 'quantity must be an integer',
  })
  .int('quantity must be an integer')
  .min(1, 'quantity must be greater than 0')
  .max(PG_INT32_MAX, `quantity must not exceed ${PG_INT32_MAX}`);

export const signedAdjustmentDeltaSchema = z
  .number({
    required_error: 'delta is required',
    invalid_type_error: 'delta must be an integer',
  })
  .int('delta must be an integer')
  .min(PG_INT32_MIN, `delta must be at least ${PG_INT32_MIN}`)
  .max(PG_INT32_MAX, `delta must not exceed ${PG_INT32_MAX}`)
  .refine((val) => val !== 0, 'delta must not be 0');

export const operationIdSchema = z
  .string({
    required_error: 'operationId is required',
    invalid_type_error: 'operationId must be a string',
  })
  .trim()
  .min(1, 'operationId must not be empty')
  .max(MAX_OPERATION_ID_LENGTH, `operationId must not exceed ${MAX_OPERATION_ID_LENGTH} characters`)
  .regex(
    /^[A-Za-z0-9._:-]+$/,
    'operationId may only contain alphanumeric characters, dots, underscores, colons, and hyphens',
  );

export const referenceKeySchema = z
  .string({
    required_error: 'referenceKey is required',
    invalid_type_error: 'referenceKey must be a string',
  })
  .trim()
  .min(1, 'referenceKey must not be empty')
  .max(MAX_REFERENCE_KEY_LENGTH, `referenceKey must not exceed ${MAX_REFERENCE_KEY_LENGTH} characters`);

export function normalizeOptionalReason(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  return trimmed.length === 0 ? null : trimmed;
}

export const optionalInventoryReasonSchema = z
  .string()
  .max(MAX_INVENTORY_REASON_LENGTH * 2)
  .transform((val) => normalizeOptionalReason(val))
  .refine(
    (val) => val === null || val.length <= MAX_INVENTORY_REASON_LENGTH,
    `reason must not exceed ${MAX_INVENTORY_REASON_LENGTH} characters`,
  )
  .nullable()
  .optional();

export const requiredInventoryReasonSchema = z
  .string({
    required_error: 'reason is required',
    invalid_type_error: 'reason must be a string',
  })
  .transform((val) => val.trim().replace(/\s+/g, ' '))
  .refine((val) => val.length >= 1, 'reason must not be empty')
  .refine(
    (val) => val.length <= MAX_INVENTORY_REASON_LENGTH,
    `reason must not exceed ${MAX_INVENTORY_REASON_LENGTH} characters`,
  );

export const restockInventoryBodySchema = z
  .object({
    quantity: positiveInt32Schema,
    operationId: operationIdSchema,
    reason: optionalInventoryReasonSchema,
  })
  .strict();

export const adjustInventoryBodySchema = z
  .object({
    delta: signedAdjustmentDeltaSchema,
    operationId: operationIdSchema,
    reason: requiredInventoryReasonSchema,
  })
  .strict();

export const orderInventoryItemSchema = z
  .object({
    variantId: variantIdSchema,
    quantity: positiveInt32Schema,
  })
  .strict();

export const orderInventoryItemsSchema = z
  .array(orderInventoryItemSchema)
  .min(1, 'At least one inventory item is required')
  .max(MAX_ORDER_INVENTORY_ITEMS, `Cannot process more than ${MAX_ORDER_INVENTORY_ITEMS} items`)
  .superRefine((items, ctx) => {
    const seen = new Set<string>();
    items.forEach((item, index) => {
      if (seen.has(item.variantId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, 'variantId'],
          message: `Duplicate variantId ${item.variantId} in inventory items`,
        });
      }
      seen.add(item.variantId);
    });
  });

export type RestockInventoryBody = z.infer<typeof restockInventoryBodySchema>;
export type AdjustInventoryBody = z.infer<typeof adjustInventoryBodySchema>;
export type OrderInventoryItemInput = z.infer<typeof orderInventoryItemSchema>;

/**
 * Validates multi-variant items and returns a new array sorted deterministically
 * by variantId ascending to match PostgreSQL `ORDER BY id ASC FOR UPDATE` locking.
 */
export function normalizeOrderedInventoryItems(
  items: readonly OrderInventoryItemInput[],
): OrderInventoryItemInput[] {
  const parsed = orderInventoryItemsSchema.parse(items);
  return [...parsed].sort((a, b) =>
    a.variantId < b.variantId ? -1 : a.variantId > b.variantId ? 1 : 0,
  );
}

export function buildAdminReferenceKey(
  movementType: 'RESTOCK' | 'ADJUSTMENT',
  variantId: string,
  operationId: string,
): string {
  const validVariantId = variantIdSchema.parse(variantId);
  const validOperationId = operationIdSchema.parse(operationId);
  return referenceKeySchema.parse(`${movementType}:VARIANT:${validVariantId}:${validOperationId}`);
}

export function buildOrderReferenceKey(
  movementType: 'RESERVE' | 'RELEASE' | 'DEDUCT',
  orderId: string,
  variantId: string,
): string {
  const validOrderId = z.string().uuid('orderId must be a valid UUID').parse(orderId);
  const validVariantId = variantIdSchema.parse(variantId);
  return referenceKeySchema.parse(`${movementType}:ORDER:${validOrderId}:${validVariantId}`);
}

/**
 * Guards against signed 32-bit PostgreSQL INTEGER overflow before SQL execution.
 */
export function assertInt32Bounds(value: number, fieldName: string): number {
  if (!Number.isSafeInteger(value) || value < PG_INT32_MIN || value > PG_INT32_MAX) {
    throw new AppError(
      400,
      'INVENTORY_LIMIT_EXCEEDED',
      `${fieldName} exceeds PostgreSQL 32-bit integer bounds`,
    );
  }
  return value;
}

// ============================================================================
// Inventory DTOs & Serialization
// ============================================================================

export interface VariantInventorySnapshotDto {
  id: string;
  sku: string;
  stockQuantity: number;
  reservedQuantity: number;
  availableQuantity: number;
  isActive: boolean;
  updatedAt: string;
}

export interface InventoryMovementDto {
  id: string;
  variantId: string;
  orderId: string | null;
  performedById: string | null;
  movementType: SupportedInventoryMovementType;
  quantityDelta: number;
  balanceAfter: number;
  reason: string | null;
  referenceKey: string;
  createdAt: string;
}

/**
 * Admin inventory mutation response DTO.
 * `movement` is the historical persisted ledger record (including its historical `balanceAfter`).
 * `variant` is the current ProductVariant inventory snapshot at response time.
 */
export interface InventoryMutationResultDto {
  idempotentReplay: boolean;
  variant: VariantInventorySnapshotDto;
  movement: InventoryMovementDto;
}

export function assertSupportedMovementType(
  movementType: InventoryMovementType,
): SupportedInventoryMovementType {
  if (movementType === 'RETURN') {
    throw new AppError(
      400,
      'UNSUPPORTED_MOVEMENT_TYPE',
      'RETURN inventory movement is outside Release 1 scope',
    );
  }
  return movementType;
}

export function toVariantInventorySnapshotDto(
  variant: Pick<
    ProductVariant,
    'id' | 'sku' | 'stockQuantity' | 'reservedQuantity' | 'isActive' | 'updatedAt'
  >,
): VariantInventorySnapshotDto {
  const stockQuantity = assertInt32Bounds(variant.stockQuantity, 'stockQuantity');
  const reservedQuantity = assertInt32Bounds(variant.reservedQuantity, 'reservedQuantity');

  if (stockQuantity < 0) {
    throw new AppError(
      500,
      'INVENTORY_INVARIANT_VIOLATION',
      'stockQuantity cannot be negative',
    );
  }
  if (reservedQuantity < 0) {
    throw new AppError(
      500,
      'INVENTORY_INVARIANT_VIOLATION',
      'reservedQuantity cannot be negative',
    );
  }
  if (reservedQuantity > stockQuantity) {
    throw new AppError(
      500,
      'INVENTORY_INVARIANT_VIOLATION',
      'reservedQuantity cannot exceed stockQuantity',
    );
  }

  return {
    id: variant.id,
    sku: variant.sku,
    stockQuantity,
    reservedQuantity,
    availableQuantity: stockQuantity - reservedQuantity,
    isActive: variant.isActive,
    updatedAt: variant.updatedAt.toISOString(),
  };
}

export function toInventoryMovementDto(
  movement: Pick<
    InventoryMovement,
    | 'id'
    | 'variantId'
    | 'orderId'
    | 'performedById'
    | 'movementType'
    | 'quantityDelta'
    | 'balanceAfter'
    | 'reason'
    | 'referenceKey'
    | 'createdAt'
  >,
): InventoryMovementDto {
  const movementType = assertSupportedMovementType(movement.movementType);
  return {
    id: movement.id,
    variantId: movement.variantId,
    orderId: movement.orderId,
    performedById: movement.performedById,
    movementType,
    quantityDelta: assertInt32Bounds(movement.quantityDelta, 'quantityDelta'),
    balanceAfter: assertInt32Bounds(movement.balanceAfter, 'balanceAfter'),
    reason: movement.reason,
    referenceKey: referenceKeySchema.parse(movement.referenceKey),
    createdAt: movement.createdAt.toISOString(),
  };
}

export function toInventoryMutationResultDto(
  variant: Pick<
    ProductVariant,
    'id' | 'sku' | 'stockQuantity' | 'reservedQuantity' | 'isActive' | 'updatedAt'
  >,
  movement: Pick<
    InventoryMovement,
    | 'id'
    | 'variantId'
    | 'orderId'
    | 'performedById'
    | 'movementType'
    | 'quantityDelta'
    | 'balanceAfter'
    | 'reason'
    | 'referenceKey'
    | 'createdAt'
  >,
  idempotentReplay: boolean,
): InventoryMutationResultDto {
  return {
    idempotentReplay,
    variant: toVariantInventorySnapshotDto(variant),
    movement: toInventoryMovementDto(movement),
  };
}
