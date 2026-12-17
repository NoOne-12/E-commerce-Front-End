import 'dotenv/config';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { Prisma, PrismaClient } from '@prisma/client';
import { createApp } from '../src/app.js';

const PSQL_EXE = 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const TEST_DB = 'ecommerce_catalog_432_http_test';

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

const FORBIDDEN_PUBLIC_KEYS = new Set([
  'stockQuantity',
  'reservedQuantity',
  'availableQuantity',
  'soldCount',
  'isActive',
  'auditLogs',
  'inventoryMovements',
]);

function assertNoForbiddenKeys(value: unknown, path = 'root'): void {
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertNoForbiddenKeys(item, `${path}[${idx}]`));
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      assert.equal(
        FORBIDDEN_PUBLIC_KEYS.has(key),
        false,
        `Forbidden internal field "${key}" exposed at ${path}.${key}`,
      );
      assertNoForbiddenKeys(entry, `${path}.${key}`);
    }
  }
}

describe('Phase 4.3.2 Public Catalog HTTP Integration (Disposable PostgreSQL)', () => {
  let db: PrismaClient;
  let baseUrl = '';
  let closeServer: () => Promise<void>;

  // Seeded fixture IDs
  let catElectronicsId = '';
  let catPhonesId = '';
  let catEmptyId = '';
  let catArchivedParentId = '';
  let catActiveUnderArchivedId = '';
  let catArchivedLeafId = '';

  let prodPhoneId = '';
  let prodLaptopId = '';
  let prodNoVariantsId = '';
  let prodOutOfStockId = '';
  let prodArchivedCatId = '';
  let prodHiddenParentCatId = '';
  let prodInactiveId = '';
  let prodHugePriceId = '';
  let prodEurId = '';
  let prodUsdExp3Id = '';

  let variantPhoneDefaultId = '';
  let variantPhoneInactiveId = '';
  let variantLaptopFirstCreatedId = '';

  before(async () => {
    runPsql('postgres', `DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE);`);
    runPsql('postgres', `CREATE DATABASE "${TEST_DB}";`);

    execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: testDbUrl.toString() },
      shell: true,
      stdio: 'pipe',
    });

    db = new PrismaClient({ datasources: { db: { url: testDbUrl.toString() } } });
    await db.$connect();

    // Categories
    const electronics = await db.category.create({
      data: {
        name: 'Electronics',
        slug: 'electronics',
        description: 'All electronics',
        sortOrder: 1,
        isActive: true,
      },
    });
    catElectronicsId = electronics.id;

    const phones = await db.category.create({
      data: {
        name: 'Phones',
        slug: 'phones',
        description: 'Smartphones and accessories',
        parentId: electronics.id,
        sortOrder: 1,
        isActive: true,
      },
    });
    catPhonesId = phones.id;

    const emptyCat = await db.category.create({
      data: {
        name: 'Empty Category',
        slug: 'empty-category',
        sortOrder: 2,
        isActive: true,
      },
    });
    catEmptyId = emptyCat.id;

    const archivedParent = await db.category.create({
      data: {
        name: 'Archived Parent',
        slug: 'archived-parent',
        sortOrder: 3,
        isActive: false,
      },
    });
    catArchivedParentId = archivedParent.id;

    const activeUnderArchived = await db.category.create({
      data: {
        name: 'Active Under Archived',
        slug: 'active-under-archived',
        parentId: archivedParent.id,
        sortOrder: 1,
        isActive: true,
      },
    });
    catActiveUnderArchivedId = activeUnderArchived.id;

    const archivedLeaf = await db.category.create({
      data: {
        name: 'Archived Leaf',
        slug: 'archived-leaf',
        parentId: electronics.id,
        sortOrder: 9,
        isActive: false,
      },
    });
    catArchivedLeafId = archivedLeaf.id;

    // Products
    const prodPhone = await db.product.create({
      data: {
        categoryId: phones.id,
        name: 'Nova Phone X',
        slug: 'nova-phone-x',
        subtitle: 'Flagship 5G Handset',
        description: 'Sleek titanium frame with 100% recycled aluminum',
        brand: 'NovaTech',
        isActive: true,
        isFeatured: true,
        soldCount: 42,
        basePriceMinor: 79900n,
        compareAtPriceMinor: 89900n,
        currencyCode: 'USD',
        currencyExponent: 2,
        createdAt: new Date('2026-01-05T00:00:00.000Z'),
      },
    });
    prodPhoneId = prodPhone.id;

    const vPhoneInactive = await db.productVariant.create({
      data: {
        productId: prodPhone.id,
        sku: 'NOVA-X-INACTIVE',
        title: 'Discontinued Red',
        priceMinor: 79900n,
        currencyCode: 'USD',
        currencyExponent: 2,
        stockQuantity: 10,
        reservedQuantity: 0,
        isDefault: false,
        isActive: false,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    });
    variantPhoneInactiveId = vPhoneInactive.id;

    const vPhoneSecondary = await db.productVariant.create({
      data: {
        productId: prodPhone.id,
        sku: 'NOVA-X-256',
        title: '256GB Black',
        priceMinor: 89900n,
        currencyCode: 'USD',
        currencyExponent: 2,
        stockQuantity: 0,
        reservedQuantity: 0,
        isDefault: false,
        isActive: true,
        createdAt: new Date('2026-01-02T00:00:00.000Z'),
      },
    });

    const vPhoneDefault = await db.productVariant.create({
      data: {
        productId: prodPhone.id,
        sku: 'NOVA-X-128',
        title: '128GB Silver',
        priceMinor: 79900n,
        currencyCode: 'USD',
        currencyExponent: 2,
        stockQuantity: 5,
        reservedQuantity: 4, // available = 1 -> inStock = true
        isDefault: true,
        isActive: true,
        createdAt: new Date('2026-01-03T00:00:00.000Z'),
      },
    });
    variantPhoneDefaultId = vPhoneDefault.id;

    // Images on prodPhone: primary is linked to INACTIVE variant -> must be excluded!
    await db.productImage.create({
      data: {
        productId: prodPhone.id,
        variantId: variantPhoneInactiveId,
        url: 'https://cdn.example.com/phone-inactive-primary.jpg',
        altText: 'Inactive variant primary',
        sortOrder: 0,
        isPrimary: true,
      },
    });
    await db.productImage.create({
      data: {
        productId: prodPhone.id,
        variantId: null,
        url: 'https://cdn.example.com/phone-product-fallback.jpg',
        altText: 'Product fallback',
        sortOrder: 2,
        isPrimary: false,
      },
    });
    await db.productImage.create({
      data: {
        productId: prodPhone.id,
        variantId: vPhoneSecondary.id,
        url: 'https://cdn.example.com/phone-active-variant.jpg',
        altText: 'Active variant image',
        sortOrder: 1,
        isPrimary: false,
      },
    });

    // Laptop in parent category (Electronics) - missing default variant (test deterministic fallback)
    const prodLaptop = await db.product.create({
      data: {
        categoryId: electronics.id,
        name: 'AeroBook Pro',
        slug: 'aerobook-pro',
        subtitle: 'Ultralight Workstation',
        description: 'M-series chip with matte display',
        brand: 'AeroCorp',
        isActive: true,
        isFeatured: false,
        soldCount: 15,
        basePriceMinor: 149900n,
        currencyCode: 'USD',
        currencyExponent: 2,
        createdAt: new Date('2026-01-06T00:00:00.000Z'),
      },
    });
    prodLaptopId = prodLaptop.id;

    // Images on prodLaptop: two non-primary eligible images with equal sortOrder=0
    // Older image has larger UUID, newer image has smaller UUID -> id ASC must win over createdAt ASC
    await db.productImage.create({
      data: {
        id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        productId: prodLaptop.id,
        variantId: null,
        url: 'https://cdn.example.com/laptop-older-larger-id.jpg',
        sortOrder: 0,
        isPrimary: false,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    });
    await db.productImage.create({
      data: {
        id: '00000000-0000-4000-8000-000000000001',
        productId: prodLaptop.id,
        variantId: null,
        url: 'https://cdn.example.com/laptop-newer-smaller-id.jpg',
        sortOrder: 0,
        isPrimary: false,
        createdAt: new Date('2026-01-05T00:00:00.000Z'),
      },
    });

    const vLaptop1 = await db.productVariant.create({
      data: {
        productId: prodLaptop.id,
        sku: 'AERO-16',
        title: '16GB RAM',
        priceMinor: 149900n,
        currencyCode: 'USD',
        currencyExponent: 2,
        stockQuantity: 3,
        reservedQuantity: 0,
        isDefault: false,
        isActive: true,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    });
    variantLaptopFirstCreatedId = vLaptop1.id;

    await db.productVariant.create({
      data: {
        productId: prodLaptop.id,
        sku: 'AERO-32',
        title: '32GB RAM',
        priceMinor: 179900n,
        currencyCode: 'USD',
        currencyExponent: 2,
        stockQuantity: 2,
        reservedQuantity: 0,
        isDefault: false,
        isActive: true,
        createdAt: new Date('2026-01-02T00:00:00.000Z'),
      },
    });

    // Product with NO active variants
    const prodNoVariants = await db.product.create({
      data: {
        categoryId: electronics.id,
        name: 'Cable Adapter',
        slug: 'cable-adapter',
        subtitle: 'USB-C to HDMI',
        description: 'Compact travel adapter',
        brand: 'AeroCorp',
        isActive: true,
        isFeatured: false,
        basePriceMinor: 1900n,
        currencyCode: 'USD',
        currencyExponent: 2,
        createdAt: new Date('2026-01-02T00:00:00.000Z'),
      },
    });
    prodNoVariantsId = prodNoVariants.id;

    // Product with uninitialized/fully-reserved inventory (out of stock)
    const prodOutOfStock = await db.product.create({
      data: {
        categoryId: phones.id,
        name: 'Budget Phone Z',
        slug: 'budget-phone-z',
        subtitle: 'Entry smartphone',
        description: 'Affordable everyday phone',
        brand: 'NovaTech',
        isActive: true,
        isFeatured: false,
        basePriceMinor: 19900n,
        currencyCode: 'USD',
        currencyExponent: 2,
        createdAt: new Date('2026-01-03T00:00:00.000Z'),
      },
    });
    prodOutOfStockId = prodOutOfStock.id;
    await db.productVariant.create({
      data: {
        productId: prodOutOfStock.id,
        sku: 'BUDGET-Z-1',
        title: 'Standard',
        priceMinor: 19900n,
        currencyCode: 'USD',
        currencyExponent: 2,
        stockQuantity: 0, // uninitialized
        reservedQuantity: 0,
        isDefault: true,
        isActive: true,
      },
    });

    // Product with BigInt > Number.MAX_SAFE_INTEGER
    const prodHuge = await db.product.create({
      data: {
        categoryId: electronics.id,
        name: 'Diamond Collector Edition',
        slug: 'diamond-collector-edition',
        subtitle: 'Ultra Luxury',
        description: 'Custom jewel-encrusted device',
        brand: 'Luxe',
        isActive: true,
        isFeatured: true,
        basePriceMinor: 9007199254740995n,
        compareAtPriceMinor: 9007199254740999n,
        currencyCode: 'USD',
        currencyExponent: 2,
        createdAt: new Date('2026-01-07T00:00:00.000Z'),
      },
    });
    prodHugePriceId = prodHuge.id;
    await db.productVariant.create({
      data: {
        productId: prodHuge.id,
        sku: 'DIAMOND-1',
        title: '1/1',
        priceMinor: 9007199254740995n,
        currencyCode: 'USD',
        currencyExponent: 2,
        stockQuantity: 1,
        reservedQuantity: 0,
        isDefault: true,
        isActive: true,
      },
    });

    // Mismatched currency & mismatched exponent products
    const prodEur = await db.product.create({
      data: {
        categoryId: electronics.id,
        name: 'Euro Gadget',
        slug: 'euro-gadget',
        brand: 'EuroBrand',
        isActive: true,
        basePriceMinor: 500n,
        currencyCode: 'EUR',
        currencyExponent: 2,
        createdAt: new Date('2026-01-04T00:00:00.000Z'),
      },
    });
    prodEurId = prodEur.id;

    const prodUsdExp3 = await db.product.create({
      data: {
        categoryId: electronics.id,
        name: 'Exponent3 Gadget',
        slug: 'exponent3-gadget',
        brand: 'ExpBrand',
        isActive: true,
        basePriceMinor: 5000n,
        currencyCode: 'USD',
        currencyExponent: 3,
        createdAt: new Date('2026-01-04T12:00:00.000Z'),
      },
    });
    prodUsdExp3Id = prodUsdExp3.id;

    // Hidden products: inactive product, product under archived leaf, product under active cat with archived parent
    const prodInactive = await db.product.create({
      data: {
        categoryId: electronics.id,
        name: 'Hidden Inactive Product',
        slug: 'hidden-inactive-product',
        isActive: false,
        basePriceMinor: 1000n,
      },
    });
    prodInactiveId = prodInactive.id;

    const prodArchivedCat = await db.product.create({
      data: {
        categoryId: archivedLeaf.id,
        name: 'Product In Archived Leaf',
        slug: 'product-in-archived-leaf',
        isActive: true,
        basePriceMinor: 1000n,
      },
    });
    prodArchivedCatId = prodArchivedCat.id;

    const prodHiddenParentCat = await db.product.create({
      data: {
        categoryId: activeUnderArchived.id,
        name: 'Product Under Archived Parent',
        slug: 'product-under-archived-parent',
        isActive: true,
        basePriceMinor: 1000n,
      },
    });
    prodHiddenParentCatId = prodHiddenParentCat.id;

    const app = createApp({
      db,
      corsOrigins: ['http://localhost:5173'],
      enableRequestLogging: false,
      publicCatalogRateLimits: { windowMs: 60_000, max: 500 },
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    closeServer = () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
  });

  after(async () => {
    await closeServer();
    await db.$disconnect();
    runPsql('postgres', `DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE);`);
  });

  it('lists active categories in tree and flat views, hiding archived parents and descendants, with direct-only counts', async () => {
    const treeRes = await fetch(`${baseUrl}/api/v1/categories?view=tree`);
    assert.equal(treeRes.status, 200);
    const treeBody = (await treeRes.json()) as {
      success: boolean;
      data: Array<{
        id: string;
        slug: string;
        productCount: number;
        children: Array<{ id: string; slug: string; productCount: number }>;
      }>;
      meta: { view: string };
    };
    assert.equal(treeBody.success, true);
    assert.equal(treeBody.meta.view, 'tree');
    assertNoForbiddenKeys(treeBody);

    const rootSlugs = treeBody.data.map((c) => c.slug);
    assert.deepEqual(rootSlugs, ['electronics', 'empty-category']);
    assert.equal(rootSlugs.includes('archived-parent'), false);

    const electronicsNode = treeBody.data.find((c) => c.id === catElectronicsId)!;
    // Electronics has 5 active direct products (laptop, cable-adapter, diamond, euro, exp3), NOT phones' 2 products
    assert.equal(electronicsNode.productCount, 5);
    assert.deepEqual(
      electronicsNode.children.map((c) => c.slug),
      ['phones'],
    );
    assert.equal(electronicsNode.children[0].productCount, 2);

    const emptyNode = treeBody.data.find((c) => c.id === catEmptyId)!;
    assert.equal(emptyNode.productCount, 0);
    assert.deepEqual(emptyNode.children, []);

    const flatRes = await fetch(`${baseUrl}/api/v1/categories?view=flat`);
    assert.equal(flatRes.status, 200);
    const flatBody = (await flatRes.json()) as {
      success: boolean;
      data: Array<{ id: string; slug: string }>;
      meta: { view: string };
    };
    assert.equal(flatBody.meta.view, 'flat');
    const flatIds = flatBody.data.map((c) => c.id);
    assert.equal(flatIds.includes(catElectronicsId), true);
    assert.equal(flatIds.includes(catPhonesId), true);
    assert.equal(flatIds.includes(catEmptyId), true);
    assert.equal(flatIds.includes(catArchivedParentId), false);
    assert.equal(flatIds.includes(catActiveUnderArchivedId), false);
    assert.equal(flatIds.includes(catArchivedLeafId), false);
  });

  it('returns category detail with breadcrumbs and active children, and 404 for missing/archived/ancestor-hidden categories', async () => {
    const detailRes = await fetch(`${baseUrl}/api/v1/categories/phones`);
    assert.equal(detailRes.status, 200);
    const detailBody = (await detailRes.json()) as {
      data: {
        id: string;
        slug: string;
        productCount: number;
        breadcrumbs: Array<{ id: string; name: string; slug: string }>;
        children: unknown[];
      };
    };
    assertNoForbiddenKeys(detailBody);
    assert.equal(detailBody.data.id, catPhonesId);
    assert.equal(detailBody.data.productCount, 2);
    assert.deepEqual(
      detailBody.data.breadcrumbs.map((b) => b.slug),
      ['electronics', 'phones'],
    );

    const parentDetailRes = await fetch(`${baseUrl}/api/v1/categories/electronics`);
    assert.equal(parentDetailRes.status, 200);
    const parentDetail = (await parentDetailRes.json()) as {
      data: { children: Array<{ slug: string }> };
    };
    assert.deepEqual(
      parentDetail.data.children.map((c) => c.slug),
      ['phones'],
    );

    for (const hiddenSlug of ['non-existent-cat', 'archived-parent', 'active-under-archived', 'archived-leaf']) {
      const res = await fetch(`${baseUrl}/api/v1/categories/${hiddenSlug}`);
      assert.equal(res.status, 404, `Expected 404 for ${hiddenSlug}`);
    }
  });

  it('searches across name, subtitle, brand, and description with whitespace normalization and SQL injection resistance', async () => {
    // Name
    const rName = await fetch(`${baseUrl}/api/v1/products?q=AeroBook`);
    assert.equal(rName.status, 200);
    assert.deepEqual(((await rName.json()) as { data: Array<{ id: string }> }).data.map((p) => p.id), [prodLaptopId]);

    // Subtitle (with extra whitespace)
    const rSub = await fetch(`${baseUrl}/api/v1/products?q=${encodeURIComponent('  Ultralight   Workstation  ')}`);
    assert.equal(rSub.status, 200);
    assert.deepEqual(((await rSub.json()) as { data: Array<{ id: string }> }).data.map((p) => p.id), [prodLaptopId]);

    // Brand
    const rBrand = await fetch(`${baseUrl}/api/v1/products?q=luxe`);
    assert.equal(rBrand.status, 200);
    assert.deepEqual(((await rBrand.json()) as { data: Array<{ id: string }> }).data.map((p) => p.id), [prodHugePriceId]);

    // Description with literal '%'
    const rDesc = await fetch(`${baseUrl}/api/v1/products?q=${encodeURIComponent('100% recycled')}`);
    assert.equal(rDesc.status, 200);
    assert.deepEqual(((await rDesc.json()) as { data: Array<{ id: string }> }).data.map((p) => p.id), [prodPhoneId]);

    // SQL injection attempt
    const rSqli = await fetch(`${baseUrl}/api/v1/products?q=${encodeURIComponent("'; DROP TABLE products; --")}`);
    assert.equal(rSqli.status, 200);
    assert.deepEqual(((await rSqli.json()) as { data: unknown[] }).data, []);
  });

  it('filters by category (UUID and slug) with and without subcategories, brand, featured, and inStock', async () => {
    // Slug with includeSubcategories=true (default)
    const withSub = await fetch(`${baseUrl}/api/v1/products?category=electronics&includeSubcategories=true`);
    assert.equal(withSub.status, 200);
    const withSubIds = ((await withSub.json()) as { data: Array<{ id: string }> }).data.map((p) => p.id);
    assert.equal(withSubIds.includes(prodPhoneId), true);
    assert.equal(withSubIds.includes(prodLaptopId), true);
    assert.equal(withSubIds.includes(prodArchivedCatId), false);

    // UUID with includeSubcategories=false
    const withoutSub = await fetch(
      `${baseUrl}/api/v1/products?category=${catElectronicsId}&includeSubcategories=false`,
    );
    assert.equal(withoutSub.status, 200);
    const withoutSubIds = ((await withoutSub.json()) as { data: Array<{ id: string }> }).data.map((p) => p.id);
    assert.equal(withoutSubIds.includes(prodPhoneId), false);
    assert.equal(withoutSubIds.includes(prodLaptopId), true);

    // Archived category filter returns empty
    const archivedFilter = await fetch(`${baseUrl}/api/v1/products?category=active-under-archived`);
    assert.equal(archivedFilter.status, 200);
    assert.deepEqual(((await archivedFilter.json()) as { data: unknown[] }).data, []);

    // Brand + featured + inStock
    const combo = await fetch(
      `${baseUrl}/api/v1/products?brand=novatech&featured=true&inStock=true`,
    );
    assert.equal(combo.status, 200);
    assert.deepEqual(
      ((await combo.json()) as { data: Array<{ id: string }> }).data.map((p) => p.id),
      [prodPhoneId],
    );

    // inStock=false includes uninitialized inventory & no-active-variant products
    const outOfStock = await fetch(`${baseUrl}/api/v1/products?inStock=false`);
    assert.equal(outOfStock.status, 200);
    const outIds = ((await outOfStock.json()) as { data: Array<{ id: string }> }).data.map((p) => p.id);
    assert.equal(outIds.includes(prodNoVariantsId), true);
    assert.equal(outIds.includes(prodOutOfStockId), true);
    assert.equal(outIds.includes(prodPhoneId), false);
  });

  it('enforces currency safety, StoreConfig default currency, BigInt > MAX_SAFE_INTEGER, and price sorting restrictions', async () => {
    // Reject unsupported currency
    const badCurrency = await fetch(`${baseUrl}/api/v1/products?currency=EUR`);
    assert.equal(badCurrency.status, 400);
    assert.equal(((await badCurrency.json()) as { code: string }).code, 'UNSUPPORTED_CURRENCY');

    // Price sorting WITHOUT explicit price bounds must still exclude EUR and USD(exp=3)
    const priceAsc = await fetch(`${baseUrl}/api/v1/products?sort=price_asc&limit=50`);
    assert.equal(priceAsc.status, 200);
    const ascData = ((await priceAsc.json()) as { data: Array<{ id: string; basePriceMinor: string }> }).data;
    const ascIds = ascData.map((p) => p.id);
    assert.equal(ascIds.includes(prodEurId), false);
    assert.equal(ascIds.includes(prodUsdExp3Id), false);
    assert.equal(ascIds.includes(prodHugePriceId), true);

    const hugeItem = ascData.find((p) => p.id === prodHugePriceId)!;
    assert.equal(hugeItem.basePriceMinor, '9007199254740995');

    // BigInt minPrice filtering > Number.MAX_SAFE_INTEGER
    const hugeFilter = await fetch(`${baseUrl}/api/v1/products?minPrice=9007199254740995`);
    assert.equal(hugeFilter.status, 200);
    assert.deepEqual(
      ((await hugeFilter.json()) as { data: Array<{ id: string }> }).data.map((p) => p.id),
      [prodHugePriceId],
    );
  });

  it('resolves product detail by UUID first then slug, enforces image eligibility & variant rules, and hides archived products', async () => {
    // UUID lookup
    const byUuid = await fetch(`${baseUrl}/api/v1/products/${prodPhoneId}`);
    assert.equal(byUuid.status, 200);
    const uuidBody = (await byUuid.json()) as {
      data: {
        id: string;
        slug: string;
        inStock: boolean;
        defaultVariantId: string | null;
        primaryImage: { url: string } | null;
        variants: Array<{ id: string; inStock: boolean }>;
        images: Array<{ url: string }>;
        createdAt: string;
        updatedAt: string;
      };
    };
    assertNoForbiddenKeys(uuidBody);
    assert.equal(uuidBody.data.id, prodPhoneId);
    assert.equal(uuidBody.data.inStock, true);
    assert.equal(uuidBody.data.defaultVariantId, variantPhoneDefaultId);

    const dbPhone = await db.product.findUniqueOrThrow({ where: { id: prodPhoneId } });
    assert.equal(uuidBody.data.createdAt, dbPhone.createdAt.toISOString());
    assert.equal(uuidBody.data.updatedAt, dbPhone.updatedAt.toISOString());
    assert.equal(Number.isNaN(Date.parse(uuidBody.data.createdAt)), false);
    assert.equal(Number.isNaN(Date.parse(uuidBody.data.updatedAt)), false);
    assert.equal(uuidBody.data.variants.length, 2); // excludes inactive variant
    assert.equal(
      uuidBody.data.variants.some((v) => v.id === variantPhoneInactiveId),
      false,
    );
    // Primary image must exclude the inactive variant's image even though it had isPrimary=true
    assert.equal(uuidBody.data.primaryImage?.url, 'https://cdn.example.com/phone-active-variant.jpg');
    assert.equal(uuidBody.data.images.length, 2);

    // Consistency between listing and detail primaryImage, and listing omits detail timestamps
    const listRes = await fetch(`${baseUrl}/api/v1/products?q=Nova%20Phone%20X`);
    const listBody = (await listRes.json()) as {
      data: Array<Record<string, unknown> & { primaryImage: { url: string } | null; defaultVariantId: string | null }>;
    };
    assert.equal(listBody.data[0].primaryImage?.url, uuidBody.data.primaryImage?.url);
    assert.equal(listBody.data[0].defaultVariantId, uuidBody.data.defaultVariantId);
    assert.equal('createdAt' in listBody.data[0], false);
    assert.equal('updatedAt' in listBody.data[0], false);

    // Slug lookup with missing default variant -> earliest createdAt active variant
    // Also verifies primaryImage fallback uses id ASC (not createdAt ASC) on equal sortOrder
    const bySlug = await fetch(`${baseUrl}/api/v1/products/aerobook-pro`);
    assert.equal(bySlug.status, 200);
    const slugBody = (await bySlug.json()) as {
      data: {
        defaultVariantId: string | null;
        primaryImage: { id: string; url: string } | null;
        variants: Array<{ id: string }>;
      };
    };
    assert.equal(slugBody.data.defaultVariantId, variantLaptopFirstCreatedId);
    assert.equal(slugBody.data.primaryImage?.id, '00000000-0000-4000-8000-000000000001');
    assert.equal(slugBody.data.primaryImage?.url, 'https://cdn.example.com/laptop-newer-smaller-id.jpg');

    const laptopListRes = await fetch(`${baseUrl}/api/v1/products?q=AeroBook%20Pro`);
    const laptopListBody = (await laptopListRes.json()) as {
      data: Array<{ primaryImage: { id: string; url: string } | null }>;
    };
    assert.equal(laptopListBody.data[0].primaryImage?.id, slugBody.data.primaryImage?.id);

    // Product with no active variants
    const noVarRes = await fetch(`${baseUrl}/api/v1/products/cable-adapter`);
    assert.equal(noVarRes.status, 200);
    const noVarBody = (await noVarRes.json()) as {
      data: { defaultVariantId: string | null; inStock: boolean; variants: unknown[] };
    };
    assert.equal(noVarBody.data.defaultVariantId, null);
    assert.equal(noVarBody.data.inStock, false);
    assert.deepEqual(noVarBody.data.variants, []);

    // Hidden products return 404
    for (const hiddenId of [prodInactiveId, prodArchivedCatId, prodHiddenParentCatId, randomUUID()]) {
      const res = await fetch(`${baseUrl}/api/v1/products/${hiddenId}`);
      assert.equal(res.status, 404, `Expected 404 for ${hiddenId}`);
    }
  });

  it('rejects invalid identifiers and unknown query parameters with 400 VALIDATION_ERROR', async () => {
    const badQuery = await fetch(`${baseUrl}/api/v1/products?unknown=1`);
    assert.equal(badQuery.status, 400);
    assert.equal(((await badQuery.json()) as { code: string }).code, 'VALIDATION_ERROR');

    const badCatQuery = await fetch(`${baseUrl}/api/v1/categories?extra=true`);
    assert.equal(badCatQuery.status, 400);

    const badId = await fetch(`${baseUrl}/api/v1/products/INVALID_ID!`);
    assert.equal(badId.status, 400);

    const badSlug = await fetch(`${baseUrl}/api/v1/categories/INVALID_SLUG!`);
    assert.equal(badSlug.status, 400);
  });

  it('supports sort=best_selling ordered by soldCount DESC, id ASC and rejects sort=featured', async () => {
    const rejected = await fetch(`${baseUrl}/api/v1/products?sort=featured`);
    assert.equal(rejected.status, 400);
    assert.equal(((await rejected.json()) as { code: string }).code, 'VALIDATION_ERROR');

    const res = await fetch(`${baseUrl}/api/v1/products?sort=best_selling&limit=20`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data: Array<{ id: string }> };
    assertNoForbiddenKeys(body);

    const ids = body.data.map((p) => p.id);
    // prodPhone (soldCount=42) first, prodLaptop (soldCount=15) second
    assert.equal(ids[0], prodPhoneId);
    assert.equal(ids[1], prodLaptopId);

    // Remaining 5 active products all have soldCount=0 -> must be ordered by id ASC
    const zeroSoldIds = ids.slice(2);
    const expectedZeroSoldIds = [
      prodNoVariantsId,
      prodOutOfStockId,
      prodHugePriceId,
      prodEurId,
      prodUsdExp3Id,
    ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    assert.deepEqual(zeroSoldIds, expectedZeroSoldIds);
  });

  it('paginates deterministically across pages', async () => {
    const page1 = await fetch(`${baseUrl}/api/v1/products?sort=name_asc&page=1&limit=3`);
    const page2 = await fetch(`${baseUrl}/api/v1/products?sort=name_asc&page=2&limit=3`);
    assert.equal(page1.status, 200);
    assert.equal(page2.status, 200);

    const b1 = (await page1.json()) as {
      data: Array<{ id: string }>;
      meta: { page: number; limit: number; total: number; totalPages: number };
    };
    const b2 = (await page2.json()) as {
      data: Array<{ id: string }>;
      meta: { page: number; limit: number; total: number; totalPages: number };
    };

    assert.equal(b1.data.length, 3);
    assert.equal(b1.meta.total, 7);
    assert.equal(b1.meta.totalPages, 3);
    const overlap = b1.data.filter((p) => b2.data.some((p2) => p2.id === p.id));
    assert.equal(overlap.length, 0);
  });

  it('returns 503 DATABASE_UNAVAILABLE on database outage and 429 RATE_LIMITED when rate limit exceeded', async () => {
    const failingDb = {
      storeConfig: {
        findUnique: async () => {
          throw new Prisma.PrismaClientInitializationError('DB down', '6.4.1');
        },
      },
      $queryRaw: async () => {
        throw new Prisma.PrismaClientInitializationError('DB down', '6.4.1');
      },
    } as unknown as PrismaClient;

    const outageApp = createApp({
      db: failingDb,
      corsOrigins: ['http://localhost:5173'],
      enableRequestLogging: false,
      publicCatalogRateLimits: { windowMs: 60_000, max: 2 },
    });
    const outageServer = await new Promise<ReturnType<typeof outageApp.listen>>((resolve) => {
      const s = outageApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const outageAddr = outageServer.address() as AddressInfo;
    const outageUrl = `http://127.0.0.1:${outageAddr.port}`;

    try {
      const res1 = await fetch(`${outageUrl}/api/v1/products`);
      assert.equal(res1.status, 503);
      assert.equal(((await res1.json()) as { code: string }).code, 'DATABASE_UNAVAILABLE');

      const res2 = await fetch(`${outageUrl}/api/v1/categories`);
      assert.equal(res2.status, 503);

      const res3 = await fetch(`${outageUrl}/api/v1/categories`);
      assert.equal(res3.status, 429);
      assert.equal(((await res3.json()) as { code: string }).code, 'RATE_LIMITED');
    } finally {
      await new Promise<void>((resolve, reject) => {
        outageServer.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});
