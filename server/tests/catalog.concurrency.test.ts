import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { AppError } from '../src/middleware/errorHandler.js';
import {
  archiveCategory,
  createCategory,
  createProduct,
  updateCategory,
  updateProduct,
} from '../src/services/catalog.service.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const TEST_DB = 'ecommerce_catalog_4312_concurrency_test';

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

async function settleResult<T>(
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

describe('Phase 4.3.1.2 Catalog Hierarchy Concurrency (Disposable PostgreSQL)', () => {
  let db: PrismaClient;
  let adminId = '';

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
        email: `conc-admin-${randomUUID()}@example.com`,
        passwordHash: 'hash',
        fullName: 'Concurrency Admin',
        role: 'ADMIN',
      },
    });
    adminId = admin.id;
  });

  after(async () => {
    await db.$disconnect();
    runPsql('postgres', `DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE);`);
  });

  it('prevents active product in archived category during concurrent archiveCategory vs updateProduct reactivation (both orderings)', async () => {
    for (let round = 0; round < 6; round++) {
      const cat = await createCategory(
        { name: `Conc Cat ${round}`, slug: `conc-cat-react-${round}` },
        { actorId: adminId, requestId: `setup-cat-${round}` },
        db,
      );
      const prod = await createProduct(
        {
          categoryId: cat.id,
          name: `Conc Prod ${round}`,
          slug: `conc-prod-react-${round}`,
          isActive: false,
          basePriceMinor: 1000n,
        },
        { actorId: adminId, requestId: `setup-prod-${round}` },
        db,
      );

      const archiveFirst = round % 2 === 0;
      const opArchive = () =>
        settleResult(
          archiveCategory(cat.id, { actorId: adminId, requestId: `arch-${round}` }, db),
        );
      const opReactivate = () =>
        settleResult(
          updateProduct(
            prod.id,
            { isActive: true },
            { actorId: adminId, requestId: `react-${round}` },
            db,
          ),
        );

      const [resA, resB] = archiveFirst
        ? await Promise.all([opArchive(), opReactivate()])
        : await Promise.all([opReactivate(), opArchive()]);

      const archiveRes = archiveFirst ? resA : resB;
      const reactivateRes = archiveFirst ? resB : resA;

      assert.notEqual(archiveRes.ok && reactivateRes.ok, true, 'Both operations must not succeed');

      const [dbCat, dbProd, auditRows] = await Promise.all([
        db.category.findUniqueOrThrow({ where: { id: cat.id } }),
        db.product.findUniqueOrThrow({ where: { id: prod.id } }),
        db.adminAuditLog.findMany({
          where: { requestId: { in: [`arch-${round}`, `react-${round}`] } },
        }),
      ]);

      // Invariant: an active product must NEVER belong to an archived category
      assert.equal(dbProd.isActive && !dbCat.isActive, false);

      if (archiveRes.ok) {
        assert.equal(reactivateRes.ok, false);
        assert.equal(reactivateRes.code, 'CATEGORY_INACTIVE');
        assert.equal(reactivateRes.statusCode, 409);
        assert.equal(dbCat.isActive, false);
        assert.equal(dbProd.isActive, false);
        assert.equal(auditRows.length, 1);
        assert.equal(auditRows[0].action, 'CATEGORY_ARCHIVED');
      } else {
        assert.equal(reactivateRes.ok, true);
        assert.equal(archiveRes.code, 'CATEGORY_HAS_ACTIVE_PRODUCTS');
        assert.equal(archiveRes.statusCode, 409);
        assert.equal(dbCat.isActive, true);
        assert.equal(dbProd.isActive, true);
        assert.equal(auditRows.length, 1);
        assert.equal(auditRows[0].action, 'PRODUCT_UPDATED');
      }
    }
  });

  it('prevents active product in archived category during concurrent archiveCategory vs createProduct (both orderings)', async () => {
    for (let round = 0; round < 6; round++) {
      const cat = await createCategory(
        { name: `Create Conc Cat ${round}`, slug: `conc-cat-create-${round}` },
        { actorId: adminId, requestId: `setup-create-cat-${round}` },
        db,
      );

      const archiveFirst = round % 2 === 0;
      const opArchive = () =>
        settleResult(
          archiveCategory(cat.id, { actorId: adminId, requestId: `c-arch-${round}` }, db),
        );
      const opCreate = () =>
        settleResult(
          createProduct(
            {
              categoryId: cat.id,
              name: `Create Conc Prod ${round}`,
              slug: `conc-prod-create-${round}`,
              isActive: true,
              basePriceMinor: 2000n,
            },
            { actorId: adminId, requestId: `c-prod-${round}` },
            db,
          ),
        );

      const [resA, resB] = archiveFirst
        ? await Promise.all([opArchive(), opCreate()])
        : await Promise.all([opCreate(), opArchive()]);

      const archiveRes = archiveFirst ? resA : resB;
      const createRes = archiveFirst ? resB : resA;

      assert.notEqual(archiveRes.ok && createRes.ok, true, 'Both operations must not succeed');

      const [dbCat, dbProducts] = await Promise.all([
        db.category.findUniqueOrThrow({ where: { id: cat.id } }),
        db.product.findMany({ where: { categoryId: cat.id, isActive: true } }),
      ]);

      assert.equal(dbProducts.length > 0 && !dbCat.isActive, false);

      if (archiveRes.ok) {
        assert.equal(createRes.ok, false);
        assert.equal(createRes.code, 'CATEGORY_INACTIVE');
        assert.equal(createRes.statusCode, 409);
        assert.equal(dbCat.isActive, false);
        assert.equal(dbProducts.length, 0);
      } else {
        assert.equal(createRes.ok, true);
        assert.equal(archiveRes.code, 'CATEGORY_HAS_ACTIVE_PRODUCTS');
        assert.equal(archiveRes.statusCode, 409);
        assert.equal(dbCat.isActive, true);
        assert.equal(dbProducts.length, 1);
      }
    }
  });

  it('prevents active product in archived category during concurrent updateCategory(isActive: false) vs updateProduct(isActive: true)', async () => {
    const cat = await createCategory(
      { name: 'UpdCat Race', slug: 'conc-upd-cat-race' },
      { actorId: adminId, requestId: 'setup-upd-cat' },
      db,
    );
    const prod = await createProduct(
      {
        categoryId: cat.id,
        name: 'UpdProd Race',
        slug: 'conc-upd-prod-race',
        isActive: false,
        basePriceMinor: 3000n,
      },
      { actorId: adminId, requestId: 'setup-upd-prod' },
      db,
    );

    const [catRes, prodRes] = await Promise.all([
      settleResult(
        updateCategory(cat.id, { isActive: false }, { actorId: adminId, requestId: 'u-cat' }, db),
      ),
      settleResult(
        updateProduct(prod.id, { isActive: true }, { actorId: adminId, requestId: 'u-prod' }, db),
      ),
    ]);

    assert.notEqual(catRes.ok && prodRes.ok, true);
    const [dbCat, dbProd] = await Promise.all([
      db.category.findUniqueOrThrow({ where: { id: cat.id } }),
      db.product.findUniqueOrThrow({ where: { id: prod.id } }),
    ]);
    assert.equal(dbProd.isActive && !dbCat.isActive, false);
  });

  it('prevents 3-node category hierarchy cycles under concurrent updates without deadlocks', async () => {
    const catA = await createCategory(
      { name: 'Cycle A', slug: 'cycle-node-a' },
      { actorId: adminId, requestId: 'cycle-setup-a' },
      db,
    );
    const catB = await createCategory(
      { name: 'Cycle B', slug: 'cycle-node-b' },
      { actorId: adminId, requestId: 'cycle-setup-b' },
      db,
    );
    const catC = await createCategory(
      { name: 'Cycle C', slug: 'cycle-node-c' },
      { actorId: adminId, requestId: 'cycle-setup-c' },
      db,
    );

    const results = await Promise.all([
      settleResult(
        updateCategory(catA.id, { parentId: catB.id }, { actorId: adminId, requestId: 'cyc-ab' }, db),
      ),
      settleResult(
        updateCategory(catB.id, { parentId: catC.id }, { actorId: adminId, requestId: 'cyc-bc' }, db),
      ),
      settleResult(
        updateCategory(catC.id, { parentId: catA.id }, { actorId: adminId, requestId: 'cyc-ca' }, db),
      ),
    ]);

    const failures = results.filter((r) => !r.ok);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].code, 'CATEGORY_CYCLE_DETECTED');
  });
});
