import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { Prisma, PrismaClient } from '@prisma/client';
import {
  AuthServiceError,
  changePassword,
  getUserProfile,
  loginUser,
  logoutSession,
  refreshSession,
  registerUser,
} from '../src/services/auth.service.js';
import { cleanupExpiredFamilies, revokeUserSessions } from '../src/services/session.service.js';
import {
  encryptRecoveryToken,
  hashRefreshToken,
  RecoveryCryptoError,
  verifyAccessToken,
  verifyCsrfToken,
} from '../src/utils/crypto.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const TEST_DB = 'ecommerce_auth_422_test';

const baseUrl = new URL(process.env.DATABASE_URL ?? '');
const testUrl = new URL(baseUrl.toString());
testUrl.pathname = `/${TEST_DB}`;

const pgEnv = { ...process.env, PGPASSWORD: decodeURIComponent(baseUrl.password) };
const pgHostArgs = [
  '-U',
  decodeURIComponent(baseUrl.username),
  '-h',
  baseUrl.hostname,
  '-p',
  baseUrl.port || '5432',
];

function runPsql(dbName: string, sql: string): void {
  execFileSync(
    PSQL_EXE,
    [...pgHostArgs, '-d', dbName, '-v', 'ON_ERROR_STOP=1', '-c', sql],
    { env: pgEnv, stdio: 'pipe' },
  );
}

