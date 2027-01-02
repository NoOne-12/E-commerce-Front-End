import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth.ts';
import { useCart } from '../hooks/useCart.ts';
import { ApiError } from '../services/apiClient.ts';
import { checkoutOrder, createOrderIdempotencyKey } from '../services/ordersApi.ts';
import type { CartMergeAdjustmentAction } from '../types/cart.ts';
import type {
  OrderDetailDto,
  OrderShippingAddressDto,
} from '../types/order.ts';
import { formatMinorCurrency } from '../utils/currency.ts';

const MAX_RECIPIENT_NAME_LENGTH = 120;
const MIN_PHONE_LENGTH = 3;
const MAX_PHONE_LENGTH = 32;
const MIN_COUNTRY_LENGTH = 2;
const MAX_COUNTRY_LENGTH = 80;
const MAX_REGION_LENGTH = 100;
const MAX_CITY_LENGTH = 100;
const MAX_ADDRESS_LINE_LENGTH = 200;
const MAX_POSTAL_CODE_LENGTH = 32;
const MAX_SHIPPING_NOTES_LENGTH = 500;

interface ShippingFormValues {
  recipientName: string;
  phone: string;
  country: string;
  region: string;
  city: string;
  addressLine1: string;
  addressLine2: string;
  postalCode: string;
  notes: string;
}

type ShippingFieldName = keyof ShippingFormValues;
type ShippingFieldErrors = Partial<Record<ShippingFieldName, string>>;

interface PendingIdempotencyState {
  payloadSignature: string;
  key: string;
}

