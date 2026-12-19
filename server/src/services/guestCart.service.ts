import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { env } from '../config/env.js';
import { prisma as defaultPrisma } from '../config/prisma.js';
import { AppError } from '../middleware/errorHandler.js';
import {
  generateCsrfToken,
  generateGuestCartToken,
  hashCartCsrfSession,
  hashGuestCartToken,
} from '../utils/crypto.js';
import {
  assertComposableTransactionClient,
  runWithTransactionRetry,
} from '../utils/transactionRetry.js';

/**
 * Maximum number of guest cart token hashes retained per cart.
 *
 * Enforced as a PostgreSQL-serialized application-level invariant under the
 * session's `pg_advisory_xact_lock`. Issued tokens are never evicted before
 * parent cart expiration.
 *
 * Accepted Phase 4.3.4.2 limitation: if all 16 bootstrap responses are lost
 * before the browser receives any raw token, the browser cannot recover one
 * of those tokens because only SHA-256 hashes are stored, and a 17th
 * cookie-less issuance is rejected with 429 GUEST_TOKEN_LIMIT_EXCEEDED.
 */
export const MAX_GUEST_CART_TOKENS = 16;

const CART_CSRF_SESSION_ID_REGEX = /^[A-Za-z0-9_-]{16,128}$/;
const RAW_GUEST_TOKEN_REGEX = /^[A-Za-z0-9_-]{32,128}$/;

export interface GuestCartIdentity {
  id: string;
  currencyCode: string;
  currencyExponent: number;
  version: number;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface GuestCartBootstrapResult {
  cart: GuestCartIdentity;
  newRawGuestToken: string | null;
  isNewCart: boolean;
}

export interface GuestCartReadResolution {
  cart: GuestCartIdentity | null;
  shouldClearGuestCookie: boolean;
}

export interface CartCsrfSessionResult {
  cartCsrfSessionId: string;
  csrfToken: string;
}

export interface BootstrapGuestCartInput {
  cartCsrfSessionId: string;
  rawGuestToken?: string | null;
  ttlDays?: number;
}

export interface ReadGuestCartInput {
  cartCsrfSessionId?: string | null;
  rawGuestToken?: string | null;
}

interface SqlGuestCartRow {
  id: string;
  currency_code: string;
  currency_exponent: number;
  version: number;
  expires_at: Date;
  created_at: Date;
  updated_at: Date;
  is_expired?: boolean;
}

export function isValidCartCsrfSessionId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !value.includes('.') &&
    CART_CSRF_SESSION_ID_REGEX.test(value)
  );
}

export function isValidRawGuestToken(value: unknown): value is string {
  return typeof value === 'string' && RAW_GUEST_TOKEN_REGEX.test(value);
}

