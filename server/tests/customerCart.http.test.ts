import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { createApp } from '../src/app.js';
import { CART_CSRF_COOKIE_NAME, GUEST_CART_COOKIE_NAME } from '../src/utils/cookies.js';
import { signAccessToken } from '../src/utils/crypto.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const TEST_DB = 'ecommerce_customer_cart_4343b_http_test';
const ORIGIN = 'http://localhost:5173';

const baseUrlDb = new URL(process.env.DATABASE_URL ?? '');
const testDbUrl = new URL(baseUrlDb.toString());
testDbUrl.pathname = `/${TEST_DB}`;

const pgEnv = { ...process.env, PGPASSWORD: decodeURIComponent(baseUrlDb.password) };
const pgHostArgs = [
  '-U',
  decodeURIComponent(baseUrlDb.username),
  '-h',
  baseUrlDb.hostname,
  '-p',
  baseUrlDb.port || '5432',
];

function runPsql(dbName: string, sql: string): void {
  execFileSync(
    PSQL_EXE,
    [...pgHostArgs, '-d', dbName, '-v', 'ON_ERROR_STOP=1', '-c', sql],
    { env: pgEnv, stdio: 'pipe' },
  );
}

describe('Phase 4.3.4.3-B Customer Cart HTTP Integration (Disposable PostgreSQL)', () => {
  let db: PrismaClient;
  let baseUrl = '';
  let closeServer: () => Promise<void>;
  let customerToken = '';
  let adminToken = '';
  let variantUsdId = '';
  let variantEurId = '';
  let variantInactiveId = '';

  before(async () => {
    runPsql('postgres', `DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE);`);
    runPsql('postgres', `CREATE DATABASE "${TEST_DB}";`);
    execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: testDbUrl.toString() },
      shell: true,
      stdio: 'pipe',
    });

    db = new PrismaClient({ datasources: { db: { url: testDbUrl.toString() } } });
    await db.$connect();

    const customer = await db.user.create({
      data: {
        email: `cust-${randomUUID()}@example.com`,
        passwordHash: 'hash',
        fullName: 'Customer One',
        role: 'CUSTOMER',
      },
    });
    const admin = await db.user.create({
      data: {
        email: `admin-${randomUUID()}@example.com`,
        passwordHash: 'hash',
        fullName: 'Admin One',
        role: 'ADMIN',
      },
    });

    customerToken = await signAccessToken({ userId: customer.id, role: 'CUSTOMER', tokenVersion: 1 });
    adminToken = await signAccessToken({ userId: admin.id, role: 'ADMIN', tokenVersion: 1 });

    const cat = await db.category.create({
      data: { name: 'Apparel', slug: `apparel-${randomUUID()}`, isActive: true },
    });
    const prod = await db.product.create({
      data: {
        categoryId: cat.id,
        name: 'T-Shirt',
        slug: `t-shirt-${randomUUID()}`,
        basePriceMinor: 2500n,
        currencyCode: 'USD',
        isActive: true,
      },
    });
    const vUsd = await db.productVariant.create({
      data: {
        productId: prod.id,
        sku: `SKU-USD-${randomUUID()}`,
        title: 'Medium',
        priceMinor: 2500n,
        currencyCode: 'USD',
        stockQuantity: 10,
        reservedQuantity: 2,
        isActive: true,
      },
    });
    const vEur = await db.productVariant.create({
      data: {
        productId: prod.id,
        sku: `SKU-EUR-${randomUUID()}`,
        title: 'Large EUR',
        priceMinor: 2200n,
        currencyCode: 'EUR',
        stockQuantity: 10,
        reservedQuantity: 0,
        isActive: true,
      },
    });
    const vInactive = await db.productVariant.create({
      data: {
        productId: prod.id,
        sku: `SKU-INACT-${randomUUID()}`,
        title: 'Inactive',
        priceMinor: 2500n,
        currencyCode: 'USD',
        stockQuantity: 10,
        reservedQuantity: 0,
        isActive: false,
      },
    });

    variantUsdId = vUsd.id;
    variantEurId = vEur.id;
    variantInactiveId = vInactive.id;

    const app = createApp({
      db,
      corsOrigins: [ORIGIN],
      cartRateLimits: { readMax: 100, customerMutationMax: 100, windowMs: 60_000 },
      cartCookiePolicy: { secure: false, sameSite: 'lax' },
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    closeServer = async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    };
  });

  after(async () => {
    await closeServer();
    await db.$disconnect();
    runPsql('postgres', `DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE);`);
  });

  it('enforces auth (401), CUSTOMER-only RBAC (403 ADMIN), Origin/Referer (403), and preserves GET /cart/csrf', async () => {
    // Unauthenticated GET -> 401
    const unauth = await fetch(`${baseUrl}/api/v1/cart`);
    assert.equal(unauth.status, 401);
    const unauthBody = (await unauth.json()) as { success: boolean; code: string; requestId: string };
    assert.equal(unauthBody.success, false);
    assert.equal(unauthBody.code, 'UNAUTHORIZED');
    assert.ok(unauthBody.requestId);

    // ADMIN rejected across all customer endpoints -> 403 FORBIDDEN
    const adminGet = await fetch(`${baseUrl}/api/v1/cart`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(adminGet.status, 403);

    const adminPost = await fetch(`${baseUrl}/api/v1/cart/items`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminToken}`,
        origin: ORIGIN,
        'content-type': 'application/json',
        'idempotency-key': 'admin-k1',
      },
      body: JSON.stringify({ variantId: variantUsdId, quantity: 1 }),
    });
    assert.equal(adminPost.status, 403);

    // Missing Origin and Referer on CUSTOMER POST -> 403 CSRF_INVALID
    const missingOrigin = await fetch(`${baseUrl}/api/v1/cart/items`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${customerToken}`,
        'content-type': 'application/json',
        'idempotency-key': 'no-origin-k1',
      },
      body: JSON.stringify({ variantId: variantUsdId, quantity: 1 }),
    });
    assert.equal(missingOrigin.status, 403);
    const missingOriginBody = (await missingOrigin.json()) as { code: string };
    assert.equal(missingOriginBody.code, 'CSRF_INVALID');

    // Existing GET /api/v1/cart/csrf still works unchanged
    const csrfRes = await fetch(`${baseUrl}/api/v1/cart/csrf`);
    assert.equal(csrfRes.status, 200);
    assert.ok(
      csrfRes.headers.getSetCookie().some((c) => c.startsWith(`${CART_CSRF_COOKIE_NAME}=`)),
    );
  });

  it('validates Idempotency-Key, request schemas, and domain 409 errors with consistent envelopes', async () => {
    // Missing Idempotency-Key -> 400 VALIDATION_ERROR
    const missingIdem = await fetch(`${baseUrl}/api/v1/cart/items`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${customerToken}`,
        origin: ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ variantId: variantUsdId, quantity: 1 }),
    });
    assert.equal(missingIdem.status, 400);

    // Invalid body (client-supplied price & quantity=0) -> 400 VALIDATION_ERROR
    const badBody = await fetch(`${baseUrl}/api/v1/cart/items`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${customerToken}`,
        origin: ORIGIN,
        'content-type': 'application/json',
        'idempotency-key': 'bad-body-1',
      },
      body: JSON.stringify({ variantId: variantUsdId, quantity: 0, unitPriceMinor: 1 }),
    });
    assert.equal(badBody.status, 400);

    // Invalid path param on PATCH -> 400 VALIDATION_ERROR
    const badParam = await fetch(`${baseUrl}/api/v1/cart/items/not-a-uuid`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${customerToken}`,
        origin: ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ quantity: 1, expectedVersion: 1 }),
    });
    assert.equal(badParam.status, 400);
  });

  it('supports GET empty cart, POST 201/200, ETag, PATCH conflicts, DELETE expectedVersion parsing, and ignores cara_gc', async () => {
    // GET empty cart (no ETag header when cart.id === null)
    const emptyRes = await fetch(`${baseUrl}/api/v1/cart`, {
      headers: {
        authorization: `Bearer ${customerToken}`,
        cookie: `${GUEST_CART_COOKIE_NAME}=unrelated-guest-token`,
      },
    });
    assert.equal(emptyRes.status, 200);
    assert.doesNotMatch(emptyRes.headers.get('etag') ?? '', /^"\d+"$/);
    const emptyJson = (await emptyRes.json()) as { data: { cart: { id: string | null; version: number } } };
    assert.equal(emptyJson.data.cart.id, null);
    assert.equal(emptyJson.data.cart.version, 0);

    // POST new item -> 201, ETag "1", ignores unrelated cara_gc
    const post1 = await fetch(`${baseUrl}/api/v1/cart/items`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${customerToken}`,
        origin: ORIGIN,
        cookie: `${GUEST_CART_COOKIE_NAME}=unrelated-guest-token`,
        'content-type': 'application/json',
        'idempotency-key': 'http-add-1',
      },
      body: JSON.stringify({ variantId: variantUsdId, quantity: 2 }),
    });
    assert.equal(post1.status, 201);
    assert.equal(post1.headers.get('etag'), '"1"');
    const post1Json = (await post1.json()) as {
      data: { cart: { version: number; items: Array<{ id: string; quantity: number }> } };
    };
    assert.equal(post1Json.data.cart.version, 1);
    const itemId = post1Json.data.cart.items[0].id;

    // POST increment existing item -> 200, ETag "2"
    const post2 = await fetch(`${baseUrl}/api/v1/cart/items`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${customerToken}`,
        origin: ORIGIN,
        'content-type': 'application/json',
        'idempotency-key': 'http-add-2',
      },
      body: JSON.stringify({ variantId: variantUsdId, quantity: 1 }),
    });
    assert.equal(post2.status, 200);
    assert.equal(post2.headers.get('etag'), '"2"');

    // Domain 409 checks: currency mismatch, inactive variant, insufficient stock
    const eurRes = await fetch(`${baseUrl}/api/v1/cart/items`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${customerToken}`,
        origin: ORIGIN,
        'content-type': 'application/json',
        'idempotency-key': 'http-eur-1',
      },
      body: JSON.stringify({ variantId: variantEurId, quantity: 1 }),
    });
    assert.equal(eurRes.status, 409);
    assert.equal(((await eurRes.json()) as { code: string }).code, 'CURRENCY_MISMATCH');

    const inactRes = await fetch(`${baseUrl}/api/v1/cart/items`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${customerToken}`,
        origin: ORIGIN,
        'content-type': 'application/json',
        'idempotency-key': 'http-inact-1',
      },
      body: JSON.stringify({ variantId: variantInactiveId, quantity: 1 }),
    });
    assert.equal(inactRes.status, 409);
    assert.equal(((await inactRes.json()) as { code: string }).code, 'ITEM_UNAVAILABLE');

    const stockRes = await fetch(`${baseUrl}/api/v1/cart/items`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${customerToken}`,
        origin: ORIGIN,
        'content-type': 'application/json',
        'idempotency-key': 'http-stk-1',
      },
      body: JSON.stringify({ variantId: variantUsdId, quantity: 10 }),
    });
    assert.equal(stockRes.status, 409);
    assert.equal(((await stockRes.json()) as { code: string }).code, 'INSUFFICIENT_STOCK');

    // PATCH stale expectedVersion -> 409 CART_VERSION_CONFLICT with currentVersion & cart
    const stalePatch = await fetch(`${baseUrl}/api/v1/cart/items/${itemId}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${customerToken}`,
        origin: ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ quantity: 5, expectedVersion: 1 }),
    });
    assert.equal(stalePatch.status, 409);
    const staleBody = (await stalePatch.json()) as {
      code: string;
      details: { currentVersion: number; cart: { version: number } };
    };
    assert.equal(staleBody.code, 'CART_VERSION_CONFLICT');
    assert.equal(staleBody.details.currentVersion, 2);
    assert.equal(staleBody.details.cart.version, 2);

    // Valid PATCH -> 200, ETag "3"
    const okPatch = await fetch(`${baseUrl}/api/v1/cart/items/${itemId}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${customerToken}`,
        origin: ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ quantity: 4, expectedVersion: 2 }),
    });
    assert.equal(okPatch.status, 200);
    assert.equal(okPatch.headers.get('etag'), '"3"');

    // DELETE missing version -> 400; conflicting query & If-Match -> 400; valid If-Match -> 200, ETag "4"
    const delMissingVer = await fetch(`${baseUrl}/api/v1/cart/items/${itemId}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${customerToken}`, origin: ORIGIN },
    });
    assert.equal(delMissingVer.status, 400);

    const delConflictVer = await fetch(`${baseUrl}/api/v1/cart/items/${itemId}?expectedVersion=3`, {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${customerToken}`,
        origin: ORIGIN,
        'if-match': '"2"',
      },
    });
    assert.equal(delConflictVer.status, 400);

    const delOk = await fetch(`${baseUrl}/api/v1/cart/items/${itemId}`, {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${customerToken}`,
        origin: ORIGIN,
        'if-match': '"3"',
      },
    });
    assert.equal(delOk.status, 200);
    assert.equal(delOk.headers.get('etag'), '"4"');
    const delJson = (await delOk.json()) as { data: { cart: { items: unknown[]; version: number } } };
    assert.equal(delJson.data.cart.version, 4);
    assert.equal(delJson.data.cart.items.length, 0);
  });

  it('LOW-2: replays HTTP POST idempotently with identical status/ETag and keeps PATCH no-op version unchanged', async () => {
    const postNew = await fetch(`${baseUrl}/api/v1/cart/items`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${customerToken}`,
        origin: ORIGIN,
        'content-type': 'application/json',
        'idempotency-key': 'http-low2-replay',
      },
      body: JSON.stringify({ variantId: variantUsdId, quantity: 2 }),
    });
    assert.equal(postNew.status, 201);
    const etagAfterPost = postNew.headers.get('etag');
    const postNewJson = (await postNew.json()) as {
      data: { cart: { version: number; items: Array<{ id: string; quantity: number }> } };
    };
    const itemId = postNewJson.data.cart.items[0].id;

    // Identical HTTP POST replay -> same 201 status, same ETag, same version & quantity
    const postReplay = await fetch(`${baseUrl}/api/v1/cart/items`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${customerToken}`,
        origin: ORIGIN,
        'content-type': 'application/json',
        'idempotency-key': 'http-low2-replay',
      },
      body: JSON.stringify({ variantId: variantUsdId, quantity: 2 }),
    });
    assert.equal(postReplay.status, 201);
    assert.equal(postReplay.headers.get('etag'), etagAfterPost);
    const postReplayJson = (await postReplay.json()) as {
      data: { cart: { version: number; items: Array<{ quantity: number }> } };
    };
    assert.equal(postReplayJson.data.cart.version, postNewJson.data.cart.version);
    assert.equal(postReplayJson.data.cart.items[0].quantity, 2);

    // HTTP PATCH no-op (same quantity & unchanged price) -> 200, version & ETag unchanged
    const patchNoop = await fetch(`${baseUrl}/api/v1/cart/items/${itemId}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${customerToken}`,
        origin: ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        quantity: 2,
        expectedVersion: postNewJson.data.cart.version,
      }),
    });
    assert.equal(patchNoop.status, 200);
    assert.equal(patchNoop.headers.get('etag'), etagAfterPost);
    const patchNoopJson = (await patchNoop.json()) as { data: { cart: { version: number } } };
    assert.equal(patchNoopJson.data.cart.version, postNewJson.data.cart.version);
  });

  it('LOW-1: enforces Origin/Referer allowlist variants and per-user customer mutation 429 rate limit', async () => {
    const invalidOrigins: Array<{ name: string; headers: Record<string, string>; expectedCode: string }> = [
      { name: 'malformed origin', headers: { origin: 'not-a-url' }, expectedCode: 'CORS_ORIGIN_DENIED' },
      { name: 'untrusted origin', headers: { origin: 'https://evil.example' }, expectedCode: 'CORS_ORIGIN_DENIED' },
      { name: 'malformed referer', headers: { referer: ':::bad-url:::' }, expectedCode: 'CSRF_INVALID' },
      { name: 'untrusted referer', headers: { referer: 'https://evil.example/page' }, expectedCode: 'CSRF_INVALID' },
    ];

    for (const tc of invalidOrigins) {
      const res = await fetch(`${baseUrl}/api/v1/cart/items`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${customerToken}`,
          'content-type': 'application/json',
          'idempotency-key': `bad-orig-${tc.name.replace(/\s+/g, '-')}`,
          ...tc.headers,
        },
        body: JSON.stringify({ variantId: variantUsdId, quantity: 1 }),
      });
      assert.equal(res.status, 403, `Expected 403 for ${tc.name}`);
      assert.equal(((await res.json()) as { code: string }).code, tc.expectedCode);
    }

    // Valid Referer fallback succeeds
    const validReferer = await fetch(`${baseUrl}/api/v1/cart/items`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${customerToken}`,
        referer: `${ORIGIN}/shop.html`,
        'content-type': 'application/json',
        'idempotency-key': 'valid-referer-1',
      },
      body: JSON.stringify({ variantId: variantUsdId, quantity: 1 }),
    });
    assert.equal(validReferer.status, 200);

    // Per-user customerMutation rate limit on dedicated app instance
    const rlApp = createApp({
      db,
      corsOrigins: [ORIGIN],
      cartRateLimits: { customerMutationMax: 2, windowMs: 60_000 },
      cartCookiePolicy: { secure: false, sameSite: 'lax' },
    });
    const rlServer = rlApp.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => rlServer.once('listening', resolve));
    const rlUrl = `http://127.0.0.1:${(rlServer.address() as AddressInfo).port}`;

    try {
      for (let i = 0; i < 2; i++) {
        const okRes = await fetch(`${rlUrl}/api/v1/cart/items`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${customerToken}`,
            origin: ORIGIN,
            'content-type': 'application/json',
            'idempotency-key': `rl-ok-${i}`,
          },
          body: JSON.stringify({ variantId: variantUsdId, quantity: 1 }),
        });
        assert.equal(okRes.status, 200);
      }

      const limitedRes = await fetch(`${rlUrl}/api/v1/cart/items`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${customerToken}`,
          origin: ORIGIN,
          'content-type': 'application/json',
          'idempotency-key': 'rl-exceeded',
        },
        body: JSON.stringify({ variantId: variantUsdId, quantity: 1 }),
      });
      assert.equal(limitedRes.status, 429);
      assert.equal(((await limitedRes.json()) as { code: string }).code, 'RATE_LIMITED');
    } finally {
      rlServer.closeAllConnections();
      await new Promise<void>((resolve) => rlServer.close(() => resolve()));
    }
  });
});
