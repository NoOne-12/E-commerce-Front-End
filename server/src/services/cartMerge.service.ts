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
  type CartMergeAdjustmentDto,
  type CartMergeSummaryDto,
} from '../utils/cartValidation.js';
import { hashCartCsrfSession, hashGuestCartToken } from '../utils/crypto.js';
import { serializeMinorUnits } from '../utils/money.js';
import { isVariantInStock, selectPrimaryImage } from '../utils/publicCatalogValidation.js';
import { isValidCartCsrfSessionId, isValidRawGuestToken } from './guestCart.service.js';
import { computeRequestHash, executeWithIdempotency } from './idempotency.service.js';

export const CART_MERGE_SCOPE = 'CART_MERGE';

export interface MergeGuestCartInput {
  userId: string;
  cartCsrfSessionId: string;
  rawGuestToken?: string | null;
  idempotencyKey: string;
}

export interface MergeGuestCartResult {
  replayed: boolean;
  statusCode: number;
  cart: CartDto;
  mergeSummary: CartMergeSummaryDto;
}

interface SqlCartRow {
  id: string;
  user_id: string | null;
  csrf_session_hash: string | null;
  currency_code: string;
  currency_exponent: number;
  version: number;
  expires_at: Date | null;
  updated_at: Date;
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

interface EvaluatedMergePlan {
  mergedItemCount: number;
  adjustments: CartMergeAdjustmentDto[];
  operations: Array<
    | { type: 'INSERT'; productId: string; variantId: string; quantity: number; unitPriceMinor: bigint; currencyCode: string; currencyExponent: number }
    | { type: 'UPDATE'; customerItemId: string; quantity: number; unitPriceMinor: bigint }
  >;
  contentChanged: boolean;
}

async function resolveStoreCurrency(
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

async function projectCustomerCartDto(
  client: Prisma.TransactionClient | PrismaClient,
  cartRow: SqlCartRow,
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
    ownership: 'CUSTOMER',
    version: cartRow.version,
    currencyCode: cartRow.currency_code,
    currencyExponent: cartRow.currency_exponent,
    itemCount,
    distinctItemCount: projectedItems.length,
    subtotalMinor: serializeMinorUnits(subtotalMinor),
    hasUnavailableItems,
    hasPriceChanges,
    checkoutEligible: projectedItems.length > 0 && !hasUnavailableItems,
    items: projectedItems,
    expiresAt: null,
    updatedAt: cartRow.updated_at.toISOString(),
  };
}

/**
 * Acquires shared catalog locks in exact canonical order for all variant IDs
 * referenced by the guest cart:
 *   1. `categories_hierarchy` shared advisory lock
 *   2. `categories` (`ORDER BY id ASC FOR SHARE`)
 *   3. `products` (`ORDER BY id ASC FOR SHARE`)
 *   4. `product_variants` (`ORDER BY id ASC FOR SHARE`)
 */
async function lockCatalogForVariants(
  tx: Prisma.TransactionClient,
  variantIds: readonly string[],
): Promise<{
  variantsById: Map<string, SqlLockedVariantRow>;
  productsById: Map<string, SqlLockedProductRow>;
  activeCategoryChainByLeafId: Map<string, boolean>;
}> {
  const uniqueVariantIds = [...new Set(variantIds)].sort();
  if (uniqueVariantIds.length === 0) {
    return {
      variantsById: new Map(),
      productsById: new Map(),
      activeCategoryChainByLeafId: new Map(),
    };
  }

  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('categories_hierarchy'))`;

  const variantMetaRows = await tx.$queryRaw<
    Array<{ variant_id: string; product_id: string; category_id: string }>
  >`
    SELECT pv.id::text AS variant_id, pv.product_id::text AS product_id, p.category_id::text AS category_id
    FROM product_variants pv
    INNER JOIN products p ON p.id = pv.product_id
    WHERE pv.id IN (${Prisma.join(uniqueVariantIds.map((id) => Prisma.sql`${id}::uuid`))})
  `;

  const leafCategoryIds = [...new Set(variantMetaRows.map((r) => r.category_id))].sort();
  const productIds = [...new Set(variantMetaRows.map((r) => r.product_id))].sort();

  const ancestorPairs =
    leafCategoryIds.length > 0
      ? await tx.$queryRaw<Array<{ leaf_id: string; ancestor_id: string }>>`
          WITH RECURSIVE ancestors AS (
            SELECT id AS leaf_id, id AS ancestor_id, parent_id, ARRAY[id] AS path
            FROM categories
            WHERE id IN (${Prisma.join(leafCategoryIds.map((id) => Prisma.sql`${id}::uuid`))})
            UNION ALL
            SELECT a.leaf_id, c.id AS ancestor_id, c.parent_id, a.path || c.id
            FROM categories c
            INNER JOIN ancestors a ON a.parent_id = c.id
            WHERE NOT (c.id = ANY(a.path))
          )
          SELECT leaf_id::text AS leaf_id, ancestor_id::text AS ancestor_id FROM ancestors
        `
      : [];

  const allCategoryIds = [...new Set(ancestorPairs.map((r) => r.ancestor_id))].sort();
  const categoriesById = new Map<string, SqlLockedCategoryRow>();
  if (allCategoryIds.length > 0) {
    const lockedCategories = await tx.$queryRaw<SqlLockedCategoryRow[]>`
      SELECT id::text AS id, is_active
      FROM categories
      WHERE id IN (${Prisma.join(allCategoryIds.map((id) => Prisma.sql`${id}::uuid`))})
      ORDER BY id ASC
      FOR SHARE
    `;
    for (const c of lockedCategories) {
      categoriesById.set(c.id, c);
    }
  }

  const activeCategoryChainByLeafId = new Map<string, boolean>();
  for (const leafId of leafCategoryIds) {
    const chain = ancestorPairs.filter((p) => p.leaf_id === leafId);
    const allActive =
      chain.length > 0 && chain.every((p) => categoriesById.get(p.ancestor_id)?.is_active === true);
    activeCategoryChainByLeafId.set(leafId, allActive);
  }

  const productsById = new Map<string, SqlLockedProductRow>();
  if (productIds.length > 0) {
    const lockedProducts = await tx.$queryRaw<SqlLockedProductRow[]>`
      SELECT id::text AS id, category_id::text AS category_id, is_active
      FROM products
      WHERE id IN (${Prisma.join(productIds.map((id) => Prisma.sql`${id}::uuid`))})
      ORDER BY id ASC
      FOR SHARE
    `;
    for (const p of lockedProducts) {
      productsById.set(p.id, p);
    }
  }

  const variantsById = new Map<string, SqlLockedVariantRow>();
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
    WHERE id IN (${Prisma.join(uniqueVariantIds.map((id) => Prisma.sql`${id}::uuid`))})
    ORDER BY id ASC
    FOR SHARE
  `;
  for (const v of lockedVariants) {
    variantsById.set(v.id, v);
  }

