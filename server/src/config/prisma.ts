import { PrismaClient } from '@prisma/client';
import { isProduction } from './env.js';
import { logger, redactString } from './logger.js';

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
};

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: isProduction ? ['error', 'warn'] : ['warn', 'error'],
  });

if (!isProduction) {
  globalForPrisma.prisma = prisma;
}

export async function connectDatabase(): Promise<void> {
  try {
    await prisma.$connect();
    await prisma.$queryRaw`SELECT 1`;
    logger.info('Database connection established');
  } catch (err) {
    const message = err instanceof Error ? redactString(err.message) : 'Unknown database error';
    logger.error('Failed to connect to PostgreSQL database', { error: message });
    throw new Error(`Database connection failed: ${message}`);
  }
}

export async function disconnectDatabase(): Promise<void> {
  try {
    await prisma.$disconnect();
    logger.info('Database connection closed');
  } catch (err) {
    const message = err instanceof Error ? redactString(err.message) : 'Unknown database error';
    logger.error('Error while disconnecting Prisma Client', { error: message });
    throw err;
  }
}

export async function checkDatabaseConnection(): Promise<boolean> {
  await prisma.$queryRaw`SELECT 1`;
  return true;
}
