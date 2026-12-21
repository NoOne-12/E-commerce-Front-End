import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { Prisma, PrismaClient } from '@prisma/client';
import { createApp } from '../src/app.js';
import { mergeGuestCart } from '../src/services/cartMerge.service.js';
import { addCustomerCartItem, getCustomerCart } from '../src/services/customerCart.service.js';
import { bootstrapGuestCart } from '../src/services/guestCart.service.js';
import { CART_CSRF_COOKIE_NAME, GUEST_CART_COOKIE_NAME } from '../src/utils/cookies.js';
import { hashGuestCartToken, signAccessToken } from '../src/utils/crypto.js';
import { isPrismaTransactionConflictError } from '../src/utils/transactionRetry.js';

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
    !/^[a-z0-9_]+$/.test(EXPECTED_TEST_DB)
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

async function waitForLockWaiter(
  observer: PrismaClient,
  querySubstring: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const waiters = await observer.$queryRaw<Array<{ pid: number; wait_event_type: string | null }>>`
      SELECT pid, wait_event_type
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND state = 'active'
        AND wait_event_type = 'Lock'
        AND query LIKE ${`%${querySubstring}%`}
        AND pid <> pg_backend_pid()
    `;
    if (waiters.length > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for PostgreSQL lock waiter matching: ${querySubstring}`);
}

function createGate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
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

type TraceEvent =
  | { txSeq: number; event: 'TX_START' }
  | { txSeq: number; event: 'TX_ROLE'; role: 'TX1_RESERVATION' | 'TX2_MERGE' }
  | { txSeq: number; event: 'READ_CUSTOMER_CART_META'; rowCount: number; cartIds: string[] }
  | { txSeq: number; event: 'CUSTOMER_CART_INSERT_RETURNING'; rowCount: number }
  | { txSeq: number; event: 'LOCK_CARTS_CANONICAL'; rowCount: number; lockedIds: string[] }
  | { txSeq: number; event: 'TX_CALLBACK_REJECTED'; code?: string; isP2034: boolean }
  | { txSeq: number; event: 'TX_REJECTED'; code?: string; isP2034: boolean }
  | { txSeq: number; event: 'TX_COMMITTED' };

function createInstrumentedPrismaClient(realDb: PrismaClient) {
  const trace: TraceEvent[] = [];
  let txCounter = 0;

  const wrapTx = (realTx: Prisma.TransactionClient, txSeq: number): Prisma.TransactionClient => {
    let roleRecorded = false;
    return new Proxy(realTx, {
      get(target, prop, receiver) {
        if (prop === '$queryRaw') {
          return async (...args: unknown[]) => {
            const firstArg = args[0];
            const sqlText = Array.isArray(firstArg)
              ? firstArg.join('?')
              : typeof firstArg === 'object' && firstArg !== null && 'strings' in firstArg
                ? ((firstArg as { strings: readonly string[] }).strings ?? []).join('?')
                : String(firstArg ?? '');

            if (!roleRecorded) {
              if (sqlText.includes('INSERT INTO idempotency_records')) {
                roleRecorded = true;
                trace.push({ txSeq, event: 'TX_ROLE', role: 'TX1_RESERVATION' });
              } else if (sqlText.includes('FROM carts')) {
                roleRecorded = true;
                trace.push({ txSeq, event: 'TX_ROLE', role: 'TX2_MERGE' });
              }
            }

            const rows = (await Reflect.apply(target.$queryRaw, target, args)) as Array<
              Record<string, unknown>
            >;

            if (
              sqlText.includes('SELECT id::text AS id') &&
              sqlText.includes('FROM carts') &&
              sqlText.includes('WHERE user_id =')
            ) {
              trace.push({
                txSeq,
                event: 'READ_CUSTOMER_CART_META',
                rowCount: rows.length,
                cartIds: rows.map((r) => String(r.id)),
              });
            } else if (
              sqlText.includes('INSERT INTO carts') &&
              sqlText.includes('ON CONFLICT (user_id) DO NOTHING')
            ) {
              trace.push({
                txSeq,
                event: 'CUSTOMER_CART_INSERT_RETURNING',
                rowCount: rows.length,
              });
            } else if (
              sqlText.includes('FROM carts') &&
              sqlText.includes('ORDER BY id ASC') &&
              sqlText.includes('FOR UPDATE')
            ) {
              trace.push({
                txSeq,
                event: 'LOCK_CARTS_CANONICAL',
                rowCount: rows.length,
                lockedIds: rows.map((r) => String(r.id)),
              });
            }

            return rows;
          };
        }

        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };

  const wrappedDb = new Proxy(realDb, {
    get(target, prop, receiver) {
      if (prop === '$transaction') {
        return async (fnOrArray: unknown, options?: unknown) => {
          if (typeof fnOrArray !== 'function') {
            return Reflect.apply(target.$transaction, target, [fnOrArray, options]);
          }
          const txSeq = ++txCounter;
          trace.push({ txSeq, event: 'TX_START' });
          try {
            const result = await target.$transaction(
              async (realTx) => {
                const proxiedTx = wrapTx(realTx, txSeq);
                try {
                  return await (fnOrArray as (tx: Prisma.TransactionClient) => Promise<unknown>)(
                    proxiedTx,
                  );
                } catch (err) {
                  const code =
                    err instanceof Prisma.PrismaClientKnownRequestError ? err.code : undefined;
                  trace.push({
                    txSeq,
                    event: 'TX_CALLBACK_REJECTED',
                    code,
                    isP2034: isPrismaTransactionConflictError(err),
                  });
                  throw err;
                }
              },
              options as Parameters<PrismaClient['$transaction']>[1],
            );
            trace.push({ txSeq, event: 'TX_COMMITTED' });
            return result;
          } catch (err) {
            const code = err instanceof Prisma.PrismaClientKnownRequestError ? err.code : undefined;
            trace.push({
              txSeq,
              event: 'TX_REJECTED',
              code,
              isP2034: isPrismaTransactionConflictError(err),
            });
            throw err;
          }
        };
      }

      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  return { wrappedDb, trace };
}

describe('Phase 4.3.4.4-B Guest Merge Concurrency & LOW-1/LOW-2 Acceptance (Disposable PostgreSQL)', () => {
  let dbSuiteLock: PrismaClient;
  let dbA: PrismaClient;
  let dbB: PrismaClient;
  let dbC: PrismaClient;
  let dbObserver: PrismaClient;
  let baseUrlA = '';
  let baseUrlB = '';
  let closeA: () => Promise<void>;
  let closeB: () => Promise<void>;
  let productGuestId = '';
  let variantGuestId = '';
  let productCustId = '';
  let variantCustId = '';

  async function createCustomer(label: string) {
    const user = await dbA.user.create({
      data: {
        email: `${label}-${randomUUID()}@example.com`,
        passwordHash: 'hash',
        fullName: label,
        role: 'CUSTOMER',
      },
    });
    const token = await signAccessToken({ userId: user.id, role: 'CUSTOMER', tokenVersion: 1 });
    return { userId: user.id, token };
  }

  async function obtainCsrf(baseUrl: string) {
    const res = await fetch(`${baseUrl}/api/v1/cart/csrf`, { headers: { Origin: ORIGIN } });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data: { csrfToken: string } };
    const csrfSessionId = extractCookieValue(getSetCookies(res), CART_CSRF_COOKIE_NAME);
    assert.ok(csrfSessionId);
    return { csrfSessionId, csrfToken: body.data.csrfToken };
  }

  async function createGuestCartWithItem(
    csrfSessionId: string,
    productId: string,
    variantId: string,
    quantity: number,
  ) {
    const boot = await bootstrapGuestCart({ cartCsrfSessionId: csrfSessionId }, dbA);
    await dbA.$executeRawUnsafe(
      `INSERT INTO cart_items (id, cart_id, product_id, variant_id, quantity, unit_price_minor, currency_code, currency_exponent, created_at, updated_at)
       VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3::uuid, $4, 2500, 'USD', 2, clock_timestamp(), clock_timestamp())`,
      boot.cart.id,
      productId,
      variantId,
      quantity,
    );
    return {
      cartId: boot.cart.id,
      rawGuestToken: boot.newRawGuestToken!,
    };
  }

  async function assertInventoryUntouched() {
    const variants = await dbObserver.productVariant.findMany({
      where: { id: { in: [variantGuestId, variantCustId] } },
    });
    for (const v of variants) {
      assert.equal(v.stockQuantity, 20);
      assert.equal(v.reservedQuantity, 0);
    }
    const movementCount = await dbObserver.inventoryMovement.count();
    assert.equal(movementCount, 0);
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

    const urlStr = dbConfig.testDbUrl.toString();
    dbA = new PrismaClient({ datasources: { db: { url: urlStr } } });
    dbB = new PrismaClient({ datasources: { db: { url: urlStr } } });
    dbC = new PrismaClient({ datasources: { db: { url: urlStr } } });
    dbObserver = new PrismaClient({ datasources: { db: { url: urlStr } } });
    await Promise.all([dbA.$connect(), dbB.$connect(), dbC.$connect(), dbObserver.$connect()]);

    const cat = await dbA.category.create({
      data: { name: 'Merge Cat', slug: `merge-cat-${randomUUID()}`, isActive: true },
    });
    const pGuest = await dbA.product.create({
      data: {
        categoryId: cat.id,
        name: 'Guest Product',
        slug: `guest-prod-${randomUUID()}`,
        basePriceMinor: 2500n,
        currencyCode: 'USD',
        isActive: true,
      },
    });
    const pCust = await dbA.product.create({
      data: {
        categoryId: cat.id,
        name: 'Cust Product',
        slug: `cust-prod-${randomUUID()}`,
        basePriceMinor: 3000n,
        currencyCode: 'USD',
        isActive: true,
      },
    });
    productGuestId = pGuest.id;
    productCustId = pCust.id;

    const vGuest = await dbA.productVariant.create({
      data: {
        productId: pGuest.id,
        sku: `SKU-G-${randomUUID()}`,
        title: 'G-M',
        priceMinor: 2500n,
        currencyCode: 'USD',
        stockQuantity: 20,
        reservedQuantity: 0,
        isActive: true,
      },
    });
    const vCust = await dbA.productVariant.create({
      data: {
        productId: pCust.id,
        sku: `SKU-C-${randomUUID()}`,
        title: 'C-L',
        priceMinor: 3000n,
        currencyCode: 'USD',
        stockQuantity: 20,
        reservedQuantity: 0,
        isActive: true,
      },
    });
    variantGuestId = vGuest.id;
    variantCustId = vCust.id;

    const rateConfig = {
      windowMs: 60_000,
      mergeMax: 100,
      customerMutationMax: 100,
      readMax: 100,
      csrfMax: 100,
    };

    const appA = createApp({
      db: dbA,
      allowedOrigins: [ORIGIN],
      cartCookiePolicy: { secure: false, sameSite: 'lax' },
      cartRateLimits: rateConfig,
    });
    const appB = createApp({
      db: dbB,
      allowedOrigins: [ORIGIN],
      cartCookiePolicy: { secure: false, sameSite: 'lax' },
      cartRateLimits: rateConfig,
    });

    const serverA = await new Promise<ReturnType<typeof appA.listen>>((resolve) => {
      const s = appA.listen(0, '127.0.0.1', () => resolve(s));
    });
    const serverB = await new Promise<ReturnType<typeof appB.listen>>((resolve) => {
      const s = appB.listen(0, '127.0.0.1', () => resolve(s));
    });

    baseUrlA = `http://127.0.0.1:${(serverA.address() as AddressInfo).port}`;
    baseUrlB = `http://127.0.0.1:${(serverB.address() as AddressInfo).port}`;
    closeA = () =>
      new Promise<void>((resolve, reject) => serverA.close((e) => (e ? reject(e) : resolve())));
    closeB = () =>
      new Promise<void>((resolve, reject) => serverB.close((e) => (e ? reject(e) : resolve())));
  });

  after(async () => {
    await Promise.all([closeA?.(), closeB?.()]);
    await Promise.all([
      dbA?.$disconnect(),
      dbB?.$disconnect(),
      dbC?.$disconnect(),
      dbObserver?.$disconnect(),
    ]);
    if (dbSuiteLock) {
      await dbSuiteLock.$executeRaw`SELECT pg_advisory_unlock(hashtextextended('ecommerce_cart_merge_4344b_test_lock', 0))`;
      await dbSuiteLock.$disconnect();
    }
  });

  it('LOW-1: deterministically triggers ON CONFLICT -> P2034 -> bounded retry with direct proxy + pg_stat_activity evidence', async () => {
    const cust = await createCustomer('low1');
    const { csrfSessionId } = await obtainCsrf(baseUrlB);
    const boot = await createGuestCartWithItem(csrfSessionId, productGuestId, variantGuestId, 2);

    const { wrappedDb, trace } = createInstrumentedPrismaClient(dbB);
    const gate = createGate();

    const barrierReady = createGate();
    const barrierPromise = dbA.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM products WHERE id = ${productGuestId}::uuid FOR UPDATE`;
      barrierReady.release();
      await gate.promise;
    });
    await barrierReady.promise;

    // 2. Start merge on instrumented dbB; waits on guest product FOR SHARE
    const mergePromise = mergeGuestCart(
      {
        userId: cust.userId,
        cartCsrfSessionId: csrfSessionId,
        rawGuestToken: boot.rawGuestToken,
        idempotencyKey: randomUUID(),
      },
      wrappedDb,
    );

    // 3. Observe catalog lock wait in pg_stat_activity
    await waitForLockWaiter(dbObserver, 'FOR SHARE');

    // 4. dbC creates & commits customer cart C on disjoint product pCust (v2)
    const createdCart = await addCustomerCartItem(
      {
        userId: cust.userId,
        variantId: variantCustId,
        quantity: 1,
        idempotencyKey: randomUUID(),
      },
      dbC,
    );
    assert.ok(createdCart.cart.id);

    // 5. Release guest product lock
    gate.release();
    await barrierPromise;
    const mergeResult = await mergePromise;

    assert.equal(mergeResult.statusCode, 200);
    assert.equal(mergeResult.cart.version, 2);
    assert.equal(mergeResult.cart.items.length, 2);

    // Verify exact proxy trace for Tx1 (seq 1), failed Tx2 attempt (seq 2), and bounded retry (seq 3)
    const tx1Events = trace.filter((e) => e.txSeq === 1);
    const tx2Events = trace.filter((e) => e.txSeq === 2);
    const tx3Events = trace.filter((e) => e.txSeq === 3);

    assert.ok(tx1Events.some((e) => e.event === 'TX_ROLE' && e.role === 'TX1_RESERVATION'));
    assert.ok(tx1Events.some((e) => e.event === 'TX_COMMITTED'));

    assert.ok(tx2Events.some((e) => e.event === 'TX_ROLE' && e.role === 'TX2_MERGE'));
    assert.ok(
      tx2Events.some((e) => e.event === 'READ_CUSTOMER_CART_META' && e.rowCount === 0),
      'First Tx2 must observe 0 customer carts',
    );
    assert.ok(
      tx2Events.some((e) => e.event === 'CUSTOMER_CART_INSERT_RETURNING' && e.rowCount === 0),
      'First Tx2 INSERT ... ON CONFLICT DO NOTHING must return 0 rows',
    );
    assert.ok(
      tx2Events.some(
        (e) => e.event === 'TX_CALLBACK_REJECTED' && e.code === 'P2034' && e.isP2034,
      ),
      'First Tx2 callback must reject with P2034',
    );
    assert.ok(
      tx2Events.some((e) => e.event === 'TX_REJECTED' && e.code === 'P2034' && e.isP2034),
      'First interactive transaction must reject with P2034 (causing Prisma rollback)',
    );
    assert.equal(
      tx2Events.some((e) => e.event === 'TX_COMMITTED'),
      false,
      'First Tx2 must never commit',
    );

    assert.ok(tx3Events.some((e) => e.event === 'TX_START'));
    assert.ok(tx3Events.some((e) => e.event === 'TX_ROLE' && e.role === 'TX2_MERGE'));
    assert.ok(
      tx3Events.some(
        (e) =>
          e.event === 'READ_CUSTOMER_CART_META' &&
          e.rowCount === 1 &&
          e.cartIds[0] === createdCart.cart.id,
      ),
      'Retry must re-read customer cart C',
    );
    const canonicalLock = tx3Events.find((e) => e.event === 'LOCK_CARTS_CANONICAL');
    assert.ok(canonicalLock && canonicalLock.event === 'LOCK_CARTS_CANONICAL');
    assert.equal(canonicalLock.rowCount, 2);
    assert.deepEqual(
      canonicalLock.lockedIds,
      [...canonicalLock.lockedIds].sort(),
      'Retry must lock both carts in canonical ascending ID order',
    );
    assert.ok(canonicalLock.lockedIds.includes(createdCart.cart.id!));
    assert.ok(canonicalLock.lockedIds.includes(boot.cartId));
    assert.ok(tx3Events.some((e) => e.event === 'TX_COMMITTED'));

    // Database-state verification
    const guestCartExists = await dbObserver.cart.findUnique({ where: { id: boot.cartId } });
    assert.equal(guestCartExists, null, 'Guest cart must be deleted');
    const customerCarts = await dbObserver.cart.findMany({ where: { userId: cust.userId } });
    assert.equal(customerCarts.length, 1);
    const idemRecords = await dbObserver.idempotencyRecord.findMany({
      where: { userId: cust.userId, scope: 'CART_MERGE' },
    });
    assert.equal(idemRecords.length, 1);
    assert.equal(idemRecords[0].status, 'COMPLETED');

    await assertInventoryUntouched();
  });

  it('LOW-2B: simultaneous identical merges across two apps/pools apply merge exactly once', async () => {
    const cust = await createCustomer('sim-identical');
    const { csrfSessionId, csrfToken } = await obtainCsrf(baseUrlA);
    const boot = await createGuestCartWithItem(csrfSessionId, productGuestId, variantGuestId, 3);
    const idemKey = randomUUID();

    const headers = {
      Authorization: `Bearer ${cust.token}`,
      Origin: ORIGIN,
      'X-CSRF-Token': csrfToken,
      'Idempotency-Key': idemKey,
      Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=${boot.rawGuestToken}`,
    };

    const [resA, resB] = await Promise.all([
      fetch(`${baseUrlA}/api/v1/cart/merge`, { method: 'POST', headers }),
      fetch(`${baseUrlB}/api/v1/cart/merge`, { method: 'POST', headers }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    assert.ok(
      (statuses[0] === 200 && statuses[1] === 200) ||
        (statuses[0] === 200 && statuses[1] === 409),
      `Expected [200, 200] or [200, 409], got ${statuses.join(',')}`,
    );
    if (statuses[1] === 409) {
      const errRes = resA.status === 409 ? resA : resB;
      const errBody = (await errRes.json()) as { code: string };
      assert.equal(errBody.code, 'IDEMPOTENCY_IN_PROGRESS');
    }

    const finalCart = await getCustomerCart(cust.userId, dbObserver);
    assert.ok(finalCart.id);
    assert.equal(finalCart.version, 1);
    assert.equal(finalCart.items.length, 1);
    assert.equal(finalCart.items[0].quantity, 3);
    const idemCount = await dbObserver.idempotencyRecord.count({
      where: { userId: cust.userId, scope: 'CART_MERGE', status: 'COMPLETED' },
    });
    assert.equal(idemCount, 1);
    await assertInventoryUntouched();
  });

  it('LOW-2C: conflicting valid guest tokens in same CSRF session fail with IDEMPOTENCY_CONFLICT while IN_PROGRESS and after COMPLETED', async () => {
    const cust = await createCustomer('sim-conflict');
    const { csrfSessionId, csrfToken } = await obtainCsrf(baseUrlA);
    const boot1 = await createGuestCartWithItem(csrfSessionId, productGuestId, variantGuestId, 1);
    const boot2 = await bootstrapGuestCart({ cartCsrfSessionId: csrfSessionId }, dbA);
    assert.equal(boot2.cart.id, boot1.cartId);
    assert.ok(boot2.newRawGuestToken);
    assert.notEqual(
      hashGuestCartToken(boot1.rawGuestToken),
      hashGuestCartToken(boot2.newRawGuestToken),
    );

    const idemKey = randomUUID();
    const gate = createGate();
    const barrierPromise = dbC.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM products WHERE id = ${productGuestId}::uuid FOR UPDATE`;
      await gate.promise;
    });

    const merge1Promise = fetch(`${baseUrlA}/api/v1/cart/merge`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cust.token}`,
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        'Idempotency-Key': idemKey,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=${boot1.rawGuestToken}`,
      },
    });

    await waitForLockWaiter(dbObserver, 'FOR SHARE');

    // Conflict while IN_PROGRESS
    const conflictInProgress = await fetch(`${baseUrlB}/api/v1/cart/merge`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cust.token}`,
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        'Idempotency-Key': idemKey,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=${boot2.newRawGuestToken}`,
      },
    });
    assert.equal(conflictInProgress.status, 409);
    const inProgBody = (await conflictInProgress.json()) as { code: string };
    assert.equal(inProgBody.code, 'IDEMPOTENCY_CONFLICT');

    gate.release();
    await barrierPromise;
    const merge1Res = await merge1Promise;
    assert.equal(merge1Res.status, 200);

    // Conflict after COMPLETED
    const conflictCompleted = await fetch(`${baseUrlB}/api/v1/cart/merge`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cust.token}`,
        Origin: ORIGIN,
        'X-CSRF-Token': csrfToken,
        'Idempotency-Key': idemKey,
        Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=${boot2.newRawGuestToken}`,
      },
    });
    assert.equal(conflictCompleted.status, 409);
    const completedBody = (await conflictCompleted.json()) as { code: string };
    assert.equal(completedBody.code, 'IDEMPOTENCY_CONFLICT');
    await assertInventoryUntouched();
  });

  it('LOW-2D: PATCH vs Merge in both lock orderings', async () => {
    // Ordering 1: Merge locks first, PATCH waits and gets CART_VERSION_CONFLICT
    {
      const cust = await createCustomer('patch-ord1');
      const added = await addCustomerCartItem(
        { userId: cust.userId, variantId: variantCustId, quantity: 1, idempotencyKey: randomUUID() },
        dbA,
      );
      const itemId = added.cart.items[0].id;
      const { csrfSessionId, csrfToken } = await obtainCsrf(baseUrlA);
      const boot = await createGuestCartWithItem(csrfSessionId, productGuestId, variantGuestId, 1);

      const gate = createGate();
      const barrier = dbC.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM products WHERE id = ${productGuestId}::uuid FOR UPDATE`;
        await gate.promise;
      });

      const mergePromise = fetch(`${baseUrlA}/api/v1/cart/merge`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cust.token}`,
          Origin: ORIGIN,
          'X-CSRF-Token': csrfToken,
          'Idempotency-Key': randomUUID(),
          Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=${boot.rawGuestToken}`,
        },
      });
      await waitForLockWaiter(dbObserver, 'FOR SHARE');

      const patchPromise = fetch(`${baseUrlB}/api/v1/cart/items/${itemId}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${cust.token}`,
          Origin: ORIGIN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ quantity: 5, expectedVersion: 1 }),
      });
      await waitForLockWaiter(dbObserver, 'AND expires_at IS NULL');

      gate.release();
      await barrier;
      const [mergeRes, patchRes] = await Promise.all([mergePromise, patchPromise]);
      assert.equal(mergeRes.status, 200);
      assert.equal(patchRes.status, 409);
      const patchBody = (await patchRes.json()) as {
        code: string;
        details?: { currentVersion?: number };
      };
      assert.equal(patchBody.code, 'CART_VERSION_CONFLICT');
      assert.equal(patchBody.details?.currentVersion, 2);
    }

    // Ordering 2: Real HTTP PATCH locks first, Merge waits and proceeds on committed state
    {
      const cust = await createCustomer('patch-ord2');
      const added = await addCustomerCartItem(
        { userId: cust.userId, variantId: variantCustId, quantity: 1, idempotencyKey: randomUUID() },
        dbA,
      );
      const itemId = added.cart.items[0].id;
      const { csrfSessionId, csrfToken } = await obtainCsrf(baseUrlA);
      const boot = await createGuestCartWithItem(csrfSessionId, productGuestId, variantGuestId, 2);

      const gate = createGate();
      const barrier = dbC.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM products WHERE id = ${productCustId}::uuid FOR UPDATE`;
        await gate.promise;
      });

      const patchPromise = fetch(`${baseUrlB}/api/v1/cart/items/${itemId}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${cust.token}`,
          Origin: ORIGIN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ quantity: 4, expectedVersion: 1 }),
      });
      await waitForLockWaiter(dbObserver, 'FOR SHARE');

      const mergePromise = fetch(`${baseUrlA}/api/v1/cart/merge`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cust.token}`,
          Origin: ORIGIN,
          'X-CSRF-Token': csrfToken,
          'Idempotency-Key': randomUUID(),
          Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=${boot.rawGuestToken}`,
        },
      });
      await waitForLockWaiter(dbObserver, 'ORDER BY id ASC');

      gate.release();
      await barrier;
      const [patchRes, mergeRes] = await Promise.all([patchPromise, mergePromise]);
      assert.equal(patchRes.status, 200);
      assert.equal(mergeRes.status, 200);
      const mergeBody = (await mergeRes.json()) as {
        data: { cart: { version: number; items: Array<{ variantId: string; quantity: number }> } };
      };
      assert.equal(mergeBody.data.cart.version, 3);
      const custItem = mergeBody.data.cart.items.find((i) => i.variantId === variantCustId);
      const guestItem = mergeBody.data.cart.items.find((i) => i.variantId === variantGuestId);
      assert.equal(custItem?.quantity, 4);
      assert.equal(guestItem?.quantity, 2);
    }

    await assertInventoryUntouched();
  });

  it('LOW-2E: DELETE vs Merge in both lock orderings', async () => {
    // Ordering 1: Merge locks first, DELETE waits and gets CART_VERSION_CONFLICT
    {
      const cust = await createCustomer('del-ord1');
      const added = await addCustomerCartItem(
        { userId: cust.userId, variantId: variantCustId, quantity: 1, idempotencyKey: randomUUID() },
        dbA,
      );
      const itemId = added.cart.items[0].id;
      const { csrfSessionId, csrfToken } = await obtainCsrf(baseUrlA);
      const boot = await createGuestCartWithItem(csrfSessionId, productGuestId, variantGuestId, 1);

      const gate = createGate();
      const barrier = dbC.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM products WHERE id = ${productGuestId}::uuid FOR UPDATE`;
        await gate.promise;
      });

      const mergePromise = fetch(`${baseUrlA}/api/v1/cart/merge`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cust.token}`,
          Origin: ORIGIN,
          'X-CSRF-Token': csrfToken,
          'Idempotency-Key': randomUUID(),
          Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=${boot.rawGuestToken}`,
        },
      });
      await waitForLockWaiter(dbObserver, 'FOR SHARE');

      const delPromise = fetch(`${baseUrlB}/api/v1/cart/items/${itemId}`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${cust.token}`,
          Origin: ORIGIN,
          'If-Match': '"1"',
        },
      });
      await waitForLockWaiter(dbObserver, 'AND expires_at IS NULL');

      gate.release();
      await barrier;
      const [mergeRes, delRes] = await Promise.all([mergePromise, delPromise]);
      assert.equal(mergeRes.status, 200);
      assert.equal(delRes.status, 409);
      const delBody = (await delRes.json()) as {
        code: string;
        details?: { currentVersion?: number };
      };
      assert.equal(delBody.code, 'CART_VERSION_CONFLICT');
      assert.equal(delBody.details?.currentVersion, 2);
    }

    // Ordering 2: Real HTTP DELETE locks first, Merge waits and proceeds on committed state
    {
      const cust = await createCustomer('del-ord2');
      const added = await addCustomerCartItem(
        { userId: cust.userId, variantId: variantCustId, quantity: 1, idempotencyKey: randomUUID() },
        dbA,
      );
      const itemId = added.cart.items[0].id;
      const { csrfSessionId, csrfToken } = await obtainCsrf(baseUrlA);
      const boot = await createGuestCartWithItem(csrfSessionId, productGuestId, variantGuestId, 2);

      // Hold cart_items FOR UPDATE without locking carts, so DELETE acquires carts FOR UPDATE then blocks on cart_items
      const gate = createGate();
      const barrierReady = createGate();
      const barrier = dbC.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM cart_items WHERE id = ${itemId}::uuid FOR UPDATE`;
        barrierReady.release();
        await gate.promise;
      });
      await barrierReady.promise;

      const delPromise = fetch(`${baseUrlB}/api/v1/cart/items/${itemId}`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${cust.token}`,
          Origin: ORIGIN,
          'If-Match': '"1"',
        },
      });
      await waitForLockWaiter(dbObserver, 'FROM cart_items');

      const mergePromise = fetch(`${baseUrlA}/api/v1/cart/merge`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cust.token}`,
          Origin: ORIGIN,
          'X-CSRF-Token': csrfToken,
          'Idempotency-Key': randomUUID(),
          Cookie: `${CART_CSRF_COOKIE_NAME}=${csrfSessionId}; ${GUEST_CART_COOKIE_NAME}=${boot.rawGuestToken}`,
        },
      });
      await waitForLockWaiter(dbObserver, 'ORDER BY id ASC');

      gate.release();
      await barrier;
      const [delRes, mergeRes] = await Promise.all([delPromise, mergePromise]);
      assert.equal(delRes.status, 200);
      assert.equal(mergeRes.status, 200);
      const mergeBody = (await mergeRes.json()) as {
        data: { cart: { version: number; items: Array<{ variantId: string; quantity: number }> } };
      };
      assert.equal(mergeBody.data.cart.version, 3);
      assert.equal(mergeBody.data.cart.items.length, 1);
      assert.equal(mergeBody.data.cart.items[0].variantId, variantGuestId);
      assert.equal(mergeBody.data.cart.items[0].quantity, 2);
    }

    await assertInventoryUntouched();
  });
});
