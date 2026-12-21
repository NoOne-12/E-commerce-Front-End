import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { after, before, describe, it } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { AppError } from '../src/middleware/errorHandler.js';
import { CART_MERGE_SCOPE, mergeGuestCart } from '../src/services/cartMerge.service.js';
import { addCustomerCartItem, getCustomerCart } from '../src/services/customerCart.service.js';
import { bootstrapGuestCart, resolveGuestCartReadOnly } from '../src/services/guestCart.service.js';
import { computeRequestHash } from '../src/services/idempotency.service.js';
import { hashGuestCartToken } from '../src/utils/crypto.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const EXPECTED_TEST_DB = 'ecommerce_cart_merge_4344a_test';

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
    !/^ecommerce_[a-z0-9_]+_test$/.test(EXPECTED_TEST_DB)
  ) {
    throw new Error(`Unsafe disposable database name: ${EXPECTED_TEST_DB}`);
  }

  const testDbUrl = new URL(parsed.toString());
  testDbUrl.pathname = `/${EXPECTED_TEST_DB}`;

  if (testDbUrl.pathname === '/ecommerce_dev') {
    throw new Error('Refusing to target ecommerce_dev');
  }

  return {
    testDbName: EXPECTED_TEST_DB,
    testDbUrl,
    pgEnv: { ...process.env, PGPASSWORD: decodeURIComponent(parsed.password) },
    pgHostArgs: [
      '-U',
      decodeURIComponent(parsed.username),
      '-h',
      parsed.hostname,
      '-p',
      parsed.port || '5432',
    ],
  };
}

const dbConfig = buildSafeTestDbConfig();

function runPsql(dbName: string, sql: string): void {
  if (!/^[a-z0-9_]+$/.test(dbName) || dbName === 'ecommerce_dev') {
    throw new Error(`Refusing psql command on disallowed database: ${dbName}`);
  }
  execFileSync(
    PSQL_EXE,
    [...dbConfig.pgHostArgs, '-d', dbName, '-v', 'ON_ERROR_STOP=1', '-c', sql],
    { env: dbConfig.pgEnv, shell: false, stdio: 'pipe' },
  );
}

