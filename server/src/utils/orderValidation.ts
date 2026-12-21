import type { OrderStatus, PaymentMethod, PaymentProvider, PaymentStatus } from '@prisma/client';
import { z } from 'zod';
import { expectedVersionSchema } from './cartValidation.js';
import { MAX_INVENTORY_REASON_LENGTH, normalizeOptionalReason } from './inventoryValidation.js';
import { serializeMinorUnits } from './money.js';
import { paginationQuerySchema } from './pagination.js';

export const MAX_RECIPIENT_NAME_LENGTH = 120;
export const MIN_PHONE_LENGTH = 3;
export const MAX_PHONE_LENGTH = 32;
export const MIN_COUNTRY_LENGTH = 2;
export const MAX_COUNTRY_LENGTH = 80;
export const MAX_REGION_LENGTH = 100;
export const MAX_CITY_LENGTH = 100;
export const MAX_ADDRESS_LINE_LENGTH = 200;
export const MAX_POSTAL_CODE_LENGTH = 32;
export const MAX_SHIPPING_NOTES_LENGTH = MAX_INVENTORY_REASON_LENGTH;
export const MAX_LIFECYCLE_REASON_LENGTH = MAX_INVENTORY_REASON_LENGTH;
export const MAX_COD_COLLECTION_REFERENCE_LENGTH = 120;
export const MAX_ORDER_NUMBER_FILTER_LENGTH = 64;

