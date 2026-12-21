import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { after, before, describe, it } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { createApp } from '../src/app.js';
import { checkoutCodOrder } from '../src/services/checkout.service.js';
import { addCustomerCartItem } from '../src/services/customerCart.service.js';
import { restockVariant } from '../src/services/inventory.service.js';
import { signAccessToken } from '../src/utils/crypto.js';
import type { NormalizedShippingAddress } from '../src/utils/orderValidation.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const EXPECTED_TEST_DB = 'ecommerce_orders_4353_http_test';
const ORIGIN = 'http://localhost:5173';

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

describe('Phase 4.3.5.3-B Customer Orders HTTP Integration (Disposable PostgreSQL)', () => {
  let db: PrismaClient;
  let baseUrl = '';
  let closeServer: (() => Promise<void>) | undefined;
  let adminId = '';
  let adminToken = '';
  let custAId = '';
  let custAToken = '';
  let custBId = '';
  let custBToken = '';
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
      data: { email: 'admin-http@test.local', passwordHash: 'hash', fullName: 'Admin', role: 'ADMIN' },
    });
    adminId = admin.id;
    adminToken = await signAccessToken({ userId: admin.id, role: 'ADMIN', tokenVersion: 1 });

    const custA = await db.user.create({
      data: { email: 'custa-http@test.local', passwordHash: 'hash', fullName: 'Cust A', role: 'CUSTOMER' },
    });
    custAId = custA.id;
    custAToken = await signAccessToken({ userId: custA.id, role: 'CUSTOMER', tokenVersion: 1 });

    const custB = await db.user.create({
      data: { email: 'custb-http@test.local', passwordHash: 'hash', fullName: 'Cust B', role: 'CUSTOMER' },
    });
    custBId = custB.id;
    custBToken = await signAccessToken({ userId: custB.id, role: 'CUSTOMER', tokenVersion: 1 });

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
      data: { categoryId: cat.id, name: 'Prod', slug: `prod-${randomUUID().slice(0, 8)}`, basePriceMinor: 1500n, isActive: true },
    });
    const v = await db.productVariant.create({
      data: { productId: prod.id, sku: `SKU-${randomUUID().slice(0, 8)}`, title: 'M', priceMinor: 1500n, isActive: true },
    });
    variantId = v.id;

    await restockVariant(
      { variantId, quantity: 30, operationId: `init-${randomUUID()}`, reason: 'Init' },
      { actorId: adminId, requestId: `req-${randomUUID()}` },
      db,
    );

    const app = createApp({
      db,
      corsOrigins: [ORIGIN],
      enableRequestLogging: false,
      orderRateLimits: { windowMs: 60_000, readMax: 50, mutationMax: 20 },
    });

    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
  });

  after(async () => {
    if (closeServer) await closeServer();
    await db?.$disconnect();
    runPsql('postgres', `DROP DATABASE IF EXISTS ${dbConfig.testDbName} WITH (FORCE);`);
  });

  async function createOrderFor(userId: string, qty = 2) {
    await addCustomerCartItem({ userId, variantId, quantity: qty, idempotencyKey: `a-${randomUUID()}` }, db);
    const res = await checkoutCodOrder(
      { userId, idempotencyKey: `chk-${randomUUID()}`, paymentMethod: 'COD', shippingAddress: defaultAddress },
      db,
    );
    return res.order;
  }

  it('enforces 401 unauthenticated, 403 ADMIN, 403 Origin/Referer, and 400 validation errors', async () => {
    const order = await createOrderFor(custAId);

    // 401 unauthenticated
    const unauth = await fetch(`${baseUrl}/api/v1/orders`);
    assert.equal(unauth.status, 401);

    // 403 ADMIN
    const adminList = await fetch(`${baseUrl}/api/v1/orders`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(adminList.status, 403);

    const adminCancel = await fetch(`${baseUrl}/api/v1/orders/${order.id}/cancel`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        Origin: ORIGIN,
        'Idempotency-Key': `adm-${randomUUID()}`,
      },
    });
    assert.equal(adminCancel.status, 403);

    // 403 missing/invalid Origin/Referer on cancel
    const noOrigin = await fetch(`${baseUrl}/api/v1/orders/${order.id}/cancel`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${custAToken}`,
        'Idempotency-Key': `no-org-${randomUUID()}`,
      },
    });
    assert.equal(noOrigin.status, 403);

    const badOrigin = await fetch(`${baseUrl}/api/v1/orders/${order.id}/cancel`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${custAToken}`,
        Origin: 'https://evil.example.com',
        'Idempotency-Key': `bad-org-${randomUUID()}`,
      },
    });
    assert.equal(badOrigin.status, 403);

    // 400 missing Idempotency-Key
    const noKey = await fetch(`${baseUrl}/api/v1/orders/${order.id}/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${custAToken}`, Origin: ORIGIN },
    });
    assert.equal(noKey.status, 400);

    // 400 invalid orderId param, invalid query, and unknown body field
    const badParam = await fetch(`${baseUrl}/api/v1/orders/not-a-uuid`, {
      headers: { Authorization: `Bearer ${custAToken}` },
    });
    assert.equal(badParam.status, 400);

    const badQuery = await fetch(`${baseUrl}/api/v1/orders?fromDate=invalid-date`, {
      headers: { Authorization: `Bearer ${custAToken}` },
    });
    assert.equal(badQuery.status, 400);

    const badBody = await fetch(`${baseUrl}/api/v1/orders/${order.id}/cancel`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${custAToken}`,
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'Idempotency-Key': `bb-${randomUUID()}`,
      },
      body: JSON.stringify({ unknownField: true }),
    });
    assert.equal(badBody.status, 400);
  });

  it('supports GET /orders pagination & date filters, GET /orders/:orderId with 404 isolation, and DTO privacy', async () => {
    const o1 = await createOrderFor(custAId, 1);
    const o2 = await createOrderFor(custAId, 1);
    const oB = await createOrderFor(custBId, 1);

    const listRes = await fetch(
      `${baseUrl}/api/v1/orders?page=1&limit=10&orderStatus=CONFIRMED&fromDate=2020-01-01T00:00:00.000Z&toDate=2030-01-01T00:00:00.000Z`,
      { headers: { Authorization: `Bearer ${custAToken}` } },
    );
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as {
      success: boolean;
      data: { orders: Array<Record<string, unknown>> };
      meta: { pagination: { page: number; limit: number; total: number } };
    };
    assert.equal(listJson.success, true);
    assert.ok(listJson.data.orders.some((o) => o.id === o1.id));
    assert.ok(listJson.data.orders.some((o) => o.id === o2.id));
    assert.equal(listJson.data.orders.some((o) => o.id === oB.id), false);
    assert.equal('idempotencyKey' in listJson.data.orders[0], false);

    // Detail own order -> 200
    const detailRes = await fetch(`${baseUrl}/api/v1/orders/${o1.id}`, {
      headers: { Authorization: `Bearer ${custAToken}` },
    });
    assert.equal(detailRes.status, 200);
    const detailJson = (await detailRes.json()) as {
      data: { order: Record<string, unknown> };
    };
    assert.equal(detailJson.data.order.id, o1.id);
    assert.equal('idempotencyKey' in detailJson.data.order, false);
    assert.equal('codCollectedById' in detailJson.data.order, false);

    // Cross-customer detail -> 404
    const crossDetail = await fetch(`${baseUrl}/api/v1/orders/${o1.id}`, {
      headers: { Authorization: `Bearer ${custBToken}` },
    });
    assert.equal(crossDetail.status, 404);
  });

  it('cancels order via POST /orders/:orderId/cancel with replay, conflict, invalid transition, and persisted state', async () => {
    const order = await createOrderFor(custAId, 2);
    const vBefore = await db.productVariant.findUniqueOrThrow({ where: { id: variantId } });

    const cancelKey = `http-cancel-${randomUUID()}`;
    const cancelRes = await fetch(`${baseUrl}/api/v1/orders/${order.id}/cancel`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${custAToken}`,
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'Idempotency-Key': cancelKey,
      },
      body: JSON.stringify({ reason: '  Need   to reorder  ' }),
    });
    assert.equal(cancelRes.status, 200);
    const cancelJson = (await cancelRes.json()) as {
      data: { order: { orderStatus: string; statusHistory: Array<{ reason: string | null }> } };
    };
    assert.equal(cancelJson.data.order.orderStatus, 'CANCELLED');
    assert.equal(cancelJson.data.order.statusHistory.at(-1)?.reason, 'Need to reorder');

    const vAfter = await db.productVariant.findUniqueOrThrow({ where: { id: variantId } });
    assert.equal(vAfter.reservedQuantity, vBefore.reservedQuantity - 2);

    // Idempotent replay -> 200
    const replayRes = await fetch(`${baseUrl}/api/v1/orders/${order.id}/cancel`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${custAToken}`,
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'Idempotency-Key': cancelKey,
      },
      body: JSON.stringify({ reason: 'Need to reorder' }),
    });
    assert.equal(replayRes.status, 200);
    assert.equal(
      await db.inventoryMovement.count({ where: { orderId: order.id, movementType: 'RELEASE' } }),
      1,
    );

    // Same key with conflicting payload -> 409 IDEMPOTENCY_CONFLICT
    const conflictRes = await fetch(`${baseUrl}/api/v1/orders/${order.id}/cancel`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${custAToken}`,
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'Idempotency-Key': cancelKey,
      },
      body: JSON.stringify({ reason: 'Other reason' }),
    });
    assert.equal(conflictRes.status, 409);

    // New key on already-cancelled order -> 409 INVALID_ORDER_TRANSITION
    const invalidRes = await fetch(`${baseUrl}/api/v1/orders/${order.id}/cancel`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${custAToken}`,
        Origin: ORIGIN,
        'Idempotency-Key': `new-${randomUUID()}`,
      },
    });
    assert.equal(invalidRes.status, 409);
  });

  it('enforces per-user 429 rate limits on read and cancel endpoints', async () => {
    const limitedApp = createApp({
      db,
      corsOrigins: [ORIGIN],
      enableRequestLogging: false,
      orderRateLimits: { windowMs: 60_000, readMax: 2, mutationMax: 1 },
    });
    const srv = await new Promise<import('node:http').Server>((resolve) => {
      const s = limitedApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    try {
      const r1 = await fetch(`${url}/api/v1/orders`, { headers: { Authorization: `Bearer ${custAToken}` } });
      const r2 = await fetch(`${url}/api/v1/orders`, { headers: { Authorization: `Bearer ${custAToken}` } });
      const r3 = await fetch(`${url}/api/v1/orders`, { headers: { Authorization: `Bearer ${custAToken}` } });
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 429);

      const order = await createOrderFor(custBId, 1);
      const m1 = await fetch(`${url}/api/v1/orders/${order.id}/cancel`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${custBToken}`,
          Origin: ORIGIN,
          'Idempotency-Key': `m1-${randomUUID()}`,
        },
      });
      const m2 = await fetch(`${url}/api/v1/orders/${order.id}/cancel`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${custBToken}`,
          Origin: ORIGIN,
          'Idempotency-Key': `m2-${randomUUID()}`,
        },
      });
      assert.equal(m1.status, 200);
      assert.equal(m2.status, 429);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
