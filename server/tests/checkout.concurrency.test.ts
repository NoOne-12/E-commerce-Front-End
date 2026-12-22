import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { after, before, describe, it } from 'node:test';
import { Prisma, PrismaClient } from '@prisma/client';
import { AppError } from '../src/middleware/errorHandler.js';
import { archiveProduct } from '../src/services/catalog.service.js';
import { checkoutCodOrder, ORDER_CHECKOUT_SCOPE } from '../src/services/checkout.service.js';
import {
  addCustomerCartItem,
  deleteCustomerCartItem,
  updateCustomerCartItem,
} from '../src/services/customerCart.service.js';
import { adjustVariantStock, restockVariant } from '../src/services/inventory.service.js';
import type { NormalizedShippingAddress } from '../src/utils/orderValidation.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const EXPECTED_TEST_DB = 'ecommerce_checkout_4352_conc_test';

function buildSafeTestDbConfig() {
  const rawUrl = process.env.DATABASE_URL;
  if (!rawUrl) {
    throw new Error('DATABASE_URL is required');
  }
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
    throw new Error(`Refusing psql on disallowed database: ${dbName}`);
  }
  execFileSync(
    PSQL_EXE,
    [...dbConfig.pgHostArgs, '-d', dbName, '-v', 'ON_ERROR_STOP=1', '-c', sql],
    { env: dbConfig.pgEnv, stdio: 'pipe' },
  );
}

async function waitForLockWaiter(observerDb: PrismaClient, dbName: string): Promise<void> {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const rows = await observerDb.$queryRaw<Array<{ cnt: number }>>`
      SELECT COUNT(*)::int AS cnt
      FROM pg_stat_activity
      WHERE datname = ${dbName}
        AND wait_event_type = 'Lock'
        AND pid <> pg_backend_pid()
    `;
    if ((rows[0]?.cnt ?? 0) > 0) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('Timed out waiting for PostgreSQL lock waiter');
}