export function normalizeRequiredText(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

export function normalizeOptionalText(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const normalized = normalizeRequiredText(raw);
  return normalized.length === 0 ? null : normalized;
}

function requiredTextSchema(fieldName: string, minLength: number, maxLength: number) {
  return z
    .string({
      required_error: `${fieldName} is required`,
      invalid_type_error: `${fieldName} must be a string`,
    })
    .max(maxLength * 2, `${fieldName} must not exceed ${maxLength} characters`)
    .transform(normalizeRequiredText)
    .refine((val) => val.length >= minLength, {
      message: `${fieldName} must be at least ${minLength} character(s)`,
    })
    .refine((val) => val.length <= maxLength, {
      message: `${fieldName} must not exceed ${maxLength} characters`,
    });
}

function optionalNormalizedTextSchema(fieldName: string, maxLength: number) {
  return z
    .string({
      invalid_type_error: `${fieldName} must be a string`,
    })
    .max(maxLength * 2, `${fieldName} must not exceed ${maxLength} characters`)
    .transform((val) => normalizeOptionalText(val))
    .refine((val) => val === null || val.length <= maxLength, {
      message: `${fieldName} must not exceed ${maxLength} characters`,
    })
    .nullable()
    .optional()
    .transform((val) => val ?? null);
}

export const orderIdSchema = z.string().uuid('orderId must be a valid UUID');

export const orderIdParamsSchema = z
  .object({
    orderId: orderIdSchema,
  })
  .strict();

export const shippingAddressSchema = z
  .object({
    recipientName: requiredTextSchema('recipientName', 1, MAX_RECIPIENT_NAME_LENGTH),
    phone: requiredTextSchema('phone', MIN_PHONE_LENGTH, MAX_PHONE_LENGTH),
    country: requiredTextSchema('country', MIN_COUNTRY_LENGTH, MAX_COUNTRY_LENGTH),
    region: optionalNormalizedTextSchema('region', MAX_REGION_LENGTH),
    city: requiredTextSchema('city', 1, MAX_CITY_LENGTH),
    addressLine1: requiredTextSchema('addressLine1', 1, MAX_ADDRESS_LINE_LENGTH),
    addressLine2: optionalNormalizedTextSchema('addressLine2', MAX_ADDRESS_LINE_LENGTH),
    postalCode: optionalNormalizedTextSchema('postalCode', MAX_POSTAL_CODE_LENGTH),
    notes: optionalNormalizedTextSchema('notes', MAX_SHIPPING_NOTES_LENGTH),
  })
  .strict();

export type NormalizedShippingAddress = z.infer<typeof shippingAddressSchema>;

export const checkoutBodySchema = z
  .object({
    paymentMethod: z.literal('COD', {
      errorMap: () => ({ message: 'Only COD paymentMethod is supported' }),
    }),
    expectedCartVersion: expectedVersionSchema.optional(),
    shippingAddress: shippingAddressSchema,
  })
  .strict();

export type CheckoutBody = z.infer<typeof checkoutBodySchema>;

export const lifecycleReasonSchema = z
  .string({
    invalid_type_error: 'reason must be a string',
  })
  .max(MAX_LIFECYCLE_REASON_LENGTH * 2)
  .transform((val) => normalizeOptionalReason(val))
  .refine(
    (val) => val === null || val.length <= MAX_LIFECYCLE_REASON_LENGTH,
    `reason must not exceed ${MAX_LIFECYCLE_REASON_LENGTH} characters`,
  )
  .nullable()
  .optional()
  .transform((val) => val ?? null);

export const orderLifecycleBodySchema = z
  .object({
    reason: lifecycleReasonSchema,
  })
  .strict();

export type OrderLifecycleBody = z.infer<typeof orderLifecycleBodySchema>;

export const codCollectionReferenceSchema = optionalNormalizedTextSchema(
  'codCollectionReference',
  MAX_COD_COLLECTION_REFERENCE_LENGTH,
);

export const codCollectBodySchema = z
  .object({
    codCollectionReference: codCollectionReferenceSchema,
    reason: lifecycleReasonSchema,
  })
  .strict();

export type CodCollectBody = z.infer<typeof codCollectBodySchema>;

export const orderStatusSchema = z.enum([
  'PENDING_PAYMENT',
  'CONFIRMED',
  'PROCESSING',
  'SHIPPED',
  'DELIVERED',
  'CANCELLED',
]);

export const paymentStatusSchema = z.enum([
  'UNPAID',
  'PENDING',
  'AUTHORIZED',
  'PAID',
  'FAILED',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
]);

export const paymentMethodSchema = z.enum(['CHAPA', 'COD']);

const isoDateTimeQuerySchema = z
  .string()
  .trim()
  .datetime({ offset: true, message: 'Must be a valid ISO-8601 datetime with timezone' })
  .transform((val) => new Date(val));

export const orderListQuerySchema = paginationQuerySchema
  .extend({
    orderStatus: orderStatusSchema.optional(),
    paymentStatus: paymentStatusSchema.optional(),
    fromDate: isoDateTimeQuerySchema.optional(),
    toDate: isoDateTimeQuerySchema.optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.fromDate && data.toDate && data.fromDate > data.toDate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['fromDate'],
        message: 'fromDate must be less than or equal to toDate',
      });
    }
  });

export type OrderListQuery = z.infer<typeof orderListQuerySchema>;

export const adminOrderListQuerySchema = paginationQuerySchema
  .extend({
    orderStatus: orderStatusSchema.optional(),
    paymentStatus: paymentStatusSchema.optional(),
    paymentMethod: paymentMethodSchema.optional(),
    userId: z.string().uuid('userId must be a valid UUID').optional(),
    orderNumber: z
      .string()
      .max(MAX_ORDER_NUMBER_FILTER_LENGTH * 2)
      .transform((val) => normalizeOptionalText(val))
      .refine(
        (val) => val === null || val.length <= MAX_ORDER_NUMBER_FILTER_LENGTH,
        `orderNumber must not exceed ${MAX_ORDER_NUMBER_FILTER_LENGTH} characters`,
      )
      .optional()
      .transform((val) => val ?? undefined),
    fromDate: isoDateTimeQuerySchema.optional(),
    toDate: isoDateTimeQuerySchema.optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.fromDate && data.toDate && data.fromDate > data.toDate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['fromDate'],
        message: 'fromDate must be less than or equal to toDate',
      });
    }
  });

