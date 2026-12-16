import type { PrismaClient, UserRole, UserStatus } from '@prisma/client';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { isDatabaseUnavailableError, prisma as defaultPrisma } from '../config/prisma.js';
import { AppError } from '../middleware/errorHandler.js';
import type { AuthUserView } from '../services/auth.service.js';
import { verifyAccessToken } from '../utils/crypto.js';

declare module 'express-serve-static-core' {
  interface Request {
    authUser?: AuthUserView;
  }
}

interface LiveUserRow {
  id: string;
  email: string;
  full_name: string;
  phone: string | null;
  role: UserRole;
  status: UserStatus;
  token_version: number;
}

export function createRequireAuth(db: PrismaClient = defaultPrisma): RequestHandler {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const authHeader = req.header('authorization');
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const rawToken = authHeader.slice('Bearer '.length).trim();
      if (!rawToken) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      let claims;
      try {
        claims = await verifyAccessToken(rawToken);
      } catch {
        throw new AppError(401, 'INVALID_TOKEN', 'Invalid or expired access token');
      }

      let rows: LiveUserRow[];
      try {
        rows = await db.$queryRaw<LiveUserRow[]>`
          SELECT id, email, full_name, phone, role, status, token_version
          FROM users
          WHERE id = ${claims.userId}::uuid
          LIMIT 1
        `;
      } catch (dbErr) {
        if (isDatabaseUnavailableError(dbErr)) {
          throw new AppError(503, 'DATABASE_UNAVAILABLE', 'Database service unavailable');
        }
        throw dbErr;
      }

      const user = rows[0];
      if (!user) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      if (user.status !== 'ACTIVE') {
        throw new AppError(401, 'ACCOUNT_DISABLED', 'Account is disabled');
      }

      if (user.token_version !== claims.tokenVersion) {
        throw new AppError(401, 'TOKEN_REVOKED', 'Session has been revoked');
      }

      req.authUser = {
        id: user.id,
        email: user.email,
        fullName: user.full_name,
        phone: user.phone,
        role: user.role,
        status: user.status,
      };
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requireRole(...allowedRoles: UserRole[]): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.authUser) {
      next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
      return;
    }
    if (!allowedRoles.includes(req.authUser.role)) {
      next(new AppError(403, 'FORBIDDEN', 'Insufficient permissions'));
      return;
    }
    next();
  };
}
