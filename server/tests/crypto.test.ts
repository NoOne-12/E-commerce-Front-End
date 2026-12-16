import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { SignJWT } from 'jose';
import {
  computeRecoveryKeyId,
  decryptRecoveryToken,
  encryptRecoveryToken,
  generateCsrfToken,
  generateOpaqueRefreshToken,
  hashPassword,
  hashRefreshToken,
  RecoveryCryptoError,
  signAccessToken,
  timingSafeEqualStrings,
  verifyAccessToken,
  verifyCsrfToken,
  verifyPassword,
} from '../src/utils/crypto.js';

describe('Password hashing (Argon2id)', () => {
  it('hashes and verifies passwords with Argon2id m=65536,t=3,p=1', async () => {
    const hash = await hashPassword('CorrectHorseBatteryStaple!9');
    assert.match(hash, /^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);
    assert.equal(await verifyPassword(hash, 'CorrectHorseBatteryStaple!9'), true);
    assert.equal(await verifyPassword(hash, 'WrongPassword'), false);
    assert.equal(await verifyPassword('not-a-valid-hash', 'anything'), false);
  });
});

describe('Opaque refresh tokens & constant-time helpers', () => {
  it('generates 256-bit base64url tokens and deterministic SHA-256 hex hashes', () => {
    const t1 = generateOpaqueRefreshToken();
    const t2 = generateOpaqueRefreshToken();
    assert.notEqual(t1, t2);
    assert.equal(Buffer.from(t1, 'base64url').byteLength, 32);

    const h1 = hashRefreshToken(t1);
    assert.equal(h1.length, 64);
    assert.equal(h1, hashRefreshToken(t1));
    assert.notEqual(h1, hashRefreshToken(t2));

    assert.equal(timingSafeEqualStrings('abc', 'abc'), true);
    assert.equal(timingSafeEqualStrings('abc', 'abd'), false);
    assert.equal(timingSafeEqualStrings('abc', 'abcd'), false);
  });
});

