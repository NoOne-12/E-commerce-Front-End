import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { hashPassword } from '../src/utils/crypto.js';

const seedEnvSchema = z.object({
  SEED_ADMIN_EMAIL: z
    .string({ required_error: 'SEED_ADMIN_EMAIL is required' })
    .trim()
    .email('SEED_ADMIN_EMAIL must be a valid email'),
  SEED_ADMIN_PASSWORD: z
    .string({ required_error: 'SEED_ADMIN_PASSWORD is required' })
    .min(12, 'SEED_ADMIN_PASSWORD must be at least 12 characters'),
  SEED_ADMIN_NAME: z.string().trim().min(1).max(120).default('Development Admin'),
});

const SAMPLE_CATEGORIES = [
  {
    name: 'Audio',
    slug: 'audio',
    description: 'Headphones, earbuds, and personal audio gear',
    sortOrder: 1,
  },
  {
    name: 'Accessories',
    slug: 'accessories',
    description: 'Everyday tech accessories and hubs',
    sortOrder: 2,
  },
] as const;

const SAMPLE_PRODUCTS = [
  {
    categorySlug: 'audio',
    name: 'Wireless Earbuds Pro',
    slug: 'wireless-earbuds-pro',
    description: 'Compact true-wireless earbuds with active noise cancellation.',
    basePriceMinor: 7900n,
    isFeatured: true,
    image: {
      url: '/img/products/airpod.png',
      altText: 'Wireless Earbuds Pro',
    },
    variants: [
      { sku: 'CARA-EAR-BLK', title: 'Matte Black', priceMinor: 7900n, stockQuantity: 25 },
      { sku: 'CARA-EAR-WHT', title: 'Cloud White', priceMinor: 7900n, stockQuantity: 20 },
    ],
  },
  {
    categorySlug: 'audio',
    name: 'Studio Gaming Headset',
    slug: 'studio-gaming-headset',
    description: 'Over-ear headset with detachable boom microphone.',
    basePriceMinor: 11900n,
    isFeatured: true,
    image: {
      url: '/img/products/headset.png',
      altText: 'Studio Gaming Headset',
    },
    variants: [
      { sku: 'CARA-HST-STD', title: 'Standard Edition', priceMinor: 11900n, stockQuantity: 15 },
    ],
  },
  {
    categorySlug: 'accessories',
    name: 'Portable Power Bank',
    slug: 'portable-power-bank',
    description: '10000mAh USB-C fast-charging portable battery pack.',
    basePriceMinor: 3900n,
    isFeatured: false,
    image: {
      url: '/img/products/portablecharger.png',
      altText: 'Portable Power Bank',
    },
    variants: [
      { sku: 'CARA-PWR-10K', title: '10000mAh Black', priceMinor: 3900n, stockQuantity: 30 },
    ],
  },
] as const;

async function main(): Promise<void> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to run development seed when NODE_ENV=production');
  }

  const parsedEnv = seedEnvSchema.parse({
    SEED_ADMIN_EMAIL: process.env.SEED_ADMIN_EMAIL,
    SEED_ADMIN_PASSWORD: process.env.SEED_ADMIN_PASSWORD,
    SEED_ADMIN_NAME: process.env.SEED_ADMIN_NAME,
  });

  const prisma = new PrismaClient();
  await prisma.$connect();

  try {
    // 1. Default StoreConfig (preserve existing if already present)
    await prisma.storeConfig.upsert({
      where: { id: 'default' },
      create: {
        id: 'default',
        storeName: 'Cara Store',
        defaultCurrencyCode: 'USD',
        defaultCurrencyExponent: 2,
        flatShippingFeeMinor: 0n,
        freeShippingThresholdMinor: null,
        codEnabled: true,
        chapaEnabled: true,
        taxRateBps: 0,
        maintenanceMode: false,
      },
      update: {},
    });

    // 2. Development ADMIN account (do not overwrite existing user or reset password)
    const normalizedEmail = parsedEnv.SEED_ADMIN_EMAIL.toLowerCase();
    const existingAdmin = await prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: { id: true, role: true },
    });

    if (existingAdmin) {
      if (existingAdmin.role !== 'ADMIN') {
        throw new Error(`Existing user ${normalizedEmail} has role ${existingAdmin.role}, expected ADMIN`);
      }
    } else {
      const passwordHash = await hashPassword(parsedEnv.SEED_ADMIN_PASSWORD);
      await prisma.user.create({
        data: {
          email: normalizedEmail,
          passwordHash,
          fullName: parsedEnv.SEED_ADMIN_NAME,
          role: 'ADMIN',
          status: 'ACTIVE',
        },
      });
    }

    // 3. Deterministic sample catalog (categories, products, variants, primary images)
    const categoryIdBySlug = new Map<string, string>();
    for (const cat of SAMPLE_CATEGORIES) {
      const savedCategory = await prisma.category.upsert({
        where: { slug: cat.slug },
        create: {
          name: cat.name,
          slug: cat.slug,
          description: cat.description,
          sortOrder: cat.sortOrder,
          isActive: true,
        },
        update: {},
        select: { id: true },
      });
      categoryIdBySlug.set(cat.slug, savedCategory.id);
    }

    for (const prod of SAMPLE_PRODUCTS) {
      const categoryId = categoryIdBySlug.get(prod.categorySlug);
      if (!categoryId) {
        throw new Error(`Missing category for slug ${prod.categorySlug}`);
      }

      const savedProduct = await prisma.product.upsert({
        where: { slug: prod.slug },
        create: {
          categoryId,
          name: prod.name,
          slug: prod.slug,
          description: prod.description,
          basePriceMinor: prod.basePriceMinor,
          currencyCode: 'USD',
          currencyExponent: 2,
          isActive: true,
          isFeatured: prod.isFeatured,
        },
        update: {},
        select: { id: true },
      });

      for (const variant of prod.variants) {
        await prisma.productVariant.upsert({
          where: { sku: variant.sku },
          create: {
            productId: savedProduct.id,
            sku: variant.sku,
            title: variant.title,
            priceMinor: variant.priceMinor,
            currencyCode: 'USD',
            currencyExponent: 2,
            stockQuantity: variant.stockQuantity,
            reservedQuantity: 0,
            isActive: true,
          },
          update: {},
        });
      }

      const existingImage = await prisma.productImage.findFirst({
        where: {
          productId: savedProduct.id,
          url: prod.image.url,
        },
        select: { id: true },
      });

      if (!existingImage) {
        await prisma.productImage.create({
          data: {
            productId: savedProduct.id,
            url: prod.image.url,
            altText: prod.image.altText,
            sortOrder: 0,
            isPrimary: true,
          },
        });
      }
    }

    console.log('Development seed completed successfully.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('Development seed failed:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
