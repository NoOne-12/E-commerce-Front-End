import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { Prisma, PrismaClient } from '@prisma/client';
import { createApp } from '../src/app.js';
import { AppError } from '../src/middleware/errorHandler.js';
import {
  archiveProduct,
  updateCategory,
  updateProductVariant,
} from '../src/services/catalog.service.js';
import {
  addCustomerCartItem,
  CART_ADD_ITEM_SCOPE,
  getCustomerCart,
} from '../src/services/customerCart.service.js';
import {
  computeRequestHash,
  executeWithIdempotency,
} from '../src/services/idempotency.service.js';
import { signAccessToken } from '../src/utils/crypto.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const EXPECTED_TEST_DB = 'ecommerce_customer_cart_4343c_test';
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
    { env: dbConfig.pgEnv, stdio: 'pipe' },
  );
}

async function waitForLockWaiter(observerDb: PrismaClient, dbName: string): Promise<void> {
  const deadline = Date.now() + 3000;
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
  throw new Error('Timed out waiting for PostgreSQL lock waiter in pg_stat_activity');
}

function createGate() {
  let resolveGate!: () => void;
  const promise = new Promise<void>((resolve) => {
    resolveGate = resolve;
  });
  return { promise, release: resolveGate };
}

describe('Phase 4.3.4.3-C Concurrent HTTP, Multi-Pool Idempotency & Catalog Races (Disposable PostgreSQL)', () => {
  let dbA: PrismaClient;
  let dbB: PrismaClient;
  let dbObserver: PrismaClient;
  let baseUrlA = '';
  let baseUrlB = '';
  let closeA: () => Promise<void>;
  let closeB: () => Promise<void>;
  let adminId = '';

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
    dbObserver = new PrismaClient({ datasources: { db: { url: urlStr } } });

    await Promise.all([dbA.$connect(), dbB.$connect(), dbObserver.$connect()]);

    const admin = await dbA.user.create({
      data: {
        email: `admin-4343c-${randomUUID()}@example.com`,
        passwordHash: 'hash',
        fullName: 'Catalog Admin',
        role: 'ADMIN',
      },
    });
    adminId = admin.id;

    const appA = createApp({
      db: dbA,
      corsOrigins: [ORIGIN],
      cartRateLimits: { readMax: 200, customerMutationMax: 200, windowMs: 60_000 },
      cartCookiePolicy: { secure: false, sameSite: 'lax' },
    });
    const appB = createApp({
      db: dbB,
      corsOrigins: [ORIGIN],
      cartRateLimits: { readMax: 200, customerMutationMax: 200, windowMs: 60_000 },
      cartCookiePolicy: { secure: false, sameSite: 'lax' },
    });

    const serverA = appA.listen(0, '127.0.0.1');
    const serverB = appB.listen(0, '127.0.0.1');
    await Promise.all([
      new Promise<void>((resolve) => serverA.once('listening', resolve)),
      new Promise<void>((resolve) => serverB.once('listening', resolve)),
    ]);

    baseUrlA = `http://127.0.0.1:${(serverA.address() as AddressInfo).port}`;
    baseUrlB = `http://127.0.0.1:${(serverB.address() as AddressInfo).port}`;

    closeA = async () => {
      serverA.closeAllConnections();
      await new Promise<void>((resolve) => serverA.close(() => resolve()));
    };
    closeB = async () => {
      serverB.closeAllConnections();
      await new Promise<void>((resolve) => serverB.close(() => resolve()));
    };
  });

  after(async () => {
    await Promise.all([closeA(), closeB()]);
    await Promise.all([dbA.$disconnect(), dbB.$disconnect(), dbObserver.$disconnect()]);
    runPsql('postgres', `DROP DATABASE IF EXISTS "${dbConfig.testDbName}" WITH (FORCE);`);
  });

  async function seedCustomerAndToken(tag: string) {
    const user = await dbA.user.create({
      data: {
        email: `cust-${tag}-${randomUUID()}@example.com`,
        passwordHash: 'hash',
        fullName: `Customer ${tag}`,
        role: 'CUSTOMER',
      },
    });
    const token = await signAccessToken({ userId: user.id, role: 'CUSTOMER', tokenVersion: 1 });
    return { user, token };
  }

  async function seedCatalogItem(opts: {
    basePriceMinor?: bigint;
    priceMinor?: bigint;
    stockQuantity?: number;
    categoryActive?: boolean;
    productActive?: boolean;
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
        basePriceMinor: opts.basePriceMinor ?? 9999n,
        currencyCode: 'USD',
        isActive: opts.productActive ?? true,
      },
    });
    const variant = await dbA.productVariant.create({
      data: {
        productId: product.id,
        sku: `SKU-${uid}`,
        title: 'Standard',
        priceMinor: opts.priceMinor ?? 2500n,
        currencyCode: 'USD',
        stockQuantity: opts.stockQuantity ?? 20,
        reservedQuantity: 0,
        isActive: true,
      },
    });
    return { category, product, variant };
  }

  it('A1: serializes product archival vs. customer cart ADD in both lock orderings without deadlocks', async () => {
    // Ordering 1: Archival locks product FOR UPDATE first; Cart ADD waits and sees ITEM_UNAVAILABLE
    const { user: u1, token: t1 } = await seedCustomerAndToken('prod-arch-1');
    const { product: p1, variant: v1 } = await seedCatalogItem();
    const archLocked = createGate();
    const archRelease = createGate();

    const archTx = dbB.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM products WHERE id = ${p1.id}::uuid FOR UPDATE`;
      archLocked.release();
      await archRelease.promise;
      await tx.$executeRaw`UPDATE products SET is_active = false, updated_at = clock_timestamp() WHERE id = ${p1.id}::uuid`;
    });

    await archLocked.promise;
    const addPromise = fetch(`${baseUrlA}/api/v1/cart/items`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${t1}`,
        origin: ORIGIN,
        'content-type': 'application/json',
        'idempotency-key': 'prod-arch-ord1',
      },
      body: JSON.stringify({ variantId: v1.id, quantity: 1 }),
    });

    await waitForLockWaiter(dbObserver, dbConfig.testDbName);
    archRelease.release();

    const [, addRes] = await Promise.all([archTx, addPromise]);
    assert.equal(addRes.status, 409);
    assert.equal(((await addRes.json()) as { code: string }).code, 'ITEM_UNAVAILABLE');
    assert.equal((await getCustomerCart(u1.id, dbA)).items.length, 0);

    // Ordering 2: Cart ADD holds shared catalog locks first; archiveProduct waits and succeeds
    const { user: u2 } = await seedCustomerAndToken('prod-arch-2');
    const { category: c2, product: p2, variant: v2 } = await seedCatalogItem();
    const shareLocked = createGate();
    const shareRelease = createGate();

    const shareTx = dbA.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('categories_hierarchy'))`;
      await tx.$executeRaw`SELECT id FROM categories WHERE id = ${c2.id}::uuid FOR SHARE`;
      await tx.$executeRaw`SELECT id FROM products WHERE id = ${p2.id}::uuid FOR SHARE`;
      await tx.$executeRaw`SELECT id FROM product_variants WHERE id = ${v2.id}::uuid FOR SHARE`;
      shareLocked.release();
      await shareRelease.promise;
    });

    await shareLocked.promise;
    const archivePromise = archiveProduct(p2.id, { actorId: adminId }, dbB);
    await waitForLockWaiter(dbObserver, dbConfig.testDbName);
    shareRelease.release();

    await Promise.all([shareTx, archivePromise]);
    const archivedProd = await dbA.product.findUnique({ where: { id: p2.id } });
    assert.equal(archivedProd?.isActive, false);
    assert.equal((await getCustomerCart(u2.id, dbA)).items.length, 0);
  });

  it('A2: serializes category archival & reactivation vs. customer cart ADD without deadlocks', async () => {
    // Ordering 1: Category archival holds categories_hierarchy + categories FOR UPDATE; Cart ADD waits -> 409
    const { token: t1 } = await seedCustomerAndToken('cat-arch-1');
    const { category: c1, variant: v1 } = await seedCatalogItem();
    const locked = createGate();
    const release = createGate();

    const catArchTx = dbB.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('categories_hierarchy'))`;
      await tx.$executeRaw`SELECT id FROM categories WHERE id = ${c1.id}::uuid FOR UPDATE`;
      locked.release();
      await release.promise;
      await tx.$executeRaw`UPDATE categories SET is_active = false, updated_at = clock_timestamp() WHERE id = ${c1.id}::uuid`;
    });

    await locked.promise;
    const addReq = fetch(`${baseUrlA}/api/v1/cart/items`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${t1}`,
        origin: ORIGIN,
        'content-type': 'application/json',
        'idempotency-key': 'cat-arch-ord1',
      },
      body: JSON.stringify({ variantId: v1.id, quantity: 1 }),
    });

    await waitForLockWaiter(dbObserver, dbConfig.testDbName);
    release.release();

    const [, addRes] = await Promise.all([catArchTx, addReq]);
    assert.equal(addRes.status, 409);
    assert.equal(((await addRes.json()) as { code: string }).code, 'ITEM_UNAVAILABLE');

    // Ordering 2 & Reactivation: Cart shared lock first -> category reactivation vs. ADD
    const { user: u2, token: t2 } = await seedCustomerAndToken('cat-react');
    const { category: c2, variant: v2 } = await seedCatalogItem({ categoryActive: false });

    const [reactivateRes, addDuringReactRes] = await Promise.all([
      updateCategory(c2.id, { isActive: true }, { actorId: adminId }, dbB),
      fetch(`${baseUrlA}/api/v1/cart/items`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${t2}`,
          origin: ORIGIN,
          'content-type': 'application/json',
          'idempotency-key': 'cat-react-1',
        },
        body: JSON.stringify({ variantId: v2.id, quantity: 1 }),
      }),
    ]);

    assert.equal(reactivateRes.isActive, true);
    assert.ok(addDuringReactRes.status === 201 || addDuringReactRes.status === 409);
    if (addDuringReactRes.status === 201) {
      const cart = await getCustomerCart(u2.id, dbA);
      assert.equal(cart.version, 1);
      assert.equal(cart.items.length, 1);
    }
  });

  it('B: serializes variant price changes vs. ADD using ProductVariant.priceMinor (ignoring Product.basePriceMinor)', async () => {
    const { user, token } = await seedCustomerAndToken('price-race');
    const { product, variant } = await seedCatalogItem({ basePriceMinor: 99999n, priceMinor: 2000n });

    const [updatedVar, addRes] = await Promise.all([
      updateProductVariant(product.id, variant.id, { priceMinor: 3500n }, { actorId: adminId }, dbB),
      fetch(`${baseUrlA}/api/v1/cart/items`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          origin: ORIGIN,
          'content-type': 'application/json',
          'idempotency-key': 'price-race-1',
        },
        body: JSON.stringify({ variantId: variant.id, quantity: 2 }),
      }),
    ]);

    assert.equal(updatedVar.priceMinor, '3500');
    assert.equal(addRes.status, 201);
    const body = (await addRes.json()) as {
      data: { cart: { items: Array<{ unitPriceMinor: string }> } };
    };
    const captured = body.data.cart.items[0].unitPriceMinor;
    assert.ok(captured === '2000' || captured === '3500');
    assert.notEqual(captured, '99999');

    const reloaded = await getCustomerCart(user.id, dbA);
    assert.equal(reloaded.items[0].unitPriceMinor, captured);
  });

  it('C1: enforces multi-pool Idempotency-Key across appA/dbA and appB/dbB (simultaneous, replay, conflict, and lease takeover)', async () => {
    const { user, token } = await seedCustomerAndToken('mp-idem');
    const { variant } = await seedCatalogItem({ stockQuantity: 20 });

    // Simultaneous identical POST across appA and appB
    const [resA, resB] = await Promise.all([
      fetch(`${baseUrlA}/api/v1/cart/items`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          origin: ORIGIN,
          'content-type': 'application/json',
          'idempotency-key': 'mp-sim-1',
        },
        body: JSON.stringify({ variantId: variant.id, quantity: 2 }),
      }),
      fetch(`${baseUrlB}/api/v1/cart/items`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          origin: ORIGIN,
          'content-type': 'application/json',
          'idempotency-key': 'mp-sim-1',
        },
        body: JSON.stringify({ variantId: variant.id, quantity: 2 }),
      }),
    ]);

    const statuses = [resA.status, resB.status].sort();
    assert.ok(
      (statuses[0] === 201 && statuses[1] === 201) ||
        (statuses[0] === 201 && statuses[1] === 409),
      `Unexpected simultaneous statuses: ${statuses.join(',')}`,
    );

    const cartAfterSim = await getCustomerCart(user.id, dbA);
    assert.equal(cartAfterSim.version, 1);
    assert.equal(cartAfterSim.items[0].quantity, 2);

    // Sequential replay on appB after response loss on appA
    const replayB = await fetch(`${baseUrlB}/api/v1/cart/items`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        origin: ORIGIN,
        'content-type': 'application/json',
        'idempotency-key': 'mp-sim-1',
      },
      body: JSON.stringify({ variantId: variant.id, quantity: 2 }),
    });
    assert.equal(replayB.status, 201);
    assert.equal(replayB.headers.get('etag'), '"1"');

    // Conflicting payload against active IN_PROGRESS lease -> 409 IDEMPOTENCY_CONFLICT
    const activeHash = computeRequestHash({ variantId: variant.id, quantity: 1 });
    await dbA.$executeRaw`
      INSERT INTO idempotency_records (
        id, user_id, scope, idempotency_key, request_hash,
        status, lease_token, lease_version, lease_expires_at, created_at, updated_at
      )
      VALUES (
        gen_random_uuid(), ${user.id}::uuid, ${CART_ADD_ITEM_SCOPE}, 'mp-active-conflict', ${activeHash},
        'IN_PROGRESS'::"IdempotencyStatus", 'tok-act', 1, clock_timestamp() + INTERVAL '30 seconds',
        clock_timestamp(), clock_timestamp()
      )
    `;

    const conflictActiveRes = await fetch(`${baseUrlB}/api/v1/cart/items`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        origin: ORIGIN,
        'content-type': 'application/json',
        'idempotency-key': 'mp-active-conflict',
      },
      body: JSON.stringify({ variantId: variant.id, quantity: 4 }),
    });
    assert.equal(conflictActiveRes.status, 409);
    assert.equal(((await conflictActiveRes.json()) as { code: string }).code, 'IDEMPOTENCY_CONFLICT');

    // Two-worker expired lease takeover: Worker A pauses in Tx2, Worker B takes over & completes, Worker A rolls back
    const workerAEntered = createGate();
    const workerARelease = createGate();
    const takeoverHash = computeRequestHash({ worker: 'ab' });

    const workerAPromise = executeWithIdempotency(
      {
        userId: user.id,
        scope: CART_ADD_ITEM_SCOPE,
        idempotencyKey: 'mp-worker-ab',
        requestHash: takeoverHash,
        executeInTx: async (tx) => {
          workerAEntered.release();
          await workerARelease.promise;
          await tx.$executeRaw`UPDATE carts SET version = version + 1 WHERE user_id = ${user.id}::uuid`;
          return { statusCode: 200, body: { winner: 'A' } };
        },
      },
      dbA,
    );

    await workerAEntered.promise;
    await dbB.$executeRaw`
      UPDATE idempotency_records
      SET lease_expires_at = clock_timestamp() - INTERVAL '5 seconds'
      WHERE user_id = ${user.id}::uuid AND idempotency_key = 'mp-worker-ab'
    `;

    const workerBResult = await executeWithIdempotency(
      {
        userId: user.id,
        scope: CART_ADD_ITEM_SCOPE,
        idempotencyKey: 'mp-worker-ab',
        requestHash: takeoverHash,
        executeInTx: async (tx) => {
          await tx.$executeRaw`UPDATE carts SET version = version + 1 WHERE user_id = ${user.id}::uuid`;
          return { statusCode: 200, body: { winner: 'B' } };
        },
      },
      dbB,
    );
    assert.deepEqual(workerBResult.body, { winner: 'B' });

    workerARelease.release();
    await assert.rejects(
      () => workerAPromise,
      (err: unknown) => err instanceof AppError && err.code === 'IDEMPOTENCY_LEASE_LOST',
    );

    // Worker B's COMPLETED record is intact (version=2, not overwritten with FAILED)
    const recRows = await dbA.$queryRaw<Array<{ status: string; lease_version: number }>>`
      SELECT status::text AS status, lease_version
      FROM idempotency_records
      WHERE user_id = ${user.id}::uuid AND idempotency_key = 'mp-worker-ab'
    `;
    assert.equal(recRows[0].status, 'COMPLETED');
    assert.equal(recRows[0].lease_version, 2);
    assert.equal((await getCustomerCart(user.id, dbA)).version, 2);
  });

  it('C2: handles ambiguous Tx2 scenarios A (pre-Tx2 outage), B (Tx2 rollback), and C (post-commit ack loss)', async () => {
    const { user } = await seedCustomerAndToken('ambig');
    const { variant } = await seedCatalogItem({ stockQuantity: 20 });

    // Scenario A: DB unavailable before Tx2 starts -> 503, IN_PROGRESS preserved, retry after expiry succeeds once
    let callsA = 0;
    const proxyA = new Proxy(dbA, {
      get(target, prop, receiver) {
        if (prop === '$transaction') {
          return (...args: unknown[]) => {
            callsA += 1;
            if (callsA === 1) {
              return (target.$transaction as (...a: unknown[]) => unknown)(...args);
            }
            throw new Prisma.PrismaClientInitializationError('Simulated pre-Tx2 outage', '6.4.1');
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    await assert.rejects(
      () =>
        addCustomerCartItem(
          { userId: user.id, variantId: variant.id, quantity: 1, idempotencyKey: 'ambig-A' },
          proxyA,
        ),
      (err: unknown) => err instanceof Prisma.PrismaClientInitializationError,
    );

    const recA = await dbB.$queryRaw<Array<{ status: string }>>`
      SELECT status::text AS status FROM idempotency_records
      WHERE user_id = ${user.id}::uuid AND idempotency_key = 'ambig-A'
    `;
    assert.equal(recA[0].status, 'IN_PROGRESS');
    await dbB.$executeRaw`
      UPDATE idempotency_records SET lease_expires_at = clock_timestamp() - INTERVAL '5 seconds'
      WHERE user_id = ${user.id}::uuid AND idempotency_key = 'ambig-A'
    `;
    const retriedA = await addCustomerCartItem(
      { userId: user.id, variantId: variant.id, quantity: 1, idempotencyKey: 'ambig-A' },
      dbB,
    );
    assert.equal(retriedA.cart.items[0].quantity, 1);

    // Scenario B: Tx2 writes CartItem then drops before COMMIT -> PostgreSQL rolls back, IN_PROGRESS preserved, retry succeeds once
    await assert.rejects(() =>
      executeWithIdempotency(
        {
          userId: user.id,
          scope: CART_ADD_ITEM_SCOPE,
          idempotencyKey: 'ambig-B',
          requestHash: computeRequestHash({ scenario: 'B' }),
          executeInTx: async (tx) => {
            await tx.$executeRaw`UPDATE carts SET version = version + 1 WHERE user_id = ${user.id}::uuid`;
            throw new Prisma.PrismaClientInitializationError('Simulated drop before commit', '6.4.1');
          },
        },
        dbA,
      ),
    );
    assert.equal((await getCustomerCart(user.id, dbB)).version, 1);
    const recB = await dbB.$queryRaw<Array<{ status: string }>>`
      SELECT status::text AS status FROM idempotency_records
      WHERE user_id = ${user.id}::uuid AND idempotency_key = 'ambig-B'
    `;
    assert.equal(recB[0].status, 'IN_PROGRESS');

    await dbB.$executeRaw`
      UPDATE idempotency_records SET lease_expires_at = clock_timestamp() - INTERVAL '5 seconds'
      WHERE user_id = ${user.id}::uuid AND idempotency_key = 'ambig-B'
    `;
    const retriedB = await executeWithIdempotency(
      {
        userId: user.id,
        scope: CART_ADD_ITEM_SCOPE,
        idempotencyKey: 'ambig-B',
        requestHash: computeRequestHash({ scenario: 'B' }),
        executeInTx: async (tx) => {
          await tx.$executeRaw`UPDATE carts SET version = version + 1 WHERE user_id = ${user.id}::uuid`;
          return { statusCode: 200, body: { scenario: 'B', ok: true } };
        },
      },
      dbB,
    );
    assert.equal(retriedB.replayed, false);
    const recBCompleted = await dbB.$queryRaw<Array<{ status: string }>>`
      SELECT status::text AS status FROM idempotency_records
      WHERE user_id = ${user.id}::uuid AND idempotency_key = 'ambig-B'
    `;
    assert.equal(recBCompleted[0].status, 'COMPLETED');
    const cartAfterB = await getCustomerCart(user.id, dbB);
    assert.equal(cartAfterB.version, 2);
    assert.equal(cartAfterB.items[0].quantity, 1);

    // Scenario C: Tx2 commits in PostgreSQL, app loses commit acknowledgment -> retry replays COMPLETED without double increment
    let callsC = 0;
    const proxyC = new Proxy(dbA, {
      get(target, prop, receiver) {
        if (prop === '$transaction') {
          return async (...args: unknown[]) => {
            callsC += 1;
            const committed = await (target.$transaction as (...a: unknown[]) => Promise<unknown>)(...args);
            if (callsC === 2) {
              throw new Prisma.PrismaClientInitializationError('Simulated post-commit ack loss', '6.4.1');
            }
            return committed;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    await assert.rejects(
      () =>
        addCustomerCartItem(
          { userId: user.id, variantId: variant.id, quantity: 3, idempotencyKey: 'ambig-C' },
          proxyC,
        ),
      (err: unknown) => err instanceof Prisma.PrismaClientInitializationError,
    );

    // Retry on dbB replays COMPLETED without incrementing a second time (1 + 3 = 4, version = 3)
    const retryC = await addCustomerCartItem(
      { userId: user.id, variantId: variant.id, quantity: 3, idempotencyKey: 'ambig-C' },
      dbB,
    );
    assert.equal(retryC.replayed, true);
    assert.equal(retryC.cart.items[0].quantity, 4);
    assert.equal(retryC.cart.version, 3);

    // Regression: zero inventory movements and reserved_quantity untouched
    assert.equal(await dbA.inventoryMovement.count(), 0);
    assert.equal((await dbA.productVariant.findUnique({ where: { id: variant.id } }))?.reservedQuantity, 0);
  });
});
