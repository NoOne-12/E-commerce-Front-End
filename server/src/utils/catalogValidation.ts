import type {
  Category,
  Product,
  ProductImage,
  ProductVariant,
} from '@prisma/client';
import { z } from 'zod';
import { isProduction } from '../config/env.js';
import { serializeMinorUnits, serializeOptionalMinorUnits } from './money.js';

export const slugSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    'Slug must contain lowercase alphanumeric segments separated by single hyphens',
  );

export const currencyCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{3}$/, 'Currency code must be a 3-letter ISO 4217 code');

export const currencyExponentSchema = z.number().int().min(0).max(4);

const BLOCKED_IMAGE_PROTOCOLS = new Set(['javascript:', 'data:', 'file:', 'vbscript:']);

export function isValidImageUrl(
  rawUrl: string,
  prodMode = isProduction,
): { valid: boolean; reason?: string } {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) {
    return { valid: false, reason: 'Image URL must be between 1 and 2048 characters' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, reason: 'Image URL must be a valid absolute URL' };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (BLOCKED_IMAGE_PROTOCOLS.has(protocol)) {
    return { valid: false, reason: `Protocol ${protocol} is not permitted for image URLs` };
  }

  if (prodMode) {
    if (protocol !== 'https:') {
      return { valid: false, reason: 'Image URLs must use https: in production' };
    }
  } else if (protocol !== 'https:' && protocol !== 'http:') {
    return { valid: false, reason: 'Image URLs must use http: or https:' };
  }

  if (!parsed.hostname) {
    return { valid: false, reason: 'Image URL must include a valid hostname' };
  }

  return { valid: true };
}

export function createImageUrlSchema(prodMode = isProduction) {
  return z
    .string()
    .trim()
    .max(2048, 'Image URL must not exceed 2048 characters')
    .superRefine((val, ctx) => {
      const check = isValidImageUrl(val, prodMode);
      if (!check.valid) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: check.reason ?? 'Invalid image URL',
        });
      }
    });
}

export const imageUrlSchema = createImageUrlSchema();

export interface CategoryDto {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  parentId: string | null;
  sortOrder: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProductVariantDto {
  id: string;
  productId: string;
  sku: string;
  title: string;
  attributes: unknown;
  priceMinor: string;
  compareAtPriceMinor: string | null;
  currencyCode: string;
  currencyExponent: number;
  stockQuantity: number;
  reservedQuantity: number;
  availableQuantity: number;
  isDefault: boolean;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProductImageDto {
  id: string;
  productId: string;
  variantId: string | null;
  url: string;
  altText: string | null;
  sortOrder: number;
  isPrimary: boolean;
  createdAt: string;
}

export interface ProductDto {
  id: string;
  categoryId: string;
  name: string;
  slug: string;
  subtitle: string | null;
  description: string | null;
  brand: string | null;
  isActive: boolean;
  isFeatured: boolean;
  soldCount: number;
  basePriceMinor: string;
  compareAtPriceMinor: string | null;
  currencyCode: string;
  currencyExponent: number;
  createdAt: string;
  updatedAt: string;
  variants?: ProductVariantDto[];
  images?: ProductImageDto[];
}

export function toCategoryDto(category: Category): CategoryDto {
  return {
    id: category.id,
    name: category.name,
    slug: category.slug,
    description: category.description,
    parentId: category.parentId,
    sortOrder: category.sortOrder,
    isActive: category.isActive,
    createdAt: category.createdAt.toISOString(),
    updatedAt: category.updatedAt.toISOString(),
  };
}

export function toProductVariantDto(variant: ProductVariant): ProductVariantDto {
  return {
    id: variant.id,
    productId: variant.productId,
    sku: variant.sku,
    title: variant.title,
    attributes: variant.attributes,
    priceMinor: serializeMinorUnits(variant.priceMinor),
    compareAtPriceMinor: serializeOptionalMinorUnits(variant.compareAtPriceMinor),
    currencyCode: variant.currencyCode,
    currencyExponent: variant.currencyExponent,
    stockQuantity: variant.stockQuantity,
    reservedQuantity: variant.reservedQuantity,
    availableQuantity: Math.max(0, variant.stockQuantity - variant.reservedQuantity),
    isDefault: variant.isDefault,
    isActive: variant.isActive,
    createdAt: variant.createdAt.toISOString(),
    updatedAt: variant.updatedAt.toISOString(),
  };
}

export function toProductImageDto(image: ProductImage): ProductImageDto {
  return {
    id: image.id,
    productId: image.productId,
    variantId: image.variantId,
    url: image.url,
    altText: image.altText,
    sortOrder: image.sortOrder,
    isPrimary: image.isPrimary,
    createdAt: image.createdAt.toISOString(),
  };
}

export function toProductDto(
  product: Product & {
    variants?: ProductVariant[];
    images?: ProductImage[];
  },
): ProductDto {
  return {
    id: product.id,
    categoryId: product.categoryId,
    name: product.name,
    slug: product.slug,
    subtitle: product.subtitle,
    description: product.description,
    brand: product.brand,
    isActive: product.isActive,
    isFeatured: product.isFeatured,
    soldCount: product.soldCount,
    basePriceMinor: serializeMinorUnits(product.basePriceMinor),
    compareAtPriceMinor: serializeOptionalMinorUnits(product.compareAtPriceMinor),
    currencyCode: product.currencyCode,
    currencyExponent: product.currencyExponent,
    createdAt: product.createdAt.toISOString(),
    updatedAt: product.updatedAt.toISOString(),
    ...(product.variants ? { variants: product.variants.map(toProductVariantDto) } : {}),
    ...(product.images ? { images: product.images.map(toProductImageDto) } : {}),
  };
}
