import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isValidImageUrl } from '../src/utils/catalogValidation.js';
import {
  calculateHalfUpTaxMinor,
  minorUnitsInputSchema,
  parseMinorUnits,
  sanitizeJsonValue,
  serializeMinorUnits,
  serializeOptionalMinorUnits,
} from '../src/utils/money.js';
import {
  buildPaginationMeta,
  getPaginationOffset,
  paginationQuerySchema,
} from '../src/utils/pagination.js';

describe('Phase 4.3.1 Shared Foundations (Money, Pagination, Image URL Validation)', () => {
  describe('BigInt minor-unit serialization and parsing', () => {
    it('serializes BigInt values beyond Number.MAX_SAFE_INTEGER as exact decimal strings', () => {
      const beyondSafeInt = 9007199254740993n; // 2^53 + 1
      assert.equal(serializeMinorUnits(beyondSafeInt), '9007199254740993');
      assert.equal(serializeOptionalMinorUnits(beyondSafeInt), '9007199254740993');
      assert.equal(serializeOptionalMinorUnits(null), null);
      assert.equal(serializeOptionalMinorUnits(undefined), null);
    });

    it('parses valid non-negative decimal strings, safe integers, and bigints', () => {
      assert.equal(parseMinorUnits('0'), 0n);
      assert.equal(parseMinorUnits('9007199254740993'), 9007199254740993n);
      assert.equal(parseMinorUnits(1999), 1999n);
      assert.equal(parseMinorUnits(42n), 42n);
      assert.equal(minorUnitsInputSchema.parse('9007199254740993'), 9007199254740993n);
    });

    it('rejects negative, float, unsafe number, and non-numeric monetary inputs', () => {
      assert.equal(parseMinorUnits(-1), null);
      assert.equal(parseMinorUnits('-1'), null);
      assert.equal(parseMinorUnits(12.34), null);
      assert.equal(parseMinorUnits(Number.MAX_SAFE_INTEGER + 1), null);
      assert.equal(parseMinorUnits('12.34'), null);
      assert.equal(parseMinorUnits('abc'), null);
      assert.equal(parseMinorUnits(''), null);
      assert.equal(minorUnitsInputSchema.safeParse('-5').success, false);
      assert.equal(minorUnitsInputSchema.safeParse(1.5).success, false);
    });

    it('sanitizes BigInt and Date values inside JSON audit snapshots', () => {
      const now = new Date('2026-12-17T12:00:00.000Z');
      const sanitized = sanitizeJsonValue({
        priceMinor: 9007199254740993n,
        createdAt: now,
        nested: [{ count: 2n }],
      });
      assert.deepEqual(sanitized, {
        priceMinor: '9007199254740993',
        createdAt: '2026-12-17T12:00:00.000Z',
        nested: [{ count: '2' }],
      });
    });
  });

  describe('BigInt half-up tax calculation', () => {
    it('handles 0 bps, 10000 bps, midpoint, and below/above midpoint boundaries', () => {
      assert.equal(calculateHalfUpTaxMinor(10000n, 0), 0n);
      assert.equal(calculateHalfUpTaxMinor(10000n, 10000), 10000n);
      // 4999 * 1 = 4999 -> (4999 + 5000) / 10000 = 0
      assert.equal(calculateHalfUpTaxMinor(4999n, 1), 0n);
      // Exact midpoint: 100 * 50 = 5000 -> (5000 + 5000) / 10000 = 1
      assert.equal(calculateHalfUpTaxMinor(100n, 50), 1n);
      // 5001 * 1 = 5001 -> (5001 + 5000) / 10000 = 1
      assert.equal(calculateHalfUpTaxMinor(5001n, 1), 1n);
      // Large BigInt beyond MAX_SAFE_INTEGER
      assert.equal(calculateHalfUpTaxMinor(9007199254740993n, 1500), 1351079888211149n);
    });
  });

  describe('Pagination utilities', () => {
    it('applies defaults and computes offsets and metadata', () => {
      const parsed = paginationQuerySchema.parse({});
      assert.deepEqual(parsed, { page: 1, limit: 20 });
      assert.equal(getPaginationOffset(3, 20), 40);
      assert.deepEqual(buildPaginationMeta(1, 20, 0), {
        page: 1,
        limit: 20,
        total: 0,
        totalPages: 0,
      });
      assert.deepEqual(buildPaginationMeta(2, 20, 41), {
        page: 2,
        limit: 20,
        total: 41,
        totalPages: 3,
      });
    });

    it('rejects out-of-range and non-integer pagination inputs', () => {
      assert.equal(paginationQuerySchema.safeParse({ page: '0' }).success, false);
      assert.equal(paginationQuerySchema.safeParse({ page: '-1' }).success, false);
      assert.equal(paginationQuerySchema.safeParse({ limit: '0' }).success, false);
      assert.equal(paginationQuerySchema.safeParse({ limit: '101' }).success, false);
      assert.equal(paginationQuerySchema.safeParse({ page: 'abc' }).success, false);
      assert.equal(paginationQuerySchema.safeParse({ limit: '1.5' }).success, false);
    });
  });

  describe('Image URL validation', () => {
    it('allows https in production and http/https in non-production', () => {
      assert.equal(isValidImageUrl('https://cdn.example.com/p1.png', true).valid, true);
      assert.equal(isValidImageUrl('http://localhost:4000/p1.png', false).valid, true);
      assert.equal(isValidImageUrl('http://cdn.example.com/p1.png', true).valid, false);
    });

    it('rejects dangerous protocols and oversized URLs', () => {
      assert.equal(isValidImageUrl('javascript:alert(1)', false).valid, false);
      assert.equal(isValidImageUrl('data:image/png;base64,AAAA', false).valid, false);
      assert.equal(isValidImageUrl('file:///etc/passwd', false).valid, false);
      assert.equal(
        isValidImageUrl(`https://cdn.example.com/${'a'.repeat(2040)}`, true).valid,
        false,
      );
    });
  });
});
