import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { createApp } from '../src/app.js';
import { MAX_GUEST_CART_TOKENS } from '../src/services/guestCart.service.js';
import {
  CART_COOKIE_PATH,
  CART_CSRF_COOKIE_NAME,
  GUEST_CART_COOKIE_NAME,
} from '../src/utils/cookies.js';
import {
  hashCartCsrfSession,
  hashGuestCartToken,
  signAccessToken,
} from '../src/utils/crypto.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const TEST_DB = 'ecommerce_guest_cart_43601_http_test';
const ORIGIN = 'http://localhost:5173';
const PRISMA_CLI_JS = path.resolve(process.cwd(), 'node_modules/prisma/build/index.js');

if (!/^[a-z0-9_]+_test$/.test(TEST_DB)) {
  throw new Error(`Invalid disposable test database name: ${TEST_DB}`);
}

const rawDbUrl = process.env.DATABASE_URL ?? '';
const baseUrlDb = new URL(rawDbUrl);
if (baseUrlDb.hostname !== 'localhost' && baseUrlDb.hostname !== '127.0.0.1') {
  throw new Error(`Refusing to run disposable test DB against non-localhost host: ${baseUrlDb.hostname}`);
}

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
    { env: pgEnv, shell: false, stdio: 'pipe' },
  );
}

function getSetCookies(res: Response): string[] {
  return typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
}

function findSetCookie(setCookies: string[], name: string): string | undefined {
  return setCookies.find((header) => header.startsWith(`${name}=`));
}

function extractCookieValue(setCookies: string[], name: string): string | undefined {
  const header = findSetCookie(setCookies, name);
  if (!header) return undefined;
  return header.slice(name.length + 1).split(';')[0];
}

function isCookieCleared(setCookies: string[], name: string): boolean {
  const header = findSetCookie(setCookies, name);
  if (!header) return false;
  return (
    header.startsWith(`${name}=;`) ||
    header.includes('Max-Age=0') ||
    header.includes('Expires=Thu, 01 Jan 1970')
  );
}

function assertNoSensitiveFields(
  bodyText: string,
  secrets: {
    rawTokens?: string[];
    tokenHashes?: string[];
    csrfSessionIds?: string[];
    csrfSessionHashes?: string[];
  } = {},
): void {
  assert.equal(bodyText.includes('stockQuantity'), false, 'Response must not expose stockQuantity');
  assert.equal(bodyText.includes('reservedQuantity'), false, 'Response must not expose reservedQuantity');
  assert.equal(bodyText.includes('guestTokenHash'), false, 'Response must not expose guestTokenHash');
  assert.equal(bodyText.includes('csrfSessionHash'), false, 'Response must not expose csrfSessionHash');

  for (const val of [
    ...(secrets.rawTokens ?? []),
    ...(secrets.tokenHashes ?? []),
    ...(secrets.csrfSessionIds ?? []),
    ...(secrets.csrfSessionHashes ?? []),
  ]) {
    if (val) {
      assert.equal(bodyText.includes(val), false, `Response leaked sensitive value: ${val.slice(0, 8)}...`);
    }
  }
}

async function issueCartCsrfSession(baseUrl: string): Promise<{ csrfSid: string; csrfToken: string }> {
  const res = await fetch(`${baseUrl}/api/v1/cart/csrf`);
  assert.equal(res.status, 200);
  const csrfSid = extractCookieValue(getSetCookies(res), CART_CSRF_COOKIE_NAME);
  assert.ok(csrfSid, 'Expected cara_cart_csrf cookie');
  const json = (await res.json()) as { success: boolean; data: { csrfToken: string } };
  assert.equal(json.success, true);
  assert.ok(json.data.csrfToken);
  return { csrfSid, csrfToken: json.data.csrfToken };
}

