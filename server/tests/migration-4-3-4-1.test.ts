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
const M5_NAME = '20261219231500_phase_4_3_4_1_cart_domain_hardening';

const M1_SQL = readFileSync(path.join(MIGRATION_DIR, M1_NAME, 'migration.sql'), 'utf8');
const M2_SQL = readFileSync(path.join(MIGRATION_DIR, M2_NAME, 'migration.sql'), 'utf8');
const M3_SQL = readFileSync(path.join(MIGRATION_DIR, M3_NAME, 'migration.sql'), 'utf8');
const M4_SQL = readFileSync(path.join(MIGRATION_DIR, M4_NAME, 'migration.sql'), 'utf8');
const M5_SQL = readFileSync(path.join(MIGRATION_DIR, M5_NAME, 'migration.sql'), 'utf8');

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

function seedCatalogAndUser(dbName: string): { userId: string; productId: string; variantId: string } {
  const userId = randomUUID();
  const catId = randomUUID();
  const productId = randomUUID();
  const variantId = randomUUID();

  runPsqlScript(
    dbName,
    `
    INSERT INTO users (id, email, password_hash, full_name, updated_at)
    VALUES ('${userId}', 'cust-${userId}@example.com', 'hash', 'Customer', NOW());

    INSERT INTO categories (id, name, slug, updated_at)
    VALUES ('${catId}', 'Cat ${catId}', 'cat-${catId}', NOW());

    INSERT INTO products (id, category_id, name, slug, base_price_minor, updated_at)
    VALUES ('${productId}', '${catId}', 'Prod ${productId}', 'prod-${productId}', 1500, NOW());

    INSERT INTO product_variants (id, product_id, sku, title, price_minor, updated_at)
    VALUES ('${variantId}', '${productId}', 'SKU-${variantId}', 'Default', 1500, NOW());
    `,
  );

  return { userId, productId, variantId };
}

async function withDisposablePre4341Db(
  suffix: string,
  fn: (dbName: string) => Promise<void> | void,
): Promise<void> {
  const dbName = `ecommerce_m4341_${suffix}`;
  runPsql('postgres', `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE);`);
  runPsql('postgres', `CREATE DATABASE "${dbName}";`);
  try {
    runPsqlScript(dbName, M1_SQL);
    runPsqlScript(dbName, M2_SQL);
    runPsqlScript(dbName, M3_SQL);
    runPsqlScript(dbName, M4_SQL);
    await fn(dbName);
  } finally {
    runPsql('postgres', `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE);`);
  }
}

