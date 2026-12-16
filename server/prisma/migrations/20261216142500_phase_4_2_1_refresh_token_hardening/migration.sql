-- Phase 4.2.1: Refresh Token Hardening (TIMESTAMPTZ, family_expires_at, rotation_count, indexes)
-- Explicit PostgreSQL transaction boundary for atomic DDL + structural validation + backfill.
BEGIN;

-- 1. Pre-backfill structural validation (aborts before any DDL/DML if inconsistent)
DO $$
DECLARE
    v_cross_family_count INTEGER;
    v_bad_root_families  INTEGER;
    v_total_rows         INTEGER;
    v_reachable_rows     INTEGER;
    v_max_depth          INTEGER;
BEGIN
    SELECT COUNT(*) INTO v_cross_family_count
    FROM "refresh_tokens" p
    JOIN "refresh_tokens" c ON p."replaced_by_token_id" = c."id"
    WHERE p."family_id" <> c."family_id";

    IF v_cross_family_count > 0 THEN
        RAISE EXCEPTION 'Inconsistent refresh_tokens: % cross-family replaced_by_token_id reference(s) detected', v_cross_family_count;
    END IF;

    SELECT COUNT(*) INTO v_bad_root_families
    FROM (
        SELECT
            f."family_id",
            COUNT(*) FILTER (
                WHERE NOT EXISTS (
                    SELECT 1 FROM "refresh_tokens" p
                    WHERE p."replaced_by_token_id" = f."id"
                )
            ) AS root_count
        FROM "refresh_tokens" f
        GROUP BY f."family_id"
    ) fam
    WHERE fam.root_count <> 1;

    IF v_bad_root_families > 0 THEN
        RAISE EXCEPTION 'Inconsistent refresh_tokens: % family/families do not have exactly one root token', v_bad_root_families;
    END IF;

    SELECT COUNT(*) INTO v_total_rows FROM "refresh_tokens";

    WITH RECURSIVE chain AS (
        SELECT
            r."id",
            r."family_id",
            r."replaced_by_token_id",
            0 AS depth,
            ARRAY[r."id"] AS visited
        FROM "refresh_tokens" r
        WHERE NOT EXISTS (
            SELECT 1 FROM "refresh_tokens" p
            WHERE p."replaced_by_token_id" = r."id"
        )
        UNION ALL
        SELECT
            nxt."id",
            nxt."family_id",
            nxt."replaced_by_token_id",
            c.depth + 1,
            c.visited || nxt."id"
        FROM "refresh_tokens" nxt
        JOIN chain c ON c."replaced_by_token_id" = nxt."id"
        WHERE NOT (nxt."id" = ANY(c.visited))
          AND nxt."family_id" = c."family_id"
    )
    SELECT COUNT(*), COALESCE(MAX(depth), 0)
    INTO v_reachable_rows, v_max_depth
    FROM chain;

    IF v_reachable_rows <> v_total_rows THEN
        RAISE EXCEPTION 'Inconsistent refresh_tokens: % of % rows reachable from valid roots (cycle or disconnected chain)', v_reachable_rows, v_total_rows;
    END IF;

    IF v_max_depth > 1000 THEN
        RAISE EXCEPTION 'Inconsistent refresh_tokens: chain depth % exceeds maximum allowed rotation count (1000)', v_max_depth;
    END IF;
END $$;

-- 2. Timezone conversions (explicit UTC interpretation) and nullable column additions
ALTER TABLE "refresh_tokens"
    ALTER COLUMN "expires_at" TYPE TIMESTAMPTZ(3)
        USING ("expires_at" AT TIME ZONE 'UTC'),
    ALTER COLUMN "grace_period_expires_at" TYPE TIMESTAMPTZ(3)
        USING ("grace_period_expires_at" AT TIME ZONE 'UTC'),
    ADD COLUMN "family_expires_at" TIMESTAMPTZ(3),
    ADD COLUMN "rotation_count" INTEGER;

-- 3. Authoritative recursive CTE backfill from each family's unique root
WITH RECURSIVE chain AS (
    SELECT
        r."id",
        r."family_id",
        r."replaced_by_token_id",
        r."created_at" AS root_created_at,
        0 AS depth,
        ARRAY[r."id"] AS visited
    FROM "refresh_tokens" r
    WHERE NOT EXISTS (
        SELECT 1 FROM "refresh_tokens" p
        WHERE p."replaced_by_token_id" = r."id"
    )
    UNION ALL
    SELECT
        nxt."id",
        nxt."family_id",
        nxt."replaced_by_token_id",
        c.root_created_at,
        c.depth + 1,
        c.visited || nxt."id"
    FROM "refresh_tokens" nxt
    JOIN chain c ON c."replaced_by_token_id" = nxt."id"
    WHERE NOT (nxt."id" = ANY(c.visited))
      AND nxt."family_id" = c."family_id"
)
UPDATE "refresh_tokens" rt
SET
    "rotation_count"    = chain.depth,
    "family_expires_at" = (chain.root_created_at AT TIME ZONE 'UTC') + INTERVAL '30 days',
    "expires_at"        = LEAST(rt."expires_at", (chain.root_created_at AT TIME ZONE 'UTC') + INTERVAL '30 days')
FROM chain
WHERE rt."id" = chain."id";

-- 4. Enforce NOT NULL only after backfill, then set default, CHECK, and indexes
ALTER TABLE "refresh_tokens"
    ALTER COLUMN "family_expires_at" SET NOT NULL,
    ALTER COLUMN "rotation_count" SET NOT NULL,
    ALTER COLUMN "rotation_count" SET DEFAULT 0,
    ADD CONSTRAINT "refresh_tokens_rotation_count_chk" CHECK ("rotation_count" >= 0);

CREATE INDEX "refresh_tokens_family_id_revoked_at_idx" ON "refresh_tokens" ("family_id", "revoked_at");
CREATE INDEX "refresh_tokens_family_expires_at_idx" ON "refresh_tokens" ("family_expires_at");

COMMIT;
