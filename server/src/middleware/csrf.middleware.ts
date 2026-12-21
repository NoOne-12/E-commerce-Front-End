import type { PrismaClient } from '@prisma/client';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { env } from '../config/env.js';
import { isDatabaseUnavailableError, prisma as defaultPrisma } from '../config/prisma.js';
import { AppError } from '../middleware/errorHandler.js';
import { CART_CSRF_COOKIE_NAME, CSRF_COOKIE_NAME, REFRESH_COOKIE_NAME } from '../utils/cookies.js';
import { hashRefreshToken, verifyCsrfToken } from '../utils/crypto.js';

export type CsrfMode = 'pre' | 'fam' | 'logout' | 'cart';

export function isAllowedOriginOrReferer(req: Request, allowedOrigins: string[]): boolean {
  const originHeader = req.header('origin')?.trim();
  if (originHeader) {
    return allowedOrigins.includes(originHeader);
  }

  const refererHeader = req.header('referer')?.trim();
  if (refererHeader) {
    try {
      const refererOrigin = new URL(refererHeader).origin;
      return allowedOrigins.includes(refererOrigin);
    } catch {
      return false;
    }
  }

  return false;
}

async function lookupRefreshFamilyId(
  db: PrismaClient,
  rawRefreshToken: string,
): Promise<string | null> {
  const tokenHash = hashRefreshToken(rawRefreshToken);
  try {
    const rows = await db.$queryRaw<Array<{ family_id: string }>>`
      SELECT family_id
      FROM refresh_tokens
      WHERE token_hash = ${tokenHash}
      LIMIT 1
    `;
    return rows[0]?.family_id ?? null;
  } catch (err) {
    if (isDatabaseUnavailableError(err)) {
      throw new AppError(503, 'DATABASE_UNAVAILABLE', 'Database service unavailable');
    }
    throw err;
  }
}

export function createRequireOriginOrReferer(allowedOrigins?: string[]): RequestHandler {
  const origins = allowedOrigins ?? env.CORS_ORIGINS;
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!isAllowedOriginOrReferer(req, origins)) {
      next(new AppError(403, 'CSRF_INVALID', 'Invalid or missing request origin'));
      return;
    }
    next();
  };
}

export function createRequireCsrf(
  mode: CsrfMode,
  options: { db?: PrismaClient; allowedOrigins?: string[] } = {},
): RequestHandler {
  const db = options.db ?? defaultPrisma;
  const allowedOrigins = options.allowedOrigins ?? env.CORS_ORIGINS;

  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      if (!isAllowedOriginOrReferer(req, allowedOrigins)) {
        throw new AppError(403, 'CSRF_INVALID', 'Invalid or missing request origin');
      }

      const csrfHeader = req.header('x-csrf-token')?.trim();
      if (!csrfHeader) {
        throw new AppError(403, 'CSRF_INVALID', 'Missing CSRF token');
      }

      const cookies = req.cookies as Record<string, unknown> | undefined;
      const csrfSid = typeof cookies?.[CSRF_COOKIE_NAME] === 'string' ? cookies[CSRF_COOKIE_NAME] : undefined;
      const cartCsrfSid =
        typeof cookies?.[CART_CSRF_COOKIE_NAME] === 'string'
          ? cookies[CART_CSRF_COOKIE_NAME]
          : undefined;
      const rawRt =
        typeof cookies?.[REFRESH_COOKIE_NAME] === 'string' ? cookies[REFRESH_COOKIE_NAME] : undefined;

      if (mode === 'cart') {
        if (!cartCsrfSid) {
          throw new AppError(403, 'CSRF_INVALID', 'Missing cart CSRF cookie');
        }
        const claims = verifyCsrfToken(csrfHeader, { scope: 'cart', subjectId: cartCsrfSid });
        if (!claims) {
          throw new AppError(403, 'CSRF_INVALID', 'Invalid or expired CSRF token');
        }
        next();
        return;
      }

      if (mode === 'pre') {
        if (!csrfSid) {
          throw new AppError(403, 'CSRF_INVALID', 'Missing pre-authentication CSRF cookie');
        }
        const claims = verifyCsrfToken(csrfHeader, { scope: 'pre', subjectId: csrfSid });
        if (!claims) {
          throw new AppError(403, 'CSRF_INVALID', 'Invalid or expired CSRF token');
        }
        next();
        return;
      }

      if (mode === 'fam') {
        if (!rawRt) {
          throw new AppError(403, 'CSRF_INVALID', 'Missing session cookie for CSRF validation');
        }
        const familyId = await lookupRefreshFamilyId(db, rawRt);
        if (!familyId) {
          throw new AppError(403, 'CSRF_INVALID', 'Invalid session for CSRF validation');
        }
        const claims = verifyCsrfToken(csrfHeader, { scope: 'fam', subjectId: familyId });
        if (!claims) {
          throw new AppError(403, 'CSRF_INVALID', 'Invalid or expired CSRF token');
        }
        next();
        return;
      }

      // mode === 'logout': family-bound if cookie resolves to a family, else pre-auth fallback
      if (rawRt) {
        const familyId = await lookupRefreshFamilyId(db, rawRt);
        if (familyId) {
          const famClaims = verifyCsrfToken(csrfHeader, { scope: 'fam', subjectId: familyId });
          if (famClaims) {
            next();
            return;
          }
        }
      }

      if (csrfSid) {
        const preClaims = verifyCsrfToken(csrfHeader, { scope: 'pre', subjectId: csrfSid });
        if (preClaims) {
          next();
          return;
        }
      }

      throw new AppError(403, 'CSRF_INVALID', 'Invalid or expired CSRF token');
    } catch (err) {
      next(err);
    }
  };
}
