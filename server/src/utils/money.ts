import { z } from 'zod';

const MAX_MINOR_DIGITS = 18; // Fits comfortably within signed 64-bit PostgreSQL BIGINT

export function serializeMinorUnits(value: bigint): string {
  return value.toString(10);
}

export function serializeOptionalMinorUnits(value: bigint | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return value.toString(10);
}

/**
 * Parses an integer minor-unit monetary input (decimal string, safe integer, or bigint)
 * into a non-negative BigInt without IEEE-754 precision loss.
 */
export function parseMinorUnits(value: unknown): bigint | null {
  if (typeof value === 'bigint') {
    return value >= 0n ? value : null;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      return null;
    }
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed) || trimmed.length > MAX_MINOR_DIGITS) {
      return null;
    }
    const parsed = BigInt(trimmed);
    return parsed >= 0n ? parsed : null;
  }
  return null;
}

export const minorUnitsInputSchema = z.custom<bigint>(
  (val) => parseMinorUnits(val) !== null,
  {
    message:
      'Monetary minor units must be a non-negative integer string, safe integer, or bigint',
  },
).transform((val) => {
  const parsed = parseMinorUnits(val);
  if (parsed === null) {
    throw new Error('Invalid minor units');
  }
  return parsed;
});

/**
 * Calculates tax in minor units using approved BigInt half-up rounding:
 * taxMinor = (subtotalMinor * BigInt(taxRateBps) + 5000n) / 10000n
 */
export function calculateHalfUpTaxMinor(subtotalMinor: bigint, taxRateBps: number): bigint {
  if (subtotalMinor < 0n) {
    throw new RangeError('subtotalMinor must be non-negative');
  }
  if (!Number.isInteger(taxRateBps) || taxRateBps < 0 || taxRateBps > 10000) {
    throw new RangeError('taxRateBps must be an integer between 0 and 10000');
  }
  return (subtotalMinor * BigInt(taxRateBps) + 5000n) / 10000n;
}

/**
 * Recursively converts BigInt and Date values into JSON-safe primitives
 * for audit log snapshots and structured payloads.
 */
export function sanitizeJsonValue(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'bigint') {
    return value.toString(10);
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) {
        out[key] = sanitizeJsonValue(entry);
      }
    }
    return out;
  }
  return value;
}
