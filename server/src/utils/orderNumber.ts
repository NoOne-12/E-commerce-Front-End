import { randomBytes } from 'node:crypto';

export const ORDER_NUMBER_PREFIX = 'ORD';
export const ORDER_NUMBER_SUFFIX_LENGTH = 10;

/**
 * Unambiguous 32-character uppercase Crockford-style alphabet (omits I, L, O, U).
 * Power-of-two length (32) allows bitmasking (`byte & 0x1f`) with zero modulo bias.
 */
export const ORDER_NUMBER_SUFFIX_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export const ORDER_NUMBER_REGEX = /^ORD-\d{8}-[0-9A-HJKMNP-TV-Z]{10}$/;

/**
 * Generates a collision-resistant, human-readable order number:
 * `ORD-YYYYMMDD-<10-character CSPRNG uppercase suffix>` (50 bits of daily entropy).
 * Never relies on timestamps alone; each transaction attempt must call this freshly.
 */
export function generateOrderNumber(now: Date = new Date()): string {
  const year = String(now.getUTCFullYear()).padStart(4, '0');
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const day = String(now.getUTCDate()).padStart(2, '0');

  const bytes = randomBytes(ORDER_NUMBER_SUFFIX_LENGTH);
  let suffix = '';
  for (let i = 0; i < ORDER_NUMBER_SUFFIX_LENGTH; i++) {
    suffix += ORDER_NUMBER_SUFFIX_ALPHABET[bytes[i] & 0x1f];
  }

  return `${ORDER_NUMBER_PREFIX}-${year}${month}${day}-${suffix}`;
}
