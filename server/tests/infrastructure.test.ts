import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { describe, it } from 'node:test';
import { parseEnv } from '../src/config/env.js';
import { formatLogMessage, redactString, sanitizeLogMeta } from '../src/config/logger.js';
import { checkDatabaseConnection, prisma } from '../src/config/prisma.js';
import { isValidRequestId } from '../src/middleware/requestId.js';
import { createShutdownController } from '../src/utils/shutdown.js';

describe('Environment configuration', () => {
  const validBase = {
    NODE_ENV: 'test',
    PORT: '4000',
    LOG_LEVEL: 'info',
    CORS_ORIGINS: 'http://localhost:5173',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/ecommerce_test?schema=public',
    JWT_ACCESS_SECRET: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    CSRF_SECRET: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    REFRESH_RECOVERY_KEY: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
  };

  it('parses valid development/test/production configuration', () => {
    const parsed = parseEnv(validBase);
    assert.equal(parsed.NODE_ENV, 'test');
    assert.equal(parsed.PORT, 4000);
    assert.deepEqual(parsed.CORS_ORIGINS, ['http://localhost:5173']);
    assert.equal(parsed.TRUST_PROXY, false);
    assert.equal(parsed.JSON_BODY_LIMIT, '1mb');
  });

  it('rejects missing DATABASE_URL', () => {
    assert.throws(() => parseEnv({ ...validBase, DATABASE_URL: '' }), /DATABASE_URL/);
  });

  it('rejects invalid DATABASE_URL protocol', () => {
    assert.throws(
      () => parseEnv({ ...validBase, DATABASE_URL: 'mysql://localhost/db' }),
      /DATABASE_URL/,
    );
  });

  it('rejects wildcard, path-suffixed, query, and fragment CORS_ORIGINS', () => {
    assert.throws(() => parseEnv({ ...validBase, CORS_ORIGINS: '*' }), /CORS_ORIGINS/);
    assert.throws(
      () => parseEnv({ ...validBase, CORS_ORIGINS: 'http://localhost:5173/api' }),
      /CORS_ORIGINS/,
    );
    assert.throws(
      () => parseEnv({ ...validBase, CORS_ORIGINS: 'http://localhost:5173?a=1' }),
      /CORS_ORIGINS/,
    );
    assert.throws(
      () => parseEnv({ ...validBase, CORS_ORIGINS: 'http://localhost:5173#frag' }),
      /CORS_ORIGINS/,
    );
  });

  it('validates TRUST_PROXY supported values and rejects arbitrary strings', () => {
    assert.equal(parseEnv({ ...validBase, TRUST_PROXY: 'true' }).TRUST_PROXY, true);
    assert.equal(parseEnv({ ...validBase, TRUST_PROXY: '1' }).TRUST_PROXY, 1);
    assert.equal(parseEnv({ ...validBase, TRUST_PROXY: 'loopback' }).TRUST_PROXY, 'loopback');
    assert.equal(parseEnv({ ...validBase, TRUST_PROXY: '10.0.0.0/8' }).TRUST_PROXY, '10.0.0.0/8');
    assert.throws(() => parseEnv({ ...validBase, TRUST_PROXY: 'arbitrary-host' }), /TRUST_PROXY/);
    assert.throws(() => parseEnv({ ...validBase, TRUST_PROXY: '-1' }), /TRUST_PROXY/);
  });

  it('rejects invalid PORT, LOG_LEVEL, and JSON_BODY_LIMIT', () => {
    assert.throws(() => parseEnv({ ...validBase, PORT: '70000' }), /PORT/);
    assert.throws(() => parseEnv({ ...validBase, LOG_LEVEL: 'verbose' }), /LOG_LEVEL/);
    assert.throws(() => parseEnv({ ...validBase, JSON_BODY_LIMIT: '10gig' }), /JSON_BODY_LIMIT/);
  });

  it('validates auth secret lengths, distinctness, and SameSite=None + Secure=false rejection', () => {
    assert.throws(
      () => parseEnv({ ...validBase, JWT_ACCESS_SECRET: 'too-short' }),
      /JWT_ACCESS_SECRET/,
    );
    assert.throws(
      () => parseEnv({ ...validBase, CSRF_SECRET: 'too-short' }),
      /CSRF_SECRET/,
    );
    assert.throws(
      () => parseEnv({ ...validBase, REFRESH_RECOVERY_KEY: 'not-32-bytes' }),
      /REFRESH_RECOVERY_KEY/,
    );
    assert.throws(
      () =>
        parseEnv({
          ...validBase,
          CSRF_SECRET: validBase.JWT_ACCESS_SECRET,
        }),
      /distinct/,
    );
    assert.throws(
      () =>
        parseEnv({
          ...validBase,
          REFRESH_RECOVERY_PREVIOUS_KEY: validBase.REFRESH_RECOVERY_KEY,
        }),
      /distinct/,
    );
    assert.throws(
      () =>
        parseEnv({
          ...validBase,
          COOKIE_SAME_SITE: 'none',
          COOKIE_SECURE: 'false',
        }),
      /COOKIE_SECURE/,
    );
    const crossSite = parseEnv({
      ...validBase,
      COOKIE_SAME_SITE: 'none',
      COOKIE_SECURE: 'true',
    });
    assert.equal(crossSite.COOKIE_SAME_SITE, 'none');
    assert.equal(crossSite.COOKIE_SECURE, true);
  });
});

