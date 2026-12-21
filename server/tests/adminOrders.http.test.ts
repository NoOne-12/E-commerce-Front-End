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
const EXPECTED_TEST_DB = 'ecommerce_admin_orders_4354_http_test';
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

describe('Phase 4.3.5.4-B Admin Orders HTTP Integration (Disposable PostgreSQL)', () => {
  let db: PrismaClient;
  let baseUrl = '';
  let closeServer: (() => Promise<void>) | undefined;
  let adminId = '';
  let adminToken = '';
  let custId = '';
  let custToken = '';
  let productId = '';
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
      data: { email: 'admin-http4354@test.local', passwordHash: 'hash', fullName: 'Admin', role: 'ADMIN' },
    });
    adminId = admin.id;
    adminToken = await signAccessToken({ userId: admin.id, role: 'ADMIN', tokenVersion: 1 });

    const cust = await db.user.create({
      data: { email: 'cust-http4354@test.local', passwordHash: 'hash', fullName: 'Buyer', role: 'CUSTOMER' },
    });
    custId = cust.id;
    custToken = await signAccessToken({ userId: cust.id, role: 'CUSTOMER', tokenVersion: 1 });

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
      data: { categoryId: cat.id, name: 'Prod', slug: `prod-${randomUUID().slice(0, 8)}`, basePriceMinor: 2000n, isActive: true },
    });
    productId = prod.id;
    const v = await db.productVariant.create({
      data: { productId, sku: `SKU-${randomUUID().slice(0, 8)}`, title: 'M', priceMinor: 2000n, isActive: true },
    });
    variantId = v.id;

    await restockVariant(
      { variantId, quantity: 50, operationId: `init-${randomUUID()}`, reason: 'Init' },
      { actorId: adminId, requestId: `req-${randomUUID()}` },
      db,
    );

    const app = createApp({
      db,
      corsOrigins: [ORIGIN],
      enableRequestLogging: false,
      adminOrderRateLimits: { windowMs: 60_000, readMax: 50, mutationMax: 50 },
    });

    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
  });

  after(async () => {
    if (closeServer) await closeServer();
    await db?.$disconnect();
    runPsql('postgres', `DROP DATABASE IF EXISTS ${dbConfig.testDbName} WITH (FORCE);`);
  });

  async function placeOrder(qty = 2) {
    await addCustomerCartItem({ userId: custId, variantId, quantity: qty, idempotencyKey: `a-${randomUUID()}` }, db);
    const res = await checkoutCodOrder(
      { userId: custId, idempotencyKey: `chk-${randomUUID()}`, paymentMethod: 'COD', shippingAddress: defaultAddress },
      db,
    );
    return res.order;
  }

  it('enforces 401 unauthenticated, 403 CUSTOMER, 400 validation, and 404 missing order', async () => {
    const order = await placeOrder(1);

    // 401 unauthenticated
    assert.equal((await fetch(`${baseUrl}/api/v1/admin/orders`)).status, 401);

    // 403 CUSTOMER across queries & mutations
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/admin/orders`, { headers: { Authorization: `Bearer ${custToken}` } })).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/admin/orders/${order.id}/process`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${custToken}`, 'Idempotency-Key': `k-${randomUUID()}` },
        })
      ).status,
      403,
    );

    // 400 missing Idempotency-Key, invalid UUID, invalid query, unknown body field
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/admin/orders/${order.id}/process`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).status,
      400,
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/admin/orders/not-a-uuid`, { headers: { Authorization: `Bearer ${adminToken}` } })).status,
      400,
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/admin/orders?fromDate=bad`, { headers: { Authorization: `Bearer ${adminToken}` } })).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/admin/orders/${order.id}/process`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': `kb-${randomUUID()}`,
          },
          body: JSON.stringify({ unexpected: 1 }),
        })
      ).status,
      400,
    );

    // 404 missing order
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/admin/orders/${randomUUID()}`, { headers: { Authorization: `Bearer ${adminToken}` } })).status,
      404,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/admin/orders/${randomUUID()}/process`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Idempotency-Key': `k404-${randomUUID()}` },
        })
      ).status,
      404,
    );
  });

  it('supports GET /admin/orders filters, pagination, detail lookup, and DTO privacy', async () => {
    const order = await placeOrder(1);

    const listRes = await fetch(
      `${baseUrl}/api/v1/admin/orders?page=1&limit=10&orderStatus=CONFIRMED&paymentMethod=COD&userId=${custId}&orderNumber=${order.orderNumber}&fromDate=2020-01-01T00:00:00.000Z&toDate=2030-01-01T00:00:00.000Z`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as {
      data: { orders: Array<Record<string, unknown>> };
      meta: { pagination: { total: number } };
    };
    assert.equal(listJson.data.orders.length, 1);
    assert.equal(listJson.data.orders[0].id, order.id);
    assert.equal('idempotencyKey' in listJson.data.orders[0], false);

    const detailRes = await fetch(`${baseUrl}/api/v1/admin/orders/${order.id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(detailRes.status, 200);
    const detailJson = (await detailRes.json()) as { data: { order: Record<string, unknown> } };
    assert.equal('idempotencyKey' in detailJson.data.order, false);
    const customer = detailJson.data.order.customer as Record<string, unknown>;
    assert.equal('passwordHash' in customer, false);
  });

  it('executes full admin lifecycle + cod-collect + cancel + replays + conflicts + persisted DB audit', async () => {
    const order = await placeOrder(2);
    const soldBefore = (await db.product.findUniqueOrThrow({ where: { id: productId } })).soldCount;

    // Invalid direct CONFIRMED -> /ship -> 409
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/admin/orders/${order.id}/ship`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Idempotency-Key': `bs-${randomUUID()}` },
        })
      ).status,
      409,
    );

    // Bearer-only: works without Origin/Referer header
    const procRes = await fetch(`${baseUrl}/api/v1/admin/orders/${order.id}/process`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Idempotency-Key': `p-${randomUUID()}` },
    });
    assert.equal(procRes.status, 200);

    const shipRes = await fetch(`${baseUrl}/api/v1/admin/orders/${order.id}/ship`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Idempotency-Key': `s-${randomUUID()}` },
    });
    assert.equal(shipRes.status, 200);
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: productId } })).soldCount, soldBefore + 2);

    const delRes = await fetch(`${baseUrl}/api/v1/admin/orders/${order.id}/deliver`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Idempotency-Key': `d-${randomUUID()}` },
    });
    assert.equal(delRes.status, 200);
    const delJson = (await delRes.json()) as { data: { order: { paymentStatus: string } } };
    assert.equal(delJson.data.order.paymentStatus, 'UNPAID');

    // COD collect + replay + conflicting payload + different-key duplicate
    const codKey = `cod-${randomUUID()}`;
    const codRes = await fetch(`${baseUrl}/api/v1/admin/orders/${order.id}/cod-collect`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': codKey,
      },
      body: JSON.stringify({ codCollectionReference: 'REF-HTTP-1', reason: 'Collected' }),
    });
    assert.equal(codRes.status, 200);
    const codJson = (await codRes.json()) as {
      data: { order: { paymentStatus: string; codCollectionReference: string } };
    };
    assert.equal(codJson.data.order.paymentStatus, 'PAID');
    assert.equal(codJson.data.order.codCollectionReference, 'REF-HTTP-1');

    // Replay -> 200
    const codReplay = await fetch(`${baseUrl}/api/v1/admin/orders/${order.id}/cod-collect`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': codKey,
      },
      body: JSON.stringify({ codCollectionReference: 'REF-HTTP-1', reason: 'Collected' }),
    });
    assert.equal(codReplay.status, 200);

    // Conflicting payload -> 409
    const codConflict = await fetch(`${baseUrl}/api/v1/admin/orders/${order.id}/cod-collect`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': codKey,
      },
      body: JSON.stringify({ codCollectionReference: 'REF-HTTP-2', reason: 'Collected' }),
    });
    assert.equal(codConflict.status, 409);

    // Different key -> 409
    const codDup = await fetch(`${baseUrl}/api/v1/admin/orders/${order.id}/cod-collect`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Idempotency-Key': `cod2-${randomUUID()}` },
    });
    assert.equal(codDup.status, 409);

    // Admin cancel on fresh order -> 200 + RELEASE + AdminAuditLog
    const cancelOrd = await placeOrder(1);
    const cancelRes = await fetch(`${baseUrl}/api/v1/admin/orders/${cancelOrd.id}/cancel`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `ac-${randomUUID()}`,
      },
      body: JSON.stringify({ reason: 'Admin cancel' }),
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(
      await db.inventoryMovement.count({ where: { orderId: cancelOrd.id, movementType: 'RELEASE' } }),
      1,
    );
    assert.equal(
      await db.adminAuditLog.count({ where: { entityType: 'Order', entityId: order.id } }),
      4,
    );
  });

  it('enforces per-user 429 rate limits on admin read and mutation endpoints', async () => {
    const limitedApp = createApp({
      db,
      corsOrigins: [ORIGIN],
      enableRequestLogging: false,
      adminOrderRateLimits: { windowMs: 60_000, readMax: 2, mutationMax: 1 },
    });
    const srv = await new Promise<import('node:http').Server>((resolve) => {
      const s = limitedApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    try {
      assert.equal((await fetch(`${url}/api/v1/admin/orders`, { headers: { Authorization: `Bearer ${adminToken}` } })).status, 200);
      assert.equal((await fetch(`${url}/api/v1/admin/orders`, { headers: { Authorization: `Bearer ${adminToken}` } })).status, 200);
      assert.equal((await fetch(`${url}/api/v1/admin/orders`, { headers: { Authorization: `Bearer ${adminToken}` } })).status, 429);

      const order = await placeOrder(1);
      assert.equal(
        (
          await fetch(`${url}/api/v1/admin/orders/${order.id}/process`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${adminToken}`, 'Idempotency-Key': `rm1-${randomUUID()}` },
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await fetch(`${url}/api/v1/admin/orders/${order.id}/ship`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${adminToken}`, 'Idempotency-Key': `rm2-${randomUUID()}` },
          })
        ).status,
        429,
      );
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
