import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { ZodError } from 'zod';
import { AppError } from '../src/middleware/errorHandler.js';
import {
  PG_INT32_MAX,
  PG_INT32_MIN,
  adjustInventoryBodySchema,
  assertInt32Bounds,
  buildAdminReferenceKey,
  buildOrderReferenceKey,
  inventoryMovementTypeSchema,
  normalizeOptionalReason,
  normalizeOrderedInventoryItems,
  orderInventoryItemsSchema,
  referenceKeySchema,
  restockInventoryBodySchema,
  toInventoryMovementDto,
  toInventoryMutationResultDto,
  toVariantInventorySnapshotDto,
} from '../src/utils/inventoryValidation.js';

describe('Phase 4.3.3.2 Inventory Validation & DTO Foundations', () => {
  describe('Quantity and Adjustment Delta Boundaries', () => {
    it('accepts boundary quantities (1 and PG_INT32_MAX) and rejects zero, negative, fractional, and oversized quantities', () => {
      const minOk = restockInventoryBodySchema.parse({ quantity: 1, operationId: 'op-1' });
      assert.equal(minOk.quantity, 1);

      const maxOk = restockInventoryBodySchema.parse({
        quantity: PG_INT32_MAX,
        operationId: 'op-max',
      });
      assert.equal(maxOk.quantity, PG_INT32_MAX);

      for (const badQty of [0, -1, 1.5, PG_INT32_MAX + 1, Number.MAX_SAFE_INTEGER]) {
        assert.throws(
          () => restockInventoryBodySchema.parse({ quantity: badQty, operationId: 'op-bad' }),
          ZodError,
        );
      }
    });

    it('accepts positive and negative Int32 adjustment limits and rejects zero, fractional, and out-of-range deltas', () => {
      const posMax = adjustInventoryBodySchema.parse({
        delta: PG_INT32_MAX,
        operationId: 'adj-1',
        reason: 'Cycle count gain',
      });
      assert.equal(posMax.delta, PG_INT32_MAX);

      const negMin = adjustInventoryBodySchema.parse({
        delta: PG_INT32_MIN,
        operationId: 'adj-2',
        reason: 'Cycle count write-off',
      });
      assert.equal(negMin.delta, PG_INT32_MIN);

      for (const badDelta of [0, 0.25, -2.5, PG_INT32_MAX + 1, PG_INT32_MIN - 1]) {
        assert.throws(
          () =>
            adjustInventoryBodySchema.parse({
              delta: badDelta,
              operationId: 'adj-bad',
              reason: 'Invalid',
            }),
          ZodError,
        );
      }

      assert.throws(() => assertInt32Bounds(PG_INT32_MAX + 1, 'stockQuantity'), AppError);
      assert.throws(() => assertInt32Bounds(PG_INT32_MIN - 1, 'stockQuantity'), AppError);
    });
  });

  describe('Reference Keys, Reason Normalization & Movement Types', () => {
    it('rejects empty, whitespace-only, and oversized reference keys and builds deterministic keys', () => {
      for (const badKey of ['', '   ', '\t\n', 'x'.repeat(161)]) {
        assert.throws(() => referenceKeySchema.parse(badKey), ZodError);
      }

      const vId = randomUUID();
      const oId = randomUUID();
      assert.equal(
        buildAdminReferenceKey('RESTOCK', vId, 'op-123'),
        `RESTOCK:VARIANT:${vId}:op-123`,
      );
      assert.equal(
        buildOrderReferenceKey('DEDUCT', oId, vId),
        `DEDUCT:ORDER:${oId}:${vId}`,
      );
    });

    it('normalizes optional reasons and rejects blank or oversized reasons on adjustments', () => {
      assert.equal(normalizeOptionalReason(undefined), null);
      assert.equal(normalizeOptionalReason('   \t\n  '), null);
      assert.equal(normalizeOptionalReason('  Supplier   delivery  '), 'Supplier delivery');

      const restockWithBlankReason = restockInventoryBodySchema.parse({
        quantity: 5,
        operationId: 'op-r',
        reason: '   ',
      });
      assert.equal(restockWithBlankReason.reason, null);

      const adjNormalized = adjustInventoryBodySchema.parse({
        delta: -2,
        operationId: 'op-a',
        reason: '  Damaged   in   warehouse  ',
      });
      assert.equal(adjNormalized.reason, 'Damaged in warehouse');

      assert.throws(
        () => adjustInventoryBodySchema.parse({ delta: -1, operationId: 'op-a2', reason: '   ' }),
        ZodError,
      );
      assert.throws(
        () =>
          adjustInventoryBodySchema.parse({
            delta: -1,
            operationId: 'op-a3',
            reason: 'r'.repeat(501),
          }),
        ZodError,
      );
    });

    it('excludes RETURN movement type in Release 1', () => {
      for (const valid of ['RESTOCK', 'ADJUSTMENT', 'RESERVE', 'RELEASE', 'DEDUCT']) {
        assert.equal(inventoryMovementTypeSchema.parse(valid), valid);
      }
      assert.throws(() => inventoryMovementTypeSchema.parse('RETURN'), ZodError);
    });
  });

  describe('Multi-Variant Validation & Deterministic Ordering', () => {
    it('rejects duplicate variantIds and sorts items deterministically by variantId ascending', () => {
      const idA = '11111111-1111-4111-8111-111111111111';
      const idB = '22222222-2222-4222-8222-222222222222';

      assert.throws(
        () =>
          orderInventoryItemsSchema.parse([
            { variantId: idA, quantity: 1 },
            { variantId: idA, quantity: 2 },
          ]),
        ZodError,
      );

      const sorted = normalizeOrderedInventoryItems([
        { variantId: idB, quantity: 3 },
        { variantId: idA, quantity: 1 },
      ]);
      assert.deepEqual(sorted, [
        { variantId: idA, quantity: 1 },
        { variantId: idB, quantity: 3 },
      ]);
    });
  });

  describe('DTO Serialization & Snapshot Separation', () => {
    it('preserves historical balanceAfter separately from current variant snapshot and strips internal fields', () => {
      const now = new Date('2026-12-18T12:00:00.000Z');
      const earlier = new Date('2026-12-18T11:00:00.000Z');
      const variantId = randomUUID();
      const movementId = randomUUID();

      // Simulate a Prisma ProductVariant + extra internal fields that must not leak
      const prismaVariant = {
        id: variantId,
        productId: randomUUID(),
        sku: 'SKU-100',
        title: 'Internal Title',
        attributes: { color: 'blue' },
        priceMinor: 2500n,
        compareAtPriceMinor: null,
        currencyCode: 'USD',
        currencyExponent: 2,
        stockQuantity: 50,
        reservedQuantity: 12,
        isDefault: true,
        isActive: true,
        createdAt: earlier,
        updatedAt: now,
      };

      const prismaMovement = {
        id: movementId,
        variantId,
        orderId: null,
        performedById: randomUUID(),
        movementType: 'RESTOCK' as const,
        quantityDelta: 20,
        balanceAfter: 40, // Historical balance before a later +10 restock
        reason: 'Batch 1',
        referenceKey: `RESTOCK:VARIANT:${variantId}:op-1`,
        createdAt: earlier,
      };

      const snapshot = toVariantInventorySnapshotDto(prismaVariant);
      assert.equal(snapshot.availableQuantity, 38);
      assert.equal(snapshot.stockQuantity, 50);
      assert.equal(snapshot.reservedQuantity, 12);
      assert.equal('priceMinor' in snapshot, false);
      assert.equal('productId' in snapshot, false);

      const movementDto = toInventoryMovementDto(prismaMovement);
      assert.equal(movementDto.balanceAfter, 40);
      assert.equal(movementDto.quantityDelta, 20);
      assert.equal(movementDto.createdAt, earlier.toISOString());

      const result = toInventoryMutationResultDto(prismaVariant, prismaMovement, true);
      assert.equal(result.idempotentReplay, true);
      assert.equal(result.movement.balanceAfter, 40);
      assert.equal(result.variant.stockQuantity, 50);
      assert.equal(result.variant.availableQuantity, 38);

      assert.throws(
        () =>
          toInventoryMovementDto({
            ...prismaMovement,
            movementType: 'RETURN',
          }),
        AppError,
      );
    });

    it('computes availableQuantity via exact subtraction and rejects invalid inventory snapshots', () => {
      const now = new Date('2026-12-18T12:00:00.000Z');
      const base = {
        id: randomUUID(),
        sku: 'SKU-EXACT',
        isActive: true,
        updatedAt: now,
      };

      assert.equal(
        toVariantInventorySnapshotDto({ ...base, stockQuantity: 0, reservedQuantity: 0 })
          .availableQuantity,
        0,
      );
      assert.equal(
        toVariantInventorySnapshotDto({ ...base, stockQuantity: 25, reservedQuantity: 25 })
          .availableQuantity,
        0,
      );
      assert.equal(
        toVariantInventorySnapshotDto({ ...base, stockQuantity: 25, reservedQuantity: 7 })
          .availableQuantity,
        18,
      );

      for (const invalid of [
        { stockQuantity: -1, reservedQuantity: 0 },
        { stockQuantity: 10, reservedQuantity: -1 },
        { stockQuantity: 5, reservedQuantity: 6 },
      ]) {
        assert.throws(
          () => toVariantInventorySnapshotDto({ ...base, ...invalid }),
          (err: unknown) =>
            err instanceof AppError && err.code === 'INVENTORY_INVARIANT_VIOLATION',
        );
      }
    });
  });
});