export type AdminOrderListQuery = z.infer<typeof adminOrderListQuerySchema>;

// ============================================================================
// Order DTOs & Mappers
// ============================================================================

export interface OrderShippingAddressDto {
  recipientName: string;
  phone: string;
  country: string;
  region: string | null;
  city: string;
  addressLine1: string;
  addressLine2: string | null;
  postalCode: string | null;
  notes: string | null;
}

export interface OrderItemDto {
  id: string;
  productId: string;
  variantId: string | null;
  productNameSnapshot: string;
  variantTitleSnapshot: string | null;
  skuSnapshot: string | null;
  imageUrlSnapshot: string | null;
  quantity: number;
  unitPriceMinor: string;
  lineTotalMinor: string;
  currencyCode: string;
  currencyExponent: number;
}

export interface OrderPaymentSummaryDto {
  id: string;
  provider: PaymentProvider;
  status: PaymentStatus;
  amountMinor: string;
  currencyCode: string;
  currencyExponent: number;
  paidAt: string | null;
  failedAt: string | null;
  createdAt: string;
}

export interface CustomerOrderStatusHistoryDto {
  id: string;
  fromStatus: OrderStatus | null;
  toStatus: OrderStatus;
  reason: string | null;
  createdAt: string;
}

export interface AdminOrderStatusHistoryDto extends CustomerOrderStatusHistoryDto {
  changedById: string | null;
}

export interface OrderSummaryDto {
  id: string;
  orderNumber: string;
  orderStatus: OrderStatus;
  paymentStatus: PaymentStatus;
  paymentMethod: PaymentMethod;
  itemCount: number;
  subtotalMinor: string;
  shippingFeeMinor: string;
  discountMinor: string;
  taxMinor: string;
  totalMinor: string;
  currencyCode: string;
  currencyExponent: number;
  placedAt: string;
  cancelledAt: string | null;
}

export interface OrderDetailDto extends OrderSummaryDto {
  shippingAddress: OrderShippingAddressDto;
  items: OrderItemDto[];
  payments: OrderPaymentSummaryDto[];
  statusHistory: CustomerOrderStatusHistoryDto[];
}

export interface AdminOrderSummaryDto extends OrderSummaryDto {
  userId: string;
  customerEmail: string;
  customerFullName: string;
  codCollectedAt: string | null;
  codCollectionReference: string | null;
}

export interface AdminOrderDetailDto extends OrderSummaryDto {
  customer: {
    id: string;
    email: string;
    fullName: string;
    phone: string | null;
  };
  shippingAddress: OrderShippingAddressDto;
  items: OrderItemDto[];
  payments: OrderPaymentSummaryDto[];
  statusHistory: AdminOrderStatusHistoryDto[];
  codCollectedAt: string | null;
  codCollectedById: string | null;
  codCollectionReference: string | null;
  soldCountApplied: boolean;
  soldCountReversed: boolean;
}

export function serializeOrderItemDto(item: {
  id: string;
  productId: string;
  variantId: string | null;
  productNameSnapshot: string;
  variantTitleSnapshot: string | null;
  skuSnapshot: string | null;
  imageUrlSnapshot: string | null;
  quantity: number;
  unitPriceMinor: bigint;
  lineTotalMinor: bigint;
  currencyCode: string;
  currencyExponent: number;
}): OrderItemDto {
  return {
    id: item.id,
    productId: item.productId,
    variantId: item.variantId,
    productNameSnapshot: item.productNameSnapshot,
    variantTitleSnapshot: item.variantTitleSnapshot,
    skuSnapshot: item.skuSnapshot,
    imageUrlSnapshot: item.imageUrlSnapshot,
    quantity: item.quantity,
    unitPriceMinor: serializeMinorUnits(item.unitPriceMinor),
    lineTotalMinor: serializeMinorUnits(item.lineTotalMinor),
    currencyCode: item.currencyCode,
    currencyExponent: item.currencyExponent,
  };
}
