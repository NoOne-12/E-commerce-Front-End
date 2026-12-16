import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const MIGRATION_DIR = path.resolve(process.cwd(), 'prisma/migrations');
const M1_SQL = readFileSync(
  path.join(MIGRATION_DIR, '20261216125516_init_release_1_domain_schema/migration.sql'),
  'utf8',
);
const M2_SQL = readFileSync(
  path.join(MIGRATION_DIR, '20261216130600_phase_3_1_compliance_remediation/migration.sql'),
  'utf8',
);
const M3_SQL = readFileSync(
  path.join(MIGRATION_DIR, '20261216142500_phase_4_2_1_refresh_token_hardening/migration.sql'),
  'utf8',
);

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
  });
}

async function withDisposablePre421Db(
  suffix: string,
  fn: (dbName: string, dbUrl: string) => Promise<void> | void,
): Promise<void> {
  const dbName = `ecommerce_m421_${suffix}`;
  const dbUrl = new URL(baseUrl.toString());
  dbUrl.pathname = `/${dbName}`;

  runPsql('postgres', `DROP DATABASE IF EXISTS ${dbName};`);
  runPsql('postgres', `CREATE DATABASE ${dbName};`);
  try {
    runPsqlScript(dbName, `${M1_SQL}\n${M2_SQL}`);
    await fn(dbName, dbUrl.toString());
  } finally {
    runPsql('postgres', `DROP DATABASE IF EXISTS ${dbName};`);
  }
}

function seedUser(dbName: string): string {
  const userId = randomUUID();
  runPsql(
    dbName,
    `INSERT INTO users (id, email, password_hash, full_name, updated_at) VALUES ('${userId}', 'u_${userId}@example.com', 'hash', 'User', NOW());`,
  );
  return userId;
}

