import type { Prisma, PrismaClient } from '@prisma/client';
import { prisma as defaultPrisma } from '../config/prisma.js';

export const AUTH_TX_OPTIONS = {
  maxWait: 2000,
  timeout: 5000,
} as const;

export type DbClient = PrismaClient | Prisma.TransactionClient;

interface LockedUserRow {
  id: string;
  token_version: number;
}

/**
 * Revokes all active refresh-token sessions for a user and increments
 * `users.token_version` atomically using the canonical `users -> refresh_tokens (ORDER BY id ASC)`
 * lock order.
 */
export async function revokeUserSessions(
  db: DbClient,
  userId: string,
  reason: string,
): Promise<{ tokenVersion: number; revokedCount: number }> {
  const execute = async (tx: Prisma.TransactionClient) => {
    const users = await tx.$queryRaw<LockedUserRow[]>`
      SELECT id, token_version
      FROM users
      WHERE id = ${userId}::uuid
      FOR UPDATE
    `;

    if (users.length === 0) {
      throw new Error('User not found for session revocation');
    }

    const updatedUsers = await tx.$queryRaw<LockedUserRow[]>`
      UPDATE users
      SET token_version = token_version + 1,
          updated_at = clock_timestamp()
      WHERE id = ${userId}::uuid
      RETURNING id, token_version
    `;

    const activeTokens = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM refresh_tokens
      WHERE user_id = ${userId}::uuid
        AND revoked_at IS NULL
      ORDER BY id ASC
      FOR UPDATE
    `;

    let revokedCount = 0;
    if (activeTokens.length > 0) {
      revokedCount = await tx.$executeRaw`
        UPDATE refresh_tokens
        SET revoked_at = clock_timestamp(),
            revoked_reason = ${reason},
            encrypted_replacement_token = NULL
        WHERE user_id = ${userId}::uuid
          AND revoked_at IS NULL
      `;
    }

    return {
      tokenVersion: updatedUsers[0].token_version,
      revokedCount,
    };
  };

  if ('$transaction' in db) {
    return db.$transaction(execute, AUTH_TX_OPTIONS);
  }
  return execute(db);
}

/**
 * Atomically deletes whole refresh-token families that have been expired beyond the
 * 7-day post-expiration replay-detection retention period.
 */
export async function cleanupExpiredFamilies(
  db: PrismaClient = defaultPrisma,
  batchSize = 50,
): Promise<number> {
  const candidates = await db.$queryRaw<Array<{ user_id: string; family_id: string }>>`
    SELECT DISTINCT user_id, family_id
    FROM refresh_tokens
    WHERE family_expires_at < clock_timestamp() - INTERVAL '7 days'
    LIMIT ${batchSize}
  `;

  let deletedFamilies = 0;

  for (const candidate of candidates) {
    const deleted = await db.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id
        FROM users
        WHERE id = ${candidate.user_id}::uuid
        FOR UPDATE
      `;

      const familyRows = await tx.$queryRaw<Array<{ id: string; eligible: boolean }>>`
        SELECT
          id,
          (family_expires_at < clock_timestamp() - INTERVAL '7 days') AS eligible
        FROM refresh_tokens
        WHERE family_id = ${candidate.family_id}::uuid
        ORDER BY id ASC
        FOR UPDATE
      `;

      if (familyRows.length === 0 || familyRows.some((row) => !row.eligible)) {
        return false;
      }

      await tx.$executeRaw`
        DELETE FROM refresh_tokens
        WHERE family_id = ${candidate.family_id}::uuid
      `;

      return true;
    }, AUTH_TX_OPTIONS);

    if (deleted) {
      deletedFamilies += 1;
    }
  }

  return deletedFamilies;
}
