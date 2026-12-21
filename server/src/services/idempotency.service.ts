import { createHash, randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { isDatabaseUnavailableError, prisma as defaultPrisma } from '../config/prisma.js';
import { AppError } from '../middleware/errorHandler.js';
import { idempotencyKeySchema } from '../utils/cartValidation.js';
import { sanitizeJsonValue } from '../utils/money.js';
import { runWithTransactionRetry } from '../utils/transactionRetry.js';

export const DEFAULT_IDEMPOTENCY_LEASE_SECONDS = 30;
const optionalOrderIdSchema = z.string().uuid('orderId must be a valid UUID').nullable().optional();

interface SqlIdempotencyRow {
  id: string;
  user_id: string;
  scope: string;
  idempotency_key: string;
  request_hash: string;
  status: string;
  lease_token: string;
  lease_version: number;
  response_status_code: number | null;
  response_body: unknown;
  is_lease_expired?: boolean;
}

export interface ExecuteWithIdempotencyInput<T> {
  userId: string;
  scope: string;
  idempotencyKey: string;
  requestHash: string;
  leaseTtlSeconds?: number;
  /**
   * Optional override used ONLY for COMPLETED replay (e.g. CART_MERGE allowing
   * absent guest cookie after Clear-Cookie). Never relaxes IN_PROGRESS or FAILED
   * takeover hash equality.
   */
  allowCompletedReplay?: (storedRequestHash: string) => boolean;
  executeInTx: (
    tx: Prisma.TransactionClient,
  ) => Promise<{ statusCode: number; body: T; orderId?: string | null }>;
  isRetryableTxError?: (err: unknown) => boolean;
  maxCustomRetries?: number;
  maxTotalAttempts?: number;
  recoverOnTxError?: (
    db: PrismaClient,
    err: unknown,
  ) => Promise<{ statusCode: number; body: T; orderId?: string | null } | null>;
}

export interface IdempotencyExecutionResult<T> {
  replayed: boolean;
  statusCode: number;
  body: T;
}

function canonicalizeJson(value: unknown): unknown {
  const sanitized = sanitizeJsonValue(value);
  if (Array.isArray(sanitized)) {
    return sanitized.map((item) => canonicalizeJson(item));
  }
  if (sanitized !== null && typeof sanitized === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(sanitized as Record<string, unknown>).sort()) {
      out[key] = canonicalizeJson((sanitized as Record<string, unknown>)[key]);
    }
    return out;
  }
  return sanitized;
}

export function computeRequestHash(payload: unknown): string {
  const canonical = JSON.stringify(canonicalizeJson(payload));
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function isIdempotencyRecordUniqueError(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) {
    return false;
  }

  if (err.code === 'P2002') {
    const target = err.meta?.target;
    if (typeof target === 'string') {
      return target.includes('idempotency_records_user_id_scope_idempotency_key_key');
    }
    if (Array.isArray(target)) {
      const hasUser = target.includes('user_id') || target.includes('userId');
      const hasScope = target.includes('scope');
      const hasKey = target.includes('idempotency_key') || target.includes('idempotencyKey');
      return hasUser && hasScope && hasKey;
    }
    return false;
  }

  if (err.code === 'P2010' && err.meta?.code === '23505') {
    const message = typeof err.meta?.message === 'string' ? err.meta.message : '';
    return (
      message.includes('Key (user_id, scope, idempotency_key)=') ||
      message.includes('idempotency_records_user_id_scope_idempotency_key_key')
    );
  }

  return false;
}

