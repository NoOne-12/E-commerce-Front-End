import type { PrismaClient } from '@prisma/client';
import { prisma as defaultPrisma } from '../config/prisma.js';
import { AppError } from '../middleware/errorHandler.js';
import {
  type InventoryMovementDto,
  type VariantInventorySnapshotDto,
  toInventoryMovementDto,
  toVariantInventorySnapshotDto,
  variantIdSchema,
} from '../utils/inventoryValidation.js';
import {
  buildPaginationMeta,
  getPaginationOffset,
  type PaginationMeta,
} from '../utils/pagination.js';

export interface VariantMovementHistoryResult {
  variant: VariantInventorySnapshotDto;
  movements: InventoryMovementDto[];
  pagination: PaginationMeta;
}

const VARIANT_SNAPSHOT_SELECT = {
  id: true,
  sku: true,
  stockQuantity: true,
  reservedQuantity: true,
  isActive: true,
  updatedAt: true,
} as const;

export async function getVariantInventorySnapshot(
  variantId: string,
  db: PrismaClient = defaultPrisma,
): Promise<VariantInventorySnapshotDto> {
  const validVariantId = variantIdSchema.parse(variantId);

  const variant = await db.productVariant.findUnique({
    where: { id: validVariantId },
    select: VARIANT_SNAPSHOT_SELECT,
  });

  if (!variant) {
    throw new AppError(404, 'VARIANT_NOT_FOUND', `Product variant ${validVariantId} not found`);
  }

  return toVariantInventorySnapshotDto(variant);
}

export async function listVariantInventoryMovements(
  variantId: string,
  page = 1,
  limit = 20,
  db: PrismaClient = defaultPrisma,
): Promise<VariantMovementHistoryResult> {
  const validVariantId = variantIdSchema.parse(variantId);
  const skip = getPaginationOffset(page, limit);

  const variant = await db.productVariant.findUnique({
    where: { id: validVariantId },
    select: VARIANT_SNAPSHOT_SELECT,
  });

  if (!variant) {
    throw new AppError(404, 'VARIANT_NOT_FOUND', `Product variant ${validVariantId} not found`);
  }

  const where = {
    variantId: validVariantId,
    movementType: { not: 'RETURN' as const },
  };

  const [rows, total] = await Promise.all([
    db.inventoryMovement.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip,
      take: limit,
    }),
    db.inventoryMovement.count({ where }),
  ]);

  return {
    variant: toVariantInventorySnapshotDto(variant),
    movements: rows.map(toInventoryMovementDto),
    pagination: buildPaginationMeta(page, limit, total),
  };
}
