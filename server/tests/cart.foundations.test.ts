import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import express from 'express';
import { parseEnv } from '../src/config/env.js';
import { createRequireCsrf } from '../src/middleware/csrf.middleware.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { createCartRateLimiters } from '../src/middleware/rateLimit.middleware.js';
import {
  buildEmptyCartDto,
  calculateCartLineTotalMinor,
  calculateCartSubtotalMinor,
  cartItemIdParamsSchema,
  createAddCartItemBodySchema,
  createUpdateCartItemBodySchema,
  deleteCartItemQuerySchema,
  idempotencyKeySchema,
  parseIfMatchVersion,
} from '../src/utils/cartValidation.js';
import {
  CART_COOKIE_PATH,
  CART_CSRF_COOKIE_NAME,
  clearCartCsrfCookie,
  clearGuestCartCookie,
  GUEST_CART_COOKIE_NAME,
  setCartCsrfCookie,
  setGuestCartCookie,
} from '../src/utils/cookies.js';
import {
  generateCsrfToken,
  generateGuestCartToken,
  hashCartCsrfSession,
  hashGuestCartToken,
  verifyCsrfToken,
} from '../src/utils/crypto.js';

describe('Phase 4.3.4.1 Env & Crypto Foundations', () => {
  it('parses GUEST_CART_TTL_DAYS and MAX_CART_ITEM_QUANTITY with defaults and bounds', () => {
    const baseEnv = {
      DATABASE_URL: 'postgresql://postgres:pass@localhost:5432/ecommerce_test',
      JWT_ACCESS_SECRET: '1'.repeat(64),
      CSRF_SECRET: '2'.repeat(64),
      REFRESH_RECOVERY_KEY: '3'.repeat(64),
    };

    const defaults = parseEnv(baseEnv);
    assert.equal(defaults.GUEST_CART_TTL_DAYS, 14);
    assert.equal(defaults.MAX_CART_ITEM_QUANTITY, 99);

    const custom = parseEnv({
      ...baseEnv,
      GUEST_CART_TTL_DAYS: '30',
      MAX_CART_ITEM_QUANTITY: '25',
    });
    assert.equal(custom.GUEST_CART_TTL_DAYS, 30);
    assert.equal(custom.MAX_CART_ITEM_QUANTITY, 25);

    assert.throws(() => parseEnv({ ...baseEnv, GUEST_CART_TTL_DAYS: '0' }));
    assert.throws(() => parseEnv({ ...baseEnv, MAX_CART_ITEM_QUANTITY: '0' }));
  });

  it('generates 256-bit guest tokens, SHA-256 hashes, and cart-scoped CSRF tokens', () => {
    const t1 = generateGuestCartToken();
    const t2 = generateGuestCartToken();
    assert.notEqual(t1, t2);
    assert.equal(Buffer.from(t1, 'base64url').byteLength, 32);

    const h1 = hashGuestCartToken(t1);
    assert.match(h1, /^[0-9a-f]{64}$/);
    assert.equal(h1, hashGuestCartToken(t1));

    const sidHash = hashCartCsrfSession('cart-session-id-123');
    assert.match(sidHash, /^[0-9a-f]{64}$/);

    const secret = randomBytes(32);
    const csrfToken = generateCsrfToken({ scope: 'cart', subjectId: 'sid-123' }, secret);
    const verified = verifyCsrfToken(csrfToken, { scope: 'cart', subjectId: 'sid-123' }, secret);
    assert.ok(verified);
    assert.equal(verified.scope, 'cart');
    assert.equal(verified.subjectId, 'sid-123');

    assert.equal(verifyCsrfToken(csrfToken, { scope: 'pre', subjectId: 'sid-123' }, secret), null);
    assert.equal(verifyCsrfToken(csrfToken, { scope: 'cart', subjectId: 'other' }, secret), null);
  });
});

