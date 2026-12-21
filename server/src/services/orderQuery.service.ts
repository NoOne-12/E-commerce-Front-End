import { Prisma, type PrismaClient } from '@prisma/client';
import { prisma as defaultPrisma } from '../config/prisma.js';
import { AppError } from '../middleware/errorHandler.js';
import { serializeMinorUnits } from '../utils/money.js';
import {
  type AdminOrderDetailDto,
  type AdminOrderListQuery,
  type AdminOrderStatusHistoryDto,
  type AdminOrderSummaryDto,
  type CustomerOrderStatusHistoryDto,
  type OrderDetailDto,
  type OrderItemDto,
  type OrderListQuery,
  type OrderPaymentSummaryDto,
  type OrderSummaryDto,
  adminOrderListQuerySchema,
  orderIdSchema,
  orderListQuerySchema,
  serializeOrderItemDto,
} from '../utils/orderValidation.js';
import {
  type PaginationMeta,
  buildPaginationMeta,
  getPaginationOffset,
} from '../utils/pagination.js';

const customerIdSchema = orderIdSchema;

export interface ListCustomerOrdersResult {
  orders: OrderSummaryDto[];
  pagination: PaginationMeta;
}

/**
 * Lists paginated orders owned by the authenticated customer, sorted deterministically
 * by `placedAt DESC, id DESC`. Never exposes internal or other customers' data.
 */
export async function listCustomerOrders(
  userId: string,
  query: Partial<OrderListQuery> | Record<string, unknown> = {},
  db: PrismaClient = defaultPrisma,
): Promise<ListCustomerOrdersResult> {
  const validUserId = customerIdSchema.parse(userId);
  const parsed = orderListQuerySchema.parse(query);

  const where: Prisma.OrderWhereInput = {
    userId: validUserId,
    ...(parsed.orderStatus ? { orderStatus: parsed.orderStatus } : {}),
    ...(parsed.paymentStatus ? { paymentStatus: parsed.paymentStatus } : {}),
    ...(parsed.fromDate || parsed.toDate
      ? {
          placedAt: {
            ...(parsed.fromDate ? { gte: parsed.fromDate } : {}),
            ...(parsed.toDate ? { lte: parsed.toDate } : {}),
          },
        }
      : {}),
  };

  const skip = getPaginationOffset(parsed.page, parsed.limit);

  const [rows, total] = await Promise.all([
    db.order.findMany({
      where,
      orderBy: [{ placedAt: 'desc' }, { id: 'desc' }],
      skip,
      take: parsed.limit,
      select: {
        id: true,
        orderNumber: true,
        orderStatus: true,
        paymentStatus: true,
        paymentMethod: true,
        subtotalMinor: true,
        shippingFeeMinor: true,
        discountMinor: true,
        taxMinor: true,
        totalMinor: true,
        currencyCode: true,
        currencyExponent: true,
        placedAt: true,
        cancelledAt: true,
        items: {
          select: {
            quantity: true,
          },
        },
      },
    }),
    db.order.count({ where }),
  ]);

  const orders: OrderSummaryDto[] = rows.map((row) => ({
    id: row.id,
    orderNumber: row.orderNumber,
    orderStatus: row.orderStatus,
    paymentStatus: row.paymentStatus,
    paymentMethod: row.paymentMethod,
    itemCount: row.items.reduce((sum, item) => sum + item.quantity, 0),
    subtotalMinor: serializeMinorUnits(row.subtotalMinor),
    shippingFeeMinor: serializeMinorUnits(row.shippingFeeMinor),
    discountMinor: serializeMinorUnits(row.discountMinor),
    taxMinor: serializeMinorUnits(row.taxMinor),
    totalMinor: serializeMinorUnits(row.totalMinor),
    currencyCode: row.currencyCode,
    currencyExponent: row.currencyExponent,
    placedAt: row.placedAt.toISOString(),
    cancelledAt: row.cancelledAt ? row.cancelledAt.toISOString() : null,
  }));

  return {
    orders,
    pagination: buildPaginationMeta(parsed.page, parsed.limit, total),
  };
}

/**
 * Retrieves a single customer-owned order detail DTO.
 * Returns `404 ORDER_NOT_FOUND` for both non-existent orders and orders owned by other users.
 */