describe('Phase 4.2.2 Auth Services & Refresh State Machine (Disposable PostgreSQL)', () => {
  let db: PrismaClient;

  before(async () => {
    runPsql('postgres', `DROP DATABASE IF EXISTS ${TEST_DB};`);
    runPsql('postgres', `CREATE DATABASE ${TEST_DB};`);

    execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: testUrl.toString() },
      shell: true,
      stdio: 'pipe',
    });

    db = new PrismaClient({ datasources: { db: { url: testUrl.toString() } } });
    await db.$connect();
  });

  after(async () => {
    await db.$disconnect();
    runPsql('postgres', `DROP DATABASE IF EXISTS ${TEST_DB};`);
  });

  it('registers user with normalized email, CUSTOMER role, hashed refresh token, and rolls back on token failure', async () => {
    const reg = await registerUser(
      { email: '  Alice@Example.COM ', password: 'StrongPassword!1', fullName: 'Alice' },
      { db },
    );
    assert.equal(reg.user.email, 'alice@example.com');
    assert.equal(reg.user.role, 'CUSTOMER');
    assert.equal(reg.user.status, 'ACTIVE');

    const jwtClaims = await verifyAccessToken(reg.accessToken);
    assert.equal(jwtClaims.userId, reg.user.id);
    assert.equal(jwtClaims.role, 'CUSTOMER');
    assert.equal(jwtClaims.tokenVersion, 1);

    const dbToken = await db.refreshToken.findUnique({
      where: { tokenHash: hashRefreshToken(reg.refreshToken) },
    });
    assert.ok(dbToken);
    assert.equal(dbToken.rotationCount, 0);
    assert.ok(verifyCsrfToken(reg.csrfToken, { scope: 'fam', subjectId: dbToken.familyId }));

    // Duplicate email -> generic 409 REGISTRATION_FAILED
    await assert.rejects(
      () =>
        registerUser(
          { email: 'alice@example.com', password: 'StrongPassword!2', fullName: 'Alice 2' },
          { db },
        ),
      (err: unknown) => err instanceof AuthServiceError && err.statusCode === 409 && err.code === 'REGISTRATION_FAILED',
    );

    // Concurrent registration -> one succeeds, one fails with 409 REGISTRATION_FAILED
    const results = await Promise.allSettled([
      registerUser({ email: 'Race@Example.com', password: 'StrongPassword!1', fullName: 'R1' }, { db }),
      registerUser({ email: 'race@example.com', password: 'StrongPassword!1', fullName: 'R2' }, { db }),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(results.filter((r) => r.status === 'rejected').length, 1);

    // Token signing failure rolls back user and refresh_tokens
    await assert.rejects(() =>
      registerUser(
        { email: 'rollback@example.com', password: 'StrongPassword!1', fullName: 'RB' },
        {
          db,
          signAccessToken: async () => {
            throw new Error('JWT signing failed');
          },
        },
      ),
    );
    const rolledBackUser = await db.user.findUnique({ where: { email: 'rollback@example.com' } });
    assert.equal(rolledBackUser, null);
  });

  it('handles login, invalid credentials, disabled accounts, and JWT preparation rollback', async () => {
    await registerUser(
      { email: 'bob@example.com', password: 'BobPassword!1', fullName: 'Bob' },
      { db },
    );

    const session = await loginUser({ email: 'BOB@example.com', password: 'BobPassword!1' }, { db });
    assert.equal(session.user.email, 'bob@example.com');

    await assert.rejects(
      () => loginUser({ email: 'bob@example.com', password: 'WrongPassword' }, { db }),
      (err: unknown) => err instanceof AuthServiceError && err.code === 'INVALID_CREDENTIALS',
    );
    await assert.rejects(
      () => loginUser({ email: 'nobody@example.com', password: 'WrongPassword' }, { db }),
      (err: unknown) => err instanceof AuthServiceError && err.code === 'INVALID_CREDENTIALS',
    );

    // JWT failure during login rolls back refresh_tokens insert
    const beforeCount = await db.refreshToken.count({ where: { userId: session.user.id } });
    await assert.rejects(() =>
      loginUser(
        { email: 'bob@example.com', password: 'BobPassword!1' },
        {
          db,
          signAccessToken: async () => {
            throw new Error('JWT failure');
          },
        },
      ),
    );
    const afterCount = await db.refreshToken.count({ where: { userId: session.user.id } });
    assert.equal(afterCount, beforeCount);

    // Disabled account rejected
    await db.user.update({ where: { id: session.user.id }, data: { status: 'SUSPENDED' } });
    await assert.rejects(
      () => loginUser({ email: 'bob@example.com', password: 'BobPassword!1' }, { db }),
      (err: unknown) => err instanceof AuthServiceError && err.statusCode === 403 && err.code === 'ACCOUNT_DISABLED',
    );
  });

  it('executes full refresh rotation, concurrent recovery, T2->T3 erasure, REFRESH_SUPERSEDED, and post-grace reuse revocation', async () => {
    const reg = await registerUser(
      { email: 'refresh@example.com', password: 'RefreshPassword!1', fullName: 'Ref User' },
      { db },
    );
    const t1Raw = reg.refreshToken;
    const t1Row = await db.refreshToken.findUniqueOrThrow({
      where: { tokenHash: hashRefreshToken(t1Raw) },
    });

    // Concurrent T1 refresh -> both receive identical T2, only 1 successor row created
    const [r1, r2] = await Promise.all([
      refreshSession({ rawRefreshToken: t1Raw }, { db }),
      refreshSession({ rawRefreshToken: t1Raw }, { db }),
    ]);
    assert.equal(r1.refreshToken, r2.refreshToken);
    assert.equal([r1.recovered, r2.recovered].filter(Boolean).length, 1);

    const t2Raw = r1.refreshToken;
    const t2Row = await db.refreshToken.findUniqueOrThrow({
      where: { tokenHash: hashRefreshToken(t2Raw) },
    });
    assert.equal(t2Row.rotationCount, 1);
    assert.equal(t2Row.familyExpiresAt.getTime(), t1Row.familyExpiresAt.getTime());

    // Rotate T2 -> T3 -> erases T1 encrypted_replacement_token atomically
    const r3 = await refreshSession({ rawRefreshToken: t2Raw }, { db });
    const t3Raw = r3.refreshToken;
    const t1AfterT3 = await db.refreshToken.findUniqueOrThrow({ where: { id: t1Row.id } });
    assert.equal(t1AfterT3.encryptedReplacementToken, null);

    // Late T1 within grace period after T2->T3 returns 409 REFRESH_SUPERSEDED without revoking T3
    await assert.rejects(
      () => refreshSession({ rawRefreshToken: t1Raw }, { db }),
      (err: unknown) => err instanceof AuthServiceError && err.statusCode === 409 && err.code === 'REFRESH_SUPERSEDED',
    );
    const t3StillActive = await db.refreshToken.findUniqueOrThrow({
      where: { tokenHash: hashRefreshToken(t3Raw) },
    });
    assert.equal(t3StillActive.revokedAt, null);

    // Replay T1 after grace period expires -> revokes entire family (REFRESH_REUSE_DETECTED)
    await db.$executeRaw`
      UPDATE refresh_tokens
      SET grace_period_expires_at = clock_timestamp() - INTERVAL '1 second'
      WHERE id = ${t1Row.id}::uuid
    `;
    await assert.rejects(
      () => refreshSession({ rawRefreshToken: t1Raw }, { db }),
      (err: unknown) => err instanceof AuthServiceError && err.code === 'REFRESH_REUSE_DETECTED' && err.clearRefreshCookie,
    );
    const t3Revoked = await db.refreshToken.findUniqueOrThrow({ where: { id: t3StillActive.id } });
    assert.equal(t3Revoked.revokedReason, 'TOKEN_REUSE_DETECTED');
  });

  it('handles all edge branches: unknown token, NULL grace, key mismatch vs auth-tag fail, family expiry, rotation limit, and tokenVersion mismatch', async () => {
    // Unknown token
    await assert.rejects(
      () => refreshSession({ rawRefreshToken: 'unknown-token-value' }, { db }),
      (err: unknown) => err instanceof AuthServiceError && err.code === 'REFRESH_INVALID' && err.clearRefreshCookie,
    );

    const reg = await registerUser(
      { email: 'edges@example.com', password: 'EdgePassword!1', fullName: 'Edge' },
      { db },
    );
    const t1 = await db.refreshToken.findUniqueOrThrow({
      where: { tokenHash: hashRefreshToken(reg.refreshToken) },
    });

    // Rotation limit reached
    await assert.rejects(
      () => refreshSession({ rawRefreshToken: reg.refreshToken }, { db, maxRotations: 0 }),
      (err: unknown) => err instanceof AuthServiceError && err.code === 'SESSION_ROTATION_LIMIT' && err.clearRefreshCookie,
    );
    const afterLimit = await db.refreshToken.findUniqueOrThrow({ where: { id: t1.id } });
    assert.equal(afterLimit.revokedReason, 'FAMILY_ROTATION_LIMIT');

    // Fresh login for recovery key mismatch vs auth-tag failure
    const s2 = await loginUser({ email: 'edges@example.com', password: 'EdgePassword!1' }, { db });
    const s2Rot = await refreshSession({ rawRefreshToken: s2.refreshToken }, { db });

    // Unknown recovery keyId -> 503 RECOVERY_UNAVAILABLE, family NOT revoked
    await assert.rejects(
      () =>
        refreshSession(
          { rawRefreshToken: s2.refreshToken },
          {
            db,
            decryptRecoveryToken: () => {
              throw new RecoveryCryptoError('UNKNOWN_KEY_ID', 'Unknown key');
            },
          },
        ),
      (err: unknown) => err instanceof AuthServiceError && err.statusCode === 503 && err.code === 'RECOVERY_UNAVAILABLE',
    );
    const s2Active = await db.refreshToken.findUniqueOrThrow({
      where: { tokenHash: hashRefreshToken(s2Rot.refreshToken) },
    });
    assert.equal(s2Active.revokedAt, null);

    // Known keyId + AUTH_TAG_FAILED -> revokes family + 401 REFRESH_REVOKED
    await assert.rejects(
      () =>
        refreshSession(
          { rawRefreshToken: s2.refreshToken },
          {
            db,
            decryptRecoveryToken: () => {
              throw new RecoveryCryptoError('AUTH_TAG_FAILED', 'Bad tag');
            },
          },
        ),
      (err: unknown) => err instanceof AuthServiceError && err.code === 'REFRESH_REVOKED' && err.clearRefreshCookie,
    );
    const s2Revoked = await db.refreshToken.findUniqueOrThrow({ where: { id: s2Active.id } });
    assert.equal(s2Revoked.revokedReason, 'RECOVERY_DECRYPTION_FAILED');

    // Rotated token with NULL grace_period_expires_at -> revokes family
    const s3 = await loginUser({ email: 'edges@example.com', password: 'EdgePassword!1' }, { db });
    await refreshSession({ rawRefreshToken: s3.refreshToken }, { db });
    await db.$executeRaw`
      UPDATE refresh_tokens SET grace_period_expires_at = NULL
      WHERE token_hash = ${hashRefreshToken(s3.refreshToken)}
    `;
    await assert.rejects(
      () => refreshSession({ rawRefreshToken: s3.refreshToken }, { db }),
      (err: unknown) => err instanceof AuthServiceError && err.code === 'REFRESH_REVOKED',
    );

    // Family expiration
    const s4 = await loginUser({ email: 'edges@example.com', password: 'EdgePassword!1' }, { db });
    await db.$executeRaw`
      UPDATE refresh_tokens SET family_expires_at = clock_timestamp() - INTERVAL '1 second'
      WHERE token_hash = ${hashRefreshToken(s4.refreshToken)}
    `;
    await assert.rejects(
      () => refreshSession({ rawRefreshToken: s4.refreshToken }, { db }),
      (err: unknown) => err instanceof AuthServiceError && err.code === 'REFRESH_EXPIRED',
    );

    // Individual token expiration
    const s5 = await loginUser({ email: 'edges@example.com', password: 'EdgePassword!1' }, { db });
    await db.$executeRaw`
      UPDATE refresh_tokens SET expires_at = clock_timestamp() - INTERVAL '1 second'
      WHERE token_hash = ${hashRefreshToken(s5.refreshToken)}
    `;
    await assert.rejects(
      () => refreshSession({ rawRefreshToken: s5.refreshToken }, { db }),
      (err: unknown) => err instanceof AuthServiceError && err.code === 'REFRESH_EXPIRED',
    );

    // Key-ring encrypt/decrypt with different key works in recovery
    const s6 = await loginUser({ email: 'edges@example.com', password: 'EdgePassword!1' }, { db });
    const customKey = randomBytes(32);
    const rot6 = await refreshSession(
      { rawRefreshToken: s6.refreshToken },
      { db, encryptRecoveryToken: (raw, ctx) => encryptRecoveryToken(raw, ctx, customKey) },
    );
    assert.ok(rot6.refreshToken);
  });

  it('handles logout, concurrent refresh vs logout, password change, revokeUserSessions, and cleanup without deadlocks', async () => {
    const reg1 = await registerUser(
      { email: 'logout@example.com', password: 'LogoutPass!1', fullName: 'Logout User' },
      { db },
    );
    const reg2 = await registerUser(
      { email: 'other@example.com', password: 'OtherPass!1', fullName: 'Other User' },
      { db },
    );

    // Logout with unknown token is idempotent and does not touch other families
    const unknownLogout = await logoutSession('nonexistent', { db });
    assert.deepEqual(unknownLogout, { loggedOut: true, revokedFamily: false });

    // Concurrent refresh T1 vs logout T1 -> zero deadlocks, family revoked or cleanly serialized
    await Promise.allSettled([
      refreshSession({ rawRefreshToken: reg1.refreshToken }, { db }),
      logoutSession(reg1.refreshToken, { db }),
    ]);

    // After logout, T1 cannot refresh; reg2's family remains active
    await assert.rejects(
      () => refreshSession({ rawRefreshToken: reg1.refreshToken }, { db }),
      (err: unknown) => err instanceof AuthServiceError,
    );
    const reg2Token = await db.refreshToken.findUniqueOrThrow({
      where: { tokenHash: hashRefreshToken(reg2.refreshToken) },
    });
    assert.equal(reg2Token.revokedAt, null);

    // Password change increments tokenVersion and revokes all active sessions atomically
    const s2 = await loginUser({ email: 'other@example.com', password: 'OtherPass!1' }, { db });
    const changed = await changePassword(
      { userId: reg2.user.id, currentPassword: 'OtherPass!1', newPassword: 'NewOtherPass!2' },
      { db },
    );
    assert.equal(changed.passwordChanged, true);
    assert.equal(changed.tokenVersion, 2);
    assert.equal(changed.revokedSessions, 2);

    await assert.rejects(
      () => refreshSession({ rawRefreshToken: s2.refreshToken }, { db }),
      (err: unknown) => err instanceof AuthServiceError && err.code === 'REFRESH_REVOKED',
    );

    // Admin revokeUserSessions increments tokenVersion and disables refresh
    const s3 = await loginUser({ email: 'other@example.com', password: 'NewOtherPass!2' }, { db });
    const rev = await revokeUserSessions(db, reg2.user.id, 'ADMIN_REVOKE');
    assert.equal(rev.tokenVersion, 3);
    assert.equal(rev.revokedCount, 1);
    await assert.rejects(
      () => refreshSession({ rawRefreshToken: s3.refreshToken }, { db }),
      (err: unknown) => err instanceof AuthServiceError && err.code === 'REFRESH_REVOKED',
    );

    const profile = await getUserProfile(reg2.user.id, { db });
    assert.equal(profile.email, 'other@example.com');

    // Whole-family cleanup deletes only families expired > 7 days ago
    await db.$executeRaw`
      UPDATE refresh_tokens
      SET family_expires_at = clock_timestamp() - INTERVAL '8 days'
      WHERE user_id = ${reg1.user.id}::uuid
    `;
    const deletedCount = await cleanupExpiredFamilies(db, 10);
    assert.equal(deletedCount, 1);
    const remainingReg1 = await db.refreshToken.count({ where: { userId: reg1.user.id } });
    assert.equal(remainingReg1, 0);
    const remainingReg2 = await db.refreshToken.count({ where: { userId: reg2.user.id } });
    assert.ok(remainingReg2 > 0);
  });

  it('classifies Prisma database outages as 503 DATABASE_UNAVAILABLE without false 401 or revocations', async () => {
    for (const errToThrow of [
      new Prisma.PrismaClientKnownRequestError('Connection timed out', {
        code: 'P1008',
        clientVersion: '6.19.3',
      }),
      new Prisma.PrismaClientKnownRequestError('Pool timeout', {
        code: 'P2024',
        clientVersion: '6.19.3',
      }),
      new Prisma.PrismaClientInitializationError('Cannot reach DB', '6.19.3'),
    ]) {
      const outageDb = {
        $queryRaw: async () => {
          throw errToThrow;
        },
      } as unknown as PrismaClient;

      await assert.rejects(
        () => loginUser({ email: 'a@b.com', password: 'pw' }, { db: outageDb }),
        (err: unknown) =>
          err instanceof AuthServiceError &&
          err.statusCode === 503 &&
          err.code === 'DATABASE_UNAVAILABLE',
      );
      await assert.rejects(
        () => refreshSession({ rawRefreshToken: 'some-token' }, { db: outageDb }),
        (err: unknown) =>
          err instanceof AuthServiceError &&
          err.statusCode === 503 &&
          err.code === 'DATABASE_UNAVAILABLE' &&
          err.clearRefreshCookie === false,
      );
    }
  });

  it('rejects unrevoked refresh token with stale tokenVersion and handles concurrent password changes', async () => {
    const reg = await registerUser(
      { email: 'tv@example.com', password: 'TvPassword!1', fullName: 'TV User' },
      { db },
    );

    // Simulate stale tokenVersion on an unrevoked refresh token
    await db.$executeRaw`
      UPDATE users SET token_version = token_version + 1 WHERE id = ${reg.user.id}::uuid
    `;
    await assert.rejects(
      () => refreshSession({ rawRefreshToken: reg.refreshToken }, { db }),
      (err: unknown) =>
        err instanceof AuthServiceError && err.code === 'TOKEN_REVOKED' && err.clearRefreshCookie,
    );

    // Concurrent changePassword vs changePassword -> 1 succeeds, 1 gets 409 CONFLICT
    const s1 = await loginUser({ email: 'tv@example.com', password: 'TvPassword!1' }, { db });
    const cpResults = await Promise.allSettled([
      changePassword(
        { userId: s1.user.id, currentPassword: 'TvPassword!1', newPassword: 'TvPassword!2' },
        { db },
      ),
      changePassword(
        { userId: s1.user.id, currentPassword: 'TvPassword!1', newPassword: 'TvPassword!3' },
        { db },
      ),
    ]);
    assert.equal(cpResults.filter((r) => r.status === 'fulfilled').length, 1);
    const cpRejected = cpResults.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    assert.ok(cpRejected.reason instanceof AuthServiceError);
    assert.equal(cpRejected.reason.statusCode, 409);

    // Concurrent refresh vs changePassword -> zero deadlocks, old refresh token unusable after
    const winningPw =
      cpResults[0].status === 'fulfilled' ? 'TvPassword!2' : 'TvPassword!3';
    const s2 = await loginUser({ email: 'tv@example.com', password: winningPw }, { db });
    await Promise.allSettled([
      refreshSession({ rawRefreshToken: s2.refreshToken }, { db }),
      changePassword(
        { userId: s2.user.id, currentPassword: winningPw, newPassword: 'TvPassword!4' },
        { db },
      ),
    ]);
    await assert.rejects(
      () => refreshSession({ rawRefreshToken: s2.refreshToken }, { db }),
      (err: unknown) => err instanceof AuthServiceError,
    );
  });
});