describe('Phase 4.3.4.1 Migration Preflight, Constraints & Immutability Trigger (Disposable PG)', () => {
  it('preserves customer carts & nullable legacy items while invalidating legacy guest carts', async () => {
    await withDisposablePre4341Db('preserve_and_invalidate', (dbName) => {
      const { userId, productId, variantId } = seedCatalogAndUser(dbName);
      const custCartId = randomUUID();
      const guestCartId = randomUUID();
      const custItemVariantId = randomUUID();
      const custItemLegacyNullId = randomUUID();
      const guestItemId = randomUUID();

      runPsqlScript(
        dbName,
        `
        INSERT INTO carts (id, user_id, updated_at)
        VALUES ('${custCartId}', '${userId}', NOW());

        INSERT INTO cart_items (id, cart_id, product_id, variant_id, quantity, unit_price_minor, updated_at)
        VALUES
          ('${custItemVariantId}', '${custCartId}', '${productId}', '${variantId}', 2, 1500, NOW()),
          ('${custItemLegacyNullId}', '${custCartId}', '${productId}', NULL, 1, 1500, NOW());

        INSERT INTO carts (id, guest_token, expires_at, updated_at)
        VALUES ('${guestCartId}', 'raw-legacy-guest-token', NULL, NOW());

        INSERT INTO cart_items (id, cart_id, product_id, variant_id, quantity, unit_price_minor, updated_at)
        VALUES ('${guestItemId}', '${guestCartId}', '${productId}', '${variantId}', 3, 1500, NOW());
        `,
      );

      runPsqlScript(dbName, M5_SQL);

      // Customer cart and both items (including nullable variant_id) preserved
      assert.equal(runPsql(dbName, `SELECT COUNT(*) FROM carts WHERE id = '${custCartId}';`), '1');
      assert.equal(runPsql(dbName, `SELECT version FROM carts WHERE id = '${custCartId}';`), '1');
      assert.equal(runPsql(dbName, `SELECT COUNT(*) FROM cart_items WHERE cart_id = '${custCartId}';`), '2');
      assert.equal(
        runPsql(dbName, `SELECT COUNT(*) FROM cart_items WHERE id = '${custItemLegacyNullId}' AND variant_id IS NULL;`),
        '1',
      );

      // Legacy guest cart and its items deleted
      assert.equal(runPsql(dbName, `SELECT COUNT(*) FROM carts WHERE id = '${guestCartId}';`), '0');
      assert.equal(runPsql(dbName, `SELECT COUNT(*) FROM cart_items WHERE id = '${guestItemId}';`), '0');
    });
  });

  it('aborts migration atomically on dual-owner, ownerless, customer-with-expiry, and blank-guest-token carts', async () => {
    const cases: Array<{ name: string; setupSql: (userId: string) => string }> = [
      {
        name: 'dual_owner',
        setupSql: (userId) =>
          `INSERT INTO carts (id, user_id, guest_token, updated_at) VALUES ('${randomUUID()}', '${userId}', 'dual-tok', NOW());`,
      },
      {
        name: 'ownerless',
        setupSql: () =>
          `ALTER TABLE carts DROP CONSTRAINT carts_owner_chk;
           INSERT INTO carts (id, updated_at) VALUES ('${randomUUID()}', NOW());`,
      },
      {
        name: 'customer_with_expiry',
        setupSql: (userId) =>
          `INSERT INTO carts (id, user_id, expires_at, updated_at) VALUES ('${randomUUID()}', '${userId}', NOW() + INTERVAL '1 day', NOW());`,
      },
      {
        name: 'blank_guest_token',
        setupSql: () =>
          `INSERT INTO carts (id, guest_token, updated_at) VALUES ('${randomUUID()}', '   ', NOW());`,
      },
    ];

    for (const tc of cases) {
      await withDisposablePre4341Db(`abort_${tc.name}`, (dbName) => {
        const { userId } = seedCatalogAndUser(dbName);
        runPsqlScript(dbName, tc.setupSql(userId));

        assert.throws(() => runPsqlScript(dbName, M5_SQL));

        // Rolled back atomically: guest_cart_tokens must not exist
        assert.equal(
          runPsql(dbName, `SELECT COUNT(*) FROM information_schema.tables WHERE table_name = 'guest_cart_tokens';`),
          '0',
        );
      });
    }
  });

  it('enforces constraints, guest_cart_tokens cascade, and csrf_session_hash immutability trigger', async () => {
    await withDisposablePre4341Db('constraints_and_triggers', (dbName) => {
      runPsqlScript(dbName, M5_SQL);

      const cartId = randomUUID();
      const tokId = randomUUID();
      const gHash = sha256('guest-token-1');
      const csrfHash = sha256('csrf-session-1');
      const otherCsrfHash = sha256('csrf-session-2');

      // Invalid hash format rejected
      assert.throws(() =>
        runPsql(
          dbName,
          `INSERT INTO carts (id, guest_token_hash, csrf_session_hash, expires_at, updated_at)
           VALUES ('${randomUUID()}', 'not-64-hex', '${csrfHash}', clock_timestamp() + INTERVAL '1 day', NOW());`,
        ),
      );

      // Missing expiry on guest cart rejected
      assert.throws(() =>
        runPsql(
          dbName,
          `INSERT INTO carts (id, guest_token_hash, csrf_session_hash, updated_at)
           VALUES ('${randomUUID()}', '${gHash}', '${csrfHash}', NOW());`,
        ),
      );

      // Valid guest cart + guest_cart_tokens row
      runPsqlScript(
        dbName,
        `
        INSERT INTO carts (id, guest_token_hash, csrf_session_hash, expires_at, updated_at)
        VALUES ('${cartId}', '${gHash}', '${csrfHash}', clock_timestamp() + INTERVAL '14 days', NOW());

        INSERT INTO guest_cart_tokens (id, cart_id, token_hash, expires_at)
        VALUES ('${tokId}', '${cartId}', '${gHash}', clock_timestamp() + INTERVAL '14 days');
        `,
      );

      // Immutability trigger blocks changing csrf_session_hash
      assert.throws(() =>
        runPsql(
          dbName,
          `UPDATE carts SET csrf_session_hash = '${otherCsrfHash}' WHERE id = '${cartId}';`,
        ),
      );

      // Deleting parent cart cascades guest_cart_tokens
      runPsql(dbName, `DELETE FROM carts WHERE id = '${cartId}';`);
      assert.equal(runPsql(dbName, `SELECT COUNT(*) FROM guest_cart_tokens WHERE cart_id = '${cartId}';`), '0');
    });
  });
});
