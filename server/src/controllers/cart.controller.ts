import type { PrismaClient } from '@prisma/client';
import type { Response } from 'express';
import { prisma as defaultPrisma } from '../config/prisma.js';
import { AppError } from '../middleware/errorHandler.js';
import { getValidated } from '../middleware/validate.js';
import { mergeGuestCart } from '../services/cartMerge.service.js';
import {
  addCustomerCartItem,
  deleteCustomerCartItem,
  getCustomerCart,
  updateCustomerCartItem,
} from '../services/customerCart.service.js';
import {
  addGuestCartItem,
  deleteGuestCartItem,
  getGuestCart as getGuestCartService,
  GuestCartNotFoundError,
  issueCartCsrfSession,
  updateGuestCartItem,
} from '../services/guestCart.service.js';
import { asyncHandler, sendSuccess } from '../utils/apiResponse.js';
import {
  type CartDto,
  cartItemIdParamsSchema,
  createAddCartItemBodySchema,
  createUpdateCartItemBodySchema,
  deleteCartItemQuerySchema,
  idempotencyKeySchema,
  mergeCartBodySchema,
  parseIfMatchVersion,
} from '../utils/cartValidation.js';
import {
  type AuthCookiePolicy,
  CART_CSRF_COOKIE_NAME,
  GUEST_CART_COOKIE_NAME,
  clearGuestCartCookie,
  setCartCsrfCookie,
  setGuestCartCookie,
} from '../utils/cookies.js';
import { z } from 'zod';

export const addCartItemBodySchema = createAddCartItemBodySchema();
export const updateCartItemBodySchema = createUpdateCartItemBodySchema();
export const strictEmptyMergeBodySchema = z.preprocess(
  (value) => (value === undefined ? {} : value),
  mergeCartBodySchema,
);

export interface CartControllerOptions {
  db?: PrismaClient;
  cookiePolicy?: AuthCookiePolicy;
}

function setCartETagIfPresent(res: Response, cart: CartDto): void {
  if (cart.id !== null) {
    res.setHeader('ETag', `"${cart.version}"`);
  }
}

function resolveDeleteExpectedVersion(
  queryExpectedVersion: number | undefined,
  ifMatchHeader: string | undefined,
): number {
  let headerVersion: number | undefined;
  if (ifMatchHeader !== undefined) {
    const parsed = parseIfMatchVersion(ifMatchHeader);
    if (parsed === null) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid If-Match expectedVersion header');
    }
    headerVersion = parsed;
  }

  if (
    queryExpectedVersion !== undefined &&
    headerVersion !== undefined &&
    queryExpectedVersion !== headerVersion
  ) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Conflicting expectedVersion in query and If-Match header',
    );
  }

  const resolved = queryExpectedVersion ?? headerVersion;
  if (resolved === undefined) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'expectedVersion query parameter or If-Match header is required',
    );
  }

  return resolved;
}

