import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { PrismaClient } from '@prisma/client';
import cookieParser from 'cookie-parser';
import express from 'express';
import { createApp } from '../src/app.js';
import { createRequireCsrf } from '../src/middleware/csrf.middleware.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { createCartRateLimiters } from '../src/middleware/rateLimit.middleware.js';
import { bootstrapGuestCart, MAX_GUEST_CART_TOKENS } from '../src/services/guestCart.service.js';
import {
  CART_COOKIE_PATH,
  CART_CSRF_COOKIE_NAME,
  GUEST_CART_COOKIE_NAME,
  setGuestCartCookie,
} from '../src/utils/cookies.js';
import { generateCsrfToken } from '../src/utils/crypto.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const TEST_DB = 'ecommerce_guest_cart_4342_http_test';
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

function extractCookieValue(setCookies: string[], name: string): string | undefined {
  for (const header of setCookies) {
    if (header.startsWith(`${name}=`)) {
      return header.slice(name.length + 1).split(';')[0];
    }
  }
  return undefined;
}

describe('Phase 4.3.4.2 Cart CSRF & Guest Bootstrap HTTP Integration (Disposable PostgreSQL)', () => {
  let db: PrismaClient;
  let baseUrl = '';
  let closeAppServer: () => Promise<void>;
  let harnessUrl = '';
  let closeHarnessServer: () => Promise<void>;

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

    // 1. Real app instance with low CSRF rate limit to test 429 RATE_LIMITED
    const app = createApp({
      db,
      corsOrigins: [ORIGIN],
      cartRateLimits: { csrfMax: 4, windowMs: 60_000 },
      cartCookiePolicy: { secure: false, sameSite: 'lax' },
    });
    const appServer = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => appServer.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
    closeAppServer = async () => {
      appServer.closeAllConnections();
      await new Promise<void>((resolve) => appServer.close(() => resolve()));
    };

    // 2. Test-only HTTP harness exercising createRequireCsrf('cart') + bootstrapGuestCart + TRUST_PROXY
    const harness = express();
    harness.set('trust proxy', 1);
    harness.use(cookieParser());
    const limiters = createCartRateLimiters({ guestBootstrapMax: 5, windowMs: 60_000 });
    const requireCartCsrf = createRequireCsrf('cart', { allowedOrigins: [ORIGIN] });

    harness.post('/api/v1/cart/test-bootstrap', limiters.guestBootstrap, requireCartCsrf, async (req, res, next) => {
      try {
        const cookies = req.cookies as Record<string, unknown>;
        const sid = cookies[CART_CSRF_COOKIE_NAME] as string;
        const rawGc = typeof cookies[GUEST_CART_COOKIE_NAME] === 'string' ? cookies[GUEST_CART_COOKIE_NAME] : undefined;
        const result = await bootstrapGuestCart({ cartCsrfSessionId: sid, rawGuestToken: rawGc }, db);
        if (result.newRawGuestToken) {
          setGuestCartCookie(res, result.newRawGuestToken, { secure: false, sameSite: 'lax' });
        }
        res.status(result.isNewCart ? 201 : 200).json({
          success: true,
          data: { cartId: result.cart.id, version: result.cart.version },
        });
      } catch (err) {
        next(err);
      }
    });
    harness.use(errorHandler);

    const hServer = harness.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => hServer.once('listening', resolve));
    harnessUrl = `http://127.0.0.1:${(hServer.address() as AddressInfo).port}`;
    closeHarnessServer = async () => {
      hServer.closeAllConnections();
      await new Promise<void>((resolve) => hServer.close(() => resolve()));
    };
  });

  after(async () => {
    await closeAppServer();
    await closeHarnessServer();
    await db.$disconnect();
    runPsql('postgres', `DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE);`);
  });

  it('issues, reuses, and replaces malformed cara_cart_csrf cookies without creating a Cart row, and enforces rate limit', async () => {
    const r1 = await fetch(`${baseUrl}/api/v1/cart/csrf`);
    assert.equal(r1.status, 200);
    const setCookies1 = r1.headers.getSetCookie();
    const csrfCookieHeader = setCookies1.find((c) => c.startsWith(`${CART_CSRF_COOKIE_NAME}=`));
    assert.ok(csrfCookieHeader);
    assert.match(csrfCookieHeader, /HttpOnly/i);
    assert.match(csrfCookieHeader, /SameSite=Lax/i);
    assert.match(csrfCookieHeader, new RegExp(`Path=${CART_COOKIE_PATH}`));

    const sid1 = extractCookieValue(setCookies1, CART_CSRF_COOKIE_NAME)!;
    const body1 = (await r1.json()) as { success: boolean; data: { csrfToken: string } };
    assert.equal(body1.success, true);
    assert.ok(body1.data.csrfToken);

    // Reuse valid cookie
    const r2 = await fetch(`${baseUrl}/api/v1/cart/csrf`, {
      headers: { cookie: `${CART_CSRF_COOKIE_NAME}=${sid1}` },
    });
    assert.equal(r2.status, 200);
    const sid2 = extractCookieValue(r2.headers.getSetCookie(), CART_CSRF_COOKIE_NAME);
    assert.equal(sid2, sid1);

    // Malformed cookie (with dot) is replaced with a fresh valid session ID
    const r3 = await fetch(`${baseUrl}/api/v1/cart/csrf`, {
      headers: { cookie: `${CART_CSRF_COOKIE_NAME}=malformed.sid.with.dots` },
    });
    assert.equal(r3.status, 200);
    const sid3 = extractCookieValue(r3.headers.getSetCookie(), CART_CSRF_COOKIE_NAME)!;
    assert.notEqual(sid3, 'malformed.sid.with.dots');
    assert.equal(sid3.includes('.'), false);

    // No Cart row created by GET /csrf
    assert.equal(await db.cart.count(), 0);

    // 4th request succeeds, 5th hits per-IP rate limit (csrfMax = 4)
    const r4 = await fetch(`${baseUrl}/api/v1/cart/csrf`);
    assert.equal(r4.status, 200);
    const r5 = await fetch(`${baseUrl}/api/v1/cart/csrf`);
    assert.equal(r5.status, 429);
    const r5Body = (await r5.json()) as { code: string };
    assert.equal(r5Body.code, 'RATE_LIMITED');
  });

  it('enforces Origin/Referer, cart-scoped CSRF, guest cookie attributes, and multi-IP global 16-token cap', async () => {
    const sid = 'valid-cart-csrf-session-01';
    const cartCsrfToken = generateCsrfToken({ scope: 'cart', subjectId: sid });
    const preCsrfToken = generateCsrfToken({ scope: 'pre', subjectId: sid });

    // Missing Origin/Referer -> 403 CSRF_INVALID
    const noOrigin = await fetch(`${harnessUrl}/api/v1/cart/test-bootstrap`, {
      method: 'POST',
      headers: {
        cookie: `${CART_CSRF_COOKIE_NAME}=${sid}`,
        'x-csrf-token': cartCsrfToken,
      },
    });
    assert.equal(noOrigin.status, 403);

    // Wrong CSRF scope ('pre' instead of 'cart') -> 403 CSRF_INVALID
    const wrongScope = await fetch(`${harnessUrl}/api/v1/cart/test-bootstrap`, {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie: `${CART_CSRF_COOKIE_NAME}=${sid}`,
        'x-csrf-token': preCsrfToken,
      },
    });
    assert.equal(wrongScope.status, 403);

    // Valid Referer fallback + multi-IP requests sharing one CSRF session: 1..16 succeed, 17 hits GUEST_TOKEN_LIMIT_EXCEEDED
    for (let i = 0; i < MAX_GUEST_CART_TOKENS; i++) {
      const fakeIp = `203.0.113.${10 + i}`;
      const res = await fetch(`${harnessUrl}/api/v1/cart/test-bootstrap`, {
        method: 'POST',
        headers: {
          referer: `${ORIGIN}/shop.html`,
          'x-forwarded-for': fakeIp,
          cookie: `${CART_CSRF_COOKIE_NAME}=${sid}`,
          'x-csrf-token': cartCsrfToken,
        },
      });
      assert.equal(res.status, i === 0 ? 201 : 200);
      if (i === 0) {
        const gcHeader = res.headers.getSetCookie().find((c) => c.startsWith(`${GUEST_CART_COOKIE_NAME}=`));
        assert.ok(gcHeader);
        assert.match(gcHeader, /HttpOnly/i);
        assert.match(gcHeader, /SameSite=Lax/i);
        assert.match(gcHeader, new RegExp(`Path=${CART_COOKIE_PATH}`));
      }
    }

    const seventeenth = await fetch(`${harnessUrl}/api/v1/cart/test-bootstrap`, {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        'x-forwarded-for': '203.0.113.99',
        cookie: `${CART_CSRF_COOKIE_NAME}=${sid}`,
        'x-csrf-token': cartCsrfToken,
      },
    });
    assert.equal(seventeenth.status, 429);
    const body17 = (await seventeenth.json()) as { code: string };
    assert.equal(body17.code, 'GUEST_TOKEN_LIMIT_EXCEEDED');
  });
});
