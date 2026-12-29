import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useAuth } from '../hooks/useAuth.ts';
import { ApiError } from '../services/apiClient.ts';
import {
  addCustomerCartItem,
  addGuestCartItem,
  createCartIdempotencyKey,
  deleteCustomerCartItem,
  deleteGuestCartItem,
  getCartCsrf,
  getCustomerCart,
  getGuestCart,
  mergeGuestCart,
  updateCustomerCartItem,
  updateGuestCartItem,
} from '../services/cartApi.ts';
import type { AuthStatus, UserRole } from '../types/auth.ts';
import {
  isCartVersionConflictDetails,
  type AddCartItemInput,
  type CartActionError,
  type CartDto,
  type CartErrorKind,
  type CartMergeSummaryDto,
  type CartStatus,
} from '../types/cart.ts';
import { CartContext, type CartContextValue } from './CartContext.ts';

export interface CartProviderProps {
  children: ReactNode;
}

interface AuthSnapshot {
  status: AuthStatus;
  userId: string | null;
  role: UserRole | null;
}

interface PendingMergeState {
  gen: number;
  key: string;
}

interface PendingAddState {
  gen: number;
  variantId: string;
  quantity: number;
  key: string;
}

function createSupersededError(): ApiError {
  return new ApiError({
    status: 0,
    code: 'CART_SESSION_SUPERSEDED',
    message: 'Cart operation was superseded by an authentication state change',
    isAborted: true,
  });
}

function createAbortedError(): ApiError {
  return new ApiError({
    status: 0,
    code: 'REQUEST_ABORTED',
    message: 'Request was cancelled',
    isAborted: true,
  });
}

function awaitWithCallerSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(createAbortedError());
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortedError());
    };
    signal.addEventListener('abort', onAbort, { once: true });

    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function isCartCsrfInvalidError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 403 && err.code === 'CSRF_INVALID';
}

function isUncertainOutcomeError(err: unknown): boolean {
  if (!(err instanceof ApiError)) {
    return false;
  }
  return (
    err.isNetworkError ||
    err.isTimeout ||
    err.status >= 500 ||
    (err.status === 409 && err.code === 'IDEMPOTENCY_IN_PROGRESS')
  );
}

function toCartActionError(err: unknown, fallbackMessage: string): CartActionError {
  if (err instanceof ApiError) {
    let kind: CartErrorKind = 'server';
    if (err.isNetworkError || err.isTimeout) {
      kind = 'network';
    } else if (err.status === 400) {
      kind = 'validation';
    } else if (err.status === 401) {
      kind = 'auth';
    } else if (err.status === 403 && err.code === 'CSRF_INVALID') {
      kind = 'csrf';
    } else if (err.status === 403) {
      kind = 'forbidden';
    } else if (err.status === 409 && err.code === 'CART_VERSION_CONFLICT') {
      kind = 'conflict';
    } else if (err.status === 409 && err.code === 'INSUFFICIENT_STOCK') {
      kind = 'stock';
    } else if (
      err.status === 404 ||
      (err.status === 409 &&
        (err.code === 'ITEM_UNAVAILABLE' ||
          err.code === 'CART_ITEM_QUANTITY_LIMIT_EXCEEDED' ||
          err.code === 'CURRENCY_MISMATCH'))
    ) {
      kind = 'unavailable';
    } else if (err.status === 429) {
      kind = 'rate_limit';
    } else if (err.status >= 500) {
      kind = 'server';
    }

    return {
      kind,
      code: err.code,
      message: err.message,
      ...(err.status > 0 ? { status: err.status } : {}),
      ...(err.requestId ? { requestId: err.requestId } : {}),
    };
  }

  if (err instanceof Error) {
    return {
      kind: 'server',
      code: 'CART_ERROR',
      message: err.message,
    };
  }

  return {
    kind: 'server',
    code: 'CART_ERROR',
    message: fallbackMessage,
  };
}

function isSameAuthSnapshot(a: AuthSnapshot, b: AuthSnapshot): boolean {
  return a.status === b.status && a.userId === b.userId && a.role === b.role;
}

/**
 * Provides shared guest and customer shopping cart state, independent cart CSRF
 * management, auth-transition merge, FIFO mutation serialization, and version
 * conflict reconciliation.
 */
