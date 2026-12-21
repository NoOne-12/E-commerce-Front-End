import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { env } from '../config/env.js';
import { prisma as defaultPrisma } from '../config/prisma.js';
import { AppError } from '../middleware/errorHandler.js';
import { idempotencyKeySchema } from '../utils/cartValidation.js';
import { calculateHalfUpTaxMinor, serializeMinorUnits } from '../utils/money.js';
import { generateOrderNumber } from '../utils/orderNumber.js';
import {
  type CheckoutBody,
  type CustomerOrderStatusHistoryDto,
  type NormalizedShippingAddress,
  type OrderDetailDto,
  type OrderItemDto,
  type OrderPaymentSummaryDto,
  checkoutBodySchema,
  serializeOrderItemDto,
} from '../utils/orderValidation.js';
import { selectPrimaryImage } from '../utils/publicCatalogValidation.js';
import { computeRequestHash, executeWithIdempotency } from './idempotency.service.js';
import { reserveInventoryForOrder } from './inventory.service.js';

export const ORDER_CHECKOUT_SCOPE = 'ORDER_CHECKOUT';
export const CHECKOUT_MAX_P2034_RETRIES = 2;
export const CHECKOUT_MAX_ORDER_NUMBER_RETRIES = 3;
export const CHECKOUT_MAX_TOTAL_TX_ATTEMPTS = 6;

const userIdSchema = z.string().uuid('userId must be a valid UUID');

export interface CheckoutOrderInput {
  userId: string;
  idempotencyKey: string;
  paymentMethod: 'COD';
  expectedCartVersion?: number;
  shippingAddress: NormalizedShippingAddress;
}

export interface CheckoutOrderResult {
  replayed: boolean;
  statusCode: number;
  order: OrderDetailDto;
}

export interface CheckoutServiceDeps {
  generateOrderNumber?: () => string;
  onBeforeIdempotencyCompletion?: (tx: Prisma.TransactionClient, orderId: string) => Promise<void>;
}

interface SqlLockedCustomerCartRow {
  id: string;
  user_id: string;
  currency_code: string;
  currency_exponent: number;
  version: number;
}

interface SqlLockedCartItemRow {
  id: string;
  cart_id: string;
  product_id: string;
  variant_id: string | null;
  quantity: number;
}

interface SqlLockedCategoryRow {
  id: string;
  is_active: boolean;
}

interface SqlLockedProductRow {
  id: string;
  category_id: string;
  name: string;
  is_active: boolean;
}

interface SqlLockedVariantRow {
  id: string;
  product_id: string;
  sku: string;
  title: string;
  price_minor: bigint;
  currency_code: string;
  currency_exponent: number;
  stock_quantity: number;
  reserved_quantity: number;
  is_active: boolean;
}

function classifyOrderCreateP2002(
  err: Prisma.PrismaClientKnownRequestError,
  orderIdempotencyErrors: WeakSet<Prisma.PrismaClientKnownRequestError>,
  orderNumberErrors: WeakSet<Prisma.PrismaClientKnownRequestError>,
): void {
  const target = err.meta?.target;
  if (typeof target === 'string') {
    if (target === 'orders_order_number_key') {
      orderNumberErrors.add(err);
      return;
    }
    if (target === 'orders_user_id_idempotency_key_key') {
      orderIdempotencyErrors.add(err);
      return;
    }
    return;
  }

  if (Array.isArray(target)) {
    if (target.length === 1 && (target[0] === 'order_number' || target[0] === 'orderNumber')) {
      orderNumberErrors.add(err);
      return;
    }
    const hasUser = target.includes('user_id') || target.includes('userId');
    const hasKey = target.includes('idempotency_key') || target.includes('idempotencyKey');
    if (target.length === 2 && hasUser && hasKey) {
      orderIdempotencyErrors.add(err);
    }
  }
}

