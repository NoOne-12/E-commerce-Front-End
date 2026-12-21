import {
  type OrderStatus,
  type PaymentMethod,
  type PaymentStatus,
  Prisma,
  type PrismaClient,
} from '@prisma/client';
import { prisma as defaultPrisma } from '../config/prisma.js';
import { AppError } from '../middleware/errorHandler.js';
import { idempotencyKeySchema } from '../utils/cartValidation.js';
import type { OrderInventoryItemInput } from '../utils/inventoryValidation.js';
import {
  type AdminOrderDetailDto,
  type OrderDetailDto,
  codCollectBodySchema,
  orderIdSchema,
  orderLifecycleBodySchema,
} from '../utils/orderValidation.js';
import { assertComposableTransactionClient } from '../utils/transactionRetry.js';
import { type AdminAuditContext, recordAdminAuditLog } from './audit.service.js';
import { computeRequestHash, executeWithIdempotency } from './idempotency.service.js';
import { deductInventoryForOrder, releaseInventoryForOrder } from './inventory.service.js';
import { getAdminOrderDetail, getCustomerOrderDetail } from './orderQuery.service.js';

export const ORDER_CANCEL_CUSTOMER_SCOPE = 'ORDER_CANCEL_CUSTOMER';
export const ADMIN_ORDER_PROCESS_SCOPE = 'ADMIN_ORDER_PROCESS';
export const ADMIN_ORDER_SHIP_SCOPE = 'ADMIN_ORDER_SHIP';
export const ADMIN_ORDER_DELIVER_SCOPE = 'ADMIN_ORDER_DELIVER';
export const ADMIN_ORDER_CANCEL_SCOPE = 'ADMIN_ORDER_CANCEL';
export const ADMIN_ORDER_COD_COLLECT_SCOPE = 'ADMIN_ORDER_COD_COLLECT';

export const CUSTOMER_CANCELLABLE_STATUSES: readonly OrderStatus[] = [
  'PENDING_PAYMENT',
  'CONFIRMED',
];

export const ADMIN_CANCELLABLE_STATUSES: readonly OrderStatus[] = [
  'PENDING_PAYMENT',
  'CONFIRMED',
  'PROCESSING',
];

export interface CancelCustomerOrderInput {
  userId: string;
  orderId: string;
  idempotencyKey: string;
  reason?: string | null;
}

export interface CancelCustomerOrderResult {
  replayed: boolean;
  statusCode: number;
  order: OrderDetailDto;
}

export interface OrderLifecycleDeps {
  onAfterOrderLock?: (tx: Prisma.TransactionClient, orderId: string) => Promise<void>;
  onBeforeCompletion?: (tx: Prisma.TransactionClient, orderId: string) => Promise<void>;
}

interface SqlLockedOrderRow {
  id: string;
  user_id: string;
  order_status: OrderStatus;
  payment_status: PaymentStatus;
  payment_method: PaymentMethod;
  sold_count_applied: boolean;
  cod_collected_at: Date | null;
  cod_collected_by_id: string | null;
  cod_collection_reference: string | null;
}

interface SqlLockedOrderItemRow {
  id: string;
  product_id: string;
  variant_id: string | null;
  quantity: number;
}

/**
 * Shared order lifecycle locking contract:
 * 1. Lock `orders` row `FOR UPDATE` (scoped by `userId` when provided).
 * 2. Validate current `order_status` against `allowedFromStatuses`.
 * 3. Lock `order_items` in deterministic ascending `id` order `FOR UPDATE`.
 */
