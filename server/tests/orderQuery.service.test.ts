import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { after, before, describe, it } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { ZodError } from 'zod';
import { AppError } from '../src/middleware/errorHandler.js';
import { checkoutCodOrder } from '../src/services/checkout.service.js';
import { addCustomerCartItem } from '../src/services/customerCart.service.js';
import { restockVariant } from '../src/services/inventory.service.js';
import { getCustomerOrderDetail, listCustomerOrders } from '../src/services/orderQuery.service.js';
import type { NormalizedShippingAddress } from '../src/utils/orderValidation.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const EXPECTED_TEST_DB = 'ecommerce_order_query_4353_test';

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

describe('Phase 4.3.5.3-A Customer Order Query Service (Disposable PostgreSQL)', () => {
  let db: PrismaClient;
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

    db = new PrismaClient({ datasources: { db: { url: dbConfig.testDbUrl.toString() } } });
    await db.$connect();

    const admin = await db.user.create({
      data: { email: 'admin-oq@test.local', passwordHash: 'hash', fullName: 'Admin', role: 'ADMIN' },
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
    const variant = await db.productVariant.create({
      data: { productId: prod.id, sku: `SKU-${randomUUID().slice(0, 8)}`, title: 'M', priceMinor: 1500n, isActive: true },
    });
    variantId = variant.id;

    await restockVariant(
      { variantId, quantity: 50, operationId: `init-${randomUUID()}`, reason: 'Init' },
      { actorId: adminId, requestId: `req-${randomUUID()}` },
      db,
    );
  });

  after(async () => {
    await db?.$disconnect();
    runPsql('postgres', `DROP DATABASE IF EXISTS ${dbConfig.testDbName} WITH (FORCE);`);
  });

  it('lists customer orders with pagination, deterministic placedAt DESC id DESC sort, filters, and ownership isolation', async () => {
    const custA = await db.user.create({
      data: { email: `ca-${randomUUID().slice(0, 6)}@test.local`, passwordHash: 'hash', fullName: 'Cust A', role: 'CUSTOMER' },
    });
    const custB = await db.user.create({
      data: { email: `cb-${randomUUID().slice(0, 6)}@test.local`, passwordHash: 'hash', fullName: 'Cust B', role: 'CUSTOMER' },
    });

    // Create 3 orders for custA and 1 order for custB
    const orderIdsA: string[] = [];
    for (let i = 0; i < 3; i++) {
      await addCustomerCartItem(
        { userId: custA.id, variantId, quantity: 1, idempotencyKey: `addA-${i}-${randomUUID()}` },
        db,
      );
      const res = await checkoutCodOrder(
        { userId: custA.id, idempotencyKey: `chkA-${i}-${randomUUID()}`, paymentMethod: 'COD', shippingAddress: defaultAddress },
        db,
      );
      orderIdsA.push(res.order.id);
    }

    await addCustomerCartItem(
      { userId: custB.id, variantId, quantity: 1, idempotencyKey: `addB-${randomUUID()}` },
      db,
    );
    const orderB = await checkoutCodOrder(
      { userId: custB.id, idempotencyKey: `chkB-${randomUUID()}`, paymentMethod: 'COD', shippingAddress: defaultAddress },
      db,
    );

    // Force identical placedAt on first two orders to test deterministic id DESC tie-breaking
    const sharedDate = new Date('2026-12-20T12:00:00.000Z');
    await db.order.updateMany({
      where: { id: { in: [orderIdsA[0], orderIdsA[1]] } },
      data: { placedAt: sharedDate },
    });
    await db.order.update({
      where: { id: orderIdsA[2] },
      data: { placedAt: new Date('2026-12-21T12:00:00.000Z'), orderStatus: 'DELIVERED' },
    });

    // Page 1, limit 2
    const page1 = await listCustomerOrders(custA.id, { page: 1, limit: 2 }, db);
    assert.equal(page1.orders.length, 2);
    assert.equal(page1.pagination.total, 3);
    assert.equal(page1.pagination.totalPages, 2);
    assert.equal(page1.orders[0].id, orderIdsA[2]);

    const expectedSecond = orderIdsA[0] > orderIdsA[1] ? orderIdsA[0] : orderIdsA[1];
    const expectedThird = orderIdsA[0] > orderIdsA[1] ? orderIdsA[1] : orderIdsA[0];
    assert.equal(page1.orders[1].id, expectedSecond);

    const page2 = await listCustomerOrders(custA.id, { page: 2, limit: 2 }, db);
    assert.equal(page2.orders.length, 1);
    assert.equal(page2.orders[0].id, expectedThird);

    // Status & date filters
    const delivered = await listCustomerOrders(
      custA.id,
      {
        orderStatus: 'DELIVERED',
        fromDate: '2026-12-21T00:00:00.000Z',
        toDate: '2026-12-21T23:59:59.000Z',
      },
      db,
    );
    assert.equal(delivered.orders.length, 1);
    assert.equal(delivered.orders[0].id, orderIdsA[2]);

    // Invalid date range
    await assert.rejects(
      () =>
        listCustomerOrders(
          custA.id,
          { fromDate: '2026-12-22T00:00:00.000Z', toDate: '2026-12-21T00:00:00.000Z' },
          db,
        ),
      ZodError,
    );

    // Customer B cannot see Customer A's orders and gets 404 on detail
    const listB = await listCustomerOrders(custB.id, {}, db);
    assert.equal(listB.orders.length, 1);
    assert.equal(listB.orders[0].id, orderB.order.id);

    await assert.rejects(
      () => getCustomerOrderDetail(custB.id, orderIdsA[0], db),
      (err: unknown) => err instanceof AppError && err.code === 'ORDER_NOT_FOUND' && err.statusCode === 404,
    );

    // Non-existent UUID returns 404
    await assert.rejects(
      () => getCustomerOrderDetail(custA.id, randomUUID(), db),
      (err: unknown) => err instanceof AppError && err.code === 'ORDER_NOT_FOUND' && err.statusCode === 404,
    );
  });

  it('excludes internal, admin, and raw provider fields from customer DTOs', async () => {
    const cust = await db.user.create({
      data: { email: `priv-${randomUUID().slice(0, 6)}@test.local`, passwordHash: 'hash', fullName: 'Priv', role: 'CUSTOMER' },
    });
    await addCustomerCartItem(
      { userId: cust.id, variantId, quantity: 1, idempotencyKey: `add-${randomUUID()}` },
      db,
    );
    const created = await checkoutCodOrder(
      { userId: cust.id, idempotencyKey: `chk-${randomUUID()}`, paymentMethod: 'COD', shippingAddress: defaultAddress },
      db,
    );

    // Populate internal fields directly in DB to ensure DTO mapper never leaks them
    await db.order.update({
      where: { id: created.order.id },
      data: { codCollectedById: adminId, codCollectionReference: 'INTERNAL-REF', soldCountApplied: true },
    });
    await db.payment.updateMany({
      where: { orderId: created.order.id },
      data: { rawResponse: { secret: 'gateway-raw' } },
    });

    const summary = (await listCustomerOrders(cust.id, {}, db)).orders[0] as unknown as Record<string, unknown>;
    for (const forbidden of ['idempotencyKey', 'codCollectedById', 'codCollectionReference', 'soldCountApplied', 'soldCountReversed']) {
      assert.equal(forbidden in summary, false);
    }

    const detail = (await getCustomerOrderDetail(cust.id, created.order.id, db)) as unknown as Record<string, unknown>;
    for (const forbidden of ['idempotencyKey', 'codCollectedById', 'codCollectionReference', 'soldCountApplied', 'soldCountReversed']) {
      assert.equal(forbidden in detail, false);
    }
    const payments = detail.payments as Array<Record<string, unknown>>;
    assert.equal('rawResponse' in payments[0], false);
    const history = detail.statusHistory as Array<Record<string, unknown>>;
    assert.equal('changedById' in history[0], false);
    assert.equal('metadata' in history[0], false);
  });
});
