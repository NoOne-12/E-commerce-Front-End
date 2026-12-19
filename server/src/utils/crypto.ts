import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import type { UserRole } from '@prisma/client';
import argon2 from 'argon2';
import { SignJWT, jwtVerify } from 'jose';
import { decodeExact32ByteKey, decodeSecretBytes, env } from '../config/env.js';

// ============================================================================
// Password Hashing (Argon2id)
// ============================================================================

export const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 65536,
  timeCost: 3,
  parallelism: 1,
} as const;

export async function hashPassword(plaintext: string): Promise<string> {
  return argon2.hash(plaintext, ARGON2_OPTIONS);
}

export async function verifyPassword(hash: string, plaintext: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, plaintext);
  } catch {
    return false;
  }
}

// ============================================================================
// Constant-Time & Opaque Token Primitives
// ============================================================================

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.byteLength !== bufB.byteLength) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export function generateOpaqueRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashRefreshToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function generateGuestCartToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashGuestCartToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function hashCartCsrfSession(rawSessionId: string): string {
  return createHash('sha256').update(rawSessionId, 'utf8').digest('hex');
}

// ============================================================================
// Access Token (JWT HS256 via jose)
// ============================================================================

export interface AccessTokenConfig {
  secret: Buffer;
  issuer: string;
  audience: string;
  ttlSeconds: number;
}

export interface AccessTokenPayload {
  userId: string;
  role: UserRole;
  tokenVersion: number;
  jti: string;
  iat: number;
  exp: number;
}

function getDefaultAccessTokenConfig(): AccessTokenConfig {
  return {
    secret: decodeSecretBytes(env.JWT_ACCESS_SECRET),
    issuer: env.JWT_ACCESS_ISSUER,
    audience: env.JWT_ACCESS_AUDIENCE,
    ttlSeconds: env.JWT_ACCESS_TTL_SECONDS,
  };
}

export async function signAccessToken(
  input: { userId: string; role: UserRole; tokenVersion: number },
  config: AccessTokenConfig = getDefaultAccessTokenConfig(),
): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  return new SignJWT({ role: input.role, tv: input.tokenVersion })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(input.userId)
    .setJti(randomUUID())
    .setIssuer(config.issuer)
    .setAudience(config.audience)
    .setIssuedAt(nowSec)
    .setExpirationTime(nowSec + config.ttlSeconds)
    .sign(config.secret);
}

export async function verifyAccessToken(
  token: string,
  config: Pick<AccessTokenConfig, 'secret' | 'issuer' | 'audience'> = getDefaultAccessTokenConfig(),
): Promise<AccessTokenPayload> {
  const { payload } = await jwtVerify(token, config.secret, {
    algorithms: ['HS256'],
    issuer: config.issuer,
    audience: config.audience,
    requiredClaims: ['sub', 'jti', 'iat', 'exp'],
  });

  if (
    typeof payload.sub !== 'string' ||
    typeof payload.jti !== 'string' ||
    typeof payload.iat !== 'number' ||
    typeof payload.exp !== 'number' ||
    typeof payload.tv !== 'number' ||
    !Number.isInteger(payload.tv) ||
    payload.tv < 1 ||
    (payload.role !== 'CUSTOMER' && payload.role !== 'ADMIN')
  ) {
    throw new Error('Invalid access token claims');
  }

  return {
    userId: payload.sub,
    role: payload.role,
    tokenVersion: payload.tv,
    jti: payload.jti,
    iat: payload.iat,
    exp: payload.exp,
  };
}

// ============================================================================
// CSRF Token Primitives (HMAC-SHA256)
// ============================================================================

export type CsrfScope = 'pre' | 'fam' | 'cart';

export interface CsrfTokenClaims {
  scope: CsrfScope;
  subjectId: string;
  expiresAtUnixSec: number;
}

function getDefaultCsrfSecret(): Buffer {
  return decodeSecretBytes(env.CSRF_SECRET);
}

function signCsrfPayload(payload: string, secret: Buffer): string {
  return createHmac('sha256', secret).update(payload, 'utf8').digest('base64url');
}

export function generateCsrfToken(
  input: { scope: CsrfScope; subjectId: string; ttlSeconds?: number },
  secret: Buffer = getDefaultCsrfSecret(),
): string {
  if (!input.subjectId || input.subjectId.includes('.')) {
    throw new Error('Invalid CSRF subjectId');
  }
  const ttl = input.ttlSeconds ?? 3600;
  const expiresAtUnixSec = Math.floor(Date.now() / 1000) + ttl;
  const nonceHex = randomBytes(16).toString('hex');
  const payload = `v1.${input.scope}.${input.subjectId}.${expiresAtUnixSec}.${nonceHex}`;
  const sig = signCsrfPayload(payload, secret);
  return `${payload}.${sig}`;
}

