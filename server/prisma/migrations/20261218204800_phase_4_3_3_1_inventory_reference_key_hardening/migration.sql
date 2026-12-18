-- Phase 4.3.3.1: Inventory Reference-Key Hardening
-- Explicit PostgreSQL transaction boundary for preflight validation, NOT NULL enforcement,
-- and non-blank CHECK constraint while preserving existing UNIQUE index.
BEGIN;

-- 1. Preflight check: abort safely if any NULL or blank/whitespace-only reference_key exists
DO $$
DECLARE
    v_invalid_count INTEGER;
BEGIN
    SELECT COUNT(*) INTO v_invalid_count
    FROM "inventory_movements"
    WHERE "reference_key" IS NULL
       OR btrim("reference_key", E' \t\n\r') = '';

    IF v_invalid_count > 0 THEN
        RAISE EXCEPTION 'Cannot harden inventory_movements.reference_key: % null or blank row(s) detected', v_invalid_count;
    END IF;
END $$;

-- 2. Enforce NOT NULL and non-blank CHECK constraint (existing UNIQUE index preserved)
ALTER TABLE "inventory_movements"
    ALTER COLUMN "reference_key" SET NOT NULL,
    ADD CONSTRAINT "inventory_movements_reference_key_not_blank_chk"
        CHECK (btrim("reference_key", E' \t\n\r') <> '');

COMMIT;
