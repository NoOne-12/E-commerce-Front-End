import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { after, before, describe, it } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { checkoutCodOrder } from '../src/services/checkout.service.js';
import { addCustomerCartItem } from '../src/services/customerCart.service.js';
import { adjustVariantStock, restockVariant } from '../src/services/inventory.service.js';
import {
  adminCancelOrder,
  adminDeliverOrder,
  adminProcessOrder,
  adminShipOrder,
  cancelCustomerOrder,
} from '../src/services/orderLifecycle.service.js';
import type { NormalizedShippingAddress } from '../src/utils/orderValidation.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const EXPECTED_TEST_DB = 'ecommerce_order_inv_recon_4355b_test';

function buildSafeTestDbConfig() {
  const rawUrl = process.env.DATABASE_URL;
  if (!rawUrl) throw new Error('DATABASE_URL is required');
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
    pgHostArgs: ['-U', decodeURIComponent(parsed.username), '-h', parsed.hostname, '-p', parsed.port || '5432'],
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

const defaultAddress: NormalizedShippingAddress = {
  recipientName: 'Recon Buyer',
  phone: '+1-555-0100',
  country: 'US',
  region: 'CA',
  city: 'San Francisco',
  addressLine1: '123 Market St',
  addressLine2: null,
  postalCode: '94105',
  notes: null,
};

describe('Phase 4.3.5.5-B Multi-Order Inventory Reconciliation (Disposable PostgreSQL)', () => {
  let db: PrismaClient;
  let adminId = '';
  let custAId = '';
  let custBId = '';
  let varAId = '';
  let varBId = '';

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

    db = new PrismaClient({ datasources: { db: { url: dbConfig.testDbUrl.toString() } } });
    await db.$connect();

    adminId = (
      await db.user.create({
        data: { email: 'admin-recon@test.local', passwordHash: 'hash', fullName: 'Admin', role: 'ADMIN' },
      })
    ).id;
    custAId = (
      await db.user.create({
        data: { email: 'custa-recon@test.local', passwordHash: 'hash', fullName: 'Cust A', role: 'CUSTOMER' },
      })
    ).id;
    custBId = (
      await db.user.create({
        data: { email: 'custb-recon@test.local', passwordHash: 'hash', fullName: 'Cust B', role: 'CUSTOMER' },
      })
    ).id;

    await db.storeConfig.upsert({
      where: { id: 'default' },
      create: {
        id: 'default',
        defaultCurrencyCode: 'USD',
        defaultCurrencyExponent: 2,
        flatShippingFeeMinor: 500n,
        codEnabled: true,
        taxRateBps: 0,
      },
      update: {},
    });

    const cat = await db.category.create({
      data: { name: 'ReconCat', slug: `recon-cat-${randomUUID().slice(0, 8)}`, isActive: true },
    });
    const prod = await db.product.create({
      data: { categoryId: cat.id, name: 'ReconProd', slug: `recon-prod-${randomUUID().slice(0, 8)}`, basePriceMinor: 1000n, isActive: true },
    });
    varAId = (
      await db.productVariant.create({
        data: { productId: prod.id, sku: `RECON-A-${randomUUID().slice(0, 6)}`, title: 'A', priceMinor: 1000n, isActive: true },
      })
    ).id;
    varBId = (
      await db.productVariant.create({
        data: { productId: prod.id, sku: `RECON-B-${randomUUID().slice(0, 6)}`, title: 'B', priceMinor: 2000n, isActive: true },
      })
    ).id;
  });

  after(async () => {
    await db?.$disconnect();
    runPsql('postgres', `DROP DATABASE IF EXISTS ${dbConfig.testDbName} WITH (FORCE);`);
  });

  it('reconciles stockQuantity, reservedQuantity, and per-order inventory movements across all lifecycle states', async () => {
    const auditCtx = { actorId: adminId, requestId: `req-${randomUUID()}` };

    await restockVariant({ variantId: varAId, quantity: 30, operationId: `rA-${randomUUID()}`, reason: 'Opening A' }, auditCtx, db);
    await adjustVariantStock({ variantId: varAId, delta: -5, operationId: `adjA-${randomUUID()}`, reason: 'Shrinkage' }, auditCtx, db);
    await restockVariant({ variantId: varBId, quantity: 20, operationId: `rB-${randomUUID()}`, reason: 'Opening B' }, auditCtx, db);

    async function placeOrder(userId: string, qtyA: number, qtyB: number) {
      if (qtyA > 0) await addCustomerCartItem({ userId, variantId: varAId, quantity: qtyA, idempotencyKey: `cA-${randomUUID()}` }, db);
      if (qtyB > 0) await addCustomerCartItem({ userId, variantId: varBId, quantity: qtyB, idempotencyKey: `cB-${randomUUID()}` }, db);
      return (await checkoutCodOrder({ userId, idempotencyKey: `chk-${randomUUID()}`, paymentMethod: 'COD', shippingAddress: defaultAddress }, db)).order;
    }

    // Order 1: DELIVERED (3 A, 2 B)
    const ord1 = await placeOrder(custAId, 3, 2);
    await adminProcessOrder({ orderId: ord1.id, idempotencyKey: `p1-${randomUUID()}`, auditContext: auditCtx }, db);
    await adminShipOrder({ orderId: ord1.id, idempotencyKey: `s1-${randomUUID()}`, auditContext: auditCtx }, db);
    await adminDeliverOrder({ orderId: ord1.id, idempotencyKey: `d1-${randomUUID()}`, auditContext: auditCtx }, db);

    // Order 2: SHIPPED (2 A, 1 B)
    const ord2 = await placeOrder(custBId, 2, 1);
    await adminProcessOrder({ orderId: ord2.id, idempotencyKey: `p2-${randomUUID()}`, auditContext: auditCtx }, db);
    await adminShipOrder({ orderId: ord2.id, idempotencyKey: `s2-${randomUUID()}`, auditContext: auditCtx }, db);

    // Order 3: Customer CANCELLED (4 A, 1 B)
    const ord3 = await placeOrder(custAId, 4, 1);
    await cancelCustomerOrder({ userId: custAId, orderId: ord3.id, idempotencyKey: `cc3-${randomUUID()}` }, db);

    // Order 4: Admin CANCELLED from PROCESSING (2 A, 3 B)
    const ord4 = await placeOrder(custBId, 2, 3);
    await adminProcessOrder({ orderId: ord4.id, idempotencyKey: `p4-${randomUUID()}`, auditContext: auditCtx }, db);
    await adminCancelOrder({ orderId: ord4.id, idempotencyKey: `ac4-${randomUUID()}`, auditContext: auditCtx }, db);

    // Order 5: Active PROCESSING (5 A)
    const ord5 = await placeOrder(custAId, 5, 0);
    await adminProcessOrder({ orderId: ord5.id, idempotencyKey: `p5-${randomUUID()}`, auditContext: auditCtx }, db);

    // Order 6: Active CONFIRMED (1 A, 4 B)
    await placeOrder(custBId, 1, 4);

    // Read-only reconciliation using BigInt arithmetic
    const allOrders = await db.order.findMany({ include: { items: true, inventoryMovements: true } });
    assert.equal(allOrders.length, 6);

    const activeReservedByVariant = new Map<string, bigint>();
    const shippedDeductedByVariant = new Map<string, bigint>();

    for (const order of allOrders) {
      assert.ok(order.items.length > 0, `Order ${order.id} has no items`);
      for (const item of order.items) {
        if (item.variantId === null) {
          assert.fail(`NULL_VARIANT_ID encountered on order ${order.id}, item ${item.id}`);
        }
        const qty = BigInt(item.quantity);
        const variantMoves = order.inventoryMovements.filter((m) => m.variantId === item.variantId);
        const reserves = variantMoves.filter((m) => m.movementType === 'RESERVE');
        const releases = variantMoves.filter((m) => m.movementType === 'RELEASE');
        const deducts = variantMoves.filter((m) => m.movementType === 'DEDUCT');

        if (order.orderStatus === 'CONFIRMED' || order.orderStatus === 'PROCESSING') {
          assert.equal(reserves.length, 1);
          assert.equal(BigInt(reserves[0].quantityDelta), qty);
          assert.equal(releases.length, 0);
          assert.equal(deducts.length, 0);
          activeReservedByVariant.set(item.variantId, (activeReservedByVariant.get(item.variantId) ?? 0n) + qty);
        } else if (order.orderStatus === 'CANCELLED') {
          assert.equal(reserves.length, 1);
          assert.equal(releases.length, 1);
          assert.equal(BigInt(reserves[0].quantityDelta), qty);
          assert.equal(BigInt(releases[0].quantityDelta), -qty);
          assert.equal(deducts.length, 0);
        } else if (order.orderStatus === 'SHIPPED' || order.orderStatus === 'DELIVERED') {
          assert.equal(reserves.length, 1);
          assert.equal(releases.length, 0);
          assert.equal(deducts.length, 1);
          assert.equal(BigInt(reserves[0].quantityDelta), qty);
          assert.equal(BigInt(deducts[0].quantityDelta), -qty);
          shippedDeductedByVariant.set(item.variantId, (shippedDeductedByVariant.get(item.variantId) ?? 0n) + qty);
        }
      }
    }

    for (const [variantId, expectedStock, expectedReserved] of [
      [varAId, 20n, 6n], // 30 - 5 - (3 + 2) = 20; active reserved = 5 + 1 = 6
      [varBId, 17n, 4n], // 20 - (2 + 1) = 17; active reserved = 4
    ] as const) {
      const variant = await db.productVariant.findUniqueOrThrow({ where: { id: variantId } });
      assert.equal(BigInt(variant.stockQuantity), expectedStock);
      assert.equal(BigInt(variant.reservedQuantity), expectedReserved);

      const moves = await db.inventoryMovement.findMany({ where: { variantId } });
      const sumBy = (type: string) =>
        moves
          .filter((m) => m.movementType === type)
          .reduce((acc, m) => acc + BigInt(m.quantityDelta), 0n);

      // Aggregate ledger reconciliation (signed quantityDelta, BigInt)
      assert.equal(sumBy('RESTOCK') + sumBy('ADJUSTMENT') + sumBy('DEDUCT'), BigInt(variant.stockQuantity));
      assert.equal(sumBy('RESERVE') + sumBy('RELEASE') + sumBy('DEDUCT'), BigInt(variant.reservedQuantity));

      // Per-order and aggregate reconciliation must agree
      assert.equal(activeReservedByVariant.get(variantId) ?? 0n, BigInt(variant.reservedQuantity));
      assert.equal(
        sumBy('RESTOCK') + sumBy('ADJUSTMENT') - (shippedDeductedByVariant.get(variantId) ?? 0n),
        BigInt(variant.stockQuantity),
      );
    }
  });
});