export async function getCustomerOrderDetail(
  userId: string,
  orderId: string,
  client: PrismaClient | Prisma.TransactionClient = defaultPrisma,
): Promise<OrderDetailDto> {
  const validUserId = customerIdSchema.parse(userId);
  const validOrderId = orderIdSchema.parse(orderId);

  const order = await client.order.findFirst({
    where: {
      id: validOrderId,
      userId: validUserId,
    },
    select: {
      id: true,
      orderNumber: true,
      orderStatus: true,
      paymentStatus: true,
      paymentMethod: true,
      subtotalMinor: true,
      shippingFeeMinor: true,
      discountMinor: true,
      taxMinor: true,
      totalMinor: true,
      currencyCode: true,
      currencyExponent: true,
      placedAt: true,
      cancelledAt: true,
      shippingRecipientName: true,
      shippingPhone: true,
      shippingCountry: true,
      shippingRegion: true,
      shippingCity: true,
      shippingAddressLine1: true,
      shippingAddressLine2: true,
      shippingPostalCode: true,
      shippingNotes: true,
      items: {
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          productId: true,
          variantId: true,
          productNameSnapshot: true,
          variantTitleSnapshot: true,
          skuSnapshot: true,
          imageUrlSnapshot: true,
          quantity: true,
          unitPriceMinor: true,
          lineTotalMinor: true,
          currencyCode: true,
          currencyExponent: true,
        },
      },
      payments: {
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          provider: true,
          status: true,
          amountMinor: true,
          currencyCode: true,
          currencyExponent: true,
          paidAt: true,
          failedAt: true,
          createdAt: true,
        },
      },
      statusHistory: {
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          fromStatus: true,
          toStatus: true,
          reason: true,
          createdAt: true,
        },
      },
    },
  });

  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  const itemCount = order.items.reduce((sum, item) => sum + item.quantity, 0);
  const items: OrderItemDto[] = order.items.map((item) => serializeOrderItemDto(item));
  const payments: OrderPaymentSummaryDto[] = order.payments.map((payment) => ({
    id: payment.id,
    provider: payment.provider,
    status: payment.status,
    amountMinor: serializeMinorUnits(payment.amountMinor),
    currencyCode: payment.currencyCode,
    currencyExponent: payment.currencyExponent,
    paidAt: payment.paidAt ? payment.paidAt.toISOString() : null,
    failedAt: payment.failedAt ? payment.failedAt.toISOString() : null,
    createdAt: payment.createdAt.toISOString(),
  }));
  const statusHistory: CustomerOrderStatusHistoryDto[] = order.statusHistory.map((entry) => ({
    id: entry.id,
    fromStatus: entry.fromStatus,
    toStatus: entry.toStatus,
    reason: entry.reason,
    createdAt: entry.createdAt.toISOString(),
  }));

  return {
    id: order.id,
    orderNumber: order.orderNumber,
    orderStatus: order.orderStatus,
    paymentStatus: order.paymentStatus,
    paymentMethod: order.paymentMethod,
    itemCount,
    subtotalMinor: serializeMinorUnits(order.subtotalMinor),
    shippingFeeMinor: serializeMinorUnits(order.shippingFeeMinor),
    discountMinor: serializeMinorUnits(order.discountMinor),
    taxMinor: serializeMinorUnits(order.taxMinor),
    totalMinor: serializeMinorUnits(order.totalMinor),
    currencyCode: order.currencyCode,
    currencyExponent: order.currencyExponent,
    placedAt: order.placedAt.toISOString(),
    cancelledAt: order.cancelledAt ? order.cancelledAt.toISOString() : null,
    shippingAddress: {
      recipientName: order.shippingRecipientName,
      phone: order.shippingPhone,
      country: order.shippingCountry,
      region: order.shippingRegion,
      city: order.shippingCity,
      addressLine1: order.shippingAddressLine1,
      addressLine2: order.shippingAddressLine2,
      postalCode: order.shippingPostalCode,
      notes: order.shippingNotes,
    },
    items,
    payments,
    statusHistory,
  };
}

export interface ListAdminOrdersResult {
  orders: AdminOrderSummaryDto[];
  pagination: PaginationMeta;
}

