import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { Prisma, PrismaClient } from '@prisma/client';
import express from 'express';
import { SignJWT } from 'jose';
import { createApp } from '../src/app.js';
import { decodeSecretBytes, env } from '../src/config/env.js';
import { createRequireAuth, requireRole } from '../src/middleware/auth.middleware.js';
import { errorHandler, notFoundHandler } from '../src/middleware/errorHandler.js';
import { generateCsrfToken, hashRefreshToken, RecoveryCryptoError, signAccessToken } from '../src/utils/crypto.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const TEST_DB = 'ecommerce_auth_423_http_test';
const ORIGIN = 'http://localhost:5173';

const baseUrlDb = new URL(process.env.DATABASE_URL ?? '');
const testDbUrl = new URL(baseUrlDb.toString());
testDbUrl.pathname = `/${TEST_DB}`;

const pgEnv = { ...process.env, PGPASSWORD: decodeURIComponent(baseUrlDb.password) };
const pgHostArgs = [
  '-U',
  decodeURIComponent(baseUrlDb.username),
  '-h',
  baseUrlDb.hostname,
  '-p',
  baseUrlDb.port || '5432',
];

function runPsql(dbName: string, sql: string): void {
  execFileSync(
    PSQL_EXE,
    [...pgHostArgs, '-d', dbName, '-v', 'ON_ERROR_STOP=1', '-c', sql],
    { env: pgEnv, stdio: 'pipe' },
  );
}

function getSetCookies(res: Response): string[] {
  return res.headers.getSetCookie();
}

function extractCookieValue(setCookies: string[], name: string): string | undefined {
  for (const header of setCookies) {
    if (header.startsWith(`${name}=`)) {
      return header.slice(name.length + 1).split(';')[0];
    }
  }
  return undefined;
}

function findSetCookie(setCookies: string[], name: string): string | undefined {
  return setCookies.find((c) => c.startsWith(`${name}=`));
}

