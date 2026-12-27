const DEFAULT_LOCALE = 'en-US';
const DEFAULT_FALLBACK = '—';
const MIN_EXPONENT = 0;
const MAX_EXPONENT = 4;
export const MAX_MINOR_DIGITS = 18;

export type MinorUnitInput = string | bigint | number;

export interface FormatMinorCurrencyOptions {
  locale?: string;
  fallback?: string;
}

/**
 * Parses an integer minor-unit monetary input (decimal string, safe integer, or bigint)
 * into a BigInt without IEEE-754 precision loss.
 */
export function parseMinorUnitsToBigInt(value: MinorUnitInput | null | undefined): bigint | null {
  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value === 'bigint') {
    return value;
  }

  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      return null;
    }
    return BigInt(value);
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      return null;
    }
    try {
      return BigInt(trimmed);
    } catch {
      return null;
    }
  }

  return null;
}

function isValidCurrencyExponent(exponent: number): boolean {
  return Number.isInteger(exponent) && exponent >= MIN_EXPONENT && exponent <= MAX_EXPONENT;
}

function normalizeCurrencyCode(currencyCode: string): string | null {
  const normalized = currencyCode.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(normalized) ? normalized : null;
}

function formatWithFallbackCurrency(
  isNegative: boolean,
  formattedWhole: string,
  fractionDigits: string,
  currencyLabel: string,
): string {
  const sign = isNegative ? '-' : '';
  const decimal = fractionDigits.length > 0 ? `.${fractionDigits}` : '';
  return currencyLabel.length > 0
    ? `${sign}${formattedWhole}${decimal} ${currencyLabel}`
    : `${sign}${formattedWhole}${decimal}`;
}

/**
 * Formats a minor-unit monetary value using BigInt arithmetic and Intl.NumberFormat
 * locale parts so large BIGINT amounts never lose precision via Number conversion.
 */
export function formatMinorCurrency(
  amountMinor: MinorUnitInput | null | undefined,
  currencyCode: string,
  currencyExponent: number,
  options: FormatMinorCurrencyOptions = {},
): string {
  const fallback = options.fallback ?? DEFAULT_FALLBACK;
  const parsed = parseMinorUnitsToBigInt(amountMinor);

  if (parsed === null || !isValidCurrencyExponent(currencyExponent)) {
    return fallback;
  }

  const locale = options.locale ?? DEFAULT_LOCALE;
  const isNegative = parsed < 0n;
  const absValue = isNegative ? -parsed : parsed;
  const divisor = 10n ** BigInt(currencyExponent);
  const wholePart = absValue / divisor;
  const remainderPart = absValue % divisor;
  const fractionDigits =
    currencyExponent > 0 ? remainderPart.toString(10).padStart(currencyExponent, '0') : '';

  let formattedWhole: string;
  try {
    formattedWhole = new Intl.NumberFormat(locale, { useGrouping: true }).format(wholePart);
  } catch {
    formattedWhole = wholePart.toString(10);
  }

  const normalizedCurrency = normalizeCurrencyCode(currencyCode);
  if (!normalizedCurrency) {
    return formatWithFallbackCurrency(
      isNegative,
      formattedWhole,
      fractionDigits,
      currencyCode.trim().toUpperCase(),
    );
  }

  try {
    const currencyFormatter = new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: normalizedCurrency,
      minimumFractionDigits: currencyExponent,
      maximumFractionDigits: currencyExponent,
    });

    const sampleValue = currencyExponent > 0 ? (isNegative ? -1.5 : 1.5) : isNegative ? -1 : 1;
    const templateParts = currencyFormatter.formatToParts(sampleValue);

    return templateParts
      .map((part) => {
        if (part.type === 'integer') {
          return formattedWhole;
        }
        if (part.type === 'fraction') {
          return fractionDigits;
        }
        if (part.type === 'group') {
          return '';
        }
        return part.value;
      })
      .join('');
  } catch {
    return formatWithFallbackCurrency(isNegative, formattedWhole, fractionDigits, normalizedCurrency);
  }
}

/**
 * Converts a non-negative major-unit decimal string (e.g. "19.99") into an exact
 * integer minor-unit decimal string (e.g. "1999") using string/BigInt arithmetic.
 * Rejects negative values, invalid syntax, excessive decimal places, and >18-digit totals.
 */
export function parseMajorToMinorUnits(
  rawInput: string,
  currencyExponent: number,
): string | null {
  if (!isValidCurrencyExponent(currencyExponent)) {
    return null;
  }

  const trimmed = rawInput.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return null;
  }

  const [wholePart, fractionPart = ''] = trimmed.split('.');
  if (fractionPart.length > currencyExponent) {
    return null;
  }

  const paddedFraction = fractionPart.padEnd(currencyExponent, '0');
  const combined = `${wholePart}${paddedFraction}`.replace(/^0+(?=\d)/, '');

  if (combined.length > MAX_MINOR_DIGITS) {
    return null;
  }

  return combined;
}

/**
 * Converts a non-negative minor-unit value into a major-unit string suitable for
 * pre-filling text inputs without floating-point conversion.
 */
export function formatMinorToMajorInput(
  amountMinor: MinorUnitInput | null | undefined,
  currencyExponent: number,
): string {
  const parsed = parseMinorUnitsToBigInt(amountMinor);
  if (parsed === null || parsed < 0n || !isValidCurrencyExponent(currencyExponent)) {
    return '';
  }

  if (currencyExponent === 0) {
    return parsed.toString(10);
  }

  const divisor = 10n ** BigInt(currencyExponent);
  const wholePart = parsed / divisor;
  const remainderPart = parsed % divisor;

  if (remainderPart === 0n) {
    return wholePart.toString(10);
  }

  const fractionDigits = remainderPart
    .toString(10)
    .padStart(currencyExponent, '0')
    .replace(/0+$/, '');

  return `${wholePart.toString(10)}.${fractionDigits}`;
}