  return { variantsById, productsById, activeCategoryChainByLeafId };
}

function evaluateGuestMergePlan(params: {
  guestItems: readonly SqlCartItemRow[];
  customerItems: readonly SqlCartItemRow[];
  targetCurrencyCode: string;
  targetCurrencyExponent: number;
  variantsById: Map<string, SqlLockedVariantRow>;
  productsById: Map<string, SqlLockedProductRow>;
  activeCategoryChainByLeafId: Map<string, boolean>;
}): EvaluatedMergePlan {
  const sortedGuestItems = [...params.guestItems].sort((a, b) => {
    if (a.product_id !== b.product_id) {
      return a.product_id < b.product_id ? -1 : 1;
    }
    if (a.variant_id === b.variant_id) return 0;
    if (a.variant_id === null) return 1;
    if (b.variant_id === null) return -1;
    return a.variant_id < b.variant_id ? -1 : 1;
  });

  const customerByVariantId = new Map<string, SqlCartItemRow>();
  for (const ci of params.customerItems) {
    if (ci.variant_id) {
      customerByVariantId.set(ci.variant_id, ci);
    }
  }

  const adjustments: CartMergeAdjustmentDto[] = [];
  const operations: EvaluatedMergePlan['operations'] = [];
  let mergedItemCount = 0;
  let contentChanged = false;

  for (const gi of sortedGuestItems) {
    if (!gi.variant_id) {
      adjustments.push({
        variantId: null,
        productId: gi.product_id,
        action: 'REMOVED_UNAVAILABLE',
        requestedQuantity: gi.quantity,
        appliedQuantity: 0,
      });
      continue;
    }

    const variant = params.variantsById.get(gi.variant_id);
    const product = variant ? params.productsById.get(variant.product_id) : undefined;
    const categoryActive = product
      ? params.activeCategoryChainByLeafId.get(product.category_id) === true
      : false;
    const currencyMatch =
      variant !== undefined &&
      variant.currency_code === params.targetCurrencyCode &&
      variant.currency_exponent === params.targetCurrencyExponent;

    if (!variant || !product || !categoryActive || !product.is_active || !variant.is_active || !currencyMatch) {
      adjustments.push({
        variantId: gi.variant_id,
        productId: gi.product_id,
        action: 'REMOVED_UNAVAILABLE',
        requestedQuantity: gi.quantity,
        appliedQuantity: 0,
      });
      continue;
    }

    const available = Math.max(0, variant.stock_quantity - variant.reserved_quantity);
    if (available <= 0) {
      adjustments.push({
        variantId: gi.variant_id,
        productId: gi.product_id,
        action: 'REMOVED_OUT_OF_STOCK',
        requestedQuantity: gi.quantity,
        appliedQuantity: 0,
      });
      continue;
    }

    const existingCustomerItem = customerByVariantId.get(gi.variant_id);
    const maxAllowed = Math.min(env.MAX_CART_ITEM_QUANTITY, available);

    if (existingCustomerItem) {
      const requestedTotal = existingCustomerItem.quantity + gi.quantity;
      const finalQty = Math.min(requestedTotal, maxAllowed);
      const appliedFromGuest = Math.max(0, finalQty - existingCustomerItem.quantity);

      if (finalQty < requestedTotal) {
        adjustments.push({
          variantId: gi.variant_id,
          productId: gi.product_id,
          action: 'QUANTITY_CLAMPED',
          requestedQuantity: requestedTotal,
          appliedQuantity: finalQty,
        });
      }

      if (appliedFromGuest > 0) {
        mergedItemCount += 1;
      }

      if (finalQty !== existingCustomerItem.quantity || variant.price_minor !== existingCustomerItem.unit_price_minor) {
        contentChanged = true;
        operations.push({
          type: 'UPDATE',
          customerItemId: existingCustomerItem.id,
          quantity: finalQty,
          unitPriceMinor: variant.price_minor,
        });
      }
    } else {
      const finalQty = Math.min(gi.quantity, maxAllowed);
      if (finalQty < gi.quantity) {
        adjustments.push({
          variantId: gi.variant_id,
          productId: gi.product_id,
          action: 'QUANTITY_CLAMPED',
          requestedQuantity: gi.quantity,
          appliedQuantity: finalQty,
        });
      }

      mergedItemCount += 1;
      contentChanged = true;
      operations.push({
        type: 'INSERT',
        productId: variant.product_id,
        variantId: variant.id,
        quantity: finalQty,
        unitPriceMinor: variant.price_minor,
        currencyCode: variant.currency_code,
        currencyExponent: variant.currency_exponent,
      });
    }
  }

  return { mergedItemCount, adjustments, operations, contentChanged };
}

