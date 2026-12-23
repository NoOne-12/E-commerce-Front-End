import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { env } from '../config/env.js';
import { prisma as defaultPrisma } from '../config/prisma.js';
import { AppError } from '../middleware/errorHandler.js';
import {
  buildEmptyCartDto,
  calculateCartLineTotalMinor,
  calculateCartSubtotalMinor,
  type CartDto,
  type CartItemDto,
  type CartItemUnavailableReason,
  createAddCartItemBodySchema,
  createUpdateCartItemBodySchema,
} from '../utils/cartValidation.js';
import {
  generateCsrfToken,
  generateGuestCartToken,
  hashCartCsrfSession,
  hashGuestCartToken,
} from '../utils/crypto.js';
import { serializeMinorUnits } from '../utils/money.js';
import { isVariantInStock, selectPrimaryImage } from '../utils/publicCatalogValidation.js';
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
  client: Prisma.TransactionClient | PrismaClient,
): Promise<{ currencyCode: string; currencyExponent: number }> {
  const config = await client.storeConfig.findUnique({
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

export class GuestCartNotFoundError extends AppError {
  public readonly shouldClearGuestCookie: boolean;

  constructor(shouldClearGuestCookie: boolean) {
    super(404, 'CART_ITEM_NOT_FOUND', 'Cart item not found');
    this.shouldClearGuestCookie = shouldClearGuestCookie;
  }
}

export interface GetGuestCartResult {
  cart: CartDto;
  shouldClearGuestCookie: boolean;
}

export interface AddGuestCartItemInput {
  cartCsrfSessionId: string;
  rawGuestToken?: string | null;
  variantId: string;
  quantity: number;
  ttlDays?: number;
}

export interface AddGuestCartItemResult {
  statusCode: number;
  cart: CartDto;
  newRawGuestToken: string | null;
}

export interface UpdateGuestCartItemInput {
  cartCsrfSessionId: string;
  rawGuestToken?: string | null;
  itemId: string;
  quantity: number;
  expectedVersion: number;
}

export interface DeleteGuestCartItemInput {
  cartCsrfSessionId: string;
  rawGuestToken?: string | null;
  itemId: string;
  expectedVersion: number;
}

interface SqlCartItemRow {
  id: string;
  cart_id: string;
  product_id: string;
  variant_id: string | null;
  quantity: number;
  unit_price_minor: bigint;
  currency_code: string;
  currency_exponent: number;
}

interface SqlLockedVariantRow {
  id: string;
  product_id: string;
  price_minor: bigint;
  currency_code: string;
  currency_exponent: number;
  stock_quantity: number;
  reserved_quantity: number;
  is_active: boolean;
}

interface SqlLockedProductRow {
  id: string;
  category_id: string;
  is_active: boolean;
}

interface SqlLockedCategoryRow {
  id: string;
  is_active: boolean;
}

/**
 * Projects a guest cart row and its items into a public `CartDto`.
 * Never exposes raw guest tokens, token hashes, CSRF session hashes, or internal stock counts.
 */
export async function projectGuestCartDto(
  client: Prisma.TransactionClient | PrismaClient,
  cartRow: GuestCartIdentity,
): Promise<CartDto> {
  const items = await client.cartItem.findMany({
    where: { cartId: cartRow.id },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      productId: true,
      variantId: true,
      quantity: true,
      unitPriceMinor: true,
      product: {
        select: {
          id: true,
          name: true,
          slug: true,
          isActive: true,
          categoryId: true,
          images: {
            where: {
              OR: [{ variantId: null }, { variant: { isActive: true } }],
            },
            orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }, { id: 'asc' }],
            select: {
              id: true,
              variantId: true,
              url: true,
              altText: true,
              sortOrder: true,
              isPrimary: true,
            },
          },
        },
      },
      variant: {
        select: {
          id: true,
          title: true,
          sku: true,
          priceMinor: true,
          stockQuantity: true,
          reservedQuantity: true,
          isActive: true,
        },
      },
    },
  });

  const activeCategoryRows = await client.$queryRaw<Array<{ id: string }>>`
    WITH RECURSIVE active_tree AS (
      SELECT c.id, ARRAY[c.id] AS path
      FROM categories c
      WHERE c.parent_id IS NULL AND c.is_active = true
      UNION ALL
      SELECT c.id, at.path || c.id
      FROM categories c
      INNER JOIN active_tree at ON c.parent_id = at.id
      WHERE c.is_active = true AND NOT (c.id = ANY(at.path))
    )
    SELECT id::text AS id FROM active_tree
  `;
  const activeCategoryIds = new Set(activeCategoryRows.map((r) => r.id));

  let itemCount = 0;
  let hasUnavailableItems = false;
  let hasPriceChanges = false;
  const lineTotals: bigint[] = [];

  const projectedItems: CartItemDto[] = items.map((item) => {
    itemCount += item.quantity;
    const lineTotal = calculateCartLineTotalMinor(item.unitPriceMinor, item.quantity);
    lineTotals.push(lineTotal);

    const eligibleImages = item.product.images.filter(
      (img) => img.variantId === null || img.variantId === item.variantId,
    );
    const primaryImage = selectPrimaryImage(eligibleImages);

    let available = false;
    let availableQuantity = 0;
    let unavailableReason: CartItemUnavailableReason | null = null;
    let currentUnitPriceMinor: string | null = null;
    let priceChanged = false;

    if (!item.variantId || !item.variant) {
      unavailableReason = 'UNSUPPORTED_LEGACY_ITEM';
      hasUnavailableItems = true;
    } else {
      currentUnitPriceMinor = serializeMinorUnits(item.variant.priceMinor);
      priceChanged = item.variant.priceMinor !== item.unitPriceMinor;
      if (priceChanged) {
        hasPriceChanges = true;
      }

      const categoryActive = activeCategoryIds.has(item.product.categoryId);
      if (!categoryActive || !item.product.isActive || !item.variant.isActive) {
        unavailableReason = !categoryActive ? 'ARCHIVED' : 'INACTIVE';
        hasUnavailableItems = true;
      } else {
        availableQuantity = Math.max(
          0,
          item.variant.stockQuantity - item.variant.reservedQuantity,
        );
        if (!isVariantInStock(item.variant.stockQuantity, item.variant.reservedQuantity)) {
          unavailableReason = 'OUT_OF_STOCK';
          hasUnavailableItems = true;
        } else {
          available = item.quantity <= availableQuantity;
          if (!available) {
            unavailableReason = 'OUT_OF_STOCK';
            hasUnavailableItems = true;
          }
        }
      }
    }

    return {
      id: item.id,
      productId: item.productId,
      variantId: item.variantId,
      productName: item.product.name,
      productSlug: item.product.slug,
      variantTitle: item.variant?.title ?? null,
      sku: item.variant?.sku ?? null,
      primaryImageUrl: primaryImage?.url ?? null,
      quantity: item.quantity,
      unitPriceMinor: serializeMinorUnits(item.unitPriceMinor),
      currentUnitPriceMinor,
      priceChanged,
      lineTotalMinor: serializeMinorUnits(lineTotal),
      available,
      availableQuantity,
      unavailableReason,
    };
  });

  const subtotalMinor = calculateCartSubtotalMinor(lineTotals);

  return {
    id: cartRow.id,
    ownership: 'GUEST',
    version: cartRow.version,
    currencyCode: cartRow.currencyCode,
    currencyExponent: cartRow.currencyExponent,
    itemCount,
    distinctItemCount: projectedItems.length,
    subtotalMinor: serializeMinorUnits(subtotalMinor),
    hasUnavailableItems,
    hasPriceChanges,
    checkoutEligible: projectedItems.length > 0 && !hasUnavailableItems,
    items: projectedItems,
    expiresAt: cartRow.expiresAt.toISOString(),
    updatedAt: cartRow.updatedAt.toISOString(),
  };
}