describe('Phase 4.3.4.4-A Guest-to-Customer Cart Merge Service (Disposable PostgreSQL)', () => {
  let dbA: PrismaClient;
  let dbB: PrismaClient;

  before(async () => {
    runPsql('postgres', `DROP DATABASE IF EXISTS "${dbConfig.testDbName}" WITH (FORCE);`);
    runPsql('postgres', `CREATE DATABASE "${dbConfig.testDbName}";`);

    const require = createRequire(import.meta.url);
    const prismaCliPath = require.resolve('prisma/build/index.js');
    execFileSync(process.execPath, [prismaCliPath, 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: dbConfig.testDbUrl.toString() },
      shell: false,
      stdio: 'pipe',
    });

    const urlStr = dbConfig.testDbUrl.toString();
    dbA = new PrismaClient({ datasources: { db: { url: urlStr } } });
    dbB = new PrismaClient({ datasources: { db: { url: urlStr } } });
    await Promise.all([dbA.$connect(), dbB.$connect()]);
  });

  after(async () => {
    await Promise.all([dbA.$disconnect(), dbB.$disconnect()]);
    runPsql('postgres', `DROP DATABASE IF EXISTS "${dbConfig.testDbName}" WITH (FORCE);`);
  });

  async function seedUser(tag: string) {
    return dbA.user.create({
      data: {
        email: `merge-${tag}-${randomUUID()}@example.com`,
        passwordHash: 'hash',
        fullName: `Merge ${tag}`,
        role: 'CUSTOMER',
      },
    });
  }

  async function seedVariant(opts: {
    priceMinor?: bigint;
    currencyCode?: string;
    stockQuantity?: number;
    reservedQuantity?: number;
    categoryActive?: boolean;
    productActive?: boolean;
    variantActive?: boolean;
  } = {}) {
    const uid = randomUUID();
    const category = await dbA.category.create({
      data: {
        name: `Cat ${uid}`,
        slug: `cat-${uid}`,
        isActive: opts.categoryActive ?? true,
      },
    });
    const product = await dbA.product.create({
      data: {
        categoryId: category.id,
        name: `Prod ${uid}`,
        slug: `prod-${uid}`,
        basePriceMinor: opts.priceMinor ?? 1000n,
        currencyCode: opts.currencyCode ?? 'USD',
        isActive: opts.productActive ?? true,
      },
    });
    const variant = await dbA.productVariant.create({
      data: {
        productId: product.id,
        sku: `SKU-${uid}`,
        title: 'Default',
        priceMinor: opts.priceMinor ?? 1000n,
        currencyCode: opts.currencyCode ?? 'USD',
        stockQuantity: opts.stockQuantity ?? 20,
        reservedQuantity: opts.reservedQuantity ?? 0,
        isActive: opts.variantActive ?? true,
      },
    });
    return { category, product, variant };
  }

  async function insertGuestItem(cartId: string, productId: string, variantId: string | null, quantity: number, unitPriceMinor: bigint, currencyCode = 'USD') {
    return dbA.cartItem.create({
      data: {
        cartId,
        productId,
        variantId,
        quantity,
        unitPriceMinor,
        currencyCode,
      },
    });
  }

  it('merges guest items into a new customer cart (version=1), deletes guest cart/tokens, and supports Clear-Cookie replay', async () => {
    const user = await seedUser('new-cust');
    const csrfSid = randomUUID();
    const { product, variant } = await seedVariant({ priceMinor: 1500n, stockQuantity: 10 });

    const guest = await bootstrapGuestCart({ cartCsrfSessionId: csrfSid }, dbA);
    await insertGuestItem(guest.cart.id, product.id, variant.id, 3, 1200n); // stale price 1200 -> refreshed to 1500

    const merged = await mergeGuestCart(
      {
        userId: user.id,
        cartCsrfSessionId: csrfSid,
        rawGuestToken: guest.newRawGuestToken,
        idempotencyKey: 'merge-new-1',
      },
      dbA,
    );

    assert.equal(merged.replayed, false);
    assert.equal(merged.statusCode, 200);
    assert.equal(merged.cart.version, 1);
    assert.equal(merged.cart.items.length, 1);
    assert.equal(merged.cart.items[0].quantity, 3);
    assert.equal(merged.cart.items[0].unitPriceMinor, '1500');
    assert.equal(merged.mergeSummary.mergedItemCount, 1);
    assert.deepEqual(merged.mergeSummary.adjustments, []);

    // Guest cart & tokens deleted
    assert.equal(await dbA.cart.count({ where: { id: guest.cart.id } }), 0);
    assert.equal(await dbA.guestCartToken.count({ where: { cartId: guest.cart.id } }), 0);
    const guestRead = await resolveGuestCartReadOnly(
      { cartCsrfSessionId: csrfSid, rawGuestToken: guest.newRawGuestToken },
      dbA,
    );
    assert.equal(guestRead.cart, null);

    // Replay with same key & original token -> replayed
    const replaySameTok = await mergeGuestCart(
      {
        userId: user.id,
        cartCsrfSessionId: csrfSid,
        rawGuestToken: guest.newRawGuestToken,
        idempotencyKey: 'merge-new-1',
      },
      dbB,
    );
    assert.equal(replaySameTok.replayed, true);
    assert.equal(replaySameTok.cart.version, 1);

    // Replay with same key & absent token (post Clear-Cookie) -> replayed
    const replayNoTok = await mergeGuestCart(
      {
        userId: user.id,
        cartCsrfSessionId: csrfSid,
        rawGuestToken: null,
        idempotencyKey: 'merge-new-1',
      },
      dbB,
    );
    assert.equal(replayNoTok.replayed, true);
    assert.equal(replayNoTok.cart.version, 1);

    // Same key with different guest token -> 409 IDEMPOTENCY_CONFLICT
    await assert.rejects(
      () =>
        mergeGuestCart(
          {
            userId: user.id,
            cartCsrfSessionId: csrfSid,
            rawGuestToken: 'different-guest-token-0123456789abcdef',
            idempotencyKey: 'merge-new-1',
          },
          dbB,
        ),
      (err: unknown) => err instanceof AppError && err.code === 'IDEMPOTENCY_CONFLICT',
    );
  });

  it('handles no-op merges (missing cookie, expired cart, empty cart, all-pruned) without creating empty customer carts', async () => {
    const user = await seedUser('noop');
    const csrfSid = randomUUID();

    // 1. Missing guest cookie -> durable COMPLETED no-op, no customer cart row created
    const noopMissing = await mergeGuestCart(
      { userId: user.id, cartCsrfSessionId: csrfSid, rawGuestToken: null, idempotencyKey: 'noop-1' },
      dbA,
    );
    assert.equal(noopMissing.cart.id, null);
    assert.equal(noopMissing.cart.version, 0);
    assert.equal(noopMissing.mergeSummary.mergedItemCount, 0);
    assert.equal(await dbA.cart.count({ where: { userId: user.id } }), 0);

    const replayNoop = await mergeGuestCart(
      { userId: user.id, cartCsrfSessionId: csrfSid, rawGuestToken: null, idempotencyKey: 'noop-1' },
      dbB,
    );
    assert.equal(replayNoop.replayed, true);

    // 2. Expired guest cart -> deleted, no customer cart created
    const expGuest = await bootstrapGuestCart({ cartCsrfSessionId: csrfSid }, dbA);
    await dbA.$executeRaw`UPDATE carts SET expires_at = clock_timestamp() - INTERVAL '1 minute' WHERE id = ${expGuest.cart.id}::uuid`;
    const noopExpired = await mergeGuestCart(
      { userId: user.id, cartCsrfSessionId: csrfSid, rawGuestToken: expGuest.newRawGuestToken, idempotencyKey: 'noop-2' },
      dbA,
    );
    assert.equal(noopExpired.cart.id, null);
    assert.equal(await dbA.cart.count({ where: { id: expGuest.cart.id } }), 0);

    // 3. All guest items unavailable/pruned -> guest cart deleted, no customer cart created
    const prunedGuest = await bootstrapGuestCart({ cartCsrfSessionId: csrfSid }, dbA);
    const { product: archProd, variant: archVar } = await seedVariant({ categoryActive: false });
    await insertGuestItem(prunedGuest.cart.id, archProd.id, archVar.id, 2, 1000n);

    const noopPruned = await mergeGuestCart(
      { userId: user.id, cartCsrfSessionId: csrfSid, rawGuestToken: prunedGuest.newRawGuestToken, idempotencyKey: 'noop-3' },
      dbA,
    );
    assert.equal(noopPruned.cart.id, null);
    assert.equal(noopPruned.mergeSummary.mergedItemCount, 0);
    assert.equal(noopPruned.mergeSummary.adjustments.length, 1);
    assert.equal(noopPruned.mergeSummary.adjustments[0].action, 'REMOVED_UNAVAILABLE');
    assert.equal(await dbA.cart.count({ where: { userId: user.id } }), 0);
  });

  it('combines duplicate variants, clamps quantities, prunes OOS/currency-mismatch/null-variant items, and preserves customer legacy items', async () => {
    const user = await seedUser('rules');
    const csrfSid = randomUUID();

    const { product: p1, variant: v1 } = await seedVariant({ priceMinor: 2000n, stockQuantity: 5 });
    const { product: pOos, variant: vOos } = await seedVariant({ stockQuantity: 3, reservedQuantity: 3 });
    const { product: pEur, variant: vEur } = await seedVariant({ currencyCode: 'EUR' });
    const { product: pLegacy } = await seedVariant();

    // Customer already has v1 (qty=2) and a legacy variantId=null item
    const added = await addCustomerCartItem(
      { userId: user.id, variantId: v1.id, quantity: 2, idempotencyKey: 'cust-seed-1' },
      dbA,
    );
    await dbA.cartItem.create({
      data: { cartId: added.cart.id!, productId: pLegacy.id, variantId: null, quantity: 1, unitPriceMinor: 500n },
    });

    // Guest has: v1 (qty=10 -> clamped to 5), vOos (qty=2 -> REMOVED_OUT_OF_STOCK), vEur (qty=1 -> REMOVED_UNAVAILABLE), null variant (qty=1 -> REMOVED_UNAVAILABLE)
    const guest = await bootstrapGuestCart({ cartCsrfSessionId: csrfSid }, dbA);
    await insertGuestItem(guest.cart.id, p1.id, v1.id, 10, 1800n);
    await insertGuestItem(guest.cart.id, pOos.id, vOos.id, 2, 1000n);
    await insertGuestItem(guest.cart.id, pEur.id, vEur.id, 1, 1000n, 'EUR');
    await insertGuestItem(guest.cart.id, pLegacy.id, null, 1, 500n);

    const merged = await mergeGuestCart(
      { userId: user.id, cartCsrfSessionId: csrfSid, rawGuestToken: guest.newRawGuestToken, idempotencyKey: 'merge-rules-1' },
      dbA,
    );

    assert.equal(merged.cart.version, 2);
    assert.equal(merged.cart.items.length, 2); // v1 + preserved customer legacy item
    const mergedV1 = merged.cart.items.find((i) => i.variantId === v1.id)!;
    assert.equal(mergedV1.quantity, 5);
    assert.equal(mergedV1.unitPriceMinor, '2000');
    assert.equal(merged.mergeSummary.mergedItemCount, 1);
    assert.equal(merged.mergeSummary.adjustments.length, 4);
    assert.ok(merged.mergeSummary.adjustments.some((a) => a.variantId === v1.id && a.action === 'QUANTITY_CLAMPED' && a.requestedQuantity === 12 && a.appliedQuantity === 5));
    assert.ok(merged.mergeSummary.adjustments.some((a) => a.variantId === vOos.id && a.action === 'REMOVED_OUT_OF_STOCK'));
    assert.ok(merged.mergeSummary.adjustments.some((a) => a.variantId === vEur.id && a.action === 'REMOVED_UNAVAILABLE'));
    assert.ok(merged.mergeSummary.adjustments.some((a) => a.variantId === null && a.action === 'REMOVED_UNAVAILABLE'));

    assert.equal(await dbA.inventoryMovement.count(), 0);
  });

  it('rejects cross-session guest token with 403 GUEST_CART_SESSION_MISMATCH and handles customer cart creation race cleanly', async () => {
    const user = await seedUser('race');
    const sidA = randomUUID();
    const sidB = randomUUID();
    const { product, variant: vGuest } = await seedVariant({ stockQuantity: 20 });
    const { variant: vCust } = await seedVariant({ stockQuantity: 20 });

    const guest = await bootstrapGuestCart({ cartCsrfSessionId: sidA }, dbA);
    await insertGuestItem(guest.cart.id, product.id, vGuest.id, 2, 1000n);

    // Cross-session merge attempt -> 403 GUEST_CART_SESSION_MISMATCH
    await assert.rejects(
      () =>
        mergeGuestCart(
          { userId: user.id, cartCsrfSessionId: sidB, rawGuestToken: guest.newRawGuestToken, idempotencyKey: 'cross-1' },
          dbA,
        ),
      (err: unknown) => err instanceof AppError && err.code === 'GUEST_CART_SESSION_MISMATCH',
    );
    // Guest cart still intact
    assert.equal(await dbA.cart.count({ where: { id: guest.cart.id } }), 1);

    // Active IN_PROGRESS lease conflict check
    const reqHash = computeRequestHash({ guestTokenHash: hashGuestCartToken(guest.newRawGuestToken!) });
    await dbA.$executeRaw`
      INSERT INTO idempotency_records (
        id, user_id, scope, idempotency_key, request_hash,
        status, lease_token, lease_version, lease_expires_at, created_at, updated_at
      )
      VALUES (
        gen_random_uuid(), ${user.id}::uuid, ${CART_MERGE_SCOPE}, 'merge-active-lease', ${reqHash},
        'IN_PROGRESS'::"IdempotencyStatus", 'tok-1', 1, clock_timestamp() + INTERVAL '30 seconds',
        clock_timestamp(), clock_timestamp()
      )
    `;
    await assert.rejects(
      () =>
        mergeGuestCart(
          { userId: user.id, cartCsrfSessionId: sidA, rawGuestToken: guest.newRawGuestToken, idempotencyKey: 'merge-active-lease' },
          dbB,
        ),
      (err: unknown) => err instanceof AppError && err.code === 'IDEMPOTENCY_IN_PROGRESS',
    );

    // Concurrent customer cart creation vs. merge across dbA and dbB
    const [addRes, mergeRes] = await Promise.all([
      addCustomerCartItem(
        { userId: user.id, variantId: vCust.id, quantity: 1, idempotencyKey: 'race-add-1' },
        dbA,
      ),
      mergeGuestCart(
        { userId: user.id, cartCsrfSessionId: sidA, rawGuestToken: guest.newRawGuestToken, idempotencyKey: 'race-merge-1' },
        dbB,
      ),
    ]);

    assert.ok(addRes.cart.id);
    assert.ok(mergeRes.cart.id);
    const finalCart = await getCustomerCart(user.id, dbA);
    assert.equal(finalCart.version, 2);
    assert.equal(finalCart.items.length, 2);
    assert.equal(await dbA.cart.count({ where: { id: guest.cart.id } }), 0);
  });
});