function toGuestCartIdentity(row: SqlGuestCartRow): GuestCartIdentity {
  return {
    id: row.id,
    currencyCode: row.currency_code,
    currencyExponent: row.currency_exponent,
    version: row.version,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function resolveStoreCurrencyInTx(
  tx: Prisma.TransactionClient,
): Promise<{ currencyCode: string; currencyExponent: number }> {
  const config = await tx.storeConfig.findUnique({
    where: { id: 'default' },
    select: {
      defaultCurrencyCode: true,
      defaultCurrencyExponent: true,
    },
  });

  const currencyCode = config?.defaultCurrencyCode ?? 'USD';
  const currencyExponent = config?.defaultCurrencyExponent ?? 2;

  if (
    !/^[A-Z]{3}$/.test(currencyCode) ||
    !Number.isInteger(currencyExponent) ||
    currencyExponent < 0 ||
    currencyExponent > 4
  ) {
    throw new AppError(500, 'INVALID_STORE_CONFIG', 'Invalid store currency configuration');
  }

  return { currencyCode, currencyExponent };
}

/**
 * Reuses a valid cart CSRF session identifier or issues a fresh UUIDv4,
 * returning an HMAC-signed `cart`-scoped CSRF token without creating a Cart row.
 */
export function issueCartCsrfSession(existingCookieValue?: unknown): CartCsrfSessionResult {
  const cartCsrfSessionId = isValidCartCsrfSessionId(existingCookieValue)
    ? existingCookieValue
    : randomUUID();
  const csrfToken = generateCsrfToken({
    scope: 'cart',
    subjectId: cartCsrfSessionId,
  });

  return { cartCsrfSessionId, csrfToken };
}

/**
 * Read-only guest cart identity lookup strictly bound to both `cartCsrfSessionId`
 * (`carts.csrf_session_hash`) and `rawGuestToken` (`carts.guest_token_hash` or
 * an active `guest_cart_tokens` row).
 */
export async function resolveGuestCartReadOnly(
  input: ReadGuestCartInput,
  db: PrismaClient = defaultPrisma,
): Promise<GuestCartReadResolution> {
  const hasRawToken = input.rawGuestToken !== undefined && input.rawGuestToken !== null && input.rawGuestToken !== '';

  if (!isValidCartCsrfSessionId(input.cartCsrfSessionId)) {
    return { cart: null, shouldClearGuestCookie: hasRawToken };
  }

  if (!isValidRawGuestToken(input.rawGuestToken)) {
    return { cart: null, shouldClearGuestCookie: hasRawToken };
  }

  const csrfSessionHash = hashCartCsrfSession(input.cartCsrfSessionId);
  const guestTokenHash = hashGuestCartToken(input.rawGuestToken);

  const rows = await db.$queryRaw<SqlGuestCartRow[]>`
    SELECT
      c.id::text AS id,
      c.currency_code,
      c.currency_exponent,
      c.version,
      c.expires_at,
      c.created_at,
      c.updated_at
    FROM carts c
    WHERE c.user_id IS NULL
      AND c.csrf_session_hash = ${csrfSessionHash}
      AND c.expires_at > clock_timestamp()
      AND (
        c.guest_token_hash = ${guestTokenHash}
        OR EXISTS (
          SELECT 1
          FROM guest_cart_tokens gct
          WHERE gct.cart_id = c.id
            AND gct.token_hash = ${guestTokenHash}
            AND gct.expires_at > clock_timestamp()
        )
      )
    LIMIT 1
  `;

  if (!rows[0]) {
    return { cart: null, shouldClearGuestCookie: true };
  }

  return {
    cart: toGuestCartIdentity(rows[0]),
    shouldClearGuestCookie: false,
  };
}

/**
 * Transaction-composable guest cart resolution and bootstrap.
 *
 * Sole permitted code path for inserting `guest_cart_tokens` rows:
 * 1. Acquires `pg_advisory_xact_lock` keyed by `cart_init:<csrfSessionHash>`.
 * 2. Resolves an existing valid `(csrfSessionHash, guestTokenHash)` pair if present.
 * 3. Otherwise locks/replaces expired cart for `csrfSessionHash`, enforces
 *    `MAX_GUEST_CART_TOKENS = 16`, and atomically persists the new token hash.
 */
export async function resolveOrBootstrapGuestCartInTx(
  tx: Prisma.TransactionClient,
  input: BootstrapGuestCartInput,
): Promise<GuestCartBootstrapResult> {
  assertComposableTransactionClient(tx);

  if (!isValidCartCsrfSessionId(input.cartCsrfSessionId)) {
    throw new AppError(403, 'CSRF_INVALID', 'Invalid cart CSRF session');
  }

  const ttlDays = input.ttlDays ?? env.GUEST_CART_TTL_DAYS;
  if (!Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > 90) {
    throw new RangeError('ttlDays must be an integer between 1 and 90');
  }

  const csrfSessionHash = hashCartCsrfSession(input.cartCsrfSessionId);
  const lockKey = `cart_init:${csrfSessionHash}`;

  // 1. Serialize all bootstrap/token operations for this CSRF session
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;

  // 2. Resolve existing valid guest token bound to this exact CSRF session
  if (isValidRawGuestToken(input.rawGuestToken)) {
    const presentedHash = hashGuestCartToken(input.rawGuestToken);
    const existingByToken = await tx.$queryRaw<SqlGuestCartRow[]>`
      SELECT
        c.id::text AS id,
        c.currency_code,
        c.currency_exponent,
        c.version,
        c.expires_at,
        c.created_at,
        c.updated_at
      FROM carts c
      WHERE c.user_id IS NULL
        AND c.csrf_session_hash = ${csrfSessionHash}
        AND c.expires_at > clock_timestamp()
        AND (
          c.guest_token_hash = ${presentedHash}
          OR EXISTS (
            SELECT 1
            FROM guest_cart_tokens gct
            WHERE gct.cart_id = c.id
              AND gct.token_hash = ${presentedHash}
              AND gct.expires_at > clock_timestamp()
          )
        )
      LIMIT 1
      FOR UPDATE OF c
    `;

    if (existingByToken[0]) {
      return {
        cart: toGuestCartIdentity(existingByToken[0]),
        newRawGuestToken: null,
        isNewCart: false,
      };
    }
  }

  // 3. Check for existing cart (active or expired) bound to this CSRF session
  const sessionCarts = await tx.$queryRaw<SqlGuestCartRow[]>`
    SELECT
      id::text AS id,
      currency_code,
      currency_exponent,
      version,
      expires_at,
      created_at,
      updated_at,
      (expires_at <= clock_timestamp()) AS is_expired
    FROM carts
    WHERE csrf_session_hash = ${csrfSessionHash}
    LIMIT 1
    FOR UPDATE
  `;

  let activeCart: SqlGuestCartRow | undefined = sessionCarts[0];
  if (activeCart?.is_expired) {
    await tx.$executeRaw`DELETE FROM carts WHERE id = ${activeCart.id}::uuid`;
    activeCart = undefined;
  }

  if (activeCart) {
    const countRows = await tx.$queryRaw<Array<{ token_count: number }>>`
      SELECT COUNT(*)::int AS token_count
      FROM guest_cart_tokens
      WHERE cart_id = ${activeCart.id}::uuid
    `;
    const tokenCount = countRows[0]?.token_count ?? 0;

    if (tokenCount >= MAX_GUEST_CART_TOKENS) {
      throw new AppError(
        429,
        'GUEST_TOKEN_LIMIT_EXCEEDED',
        'Maximum guest cart bootstrap tokens exceeded',
      );
    }

    const newRawGuestToken = generateGuestCartToken();
    const newHash = hashGuestCartToken(newRawGuestToken);

    const updatedRows = await tx.$queryRaw<SqlGuestCartRow[]>`
      UPDATE carts
      SET guest_token_hash = ${newHash},
          updated_at = clock_timestamp()
      WHERE id = ${activeCart.id}::uuid
      RETURNING
        id::text AS id,
        currency_code,
        currency_exponent,
        version,
        expires_at,
        created_at,
        updated_at
    `;

    await tx.$executeRaw`
      INSERT INTO guest_cart_tokens (id, cart_id, token_hash, expires_at)
      VALUES (gen_random_uuid(), ${activeCart.id}::uuid, ${newHash}, ${updatedRows[0].expires_at})
    `;

    return {
      cart: toGuestCartIdentity(updatedRows[0]),
      newRawGuestToken,
      isNewCart: false,
    };
  }

  // 4. Create new guest cart with authoritative StoreConfig currency snapshot
  const currency = await resolveStoreCurrencyInTx(tx);
  const newRawGuestToken = generateGuestCartToken();
  const newHash = hashGuestCartToken(newRawGuestToken);

  const insertedRows = await tx.$queryRaw<SqlGuestCartRow[]>`
    INSERT INTO carts (
      id,
      guest_token_hash,
      csrf_session_hash,
      currency_code,
      currency_exponent,
      version,
      expires_at,
      created_at,
      updated_at
    )
    VALUES (
      gen_random_uuid(),
      ${newHash},
      ${csrfSessionHash},
      ${currency.currencyCode},
      ${currency.currencyExponent},
      1,
      clock_timestamp() + make_interval(days => ${ttlDays}::int),
      clock_timestamp(),
      clock_timestamp()
    )
    RETURNING
      id::text AS id,
      currency_code,
      currency_exponent,
      version,
      expires_at,
      created_at,
      updated_at
  `;

  const createdCart = insertedRows[0];

  await tx.$executeRaw`
    INSERT INTO guest_cart_tokens (id, cart_id, token_hash, expires_at)
    VALUES (gen_random_uuid(), ${createdCart.id}::uuid, ${newHash}, ${createdCart.expires_at})
  `;

  return {
    cart: toGuestCartIdentity(createdCart),
    newRawGuestToken,
    isNewCart: true,
  };
}

/**
 * Transaction-owning wrapper for guest cart bootstrap with bounded P2034 retry.
 */
export async function bootstrapGuestCart(
  input: BootstrapGuestCartInput,
  db: PrismaClient = defaultPrisma,
): Promise<GuestCartBootstrapResult> {
  return runWithTransactionRetry(db, (tx) => resolveOrBootstrapGuestCartInTx(tx, input));
}
