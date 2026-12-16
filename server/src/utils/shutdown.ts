import type { Server } from 'node:http';
import { logger } from '../config/logger.js';
import { disconnectDatabase } from '../config/prisma.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

export interface ShutdownController {
  shutdown: (signal: string, exitCode?: number) => Promise<void>;
}

export function createShutdownController(
  server: Server,
  disconnectFn: () => Promise<void> = disconnectDatabase,
  exitFn: (code: number) => void = (code) => process.exit(code),
): ShutdownController {
  let isShuttingDown = false;

  async function shutdown(signal: string, exitCode = 0): Promise<void> {
    if (isShuttingDown) {
      logger.warn(`Shutdown already in progress, ignoring ${signal}`);
      return;
    }
    isShuttingDown = true;
    logger.info(`Received ${signal}, shutting down gracefully`);

    const forceTimer = setTimeout(() => {
      logger.error('Graceful shutdown timed out, forcing exit');
      exitFn(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceTimer.unref();

    try {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
        server.closeIdleConnections?.();
      });

      await disconnectFn();
      clearTimeout(forceTimer);
      logger.info('Server shutdown complete');
      exitFn(exitCode);
    } catch (err) {
      clearTimeout(forceTimer);
      logger.error('Error during graceful shutdown', { error: err });
      exitFn(1);
    }
  }

  return { shutdown };
}
