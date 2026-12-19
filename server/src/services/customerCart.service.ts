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
import { serializeMinorUnits } from '../utils/money.js';
import { isVariantInStock, selectPrimaryImage } from '../utils/publicCatalogValidation.js';
import { runWithTransactionRetry } from '../utils/transactionRetry.js';
import { computeRequestHash, executeWithIdempotency } from './idempotency.service.js';

export const CART_ADD_ITEM_SCOPE = 'CART_ADD_ITEM';

export interface AddCustomerCartItemInput {
  userId: string;
  variantId: string;
  quantity: number;
  idempotencyKey: string;
}

export interface AddCustomerCartItemResult {
  replayed: boolean;
  statusCode: number;
  cart: CartDto;
}

export interface UpdateCustomerCartItemInput {
  userId: string;
  itemId: string;
  quantity: number;
  expectedVersion: number;
}

export interface DeleteCustomerCartItemInput {
  userId: string;
  itemId: string;
  expectedVersion: number;
}

interface SqlCustomerCartRow {
  id: string;
  user_id: string;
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
  cartRow: SqlCustomerCartRow,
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
 * Acquires shared catalog locks in exact canonical order after cart/item locks:
 *   1. `categories_hierarchy` shared advisory lock (matching catalog.service.ts key)
 *   2. `categories` (`ORDER BY id ASC FOR SHARE`)
 *   3. `products` (`ORDER BY id ASC FOR SHARE`)
 *   4. `product_variants` (`ORDER BY id ASC FOR SHARE`)
 */
async function lockAndValidateSellableVariant(
  tx: Prisma.TransactionClient,
  variantId: string,
): Promise<SqlLockedVariantRow> {
  // 1. Shared hierarchy lock prevents concurrent category reparenting
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('categories_hierarchy'))`;

  // Lookup product & ancestor chain topology under the shared hierarchy lock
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

  // 2. Lock all ancestor categories in ascending ID order (FOR SHARE)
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

  // 3. Lock product row (FOR SHARE)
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

  // 4. Lock variant row (FOR SHARE)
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

export async function getCustomerCart(
  userId: string,
  db: PrismaClient = defaultPrisma,
): Promise<CartDto> {
  const rows = await db.$queryRaw<SqlCustomerCartRow[]>`
    SELECT
      id::text AS id,
      user_id::text AS user_id,
      currency_code,
      currency_exponent,
      version,
      expires_at,
      updated_at
    FROM carts
    WHERE user_id = ${userId}::uuid
      AND guest_token_hash IS NULL
      AND csrf_session_hash IS NULL
      AND expires_at IS NULL
    LIMIT 1
  `;

  if (!rows[0]) {
    const storeCurrency = await resolveStoreCurrency(db);
    return buildEmptyCartDto('CUSTOMER', storeCurrency.currencyCode, storeCurrency.currencyExponent);
  }

  return projectCustomerCartDto(db, rows[0]);
}

export async function addCustomerCartItem(
  input: AddCustomerCartItemInput,
  db: PrismaClient = defaultPrisma,
): Promise<AddCustomerCartItemResult> {
  const parsedBody = createAddCartItemBodySchema().parse({
    variantId: input.variantId,
    quantity: input.quantity,
  });

  const requestHash = computeRequestHash({
    variantId: parsedBody.variantId,
    quantity: parsedBody.quantity,
  });

  const execution = await executeWithIdempotency<{ cart: CartDto }>(
    {
      userId: input.userId,
      scope: CART_ADD_ITEM_SCOPE,
      idempotencyKey: input.idempotencyKey,
      requestHash,
      executeInTx: async (tx) => {
        const storeCurrency = await resolveStoreCurrency(tx);

        // Concurrent-safe customer cart creation: ON CONFLICT DO NOTHING prevents P2002 tx abort
        const createdRows = await tx.$queryRaw<Array<{ id: string }>>`
          INSERT INTO carts (
            id,
            user_id,
            currency_code,
            currency_exponent,
            version,
            created_at,
            updated_at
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
          RETURNING id::text AS id
        `;
        const wasCreatedInThisTx = createdRows.length > 0;

        // 1. Lock customer cart row FOR UPDATE
        const cartRows = await tx.$queryRaw<SqlCustomerCartRow[]>`
          SELECT
            id::text AS id,
            user_id::text AS user_id,
            currency_code,
            currency_exponent,
            version,
            expires_at,
            updated_at
          FROM carts
          WHERE user_id = ${input.userId}::uuid
            AND guest_token_hash IS NULL
            AND csrf_session_hash IS NULL
            AND expires_at IS NULL
          LIMIT 1
          FOR UPDATE
        `;
        const cart = cartRows[0];
        if (!cart) {
          throw new AppError(500, 'CART_STATE_ERROR', 'Failed to resolve customer cart');
        }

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
          variant.currency_code !== cart.currency_code ||
          variant.currency_exponent !== cart.currency_exponent
        ) {
          throw new AppError(
            409,
            'CURRENCY_MISMATCH',
            `Variant currency ${variant.currency_code} does not match cart currency ${cart.currency_code}`,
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
        let finalCartRow = cart;
        if (!wasCreatedInThisTx) {
          const updatedCarts = await tx.$queryRaw<SqlCustomerCartRow[]>`
            UPDATE carts
            SET version = version + 1,
                updated_at = clock_timestamp()
            WHERE id = ${cart.id}::uuid
            RETURNING
              id::text AS id,
              user_id::text AS user_id,
              currency_code,
              currency_exponent,
              version,
              expires_at,
              updated_at
          `;
          finalCartRow = updatedCarts[0];
        }

        const cartDto = await projectCustomerCartDto(tx, finalCartRow);
        return {
          statusCode: isNewItem ? 201 : 200,
          body: { cart: cartDto },
        };
      },
    },
    db,
  );

  return {
    replayed: execution.replayed,
    statusCode: execution.statusCode,
    cart: execution.body.cart,
  };
}

export async function updateCustomerCartItem(
  input: UpdateCustomerCartItemInput,
  db: PrismaClient = defaultPrisma,
): Promise<CartDto> {
  const parsed = createUpdateCartItemBodySchema().parse({
    quantity: input.quantity,
    expectedVersion: input.expectedVersion,
  });

  return runWithTransactionRetry(db, async (tx) => {
    // 1. Lock customer cart row FOR UPDATE
    const cartRows = await tx.$queryRaw<SqlCustomerCartRow[]>`
      SELECT
        id::text AS id,
        user_id::text AS user_id,
        currency_code,
        currency_exponent,
        version,
        expires_at,
        updated_at
      FROM carts
      WHERE user_id = ${input.userId}::uuid
        AND guest_token_hash IS NULL
        AND csrf_session_hash IS NULL
        AND expires_at IS NULL
      LIMIT 1
      FOR UPDATE
    `;
    const cart = cartRows[0];
    if (!cart) {
      throw new AppError(404, 'CART_ITEM_NOT_FOUND', 'Cart item not found');
    }

    if (cart.version !== parsed.expectedVersion) {
      const currentCart = await projectCustomerCartDto(tx, cart);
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
      throw new AppError(404, 'CART_ITEM_NOT_FOUND', 'Cart item not found');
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
      variant.currency_code !== cart.currency_code ||
      variant.currency_exponent !== cart.currency_exponent
    ) {
      throw new AppError(
        409,
        'CURRENCY_MISMATCH',
        `Variant currency ${variant.currency_code} does not match cart currency ${cart.currency_code}`,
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
      // No-op: leave version unchanged
      return projectCustomerCartDto(tx, cart);
    }

    await tx.$executeRaw`
      UPDATE cart_items
      SET quantity = ${parsed.quantity},
          unit_price_minor = ${variant.price_minor},
          updated_at = clock_timestamp()
      WHERE id = ${targetItem.id}::uuid
    `;

    const updatedCarts = await tx.$queryRaw<SqlCustomerCartRow[]>`
      UPDATE carts
      SET version = version + 1,
          updated_at = clock_timestamp()
      WHERE id = ${cart.id}::uuid
      RETURNING
        id::text AS id,
        user_id::text AS user_id,
        currency_code,
        currency_exponent,
        version,
        expires_at,
        updated_at
    `;

    return projectCustomerCartDto(tx, updatedCarts[0]);
  });
}

export async function deleteCustomerCartItem(
  input: DeleteCustomerCartItemInput,
  db: PrismaClient = defaultPrisma,
): Promise<CartDto> {
  return runWithTransactionRetry(db, async (tx) => {
    // 1. Lock customer cart row FOR UPDATE
    const cartRows = await tx.$queryRaw<SqlCustomerCartRow[]>`
      SELECT
        id::text AS id,
        user_id::text AS user_id,
        currency_code,
        currency_exponent,
        version,
        expires_at,
        updated_at
      FROM carts
      WHERE user_id = ${input.userId}::uuid
        AND guest_token_hash IS NULL
        AND csrf_session_hash IS NULL
        AND expires_at IS NULL
      LIMIT 1
      FOR UPDATE
    `;
    const cart = cartRows[0];
    if (!cart) {
      throw new AppError(404, 'CART_ITEM_NOT_FOUND', 'Cart item not found');
    }

    if (cart.version !== input.expectedVersion) {
      const currentCart = await projectCustomerCartDto(tx, cart);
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
      throw new AppError(404, 'CART_ITEM_NOT_FOUND', 'Cart item not found');
    }

    await tx.$executeRaw`
      DELETE FROM cart_items
      WHERE id = ${targetItem.id}::uuid
        AND cart_id = ${cart.id}::uuid
    `;

    const updatedCarts = await tx.$queryRaw<SqlCustomerCartRow[]>`
      UPDATE carts
      SET version = version + 1,
          updated_at = clock_timestamp()
      WHERE id = ${cart.id}::uuid
      RETURNING
        id::text AS id,
        user_id::text AS user_id,
        currency_code,
        currency_exponent,
        version,
        expires_at,
        updated_at
    `;

    return projectCustomerCartDto(tx, updatedCarts[0]);
  });
}