export function CartProvider({ children }: CartProviderProps) {
  const { status: authStatus, user } = useAuth();

  const [cart, setCart] = useState<CartDto | null>(null);
  const [status, setStatus] = useState<CartStatus>('idle');
  const [isMutating, setIsMutating] = useState(false);
  const [mutatingItemIds, setMutatingItemIds] = useState<readonly string[]>([]);
  const [error, setError] = useState<CartActionError | null>(null);
  const [mergeSummary, setMergeSummary] = useState<CartMergeSummaryDto | null>(null);

  const cartRef = useRef<CartDto | null>(null);
  const authSnapshotRef = useRef<AuthSnapshot>({
    status: authStatus,
    userId: user?.id ?? null,
    role: user?.role ?? null,
  });
  const prevAuthRef = useRef<AuthSnapshot>({
    status: 'loading',
    userId: null,
    role: null,
  });
  const initializedGenRef = useRef<number | null>(null);
  const cartGenRef = useRef<number>(0);
  const isMountedRef = useRef<boolean>(false);

  const cartCsrfTokenRef = useRef<string | null>(null);
  const csrfPromiseRef = useRef<{ gen: number; promise: Promise<string> } | null>(null);

  const mutationQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pendingMutationCountRef = useRef<number>(0);
  const activeControllersRef = useRef<Set<AbortController>>(new Set());

  const pendingMergeRef = useRef<PendingMergeState | null>(null);
  const pendingAddRef = useRef<PendingAddState | null>(null);

  const currentAuthSnapshot: AuthSnapshot = {
    status: authStatus,
    userId: user?.id ?? null,
    role: user?.role ?? null,
  };
  authSnapshotRef.current = currentAuthSnapshot;

  const isCustomerOnlyRestricted =
    authStatus === 'authenticated' && user?.role === 'ADMIN';

  const setCartSync = useCallback((nextCart: CartDto | null) => {
    cartRef.current = nextCart;
    if (isMountedRef.current) {
      setCart(nextCart);
    }
  }, []);

  const createTrackedController = useCallback((): AbortController => {
    const controller = new AbortController();
    activeControllersRef.current.add(controller);
    return controller;
  }, []);

  const releaseTrackedController = useCallback((controller: AbortController) => {
    activeControllersRef.current.delete(controller);
  }, []);

  const abortAllActiveRequests = useCallback(() => {
    for (const controller of activeControllersRef.current) {
      controller.abort();
    }
    activeControllersRef.current.clear();
  }, []);

  const invalidateCartCsrfToken = useCallback(() => {
    cartCsrfTokenRef.current = null;
  }, []);

  /**
   * Single-flight cart CSRF acquisition. The underlying HTTP request is not tied
   * to any single caller's AbortSignal; only generation transitions or unmount abort it.
   */
  const ensureCartCsrfToken = useCallback(
    async (opGen: number, callerSignal?: AbortSignal): Promise<string> => {
      if (opGen !== cartGenRef.current) {
        throw createSupersededError();
      }

      if (cartCsrfTokenRef.current !== null) {
        return cartCsrfTokenRef.current;
      }

      let sharedPromise: Promise<string>;
      if (csrfPromiseRef.current !== null && csrfPromiseRef.current.gen === opGen) {
        sharedPromise = csrfPromiseRef.current.promise;
      } else {
        const controller = createTrackedController();
        const requestPromise = getCartCsrf(controller.signal)
          .then((res) => {
            if (opGen === cartGenRef.current && isMountedRef.current) {
              cartCsrfTokenRef.current = res.csrfToken;
            }
            return res.csrfToken;
          })
          .finally(() => {
            releaseTrackedController(controller);
            if (csrfPromiseRef.current?.promise === requestPromise) {
              csrfPromiseRef.current = null;
            }
          });

        csrfPromiseRef.current = { gen: opGen, promise: requestPromise };
        sharedPromise = requestPromise;
      }

      const token = await awaitWithCallerSignal(sharedPromise, callerSignal);
      if (opGen !== cartGenRef.current) {
        throw createSupersededError();
      }
      return token;
    },
    [createTrackedController, releaseTrackedController],
  );

  const enqueueMutation = useCallback(
    <T,>(opGen: number, task: () => Promise<T>): Promise<T> => {
      pendingMutationCountRef.current += 1;
      if (isMountedRef.current) {
        setIsMutating(true);
      }

      const run = mutationQueueRef.current.then(
        async () => {
          if (opGen !== cartGenRef.current || !isMountedRef.current) {
            throw createSupersededError();
          }
          return task();
        },
        async () => {
          if (opGen !== cartGenRef.current || !isMountedRef.current) {
            throw createSupersededError();
          }
          return task();
        },
      );

      const settled = run.then(
        () => undefined,
        () => undefined,
      );
      mutationQueueRef.current = settled;

      void settled.finally(() => {
        pendingMutationCountRef.current = Math.max(0, pendingMutationCountRef.current - 1);
        if (isMountedRef.current && pendingMutationCountRef.current === 0) {
          setIsMutating(false);
        }
      });

      return run;
    },
    [],
  );

  const executeGuestCsrfProtected = useCallback(
    async <T,>(
      opGen: number,
      fn: (csrfToken: string, signal: AbortSignal) => Promise<T>,
    ): Promise<T> => {
      const token1 = await ensureCartCsrfToken(opGen);
      if (opGen !== cartGenRef.current) {
        throw createSupersededError();
      }

      const controller1 = createTrackedController();
      try {
        return await fn(token1, controller1.signal);
      } catch (err) {
        if (opGen !== cartGenRef.current) {
          throw createSupersededError();
        }
        if (!isCartCsrfInvalidError(err)) {
          throw err;
        }

        invalidateCartCsrfToken();
        const token2 = await ensureCartCsrfToken(opGen);
        if (opGen !== cartGenRef.current) {
          throw createSupersededError();
        }

        const controller2 = createTrackedController();
        try {
          return await fn(token2, controller2.signal);
        } finally {
          releaseTrackedController(controller2);
        }
      } finally {
        releaseTrackedController(controller1);
      }
    },
    [
      createTrackedController,
      ensureCartCsrfToken,
      invalidateCartCsrfToken,
      releaseTrackedController,
    ],
  );

  const loadGuestCartInternal = useCallback(
    async (opGen: number): Promise<CartDto | null> => {
      if (opGen !== cartGenRef.current || !isMountedRef.current) {
        return null;
      }

      if (cartRef.current === null) {
        setStatus('loading');
      }

      try {
        await ensureCartCsrfToken(opGen);
        if (opGen !== cartGenRef.current || !isMountedRef.current) {
          return null;
        }

        const controller = createTrackedController();
        try {
          const res = await getGuestCart(controller.signal);
          if (opGen !== cartGenRef.current || !isMountedRef.current) {
            return null;
          }
          setCartSync(res.cart);
          setStatus('ready');
          setError(null);
          return res.cart;
        } finally {
          releaseTrackedController(controller);
        }
      } catch (err) {
        if (opGen !== cartGenRef.current || !isMountedRef.current) {
          return null;
        }
        if (err instanceof ApiError && err.isAborted) {
          return null;
        }
        setStatus(cartRef.current ? 'ready' : 'error');
        setError(toCartActionError(err, 'Unable to load guest cart.'));
        return null;
      }
    },
    [createTrackedController, ensureCartCsrfToken, releaseTrackedController, setCartSync],
  );

  const executeCustomerMergeTask = useCallback(
    async (opGen: number): Promise<CartDto | null> => {
      if (opGen !== cartGenRef.current || !isMountedRef.current) {
        throw createSupersededError();
      }

      const idempotencyKey =
        pendingMergeRef.current && pendingMergeRef.current.gen === opGen
          ? pendingMergeRef.current.key
          : createCartIdempotencyKey();

      pendingMergeRef.current = { gen: opGen, key: idempotencyKey };

      try {
        const res = await executeGuestCsrfProtected(opGen, (csrfToken, signal) =>
          mergeGuestCart(csrfToken, idempotencyKey, signal),
        );

        if (opGen !== cartGenRef.current || !isMountedRef.current) {
          return null;
        }

        pendingMergeRef.current = null;
        setCartSync(res.cart);
        setStatus('ready');
        setError(null);

        if (
          res.mergeSummary.mergedItemCount > 0 ||
          res.mergeSummary.adjustments.length > 0
        ) {
          setMergeSummary(res.mergeSummary);
        } else {
          setMergeSummary(null);
        }

        return res.cart;
      } catch (err) {
        if (opGen !== cartGenRef.current || !isMountedRef.current) {
          return null;
        }
        if (err instanceof ApiError && err.isAborted) {
          return null;
        }

        const mergeError = toCartActionError(err, 'Unable to merge guest cart.');
        const preserveKeyForRetry = isUncertainOutcomeError(err);
        if (!preserveKeyForRetry) {
          pendingMergeRef.current = null;
        }

        const shouldFallbackGet = !(err instanceof ApiError && err.status === 401);
        if (shouldFallbackGet) {
          const fallbackController = createTrackedController();
          try {
            const customerRes = await getCustomerCart(fallbackController.signal);
            if (opGen !== cartGenRef.current || !isMountedRef.current) {
              return null;
            }
            setCartSync(customerRes.cart);
            setStatus('ready');
            setError(mergeError);
            return customerRes.cart;
          } catch (fallbackErr) {
            if (opGen !== cartGenRef.current || !isMountedRef.current) {
              return null;
            }
            if (!(fallbackErr instanceof ApiError && fallbackErr.isAborted)) {
              setStatus(cartRef.current ? 'ready' : 'error');
              setError(mergeError);
            }
            return null;
          } finally {
            releaseTrackedController(fallbackController);
          }
        }

        setStatus(cartRef.current ? 'ready' : 'error');
        setError(mergeError);
        return null;
      }
    },
    [
      createTrackedController,
      executeGuestCsrfProtected,
      releaseTrackedController,
      setCartSync,
    ],
  );

  const initializeCustomerWithMerge = useCallback(
    (opGen: number): Promise<CartDto | null> => {
      if (opGen !== cartGenRef.current || !isMountedRef.current) {
        return Promise.resolve(null);
      }
      if (cartRef.current === null) {
        setStatus('loading');
      }
      return enqueueMutation(opGen, () => executeCustomerMergeTask(opGen)).catch((err) => {
        if (opGen !== cartGenRef.current || !isMountedRef.current) {
          return null;
        }
        if (err instanceof ApiError && err.isAborted) {
          return null;
        }
        setStatus(cartRef.current ? 'ready' : 'error');
        setError(toCartActionError(err, 'Unable to load customer cart.'));
        return null;
      });
    },
    [enqueueMutation, executeCustomerMergeTask],
  );

  const refreshCart = useCallback(async (): Promise<CartDto | null> => {
    const snapshot = authSnapshotRef.current;
    if (snapshot.status === 'loading') {
      return null;
    }
    if (snapshot.status === 'authenticated' && snapshot.role === 'ADMIN') {
      return null;
    }

    const opGen = cartGenRef.current;

    if (snapshot.status === 'unauthenticated') {
      return loadGuestCartInternal(opGen);
    }

    if (cartRef.current === null && isMountedRef.current) {
      setStatus('loading');
    }

    const controller = createTrackedController();
    try {
      const res = await getCustomerCart(controller.signal);
      if (opGen !== cartGenRef.current || !isMountedRef.current) {
        return null;
      }
      setCartSync(res.cart);
      setStatus('ready');
      setError(null);
      return res.cart;
    } catch (err) {
      if (opGen !== cartGenRef.current || !isMountedRef.current) {
        return null;
      }
      if (err instanceof ApiError && err.isAborted) {
        return null;
      }
      setStatus(cartRef.current ? 'ready' : 'error');
      setError(toCartActionError(err, 'Unable to refresh cart.'));
      return null;
    } finally {
      releaseTrackedController(controller);
    }
  }, [createTrackedController, loadGuestCartInternal, releaseTrackedController, setCartSync]);

  const retryMerge = useCallback((): Promise<CartDto | null> => {
    const snapshot = authSnapshotRef.current;
    if (snapshot.status !== 'authenticated' || snapshot.role !== 'CUSTOMER') {
      return Promise.resolve(null);
    }
    return initializeCustomerWithMerge(cartGenRef.current);
  }, [initializeCustomerWithMerge]);

  const addItem = useCallback(
    (input: AddCartItemInput, explicitIdempotencyKey?: string): Promise<CartDto> => {
      const snapshot = authSnapshotRef.current;
      if (snapshot.status === 'loading') {
        return Promise.reject(
          new ApiError({
            status: 0,
            code: 'AUTH_LOADING',
            message: 'Please wait while your session is being verified.',
          }),
        );
      }
      if (snapshot.status === 'authenticated' && snapshot.role === 'ADMIN') {
        return Promise.reject(
          new ApiError({
            status: 403,
            code: 'FORBIDDEN',
            message: 'Shopping cart is available for customer accounts only.',
          }),
        );
      }

      const opGen = cartGenRef.current;

      return enqueueMutation(opGen, async () => {
        const currentSnapshot = authSnapshotRef.current;
        if (currentSnapshot.status === 'authenticated' && currentSnapshot.role === 'ADMIN') {
          throw new ApiError({
            status: 403,
            code: 'FORBIDDEN',
            message: 'Shopping cart is available for customer accounts only.',
          });
        }

        if (currentSnapshot.status === 'unauthenticated') {
          try {
            const res = await executeGuestCsrfProtected(opGen, (csrfToken, signal) =>
              addGuestCartItem(input, csrfToken, signal),
            );
            if (opGen !== cartGenRef.current || !isMountedRef.current) {
              throw createSupersededError();
            }
            setCartSync(res.cart);
            setStatus('ready');
            setError(null);
            return res.cart;
          } catch (err) {
            if (opGen !== cartGenRef.current || !isMountedRef.current) {
              throw createSupersededError();
            }
            if (!(err instanceof ApiError && err.isAborted)) {
              setError(toCartActionError(err, 'Unable to add item to cart.'));
            }
            throw err;
          }
        }

        let idempotencyKey = explicitIdempotencyKey;
        if (!idempotencyKey) {
          const pending = pendingAddRef.current;
          if (
            pending &&
            pending.gen === opGen &&
            pending.variantId === input.variantId &&
            pending.quantity === input.quantity
          ) {
            idempotencyKey = pending.key;
          } else {
            idempotencyKey = createCartIdempotencyKey();
          }
        }

        const controller = createTrackedController();
        try {
          const res = await addCustomerCartItem(input, idempotencyKey, controller.signal);
          if (opGen !== cartGenRef.current || !isMountedRef.current) {
            throw createSupersededError();
          }
          pendingAddRef.current = null;
          setCartSync(res.cart);
          setStatus('ready');
          setError(null);
          return res.cart;
        } catch (err) {
          if (opGen !== cartGenRef.current || !isMountedRef.current) {
            throw createSupersededError();
          }

          if (isUncertainOutcomeError(err)) {
            pendingAddRef.current = {
              gen: opGen,
              variantId: input.variantId,
              quantity: input.quantity,
              key: idempotencyKey,
            };
          } else if (!(err instanceof ApiError && err.isAborted)) {
            pendingAddRef.current = null;
          }

          if (!(err instanceof ApiError && err.isAborted)) {
            setError(toCartActionError(err, 'Unable to add item to cart.'));
          }
          throw err;
        } finally {
          releaseTrackedController(controller);
        }
      });
    },
    [
      createTrackedController,
      enqueueMutation,
      executeGuestCsrfProtected,
      releaseTrackedController,
      setCartSync,
    ],
  );

  const trackItemMutationStart = useCallback((itemId: string) => {
    if (!isMountedRef.current) return;
    setMutatingItemIds((prev) => (prev.includes(itemId) ? prev : [...prev, itemId]));
  }, []);

  const trackItemMutationEnd = useCallback((opGen: number, itemId: string) => {
    if (!isMountedRef.current || opGen !== cartGenRef.current) return;
    setMutatingItemIds((prev) => prev.filter((id) => id !== itemId));
  }, []);

  const updateItemQuantity = useCallback(
    (itemId: string, quantity: number): Promise<CartDto> => {
      const snapshot = authSnapshotRef.current;
      if (snapshot.status === 'loading') {
        return Promise.reject(
          new ApiError({
            status: 0,
            code: 'AUTH_LOADING',
            message: 'Please wait while your session is being verified.',
          }),
        );
      }
      if (snapshot.status === 'authenticated' && snapshot.role === 'ADMIN') {
        return Promise.reject(
          new ApiError({
            status: 403,
            code: 'FORBIDDEN',
            message: 'Shopping cart is available for customer accounts only.',
          }),
        );
      }

      const opGen = cartGenRef.current;

      return enqueueMutation(opGen, async () => {
        const expectedVersion = cartRef.current?.version ?? 0;
        if (expectedVersion < 1) {
          throw new ApiError({
            status: 404,
            code: 'CART_ITEM_NOT_FOUND',
            message: 'Cart is empty or out of sync.',
          });
        }

        trackItemMutationStart(itemId);
        const currentSnapshot = authSnapshotRef.current;

        try {
          if (currentSnapshot.status === 'unauthenticated') {
            const res = await executeGuestCsrfProtected(opGen, (csrfToken, signal) =>
              updateGuestCartItem({ itemId, quantity, expectedVersion }, csrfToken, signal),
            );
            if (opGen !== cartGenRef.current || !isMountedRef.current) {
              throw createSupersededError();
            }
            setCartSync(res.cart);
            setStatus('ready');
            setError(null);
            return res.cart;
          }

          const controller = createTrackedController();
          try {
            const res = await updateCustomerCartItem(
              { itemId, quantity, expectedVersion },
              controller.signal,
            );
            if (opGen !== cartGenRef.current || !isMountedRef.current) {
              throw createSupersededError();
            }
            setCartSync(res.cart);
            setStatus('ready');
            setError(null);
            return res.cart;
          } finally {
            releaseTrackedController(controller);
          }
        } catch (err) {
          if (opGen !== cartGenRef.current || !isMountedRef.current) {
            throw createSupersededError();
          }

          if (
            err instanceof ApiError &&
            err.status === 409 &&
            err.code === 'CART_VERSION_CONFLICT' &&
            isCartVersionConflictDetails(err.details)
          ) {
            setCartSync(err.details.cart);
            setStatus('ready');
            setError(toCartActionError(err, 'Your cart was updated elsewhere.'));
            throw err;
          }

          if (
            currentSnapshot.status === 'unauthenticated' &&
            err instanceof ApiError &&
            err.status === 404 &&
            err.code === 'CART_ITEM_NOT_FOUND'
          ) {
            await loadGuestCartInternal(opGen);
            if (opGen === cartGenRef.current && isMountedRef.current) {
              setError(toCartActionError(err, 'Cart item is no longer available.'));
            }
            throw err;
          }

          if (!(err instanceof ApiError && err.isAborted)) {
            setError(toCartActionError(err, 'Unable to update item quantity.'));
          }
          throw err;
        } finally {
          trackItemMutationEnd(opGen, itemId);
        }
      });
    },
    [
      createTrackedController,
      enqueueMutation,
      executeGuestCsrfProtected,
      loadGuestCartInternal,
      releaseTrackedController,
      setCartSync,
      trackItemMutationEnd,
      trackItemMutationStart,
    ],
  );

  const removeItem = useCallback(
    (itemId: string): Promise<CartDto> => {
      const snapshot = authSnapshotRef.current;
      if (snapshot.status === 'loading') {
        return Promise.reject(
          new ApiError({
            status: 0,
            code: 'AUTH_LOADING',
            message: 'Please wait while your session is being verified.',
          }),
        );
      }
      if (snapshot.status === 'authenticated' && snapshot.role === 'ADMIN') {
        return Promise.reject(
          new ApiError({
            status: 403,
            code: 'FORBIDDEN',
            message: 'Shopping cart is available for customer accounts only.',
          }),
        );
      }

      const opGen = cartGenRef.current;

      return enqueueMutation(opGen, async () => {
        const expectedVersion = cartRef.current?.version ?? 0;
        if (expectedVersion < 1) {
          throw new ApiError({
            status: 404,
            code: 'CART_ITEM_NOT_FOUND',
            message: 'Cart is empty or out of sync.',
          });
        }

        trackItemMutationStart(itemId);
        const currentSnapshot = authSnapshotRef.current;

        try {
          if (currentSnapshot.status === 'unauthenticated') {
            const res = await executeGuestCsrfProtected(opGen, (csrfToken, signal) =>
              deleteGuestCartItem({ itemId, expectedVersion }, csrfToken, signal),
            );
            if (opGen !== cartGenRef.current || !isMountedRef.current) {
              throw createSupersededError();
            }
            setCartSync(res.cart);
            setStatus('ready');
            setError(null);
            return res.cart;
          }

          const controller = createTrackedController();
          try {
            const res = await deleteCustomerCartItem(
              { itemId, expectedVersion },
              controller.signal,
            );
            if (opGen !== cartGenRef.current || !isMountedRef.current) {
              throw createSupersededError();
            }
            setCartSync(res.cart);
            setStatus('ready');
            setError(null);
            return res.cart;
          } finally {
            releaseTrackedController(controller);
          }
        } catch (err) {
          if (opGen !== cartGenRef.current || !isMountedRef.current) {
            throw createSupersededError();
          }

          if (
            err instanceof ApiError &&
            err.status === 409 &&
            err.code === 'CART_VERSION_CONFLICT' &&
            isCartVersionConflictDetails(err.details)
          ) {
            setCartSync(err.details.cart);
            setStatus('ready');
            setError(toCartActionError(err, 'Your cart was updated elsewhere.'));
            throw err;
          }

          if (
            currentSnapshot.status === 'unauthenticated' &&
            err instanceof ApiError &&
            err.status === 404 &&
            err.code === 'CART_ITEM_NOT_FOUND'
          ) {
            await loadGuestCartInternal(opGen);
            if (opGen === cartGenRef.current && isMountedRef.current) {
              setError(toCartActionError(err, 'Cart item is no longer available.'));
            }
            throw err;
          }

          if (!(err instanceof ApiError && err.isAborted)) {
            setError(toCartActionError(err, 'Unable to remove item from cart.'));
          }
          throw err;
        } finally {
          trackItemMutationEnd(opGen, itemId);
        }
      });
    },
    [
      createTrackedController,
      enqueueMutation,
      executeGuestCsrfProtected,
      loadGuestCartInternal,
      releaseTrackedController,
      setCartSync,
      trackItemMutationEnd,
      trackItemMutationStart,
    ],
  );

  const clearError = useCallback(() => {
    if (isMountedRef.current) {
      setError(null);
    }
  }, []);

  const dismissMergeSummary = useCallback(() => {
    if (isMountedRef.current) {
      setMergeSummary(null);
    }
  }, []);

  useLayoutEffect(() => {
    isMountedRef.current = true;

    const nextAuth: AuthSnapshot = {
      status: authStatus,
      userId: user?.id ?? null,
      role: user?.role ?? null,
    };

    if (!isSameAuthSnapshot(prevAuthRef.current, nextAuth)) {
      prevAuthRef.current = nextAuth;
      cartGenRef.current += 1;
      abortAllActiveRequests();
      cartCsrfTokenRef.current = null;
      csrfPromiseRef.current = null;
      pendingMergeRef.current = null;
      pendingAddRef.current = null;
      cartRef.current = null;
      setCart(null);
      setMergeSummary(null);
      setError(null);
      setMutatingItemIds([]);
      setIsMutating(false);
      setStatus(nextAuth.status === 'authenticated' && nextAuth.role === 'ADMIN' ? 'idle' : 'idle');
    }

    return () => {
      isMountedRef.current = false;
      abortAllActiveRequests();
    };
  }, [abortAllActiveRequests, authStatus, user?.id, user?.role]);

  useEffect(() => {
    isMountedRef.current = true;

    if (authStatus === 'loading') {
      return;
    }

    const opGen = cartGenRef.current;
    if (initializedGenRef.current === opGen) {
      return;
    }
    initializedGenRef.current = opGen;

    if (authStatus === 'authenticated' && user?.role === 'ADMIN') {
      setCartSync(null);
      setStatus('idle');
      setError(null);
      setMergeSummary(null);
      return;
    }

    if (authStatus === 'unauthenticated') {
      void loadGuestCartInternal(opGen);
    } else if (authStatus === 'authenticated' && user?.role === 'CUSTOMER') {
      void initializeCustomerWithMerge(opGen);
    }

    return () => {
      initializedGenRef.current = null;
      abortAllActiveRequests();
    };
  }, [
    abortAllActiveRequests,
    authStatus,
    initializeCustomerWithMerge,
    loadGuestCartInternal,
    setCartSync,
    user?.id,
    user?.role,
  ]);

  const itemCount = cart?.itemCount ?? 0;

  const value = useMemo<CartContextValue>(
    () => ({
      cart,
      status,
      isMutating,
      mutatingItemIds,
      itemCount,
      isCustomerOnlyRestricted,
      error,
      mergeSummary,
      refreshCart,
      retryMerge,
      addItem,
      updateItemQuantity,
      removeItem,
      clearError,
      dismissMergeSummary,
    }),
    [
      cart,
      status,
      isMutating,
      mutatingItemIds,
      itemCount,
      isCustomerOnlyRestricted,
      error,
      mergeSummary,
      refreshCart,
      retryMerge,
      addItem,
      updateItemQuantity,
      removeItem,
      clearError,
      dismissMergeSummary,
    ],
  );

  return <CartContext.Provider value={value}>{children}</CartContext.Provider>;
}
