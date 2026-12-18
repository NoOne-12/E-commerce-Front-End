import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { createApp } from '../src/app.js';
import { signAccessToken } from '../src/utils/crypto.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const TEST_DB = 'ecommerce_inventory_4334_http_test';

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

describe('Phase 4.3.3.4 Admin Inventory HTTP Integration (Disposable PostgreSQL)', () => {
  let db: PrismaClient;
  let baseUrl = '';
  let closeServer: () => Promise<void>;
  let adminToken = '';
  let customerToken = '';
  let adminUserId = '';
  let productId = '';

  async function requestJson(
    path: string,
    options: {
      method?: string;
      token?: string;
      body?: unknown;
      headers?: Record<string, string>;
    } = {},
  ) {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.token) {
      headers.Authorization = `Bearer ${options.token}`;
    }
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const res = await fetch(`${baseUrl}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const json = (await res.json()) as Record<string, unknown>;
    return { status: res.status, body: json };
  }

  async function createVariant(options: { stock?: number; reserved?: number } = {}) {
    return db.productVariant.create({
      data: {
        productId,
        sku: `HTTP-SKU-${randomUUID()}`,
        title: 'HTTP Test Variant',
        priceMinor: 2500n,
        stockQuantity: options.stock ?? 0,
        reservedQuantity: options.reserved ?? 0,
      },
    });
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
        email: `inv-http-admin-${randomUUID()}@example.com`,
        passwordHash: 'hash',
        fullName: 'Inventory HTTP Admin',
        role: 'ADMIN',
      },
    });
    adminUserId = admin.id;

    const customer = await db.user.create({
      data: {
        email: `inv-http-cust-${randomUUID()}@example.com`,
        passwordHash: 'hash',
        fullName: 'Inventory HTTP Customer',
        role: 'CUSTOMER',
      },
    });

    adminToken = await signAccessToken({
      userId: admin.id,
      role: 'ADMIN',
      tokenVersion: admin.tokenVersion,
    });
    customerToken = await signAccessToken({
      userId: customer.id,
      role: 'CUSTOMER',
      tokenVersion: customer.tokenVersion,
    });

    const category = await db.category.create({
      data: { name: 'HTTP Inv Cat', slug: `http-inv-cat-${randomUUID()}` },
    });
    const product = await db.product.create({
      data: {
        categoryId: category.id,
        name: 'HTTP Inv Prod',
        slug: `http-inv-prod-${randomUUID()}`,
        basePriceMinor: 2500n,
      },
    });
    productId = product.id;

    const app = createApp({ db, corsOrigins: ['http://localhost:5173'] });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    closeServer = () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
  });

  after(async () => {
    await closeServer();
    await db.$disconnect();
    runPsql('postgres', `DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE);`);
  });

  it('enforces ADMIN authorization (401 unauthenticated, 403 CUSTOMER) across all inventory endpoints', async () => {
    const v = await createVariant();

    for (const reqSpec of [
      { method: 'GET', path: `/api/v1/admin/inventory/variants/${v.id}` },
      {
        method: 'POST',
        path: `/api/v1/admin/inventory/variants/${v.id}/restock`,
        body: { quantity: 5, operationId: 'auth-op-1' },
      },
      {
        method: 'POST',
        path: `/api/v1/admin/inventory/variants/${v.id}/adjust`,
        body: { delta: 5, operationId: 'auth-op-2', reason: 'Count' },
      },
      { method: 'GET', path: `/api/v1/admin/inventory/variants/${v.id}/movements` },
    ]) {
      const unauth = await requestJson(reqSpec.path, {
        method: reqSpec.method,
        body: reqSpec.body,
      });
      assert.equal(unauth.status, 401);
      assert.equal(unauth.body.code, 'UNAUTHORIZED');

      const cust = await requestJson(reqSpec.path, {
        method: reqSpec.method,
        token: customerToken,
        body: reqSpec.body,
      });
      assert.equal(cust.status, 403);
      assert.equal(cust.body.code, 'FORBIDDEN');
    }
  });

  it('enforces strict request validation without numeric coercion', async () => {
    const v = await createVariant();

    const badUuid = await requestJson('/api/v1/admin/inventory/variants/not-a-uuid', {
      token: adminToken,
    });
    assert.equal(badUuid.status, 400);
    assert.equal(badUuid.body.code, 'VALIDATION_ERROR');

    for (const badBody of [
      { quantity: 0, operationId: 'op-1' },
      { quantity: -5, operationId: 'op-1' },
      { quantity: 1.5, operationId: 'op-1' },
      { quantity: '10', operationId: 'op-1' },
      { quantity: 5, operationId: '' },
      { quantity: 5, operationId: 'bad space' },
      { quantity: 5, operationId: 'op-1', actorId: randomUUID() },
    ]) {
      const res = await requestJson(`/api/v1/admin/inventory/variants/${v.id}/restock`, {
        method: 'POST',
        token: adminToken,
        body: badBody,
      });
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'VALIDATION_ERROR');
    }

    for (const badAdj of [
      { delta: 0, operationId: 'adj-1', reason: 'Zero' },
      { delta: '2', operationId: 'adj-1', reason: 'Coercion' },
      { delta: 2, operationId: 'adj-1', reason: '   ' },
      { delta: 2, operationId: 'adj-1' },
    ]) {
      const res = await requestJson(`/api/v1/admin/inventory/variants/${v.id}/adjust`, {
        method: 'POST',
        token: adminToken,
        body: badAdj,
      });
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'VALIDATION_ERROR');
    }

    for (const badQuery of ['?page=0', '?limit=101', '?page=abc']) {
      const res = await requestJson(
        `/api/v1/admin/inventory/variants/${v.id}/movements${badQuery}`,
        { token: adminToken },
      );
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'VALIDATION_ERROR');
    }
  });

  it('supports restock, adjust, idempotent retry, 409 conflict, 409 insufficient stock, and authenticated audit actor', async () => {
    const v = await createVariant();

    // 1. Restock +10
    const r1 = await requestJson(`/api/v1/admin/inventory/variants/${v.id}/restock`, {
      method: 'POST',
      token: adminToken,
      body: { quantity: 10, operationId: 'http-restock-1', reason: 'Supplier A' },
    });
    assert.equal(r1.status, 200);
    const r1Data = r1.body.data as {
      idempotentReplay: boolean;
      variant: Record<string, unknown>;
      movement: Record<string, unknown>;
    };
    assert.equal(r1Data.idempotentReplay, false);
    assert.equal(r1Data.variant.stockQuantity, 10);
    assert.equal(r1Data.variant.availableQuantity, 10);
    assert.equal(r1Data.movement.balanceAfter, 10);
    assert.equal(r1Data.movement.performedById, adminUserId);

    // 2. Adjust +5
    const a1 = await requestJson(`/api/v1/admin/inventory/variants/${v.id}/adjust`, {
      method: 'POST',
      token: adminToken,
      body: { delta: 5, operationId: 'http-adj-1', reason: 'Audit gain' },
    });
    assert.equal(a1.status, 200);
    const a1Data = a1.body.data as {
      variant: { stockQuantity: number };
      movement: { balanceAfter: number };
    };
    assert.equal(a1Data.variant.stockQuantity, 15);
    assert.equal(a1Data.movement.balanceAfter, 15);

    // 3. Idempotent retry of first restock returns historical balanceAfter (10) + current stockQuantity (15)
    const replay = await requestJson(`/api/v1/admin/inventory/variants/${v.id}/restock`, {
      method: 'POST',
      token: adminToken,
      body: { quantity: 10, operationId: 'http-restock-1', reason: 'Supplier A' },
    });
    assert.equal(replay.status, 200);
    const replayData = replay.body.data as {
      idempotentReplay: boolean;
      variant: { stockQuantity: number };
      movement: { id: string; balanceAfter: number };
    };
    assert.equal(replayData.idempotentReplay, true);
    assert.equal(replayData.movement.id, r1Data.movement.id);
    assert.equal(replayData.movement.balanceAfter, 10);
    assert.equal(replayData.variant.stockQuantity, 15);

    // 4. Conflicting retry returns 409 IDEMPOTENCY_CONFLICT
    const conflict = await requestJson(`/api/v1/admin/inventory/variants/${v.id}/restock`, {
      method: 'POST',
      token: adminToken,
      body: { quantity: 99, operationId: 'http-restock-1', reason: 'Supplier A' },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'IDEMPOTENCY_CONFLICT');

    // 5. Adjustment below 0 returns 409 INSUFFICIENT_AVAILABLE_STOCK
    const underflow = await requestJson(`/api/v1/admin/inventory/variants/${v.id}/adjust`, {
      method: 'POST',
      token: adminToken,
      body: { delta: -20, operationId: 'http-adj-under', reason: 'Too low' },
    });
    assert.equal(underflow.status, 409);
    assert.equal(underflow.body.code, 'INSUFFICIENT_AVAILABLE_STOCK');

    // 6. Unknown variant returns 404 VARIANT_NOT_FOUND
    const missing = await requestJson(`/api/v1/admin/inventory/variants/${randomUUID()}`, {
      token: adminToken,
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 'VARIANT_NOT_FOUND');

    // 7. Verify AdminAuditLog actorId came from authenticated ADMIN user
    const audits = await db.adminAuditLog.findMany({
      where: { entityId: v.id },
      orderBy: { createdAt: 'asc' },
    });
    assert.equal(audits.length, 2);
    assert.equal(audits[0].actorId, adminUserId);
    assert.equal(audits[1].actorId, adminUserId);
  });

  it('returns snapshot DTO without internal fields and paginated deterministic movement history excluding RETURN', async () => {
    const v = await createVariant();

    await requestJson(`/api/v1/admin/inventory/variants/${v.id}/restock`, {
      method: 'POST',
      token: adminToken,
      body: { quantity: 10, operationId: 'hist-1', reason: 'First' },
    });
    await requestJson(`/api/v1/admin/inventory/variants/${v.id}/adjust`, {
      method: 'POST',
      token: adminToken,
      body: { delta: 5, operationId: 'hist-2', reason: 'Second' },
    });
    await requestJson(`/api/v1/admin/inventory/variants/${v.id}/adjust`, {
      method: 'POST',
      token: adminToken,
      body: { delta: -2, operationId: 'hist-3', reason: 'Third' },
    });

    // Seed an unsupported RETURN movement directly in DB to verify read exclusion
    await db.inventoryMovement.create({
      data: {
        variantId: v.id,
        movementType: 'RETURN',
        quantityDelta: 1,
        balanceAfter: 13,
        referenceKey: `RETURN:TEST:${v.id}:excluded`,
      },
    });

    const snapRes = await requestJson(`/api/v1/admin/inventory/variants/${v.id}`, {
      token: adminToken,
    });
    assert.equal(snapRes.status, 200);
    const snap = snapRes.body.data as Record<string, unknown>;
    assert.equal(snap.stockQuantity, 13);
    assert.equal(snap.reservedQuantity, 0);
    assert.equal(snap.availableQuantity, 13);
    assert.equal('priceMinor' in snap, false);
    assert.equal('productId' in snap, false);

    // Page 1 (limit=2) should return hist-3 then hist-2
    const page1 = await requestJson(
      `/api/v1/admin/inventory/variants/${v.id}/movements?page=1&limit=2`,
      { token: adminToken },
    );
    assert.equal(page1.status, 200);
    const p1Data = page1.body.data as {
      variant: { stockQuantity: number };
      movements: Array<{ referenceKey: string; balanceAfter: number; movementType: string }>;
    };
    const p1Meta = page1.body.meta as {
      pagination: { page: number; limit: number; total: number; totalPages: number };
    };
    assert.equal(p1Data.variant.stockQuantity, 13);
    assert.equal(p1Data.movements.length, 2);
    assert.equal(p1Data.movements[0].referenceKey, `ADJUSTMENT:VARIANT:${v.id}:hist-3`);
    assert.equal(p1Data.movements[0].balanceAfter, 13);
    assert.equal(p1Data.movements[1].referenceKey, `ADJUSTMENT:VARIANT:${v.id}:hist-2`);
    assert.equal(p1Data.movements[1].balanceAfter, 15);
    assert.deepEqual(p1Meta.pagination, { page: 1, limit: 2, total: 3, totalPages: 2 });

    // Page 2 (limit=2) should return hist-1 and never RETURN
    const page2 = await requestJson(
      `/api/v1/admin/inventory/variants/${v.id}/movements?page=2&limit=2`,
      { token: adminToken },
    );
    assert.equal(page2.status, 200);
    const p2Data = page2.body.data as {
      movements: Array<{ referenceKey: string; balanceAfter: number; movementType: string }>;
    };
    assert.equal(p2Data.movements.length, 1);
    assert.equal(p2Data.movements[0].referenceKey, `RESTOCK:VARIANT:${v.id}:hist-1`);
    assert.equal(p2Data.movements[0].balanceAfter, 10);
    assert.notEqual(p2Data.movements[0].movementType, 'RETURN');
  });

  it('enforces CORS origin policy on admin inventory mutations', async () => {
    const v = await createVariant();
    const denied = await requestJson(`/api/v1/admin/inventory/variants/${v.id}/restock`, {
      method: 'POST',
      token: adminToken,
      headers: { Origin: 'https://evil.example.com' },
      body: { quantity: 5, operationId: 'cors-op' },
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, 'CORS_ORIGIN_DENIED');
  });
});
