import { issueCartCsrfSession } from '../services/guestCart.service.js';
import { asyncHandler, sendSuccess } from '../utils/apiResponse.js';
import {
  type AuthCookiePolicy,
  CART_CSRF_COOKIE_NAME,
  setCartCsrfCookie,
} from '../utils/cookies.js';

export interface CartControllerOptions {
  cookiePolicy?: AuthCookiePolicy;
}

export function createCartController(options: CartControllerOptions = {}) {
  const cookiePolicy = options.cookiePolicy;

  const getCsrf = asyncHandler(async (req, res) => {
    const cookies = req.cookies as Record<string, unknown> | undefined;
    const { cartCsrfSessionId, csrfToken } = issueCartCsrfSession(
      cookies?.[CART_CSRF_COOKIE_NAME],
    );

    setCartCsrfCookie(res, cartCsrfSessionId, cookiePolicy);
    sendSuccess(res, { csrfToken });
  });

  return {
    getCsrf,
  };
}