/**
 * Merges a guest cart (identified by `cara_gc` + bound `cara_cart_csrf`) into the
 * authenticated customer's persistent cart with Model B idempotency.
 */
export async function mergeGuestCart(
  input: MergeGuestCartInput,
  db: PrismaClient = defaultPrisma,
): Promise<MergeGuestCartResult> {
  if (!isValidCartCsrfSessionId(input.cartCsrfSessionId)) {
    throw new AppError(403, 'CSRF_INVALID', 'Invalid cart CSRF session');
  }

  const csrfSessionHash = hashCartCsrfSession(input.cartCsrfSessionId);
  const validRawGuestToken = isValidRawGuestToken(input.rawGuestToken)
    ? input.rawGuestToken
    : null;
  const guestTokenHash = validRawGuestToken ? hashGuestCartToken(validRawGuestToken) : null;
  const requestHash = computeRequestHash({ guestTokenHash });

  const execution = await executeWithIdempotency<{
    cart: CartDto;
    mergeSummary: CartMergeSummaryDto;
  }>(
    {
      userId: input.userId,
      scope: CART_MERGE_SCOPE,
      idempotencyKey: input.idempotencyKey,
      requestHash,
      allowCompletedReplay: (storedHash) =>
        storedHash === requestHash || guestTokenHash === null,
      executeInTx: async (tx) => {
        const lockKey = `cart_init:${csrfSessionHash}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;

        // 1. Validate guest token against active guest carts and CSRF session binding
        let activeGuestCartId: string | null = null;
        if (guestTokenHash) {
          const matchingTokenCarts = await tx.$queryRaw<
            Array<{ id: string; csrf_session_hash: string | null; is_expired: boolean }>
          >`
            SELECT
              c.id::text AS id,
              c.csrf_session_hash,
              (c.expires_at <= clock_timestamp()) AS is_expired
            FROM carts c
            WHERE c.user_id IS NULL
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

          const candidate = matchingTokenCarts[0];
          if (candidate) {
            if (candidate.csrf_session_hash !== csrfSessionHash) {
              throw new AppError(
                403,
                'GUEST_CART_SESSION_MISMATCH',
                'Guest cart does not belong to the active CSRF session',
              );
            }
            if (candidate.is_expired) {
              await tx.$executeRaw`DELETE FROM carts WHERE id = ${candidate.id}::uuid`;
            } else {
              activeGuestCartId = candidate.id;
            }
          }
        }

        // 2. Lookup customer cart existence (without locking before canonical order)
        const existingCustomerCartMeta = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id::text AS id
          FROM carts
          WHERE user_id = ${input.userId}::uuid
            AND guest_token_hash IS NULL
            AND csrf_session_hash IS NULL
            AND expires_at IS NULL
          LIMIT 1
        `;
        const existingCustomerCartId = existingCustomerCartMeta[0]?.id ?? null;

        // 3. No-op path: no active guest cart
        if (!activeGuestCartId) {
          if (!existingCustomerCartId) {
            const storeCurrency = await resolveStoreCurrency(tx);
            return {
              statusCode: 200,
              body: {
                cart: buildEmptyCartDto(
                  'CUSTOMER',
                  storeCurrency.currencyCode,
                  storeCurrency.currencyExponent,
                ),
                mergeSummary: { mergedItemCount: 0, adjustments: [] },
              },
            };
          }

          const lockedCustomerRows = await tx.$queryRaw<SqlCartRow[]>`
            SELECT
              id::text AS id,
              user_id::text AS user_id,
              csrf_session_hash,
              currency_code,
              currency_exponent,
              version,
              expires_at,
              updated_at
            FROM carts
            WHERE id = ${existingCustomerCartId}::uuid
            FOR UPDATE
          `;
          const cartDto = await projectCustomerCartDto(tx, lockedCustomerRows[0]);
          return {
            statusCode: 200,
            body: {
              cart: cartDto,
              mergeSummary: { mergedItemCount: 0, adjustments: [] },
            },
          };
        }

        // 4. Active guest cart exists + customer cart already exists -> canonical ORDER BY id ASC FOR UPDATE
        if (existingCustomerCartId) {
          const cartIds = [existingCustomerCartId, activeGuestCartId].sort();
          const lockedCarts = await tx.$queryRaw<SqlCartRow[]>`
            SELECT
              id::text AS id,
              user_id::text AS user_id,
              csrf_session_hash,
              currency_code,
              currency_exponent,
              version,
              expires_at,
              updated_at
            FROM carts
            WHERE id IN (${Prisma.join(cartIds.map((id) => Prisma.sql`${id}::uuid`))})
            ORDER BY id ASC
            FOR UPDATE
          `;

          const customerCart = lockedCarts.find((c) => c.id === existingCustomerCartId)!;
          const guestCart = lockedCarts.find((c) => c.id === activeGuestCartId)!;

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
            WHERE cart_id IN (${Prisma.join(cartIds.map((id) => Prisma.sql`${id}::uuid`))})
            ORDER BY id ASC
            FOR UPDATE
          `;

          const guestItems = lockedItems.filter((i) => i.cart_id === guestCart.id);
          const customerItems = lockedItems.filter((i) => i.cart_id === customerCart.id);

          const guestVariantIds = guestItems
            .map((i) => i.variant_id)
            .filter((v): v is string => v !== null);
          const catalogData = await lockCatalogForVariants(tx, guestVariantIds);

          const plan = evaluateGuestMergePlan({
            guestItems,
            customerItems,
            targetCurrencyCode: customerCart.currency_code,
            targetCurrencyExponent: customerCart.currency_exponent,
            ...catalogData,
          });

          for (const op of plan.operations) {
            if (op.type === 'UPDATE') {
              await tx.$executeRaw`
                UPDATE cart_items
                SET quantity = ${op.quantity},
                    unit_price_minor = ${op.unitPriceMinor},
                    updated_at = clock_timestamp()
                WHERE id = ${op.customerItemId}::uuid
              `;
            } else {
              await tx.$executeRaw`
                INSERT INTO cart_items (
                  id, cart_id, product_id, variant_id, quantity,
                  unit_price_minor, currency_code, currency_exponent, created_at, updated_at
                )
                VALUES (
                  gen_random_uuid(), ${customerCart.id}::uuid, ${op.productId}::uuid, ${op.variantId}::uuid,
                  ${op.quantity}, ${op.unitPriceMinor}, ${op.currencyCode}, ${op.currencyExponent},
                  clock_timestamp(), clock_timestamp()
                )
              `;
            }
          }

          // Delete guest cart (cascades guest_cart_tokens and guest cart_items)
          await tx.$executeRaw`DELETE FROM carts WHERE id = ${guestCart.id}::uuid`;

          let finalCustomerCart = customerCart;
          if (plan.contentChanged) {
            const updated = await tx.$queryRaw<SqlCartRow[]>`
              UPDATE carts
              SET version = version + 1,
                  updated_at = clock_timestamp()
              WHERE id = ${customerCart.id}::uuid
              RETURNING
                id::text AS id, user_id::text AS user_id, csrf_session_hash,
                currency_code, currency_exponent, version, expires_at, updated_at
            `;
            finalCustomerCart = updated[0];
          }

          const cartDto = await projectCustomerCartDto(tx, finalCustomerCart);
          return {
            statusCode: 200,
            body: {
              cart: cartDto,
              mergeSummary: {
                mergedItemCount: plan.mergedItemCount,
                adjustments: plan.adjustments,
              },
            },
          };
        }

        // 5. Active guest cart exists, customer cart does NOT exist yet
        const lockedGuestRows = await tx.$queryRaw<SqlCartRow[]>`
          SELECT
            id::text AS id,
            user_id::text AS user_id,
            csrf_session_hash,
            currency_code,
            currency_exponent,
            version,
            expires_at,
            updated_at
          FROM carts
          WHERE id = ${activeGuestCartId}::uuid
          FOR UPDATE
        `;
        const guestCart = lockedGuestRows[0];

        const guestItems = await tx.$queryRaw<SqlCartItemRow[]>`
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
          WHERE cart_id = ${guestCart.id}::uuid
          ORDER BY id ASC
          FOR UPDATE
        `;

        const guestVariantIds = guestItems
          .map((i) => i.variant_id)
          .filter((v): v is string => v !== null);
        const catalogData = await lockCatalogForVariants(tx, guestVariantIds);
        const storeCurrency = await resolveStoreCurrency(tx);

        const plan = evaluateGuestMergePlan({
          guestItems,
          customerItems: [],
          targetCurrencyCode: storeCurrency.currencyCode,
          targetCurrencyExponent: storeCurrency.currencyExponent,
          ...catalogData,
        });

        // No-op if 0 mergeable items: delete guest cart and do NOT create empty customer cart
        if (plan.operations.length === 0) {
          await tx.$executeRaw`DELETE FROM carts WHERE id = ${guestCart.id}::uuid`;
          return {
            statusCode: 200,
            body: {
              cart: buildEmptyCartDto(
                'CUSTOMER',
                storeCurrency.currencyCode,
                storeCurrency.currencyExponent,
              ),
              mergeSummary: {
                mergedItemCount: 0,
                adjustments: plan.adjustments,
              },
            },
          };
        }

        // Lazy customer cart creation with ON CONFLICT race detection
        const createdRows = await tx.$queryRaw<SqlCartRow[]>`
          INSERT INTO carts (
            id, user_id, currency_code, currency_exponent, version, created_at, updated_at
          )
          VALUES (
            gen_random_uuid(),
            ${input.userId}::uuid,
            ${storeCurrency.currencyCode},
            ${storeCurrency.currencyExponent},
            1,
            clock_timestamp(),
            clock_timestamp()
          )
          ON CONFLICT (user_id) DO NOTHING
          RETURNING
            id::text AS id, user_id::text AS user_id, csrf_session_hash,
            currency_code, currency_exponent, version, expires_at, updated_at
        `;

        if (createdRows.length === 0) {
          // Concurrent customer cart creation detected: roll back Tx2 and retry via runWithTransactionRetry
          throw new Prisma.PrismaClientKnownRequestError(
            'Concurrent customer cart creation detected during merge; retrying with canonical lock order',
            {
              code: 'P2034',
              clientVersion: Prisma.prismaVersion.client,
            },
          );
        }

        const newCustomerCart = createdRows[0];
        for (const op of plan.operations) {
          if (op.type === 'INSERT') {
            await tx.$executeRaw`
              INSERT INTO cart_items (
                id, cart_id, product_id, variant_id, quantity,
                unit_price_minor, currency_code, currency_exponent, created_at, updated_at
              )
              VALUES (
                gen_random_uuid(), ${newCustomerCart.id}::uuid, ${op.productId}::uuid, ${op.variantId}::uuid,
                ${op.quantity}, ${op.unitPriceMinor}, ${op.currencyCode}, ${op.currencyExponent},
                clock_timestamp(), clock_timestamp()
              )
            `;
          }
        }

        await tx.$executeRaw`DELETE FROM carts WHERE id = ${guestCart.id}::uuid`;

        const cartDto = await projectCustomerCartDto(tx, newCustomerCart);
        return {
          statusCode: 200,
          body: {
            cart: cartDto,
            mergeSummary: {
              mergedItemCount: plan.mergedItemCount,
              adjustments: plan.adjustments,
            },
          },
        };
      },
    },
    db,
  );

  return {
    replayed: execution.replayed,
    statusCode: execution.statusCode,
    cart: execution.body.cart,
    mergeSummary: execution.body.mergeSummary,
  };
}