export function verifyCsrfToken(
  token: string,
  expected: { scope: CsrfScope; subjectId: string; nowUnixSec?: number },
  secret: Buffer = getDefaultCsrfSecret(),
): CsrfTokenClaims | null {
  const parts = token.split('.');
  if (parts.length !== 6) return null;

  const [version, scope, subjectId, expStr, nonceHex, sig] = parts;
  if (version !== 'v1') return null;
  if (scope !== 'pre' && scope !== 'fam' && scope !== 'cart') return null;
  if (!subjectId || !/^[0-9a-f]{32}$/i.test(nonceHex) || !sig) return null;

  const expiresAtUnixSec = Number(expStr);
  if (!Number.isInteger(expiresAtUnixSec)) return null;

  const now = expected.nowUnixSec ?? Math.floor(Date.now() / 1000);
  if (expiresAtUnixSec <= now) return null;

  const payload = `${version}.${scope}.${subjectId}.${expStr}.${nonceHex}`;
  const expectedSig = signCsrfPayload(payload, secret);
  if (!timingSafeEqualStrings(sig, expectedSig)) return null;

  if (scope !== expected.scope) return null;
  if (!timingSafeEqualStrings(subjectId, expected.subjectId)) return null;

  return { scope, subjectId, expiresAtUnixSec };
}

// ============================================================================
// Refresh Recovery Encryption (AES-256-GCM + 128-bit Key ID)
// ============================================================================

export type RecoveryErrorCode = 'UNSUPPORTED_ENVELOPE' | 'UNKNOWN_KEY_ID' | 'AUTH_TAG_FAILED';

export class RecoveryCryptoError extends Error {
  public readonly code: RecoveryErrorCode;

  constructor(code: RecoveryErrorCode, message: string) {
    super(message);
    this.name = 'RecoveryCryptoError';
    this.code = code;
  }
}

export interface RecoveryKeyRing {
  currentKey: Buffer;
  previousKey?: Buffer;
}

function getDefaultRecoveryKeyRing(): RecoveryKeyRing {
  const currentKey = decodeExact32ByteKey(env.REFRESH_RECOVERY_KEY);
  if (!currentKey) {
    throw new Error('Invalid REFRESH_RECOVERY_KEY');
  }
  const previousKey = env.REFRESH_RECOVERY_PREVIOUS_KEY
    ? (decodeExact32ByteKey(env.REFRESH_RECOVERY_PREVIOUS_KEY) ?? undefined)
    : undefined;
  return { currentKey, previousKey };
}

export function computeRecoveryKeyId(keyBytes: Buffer): string {
  return createHash('sha256').update(keyBytes).digest().subarray(0, 16).toString('hex');
}

function buildRecoveryAad(tokenId: string, familyId: string, keyId: string): Buffer {
  return Buffer.from(`${tokenId}:${familyId}:v1:${keyId}`, 'utf8');
}

export function encryptRecoveryToken(
  rawToken: string,
  context: { tokenId: string; familyId: string },
  keyBytes: Buffer = getDefaultRecoveryKeyRing().currentKey,
): string {
  const iv = randomBytes(12);
  const keyId = computeRecoveryKeyId(keyBytes);
  const aad = buildRecoveryAad(context.tokenId, context.familyId, keyId);

  const cipher = createCipheriv('aes-256-gcm', keyBytes, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(rawToken, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `v1:${keyId}:${iv.toString('base64url')}:${tag.toString('base64url')}:${ciphertext.toString('base64url')}`;
}

export function decryptRecoveryToken(
  envelope: string,
  context: { tokenId: string; familyId: string },
  keyRing: RecoveryKeyRing = getDefaultRecoveryKeyRing(),
): string {
  const parts = envelope.split(':');
  if (parts.length !== 5) {
    throw new RecoveryCryptoError('UNSUPPORTED_ENVELOPE', 'Malformed recovery envelope');
  }

  const [version, keyId, ivB64, tagB64, ctB64] = parts;
  if (version !== 'v1' || !/^[0-9a-f]{32}$/.test(keyId)) {
    throw new RecoveryCryptoError('UNSUPPORTED_ENVELOPE', 'Unsupported recovery envelope version');
  }

  const keyMap = new Map<string, Buffer>([
    [computeRecoveryKeyId(keyRing.currentKey), keyRing.currentKey],
  ]);
  if (keyRing.previousKey) {
    keyMap.set(computeRecoveryKeyId(keyRing.previousKey), keyRing.previousKey);
  }

  const matchedKey = keyMap.get(keyId);
  if (!matchedKey) {
    throw new RecoveryCryptoError('UNKNOWN_KEY_ID', 'Recovery key version unavailable');
  }

  try {
    const iv = Buffer.from(ivB64, 'base64url');
    const tag = Buffer.from(tagB64, 'base64url');
    const ciphertext = Buffer.from(ctB64, 'base64url');
    if (iv.byteLength !== 12 || tag.byteLength !== 16) {
      throw new Error('Invalid IV or tag length');
    }

    const decipher = createDecipheriv('aes-256-gcm', matchedKey, iv);
    decipher.setAAD(buildRecoveryAad(context.tokenId, context.familyId, keyId));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.toString('utf8');
  } catch {
    throw new RecoveryCryptoError('AUTH_TAG_FAILED', 'Recovery ciphertext authentication failed');
  }
}
