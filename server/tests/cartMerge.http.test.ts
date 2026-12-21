import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { createApp } from '../src/app.js';
import { bootstrapGuestCart } from '../src/services/guestCart.service.js';
import {
  CART_COOKIE_PATH,
  CART_CSRF_COOKIE_NAME,
  GUEST_CART_COOKIE_NAME,
} from '../src/utils/cookies.js';
import { hashGuestCartToken, signAccessToken } from '../src/utils/crypto.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const EXPECTED_TEST_DB = 'ecommerce_cart_merge_4344b_test';
const ORIGIN = 'http://localhost:5173';

function buildSafeTestDbConfig() {
  const rawUrl = process.env.DATABASE_URL;
  if (!rawUrl) {
    throw new Error('DATABASE_URL is required to configure the disposable test database');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('DATABASE_URL is not a valid URL');
  }

  if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
    throw new Error(`Refusing to run disposable DB setup against non-local host: ${parsed.hostname}`);
  }

  if (
    EXPECTED_TEST_DB === 'ecommerce_dev' ||
    !/^[a-zA-Z0-9_]+$/.test(EXPECTED_TEST_DB)
  ) {
    throw new Error(`Unsafe disposable database name: ${EXPECTED_TEST_DB}`);
  }

  const testDbUrl = new URL(parsed.toString());
  testDbUrl.pathname = `/${EXPECTED_TEST_DB}`;

  if (testDbUrl.pathname === '/ecommerce_dev') {
    throw new Error('Refusing to target ecommerce_dev');
  }

  const maintenanceUrl = new URL(parsed.toString());
  maintenanceUrl.pathname = '/postgres';

  return {
    baseUrl: parsed,
    testDbName: EXPECTED_TEST_DB,
    testDbUrl,
    maintenanceUrl,
  };
}

const dbConfig = buildSafeTestDbConfig();
const pgEnv = { ...process.env, PGPASSWORD: decodeURIComponent(dbConfig.baseUrl.password) };
const pgHostArgs = [
  '-U',
  decodeURIComponent(dbConfig.baseUrl.username),
  '-h',
  dbConfig.baseUrl.hostname,
  '-p',
  dbConfig.baseUrl.port || '5432',
];

function runPsql(dbName: string, sql: string): void {
  execFileSync(
    PSQL_EXE,
    [...pgHostArgs, '-d', dbName, '-v', 'ON_ERROR_STOP=1', '-c', sql],
    { env: pgEnv, stdio: 'pipe', shell: false },
  );
}

function getSetCookies(res: Response): string[] {
  return typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
}

function extractCookieValue(setCookies: string[], cookieName: string): string | null {
  for (const header of setCookies) {
    const prefix = `${cookieName}=`;
    if (header.startsWith(prefix)) {
      const rest = header.slice(prefix.length);
      const semi = rest.indexOf(';');
      return semi === -1 ? rest : rest.slice(0, semi);
    }
  }
  return null;
}

function assertGuestCookieClearedPreservingCsrf(setCookies: string[], expectSecure = false): void {
  const guestHeaders = setCookies.filter((h) => h.startsWith(`${GUEST_CART_COOKIE_NAME}=`));
  assert.equal(guestHeaders.length, 1, 'Expected cara_gc Clear-Cookie header');
  const gc = guestHeaders[0];
  assert.ok(gc.startsWith(`${GUEST_CART_COOKIE_NAME}=;`), `Expected empty value in ${gc}`);
  assert.ok(gc.includes(`Path=${CART_COOKIE_PATH}`), `Expected Path=${CART_COOKIE_PATH} in ${gc}`);
  assert.ok(gc.includes('HttpOnly'), `Expected HttpOnly in ${gc}`);
  assert.ok(gc.includes('SameSite=Lax'), `Expected SameSite=Lax in ${gc}`);
  assert.ok(
    gc.includes('Expires=Thu, 01 Jan 1970') || gc.includes('Max-Age=0'),
    `Expected expired timestamp in ${gc}`,
  );
  if (expectSecure) {
    assert.ok(gc.includes('Secure'), `Expected Secure in ${gc}`);
  }

  const csrfHeaders = setCookies.filter((h) => h.startsWith(`${CART_CSRF_COOKIE_NAME}=`));
  assert.equal(csrfHeaders.length, 0, 'Clearing cara_gc must not clear or overwrite cara_cart_csrf');
}