/**
 * Acquires shared catalog locks in exact canonical order after cart/item locks:
 *   1. `categories_hierarchy` shared advisory lock
 *   2. `categories` (`ORDER BY id ASC FOR SHARE`)
 *   3. `products` (`ORDER BY id ASC FOR SHARE`)
 *   4. `product_variants` (`ORDER BY id ASC FOR SHARE`)
 */
async function lockAndValidateSellableVariant(
  tx: Prisma.TransactionClient,
  variantId: string,
): Promise<SqlLockedVariantRow> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('categories_hierarchy'))`;

  const targetMeta = await tx.$queryRaw<Array<{ product_id: string; category_id: string }>>`
    SELECT pv.product_id::text AS product_id, p.category_id::text AS category_id
    FROM product_variants pv
    INNER JOIN products p ON p.id = pv.product_id
    WHERE pv.id = ${variantId}::uuid
    LIMIT 1
  `;

  if (!targetMeta[0]) {
    throw new AppError(404, 'VARIANT_NOT_FOUND', `Product variant ${variantId} not found`);
  }

  const { product_id: productId, category_id: leafCategoryId } = targetMeta[0];

  const ancestorRows = await tx.$queryRaw<Array<{ id: string }>>`
    WITH RECURSIVE ancestors AS (
      SELECT id, parent_id, ARRAY[id] AS path
      FROM categories
      WHERE id = ${leafCategoryId}::uuid
      UNION ALL
      SELECT c.id, c.parent_id, a.path || c.id
      FROM categories c
      INNER JOIN ancestors a ON a.parent_id = c.id
      WHERE NOT (c.id = ANY(a.path))
    )
    SELECT id::text AS id FROM ancestors
  `;

  if (ancestorRows.length === 0) {
    throw new AppError(409, 'ITEM_UNAVAILABLE', 'Product category is unavailable');
  }

  const categoryIds = ancestorRows.map((r) => r.id).sort();
  const lockedCategories = await tx.$queryRaw<SqlLockedCategoryRow[]>`
    SELECT id::text AS id, is_active
    FROM categories
    WHERE id IN (${Prisma.join(categoryIds.map((id) => Prisma.sql`${id}::uuid`))})
    ORDER BY id ASC
    FOR SHARE
  `;

  if (lockedCategories.length !== categoryIds.length || lockedCategories.some((c) => !c.is_active)) {
    throw new AppError(409, 'ITEM_UNAVAILABLE', 'Product category is inactive or archived');
  }

  const lockedProducts = await tx.$queryRaw<SqlLockedProductRow[]>`
    SELECT id::text AS id, category_id::text AS category_id, is_active
    FROM products
    WHERE id = ${productId}::uuid
    ORDER BY id ASC
    FOR SHARE
  `;

  if (!lockedProducts[0] || !lockedProducts[0].is_active) {
    throw new AppError(409, 'ITEM_UNAVAILABLE', 'Product is inactive or archived');
  }

  const lockedVariants = await tx.$queryRaw<SqlLockedVariantRow[]>`
    SELECT
      id::text AS id,
      product_id::text AS product_id,
      price_minor,
      currency_code,
      currency_exponent,
      stock_quantity,
      reserved_quantity,
      is_active
    FROM product_variants
    WHERE id = ${variantId}::uuid
    ORDER BY id ASC
    FOR SHARE
  `;

  const variant = lockedVariants[0];
  if (!variant) {
    throw new AppError(404, 'VARIANT_NOT_FOUND', `Product variant ${variantId} not found`);
  }
  if (!variant.is_active) {
    throw new AppError(409, 'ITEM_UNAVAILABLE', 'Product variant is inactive or archived');
  }

  return variant;
}

async function lockActiveGuestCartInTx(
  tx: Prisma.TransactionClient,
  cartCsrfSessionId: string,
  rawGuestToken: string | null | undefined,
): Promise<GuestCartIdentity> {
  if (!isValidCartCsrfSessionId(cartCsrfSessionId)) {
    throw new AppError(403, 'CSRF_INVALID', 'Invalid cart CSRF session');
  }

  const hasRawToken =
    rawGuestToken !== undefined && rawGuestToken !== null && rawGuestToken !== '';

  if (!isValidRawGuestToken(rawGuestToken)) {
    throw new GuestCartNotFoundError(hasRawToken);
  }

  const csrfSessionHash = hashCartCsrfSession(cartCsrfSessionId);
  const guestTokenHash = hashGuestCartToken(rawGuestToken);

  const rows = await tx.$queryRaw<SqlGuestCartRow[]>`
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
    FOR UPDATE OF c
  `;

  if (!rows[0]) {
    throw new GuestCartNotFoundError(true);
  }

  return toGuestCartIdentity(rows[0]);
}

export async function getGuestCart(
  input: ReadGuestCartInput,
  db: PrismaClient = defaultPrisma,
): Promise<GetGuestCartResult> {
  const resolution = await resolveGuestCartReadOnly(input, db);
  if (!resolution.cart) {
    const storeCurrency = await resolveStoreCurrencyInTx(db);
    return {
      cart: buildEmptyCartDto('GUEST', storeCurrency.currencyCode, storeCurrency.currencyExponent),
      shouldClearGuestCookie: resolution.shouldClearGuestCookie,
    };
  }

  return {
    cart: await projectGuestCartDto(db, resolution.cart),
    shouldClearGuestCookie: false,
  };
}

export async function addGuestCartItem(
  input: AddGuestCartItemInput,
  db: PrismaClient = defaultPrisma,
): Promise<AddGuestCartItemResult> {
  const parsedBody = createAddCartItemBodySchema().parse({
    variantId: input.variantId,
    quantity: input.quantity,
  });

  return runWithTransactionRetry(db, async (tx) => {
    // 1. Bootstrap/resolve guest cart and lock cart row FOR UPDATE
    const bootstrap = await resolveOrBootstrapGuestCartInTx(tx, {
      cartCsrfSessionId: input.cartCsrfSessionId,
      rawGuestToken: input.rawGuestToken,
      ttlDays: input.ttlDays,
    });
    const cart = bootstrap.cart;

    // 2. Lock existing cart items in ascending ID order
    const lockedItems = await tx.$queryRaw<SqlCartItemRow[]>`
      SELECT
        id::text AS id,
        cart_id::text AS cart_id,
        product_id::text AS product_id,
        variant_id::text AS variant_id,
        quantity,
        unit_price_minor,
        currency_code,
        currency_exponent
      FROM cart_items
      WHERE cart_id = ${cart.id}::uuid
      ORDER BY id ASC
      FOR UPDATE
    `;

    // 3–6. Lock and validate category hierarchy, product, and variant (FOR SHARE)
    const variant = await lockAndValidateSellableVariant(tx, parsedBody.variantId);

    if (
      variant.currency_code !== cart.currencyCode ||
      variant.currency_exponent !== cart.currencyExponent
    ) {
      throw new AppError(
        409,
        'CURRENCY_MISMATCH',
        `Variant currency ${variant.currency_code} does not match cart currency ${cart.currencyCode}`,
      );
    }

    const existingItem = lockedItems.find((item) => item.variant_id === parsedBody.variantId);
    const newQuantity = (existingItem?.quantity ?? 0) + parsedBody.quantity;

    if (newQuantity > env.MAX_CART_ITEM_QUANTITY) {
      throw new AppError(
        409,
        'CART_ITEM_QUANTITY_LIMIT_EXCEEDED',
        `Item quantity cannot exceed ${env.MAX_CART_ITEM_QUANTITY}`,
      );
    }

    const available = Math.max(0, variant.stock_quantity - variant.reserved_quantity);
    if (newQuantity > available) {
      throw new AppError(
        409,
        'INSUFFICIENT_STOCK',
        `Only ${available} unit(s) available for variant ${parsedBody.variantId}`,
      );
    }

    let isNewItem = false;
    if (existingItem) {
      await tx.$executeRaw`
        UPDATE cart_items
        SET quantity = ${newQuantity},
            unit_price_minor = ${variant.price_minor},
            updated_at = clock_timestamp()
        WHERE id = ${existingItem.id}::uuid
      `;
    } else {
      isNewItem = true;
      await tx.$executeRaw`
        INSERT INTO cart_items (
          id,
          cart_id,
          product_id,
          variant_id,
          quantity,
          unit_price_minor,
          currency_code,
          currency_exponent,
          created_at,
          updated_at
        )
        VALUES (
          gen_random_uuid(),
          ${cart.id}::uuid,
          ${variant.product_id}::uuid,
          ${variant.id}::uuid,
          ${newQuantity},
          ${variant.price_minor},
          ${variant.currency_code},
          ${variant.currency_exponent},
          clock_timestamp(),
          clock_timestamp()
        )
      `;
    }

    // First cart creation + first item stays at version 1; subsequent mutations increment by +1
    let finalCart = cart;
    if (!bootstrap.isNewCart) {
      const updatedCarts = await tx.$queryRaw<SqlGuestCartRow[]>`
        UPDATE carts
        SET version = version + 1,
            updated_at = clock_timestamp()
        WHERE id = ${cart.id}::uuid
          AND user_id IS NULL
        RETURNING
          id::text AS id,
          currency_code,
          currency_exponent,
          version,
          expires_at,
          created_at,
          updated_at
      `;
      finalCart = toGuestCartIdentity(updatedCarts[0]);
    }

    const cartDto = await projectGuestCartDto(tx, finalCart);
    return {
      statusCode: isNewItem ? 201 : 200,
      cart: cartDto,
      newRawGuestToken: bootstrap.newRawGuestToken,
    };
  });
}

export async function updateGuestCartItem(
  input: UpdateGuestCartItemInput,
  db: PrismaClient = defaultPrisma,
): Promise<CartDto> {
  const parsed = createUpdateCartItemBodySchema().parse({
    quantity: input.quantity,
    expectedVersion: input.expectedVersion,
  });

  return runWithTransactionRetry(db, async (tx) => {
    // 1. Lock active guest cart row FOR UPDATE
    const cart = await lockActiveGuestCartInTx(tx, input.cartCsrfSessionId, input.rawGuestToken);

    if (cart.version !== parsed.expectedVersion) {
      const currentCart = await projectGuestCartDto(tx, cart);
      throw new AppError(409, 'CART_VERSION_CONFLICT', 'Cart version conflict', {
        currentVersion: cart.version,
        cart: currentCart,
      });
    }

    // 2. Lock cart items in ascending ID order
    const lockedItems = await tx.$queryRaw<SqlCartItemRow[]>`
      SELECT
        id::text AS id,
        cart_id::text AS cart_id,
        product_id::text AS product_id,
        variant_id::text AS variant_id,
        quantity,
        unit_price_minor,
        currency_code,
        currency_exponent
      FROM cart_items
      WHERE cart_id = ${cart.id}::uuid
      ORDER BY id ASC
      FOR UPDATE
    `;

    const targetItem = lockedItems.find((item) => item.id === input.itemId);
    if (!targetItem) {
      throw new GuestCartNotFoundError(false);
    }

    if (!targetItem.variant_id) {
      throw new AppError(
        409,
        'ITEM_UNAVAILABLE',
        'Legacy cart item without variant cannot be updated',
      );
    }

    // 3–6. Lock and validate category hierarchy, product, and variant (FOR SHARE)
    const variant = await lockAndValidateSellableVariant(tx, targetItem.variant_id);

    if (
      variant.currency_code !== cart.currencyCode ||
      variant.currency_exponent !== cart.currencyExponent
    ) {
      throw new AppError(
        409,
        'CURRENCY_MISMATCH',
        `Variant currency ${variant.currency_code} does not match cart currency ${cart.currencyCode}`,
      );
    }

    const available = Math.max(0, variant.stock_quantity - variant.reserved_quantity);
    if (parsed.quantity > available) {
      throw new AppError(
        409,
        'INSUFFICIENT_STOCK',
        `Only ${available} unit(s) available for variant ${targetItem.variant_id}`,
      );
    }

    const quantityChanged = parsed.quantity !== targetItem.quantity;
    const priceChanged = variant.price_minor !== targetItem.unit_price_minor;

    if (!quantityChanged && !priceChanged) {
      return projectGuestCartDto(tx, cart);
    }

    await tx.$executeRaw`
      UPDATE cart_items
      SET quantity = ${parsed.quantity},
          unit_price_minor = ${variant.price_minor},
          updated_at = clock_timestamp()
      WHERE id = ${targetItem.id}::uuid
    `;

    const updatedCarts = await tx.$queryRaw<SqlGuestCartRow[]>`
      UPDATE carts
      SET version = version + 1,
          updated_at = clock_timestamp()
      WHERE id = ${cart.id}::uuid
        AND user_id IS NULL
      RETURNING
        id::text AS id,
        currency_code,
        currency_exponent,
        version,
        expires_at,
        created_at,
        updated_at
    `;

    return projectGuestCartDto(tx, toGuestCartIdentity(updatedCarts[0]));
  });
}

export async function deleteGuestCartItem(
  input: DeleteGuestCartItemInput,
  db: PrismaClient = defaultPrisma,
): Promise<CartDto> {
  return runWithTransactionRetry(db, async (tx) => {
    // 1. Lock active guest cart row FOR UPDATE
    const cart = await lockActiveGuestCartInTx(tx, input.cartCsrfSessionId, input.rawGuestToken);

    if (cart.version !== input.expectedVersion) {
      const currentCart = await projectGuestCartDto(tx, cart);
      throw new AppError(409, 'CART_VERSION_CONFLICT', 'Cart version conflict', {
        currentVersion: cart.version,
        cart: currentCart,
      });
    }

    // 2. Lock cart items in ascending ID order
    const lockedItems = await tx.$queryRaw<SqlCartItemRow[]>`
      SELECT
        id::text AS id,
        cart_id::text AS cart_id,
        product_id::text AS product_id,
        variant_id::text AS variant_id,
        quantity,
        unit_price_minor,
        currency_code,
        currency_exponent
      FROM cart_items
      WHERE cart_id = ${cart.id}::uuid
      ORDER BY id ASC
      FOR UPDATE
    `;

    const targetItem = lockedItems.find((item) => item.id === input.itemId);
    if (!targetItem) {
      throw new GuestCartNotFoundError(false);
    }

    await tx.$executeRaw`
      DELETE FROM cart_items
      WHERE id = ${targetItem.id}::uuid
        AND cart_id = ${cart.id}::uuid
    `;

    const updatedCarts = await tx.$queryRaw<SqlGuestCartRow[]>`
      UPDATE carts
      SET version = version + 1,
          updated_at = clock_timestamp()
      WHERE id = ${cart.id}::uuid
        AND user_id IS NULL
      RETURNING
        id::text AS id,
        currency_code,
        currency_exponent,
        version,
        expires_at,
        created_at,
        updated_at
    `;

    return projectGuestCartDto(tx, toGuestCartIdentity(updatedCarts[0]));
  });
}
