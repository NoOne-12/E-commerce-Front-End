import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { after, before, describe, it } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { createApp } from '../src/app.js';
import { adjustVariantStock, restockVariant } from '../src/services/inventory.service.js';
import { signAccessToken } from '../src/utils/crypto.js';
import type { NormalizedShippingAddress } from '../src/utils/orderValidation.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const EXPECTED_TEST_DB = 'ecommerce_checkout_4355b_http_test';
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

const altAddress: NormalizedShippingAddress = {
  ...defaultAddress,
  addressLine1: '456 Howard St',
};

describe('Phase 4.3.5.5-B COD Checkout & End-to-End Order HTTP Integration (Disposable PostgreSQL)', () => {
  let db: PrismaClient;
  let baseUrl = '';
  let closeServer: (() => Promise<void>) | undefined;
  let adminId = '';
  let adminToken = '';
  let custAToken = '';
  let custBToken = '';
  let custRateToken = '';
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
      data: { email: 'admin-4355b@test.local', passwordHash: 'hash', fullName: 'Admin', role: 'ADMIN' },
    });
    adminId = admin.id;
    adminToken = await signAccessToken({ userId: admin.id, role: 'ADMIN', tokenVersion: 1 });

    const custA = await db.user.create({
      data: { email: 'custa-4355b@test.local', passwordHash: 'hash', fullName: 'Cust A', role: 'CUSTOMER' },
    });
    custAToken = await signAccessToken({ userId: custA.id, role: 'CUSTOMER', tokenVersion: 1 });

    const custB = await db.user.create({
      data: { email: 'custb-4355b@test.local', passwordHash: 'hash', fullName: 'Cust B', role: 'CUSTOMER' },
    });
    custBToken = await signAccessToken({ userId: custB.id, role: 'CUSTOMER', tokenVersion: 1 });

    const custRate = await db.user.create({
      data: { email: 'custrate-4355b@test.local', passwordHash: 'hash', fullName: 'Cust Rate', role: 'CUSTOMER' },
    });
    custRateToken = await signAccessToken({ userId: custRate.id, role: 'CUSTOMER', tokenVersion: 1 });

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
      data: { categoryId: cat.id, name: 'Prod', slug: `prod-${randomUUID().slice(0, 8)}`, basePriceMinor: 2500n, isActive: true },
    });
    productId = prod.id;
    const v = await db.productVariant.create({
      data: { productId, sku: `SKU-${randomUUID().slice(0, 8)}`, title: 'M', priceMinor: 2500n, isActive: true },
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
      cartRateLimits: { windowMs: 60_000, readMax: 100, customerMutationMax: 100 },
      orderRateLimits: { windowMs: 60_000, readMax: 100, mutationMax: 20 },
      adminOrderRateLimits: { windowMs: 60_000, readMax: 100, mutationMax: 100 },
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

  async function addItemHttp(token: string, quantity: number) {
    const res = await fetch(`${baseUrl}/api/v1/cart/items`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'Idempotency-Key': `cart-${randomUUID()}`,
      },
      body: JSON.stringify({ variantId, quantity }),
    });
    assert.ok(res.status === 200 || res.status === 201, `Expected 200 or 201, got ${res.status}`);
    return (await res.json()) as { data: { cart: { version: number } } };
  }

  it('enforces auth, RBAC, Origin/Referer, Idempotency-Key, and strict body validation on POST /api/v1/orders', async () => {
    // 401 missing Bearer
    const missingAuth = await fetch(`${baseUrl}/api/v1/orders`, {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json', 'Idempotency-Key': `k-${randomUUID()}` },
      body: JSON.stringify({ paymentMethod: 'COD', shippingAddress: defaultAddress }),
    });
    assert.equal(missingAuth.status, 401);

    // 401 invalid token
    const badAuth = await fetch(`${baseUrl}/api/v1/orders`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer invalid.jwt.token',
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'Idempotency-Key': `k-${randomUUID()}`,
      },
      body: JSON.stringify({ paymentMethod: 'COD', shippingAddress: defaultAddress }),
    });
    assert.equal(badAuth.status, 401);

    // 403 ADMIN role
    const adminRes = await fetch(`${baseUrl}/api/v1/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'Idempotency-Key': `k-${randomUUID()}`,
      },
      body: JSON.stringify({ paymentMethod: 'COD', shippingAddress: defaultAddress }),
    });
    assert.equal(adminRes.status, 403);

    // 403 missing Origin/Referer
    const noOrigin = await fetch(`${baseUrl}/api/v1/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${custAToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `k-${randomUUID()}`,
      },
      body: JSON.stringify({ paymentMethod: 'COD', shippingAddress: defaultAddress }),
    });
    assert.equal(noOrigin.status, 403);

    // 403 untrusted Origin
    const badOrigin = await fetch(`${baseUrl}/api/v1/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${custAToken}`,
        Origin: 'https://evil.example.com',
        'Content-Type': 'application/json',
        'Idempotency-Key': `k-${randomUUID()}`,
      },
      body: JSON.stringify({ paymentMethod: 'COD', shippingAddress: defaultAddress }),
    });
    assert.equal(badOrigin.status, 403);

    // 400 missing Idempotency-Key
    const missingKey = await fetch(`${baseUrl}/api/v1/orders`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${custAToken}`, Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ paymentMethod: 'COD', shippingAddress: defaultAddress }),
    });
    assert.equal(missingKey.status, 400);

    // 400 invalid Idempotency-Key
    const blankKey = await fetch(`${baseUrl}/api/v1/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${custAToken}`,
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'Idempotency-Key': '   ',
      },
      body: JSON.stringify({ paymentMethod: 'COD', shippingAddress: defaultAddress }),
    });
    assert.equal(blankKey.status, 400);

    // 400 invalid paymentMethod, unknown field, and invalid expectedCartVersion
    for (const badBody of [
      { paymentMethod: 'CHAPA', shippingAddress: defaultAddress },
      { paymentMethod: 'COD', shippingAddress: defaultAddress, extraField: true },
      { paymentMethod: 'COD', expectedCartVersion: 0, shippingAddress: defaultAddress },
      { paymentMethod: 'COD', shippingAddress: { ...defaultAddress, recipientName: ' ' } },
    ]) {
      const res = await fetch(`${baseUrl}/api/v1/orders`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${custAToken}`,
          Origin: ORIGIN,
          'Content-Type': 'application/json',
          'Idempotency-Key': `k-${randomUUID()}`,
        },
        body: JSON.stringify(badBody),
      });
      assert.equal(res.status, 400);
    }
  });

  it('handles checkout creation, replay, idempotency conflict, version conflict, empty cart, and stock failure without partial writes', async () => {
    // Empty cart -> 409 EMPTY_CART
    const emptyRes = await fetch(`${baseUrl}/api/v1/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${custAToken}`,
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'Idempotency-Key': `empty-${randomUUID()}`,
      },
      body: JSON.stringify({ paymentMethod: 'COD', shippingAddress: defaultAddress }),
    });
    assert.equal(emptyRes.status, 409);
    const emptyJson = (await emptyRes.json()) as { code: string };
    assert.equal(emptyJson.code, 'EMPTY_CART');

    const cartAdd = await addItemHttp(custAToken, 2);
    const initialVersion = cartAdd.data.cart.version;

    // Stale expectedCartVersion -> 409 CART_VERSION_CONFLICT
    const staleRes = await fetch(`${baseUrl}/api/v1/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${custAToken}`,
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'Idempotency-Key': `stale-${randomUUID()}`,
      },
      body: JSON.stringify({
        paymentMethod: 'COD',
        expectedCartVersion: initialVersion + 99,
        shippingAddress: defaultAddress,
      }),
    });
    assert.equal(staleRes.status, 409);
    assert.equal(((await staleRes.json()) as { code: string }).code, 'CART_VERSION_CONFLICT');
    assert.equal(await db.order.count(), 0);

    // Successful checkout -> 201
    const chkKey = `chk-${randomUUID()}`;
    const okRes = await fetch(`${baseUrl}/api/v1/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${custAToken}`,
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'Idempotency-Key': chkKey,
      },
      body: JSON.stringify({
        paymentMethod: 'COD',
        expectedCartVersion: initialVersion,
        shippingAddress: defaultAddress,
      }),
    });
    assert.equal(okRes.status, 201);
    const okBody = (await okRes.json()) as {
      success: boolean;
      data: {
        order: {
          id: string;
          orderStatus: string;
          paymentStatus: string;
          paymentMethod: string;
          totalMinor: string;
          payments: Array<{ provider: string; status: string }>;
          statusHistory: Array<{ fromStatus: string | null; toStatus: string }>;
        };
      };
    };
    assert.equal(okBody.success, true);
    const order = okBody.data.order;
    assert.equal(order.orderStatus, 'CONFIRMED');
    assert.equal(order.paymentStatus, 'UNPAID');
    assert.equal(order.paymentMethod, 'COD');
    assert.equal(order.totalMinor, '5500');
    assert.equal(order.payments[0]?.provider, 'COD');
    assert.equal(order.payments[0]?.status, 'PENDING');
    assert.equal(order.statusHistory[0]?.fromStatus, null);
    assert.equal(order.statusHistory[0]?.toStatus, 'CONFIRMED');

    const cartAfter = await (
      await fetch(`${baseUrl}/api/v1/cart`, { headers: { Authorization: `Bearer ${custAToken}` } })
    ).json() as { data: { cart: { items: unknown[]; version: number } } };
    assert.equal(cartAfter.data.cart.items.length, 0);
    assert.equal(cartAfter.data.cart.version, initialVersion + 1);

    // Same key + identical payload -> 201 replay
    const replayRes = await fetch(`${baseUrl}/api/v1/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${custAToken}`,
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'Idempotency-Key': chkKey,
      },
      body: JSON.stringify({
        paymentMethod: 'COD',
        expectedCartVersion: initialVersion,
        shippingAddress: defaultAddress,
      }),
    });
    assert.equal(replayRes.status, 201);
    const replayBody = (await replayRes.json()) as { data: { order: { id: string } } };
    assert.equal(replayBody.data.order.id, order.id);
    assert.equal(await db.order.count(), 1);

    // Same key + different payload -> 409 IDEMPOTENCY_CONFLICT
    const conflictRes = await fetch(`${baseUrl}/api/v1/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${custAToken}`,
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'Idempotency-Key': chkKey,
      },
      body: JSON.stringify({
        paymentMethod: 'COD',
        expectedCartVersion: initialVersion,
        shippingAddress: altAddress,
      }),
    });
    assert.equal(conflictRes.status, 409);
    assert.equal(((await conflictRes.json()) as { code: string }).code, 'IDEMPOTENCY_CONFLICT');

    // Insufficient stock -> 409 INSUFFICIENT_STOCK with no partial order/payment/movement
    await addItemHttp(custAToken, 5);
    await adjustVariantStock(
      { variantId, delta: -25, operationId: `adj-${randomUUID()}`, reason: 'Shrinkage before checkout' },
      { actorId: adminId, requestId: `req-${randomUUID()}` },
      db,
    ); // stock becomes 5, 2 reserved => only 3 available for cart item qty 5
    const beforeOrders = await db.order.count();
    const beforePayments = await db.payment.count();
    const beforeMovements = await db.inventoryMovement.count();
    const insRes = await fetch(`${baseUrl}/api/v1/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${custAToken}`,
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'Idempotency-Key': `ins-${randomUUID()}`,
      },
      body: JSON.stringify({ paymentMethod: 'COD', shippingAddress: defaultAddress }),
    });
    assert.equal(insRes.status, 409);
    assert.equal(((await insRes.json()) as { code: string }).code, 'INSUFFICIENT_STOCK');
    assert.equal(await db.order.count(), beforeOrders);
    assert.equal(await db.payment.count(), beforePayments);
    assert.equal(await db.inventoryMovement.count(), beforeMovements);
    // Restore stock so subsequent tests have plenty of stock
    await restockVariant(
      { variantId, quantity: 25, operationId: `restock-${randomUUID()}`, reason: 'Restore after test' },
      { actorId: adminId, requestId: `req-${randomUUID()}` },
      db,
    );
  });

  it('executes complete end-to-end customer HTTP workflow (cart -> checkout -> list -> detail -> cancel)', async () => {
    await addItemHttp(custBToken, 3);
    const cartRes = await fetch(`${baseUrl}/api/v1/cart`, {
      headers: { Authorization: `Bearer ${custBToken}` },
    });
    const cartJson = (await cartRes.json()) as { data: { cart: { version: number } } };

    const createRes = await fetch(`${baseUrl}/api/v1/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${custBToken}`,
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'Idempotency-Key': `e2e-cust-${randomUUID()}`,
      },
      body: JSON.stringify({
        paymentMethod: 'COD',
        expectedCartVersion: cartJson.data.cart.version,
        shippingAddress: defaultAddress,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = ((await createRes.json()) as { data: { order: { id: string } } }).data.order;

    const listRes = await fetch(`${baseUrl}/api/v1/orders`, {
      headers: { Authorization: `Bearer ${custBToken}` },
    });
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as { data: { orders: Array<{ id: string }> } };
    assert.ok(listJson.data.orders.some((o) => o.id === created.id));

    const detailRes = await fetch(`${baseUrl}/api/v1/orders/${created.id}`, {
      headers: { Authorization: `Bearer ${custBToken}` },
    });
    assert.equal(detailRes.status, 200);

    const cancelRes = await fetch(`${baseUrl}/api/v1/orders/${created.id}/cancel`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${custBToken}`,
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'Idempotency-Key': `e2e-cancel-${randomUUID()}`,
      },
      body: JSON.stringify({ reason: 'Changed mind' }),
    });
    assert.equal(cancelRes.status, 200);
    const cancelled = ((await cancelRes.json()) as { data: { order: { orderStatus: string } } }).data.order;
    assert.equal(cancelled.orderStatus, 'CANCELLED');

    const releaseMoves = await db.inventoryMovement.findMany({
      where: { orderId: created.id, movementType: 'RELEASE' },
    });
    assert.equal(releaseMoves.length, 1);
    assert.equal(releaseMoves[0]?.quantityDelta, -3);
  });

  it('executes complete end-to-end admin HTTP workflow (checkout -> process -> ship -> deliver -> cod-collect)', async () => {
    await addItemHttp(custBToken, 2);
    const createRes = await fetch(`${baseUrl}/api/v1/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${custBToken}`,
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'Idempotency-Key': `e2e-adm-${randomUUID()}`,
      },
      body: JSON.stringify({ paymentMethod: 'COD', shippingAddress: defaultAddress }),
    });
    assert.equal(createRes.status, 201);
    const orderId = ((await createRes.json()) as { data: { order: { id: string } } }).data.order.id;

    const getAdm = await fetch(`${baseUrl}/api/v1/admin/orders/${orderId}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(getAdm.status, 200);

    const proc = await fetch(`${baseUrl}/api/v1/admin/orders/${orderId}/process`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `proc-${randomUUID()}`,
      },
      body: JSON.stringify({ reason: 'Packing' }),
    });
    assert.equal(proc.status, 200);

    const ship = await fetch(`${baseUrl}/api/v1/admin/orders/${orderId}/ship`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `ship-${randomUUID()}`,
      },
      body: JSON.stringify({ reason: 'Dispatched' }),
    });
    assert.equal(ship.status, 200);

    const deliver = await fetch(`${baseUrl}/api/v1/admin/orders/${orderId}/deliver`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `del-${randomUUID()}`,
      },
      body: JSON.stringify({ reason: 'Delivered' }),
    });
    assert.equal(deliver.status, 200);
    const deliveredJson = (await deliver.json()) as {
      data: { order: { orderStatus: string; paymentStatus: string } };
    };
    assert.equal(deliveredJson.data.order.orderStatus, 'DELIVERED');
    assert.equal(deliveredJson.data.order.paymentStatus, 'UNPAID');

    const collect = await fetch(`${baseUrl}/api/v1/admin/orders/${orderId}/cod-collect`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `col-${randomUUID()}`,
      },
      body: JSON.stringify({ codCollectionReference: 'COD-REF-4355B', reason: 'Cash received' }),
    });
    assert.equal(collect.status, 200);
    const collectedJson = (await collect.json()) as {
      data: {
        order: {
          orderStatus: string;
          paymentStatus: string;
          soldCountApplied: boolean;
          payments: Array<{ status: string }>;
          statusHistory: Array<{ fromStatus: string | null; toStatus: string }>;
        };
      };
    };
    assert.equal(collectedJson.data.order.paymentStatus, 'PAID');
    assert.equal(collectedJson.data.order.payments[0]?.status, 'PAID');
    assert.equal(collectedJson.data.order.soldCountApplied, true);
    assert.deepEqual(
      collectedJson.data.order.statusHistory.map((h) => [h.fromStatus, h.toStatus]),
      [
        [null, 'CONFIRMED'],
        ['CONFIRMED', 'PROCESSING'],
        ['PROCESSING', 'SHIPPED'],
        ['SHIPPED', 'DELIVERED'],
      ],
    );

    const deductMoves = await db.inventoryMovement.findMany({
      where: { orderId, movementType: 'DEDUCT' },
    });
    assert.equal(deductMoves.length, 1);
    assert.equal(deductMoves[0]?.quantityDelta, -2);

    const prod = await db.product.findUniqueOrThrow({ where: { id: productId } });
    assert.equal(prod.soldCount, 2);

    const audits = await db.adminAuditLog.findMany({
      where: { entityType: 'Order', entityId: orderId },
      orderBy: { createdAt: 'asc' },
    });
    assert.deepEqual(
      audits.map((a) => a.action),
      ['ORDER_PROCESSING_STARTED', 'ORDER_SHIPPED', 'ORDER_DELIVERED', 'ORDER_COD_COLLECTED'],
    );
  });

  it('enforces per-user 429 rate limit on POST /api/v1/orders', async () => {
    for (let i = 0; i < 20; i += 1) {
      const res = await fetch(`${baseUrl}/api/v1/orders`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${custRateToken}`,
          Origin: ORIGIN,
          'Content-Type': 'application/json',
          'Idempotency-Key': `rl-${i}-${randomUUID()}`,
        },
        body: JSON.stringify({ paymentMethod: 'COD', shippingAddress: defaultAddress }),
      });
      assert.equal(res.status, 409);
    }

    const limited = await fetch(`${baseUrl}/api/v1/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${custRateToken}`,
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'Idempotency-Key': `rl-over-${randomUUID()}`,
      },
      body: JSON.stringify({ paymentMethod: 'COD', shippingAddress: defaultAddress }),
    });
    assert.equal(limited.status, 429);
    assert.equal(((await limited.json()) as { code: string }).code, 'RATE_LIMITED');
  });
});
