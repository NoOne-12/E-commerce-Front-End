import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, type UserRole, type UserStatus } from '@prisma/client';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { isDatabaseUnavailableError, prisma as defaultPrisma } from '../config/prisma.js';
import { AppError } from '../middleware/errorHandler.js';
import {
  decryptRecoveryToken as defaultDecryptRecoveryToken,
  encryptRecoveryToken as defaultEncryptRecoveryToken,
  generateCsrfToken as defaultGenerateCsrfToken,
  generateOpaqueRefreshToken,
  hashPassword,
  hashRefreshToken,
  RecoveryCryptoError,
  signAccessToken as defaultSignAccessToken,
  verifyPassword,
} from '../utils/crypto.js';
import { AUTH_TX_OPTIONS, revokeUserSessions } from './session.service.js';

export class AuthServiceError extends AppError {
  public readonly clearRefreshCookie: boolean;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    clearRefreshCookie = false,
  ) {
    super(statusCode, code, message);
    this.name = 'AuthServiceError';
    this.clearRefreshCookie = clearRefreshCookie;
  }
}

export interface AuthUserView {
  id: string;
  email: string;
  fullName: string;
  phone: string | null;
  role: UserRole;
  status: UserStatus;
}

export interface AuthSessionResult {
  user: AuthUserView;
  accessToken: string;
  refreshToken: string;
  csrfToken: string;
}

export interface RefreshSessionResult {
  accessToken: string;
  refreshToken: string;
  csrfToken: string;
  recovered: boolean;
}

export interface AuthServiceDeps {
  db?: PrismaClient;
  signAccessToken?: typeof defaultSignAccessToken;
  generateCsrfToken?: typeof defaultGenerateCsrfToken;
  encryptRecoveryToken?: typeof defaultEncryptRecoveryToken;
  decryptRecoveryToken?: typeof defaultDecryptRecoveryToken;
  refreshTtlDays?: number;
  familyMaxLifetimeDays?: number;
  graceMs?: number;
  maxRotations?: number;
}

interface ResolvedDeps {
  db: PrismaClient;
  signAccessToken: typeof defaultSignAccessToken;
  generateCsrfToken: typeof defaultGenerateCsrfToken;
  encryptRecoveryToken: typeof defaultEncryptRecoveryToken;
  decryptRecoveryToken: typeof defaultDecryptRecoveryToken;
  refreshTtlDays: number;
  familyMaxLifetimeDays: number;
  graceMs: number;
  maxRotations: number;
}

function resolveDeps(deps: AuthServiceDeps = {}): ResolvedDeps {
  return {
    db: deps.db ?? defaultPrisma,
    signAccessToken: deps.signAccessToken ?? defaultSignAccessToken,
    generateCsrfToken: deps.generateCsrfToken ?? defaultGenerateCsrfToken,
    encryptRecoveryToken: deps.encryptRecoveryToken ?? defaultEncryptRecoveryToken,
    decryptRecoveryToken: deps.decryptRecoveryToken ?? defaultDecryptRecoveryToken,
    refreshTtlDays: deps.refreshTtlDays ?? env.REFRESH_TOKEN_TTL_DAYS,
    familyMaxLifetimeDays: deps.familyMaxLifetimeDays ?? env.REFRESH_FAMILY_MAX_LIFETIME_DAYS,
    graceMs: deps.graceMs ?? env.REFRESH_RECOVERY_GRACE_MS,
    maxRotations: deps.maxRotations ?? env.REFRESH_FAMILY_MAX_ROTATIONS,
  };
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

let dummyPasswordHashPromise: Promise<string> | undefined;

function getDummyPasswordHash(): Promise<string> {
  if (!dummyPasswordHashPromise) {
    dummyPasswordHashPromise = hashPassword('dummy-constant-time-verification-secret');
  }
  return dummyPasswordHashPromise;
}

function mapInfraError(err: unknown): never {
  if (err instanceof AppError) {
    throw err;
  }
  if (isDatabaseUnavailableError(err)) {
    throw new AuthServiceError(503, 'DATABASE_UNAVAILABLE', 'Database service unavailable', false);
  }
  throw err;
}

interface LockedUserForAuth {
  id: string;
  email: string;
  full_name: string;
  phone: string | null;
  password_hash: string;
  role: UserRole;
  status: UserStatus;
  token_version: number;
}

interface LockedRefreshRow {
  id: string;
  user_id: string;
  token_hash: string;
  family_id: string;
  token_version: number;
  rotation_count: number;
  replaced_by_token_id: string | null;
  encrypted_replacement_token: string | null;
  grace_period_expires_at: Date | null;
  revoked_at: Date | null;
  revoked_reason: string | null;
  is_expired: boolean;
  is_family_expired: boolean;
  within_grace: boolean;
}

function toUserView(row: LockedUserForAuth): AuthUserView {
  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    phone: row.phone,
    role: row.role,
    status: row.status,
  };
}

