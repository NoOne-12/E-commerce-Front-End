import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { prisma as defaultPrisma } from '../config/prisma.js';
import { AppError } from '../middleware/errorHandler.js';
import {
  type InventoryMutationResultDto,
  type InventoryMovementDto,
  type OrderInventoryItemInput,
  adjustInventoryBodySchema,
  assertInt32Bounds,
  buildAdminReferenceKey,
  buildOrderReferenceKey,
  normalizeOptionalReason,
  normalizeOrderedInventoryItems,
  restockInventoryBodySchema,
  toInventoryMovementDto,
  toInventoryMutationResultDto,
  variantIdSchema,
} from '../utils/inventoryValidation.js';
import {
  assertComposableTransactionClient,
  runWithReferenceKeyRecovery,
} from '../utils/transactionRetry.js';
import { type AdminAuditContext, recordAdminAuditLog } from './audit.service.js';

/**
 * Transaction Isolation & Canonical Lock Ordering:
 * - Isolation level: PostgreSQL READ COMMITTED with explicit `SELECT ... FOR UPDATE` row locks.
 *   Under READ COMMITTED, `FOR UPDATE` waits for concurrent writers and re-reads the latest
 *   committed row version before evaluating stock/reservation invariants.
 * - Lock order: `inventory.service.ts` locks ONLY `product_variants` rows in ascending `id`
 *   order (`ORDER BY id ASC FOR UPDATE`) and never acquires locks on `products` or `categories`
 *   afterwards, preserving the catalog DAG (`categories -> products -> product_variants`) and
 *   preventing cross-service deadlocks.
 */

const orderIdSchema = z.string().uuid('orderId must be a valid UUID');
const optionalActorIdSchema = z.string().uuid('performedById must be a valid UUID').nullable().optional();

export interface RestockVariantInput {
  variantId: string;
  quantity: number;
  operationId: string;
  reason?: string | null;
}

export interface AdjustVariantStockInput {
  variantId: string;
  delta: number;
  operationId: string;
  reason: string;
}

export interface OrderInventoryOperationInput {
  orderId: string;
  items: readonly OrderInventoryItemInput[];
  performedById?: string | null;
  reason?: string | null;
}

export interface OrderInventoryOperationResult {
  orderId: string;
  movements: InventoryMovementDto[];
}

interface LockedVariantRow {
  id: string;
  product_id: string;
  sku: string;
  stock_quantity: number;
  reserved_quantity: number;
  is_active: boolean;
  updated_at: Date;
}

async function lockVariantsInCanonicalOrder(
  tx: Prisma.TransactionClient,
  sortedVariantIds: readonly string[],
): Promise<Map<string, LockedVariantRow>> {
  if (sortedVariantIds.length === 0) {
    return new Map();
  }

  const uuidList = Prisma.join(sortedVariantIds.map((id) => Prisma.sql`${id}::uuid`));
  const rows = await tx.$queryRaw<LockedVariantRow[]>`
    SELECT id, product_id, sku, stock_quantity, reserved_quantity, is_active, updated_at
    FROM product_variants
    WHERE id IN (${uuidList})
    ORDER BY id ASC
    FOR UPDATE
  `;

  const byId = new Map<string, LockedVariantRow>();
  for (const row of rows) {
    byId.set(row.id, row);
  }

  for (const id of sortedVariantIds) {
    if (!byId.has(id)) {
      throw new AppError(404, 'VARIANT_NOT_FOUND', `Product variant ${id} not found`);
    }
  }

  return byId;
}

