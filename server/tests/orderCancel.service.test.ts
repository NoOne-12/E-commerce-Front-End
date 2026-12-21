import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { after, before, describe, it } from 'node:test';
import { Prisma, PrismaClient } from '@prisma/client';
import { AppError } from '../src/middleware/errorHandler.js';
import { checkoutCodOrder } from '../src/services/checkout.service.js';
import { addCustomerCartItem } from '../src/services/customerCart.service.js';
import { restockVariant } from '../src/services/inventory.service.js';
import {
  ORDER_CANCEL_CUSTOMER_SCOPE,
  cancelCustomerOrder,
} from '../src/services/orderLifecycle.service.js';
import type { NormalizedShippingAddress } from '../src/utils/orderValidation.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const EXPECTED_TEST_DB = 'ecommerce_order_cancel_4353_test';

function buildSafeTestDbConfig() {
  const rawUrl = process.env.DATABASE_URL;
  if (!rawUrl) throw new Error('DATABASE_URL is required');
  const parsed = new URL(rawUrl);
  if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
    throw new Error(`Refusing non-local host: ${parsed.hostname}`);
  }
  if (EXPECTED_TEST_DB === 'ecommerce_dev' || !/^ecommerce_[a-z0-9_]+_test$/.test(EXPECTED_TEST_DB)) {
    throw new Error(`Unsafe disposable database name: ${EXPECTED_TEST_DB}`);
  }
  const testDbUrl = new URL(parsed.toString());
  testDbUrl.pathname = `/${EXPECTED_TEST_DB}`;
  return {
    testDbName: EXPECTED_TEST_DB,
    testDbUrl,
    pgEnv: { ...process.env, PGPASSWORD: decodeURIComponent(parsed.password) },
    pgHostArgs: ['-U', decodeURIComponent(parsed.username), '-h', parsed.hostname, '-p', parsed.port || '5432'],
  };
}

const dbConfig = buildSafeTestDbConfig();

function runPsql(dbName: string, sql: string): void {
  if (!/^[a-z0-9_]+$/.test(dbName) || dbName === 'ecommerce_dev') {
    throw new Error(`Refusing psql on disallowed database: ${dbName}`);
  }
  execFileSync(
    PSQL_EXE,
    [...dbConfig.pgHostArgs, '-d', dbName, '-v', 'ON_ERROR_STOP=1', '-c', sql],
    { env: dbConfig.pgEnv, stdio: 'pipe' },
  );
}

const defaultAddress: NormalizedShippingAddress = {
  recipientName: 'Jane Doe',
  phone: '+1-555-0100',
  country: 'US',
  region: 'CA',
  city: 'San Francisco',
  addressLine1: '123 Market St',
  addressLine2: null,
  postalCode: '94105',
  notes: null,
};

