import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const MIGRATION_DIR = path.resolve(process.cwd(), 'prisma/migrations');

const M1_NAME = '20261216125516_init_release_1_domain_schema';
const M2_NAME = '20261216130600_phase_3_1_compliance_remediation';
const M3_NAME = '20261216142500_phase_4_2_1_refresh_token_hardening';
const M4_NAME = '20261218204800_phase_4_3_3_1_inventory_reference_key_hardening';

const M1_SQL = readFileSync(path.join(MIGRATION_DIR, M1_NAME, 'migration.sql'), 'utf8');
const M2_SQL = readFileSync(path.join(MIGRATION_DIR, M2_NAME, 'migration.sql'), 'utf8');
const M3_SQL = readFileSync(path.join(MIGRATION_DIR, M3_NAME, 'migration.sql'), 'utf8');
const M4_SQL = readFileSync(path.join(MIGRATION_DIR, M4_NAME, 'migration.sql'), 'utf8');

const baseUrl = new URL(process.env.DATABASE_URL ?? '');
const pgEnv = { ...process.env, PGPASSWORD: decodeURIComponent(baseUrl.password) };
const pgHostArgs = [
  '-U',
  decodeURIComponent(baseUrl.username),
  '-h',
  baseUrl.hostname,
  '-p',
  baseUrl.port || '5432',
];

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function runPsql(dbName: string, sql: string): string {
  return execFileSync(
    PSQL_EXE,
    [...pgHostArgs, '-d', dbName, '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-c', sql],
    { env: pgEnv, encoding: 'utf8' },
  )
    .replace(/\r\n/g, '\n')
    .trim();
}

function runPsqlScript(dbName: string, sqlScript: string): void {
  execFileSync(PSQL_EXE, [...pgHostArgs, '-d', dbName, '-v', 'ON_ERROR_STOP=1'], {
    env: pgEnv,
    input: sqlScript,
    encoding: 'utf8',
    stdio: 'pipe',
  });
}

function seedVariant(dbName: string): string {
  const catId = randomUUID();
  const prodId = randomUUID();
  const variantId = randomUUID();

  runPsqlScript(
    dbName,
    `
    INSERT INTO categories (id, name, slug, updated_at)
    VALUES ('${catId}', 'Cat ${catId}', 'cat-${catId}', NOW());

    INSERT INTO products (id, category_id, name, slug, base_price_minor, updated_at)
    VALUES ('${prodId}', '${catId}', 'Prod ${prodId}', 'prod-${prodId}', 1000, NOW());

    INSERT INTO product_variants (id, product_id, sku, title, price_minor, updated_at)
    VALUES ('${variantId}', '${prodId}', 'SKU-${variantId}', 'Default', 1000, NOW());
    `,
  );

  return variantId;
}

function insertMovementRaw(
  dbName: string,
  variantId: string,
  referenceKeySqlLiteral: string,
): string {
  const id = randomUUID();
  runPsql(
    dbName,
    `INSERT INTO inventory_movements (id, variant_id, movement_type, quantity_delta, balance_after, reference_key)
     VALUES ('${id}', '${variantId}', 'RESTOCK', 10, 10, ${referenceKeySqlLiteral});`,
  );
  return id;
}

async function withDisposablePre4331Db(
  suffix: string,
  fn: (dbName: string, dbUrl: string) => Promise<void> | void,
): Promise<void> {
  const dbName = `ecommerce_m4331_${suffix}`;
  const dbUrl = new URL(baseUrl.toString());
  dbUrl.pathname = `/${dbName}`;

  runPsql('postgres', `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE);`);
  runPsql('postgres', `CREATE DATABASE "${dbName}";`);
  try {
    runPsqlScript(dbName, `${M1_SQL}\n${M2_SQL}\n${M3_SQL}`);
    await fn(dbName, dbUrl.toString());
  } finally {
    runPsql('postgres', `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE);`);
  }
}