async function loadValidatedStoreConfig(tx: Prisma.TransactionClient) {
  const config = await tx.storeConfig.findUnique({
    where: { id: 'default' },
    select: {
      defaultCurrencyCode: true,
      defaultCurrencyExponent: true,
      flatShippingFeeMinor: true,
      freeShippingThresholdMinor: true,
      codEnabled: true,
      taxRateBps: true,
      maintenanceMode: true,
    },
  });

  if (!config) {
    throw new AppError(500, 'INVALID_STORE_CONFIG', 'Store configuration is missing');
  }
  if (config.maintenanceMode) {
    throw new AppError(503, 'MAINTENANCE_MODE', 'Store is currently under maintenance');
  }
  if (!config.codEnabled) {
    throw new AppError(409, 'PAYMENT_METHOD_DISABLED', 'Cash on Delivery is currently disabled');
  }
  if (
    !/^[A-Z]{3}$/.test(config.defaultCurrencyCode) ||
    !Number.isInteger(config.defaultCurrencyExponent) ||
    config.defaultCurrencyExponent < 0 ||
    config.defaultCurrencyExponent > 4 ||
    config.flatShippingFeeMinor < 0n ||
    (config.freeShippingThresholdMinor !== null && config.freeShippingThresholdMinor < 0n) ||
    !Number.isInteger(config.taxRateBps) ||
    config.taxRateBps < 0 ||
    config.taxRateBps > 10000
  ) {
    throw new AppError(500, 'INVALID_STORE_CONFIG', 'Invalid store configuration');
  }

  return config;
}