async function executeAdminStockMutation(
  params: {
    variantId: string;
    movementType: 'RESTOCK' | 'ADJUSTMENT';
    delta: number;
    operationId: string;
    reason: string | null;
    auditAction: 'INVENTORY_RESTOCKED' | 'INVENTORY_ADJUSTED';
  },
  auditContext: AdminAuditContext,
  db: PrismaClient,
): Promise<InventoryMutationResultDto> {
  const referenceKey = buildAdminReferenceKey(
    params.movementType,
    params.variantId,
    params.operationId,
  );

  return runWithReferenceKeyRecovery(
    db,
    async (tx) => {
      const lockedMap = await lockVariantsInCanonicalOrder(tx, [params.variantId]);
      const locked = lockedMap.get(params.variantId)!;

      const newStock = assertInt32Bounds(locked.stock_quantity + params.delta, 'stockQuantity');
      if (newStock < 0) {
        throw new AppError(
          409,
          'INSUFFICIENT_AVAILABLE_STOCK',
          'Stock adjustment cannot reduce stockQuantity below 0',
        );
      }
      if (newStock < locked.reserved_quantity) {
        throw new AppError(
          409,
          'INSUFFICIENT_AVAILABLE_STOCK',
          'Stock adjustment cannot reduce stockQuantity below reservedQuantity',
        );
      }

      const updatedVariant = await tx.productVariant.update({
        where: { id: params.variantId },
        data: { stockQuantity: newStock },
        select: {
          id: true,
          sku: true,
          stockQuantity: true,
          reservedQuantity: true,
          isActive: true,
          updatedAt: true,
        },
      });

      const createdMovement = await tx.inventoryMovement.create({
        data: {
          variantId: params.variantId,
          orderId: null,
          performedById: auditContext.actorId,
          movementType: params.movementType,
          quantityDelta: params.delta,
          balanceAfter: newStock,
          reason: params.reason,
          referenceKey,
        },
      });

      await recordAdminAuditLog(tx, auditContext, {
        action: params.auditAction,
        entityType: 'ProductVariant',
        entityId: params.variantId,
        beforeState: {
          stockQuantity: locked.stock_quantity,
          reservedQuantity: locked.reserved_quantity,
          isActive: locked.is_active,
        },
        afterState: {
          stockQuantity: updatedVariant.stockQuantity,
          reservedQuantity: updatedVariant.reservedQuantity,
          isActive: updatedVariant.isActive,
          movementId: createdMovement.id,
          movementType: params.movementType,
          quantityDelta: params.delta,
          balanceAfter: newStock,
          referenceKey,
          reason: params.reason,
        },
      });

      return toInventoryMutationResultDto(updatedVariant, createdMovement, false);
    },
    async (topDb) => {
      const existing = await topDb.inventoryMovement.findUnique({
        where: { referenceKey },
      });
      if (!existing) {
        return null;
      }

      const payloadMatches =
        existing.variantId === params.variantId &&
        existing.movementType === params.movementType &&
        existing.quantityDelta === params.delta &&
        existing.orderId === null &&
        (existing.reason ?? null) === params.reason;

      if (!payloadMatches) {
        throw new AppError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'Reference key already used with different operation parameters',
        );
      }

      const currentVariant = await topDb.productVariant.findUnique({
        where: { id: params.variantId },
        select: {
          id: true,
          sku: true,
          stockQuantity: true,
          reservedQuantity: true,
          isActive: true,
          updatedAt: true,
        },
      });
      if (!currentVariant) {
        return null;
      }

      return toInventoryMutationResultDto(currentVariant, existing, true);
    },
  );
}

// ============================================================================
// Administrative Inventory Operations (Transaction-Owning)
// ============================================================================

export async function restockVariant(
  input: RestockVariantInput,
  auditContext: AdminAuditContext,
  db: PrismaClient = defaultPrisma,
): Promise<InventoryMutationResultDto> {
  const variantId = variantIdSchema.parse(input.variantId);
  const body = restockInventoryBodySchema.parse({
    quantity: input.quantity,
    operationId: input.operationId,
    reason: input.reason,
  });

  return executeAdminStockMutation(
    {
      variantId,
      movementType: 'RESTOCK',
      delta: body.quantity,
      operationId: body.operationId,
      reason: body.reason ?? null,
      auditAction: 'INVENTORY_RESTOCKED',
    },
    auditContext,
    db,
  );
}

export async function adjustVariantStock(
  input: AdjustVariantStockInput,
  auditContext: AdminAuditContext,
  db: PrismaClient = defaultPrisma,
): Promise<InventoryMutationResultDto> {
  const variantId = variantIdSchema.parse(input.variantId);
  const body = adjustInventoryBodySchema.parse({
    delta: input.delta,
    operationId: input.operationId,
    reason: input.reason,
  });

  return executeAdminStockMutation(
    {
      variantId,
      movementType: 'ADJUSTMENT',
      delta: body.delta,
      operationId: body.operationId,
      reason: body.reason,
      auditAction: 'INVENTORY_ADJUSTED',
    },
    auditContext,
    db,
  );
}

// ============================================================================
// Order-Composable Inventory Operations (Caller Owns Transaction)
// ============================================================================