describe('Phase 4.3.4.1 Cart Cookies, CSRF Middleware & Rate Limiters', () => {
  it('sets and clears cara_gc and cara_cart_csrf with HttpOnly and /api/v1/cart path', () => {
    const recorded: Array<{ action: string; name: string; value?: string; options: Record<string, unknown> }> = [];
    const fakeRes = {
      cookie(name: string, value: string, options: Record<string, unknown>) {
        recorded.push({ action: 'set', name, value, options });
      },
      clearCookie(name: string, options: Record<string, unknown>) {
        recorded.push({ action: 'clear', name, options });
      },
    } as unknown as express.Response;

    setGuestCartCookie(fakeRes, 'raw-guest-token', { secure: true, sameSite: 'lax' });
    setCartCsrfCookie(fakeRes, 'cart-csrf-sid', { secure: true, sameSite: 'lax' });
    clearGuestCartCookie(fakeRes, { secure: true, sameSite: 'lax' });
    clearCartCsrfCookie(fakeRes, { secure: true, sameSite: 'lax' });

    assert.equal(recorded[0].name, GUEST_CART_COOKIE_NAME);
    assert.equal(recorded[0].options.httpOnly, true);
    assert.equal(recorded[0].options.secure, true);
    assert.equal(recorded[0].options.sameSite, 'lax');
    assert.equal(recorded[0].options.path, CART_COOKIE_PATH);

    assert.equal(recorded[1].name, CART_CSRF_COOKIE_NAME);
    assert.equal(recorded[1].options.httpOnly, true);
    assert.equal(recorded[1].options.path, CART_COOKIE_PATH);

    assert.equal(recorded[2].action, 'clear');
    assert.equal(recorded[2].name, GUEST_CART_COOKIE_NAME);
    assert.equal(recorded[3].action, 'clear');
    assert.equal(recorded[3].name, CART_CSRF_COOKIE_NAME);
  });

  it('enforces cart CSRF middleware and cart rate limiters over HTTP', async () => {
    const app = express();
    const limiters = createCartRateLimiters({ guestBootstrapMax: 2, windowMs: 60_000 });
    const requireCartCsrf = createRequireCsrf('cart', { allowedOrigins: ['http://localhost:5173'] });

    app.use((req, _res, next) => {
      // Minimal cookie parser for unit test
      const raw = req.header('cookie') ?? '';
      const cookies: Record<string, string> = {};
      for (const part of raw.split(';')) {
        const [k, ...rest] = part.trim().split('=');
        if (k) cookies[k] = rest.join('=');
      }
      req.cookies = cookies;
      next();
    });

    app.post('/api/v1/cart/items', limiters.guestBootstrap, requireCartCsrf, (_req, res) => {
      res.status(200).json({ ok: true });
    });
    app.use(errorHandler);

    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const sid = 'cart-csrf-sid-abc';
      const validToken = generateCsrfToken({ scope: 'cart', subjectId: sid });

      // 1. Missing Origin/Referer -> 403
      const noOrigin = await fetch(`${baseUrl}/api/v1/cart/items`, {
        method: 'POST',
        headers: {
          cookie: `${CART_CSRF_COOKIE_NAME}=${sid}`,
          'x-csrf-token': validToken,
        },
      });
      assert.equal(noOrigin.status, 403);

      // 2. Valid Origin + cookie + cart CSRF token -> 200
      const ok = await fetch(`${baseUrl}/api/v1/cart/items`, {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          cookie: `${CART_CSRF_COOKIE_NAME}=${sid}`,
          'x-csrf-token': validToken,
        },
      });
      assert.equal(ok.status, 200);

      // 3. Exceed rate limit (3rd request with guestBootstrapMax=2) -> 429
      const limited = await fetch(`${baseUrl}/api/v1/cart/items`, {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          cookie: `${CART_CSRF_COOKIE_NAME}=${sid}`,
          'x-csrf-token': validToken,
        },
      });
      assert.equal(limited.status, 429);
      const body = (await limited.json()) as { code: string };
      assert.equal(body.code, 'RATE_LIMITED');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('Phase 4.3.4.1 Cart Validation & Minor-Unit Math', () => {
  it('validates cart item schemas, version parsing, and idempotency keys', () => {
    const addSchema = createAddCartItemBodySchema(10);
    assert.ok(addSchema.safeParse({ variantId: '11111111-1111-4111-8111-111111111111', quantity: 5 }).success);
    assert.equal(addSchema.safeParse({ variantId: '11111111-1111-4111-8111-111111111111', quantity: 11 }).success, false);
    assert.equal(addSchema.safeParse({ variantId: '11111111-1111-4111-8111-111111111111', quantity: 1, unitPriceMinor: 100 }).success, false);

    const updateSchema = createUpdateCartItemBodySchema(10);
    assert.ok(updateSchema.safeParse({ quantity: 2, expectedVersion: 1 }).success);
    assert.equal(updateSchema.safeParse({ quantity: 2 }).success, false);

    assert.ok(cartItemIdParamsSchema.safeParse({ itemId: '11111111-1111-4111-8111-111111111111' }).success);
    assert.ok(deleteCartItemQuerySchema.safeParse({ expectedVersion: '4' }).success);
    assert.equal(parseIfMatchVersion('"3"'), 3);
    assert.equal(parseIfMatchVersion('W/"7"'), 7);
    assert.equal(parseIfMatchVersion('invalid'), null);

    assert.ok(idempotencyKeySchema.safeParse('merge-key_123:abc').success);
    assert.equal(idempotencyKeySchema.safeParse('bad key with spaces').success, false);
  });

  it('computes exact BigInt line totals, subtotals, and empty DTOs without floats', () => {
    const line1 = calculateCartLineTotalMinor(1999n, 3);
    const line2 = calculateCartLineTotalMinor(500n, 2);
    assert.equal(line1, 5997n);
    assert.equal(calculateCartSubtotalMinor([line1, line2]), 6997n);

    const empty = buildEmptyCartDto('GUEST', 'USD', 2);
    assert.equal(empty.id, null);
    assert.equal(empty.version, 0);
    assert.equal(empty.subtotalMinor, '0');
    assert.equal(empty.checkoutEligible, false);
  });
});