function createGate() {
  let resolveGate!: () => void;
  const promise = new Promise<void>((resolve) => {
    resolveGate = resolve;
  });
  return { promise, release: resolveGate };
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

describe('Phase 4.3.5.2 Checkout Multi-Pool Concurrency & Recovery (Disposable PostgreSQL)', () => {
  let dbA: PrismaClient;
  let dbB: PrismaClient;
  let dbObserver: PrismaClient;
  let adminId = '';
  let categoryId = '';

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

    dbA = new PrismaClient({ datasources: { db: { url: dbConfig.testDbUrl.toString() } } });
    dbB = new PrismaClient({ datasources: { db: { url: dbConfig.testDbUrl.toString() } } });
    dbObserver = new PrismaClient({ datasources: { db: { url: dbConfig.testDbUrl.toString() } } });
    await Promise.all([dbA.$connect(), dbB.$connect(), dbObserver.$connect()]);

    const admin = await dbA.user.create({
      data: {
        email: 'admin-conc@test.local',
        passwordHash: 'hash',
        fullName: 'Admin Conc',
        role: 'ADMIN',
      },
    });
    adminId = admin.id;

    await dbA.storeConfig.upsert({
      where: { id: 'default' },
      create: {
        id: 'default',
        defaultCurrencyCode: 'USD',
        defaultCurrencyExponent: 2,
        flatShippingFeeMinor: 500n,
        freeShippingThresholdMinor: null,
        codEnabled: true,
        taxRateBps: 0,
        maintenanceMode: false,
      },
      update: {},
    });

    const cat = await dbA.category.create({
      data: { name: 'ConcCat', slug: `conc-cat-${randomUUID().slice(0, 8)}`, isActive: true },
    });
    categoryId = cat.id;
  });

  after(async () => {
    await Promise.all([dbA?.$disconnect(), dbB?.$disconnect(), dbObserver?.$disconnect()]);
    runPsql('postgres', `DROP DATABASE IF EXISTS ${dbConfig.testDbName} WITH (FORCE);`);
  });

  async function createCustomer(tag: string) {
    return dbA.user.create({
      data: {
        email: `conc-${tag}-${randomUUID().slice(0, 6)}@test.local`,
        passwordHash: 'hash',
        fullName: 'Conc Buyer',
        role: 'CUSTOMER',
      },
    });
  }

  async function createProductAndVariant(stock: number) {
    const prod = await dbA.product.create({
      data: {
        categoryId,
        name: 'Conc Product',
        slug: `conc-prod-${randomUUID().slice(0, 8)}`,
        basePriceMinor: 2500n,
        isActive: true,
      },
    });
    const variant = await dbA.productVariant.create({
      data: {
        productId: prod.id,
        sku: `SKU-${randomUUID().slice(0, 8)}`,
        title: 'Default',
        priceMinor: 2500n,
        isActive: true,
      },
    });
    if (stock > 0) {
      await restockVariant(
        {
          variantId: variant.id,
          quantity: stock,
          operationId: `init-${randomUUID()}`,
          reason: 'Opening stock',
        },
        { actorId: adminId, requestId: `req-${randomUUID()}` },
        dbA,
      );
    }
    return { productId: prod.id, variantId: variant.id };
  }

  it('handles two-pool duplicate checkout: IN_PROGRESS conflict then COMPLETED replay', async () => {
    const customer = await createCustomer('dup');
    const { variantId } = await createProductAndVariant(5);
    await addCustomerCartItem(
      { userId: customer.id, variantId, quantity: 1, idempotencyKey: `add-${randomUUID()}` },
      dbA,
    );

    const idemKey = `dup-${randomUUID()}`;
    const enteredGate = createGate();
    const releaseGate = createGate();

    const firstPromise = checkoutCodOrder(
      {
        userId: customer.id,
        idempotencyKey: idemKey,
        paymentMethod: 'COD',
        shippingAddress: defaultAddress,
      },
      dbA,
      {
        onBeforeIdempotencyCompletion: async () => {
          enteredGate.release();
          await releaseGate.promise;
        },
      },
    );

    await enteredGate.promise;

    await assert.rejects(
      () =>
        checkoutCodOrder(
          {
            userId: customer.id,
            idempotencyKey: idemKey,
            paymentMethod: 'COD',
            shippingAddress: defaultAddress,
          },
          dbB,
        ),
      (err: unknown) => err instanceof AppError && err.code === 'IDEMPOTENCY_IN_PROGRESS',
    );

    releaseGate.release();
    const first = await firstPromise;
    assert.equal(first.replayed, false);

    const replay = await checkoutCodOrder(
      {
        userId: customer.id,
        idempotencyKey: idemKey,
        paymentMethod: 'COD',
        shippingAddress: defaultAddress,
      },
      dbB,
    );
    assert.equal(replay.replayed, true);
    assert.equal(replay.order.id, first.order.id);
  });

  it('serializes two customers competing for the final available stock', async () => {
    const custA = await createCustomer('raceA');
    const custB = await createCustomer('raceB');
    const { variantId } = await createProductAndVariant(1);

    await addCustomerCartItem(
      { userId: custA.id, variantId, quantity: 1, idempotencyKey: `addA-${randomUUID()}` },
      dbA,
    );
    await addCustomerCartItem(
      { userId: custB.id, variantId, quantity: 1, idempotencyKey: `addB-${randomUUID()}` },
      dbB,
    );

    const enteredGate = createGate();
    const releaseGate = createGate();

    const resAPromise = checkoutCodOrder(
      {
        userId: custA.id,
        idempotencyKey: `chkA-${randomUUID()}`,
        paymentMethod: 'COD',
        shippingAddress: defaultAddress,
      },
      dbA,
      {
        onBeforeIdempotencyCompletion: async () => {
          enteredGate.release();
          await releaseGate.promise;
        },
      },
    );

    await enteredGate.promise;

    const resBPromise = checkoutCodOrder(
      {
        userId: custB.id,
        idempotencyKey: `chkB-${randomUUID()}`,
        paymentMethod: 'COD',
        shippingAddress: defaultAddress,
      },
      dbB,
    ).catch((err: unknown) => err);

    await waitForLockWaiter(dbObserver, dbConfig.testDbName);
    releaseGate.release();

    const [resA, resB] = await Promise.all([resAPromise, resBPromise]);
    assert.equal(resA.statusCode, 201);
    assert.ok(resB instanceof AppError && resB.code === 'INSUFFICIENT_STOCK');

    const v = await dbObserver.productVariant.findUniqueOrThrow({ where: { id: variantId } });
    assert.equal(v.stockQuantity, 1);
    assert.equal(v.reservedQuantity, 1);
  });

  it('serializes cart PATCH vs checkout and catalog archival vs checkout without deadlock', async () => {
    const customer = await createCustomer('cart-cat');
    const { productId, variantId } = await createProductAndVariant(5);
    const cartRes = await addCustomerCartItem(
      { userId: customer.id, variantId, quantity: 1, idempotencyKey: `add-${randomUUID()}` },
      dbA,
    );
    const itemId = cartRes.cart.items[0].id;

    // 1. Checkout holds cart lock -> concurrent PATCH waits -> PATCH sees CART_VERSION_CONFLICT / CART_ITEM_NOT_FOUND
    const enteredGate = createGate();
    const releaseGate = createGate();

    const chkPromise = checkoutCodOrder(
      {
        userId: customer.id,
        idempotencyKey: `chk-${randomUUID()}`,
        paymentMethod: 'COD',
        shippingAddress: defaultAddress,
      },
      dbA,
      {
        onBeforeIdempotencyCompletion: async () => {
          enteredGate.release();
          await releaseGate.promise;
        },
      },
    );

    await enteredGate.promise;

    const patchPromise = updateCustomerCartItem(
      { userId: customer.id, itemId, quantity: 2, expectedVersion: 1 },
      dbB,
    ).catch((err: unknown) => err);

    await waitForLockWaiter(dbObserver, dbConfig.testDbName);
    releaseGate.release();

    const [chkRes, patchRes] = await Promise.all([chkPromise, patchPromise]);
    assert.equal(chkRes.statusCode, 201);
    assert.ok(patchRes instanceof AppError && patchRes.code === 'CART_VERSION_CONFLICT');

    // 2. Archive product racing with checkout
    const { productId: prod2, variantId: var2 } = await createProductAndVariant(5);
    await addCustomerCartItem(
      { userId: customer.id, variantId: var2, quantity: 1, idempotencyKey: `add2-${randomUUID()}` },
      dbA,
    );

    const gate2In = createGate();
    const gate2Out = createGate();
    const chk2Promise = checkoutCodOrder(
      {
        userId: customer.id,
        idempotencyKey: `chk2-${randomUUID()}`,
        paymentMethod: 'COD',
        shippingAddress: defaultAddress,
      },
      dbA,
      {
        onBeforeIdempotencyCompletion: async () => {
          gate2In.release();
          await gate2Out.promise;
        },
      },
    );

    await gate2In.promise;

    const archivePromise = archiveProduct(
      prod2,
      { actorId: adminId, requestId: `arch-${randomUUID()}` },
      dbB,
    ).catch((err: unknown) => err);

    await waitForLockWaiter(dbObserver, dbConfig.testDbName);
    gate2Out.release();

    const [chk2Res, archiveRes] = await Promise.all([chk2Promise, archivePromise]);
    assert.equal(chk2Res.statusCode, 201);
    assert.ok(archiveRes instanceof AppError && archiveRes.code === 'PRODUCT_HAS_RESERVED_STOCK');
    const activeProd = await dbObserver.product.findUniqueOrThrow({ where: { id: prod2 } });
    assert.equal(activeProd.isActive, true);
    void productId;
  });

  it('serializes inventory adjustment vs checkout and recovers post-commit incomplete idempotency across two pools', async () => {
    const customer = await createCustomer('inv-rec');
    const { variantId } = await createProductAndVariant(4);
    await addCustomerCartItem(
      { userId: customer.id, variantId, quantity: 2, idempotencyKey: `add-${randomUUID()}` },
      dbA,
    );

    // 1. Checkout holds variant FOR UPDATE -> adjustVariantStock(-3) waits -> fails with INSUFFICIENT_AVAILABLE_STOCK
    const gateIn = createGate();
    const gateOut = createGate();
    const idemKey = `inv-${randomUUID()}`;

    const chkPromise = checkoutCodOrder(
      {
        userId: customer.id,
        idempotencyKey: idemKey,
        paymentMethod: 'COD',
        shippingAddress: defaultAddress,
      },
      dbA,
      {
        onBeforeIdempotencyCompletion: async () => {
          gateIn.release();
          await gateOut.promise;
        },
      },
    );

    await gateIn.promise;

    const adjPromise = adjustVariantStock(
      {
        variantId,
        delta: -3,
        operationId: `adj-${randomUUID()}`,
        reason: 'Shrinkage',
      },
      { actorId: adminId, requestId: `req-${randomUUID()}` },
      dbB,
    ).catch((err: unknown) => err);

    await waitForLockWaiter(dbObserver, dbConfig.testDbName);
    gateOut.release();

    const [chkRes, adjRes] = await Promise.all([chkPromise, adjPromise]);
    assert.equal(chkRes.statusCode, 201);
    assert.ok(adjRes instanceof AppError && adjRes.code === 'INSUFFICIENT_AVAILABLE_STOCK');

    // 2. Simulate post-commit expired IN_PROGRESS lease recovery across two concurrent pools
    await dbObserver.idempotencyRecord.update({
      where: {
        userId_scope_idempotencyKey: {
          userId: customer.id,
          scope: ORDER_CHECKOUT_SCOPE,
          idempotencyKey: idemKey,
        },
      },
      data: {
        status: 'IN_PROGRESS',
        orderId: null,
        responseStatusCode: null,
        responseBody: Prisma.JsonNull,
        leaseExpiresAt: new Date(Date.now() - 10_000),
      },
    });

    const [recA, recB] = await Promise.allSettled([
      checkoutCodOrder(
        {
          userId: customer.id,
          idempotencyKey: idemKey,
          paymentMethod: 'COD',
          shippingAddress: defaultAddress,
        },
        dbA,
      ),
      checkoutCodOrder(
        {
          userId: customer.id,
          idempotencyKey: idemKey,
          paymentMethod: 'COD',
          shippingAddress: defaultAddress,
        },
        dbB,
      ),
    ]);

    const fulfilled = [recA, recB].filter((r) => r.status === 'fulfilled');
    assert.ok(fulfilled.length >= 1);
    for (const f of fulfilled) {
      assert.equal(f.value.order.id, chkRes.order.id);
    }

    const totalOrders = await dbObserver.order.count({
      where: { userId: customer.id, idempotencyKey: idemKey },
    });
    assert.equal(totalOrders, 1);
  });

  it('serializes cart DELETE vs checkout in both lock-acquisition orderings without deadlock', async () => {
    // 1. Checkout acquires carts FOR UPDATE first -> deleteCustomerCartItem waits -> CART_VERSION_CONFLICT
    const cust1 = await createCustomer('del-chk-1');
    const { variantId: var1 } = await createProductAndVariant(5);
    const add1 = await addCustomerCartItem(
      { userId: cust1.id, variantId: var1, quantity: 1, idempotencyKey: `add-${randomUUID()}` },
      dbA,
    );
    const item1Id = add1.cart.items[0].id;

    const gate1In = createGate();
    const gate1Out = createGate();

    const chk1Promise = checkoutCodOrder(
      {
        userId: cust1.id,
        idempotencyKey: `chk-${randomUUID()}`,
        paymentMethod: 'COD',
        shippingAddress: defaultAddress,
      },
      dbA,
      {
        onBeforeIdempotencyCompletion: async () => {
          gate1In.release();
          await gate1Out.promise;
        },
      },
    );

    await gate1In.promise;

    const del1Promise = deleteCustomerCartItem(
      { userId: cust1.id, itemId: item1Id, expectedVersion: add1.cart.version },
      dbB,
    ).catch((err: unknown) => err);

    await waitForLockWaiter(dbObserver, dbConfig.testDbName);
    gate1Out.release();

    const [chk1Res, del1Res] = await Promise.all([chk1Promise, del1Promise]);
    assert.equal(chk1Res.statusCode, 201);
    assert.ok(del1Res instanceof AppError && del1Res.code === 'CART_VERSION_CONFLICT');
    const v1After = await dbObserver.productVariant.findUniqueOrThrow({ where: { id: var1 } });
    assert.equal(v1After.stockQuantity, 5);
    assert.equal(v1After.reservedQuantity, 1);
    assert.equal(await dbObserver.order.count({ where: { userId: cust1.id } }), 1);
    assert.equal(await dbObserver.inventoryMovement.count({ where: { orderId: chk1Res.order.id } }), 1);
    assert.equal(
      await dbObserver.cartItem.count({ where: { cart: { userId: cust1.id } } }),
      0,
    );

    // 2. Cart DELETE transaction holds carts FOR UPDATE first -> checkoutCodOrder waits -> EMPTY_CART
    const cust2 = await createCustomer('del-chk-2');
    const { variantId: var2 } = await createProductAndVariant(5);
    await addCustomerCartItem(
      { userId: cust2.id, variantId: var2, quantity: 1, idempotencyKey: `add-${randomUUID()}` },
      dbA,
    );

    const gate2In = createGate();
    const gate2Out = createGate();

    const delTxPromise = dbB.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id::text AS id
        FROM carts
        WHERE user_id = ${cust2.id}::uuid
          AND guest_token_hash IS NULL
          AND csrf_session_hash IS NULL
          AND expires_at IS NULL
        LIMIT 1
        FOR UPDATE
      `;
      await tx.$executeRaw`DELETE FROM cart_items WHERE cart_id = ${locked[0].id}::uuid`;
      await tx.$executeRaw`
        UPDATE carts SET version = version + 1, updated_at = clock_timestamp()
        WHERE id = ${locked[0].id}::uuid
      `;
      gate2In.release();
      await gate2Out.promise;
    });

    await gate2In.promise;

    const chk2Promise = checkoutCodOrder(
      {
        userId: cust2.id,
        idempotencyKey: `chk-${randomUUID()}`,
        paymentMethod: 'COD',
        shippingAddress: defaultAddress,
      },
      dbA,
    ).catch((err: unknown) => err);

    await waitForLockWaiter(dbObserver, dbConfig.testDbName);
    gate2Out.release();

    const [, chk2Res] = await Promise.all([delTxPromise, chk2Promise]);
    assert.ok(chk2Res instanceof AppError && chk2Res.code === 'EMPTY_CART');
    assert.equal(await dbObserver.order.count({ where: { userId: cust2.id } }), 0);
    const v2After = await dbObserver.productVariant.findUniqueOrThrow({ where: { id: var2 } });
    assert.equal(v2After.stockQuantity, 5);
    assert.equal(v2After.reservedQuantity, 0);
    assert.equal(await dbObserver.inventoryMovement.count({ where: { variantId: var2, movementType: 'RESERVE' } }), 0);
    assert.equal(
      await dbObserver.cartItem.count({ where: { cart: { userId: cust2.id } } }),
      0,
    );
  });
});
