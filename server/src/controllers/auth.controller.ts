import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { isDatabaseUnavailableError, prisma as defaultPrisma } from '../config/prisma.js';
import { AppError } from '../middleware/errorHandler.js';
import { getValidated } from '../middleware/validate.js';
import {
  AuthServiceError,
  type AuthServiceDeps,
  changePassword,
  getUserProfile,
  loginUser,
  logoutSession,
  refreshSession,
  registerUser,
} from '../services/auth.service.js';
import { asyncHandler, sendSuccess } from '../utils/apiResponse.js';
import {
  type AuthCookiePolicy,
  clearPreAuthCsrfCookie,
  clearRefreshCookie,
  CSRF_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
  setPreAuthCsrfCookie,
  setRefreshCookie,
} from '../utils/cookies.js';
import { generateCsrfToken, hashRefreshToken } from '../utils/crypto.js';

export const registerBodySchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(8).max(128),
  fullName: z.string().trim().min(1).max(120),
  phone: z.string().trim().min(3).max(32).optional(),
});

export const loginBodySchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128),
});

export const changePasswordBodySchema = z
  .object({
    currentPassword: z.string().min(1).max(128),
    newPassword: z.string().min(8).max(128),
  })
  .refine((data) => data.currentPassword !== data.newPassword, {
    path: ['newPassword'],
    message: 'New password must differ from current password',
  });

export interface AuthControllerOptions {
  db?: PrismaClient;
  serviceDeps?: AuthServiceDeps;
  cookiePolicy?: AuthCookiePolicy;
}

export function createAuthController(options: AuthControllerOptions = {}) {
  const db = options.db ?? defaultPrisma;
  const serviceDeps: AuthServiceDeps = { db, ...options.serviceDeps };
  const cookiePolicy = options.cookiePolicy;

  const getCsrf = asyncHandler(async (req, res) => {
    const cookies = req.cookies as Record<string, unknown> | undefined;
    const rawRt =
      typeof cookies?.[REFRESH_COOKIE_NAME] === 'string' ? cookies[REFRESH_COOKIE_NAME] : undefined;

    if (rawRt) {
      const tokenHash = hashRefreshToken(rawRt);
      let rows: Array<{ family_id: string }>;
      try {
        rows = await db.$queryRaw<Array<{ family_id: string }>>`
          SELECT family_id
          FROM refresh_tokens
          WHERE token_hash = ${tokenHash}
            AND revoked_at IS NULL
            AND expires_at > clock_timestamp()
            AND family_expires_at > clock_timestamp()
          LIMIT 1
        `;
      } catch (err) {
        if (isDatabaseUnavailableError(err)) {
          throw new AppError(503, 'DATABASE_UNAVAILABLE', 'Database service unavailable');
        }
        throw err;
      }

      if (rows[0]?.family_id) {
        const csrfToken = generateCsrfToken({ scope: 'fam', subjectId: rows[0].family_id });
        sendSuccess(res, { csrfToken });
        return;
      }
    }

    const existingSid =
      typeof cookies?.[CSRF_COOKIE_NAME] === 'string' &&
      !cookies[CSRF_COOKIE_NAME].includes('.') &&
      cookies[CSRF_COOKIE_NAME].length >= 8
        ? cookies[CSRF_COOKIE_NAME]
        : undefined;
    const anonId = existingSid ?? randomUUID();

    setPreAuthCsrfCookie(res, anonId, cookiePolicy);
    const csrfToken = generateCsrfToken({ scope: 'pre', subjectId: anonId });
    sendSuccess(res, { csrfToken });
  });

  const register = asyncHandler(async (req, res) => {
    const { body } = getValidated<z.infer<typeof registerBodySchema>>(req);
    const session = await registerUser(
      {
        email: body.email,
        password: body.password,
        fullName: body.fullName,
        phone: body.phone,
        userAgent: req.header('user-agent'),
        ipAddress: req.ip,
      },
      serviceDeps,
    );

    clearPreAuthCsrfCookie(res, cookiePolicy);
    setRefreshCookie(res, session.refreshToken, cookiePolicy);
    sendSuccess(
      res,
      {
        user: session.user,
        accessToken: session.accessToken,
        csrfToken: session.csrfToken,
      },
      201,
    );
  });

  const login = asyncHandler(async (req, res) => {
    const { body } = getValidated<z.infer<typeof loginBodySchema>>(req);
    const session = await loginUser(
      {
        email: body.email,
        password: body.password,
        userAgent: req.header('user-agent'),
        ipAddress: req.ip,
      },
      serviceDeps,
    );

    clearPreAuthCsrfCookie(res, cookiePolicy);
    setRefreshCookie(res, session.refreshToken, cookiePolicy);
    sendSuccess(res, {
      user: session.user,
      accessToken: session.accessToken,
      csrfToken: session.csrfToken,
    });
  });

  const refresh = asyncHandler(async (req, res) => {
    const cookies = req.cookies as Record<string, unknown> | undefined;
    const rawRt =
      typeof cookies?.[REFRESH_COOKIE_NAME] === 'string' ? cookies[REFRESH_COOKIE_NAME] : '';

    try {
      const result = await refreshSession(
        {
          rawRefreshToken: rawRt,
          userAgent: req.header('user-agent'),
          ipAddress: req.ip,
        },
        serviceDeps,
      );

      setRefreshCookie(res, result.refreshToken, cookiePolicy);
      sendSuccess(res, {
        accessToken: result.accessToken,
        csrfToken: result.csrfToken,
      });
    } catch (err) {
      if (err instanceof AuthServiceError && err.clearRefreshCookie) {
        clearRefreshCookie(res, cookiePolicy);
      }
      throw err;
    }
  });

  const logout = asyncHandler(async (req, res) => {
    const cookies = req.cookies as Record<string, unknown> | undefined;
    const rawRt =
      typeof cookies?.[REFRESH_COOKIE_NAME] === 'string' ? cookies[REFRESH_COOKIE_NAME] : undefined;

    await logoutSession(rawRt, serviceDeps);
    clearRefreshCookie(res, cookiePolicy);
    clearPreAuthCsrfCookie(res, cookiePolicy);
    sendSuccess(res, { loggedOut: true });
  });

  const me = asyncHandler(async (req, res) => {
    if (!req.authUser) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    const user = await getUserProfile(req.authUser.id, serviceDeps);
    sendSuccess(res, { user });
  });

  const changePasswordHandler = asyncHandler(async (req, res) => {
    if (!req.authUser) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    const { body } = getValidated<z.infer<typeof changePasswordBodySchema>>(req);
    await changePassword(
      {
        userId: req.authUser.id,
        currentPassword: body.currentPassword,
        newPassword: body.newPassword,
      },
      serviceDeps,
    );

    clearRefreshCookie(res, cookiePolicy);
    sendSuccess(res, { passwordChanged: true });
  });

  return {
    getCsrf,
    register,
    login,
    refresh,
    logout,
    me,
    changePassword: changePasswordHandler,
  };
}
