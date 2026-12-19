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

export function decodeSecretBytes(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0 && trimmed.length >= 64) {
    return Buffer.from(trimmed, 'hex');
  }
  return Buffer.from(trimmed, 'utf8');
}

export function decodeExact32ByteKey(raw: string): Buffer | null {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) && trimmed.length === 44) {
    const decoded = Buffer.from(trimmed, 'base64');
    return decoded.byteLength === 32 ? decoded : null;
  }
  if (/^[A-Za-z0-9_-]+$/.test(trimmed) && trimmed.length === 43) {
    const decoded = Buffer.from(trimmed, 'base64url');
    return decoded.byteLength === 32 ? decoded : null;
  }
  return null;
}

export const envSchema = z
  .object({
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
    JWT_ACCESS_SECRET: z
      .string()
      .min(1, 'JWT_ACCESS_SECRET is required')
      .refine(
        (val) => decodeSecretBytes(val).byteLength >= 32,
        'JWT_ACCESS_SECRET must decode to at least 32 bytes',
      ),
    JWT_ACCESS_ISSUER: z.string().min(1).default('ecommerce-api'),
    JWT_ACCESS_AUDIENCE: z.string().min(1).default('ecommerce-client'),
    JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
    CSRF_SECRET: z
      .string()
      .min(1, 'CSRF_SECRET is required')
      .refine(
        (val) => decodeSecretBytes(val).byteLength >= 32,
        'CSRF_SECRET must decode to at least 32 bytes',
      ),
    REFRESH_RECOVERY_KEY: z
      .string()
      .min(1, 'REFRESH_RECOVERY_KEY is required')
      .refine(
        (val) => decodeExact32ByteKey(val) !== null,
        'REFRESH_RECOVERY_KEY must be a 64-char hex or 32-byte base64/base64url key',
      ),
    REFRESH_RECOVERY_PREVIOUS_KEY: z
      .string()
      .optional()
      .transform((val) => (val && val.trim().length > 0 ? val.trim() : undefined))
      .refine(
        (val) => val === undefined || decodeExact32ByteKey(val) !== null,
        'REFRESH_RECOVERY_PREVIOUS_KEY must be a 64-char hex or 32-byte base64/base64url key',
      ),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(30).default(7),
    REFRESH_RECOVERY_GRACE_MS: z.coerce.number().int().min(1000).max(60000).default(10000),
    REFRESH_FAMILY_MAX_LIFETIME_DAYS: z.coerce.number().int().min(1).max(90).default(30),
    REFRESH_FAMILY_MAX_ROTATIONS: z.coerce.number().int().min(1).max(10000).default(1000),
    GUEST_CART_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(14),
    MAX_CART_ITEM_QUANTITY: z.coerce.number().int().min(1).max(2_147_483_647).default(99),
    COOKIE_SAME_SITE: z.enum(['lax', 'strict', 'none']).default('lax'),
    COOKIE_SECURE: z
      .enum(['true', 'false'])
      .optional()
      .transform((val) => (val === undefined ? undefined : val === 'true')),
    COOKIE_DOMAIN: z
      .string()
      .optional()
      .transform((val) => (val && val.trim().length > 0 ? val.trim() : undefined)),
  })
  .transform((data) => ({
    ...data,
    COOKIE_SECURE: data.COOKIE_SECURE ?? data.NODE_ENV === 'production',
  }))
  .superRefine((data, ctx) => {
    if (data.COOKIE_SAME_SITE === 'none' && !data.COOKIE_SECURE) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['COOKIE_SECURE'],
        message: 'COOKIE_SECURE must be true when COOKIE_SAME_SITE is none',
      });
    }

    const keys: Array<{ name: string; buf: Buffer }> = [
      { name: 'JWT_ACCESS_SECRET', buf: decodeSecretBytes(data.JWT_ACCESS_SECRET) },
      { name: 'CSRF_SECRET', buf: decodeSecretBytes(data.CSRF_SECRET) },
      {
        name: 'REFRESH_RECOVERY_KEY',
        buf: decodeExact32ByteKey(data.REFRESH_RECOVERY_KEY) ?? Buffer.alloc(0),
      },
    ];

    if (data.REFRESH_RECOVERY_PREVIOUS_KEY) {
      const prevBuf = decodeExact32ByteKey(data.REFRESH_RECOVERY_PREVIOUS_KEY);
      if (prevBuf) {
        keys.push({ name: 'REFRESH_RECOVERY_PREVIOUS_KEY', buf: prevBuf });
      }
    }

    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        if (keys[i].buf.equals(keys[j].buf)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [keys[j].name],
            message: `${keys[j].name} must be distinct from ${keys[i].name}`,
          });
        }
      }
    }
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