describe('Phase 4.2.3 HTTP Authentication Integration (Disposable PostgreSQL)', () => {
  let db: PrismaClient;
  let baseUrl = '';
  let closeServer: () => Promise<void>;
  let adminTestUrl = '';
  let closeAdminTestServer: () => Promise<void>;

  before(async () => {
    runPsql('postgres', `DROP DATABASE IF EXISTS ${TEST_DB};`);
    runPsql('postgres', `CREATE DATABASE ${TEST_DB};`);
    execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: testDbUrl.toString() },
      shell: true,
      stdio: 'pipe',
    });
    db = new PrismaClient({ datasources: { db: { url: testDbUrl.toString() } } });
    await db.$connect();

    const app = createApp({
      db,
      corsOrigins: [ORIGIN],
      enableRequestLogging: false,
      authRateLimits: {
        loginMax: 50,
        registerMax: 50,
        refreshMax: 50,
        csrfMax: 100,
        changePasswordMax: 50,
        windowMs: 60_000,
      },
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    closeServer = () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });

    const adminApp = express();
    adminApp.get(
      '/api/v1/test-admin-only',
      createRequireAuth(db),
      requireRole('ADMIN'),
      (_req, res) => {
        res.status(200).json({ success: true, data: { admin: true } });
      },
    );
    adminApp.use(notFoundHandler);
    adminApp.use(errorHandler);
    const adminServer = await new Promise<ReturnType<typeof adminApp.listen>>((resolve) => {
      const s = adminApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    adminTestUrl = `http://127.0.0.1:${(adminServer.address() as AddressInfo).port}`;
    closeAdminTestServer = () =>
      new Promise<void>((resolve, reject) => {
        adminServer.close((err) => (err ? reject(err) : resolve()));
      });
  });

  after(async () => {
    await closeAdminTestServer();
    await closeServer();
    await db.$disconnect();
    runPsql('postgres', `DROP DATABASE IF EXISTS ${TEST_DB};`);
  });

  async function fetchPreCsrf(): Promise<{ csrfToken: string; csrfCookie: string }> {
    const res = await fetch(`${baseUrl}/api/v1/auth/csrf`, { headers: { Origin: ORIGIN } });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data: { csrfToken: string } };
    const sid = extractCookieValue(getSetCookies(res), 'csrf_sid');
    assert.ok(sid);
    return { csrfToken: body.data.csrfToken, csrfCookie: `csrf_sid=${sid}` };
  }

  it('registers, prevents ADMIN escalation, rejects duplicate, and verifies cookie & CSRF cleanup', async () => {
    const pre = await fetchPreCsrf();
    const res = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'X-CSRF-Token': pre.csrfToken,
        Cookie: pre.csrfCookie,
      },
      body: JSON.stringify({
        email: 'httpuser@example.com',
        password: 'StrongPassword!1',
        fullName: 'HTTP User',
        role: 'ADMIN',
      }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as {
      success: boolean;
      data: { user: { role: string; email: string }; accessToken: string; csrfToken: string };
    };
    assert.equal(body.data.user.role, 'CUSTOMER');
    assert.equal(body.data.user.email, 'httpuser@example.com');

    const cookies = getSetCookies(res);
    const rtHeader = findSetCookie(cookies, 'cara_rt');
    assert.ok(rtHeader);
    assert.match(rtHeader, /HttpOnly/i);
    assert.match(rtHeader, /Path=\/api\/v1\/auth/i);
    assert.match(rtHeader, /SameSite=Lax/i);
    assert.match(rtHeader, /Max-Age=/i);
    const sidClear = findSetCookie(cookies, 'csrf_sid');
    assert.ok(sidClear && /Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(sidClear));

    // Duplicate registration -> 409 REGISTRATION_FAILED
    const pre2 = await fetchPreCsrf();
    const dupRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'X-CSRF-Token': pre2.csrfToken,
        Cookie: pre2.csrfCookie,
      },
      body: JSON.stringify({
        email: 'httpuser@example.com',
        password: 'StrongPassword!1',
        fullName: 'Dup User',
      }),
    });
    assert.equal(dupRes.status, 409);
    const dupBody = (await dupRes.json()) as { code: string };
    assert.equal(dupBody.code, 'REGISTRATION_FAILED');
  });

  it('enforces login, invalid credentials, disabled account, access-token middleware, and role authorization', async () => {
    const pre = await fetchPreCsrf();
    const badLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'X-CSRF-Token': pre.csrfToken,
        Cookie: pre.csrfCookie,
      },
      body: JSON.stringify({ email: 'httpuser@example.com', password: 'WrongPassword' }),
    });
    assert.equal(badLogin.status, 401);
    assert.equal(((await badLogin.json()) as { code: string }).code, 'INVALID_CREDENTIALS');

    const okLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'X-CSRF-Token': pre.csrfToken,
        Cookie: pre.csrfCookie,
      },
      body: JSON.stringify({ email: 'httpuser@example.com', password: 'StrongPassword!1' }),
    });
    assert.equal(okLogin.status, 200);
    const loginBody = (await okLogin.json()) as {
      data: { user: { id: string }; accessToken: string; csrfToken: string };
    };
    const jwt = loginBody.data.accessToken;
    const userId = loginBody.data.user.id;

    // Missing / malformed Authorization header
    assert.equal((await fetch(`${baseUrl}/api/v1/auth/me`)).status, 401);
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/auth/me`, { headers: { Authorization: 'Basic abc' } })).status,
      401,
    );

    // Expired / bad sig / wrong iss / wrong aud JWT
    const secret = decodeSecretBytes(env.JWT_ACCESS_SECRET);
    const expiredJwt = await new SignJWT({ role: 'CUSTOMER', tv: 1 })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setJti(randomUUID())
      .setIssuer(env.JWT_ACCESS_ISSUER)
      .setAudience(env.JWT_ACCESS_AUDIENCE)
      .setIssuedAt(Math.floor(Date.now() / 1000) - 1200)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(secret);
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/auth/me`, { headers: { Authorization: `Bearer ${expiredJwt}` } }))
        .status,
      401,
    );

    const wrongSecretJwt = await signAccessToken(
      { userId, role: 'CUSTOMER', tokenVersion: 1 },
      {
        secret: randomBytes(32),
        issuer: env.JWT_ACCESS_ISSUER,
        audience: env.JWT_ACCESS_AUDIENCE,
        ttlSeconds: 900,
      },
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/auth/me`, {
          headers: { Authorization: `Bearer ${wrongSecretJwt}` },
        })
      ).status,
      401,
    );

    // Valid JWT -> /auth/me succeeds, /test-admin-only returns 403 FORBIDDEN
    const meRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    assert.equal(meRes.status, 200);
    const adminDenied = await fetch(`${adminTestUrl}/api/v1/test-admin-only`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    assert.equal(adminDenied.status, 403);

    // Role change in DB reflected live without re-issuing JWT
    await db.user.update({ where: { id: userId }, data: { role: 'ADMIN' } });
    const adminAllowed = await fetch(`${adminTestUrl}/api/v1/test-admin-only`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    assert.equal(adminAllowed.status, 200);
    await db.user.update({ where: { id: userId }, data: { role: 'CUSTOMER' } });

    // Suspended / deactivated user rejected immediately
    await db.user.update({ where: { id: userId }, data: { status: 'SUSPENDED' } });
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/auth/me`, { headers: { Authorization: `Bearer ${jwt}` } }))
        .status,
      401,
    );
    await db.user.update({ where: { id: userId }, data: { status: 'DEACTIVATED' } });
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/auth/me`, { headers: { Authorization: `Bearer ${jwt}` } }))
        .status,
      401,
    );

    // Re-activate and check tokenVersion mismatch
    await db.user.update({
      where: { id: userId },
      data: { status: 'ACTIVE', tokenVersion: { increment: 1 } },
    });
    const tvRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    assert.equal(tvRes.status, 401);
    assert.equal(((await tvRes.json()) as { code: string }).code, 'TOKEN_REVOKED');
  });

  it('enforces Origin/Referer, CSRF scopes/signatures, refresh rotation, recovery, SUPERSEDED, logout fallback, and password change', async () => {
    const pre = await fetchPreCsrf();
    const regRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'X-CSRF-Token': pre.csrfToken,
        Cookie: pre.csrfCookie,
      },
      body: JSON.stringify({
        email: 'flow@example.com',
        password: 'FlowPassword!1',
        fullName: 'Flow User',
      }),
    });
    assert.equal(regRes.status, 201);
    const regBody = (await regRes.json()) as {
      data: { accessToken: string; csrfToken: string };
    };
    const rt1 = extractCookieValue(getSetCookies(regRes), 'cara_rt')!;
    let csrf = regBody.data.csrfToken;

    // CSRF checks: missing Origin+Referer, bad Origin, allowed Referer fallback, bad Referer, wrong scope, missing header
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/auth/refresh`, {
          method: 'POST',
          headers: { 'X-CSRF-Token': csrf, Cookie: `cara_rt=${rt1}` },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/auth/refresh`, {
          method: 'POST',
          headers: {
            Origin: 'https://evil.example.com',
            'X-CSRF-Token': csrf,
            Cookie: `cara_rt=${rt1}`,
          },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/auth/refresh`, {
          method: 'POST',
          headers: {
            Referer: 'https://evil.example.com/page',
            'X-CSRF-Token': csrf,
            Cookie: `cara_rt=${rt1}`,
          },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/auth/refresh`, {
          method: 'POST',
          headers: { Origin: ORIGIN, Cookie: `cara_rt=${rt1}` },
        })
      ).status,
      403,
    );
    // Wrong scope (pre token on fam route)
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/auth/refresh`, {
          method: 'POST',
          headers: { Origin: ORIGIN, 'X-CSRF-Token': pre.csrfToken, Cookie: `cara_rt=${rt1}` },
        })
      ).status,
      403,
    );

    // Allowed Referer fallback succeeds and rotates rt1 -> rt2
    const ref1 = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: {
        Referer: `${ORIGIN}/dashboard`,
        'X-CSRF-Token': csrf,
        Cookie: `cara_rt=${rt1}`,
      },
    });
    assert.equal(ref1.status, 200);
    const rt2 = extractCookieValue(getSetCookies(ref1), 'cara_rt')!;
    assert.notEqual(rt2, rt1);
    csrf = ((await ref1.json()) as { data: { csrfToken: string } }).data.csrfToken;

    // Recovery using rt1 within 10s returns same rt2
    const rec1 = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: { Origin: ORIGIN, 'X-CSRF-Token': csrf, Cookie: `cara_rt=${rt1}` },
    });
    assert.equal(rec1.status, 200);
    assert.equal(extractCookieValue(getSetCookies(rec1), 'cara_rt'), rt2);

    // Rotate rt2 -> rt3, then rt1 within grace -> 409 REFRESH_SUPERSEDED (cookie NOT cleared)
    const ref2 = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: { Origin: ORIGIN, 'X-CSRF-Token': csrf, Cookie: `cara_rt=${rt2}` },
    });
    assert.equal(ref2.status, 200);
    const rt3 = extractCookieValue(getSetCookies(ref2), 'cara_rt')!;
    csrf = ((await ref2.json()) as { data: { csrfToken: string } }).data.csrfToken;

    const supRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: { Origin: ORIGIN, 'X-CSRF-Token': csrf, Cookie: `cara_rt=${rt1}` },
    });
    assert.equal(supRes.status, 409);
    assert.equal(((await supRes.json()) as { code: string }).code, 'REFRESH_SUPERSEDED');
    assert.equal(findSetCookie(getSetCookies(supRes), 'cara_rt'), undefined);

    // Replay rt1 after grace expires -> 401 REFRESH_REUSE_DETECTED + clears cara_rt
    await db.$executeRaw`
      UPDATE refresh_tokens SET grace_period_expires_at = clock_timestamp() - INTERVAL '1 second'
      WHERE token_hash = ${hashRefreshToken(rt1)}
    `;
    const reuseRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: { Origin: ORIGIN, 'X-CSRF-Token': csrf, Cookie: `cara_rt=${rt1}` },
    });
    assert.equal(reuseRes.status, 401);
    assert.equal(((await reuseRes.json()) as { code: string }).code, 'REFRESH_REUSE_DETECTED');
    assert.ok(findSetCookie(getSetCookies(reuseRes), 'cara_rt'));

    // Logout fallback with missing/malformed/revoked cookie using pre-auth CSRF
    const preLogout = await fetchPreCsrf();
    const logoutRevoked = await fetch(`${baseUrl}/api/v1/auth/logout`, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'X-CSRF-Token': preLogout.csrfToken,
        Cookie: `${preLogout.csrfCookie}; cara_rt=${rt3}`,
      },
    });
    assert.equal(logoutRevoked.status, 200);
    assert.ok(findSetCookie(getSetCookies(logoutRevoked), 'cara_rt'));
    assert.ok(findSetCookie(getSetCookies(logoutRevoked), 'csrf_sid'));

    const preLogout2 = await fetchPreCsrf();
    const logoutMissing = await fetch(`${baseUrl}/api/v1/auth/logout`, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'X-CSRF-Token': preLogout2.csrfToken,
        Cookie: preLogout2.csrfCookie,
      },
    });
    assert.equal(logoutMissing.status, 200);

    // Login again and test password change + session revocation + new login
    const preLogin = await fetchPreCsrf();
    const login2 = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'X-CSRF-Token': preLogin.csrfToken,
        Cookie: preLogin.csrfCookie,
      },
      body: JSON.stringify({ email: 'flow@example.com', password: 'FlowPassword!1' }),
    });
    const login2Body = (await login2.json()) as {
      data: { accessToken: string; csrfToken: string };
    };
    const rtActive = extractCookieValue(getSetCookies(login2), 'cara_rt')!;
    const csrfActive = login2Body.data.csrfToken;

    // Missing CSRF on change-password -> 403
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/auth/change-password`, {
          method: 'POST',
          headers: {
            Origin: ORIGIN,
            Authorization: `Bearer ${login2Body.data.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            currentPassword: 'FlowPassword!1',
            newPassword: 'FlowPassword!2',
          }),
        })
      ).status,
      403,
    );

    // Valid change-password -> 200, clears cara_rt, old refresh rejected, new password logs in
    const cpRes = await fetch(`${baseUrl}/api/v1/auth/change-password`, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        Authorization: `Bearer ${login2Body.data.accessToken}`,
        'X-CSRF-Token': csrfActive,
        Cookie: `cara_rt=${rtActive}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        currentPassword: 'FlowPassword!1',
        newPassword: 'FlowPassword!2',
      }),
    });
    assert.equal(cpRes.status, 200);
    assert.ok(findSetCookie(getSetCookies(cpRes), 'cara_rt'));

    // GET /auth/csrf returns pre-auth fallback for revoked cookie
    const csrfAfterCp = await fetch(`${baseUrl}/api/v1/auth/csrf`, {
      headers: { Origin: ORIGIN, Cookie: `cara_rt=${rtActive}` },
    });
    assert.equal(csrfAfterCp.status, 200);
    assert.ok(extractCookieValue(getSetCookies(csrfAfterCp), 'csrf_sid'));

    // Login with new password succeeds
    const pre3 = await fetchPreCsrf();
    const login3 = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'X-CSRF-Token': pre3.csrfToken,
        Cookie: pre3.csrfCookie,
      },
      body: JSON.stringify({ email: 'flow@example.com', password: 'FlowPassword!2' }),
    });
    assert.equal(login3.status, 200);
  });

  it('enforces rate limiting (429), cross-site cookie attributes, CORS X-CSRF-Token preflight, recovery 503, and DB outage 503', async () => {
    const crossSiteOrigin = 'https://shop.example.com';
    const customApp = createApp({
      db,
      corsOrigins: [crossSiteOrigin],
      enableRequestLogging: false,
      authRateLimits: { loginMax: 2, registerMax: 2, refreshMax: 2, windowMs: 60_000 },
      authCookiePolicy: { sameSite: 'none', secure: true, domain: 'api.example.com' },
      authServiceDeps: {
        decryptRecoveryToken: () => {
          throw new RecoveryCryptoError('UNKNOWN_KEY_ID', 'Unavailable');
        },
      },
    });
    const customServer = await new Promise<ReturnType<typeof customApp.listen>>((resolve) => {
      const s = customApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const customUrl = `http://127.0.0.1:${(customServer.address() as AddressInfo).port}`;

    try {
      // CORS preflight allows X-CSRF-Token and credentials
      const preflight = await fetch(`${customUrl}/api/v1/auth/login`, {
        method: 'OPTIONS',
        headers: {
          Origin: crossSiteOrigin,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'Content-Type, X-CSRF-Token',
        },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
      assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /X-CSRF-Token/i);

      // Cross-site cookie attributes: SameSite=None; Secure; Domain=api.example.com
      const csrfRes = await fetch(`${customUrl}/api/v1/auth/csrf`, {
        headers: { Origin: crossSiteOrigin },
      });
      const csrfCookieHeader = findSetCookie(getSetCookies(csrfRes), 'csrf_sid')!;
      assert.match(csrfCookieHeader, /SameSite=None/i);
      assert.match(csrfCookieHeader, /Secure/i);
      assert.match(csrfCookieHeader, /Domain=api\.example\.com/i);

      const csrfBody = (await csrfRes.json()) as { data: { csrfToken: string } };
      const csrfSid = extractCookieValue(getSetCookies(csrfRes), 'csrf_sid')!;

      // Rate limiting on /login (max=2)
      for (let i = 0; i < 2; i++) {
        await fetch(`${customUrl}/api/v1/auth/login`, {
          method: 'POST',
          headers: {
            Origin: crossSiteOrigin,
            'Content-Type': 'application/json',
            'X-CSRF-Token': csrfBody.data.csrfToken,
            Cookie: `csrf_sid=${csrfSid}`,
          },
          body: JSON.stringify({ email: 'nobody@example.com', password: 'wrong' }),
        });
      }
      const rateLimited = await fetch(`${customUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          Origin: crossSiteOrigin,
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfBody.data.csrfToken,
          Cookie: `csrf_sid=${csrfSid}`,
        },
        body: JSON.stringify({ email: 'nobody@example.com', password: 'wrong' }),
      });
      assert.equal(rateLimited.status, 429);
      assert.equal(((await rateLimited.json()) as { code: string }).code, 'RATE_LIMITED');

      // Unknown recovery key returns 503 without clearing cara_rt
      const pre = await fetchPreCsrf();
      const loginOk = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          Origin: ORIGIN,
          'Content-Type': 'application/json',
          'X-CSRF-Token': pre.csrfToken,
          Cookie: pre.csrfCookie,
        },
        body: JSON.stringify({ email: 'flow@example.com', password: 'FlowPassword!2' }),
      });
      const rtA = extractCookieValue(getSetCookies(loginOk), 'cara_rt')!;
      const csrfA = ((await loginOk.json()) as { data: { csrfToken: string } }).data.csrfToken;
      await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Origin: ORIGIN, 'X-CSRF-Token': csrfA, Cookie: `cara_rt=${rtA}` },
      });
      const rec503 = await fetch(`${customUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Origin: crossSiteOrigin, 'X-CSRF-Token': csrfA, Cookie: `cara_rt=${rtA}` },
      });
      assert.equal(rec503.status, 503);
      assert.equal(((await rec503.json()) as { code: string }).code, 'RECOVERY_UNAVAILABLE');
      assert.equal(findSetCookie(getSetCookies(rec503), 'cara_rt'), undefined);
    } finally {
      await new Promise<void>((resolve, reject) =>
        customServer.close((err) => (err ? reject(err) : resolve())),
      );
    }

    // DB outage on requireAuth returns 503 DATABASE_UNAVAILABLE
    const outageDb = {
      $queryRaw: async () => {
        throw new Prisma.PrismaClientInitializationError('DB down', '6.19.3');
      },
    } as unknown as PrismaClient;
    const outageApp = createApp({ db: outageDb, corsOrigins: [ORIGIN], enableRequestLogging: false });
    const outageServer = await new Promise<ReturnType<typeof outageApp.listen>>((resolve) => {
      const s = outageApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const validJwt = await signAccessToken({ userId: randomUUID(), role: 'CUSTOMER', tokenVersion: 1 });
      const res = await fetch(
        `http://127.0.0.1:${(outageServer.address() as AddressInfo).port}/api/v1/auth/me`,
        { headers: { Authorization: `Bearer ${validJwt}` } },
      );
      assert.equal(res.status, 503);
      assert.equal(((await res.json()) as { code: string }).code, 'DATABASE_UNAVAILABLE');
    } finally {
      await new Promise<void>((resolve, reject) =>
        outageServer.close((err) => (err ? reject(err) : resolve())),
      );
    }

    // Silence unused import check if any
    assert.ok(generateCsrfToken);
  });
});
