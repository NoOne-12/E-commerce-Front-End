import { env, isProduction } from './env.js';

export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

const SENSITIVE_KEY_PATTERN =
  /(password|passphrase|token|secret|cookie|authorization|apikey|credential|databaseurl|privatekey)/i;

const CONNECTION_STRING_PATTERN = /(postgres(?:ql)?:\/\/[^:\s]+:)([^@\s]+)(@)/gi;
const BEARER_TOKEN_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;

export function isSensitiveKey(key: string): boolean {
  const normalized = key.replace(/[_-]/g, '');
  return SENSITIVE_KEY_PATTERN.test(normalized);
}

export function redactString(value: string): string {
  return value
    .replace(CONNECTION_STRING_PATTERN, '$1[REDACTED]$3')
    .replace(BEARER_TOKEN_PATTERN, '$1[REDACTED]');
}

export function sanitizeLogMeta(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
  omitStack = isProduction,
): unknown {
  if (depth > 5) return '[Truncated]';
  if (value === null || value === undefined) return value;

  if (typeof value === 'string') {
    return redactString(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value !== 'object') {
    return String(value);
  }

  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (value instanceof Error) {
    const out: Record<string, unknown> = {
      name: value.name,
      message: redactString(value.message),
      ...(!omitStack && value.stack ? { stack: redactString(value.stack) } : {}),
    };
    for (const [key, propVal] of Object.entries(value)) {
      if (isSensitiveKey(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = sanitizeLogMeta(propVal, depth + 1, seen, omitStack);
      }
    }
    return out;
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogMeta(item, depth + 1, seen, omitStack));
  }

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (isSensitiveKey(key)) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = sanitizeLogMeta(val, depth + 1, seen, omitStack);
    }
  }
  return out;
}

function shouldLog(level: LogLevel): boolean {
  return LEVEL_PRIORITY[level] <= LEVEL_PRIORITY[env.LOG_LEVEL];
}

export function formatLogMessage(
  level: LogLevel,
  message: string,
  meta?: Record<string, unknown>,
  prodMode = isProduction,
): string {
  const sanitizedMeta = meta
    ? (sanitizeLogMeta(meta, 0, new WeakSet(), prodMode) as Record<string, unknown>)
    : undefined;
  const payload = {
    timestamp: new Date().toISOString(),
    level,
    message: redactString(message),
    ...(sanitizedMeta && Object.keys(sanitizedMeta).length > 0 ? { meta: sanitizedMeta } : {}),
  };

  return prodMode
    ? JSON.stringify(payload)
    : `[${payload.timestamp}] ${level.toUpperCase()}: ${payload.message}${
        payload.meta ? ` ${JSON.stringify(payload.meta)}` : ''
      }`;
}

export const logger = {
  error(message: string, meta?: Record<string, unknown>): void {
    if (shouldLog('error')) console.error(formatLogMessage('error', message, meta));
  },
  warn(message: string, meta?: Record<string, unknown>): void {
    if (shouldLog('warn')) console.warn(formatLogMessage('warn', message, meta));
  },
  info(message: string, meta?: Record<string, unknown>): void {
    if (shouldLog('info')) console.info(formatLogMessage('info', message, meta));
  },
  debug(message: string, meta?: Record<string, unknown>): void {
    if (shouldLog('debug')) console.debug(formatLogMessage('debug', message, meta));
  },
};