describe('Logger redaction & Request ID validation', () => {
  it('redacts database credentials and Bearer tokens from strings without mangling ordinary text', () => {
    const dbMsg = redactString('Error connecting to postgresql://admin:supersecret@localhost:5432/db');
    assert.equal(dbMsg.includes('supersecret'), false);
    assert.match(dbMsg, /\[REDACTED\]/);

    const bearerMsg = redactString('Auth failed for Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig');
    assert.equal(bearerMsg.includes('eyJhbGciOiJIUzI1NiJ9'), false);
    assert.match(bearerMsg, /Bearer \[REDACTED\]/);

    const normalMsg = redactString('Validation failed: missing token field in request');
    assert.equal(normalMsg, 'Validation failed: missing token field in request');
  });

  it('redacts sensitive key variants including set-cookie, csrfToken, refreshTokenHash, clientSecret, and privateKey', () => {
    const meta = sanitizeLogMeta({
      password: '123',
      'set-cookie': 'sid=secret',
      csrfToken: 'csrf-val',
      'x-csrf-token': 'csrf-hdr',
      refreshTokenHash: 'hash-val',
      clientSecret: 'cli-sec',
      privateKey: 'pem-data',
      apiKey: 'key-123',
      nested: { authorization: 'Bearer abc', databaseUrl: 'postgresql://u:p@h/d', safe: 'ok' },
    }) as Record<string, unknown>;

    assert.equal(meta.password, '[REDACTED]');
    assert.equal(meta['set-cookie'], '[REDACTED]');
    assert.equal(meta.csrfToken, '[REDACTED]');
    assert.equal(meta['x-csrf-token'], '[REDACTED]');
    assert.equal(meta.refreshTokenHash, '[REDACTED]');
    assert.equal(meta.clientSecret, '[REDACTED]');
    assert.equal(meta.privateKey, '[REDACTED]');
    assert.equal(meta.apiKey, '[REDACTED]');
    assert.deepEqual(meta.nested, {
      authorization: '[REDACTED]',
      databaseUrl: '[REDACTED]',
      safe: 'ok',
    });
  });

  it('handles Error instances with sensitive custom properties, circular refs, and production stack omission', () => {
    const err = Object.assign(new Error('Failed with Bearer secretJwt123'), {
      code: 'E_UPSTREAM',
      headers: { authorization: 'Bearer headerSecret' },
    });
    const sanitized = sanitizeLogMeta(err, 0, new WeakSet(), true) as Record<string, unknown>;
    assert.equal(sanitized.name, 'Error');
    assert.equal(String(sanitized.message).includes('secretJwt123'), false);
    assert.equal(sanitized.stack, undefined);
    assert.equal(sanitized.code, 'E_UPSTREAM');
    assert.deepEqual(sanitized.headers, { authorization: '[REDACTED]' });

    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;
    const sanitizedCircular = sanitizeLogMeta(circular) as Record<string, unknown>;
    assert.equal(sanitizedCircular.self, '[Circular]');

    const prodLog = formatLogMessage('error', 'Boom', { error: err }, true);
    assert.equal(prodLog.includes('secretJwt123'), false);
    assert.equal(prodLog.includes('headerSecret'), false);
  });

  it('validates request IDs strictly to prevent log injection', () => {
    assert.equal(isValidRequestId('req_12345678'), true);
    assert.equal(isValidRequestId('bad\nnewline'), false);
    assert.equal(isValidRequestId('short'), false);
    assert.equal(isValidRequestId('has space 1234'), false);
  });
});

