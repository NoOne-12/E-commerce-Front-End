import { Prisma, type PrismaClient } from '@prisma/client';
import { isDatabaseUnavailableError } from '../config/prisma.js';
import { AppError } from '../middleware/errorHandler.js';

export const DEFAULT_TX_OPTIONS = {
  maxWait: 2000,
  timeout: 5000,
} as const;

export const DEFAULT_TX_MAX_RETRIES = 2;
export const MAX_ALLOWED_TX_RETRIES = 5;
export const DEFAULT_TX_BASE_DELAY_MS = 25;
export const DEFAULT_TX_MAX_DELAY_MS = 100;

export interface TransactionRetryOptions {
  maxRetries?: number;
  maxCustomRetries?: number;
  maxTotalAttempts?: number;
  isRetryableTxError?: (err: unknown) => boolean;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxWait?: number;
  timeout?: number;
}

export function isPrismaTransactionConflictError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2034';
}

export function isPrismaUniqueConstraintError(err: unknown, targetField?: string): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') {
    return false;
  }
  if (!targetField) {
    return true;
  }
  const target = err.meta?.target;
  if (Array.isArray(target)) {
    return target.includes(targetField);
  }
  if (typeof target === 'string') {
    return target.includes(targetField);
  }
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Runtime guard for transaction-composable functions.
 * Ensures callers pass an active `Prisma.TransactionClient` rather than a top-level `PrismaClient`,
 * preventing nested transactions or accidental non-transactional execution.
 */
export function assertComposableTransactionClient(
  tx: Prisma.TransactionClient,
): asserts tx is Prisma.TransactionClient {
  if (!tx || typeof tx !== 'object') {
    throw new TypeError('A valid Prisma.TransactionClient is required');
  }
  if ('$transaction' in tx && typeof (tx as { $transaction?: unknown }).$transaction === 'function') {
    throw new Error(
      'Transaction-composable functions must receive an active Prisma.TransactionClient, not a top-level PrismaClient',
    );
  }
}

/**
 * Executes a complete transaction owned by the calling service, retrying ONLY on
 * Prisma P2034 (write conflict / deadlock) up to a bounded retry count with bounded backoff.
 *
 * Never retries:
 * - Validation errors or AppError business conflicts
 * - P2002 unique constraint violations
 * - Database unavailability / uncertain outcomes
 */
export async function runWithTransactionRetry<T>(
  db: PrismaClient,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  options: TransactionRetryOptions = {},
): Promise<T> {
  const requestedRetries = options.maxRetries ?? DEFAULT_TX_MAX_RETRIES;
  if (
    !Number.isInteger(requestedRetries) ||
    requestedRetries < 0 ||
    requestedRetries > MAX_ALLOWED_TX_RETRIES
  ) {
    throw new RangeError(`maxRetries must be an integer between 0 and ${MAX_ALLOWED_TX_RETRIES}`);
  }

  const requestedCustomRetries =
    options.maxCustomRetries ?? (options.isRetryableTxError ? requestedRetries : 0);
  if (
    !Number.isInteger(requestedCustomRetries) ||
    requestedCustomRetries < 0 ||
    requestedCustomRetries > MAX_ALLOWED_TX_RETRIES
  ) {
    throw new RangeError(
      `maxCustomRetries must be an integer between 0 and ${MAX_ALLOWED_TX_RETRIES}`,
    );
  }

  const maxTotalAttempts = options.maxTotalAttempts;
  if (
    maxTotalAttempts !== undefined &&
    (!Number.isInteger(maxTotalAttempts) ||
      maxTotalAttempts < 1 ||
      maxTotalAttempts > 1 + 2 * MAX_ALLOWED_TX_RETRIES)
  ) {
    throw new RangeError(
      `maxTotalAttempts must be an integer between 1 and ${1 + 2 * MAX_ALLOWED_TX_RETRIES}`,
    );
  }

  const baseDelayMs = options.baseDelayMs ?? DEFAULT_TX_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_TX_MAX_DELAY_MS;
  const txOptions = {
    maxWait: options.maxWait ?? DEFAULT_TX_OPTIONS.maxWait,
    timeout: options.timeout ?? DEFAULT_TX_OPTIONS.timeout,
  };

  let totalAttempts = 0;
  let p2034Attempts = 0;
  let customAttempts = 0;

  while (true) {
    totalAttempts += 1;
    try {
      return await db.$transaction(fn, txOptions);
    } catch (err) {
      if (isPrismaTransactionConflictError(err)) {
        if (
          p2034Attempts >= requestedRetries ||
          (maxTotalAttempts !== undefined && totalAttempts >= maxTotalAttempts)
        ) {
          throw new AppError(
            409,
            'TRANSACTION_CONFLICT',
            'Transaction failed due to a write conflict or deadlock',
          );
        }
        const delayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** p2034Attempts);
        p2034Attempts += 1;
        if (delayMs > 0) {
          await sleep(delayMs);
        }
        continue;
      }

      if (options.isRetryableTxError?.(err)) {
        if (
          customAttempts >= requestedCustomRetries ||
          (maxTotalAttempts !== undefined && totalAttempts >= maxTotalAttempts)
        ) {
          throw err;
        }
        customAttempts += 1;
        continue;
      }

      throw err;
    }
  }
}

/**
 * Executes a transaction-owning inventory operation with:
 * - Bounded P2034 whole-transaction retries
 * - Post-rollback P2002 reference_key recovery using the top-level `db` client
 *   (never querying through the aborted `tx`).
 */
export async function runWithReferenceKeyRecovery<T>(
  db: PrismaClient,
  txOperation: (tx: Prisma.TransactionClient) => Promise<T>,
  recoverOnReferenceKeyConflict: (db: PrismaClient) => Promise<T | null>,
  options: TransactionRetryOptions = {},
): Promise<T> {
  try {
    return await runWithTransactionRetry(db, txOperation, options);
  } catch (err) {
    if (!isPrismaUniqueConstraintError(err, 'reference_key')) {
      throw err;
    }

    let recovered: T | null;
    try {
      recovered = await recoverOnReferenceKeyConflict(db);
    } catch (recoveryErr) {
      if (isDatabaseUnavailableError(recoveryErr)) {
        throw new AppError(503, 'DATABASE_UNAVAILABLE', 'Database service unavailable');
      }
      throw recoveryErr;
    }

    if (recovered === null) {
      throw new AppError(
        503,
        'IDEMPOTENCY_OUTCOME_UNCERTAIN',
        'Operation outcome could not be confirmed; please retry with the same operationId',
      );
    }

    return recovered;
  }
}