export async function lockOrderAndValidateTransition(
  tx: Prisma.TransactionClient,
  params: {
    orderId: string;
    userId?: string;
    allowedFromStatuses: readonly OrderStatus[];
  },
): Promise<{
  order: SqlLockedOrderRow;
  orderItems: SqlLockedOrderItemRow[];
}> {
  assertComposableTransactionClient(tx);

  const orderRows = params.userId
    ? await tx.$queryRaw<SqlLockedOrderRow[]>`
        SELECT
          id::text AS id,
          user_id::text AS user_id,
          order_status,
          payment_status,
          payment_method,
          sold_count_applied,
          cod_collected_at,
          cod_collected_by_id::text AS cod_collected_by_id,
          cod_collection_reference
        FROM orders
        WHERE id = ${params.orderId}::uuid
          AND user_id = ${params.userId}::uuid
        LIMIT 1
        FOR UPDATE
      `
    : await tx.$queryRaw<SqlLockedOrderRow[]>`
        SELECT
          id::text AS id,
          user_id::text AS user_id,
          order_status,
          payment_status,
          payment_method,
          sold_count_applied,
          cod_collected_at,
          cod_collected_by_id::text AS cod_collected_by_id,
          cod_collection_reference
        FROM orders
        WHERE id = ${params.orderId}::uuid
        LIMIT 1
        FOR UPDATE
      `;

  const order = orderRows[0];
  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  if (!params.allowedFromStatuses.includes(order.order_status)) {
    throw new AppError(
      409,
      'INVALID_ORDER_TRANSITION',
      `Order cannot transition from ${order.order_status}`,
    );
  }

  const orderItems = await tx.$queryRaw<SqlLockedOrderItemRow[]>`
    SELECT id::text AS id, product_id::text AS product_id, variant_id::text AS variant_id, quantity
    FROM order_items
    WHERE order_id = ${order.id}::uuid
    ORDER BY id ASC
    FOR UPDATE
  `;

  return { order, orderItems };
}

function buildReleaseInventoryItems(
  orderItems: readonly SqlLockedOrderItemRow[],
): OrderInventoryItemInput[] {
  if (orderItems.length === 0) {
    throw new AppError(409, 'ORDER_ITEMS_MISSING', 'Cannot cancel order without order items');
  }

  if (orderItems.some((item) => item.variant_id === null)) {
    throw new AppError(
      409,
      'UNSUPPORTED_LEGACY_ORDER_ITEM',
      'Cannot cancel order containing item without variantId; manual inventory reconciliation required',
    );
  }

  const qtyByVariant = new Map<string, number>();
  for (const item of orderItems) {
    const variantId = item.variant_id!;
    qtyByVariant.set(variantId, (qtyByVariant.get(variantId) ?? 0) + item.quantity);
  }

  return [...qtyByVariant.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([variantId, quantity]) => ({ variantId, quantity }));
}

/**
 * Cancels a customer-owned order from `PENDING_PAYMENT` or `CONFIRMED`,
 * releasing reserved inventory atomically with Model B idempotency.
 */
export async function cancelCustomerOrder(
  input: CancelCustomerOrderInput,
  db: PrismaClient = defaultPrisma,
  deps: OrderLifecycleDeps = {},
): Promise<CancelCustomerOrderResult> {
  const userId = orderIdSchema.parse(input.userId);
  const orderId = orderIdSchema.parse(input.orderId);
  const parsedKey = idempotencyKeySchema.parse(input.idempotencyKey);
  const parsedBody = orderLifecycleBodySchema.parse({
    reason: input.reason,
  });

  const requestHash = computeRequestHash({
    orderId,
    reason: parsedBody.reason,
  });

  const execution = await executeWithIdempotency<{ order: OrderDetailDto }>(
    {
      userId,
      scope: ORDER_CANCEL_CUSTOMER_SCOPE,
      idempotencyKey: parsedKey,
      requestHash,
      executeInTx: async (tx) => {
        const { order, orderItems } = await lockOrderAndValidateTransition(tx, {
          orderId,
          userId,
          allowedFromStatuses: CUSTOMER_CANCELLABLE_STATUSES,
        });

        if (deps.onAfterOrderLock) {
          await deps.onAfterOrderLock(tx, order.id);
        }

        const releaseItems = buildReleaseInventoryItems(orderItems);

        await releaseInventoryForOrder(tx, {
          orderId: order.id,
          items: releaseItems,
          performedById: userId,
          reason: parsedBody.reason ?? 'Customer order cancellation',
        });

        await tx.$executeRaw`
          UPDATE orders
          SET order_status = 'CANCELLED'::"OrderStatus",
              cancelled_at = clock_timestamp(),
              updated_at = clock_timestamp()
          WHERE id = ${order.id}::uuid
        `;

        await tx.orderStatusHistory.create({
          data: {
            orderId: order.id,
            fromStatus: order.order_status,
            toStatus: 'CANCELLED',
            changedById: userId,
            reason: parsedBody.reason,
          },
        });

        if (deps.onBeforeCompletion) {
          await deps.onBeforeCompletion(tx, order.id);
        }

        const updatedOrder = await getCustomerOrderDetail(userId, order.id, tx);

        return {
          statusCode: 200,
          body: { order: updatedOrder },
        };
      },
    },
    db,
  );

  return {
    replayed: execution.replayed,
    statusCode: execution.statusCode,
    order: execution.body.order,
  };
}

