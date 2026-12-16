import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { Prisma } from '@prisma/client';
import express from 'express';
import { z } from 'zod';
import { createApp } from '../src/app.js';
import { logger } from '../src/config/logger.js';
import {
  createErrorHandler,
  errorHandler,
  notFoundHandler,
} from '../src/middleware/errorHandler.js';
import { requestIdMiddleware } from '../src/middleware/requestId.js';
import { getValidated, validateRequest } from '../src/middleware/validate.js';
import { asyncHandler, sendSuccess } from '../src/utils/apiResponse.js';

async function startTestServer(app: express.Express): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = await new Promise<ReturnType<express.Express['listen']>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe('HTTP Infrastructure (Middleware, Security, Responses, Health/Readiness)', () => {
  let baseUrl = '';
  let closeServer: () => Promise<void>;

  before(async () => {
    const app = createApp({
      corsOrigins: ['http://localhost:5173'],
      jsonBodyLimit: '1kb',
      checkReadiness: async () => true,
      enableRequestLogging: false,
    });
    const started = await startTestServer(app);
    baseUrl = started.baseUrl;
    closeServer = started.close;
  });

  after(async () => {
    await closeServer();
  });

  it('serves /api/v1/health with standardized success response, requestId, and Helmet headers', async () => {
    const res = await fetch(`${baseUrl}/api/v1/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-powered-by'), null);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    const reqId = res.headers.get('x-request-id');
    assert.ok(reqId && reqId.startsWith('req_'));

    const body = (await res.json()) as {
      success: boolean;
      data: { status: string };
      requestId: string;
    };
    assert.equal(body.success, true);
    assert.equal(body.data.status, 'ok');
    assert.equal(body.requestId, reqId);
  });

  it('propagates valid incoming X-Request-Id and replaces invalid ones', async () => {
    const validRes = await fetch(`${baseUrl}/api/v1/health`, {
      headers: { 'X-Request-Id': 'client_req_123456' },
    });
    assert.equal(validRes.headers.get('x-request-id'), 'client_req_123456');

    const invalidRes = await fetch(`${baseUrl}/api/v1/health`, {
      headers: { 'X-Request-Id': 'bad value!' },
    });
    const generated = invalidRes.headers.get('x-request-id');
    assert.ok(generated && generated.startsWith('req_'));
  });

  it('serves /api/v1/ready when database readiness succeeds', async () => {
    const res = await fetch(`${baseUrl}/api/v1/ready`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { success: boolean; data: { status: string } };
    assert.equal(body.success, true);
    assert.equal(body.data.status, 'ready');
  });

  it('returns 503 on /api/v1/ready when database readiness fails', async () => {
    const failingApp = createApp({
      checkReadiness: async () => false,
      enableRequestLogging: false,
    });
    const started = await startTestServer(failingApp);
    try {
      const res = await fetch(`${started.baseUrl}/api/v1/ready`);
      assert.equal(res.status, 503);
      const body = (await res.json()) as { success: boolean; code: string; requestId: string };
      assert.equal(body.success, false);
      assert.equal(body.code, 'SERVICE_UNAVAILABLE');
      assert.ok(body.requestId);
    } finally {
      await started.close();
    }
  });

  it('returns 404 NOT_FOUND for unknown routes', async () => {
    const res = await fetch(`${baseUrl}/api/v1/nonexistent`);
    assert.equal(res.status, 404);
    const body = (await res.json()) as { success: boolean; code: string; requestId: string };
    assert.equal(body.success, false);
    assert.equal(body.code, 'NOT_FOUND');
    assert.ok(body.requestId);
  });

  it('returns 400 INVALID_JSON for malformed JSON payloads', async () => {
    const res = await fetch(`${baseUrl}/api/v1/health`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"broken":',
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { success: boolean; code: string };
    assert.equal(body.success, false);
    assert.equal(body.code, 'INVALID_JSON');
  });

  it('returns 413 PAYLOAD_TOO_LARGE when JSON body exceeds limit', async () => {
    const oversized = JSON.stringify({ data: 'x'.repeat(2048) });
    const res = await fetch(`${baseUrl}/api/v1/health`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: oversized,
    });
    assert.equal(res.status, 413);
    const body = (await res.json()) as { success: boolean; code: string };
    assert.equal(body.success, false);
    assert.equal(body.code, 'PAYLOAD_TOO_LARGE');
  });

  it('allows configured CORS origin, handles OPTIONS preflight, and rejects unapproved or deceptive origins', async () => {
    const allowedRes = await fetch(`${baseUrl}/api/v1/health`, {
      headers: { Origin: 'http://localhost:5173' },
    });
    assert.equal(allowedRes.status, 200);
    assert.equal(allowedRes.headers.get('access-control-allow-origin'), 'http://localhost:5173');
    assert.equal(allowedRes.headers.get('access-control-allow-credentials'), 'true');

    const allowedPreflight = await fetch(`${baseUrl}/api/v1/health`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'GET',
      },
    });
    assert.equal(allowedPreflight.status, 204);
    assert.equal(
      allowedPreflight.headers.get('access-control-allow-origin'),
      'http://localhost:5173',
    );
    assert.equal(allowedPreflight.headers.get('access-control-allow-credentials'), 'true');

    for (const badOrigin of [
      'https://evil.example.com',
      'null',
      'http://localhost:5173.evil.com',
    ]) {
      const deniedRes = await fetch(`${baseUrl}/api/v1/health`, {
        headers: { Origin: badOrigin },
      });
      assert.equal(deniedRes.status, 403);
      assert.equal(deniedRes.headers.get('access-control-allow-origin'), null);
      const deniedBody = (await deniedRes.json()) as { success: boolean; code: string };
      assert.equal(deniedBody.success, false);
      assert.equal(deniedBody.code, 'CORS_ORIGIN_DENIED');

      const deniedPreflight = await fetch(`${baseUrl}/api/v1/health`, {
        method: 'OPTIONS',
        headers: {
          Origin: badOrigin,
          'Access-Control-Request-Method': 'POST',
        },
      });
      assert.equal(deniedPreflight.status, 403);
      assert.equal(deniedPreflight.headers.get('access-control-allow-origin'), null);
    }

    const noOriginRes = await fetch(`${baseUrl}/api/v1/health`);
    assert.equal(noOriginRes.status, 200);
    assert.equal(noOriginRes.headers.get('access-control-allow-origin'), null);
  });

  it('never writes query strings to Morgan request logs', async () => {
    const loggedMessages: string[] = [];
    const originalInfo = logger.info;
    logger.info = (message: string) => {
      loggedMessages.push(message);
    };

    const loggedApp = createApp({
      checkReadiness: async () => true,
      enableRequestLogging: true,
    });
    const started = await startTestServer(loggedApp);
    try {
      const res = await fetch(`${started.baseUrl}/api/v1/health?token=secret_query_value`);
      assert.equal(res.status, 200);
      assert.ok(loggedMessages.length >= 1);
      const combined = loggedMessages.join('\n');
      assert.match(combined, /GET \/api\/v1\/health 200/);
      assert.equal(combined.includes('secret_query_value'), false);
    } finally {
      logger.info = originalInfo;
      await started.close();
    }
  });
});

describe('Validation middleware, Prisma error mapping & Production error hiding', () => {
  it('validates body/params/query, maps Prisma errors, and hides internal details in production mode', async () => {
    const app = express();
    app.use(requestIdMiddleware);
    app.use(express.json());

    app.post(
      '/test/:id',
      validateRequest({
        params: z.object({ id: z.string().uuid() }),
        query: z.object({ page: z.coerce.number().int().min(1).default(1) }),
        body: z.object({ name: z.string().min(2) }),
      }),
      (req, res) => {
        const validated = getValidated<{ name: string }, { id: string }, { page: number }>(req);
        sendSuccess(res, validated, 201);
      },
    );

    app.get(
      '/prisma-conflict',
      asyncHandler(async () => {
        throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: '6.19.3',
        });
      }),
    );

    app.get(
      '/prisma-init-error',
      asyncHandler(async () => {
        throw new Prisma.PrismaClientInitializationError(
          'Can not reach database server',
          '6.19.3',
        );
      }),
    );

    app.get(
      '/unexpected-error',
      asyncHandler(async () => {
        throw new Error('Sensitive internal failure details');
      }),
    );

    app.use(notFoundHandler);
    app.use(createErrorHandler(true));

    const started = await startTestServer(app);
    try {
      const validId = '11111111-1111-4111-8111-111111111111';
      const okRes = await fetch(`${started.baseUrl}/test/${validId}?page=2`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Widget' }),
      });
      assert.equal(okRes.status, 201);

      const badRes = await fetch(`${started.baseUrl}/test/not-a-uuid`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'A' }),
      });
      assert.equal(badRes.status, 400);
      const badBody = (await badRes.json()) as { success: boolean; code: string };
      assert.equal(badBody.code, 'VALIDATION_ERROR');

      const conflictRes = await fetch(`${started.baseUrl}/prisma-conflict`);
      assert.equal(conflictRes.status, 409);
      const conflictBody = (await conflictRes.json()) as { success: boolean; code: string };
      assert.equal(conflictBody.code, 'CONFLICT');

      const initErrRes = await fetch(`${started.baseUrl}/prisma-init-error`);
      assert.equal(initErrRes.status, 503);
      const initErrBody = (await initErrRes.json()) as { success: boolean; code: string };
      assert.equal(initErrBody.code, 'DATABASE_UNAVAILABLE');

      const unexpectedRes = await fetch(`${started.baseUrl}/unexpected-error`);
      assert.equal(unexpectedRes.status, 500);
      const unexpectedBody = (await unexpectedRes.json()) as {
        success: boolean;
        code: string;
        message: string;
        stack?: string;
      };
      assert.equal(unexpectedBody.code, 'INTERNAL_SERVER_ERROR');
      assert.equal(unexpectedBody.message, 'An unexpected error occurred');
      assert.equal(unexpectedBody.stack, undefined);
    } finally {
      await started.close();
    }

    // Ensure default errorHandler export remains wired
    assert.equal(typeof errorHandler, 'function');
  });
});
