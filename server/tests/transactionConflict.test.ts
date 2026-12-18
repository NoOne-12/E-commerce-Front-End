import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { describe, it } from 'node:test';
import { Prisma, PrismaClient } from '@prisma/client';
import { AppError, createErrorHandler } from '../src/middleware/errorHandler.js';
import {
  assertComposableTransactionClient,
  runWithReferenceKeyRecovery,
  runWithTransactionRetry,
} from '../src/utils/transactionRetry.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';

function makeKnownError(code: string, target?: string[]): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('Mock Prisma error', {
    code,
    clientVersion: '6.19.3',
    ...(target ? { meta: { target } } : {}),
  });
}

function makeMockResponse() {
  const state: { statusCode: number; body: unknown } = { statusCode: 0, body: null };
  const res = {
    status(code: number) {
      state.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      state.body = payload;
      return this;
    },
  } as unknown as Response;
  return { res, state };
}

describe('Phase 4.3.3.2 Transaction Conflict Mapping & Retry Policy', () => {
  it('maps Prisma P2034 to HTTP 409 TRANSACTION_CONFLICT without leaking internals', () => {
    const handler = createErrorHandler(true);
    const req = { requestId: 'req-p2034', method: 'POST', path: '/test' } as Request;
    const { res, state } = makeMockResponse();
    const next: NextFunction = () => {};

    handler(makeKnownError('P2034'), req, res, next);

    assert.equal(state.statusCode, 409);
    assert.deepEqual(state.body, {
      success: false,
      code: 'TRANSACTION_CONFLICT',
      message: 'Transaction failed due to a write conflict or deadlock',
      requestId: 'req-p2034',
    });
  });

  it('retries the entire transaction on P2034 within bounded maxRetries and succeeds on recovery', async () => {
    let attempts = 0;
    const fakeTx = {} as Prisma.TransactionClient;
    const fakeDb = {
      async $transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
        attempts++;
        if (attempts < 3) {
          throw makeKnownError('P2034');
        }
        return fn(fakeTx);
      },
    } as unknown as PrismaClient;

    const result = await runWithTransactionRetry(
      fakeDb,
      async () => 'committed',
      { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 5 },
    );

    assert.equal(result, 'committed');
    assert.equal(attempts, 3);
  });

  it('throws 409 TRANSACTION_CONFLICT when P2034 retries are exhausted', async () => {
    let attempts = 0;
    const fakeDb = {
      async $transaction(): Promise<never> {
        attempts++;
        throw makeKnownError('P2034');
      },
    } as unknown as PrismaClient;

    await assert.rejects(
      () =>
        runWithTransactionRetry(fakeDb, async () => 'never', {
          maxRetries: 2,
          baseDelayMs: 1,
          maxDelayMs: 5,
        }),
      (err: unknown) =>
        err instanceof AppError && err.statusCode === 409 && err.code === 'TRANSACTION_CONFLICT',
    );
    assert.equal(attempts, 3);
  });

  it('does not retry P2002, AppError, or uncertain errors as P2034', async () => {
    for (const errToThrow of [
      makeKnownError('P2002', ['reference_key']),
      new AppError(409, 'INSUFFICIENT_STOCK', 'Not enough stock'),
      new Error('Uncertain network timeout after commit'),
    ]) {
      let attempts = 0;
      const fakeDb = {
        async $transaction(): Promise<never> {
          attempts++;
          throw errToThrow;
        },
      } as unknown as PrismaClient;

      await assert.rejects(
        () =>
          runWithTransactionRetry(fakeDb, async () => 'never', {
            maxRetries: 3,
            baseDelayMs: 1,
          }),
        (caught) => caught === errToThrow,
      );
      assert.equal(attempts, 1);
    }
  });

  it('enforces transaction-composable guard rejecting top-level PrismaClient', () => {
    const fakePrismaClient = { $transaction: async () => {} } as unknown as Prisma.TransactionClient;
    assert.throws(
      () => assertComposableTransactionClient(fakePrismaClient),
      /Prisma\.TransactionClient/,
    );

    const fakeTx = {} as Prisma.TransactionClient;
    assert.doesNotThrow(() => assertComposableTransactionClient(fakeTx));
  });

  it('does not treat unrelated P2002 errors as reference_key collisions', async () => {
    let recoveryCalled = false;
    const unrelatedP2002 = makeKnownError('P2002', ['sku']);
    const fakeDb = {
      async $transaction(): Promise<never> {
        throw unrelatedP2002;
      },
    } as unknown as PrismaClient;

    await assert.rejects(
      () =>
        runWithReferenceKeyRecovery(
          fakeDb,
          async () => 'never',
          async () => {
            recoveryCalled = true;
            return null;
          },
        ),
      (err) => err === unrelatedP2002,
    );
    assert.equal(recoveryCalled, false);
  });

  it('rolls back on P2002, recovers via top-level db outside aborted tx, and fails safely if outcome is uncertain (Disposable PostgreSQL)', async () => {
    const baseUrl = new URL(process.env.DATABASE_URL ?? '');
    const dbName = 'ecommerce_tx_conflict_4332_test';
    const testDbUrl = new URL(baseUrl.toString());
    testDbUrl.pathname = `/${dbName}`;
    const pgEnv = { ...process.env, PGPASSWORD: decodeURIComponent(baseUrl.password) };
    const pgHostArgs = [
      '-U',
      decodeURIComponent(baseUrl.username),
      '-h',
      baseUrl.hostname,
      '-p',
      baseUrl.port || '5432',
    ];

    execFileSync(
      PSQL_EXE,
      [...pgHostArgs, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE);`],
      { env: pgEnv, stdio: 'pipe' },
    );
    execFileSync(
      PSQL_EXE,
      [...pgHostArgs, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', `CREATE DATABASE "${dbName}";`],
      { env: pgEnv, stdio: 'pipe' },
    );

    let db: PrismaClient | undefined;
    try {
      execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
        env: { ...process.env, DATABASE_URL: testDbUrl.toString() },
        shell: true,
        stdio: 'pipe',
      });

      db = new PrismaClient({ datasources: { db: { url: testDbUrl.toString() } } });
      await db.$connect();

      const cat = await db.category.create({
        data: { name: 'Tx Cat', slug: `tx-cat-${randomUUID()}` },
      });
      const prod = await db.product.create({
        data: {
          categoryId: cat.id,
          name: 'Tx Prod',
          slug: `tx-prod-${randomUUID()}`,
          basePriceMinor: 1000n,
        },
      });
      const variant = await db.productVariant.create({
        data: {
          productId: prod.id,
          sku: `TX-SKU-${randomUUID()}`,
          title: 'Default',
          priceMinor: 1000n,
        },
      });

      const refKey = `RESTOCK:VARIANT:${variant.id}:op-1`;
      await db.inventoryMovement.create({
        data: {
          variantId: variant.id,
          movementType: 'RESTOCK',
          quantityDelta: 10,
          balanceAfter: 10,
          referenceKey: refKey,
        },
      });

      // Duplicate insert triggers P2002, rolls back variant update, and recovers on top-level db
      const recovered = await runWithReferenceKeyRecovery(
        db,
        async (tx) => {
          assertComposableTransactionClient(tx);
          await tx.productVariant.update({
            where: { id: variant.id },
            data: { stockQuantity: { increment: 10 } },
          });
          return tx.inventoryMovement.create({
            data: {
              variantId: variant.id,
              movementType: 'RESTOCK',
              quantityDelta: 10,
              balanceAfter: 10,
              referenceKey: refKey,
            },
          });
        },
        async (topDb) =>
          topDb.inventoryMovement.findUnique({ where: { referenceKey: refKey } }),
      );

      assert.equal(recovered.referenceKey, refKey);
      const afterVariant = await db.productVariant.findUniqueOrThrow({ where: { id: variant.id } });
      assert.equal(afterVariant.stockQuantity, 0); // Rolled back!

      // If recovery returns null (uncertain outcome), must throw 503 IDEMPOTENCY_OUTCOME_UNCERTAIN
      await assert.rejects(
        () =>
          runWithReferenceKeyRecovery(
            db!,
            async (tx) =>
              tx.inventoryMovement.create({
                data: {
                  variantId: variant.id,
                  movementType: 'RESTOCK',
                  quantityDelta: 10,
                  balanceAfter: 10,
                  referenceKey: refKey,
                },
              }),
            async () => null,
          ),
        (err: unknown) =>
          err instanceof AppError &&
          err.statusCode === 503 &&
          err.code === 'IDEMPOTENCY_OUTCOME_UNCERTAIN',
      );
    } finally {
      await db?.$disconnect();
      execFileSync(
        PSQL_EXE,
        [...pgHostArgs, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE);`],
        { env: pgEnv, stdio: 'pipe' },
      );
    }
  });
});
