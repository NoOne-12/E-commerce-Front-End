import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { Prisma, type PrismaClient } from '@prisma/client';
import { resolveStoreCurrency } from '../src/services/publicCatalog.service.js';
import {
  listCategoriesQuerySchema,
  listProductsQuerySchema,
  normalizeSearchQuery,
  productIdentifierParamsSchema,
  selectPrimaryImage,
  toPublicProductVariantDto,
} from '../src/utils/publicCatalogValidation.js';

describe('Phase 4.3.2 Public Catalog Unit Tests', () => {
  it('normalizes search queries by trimming and collapsing whitespace', () => {
    assert.equal(normalizeSearchQuery('   cotton   shirt  '), 'cotton shirt');
    assert.equal(normalizeSearchQuery('\t\n  running\t\tshoes \n'), 'running shoes');
    assert.equal(normalizeSearchQuery('   '), '');
  });

  it('rejects unknown query parameters and invalid inputs strictly', () => {
    assert.equal(listCategoriesQuerySchema.safeParse({ view: 'tree' }).success, true);
    assert.equal(listCategoriesQuerySchema.safeParse({ view: 'flat' }).success, true);
    assert.equal(listCategoriesQuerySchema.safeParse({ view: 'invalid' }).success, false);
    assert.equal(listCategoriesQuerySchema.safeParse({ unknownParam: '1' }).success, false);

    assert.equal(listProductsQuerySchema.safeParse({ unknown: 'x' }).success, false);
    assert.equal(listProductsQuerySchema.safeParse({ featured: 'yes' }).success, false);
    assert.equal(listProductsQuerySchema.safeParse({ inStock: '1' }).success, false);
    assert.equal(listProductsQuerySchema.safeParse({ sort: 'random' }).success, false);
    assert.equal(listProductsQuerySchema.safeParse({ sort: 'featured' }).success, false);
    assert.equal(listProductsQuerySchema.safeParse({ sort: 'best_selling' }).success, true);
    assert.equal(
      listProductsQuerySchema.safeParse({ minPrice: '200', maxPrice: '100' }).success,
      false,
    );
    assert.equal(
      listProductsQuerySchema.safeParse({ category: 'INVALID SLUG!' }).success,
      false,
    );

    const parsed = listProductsQuerySchema.parse({
      q: '   leather   jacket  ',
      currency: 'usd',
      minPrice: '9007199254740995',
    });
    assert.equal(parsed.q, 'leather jacket');
    assert.equal(parsed.currency, 'USD');
    assert.equal(parsed.minPrice, 9007199254740995n);
  });

  it('validates product identifier as UUID or slug and rejects invalid identifiers', () => {
    assert.equal(productIdentifierParamsSchema.safeParse({ slugOrId: randomUUID() }).success, true);
    assert.equal(
      productIdentifierParamsSchema.safeParse({ slugOrId: 'classic-oxford-shirt' }).success,
      true,
    );
    assert.equal(
      productIdentifierParamsSchema.safeParse({ slugOrId: 'Invalid_Slug!' }).success,
      false,
    );
  });

  it('preserves BigInt amounts exceeding Number.MAX_SAFE_INTEGER and omits internal variant fields', () => {
    const hugeMinor = 9007199254740995n;
    const dto = toPublicProductVariantDto({
      id: randomUUID(),
      sku: 'SKU-HUGE-1',
      title: 'Luxury Edition',
      attributes: { edition: 'gold' },
      priceMinor: hugeMinor,
      compareAtPriceMinor: 9007199254740999n,
      currencyCode: 'USD',
      currencyExponent: 2,
      stockQuantity: 5,
      reservedQuantity: 4,
      isDefault: true,
    });

    assert.equal(dto.priceMinor, '9007199254740995');
    assert.equal(dto.compareAtPriceMinor, '9007199254740999');
    assert.equal(dto.inStock, true);
    assert.equal('stockQuantity' in dto, false);
    assert.equal('reservedQuantity' in dto, false);
    assert.equal('availableQuantity' in dto, false);
    assert.equal('isActive' in dto, false);

    const outOfStockDto = toPublicProductVariantDto({
      id: randomUUID(),
      sku: 'SKU-ZERO',
      title: 'Out of Stock',
      attributes: null,
      priceMinor: 1000n,
      compareAtPriceMinor: null,
      currencyCode: 'USD',
      currencyExponent: 2,
      stockQuantity: 3,
      reservedQuantity: 3,
      isDefault: false,
    });
    assert.equal(outOfStockDto.inStock, false);
  });

  it('selects primary image deterministically using isPrimary DESC, sortOrder ASC, id ASC (ignoring createdAt)', () => {
    assert.equal(selectPrimaryImage([]), null);

    // Equal sortOrder: smaller id wins even if createdAt would be later
    const idTieBreaker = selectPrimaryImage([
      {
        id: 'b0000000-0000-0000-0000-000000000002',
        variantId: null,
        url: 'https://example.com/b.jpg',
        altText: 'B',
        sortOrder: 0,
        isPrimary: false,
      },
      {
        id: 'a0000000-0000-0000-0000-000000000001',
        variantId: null,
        url: 'https://example.com/a.jpg',
        altText: 'A',
        sortOrder: 0,
        isPrimary: false,
      },
    ]);
    assert.equal(idTieBreaker?.url, 'https://example.com/a.jpg');

    const fallback = selectPrimaryImage([
      {
        id: 'a0000000-0000-0000-0000-000000000001',
        variantId: null,
        url: 'https://example.com/2.jpg',
        altText: 'Second',
        sortOrder: 1,
        isPrimary: false,
      },
      {
        id: 'b0000000-0000-0000-0000-000000000002',
        variantId: null,
        url: 'https://example.com/1.jpg',
        altText: 'First',
        sortOrder: 0,
        isPrimary: false,
      },
    ]);
    assert.equal(fallback?.url, 'https://example.com/1.jpg');

    const primary = selectPrimaryImage([
      {
        id: 'a0000000-0000-0000-0000-000000000001',
        variantId: null,
        url: 'https://example.com/1.jpg',
        altText: 'First',
        sortOrder: 0,
        isPrimary: false,
      },
      {
        id: 'c0000000-0000-0000-0000-000000000003',
        variantId: null,
        url: 'https://example.com/primary.jpg',
        altText: 'Primary',
        sortOrder: 5,
        isPrimary: true,
      },
    ]);
    assert.equal(primary?.url, 'https://example.com/primary.jpg');
  });

  it('resolves StoreConfig currency with USD/2 fallback when no default row exists', async () => {
    const emptyConfigDb = {
      storeConfig: {
        findUnique: async () => null,
      },
    } as unknown as PrismaClient;

    const fallback = await resolveStoreCurrency(emptyConfigDb);
    assert.deepEqual(fallback, { currencyCode: 'USD', currencyExponent: 2 });

    const customConfigDb = {
      storeConfig: {
        findUnique: async (args: { where: { id: string } }) => {
          assert.equal(args.where.id, 'default');
          return { defaultCurrencyCode: 'ETB', defaultCurrencyExponent: 2 };
        },
      },
    } as unknown as PrismaClient;

    const custom = await resolveStoreCurrency(customConfigDb);
    assert.deepEqual(custom, { currencyCode: 'ETB', currencyExponent: 2 });
  });

  it('propagates Prisma initialization errors so errorHandler maps them to 503', async () => {
    const brokenDb = {
      storeConfig: {
        findUnique: async () => {
          throw new Prisma.PrismaClientInitializationError('Connection refused', '6.4.1');
        },
      },
    } as unknown as PrismaClient;

    await assert.rejects(
      () => resolveStoreCurrency(brokenDb),
      (err: unknown) => err instanceof Prisma.PrismaClientInitializationError,
    );
  });
});