async function revokeFamilyTokens(
  tx: Prisma.TransactionClient,
  familyId: string,
  reason: string,
): Promise<void> {
  await tx.$executeRaw`
    UPDATE refresh_tokens
    SET
      revoked_at = COALESCE(revoked_at, clock_timestamp()),
      revoked_reason = COALESCE(revoked_reason, ${reason}),
      encrypted_replacement_token = NULL
    WHERE family_id = ${familyId}::uuid
  `;
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (err.code === 'P2002') return true;
  if (err.code === 'P2010') {
    const meta = err.meta as { code?: string } | undefined;
    return meta?.code === '23505';
  }
  return false;
}

// ============================================================================
// 1. Registration
// ============================================================================

export async function registerUser(
  input: {
    email: string;
    password: string;
    fullName: string;
    phone?: string;
    userAgent?: string;
    ipAddress?: string;
  },
  deps?: AuthServiceDeps,
): Promise<AuthSessionResult> {
  const d = resolveDeps(deps);
  const email = normalizeEmail(input.email);
  const passwordHash = await hashPassword(input.password);

  try {
    return await d.db.$transaction(async (tx) => {
      const userId = randomUUID();
      const familyId = randomUUID();
      const tokenId = randomUUID();
      const rawRefreshToken = generateOpaqueRefreshToken();
      const tokenHash = hashRefreshToken(rawRefreshToken);

      const insertedUsers = await tx.$queryRaw<LockedUserForAuth[]>`
        INSERT INTO users (id, email, password_hash, full_name, phone, role, status, token_version, created_at, updated_at)
        VALUES (
          ${userId}::uuid,
          ${email},
          ${passwordHash},
          ${input.fullName.trim()},
          ${input.phone?.trim() ?? null},
          'CUSTOMER'::"UserRole",
          'ACTIVE'::"UserStatus",
          1,
          clock_timestamp(),
          clock_timestamp()
        )
        RETURNING id, email, full_name, phone, password_hash, role, status, token_version
      `;

      const user = insertedUsers[0];

      await tx.$executeRaw`
        INSERT INTO refresh_tokens (
          id, user_id, token_hash, family_id, token_version, rotation_count,
          expires_at, family_expires_at, user_agent, ip_address, created_at
        )
        VALUES (
          ${tokenId}::uuid,
          ${user.id}::uuid,
          ${tokenHash},
          ${familyId}::uuid,
          ${user.token_version},
          0,
          LEAST(
            clock_timestamp() + make_interval(days => ${d.refreshTtlDays}::int),
            clock_timestamp() + make_interval(days => ${d.familyMaxLifetimeDays}::int)
          ),
          clock_timestamp() + make_interval(days => ${d.familyMaxLifetimeDays}::int),
          ${input.userAgent ?? null},
          ${input.ipAddress ?? null},
          clock_timestamp()
        )
      `;

      const accessToken = await d.signAccessToken({
        userId: user.id,
        role: user.role,
        tokenVersion: user.token_version,
      });
      const csrfToken = d.generateCsrfToken({ scope: 'fam', subjectId: familyId });

      return {
        user: toUserView(user),
        accessToken,
        refreshToken: rawRefreshToken,
        csrfToken,
      };
    }, AUTH_TX_OPTIONS);
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw new AuthServiceError(
        409,
        'REGISTRATION_FAILED',
        'Unable to complete registration with the provided details',
        false,
      );
    }
    mapInfraError(err);
  }
}