describe('Phase 4.3.3.1 Inventory Reference-Key Hardening Migration (Disposable PostgreSQL Only)', () => {
  it('deploys cleanly on an empty database, verifies migrate status, and preserves historical migration checksums', () => {
    const dbName = 'ecommerce_m4331_empty';
    const dbUrl = new URL(baseUrl.toString());
    dbUrl.pathname = `/${dbName}`;

    runPsql('postgres', `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE);`);
    runPsql('postgres', `CREATE DATABASE "${dbName}";`);
    try {
      execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
        env: { ...process.env, DATABASE_URL: dbUrl.toString() },
        shell: true,
        stdio: 'pipe',
      });

      const statusOutput = execFileSync('npx', ['prisma', 'migrate', 'status'], {
        env: { ...process.env, DATABASE_URL: dbUrl.toString() },
        shell: true,
        encoding: 'utf8',
      });
      assert.match(statusOutput, /Database schema is up to date/);

      const nullable = runPsql(
        dbName,
        `SELECT is_nullable FROM information_schema.columns WHERE table_name = 'inventory_movements' AND column_name = 'reference_key';`,
      );
      assert.equal(nullable, 'NO');

      const checkCount = runPsql(
        dbName,
        `SELECT COUNT(*) FROM pg_constraint WHERE conrelid = 'inventory_movements'::regclass AND conname = 'inventory_movements_reference_key_not_blank_chk';`,
      );
      assert.equal(checkCount, '1');

      const uniqueIndexCount = runPsql(
        dbName,
        `SELECT COUNT(*) FROM pg_indexes WHERE tablename = 'inventory_movements' AND indexname = 'inventory_movements_reference_key_key';`,
      );
      assert.equal(uniqueIndexCount, '1');

      const checksumsRaw = runPsql(
        dbName,
        `SELECT migration_name || ':' || checksum FROM _prisma_migrations WHERE migration_name IN ('${M1_NAME}', '${M2_NAME}', '${M3_NAME}') ORDER BY migration_name;`,
      );
      assert.equal(
        checksumsRaw,
        [
          `${M1_NAME}:${sha256(M1_SQL)}`,
          `${M2_NAME}:${sha256(M2_SQL)}`,
          `${M3_NAME}:${sha256(M3_SQL)}`,
        ].join('\n'),
      );
    } finally {
      runPsql('postgres', `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE);`);
    }
  });

  it('preserves existing valid records and rejects NULL, empty, whitespace-only, and duplicate reference keys after migration', async () => {
    await withDisposablePre4331Db('valid_enforcement', (dbName) => {
      const variantId = seedVariant(dbName);
      const validKey1 = `RESTOCK:VARIANT:${variantId}:op-1`;
      const movId = insertMovementRaw(dbName, variantId, `'${validKey1}'`);

      runPsqlScript(dbName, M4_SQL);

      const persisted = runPsql(
        dbName,
        `SELECT id || '|' || reference_key || '|' || quantity_delta || '|' || balance_after FROM inventory_movements WHERE id = '${movId}';`,
      );
      assert.equal(persisted, `${movId}|${validKey1}|10|10`);

      assert.throws(
        () => insertMovementRaw(dbName, variantId, 'NULL'),
        /null value in column "reference_key"|23502/,
      );
      assert.throws(
        () => insertMovementRaw(dbName, variantId, `''`),
        /inventory_movements_reference_key_not_blank_chk|23514/,
      );
      assert.throws(
        () => insertMovementRaw(dbName, variantId, `'   \t\n  '`),
        /inventory_movements_reference_key_not_blank_chk|23514/,
      );
      assert.throws(
        () => insertMovementRaw(dbName, variantId, `'${validKey1}'`),
        /inventory_movements_reference_key_key|23505/,
      );

      const validKey2 = `RESTOCK:VARIANT:${variantId}:op-2`;
      const movId2 = insertMovementRaw(dbName, variantId, `'${validKey2}'`);
      assert.ok(movId2);
    });
  });

  for (const invalidCase of [
    { name: 'NULL', sqlLiteral: 'NULL' },
    { name: 'empty', sqlLiteral: `''` },
    { name: 'whitespace-only', sqlLiteral: `'   '` },
  ]) {
    it(`aborts preflight and rolls back without partial constraints when ${invalidCase.name} reference_key exists`, async () => {
      await withDisposablePre4331Db(
        `invalid_${invalidCase.name.replace(/\W+/g, '_')}`,
        (dbName) => {
          const variantId = seedVariant(dbName);
          insertMovementRaw(dbName, variantId, invalidCase.sqlLiteral);

          assert.throws(
            () => runPsqlScript(dbName, M4_SQL),
            /Cannot harden inventory_movements\.reference_key/,
          );

          const nullable = runPsql(
            dbName,
            `SELECT is_nullable FROM information_schema.columns WHERE table_name = 'inventory_movements' AND column_name = 'reference_key';`,
          );
          assert.equal(nullable, 'YES');

          const checkCount = runPsql(
            dbName,
            `SELECT COUNT(*) FROM pg_constraint WHERE conrelid = 'inventory_movements'::regclass AND conname = 'inventory_movements_reference_key_not_blank_chk';`,
          );
          assert.equal(checkCount, '0');
        },
      );
    });
  }
});