// ============================================================================
// Administrative Order Lifecycle & COD Collection
// ============================================================================

export interface AdminOrderTransitionInput {
  orderId: string;
  idempotencyKey: string;
  reason?: string | null;
  auditContext: AdminAuditContext;
}

export interface AdminCodCollectInput {
  orderId: string;
  idempotencyKey: string;
  codCollectionReference?: string | null;
  reason?: string | null;
  auditContext: AdminAuditContext;
}

export interface AdminOrderTransitionResult {
  replayed: boolean;
  statusCode: number;
  order: AdminOrderDetailDto;
}

function buildOrderAuditSnapshot(order: SqlLockedOrderRow) {
  return {
    orderStatus: order.order_status,
    paymentStatus: order.payment_status,
    paymentMethod: order.payment_method,
    soldCountApplied: order.sold_count_applied,
    codCollectedAt: order.cod_collected_at,
    codCollectedById: order.cod_collected_by_id,
    codCollectionReference: order.cod_collection_reference,
  };
}

export async function adminProcessOrder(
  input: AdminOrderTransitionInput,
  db: PrismaClient = defaultPrisma,
  deps: OrderLifecycleDeps = {},
): Promise<AdminOrderTransitionResult> {
  const actorId = orderIdSchema.parse(input.auditContext.actorId);
  const orderId = orderIdSchema.parse(input.orderId);
  const parsedKey = idempotencyKeySchema.parse(input.idempotencyKey);
  const parsedBody = orderLifecycleBodySchema.parse({ reason: input.reason });

  const requestHash = computeRequestHash({ orderId, reason: parsedBody.reason });

  const execution = await executeWithIdempotency<{ order: AdminOrderDetailDto }>(
    {
      userId: actorId,
      scope: ADMIN_ORDER_PROCESS_SCOPE,
      idempotencyKey: parsedKey,
      requestHash,
      executeInTx: async (tx) => {
        const { order } = await lockOrderAndValidateTransition(tx, {
          orderId,
          allowedFromStatuses: ['CONFIRMED'],
        });

        if (deps.onAfterOrderLock) {
          await deps.onAfterOrderLock(tx, order.id);
        }

        const beforeState = buildOrderAuditSnapshot(order);

        await tx.$executeRaw`
          UPDATE orders
          SET order_status = 'PROCESSING'::"OrderStatus",
              updated_at = clock_timestamp()
          WHERE id = ${order.id}::uuid
        `;

        await tx.orderStatusHistory.create({
          data: {
            orderId: order.id,
            fromStatus: order.order_status,
            toStatus: 'PROCESSING',
            changedById: actorId,
            reason: parsedBody.reason,
          },
        });

        await recordAdminAuditLog(tx, input.auditContext, {
          action: 'ORDER_PROCESSING_STARTED',
          entityType: 'Order',
          entityId: order.id,
          beforeState,
          afterState: {
            ...beforeState,
            orderStatus: 'PROCESSING',
            reason: parsedBody.reason,
          },
        });

        if (deps.onBeforeCompletion) {
          await deps.onBeforeCompletion(tx, order.id);
        }

        const updatedOrder = await getAdminOrderDetail(order.id, tx);
        return {
          statusCode: 200,
          body: { order: updatedOrder },
        };
      },
    },
    db,
  );

  return {
    replayed: execution.replayed,
    statusCode: execution.statusCode,
    order: execution.body.order,
  };
}