// ============================================================================
// 2. Login
// ============================================================================

export async function loginUser(
  input: {
    email: string;
    password: string;
    userAgent?: string;
    ipAddress?: string;
  },
  deps?: AuthServiceDeps,
): Promise<AuthSessionResult> {
  const d = resolveDeps(deps);
  const email = normalizeEmail(input.email);

  let candidate: LockedUserForAuth | undefined;
  try {
    const rows = await d.db.$queryRaw<LockedUserForAuth[]>`
      SELECT id, email, full_name, phone, password_hash, role, status, token_version
      FROM users
      WHERE LOWER(email) = ${email}
      LIMIT 1
    `;
    candidate = rows[0];
  } catch (err) {
    mapInfraError(err);
  }

  if (!candidate) {
    const dummyHash = await getDummyPasswordHash();
    await verifyPassword(dummyHash, input.password);
    throw new AuthServiceError(401, 'INVALID_CREDENTIALS', 'Invalid email or password', false);
  }

  const passwordValid = await verifyPassword(candidate.password_hash, input.password);
  if (!passwordValid) {
    throw new AuthServiceError(401, 'INVALID_CREDENTIALS', 'Invalid email or password', false);
  }

  if (candidate.status !== 'ACTIVE') {
    throw new AuthServiceError(403, 'ACCOUNT_DISABLED', 'Account is disabled', false);
  }

  try {
    const outcome = await d.db.$transaction(
      async (tx): Promise<
        { ok: true; session: AuthSessionResult } | { ok: false; error: AuthServiceError }
      > => {
        const lockedUsers = await tx.$queryRaw<LockedUserForAuth[]>`
          SELECT id, email, full_name, phone, password_hash, role, status, token_version
          FROM users
          WHERE id = ${candidate.id}::uuid
          FOR UPDATE
        `;

        const lockedUser = lockedUsers[0];
        if (!lockedUser || lockedUser.status !== 'ACTIVE') {
          return {
            ok: false,
            error: new AuthServiceError(403, 'ACCOUNT_DISABLED', 'Account is disabled', false),
          };
        }

        if (lockedUser.password_hash !== candidate.password_hash) {
          return {
            ok: false,
            error: new AuthServiceError(
              401,
              'INVALID_CREDENTIALS',
              'Invalid email or password',
              false,
            ),
          };
        }

        await tx.$executeRaw`
          UPDATE users
          SET last_login_at = clock_timestamp(),
              updated_at = clock_timestamp()
          WHERE id = ${lockedUser.id}::uuid
        `;

        const familyId = randomUUID();
        const tokenId = randomUUID();
        const rawRefreshToken = generateOpaqueRefreshToken();
        const tokenHash = hashRefreshToken(rawRefreshToken);

        await tx.$executeRaw`
          INSERT INTO refresh_tokens (
            id, user_id, token_hash, family_id, token_version, rotation_count,
            expires_at, family_expires_at, user_agent, ip_address, created_at
          )
          VALUES (
            ${tokenId}::uuid,
            ${lockedUser.id}::uuid,
            ${tokenHash},
            ${familyId}::uuid,
            ${lockedUser.token_version},
            0,
            LEAST(
              clock_timestamp() + make_interval(days => ${d.refreshTtlDays}::int),
              clock_timestamp() + make_interval(days => ${d.familyMaxLifetimeDays}::int)
            ),
            clock_timestamp() + make_interval(days => ${d.familyMaxLifetimeDays}::int),
            ${input.userAgent ?? null},
            ${input.ipAddress ?? null},
            clock_timestamp()
          )
        `;

        const accessToken = await d.signAccessToken({
          userId: lockedUser.id,
          role: lockedUser.role,
          tokenVersion: lockedUser.token_version,
        });
        const csrfToken = d.generateCsrfToken({ scope: 'fam', subjectId: familyId });

        return {
          ok: true,
          session: {
            user: toUserView(lockedUser),
            accessToken,
            refreshToken: rawRefreshToken,
            csrfToken,
          },
        };
      },
      AUTH_TX_OPTIONS,
    );

    if (!outcome.ok) {
      throw outcome.error;
    }
    return outcome.session;
  } catch (err) {
    mapInfraError(err);
  }
}