function assertGuestCookieNotCleared(setCookies: string[]): void {
  const guestClearHeaders = setCookies.filter((h) => h.startsWith(`${GUEST_CART_COOKIE_NAME}=`));
  assert.equal(guestClearHeaders.length, 0, 'Error responses must preserve cara_gc');
}

describe('Phase 4.3.4.4-B Guest-to-Customer Cart Merge HTTP Integration (Disposable PostgreSQL)', () => {
  let dbSuiteLock: PrismaClient;
  let db: PrismaClient;
  let baseUrl = '';
  let closeServer: () => Promise<void>;
  let customerAId = '';
  let customerAToken = '';
  let customerBToken = '';
  let adminToken = '';
  let variantUsd1Id = '';
  let variantUsd2Id = '';
  let variantInactiveId = '';
  let productUsd1Id = '';
  let productUsd2Id = '';
  let productInactiveId = '';

  async function obtainCsrfSession(origin = ORIGIN) {
    const res = await fetch(`${baseUrl}/api/v1/cart/csrf`, {
      headers: { Origin: origin },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data: { csrfToken: string } };
    const setCookies = getSetCookies(res);
    const sessionId = extractCookieValue(setCookies, CART_CSRF_COOKIE_NAME);
    assert.ok(sessionId);
    return {
      csrfSessionId: sessionId,
      csrfToken: body.data.csrfToken,
    };
  }

  async function createGuestCartWithItem(
    csrfSessionId: string,
    variantId: string,
    productId: string,
    quantity: number,
    unitPriceMinor = 2500n,
    expiresAtOffsetSql = `clock_timestamp() + interval '7 days'`,
  ) {
    const boot = await bootstrapGuestCart({ cartCsrfSessionId: csrfSessionId }, db);
    await db.$executeRawUnsafe(
      `INSERT INTO cart_items (id, cart_id, product_id, variant_id, quantity, unit_price_minor, currency_code, currency_exponent, created_at, updated_at)
       VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3::uuid, $4, $5, 'USD', 2, clock_timestamp(), clock_timestamp())`,
      boot.cart.id,
      productId,
      variantId,
      quantity,
      unitPriceMinor,
    );
    if (expiresAtOffsetSql !== `clock_timestamp() + interval '7 days'`) {
      await db.$executeRawUnsafe(
        `UPDATE carts SET expires_at = ${expiresAtOffsetSql} WHERE id = $1::uuid`,
        boot.cart.id,
      );
    }
    return {
      cartId: boot.cart.id,
      rawGuestToken: boot.newRawGuestToken!,
    };
  }

  before(async () => {
    dbSuiteLock = new PrismaClient({
      datasources: { db: { url: `${dbConfig.maintenanceUrl.toString()}?connection_limit=1` } },
    });
    await dbSuiteLock.$connect();
    await dbSuiteLock.$executeRaw`SELECT pg_advisory_lock(hashtextextended('ecommerce_cart_merge_4344b_test_lock', 0))`;

    runPsql('postgres', `DROP DATABASE IF EXISTS "${dbConfig.testDbName}" WITH (FORCE);`);
    runPsql('postgres', `CREATE DATABASE "${dbConfig.testDbName}";`);

    const require = createRequire(import.meta.url);
    const prismaCliPath = require.resolve('prisma/build/index.js');
    execFileSync(process.execPath, [prismaCliPath, 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: dbConfig.testDbUrl.toString() },
      shell: false,
      stdio: 'pipe',
    });

    db = new PrismaClient({ datasources: { db: { url: dbConfig.testDbUrl.toString() } } });
    await db.$connect();

    const custA = await db.user.create({
      data: {
        email: `cust-a-${randomUUID()}@example.com`,
        passwordHash: 'hash',
        fullName: 'Customer A',
        role: 'CUSTOMER',
      },
    });
    const custB = await db.user.create({
      data: {
        email: `cust-b-${randomUUID()}@example.com`,
        passwordHash: 'hash',
        fullName: 'Customer B',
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

    customerAId = custA.id;
    customerAToken = await signAccessToken({ userId: custA.id, role: 'CUSTOMER', tokenVersion: 1 });
    customerBToken = await signAccessToken({ userId: custB.id, role: 'CUSTOMER', tokenVersion: 1 });
    adminToken = await signAccessToken({ userId: admin.id, role: 'ADMIN', tokenVersion: 1 });

    const cat = await db.category.create({
      data: { name: 'Apparel', slug: `apparel-${randomUUID()}`, isActive: true },
    });
    const prod1 = await db.product.create({
      data: {
        categoryId: cat.id,
        name: 'Tee One',
        slug: `tee-1-${randomUUID()}`,
        basePriceMinor: 2500n,
        currencyCode: 'USD',
        isActive: true,
      },
    });
    const prod2 = await db.product.create({
      data: {
        categoryId: cat.id,
        name: 'Tee Two',
        slug: `tee-2-${randomUUID()}`,
        basePriceMinor: 3500n,
        currencyCode: 'USD',
        isActive: true,
      },
    });
    const prodInactive = await db.product.create({
      data: {
        categoryId: cat.id,
        name: 'Archived Tee',
        slug: `tee-arch-${randomUUID()}`,
        basePriceMinor: 1500n,
        currencyCode: 'USD',
        isActive: false,
      },
    });

    productUsd1Id = prod1.id;
    productUsd2Id = prod2.id;
    productInactiveId = prodInactive.id;

    const v1 = await db.productVariant.create({
      data: {
        productId: prod1.id,
        sku: `SKU-1-${randomUUID()}`,
        title: 'M',
        priceMinor: 2500n,
        currencyCode: 'USD',
        stockQuantity: 10,
        reservedQuantity: 0,
        isActive: true,
      },
    });
    const v2 = await db.productVariant.create({
      data: {
        productId: prod2.id,
        sku: `SKU-2-${randomUUID()}`,
        title: 'L',
        priceMinor: 3500n,
        currencyCode: 'USD',
        stockQuantity: 10,
        reservedQuantity: 0,
        isActive: true,
      },
    });
    const vInact = await db.productVariant.create({
      data: {
        productId: prodInactive.id,
        sku: `SKU-INACT-${randomUUID()}`,
        title: 'S',
        priceMinor: 1500n,
        currencyCode: 'USD',
        stockQuantity: 10,
        reservedQuantity: 0,
        isActive: true,
      },
    });

    variantUsd1Id = v1.id;
    variantUsd2Id = v2.id;
    variantInactiveId = vInact.id;

    const app = createApp({
      db,
      allowedOrigins: [ORIGIN],
      cartCookiePolicy: { secure: false, sameSite: 'lax' },
      cartRateLimits: {
        windowMs: 60_000,
        mergeMax: 100,
        customerMutationMax: 200,
        readMax: 200,
        csrfMax: 200,
      },
    });

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
    closeServer = () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
  });

  after(async () => {
    await closeServer?.();
    await db?.$disconnect();
    if (dbSuiteLock) {
      await dbSuiteLock.$executeRaw`SELECT pg_advisory_unlock(hashtextextended('ecommerce_cart_merge_4344b_test_lock', 0))`;
      await dbSuiteLock.$disconnect();
    }
  });

  it('rejects unauthenticated and ADMIN callers while preserving cara_gc', async () => {
    const { csrfSessionId, csrfToken } = await obtainCsrfSession();
    const resNoAuth = await fetch(`${baseUrl}/api/v1/cart/merge`, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        'Idempotency-Key': randomUUID(),
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=some-token`,
      },
    });
    assert.equal(resNoAuth.status, 401);
    assertGuestCookieNotCleared(getSetCookies(resNoAuth));

    const resAdmin = await fetch(`${baseUrl}/api/v1/cart/merge`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        'Idempotency-Key': randomUUID(),
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=some-token`,
      },
    });
    assert.equal(resAdmin.status, 403);
    assertGuestCookieNotCleared(getSetCookies(resAdmin));
  });

  it('enforces Origin/Referer and cart CSRF validation while preserving cara_gc', async () => {
    const { csrfSessionId, csrfToken } = await obtainCsrfSession();

    const missingOrigin = await fetch(`${baseUrl}/api/v1/cart/merge`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${customerAToken}`,
        'X-CSRF-Token': csrfToken,
        'Idempotency-Key': randomUUID(),
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=tok`,
      },
    });
    assert.equal(missingOrigin.status, 403);
    assertGuestCookieNotCleared(getSetCookies(missingOrigin));

    const badOrigin = await fetch(`${baseUrl}/api/v1/cart/merge`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${customerAToken}`,
        Origin: 'https://evil.example.com',
        'X-CSRF-Token': csrfToken,
        'Idempotency-Key': randomUUID(),
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=tok`,
      },
    });
    assert.equal(badOrigin.status, 403);
    assertGuestCookieNotCleared(getSetCookies(badOrigin));

    const badCsrfToken = await fetch(`${baseUrl}/api/v1/cart/merge`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${customerAToken}`,
        Origin: ORIGIN,
        'X-CSRF-Token': 'wrong-token',
        'Idempotency-Key': randomUUID(),
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=tok`,
      },
    });
    assert.equal(badCsrfToken.status, 403);
    assertGuestCookieNotCleared(getSetCookies(badCsrfToken));
  });

  it('rejects missing/malformed Idempotency-Key and non-empty bodies with 400 while preserving cara_gc', async () => {
    const { csrfSessionId, csrfToken } = await obtainCsrfSession();

    const missingKey = await fetch(`${baseUrl}/api/v1/cart/merge`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${customerAToken}`,
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=tok`,
      },
    });
    assert.equal(missingKey.status, 400);
    assertGuestCookieNotCleared(getSetCookies(missingKey));

    const badBody = await fetch(`${baseUrl}/api/v1/cart/merge`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${customerAToken}`,
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrfToken,
        'Idempotency-Key': randomUUID(),
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=tok`,
      },
      body: JSON.stringify({ guestToken: 'spoof' }),
    });
    assert.equal(badBody.status, 400);
    assertGuestCookieNotCleared(getSetCookies(badBody));
  });

  it('rejects cross-session guest token with 403 GUEST_CART_SESSION_MISMATCH and preserves cara_gc', async () => {
    const sessionA = await obtainCsrfSession();
    const sessionB = await obtainCsrfSession();
    const boot = await createGuestCartWithItem(
      sessionA.csrfSessionId,
      variantUsd1Id,
      productUsd1Id,
      1,
    );

    const res = await fetch(`${baseUrl}/api/v1/cart/merge`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${customerAToken}`,
        Origin: ORIGIN,
        'X-CSRF-Token': sessionB.csrfToken,
        'Idempotency-Key': randomUUID(),
        Cookie: `${CART_CSRF_COOKIE_NAME}=${sessionB.csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=${boot.rawGuestToken}`,
      },
    });
    assert.equal(res.status, 403);
    const body = (await res.json()) as { code: string };
    assert.equal(body.code, 'GUEST_CART_SESSION_MISMATCH');
    assertGuestCookieNotCleared(getSetCookies(res));
  });

  it('handles no-op merges (missing cookie, expired cart, all-pruned items) without ETag on empty cart and clears cara_gc only', async () => {
    const session = await obtainCsrfSession();

    // 1. Missing cara_gc with no existing customer cart
    const resMissing = await fetch(`${baseUrl}/api/v1/cart/merge`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${customerAToken}`,
        Origin: ORIGIN,
        'X-CSRF-Token': session.csrfToken,
        'Idempotency-Key': randomUUID(),
        Cookie: `${CART_CSRF_COOKIE_NAME}=${session.csrfSessionId}`,
      },
    });
    assert.equal(resMissing.status, 200);
    assert.doesNotMatch(
      resMissing.headers.get('etag') ?? '',
      /^"\d+"$/,
      'Empty cart must not emit version ETag',
    );
    const missingBody = (await resMissing.json()) as {
      data: { cart: { id: string | null }; mergeSummary: { mergedItemCount: number } };
    };
    assert.equal(missingBody.data.cart.id, null);
    assert.equal(missingBody.data.mergeSummary.mergedItemCount, 0);
    assertGuestCookieClearedPreservingCsrf(getSetCookies(resMissing));

    // 2. Expired guest cart
    const expiredBoot = await createGuestCartWithItem(
      session.csrfSessionId,
      variantUsd1Id,
      productUsd1Id,
      1,
      2500n,
      `clock_timestamp() - interval '1 hour'`,
    );
    const resExpired = await fetch(`${baseUrl}/api/v1/cart/merge`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${customerAToken}`,
        Origin: ORIGIN,
        'X-CSRF-Token': session.csrfToken,
        'Idempotency-Key': randomUUID(),
        Cookie: `${CART_CSRF_COOKIE_NAME}=${session.csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=${expiredBoot.rawGuestToken}`,
      },
    });
    assert.equal(resExpired.status, 200);
    assert.doesNotMatch(resExpired.headers.get('etag') ?? '', /^"\d+"$/);
    assertGuestCookieClearedPreservingCsrf(getSetCookies(resExpired));

    // 3. All-pruned guest items
    const prunedBoot = await createGuestCartWithItem(
      session.csrfSessionId,
      variantInactiveId,
      productInactiveId,
      2,
      1500n,
    );
    const resPruned = await fetch(`${baseUrl}/api/v1/cart/merge`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${customerAToken}`,
        Origin: ORIGIN,
        'X-CSRF-Token': session.csrfToken,
        'Idempotency-Key': randomUUID(),
        Cookie: `${CART_CSRF_COOKIE_NAME}=${session.csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=${prunedBoot.rawGuestToken}`,
      },
    });
    assert.equal(resPruned.status, 200);
    assert.doesNotMatch(resPruned.headers.get('etag') ?? '', /^"\d+"$/);
    const prunedBody = (await resPruned.json()) as {
      data: {
        cart: { id: string | null };
        mergeSummary: { mergedItemCount: number; adjustments: Array<{ reason: string }> };
      };
    };
    assert.equal(prunedBody.data.cart.id, null);
    assert.equal(prunedBody.data.mergeSummary.mergedItemCount, 0);
    assert.ok(prunedBody.data.mergeSummary.adjustments.length > 0);
    assertGuestCookieClearedPreservingCsrf(getSetCookies(resPruned));
  });

  it('merges into new and existing customer carts, replays COMPLETED with and without cara_gc, and rejects conflicting token', async () => {
    const session = await obtainCsrfSession();
    const boot1 = await createGuestCartWithItem(
      session.csrfSessionId,
      variantUsd1Id,
      productUsd1Id,
      2,
    );
    // Issue a second valid token T2 in the SAME CSRF session S1 for the conflict test
    const boot2 = await bootstrapGuestCart({ cartCsrfSessionId: session.csrfSessionId }, db);
    assert.equal(boot2.cart.id, boot1.cartId);
    assert.ok(boot2.newRawGuestToken);
    assert.notEqual(
      hashGuestCartToken(boot1.rawGuestToken),
      hashGuestCartToken(boot2.newRawGuestToken),
    );

    const idemKey1 = randomUUID();
    const res1 = await fetch(`${baseUrl}/api/v1/cart/merge`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${customerAToken}`,
        Origin: ORIGIN,
        'X-CSRF-Token': session.csrfToken,
        'Idempotency-Key': idemKey1,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${session.csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=${boot1.rawGuestToken}`,
      },
    });
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get('etag'), '"1"');
    assertGuestCookieClearedPreservingCsrf(getSetCookies(res1));
    const body1 = (await res1.json()) as {
      data: { cart: { id: string; version: number; items: Array<{ quantity: number }> }; mergeSummary: { mergedItemCount: number } };
    };
    assert.equal(body1.data.cart.version, 1);
    assert.equal(body1.data.cart.items[0].quantity, 2);
    assert.equal(body1.data.mergeSummary.mergedItemCount, 1);

    // Replay WITH original cara_gc
    const resReplayWithCookie = await fetch(`${baseUrl}/api/v1/cart/merge`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${customerAToken}`,
        Origin: ORIGIN,
        'X-CSRF-Token': session.csrfToken,
        'Idempotency-Key': idemKey1,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${session.csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=${boot1.rawGuestToken}`,
      },
    });
    assert.equal(resReplayWithCookie.status, 200);
    assert.equal(resReplayWithCookie.headers.get('etag'), '"1"');
    assertGuestCookieClearedPreservingCsrf(getSetCookies(resReplayWithCookie));

    // Replay WITHOUT cara_gc (browser cleared cookie after first response)
    const resReplayNoCookie = await fetch(`${baseUrl}/api/v1/cart/merge`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${customerAToken}`,
        Origin: ORIGIN,
        'X-CSRF-Token': session.csrfToken,
        'Idempotency-Key': idemKey1,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${session.csrfSessionId}`,
      },
    });
    assert.equal(resReplayNoCookie.status, 200);
    assert.equal(resReplayNoCookie.headers.get('etag'), '"1"');
    assertGuestCookieClearedPreservingCsrf(getSetCookies(resReplayNoCookie));

    // Conflicting guest token T2 from same session S1 with same Idempotency-Key
    const resConflict = await fetch(`${baseUrl}/api/v1/cart/merge`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${customerAToken}`,
        Origin: ORIGIN,
        'X-CSRF-Token': session.csrfToken,
        'Idempotency-Key': idemKey1,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${session.csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=${boot2.newRawGuestToken}`,
      },
    });
    assert.equal(resConflict.status, 409);
    const conflictBody = (await resConflict.json()) as { code: string };
    assert.equal(conflictBody.code, 'IDEMPOTENCY_CONFLICT');
    assertGuestCookieNotCleared(getSetCookies(resConflict));

    // Merge second guest cart into existing customer cart (version 1 -> 2)
    const boot3 = await createGuestCartWithItem(
      session.csrfSessionId,
      variantUsd2Id,
      productUsd2Id,
      1,
      3500n,
    );
    const res2 = await fetch(`${baseUrl}/api/v1/cart/merge`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${customerAToken}`,
        Origin: ORIGIN,
        'X-CSRF-Token': session.csrfToken,
        'Idempotency-Key': randomUUID(),
        Cookie: `${CART_CSRF_COOKIE_NAME}=${session.csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=${boot3.rawGuestToken}`,
      },
    });
    assert.equal(res2.status, 200);
    assert.equal(res2.headers.get('etag'), '"2"');
    assertGuestCookieClearedPreservingCsrf(getSetCookies(res2));
  });

  it('returns 409 IDEMPOTENCY_IN_PROGRESS when an identical reservation is active and preserves cara_gc', async () => {
    const session = await obtainCsrfSession();
    const idemKey = randomUUID();
    const reqHash = (await import('../src/services/idempotency.service.js')).computeRequestHash({
      guestTokenHash: null,
    });
    await db.$executeRaw`
      INSERT INTO idempotency_records (
        id, user_id, scope, idempotency_key, request_hash, status,
        lease_token, lease_version, lease_expires_at, created_at, updated_at
      )
      VALUES (
        gen_random_uuid(), ${customerAId}::uuid, 'CART_MERGE', ${idemKey}, ${reqHash},
        'IN_PROGRESS'::"IdempotencyStatus", ${randomUUID()}, 1,
        clock_timestamp() + interval '30 seconds', clock_timestamp(), clock_timestamp()
      )
    `;

    const res = await fetch(`${baseUrl}/api/v1/cart/merge`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${customerAToken}`,
        Origin: ORIGIN,
        'X-CSRF-Token': session.csrfToken,
        'Idempotency-Key': idemKey,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${session.csrfSessionId}`,
      },
    });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { code: string };
    assert.equal(body.code, 'IDEMPOTENCY_IN_PROGRESS');
    assertGuestCookieNotCleared(getSetCookies(res));
  });

  it('matches secure cookie policy when clearing cara_gc and enforces per-process per-user rate limiting', async () => {
    const secureApp = createApp({
      db,
      allowedOrigins: [ORIGIN],
      cartCookiePolicy: { secure: true, sameSite: 'lax' },
      cartRateLimits: {
        windowMs: 60_000,
        mergeMax: 10,
      },
    });
    const secureServer = await new Promise<ReturnType<typeof secureApp.listen>>((resolve) => {
      const s = secureApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const secureUrl = `http://127.0.0.1:${(secureServer.address() as AddressInfo).port}`;

    try {
      const csrfRes = await fetch(`${secureUrl}/api/v1/cart/csrf`, { headers: { Origin: ORIGIN } });
      const csrfBody = (await csrfRes.json()) as { data: { csrfToken: string } };
      const csrfSessionId = extractCookieValue(getSetCookies(csrfRes), CART_CSRF_COOKIE_NAME)!;

      // 10 requests succeed for Customer B, 11th hits 429; Customer A remains unaffected (200)
      for (let i = 0; i < 10; i++) {
        const ok = await fetch(`${secureUrl}/api/v1/cart/merge`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${customerBToken}`,
            Origin: ORIGIN,
            'X-CSRF-Token': csrfBody.data.csrfToken,
            'Idempotency-Key': randomUUID(),
            Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSessionId}`,
          },
        });
        assert.equal(ok.status, 200);
        if (i === 0) {
          assertGuestCookieClearedPreservingCsrf(getSetCookies(ok), true);
        }
      }

      const limited = await fetch(`${secureUrl}/api/v1/cart/merge`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${customerBToken}`,
          Origin: ORIGIN,
          'X-CSRF-Token': csrfBody.data.csrfToken,
          'Idempotency-Key': randomUUID(),
          Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=keep-me`,
        },
      });
      assert.equal(limited.status, 429);
      assertGuestCookieNotCleared(getSetCookies(limited));

      const otherUserOk = await fetch(`${secureUrl}/api/v1/cart/merge`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${customerAToken}`,
          Origin: ORIGIN,
          'X-CSRF-Token': csrfBody.data.csrfToken,
          'Idempotency-Key': randomUUID(),
          Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSessionId}`,
        },
      });
      assert.equal(otherUserOk.status, 200);
    } finally {
      await new Promise<void>((resolve, reject) =>
        secureServer.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it('preserves cara_gc on unexpected 500 internal errors', async () => {
    const failingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === '$transaction') {
          return async () => {
            throw new Error('Simulated unexpected internal failure');
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const errApp = createApp({
      db: failingDb,
      allowedOrigins: [ORIGIN],
      cartCookiePolicy: { secure: false, sameSite: 'lax' },
    });
    const errServer = await new Promise<ReturnType<typeof errApp.listen>>((resolve) => {
      const s = errApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const errUrl = `http://127.0.0.1:${(errServer.address() as AddressInfo).port}`;

    try {
      const csrfRes = await fetch(`${errUrl}/api/v1/cart/csrf`, { headers: { Origin: ORIGIN } });
      const csrfBody = (await csrfRes.json()) as { data: { csrfToken: string } };
      const csrfSessionId = extractCookieValue(getSetCookies(csrfRes), CART_CSRF_COOKIE_NAME)!;

      const res500 = await fetch(`${errUrl}/api/v1/cart/merge`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${customerAToken}`,
          Origin: ORIGIN,
          'X-CSRF-Token': csrfBody.data.csrfToken,
          'Idempotency-Key': randomUUID(),
          Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=keep-on-500`,
        },
      });
      assert.equal(res500.status, 500);
      assertGuestCookieNotCleared(getSetCookies(res500));
    } finally {
      await new Promise<void>((resolve, reject) =>
        errServer.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