function normalizeRequiredText(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

function normalizeOptionalText(raw: string): string | null {
  const normalized = normalizeRequiredText(raw);
  return normalized.length === 0 ? null : normalized;
}

function normalizeShippingAddress(values: ShippingFormValues): OrderShippingAddressDto {
  return {
    recipientName: normalizeRequiredText(values.recipientName),
    phone: normalizeRequiredText(values.phone),
    country: normalizeRequiredText(values.country),
    region: normalizeOptionalText(values.region),
    city: normalizeRequiredText(values.city),
    addressLine1: normalizeRequiredText(values.addressLine1),
    addressLine2: normalizeOptionalText(values.addressLine2),
    postalCode: normalizeOptionalText(values.postalCode),
    notes: normalizeOptionalText(values.notes),
  };
}

function validateShippingForm(values: ShippingFormValues): ShippingFieldErrors {
  const errors: ShippingFieldErrors = {};
  const normalized = normalizeShippingAddress(values);

  if (normalized.recipientName.length < 1) {
    errors.recipientName = 'Recipient name is required.';
  } else if (normalized.recipientName.length > MAX_RECIPIENT_NAME_LENGTH) {
    errors.recipientName = `Recipient name must not exceed ${MAX_RECIPIENT_NAME_LENGTH} characters.`;
  }

  if (normalized.phone.length < MIN_PHONE_LENGTH) {
    errors.phone = `Phone number must be at least ${MIN_PHONE_LENGTH} characters.`;
  } else if (normalized.phone.length > MAX_PHONE_LENGTH) {
    errors.phone = `Phone number must not exceed ${MAX_PHONE_LENGTH} characters.`;
  }

  if (normalized.country.length < MIN_COUNTRY_LENGTH) {
    errors.country = `Country must be at least ${MIN_COUNTRY_LENGTH} characters.`;
  } else if (normalized.country.length > MAX_COUNTRY_LENGTH) {
    errors.country = `Country must not exceed ${MAX_COUNTRY_LENGTH} characters.`;
  }

  if (normalized.region !== null && normalized.region.length > MAX_REGION_LENGTH) {
    errors.region = `Region must not exceed ${MAX_REGION_LENGTH} characters.`;
  }

  if (normalized.city.length < 1) {
    errors.city = 'City is required.';
  } else if (normalized.city.length > MAX_CITY_LENGTH) {
    errors.city = `City must not exceed ${MAX_CITY_LENGTH} characters.`;
  }

  if (normalized.addressLine1.length < 1) {
    errors.addressLine1 = 'Address line 1 is required.';
  } else if (normalized.addressLine1.length > MAX_ADDRESS_LINE_LENGTH) {
    errors.addressLine1 = `Address line 1 must not exceed ${MAX_ADDRESS_LINE_LENGTH} characters.`;
  }

  if (
    normalized.addressLine2 !== null &&
    normalized.addressLine2.length > MAX_ADDRESS_LINE_LENGTH
  ) {
    errors.addressLine2 = `Address line 2 must not exceed ${MAX_ADDRESS_LINE_LENGTH} characters.`;
  }

  if (
    normalized.postalCode !== null &&
    normalized.postalCode.length > MAX_POSTAL_CODE_LENGTH
  ) {
    errors.postalCode = `Postal code must not exceed ${MAX_POSTAL_CODE_LENGTH} characters.`;
  }

  if (normalized.notes !== null && normalized.notes.length > MAX_SHIPPING_NOTES_LENGTH) {
    errors.notes = `Delivery notes must not exceed ${MAX_SHIPPING_NOTES_LENGTH} characters.`;
  }

  return errors;
}

const SHIPPING_FIELDS: readonly ShippingFieldName[] = [
  'recipientName',
  'phone',
  'country',
  'region',
  'city',
  'addressLine1',
  'addressLine2',
  'postalCode',
  'notes',
];

function extractValidationDetails(details: unknown): {
  fieldErrors: ShippingFieldErrors;
  summaryMessage: string | null;
} {
  if (typeof details !== 'object' || details === null) {
    return { fieldErrors: {}, summaryMessage: null };
  }

  const record = details as Record<string, unknown>;
  const fieldErrors: ShippingFieldErrors = {};

  for (const field of SHIPPING_FIELDS) {
    const value = record[field];
    if (Array.isArray(value) && typeof value[0] === 'string') {
      fieldErrors[field] = value[0];
    }
  }

  const shippingAddressMessages = record.shippingAddress;
  const summaryMessage =
    Array.isArray(shippingAddressMessages) &&
    typeof shippingAddressMessages[0] === 'string'
      ? shippingAddressMessages[0]
      : null;

  return { fieldErrors, summaryMessage };
}

function formatAdjustmentLabel(action: CartMergeAdjustmentAction): string {
  switch (action) {
    case 'QUANTITY_CLAMPED':
      return 'quantity adjusted to available stock or cart limit';
    case 'REMOVED_OUT_OF_STOCK':
      return 'removed because it is out of stock';
    case 'REMOVED_UNAVAILABLE':
      return 'removed because it is no longer available';
  }
}

function formatOrderStatusLabel(status: string): string {
  return status.replace(/_/g, ' ');
}

function CheckoutLoadingSkeleton() {
  return (
    <div role="status" aria-live="polite" aria-busy="true" className="space-y-6">
      <span className="sr-only">Loading checkout...</span>
      <div
        aria-hidden="true"
        className="h-9 w-48 animate-pulse rounded-lg bg-[var(--color-surface-subtle)]"
      />
      <div aria-hidden="true" className="grid gap-6 lg:grid-cols-12 lg:items-start">
        <div className="space-y-4 rounded-2xl border border-neutral-200 bg-white p-6 lg:col-span-7">
          <div className="h-6 w-44 animate-pulse rounded bg-[var(--color-surface-subtle)]" />
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="h-11 animate-pulse rounded-xl bg-[var(--color-surface-muted)]" />
            <div className="h-11 animate-pulse rounded-xl bg-[var(--color-surface-muted)]" />
          </div>
          <div className="h-11 animate-pulse rounded-xl bg-[var(--color-surface-muted)]" />
          <div className="h-11 animate-pulse rounded-xl bg-[var(--color-surface-muted)]" />
        </div>
        <div className="space-y-4 rounded-2xl border border-neutral-200 bg-white p-6 lg:col-span-5">
          <div className="h-6 w-36 animate-pulse rounded bg-[var(--color-surface-subtle)]" />
          <div className="h-20 animate-pulse rounded-xl bg-[var(--color-surface-muted)]" />
          <div className="h-12 animate-pulse rounded-full bg-[var(--color-surface-muted)]" />
        </div>
      </div>
    </div>
  );
}

interface OrderConfirmationViewProps {
  order: OrderDetailDto;
  cartSyncWarning: string | null;
}

function OrderConfirmationView({ order, cartSyncWarning }: OrderConfirmationViewProps) {
  const formatAmount = (minor: string) =>
    formatMinorCurrency(minor, order.currencyCode, order.currencyExponent);

  const addr = order.shippingAddress;

  return (
    <section aria-labelledby="order-confirmation-heading" className="mx-auto max-w-4xl space-y-6">
      <div className="rounded-2xl border border-neutral-200 bg-[var(--color-surface-muted)] p-6 sm:p-8">
        <p className="text-xs font-semibold uppercase tracking-wider text-[var(--color-brand-accent)]">
          Order Confirmed
        </p>
        <h1
          id="order-confirmation-heading"
          className="mt-2 text-2xl font-bold tracking-tight text-black sm:text-3xl"
        >
          Thank you for your order
        </h1>
        <p className="mt-2 text-sm text-neutral-700">
          Your Cash on Delivery order has been placed and reserved.
        </p>

        <dl className="mt-6 grid gap-4 rounded-xl bg-white p-4 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <dt className="text-xs font-semibold uppercase tracking-wider text-neutral-500">
              Order Number
            </dt>
            <dd className="mt-1 text-sm font-bold text-black">{order.orderNumber}</dd>
          </div>
          <div>
            <dt className="text-xs font-semibold uppercase tracking-wider text-neutral-500">
              Order Status
            </dt>
            <dd className="mt-1 text-sm font-semibold text-black">
              {formatOrderStatusLabel(order.orderStatus)}
            </dd>
          </div>
          <div>
            <dt className="text-xs font-semibold uppercase tracking-wider text-neutral-500">
              Payment Method
            </dt>
            <dd className="mt-1 text-sm font-semibold text-black">
              {order.paymentMethod === 'COD' ? 'Cash on Delivery (COD)' : order.paymentMethod}
            </dd>
          </div>
          <div>
            <dt className="text-xs font-semibold uppercase tracking-wider text-neutral-500">
              Payment Status
            </dt>
            <dd className="mt-1 text-sm font-semibold text-black">
              {formatOrderStatusLabel(order.paymentStatus)}
            </dd>
          </div>
        </dl>
      </div>

      {cartSyncWarning && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-2xl border border-neutral-300 bg-[var(--color-surface-muted)] px-4 py-3 text-sm text-neutral-800"
        >
          {cartSyncWarning}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-12 lg:items-start">
        <div className="space-y-6 lg:col-span-7">
          <div className="rounded-2xl border border-neutral-200 bg-white p-5 sm:p-6">
            <h2 className="text-lg font-bold tracking-tight text-black">Shipping Details</h2>
            <address className="mt-3 space-y-1 text-sm not-italic text-neutral-700">
              <p className="font-semibold text-black">{addr.recipientName}</p>
              <p>{addr.phone}</p>
              <p>{addr.addressLine1}</p>
              {addr.addressLine2 && <p>{addr.addressLine2}</p>}
              <p>
                {[addr.city, addr.region, addr.postalCode].filter(Boolean).join(', ')}
              </p>
              <p>{addr.country}</p>
              {addr.notes && (
                <p className="pt-2 text-xs text-neutral-600">Notes: {addr.notes}</p>
              )}
            </address>
          </div>

          <div className="rounded-2xl border border-neutral-200 bg-white p-5 sm:p-6">
            <h2 className="text-lg font-bold tracking-tight text-black">
              Items ({order.itemCount})
            </h2>
            <ul className="mt-4 divide-y divide-neutral-200">
              {order.items.map((item) => (
                <li key={item.id} className="flex items-start justify-between gap-4 py-3 first:pt-0 last:pb-0">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-black">
                      {item.productNameSnapshot}
                    </p>
                    {item.variantTitleSnapshot && (
                      <p className="text-xs text-neutral-600">{item.variantTitleSnapshot}</p>
                    )}
                    {item.skuSnapshot && (
                      <p className="text-xs text-neutral-500">SKU: {item.skuSnapshot}</p>
                    )}
                    <p className="mt-1 text-xs text-neutral-600">Qty: {item.quantity}</p>
                  </div>
                  <p className="shrink-0 text-sm font-semibold text-black">
                    {formatMinorCurrency(
                      item.lineTotalMinor,
                      item.currencyCode,
                      item.currencyExponent,
                    )}
                  </p>
                </li>
              ))}
            </ul>
          </div>
        </div>

        <aside className="rounded-2xl border border-neutral-200 bg-white p-5 sm:p-6 lg:col-span-5">
          <h2 className="text-lg font-bold tracking-tight text-black">Order Totals</h2>
          <dl className="mt-4 space-y-2.5 border-b border-neutral-200 pb-4 text-sm">
            <div className="flex items-center justify-between gap-4 text-neutral-700">
              <dt>Subtotal</dt>
              <dd className="font-medium text-neutral-900">
                {formatAmount(order.subtotalMinor)}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4 text-neutral-700">
              <dt>Shipping</dt>
              <dd className="font-medium text-neutral-900">
                {formatAmount(order.shippingFeeMinor)}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4 text-neutral-700">
              <dt>Discount</dt>
              <dd className="font-medium text-neutral-900">
                {formatAmount(order.discountMinor)}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4 text-neutral-700">
              <dt>Tax</dt>
              <dd className="font-medium text-neutral-900">{formatAmount(order.taxMinor)}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-4 border-t border-neutral-200 pt-3">
              <dt className="text-base font-bold text-black">Total</dt>
              <dd className="text-xl font-bold tracking-tight text-black">
                {formatAmount(order.totalMinor)}
              </dd>
            </div>
          </dl>

          <div className="mt-5 flex flex-col gap-3">
            <Link
              to="/orders"
              className="inline-flex min-h-[44px] w-full items-center justify-center rounded-full bg-black px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[var(--color-brand-accent)]"
            >
              View Orders
            </Link>
            <Link
              to="/shop"
              className="inline-flex min-h-[44px] w-full items-center justify-center rounded-full border border-neutral-300 bg-white px-5 py-2.5 text-sm font-semibold text-neutral-900 transition-colors hover:border-black"
            >
              Continue Shopping
            </Link>
          </div>
        </aside>
      </div>
    </section>
  );
}

export function CheckoutPage() {
  const { status: authStatus, user } = useAuth();
  const {
    cart,
    status: cartStatus,
    isMutating: isCartMutating,
    isCustomerOnlyRestricted,
    error: cartError,
    mergeSummary,
    refreshCart,
    dismissMergeSummary,
  } = useCart();

  const [formValues, setFormValues] = useState<ShippingFormValues>({
    recipientName: user?.fullName ?? '',
    phone: user?.phone ?? '',
    country: '',
    region: '',
    city: '',
    addressLine1: '',
    addressLine2: '',
    postalCode: '',
    notes: '',
  });
  const [dirtyFields, setDirtyFields] = useState<{
    recipientName: boolean;
    phone: boolean;
  }>({
    recipientName: false,
    phone: false,
  });
  const [fieldErrors, setFieldErrors] = useState<ShippingFieldErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [confirmedOrder, setConfirmedOrder] = useState<OrderDetailDto | null>(null);
  const [cartSyncWarning, setCartSyncWarning] = useState<string | null>(null);

  const pendingIdempotencyRef = useRef<PendingIdempotencyState | null>(null);
  const submitAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      submitAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!user) {
      return;
    }
    setFormValues((prev) => ({
      ...prev,
      recipientName:
        dirtyFields.recipientName || prev.recipientName.trim().length > 0
          ? prev.recipientName
          : user.fullName,
      phone:
        dirtyFields.phone || prev.phone.trim().length > 0
          ? prev.phone
          : (user.phone ?? ''),
    }));
  }, [user, dirtyFields.recipientName, dirtyFields.phone]);

  if (confirmedOrder) {
    return (
      <OrderConfirmationView
        order={confirmedOrder}
        cartSyncWarning={cartSyncWarning}
      />
    );
  }

  const isInitializing =
    authStatus === 'loading' ||
    cartStatus === 'loading' ||
    (cartStatus === 'idle' && !isCustomerOnlyRestricted && cart === null && cartError === null);

  if (isInitializing) {
    return <CheckoutLoadingSkeleton />;
  }

  if (isCustomerOnlyRestricted) {
    return (
      <section className="mx-auto max-w-2xl rounded-2xl bg-[var(--color-surface-muted)] p-8 text-center sm:p-10">
        <p className="text-xs font-semibold uppercase tracking-wider text-[var(--color-brand-accent)]">
          Customer Accounts Only
        </p>
        <h1 className="mt-2 text-2xl font-bold tracking-tight text-black sm:text-3xl">
          Checkout Unavailable for Admin Accounts
        </h1>
        <p className="mt-3 text-sm text-neutral-700 sm:text-base">
          Checkout is restricted to customer accounts. Use the admin dashboard to manage
          catalog and orders.
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-3">
          <Link
            to="/admin"
            className="inline-flex min-h-[44px] items-center justify-center rounded-full bg-black px-6 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[var(--color-brand-accent)]"
          >
            Go to Admin Dashboard
          </Link>
          <Link
            to="/shop"
            className="inline-flex min-h-[44px] items-center justify-center rounded-full border border-neutral-300 bg-white px-6 py-2.5 text-sm font-semibold text-neutral-900 transition-colors hover:border-black"
          >
            Browse Shop
          </Link>
        </div>
      </section>
    );
  }

  if (cartStatus === 'error' && cart === null) {
    return (
      <section className="mx-auto max-w-2xl">
        <div
          role="alert"
          className="rounded-2xl border border-[var(--color-brand-accent)]/30 bg-[var(--color-surface-muted)] p-6 sm:p-8"
        >
          <h1 className="text-xl font-bold tracking-tight text-black sm:text-2xl">
            Unable to load your cart for checkout
          </h1>
          <p className="mt-2 text-sm text-neutral-700">
            {cartError?.message ?? 'An unexpected error occurred while loading your cart.'}
          </p>
          <div className="mt-5 flex flex-wrap gap-3">
            <button
              type="button"
              onClick={() => {
                void refreshCart();
              }}
              className="inline-flex min-h-[44px] items-center justify-center rounded-full bg-black px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-[var(--color-brand-accent)]"
            >
              Try again
            </button>
            <Link
              to="/cart"
              className="inline-flex min-h-[44px] items-center justify-center rounded-full border border-neutral-300 bg-white px-5 py-2 text-sm font-semibold text-neutral-900 transition-colors hover:border-black"
            >
              Back to Cart
            </Link>
          </div>
        </div>
      </section>
    );
  }

  const items = cart?.items ?? [];
  const isEmpty = cart === null || items.length === 0;

  if (isEmpty) {
    return (
      <section className="mx-auto max-w-2xl rounded-2xl bg-[var(--color-surface-muted)] p-8 text-center sm:p-12">
        <h1 className="text-2xl font-bold tracking-tight text-black">
          Your cart is empty
        </h1>
        <p className="mx-auto mt-2 max-w-md text-sm text-neutral-700">
          {submitError ??
            'Add items to your shopping cart before proceeding to checkout.'}
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-3">
          <Link
            to="/shop"
            className="inline-flex min-h-[44px] items-center justify-center rounded-full bg-black px-6 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[var(--color-brand-accent)]"
          >
            Continue Shopping
          </Link>
          <Link
            to="/cart"
            className="inline-flex min-h-[44px] items-center justify-center rounded-full border border-neutral-300 bg-white px-6 py-2.5 text-sm font-semibold text-neutral-900 transition-colors hover:border-black"
          >
            View Cart
          </Link>
        </div>
      </section>
    );
  }

  const canSubmitCheckout =
    authStatus === 'authenticated' &&
    cartStatus === 'ready' &&
    !isCartMutating &&
    cart.checkoutEligible &&
    items.length > 0;

  const updateField = (field: ShippingFieldName, value: string) => {
    if (field === 'recipientName') {
      setDirtyFields((prev) => ({ ...prev, recipientName: true }));
    } else if (field === 'phone') {
      setDirtyFields((prev) => ({ ...prev, phone: true }));
    }
    setFormValues((prev) => ({ ...prev, [field]: value }));
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (isSubmitting || !canSubmitCheckout) {
      return;
    }

    setSubmitError(null);
    const validationErrors = validateShippingForm(formValues);
    if (Object.keys(validationErrors).length > 0) {
      setFieldErrors(validationErrors);
      return;
    }

    setFieldErrors({});
    const normalizedAddress = normalizeShippingAddress(formValues);
    const payload = {
      expectedCartVersion: cart.version,
      paymentMethod: 'COD' as const,
      shippingAddress: normalizedAddress,
    };
    const payloadSignature = JSON.stringify(payload);

    let idempotencyKey: string;
    if (
      pendingIdempotencyRef.current &&
      pendingIdempotencyRef.current.payloadSignature === payloadSignature
    ) {
      idempotencyKey = pendingIdempotencyRef.current.key;
    } else {
      idempotencyKey = createOrderIdempotencyKey();
      pendingIdempotencyRef.current = {
        payloadSignature,
        key: idempotencyKey,
      };
    }

    submitAbortRef.current?.abort();
    const controller = new AbortController();
    submitAbortRef.current = controller;
    setIsSubmitting(true);

    try {
      const response = await checkoutOrder(payload, idempotencyKey, controller.signal);
      pendingIdempotencyRef.current = null;
      setConfirmedOrder(response.order);

      try {
        await refreshCart();
      } catch {
        setCartSyncWarning(
          'Your order was placed successfully, but we could not refresh your cart count immediately.',
        );
      }
    } catch (err: unknown) {
      if (err instanceof ApiError && err.isAborted) {
        return;
      }

      if (err instanceof ApiError) {
        if (err.code === 'CART_VERSION_CONFLICT') {
          pendingIdempotencyRef.current = null;
          setSubmitError(
            'Your cart was updated while you were checking out. We refreshed your cart—please review the updated items and subtotal before submitting again.',
          );
          void refreshCart().catch(() => undefined);
          return;
        }

        if (err.code === 'EMPTY_CART') {
          pendingIdempotencyRef.current = null;
          setSubmitError(
            err.message || 'Your cart is empty. Add items before placing an order.',
          );
          void refreshCart().catch(() => undefined);
          return;
        }

        if (err.code === 'UNAVAILABLE_ITEMS' || err.code === 'ITEM_UNAVAILABLE') {
          pendingIdempotencyRef.current = null;
          setSubmitError(
            `${err.message} We refreshed your cart—please review unavailable items in your cart.`,
          );
          void refreshCart().catch(() => undefined);
          return;
        }

        if (err.code === 'INSUFFICIENT_STOCK') {
          pendingIdempotencyRef.current = null;
          setSubmitError(
            `${err.message} We refreshed your cart—please adjust item quantities before retrying.`,
          );
          void refreshCart().catch(() => undefined);
          return;
        }

        if (err.code === 'VALIDATION_ERROR') {
          pendingIdempotencyRef.current = null;
          const extracted = extractValidationDetails(err.details);
          setFieldErrors(extracted.fieldErrors);
          setSubmitError(extracted.summaryMessage ?? err.message);
          return;
        }

        if (
          err.code === 'IDEMPOTENCY_IN_PROGRESS' ||
          err.isNetworkError ||
          err.isTimeout ||
          err.status >= 500
        ) {
          setSubmitError(
            err.code === 'IDEMPOTENCY_IN_PROGRESS'
              ? 'Your previous order submission is still being processed. You can safely retry with the same details.'
              : `${err.message} Your order details have been preserved—you can safely retry.`,
          );
          return;
        }

        setSubmitError(err.message);
        return;
      }

      if (err instanceof Error) {
        setSubmitError(err.message);
      } else {
        setSubmitError('Unable to complete checkout. Please try again.');
      }
    } finally {
      if (submitAbortRef.current === controller) {
        submitAbortRef.current = null;
      }
      setIsSubmitting(false);
    }
  };

  const subtotalFormatted = formatMinorCurrency(
    cart.subtotalMinor,
    cart.currencyCode,
    cart.currencyExponent,
  );
  const itemCountLabel = cart.itemCount === 1 ? '1 item' : `${cart.itemCount} items`;

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-neutral-200 pb-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-black sm:text-3xl">
            Checkout
          </h1>
          <p className="mt-1 text-sm text-neutral-600">
            Complete your Cash on Delivery order.
          </p>
        </div>

        <Link
          to="/cart"
          className="inline-flex min-h-[44px] items-center justify-center rounded-full border border-neutral-300 bg-white px-5 py-2 text-sm font-semibold text-neutral-900 transition-colors hover:border-black"
        >
          Back to Cart
        </Link>
      </header>

      {mergeSummary && (
        <div
          role="status"
          aria-live="polite"
          className="flex flex-col justify-between gap-3 rounded-2xl border border-neutral-300 bg-[var(--color-surface-muted)] p-4 sm:flex-row sm:items-start"
        >
          <div className="space-y-1 text-sm text-neutral-800">
            <p className="font-semibold text-black">
              Guest cart merged into your account ({mergeSummary.mergedItemCount}{' '}
              {mergeSummary.mergedItemCount === 1 ? 'item' : 'items'}).
            </p>
            {mergeSummary.adjustments.length > 0 && (
              <ul className="list-disc pl-5 text-xs text-neutral-700">
                {mergeSummary.adjustments.map((adj, index) => (
                  <li key={`${adj.productId}-${adj.variantId ?? 'none'}-${index}`}>
                    Item {formatAdjustmentLabel(adj.action)} (requested{' '}
                    {adj.requestedQuantity}, applied {adj.appliedQuantity}).
                  </li>
                ))}
              </ul>
            )}
          </div>
          <button
            type="button"
            onClick={dismissMergeSummary}
            className="inline-flex min-h-[44px] shrink-0 items-center justify-center rounded-full border border-neutral-300 bg-white px-4 py-1.5 text-xs font-semibold text-neutral-900 transition-colors hover:border-black"
          >
            Dismiss
          </button>
        </div>
      )}

      {cart.hasPriceChanges && (
        <div
          role="note"
          className="rounded-2xl border border-neutral-300 bg-[var(--color-surface-muted)] px-4 py-3 text-sm text-neutral-800"
        >
          One or more item prices in your cart have changed since being added. Review
          your updated subtotal below before placing your order.
        </div>
      )}

      {(!cart.checkoutEligible || cart.hasUnavailableItems) && (
        <div
          role="alert"
          className="flex flex-col justify-between gap-3 rounded-2xl border border-[var(--color-brand-accent)]/30 bg-[var(--color-surface-muted)] p-4 sm:flex-row sm:items-center"
        >
          <div className="space-y-1 text-sm">
            <p className="font-semibold text-[var(--color-brand-accent)]">
              Your cart is not eligible for checkout
            </p>
            <p className="text-neutral-800">
              Some items are unavailable or exceed available stock. Return to your cart to
              adjust or remove them.
            </p>
          </div>
          <Link
            to="/cart"
            className="inline-flex min-h-[44px] shrink-0 items-center justify-center rounded-full bg-black px-5 py-2 text-xs font-semibold text-white transition-colors hover:bg-[var(--color-brand-accent)]"
          >
            Review Cart
          </Link>
        </div>
      )}

      {submitError && (
        <div
          role="alert"
          aria-live="assertive"
          className="rounded-2xl border border-[var(--color-brand-accent)] bg-[var(--color-surface-muted)] px-4 py-3 text-sm font-medium text-[var(--color-brand-accent)]"
        >
          {submitError}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-12 lg:items-start lg:gap-8">
        <section aria-labelledby="shipping-form-heading" className="lg:col-span-7">
          <form
            onSubmit={(e) => void handleSubmit(e)}
            noValidate
            className="space-y-6 rounded-2xl border border-neutral-200 bg-white p-5 sm:p-6"
          >
            <div>
              <h2
                id="shipping-form-heading"
                className="text-lg font-bold tracking-tight text-black"
              >
                Shipping Address
              </h2>
              <p className="mt-1 text-xs text-neutral-600">
                Enter the delivery details for your order.
              </p>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="checkout-recipientName"
                  className="block text-sm font-medium text-neutral-900"
                >
                  Recipient Name <span aria-hidden="true">*</span>
                </label>
                <input
                  id="checkout-recipientName"
                  name="recipientName"
                  type="text"
                  autoComplete="name"
                  required
                  disabled={isSubmitting}
                  value={formValues.recipientName}
                  onChange={(e) => updateField('recipientName', e.target.value)}
                  aria-invalid={Boolean(fieldErrors.recipientName)}
                  aria-describedby={
                    fieldErrors.recipientName ? 'checkout-recipientName-error' : undefined
                  }
                  className="mt-1.5 w-full rounded-xl border border-neutral-300 bg-white px-3.5 py-2.5 text-sm text-neutral-900 focus:border-black focus:outline-none disabled:bg-neutral-100"
                />
                {fieldErrors.recipientName && (
                  <p
                    id="checkout-recipientName-error"
                    className="mt-1 text-xs font-medium text-[var(--color-brand-accent)]"
                  >
                    {fieldErrors.recipientName}
                  </p>
                )}
              </div>

              <div>
                <label
                  htmlFor="checkout-phone"
                  className="block text-sm font-medium text-neutral-900"
                >
                  Phone Number <span aria-hidden="true">*</span>
                </label>
                <input
                  id="checkout-phone"
                  name="phone"
                  type="tel"
                  autoComplete="tel"
                  required
                  disabled={isSubmitting}
                  value={formValues.phone}
                  onChange={(e) => updateField('phone', e.target.value)}
                  aria-invalid={Boolean(fieldErrors.phone)}
                  aria-describedby={fieldErrors.phone ? 'checkout-phone-error' : undefined}
                  className="mt-1.5 w-full rounded-xl border border-neutral-300 bg-white px-3.5 py-2.5 text-sm text-neutral-900 focus:border-black focus:outline-none disabled:bg-neutral-100"
                />
                {fieldErrors.phone && (
                  <p
                    id="checkout-phone-error"
                    className="mt-1 text-xs font-medium text-[var(--color-brand-accent)]"
                  >
                    {fieldErrors.phone}
                  </p>
                )}
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="checkout-country"
                  className="block text-sm font-medium text-neutral-900"
                >
                  Country <span aria-hidden="true">*</span>
                </label>
                <input
                  id="checkout-country"
                  name="country"
                  type="text"
                  autoComplete="country-name"
                  required
                  disabled={isSubmitting}
                  value={formValues.country}
                  onChange={(e) => updateField('country', e.target.value)}
                  aria-invalid={Boolean(fieldErrors.country)}
                  aria-describedby={
                    fieldErrors.country ? 'checkout-country-error' : undefined
                  }
                  className="mt-1.5 w-full rounded-xl border border-neutral-300 bg-white px-3.5 py-2.5 text-sm text-neutral-900 focus:border-black focus:outline-none disabled:bg-neutral-100"
                />
                {fieldErrors.country && (
                  <p
                    id="checkout-country-error"
                    className="mt-1 text-xs font-medium text-[var(--color-brand-accent)]"
                  >
                    {fieldErrors.country}
                  </p>
                )}
              </div>

              <div>
                <label
                  htmlFor="checkout-region"
                  className="block text-sm font-medium text-neutral-900"
                >
                  Region / State (Optional)
                </label>
                <input
                  id="checkout-region"
                  name="region"
                  type="text"
                  autoComplete="address-level1"
                  disabled={isSubmitting}
                  value={formValues.region}
                  onChange={(e) => updateField('region', e.target.value)}
                  aria-invalid={Boolean(fieldErrors.region)}
                  aria-describedby={
                    fieldErrors.region ? 'checkout-region-error' : undefined
                  }
                  className="mt-1.5 w-full rounded-xl border border-neutral-300 bg-white px-3.5 py-2.5 text-sm text-neutral-900 focus:border-black focus:outline-none disabled:bg-neutral-100"
                />
                {fieldErrors.region && (
                  <p
                    id="checkout-region-error"
                    className="mt-1 text-xs font-medium text-[var(--color-brand-accent)]"
                  >
                    {fieldErrors.region}
                  </p>
                )}
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="checkout-city"
                  className="block text-sm font-medium text-neutral-900"
                >
                  City <span aria-hidden="true">*</span>
                </label>
                <input
                  id="checkout-city"
                  name="city"
                  type="text"
                  autoComplete="address-level2"
                  required
                  disabled={isSubmitting}
                  value={formValues.city}
                  onChange={(e) => updateField('city', e.target.value)}
                  aria-invalid={Boolean(fieldErrors.city)}
                  aria-describedby={fieldErrors.city ? 'checkout-city-error' : undefined}
                  className="mt-1.5 w-full rounded-xl border border-neutral-300 bg-white px-3.5 py-2.5 text-sm text-neutral-900 focus:border-black focus:outline-none disabled:bg-neutral-100"
                />
                {fieldErrors.city && (
                  <p
                    id="checkout-city-error"
                    className="mt-1 text-xs font-medium text-[var(--color-brand-accent)]"
                  >
                    {fieldErrors.city}
                  </p>
                )}
              </div>

              <div>
                <label
                  htmlFor="checkout-postalCode"
                  className="block text-sm font-medium text-neutral-900"
                >
                  Postal Code (Optional)
                </label>
                <input
                  id="checkout-postalCode"
                  name="postalCode"
                  type="text"
                  autoComplete="postal-code"
                  disabled={isSubmitting}
                  value={formValues.postalCode}
                  onChange={(e) => updateField('postalCode', e.target.value)}
                  aria-invalid={Boolean(fieldErrors.postalCode)}
                  aria-describedby={
                    fieldErrors.postalCode ? 'checkout-postalCode-error' : undefined
                  }
                  className="mt-1.5 w-full rounded-xl border border-neutral-300 bg-white px-3.5 py-2.5 text-sm text-neutral-900 focus:border-black focus:outline-none disabled:bg-neutral-100"
                />
                {fieldErrors.postalCode && (
                  <p
                    id="checkout-postalCode-error"
                    className="mt-1 text-xs font-medium text-[var(--color-brand-accent)]"
                  >
                    {fieldErrors.postalCode}
                  </p>
                )}
              </div>
            </div>

            <div>
              <label
                htmlFor="checkout-addressLine1"
                className="block text-sm font-medium text-neutral-900"
              >
                Address Line 1 <span aria-hidden="true">*</span>
              </label>
              <input
                id="checkout-addressLine1"
                name="addressLine1"
                type="text"
                autoComplete="address-line1"
                required
                disabled={isSubmitting}
                value={formValues.addressLine1}
                onChange={(e) => updateField('addressLine1', e.target.value)}
                aria-invalid={Boolean(fieldErrors.addressLine1)}
                aria-describedby={
                  fieldErrors.addressLine1 ? 'checkout-addressLine1-error' : undefined
                }
                className="mt-1.5 w-full rounded-xl border border-neutral-300 bg-white px-3.5 py-2.5 text-sm text-neutral-900 focus:border-black focus:outline-none disabled:bg-neutral-100"
              />
              {fieldErrors.addressLine1 && (
                <p
                  id="checkout-addressLine1-error"
                  className="mt-1 text-xs font-medium text-[var(--color-brand-accent)]"
                >
                  {fieldErrors.addressLine1}
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="checkout-addressLine2"
                className="block text-sm font-medium text-neutral-900"
              >
                Address Line 2 (Optional)
              </label>
              <input
                id="checkout-addressLine2"
                name="addressLine2"
                type="text"
                autoComplete="address-line2"
                disabled={isSubmitting}
                value={formValues.addressLine2}
                onChange={(e) => updateField('addressLine2', e.target.value)}
                aria-invalid={Boolean(fieldErrors.addressLine2)}
                aria-describedby={
                  fieldErrors.addressLine2 ? 'checkout-addressLine2-error' : undefined
                }
                className="mt-1.5 w-full rounded-xl border border-neutral-300 bg-white px-3.5 py-2.5 text-sm text-neutral-900 focus:border-black focus:outline-none disabled:bg-neutral-100"
              />
              {fieldErrors.addressLine2 && (
                <p
                  id="checkout-addressLine2-error"
                  className="mt-1 text-xs font-medium text-[var(--color-brand-accent)]"
                >
                  {fieldErrors.addressLine2}
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="checkout-notes"
                className="block text-sm font-medium text-neutral-900"
              >
                Delivery Notes (Optional)
              </label>
              <textarea
                id="checkout-notes"
                name="notes"
                rows={3}
                disabled={isSubmitting}
                value={formValues.notes}
                onChange={(e) => updateField('notes', e.target.value)}
                aria-invalid={Boolean(fieldErrors.notes)}
                aria-describedby={fieldErrors.notes ? 'checkout-notes-error' : undefined}
                className="mt-1.5 w-full rounded-xl border border-neutral-300 bg-white px-3.5 py-2.5 text-sm text-neutral-900 focus:border-black focus:outline-none disabled:bg-neutral-100"
              />
              {fieldErrors.notes && (
                <p
                  id="checkout-notes-error"
                  className="mt-1 text-xs font-medium text-[var(--color-brand-accent)]"
                >
                  {fieldErrors.notes}
                </p>
              )}
            </div>

            <div className="rounded-xl border border-neutral-200 bg-[var(--color-surface-muted)] p-4">
              <h3 className="text-sm font-bold text-black">Payment Method</h3>
              <div className="mt-2 flex items-center gap-3">
                <input
                  id="payment-method-cod"
                  name="paymentMethod"
                  type="radio"
                  checked
                  readOnly
                  className="h-4 w-4 accent-black"
                />
                <label
                  htmlFor="payment-method-cod"
                  className="text-sm font-medium text-neutral-900"
                >
                  Cash on Delivery (COD)
                </label>
              </div>
              <p className="mt-1.5 pl-7 text-xs text-neutral-600">
                Pay in cash upon delivery. Cash on Delivery is the only supported payment
                method.
              </p>
            </div>

            <button
              type="submit"
              disabled={!canSubmitCheckout || isSubmitting}
              className="inline-flex min-h-[44px] w-full items-center justify-center rounded-full bg-black px-6 py-3 text-sm font-semibold text-white transition-colors hover:bg-[var(--color-brand-accent)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isSubmitting
                ? 'Placing Order...'
                : isCartMutating
                  ? 'Updating Cart...'
                  : 'Place COD Order'}
            </button>
          </form>
        </section>

        <aside
          aria-labelledby="checkout-summary-heading"
          className="rounded-2xl border border-neutral-200 bg-white p-5 sm:p-6 lg:col-span-5 lg:sticky lg:top-24"
        >
          <h2
            id="checkout-summary-heading"
            className="text-lg font-bold tracking-tight text-black"
          >
            Order Summary ({itemCountLabel})
          </h2>

          <ul className="mt-4 divide-y divide-neutral-200 border-b border-neutral-200 pb-4">
            {items.map((item) => (
              <li key={item.id} className="flex items-start justify-between gap-4 py-3 first:pt-0 last:pb-0">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-black">{item.productName}</p>
                  {item.variantTitle && (
                    <p className="text-xs text-neutral-600">{item.variantTitle}</p>
                  )}
                  <p className="mt-0.5 text-xs text-neutral-600">Qty: {item.quantity}</p>
                </div>
                <p className="shrink-0 text-sm font-semibold text-black">
                  {formatMinorCurrency(
                    item.lineTotalMinor,
                    cart.currencyCode,
                    cart.currencyExponent,
                  )}
                </p>
              </li>
            ))}
          </ul>

          <dl className="mt-4 space-y-2 text-sm">
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-base font-bold text-black">Cart Subtotal</dt>
              <dd className="text-xl font-bold tracking-tight text-black">
                {subtotalFormatted}
              </dd>
            </div>
          </dl>

          <p className="mt-3 text-xs leading-relaxed text-neutral-600">
            Subtotal reflects your current cart in {cart.currencyCode}. Shipping, taxes,
            and final order totals are calculated and confirmed by the server when your
            order is placed.
          </p>
        </aside>
      </div>
    </div>
  );
}

export default CheckoutPage;