/**
 * Lists paginated orders for administrative review, sorted deterministically
 * by `placedAt DESC, id DESC`. Excludes password hashes, token versions, and idempotency keys.
 */
export async function listAdminOrders(
  query: Partial<AdminOrderListQuery> | Record<string, unknown> = {},
  db: PrismaClient = defaultPrisma,
): Promise<ListAdminOrdersResult> {
  const parsed = adminOrderListQuerySchema.parse(query);

  const where: Prisma.OrderWhereInput = {
    ...(parsed.orderStatus ? { orderStatus: parsed.orderStatus } : {}),
    ...(parsed.paymentStatus ? { paymentStatus: parsed.paymentStatus } : {}),
    ...(parsed.paymentMethod ? { paymentMethod: parsed.paymentMethod } : {}),
    ...(parsed.userId ? { userId: parsed.userId } : {}),
    ...(parsed.orderNumber
      ? { orderNumber: { contains: parsed.orderNumber, mode: 'insensitive' } }
      : {}),
    ...(parsed.fromDate || parsed.toDate
      ? {
          placedAt: {
            ...(parsed.fromDate ? { gte: parsed.fromDate } : {}),
            ...(parsed.toDate ? { lte: parsed.toDate } : {}),
          },
        }
      : {}),
  };

  const skip = getPaginationOffset(parsed.page, parsed.limit);

  const [rows, total] = await Promise.all([
    db.order.findMany({
      where,
      orderBy: [{ placedAt: 'desc' }, { id: 'desc' }],
      skip,
      take: parsed.limit,
      select: {
        id: true,
        orderNumber: true,
        userId: true,
        orderStatus: true,
        paymentStatus: true,
        paymentMethod: true,
        subtotalMinor: true,
        shippingFeeMinor: true,
        discountMinor: true,
        taxMinor: true,
        totalMinor: true,
        currencyCode: true,
        currencyExponent: true,
        placedAt: true,
        cancelledAt: true,
        codCollectedAt: true,
        codCollectionReference: true,
        user: {
          select: {
            email: true,
            fullName: true,
          },
        },
        items: {
          select: {
            quantity: true,
          },
        },
      },
    }),
    db.order.count({ where }),
  ]);

  const orders: AdminOrderSummaryDto[] = rows.map((row) => ({
    id: row.id,
    orderNumber: row.orderNumber,
    userId: row.userId,
    customerEmail: row.user.email,
    customerFullName: row.user.fullName,
    orderStatus: row.orderStatus,
    paymentStatus: row.paymentStatus,
    paymentMethod: row.paymentMethod,
    itemCount: row.items.reduce((sum, item) => sum + item.quantity, 0),
    subtotalMinor: serializeMinorUnits(row.subtotalMinor),
    shippingFeeMinor: serializeMinorUnits(row.shippingFeeMinor),
    discountMinor: serializeMinorUnits(row.discountMinor),
    taxMinor: serializeMinorUnits(row.taxMinor),
    totalMinor: serializeMinorUnits(row.totalMinor),
    currencyCode: row.currencyCode,
    currencyExponent: row.currencyExponent,
    placedAt: row.placedAt.toISOString(),
    cancelledAt: row.cancelledAt ? row.cancelledAt.toISOString() : null,
    codCollectedAt: row.codCollectedAt ? row.codCollectedAt.toISOString() : null,
    codCollectionReference: row.codCollectionReference,
  }));

  return {
    orders,
    pagination: buildPaginationMeta(parsed.page, parsed.limit, total),
  };
}

/**
 * Retrieves full administrative order detail DTO.
 * Excludes idempotencyKey, payment rawResponse, passwordHash, and tokenVersion.
 */