describe('Phase 4.3.5.3-A Customer Order Cancellation Service (Disposable PostgreSQL)', () => {
  let db: PrismaClient;
  let adminId = '';
  let productId = '';

  before(async () => {
    runPsql('postgres', `DROP DATABASE IF EXISTS ${dbConfig.testDbName} WITH (FORCE);`);
    runPsql('postgres', `CREATE DATABASE ${dbConfig.testDbName};`);

    const require = createRequire(import.meta.url);
    const prismaCliPath = require.resolve('prisma/build/index.js');
    execFileSync(process.execPath, [prismaCliPath, 'migrate', 'deploy'], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: dbConfig.testDbUrl.toString() },
      stdio: 'pipe',
    });

    db = new PrismaClient({ datasources: { db: { url: dbConfig.testDbUrl.toString() } } });
    await db.$connect();

    const admin = await db.user.create({
      data: { email: 'admin-oc@test.local', passwordHash: 'hash', fullName: 'Admin', role: 'ADMIN' },
    });
    adminId = admin.id;

    await db.storeConfig.upsert({
      where: { id: 'default' },
      create: {
        id: 'default',
        defaultCurrencyCode: 'USD',
        defaultCurrencyExponent: 2,
        flatShippingFeeMinor: 500n,
        codEnabled: true,
        taxRateBps: 0,
      },
      update: {},
    });

    const cat = await db.category.create({
      data: { name: 'Cat', slug: `cat-${randomUUID().slice(0, 8)}`, isActive: true },
    });
    const prod = await db.product.create({
      data: {
        categoryId: cat.id,
        name: 'Prod',
        slug: `prod-${randomUUID().slice(0, 8)}`,
        basePriceMinor: 1500n,
        isActive: true,
      },
    });
    productId = prod.id;
  });

  after(async () => {
    await db?.$disconnect();
    runPsql('postgres', `DROP DATABASE IF EXISTS ${dbConfig.testDbName} WITH (FORCE);`);
  });

  async function createCustomer(tag: string) {
    return db.user.create({
      data: { email: `oc-${tag}-${randomUUID().slice(0, 6)}@test.local`, passwordHash: 'hash', fullName: 'Buyer', role: 'CUSTOMER' },
    });
  }

  async function createVariant(stock: number) {
    const v = await db.productVariant.create({
      data: { productId, sku: `SKU-${randomUUID().slice(0, 8)}`, title: 'M', priceMinor: 1500n, isActive: true },
    });
    if (stock > 0) {
      await restockVariant(
        { variantId: v.id, quantity: stock, operationId: `init-${randomUUID()}`, reason: 'Init' },
        { actorId: adminId, requestId: `req-${randomUUID()}` },
        db,
      );
    }
    return v.id;
  }

  it('cancels multi-item CONFIRMED order, releases inventory, records history, and replays COMPLETED idempotently', async () => {
    const cust = await createCustomer('happy');
    const v1 = await createVariant(10);
    const v2 = await createVariant(6);

    await addCustomerCartItem({ userId: cust.id, variantId: v1, quantity: 3, idempotencyKey: `a1-${randomUUID()}` }, db);
    await addCustomerCartItem({ userId: cust.id, variantId: v2, quantity: 2, idempotencyKey: `a2-${randomUUID()}` }, db);
    const created = await checkoutCodOrder(
      { userId: cust.id, idempotencyKey: `chk-${randomUUID()}`, paymentMethod: 'COD', shippingAddress: defaultAddress },
      db,
    );

    const cancelKey = `cancel-${randomUUID()}`;
    const res = await cancelCustomerOrder(
      { userId: cust.id, orderId: created.order.id, idempotencyKey: cancelKey, reason: '  Changed   my mind  ' },
      db,
    );

    assert.equal(res.replayed, false);
    assert.equal(res.statusCode, 200);
    assert.equal(res.order.orderStatus, 'CANCELLED');
    assert.ok(res.order.cancelledAt !== null);
    assert.equal(res.order.statusHistory.length, 2);
    assert.equal(res.order.statusHistory[1].fromStatus, 'CONFIRMED');
    assert.equal(res.order.statusHistory[1].toStatus, 'CANCELLED');
    assert.equal(res.order.statusHistory[1].reason, 'Changed my mind');

    const [v1After, v2After] = await Promise.all([
      db.productVariant.findUniqueOrThrow({ where: { id: v1 } }),
      db.productVariant.findUniqueOrThrow({ where: { id: v2 } }),
    ]);
    assert.equal(v1After.stockQuantity, 10);
    assert.equal(v1After.reservedQuantity, 0);
    assert.equal(v2After.stockQuantity, 6);
    assert.equal(v2After.reservedQuantity, 0);

    const releaseMovements = await db.inventoryMovement.findMany({
      where: { orderId: created.order.id, movementType: 'RELEASE' },
    });
    assert.equal(releaseMovements.length, 2);

    // Same key + same normalized reason replays 200 even though order is now CANCELLED
    const replay = await cancelCustomerOrder(
      { userId: cust.id, orderId: created.order.id, idempotencyKey: cancelKey, reason: 'Changed my mind' },
      db,
    );
    assert.equal(replay.replayed, true);
    assert.equal(replay.order.orderStatus, 'CANCELLED');
    assert.equal(
      await db.inventoryMovement.count({ where: { orderId: created.order.id, movementType: 'RELEASE' } }),
      2,
    );

    // Same key + different reason -> 409 IDEMPOTENCY_CONFLICT
    await assert.rejects(
      () => cancelCustomerOrder({ userId: cust.id, orderId: created.order.id, idempotencyKey: cancelKey, reason: 'Different' }, db),
      (err: unknown) => err instanceof AppError && err.code === 'IDEMPOTENCY_CONFLICT',
    );

    // New key on already-cancelled order -> 409 INVALID_ORDER_TRANSITION
    await assert.rejects(
      () => cancelCustomerOrder({ userId: cust.id, orderId: created.order.id, idempotencyKey: `new-${randomUUID()}` }, db),
      (err: unknown) => err instanceof AppError && err.code === 'INVALID_ORDER_TRANSITION',
    );
  });

  it('allows cancellation from PENDING_PAYMENT and rejects PROCESSING, SHIPPED, DELIVERED, and cross-customer access', async () => {
    const cust = await createCustomer('statuses');
    const otherCust = await createCustomer('other');
    const v1 = await createVariant(10);

    await addCustomerCartItem({ userId: cust.id, variantId: v1, quantity: 1, idempotencyKey: `a1-${randomUUID()}` }, db);
    const pendingOrder = await checkoutCodOrder(
      { userId: cust.id, idempotencyKey: `chk1-${randomUUID()}`, paymentMethod: 'COD', shippingAddress: defaultAddress },
      db,
    );
    await db.order.update({ where: { id: pendingOrder.order.id }, data: { orderStatus: 'PENDING_PAYMENT' } });

    // Cross-customer -> 404
    await assert.rejects(
      () => cancelCustomerOrder({ userId: otherCust.id, orderId: pendingOrder.order.id, idempotencyKey: `x-${randomUUID()}` }, db),
      (err: unknown) => err instanceof AppError && err.code === 'ORDER_NOT_FOUND' && err.statusCode === 404,
    );

    // PENDING_PAYMENT -> CANCELLED succeeds
    const cancelledPending = await cancelCustomerOrder(
      { userId: cust.id, orderId: pendingOrder.order.id, idempotencyKey: `cp-${randomUUID()}` },
      db,
    );
    assert.equal(cancelledPending.order.orderStatus, 'CANCELLED');
    assert.equal(cancelledPending.order.statusHistory[1].fromStatus, 'PENDING_PAYMENT');

    // PROCESSING, SHIPPED, DELIVERED -> 409 INVALID_ORDER_TRANSITION
    for (const status of ['PROCESSING', 'SHIPPED', 'DELIVERED'] as const) {
      await addCustomerCartItem({ userId: cust.id, variantId: v1, quantity: 1, idempotencyKey: `as-${status}-${randomUUID()}` }, db);
      const ord = await checkoutCodOrder(
        { userId: cust.id, idempotencyKey: `chks-${status}-${randomUUID()}`, paymentMethod: 'COD', shippingAddress: defaultAddress },
        db,
      );
      await db.order.update({ where: { id: ord.order.id }, data: { orderStatus: status } });

      await assert.rejects(
        () => cancelCustomerOrder({ userId: cust.id, orderId: ord.order.id, idempotencyKey: `cs-${status}-${randomUUID()}` }, db),
        (err: unknown) => err instanceof AppError && err.code === 'INVALID_ORDER_TRANSITION',
      );
    }
  });

  it('rejects empty OrderItems (ORDER_ITEMS_MISSING) and NULL variantId (UNSUPPORTED_LEGACY_ORDER_ITEM) with full rollback', async () => {
    const cust = await createCustomer('legacy');
    const emptyOrder = await db.order.create({
      data: {
        orderNumber: `ORD-TEST-${randomUUID().slice(0, 8)}`,
        userId: cust.id,
        idempotencyKey: `emp-${randomUUID()}`,
        orderStatus: 'CONFIRMED',
        paymentStatus: 'UNPAID',
        paymentMethod: 'COD',
        subtotalMinor: 1000n,
        totalMinor: 1000n,
        shippingRecipientName: 'Jane',
        shippingPhone: '0911000000',
        shippingCountry: 'US',
        shippingCity: 'SF',
        shippingAddressLine1: '123 St',
      },
    });

    await assert.rejects(
      () => cancelCustomerOrder({ userId: cust.id, orderId: emptyOrder.id, idempotencyKey: `ce-${randomUUID()}` }, db),
      (err: unknown) => err instanceof AppError && err.code === 'ORDER_ITEMS_MISSING',
    );

    const nullVarOrder = await db.order.create({
      data: {
        orderNumber: `ORD-TEST-${randomUUID().slice(0, 8)}`,
        userId: cust.id,
        idempotencyKey: `nv-${randomUUID()}`,
        orderStatus: 'CONFIRMED',
        paymentStatus: 'UNPAID',
        paymentMethod: 'COD',
        subtotalMinor: 1000n,
        totalMinor: 1000n,
        shippingRecipientName: 'Jane',
        shippingPhone: '0911000000',
        shippingCountry: 'US',
        shippingCity: 'SF',
        shippingAddressLine1: '123 St',
        items: {
          create: {
            productId,
            variantId: null,
            productNameSnapshot: 'Legacy Prod',
            quantity: 1,
            unitPriceMinor: 1000n,
            lineTotalMinor: 1000n,
          },
        },
      },
    });

    await assert.rejects(
      () => cancelCustomerOrder({ userId: cust.id, orderId: nullVarOrder.id, idempotencyKey: `cnv-${randomUUID()}` }, db),
      (err: unknown) => err instanceof AppError && err.code === 'UNSUPPORTED_LEGACY_ORDER_ITEM',
    );

    const stillConfirmed = await db.order.findUniqueOrThrow({ where: { id: nullVarOrder.id } });
    assert.equal(stillConfirmed.orderStatus, 'CONFIRMED');
  });

  it('rolls back on post-release failure and prevents duplicate execution on FAILED lease retry after uncertain commit', async () => {
    const cust = await createCustomer('recovery');
    const v1 = await createVariant(5);

    await addCustomerCartItem({ userId: cust.id, variantId: v1, quantity: 2, idempotencyKey: `a-${randomUUID()}` }, db);
    const ord = await checkoutCodOrder(
      { userId: cust.id, idempotencyKey: `chk-${randomUUID()}`, paymentMethod: 'COD', shippingAddress: defaultAddress },
      db,
    );

    const cancelKey = `fail-${randomUUID()}`;
    await assert.rejects(
      () =>
        cancelCustomerOrder(
          { userId: cust.id, orderId: ord.order.id, idempotencyKey: cancelKey },
          db,
          {
            onBeforeCompletion: async () => {
              throw new Error('Simulated failure after RELEASE');
            },
          },
        ),
      /Simulated failure/,
    );

    // Rolled back completely
    const vAfterFail = await db.productVariant.findUniqueOrThrow({ where: { id: v1 } });
    assert.equal(vAfterFail.reservedQuantity, 2);
    assert.equal(await db.inventoryMovement.count({ where: { orderId: ord.order.id, movementType: 'RELEASE' } }), 0);

    // Retry same key takes over FAILED lease and succeeds cleanly
    const recovered = await cancelCustomerOrder(
      { userId: cust.id, orderId: ord.order.id, idempotencyKey: cancelKey },
      db,
    );
    assert.equal(recovered.order.orderStatus, 'CANCELLED');
    assert.equal(await db.inventoryMovement.count({ where: { orderId: ord.order.id, movementType: 'RELEASE' } }), 1);

    // Simulate a FAILED lease after Order was already CANCELLED -> must NOT execute releaseInventoryForOrder again
    await db.idempotencyRecord.update({
      where: {
        userId_scope_idempotencyKey: {
          userId: cust.id,
          scope: ORDER_CANCEL_CUSTOMER_SCOPE,
          idempotencyKey: cancelKey,
        },
      },
      data: {
        status: 'FAILED',
        responseStatusCode: null,
        responseBody: Prisma.JsonNull,
      },
    });

    await assert.rejects(
      () => cancelCustomerOrder({ userId: cust.id, orderId: ord.order.id, idempotencyKey: cancelKey }, db),
      (err: unknown) => err instanceof AppError && err.code === 'INVALID_ORDER_TRANSITION',
    );
    assert.equal(await db.inventoryMovement.count({ where: { orderId: ord.order.id, movementType: 'RELEASE' } }), 1);
  });
});