describe('Graceful shutdown controller', () => {
  it('closes server, disconnects database, and prevents duplicate execution', async () => {
    let closeCalls = 0;
    let disconnectCalls = 0;
    const exitCodes: number[] = [];

    const fakeServer = {
      close(cb: (err?: Error) => void) {
        closeCalls += 1;
        cb();
      },
      closeIdleConnections() {},
    } as unknown as Server;

    const controller = createShutdownController(
      fakeServer,
      async () => {
        disconnectCalls += 1;
      },
      (code) => {
        exitCodes.push(code);
      },
    );

    await Promise.all([controller.shutdown('SIGINT', 0), controller.shutdown('SIGTERM', 0)]);
    assert.equal(closeCalls, 1);
    assert.equal(disconnectCalls, 1);
    assert.deepEqual(exitCodes, [0]);
  });

  it('exits with code 1 when server.close or disconnectFn fails', async () => {
    const exitCodes1: number[] = [];
    const failingCloseServer = {
      close(cb: (err?: Error) => void) {
        cb(new Error('close failed'));
      },
    } as unknown as Server;
    const c1 = createShutdownController(
      failingCloseServer,
      async () => {},
      (code) => exitCodes1.push(code),
    );
    await c1.shutdown('SIGTERM', 0);
    assert.deepEqual(exitCodes1, [1]);

    const exitCodes2: number[] = [];
    const okServer = {
      close(cb: (err?: Error) => void) {
        cb();
      },
    } as unknown as Server;
    const c2 = createShutdownController(
      okServer,
      async () => {
        throw new Error('disconnect failed');
      },
      (code) => exitCodes2.push(code),
    );
    await c2.shutdown('SIGTERM', 0);
    assert.deepEqual(exitCodes2, [1]);
  });

  it('waits for active server.close callback before disconnecting database', async () => {
    const events: string[] = [];
    const exitCodes: number[] = [];

    const delayedServer = {
      close(cb: (err?: Error) => void) {
        events.push('close_started');
        setTimeout(() => {
          events.push('active_requests_finished');
          cb();
        }, 25);
      },
      closeIdleConnections() {
        events.push('idle_closed');
      },
    } as unknown as Server;

    const controller = createShutdownController(
      delayedServer,
      async () => {
        events.push('prisma_disconnected');
      },
      (code) => exitCodes.push(code),
    );

    await controller.shutdown('SIGINT', 0);
    assert.deepEqual(events, [
      'close_started',
      'idle_closed',
      'active_requests_finished',
      'prisma_disconnected',
    ]);
    assert.deepEqual(exitCodes, [0]);
  });
});

describe('Database connectivity (read-only SELECT 1)', () => {
  it('verifies live PostgreSQL connectivity via checkDatabaseConnection', async () => {
    const ok = await checkDatabaseConnection();
    assert.equal(ok, true);
    await prisma.$disconnect();
  });
});
