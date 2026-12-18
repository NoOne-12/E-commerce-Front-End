import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { prisma as defaultPrisma } from '../config/prisma.js';
import { getValidated } from '../middleware/validate.js';
import { extractAuditContext } from '../services/audit.service.js';
import { adjustVariantStock, restockVariant } from '../services/inventory.service.js';
import {
  getVariantInventorySnapshot,
  listVariantInventoryMovements,
} from '../services/inventoryQuery.service.js';
import { asyncHandler, sendSuccess } from '../utils/apiResponse.js';
import {
  type AdjustInventoryBody,
  type RestockInventoryBody,
  variantIdSchema,
} from '../utils/inventoryValidation.js';
import type { PaginationQuery } from '../utils/pagination.js';

export const inventoryVariantParamsSchema = z
  .object({
    variantId: variantIdSchema,
  })
  .strict();

export function createAdminInventoryController(db: PrismaClient = defaultPrisma) {
  return {
    getVariantInventory: asyncHandler(async (req, res) => {
      const { params } = getValidated<unknown, z.infer<typeof inventoryVariantParamsSchema>>(req);
      const snapshot = await getVariantInventorySnapshot(params.variantId, db);
      sendSuccess(res, snapshot, 200);
    }),

    restockVariant: asyncHandler(async (req, res) => {
      const { params, body } = getValidated<
        RestockInventoryBody,
        z.infer<typeof inventoryVariantParamsSchema>
      >(req);
      const result = await restockVariant(
        {
          variantId: params.variantId,
          quantity: body.quantity,
          operationId: body.operationId,
          reason: body.reason,
        },
        extractAuditContext(req),
        db,
      );
      sendSuccess(res, result, 200);
    }),

    adjustVariantStock: asyncHandler(async (req, res) => {
      const { params, body } = getValidated<
        AdjustInventoryBody,
        z.infer<typeof inventoryVariantParamsSchema>
      >(req);
      const result = await adjustVariantStock(
        {
          variantId: params.variantId,
          delta: body.delta,
          operationId: body.operationId,
          reason: body.reason,
        },
        extractAuditContext(req),
        db,
      );
      sendSuccess(res, result, 200);
    }),

    listVariantMovements: asyncHandler(async (req, res) => {
      const { params, query } = getValidated<
        unknown,
        z.infer<typeof inventoryVariantParamsSchema>,
        PaginationQuery
      >(req);
      const result = await listVariantInventoryMovements(
        params.variantId,
        query.page,
        query.limit,
        db,
      );
      sendSuccess(
        res,
        {
          variant: result.variant,
          movements: result.movements,
        },
        200,
        { pagination: result.pagination },
      );
    }),
  };
}