// ============================================================================
// 3. Refresh Token Rotation & Recovery State Machine
// ============================================================================

export async function refreshSession(
  input: {
    rawRefreshToken: string;
    userAgent?: string;
    ipAddress?: string;
  },
  deps?: AuthServiceDeps,
): Promise<RefreshSessionResult> {
  const d = resolveDeps(deps);
  if (!input.rawRefreshToken) {
    throw new AuthServiceError(401, 'REFRESH_INVALID', 'Invalid refresh token', true);
  }

  const presentedHash = hashRefreshToken(input.rawRefreshToken);

  let lookupRow: { user_id: string; family_id: string } | undefined;
  try {
    const rows = await d.db.$queryRaw<Array<{ user_id: string; family_id: string }>>`
      SELECT user_id, family_id
      FROM refresh_tokens
      WHERE token_hash = ${presentedHash}
      LIMIT 1
    `;
    lookupRow = rows[0];
  } catch (err) {
    mapInfraError(err);
  }

  if (!lookupRow) {
    throw new AuthServiceError(401, 'REFRESH_INVALID', 'Invalid refresh token', true);
  }

  try {
    const outcome = await d.db.$transaction(
      async (tx): Promise<
        { ok: true; result: RefreshSessionResult } | { ok: false; error: AuthServiceError }
      > => {
        // Canonical lock 1: users row
        const users = await tx.$queryRaw<LockedUserForAuth[]>`
          SELECT id, email, full_name, phone, password_hash, role, status, token_version
          FROM users
          WHERE id = ${lookupRow.user_id}::uuid
          FOR UPDATE
        `;
        const user = users[0];

        // Canonical lock 2: all family rows ordered by id ASC
        const familyRows = await tx.$queryRaw<LockedRefreshRow[]>`
          SELECT
            id,
            user_id,
            token_hash,
            family_id,
            token_version,
            rotation_count,
            replaced_by_token_id,
            encrypted_replacement_token,
            grace_period_expires_at,
            revoked_at,
            revoked_reason,
            (expires_at <= clock_timestamp()) AS is_expired,
            (family_expires_at <= clock_timestamp()) AS is_family_expired,
            (grace_period_expires_at IS NOT NULL AND clock_timestamp() <= grace_period_expires_at) AS within_grace
          FROM refresh_tokens
          WHERE family_id = ${lookupRow.family_id}::uuid
          ORDER BY id ASC
          FOR UPDATE
        `;

        const t1 = familyRows.find((r) => r.token_hash === presentedHash);
        if (!t1) {
          return {
            ok: false,
            error: new AuthServiceError(401, 'REFRESH_INVALID', 'Invalid refresh token', true),
          };
        }

        // Branch 1: Already revoked
        if (t1.revoked_at !== null) {
          return {
            ok: false,
            error: new AuthServiceError(401, 'REFRESH_REVOKED', 'Refresh token has been revoked', true),
          };
        }

        // Branch 2: Inactive user
        if (!user || user.status !== 'ACTIVE') {
          await revokeFamilyTokens(tx, t1.family_id, 'USER_INACTIVE');
          return {
            ok: false,
            error: new AuthServiceError(401, 'ACCOUNT_DISABLED', 'Account is disabled', true),
          };
        }

        // Branch 3: tokenVersion mismatch
        if (t1.token_version !== user.token_version) {
          await revokeFamilyTokens(tx, t1.family_id, 'TOKEN_VERSION_MISMATCH');
          return {
            ok: false,
            error: new AuthServiceError(401, 'TOKEN_REVOKED', 'Session has been revoked', true),
          };
        }

        // Branch 4: Family absolute expiration (applies to both rotation and recovery)
        if (t1.is_family_expired) {
          await revokeFamilyTokens(tx, t1.family_id, 'FAMILY_EXPIRED');
          return {
            ok: false,
            error: new AuthServiceError(401, 'REFRESH_EXPIRED', 'Session family has expired', true),
          };
        }

        // Unrotated token branches
        if (t1.replaced_by_token_id === null) {
          // Branch 5: Expired unrotated token
          if (t1.is_expired) {
            await tx.$executeRaw`
              UPDATE refresh_tokens
              SET revoked_at = clock_timestamp(),
                  revoked_reason = 'EXPIRED',
                  encrypted_replacement_token = NULL
              WHERE id = ${t1.id}::uuid
            `;
            return {
              ok: false,
              error: new AuthServiceError(401, 'REFRESH_EXPIRED', 'Refresh token has expired', true),
            };
          }

          // Branch 6: Rotation limit reached
          if (t1.rotation_count >= d.maxRotations) {
            await revokeFamilyTokens(tx, t1.family_id, 'FAMILY_ROTATION_LIMIT');
            return {
              ok: false,
              error: new AuthServiceError(
                401,
                'SESSION_ROTATION_LIMIT',
                'Session rotation limit reached',
                true,
              ),
            };
          }

          // Branch 7: Active unrotated token -> normal T1 -> T2 rotation
          const rawT2 = generateOpaqueRefreshToken();
          const t2Id = randomUUID();
          const t2Hash = hashRefreshToken(rawT2);
          const encryptedT2 = d.encryptRecoveryToken(rawT2, {
            tokenId: t1.id,
            familyId: t1.family_id,
          });
          const graceSeconds = d.graceMs / 1000;

          await tx.$executeRaw`
            INSERT INTO refresh_tokens (
              id, user_id, token_hash, family_id, token_version, rotation_count,
              expires_at, family_expires_at, user_agent, ip_address, created_at
            )
            SELECT
              ${t2Id}::uuid,
              ${user.id}::uuid,
              ${t2Hash},
              ${t1.family_id}::uuid,
              ${user.token_version},
              ${t1.rotation_count + 1},
              LEAST(clock_timestamp() + make_interval(days => ${d.refreshTtlDays}::int), family_expires_at),
              family_expires_at,
              ${input.userAgent ?? null},
              ${input.ipAddress ?? null},
              clock_timestamp()
            FROM refresh_tokens
            WHERE id = ${t1.id}::uuid
          `;

          await tx.$executeRaw`
            UPDATE refresh_tokens
            SET
              replaced_by_token_id = ${t2Id}::uuid,
              encrypted_replacement_token = ${encryptedT2},
              grace_period_expires_at = clock_timestamp() + make_interval(secs => ${graceSeconds})
            WHERE id = ${t1.id}::uuid
          `;

          // Atomic predecessor recovery-secret erasure (T0 -> T1)
          await tx.$executeRaw`
            UPDATE refresh_tokens
            SET encrypted_replacement_token = NULL
            WHERE family_id = ${t1.family_id}::uuid
              AND replaced_by_token_id = ${t1.id}::uuid
          `;

          const accessToken = await d.signAccessToken({
            userId: user.id,
            role: user.role,
            tokenVersion: user.token_version,
          });
          const csrfToken = d.generateCsrfToken({ scope: 'fam', subjectId: t1.family_id });

          return {
            ok: true,
            result: {
              accessToken,
              refreshToken: rawT2,
              csrfToken,
              recovered: false,
            },
          };
        }

        // Already rotated token branches (replaced_by_token_id IS NOT NULL)
        // Branch 8: Inconsistent state — rotated with NULL grace_period_expires_at
        if (t1.grace_period_expires_at === null) {
          logger.error('Inconsistent refresh token state: missing grace_period_expires_at', {
            tokenId: t1.id,
            familyId: t1.family_id,
          });
          await revokeFamilyTokens(tx, t1.family_id, 'INCONSISTENT_RECOVERY_STATE');
          return {
            ok: false,
            error: new AuthServiceError(401, 'REFRESH_REVOKED', 'Refresh token has been revoked', true),
          };
        }

        // Branch 9: Replayed after grace expiration -> reuse detected
        if (!t1.within_grace) {
          await revokeFamilyTokens(tx, t1.family_id, 'TOKEN_REUSE_DETECTED');
          return {
            ok: false,
            error: new AuthServiceError(
              401,
              'REFRESH_REUSE_DETECTED',
              'Refresh token reuse detected',
              true,
            ),
          };
        }

        // Branch 10: Within grace period, but T2 was already rotated to T3 (secret erased)
        if (t1.encrypted_replacement_token === null) {
          return {
            ok: false,
            error: new AuthServiceError(
              409,
              'REFRESH_SUPERSEDED',
              'Refresh token has already been superseded',
              false,
            ),
          };
        }

        // Branch 11: Within grace period with encrypted replacement -> recover T2
        let recoveredRawT2: string;
        try {
          recoveredRawT2 = d.decryptRecoveryToken(t1.encrypted_replacement_token, {
            tokenId: t1.id,
            familyId: t1.family_id,
          });
        } catch (cryptoErr) {
          if (cryptoErr instanceof RecoveryCryptoError) {
            if (
              cryptoErr.code === 'UNKNOWN_KEY_ID' ||
              cryptoErr.code === 'UNSUPPORTED_ENVELOPE'
            ) {
              logger.error('Recovery key version unavailable', {
                tokenId: t1.id,
                familyId: t1.family_id,
                code: cryptoErr.code,
              });
              return {
                ok: false,
                error: new AuthServiceError(
                  503,
                  'RECOVERY_UNAVAILABLE',
                  'Refresh recovery key unavailable',
                  false,
                ),
              };
            }

            logger.error('Recovery ciphertext authentication failed', {
              tokenId: t1.id,
              familyId: t1.family_id,
              code: cryptoErr.code,
            });
            await revokeFamilyTokens(tx, t1.family_id, 'RECOVERY_DECRYPTION_FAILED');
            return {
              ok: false,
              error: new AuthServiceError(
                401,
                'REFRESH_REVOKED',
                'Refresh token has been revoked',
                true,
              ),
            };
          }
          throw cryptoErr;
        }

        const accessToken = await d.signAccessToken({
          userId: user.id,
          role: user.role,
          tokenVersion: user.token_version,
        });
        const csrfToken = d.generateCsrfToken({ scope: 'fam', subjectId: t1.family_id });

        return {
          ok: true,
          result: {
            accessToken,
            refreshToken: recoveredRawT2,
            csrfToken,
            recovered: true,
          },
        };
      },
      AUTH_TX_OPTIONS,
    );

    if (!outcome.ok) {
      throw outcome.error;
    }
    return outcome.result;
  } catch (err) {
    mapInfraError(err);
  }
}

