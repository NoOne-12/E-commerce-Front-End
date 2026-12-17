import { Prisma } from '@prisma/client';
import type { Request } from 'express';
import { AppError } from '../middleware/errorHandler.js';
import { sanitizeJsonValue } from '../utils/money.js';

export interface AdminAuditContext {
  actorId: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  requestId?: string | null;
}

export interface AdminAuditEntry {
  action: string;
  entityType: string;
  entityId?: string | null;
  beforeState?: unknown;
  afterState?: unknown;
}

export function extractAuditContext(req: Request): AdminAuditContext {
  if (!req.authUser) {
    throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
  }
  return {
    actorId: req.authUser.id,
    ipAddress: req.ip ?? null,
    userAgent: req.header('user-agent')?.slice(0, 512) ?? null,
    requestId: req.requestId ?? null,
  };
}

function toJsonInput(
  value: unknown,
): Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return Prisma.JsonNull;
  }
  return sanitizeJsonValue(value) as Prisma.InputJsonValue;
}

/**
 * Records an immutable AdminAuditLog entry inside the caller's active database transaction.
 * If this write fails, the surrounding transaction rolls back atomically.
 */
export async function recordAdminAuditLog(
  tx: Prisma.TransactionClient,
  context: AdminAuditContext,
  entry: AdminAuditEntry,
): Promise<void> {
  await tx.adminAuditLog.create({
    data: {
      actorId: context.actorId,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId ?? null,
      beforeState: toJsonInput(entry.beforeState),
      afterState: toJsonInput(entry.afterState),
      ipAddress: context.ipAddress ?? null,
      userAgent: context.userAgent ?? null,
      requestId: context.requestId ?? null,
    },
  });
}
