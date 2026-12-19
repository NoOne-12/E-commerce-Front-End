import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { AppError } from '../src/middleware/errorHandler.js';
import {
  bootstrapGuestCart,
  MAX_GUEST_CART_TOKENS,
  resolveGuestCartReadOnly,
  resolveOrBootstrapGuestCartInTx,
} from '../src/services/guestCart.service.js';
import { hashCartCsrfSession, hashGuestCartToken } from '../src/utils/crypto.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const TEST_DB = 'ecommerce_guest_cart_4342_service_test';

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

describe('Phase 4.3.4.2 Guest Cart Service & Concurrency (Disposable PostgreSQL)', () => {
  let dbA: PrismaClient;
  let dbB: PrismaClient;

  before(async () => {
    runPsql('postgres', `DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE);`);
    runPsql('postgres', `CREATE DATABASE "${TEST_DB}";`);
    execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: testDbUrl.toString() },
      shell: true,
      stdio: 'pipe',
    });

    dbA = new PrismaClient({ datasources: { db: { url: testDbUrl.toString() } } });
    dbB = new PrismaClient({ datasources: { db: { url: testDbUrl.toString() } } });
    await dbA.$connect();
    await dbB.$connect();
  });

  after(async () => {
    await dbA.$disconnect();
    await dbB.$disconnect();
    runPsql('postgres', `DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE);`);
  });

  it('persists initial T1 in both Cart.guestTokenHash and GuestCartToken without raw tokens', async () => {
    const csrfSid = randomUUID();
    const res = await bootstrapGuestCart({ cartCsrfSessionId: csrfSid }, dbA);

    assert.equal(res.isNewCart, true);
    assert.ok(res.newRawGuestToken);
    assert.equal(res.cart.version, 1);

    const expectedTokenHash = hashGuestCartToken(res.newRawGuestToken);
    const expectedCsrfHash = hashCartCsrfSession(csrfSid);

    const dbCart = await dbA.cart.findUnique({
      where: { id: res.cart.id },
      include: { guestTokens: true },
    });
    assert.ok(dbCart);
    assert.equal(dbCart.userId, null);
    assert.equal(dbCart.guestTokenHash, expectedTokenHash);
    assert.equal(dbCart.csrfSessionHash, expectedCsrfHash);
    assert.notEqual(dbCart.guestTokenHash, res.newRawGuestToken);
    assert.notEqual(dbCart.csrfSessionHash, csrfSid);
    assert.equal(dbCart.guestTokens.length, 1);
    assert.equal(dbCart.guestTokens[0].tokenHash, expectedTokenHash);
    assert.equal(dbCart.guestTokens[0].expiresAt.getTime(), dbCart.expiresAt?.getTime());
  });

  it('enforces sequential 16-token cap, keeps all 16 valid, resolves at cap, and leaves state unchanged on 17th', async () => {
    const csrfSid = randomUUID();
    const issuedTokens: string[] = [];

    for (let i = 0; i < MAX_GUEST_CART_TOKENS; i++) {
      const res = await bootstrapGuestCart({ cartCsrfSessionId: csrfSid }, dbA);
      assert.equal(res.isNewCart, i === 0);
      assert.ok(res.newRawGuestToken);
      issuedTokens.push(res.newRawGuestToken);
    }

    const cartId = (await resolveGuestCartReadOnly({ cartCsrfSessionId: csrfSid, rawGuestToken: issuedTokens[0] }, dbA)).cart!.id;

    // 17th cookie-less issuance fails with 429 GUEST_TOKEN_LIMIT_EXCEEDED
    await assert.rejects(
      () => bootstrapGuestCart({ cartCsrfSessionId: csrfSid }, dbA),
      (err: unknown) =>
        err instanceof AppError &&
        err.statusCode === 429 &&
        err.code === 'GUEST_TOKEN_LIMIT_EXCEEDED',
    );

    // Count remains 16 and all 16 tokens still resolve the cart (including via bootstrapGuestCart without creating row 17)
    const count = await dbA.guestCartToken.count({ where: { cartId } });
    assert.equal(count, MAX_GUEST_CART_TOKENS);

    for (const tok of issuedTokens) {
      const readRes = await resolveGuestCartReadOnly({ cartCsrfSessionId: csrfSid, rawGuestToken: tok }, dbA);
      assert.equal(readRes.cart?.id, cartId);
      assert.equal(readRes.shouldClearGuestCookie, false);
    }

    const atCapResolve = await bootstrapGuestCart(
      { cartCsrfSessionId: csrfSid, rawGuestToken: issuedTokens[3] },
      dbA,
    );
    assert.equal(atCapResolve.cart.id, cartId);
    assert.equal(atCapResolve.newRawGuestToken, null);
    assert.equal(await dbA.guestCartToken.count({ where: { cartId } }), MAX_GUEST_CART_TOKENS);
  });

  it('serializes concurrent cookie-less calls across two independent PrismaClient pools within the 16-token cap', async () => {
    const csrfSid = randomUUID();
    const csrfHash = hashCartCsrfSession(csrfSid);

    // 20 concurrent calls split across dbA and dbB
    const promises = Array.from({ length: 20 }, (_, idx) => {
      const pool = idx % 2 === 0 ? dbA : dbB;
      return bootstrapGuestCart({ cartCsrfSessionId: csrfSid }, pool)
        .then((val) => ({ ok: true as const, val }))
        .catch((err) => ({ ok: false as const, err }));
    });

    const settled = await Promise.all(promises);
    const successes = settled.filter((r) => r.ok);
    const failures = settled.filter((r) => !r.ok);

    assert.equal(successes.length, MAX_GUEST_CART_TOKENS);
    assert.equal(failures.length, 4);
    for (const f of failures) {
      assert.ok(f.err instanceof AppError);
      assert.equal(f.err.statusCode, 429);
      assert.equal(f.err.code, 'GUEST_TOKEN_LIMIT_EXCEEDED');
    }

    const carts = await dbA.cart.findMany({ where: { csrfSessionHash: csrfHash } });
    assert.equal(carts.length, 1);

    const tokenCount = await dbA.guestCartToken.count({ where: { cartId: carts[0].id } });
    assert.equal(tokenCount, MAX_GUEST_CART_TOKENS);
  });

  it('enforces strict CSRF session binding and rejects cross-session token access', async () => {
    const sidA = randomUUID();
    const sidB = randomUUID();

    const cartA = await bootstrapGuestCart({ cartCsrfSessionId: sidA }, dbA);
    assert.ok(cartA.newRawGuestToken);

    // Using token A with session B must fail read-only lookup
    const crossRead = await resolveGuestCartReadOnly(
      { cartCsrfSessionId: sidB, rawGuestToken: cartA.newRawGuestToken },
      dbA,
    );
    assert.equal(crossRead.cart, null);
    assert.equal(crossRead.shouldClearGuestCookie, true);

    // Bootstrapping with session B + token A creates/uses session B's own cart, never cart A
    const cartB = await bootstrapGuestCart(
      { cartCsrfSessionId: sidB, rawGuestToken: cartA.newRawGuestToken },
      dbA,
    );
    assert.notEqual(cartB.cart.id, cartA.cart.id);
    assert.ok(cartB.newRawGuestToken);
  });

  it('rejects expired child tokens and replaces expired parent carts via cascade', async () => {
    const csrfSid = randomUUID();
    const first = await bootstrapGuestCart({ cartCsrfSessionId: csrfSid }, dbA);
    const second = await bootstrapGuestCart({ cartCsrfSessionId: csrfSid }, dbA);
    assert.ok(first.newRawGuestToken);
    assert.ok(second.newRawGuestToken);

    // Expire only child token #1 while parent cart remains active
    const firstHash = hashGuestCartToken(first.newRawGuestToken);
    await dbA.$executeRaw`
      UPDATE guest_cart_tokens
      SET expires_at = clock_timestamp() - INTERVAL '1 minute'
      WHERE token_hash = ${firstHash}
    `;

    const expiredChildRead = await resolveGuestCartReadOnly(
      { cartCsrfSessionId: csrfSid, rawGuestToken: first.newRawGuestToken },
      dbA,
    );
    assert.equal(expiredChildRead.cart, null);
    assert.equal(expiredChildRead.shouldClearGuestCookie, true);

    // Token #2 still resolves active parent
    const validChildRead = await resolveGuestCartReadOnly(
      { cartCsrfSessionId: csrfSid, rawGuestToken: second.newRawGuestToken },
      dbA,
    );
    assert.equal(validChildRead.cart?.id, first.cart.id);

    // Expire parent cart -> read returns null, next bootstrap deletes old cart & creates fresh cart
    await dbA.$executeRaw`
      UPDATE carts
      SET expires_at = clock_timestamp() - INTERVAL '1 minute'
      WHERE id = ${first.cart.id}::uuid
    `;

    const expiredParentRead = await resolveGuestCartReadOnly(
      { cartCsrfSessionId: csrfSid, rawGuestToken: second.newRawGuestToken },
      dbA,
    );
    assert.equal(expiredParentRead.cart, null);

    const replaced = await bootstrapGuestCart({ cartCsrfSessionId: csrfSid }, dbA);
    assert.notEqual(replaced.cart.id, first.cart.id);
    assert.equal(replaced.isNewCart, true);
    assert.equal(await dbA.cart.count({ where: { id: first.cart.id } }), 0);
  });

  it('snapshots StoreConfig currency on creation, preserves on existing cart, and rolls back cleanly on tx error', async () => {
    await dbA.storeConfig.upsert({
      where: { id: 'default' },
      create: { id: 'default', defaultCurrencyCode: 'ETB', defaultCurrencyExponent: 2 },
      update: { defaultCurrencyCode: 'ETB', defaultCurrencyExponent: 2 },
    });

    const csrfSid = randomUUID();
    const created = await bootstrapGuestCart({ cartCsrfSessionId: csrfSid }, dbA);
    assert.equal(created.cart.currencyCode, 'ETB');
    assert.equal(created.cart.currencyExponent, 2);

    // Change StoreConfig -> existing cart retains original ETB snapshot
    await dbA.storeConfig.update({
      where: { id: 'default' },
      data: { defaultCurrencyCode: 'USD', defaultCurrencyExponent: 2 },
    });
    const recovered = await bootstrapGuestCart({ cartCsrfSessionId: csrfSid }, dbA);
    assert.equal(recovered.cart.id, created.cart.id);
    assert.equal(recovered.cart.currencyCode, 'ETB');

    // Transaction rollback leaves zero partial cart or token rows
    const rollbackSid = randomUUID();
    await assert.rejects(() =>
      dbA.$transaction(async (tx) => {
        await resolveOrBootstrapGuestCartInTx(tx, { cartCsrfSessionId: rollbackSid });
        throw new Error('simulated failure after bootstrap');
      }),
    );

    assert.equal(
      await dbA.cart.count({ where: { csrfSessionHash: hashCartCsrfSession(rollbackSid) } }),
      0,
    );
  });
});