async function fetchOrderDetailByIdempotencyKey(
  client: PrismaClient | Prisma.TransactionClient,
  userId: string,
  idempotencyKey: string,
): Promise<{ id: string; createdAt: Date; dto: OrderDetailDto } | null> {
  const order = await client.order.findUnique({
    where: {
      userId_idempotencyKey: {
        userId,
        idempotencyKey,
      },
    },
    include: {
      items: {
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
      payments: {
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
      statusHistory: {
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
    },
  });

  if (!order) {
    return null;
  }

  const itemCount = order.items.reduce((sum, item) => sum + item.quantity, 0);
  const items: OrderItemDto[] = order.items.map((item) => serializeOrderItemDto(item));
  const payments: OrderPaymentSummaryDto[] = order.payments.map((payment) => ({
    id: payment.id,
    provider: payment.provider,
    status: payment.status,
    amountMinor: serializeMinorUnits(payment.amountMinor),
    currencyCode: payment.currencyCode,
    currencyExponent: payment.currencyExponent,
    paidAt: payment.paidAt ? payment.paidAt.toISOString() : null,
    failedAt: payment.failedAt ? payment.failedAt.toISOString() : null,
    createdAt: payment.createdAt.toISOString(),
  }));
  const statusHistory: CustomerOrderStatusHistoryDto[] = order.statusHistory.map((entry) => ({
    id: entry.id,
    fromStatus: entry.fromStatus,
    toStatus: entry.toStatus,
    reason: entry.reason,
    createdAt: entry.createdAt.toISOString(),
  }));

  return {
    id: order.id,
    createdAt: order.createdAt,
    dto: {
      id: order.id,
      orderNumber: order.orderNumber,
      orderStatus: order.orderStatus,
      paymentStatus: order.paymentStatus,
      paymentMethod: order.paymentMethod,
      itemCount,
      subtotalMinor: serializeMinorUnits(order.subtotalMinor),
      shippingFeeMinor: serializeMinorUnits(order.shippingFeeMinor),
      discountMinor: serializeMinorUnits(order.discountMinor),
      taxMinor: serializeMinorUnits(order.taxMinor),
      totalMinor: serializeMinorUnits(order.totalMinor),
      currencyCode: order.currencyCode,
      currencyExponent: order.currencyExponent,
      placedAt: order.placedAt.toISOString(),
      cancelledAt: order.cancelledAt ? order.cancelledAt.toISOString() : null,
      shippingAddress: {
        recipientName: order.shippingRecipientName,
        phone: order.shippingPhone,
        country: order.shippingCountry,
        region: order.shippingRegion,
        city: order.shippingCity,
        addressLine1: order.shippingAddressLine1,
        addressLine2: order.shippingAddressLine2,
        postalCode: order.shippingPostalCode,
        notes: order.shippingNotes,
      },
      items,
      payments,
      statusHistory,
    },
  };
}

/**
 * Executes an atomic, idempotent COD checkout for an authenticated CUSTOMER.
 */
export async function checkoutCodOrder(
  input: CheckoutOrderInput,
  db: PrismaClient = defaultPrisma,
  deps: CheckoutServiceDeps = {},
): Promise<CheckoutOrderResult> {
  const userId = userIdSchema.parse(input.userId);
  const parsedKey = idempotencyKeySchema.parse(input.idempotencyKey);
  const parsedBody: CheckoutBody = checkoutBodySchema.parse({
    paymentMethod: input.paymentMethod,
    expectedCartVersion: input.expectedCartVersion,
    shippingAddress: input.shippingAddress,
  });

  const requestHash = computeRequestHash({
    paymentMethod: parsedBody.paymentMethod,
    expectedCartVersion: parsedBody.expectedCartVersion ?? null,
    shippingAddress: parsedBody.shippingAddress,
  });

  const orderIdempotencyP2002Errors = new WeakSet<Prisma.PrismaClientKnownRequestError>();
  const orderNumberP2002Errors = new WeakSet<Prisma.PrismaClientKnownRequestError>();
  const orderNumberGenerator = deps.generateOrderNumber ?? generateOrderNumber;

  try {
    const execution = await executeWithIdempotency<{ order: OrderDetailDto }>(
      {
        userId,
        scope: ORDER_CHECKOUT_SCOPE,
        idempotencyKey: parsedKey,
        requestHash,
        maxCustomRetries: CHECKOUT_MAX_ORDER_NUMBER_RETRIES,
        maxTotalAttempts: CHECKOUT_MAX_TOTAL_TX_ATTEMPTS,
        isRetryableTxError: (err) =>
          err instanceof Prisma.PrismaClientKnownRequestError && orderNumberP2002Errors.has(err),
        recoverOnTxError: async (topDb, err) => {
          if (
            !(err instanceof Prisma.PrismaClientKnownRequestError) ||
            !orderIdempotencyP2002Errors.has(err)
          ) {
            return null;
          }

          const existingOrder = await fetchOrderDetailByIdempotencyKey(topDb, userId, parsedKey);
          if (!existingOrder) {
            throw new AppError(
              503,
              'IDEMPOTENCY_OUTCOME_UNCERTAIN',
              'Operation outcome could not be confirmed; please retry with the same Idempotency-Key',
            );
          }

          const existingRecord = await topDb.idempotencyRecord.findUnique({
            where: {
              userId_scope_idempotencyKey: {
                userId,
                scope: ORDER_CHECKOUT_SCOPE,
                idempotencyKey: parsedKey,
              },
            },
            select: {
              id: true,
              leaseVersion: true,
              createdAt: true,
            },
          });

          if (
            !existingRecord ||
            (existingRecord.leaseVersion === 1 &&
              existingRecord.createdAt > existingOrder.createdAt)
          ) {
            throw new AppError(
              503,
              'IDEMPOTENCY_OUTCOME_UNCERTAIN',
              'Order exists without a verifiable original idempotency reservation',
            );
          }

          return {
            statusCode: 201,
            orderId: existingOrder.id,
            body: { order: existingOrder.dto },
          };
        },
        executeInTx: async (tx) => {
          // Defense-in-depth reconciliation if an order already exists for (userId, idempotencyKey)
          const existingOrder = await fetchOrderDetailByIdempotencyKey(tx, userId, parsedKey);
          if (existingOrder) {
            const recordRows = await tx.$queryRaw<
              Array<{ lease_version: number; created_at: Date }>
            >`
              SELECT lease_version, created_at
              FROM idempotency_records
              WHERE user_id = ${userId}::uuid
                AND scope = ${ORDER_CHECKOUT_SCOPE}
                AND idempotency_key = ${parsedKey}
              LIMIT 1
            `;
            const rec = recordRows[0];
            if (!rec || (rec.lease_version === 1 && rec.created_at > existingOrder.createdAt)) {
              throw new AppError(
                503,
                'IDEMPOTENCY_OUTCOME_UNCERTAIN',
                'Order exists without a verifiable original idempotency reservation',
              );
            }
            return {
              statusCode: 201,
              orderId: existingOrder.id,
              body: { order: existingOrder.dto },
            };
          }

          const storeConfig = await loadValidatedStoreConfig(tx);

          // 1. Lock customer cart row FOR UPDATE
          const cartRows = await tx.$queryRaw<SqlLockedCustomerCartRow[]>`
            SELECT
              id::text AS id,
              user_id::text AS user_id,
              currency_code,
              currency_exponent,
              version
            FROM carts
            WHERE user_id = ${userId}::uuid
              AND guest_token_hash IS NULL
              AND csrf_session_hash IS NULL
              AND expires_at IS NULL
            LIMIT 1
            FOR UPDATE
          `;
          const cart = cartRows[0];
          if (!cart) {
            throw new AppError(409, 'EMPTY_CART', 'Cart is empty');
          }

          if (
            parsedBody.expectedCartVersion !== undefined &&
            cart.version !== parsedBody.expectedCartVersion
          ) {
            throw new AppError(409, 'CART_VERSION_CONFLICT', 'Cart version conflict', {
              currentVersion: cart.version,
            });
          }

          if (
            cart.currency_code !== storeConfig.defaultCurrencyCode ||
            cart.currency_exponent !== storeConfig.defaultCurrencyExponent
          ) {
            throw new AppError(
              409,
              'CURRENCY_MISMATCH',
              `Cart currency ${cart.currency_code} does not match store currency ${storeConfig.defaultCurrencyCode}`,
            );
          }

          // 2. Lock cart items in ascending ID order FOR UPDATE
          const cartItems = await tx.$queryRaw<SqlLockedCartItemRow[]>`
            SELECT
              id::text AS id,
              cart_id::text AS cart_id,
              product_id::text AS product_id,
              variant_id::text AS variant_id,
              quantity
            FROM cart_items
            WHERE cart_id = ${cart.id}::uuid
            ORDER BY id ASC
            FOR UPDATE
          `;

          if (cartItems.length === 0) {
            throw new AppError(409, 'EMPTY_CART', 'Cart is empty');
          }

          const variantIds: string[] = [];
          for (const item of cartItems) {
            if (!item.variant_id) {
              throw new AppError(
                409,
                'UNSUPPORTED_LEGACY_ITEM',
                'Cart contains an unsupported legacy item without a variant',
              );
            }
            if (item.quantity < 1 || item.quantity > env.MAX_CART_ITEM_QUANTITY) {
              throw new AppError(
                409,
                'CART_ITEM_QUANTITY_LIMIT_EXCEEDED',
                `Item quantity cannot exceed ${env.MAX_CART_ITEM_QUANTITY}`,
              );
            }
            variantIds.push(item.variant_id);
          }

          const uniqueVariantIds = [...new Set(variantIds)].sort();
          if (uniqueVariantIds.length !== cartItems.length) {
            throw new AppError(409, 'CART_STATE_ERROR', 'Duplicate variant entries in cart');
          }

          // 3. Shared categories_hierarchy advisory lock (32-bit hashtext)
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

          // 4. Lock all ancestor categories in ascending ID order FOR SHARE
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
              chain.length > 0 &&
              chain.every((p) => categoriesById.get(p.ancestor_id)?.is_active === true);
            activeCategoryChainByLeafId.set(leafId, allActive);
          }

          // 5. Lock products in ascending ID order FOR SHARE
          const productsById = new Map<string, SqlLockedProductRow>();
          if (productIds.length > 0) {
            const lockedProducts = await tx.$queryRaw<SqlLockedProductRow[]>`
              SELECT id::text AS id, category_id::text AS category_id, name, is_active
              FROM products
              WHERE id IN (${Prisma.join(productIds.map((id) => Prisma.sql`${id}::uuid`))})
              ORDER BY id ASC
              FOR SHARE
            `;
            for (const p of lockedProducts) {
              productsById.set(p.id, p);
            }
          }

          // 6. Lock product_variants in ascending ID order FOR UPDATE
          const variantsById = new Map<string, SqlLockedVariantRow>();
          const lockedVariants = await tx.$queryRaw<SqlLockedVariantRow[]>`
            SELECT
              id::text AS id,
              product_id::text AS product_id,
              sku,
              title,
              price_minor,
              currency_code,
              currency_exponent,
              stock_quantity,
              reserved_quantity,
              is_active
            FROM product_variants
            WHERE id IN (${Prisma.join(uniqueVariantIds.map((id) => Prisma.sql`${id}::uuid`))})
            ORDER BY id ASC
            FOR UPDATE
          `;
          for (const v of lockedVariants) {
            variantsById.set(v.id, v);
          }

          const productImages =
            productIds.length > 0
              ? await tx.productImage.findMany({
                  where: {
                    productId: { in: productIds },
                    OR: [{ variantId: null }, { variantId: { in: uniqueVariantIds } }],
                  },
                  orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }, { id: 'asc' }],
                  select: {
                    id: true,
                    productId: true,
                    variantId: true,
                    url: true,
                    altText: true,
                    sortOrder: true,
                    isPrimary: true,
                  },
                })
              : [];

          // Validate every item and compute authoritative BigInt line totals
          let subtotalMinor = 0n;
          const preparedItems: Array<{
            productId: string;
            variantId: string;
            productNameSnapshot: string;
            variantTitleSnapshot: string;
            skuSnapshot: string;
            imageUrlSnapshot: string | null;
            quantity: number;
            unitPriceMinor: bigint;
            lineTotalMinor: bigint;
            currencyCode: string;
            currencyExponent: number;
          }> = [];

          for (const item of cartItems) {
            const variantId = item.variant_id!;
            const variant = variantsById.get(variantId);
            if (!variant) {
              throw new AppError(404, 'VARIANT_NOT_FOUND', `Product variant ${variantId} not found`);
            }
            const product = productsById.get(variant.product_id);
            const categoryActive = product
              ? activeCategoryChainByLeafId.get(product.category_id) === true
              : false;

            if (!product || !product.is_active || !variant.is_active || !categoryActive) {
              throw new AppError(
                409,
                'ITEM_UNAVAILABLE',
                `Item ${variant.sku} is currently unavailable`,
              );
            }

            if (
              variant.currency_code !== storeConfig.defaultCurrencyCode ||
              variant.currency_exponent !== storeConfig.defaultCurrencyExponent
            ) {
              throw new AppError(
                409,
                'CURRENCY_MISMATCH',
                `Variant currency ${variant.currency_code} does not match store currency ${storeConfig.defaultCurrencyCode}`,
              );
            }

            const available = variant.stock_quantity - variant.reserved_quantity;
            if (available < item.quantity) {
              throw new AppError(
                409,
                'INSUFFICIENT_STOCK',
                `Insufficient available stock for variant ${variantId}`,
              );
            }

            const unitPriceMinor = variant.price_minor;
            const lineTotalMinor = unitPriceMinor * BigInt(item.quantity);
            subtotalMinor += lineTotalMinor;

            const eligibleImages = productImages.filter(
              (img) =>
                img.productId === product.id &&
                (img.variantId === null || img.variantId === variant.id),
            );
            const primaryImage = selectPrimaryImage(eligibleImages);

            preparedItems.push({
              productId: product.id,
              variantId: variant.id,
              productNameSnapshot: product.name,
              variantTitleSnapshot: variant.title,
              skuSnapshot: variant.sku,
              imageUrlSnapshot: primaryImage?.url ?? null,
              quantity: item.quantity,
              unitPriceMinor,
              lineTotalMinor,
              currencyCode: variant.currency_code,
              currencyExponent: variant.currency_exponent,
            });
          }

          const discountMinor = 0n;
          const shippingFeeMinor =
            storeConfig.freeShippingThresholdMinor !== null &&
            subtotalMinor >= storeConfig.freeShippingThresholdMinor
              ? 0n
              : storeConfig.flatShippingFeeMinor;
          const taxMinor = calculateHalfUpTaxMinor(subtotalMinor, storeConfig.taxRateBps);
          const totalMinor = subtotalMinor + shippingFeeMinor + taxMinor - discountMinor;

          if (totalMinor <= 0n) {
            throw new AppError(
              409,
              'INVALID_ORDER_TOTAL',
              'Order total must be greater than zero',
            );
          }

          // 7. Create Order with operation-scoped P2002 classification
          const orderNumber = orderNumberGenerator();
          const addr = parsedBody.shippingAddress;
          let createdOrder;
          try {
            createdOrder = await tx.order.create({
              data: {
                orderNumber,
                userId,
                idempotencyKey: parsedKey,
                orderStatus: 'CONFIRMED',
                paymentStatus: 'UNPAID',
                paymentMethod: 'COD',
                subtotalMinor,
                shippingFeeMinor,
                discountMinor,
                taxMinor,
                totalMinor,
                currencyCode: storeConfig.defaultCurrencyCode,
                currencyExponent: storeConfig.defaultCurrencyExponent,
                shippingRecipientName: addr.recipientName,
                shippingPhone: addr.phone,
                shippingCountry: addr.country,
                shippingRegion: addr.region,
                shippingCity: addr.city,
                shippingAddressLine1: addr.addressLine1,
                shippingAddressLine2: addr.addressLine2,
                shippingPostalCode: addr.postalCode,
                shippingNotes: addr.notes,
              },
            });
          } catch (err) {
            if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
              classifyOrderCreateP2002(err, orderIdempotencyP2002Errors, orderNumberP2002Errors);
            }
            throw err;
          }

          await tx.orderItem.createMany({
            data: preparedItems.map((item) => ({
              orderId: createdOrder.id,
              productId: item.productId,
              variantId: item.variantId,
              productNameSnapshot: item.productNameSnapshot,
              variantTitleSnapshot: item.variantTitleSnapshot,
              skuSnapshot: item.skuSnapshot,
              imageUrlSnapshot: item.imageUrlSnapshot,
              quantity: item.quantity,
              unitPriceMinor: item.unitPriceMinor,
              lineTotalMinor: item.lineTotalMinor,
              currencyCode: item.currencyCode,
              currencyExponent: item.currencyExponent,
            })),
          });

          await tx.payment.create({
            data: {
              orderId: createdOrder.id,
              provider: 'COD',
              status: 'PENDING',
              amountMinor: totalMinor,
              currencyCode: storeConfig.defaultCurrencyCode,
              currencyExponent: storeConfig.defaultCurrencyExponent,
            },
          });

          await tx.orderStatusHistory.create({
            data: {
              orderId: createdOrder.id,
              fromStatus: null,
              toStatus: 'CONFIRMED',
              changedById: userId,
              reason: 'COD order placed',
            },
          });

          // 8. Reserve inventory atomically via composable inventory service
          await reserveInventoryForOrder(tx, {
            orderId: createdOrder.id,
            items: preparedItems.map((item) => ({
              variantId: item.variantId,
              quantity: item.quantity,
            })),
            performedById: userId,
            reason: 'Order checkout reservation',
          });

          // 9. Clear cart items and increment cart version
          await tx.$executeRaw`
            DELETE FROM cart_items WHERE cart_id = ${cart.id}::uuid
          `;
          await tx.$executeRaw`
            UPDATE carts
            SET version = version + 1,
                updated_at = clock_timestamp()
            WHERE id = ${cart.id}::uuid
          `;

          if (deps.onBeforeIdempotencyCompletion) {
            await deps.onBeforeIdempotencyCompletion(tx, createdOrder.id);
          }

          const hydrated = await fetchOrderDetailByIdempotencyKey(tx, userId, parsedKey);
          if (!hydrated) {
            throw new AppError(500, 'ORDER_CREATION_ERROR', 'Failed to load created order');
          }

          return {
            statusCode: 201,
            orderId: createdOrder.id,
            body: { order: hydrated.dto },
          };
        },
      },
      db,
    );

    return {
      replayed: execution.replayed,
      statusCode: execution.statusCode,
      order: execution.body.order,
    };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && orderNumberP2002Errors.has(err)) {
      throw new AppError(
        409,
        'ORDER_NUMBER_CONFLICT',
        'Unable to allocate a unique order number; please retry',
      );
    }
    throw err;
  }
}
