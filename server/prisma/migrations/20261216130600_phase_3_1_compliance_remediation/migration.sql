-- Phase 3.1: Schema Compliance Remediation (Phase 1 Specification Revision 1.5)
-- 1. Remove REFUNDED from OrderStatus (REFUNDED belongs exclusively in PaymentStatus)
-- 2. Restrict RefundOperationStatus to PENDING, SUCCEEDED, FAILED and update active-refund index to WHERE status = 'PENDING'
-- 3. Change all currency_code / default_currency_code defaults from ETB to USD
-- 4. Convert idempotency_records.lease_expires_at to TIMESTAMPTZ(3) for unambiguous clock_timestamp() comparisons

-- 1. AlterEnum: OrderStatus
CREATE TYPE "OrderStatus_new" AS ENUM ('PENDING_PAYMENT', 'CONFIRMED', 'PROCESSING', 'SHIPPED', 'DELIVERED', 'CANCELLED');
ALTER TABLE "public"."orders" ALTER COLUMN "order_status" DROP DEFAULT;
ALTER TABLE "orders" ALTER COLUMN "order_status" TYPE "OrderStatus_new" USING ("order_status"::text::"OrderStatus_new");
ALTER TABLE "order_status_history" ALTER COLUMN "from_status" TYPE "OrderStatus_new" USING ("from_status"::text::"OrderStatus_new");
ALTER TABLE "order_status_history" ALTER COLUMN "to_status" TYPE "OrderStatus_new" USING ("to_status"::text::"OrderStatus_new");
ALTER TYPE "OrderStatus" RENAME TO "OrderStatus_old";
ALTER TYPE "OrderStatus_new" RENAME TO "OrderStatus";
DROP TYPE "public"."OrderStatus_old";
ALTER TABLE "orders" ALTER COLUMN "order_status" SET DEFAULT 'PENDING_PAYMENT';

-- 2. AlterEnum: RefundOperationStatus + rebuild partial unique index
DROP INDEX "refund_operations_one_active_per_order_uidx";
CREATE TYPE "RefundOperationStatus_new" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED');
ALTER TABLE "public"."refund_operations" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "refund_operations" ALTER COLUMN "status" TYPE "RefundOperationStatus_new" USING ("status"::text::"RefundOperationStatus_new");
ALTER TYPE "RefundOperationStatus" RENAME TO "RefundOperationStatus_old";
ALTER TYPE "RefundOperationStatus_new" RENAME TO "RefundOperationStatus";
DROP TYPE "public"."RefundOperationStatus_old";
ALTER TABLE "refund_operations" ALTER COLUMN "status" SET DEFAULT 'PENDING';
CREATE UNIQUE INDEX "refund_operations_one_active_per_order_uidx"
    ON "refund_operations" ("order_id")
    WHERE "status" = 'PENDING';

-- 3. AlterTable: Currency defaults ETB -> USD
ALTER TABLE "products" ALTER COLUMN "currency_code" SET DEFAULT 'USD';
ALTER TABLE "product_variants" ALTER COLUMN "currency_code" SET DEFAULT 'USD';
ALTER TABLE "carts" ALTER COLUMN "currency_code" SET DEFAULT 'USD';
ALTER TABLE "cart_items" ALTER COLUMN "currency_code" SET DEFAULT 'USD';
ALTER TABLE "orders" ALTER COLUMN "currency_code" SET DEFAULT 'USD';
ALTER TABLE "order_items" ALTER COLUMN "currency_code" SET DEFAULT 'USD';
ALTER TABLE "payments" ALTER COLUMN "currency_code" SET DEFAULT 'USD';
ALTER TABLE "refund_operations" ALTER COLUMN "currency_code" SET DEFAULT 'USD';
ALTER TABLE "store_config" ALTER COLUMN "default_currency_code" SET DEFAULT 'USD';

-- 4. AlterTable: TIMESTAMPTZ(3) for idempotency_records.lease_expires_at
ALTER TABLE "idempotency_records" ALTER COLUMN "lease_expires_at" SET DATA TYPE TIMESTAMPTZ(3);
