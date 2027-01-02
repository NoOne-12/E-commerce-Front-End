import type {
  CheckoutOrderInput,
  CheckoutOrderResponseData,
} from '../types/order.ts';
import { apiClient } from './apiClient.ts';

/**
 * Generates an idempotency key matching backend `idempotencyKeySchema` (`/^[A-Za-z0-9._:-]+$/`).
 */
export function createOrderIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const randomPart = Math.random().toString(36).slice(2, 12);
  return `order_${Date.now().toString(36)}_${randomPart}`;
}

/**
 * Submits an idempotent COD checkout request to `/api/v1/orders`.
 */
export function checkoutOrder(
  input: CheckoutOrderInput,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<CheckoutOrderResponseData> {
  return apiClient.post<CheckoutOrderResponseData>('/orders', input, {
    includeAuth: true,
    includeCsrf: false,
    skipAuthRefresh: false,
    headers: {
      'Idempotency-Key': idempotencyKey,
    },
    signal,
  });
}