async function findExistingRecord(
  db: PrismaClient,
  userId: string,
  scope: string,
  idempotencyKey: string,
): Promise<SqlIdempotencyRow | null> {
  try {
    const rows = await db.$queryRaw<SqlIdempotencyRow[]>`
      SELECT
        id::text AS id,
        user_id::text AS user_id,
        scope,
        idempotency_key,
        request_hash,
        status::text AS status,
        lease_token,
        lease_version,
        response_status_code,
        response_body,
        (lease_expires_at <= clock_timestamp()) AS is_lease_expired
      FROM idempotency_records
      WHERE user_id = ${userId}::uuid
        AND scope = ${scope}
        AND idempotency_key = ${idempotencyKey}
      LIMIT 1
    `;
    return rows[0] ?? null;
  } catch (err) {
    if (isDatabaseUnavailableError(err)) {
      throw new AppError(503, 'DATABASE_UNAVAILABLE', 'Database service unavailable');
    }
    throw err;
  }
}

async function reserveOrRecoverLease<T>(
  db: PrismaClient,
  input: ExecuteWithIdempotencyInput<T>,
  leaseTtlSeconds: number,
): Promise<{ lease: SqlIdempotencyRow } | { replay: IdempotencyExecutionResult<T> }> {
  const newLeaseToken = randomUUID();

  try {
    const inserted = await db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<SqlIdempotencyRow[]>`
        INSERT INTO idempotency_records (
          id,
          user_id,
          scope,
          idempotency_key,
          request_hash,
          status,
          lease_token,
          lease_version,
          lease_expires_at,
          created_at,
          updated_at
        )
        VALUES (
          gen_random_uuid(),
          ${input.userId}::uuid,
          ${input.scope},
          ${input.idempotencyKey},
          ${input.requestHash},
          'IN_PROGRESS'::"IdempotencyStatus",
          ${newLeaseToken},
          1,
          clock_timestamp() + make_interval(secs => ${leaseTtlSeconds}::int),
          clock_timestamp(),
          clock_timestamp()
        )
        RETURNING
          id::text AS id,
          user_id::text AS user_id,
          scope,
          idempotency_key,
          request_hash,
          status::text AS status,
          lease_token,
          lease_version,
          response_status_code,
          response_body
      `;
      return rows[0];
    });

    return { lease: inserted };
  } catch (err) {
    if (!isIdempotencyRecordUniqueError(err)) {
      if (isDatabaseUnavailableError(err)) {
        throw new AppError(503, 'DATABASE_UNAVAILABLE', 'Database service unavailable');
      }
      throw err;
    }

    // Tx1 rolled back on P2002; query committed state via top-level `db` only.
    const existing = await findExistingRecord(db, input.userId, input.scope, input.idempotencyKey);
    if (!existing) {
      throw new AppError(
        503,
        'IDEMPOTENCY_OUTCOME_UNCERTAIN',
        'Operation outcome could not be confirmed; please retry with the same Idempotency-Key',
      );
    }

    if (existing.status === 'COMPLETED') {
      const allowed = input.allowCompletedReplay
        ? input.allowCompletedReplay(existing.request_hash)
        : existing.request_hash === input.requestHash;
      if (!allowed) {
        throw new AppError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'Idempotency-Key was already used with a different request payload',
        );
      }
      return {
        replay: {
          replayed: true,
          statusCode: existing.response_status_code ?? 200,
          body: existing.response_body as T,
        },
      };
    }

    // Strict request-hash equality required for active IN_PROGRESS, expired IN_PROGRESS, and FAILED
    if (existing.request_hash !== input.requestHash) {
      throw new AppError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'Idempotency-Key was already used with a different request payload',
      );
    }

    if (existing.status === 'IN_PROGRESS' && !existing.is_lease_expired) {
      throw new AppError(
        409,
        'IDEMPOTENCY_IN_PROGRESS',
        'An identical operation with this Idempotency-Key is currently in progress',
      );
    }

    // Expired IN_PROGRESS or FAILED: fenced conditional takeover
    const takenOver = await db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<SqlIdempotencyRow[]>`
        UPDATE idempotency_records
        SET status = 'IN_PROGRESS'::"IdempotencyStatus",
            lease_token = ${newLeaseToken},
            lease_version = lease_version + 1,
            lease_expires_at = clock_timestamp() + make_interval(secs => ${leaseTtlSeconds}::int),
            updated_at = clock_timestamp()
        WHERE id = ${existing.id}::uuid
          AND lease_token = ${existing.lease_token}
          AND lease_version = ${existing.lease_version}
          AND (
            status = 'FAILED'::"IdempotencyStatus"
            OR (status = 'IN_PROGRESS'::"IdempotencyStatus" AND lease_expires_at <= clock_timestamp())
          )
        RETURNING
          id::text AS id,
          user_id::text AS user_id,
          scope,
          idempotency_key,
          request_hash,
          status::text AS status,
          lease_token,
          lease_version,
          response_status_code,
          response_body
      `;
      return rows[0] ?? null;
    });

    if (!takenOver) {
      throw new AppError(
        409,
        'IDEMPOTENCY_IN_PROGRESS',
        'Idempotency lease was taken over by a concurrent request',
      );
    }

    return { lease: takenOver };
  }
}

