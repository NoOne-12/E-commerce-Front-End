import { Prisma, PrismaClient } from '@prisma/client';
import { isProduction } from './env.js';
import { logger, redactString } from './logger.js';

const TRANSIENT_DB_ERROR_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024']);

export function isDatabaseUnavailableError(err: unknown): boolean {
  if (
    err instanceof Prisma.PrismaClientInitializationError ||
    err instanceof Prisma.PrismaClientRustPanicError
  ) {
    return true;
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    return TRANSIENT_DB_ERROR_CODES.has(err.code);
  }
  return false;
}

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