export function createCartController(options: CartControllerOptions = {}) {
  const db = options.db ?? defaultPrisma;
  const cookiePolicy = options.cookiePolicy;

  const getCsrf = asyncHandler(async (req, res) => {
    const cookies = req.cookies as Record<string, unknown> | undefined;
    const { cartCsrfSessionId, csrfToken } = issueCartCsrfSession(
      cookies?.[CART_CSRF_COOKIE_NAME],
    );

    setCartCsrfCookie(res, cartCsrfSessionId, cookiePolicy);
    sendSuccess(res, { csrfToken });
  });

  const getCart = asyncHandler(async (req, res) => {
    if (!req.authUser) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }

    const cart = await getCustomerCart(req.authUser.id, db);
    setCartETagIfPresent(res, cart);
    sendSuccess(res, { cart });
  });

  const addItem = asyncHandler(async (req, res) => {
    if (!req.authUser) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }

    const { body } = getValidated<z.infer<typeof addCartItemBodySchema>>(req);
    const idempotencyKey = idempotencyKeySchema.parse(req.header('idempotency-key'));

    const result = await addCustomerCartItem(
      {
        userId: req.authUser.id,
        variantId: body.variantId,
        quantity: body.quantity,
        idempotencyKey,
      },
      db,
    );

    setCartETagIfPresent(res, result.cart);
    sendSuccess(res, { cart: result.cart }, result.statusCode);
  });

  const updateItem = asyncHandler(async (req, res) => {
    if (!req.authUser) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }

    const { params, body } = getValidated<
      z.infer<typeof updateCartItemBodySchema>,
      z.infer<typeof cartItemIdParamsSchema>
    >(req);

    const cart = await updateCustomerCartItem(
      {
        userId: req.authUser.id,
        itemId: params.itemId,
        quantity: body.quantity,
        expectedVersion: body.expectedVersion,
      },
      db,
    );

    setCartETagIfPresent(res, cart);
    sendSuccess(res, { cart });
  });

  const deleteItem = asyncHandler(async (req, res) => {
    if (!req.authUser) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }

    const { params, query } = getValidated<
      unknown,
      z.infer<typeof cartItemIdParamsSchema>,
      z.infer<typeof deleteCartItemQuerySchema>
    >(req);

    const expectedVersion = resolveDeleteExpectedVersion(
      query.expectedVersion,
      req.header('if-match'),
    );

    const cart = await deleteCustomerCartItem(
      {
        userId: req.authUser.id,
        itemId: params.itemId,
        expectedVersion,
      },
      db,
    );

    setCartETagIfPresent(res, cart);
    sendSuccess(res, { cart });
  });

  const mergeCart = asyncHandler(async (req, res) => {
    if (!req.authUser) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }

    getValidated<z.infer<typeof strictEmptyMergeBodySchema>>(req);
    const idempotencyKey = idempotencyKeySchema.parse(req.header('idempotency-key'));

    const cookies = req.cookies as Record<string, unknown> | undefined;
    const cartCsrfSessionId = cookies?.[CART_CSRF_COOKIE_NAME];
    if (typeof cartCsrfSessionId !== 'string' || cartCsrfSessionId.length === 0) {
      throw new AppError(403, 'CSRF_INVALID', 'Missing cart CSRF session');
    }

    const rawGuestToken =
      typeof cookies?.[GUEST_CART_COOKIE_NAME] === 'string'
        ? cookies[GUEST_CART_COOKIE_NAME]
        : null;

    const result = await mergeGuestCart(
      {
        userId: req.authUser.id,
        cartCsrfSessionId,
        rawGuestToken,
        idempotencyKey,
      },
      db,
    );

    clearGuestCartCookie(res, cookiePolicy);
    setCartETagIfPresent(res, result.cart);
    sendSuccess(res, { cart: result.cart, mergeSummary: result.mergeSummary }, result.statusCode);
  });

  const getGuestCart = asyncHandler(async (req, res) => {
    const cookies = req.cookies as Record<string, unknown> | undefined;
    const cartCsrfSessionId =
      typeof cookies?.[CART_CSRF_COOKIE_NAME] === 'string'
        ? cookies[CART_CSRF_COOKIE_NAME]
        : null;
    const rawGuestToken =
      typeof cookies?.[GUEST_CART_COOKIE_NAME] === 'string'
        ? cookies[GUEST_CART_COOKIE_NAME]
        : null;

    const result = await getGuestCartService(
      { cartCsrfSessionId, rawGuestToken },
      db,
    );

    if (result.shouldClearGuestCookie) {
      clearGuestCartCookie(res, cookiePolicy);
    }

    setCartETagIfPresent(res, result.cart);
    sendSuccess(res, { cart: result.cart });
  });

  const addGuestItem = asyncHandler(async (req, res) => {
    const { body } = getValidated<z.infer<typeof addCartItemBodySchema>>(req);
    const cookies = req.cookies as Record<string, unknown> | undefined;
    const cartCsrfSessionId = cookies?.[CART_CSRF_COOKIE_NAME];
    if (typeof cartCsrfSessionId !== 'string' || cartCsrfSessionId.length === 0) {
      throw new AppError(403, 'CSRF_INVALID', 'Missing cart CSRF session');
    }

    const rawGuestToken =
      typeof cookies?.[GUEST_CART_COOKIE_NAME] === 'string'
        ? cookies[GUEST_CART_COOKIE_NAME]
        : null;

    const result = await addGuestCartItem(
      {
        cartCsrfSessionId,
        rawGuestToken,
        variantId: body.variantId,
        quantity: body.quantity,
      },
      db,
    );

    if (result.newRawGuestToken) {
      setGuestCartCookie(res, result.newRawGuestToken, cookiePolicy);
    }

    setCartETagIfPresent(res, result.cart);
    sendSuccess(res, { cart: result.cart }, result.statusCode);
  });

  const updateGuestItem = asyncHandler(async (req, res) => {
    const { params, body } = getValidated<
      z.infer<typeof updateCartItemBodySchema>,
      z.infer<typeof cartItemIdParamsSchema>
    >(req);
    const cookies = req.cookies as Record<string, unknown> | undefined;
    const cartCsrfSessionId = cookies?.[CART_CSRF_COOKIE_NAME];
    if (typeof cartCsrfSessionId !== 'string' || cartCsrfSessionId.length === 0) {
      throw new AppError(403, 'CSRF_INVALID', 'Missing cart CSRF session');
    }

    const rawGuestToken =
      typeof cookies?.[GUEST_CART_COOKIE_NAME] === 'string'
        ? cookies[GUEST_CART_COOKIE_NAME]
        : null;

    try {
      const cart = await updateGuestCartItem(
        {
          cartCsrfSessionId,
          rawGuestToken,
          itemId: params.itemId,
          quantity: body.quantity,
          expectedVersion: body.expectedVersion,
        },
        db,
      );

      setCartETagIfPresent(res, cart);
      sendSuccess(res, { cart });
    } catch (err) {
      if (err instanceof GuestCartNotFoundError && err.shouldClearGuestCookie) {
        clearGuestCartCookie(res, cookiePolicy);
      }
      throw err;
    }
  });

  const deleteGuestItem = asyncHandler(async (req, res) => {
    const { params, query } = getValidated<
      unknown,
      z.infer<typeof cartItemIdParamsSchema>,
      z.infer<typeof deleteCartItemQuerySchema>
    >(req);

    const expectedVersion = resolveDeleteExpectedVersion(
      query.expectedVersion,
      req.header('if-match'),
    );

    const cookies = req.cookies as Record<string, unknown> | undefined;
    const cartCsrfSessionId = cookies?.[CART_CSRF_COOKIE_NAME];
    if (typeof cartCsrfSessionId !== 'string' || cartCsrfSessionId.length === 0) {
      throw new AppError(403, 'CSRF_INVALID', 'Missing cart CSRF session');
    }

    const rawGuestToken =
      typeof cookies?.[GUEST_CART_COOKIE_NAME] === 'string'
        ? cookies[GUEST_CART_COOKIE_NAME]
        : null;

    try {
      const cart = await deleteGuestCartItem(
        {
          cartCsrfSessionId,
          rawGuestToken,
          itemId: params.itemId,
          expectedVersion,
        },
        db,
      );

      setCartETagIfPresent(res, cart);
      sendSuccess(res, { cart });
    } catch (err) {
      if (err instanceof GuestCartNotFoundError && err.shouldClearGuestCookie) {
        clearGuestCartCookie(res, cookiePolicy);
      }
      throw err;
    }
  });

  return {
    getCsrf,
    getCart,
    addItem,
    updateItem,
    deleteItem,
    mergeCart,
    getGuestCart,
    addGuestItem,
    updateGuestItem,
    deleteGuestItem,
  };
}