describe('Phase 4.3.6.0.1 Guest Cart HTTP Integration (Disposable PostgreSQL)', () => {
  let db: PrismaClient;
  let baseUrl = '';
  let closeServer: () => Promise<void>;

  let customerToken = '';
  let variantUsdId = '';
  let variantSecondId = '';
  let variantEurId = '';
  let variantInactiveId = '';
  let variantArchivedId = '';
  let variantOosId = '';

  before(async () => {
    runPsql('postgres', `DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE);`);
    runPsql('postgres', `CREATE DATABASE "${TEST_DB}";`);
    execFileSync(process.execPath, [PRISMA_CLI_JS, 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: testDbUrl.toString() },
      shell: false,
      stdio: 'pipe',
    });

    db = new PrismaClient({ datasources: { db: { url: testDbUrl.toString() } } });
    await db.$connect();

    const customer = await db.user.create({
      data: {
        email: `guest-http-cust-${randomUUID()}@example.com`,
        passwordHash: 'hash',
        fullName: 'Guest Merge Customer',
        role: 'CUSTOMER',
      },
    });
    customerToken = await signAccessToken({ userId: customer.id, role: 'CUSTOMER', tokenVersion: 1 });

    const activeCat = await db.category.create({
      data: { name: 'Apparel', slug: `apparel-${randomUUID()}`, isActive: true },
    });
    const inactiveCat = await db.category.create({
      data: { name: 'Archived Cat', slug: `archived-${randomUUID()}`, isActive: false },
    });

    const activeProd = await db.product.create({
      data: {
        categoryId: activeCat.id,
        name: 'Classic Tee',
        slug: `classic-tee-${randomUUID()}`,
        basePriceMinor: 2500n,
        currencyCode: 'USD',
        isActive: true,
      },
    });
    const archivedProd = await db.product.create({
      data: {
        categoryId: inactiveCat.id,
        name: 'Archived Tee',
        slug: `archived-tee-${randomUUID()}`,
        basePriceMinor: 1900n,
        currencyCode: 'USD',
        isActive: true,
      },
    });

    const vUsd = await db.productVariant.create({
      data: {
        productId: activeProd.id,
        sku: `SKU-USD-${randomUUID()}`,
        title: 'Medium',
        priceMinor: 2500n,
        currencyCode: 'USD',
        stockQuantity: 15,
        reservedQuantity: 2,
        isActive: true,
      },
    });
    const vSecond = await db.productVariant.create({
      data: {
        productId: activeProd.id,
        sku: `SKU-USD2-${randomUUID()}`,
        title: 'Large',
        priceMinor: 3000n,
        currencyCode: 'USD',
        stockQuantity: 20,
        reservedQuantity: 0,
        isActive: true,
      },
    });
    const vEur = await db.productVariant.create({
      data: {
        productId: activeProd.id,
        sku: `SKU-EUR-${randomUUID()}`,
        title: 'Medium EUR',
        priceMinor: 2200n,
        currencyCode: 'EUR',
        stockQuantity: 10,
        reservedQuantity: 0,
        isActive: true,
      },
    });
    const vInactive = await db.productVariant.create({
      data: {
        productId: activeProd.id,
        sku: `SKU-INACT-${randomUUID()}`,
        title: 'Small Inactive',
        priceMinor: 2500n,
        currencyCode: 'USD',
        stockQuantity: 10,
        reservedQuantity: 0,
        isActive: false,
      },
    });
    const vArchived = await db.productVariant.create({
      data: {
        productId: archivedProd.id,
        sku: `SKU-ARCH-${randomUUID()}`,
        title: 'Archived M',
        priceMinor: 1900n,
        currencyCode: 'USD',
        stockQuantity: 10,
        reservedQuantity: 0,
        isActive: true,
      },
    });
    const vOos = await db.productVariant.create({
      data: {
        productId: activeProd.id,
        sku: `SKU-OOS-${randomUUID()}`,
        title: 'XL OOS',
        priceMinor: 2500n,
        currencyCode: 'USD',
        stockQuantity: 2,
        reservedQuantity: 2,
        isActive: true,
      },
    });

    variantUsdId = vUsd.id;
    variantSecondId = vSecond.id;
    variantEurId = vEur.id;
    variantInactiveId = vInactive.id;
    variantArchivedId = vArchived.id;
    variantOosId = vOos.id;

    const app = createApp({
      db,
      corsOrigins: [ORIGIN],
      cartCookiePolicy: { secure: false, sameSite: 'lax' },
      cartRateLimits: {
        readMax: 500,
        csrfMax: 500,
        guestMutationMax: 500,
        customerMutationMax: 500,
        mergeMax: 500,
        windowMs: 60_000,
      },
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

  it('1. Empty guest GET creates no Cart row, sets no guest cookie, and returns no ETag', async () => {
    const beforeCount = await db.cart.count();
    const res = await fetch(`${baseUrl}/api/v1/cart/guest`);
    assert.equal(res.status, 200);
    assert.doesNotMatch(res.headers.get('etag') ?? '', /^"\d+"$/);
    assert.equal(findSetCookie(getSetCookies(res), GUEST_CART_COOKIE_NAME), undefined);

    const text = await res.text();
    assertNoSensitiveFields(text);
    const json = JSON.parse(text) as { success: boolean; data: { cart: Record<string, unknown> } };
    assert.equal(json.success, true);
    assert.equal(json.data.cart.id, null);
    assert.equal(json.data.cart.ownership, 'GUEST');
    assert.equal(json.data.cart.version, 0);
    assert.deepEqual(json.data.cart.items, []);

    const afterCount = await db.cart.count();
    assert.equal(afterCount, beforeCount);
  });

  it('2-5. First POST bootstraps guest cart with cookie attributes, GET returns DTO+ETag, repeated POST increments item', async () => {
    const { csrfSid, csrfToken } = await issueCartCsrfSession(baseUrl);

    // First POST
    const post1 = await fetch(`${baseUrl}/api/v1/cart/guest/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}`,
      },
      body: JSON.stringify({ variantId: variantUsdId, quantity: 2 }),
    });

    assert.equal(post1.status, 201);
    assert.equal(post1.headers.get('etag'), '"1"');

    const setCookies1 = getSetCookies(post1);
    const gcHeader = findSetCookie(setCookies1, GUEST_CART_COOKIE_NAME);
    assert.ok(gcHeader, 'Expected cara_gc Set-Cookie header on first POST');
    assert.ok(gcHeader.includes('HttpOnly'), 'cara_gc must be HttpOnly');
    assert.ok(gcHeader.includes(`Path=${CART_COOKIE_PATH}`), 'cara_gc must use /api/v1/cart path');
    assert.ok(gcHeader.includes('SameSite=Lax'), 'cara_gc must include SameSite=Lax');

    const rawGc = extractCookieValue(setCookies1, GUEST_CART_COOKIE_NAME)!;
    assert.ok(rawGc.length >= 32);

    const post1Text = await post1.text();
    assertNoSensitiveFields(post1Text, {
      rawTokens: [rawGc],
      tokenHashes: [hashGuestCartToken(rawGc)],
      csrfSessionIds: [csrfSid],
      csrfSessionHashes: [hashCartCsrfSession(csrfSid)],
    });

    const post1Json = JSON.parse(post1Text) as {
      data: {
        cart: {
          id: string;
          ownership: string;
          version: number;
          itemCount: number;
          subtotalMinor: string;
          expiresAt: string | null;
          items: Array<{ id: string; quantity: number; unitPriceMinor: string; availableQuantity: number }>;
        };
      };
    };
    assert.equal(post1Json.data.cart.ownership, 'GUEST');
    assert.equal(post1Json.data.cart.version, 1);
    assert.equal(post1Json.data.cart.itemCount, 2);
    assert.equal(post1Json.data.cart.subtotalMinor, '5000');
    assert.ok(post1Json.data.cart.expiresAt);
    assert.equal(post1Json.data.cart.items[0].unitPriceMinor, '2500');
    assert.equal(post1Json.data.cart.items[0].availableQuantity, 13);

    // Verify DB stores only hashes, userId is null
    const dbCart = await db.cart.findUnique({ where: { id: post1Json.data.cart.id } });
    assert.ok(dbCart);
    assert.equal(dbCart.userId, null);
    assert.equal(dbCart.guestTokenHash, hashGuestCartToken(rawGc));
    assert.equal(dbCart.csrfSessionHash, hashCartCsrfSession(csrfSid));

    // Populated GET
    const getRes = await fetch(`${baseUrl}/api/v1/cart/guest`, {
      headers: {
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}; ${GUEST_CART_COOKIE_NAME}=${rawGc}`,
      },
    });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get('etag'), '"1"');
    assert.equal(findSetCookie(getSetCookies(getRes), GUEST_CART_COOKIE_NAME), undefined);
    const getText = await getRes.text();
    assertNoSensitiveFields(getText, {
      rawTokens: [rawGc],
      tokenHashes: [hashGuestCartToken(rawGc)],
      csrfSessionIds: [csrfSid],
      csrfSessionHashes: [hashCartCsrfSession(csrfSid)],
    });
    const getJson = JSON.parse(getText) as { data: { cart: { id: string; version: number; itemCount: number } } };
    assert.equal(getJson.data.cart.id, post1Json.data.cart.id);
    assert.equal(getJson.data.cart.version, 1);
    assert.equal(getJson.data.cart.itemCount, 2);

    // Repeated POST increments existing item and does not re-issue cara_gc
    const post2 = await fetch(`${baseUrl}/api/v1/cart/guest/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}; ${GUEST_CART_COOKIE_NAME}=${rawGc}`,
      },
      body: JSON.stringify({ variantId: variantUsdId, quantity: 3 }),
    });
    assert.equal(post2.status, 200);
    assert.equal(post2.headers.get('etag'), '"2"');
    assert.equal(findSetCookie(getSetCookies(post2), GUEST_CART_COOKIE_NAME), undefined);

    const post2Json = (await post2.json()) as {
      data: { cart: { version: number; itemCount: number; subtotalMinor: string } };
    };
    assert.equal(post2Json.data.cart.version, 2);
    assert.equal(post2Json.data.cart.itemCount, 5);
    assert.equal(post2Json.data.cart.subtotalMinor, '12500');
  });

  it('3. Expired and invalid guest cookies are cleared on GET without creating a cart', async () => {
    const { csrfSid } = await issueCartCsrfSession(baseUrl);

    // Invalid token format
    const invalidRes = await fetch(`${baseUrl}/api/v1/cart/guest`, {
      headers: {
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}; ${GUEST_CART_COOKIE_NAME}=bad_token`,
      },
    });
    assert.equal(invalidRes.status, 200);
    assert.doesNotMatch(invalidRes.headers.get('etag') ?? '', /^"\d+"$/);
    assert.equal(isCookieCleared(getSetCookies(invalidRes), GUEST_CART_COOKIE_NAME), true);

    // Unrecognized valid-format token
    const unknownToken = 'u'.repeat(43);
    const unknownRes = await fetch(`${baseUrl}/api/v1/cart/guest`, {
      headers: {
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}; ${GUEST_CART_COOKIE_NAME}=${unknownToken}`,
      },
    });
    assert.equal(unknownRes.status, 200);
    assert.doesNotMatch(unknownRes.headers.get('etag') ?? '', /^"\d+"$/);
    assert.equal(isCookieCleared(getSetCookies(unknownRes), GUEST_CART_COOKIE_NAME), true);

    // Expired cart in DB
    const expiredToken = 'e'.repeat(43);
    await db.cart.create({
      data: {
        guestTokenHash: hashGuestCartToken(expiredToken),
        csrfSessionHash: hashCartCsrfSession(csrfSid),
        currencyCode: 'USD',
        currencyExponent: 2,
        version: 1,
        expiresAt: new Date(Date.now() - 60_000),
      },
    });

    const expiredRes = await fetch(`${baseUrl}/api/v1/cart/guest`, {
      headers: {
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}; ${GUEST_CART_COOKIE_NAME}=${expiredToken}`,
      },
    });
    assert.equal(expiredRes.status, 200);
    assert.doesNotMatch(expiredRes.headers.get('etag') ?? '', /^"\d+"$/);
    assert.equal(isCookieCleared(getSetCookies(expiredRes), GUEST_CART_COOKIE_NAME), true);
  });

  it('6. Rejects CSRF, Origin/Referer, and validation failures', async () => {
    const { csrfSid, csrfToken } = await issueCartCsrfSession(baseUrl);

    // Missing Origin/Referer
    const noOrigin = await fetch(`${baseUrl}/api/v1/cart/guest/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrfToken,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}`,
      },
      body: JSON.stringify({ variantId: variantUsdId, quantity: 1 }),
    });
    assert.equal(noOrigin.status, 403);
    assert.equal(((await noOrigin.json()) as { code: string }).code, 'CSRF_INVALID');

    // Disallowed Origin
    const badOrigin = await fetch(`${baseUrl}/api/v1/cart/guest/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
        'X-CSRF-Token': csrfToken,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}`,
      },
      body: JSON.stringify({ variantId: variantUsdId, quantity: 1 }),
    });
    assert.equal(badOrigin.status, 403);

    // Missing CSRF header
    const noCsrfHeader = await fetch(`${baseUrl}/api/v1/cart/guest/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}`,
      },
      body: JSON.stringify({ variantId: variantUsdId, quantity: 1 }),
    });
    assert.equal(noCsrfHeader.status, 403);
    assert.equal(((await noCsrfHeader.json()) as { code: string }).code, 'CSRF_INVALID');

    // Mismatched CSRF cookie
    const otherSession = await issueCartCsrfSession(baseUrl);
    const mismatchedCsrf = await fetch(`${baseUrl}/api/v1/cart/guest/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${otherSession.csrfSid}`,
      },
      body: JSON.stringify({ variantId: variantUsdId, quantity: 1 }),
    });
    assert.equal(mismatchedCsrf.status, 403);

    // Validation error (invalid quantity / UUID)
    const badBody = await fetch(`${baseUrl}/api/v1/cart/guest/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}`,
      },
      body: JSON.stringify({ variantId: 'not-a-uuid', quantity: 0 }),
    });
    assert.equal(badBody.status, 400);
    assert.equal(((await badBody.json()) as { code: string }).code, 'VALIDATION_ERROR');

    // Currency mismatch
    const currencyMismatch = await fetch(`${baseUrl}/api/v1/cart/guest/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}`,
      },
      body: JSON.stringify({ variantId: variantEurId, quantity: 1 }),
    });
    assert.equal(currencyMismatch.status, 409);
    assert.equal(((await currencyMismatch.json()) as { code: string }).code, 'CURRENCY_MISMATCH');
  });

  it('7. Rejects inactive, archived, missing, and out-of-stock variants without persisting a cart', async () => {
    const { csrfSid, csrfToken } = await issueCartCsrfSession(baseUrl);
    const csrfHash = hashCartCsrfSession(csrfSid);

    const cases: Array<{ variantId: string; quantity: number; expectedStatus: number; expectedCode: string }> = [
      { variantId: variantInactiveId, quantity: 1, expectedStatus: 409, expectedCode: 'ITEM_UNAVAILABLE' },
      { variantId: variantArchivedId, quantity: 1, expectedStatus: 409, expectedCode: 'ITEM_UNAVAILABLE' },
      { variantId: variantOosId, quantity: 1, expectedStatus: 409, expectedCode: 'INSUFFICIENT_STOCK' },
      { variantId: randomUUID(), quantity: 1, expectedStatus: 404, expectedCode: 'VARIANT_NOT_FOUND' },
    ];

    for (const c of cases) {
      const res = await fetch(`${baseUrl}/api/v1/cart/guest/items`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-CSRF-Token': csrfToken,
          Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}`,
        },
        body: JSON.stringify({ variantId: c.variantId, quantity: c.quantity }),
      });
      assert.equal(res.status, c.expectedStatus);
      assert.equal(((await res.json()) as { code: string }).code, c.expectedCode);
      assert.equal(findSetCookie(getSetCookies(res), GUEST_CART_COOKIE_NAME), undefined);
    }

    const createdCart = await db.cart.findFirst({ where: { csrfSessionHash: csrfHash } });
    assert.equal(createdCart, null, 'Failed POST must roll back any bootstrapped cart row');
  });

  it('8-10. PATCH & DELETE support optimistic concurrency, ETag, query/If-Match, conflict/not-found errors, and invalid cookie clearing', async () => {
    const { csrfSid, csrfToken } = await issueCartCsrfSession(baseUrl);

    const add1 = await fetch(`${baseUrl}/api/v1/cart/guest/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}`,
      },
      body: JSON.stringify({ variantId: variantUsdId, quantity: 1 }),
    });
    assert.equal(add1.status, 201);
    const rawGc = extractCookieValue(getSetCookies(add1), GUEST_CART_COOKIE_NAME)!;
    const add1Json = (await add1.json()) as { data: { cart: { items: Array<{ id: string }> } } };
    const item1Id = add1Json.data.cart.items[0].id;

    // Add second item -> version 2
    const add2 = await fetch(`${baseUrl}/api/v1/cart/guest/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}; ${GUEST_CART_COOKIE_NAME}=${rawGc}`,
      },
      body: JSON.stringify({ variantId: variantSecondId, quantity: 1 }),
    });
    assert.equal(add2.status, 201);
    const add2Json = (await add2.json()) as {
      data: { cart: { version: number; items: Array<{ id: string; variantId: string }> } };
    };
    assert.equal(add2Json.data.cart.version, 2);
    const item2Id = add2Json.data.cart.items.find((i) => i.variantId === variantSecondId)!.id;

    // PATCH success -> version 3
    const patchOk = await fetch(`${baseUrl}/api/v1/cart/guest/items/${item1Id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}; ${GUEST_CART_COOKIE_NAME}=${rawGc}`,
      },
      body: JSON.stringify({ quantity: 4, expectedVersion: 2 }),
    });
    assert.equal(patchOk.status, 200);
    assert.equal(patchOk.headers.get('etag'), '"3"');
    const patchOkJson = (await patchOk.json()) as { data: { cart: { version: number; itemCount: number } } };
    assert.equal(patchOkJson.data.cart.version, 3);
    assert.equal(patchOkJson.data.cart.itemCount, 5);

    // PATCH no-op leaves version at 3
    const patchNoop = await fetch(`${baseUrl}/api/v1/cart/guest/items/${item1Id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}; ${GUEST_CART_COOKIE_NAME}=${rawGc}`,
      },
      body: JSON.stringify({ quantity: 4, expectedVersion: 3 }),
    });
    assert.equal(patchNoop.status, 200);
    assert.equal(patchNoop.headers.get('etag'), '"3"');

    // PATCH version conflict -> 409
    const patchConflict = await fetch(`${baseUrl}/api/v1/cart/guest/items/${item1Id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}; ${GUEST_CART_COOKIE_NAME}=${rawGc}`,
      },
      body: JSON.stringify({ quantity: 2, expectedVersion: 2 }),
    });
    assert.equal(patchConflict.status, 409);
    assert.equal(((await patchConflict.json()) as { code: string }).code, 'CART_VERSION_CONFLICT');

    // PATCH missing item on valid cart -> 404 without clearing valid cookie
    const patchMissingItem = await fetch(`${baseUrl}/api/v1/cart/guest/items/${randomUUID()}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}; ${GUEST_CART_COOKIE_NAME}=${rawGc}`,
      },
      body: JSON.stringify({ quantity: 2, expectedVersion: 3 }),
    });
    assert.equal(patchMissingItem.status, 404);
    assert.equal(isCookieCleared(getSetCookies(patchMissingItem), GUEST_CART_COOKIE_NAME), false);

    // PATCH with invalid guest token -> 404 AND clears invalid cookie
    const patchBadToken = await fetch(`${baseUrl}/api/v1/cart/guest/items/${item1Id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}; ${GUEST_CART_COOKIE_NAME}=invalid_gc_token`,
      },
      body: JSON.stringify({ quantity: 2, expectedVersion: 3 }),
    });
    assert.equal(patchBadToken.status, 404);
    assert.equal(isCookieCleared(getSetCookies(patchBadToken), GUEST_CART_COOKIE_NAME), true);

    // DELETE missing expectedVersion -> 400
    const delMissingVer = await fetch(`${baseUrl}/api/v1/cart/guest/items/${item1Id}`, {
      method: 'DELETE',
      headers: {
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}; ${GUEST_CART_COOKIE_NAME}=${rawGc}`,
      },
    });
    assert.equal(delMissingVer.status, 400);

    // DELETE conflicting query and If-Match -> 400
    const delConflictingInput = await fetch(
      `${baseUrl}/api/v1/cart/guest/items/${item1Id}?expectedVersion=3`,
      {
        method: 'DELETE',
        headers: {
          Origin: ORIGIN,
          'X-CSRF-Token': csrfToken,
          'If-Match': '"2"',
          Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}; ${GUEST_CART_COOKIE_NAME}=${rawGc}`,
        },
      },
    );
    assert.equal(delConflictingInput.status, 400);

    // DELETE stale expectedVersion -> 409
    const delStale = await fetch(`${baseUrl}/api/v1/cart/guest/items/${item1Id}?expectedVersion=2`, {
      method: 'DELETE',
      headers: {
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}; ${GUEST_CART_COOKIE_NAME}=${rawGc}`,
      },
    });
    assert.equal(delStale.status, 409);

    // DELETE with query expectedVersion -> version 4
    const delQuery = await fetch(`${baseUrl}/api/v1/cart/guest/items/${item1Id}?expectedVersion=3`, {
      method: 'DELETE',
      headers: {
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}; ${GUEST_CART_COOKIE_NAME}=${rawGc}`,
      },
    });
    assert.equal(delQuery.status, 200);
    assert.equal(delQuery.headers.get('etag'), '"4"');

    // DELETE with If-Match -> version 5
    const delIfMatch = await fetch(`${baseUrl}/api/v1/cart/guest/items/${item2Id}`, {
      method: 'DELETE',
      headers: {
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        'If-Match': '"4"',
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}; ${GUEST_CART_COOKIE_NAME}=${rawGc}`,
      },
    });
    assert.equal(delIfMatch.status, 200);
    assert.equal(delIfMatch.headers.get('etag'), '"5"');
    const delIfMatchJson = (await delIfMatch.json()) as {
      data: { cart: { version: number; itemCount: number; items: unknown[] } };
    };
    assert.equal(delIfMatchJson.data.cart.version, 5);
    assert.equal(delIfMatchJson.data.cart.itemCount, 0);
    assert.deepEqual(delIfMatchJson.data.cart.items, []);
  });

  it('11. Enforces guest mutation and read rate limits', async () => {
    const limitedApp = createApp({
      db,
      corsOrigins: [ORIGIN],
      cartCookiePolicy: { secure: false, sameSite: 'lax' },
      cartRateLimits: {
        readMax: 2,
        guestMutationMax: 2,
        csrfMax: 50,
        windowMs: 60_000,
      },
    });
    const limitedServer = limitedApp.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => limitedServer.once('listening', resolve));
    const limitedUrl = `http://127.0.0.1:${(limitedServer.address() as AddressInfo).port}`;

    try {
      const { csrfSid, csrfToken } = await issueCartCsrfSession(limitedUrl);

      // Read limit: 2 allowed, 3rd -> 429
      assert.equal((await fetch(`${limitedUrl}/api/v1/cart/guest`)).status, 200);
      assert.equal((await fetch(`${limitedUrl}/api/v1/cart/guest`)).status, 200);
      const readLimited = await fetch(`${limitedUrl}/api/v1/cart/guest`);
      assert.equal(readLimited.status, 429);
      assert.equal(((await readLimited.json()) as { code: string }).code, 'RATE_LIMITED');

      // Guest mutation limit: 2 allowed, 3rd -> 429
      for (let i = 0; i < 2; i++) {
        const res = await fetch(`${limitedUrl}/api/v1/cart/guest/items`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: ORIGIN,
            'X-CSRF-Token': csrfToken,
            Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}`,
          },
          body: JSON.stringify({ variantId: variantUsdId, quantity: 1 }),
        });
        assert.ok(res.status === 200 || res.status === 201);
      }

      const mutLimited = await fetch(`${limitedUrl}/api/v1/cart/guest/items`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-CSRF-Token': csrfToken,
          Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}`,
        },
        body: JSON.stringify({ variantId: variantUsdId, quantity: 1 }),
      });
      assert.equal(mutLimited.status, 429);
      assert.equal(((await mutLimited.json()) as { code: string }).code, 'RATE_LIMITED');
    } finally {
      limitedServer.closeAllConnections();
      await new Promise<void>((resolve) => limitedServer.close(() => resolve()));
    }
  });

  it('12. Enforces 16-token cap on cookie-less POSTs while keeping existing tokens valid', async () => {
    const { csrfSid, csrfToken } = await issueCartCsrfSession(baseUrl);
    const tokens: string[] = [];

    for (let i = 0; i < MAX_GUEST_CART_TOKENS; i++) {
      const res = await fetch(`${baseUrl}/api/v1/cart/guest/items`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'X-CSRF-Token': csrfToken,
          Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}`,
        },
        body: JSON.stringify({ variantId: variantSecondId, quantity: 1 }),
      });
      assert.equal(res.status, i === 0 ? 201 : 200);
      const tok = extractCookieValue(getSetCookies(res), GUEST_CART_COOKIE_NAME);
      assert.ok(tok);
      tokens.push(tok);
    }

    // 17th cookie-less POST fails with 429 GUEST_TOKEN_LIMIT_EXCEEDED
    const res17 = await fetch(`${baseUrl}/api/v1/cart/guest/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}`,
      },
      body: JSON.stringify({ variantId: variantSecondId, quantity: 1 }),
    });
    assert.equal(res17.status, 429);
    assert.equal(((await res17.json()) as { code: string }).code, 'GUEST_TOKEN_LIMIT_EXCEEDED');

    // Existing token still works at cap
    const getWithTok0 = await fetch(`${baseUrl}/api/v1/cart/guest`, {
      headers: {
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}; ${GUEST_CART_COOKIE_NAME}=${tokens[0]}`,
      },
    });
    assert.equal(getWithTok0.status, 200);
    const json = (await getWithTok0.json()) as { data: { cart: { itemCount: number } } };
    assert.equal(json.data.cart.itemCount, MAX_GUEST_CART_TOKENS);
  });

  it('13. Handles concurrent cookie-less additions sharing one CSRF session', async () => {
    const { csrfSid, csrfToken } = await issueCartCsrfSession(baseUrl);
    const concurrency = 5;

    const responses = await Promise.all(
      Array.from({ length: concurrency }, () =>
        fetch(`${baseUrl}/api/v1/cart/guest/items`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: ORIGIN,
            'X-CSRF-Token': csrfToken,
            Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}`,
          },
          body: JSON.stringify({ variantId: variantUsdId, quantity: 1 }),
        }),
      ),
    );

    const issuedTokens: string[] = [];
    for (const res of responses) {
      assert.ok(res.status === 200 || res.status === 201, `Unexpected status ${res.status}`);
      const tok = extractCookieValue(getSetCookies(res), GUEST_CART_COOKIE_NAME);
      assert.ok(tok);
      issuedTokens.push(tok);
    }

    const dbCarts = await db.cart.findMany({
      where: { csrfSessionHash: hashCartCsrfSession(csrfSid) },
      include: { items: true, guestTokens: true },
    });
    assert.equal(dbCarts.length, 1);
    assert.equal(dbCarts[0].guestTokens.length, concurrency);
    assert.equal(dbCarts[0].items.length, 1);
    assert.equal(dbCarts[0].items[0].quantity, concurrency);
    assert.equal(dbCarts[0].version, concurrency);

    // Every issued token resolves the unified cart
    const readLast = await fetch(`${baseUrl}/api/v1/cart/guest`, {
      headers: {
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}; ${GUEST_CART_COOKIE_NAME}=${issuedTokens[0]}`,
      },
    });
    assert.equal(readLast.status, 200);
    const readJson = (await readLast.json()) as { data: { cart: { itemCount: number } } };
    assert.equal(readJson.data.cart.itemCount, concurrency);
  });

  it('14-15 & regression. Guest addition followed by authenticated merge clears guest cookie and preserves customer cart behavior', async () => {
    const { csrfSid, csrfToken } = await issueCartCsrfSession(baseUrl);

    // Guest adds item
    const guestPost = await fetch(`${baseUrl}/api/v1/cart/guest/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}`,
      },
      body: JSON.stringify({ variantId: variantUsdId, quantity: 2 }),
    });
    assert.equal(guestPost.status, 201);
    const rawGc = extractCookieValue(getSetCookies(guestPost), GUEST_CART_COOKIE_NAME)!;

    // Customer adds a different item directly (regression check)
    const custPost = await fetch(`${baseUrl}/api/v1/cart/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customerToken}`,
        Origin: ORIGIN,
        'Idempotency-Key': `cust-add-${randomUUID()}`,
      },
      body: JSON.stringify({ variantId: variantSecondId, quantity: 1 }),
    });
    assert.equal(custPost.status, 201);

    // Authenticated merge
    const mergeRes = await fetch(`${baseUrl}/api/v1/cart/merge`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customerToken}`,
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        'Idempotency-Key': `merge-${randomUUID()}`,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}; ${GUEST_CART_COOKIE_NAME}=${rawGc}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(mergeRes.status, 200);
    assert.equal(isCookieCleared(getSetCookies(mergeRes), GUEST_CART_COOKIE_NAME), true);

    const mergeJson = (await mergeRes.json()) as {
      data: {
        cart: { ownership: string; itemCount: number; distinctItemCount: number };
        mergeSummary: { mergedItemCount: number };
      };
    };
    assert.equal(mergeJson.data.cart.ownership, 'CUSTOMER');
    assert.equal(mergeJson.data.cart.itemCount, 3);
    assert.equal(mergeJson.data.cart.distinctItemCount, 2);
    assert.equal(mergeJson.data.mergeSummary.mergedItemCount, 1);

    // Guest GET after merge returns empty cart and clears stale cookie
    const postMergeGuestGet = await fetch(`${baseUrl}/api/v1/cart/guest`, {
      headers: {
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSid}; ${GUEST_CART_COOKIE_NAME}=${rawGc}`,
      },
    });
    assert.equal(postMergeGuestGet.status, 200);
    assert.doesNotMatch(postMergeGuestGet.headers.get('etag') ?? '', /^"\d+"$/);
    assert.equal(isCookieCleared(getSetCookies(postMergeGuestGet), GUEST_CART_COOKIE_NAME), true);
    const postMergeGuestJson = (await postMergeGuestGet.json()) as {
      data: { cart: { id: string | null; itemCount: number } };
    };
    assert.equal(postMergeGuestJson.data.cart.id, null);
    assert.equal(postMergeGuestJson.data.cart.itemCount, 0);

    // Customer GET regression check
    const custGet = await fetch(`${baseUrl}/api/v1/cart`, {
      headers: { Authorization: `Bearer ${customerToken}` },
    });
    assert.equal(custGet.status, 200);
    const custGetJson = (await custGet.json()) as { data: { cart: { itemCount: number } } };
    assert.equal(custGetJson.data.cart.itemCount, 3);
  });
});