async function executeOrderInventoryOperation(
  tx: Prisma.TransactionClient,
  movementType: 'RESERVE' | 'RELEASE' | 'DEDUCT',
  input: OrderInventoryOperationInput,
): Promise<OrderInventoryOperationResult> {
  assertComposableTransactionClient(tx);

  const orderId = orderIdSchema.parse(input.orderId);
  const performedById = optionalActorIdSchema.parse(input.performedById) ?? null;
  const reason = normalizeOptionalReason(input.reason);
  const orderedItems = normalizeOrderedInventoryItems(input.items);

  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { id: true },
  });
  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  const orderItems = await tx.orderItem.findMany({
    where: { orderId },
    select: { variantId: true, productId: true, quantity: true },
  });

  const expectedByVariant = new Map<string, { productId: string; quantity: number }>();
  for (const oi of orderItems) {
    if (!oi.variantId) {
      continue;
    }
    const prev = expectedByVariant.get(oi.variantId);
    if (prev) {
      if (prev.productId !== oi.productId) {
        throw new AppError(
          409,
          'ORDER_VARIANT_MISMATCH',
          `Order item product mismatch for variant ${oi.variantId}`,
        );
      }
      prev.quantity += oi.quantity;
    } else {
      expectedByVariant.set(oi.variantId, { productId: oi.productId, quantity: oi.quantity });
    }
  }

  for (const item of orderedItems) {
    const expected = expectedByVariant.get(item.variantId);
    if (!expected) {
      throw new AppError(
        409,
        'ORDER_VARIANT_MISMATCH',
        `Variant ${item.variantId} does not belong to order ${orderId}`,
      );
    }
    if (expected.quantity !== item.quantity) {
      throw new AppError(
        409,
        'ORDER_ITEM_QUANTITY_MISMATCH',
        `Requested quantity ${item.quantity} for variant ${item.variantId} does not match order quantity ${expected.quantity}`,
      );
    }
  }

  const lockedMap = await lockVariantsInCanonicalOrder(
    tx,
    orderedItems.map((item) => item.variantId),
  );

  const movements: InventoryMovementDto[] = [];

  for (const item of orderedItems) {
    const locked = lockedMap.get(item.variantId)!;
    const expected = expectedByVariant.get(item.variantId)!;

    if (locked.product_id !== expected.productId) {
      throw new AppError(
        409,
        'ORDER_VARIANT_MISMATCH',
        `Variant ${item.variantId} product does not match order item product`,
      );
    }

    let newStock = locked.stock_quantity;
    let newReserved = locked.reserved_quantity;
    let quantityDelta = 0;

    if (movementType === 'RESERVE') {
      if (!locked.is_active) {
        throw new AppError(
          409,
          'VARIANT_INACTIVE',
          `Cannot reserve inactive variant ${item.variantId}`,
        );
      }
      const available = locked.stock_quantity - locked.reserved_quantity;
      if (available < item.quantity) {
        throw new AppError(
          409,
          'INSUFFICIENT_STOCK',
          `Insufficient available stock for variant ${item.variantId}`,
        );
      }
      newReserved = assertInt32Bounds(
        locked.reserved_quantity + item.quantity,
        'reservedQuantity',
      );
      quantityDelta = item.quantity;
    } else if (movementType === 'RELEASE') {
      if (locked.reserved_quantity < item.quantity) {
        throw new AppError(
          409,
          'INSUFFICIENT_RESERVED_STOCK',
          `Cannot release ${item.quantity} units for variant ${item.variantId}; only ${locked.reserved_quantity} reserved`,
        );
      }
      newReserved = locked.reserved_quantity - item.quantity;
      quantityDelta = -item.quantity;
    } else {
      // DEDUCT: reduces both physical stock and reserved stock
      if (locked.reserved_quantity < item.quantity || locked.stock_quantity < item.quantity) {
        throw new AppError(
          409,
          'INSUFFICIENT_RESERVED_STOCK',
          `Cannot deduct ${item.quantity} units for variant ${item.variantId}`,
        );
      }
      newStock = locked.stock_quantity - item.quantity;
      newReserved = locked.reserved_quantity - item.quantity;
      quantityDelta = -item.quantity;
    }

    await tx.productVariant.update({
      where: { id: item.variantId },
      data: {
        stockQuantity: newStock,
        reservedQuantity: newReserved,
      },
    });

    const createdMovement = await tx.inventoryMovement.create({
      data: {
        variantId: item.variantId,
        orderId,
        performedById,
        movementType,
        quantityDelta,
        balanceAfter: newStock,
        reason,
        referenceKey: buildOrderReferenceKey(movementType, orderId, item.variantId),
      },
    });

    movements.push(toInventoryMovementDto(createdMovement));
  }

  return { orderId, movements };
}

export async function reserveInventoryForOrder(
  tx: Prisma.TransactionClient,
  input: OrderInventoryOperationInput,
): Promise<OrderInventoryOperationResult> {
  return executeOrderInventoryOperation(tx, 'RESERVE', input);
}

export async function releaseInventoryForOrder(
  tx: Prisma.TransactionClient,
  input: OrderInventoryOperationInput,
): Promise<OrderInventoryOperationResult> {
  return executeOrderInventoryOperation(tx, 'RELEASE', input);
}

export async function deductInventoryForOrder(
  tx: Prisma.TransactionClient,
  input: OrderInventoryOperationInput,
): Promise<OrderInventoryOperationResult> {
  return executeOrderInventoryOperation(tx, 'DEDUCT', input);
}
