import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { AppError } from '../src/middleware/errorHandler.js';
import {
  addCustomerCartItem,
  CART_ADD_ITEM_SCOPE,
  deleteCustomerCartItem,
  getCustomerCart,
  updateCustomerCartItem,
} from '../src/services/customerCart.service.js';
import { computeRequestHash, executeWithIdempotency } from '../src/services/idempotency.service.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const TEST_DB = 'ecommerce_customer_cart_4343a_test';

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

describe('Phase 4.3.4.3-A Idempotency & Customer Cart Service (Disposable PostgreSQL)', () => {
  let db: PrismaClient;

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
  });

  after(async () => {
    await db.$disconnect();
    runPsql('postgres', `DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE);`);
  });

  async function seedUser(suffix: string) {
    return db.user.create({
      data: {
        email: `cust-${suffix}-${randomUUID()}@example.com`,
        passwordHash: 'hash',
        fullName: `Customer ${suffix}`,
      },
    });
  }

  async function seedProductVariant(opts: {
    priceMinor?: bigint;
    currencyCode?: string;
    stockQuantity?: number;
    reservedQuantity?: number;
    categoryActive?: boolean;
    productActive?: boolean;
    variantActive?: boolean;
  } = {}) {
    const uid = randomUUID();
    const category = await db.category.create({
      data: {
        name: `Cat ${uid}`,
        slug: `cat-${uid}`,
        isActive: opts.categoryActive ?? true,
      },
    });
    const product = await db.product.create({
      data: {
        categoryId: category.id,
        name: `Product ${uid}`,
        slug: `prod-${uid}`,
        basePriceMinor: opts.priceMinor ?? 1500n,
        currencyCode: opts.currencyCode ?? 'USD',
        isActive: opts.productActive ?? true,
      },
    });
    const variant = await db.productVariant.create({
      data: {
        productId: product.id,
        sku: `SKU-${uid}`,
        title: 'Default',
        priceMinor: opts.priceMinor ?? 1500n,
        currencyCode: opts.currencyCode ?? 'USD',
        stockQuantity: opts.stockQuantity ?? 20,
        reservedQuantity: opts.reservedQuantity ?? 0,
        isActive: opts.variantActive ?? true,
      },
    });
    return { category, product, variant };
  }

  it('handles first cart creation (version=1), existing-item ADD (+1), idempotent replay, and BigInt serialization', async () => {
    const user = await seedUser('1');
    const bigPrice = 9_007_199_254_740_999n; // > Number.MAX_SAFE_INTEGER
    const { variant } = await seedProductVariant({ priceMinor: bigPrice, stockQuantity: 10 });

    const empty = await getCustomerCart(user.id, db);
    assert.equal(empty.id, null);
    assert.equal(empty.version, 0);

    // 1. First cart + first item -> status 201, version 1
    const first = await addCustomerCartItem(
      { userId: user.id, variantId: variant.id, quantity: 2, idempotencyKey: 'add-k1' },
      db,
    );
    assert.equal(first.replayed, false);
    assert.equal(first.statusCode, 201);
    assert.equal(first.cart.version, 1);
    assert.equal(first.cart.items[0].quantity, 2);
    assert.equal(first.cart.items[0].unitPriceMinor, bigPrice.toString());
    assert.equal(first.cart.subtotalMinor, (bigPrice * 2n).toString());

    // 2. Identical idempotent retry -> replayed 201, quantity stays 2, version stays 1
    const replay = await addCustomerCartItem(
      { userId: user.id, variantId: variant.id, quantity: 2, idempotencyKey: 'add-k1' },
      db,
    );
    assert.equal(replay.replayed, true);
    assert.equal(replay.statusCode, 201);
    assert.equal(replay.cart.version, 1);
    assert.equal(replay.cart.items[0].quantity, 2);

    // 3. Conflicting payload with same key -> 409 IDEMPOTENCY_CONFLICT
    await assert.rejects(
      () =>
        addCustomerCartItem(
          { userId: user.id, variantId: variant.id, quantity: 3, idempotencyKey: 'add-k1' },
          db,
        ),
      (err: unknown) => err instanceof AppError && err.code === 'IDEMPOTENCY_CONFLICT',
    );

    // 4. Subsequent ADD on existing variant -> status 200, quantity=5, version=2
    const second = await addCustomerCartItem(
      { userId: user.id, variantId: variant.id, quantity: 3, idempotencyKey: 'add-k2' },
      db,
    );
    assert.equal(second.replayed, false);
    assert.equal(second.statusCode, 200);
    assert.equal(second.cart.version, 2);
    assert.equal(second.cart.items[0].quantity, 5);
  });

  it('serializes concurrent first cart creation without duplicate carts or lost updates', async () => {
    const user = await seedUser('concurrent');
    const { variant } = await seedProductVariant({ stockQuantity: 20 });

    const [r1, r2] = await Promise.all([
      addCustomerCartItem(
        { userId: user.id, variantId: variant.id, quantity: 2, idempotencyKey: 'conc-1' },
        db,
      ),
      addCustomerCartItem(
        { userId: user.id, variantId: variant.id, quantity: 3, idempotencyKey: 'conc-2' },
        db,
      ),
    ]);

    assert.equal(r1.cart.id, r2.cart.id);
    const finalCart = await getCustomerCart(user.id, db);
    assert.equal(finalCart.version, 2);
    assert.equal(finalCart.items.length, 1);
    assert.equal(finalCart.items[0].quantity, 5);
  });

  it('enforces Model B active lease conflict, expired lease takeover, and fenced completion rollback', async () => {
    const user = await seedUser('idem');
    const { variant } = await seedProductVariant({ stockQuantity: 10 });
    const reqHash = computeRequestHash({ variantId: variant.id, quantity: 1 });

    // Seed active IN_PROGRESS lease
    await db.$executeRaw`
      INSERT INTO idempotency_records (
        id, user_id, scope, idempotency_key, request_hash,
        status, lease_token, lease_version, lease_expires_at, created_at, updated_at
      )
      VALUES (
        gen_random_uuid(), ${user.id}::uuid, ${CART_ADD_ITEM_SCOPE}, 'lease-active', ${reqHash},
        'IN_PROGRESS'::"IdempotencyStatus", 'tok-1', 1, clock_timestamp() + INTERVAL '30 seconds',
        clock_timestamp(), clock_timestamp()
      )
    `;

    await assert.rejects(
      () =>
        addCustomerCartItem(
          { userId: user.id, variantId: variant.id, quantity: 1, idempotencyKey: 'lease-active' },
          db,
        ),
      (err: unknown) => err instanceof AppError && err.code === 'IDEMPOTENCY_IN_PROGRESS',
    );

    // Expire the lease -> takeover succeeds and completes atomically
    await db.$executeRaw`
      UPDATE idempotency_records
      SET lease_expires_at = clock_timestamp() - INTERVAL '5 seconds'
      WHERE user_id = ${user.id}::uuid AND idempotency_key = 'lease-active'
    `;

    const recovered = await addCustomerCartItem(
      { userId: user.id, variantId: variant.id, quantity: 1, idempotencyKey: 'lease-active' },
      db,
    );
    assert.equal(recovered.cart.items[0].quantity, 1);

    // Fenced completion failure rolls back cart mutation
    await assert.rejects(
      () =>
        executeWithIdempotency(
          {
            userId: user.id,
            scope: CART_ADD_ITEM_SCOPE,
            idempotencyKey: 'lease-lost-test',
            requestHash: computeRequestHash({ test: true }),
            executeInTx: async (tx) => {
              // Simulate another worker superseding the lease mid-tx
              await tx.$executeRaw`
                UPDATE carts SET version = version + 1 WHERE user_id = ${user.id}::uuid
              `;
              await tx.$executeRaw`
                UPDATE idempotency_records
                SET lease_version = lease_version + 1
                WHERE user_id = ${user.id}::uuid AND idempotency_key = 'lease-lost-test'
              `;
              return { statusCode: 200, body: { ok: true } };
            },
          },
          db,
        ),
      (err: unknown) => err instanceof AppError && err.code === 'IDEMPOTENCY_LEASE_LOST',
    );

    // Cart version was rolled back to 1
    const afterRollback = await getCustomerCart(user.id, db);
    assert.equal(afterRollback.version, 1);
  });

  it('handles PATCH changed, unchanged no-op, price-only refresh, version conflicts, and DELETE including legacy null variant', async () => {
    const userA = await seedUser('a');
    const userB = await seedUser('b');
    const { variant } = await seedProductVariant({ priceMinor: 1000n, stockQuantity: 10 });

    const added = await addCustomerCartItem(
      { userId: userA.id, variantId: variant.id, quantity: 2, idempotencyKey: 'p-1' },
      db,
    );
    const itemId = added.cart.items[0].id;

    // Cross-user isolation -> 404
    await assert.rejects(
      () =>
        updateCustomerCartItem(
          { userId: userB.id, itemId, quantity: 3, expectedVersion: 1 },
          db,
        ),
      (err: unknown) => err instanceof AppError && err.code === 'CART_ITEM_NOT_FOUND',
    );

    // PATCH unchanged quantity & price -> no-op (version stays 1)
    const noop = await updateCustomerCartItem(
      { userId: userA.id, itemId, quantity: 2, expectedVersion: 1 },
      db,
    );
    assert.equal(noop.version, 1);

    // PATCH changed quantity -> version 2
    const updated = await updateCustomerCartItem(
      { userId: userA.id, itemId, quantity: 4, expectedVersion: 1 },
      db,
    );
    assert.equal(updated.version, 2);
    assert.equal(updated.items[0].quantity, 4);

    // Stale expectedVersion -> 409 CART_VERSION_CONFLICT
    await assert.rejects(
      () =>
        updateCustomerCartItem(
          { userId: userA.id, itemId, quantity: 5, expectedVersion: 1 },
          db,
        ),
      (err: unknown) => err instanceof AppError && err.code === 'CART_VERSION_CONFLICT',
    );

    // Price change -> GET shows priceChanged=true; PATCH price-only refreshes and increments version to 3
    await db.productVariant.update({
      where: { id: variant.id },
      data: { priceMinor: 1200n },
    });
    const viewed = await getCustomerCart(userA.id, db);
    assert.equal(viewed.hasPriceChanges, true);
    assert.equal(viewed.items[0].unitPriceMinor, '1000');
    assert.equal(viewed.items[0].currentUnitPriceMinor, '1200');

    const priceOnly = await updateCustomerCartItem(
      { userId: userA.id, itemId, quantity: 4, expectedVersion: 2 },
      db,
    );
    assert.equal(priceOnly.version, 3);
    assert.equal(priceOnly.items[0].unitPriceMinor, '1200');

    // Legacy null-variant item preserved in GET, rejected in PATCH, deletable in DELETE
    const legacyProduct = await seedProductVariant();
    const legacyItem = await db.cartItem.create({
      data: {
        cartId: added.cart.id!,
        productId: legacyProduct.product.id,
        variantId: null,
        quantity: 1,
        unitPriceMinor: 500n,
      },
    });

    const withLegacy = await getCustomerCart(userA.id, db);
    const legacyDto = withLegacy.items.find((i) => i.id === legacyItem.id)!;
    assert.equal(legacyDto.unavailableReason, 'UNSUPPORTED_LEGACY_ITEM');
    assert.equal(withLegacy.checkoutEligible, false);

    const afterDeleteLegacy = await deleteCustomerCartItem(
      { userId: userA.id, itemId: legacyItem.id, expectedVersion: 3 },
      db,
    );
    assert.equal(afterDeleteLegacy.version, 4);
    assert.equal(afterDeleteLegacy.items.length, 1);
  });

  it('rejects currency mismatch, archived category/product, and insufficient stock with zero inventory side effects', async () => {
    const user = await seedUser('avail');
    const { variant: eurVar } = await seedProductVariant({ currencyCode: 'EUR' });
    const { variant: archCatVar } = await seedProductVariant({ categoryActive: false });
    const { variant: lowStockVar } = await seedProductVariant({ stockQuantity: 5, reservedQuantity: 3 });

    await assert.rejects(
      () =>
        addCustomerCartItem(
          { userId: user.id, variantId: eurVar.id, quantity: 1, idempotencyKey: 'cur-1' },
          db,
        ),
      (err: unknown) => err instanceof AppError && err.code === 'CURRENCY_MISMATCH',
    );

    await assert.rejects(
      () =>
        addCustomerCartItem(
          { userId: user.id, variantId: archCatVar.id, quantity: 1, idempotencyKey: 'arch-1' },
          db,
        ),
      (err: unknown) => err instanceof AppError && err.code === 'ITEM_UNAVAILABLE',
    );

    await assert.rejects(
      () =>
        addCustomerCartItem(
          { userId: user.id, variantId: lowStockVar.id, quantity: 3, idempotencyKey: 'stk-1' },
          db,
        ),
      (err: unknown) => err instanceof AppError && err.code === 'INSUFFICIENT_STOCK',
    );

    // Zero inventory_movements or reserved_quantity changes
    assert.equal(await db.inventoryMovement.count(), 0);
    const reloadedLowStock = await db.productVariant.findUnique({ where: { id: lowStockVar.id } });
    assert.equal(reloadedLowStock?.reservedQuantity, 3);
  });
});