export async function getAdminOrderDetail(
  orderId: string,
  client: PrismaClient | Prisma.TransactionClient = defaultPrisma,
): Promise<AdminOrderDetailDto> {
  const validOrderId = orderIdSchema.parse(orderId);

  const order = await client.order.findUnique({
    where: { id: validOrderId },
    select: {
      id: true,
      orderNumber: true,
      orderStatus: true,
      paymentStatus: true,
      paymentMethod: true,
      subtotalMinor: true,
      shippingFeeMinor: true,
      discountMinor: true,
      taxMinor: true,
      totalMinor: true,
      currencyCode: true,
      currencyExponent: true,
      placedAt: true,
      cancelledAt: true,
      codCollectedAt: true,
      codCollectedById: true,
      codCollectionReference: true,
      soldCountApplied: true,
      soldCountReversed: true,
      shippingRecipientName: true,
      shippingPhone: true,
      shippingCountry: true,
      shippingRegion: true,
      shippingCity: true,
      shippingAddressLine1: true,
      shippingAddressLine2: true,
      shippingPostalCode: true,
      shippingNotes: true,
      user: {
        select: {
          id: true,
          email: true,
          fullName: true,
          phone: true,
        },
      },
      items: {
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          productId: true,
          variantId: true,
          productNameSnapshot: true,
          variantTitleSnapshot: true,
          skuSnapshot: true,
          imageUrlSnapshot: true,
          quantity: true,
          unitPriceMinor: true,
          lineTotalMinor: true,
          currencyCode: true,
          currencyExponent: true,
        },
      },
      payments: {
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          provider: true,
          status: true,
          amountMinor: true,
          currencyCode: true,
          currencyExponent: true,
          paidAt: true,
          failedAt: true,
          createdAt: true,
        },
      },
      statusHistory: {
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          fromStatus: true,
          toStatus: true,
          changedById: true,
          reason: true,
          createdAt: true,
        },
      },
    },
  });

  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  const itemCount = order.items.reduce((sum, item) => sum + item.quantity, 0);
  const items: OrderItemDto[] = order.items.map((item) => serializeOrderItemDto(item));
  const payments: OrderPaymentSummaryDto[] = order.payments.map((payment) => ({
    id: payment.id,
    provider: payment.provider,
    status: payment.status,
    amountMinor: serializeMinorUnits(payment.amountMinor),
    currencyCode: payment.currencyCode,
    currencyExponent: payment.currencyExponent,
    paidAt: payment.paidAt ? payment.paidAt.toISOString() : null,
    failedAt: payment.failedAt ? payment.failedAt.toISOString() : null,
    createdAt: payment.createdAt.toISOString(),
  }));
  const statusHistory: AdminOrderStatusHistoryDto[] = order.statusHistory.map((entry) => ({
    id: entry.id,
    fromStatus: entry.fromStatus,
    toStatus: entry.toStatus,
    changedById: entry.changedById,
    reason: entry.reason,
    createdAt: entry.createdAt.toISOString(),
  }));

  return {
    id: order.id,
    orderNumber: order.orderNumber,
    orderStatus: order.orderStatus,
    paymentStatus: order.paymentStatus,
    paymentMethod: order.paymentMethod,
    itemCount,
    subtotalMinor: serializeMinorUnits(order.subtotalMinor),
    shippingFeeMinor: serializeMinorUnits(order.shippingFeeMinor),
    discountMinor: serializeMinorUnits(order.discountMinor),
    taxMinor: serializeMinorUnits(order.taxMinor),
    totalMinor: serializeMinorUnits(order.totalMinor),
    currencyCode: order.currencyCode,
    currencyExponent: order.currencyExponent,
    placedAt: order.placedAt.toISOString(),
    cancelledAt: order.cancelledAt ? order.cancelledAt.toISOString() : null,
    customer: {
      id: order.user.id,
      email: order.user.email,
      fullName: order.user.fullName,
      phone: order.user.phone,
    },
    shippingAddress: {
      recipientName: order.shippingRecipientName,
      phone: order.shippingPhone,
      country: order.shippingCountry,
      region: order.shippingRegion,
      city: order.shippingCity,
      addressLine1: order.shippingAddressLine1,
      addressLine2: order.shippingAddressLine2,
      postalCode: order.shippingPostalCode,
      notes: order.shippingNotes,
    },
    items,
    payments,
    statusHistory,
    codCollectedAt: order.codCollectedAt ? order.codCollectedAt.toISOString() : null,
    codCollectedById: order.codCollectedById,
    codCollectionReference: order.codCollectionReference,
    soldCountApplied: order.soldCountApplied,
    soldCountReversed: order.soldCountReversed,
  };
}
