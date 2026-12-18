import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { Prisma, PrismaClient } from '@prisma/client';
import { ZodError } from 'zod';
import { AppError } from '../src/middleware/errorHandler.js';
import {
  adjustVariantStock,
  deductInventoryForOrder,
  releaseInventoryForOrder,
  reserveInventoryForOrder,
  restockVariant,
} from '../src/services/inventory.service.js';
import { PG_INT32_MAX, inventoryMovementTypeSchema } from '../src/utils/inventoryValidation.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const TEST_DB = 'ecommerce_inventory_4333_service_test';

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

async function settleAppError<T>(
  promise: Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; code: string; statusCode?: number }> {
  try {
    const value = await promise;
    return { ok: true, value };
  } catch (err) {
    if (err instanceof AppError) {
      return { ok: false, code: err.code, statusCode: err.statusCode };
    }
    throw err;
  }
}

describe('Phase 4.3.3.3 Core Transactional Inventory Service (Disposable PostgreSQL)', () => {
  let db: PrismaClient;
  let adminId = '';
  let customerId = '';
  let categoryId = '';
  let productId = '';

  async function createVariant(options: { isActive?: boolean; stock?: number } = {}) {
    const variant = await db.productVariant.create({
      data: {
        productId,
        sku: `SKU-${randomUUID()}`,
        title: 'Test Variant',
        priceMinor: 1500n,
        isActive: options.isActive ?? true,
      },
    });
    if (options.stock && options.stock > 0) {
      await restockVariant(
        {
          variantId: variant.id,
          quantity: options.stock,
          operationId: `init-${randomUUID()}`,
          reason: 'Opening stock',
        },
        { actorId: adminId, requestId: `init-${randomUUID()}` },
        db,
      );
    }
    return db.productVariant.findUniqueOrThrow({ where: { id: variant.id } });
  }

  async function createOrderWithItems(
    items: Array<{ variantId: string | null; productId?: string; quantity: number }>,
  ) {
    const order = await db.order.create({
      data: {
        orderNumber: `ORD-${randomUUID().slice(0, 8)}`,
        userId: customerId,
        idempotencyKey: `idem-${randomUUID()}`,
        paymentMethod: 'COD',
        subtotalMinor: 1500n,
        totalMinor: 1500n,
        shippingRecipientName: 'Test Buyer',
        shippingPhone: '0911000000',
        shippingCountry: 'ET',
        shippingCity: 'Addis Ababa',
        shippingAddressLine1: '123 Main St',
        items: {
          create: items.map((item) => ({
            productId: item.productId ?? productId,
            variantId: item.variantId,
            productNameSnapshot: 'Test Product',
            quantity: item.quantity,
            unitPriceMinor: 1500n,
            lineTotalMinor: BigInt(item.quantity) * 1500n,
          })),
        },
      },
      include: { items: true },
    });
    return order;
  }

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

    const admin = await db.user.create({
      data: {
        email: `inv-admin-${randomUUID()}@example.com`,
        passwordHash: 'hash',
        fullName: 'Inventory Admin',
        role: 'ADMIN',
      },
    });
    adminId = admin.id;

    const customer = await db.user.create({
      data: {
        email: `inv-cust-${randomUUID()}@example.com`,
        passwordHash: 'hash',
        fullName: 'Inventory Customer',
        role: 'CUSTOMER',
      },
    });
    customerId = customer.id;

    const category = await db.category.create({
      data: { name: 'Inv Cat', slug: `inv-cat-${randomUUID()}` },
    });
    categoryId = category.id;

    const product = await db.product.create({
      data: {
        categoryId,
        name: 'Inv Product',
        slug: `inv-prod-${randomUUID()}`,
        basePriceMinor: 1500n,
      },
    });
    productId = product.id;
  });

  after(async () => {
    await db.$disconnect();
    runPsql('postgres', `DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE);`);
  });

  it('supports full accounting lifecycle (RESTOCK, ADJUSTMENT, RESERVE, RELEASE, DEDUCT) with exact two-bucket reconciliation', async () => {
    const v = await createVariant();
    assert.equal(v.stockQuantity, 0);
    assert.equal(v.reservedQuantity, 0);

    // 1. RESTOCK (+20 -> stock 20, reserved 0, balanceAfter 20)
    const r1 = await restockVariant(
      { variantId: v.id, quantity: 20, operationId: 'op-1', reason: 'Initial delivery' },
      { actorId: adminId, requestId: 'req-1' },
      db,
    );
    assert.equal(r1.idempotentReplay, false);
    assert.equal(r1.variant.stockQuantity, 20);
    assert.equal(r1.variant.reservedQuantity, 0);
    assert.equal(r1.variant.availableQuantity, 20);
    assert.equal(r1.movement.quantityDelta, 20);
    assert.equal(r1.movement.balanceAfter, 20);

    // 2. ADJUSTMENT (+5 and -3 -> stock 22, reserved 0)
    const a1 = await adjustVariantStock(
      { variantId: v.id, delta: 5, operationId: 'adj-1', reason: 'Found extra box' },
      { actorId: adminId, requestId: 'req-2' },
      db,
    );
    assert.equal(a1.variant.stockQuantity, 25);
    assert.equal(a1.movement.balanceAfter, 25);

    const a2 = await adjustVariantStock(
      { variantId: v.id, delta: -3, operationId: 'adj-2', reason: 'Damaged units' },
      { actorId: adminId, requestId: 'req-3' },
      db,
    );
    assert.equal(a2.variant.stockQuantity, 22);
    assert.equal(a2.movement.quantityDelta, -3);
    assert.equal(a2.movement.balanceAfter, 22);

    // 3. RESERVE (order 1 reserves 8 -> stock 22, reserved 8, balanceAfter 22)
    const order1 = await createOrderWithItems([{ variantId: v.id, quantity: 8 }]);
    const res1 = await db.$transaction((tx) =>
      reserveInventoryForOrder(tx, {
        orderId: order1.id,
        items: [{ variantId: v.id, quantity: 8 }],
      }),
    );
    assert.equal(res1.movements[0].quantityDelta, 8);
    assert.equal(res1.movements[0].balanceAfter, 22);

    // 4. RELEASE (order 1 cancelled -> stock 22, reserved 0, balanceAfter 22)
    const rel1 = await db.$transaction((tx) =>
      releaseInventoryForOrder(tx, {
        orderId: order1.id,
        items: [{ variantId: v.id, quantity: 8 }],
      }),
    );
    assert.equal(rel1.movements[0].quantityDelta, -8);
    assert.equal(rel1.movements[0].balanceAfter, 22);

    // 5. RESERVE + DEDUCT (order 2 reserves 6 then ships -> stock 16, reserved 0, balanceAfter 16)
    const order2 = await createOrderWithItems([{ variantId: v.id, quantity: 6 }]);
    await db.$transaction((tx) =>
      reserveInventoryForOrder(tx, {
        orderId: order2.id,
        items: [{ variantId: v.id, quantity: 6 }],
      }),
    );
    const ded2 = await db.$transaction((tx) =>
      deductInventoryForOrder(tx, {
        orderId: order2.id,
        items: [{ variantId: v.id, quantity: 6 }],
      }),
    );
    assert.equal(ded2.movements[0].quantityDelta, -6);
    assert.equal(ded2.movements[0].balanceAfter, 16);

    const finalVariant = await db.productVariant.findUniqueOrThrow({ where: { id: v.id } });
    assert.equal(finalVariant.stockQuantity, 16);
    assert.equal(finalVariant.reservedQuantity, 0);

    // Two-bucket reconciliation query for this variant
    const recon = await db.$queryRaw<
      Array<{ ledger_stock: number; ledger_reserved: number }>
    >`
      SELECT
        COALESCE(SUM(quantity_delta) FILTER (WHERE movement_type IN ('RESTOCK','ADJUSTMENT','DEDUCT')), 0)::int AS ledger_stock,
        COALESCE(SUM(quantity_delta) FILTER (WHERE movement_type IN ('RESERVE','RELEASE','DEDUCT')), 0)::int AS ledger_reserved
      FROM inventory_movements
      WHERE variant_id = ${v.id}::uuid
    `;
    assert.equal(recon[0].ledger_stock, 16);
    assert.equal(recon[0].ledger_reserved, 0);
  });

  it('enforces validation boundaries, overflow/underflow, and inactive-variant rules', async () => {
    const active = await createVariant({ stock: 10 });
    const order = await createOrderWithItems([{ variantId: active.id, quantity: 4 }]);
    await db.$transaction((tx) =>
      reserveInventoryForOrder(tx, {
        orderId: order.id,
        items: [{ variantId: active.id, quantity: 4 }],
      }),
    );

    // Zero, negative, fractional, oversized
    for (const badQty of [0, -1, 1.5, PG_INT32_MAX + 1]) {
      await assert.rejects(
        () =>
          restockVariant(
            { variantId: active.id, quantity: badQty, operationId: 'bad' },
            { actorId: adminId },
            db,
          ),
        ZodError,
      );
    }

    // Unsupported RETURN
    assert.throws(() => inventoryMovementTypeSchema.parse('RETURN'), ZodError);

    // Int32 overflow on restock
    await assert.rejects(
      () =>
        restockVariant(
          { variantId: active.id, quantity: PG_INT32_MAX, operationId: 'overflow' },
          { actorId: adminId },
          db,
        ),
      (err: unknown) => err instanceof AppError && err.code === 'INVENTORY_LIMIT_EXCEEDED',
    );

    // Adjustment below reserved (stock=10, reserved=4, delta=-7 -> newStock=3 < 4)
    await assert.rejects(
      () =>
        adjustVariantStock(
          { variantId: active.id, delta: -7, operationId: 'below-res', reason: 'Bad count' },
          { actorId: adminId },
          db,
        ),
      (err: unknown) => err instanceof AppError && err.code === 'INSUFFICIENT_AVAILABLE_STOCK',
    );

    // Adjustment below 0
    await assert.rejects(
      () =>
        adjustVariantStock(
          { variantId: active.id, delta: -11, operationId: 'below-zero', reason: 'Bad count' },
          { actorId: adminId },
          db,
        ),
      (err: unknown) => err instanceof AppError && err.code === 'INSUFFICIENT_AVAILABLE_STOCK',
    );

    // Inactive variant policy: RESTOCK, ADJUSTMENT, RELEASE, DEDUCT allowed; RESERVE rejected
    await db.productVariant.update({ where: { id: active.id }, data: { isActive: false } });

    const rInactive = await restockVariant(
      { variantId: active.id, quantity: 2, operationId: 'inact-res' },
      { actorId: adminId },
      db,
    );
    assert.equal(rInactive.variant.stockQuantity, 12);

    const aInactive = await adjustVariantStock(
      { variantId: active.id, delta: -1, operationId: 'inact-adj', reason: 'Count' },
      { actorId: adminId },
      db,
    );
    assert.equal(aInactive.variant.stockQuantity, 11);

    const newOrder = await createOrderWithItems([{ variantId: active.id, quantity: 2 }]);
    await assert.rejects(
      () =>
        db.$transaction((tx) =>
          reserveInventoryForOrder(tx, {
            orderId: newOrder.id,
            items: [{ variantId: active.id, quantity: 2 }],
          }),
        ),
      (err: unknown) => err instanceof AppError && err.code === 'VARIANT_INACTIVE',
    );

    // DEDUCT on inactive variant succeeds for existing reservation
    const dedInactive = await db.$transaction((tx) =>
      deductInventoryForOrder(tx, {
        orderId: order.id,
        items: [{ variantId: active.id, quantity: 4 }],
      }),
    );
    assert.equal(dedInactive.movements[0].balanceAfter, 7);

    // RELEASE on inactive variant succeeds for existing reservation
    await db.productVariant.update({ where: { id: active.id }, data: { isActive: true } });
    const relOrder = await createOrderWithItems([{ variantId: active.id, quantity: 2 }]);
    await db.$transaction((tx) =>
      reserveInventoryForOrder(tx, {
        orderId: relOrder.id,
        items: [{ variantId: active.id, quantity: 2 }],
      }),
    );
    await db.productVariant.update({ where: { id: active.id }, data: { isActive: false } });
    const relInactive = await db.$transaction((tx) =>
      releaseInventoryForOrder(tx, {
        orderId: relOrder.id,
        items: [{ variantId: active.id, quantity: 2 }],
      }),
    );
    assert.equal(relInactive.movements[0].balanceAfter, 7);
  });

  it('enforces reference-key idempotency, separates historical balanceAfter from current snapshot, and handles concurrent duplicates', async () => {
    const v = await createVariant({ stock: 10 });
    const opId = `idem-${randomUUID()}`;

    const first = await restockVariant(
      { variantId: v.id, quantity: 5, operationId: opId, reason: 'Batch A' },
      { actorId: adminId, requestId: 'req-first' },
      db,
    );
    assert.equal(first.movement.balanceAfter, 15);
    assert.equal(first.variant.stockQuantity, 15);

    // Subsequent restock changes current stock to 25
    await restockVariant(
      { variantId: v.id, quantity: 10, operationId: `op2-${randomUUID()}` },
      { actorId: adminId, requestId: 'req-second' },
      db,
    );

    // Replay of first operation returns historical balanceAfter (15) + current stockQuantity (25)
    const replay = await restockVariant(
      { variantId: v.id, quantity: 5, operationId: opId, reason: 'Batch A' },
      { actorId: adminId, requestId: 'req-replay' },
      db,
    );
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.movement.id, first.movement.id);
    assert.equal(replay.movement.balanceAfter, 15);
    assert.equal(replay.variant.stockQuantity, 25);

    // Conflicting payload with same operationId -> 409 IDEMPOTENCY_CONFLICT
    await assert.rejects(
      () =>
        restockVariant(
          { variantId: v.id, quantity: 6, operationId: opId, reason: 'Batch A' },
          { actorId: adminId, requestId: 'req-conflict' },
          db,
        ),
      (err: unknown) => err instanceof AppError && err.code === 'IDEMPOTENCY_CONFLICT',
    );

    // Concurrent identical requests -> only 1 movement, 1 audit log, stock incremented once
    const concOpId = `conc-same-${randomUUID()}`;
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        restockVariant(
          { variantId: v.id, quantity: 4, operationId: concOpId, reason: 'Concurrent' },
          { actorId: adminId, requestId: `req-conc-${idx}` },
          db,
        ),
      ),
    );
    const nonReplays = results.filter((r) => !r.idempotentReplay);
    assert.equal(nonReplays.length, 1);

    const afterConc = await db.productVariant.findUniqueOrThrow({ where: { id: v.id } });
    assert.equal(afterConc.stockQuantity, 29);

    const auditCount = await db.adminAuditLog.count({
      where: {
        entityId: v.id,
        afterState: { path: ['referenceKey'], equals: `RESTOCK:VARIANT:${v.id}:${concOpId}` },
      },
    });
    assert.equal(auditCount, 1);

    // Concurrent conflicting requests with same operationId -> 1 succeeds, others 409 IDEMPOTENCY_CONFLICT
    const mixOpId = `conc-mix-${randomUUID()}`;
    const mixResults = await Promise.all([
      settleAppError(
        restockVariant(
          { variantId: v.id, quantity: 2, operationId: mixOpId },
          { actorId: adminId },
          db,
        ),
      ),
      settleAppError(
        restockVariant(
          { variantId: v.id, quantity: 3, operationId: mixOpId },
          { actorId: adminId },
          db,
        ),
      ),
    ]);
    const okCount = mixResults.filter((r) => r.ok).length;
    const conflictCount = mixResults.filter((r) => !r.ok && r.code === 'IDEMPOTENCY_CONFLICT').length;
    assert.equal(okCount, 1);
    assert.equal(conflictCount, 1);
  });

  it('prevents overselling under concurrent reservations and avoids deadlocks on opposite multi-variant orders', async () => {
    // 1. Concurrent reservations competing for limited stock (stock=5, 10 requests of qty=1)
    const limited = await createVariant({ stock: 5 });
    const orders = await Promise.all(
      Array.from({ length: 10 }, () => createOrderWithItems([{ variantId: limited.id, quantity: 1 }])),
    );

    const reserveResults = await Promise.all(
      orders.map((o) =>
        settleAppError(
          db.$transaction((tx) =>
            reserveInventoryForOrder(tx, {
              orderId: o.id,
              items: [{ variantId: limited.id, quantity: 1 }],
            }),
          ),
        ),
      ),
    );
    assert.equal(reserveResults.filter((r) => r.ok).length, 5);
    assert.equal(
      reserveResults.filter((r) => !r.ok && r.code === 'INSUFFICIENT_STOCK').length,
      5,
    );

    const limitedAfter = await db.productVariant.findUniqueOrThrow({ where: { id: limited.id } });
    assert.equal(limitedAfter.stockQuantity, 5);
    assert.equal(limitedAfter.reservedQuantity, 5);

    // 2. Multi-variant opposite input ordering ([vA, vB] vs [vB, vA]) without deadlocks + atomic rollback
    const vA = await createVariant({ stock: 10 });
    const vB = await createVariant({ stock: 2 });

    const o1 = await createOrderWithItems([
      { variantId: vA.id, quantity: 3 },
      { variantId: vB.id, quantity: 2 },
    ]);
    const o2 = await createOrderWithItems([
      { variantId: vB.id, quantity: 2 },
      { variantId: vA.id, quantity: 3 },
    ]);

    const [rA, rB] = await Promise.all([
      settleAppError(
        db.$transaction((tx) =>
          reserveInventoryForOrder(tx, {
            orderId: o1.id,
            items: [
              { variantId: vA.id, quantity: 3 },
              { variantId: vB.id, quantity: 2 },
            ],
          }),
        ),
      ),
      settleAppError(
        db.$transaction((tx) =>
          reserveInventoryForOrder(tx, {
            orderId: o2.id,
            items: [
              { variantId: vB.id, quantity: 2 },
              { variantId: vA.id, quantity: 3 },
            ],
          }),
        ),
      ),
    ]);

    // Exactly one succeeds and the other rolls back completely (including vA)
    assert.equal([rA, rB].filter((r) => r.ok).length, 1);
    assert.equal([rA, rB].filter((r) => !r.ok && r.code === 'INSUFFICIENT_STOCK').length, 1);

    const [dbA, dbB] = await Promise.all([
      db.productVariant.findUniqueOrThrow({ where: { id: vA.id } }),
      db.productVariant.findUniqueOrThrow({ where: { id: vB.id } }),
    ]);
    assert.equal(dbA.reservedQuantity, 3);
    assert.equal(dbB.reservedQuantity, 2);
  });

  it('rejects unknown orders, mismatched variants/quantities, duplicate inputs, and rolls back audit logs on failure', async () => {
    const v1 = await createVariant({ stock: 10 });
    const v2 = await createVariant({ stock: 10 });
    const order = await createOrderWithItems([{ variantId: v1.id, quantity: 2 }]);

    // Unknown order
    await assert.rejects(
      () =>
        db.$transaction((tx) =>
          reserveInventoryForOrder(tx, {
            orderId: randomUUID(),
            items: [{ variantId: v1.id, quantity: 2 }],
          }),
        ),
      (err: unknown) => err instanceof AppError && err.code === 'ORDER_NOT_FOUND',
    );

    // Wrong variant for order
    await assert.rejects(
      () =>
        db.$transaction((tx) =>
          reserveInventoryForOrder(tx, {
            orderId: order.id,
            items: [{ variantId: v2.id, quantity: 2 }],
          }),
        ),
      (err: unknown) => err instanceof AppError && err.code === 'ORDER_VARIANT_MISMATCH',
    );

    // Wrong quantity for order item
    await assert.rejects(
      () =>
        db.$transaction((tx) =>
          reserveInventoryForOrder(tx, {
            orderId: order.id,
            items: [{ variantId: v1.id, quantity: 1 }],
          }),
        ),
      (err: unknown) => err instanceof AppError && err.code === 'ORDER_ITEM_QUANTITY_MISMATCH',
    );

    // Duplicate variantId input
    await assert.rejects(
      () =>
        db.$transaction((tx) =>
          reserveInventoryForOrder(tx, {
            orderId: order.id,
            items: [
              { variantId: v1.id, quantity: 1 },
              { variantId: v1.id, quantity: 1 },
            ],
          }),
        ),
      ZodError,
    );

    // Composable function rejects top-level PrismaClient
    await assert.rejects(
      () =>
        reserveInventoryForOrder(db as unknown as Prisma.TransactionClient, {
          orderId: order.id,
          items: [{ variantId: v1.id, quantity: 2 }],
        }),
      /Prisma\.TransactionClient/,
    );

    // Audit failure rolls back stock and movement (invalid actorId FK on AdminAuditLog)
    const badActorId = randomUUID();
    const failOpId = `audit-fail-${randomUUID()}`;
    await assert.rejects(() =>
      restockVariant(
        { variantId: v1.id, quantity: 99, operationId: failOpId },
        { actorId: badActorId, requestId: 'req-audit-fail' },
        db,
      ),
    );
    const v1AfterFail = await db.productVariant.findUniqueOrThrow({ where: { id: v1.id } });
    assert.equal(v1AfterFail.stockQuantity, 10);
    const movAfterFail = await db.inventoryMovement.findUnique({
      where: { referenceKey: `RESTOCK:VARIANT:${v1.id}:${failOpId}` },
    });
    assert.equal(movAfterFail, null);
  });
});
