export type OrderStatus =
  | 'PENDING_PAYMENT'
  | 'CONFIRMED'
  | 'PROCESSING'
  | 'SHIPPED'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus =
  | 'UNPAID'
  | 'PENDING'
  | 'AUTHORIZED'
  | 'PAID'
  | 'FAILED'
  | 'PARTIALLY_REFUNDED'
  | 'REFUNDED';

export type PaymentMethod = 'CHAPA' | 'COD';

export type PaymentProvider = 'CHAPA' | 'COD';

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

export interface CheckoutOrderInput {
  paymentMethod: 'COD';
  expectedCartVersion?: number;
  shippingAddress: OrderShippingAddressDto;
}

export interface CheckoutOrderResponseData {
  order: OrderDetailDto;
}
