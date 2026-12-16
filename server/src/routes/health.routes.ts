import { Router } from 'express';
import { env } from '../config/env.js';
import { checkDatabaseConnection } from '../config/prisma.js';
import { AppError } from '../middleware/errorHandler.js';
import { asyncHandler, sendSuccess } from '../utils/apiResponse.js';

export type ReadinessChecker = () => Promise<boolean>;

export function createHealthRouter(checkReadiness: ReadinessChecker = checkDatabaseConnection): Router {
  const router = Router();

  router.get('/health', (_req, res) => {
    sendSuccess(res, {
      status: 'ok',
      environment: env.NODE_ENV,
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
    });
  });

  router.get(
    '/ready',
    asyncHandler(async (_req, res) => {
      try {
        const isReady = await checkReadiness();
        if (!isReady) {
          throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Service is not ready');
        }
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Database readiness check failed');
      }

      sendSuccess(res, {
        status: 'ready',
        database: 'connected',
        timestamp: new Date().toISOString(),
      });
    }),
  );

  return router;
}

export const healthRouter = createHealthRouter();
