import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { prisma as defaultPrisma } from '../config/prisma.js';
import { getValidated } from '../middleware/validate.js';
import { extractAuditContext } from '../services/audit.service.js';
import {
  type AdminOrderTransitionInput,
  type AdminOrderTransitionResult,
  adminCancelOrder,
  adminConfirmCodCollection,
  adminDeliverOrder,
  adminProcessOrder,
  adminShipOrder,
} from '../services/orderLifecycle.service.js';
import { getAdminOrderDetail, listAdminOrders } from '../services/orderQuery.service.js';
import { asyncHandler, sendSuccess } from '../utils/apiResponse.js';
import { idempotencyKeySchema } from '../utils/cartValidation.js';
import {
  type AdminOrderListQuery,
  type CodCollectBody,
  type OrderLifecycleBody,
  codCollectBodySchema,
  orderIdParamsSchema,
  orderLifecycleBodySchema,
} from '../utils/orderValidation.js';

export const strictAdminLifecycleBodySchema = z.preprocess(
  (value) => (value === undefined ? {} : value),
  orderLifecycleBodySchema,
);

export const strictCodCollectBodySchema = z.preprocess(
  (value) => (value === undefined ? {} : value),
  codCollectBodySchema,
);

export function createAdminOrdersController(db: PrismaClient = defaultPrisma) {
  const listOrders = asyncHandler(async (req, res) => {
    const { query } = getValidated<unknown, unknown, AdminOrderListQuery>(req);
    const result = await listAdminOrders(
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
    const { params } = getValidated<unknown, z.infer<typeof orderIdParamsSchema>>(req);
    const order = await getAdminOrderDetail(params.orderId, db);

    sendSuccess(res, { order }, 200);
  });

  function createTransitionHandler(
    transitionFn: (
      input: AdminOrderTransitionInput,
      client: PrismaClient,
    ) => Promise<AdminOrderTransitionResult>,
  ) {
    return asyncHandler(async (req, res) => {
      const { params, body } = getValidated<
        OrderLifecycleBody,
        z.infer<typeof orderIdParamsSchema>
      >(req);
      const idempotencyKey = idempotencyKeySchema.parse(req.header('idempotency-key'));
      const auditContext = extractAuditContext(req);

      const result = await transitionFn(
        {
          orderId: params.orderId,
          idempotencyKey,
          reason: body.reason,
          auditContext,
        },
        db,
      );

      sendSuccess(res, { order: result.order }, result.statusCode);
    });
  }

  const codCollect = asyncHandler(async (req, res) => {
    const { params, body } = getValidated<
      CodCollectBody,
      z.infer<typeof orderIdParamsSchema>
    >(req);
    const idempotencyKey = idempotencyKeySchema.parse(req.header('idempotency-key'));
    const auditContext = extractAuditContext(req);

    const result = await adminConfirmCodCollection(
      {
        orderId: params.orderId,
        idempotencyKey,
        codCollectionReference: body.codCollectionReference,
        reason: body.reason,
        auditContext,
      },
      db,
    );

    sendSuccess(res, { order: result.order }, result.statusCode);
  });

  return {
    listOrders,
    getOrder,
    processOrder: createTransitionHandler(adminProcessOrder),
    shipOrder: createTransitionHandler(adminShipOrder),
    deliverOrder: createTransitionHandler(adminDeliverOrder),
    cancelOrder: createTransitionHandler(adminCancelOrder),
    codCollect,
  };
}
