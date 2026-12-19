-- Phase 4.3.4.1: Cart Domain Hardening, Guest Token History & CSRF-Session Immutability
-- Explicit PostgreSQL transaction boundary for preflight validation, legacy guest invalidation,
-- DDL updates, constraints, guest_cart_tokens creation, and immutability trigger.
BEGIN;

-- 1. Ownership & Integrity Preflight Checks (abort on any unexpected/corrupt state)
DO $$
DECLARE
    v_dual_owner_count          INTEGER;
    v_ownerless_count           INTEGER;
    v_customer_with_expiry      INTEGER;
    v_blank_guest_token_count   INTEGER;
    v_invalid_cart_items_count  INTEGER;
BEGIN
    SELECT COUNT(*) INTO v_dual_owner_count
    FROM "carts"
    WHERE "user_id" IS NOT NULL AND "guest_token" IS NOT NULL;

    IF v_dual_owner_count > 0 THEN
        RAISE EXCEPTION 'Cart preflight failed: % dual-owner cart row(s) detected', v_dual_owner_count;
    END IF;

    SELECT COUNT(*) INTO v_ownerless_count
    FROM "carts"
    WHERE "user_id" IS NULL AND "guest_token" IS NULL;

    IF v_ownerless_count > 0 THEN
        RAISE EXCEPTION 'Cart preflight failed: % ownerless cart row(s) detected', v_ownerless_count;
    END IF;

    SELECT COUNT(*) INTO v_customer_with_expiry
    FROM "carts"
    WHERE "user_id" IS NOT NULL AND "expires_at" IS NOT NULL;

    IF v_customer_with_expiry > 0 THEN
        RAISE EXCEPTION 'Cart preflight failed: % customer cart row(s) have non-null expires_at', v_customer_with_expiry;
    END IF;

    SELECT COUNT(*) INTO v_blank_guest_token_count
    FROM "carts"
    WHERE "user_id" IS NULL
      AND ("guest_token" IS NULL OR btrim("guest_token", E' \t\n\r') = '');

    IF v_blank_guest_token_count > 0 THEN
        RAISE EXCEPTION 'Cart preflight failed: % guest cart row(s) have missing or blank guest_token', v_blank_guest_token_count;
    END IF;

    SELECT COUNT(*) INTO v_invalid_cart_items_count
    FROM "cart_items" ci
    WHERE ci."quantity" <= 0
       OR ci."unit_price_minor" < 0
       OR (
           ci."variant_id" IS NOT NULL
           AND NOT EXISTS (
               SELECT 1 FROM "product_variants" pv WHERE pv."id" = ci."variant_id"
           )
       );

    IF v_invalid_cart_items_count > 0 THEN
        RAISE EXCEPTION 'Cart preflight failed: % invalid cart_items row(s) detected', v_invalid_cart_items_count;
    END IF;
END $$;

-- 2. Safely invalidate legacy guest carts (cascades their cart_items; preserves all customer carts)
-- Raw legacy guest tokens are never reinterpreted as SHA-256 hashes.
DELETE FROM "carts"
WHERE "user_id" IS NULL AND "guest_token" IS NOT NULL;

-- 3. Harden carts table
ALTER TABLE "carts" DROP CONSTRAINT "carts_owner_chk";

ALTER TABLE "carts" RENAME COLUMN "guest_token" TO "guest_token_hash";
ALTER INDEX "carts_guest_token_key" RENAME TO "carts_guest_token_hash_key";

ALTER TABLE "carts"
    ADD COLUMN "csrf_session_hash" TEXT,
    ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1,
    ALTER COLUMN "expires_at" TYPE TIMESTAMPTZ(3)
        USING ("expires_at" AT TIME ZONE 'UTC');

CREATE UNIQUE INDEX "carts_csrf_session_hash_key" ON "carts"("csrf_session_hash");

ALTER TABLE "carts"
    ADD CONSTRAINT "carts_owner_xor_chk" CHECK (
        ("user_id" IS NOT NULL AND "guest_token_hash" IS NULL AND "csrf_session_hash" IS NULL)
        OR ("user_id" IS NULL AND "guest_token_hash" IS NOT NULL AND "csrf_session_hash" IS NOT NULL)
    ),
    ADD CONSTRAINT "carts_guest_token_hash_format_chk" CHECK (
        "guest_token_hash" IS NULL OR "guest_token_hash" ~ '^[0-9a-f]{64}$'
    ),
    ADD CONSTRAINT "carts_csrf_session_hash_format_chk" CHECK (
        "csrf_session_hash" IS NULL OR "csrf_session_hash" ~ '^[0-9a-f]{64}$'
    ),
    ADD CONSTRAINT "carts_guest_expiry_chk" CHECK (
        ("guest_token_hash" IS NULL AND "expires_at" IS NULL)
        OR ("guest_token_hash" IS NOT NULL AND "expires_at" IS NOT NULL)
    ),
    ADD CONSTRAINT "carts_version_chk" CHECK ("version" >= 1);

-- 4. Create guest_cart_tokens table for multi-token bootstrap concurrency
CREATE TABLE "guest_cart_tokens" (
    "id" UUID NOT NULL,
    "cart_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "guest_cart_tokens_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "guest_cart_tokens_token_hash_format_chk" CHECK ("token_hash" ~ '^[0-9a-f]{64}$')
);

CREATE UNIQUE INDEX "guest_cart_tokens_token_hash_key" ON "guest_cart_tokens"("token_hash");
CREATE INDEX "guest_cart_tokens_cart_id_idx" ON "guest_cart_tokens"("cart_id");
CREATE INDEX "guest_cart_tokens_expires_at_idx" ON "guest_cart_tokens"("expires_at");

ALTER TABLE "guest_cart_tokens"
    ADD CONSTRAINT "guest_cart_tokens_cart_id_fkey"
    FOREIGN KEY ("cart_id") REFERENCES "carts"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

-- 5. Enforce immutability of carts.csrf_session_hash once set
CREATE OR REPLACE FUNCTION "prevent_cart_csrf_session_mutation"()
RETURNS TRIGGER AS $$
BEGIN
    IF OLD."csrf_session_hash" IS DISTINCT FROM NEW."csrf_session_hash" THEN
        RAISE EXCEPTION 'carts.csrf_session_hash is immutable once set'
            USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "carts_csrf_session_immutable_trg"
    BEFORE UPDATE ON "carts"
    FOR EACH ROW EXECUTE FUNCTION "prevent_cart_csrf_session_mutation"();

COMMIT;
