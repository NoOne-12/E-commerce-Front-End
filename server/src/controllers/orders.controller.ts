import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { prisma as defaultPrisma } from '../config/prisma.js';
import { AppError } from '../middleware/errorHandler.js';
import { getValidated } from '../middleware/validate.js';
import { checkoutCodOrder } from '../services/checkout.service.js';
import { cancelCustomerOrder } from '../services/orderLifecycle.service.js';
import { getCustomerOrderDetail, listCustomerOrders } from '../services/orderQuery.service.js';
import { asyncHandler, sendSuccess } from '../utils/apiResponse.js';
import { idempotencyKeySchema } from '../utils/cartValidation.js';
import {
  type CheckoutBody,
  type OrderLifecycleBody,
  type OrderListQuery,
  orderIdParamsSchema,
  orderLifecycleBodySchema,
} from '../utils/orderValidation.js';

export const strictCancelOrderBodySchema = z.preprocess(
  (value) => (value === undefined ? {} : value),
  orderLifecycleBodySchema,
);

export function createOrdersController(db: PrismaClient = defaultPrisma) {
  const createOrder = asyncHandler(async (req, res) => {
    if (!req.authUser) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }

    const { body } = getValidated<CheckoutBody>(req);
    const idempotencyKey = idempotencyKeySchema.parse(req.header('idempotency-key'));

    const result = await checkoutCodOrder(
      {
        userId: req.authUser.id,
        idempotencyKey,
        paymentMethod: body.paymentMethod,
        expectedCartVersion: body.expectedCartVersion,
        shippingAddress: body.shippingAddress,
      },
      db,
    );

    sendSuccess(res, { order: result.order }, result.statusCode);
  });

  const listOrders = asyncHandler(async (req, res) => {
    if (!req.authUser) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }

    const { query } = getValidated<unknown, unknown, OrderListQuery>(req);
    const result = await listCustomerOrders(
      req.authUser.id,
      {
        ...query,
        ...(query.fromDate ? { fromDate: query.fromDate.toISOString() } : {}),
        ...(query.toDate ? { toDate: query.toDate.toISOString() } : {}),
      },
      db,
    );

    sendSuccess(res, { orders: result.orders }, 200, { pagination: result.pagination });
  });

  const getOrder = asyncHandler(async (req, res) => {
    if (!req.authUser) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }

    const { params } = getValidated<unknown, z.infer<typeof orderIdParamsSchema>>(req);
    const order = await getCustomerOrderDetail(req.authUser.id, params.orderId, db);

    sendSuccess(res, { order }, 200);
  });

  const cancelOrder = asyncHandler(async (req, res) => {
    if (!req.authUser) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }

    const { params, body } = getValidated<
      OrderLifecycleBody,
      z.infer<typeof orderIdParamsSchema>
    >(req);
    const idempotencyKey = idempotencyKeySchema.parse(req.header('idempotency-key'));

    const result = await cancelCustomerOrder(
      {
        userId: req.authUser.id,
        orderId: params.orderId,
        idempotencyKey,
        reason: body.reason,
      },
      db,
    );

    sendSuccess(res, { order: result.order }, result.statusCode);
  });

  return {
    createOrder,
    listOrders,
    getOrder,
    cancelOrder,
  };
}
