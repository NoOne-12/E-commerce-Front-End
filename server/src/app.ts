import type { PrismaClient } from '@prisma/client';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import morgan from 'morgan';
import { env, isTest } from './config/env.js';
import { logger } from './config/logger.js';
import { AppError, errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import type {
  AdminOrderRateLimitConfig,
  AuthRateLimitConfig,
  CartRateLimitConfig,
  OrderRateLimitConfig,
  PublicCatalogRateLimitConfig,
} from './middleware/rateLimit.middleware.js';
import { requestIdMiddleware } from './middleware/requestId.js';
import { createAdminCatalogRouter } from './routes/adminCatalog.routes.js';
import { createAdminInventoryRouter } from './routes/adminInventory.routes.js';
import { createAdminOrdersRouter } from './routes/adminOrders.routes.js';
import { createAuthRouter } from './routes/auth.routes.js';
import { createCartRouter } from './routes/cart.routes.js';
import { createHealthRouter, type ReadinessChecker } from './routes/health.routes.js';
import { createOrdersRouter } from './routes/orders.routes.js';
import { createPublicCatalogRouter } from './routes/publicCatalog.routes.js';
import type { AuthServiceDeps } from './services/auth.service.js';
import type { AuthCookiePolicy } from './utils/cookies.js';

export interface CreateAppOptions {
  corsOrigins?: string[];
  jsonBodyLimit?: string;
  checkReadiness?: ReadinessChecker;
  enableRequestLogging?: boolean;
  db?: PrismaClient;
  authRateLimits?: AuthRateLimitConfig;
  cartRateLimits?: CartRateLimitConfig;
  orderRateLimits?: OrderRateLimitConfig;
  adminOrderRateLimits?: AdminOrderRateLimitConfig;
  publicCatalogRateLimits?: PublicCatalogRateLimitConfig;
  authServiceDeps?: AuthServiceDeps;
  authCookiePolicy?: AuthCookiePolicy;
  cartCookiePolicy?: AuthCookiePolicy;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();
  const allowedOrigins = options.corsOrigins ?? env.CORS_ORIGINS;
  const jsonBodyLimit = options.jsonBodyLimit ?? env.JSON_BODY_LIMIT;
  const enableRequestLogging = options.enableRequestLogging ?? !isTest;

  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY);

  app.use(requestIdMiddleware);
  app.use(helmet());
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin || allowedOrigins.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(new AppError(403, 'CORS_ORIGIN_DENIED', 'Origin not allowed by CORS'));
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'X-Request-Id',
        'X-CSRF-Token',
        'Idempotency-Key',
      ],
      exposedHeaders: ['X-Request-Id'],
    }),
  );

  app.use(cookieParser());

  if (enableRequestLogging) {
    morgan.token('request-id', (req) => {
      const expressReq = req as express.Request;
      return expressReq.requestId ?? 'unknown';
    });

    morgan.token('pathname', (req) => {
      const expressReq = req as express.Request;
      const rawUrl = expressReq.originalUrl || expressReq.url || '/';
      return rawUrl.split('?')[0] || '/';
    });

    app.use(
      morgan(
        ':method :pathname :status :res[content-length] - :response-time ms [reqId=:request-id]',
        {
          stream: {
            write(message: string) {
              logger.info(message.trim());
            },
          },
        },
      ),
    );
  }

  app.use(express.json({ limit: jsonBodyLimit }));
  app.use(express.urlencoded({ extended: false, limit: jsonBodyLimit }));

  app.use('/api/v1', createHealthRouter(options.checkReadiness));
  app.use(
    '/api/v1/auth',
    createAuthRouter({
      db: options.db,
      allowedOrigins,
      rateLimits: options.authRateLimits,
      serviceDeps: options.authServiceDeps,
      cookiePolicy: options.authCookiePolicy,
    }),
  );
  app.use(
    '/api/v1/cart',
    createCartRouter({
      db: options.db,
      allowedOrigins,
      rateLimits: options.cartRateLimits,
      cookiePolicy: options.cartCookiePolicy ?? options.authCookiePolicy,
    }),
  );
  app.use(
    '/api/v1/orders',
    createOrdersRouter({
      db: options.db,
      allowedOrigins,
      rateLimits: options.orderRateLimits,
    }),
  );
  app.use(
    '/api/v1/admin/orders',
    createAdminOrdersRouter({ db: options.db, rateLimits: options.adminOrderRateLimits }),
  );
  app.use('/api/v1/admin/inventory', createAdminInventoryRouter({ db: options.db }));
  app.use('/api/v1/admin', createAdminCatalogRouter({ db: options.db }));
  app.use(
    '/api/v1',
    createPublicCatalogRouter({
      db: options.db,
      rateLimits: options.publicCatalogRateLimits,
    }),
  );

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
