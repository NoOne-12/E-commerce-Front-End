import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { after, before, describe, it } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { AppError } from '../src/middleware/errorHandler.js';
import { checkoutCodOrder } from '../src/services/checkout.service.js';
import { addCustomerCartItem } from '../src/services/customerCart.service.js';
import { deductInventoryForOrder, restockVariant } from '../src/services/inventory.service.js';
import { cancelCustomerOrder } from '../src/services/orderLifecycle.service.js';
import type { NormalizedShippingAddress } from '../src/utils/orderValidation.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const EXPECTED_TEST_DB = 'ecommerce_order_cancel_4353_conc_test';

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

async function waitForLockWaiter(observerDb: PrismaClient, dbName: string): Promise<void> {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const rows = await observerDb.$queryRaw<Array<{ cnt: number }>>`
      SELECT COUNT(*)::int AS cnt
      FROM pg_stat_activity
      WHERE datname = ${dbName}
        AND wait_event_type = 'Lock'
        AND pid <> pg_backend_pid()
    `;
    if ((rows[0]?.cnt ?? 0) > 0) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('Timed out waiting for PostgreSQL lock waiter');
}

function createGate() {
  let resolveGate!: () => void;
  const promise = new Promise<void>((resolve) => {
    resolveGate = resolve;
  });
  return { promise, release: resolveGate };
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

describe('Phase 4.3.5.3-A Customer Order Cancellation Concurrency (Disposable PostgreSQL)', () => {
  let dbA: PrismaClient;
  let dbB: PrismaClient;
  let dbObserver: PrismaClient;
  let adminId = '';
  let variantId = '';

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

    dbA = new PrismaClient({ datasources: { db: { url: dbConfig.testDbUrl.toString() } } });
    dbB = new PrismaClient({ datasources: { db: { url: dbConfig.testDbUrl.toString() } } });
    dbObserver = new PrismaClient({ datasources: { db: { url: dbConfig.testDbUrl.toString() } } });
    await Promise.all([dbA.$connect(), dbB.$connect(), dbObserver.$connect()]);

    const admin = await dbA.user.create({
      data: { email: 'admin-occ@test.local', passwordHash: 'hash', fullName: 'Admin', role: 'ADMIN' },
    });
    adminId = admin.id;

    await dbA.storeConfig.upsert({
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

    const cat = await dbA.category.create({
      data: { name: 'Cat', slug: `cat-${randomUUID().slice(0, 8)}`, isActive: true },
    });
    const prod = await dbA.product.create({
      data: {
        categoryId: cat.id,
        name: 'Prod',
        slug: `prod-${randomUUID().slice(0, 8)}`,
        basePriceMinor: 1500n,
        isActive: true,
      },
    });
    const v = await dbA.productVariant.create({
      data: { productId: prod.id, sku: `SKU-${randomUUID().slice(0, 8)}`, title: 'M', priceMinor: 1500n, isActive: true },
    });
    variantId = v.id;

    await restockVariant(
      { variantId, quantity: 30, operationId: `init-${randomUUID()}`, reason: 'Init' },
      { actorId: adminId, requestId: `req-${randomUUID()}` },
      dbA,
    );
  });

  after(async () => {
    await Promise.all([dbA?.$disconnect(), dbB?.$disconnect(), dbObserver?.$disconnect()]);
    runPsql('postgres', `DROP DATABASE IF EXISTS ${dbConfig.testDbName} WITH (FORCE);`);
  });

  async function placeOrder(qty = 2) {
    const cust = await dbA.user.create({
      data: { email: `occ-${randomUUID().slice(0, 6)}@test.local`, passwordHash: 'hash', fullName: 'Buyer', role: 'CUSTOMER' },
    });
    await addCustomerCartItem({ userId: cust.id, variantId, quantity: qty, idempotencyKey: `a-${randomUUID()}` }, dbA);
    const res = await checkoutCodOrder(
      { userId: cust.id, idempotencyKey: `chk-${randomUUID()}`, paymentMethod: 'COD', shippingAddress: defaultAddress },
      dbA,
    );
    return { userId: cust.id, orderId: res.order.id };
  }

  it('handles same-key concurrent cancellation (IN_PROGRESS -> COMPLETED replay) and different-key concurrent cancellation', async () => {
    // 1. Same-key concurrent cancellation
    const { userId, orderId } = await placeOrder(2);
    const sameKey = `same-${randomUUID()}`;
    const gateIn = createGate();
    const gateOut = createGate();

    const pA = cancelCustomerOrder({ userId, orderId, idempotencyKey: sameKey }, dbA, {
      onBeforeCompletion: async () => {
        gateIn.release();
        await gateOut.promise;
      },
    });
    await gateIn.promise;

    await assert.rejects(
      () => cancelCustomerOrder({ userId, orderId, idempotencyKey: sameKey }, dbB),
      (err: unknown) => err instanceof AppError && err.code === 'IDEMPOTENCY_IN_PROGRESS',
    );

    gateOut.release();
    const resA = await pA;
    assert.equal(resA.replayed, false);
    assert.equal(resA.order.orderStatus, 'CANCELLED');

    const replayB = await cancelCustomerOrder({ userId, orderId, idempotencyKey: sameKey }, dbB);
    assert.equal(replayB.replayed, true);
    assert.equal(replayB.order.id, orderId);

    // 2. Different-key concurrent cancellation serialized on orders FOR UPDATE
    const { userId: u2, orderId: o2 } = await placeOrder(2);
    const gate2In = createGate();
    const gate2Out = createGate();

    const winP = cancelCustomerOrder({ userId: u2, orderId: o2, idempotencyKey: `k1-${randomUUID()}` }, dbA, {
      onAfterOrderLock: async () => {
        gate2In.release();
        await gate2Out.promise;
      },
    });
    await gate2In.promise;

    const loseP = cancelCustomerOrder({ userId: u2, orderId: o2, idempotencyKey: `k2-${randomUUID()}` }, dbB).catch(
      (err: unknown) => err,
    );
    await waitForLockWaiter(dbObserver, dbConfig.testDbName);
    gate2Out.release();

    const [winRes, loseRes] = await Promise.all([winP, loseP]);
    assert.equal(winRes.order.orderStatus, 'CANCELLED');
    assert.ok(loseRes instanceof AppError && loseRes.code === 'INVALID_ORDER_TRANSITION');
    assert.equal(await dbObserver.inventoryMovement.count({ where: { orderId: o2, movementType: 'RELEASE' } }), 1);
  });

  it('serializes cancellation vs PROCESSING and cancellation vs SHIPPED transitions in both directions', async () => {
    // 1. Cancel wins vs PROCESSING transition
    const { userId: u1, orderId: o1 } = await placeOrder(2);
    const g1In = createGate();
    const g1Out = createGate();

    const cancelWin = cancelCustomerOrder({ userId: u1, orderId: o1, idempotencyKey: `cw-${randomUUID()}` }, dbA, {
      onAfterOrderLock: async () => {
        g1In.release();
        await g1Out.promise;
      },
    });
    await g1In.promise;

    const processLose = dbB.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ order_status: string }>>`
        SELECT order_status FROM orders WHERE id = ${o1}::uuid FOR UPDATE
      `;
      if (rows[0]?.order_status !== 'CONFIRMED') {
        throw new AppError(409, 'INVALID_ORDER_TRANSITION', 'Already cancelled');
      }
      await tx.$executeRaw`UPDATE orders SET order_status = 'PROCESSING'::"OrderStatus" WHERE id = ${o1}::uuid`;
    }).catch((err: unknown) => err);

    await waitForLockWaiter(dbObserver, dbConfig.testDbName);
    g1Out.release();

    const [c1, p1] = await Promise.all([cancelWin, processLose]);
    assert.equal(c1.order.orderStatus, 'CANCELLED');
    assert.ok(p1 instanceof AppError && p1.code === 'INVALID_ORDER_TRANSITION');

    // 2. SHIPPED wins vs Cancel
    const { userId: u2, orderId: o2 } = await placeOrder(2);
    await dbA.order.update({ where: { id: o2 }, data: { orderStatus: 'PROCESSING' } });

    const g2In = createGate();
    const g2Out = createGate();

    const shipWin = dbA.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${o2}::uuid FOR UPDATE`;
      g2In.release();
      await g2Out.promise;
      await deductInventoryForOrder(tx, {
        orderId: o2,
        items: [{ variantId, quantity: 2 }],
        performedById: adminId,
        reason: 'Shipped',
      });
      await tx.$executeRaw`UPDATE orders SET order_status = 'SHIPPED'::"OrderStatus" WHERE id = ${o2}::uuid`;
    });

    await g2In.promise;

    const cancelLose = cancelCustomerOrder(
      { userId: u2, orderId: o2, idempotencyKey: `cl-${randomUUID()}` },
      dbB,
    ).catch((err: unknown) => err);

    await waitForLockWaiter(dbObserver, dbConfig.testDbName);
    g2Out.release();

    const [, cancelLoseRes] = await Promise.all([shipWin, cancelLose]);
    assert.ok(cancelLoseRes instanceof AppError && cancelLoseRes.code === 'INVALID_ORDER_TRANSITION');

    assert.equal(await dbObserver.inventoryMovement.count({ where: { orderId: o2, movementType: 'DEDUCT' } }), 1);
    assert.equal(await dbObserver.inventoryMovement.count({ where: { orderId: o2, movementType: 'RELEASE' } }), 0);
  });
});