describe('Access token utilities (jose HS256)', () => {
  const config = {
    secret: randomBytes(32),
    issuer: 'ecommerce-api-test',
    audience: 'ecommerce-client-test',
    ttlSeconds: 900,
  };

  it('signs and verifies HS256 access tokens with strict claims', async () => {
    const userId = randomUUID();
    const jwt = await signAccessToken({ userId, role: 'CUSTOMER', tokenVersion: 3 }, config);
    const verified = await verifyAccessToken(jwt, config);

    assert.equal(verified.userId, userId);
    assert.equal(verified.role, 'CUSTOMER');
    assert.equal(verified.tokenVersion, 3);
    assert.ok(verified.jti);
    assert.equal(verified.exp - verified.iat, 900);
  });

  it('computes iat and exp from a single timestamp across second boundaries', async () => {
    const originalDateNow = Date.now;
    const baseSec = Math.floor(originalDateNow() / 1000);
    let calls = 0;
    Date.now = () => {
      calls += 1;
      // First call at .999s, any subsequent call crosses into next second
      return calls === 1 ? baseSec * 1000 + 999 : (baseSec + 1) * 1000 + 5;
    };

    try {
      const jwt = await signAccessToken(
        { userId: randomUUID(), role: 'CUSTOMER', tokenVersion: 1 },
        config,
      );
      const verified = await verifyAccessToken(jwt, config);
      assert.equal(verified.iat, baseSec);
      assert.equal(verified.exp, baseSec + 900);
      assert.equal(verified.exp - verified.iat, 900);
    } finally {
      Date.now = originalDateNow;
    }
  });

  it('rejects wrong secret, wrong issuer/audience, and missing tv claim', async () => {
    const jwt = await signAccessToken(
      { userId: randomUUID(), role: 'ADMIN', tokenVersion: 1 },
      config,
    );

    await assert.rejects(() => verifyAccessToken(jwt, { ...config, secret: randomBytes(32) }));
    await assert.rejects(() => verifyAccessToken(jwt, { ...config, issuer: 'other-iss' }));
    await assert.rejects(() => verifyAccessToken(jwt, { ...config, audience: 'other-aud' }));

    const noTvJwt = await new SignJWT({ role: 'CUSTOMER' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(randomUUID())
      .setJti(randomUUID())
      .setIssuer(config.issuer)
      .setAudience(config.audience)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(config.secret);

    await assert.rejects(() => verifyAccessToken(noTvJwt, config), /Invalid access token claims/);

    const expiredJwt = await new SignJWT({ role: 'CUSTOMER', tv: 1 })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(randomUUID())
      .setJti(randomUUID())
      .setIssuer(config.issuer)
      .setAudience(config.audience)
      .setIssuedAt(Math.floor(Date.now() / 1000) - 1200)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(config.secret);
    await assert.rejects(() => verifyAccessToken(expiredJwt, config));

    const hs512Jwt = await new SignJWT({ role: 'CUSTOMER', tv: 1 })
      .setProtectedHeader({ alg: 'HS512' })
      .setSubject(randomUUID())
      .setJti(randomUUID())
      .setIssuer(config.issuer)
      .setAudience(config.audience)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(config.secret);
    await assert.rejects(() => verifyAccessToken(hs512Jwt, config));
  });
});

describe('CSRF primitives (HMAC-SHA256)', () => {
  const secret = randomBytes(32);

  it('rejects dot characters in CSRF subjectId', () => {
    assert.throws(
      () => generateCsrfToken({ scope: 'fam', subjectId: 'bad.subject' }, secret),
      /Invalid CSRF subjectId/,
    );
  });

  it('generates and verifies scope-bound and subject-bound CSRF tokens', () => {
    const famId = randomUUID();
    const token = generateCsrfToken({ scope: 'fam', subjectId: famId, ttlSeconds: 300 }, secret);
    const verified = verifyCsrfToken(token, { scope: 'fam', subjectId: famId }, secret);
    assert.ok(verified);
    assert.equal(verified.scope, 'fam');
    assert.equal(verified.subjectId, famId);

    assert.equal(verifyCsrfToken(token, { scope: 'pre', subjectId: famId }, secret), null);
    assert.equal(
      verifyCsrfToken(token, { scope: 'fam', subjectId: randomUUID() }, secret),
      null,
    );
    assert.equal(
      verifyCsrfToken(token, { scope: 'fam', subjectId: famId }, randomBytes(32)),
      null,
    );
    assert.equal(
      verifyCsrfToken(
        token,
        { scope: 'fam', subjectId: famId, nowUnixSec: Math.floor(Date.now() / 1000) + 1000 },
        secret,
      ),
      null,
    );
  });
});

describe('Recovery encryption (AES-256-GCM + 128-bit keyId + AAD)', () => {
  const key1 = randomBytes(32);
  const key2 = randomBytes(32);
  const ctx = { tokenId: randomUUID(), familyId: randomUUID() };

  it('encrypts with random IV and 32-hex-char keyId and decrypts with current or previous key', () => {
    const raw = generateOpaqueRefreshToken();
    const env1 = encryptRecoveryToken(raw, ctx, key1);
    const env2 = encryptRecoveryToken(raw, ctx, key1);
    assert.notEqual(env1, env2);

    const parts = env1.split(':');
    assert.equal(parts[0], 'v1');
    assert.equal(parts[1], computeRecoveryKeyId(key1));
    assert.equal(parts[1].length, 32);

    assert.equal(decryptRecoveryToken(env1, ctx, { currentKey: key1 }), raw);
    assert.equal(decryptRecoveryToken(env1, ctx, { currentKey: key2, previousKey: key1 }), raw);
  });

  it('distinguishes UNKNOWN_KEY_ID from AUTH_TAG_FAILED on tamper or AAD mismatch', () => {
    const raw = generateOpaqueRefreshToken();
    const envelope = encryptRecoveryToken(raw, ctx, key1);

    assert.throws(
      () => decryptRecoveryToken(envelope, ctx, { currentKey: key2 }),
      (err: unknown) => err instanceof RecoveryCryptoError && err.code === 'UNKNOWN_KEY_ID',
    );

    assert.throws(
      () =>
        decryptRecoveryToken(
          envelope,
          { tokenId: randomUUID(), familyId: ctx.familyId },
          { currentKey: key1 },
        ),
      (err: unknown) => err instanceof RecoveryCryptoError && err.code === 'AUTH_TAG_FAILED',
    );

    const parts = envelope.split(':');
    const tamperedTag = Buffer.from(parts[3], 'base64url');
    tamperedTag[0] ^= 0xff;
    parts[3] = tamperedTag.toString('base64url');
    assert.throws(
      () => decryptRecoveryToken(parts.join(':'), ctx, { currentKey: key1 }),
      (err: unknown) => err instanceof RecoveryCryptoError && err.code === 'AUTH_TAG_FAILED',
    );

    assert.throws(
      () => decryptRecoveryToken('v2:bad:envelope', ctx, { currentKey: key1 }),
      (err: unknown) => err instanceof RecoveryCryptoError && err.code === 'UNSUPPORTED_ENVELOPE',
    );
    assert.throws(
      () => decryptRecoveryToken('v1:shortkeyid:iv:tag:ct', ctx, { currentKey: key1 }),
      (err: unknown) => err instanceof RecoveryCryptoError && err.code === 'UNSUPPORTED_ENVELOPE',
    );
  });
});
