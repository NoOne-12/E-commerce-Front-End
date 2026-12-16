import { isIP } from 'node:net';
import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config({ quiet: true });

const DEFAULT_CORS_ORIGINS = 'http://localhost:5173';
const NAMED_TRUST_PROXY_SUBNETS = new Set(['loopback', 'linklocal', 'uniquelocal']);

function isValidCidrOrIp(entry: string): boolean {
  const [ipPart, prefixPart, extra] = entry.split('/');
  if (extra !== undefined || !ipPart) return false;

  const ipVersion = isIP(ipPart);
  if (ipVersion === 0) return false;
  if (prefixPart === undefined) return true;
  if (!/^\d+$/.test(prefixPart)) return false;

  const prefix = Number(prefixPart);
  return ipVersion === 4 ? prefix >= 0 && prefix <= 32 : prefix >= 0 && prefix <= 128;
}

function parseTrustProxy(value: string, ctx: z.RefinementCtx): boolean | number | string {
  const trimmed = value.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^\d+$/.test(trimmed)) {
    const hops = Number(trimmed);
    if (Number.isSafeInteger(hops) && hops >= 0) return hops;
  }

  const parts = trimmed
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  if (
    parts.length > 0 &&
    parts.every((part) => NAMED_TRUST_PROXY_SUBNETS.has(part) || isValidCidrOrIp(part))
  ) {
    return parts.length === 1 ? parts[0] : parts.join(', ');
  }

  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    message:
      'TRUST_PROXY must be a boolean, non-negative integer hop count, IP/CIDR, or recognized subnet name (loopback, linklocal, uniquelocal)',
  });
  return z.NEVER;
}

function isExactHttpOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.origin === origin &&
      parsed.pathname === '/' &&
      parsed.search === '' &&
      parsed.hash === ''
    );
  } catch {
    return false;
  }
}

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).default('info'),
  CORS_ORIGINS: z
    .string()
    .default(DEFAULT_CORS_ORIGINS)
    .transform((value) =>
      value
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
    )
    .refine((origins) => origins.length > 0, 'CORS_ORIGINS must contain at least one origin')
    .refine(
      (origins) => !origins.includes('*'),
      'CORS_ORIGINS must not contain wildcard "*" when credentials are enabled',
    )
    .refine(
      (origins) => origins.every(isExactHttpOrigin),
      'CORS_ORIGINS must contain exact http:// or https:// origins without paths, query strings, or fragments',
    ),
  DATABASE_URL: z
    .string()
    .min(1, 'DATABASE_URL is required')
    .refine(
      (url) => url.startsWith('postgresql://') || url.startsWith('postgres://'),
      'DATABASE_URL must be a valid PostgreSQL connection string',
    ),
  TRUST_PROXY: z.string().default('false').transform(parseTrustProxy),
  JSON_BODY_LIMIT: z
    .string()
    .regex(/^\d+(b|kb|mb)$/i, 'JSON_BODY_LIMIT must be a valid size such as 100kb or 1mb')
    .default('1mb'),
});

export type AppEnv = z.infer<typeof envSchema>;

export function parseEnv(rawEnv: Record<string, string | undefined>): AppEnv {
  const parsed = envSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const fieldErrors = parsed.error.flatten().fieldErrors;
    throw new Error(`Invalid environment configuration: ${JSON.stringify(fieldErrors)}`);
  }
  return parsed.data;
}

let cachedEnv: AppEnv | undefined;

export function getEnv(): AppEnv {
  if (!cachedEnv) {
    try {
      cachedEnv = parseEnv(process.env);
    } catch (err) {
      console.error(err instanceof Error ? err.message : 'Invalid environment configuration');
      process.exit(1);
    }
  }
  return cachedEnv;
}

export const env: AppEnv = getEnv();
export const isProduction = env.NODE_ENV === 'production';
export const isDevelopment = env.NODE_ENV === 'development';
export const isTest = env.NODE_ENV === 'test';
