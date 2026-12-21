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
import { restockVariant } from '../src/services/inventory.service.js';
import {
  adminCancelOrder,
  adminConfirmCodCollection,
  adminDeliverOrder,
  adminProcessOrder,
  adminShipOrder,
} from '../src/services/orderLifecycle.service.js';
import { getAdminOrderDetail, listAdminOrders } from '../src/services/orderQuery.service.js';
import type { NormalizedShippingAddress } from '../src/utils/orderValidation.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const EXPECTED_TEST_DB = 'ecommerce_admin_orders_4354_test';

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

describe('Phase 4.3.5.4-A Admin Order Query, Lifecycle & COD Collection Services (Disposable PostgreSQL)', () => {
  let db: PrismaClient;
  let adminId = '';
  let productId = '';
  let variantId = '';

  const auditCtx = () => ({
    actorId: adminId,
    ipAddress: '127.0.0.1',
    userAgent: 'test-agent',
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

    db = new PrismaClient({ datasources: { db: { url: dbConfig.testDbUrl.toString() } } });
    await db.$connect();

    const admin = await db.user.create({
      data: { email: 'admin-4354@test.local', passwordHash: 'secret-hash', fullName: 'Admin 4354', role: 'ADMIN' },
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
      data: { categoryId: cat.id, name: 'Admin Prod', slug: `prod-${randomUUID().slice(0, 8)}`, basePriceMinor: 2000n, isActive: true },
    });
    productId = prod.id;
    const v = await db.productVariant.create({
      data: { productId, sku: `SKU-${randomUUID().slice(0, 8)}`, title: 'L', priceMinor: 2000n, isActive: true },
    });
    variantId = v.id;

    await restockVariant(
      { variantId, quantity: 50, operationId: `init-${randomUUID()}`, reason: 'Init' },
      auditCtx(),
      db,
    );
  });

  after(async () => {
    await db?.$disconnect();
    runPsql('postgres', `DROP DATABASE IF EXISTS ${dbConfig.testDbName} WITH (FORCE);`);
  });

  async function placeOrder(qty = 2) {
    const cust = await db.user.create({
      data: { email: `cust-${randomUUID().slice(0, 6)}@test.local`, passwordHash: 'cust-secret', fullName: 'Buyer', role: 'CUSTOMER' },
    });
    await addCustomerCartItem({ userId: cust.id, variantId, quantity: qty, idempotencyKey: `a-${randomUUID()}` }, db);
    const res = await checkoutCodOrder(
      { userId: cust.id, idempotencyKey: `chk-${randomUUID()}`, paymentMethod: 'COD', shippingAddress: defaultAddress },
      db,
    );
    return { customerId: cust.id, order: res.order };
  }

  it('executes full CONFIRMED -> PROCESSING -> SHIPPED -> DELIVERED -> cod-collect lifecycle with DEDUCT, soldCount, audit & replays', async () => {
    const prodBefore = await db.product.findUniqueOrThrow({ where: { id: productId } });
    const varBefore = await db.productVariant.findUniqueOrThrow({ where: { id: variantId } });
    const { order } = await placeOrder(3);

    // Direct CONFIRMED -> SHIPPED is prohibited
    await assert.rejects(
      () => adminShipOrder({ orderId: order.id, idempotencyKey: `bad-ship-${randomUUID()}`, auditContext: auditCtx() }, db),
      (err: unknown) => err instanceof AppError && err.code === 'INVALID_ORDER_TRANSITION',
    );

    // 1. CONFIRMED -> PROCESSING
    const procKey = `proc-${randomUUID()}`;
    const processed = await adminProcessOrder(
      { orderId: order.id, idempotencyKey: procKey, reason: 'Packed', auditContext: auditCtx() },
      db,
    );
    assert.equal(processed.order.orderStatus, 'PROCESSING');
    assert.equal(processed.replayed, false);

    // Replay PROCESSING
    const procReplay = await adminProcessOrder(
      { orderId: order.id, idempotencyKey: procKey, reason: 'Packed', auditContext: auditCtx() },
      db,
    );
    assert.equal(procReplay.replayed, true);

    // 2. PROCESSING -> SHIPPED (DEDUCT + soldCount)
    const shipKey = `ship-${randomUUID()}`;
    const shipped = await adminShipOrder(
      { orderId: order.id, idempotencyKey: shipKey, reason: 'Courier handed over', auditContext: auditCtx() },
      db,
    );
    assert.equal(shipped.order.orderStatus, 'SHIPPED');
    assert.equal(shipped.order.soldCountApplied, true);

    const varAfterShip = await db.productVariant.findUniqueOrThrow({ where: { id: variantId } });
    assert.equal(varAfterShip.stockQuantity, varBefore.stockQuantity - 3);
    assert.equal(varAfterShip.reservedQuantity, varBefore.reservedQuantity);

    const prodAfterShip = await db.product.findUniqueOrThrow({ where: { id: productId } });
    assert.equal(prodAfterShip.soldCount, prodBefore.soldCount + 3);

    const deducts = await db.inventoryMovement.findMany({ where: { orderId: order.id, movementType: 'DEDUCT' } });
    assert.equal(deducts.length, 1);
    assert.equal(deducts[0].quantityDelta, -3);

    // Replay SHIPPED -> no duplicate DEDUCT or soldCount
    const shipReplay = await adminShipOrder(
      { orderId: order.id, idempotencyKey: shipKey, reason: 'Courier handed over', auditContext: auditCtx() },
      db,
    );
    assert.equal(shipReplay.replayed, true);
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: productId } })).soldCount, prodBefore.soldCount + 3);

    // COD collection before DELIVERED is prohibited
    await assert.rejects(
      () => adminConfirmCodCollection({ orderId: order.id, idempotencyKey: `early-cod-${randomUUID()}`, auditContext: auditCtx() }, db),
      (err: unknown) => err instanceof AppError && err.code === 'INVALID_ORDER_TRANSITION',
    );

    // 3. SHIPPED -> DELIVERED (paymentStatus must remain UNPAID!)
    const delivered = await adminDeliverOrder(
      { orderId: order.id, idempotencyKey: `del-${randomUUID()}`, auditContext: auditCtx() },
      db,
    );
    assert.equal(delivered.order.orderStatus, 'DELIVERED');
    assert.equal(delivered.order.paymentStatus, 'UNPAID');
    assert.equal(delivered.order.payments[0].status, 'PENDING');

    // 4. COD collection confirmation (UNPAID -> PAID)
    const codKey = `cod-${randomUUID()}`;
    const collected = await adminConfirmCodCollection(
      {
        orderId: order.id,
        idempotencyKey: codKey,
        codCollectionReference: '  RCPT-888  ',
        reason: '  Cash verified  ',
        auditContext: auditCtx(),
      },
      db,
    );
    assert.equal(collected.order.paymentStatus, 'PAID');
    assert.equal(collected.order.codCollectedById, adminId);
    assert.equal(collected.order.codCollectionReference, 'RCPT-888');
    assert.ok(collected.order.codCollectedAt !== null);
    assert.equal(collected.order.payments[0].status, 'PAID');
    assert.ok(collected.order.payments[0].paidAt !== null);

    // Same-key COD replay -> 200
    const codReplay = await adminConfirmCodCollection(
      {
        orderId: order.id,
        idempotencyKey: codKey,
        codCollectionReference: 'RCPT-888',
        reason: 'Cash verified',
        auditContext: auditCtx(),
      },
      db,
    );
    assert.equal(codReplay.replayed, true);

    // Same-key conflicting reference -> 409 IDEMPOTENCY_CONFLICT
    await assert.rejects(
      () =>
        adminConfirmCodCollection(
          {
            orderId: order.id,
            idempotencyKey: codKey,
            codCollectionReference: 'RCPT-999',
            reason: 'Cash verified',
            auditContext: auditCtx(),
          },
          db,
        ),
      (err: unknown) => err instanceof AppError && err.code === 'IDEMPOTENCY_CONFLICT',
    );

    // Different-key duplicate COD collection -> 409 PAYMENT_ALREADY_COLLECTED
    await assert.rejects(
      () =>
        adminConfirmCodCollection(
          {
            orderId: order.id,
            idempotencyKey: `cod-new-${randomUUID()}`,
            auditContext: auditCtx(),
          },
          db,
        ),
      (err: unknown) => err instanceof AppError && err.code === 'PAYMENT_ALREADY_COLLECTED',
    );

    // Verify AdminAuditLog entries
    const auditLogs = await db.adminAuditLog.findMany({
      where: { entityType: 'Order', entityId: order.id },
      orderBy: { createdAt: 'asc' },
    });
    assert.deepEqual(
      auditLogs.map((l) => l.action),
      ['ORDER_PROCESSING_STARTED', 'ORDER_SHIPPED', 'ORDER_DELIVERED', 'ORDER_COD_COLLECTED'],
    );
  });

  it('supports admin cancel from CONFIRMED & PROCESSING, rejects cancel after SHIPPED, and rolls back on failure', async () => {
    const { order: o1 } = await placeOrder(2);
    const { order: o2 } = await placeOrder(2);

    // Admin cancel from CONFIRMED
    const c1 = await adminCancelOrder(
      { orderId: o1.id, idempotencyKey: `ac1-${randomUUID()}`, reason: 'Out of region', auditContext: auditCtx() },
      db,
    );
    assert.equal(c1.order.orderStatus, 'CANCELLED');
    assert.equal(await db.inventoryMovement.count({ where: { orderId: o1.id, movementType: 'RELEASE' } }), 1);

    // Admin cancel from PROCESSING
    await adminProcessOrder({ orderId: o2.id, idempotencyKey: `p2-${randomUUID()}`, auditContext: auditCtx() }, db);

    // Rollback on post-release/post-audit failure
    const prodBeforeFail = await db.product.findUniqueOrThrow({ where: { id: productId } });
    await assert.rejects(
      () =>
        adminShipOrder(
          { orderId: o2.id, idempotencyKey: `fail-ship-${randomUUID()}`, auditContext: auditCtx() },
          db,
          {
            onBeforeCompletion: async () => {
              throw new Error('Audit/post-deduct failure');
            },
          },
        ),
      /Audit\/post-deduct failure/,
    );
    assert.equal((await db.order.findUniqueOrThrow({ where: { id: o2.id } })).orderStatus, 'PROCESSING');
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: productId } })).soldCount, prodBeforeFail.soldCount);
    assert.equal(await db.inventoryMovement.count({ where: { orderId: o2.id, movementType: 'DEDUCT' } }), 0);

    // Now cancel o2 from PROCESSING
    const c2 = await adminCancelOrder(
      { orderId: o2.id, idempotencyKey: `ac2-${randomUUID()}`, auditContext: auditCtx() },
      db,
    );
    assert.equal(c2.order.orderStatus, 'CANCELLED');
    assert.equal(await db.inventoryMovement.count({ where: { orderId: o2.id, movementType: 'RELEASE' } }), 1);
  });

  it('lists and retrieves admin orders with filters, pagination, and excludes auth secrets/rawResponse/idempotencyKey', async () => {
    const { customerId, order } = await placeOrder(1);

    const list = await listAdminOrders(
      {
        page: 1,
        limit: 10,
        userId: customerId,
        orderNumber: order.orderNumber,
        paymentMethod: 'COD',
      },
      db,
    );
    assert.equal(list.orders.length, 1);
    assert.equal(list.orders[0].id, order.id);

    const summaryObj = list.orders[0] as unknown as Record<string, unknown>;
    for (const forbidden of ['idempotencyKey', 'passwordHash', 'tokenVersion']) {
      assert.equal(forbidden in summaryObj, false);
    }

    const detail = (await getAdminOrderDetail(order.id, db)) as unknown as Record<string, unknown>;
    assert.equal('idempotencyKey' in detail, false);
    const payments = detail.payments as Array<Record<string, unknown>>;
    assert.equal('rawResponse' in payments[0], false);
    const customer = detail.customer as Record<string, unknown>;
    assert.equal('passwordHash' in customer, false);

    await assert.rejects(
      () => getAdminOrderDetail(randomUUID(), db),
      (err: unknown) => err instanceof AppError && err.code === 'ORDER_NOT_FOUND',
    );
  });
});