// ============================================================================
// 4. Logout
// ============================================================================

export async function logoutSession(
  rawRefreshToken: string | undefined,
  deps?: AuthServiceDeps,
): Promise<{ loggedOut: true; revokedFamily: boolean }> {
  const d = resolveDeps(deps);
  if (!rawRefreshToken || rawRefreshToken.trim().length === 0) {
    return { loggedOut: true, revokedFamily: false };
  }

  const presentedHash = hashRefreshToken(rawRefreshToken);

  let lookupRow: { user_id: string; family_id: string } | undefined;
  try {
    const rows = await d.db.$queryRaw<Array<{ user_id: string; family_id: string }>>`
      SELECT user_id, family_id
      FROM refresh_tokens
      WHERE token_hash = ${presentedHash}
      LIMIT 1
    `;
    lookupRow = rows[0];
  } catch (err) {
    mapInfraError(err);
  }

  if (!lookupRow) {
    return { loggedOut: true, revokedFamily: false };
  }

  try {
    const revokedFamily = await d.db.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id
        FROM users
        WHERE id = ${lookupRow.user_id}::uuid
        FOR UPDATE
      `;

      const familyRows = await tx.$queryRaw<Array<{ id: string; revoked_at: Date | null }>>`
        SELECT id, revoked_at
        FROM refresh_tokens
        WHERE family_id = ${lookupRow.family_id}::uuid
        ORDER BY id ASC
        FOR UPDATE
      `;

      const hasActive = familyRows.some((r) => r.revoked_at === null);
      await revokeFamilyTokens(tx, lookupRow.family_id, 'LOGOUT');
      return hasActive;
    }, AUTH_TX_OPTIONS);

    return { loggedOut: true, revokedFamily };
  } catch (err) {
    mapInfraError(err);
  }
}

// ============================================================================
// 5. Password Change
// ============================================================================

export async function changePassword(
  input: {
    userId: string;
    currentPassword: string;
    newPassword: string;
  },
  deps?: AuthServiceDeps,
): Promise<{ passwordChanged: true; tokenVersion: number; revokedSessions: number }> {
  const d = resolveDeps(deps);

  let existing: LockedUserForAuth | undefined;
  try {
    const rows = await d.db.$queryRaw<LockedUserForAuth[]>`
      SELECT id, email, full_name, phone, password_hash, role, status, token_version
      FROM users
      WHERE id = ${input.userId}::uuid
      LIMIT 1
    `;
    existing = rows[0];
  } catch (err) {
    mapInfraError(err);
  }

  if (!existing || existing.status !== 'ACTIVE') {
    throw new AuthServiceError(401, 'ACCOUNT_DISABLED', 'Account is disabled', true);
  }

  const currentValid = await verifyPassword(existing.password_hash, input.currentPassword);
  if (!currentValid) {
    throw new AuthServiceError(
      401,
      'INVALID_CURRENT_PASSWORD',
      'Current password is incorrect',
      false,
    );
  }

  const newPasswordHash = await hashPassword(input.newPassword);

  try {
    const outcome = await d.db.$transaction(
      async (tx): Promise<
        | { ok: true; tokenVersion: number; revokedSessions: number }
        | { ok: false; error: AuthServiceError }
      > => {
        const lockedUsers = await tx.$queryRaw<LockedUserForAuth[]>`
          SELECT id, email, full_name, phone, password_hash, role, status, token_version
          FROM users
          WHERE id = ${input.userId}::uuid
          FOR UPDATE
        `;
        const lockedUser = lockedUsers[0];

        if (!lockedUser || lockedUser.status !== 'ACTIVE') {
          return {
            ok: false,
            error: new AuthServiceError(401, 'ACCOUNT_DISABLED', 'Account is disabled', true),
          };
        }

        if (lockedUser.password_hash !== existing.password_hash) {
          return {
            ok: false,
            error: new AuthServiceError(
              409,
              'CONFLICT',
              'Password was changed concurrently; please retry',
              false,
            ),
          };
        }

        await tx.$executeRaw`
          UPDATE users
          SET password_hash = ${newPasswordHash},
              updated_at = clock_timestamp()
          WHERE id = ${lockedUser.id}::uuid
        `;

        const revoked = await revokeUserSessions(tx, lockedUser.id, 'PASSWORD_CHANGED');

        return {
          ok: true,
          tokenVersion: revoked.tokenVersion,
          revokedSessions: revoked.revokedCount,
        };
      },
      AUTH_TX_OPTIONS,
    );

    if (!outcome.ok) {
      throw outcome.error;
    }

    return {
      passwordChanged: true,
      tokenVersion: outcome.tokenVersion,
      revokedSessions: outcome.revokedSessions,
    };
  } catch (err) {
    mapInfraError(err);
  }
}

// ============================================================================
// 6. Profile Lookup
// ============================================================================

export async function getUserProfile(
  userId: string,
  deps?: AuthServiceDeps,
): Promise<AuthUserView> {
  const d = resolveDeps(deps);
  try {
    const rows = await d.db.$queryRaw<LockedUserForAuth[]>`
      SELECT id, email, full_name, phone, password_hash, role, status, token_version
      FROM users
      WHERE id = ${userId}::uuid
      LIMIT 1
    `;
    const user = rows[0];
    if (!user || user.status !== 'ACTIVE') {
      throw new AuthServiceError(401, 'ACCOUNT_DISABLED', 'Account is disabled', true);
    }
    return toUserView(user);
  } catch (err) {
    mapInfraError(err);
  }
}