async function markLeaseFailedBestEffort(
  db: PrismaClient,
  lease: Pick<SqlIdempotencyRow, 'id' | 'lease_token' | 'lease_version'>,
): Promise<void> {
  try {
    await db.$executeRaw`
      UPDATE idempotency_records
      SET status = 'FAILED'::"IdempotencyStatus",
          updated_at = clock_timestamp()
      WHERE id = ${lease.id}::uuid
        AND status = 'IN_PROGRESS'::"IdempotencyStatus"
        AND lease_token = ${lease.lease_token}
        AND lease_version = ${lease.lease_version}
    `;
  } catch {
    // Best-effort only: preserve original error and never mask uncertain outcomes.
  }
}

/**
 * Executes a user-scoped operation with Model B idempotency:
 * 1. Separate reservation transaction (`IN_PROGRESS` + `clock_timestamp()` lease).
 * 2. Top-level `db` P2002 recovery (completed replay, conflict, or fenced takeover).
 * 3. Atomic business mutation + fenced `COMPLETED` update in one transaction.
 */
export async function executeWithIdempotency<T>(
  input: ExecuteWithIdempotencyInput<T>,
  db: PrismaClient = defaultPrisma,
): Promise<IdempotencyExecutionResult<T>> {
  const parsedKey = idempotencyKeySchema.parse(input.idempotencyKey);
  const leaseTtlSeconds = input.leaseTtlSeconds ?? DEFAULT_IDEMPOTENCY_LEASE_SECONDS;
  if (!Number.isInteger(leaseTtlSeconds) || leaseTtlSeconds < 1 || leaseTtlSeconds > 300) {
    throw new RangeError('leaseTtlSeconds must be an integer between 1 and 300');
  }

  const reservation = await reserveOrRecoverLease(
    db,
    { ...input, idempotencyKey: parsedKey },
    leaseTtlSeconds,
  );

  if ('replay' in reservation) {
    return reservation.replay;
  }

  const { lease } = reservation;

  try {
    return await runWithTransactionRetry(
      db,
      async (tx) => {
        const outcome = await input.executeInTx(tx);
        const validatedOrderId = optionalOrderIdSchema.parse(outcome.orderId) ?? null;
        const serializedBody = JSON.stringify(sanitizeJsonValue(outcome.body));

        const completed = await tx.$queryRaw<Array<{ id: string }>>`
          UPDATE idempotency_records
          SET status = 'COMPLETED'::"IdempotencyStatus",
              order_id = COALESCE(${validatedOrderId}::uuid, order_id),
              response_status_code = ${outcome.statusCode},
              response_body = ${serializedBody}::jsonb,
              updated_at = clock_timestamp()
          WHERE id = ${lease.id}::uuid
            AND status = 'IN_PROGRESS'::"IdempotencyStatus"
            AND lease_token = ${lease.lease_token}
            AND lease_version = ${lease.lease_version}
            AND lease_expires_at > clock_timestamp()
          RETURNING id::text AS id
        `;

        if (completed.length === 0) {
          throw new AppError(
            409,
            'IDEMPOTENCY_LEASE_LOST',
            'Idempotency lease expired or was superseded before completion',
          );
        }

        return {
          replayed: false,
          statusCode: outcome.statusCode,
          body: outcome.body,
        };
      },
      {
        isRetryableTxError: input.isRetryableTxError,
        maxCustomRetries: input.maxCustomRetries,
        maxTotalAttempts: input.maxTotalAttempts,
      },
    );
  } catch (err) {
    const isLeaseLost = err instanceof AppError && err.code === 'IDEMPOTENCY_LEASE_LOST';
    const isOutcomeUncertain =
      err instanceof AppError && err.code === 'IDEMPOTENCY_OUTCOME_UNCERTAIN';
    if (isLeaseLost || isOutcomeUncertain || isDatabaseUnavailableError(err)) {
      throw err;
    }

    if (input.recoverOnTxError) {
      let recovered: { statusCode: number; body: T; orderId?: string | null } | null = null;
      try {
        recovered = await input.recoverOnTxError(db, err);
      } catch (recoveryErr) {
        if (isDatabaseUnavailableError(recoveryErr)) {
          throw new AppError(503, 'DATABASE_UNAVAILABLE', 'Database service unavailable');
        }
        if (
          recoveryErr instanceof AppError &&
          recoveryErr.code === 'IDEMPOTENCY_OUTCOME_UNCERTAIN'
        ) {
          throw recoveryErr;
        }
        await markLeaseFailedBestEffort(db, lease);
        throw recoveryErr;
      }

      if (recovered !== null) {
        const validatedOrderId = optionalOrderIdSchema.parse(recovered.orderId) ?? null;
        const serializedBody = JSON.stringify(sanitizeJsonValue(recovered.body));

        let healed: Array<{ id: string }>;
        try {
          healed = await db.$queryRaw<Array<{ id: string }>>`
            UPDATE idempotency_records
            SET status = 'COMPLETED'::"IdempotencyStatus",
                order_id = COALESCE(${validatedOrderId}::uuid, order_id),
                response_status_code = ${recovered.statusCode},
                response_body = ${serializedBody}::jsonb,
                updated_at = clock_timestamp()
            WHERE id = ${lease.id}::uuid
              AND status = 'IN_PROGRESS'::"IdempotencyStatus"
              AND lease_token = ${lease.lease_token}
              AND lease_version = ${lease.lease_version}
              AND request_hash = ${input.requestHash}
              AND lease_expires_at > clock_timestamp()
            RETURNING id::text AS id
          `;
        } catch (healErr) {
          if (isDatabaseUnavailableError(healErr)) {
            throw new AppError(503, 'DATABASE_UNAVAILABLE', 'Database service unavailable');
          }
          throw healErr;
        }

        if (healed.length === 0) {
          const existing = await findExistingRecord(db, input.userId, input.scope, parsedKey);
          if (!existing) {
            throw new AppError(
              503,
              'IDEMPOTENCY_OUTCOME_UNCERTAIN',
              'Operation outcome could not be confirmed; please retry with the same Idempotency-Key',
            );
          }
          if (existing.status === 'COMPLETED') {
            if (existing.request_hash !== input.requestHash) {
              throw new AppError(
                409,
                'IDEMPOTENCY_CONFLICT',
                'Idempotency-Key was already used with a different request payload',
              );
            }
            return {
              replayed: true,
              statusCode: existing.response_status_code ?? recovered.statusCode,
              body: existing.response_body as T,
            };
          }
          throw new AppError(
            409,
            'IDEMPOTENCY_LEASE_LOST',
            'Idempotency lease expired or was superseded before completion',
          );
        }

        return {
          replayed: true,
          statusCode: recovered.statusCode,
          body: recovered.body,
        };
      }
    }

    await markLeaseFailedBestEffort(db, lease);
    throw err;
  }
}
