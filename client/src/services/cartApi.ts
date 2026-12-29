import type {
  AddCartItemInput,
  CartCsrfResponseData,
  CartResponseData,
  DeleteCartItemInput,
  MergeCartResponseData,
  UpdateCartItemInput,
} from '../types/cart.ts';
import { apiClient } from './apiClient.ts';

/**
 * Generates an idempotency key matching backend `idempotencyKeySchema` (`/^[A-Za-z0-9._:-]+$/`).
 */
export function createCartIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const randomPart = Math.random().toString(36).slice(2, 12);
  return `cart_${Date.now().toString(36)}_${randomPart}`;
}

export function getCartCsrf(signal?: AbortSignal): Promise<CartCsrfResponseData> {
  return apiClient.get<CartCsrfResponseData>('/cart/csrf', {
    includeAuth: false,
    includeCsrf: false,
    skipAuthRefresh: true,
    signal,
  });
}

export function getGuestCart(signal?: AbortSignal): Promise<CartResponseData> {
  return apiClient.get<CartResponseData>('/cart/guest', {
    includeAuth: false,
    includeCsrf: false,
    skipAuthRefresh: true,
    signal,
  });
}

export function addGuestCartItem(
  input: AddCartItemInput,
  csrfToken: string,
  signal?: AbortSignal,
): Promise<CartResponseData> {
  return apiClient.post<CartResponseData>('/cart/guest/items', input, {
    includeAuth: false,
    includeCsrf: false,
    skipAuthRefresh: true,
    headers: {
      'X-CSRF-Token': csrfToken,
    },
    signal,
  });
}

export function updateGuestCartItem(
  input: UpdateCartItemInput,
  csrfToken: string,
  signal?: AbortSignal,
): Promise<CartResponseData> {
  return apiClient.patch<CartResponseData>(
    `/cart/guest/items/${encodeURIComponent(input.itemId)}`,
    {
      quantity: input.quantity,
      expectedVersion: input.expectedVersion,
    },
    {
      includeAuth: false,
      includeCsrf: false,
      skipAuthRefresh: true,
      headers: {
        'X-CSRF-Token': csrfToken,
      },
      signal,
    },
  );
}

export function deleteGuestCartItem(
  input: DeleteCartItemInput,
  csrfToken: string,
  signal?: AbortSignal,
): Promise<CartResponseData> {
  return apiClient.delete<CartResponseData>(
    `/cart/guest/items/${encodeURIComponent(input.itemId)}`,
    {
      includeAuth: false,
      includeCsrf: false,
      skipAuthRefresh: true,
      query: {
        expectedVersion: input.expectedVersion,
      },
      headers: {
        'X-CSRF-Token': csrfToken,
      },
      signal,
    },
  );
}

export function getCustomerCart(signal?: AbortSignal): Promise<CartResponseData> {
  return apiClient.get<CartResponseData>('/cart', {
    includeAuth: true,
    includeCsrf: false,
    skipAuthRefresh: false,
    signal,
  });
}

export function addCustomerCartItem(
  input: AddCartItemInput,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<CartResponseData> {
  return apiClient.post<CartResponseData>('/cart/items', input, {
    includeAuth: true,
    includeCsrf: false,
    skipAuthRefresh: false,
    headers: {
      'Idempotency-Key': idempotencyKey,
    },
    signal,
  });
}

export function updateCustomerCartItem(
  input: UpdateCartItemInput,
  signal?: AbortSignal,
): Promise<CartResponseData> {
  return apiClient.patch<CartResponseData>(
    `/cart/items/${encodeURIComponent(input.itemId)}`,
    {
      quantity: input.quantity,
      expectedVersion: input.expectedVersion,
    },
    {
      includeAuth: true,
      includeCsrf: false,
      skipAuthRefresh: false,
      signal,
    },
  );
}

export function deleteCustomerCartItem(
  input: DeleteCartItemInput,
  signal?: AbortSignal,
): Promise<CartResponseData> {
  return apiClient.delete<CartResponseData>(
    `/cart/items/${encodeURIComponent(input.itemId)}`,
    {
      includeAuth: true,
      includeCsrf: false,
      skipAuthRefresh: false,
      query: {
        expectedVersion: input.expectedVersion,
      },
      signal,
    },
  );
}

export function mergeGuestCart(
  csrfToken: string,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<MergeCartResponseData> {
  return apiClient.post<MergeCartResponseData>(
    '/cart/merge',
    {},
    {
      includeAuth: true,
      includeCsrf: false,
      skipAuthRefresh: false,
      headers: {
        'X-CSRF-Token': csrfToken,
        'Idempotency-Key': idempotencyKey,
      },
      signal,
    },
  );
}