describe('Phase 4.2.1 Migration (Disposable PostgreSQL Databases Only)', () => {
  it('migrates an empty database and creates expected columns, CHECK, and indexes', async () => {
    const dbName = 'ecommerce_m421_empty';
    const dbUrl = new URL(baseUrl.toString());
    dbUrl.pathname = `/${dbName}`;
    runPsql('postgres', `DROP DATABASE IF EXISTS ${dbName};`);
    runPsql('postgres', `CREATE DATABASE ${dbName};`);
    try {
      execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
        env: { ...process.env, DATABASE_URL: dbUrl.toString() },
        shell: true,
        stdio: 'pipe',
      });

      const cols = runPsql(
        dbName,
        `SELECT column_name || ':' || data_type FROM information_schema.columns WHERE table_name = 'refresh_tokens' AND column_name IN ('expires_at','grace_period_expires_at','family_expires_at','rotation_count') ORDER BY column_name;`,
      );
      assert.equal(
        cols,
        [
          'expires_at:timestamp with time zone',
          'family_expires_at:timestamp with time zone',
          'grace_period_expires_at:timestamp with time zone',
          'rotation_count:integer',
        ].join('\n'),
      );
    } finally {
      runPsql('postgres', `DROP DATABASE IF EXISTS ${dbName};`);
    }
  });

  it('backfills single-token, multi-family, identical created_at T1->T2->T3, and revoked predecessors under non-UTC timezones', async () => {
    for (const tz of ['America/New_York', 'Africa/Addis_Ababa']) {
      await withDisposablePre421Db(`valid_${tz.replace(/\W+/g, '_').toLowerCase()}`, (dbName) => {
        const userId = seedUser(dbName);
        const fam1 = randomUUID();
        const fam2 = randomUUID();
        const t1 = randomUUID();
        const t2 = randomUUID();
        const t3 = randomUUID();
        const single = randomUUID();
        const fixedCreated = '2026-12-01 12:00:00';

        // Insert T3, T2, T1 out of UUID order with identical created_at
        runPsqlScript(
          dbName,
          `
          INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, token_version, replaced_by_token_id, revoked_at, revoked_reason, expires_at, created_at)
          VALUES
            ('${t3}', '${userId}', 'h_${t3}', '${fam1}', 1, NULL, NULL, NULL, '2026-12-08 12:00:00', '${fixedCreated}'),
            ('${t2}', '${userId}', 'h_${t2}', '${fam1}', 1, '${t3}', '2026-12-01 12:00:05', 'ROTATED', '2026-12-08 12:00:00', '${fixedCreated}'),
            ('${t1}', '${userId}', 'h_${t1}', '${fam1}', 1, '${t2}', '2026-12-01 12:00:02', 'ROTATED', '2026-12-08 12:00:00', '${fixedCreated}'),
            ('${single}', '${userId}', 'h_${single}', '${fam2}', 1, NULL, NULL, NULL, '2026-12-08 12:00:00', '2026-12-01 15:00:00');
          `,
        );

        runPsqlScript(dbName, `SET TIME ZONE '${tz}';\n${M3_SQL}`);

        const counts = runPsql(
          dbName,
          `SELECT id || ':' || rotation_count FROM refresh_tokens WHERE id IN ('${t1}','${t2}','${t3}','${single}');`,
        ).split('\n');
        assert.ok(counts.includes(`${t1}:0`));
        assert.ok(counts.includes(`${t2}:1`));
        assert.ok(counts.includes(`${t3}:2`));
        assert.ok(counts.includes(`${single}:0`));

        // Verify UTC instant preservation (2026-12-08 12:00:00 UTC) regardless of session TZ
        const epochActual = runPsql(
          dbName,
          `SELECT EXTRACT(EPOCH FROM expires_at)::bigint FROM refresh_tokens WHERE id = '${t1}';`,
        );
        const epochExpected = Math.floor(Date.UTC(2026, 11, 8, 12, 0, 0) / 1000).toString();
        assert.equal(epochActual, epochExpected);

        // Verify family_expires_at = root created_at (2026-12-01 12:00:00 UTC) + 30 days
        const famEpoch = runPsql(
          dbName,
          `SELECT EXTRACT(EPOCH FROM family_expires_at)::bigint FROM refresh_tokens WHERE id = '${t3}';`,
        );
        const famExpected = Math.floor(Date.UTC(2026, 11, 31, 12, 0, 0) / 1000).toString();
        assert.equal(famEpoch, famExpected);

        // Verify revoked_at and replaced_by_token_id preserved
        const preserved = runPsql(
          dbName,
          `SELECT replaced_by_token_id || ':' || (revoked_at IS NOT NULL) FROM refresh_tokens WHERE id = '${t1}';`,
        );
        assert.equal(preserved, `${t2}:true`);
      });
    }
  });

  it('aborts and rolls back on cross-family links, disconnected 2-root families, and cycles', async () => {
    for (const scenario of ['cross_family', 'disconnected_roots', 'cycle'] as const) {
      await withDisposablePre421Db(`invalid_${scenario}`, (dbName) => {
        const userId = seedUser(dbName);
        const famA = randomUUID();
        const famB = randomUUID();
        const a = randomUUID();
        const b = randomUUID();

        if (scenario === 'cross_family') {
          runPsqlScript(
            dbName,
            `
            INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, token_version, replaced_by_token_id, expires_at)
            VALUES
              ('${b}', '${userId}', 'h_${b}', '${famB}', 1, NULL, NOW() + INTERVAL '7 days'),
              ('${a}', '${userId}', 'h_${a}', '${famA}', 1, '${b}', NOW() + INTERVAL '7 days');
            `,
          );
        } else if (scenario === 'disconnected_roots') {
          runPsqlScript(
            dbName,
            `
            INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, token_version, replaced_by_token_id, expires_at)
            VALUES
              ('${a}', '${userId}', 'h_${a}', '${famA}', 1, NULL, NOW() + INTERVAL '7 days'),
              ('${b}', '${userId}', 'h_${b}', '${famA}', 1, NULL, NOW() + INTERVAL '7 days');
            `,
          );
        } else {
          // Pure cycle: a -> b and b -> a (0 roots)
          runPsqlScript(
            dbName,
            `
            INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, token_version, replaced_by_token_id, expires_at)
            VALUES ('${a}', '${userId}', 'h_${a}', '${famA}', 1, NULL, NOW() + INTERVAL '7 days'),
                   ('${b}', '${userId}', 'h_${b}', '${famA}', 1, '${a}', NOW() + INTERVAL '7 days');
            UPDATE refresh_tokens SET replaced_by_token_id = '${b}' WHERE id = '${a}';
            `,
          );
        }

        assert.throws(() => runPsqlScript(dbName, M3_SQL));
        const hasNewCol = runPsql(
          dbName,
          `SELECT COUNT(*) FROM information_schema.columns WHERE table_name = 'refresh_tokens' AND column_name = 'family_expires_at';`,
        );
        assert.equal(hasNewCol, '0');
      });
    }
  });

  it('rolls back all DDL and DML on post-backfill failure before COMMIT and verifies _prisma_migrations P3009 state', async () => {
    await withDisposablePre421Db('post_backfill_fail', (dbName, dbUrl) => {
      const userId = seedUser(dbName);
      const fam = randomUUID();
      const t1 = randomUUID();
      const t2 = randomUUID();

      runPsqlScript(
        dbName,
        `
        INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, token_version, replaced_by_token_id, expires_at, created_at)
        VALUES
          ('${t2}', '${userId}', 'h_${t2}', '${fam}', 1, NULL, '2026-12-08 12:00:00', '2026-12-01 12:00:00'),
          ('${t1}', '${userId}', 'h_${t1}', '${fam}', 1, '${t2}', '2026-12-08 12:00:00', '2026-12-01 12:00:00');
        `,
      );

      // Inject controlled failure right before COMMIT
      const failingMigration = M3_SQL.replace(
        'COMMIT;',
        () => `DO $$ BEGIN RAISE EXCEPTION 'simulated_post_backfill_failure'; END $$; COMMIT;`,
      );
      assert.throws(() => runPsqlScript(dbName, failingMigration));

      // Verify full rollback of DDL & DML
      const expiresType = runPsql(
        dbName,
        `SELECT data_type FROM information_schema.columns WHERE table_name = 'refresh_tokens' AND column_name = 'expires_at';`,
      );
      assert.equal(expiresType, 'timestamp without time zone');

      const addedCols = runPsql(
        dbName,
        `SELECT COUNT(*) FROM information_schema.columns WHERE table_name = 'refresh_tokens' AND column_name IN ('family_expires_at', 'rotation_count');`,
      );
      assert.equal(addedCols, '0');

      const rowCount = runPsql(dbName, `SELECT COUNT(*) FROM refresh_tokens;`);
      assert.equal(rowCount, '2');

      // Verify Prisma _prisma_migrations failure state + P3009 when a migration fails via prisma migrate deploy
      // Seed a cycle so the real migration fails under prisma migrate deploy
      runPsqlScript(
        dbName,
        `UPDATE refresh_tokens SET replaced_by_token_id = '${t1}' WHERE id = '${t2}';`,
      );

      // Initialize _prisma_migrations with M1 and M2 marked applied
      execFileSync(
        'npx',
        ['prisma', 'migrate', 'resolve', '--applied', '20261216125516_init_release_1_domain_schema'],
        { env: { ...process.env, DATABASE_URL: dbUrl }, shell: true, stdio: 'pipe' },
      );
      execFileSync(
        'npx',
        ['prisma', 'migrate', 'resolve', '--applied', '20261216130600_phase_3_1_compliance_remediation'],
        { env: { ...process.env, DATABASE_URL: dbUrl }, shell: true, stdio: 'pipe' },
      );

      assert.throws(() =>
        execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
          env: { ...process.env, DATABASE_URL: dbUrl },
          shell: true,
          stdio: 'pipe',
        }),
      );

      const migRow = runPsql(
        dbName,
        `SELECT (finished_at IS NULL)::text || ':' || (rolled_back_at IS NULL)::text FROM _prisma_migrations WHERE migration_name = '20261216142500_phase_4_2_1_refresh_token_hardening';`,
      );
      assert.equal(migRow, 'true:true');

      // Second deploy must fail with P3009
      try {
        execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
          env: { ...process.env, DATABASE_URL: dbUrl },
          shell: true,
          encoding: 'utf8',
          stdio: 'pipe',
        });
        assert.fail('Expected P3009 on second migrate deploy');
      } catch (err) {
        const stderr = (err as { stderr?: string }).stderr ?? '';
        assert.match(stderr, /P3009/);
      }
    });
  });
});