export async function adminShipOrder(
  input: AdminOrderTransitionInput,
  db: PrismaClient = defaultPrisma,
  deps: OrderLifecycleDeps = {},
): Promise<AdminOrderTransitionResult> {
  const actorId = orderIdSchema.parse(input.auditContext.actorId);
  const orderId = orderIdSchema.parse(input.orderId);
  const parsedKey = idempotencyKeySchema.parse(input.idempotencyKey);
  const parsedBody = orderLifecycleBodySchema.parse({ reason: input.reason });

  const requestHash = computeRequestHash({ orderId, reason: parsedBody.reason });

  const execution = await executeWithIdempotency<{ order: AdminOrderDetailDto }>(
    {
      userId: actorId,
      scope: ADMIN_ORDER_SHIP_SCOPE,
      idempotencyKey: parsedKey,
      requestHash,
      executeInTx: async (tx) => {
        const { order, orderItems } = await lockOrderAndValidateTransition(tx, {
          orderId,
          allowedFromStatuses: ['PROCESSING'],
        });

        if (deps.onAfterOrderLock) {
          await deps.onAfterOrderLock(tx, order.id);
        }

        const deductItems = buildReleaseInventoryItems(orderItems);
        const beforeState = buildOrderAuditSnapshot(order);

        // Lock distinct products in ascending ID order BEFORE calling deductInventoryForOrder
        // (which locks product_variants) to preserve catalog lock order `products -> product_variants`.
        const qtyByProduct = new Map<string, number>();
        for (const item of orderItems) {
          qtyByProduct.set(item.product_id, (qtyByProduct.get(item.product_id) ?? 0) + item.quantity);
        }
        const sortedProductIds = [...qtyByProduct.keys()].sort();
        if (sortedProductIds.length > 0) {
          await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id::text AS id
            FROM products
            WHERE id IN (${Prisma.join(sortedProductIds.map((id) => Prisma.sql`${id}::uuid`))})
            ORDER BY id ASC
            FOR UPDATE
          `;
        }

        await deductInventoryForOrder(tx, {
          orderId: order.id,
          items: deductItems,
          performedById: actorId,
          reason: parsedBody.reason ?? 'Order shipped',
        });

        if (!order.sold_count_applied) {
          for (const productId of sortedProductIds) {
            const qty = qtyByProduct.get(productId)!;
            await tx.$executeRaw`
              UPDATE products
              SET sold_count = sold_count + ${qty},
                  updated_at = clock_timestamp()
              WHERE id = ${productId}::uuid
            `;
          }
        }

        await tx.$executeRaw`
          UPDATE orders
          SET order_status = 'SHIPPED'::"OrderStatus",
              sold_count_applied = true,
              updated_at = clock_timestamp()
          WHERE id = ${order.id}::uuid
        `;

        await tx.orderStatusHistory.create({
          data: {
            orderId: order.id,
            fromStatus: order.order_status,
            toStatus: 'SHIPPED',
            changedById: actorId,
            reason: parsedBody.reason,
          },
        });

        await recordAdminAuditLog(tx, input.auditContext, {
          action: 'ORDER_SHIPPED',
          entityType: 'Order',
          entityId: order.id,
          beforeState,
          afterState: {
            ...beforeState,
            orderStatus: 'SHIPPED',
            soldCountApplied: true,
            reason: parsedBody.reason,
          },
        });

        if (deps.onBeforeCompletion) {
          await deps.onBeforeCompletion(tx, order.id);
        }

        const updatedOrder = await getAdminOrderDetail(order.id, tx);
        return {
          statusCode: 200,
          body: { order: updatedOrder },
        };
      },
    },
    db,
  );

  return {
    replayed: execution.replayed,
    statusCode: execution.statusCode,
    order: execution.body.order,
  };
}

export async function adminDeliverOrder(
  input: AdminOrderTransitionInput,
  db: PrismaClient = defaultPrisma,
  deps: OrderLifecycleDeps = {},
): Promise<AdminOrderTransitionResult> {
  const actorId = orderIdSchema.parse(input.auditContext.actorId);
  const orderId = orderIdSchema.parse(input.orderId);
  const parsedKey = idempotencyKeySchema.parse(input.idempotencyKey);
  const parsedBody = orderLifecycleBodySchema.parse({ reason: input.reason });

  const requestHash = computeRequestHash({ orderId, reason: parsedBody.reason });

  const execution = await executeWithIdempotency<{ order: AdminOrderDetailDto }>(
    {
      userId: actorId,
      scope: ADMIN_ORDER_DELIVER_SCOPE,
      idempotencyKey: parsedKey,
      requestHash,
      executeInTx: async (tx) => {
        const { order } = await lockOrderAndValidateTransition(tx, {
          orderId,
          allowedFromStatuses: ['SHIPPED'],
        });

        if (deps.onAfterOrderLock) {
          await deps.onAfterOrderLock(tx, order.id);
        }

        const beforeState = buildOrderAuditSnapshot(order);

        await tx.$executeRaw`
          UPDATE orders
          SET order_status = 'DELIVERED'::"OrderStatus",
              updated_at = clock_timestamp()
          WHERE id = ${order.id}::uuid
        `;

        await tx.orderStatusHistory.create({
          data: {
            orderId: order.id,
            fromStatus: order.order_status,
            toStatus: 'DELIVERED',
            changedById: actorId,
            reason: parsedBody.reason,
          },
        });

        await recordAdminAuditLog(tx, input.auditContext, {
          action: 'ORDER_DELIVERED',
          entityType: 'Order',
          entityId: order.id,
          beforeState,
          afterState: {
            ...beforeState,
            orderStatus: 'DELIVERED',
            reason: parsedBody.reason,
          },
        });

        if (deps.onBeforeCompletion) {
          await deps.onBeforeCompletion(tx, order.id);
        }

        const updatedOrder = await getAdminOrderDetail(order.id, tx);
        return {
          statusCode: 200,
          body: { order: updatedOrder },
        };
      },
    },
    db,
  );

  return {
    replayed: execution.replayed,
    statusCode: execution.statusCode,
    order: execution.body.order,
  };
}

export async function adminCancelOrder(
  input: AdminOrderTransitionInput,
  db: PrismaClient = defaultPrisma,
  deps: OrderLifecycleDeps = {},
): Promise<AdminOrderTransitionResult> {
  const actorId = orderIdSchema.parse(input.auditContext.actorId);
  const orderId = orderIdSchema.parse(input.orderId);
  const parsedKey = idempotencyKeySchema.parse(input.idempotencyKey);
  const parsedBody = orderLifecycleBodySchema.parse({ reason: input.reason });

  const requestHash = computeRequestHash({ orderId, reason: parsedBody.reason });

  const execution = await executeWithIdempotency<{ order: AdminOrderDetailDto }>(
    {
      userId: actorId,
      scope: ADMIN_ORDER_CANCEL_SCOPE,
      idempotencyKey: parsedKey,
      requestHash,
      executeInTx: async (tx) => {
        const { order, orderItems } = await lockOrderAndValidateTransition(tx, {
          orderId,
          allowedFromStatuses: ADMIN_CANCELLABLE_STATUSES,
        });

        if (deps.onAfterOrderLock) {
          await deps.onAfterOrderLock(tx, order.id);
        }

        const releaseItems = buildReleaseInventoryItems(orderItems);
        const beforeState = buildOrderAuditSnapshot(order);

        await releaseInventoryForOrder(tx, {
          orderId: order.id,
          items: releaseItems,
          performedById: actorId,
          reason: parsedBody.reason ?? 'Admin order cancellation',
        });

        await tx.$executeRaw`
          UPDATE orders
          SET order_status = 'CANCELLED'::"OrderStatus",
              cancelled_at = clock_timestamp(),
              updated_at = clock_timestamp()
          WHERE id = ${order.id}::uuid
        `;

        await tx.orderStatusHistory.create({
          data: {
            orderId: order.id,
            fromStatus: order.order_status,
            toStatus: 'CANCELLED',
            changedById: actorId,
            reason: parsedBody.reason,
          },
        });

        await recordAdminAuditLog(tx, input.auditContext, {
          action: 'ORDER_CANCELLED_BY_ADMIN',
          entityType: 'Order',
          entityId: order.id,
          beforeState,
          afterState: {
            ...beforeState,
            orderStatus: 'CANCELLED',
            reason: parsedBody.reason,
          },
        });

        if (deps.onBeforeCompletion) {
          await deps.onBeforeCompletion(tx, order.id);
        }

        const updatedOrder = await getAdminOrderDetail(order.id, tx);
        return {
          statusCode: 200,
          body: { order: updatedOrder },
        };
      },
    },
    db,
  );

  return {
    replayed: execution.replayed,
    statusCode: execution.statusCode,
    order: execution.body.order,
  };
}

export async function adminConfirmCodCollection(
  input: AdminCodCollectInput,
  db: PrismaClient = defaultPrisma,
  deps: OrderLifecycleDeps = {},
): Promise<AdminOrderTransitionResult> {
  const actorId = orderIdSchema.parse(input.auditContext.actorId);
  const orderId = orderIdSchema.parse(input.orderId);
  const parsedKey = idempotencyKeySchema.parse(input.idempotencyKey);
  const parsedBody = codCollectBodySchema.parse({
    codCollectionReference: input.codCollectionReference,
    reason: input.reason,
  });

  const requestHash = computeRequestHash({
    orderId,
    codCollectionReference: parsedBody.codCollectionReference,
    reason: parsedBody.reason,
  });

  const execution = await executeWithIdempotency<{ order: AdminOrderDetailDto }>(
    {
      userId: actorId,
      scope: ADMIN_ORDER_COD_COLLECT_SCOPE,
      idempotencyKey: parsedKey,
      requestHash,
      executeInTx: async (tx) => {
        const { order } = await lockOrderAndValidateTransition(tx, {
          orderId,
          allowedFromStatuses: ['DELIVERED'],
        });

        if (deps.onAfterOrderLock) {
          await deps.onAfterOrderLock(tx, order.id);
        }

        if (order.payment_method !== 'COD') {
          throw new AppError(
            409,
            'INVALID_PAYMENT_METHOD',
            'COD collection can only be confirmed for COD orders',
          );
        }

        if (order.payment_status !== 'UNPAID') {
          throw new AppError(
            409,
            'PAYMENT_ALREADY_COLLECTED',
            `Order payment is already ${order.payment_status}`,
          );
        }

        const lockedPayments = await tx.$queryRaw<Array<{ id: string; status: PaymentStatus }>>`
          SELECT id::text AS id, status
          FROM payments
          WHERE order_id = ${order.id}::uuid
            AND provider = 'COD'::"PaymentProvider"
          ORDER BY id ASC
          FOR UPDATE
        `;

        const pendingPayment = lockedPayments.find((p) => p.status === 'PENDING');
        if (!pendingPayment) {
          throw new AppError(409, 'PAYMENT_STATE_ERROR', 'No pending COD payment record found');
        }

        const beforeState = buildOrderAuditSnapshot(order);

        await tx.$executeRaw`
          UPDATE orders
          SET payment_status = 'PAID'::"PaymentStatus",
              cod_collected_at = clock_timestamp(),
              cod_collected_by_id = ${actorId}::uuid,
              cod_collection_reference = ${parsedBody.codCollectionReference},
              updated_at = clock_timestamp()
          WHERE id = ${order.id}::uuid
        `;

        await tx.$executeRaw`
          UPDATE payments
          SET status = 'PAID'::"PaymentStatus",
              paid_at = clock_timestamp(),
              updated_at = clock_timestamp()
          WHERE id = ${pendingPayment.id}::uuid
        `;

        await recordAdminAuditLog(tx, input.auditContext, {
          action: 'ORDER_COD_COLLECTED',
          entityType: 'Order',
          entityId: order.id,
          beforeState,
          afterState: {
            ...beforeState,
            paymentStatus: 'PAID',
            codCollectedById: actorId,
            codCollectionReference: parsedBody.codCollectionReference,
            reason: parsedBody.reason,
          },
        });

        if (deps.onBeforeCompletion) {
          await deps.onBeforeCompletion(tx, order.id);
        }

        const updatedOrder = await getAdminOrderDetail(order.id, tx);
        return {
          statusCode: 200,
          body: { order: updatedOrder },
        };
      },
    },
    db,
  );

  return {
    replayed: execution.replayed,
    statusCode: execution.statusCode,
    order: execution.body.order,
  };
}
