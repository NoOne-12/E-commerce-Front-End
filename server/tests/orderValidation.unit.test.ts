import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { Prisma, type PrismaClient } from '@prisma/client';
import { ZodError } from 'zod';
import { AppError } from '../src/middleware/errorHandler.js';
import { executeWithIdempotency } from '../src/services/idempotency.service.js';
import {
  ORDER_NUMBER_REGEX,
  ORDER_NUMBER_SUFFIX_ALPHABET,
  generateOrderNumber,
} from '../src/utils/orderNumber.js';
import {
  adminOrderListQuerySchema,
  checkoutBodySchema,
  codCollectBodySchema,
  orderIdParamsSchema,
  orderLifecycleBodySchema,
  orderListQuerySchema,
} from '../src/utils/orderValidation.js';
import {
  isPrismaUniqueConstraintError,
  runWithTransactionRetry,
} from '../src/utils/transactionRetry.js';

function makeKnownRequestError(code: string, target?: string[] | string): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(`Mock Prisma error ${code}`, {
    code,
    clientVersion: Prisma.prismaVersion.client,
    meta: target !== undefined ? { target } : undefined,
  });
}

describe('Phase 4.3.5.1 Order Numbering, Validation, Retry & Idempotency Hooks', () => {
  describe('generateOrderNumber', () => {
    it('generates ORD-YYYYMMDD-<10-char unambiguous uppercase suffix>', () => {
      const fixedDate = new Date('2026-12-21T20:45:00.000Z');
      const orderNumber = generateOrderNumber(fixedDate);

      assert.match(orderNumber, ORDER_NUMBER_REGEX);
      assert.ok(orderNumber.startsWith('ORD-20261221-'));

      const suffix = orderNumber.slice('ORD-20261221-'.length);
      assert.equal(suffix.length, 10);
      for (const ch of suffix) {
        assert.ok(ORDER_NUMBER_SUFFIX_ALPHABET.includes(ch));
        assert.ok(!['I', 'L', 'O', 'U'].includes(ch));
      }
    });

    it('generates distinct order numbers across repeated calls', () => {
      const fixedDate = new Date('2026-12-21T20:45:00.000Z');
      const generated = new Set<string>();
      for (let i = 0; i < 1000; i++) {
        generated.add(generateOrderNumber(fixedDate));
      }
      assert.equal(generated.size, 1000);
    });
  });

  describe('orderValidation schemas and normalization', () => {
    it('validates checkoutBodySchema and normalizes whitespace & blank optional fields to null', () => {
      const parsed = checkoutBodySchema.parse({
        paymentMethod: 'COD',
        expectedCartVersion: 3,
        shippingAddress: {
          recipientName: '  Jane   Doe  ',
          phone: '  +1   555-0100 ',
          country: '  US ',
          region: '   ',
          city: ' San   Francisco ',
          addressLine1: ' 123   Market   St ',
          addressLine2: '',
          postalCode: '  94105 ',
          notes: '  Leave   at   door  ',
        },
      });

      assert.equal(parsed.paymentMethod, 'COD');
      assert.equal(parsed.expectedCartVersion, 3);
      assert.deepEqual(parsed.shippingAddress, {
        recipientName: 'Jane Doe',
        phone: '+1 555-0100',
        country: 'US',
        region: null,
        city: 'San Francisco',
        addressLine1: '123 Market St',
        addressLine2: null,
        postalCode: '94105',
        notes: 'Leave at door',
      });
    });

    it('accepts omitted optional address fields and omitted expectedCartVersion', () => {
      const parsed = checkoutBodySchema.parse({
        paymentMethod: 'COD',
        shippingAddress: {
          recipientName: 'Jane Doe',
          phone: '0911000000',
          country: 'ET',
          city: 'Addis Ababa',
          addressLine1: 'Bole Road 1',
        },
      });

      assert.equal(parsed.expectedCartVersion, undefined);
      assert.equal(parsed.shippingAddress.region, null);
      assert.equal(parsed.shippingAddress.addressLine2, null);
      assert.equal(parsed.shippingAddress.postalCode, null);
      assert.equal(parsed.shippingAddress.notes, null);
    });

    it('rejects unsupported paymentMethod, unknown fields, and invalid shipping fields', () => {
      assert.throws(
        () =>
          checkoutBodySchema.parse({
            paymentMethod: 'CHAPA',
            shippingAddress: {
              recipientName: 'Jane Doe',
              phone: '0911000000',
              country: 'ET',
              city: 'Addis Ababa',
              addressLine1: 'Bole Road 1',
            },
          }),
        ZodError,
      );

      assert.throws(
        () =>
          checkoutBodySchema.parse({
            paymentMethod: 'COD',
            extraField: true,
            shippingAddress: {
              recipientName: 'Jane Doe',
              phone: '0911000000',
              country: 'ET',
              city: 'Addis Ababa',
              addressLine1: 'Bole Road 1',
            },
          }),
        ZodError,
      );

      assert.throws(
        () =>
          checkoutBodySchema.parse({
            paymentMethod: 'COD',
            shippingAddress: {
              recipientName: '   ',
              phone: '12',
              country: 'E',
              city: 'Addis Ababa',
              addressLine1: 'Bole Road 1',
            },
          }),
        ZodError,
      );
    });

    it('normalizes lifecycle reason and COD collection reference', () => {
      assert.deepEqual(orderLifecycleBodySchema.parse({}), { reason: null });
      assert.deepEqual(orderLifecycleBodySchema.parse({ reason: '   ' }), { reason: null });
      assert.deepEqual(orderLifecycleBodySchema.parse({ reason: '  Customer   requested  ' }), {
        reason: 'Customer requested',
      });

      assert.deepEqual(codCollectBodySchema.parse({}), {
        codCollectionReference: null,
        reason: null,
      });
      assert.deepEqual(
        codCollectBodySchema.parse({
          codCollectionReference: '  RCPT-001   A  ',
          reason: '  Collected   by courier  ',
        }),
        {
          codCollectionReference: 'RCPT-001 A',
          reason: 'Collected by courier',
        },
      );
    });

    it('validates orderId params and order list query date ranges', () => {
      const validId = randomUUID();
      assert.deepEqual(orderIdParamsSchema.parse({ orderId: validId }), { orderId: validId });
      assert.throws(() => orderIdParamsSchema.parse({ orderId: 'not-a-uuid' }), ZodError);

      const query = orderListQuerySchema.parse({
        page: '2',
        limit: '10',
        orderStatus: 'CONFIRMED',
        fromDate: '2026-12-01T00:00:00.000Z',
        toDate: '2026-12-21T23:59:59.000Z',
      });
      assert.equal(query.page, 2);
      assert.equal(query.limit, 10);
      assert.equal(query.orderStatus, 'CONFIRMED');

      assert.throws(
        () =>
          orderListQuerySchema.parse({
            fromDate: '2026-12-22T00:00:00.000Z',
            toDate: '2026-12-21T00:00:00.000Z',
          }),
        ZodError,
      );

      const adminQuery = adminOrderListQuerySchema.parse({
        orderNumber: '  ORD-20261221-ABCDEFGHJK  ',
        paymentMethod: 'COD',
      });
      assert.equal(adminQuery.orderNumber, 'ORD-20261221-ABCDEFGHJK');
      assert.equal(adminQuery.paymentMethod, 'COD');
    });
  });

  describe('runWithTransactionRetry custom retry predicate', () => {
    it('preserves default behavior: retries P2034 and never retries P2002', async () => {
      let txCounter = 0;
      const seenTxIds: number[] = [];

      const mockDb = {
        async $transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
          txCounter += 1;
          const fakeTx = { txId: txCounter } as unknown as Prisma.TransactionClient;
          return fn(fakeTx);
        },
      } as unknown as PrismaClient;

      const result = await runWithTransactionRetry(
        mockDb,
        async (tx) => {
          const id = (tx as unknown as { txId: number }).txId;
          seenTxIds.push(id);
          if (id === 1) {
            throw makeKnownRequestError('P2034');
          }
          return 'ok';
        },
        { baseDelayMs: 0, maxDelayMs: 0 },
      );

      assert.equal(result, 'ok');
      assert.deepEqual(seenTxIds, [1, 2]);

      await assert.rejects(
        () =>
          runWithTransactionRetry(
            mockDb,
            async () => {
              throw makeKnownRequestError('P2002', ['order_number']);
            },
            { baseDelayMs: 0, maxDelayMs: 0 },
          ),
        (err: unknown) => isPrismaUniqueConstraintError(err, 'order_number'),
      );
    });

    it('retries exact predicate match in a fresh transaction and rejects unrelated P2002', async () => {
      let txCounter = 0;
      const seenTxIds: number[] = [];

      const mockDb = {
        async $transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
          txCounter += 1;
          const fakeTx = { txId: txCounter } as unknown as Prisma.TransactionClient;
          return fn(fakeTx);
        },
      } as unknown as PrismaClient;

      const isOrderNumberConflict = (err: unknown) =>
        isPrismaUniqueConstraintError(err, 'order_number') ||
        isPrismaUniqueConstraintError(err, 'orders_order_number_key');

      const result = await runWithTransactionRetry(
        mockDb,
        async (tx) => {
          const id = (tx as unknown as { txId: number }).txId;
          seenTxIds.push(id);
          if (id <= 2) {
            throw makeKnownRequestError('P2002', 'orders_order_number_key');
          }
          return `attempt-${id}`;
        },
        {
          isRetryableTxError: isOrderNumberConflict,
          maxCustomRetries: 3,
          baseDelayMs: 0,
          maxDelayMs: 0,
        },
      );

      assert.equal(result, 'attempt-3');
      assert.deepEqual(seenTxIds, [1, 2, 3]);

      // Unrelated P2002 must not be retried
      let unrelatedCalls = 0;
      await assert.rejects(
        () =>
          runWithTransactionRetry(
            mockDb,
            async () => {
              unrelatedCalls += 1;
              throw makeKnownRequestError('P2002', ['user_id', 'idempotency_key']);
            },
            {
              isRetryableTxError: isOrderNumberConflict,
              maxCustomRetries: 3,
              baseDelayMs: 0,
              maxDelayMs: 0,
            },
          ),
        (err: unknown) => isPrismaUniqueConstraintError(err, 'user_id'),
      );
      assert.equal(unrelatedCalls, 1);
    });
  });

  describe('executeWithIdempotency orderId hook & lease fencing', () => {
    function createMockIdempotencyDb(options: { completedRows?: Array<{ id: string }> } = {}) {
      const leaseId = randomUUID();
      const userId = randomUUID();
      const capturedUpdateValues: unknown[][] = [];
      let markFailedCalls = 0;

      const mockDb = {
        async $transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
          const fakeTx = {
            async $queryRaw(_strings: TemplateStringsArray, ...values: unknown[]) {
              // First $transaction is Tx1 reservation INSERT; second is Tx2 fenced COMPLETED UPDATE
              if (capturedUpdateValues.length === 0 && values.includes(userId)) {
                return [
                  {
                    id: leaseId,
                    user_id: userId,
                    scope: 'ORDER_CHECKOUT',
                    idempotency_key: 'idem-1',
                    request_hash: 'hash-1',
                    status: 'IN_PROGRESS',
                    lease_token: 'lease-tok-1',
                    lease_version: 1,
                    response_status_code: null,
                    response_body: null,
                  },
                ];
              }
              capturedUpdateValues.push(values);
              return options.completedRows ?? [{ id: leaseId }];
            },
          } as unknown as Prisma.TransactionClient;

          return fn(fakeTx);
        },
        async $executeRaw() {
          markFailedCalls += 1;
          return 1;
        },
      } as unknown as PrismaClient;

      return {
        mockDb,
        userId,
        leaseId,
        capturedUpdateValues,
        getMarkFailedCalls: () => markFailedCalls,
      };
    }

    it('leaves orderId NULL when caller omits orderId (CART_ADD_ITEM / CART_MERGE compatibility)', async () => {
      const { mockDb, userId, capturedUpdateValues } = createMockIdempotencyDb();

      const res = await executeWithIdempotency(
        {
          userId,
          scope: 'CART_ADD_ITEM',
          idempotencyKey: 'idem-1',
          requestHash: 'hash-1',
          executeInTx: async () => ({
            statusCode: 201,
            body: { ok: true },
          }),
        },
        mockDb,
      );

      assert.equal(res.replayed, false);
      assert.equal(res.statusCode, 201);
      assert.equal(capturedUpdateValues.length, 1);
      // First interpolated value in fenced COMPLETED UPDATE is validatedOrderId
      assert.equal(capturedUpdateValues[0][0], null);
    });

    it('persists valid UUID orderId in the fenced COMPLETED update', async () => {
      const { mockDb, userId, capturedUpdateValues } = createMockIdempotencyDb();
      const orderId = randomUUID();

      const res = await executeWithIdempotency(
        {
          userId,
          scope: 'ORDER_CHECKOUT',
          idempotencyKey: 'idem-1',
          requestHash: 'hash-1',
          executeInTx: async () => ({
            statusCode: 201,
            orderId,
            body: { orderId },
          }),
        },
        mockDb,
      );

      assert.equal(res.statusCode, 201);
      assert.equal(capturedUpdateValues.length, 1);
      assert.equal(capturedUpdateValues[0][0], orderId);
    });

    it('rejects non-UUID orderId and marks lease FAILED', async () => {
      const { mockDb, userId, capturedUpdateValues, getMarkFailedCalls } = createMockIdempotencyDb();

      await assert.rejects(
        () =>
          executeWithIdempotency(
            {
              userId,
              scope: 'ORDER_CHECKOUT',
              idempotencyKey: 'idem-1',
              requestHash: 'hash-1',
              executeInTx: async () => ({
                statusCode: 201,
                orderId: 'not-a-uuid',
                body: { ok: false },
              }),
            },
            mockDb,
          ),
        ZodError,
      );

      assert.equal(capturedUpdateValues.length, 0);
      assert.equal(getMarkFailedCalls(), 1);
    });

    it('throws IDEMPOTENCY_LEASE_LOST and does not mark FAILED when fenced update matches 0 rows', async () => {
      const { mockDb, userId, getMarkFailedCalls } = createMockIdempotencyDb({ completedRows: [] });
      const orderId = randomUUID();

      await assert.rejects(
        () =>
          executeWithIdempotency(
            {
              userId,
              scope: 'ORDER_CHECKOUT',
              idempotencyKey: 'idem-1',
              requestHash: 'hash-1',
              executeInTx: async () => ({
                statusCode: 201,
                orderId,
                body: { orderId },
              }),
            },
            mockDb,
          ),
        (err: unknown) => err instanceof AppError && err.code === 'IDEMPOTENCY_LEASE_LOST',
      );

      assert.equal(getMarkFailedCalls(), 0);
    });
  });
});
