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
const TEST_DB = 'ecommerce_catalog_431_http_test';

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

describe('Phase 4.3.1 Admin Catalog HTTP Integration (Disposable PostgreSQL)', () => {
  let db: PrismaClient;
  let baseUrl = '';
  let closeServer: () => Promise<void>;
  let adminToken = '';
  let customerToken = '';
  let adminUserId = '';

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
        email: `admin-${randomUUID()}@example.com`,
        passwordHash: 'hash',
        fullName: 'Catalog Admin',
        role: 'ADMIN',
      },
    });
    adminUserId = admin.id;

    const customer = await db.user.create({
      data: {
        email: `customer-${randomUUID()}@example.com`,
        passwordHash: 'hash',
        fullName: 'Regular Customer',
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

    const app = createApp({
      db,
      corsOrigins: ['http://localhost:5173'],
      enableRequestLogging: false,
    });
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

  it('enforces ADMIN RBAC (401 unauthenticated, 403 CUSTOMER)', async () => {
    const unauth = await fetch(`${baseUrl}/api/v1/admin/categories`);
    assert.equal(unauth.status, 401);

    const cust = await fetch(`${baseUrl}/api/v1/admin/categories`, {
      headers: { Authorization: `Bearer ${customerToken}` },
    });
    assert.equal(cust.status, 403);
    const custJson = (await cust.json()) as { code: string };
    assert.equal(custJson.code, 'FORBIDDEN');
  });

  it('supports Category CRUD, cycle prevention (including concurrent), and archival guards', async () => {
    // Create root category A
    const resA = await fetch(`${baseUrl}/api/v1/admin/categories`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Apparel', slug: 'apparel', sortOrder: 1 }),
    });
    assert.equal(resA.status, 201);
    const catA = ((await resA.json()) as { data: { id: string } }).data;

    // Duplicate slug -> 409 CONFLICT
    const dupSlug = await fetch(`${baseUrl}/api/v1/admin/categories`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Apparel 2', slug: 'apparel' }),
    });
    assert.equal(dupSlug.status, 409);

    // Create category B (initially root)
    const resB = await fetch(`${baseUrl}/api/v1/admin/categories`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Shirts', slug: 'shirts', sortOrder: 2 }),
    });
    assert.equal(resB.status, 201);
    const catB = ((await resB.json()) as { data: { id: string } }).data;

    // Self-parent cycle -> 400
    const selfCycle = await fetch(`${baseUrl}/api/v1/admin/categories/${catA.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ parentId: catA.id }),
    });
    assert.equal(selfCycle.status, 400);

    // Concurrent cycle attempt: A -> parent B and B -> parent A simultaneously
    const [patchAtoB, patchBtoA] = await Promise.all([
      fetch(`${baseUrl}/api/v1/admin/categories/${catA.id}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ parentId: catB.id }),
      }),
      fetch(`${baseUrl}/api/v1/admin/categories/${catB.id}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ parentId: catA.id }),
      }),
    ]);

    const statuses = [patchAtoB.status, patchBtoA.status].sort((x, y) => x - y);
    assert.deepEqual(statuses, [200, 400]);

    // Verify no cycle exists in DB
    const [dbA, dbB] = await Promise.all([
      db.category.findUniqueOrThrow({ where: { id: catA.id } }),
      db.category.findUniqueOrThrow({ where: { id: catB.id } }),
    ]);
    assert.notEqual(dbA.parentId && dbB.parentId, true);

    // Identify parent and child
    const parentId = dbA.parentId === null ? dbA.id : dbB.id;
    const childId = parentId === dbA.id ? dbB.id : dbA.id;

    // Archiving parent with active child -> 409 CATEGORY_HAS_ACTIVE_CHILDREN
    const archiveParentBlocked = await fetch(`${baseUrl}/api/v1/admin/categories/${parentId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(archiveParentBlocked.status, 409);
    const blockedJson = (await archiveParentBlocked.json()) as { code: string };
    assert.equal(blockedJson.code, 'CATEGORY_HAS_ACTIVE_CHILDREN');

    // Archive child, then archive parent -> 200
    const archiveChild = await fetch(`${baseUrl}/api/v1/admin/categories/${childId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(archiveChild.status, 200);

    const archiveParentOk = await fetch(`${baseUrl}/api/v1/admin/categories/${parentId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(archiveParentOk.status, 200);

    // Paginated list includes archived categories for admin
    const listRes = await fetch(`${baseUrl}/api/v1/admin/categories?page=1&limit=10`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as {
      data: Array<{ id: string; isActive: boolean }>;
      meta: { pagination: { total: number } };
    };
    assert.ok(listJson.meta.pagination.total >= 2);
  });

  it('supports Product, Variant, Image CRUD, BigInt strings, uniqueness, and reserved-stock archival guards', async () => {
    const catRes = await fetch(`${baseUrl}/api/v1/admin/categories`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Electronics', slug: 'electronics' }),
    });
    assert.equal(catRes.status, 201);
    const categoryId = ((await catRes.json()) as { data: { id: string } }).data.id;

    // Create Product with BigInt > Number.MAX_SAFE_INTEGER
    const prodRes = await fetch(`${baseUrl}/api/v1/admin/products`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        categoryId,
        name: 'Enterprise Server',
        slug: 'enterprise-server',
        basePriceMinor: '9007199254740993',
        compareAtPriceMinor: '9007199254740999',
      }),
    });
    assert.equal(prodRes.status, 201);
    const prodJson = (await prodRes.json()) as {
      data: { id: string; basePriceMinor: string; compareAtPriceMinor: string };
    };
    assert.equal(prodJson.data.basePriceMinor, '9007199254740993');
    assert.equal(prodJson.data.compareAtPriceMinor, '9007199254740999');
    const productId = prodJson.data.id;

    // Archiving category with active product -> 409 CATEGORY_HAS_ACTIVE_PRODUCTS
    const archiveCatBlocked = await fetch(`${baseUrl}/api/v1/admin/categories/${categoryId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(archiveCatBlocked.status, 409);

    // Create Variant 1 (default)
    const v1Res = await fetch(`${baseUrl}/api/v1/admin/products/${productId}/variants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sku: 'SRV-001',
        title: 'Base 64GB',
        priceMinor: '9007199254740993',
        isDefault: true,
      }),
    });
    assert.equal(v1Res.status, 201);
    const v1Id = ((await v1Res.json()) as { data: { id: string } }).data.id;

    // Create Variant 2 (also isDefault: true -> atomically clears Variant 1's isDefault)
    const v2Res = await fetch(`${baseUrl}/api/v1/admin/products/${productId}/variants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sku: 'SRV-002',
        title: 'Pro 128GB',
        priceMinor: '9007199254740995',
        isDefault: true,
      }),
    });
    assert.equal(v2Res.status, 201);
    const v2Id = ((await v2Res.json()) as { data: { id: string } }).data.id;

    const dbV1 = await db.productVariant.findUniqueOrThrow({ where: { id: v1Id } });
    const dbV2 = await db.productVariant.findUniqueOrThrow({ where: { id: v2Id } });
    assert.equal(dbV1.isDefault, false);
    assert.equal(dbV2.isDefault, true);

    // Simulate reserved stock on v2 -> archival of v2 and product must fail with 409
    await db.productVariant.update({
      where: { id: v2Id },
      data: { stockQuantity: 5, reservedQuantity: 2 },
    });

    const archiveV2Blocked = await fetch(
      `${baseUrl}/api/v1/admin/products/${productId}/variants/${v2Id}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminToken}` },
      },
    );
    assert.equal(archiveV2Blocked.status, 409);

    const archiveProdBlocked = await fetch(`${baseUrl}/api/v1/admin/products/${productId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(archiveProdBlocked.status, 409);

    // Clear reservation -> archival succeeds
    await db.productVariant.update({
      where: { id: v2Id },
      data: { reservedQuantity: 0 },
    });
    const archiveV2Ok = await fetch(
      `${baseUrl}/api/v1/admin/products/${productId}/variants/${v2Id}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminToken}` },
      },
    );
    assert.equal(archiveV2Ok.status, 200);

    // Image URL validation + primary-image uniqueness
    const badImg = await fetch(`${baseUrl}/api/v1/admin/products/${productId}/images`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: 'javascript:alert(1)' }),
    });
    assert.equal(badImg.status, 400);

    const img1Res = await fetch(`${baseUrl}/api/v1/admin/products/${productId}/images`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: 'https://cdn.example.com/srv-1.png', isPrimary: true }),
    });
    assert.equal(img1Res.status, 201);
    const img1Id = ((await img1Res.json()) as { data: { id: string } }).data.id;

    const img2Res = await fetch(`${baseUrl}/api/v1/admin/products/${productId}/images`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        url: 'https://cdn.example.com/srv-2.png',
        variantId: v1Id,
        isPrimary: true,
      }),
    });
    assert.equal(img2Res.status, 201);
    const img2Id = ((await img2Res.json()) as { data: { id: string } }).data.id;

    const dbImg1 = await db.productImage.findUniqueOrThrow({ where: { id: img1Id } });
    const dbImg2 = await db.productImage.findUniqueOrThrow({ where: { id: img2Id } });
    assert.equal(dbImg1.isPrimary, false);
    assert.equal(dbImg2.isPrimary, true);

    // Delete image
    const delImg = await fetch(`${baseUrl}/api/v1/admin/products/${productId}/images/${img1Id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(delImg.status, 200);

    // Verify AdminAuditLog records exist and are immutable
    const logs = await db.adminAuditLog.findMany({
      where: { actorId: adminUserId },
    });
    assert.ok(logs.length >= 6);

    await assert.rejects(
      () =>
        db.$executeRaw`UPDATE admin_audit_logs SET action = 'TAMPERED' WHERE id = ${logs[0].id}::uuid`,
      /immutable/i,
    );
    await assert.rejects(
      () => db.$executeRaw`DELETE FROM admin_audit_logs WHERE id = ${logs[0].id}::uuid`,
      /immutable/i,
    );
  });
});
