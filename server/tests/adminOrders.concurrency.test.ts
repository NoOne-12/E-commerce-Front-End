import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { after, before, describe, it } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { AppError } from '../src/middleware/errorHandler.js';
import { updateProduct } from '../src/services/catalog.service.js';
import { checkoutCodOrder } from '../src/services/checkout.service.js';
import { addCustomerCartItem } from '../src/services/customerCart.service.js';
import { restockVariant } from '../src/services/inventory.service.js';
import {
  adminCancelOrder,
  adminConfirmCodCollection,
  adminDeliverOrder,
  adminProcessOrder,
  adminShipOrder,
  cancelCustomerOrder,
} from '../src/services/orderLifecycle.service.js';
import type { NormalizedShippingAddress } from '../src/utils/orderValidation.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const EXPECTED_TEST_DB = 'ecommerce_admin_orders_4354_conc_test';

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

describe('Phase 4.3.5.4-A Admin Order Lifecycle Concurrency (Disposable PostgreSQL)', () => {
  let dbA: PrismaClient;
  let dbB: PrismaClient;
  let dbObserver: PrismaClient;
  let adminId = '';
  let productId = '';
  let variantId = '';

  const auditCtx = () => ({
    actorId: adminId,
    ipAddress: '127.0.0.1',
    userAgent: 'conc-test',
    requestId: `req-${randomUUID()}`,
  });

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
      data: { email: 'admin-conc4354@test.local', passwordHash: 'hash', fullName: 'Admin', role: 'ADMIN' },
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
      data: { categoryId: cat.id, name: 'Prod', slug: `prod-${randomUUID().slice(0, 8)}`, basePriceMinor: 2000n, isActive: true },
    });
    productId = prod.id;
    const v = await dbA.productVariant.create({
      data: { productId, sku: `SKU-${randomUUID().slice(0, 8)}`, title: 'L', priceMinor: 2000n, isActive: true },
    });
    variantId = v.id;

    await restockVariant(
      { variantId, quantity: 50, operationId: `init-${randomUUID()}`, reason: 'Init' },
      auditCtx(),
      dbA,
    );
  });

  after(async () => {
    await Promise.all([dbA?.$disconnect(), dbB?.$disconnect(), dbObserver?.$disconnect()]);
    runPsql('postgres', `DROP DATABASE IF EXISTS ${dbConfig.testDbName} WITH (FORCE);`);
  });

  async function placeOrder(qty = 2) {
    const cust = await dbA.user.create({
      data: { email: `cc-${randomUUID().slice(0, 6)}@test.local`, passwordHash: 'hash', fullName: 'Buyer', role: 'CUSTOMER' },
    });
    await addCustomerCartItem({ userId: cust.id, variantId, quantity: qty, idempotencyKey: `a-${randomUUID()}` }, dbA);
    const res = await checkoutCodOrder(
      { userId: cust.id, idempotencyKey: `chk-${randomUUID()}`, paymentMethod: 'COD', shippingAddress: defaultAddress },
      dbA,
    );
    return { userId: cust.id, orderId: res.order.id };
  }

  it('serializes customer cancel vs admin cancel and admin cancel vs admin ship on orders FOR UPDATE', async () => {
    // 1. Customer cancel vs Admin cancel
    const { userId, orderId: o1 } = await placeOrder(2);
    const g1In = createGate();
    const g1Out = createGate();

    const custWin = cancelCustomerOrder({ userId, orderId: o1, idempotencyKey: `cc1-${randomUUID()}` }, dbA, {
      onAfterOrderLock: async () => {
        g1In.release();
        await g1Out.promise;
      },
    });
    await g1In.promise;

    const admLose = adminCancelOrder(
      { orderId: o1, idempotencyKey: `ac1-${randomUUID()}`, auditContext: auditCtx() },
      dbB,
    ).catch((err: unknown) => err);

    await waitForLockWaiter(dbObserver, dbConfig.testDbName);
    g1Out.release();

    const [cw, al] = await Promise.all([custWin, admLose]);
    assert.equal(cw.order.orderStatus, 'CANCELLED');
    assert.ok(al instanceof AppError && al.code === 'INVALID_ORDER_TRANSITION');
    assert.equal(await dbObserver.inventoryMovement.count({ where: { orderId: o1, movementType: 'RELEASE' } }), 1);

    // 2. Admin cancel vs Admin ship (on PROCESSING)
    const { orderId: o2 } = await placeOrder(2);
    await adminProcessOrder({ orderId: o2, idempotencyKey: `p2-${randomUUID()}`, auditContext: auditCtx() }, dbA);

    const g2In = createGate();
    const g2Out = createGate();
    const shipWin = adminShipOrder(
      { orderId: o2, idempotencyKey: `s2-${randomUUID()}`, auditContext: auditCtx() },
      dbA,
      {
        onAfterOrderLock: async () => {
          g2In.release();
          await g2Out.promise;
        },
      },
    );
    await g2In.promise;

    const cancelLose = adminCancelOrder(
      { orderId: o2, idempotencyKey: `c2-${randomUUID()}`, auditContext: auditCtx() },
      dbB,
    ).catch((err: unknown) => err);

    await waitForLockWaiter(dbObserver, dbConfig.testDbName);
    g2Out.release();

    const [sw, cl] = await Promise.all([shipWin, cancelLose]);
    assert.equal(sw.order.orderStatus, 'SHIPPED');
    assert.ok(cl instanceof AppError && cl.code === 'INVALID_ORDER_TRANSITION');
    assert.equal(await dbObserver.inventoryMovement.count({ where: { orderId: o2, movementType: 'DEDUCT' } }), 1);
    assert.equal(await dbObserver.inventoryMovement.count({ where: { orderId: o2, movementType: 'RELEASE' } }), 0);
  });

  it('handles duplicate COD collection races (same key & different key) and catalog update vs shipping without deadlock', async () => {
    const { orderId } = await placeOrder(2);
    await adminProcessOrder({ orderId, idempotencyKey: `p-${randomUUID()}`, auditContext: auditCtx() }, dbA);

    // 1. Admin ship vs catalog updateProduct concurrently (must not deadlock, soldCount preserved)
    const soldBefore = (await dbObserver.product.findUniqueOrThrow({ where: { id: productId } })).soldCount;
    const gShipIn = createGate();
    const gShipOut = createGate();

    const shipP = adminShipOrder(
      { orderId, idempotencyKey: `s-${randomUUID()}`, auditContext: auditCtx() },
      dbA,
      {
        onBeforeCompletion: async () => {
          gShipIn.release();
          await gShipOut.promise;
        },
      },
    );
    await gShipIn.promise;

    const catalogUpdateP = updateProduct(
      productId,
      { brand: 'UpdatedBrand' },
      auditCtx(),
      dbB,
    );

    await waitForLockWaiter(dbObserver, dbConfig.testDbName);
    gShipOut.release();

    const [shipRes, catRes] = await Promise.all([shipP, catalogUpdateP]);
    assert.equal(shipRes.order.orderStatus, 'SHIPPED');
    assert.equal(catRes.brand, 'UpdatedBrand');
    assert.equal((await dbObserver.product.findUniqueOrThrow({ where: { id: productId } })).soldCount, soldBefore + 2);

    // 2. Deliver then race COD collection (same key -> IN_PROGRESS + replay; different key -> PAYMENT_ALREADY_COLLECTED)
    await adminDeliverOrder({ orderId, idempotencyKey: `d-${randomUUID()}`, auditContext: auditCtx() }, dbA);

    const codKey = `cod-${randomUUID()}`;
    const gCodIn = createGate();
    const gCodOut = createGate();

    const codWin = adminConfirmCodCollection(
      { orderId, idempotencyKey: codKey, codCollectionReference: 'REF-1', auditContext: auditCtx() },
      dbA,
      {
        onBeforeCompletion: async () => {
          gCodIn.release();
          await gCodOut.promise;
        },
      },
    );
    await gCodIn.promise;

    await assert.rejects(
      () =>
        adminConfirmCodCollection(
          { orderId, idempotencyKey: codKey, codCollectionReference: 'REF-1', auditContext: auditCtx() },
          dbB,
        ),
      (err: unknown) => err instanceof AppError && err.code === 'IDEMPOTENCY_IN_PROGRESS',
    );

    const diffKeyP = adminConfirmCodCollection(
      { orderId, idempotencyKey: `cod2-${randomUUID()}`, auditContext: auditCtx() },
      dbB,
    ).catch((err: unknown) => err);

    await waitForLockWaiter(dbObserver, dbConfig.testDbName);
    gCodOut.release();

    const [codRes, diffRes] = await Promise.all([codWin, diffKeyP]);
    assert.equal(codRes.order.paymentStatus, 'PAID');
    assert.ok(diffRes instanceof AppError && diffRes.code === 'PAYMENT_ALREADY_COLLECTED');

    const replay = await adminConfirmCodCollection(
      { orderId, idempotencyKey: codKey, codCollectionReference: 'REF-1', auditContext: auditCtx() },
      dbB,
    );
    assert.equal(replay.replayed, true);
    assert.equal(replay.order.paymentStatus, 'PAID');
  });
});
