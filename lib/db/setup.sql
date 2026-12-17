-- ================================================================
-- ARI Database Setup
--
-- This file is the canonical source of truth for ARI's local schema.
-- It is applied automatically on every Next.js boot (see
-- `lib/db/ensure-schema.ts`), so any change you make here will roll
-- out to existing installs on their next start — no manual migration.
--
-- CONTRACT: every statement in this file MUST be safe to run repeatedly.
--   • Use `CREATE TABLE IF NOT EXISTS`, never bare `CREATE TABLE`.
--   • Use `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, never bare ADD COLUMN.
--   • Use `CREATE INDEX IF NOT EXISTS`, never bare `CREATE INDEX`.
--   • Use `CREATE OR REPLACE FUNCTION`, never bare `CREATE FUNCTION`.
--   • For policies, always pair `DROP POLICY IF EXISTS ... ON ...;` with
--     `CREATE POLICY ...;` (Postgres < 16 has no `CREATE POLICY IF NOT EXISTS`).
--   • For seed rows, use `INSERT ... SELECT ... WHERE NOT EXISTS (...)`.
--
-- After editing this file, regenerate the TS export:
--   node scripts/generate-setup-sql.js
-- Commit both files together.
--
-- NOTE: Keep in sync with lib/db/setup-sql.ts (TS export for /welcome)
-- ================================================================

BEGIN;

SET session_replication_role = 'replica';

-- ================================================================
-- APP FUNCTION (used by RLS policies)
-- ================================================================

CREATE SCHEMA IF NOT EXISTS app;
-- No DROP FUNCTION here: older RLS policies on production DBs reference
-- this function directly (instead of inlining current_setting()), so the
-- drop would fail with "other objects depend on it" and abort setup.sql.
-- The function's return type has been stable, so CREATE OR REPLACE is safe.
CREATE OR REPLACE FUNCTION app.current_user_id()
RETURNS TEXT AS $$
  SELECT current_setting('app.current_user_id', true);
$$ LANGUAGE sql STABLE SET search_path = '';

-- Shared-workspace access predicate (Phase 3: multi-user).
-- Collaborative content (tasks, contacts, quotes, notes, brainstorm,
-- documents, knowledge, motivation) is readable AND writable by any
-- authenticated user. This is the single switch-point: SELECT/UPDATE/DELETE
-- policies on shared tables call this instead of matching user_id, while
-- INSERT still stamps the creator as owner (WITH CHECK user_id = self).
-- Returns FALSE when no user context is set (unauthenticated / admin-bypass
-- connections), so RLS still denies by default. Personal/secret tables keep
-- their per-user policies and never call this.
CREATE OR REPLACE FUNCTION app.can_access_shared()
RETURNS BOOLEAN AS $$
  SELECT current_setting('app.current_user_id', true) IS NOT NULL
     AND current_setting('app.current_user_id', true) <> '';
$$ LANGUAGE sql STABLE SET search_path = '';

-- ----------------------------------------------------------------
-- Ownership immutability for SHARED tables (DB-level RLS enforcement, Phase 1).
-- RLS policies cannot compare OLD and NEW, so on a shared table (SELECT/
-- UPDATE/DELETE gated by app.can_access_shared()) any authenticated user
-- could `UPDATE ... SET user_id = <self>` and take ownership of a row — and,
-- on tasks, then mark it private. This BEFORE UPDATE trigger rejects any
-- user_id change. It is gated on the `app.enforced` GUC, which
-- withUserContext() sets ONLY when a request runs on the non-BYPASSRLS app
-- pool (Phase 3). Consequences:
--   • inert until the app pool ships, and whenever ARI_DISABLE_RLS_ENFORCEMENT=1
--     (the kill switch covers the whole enforcement layer);
--   • privileged / no-context paths (bootstrap, backup restore, admin
--     scripts) are exempt by construction;
--   • setup.sql and backup import additionally run under
--     session_replication_role = 'replica', which skips ordinary triggers.
-- ERRCODE is plpgsql's default P0001 on purpose: it must NEVER be 42501,
-- which the app-pool grant-miss handler treats as "permission denied".
-- Each shared table attaches it with a WHEN clause so the function is only
-- invoked when user_id actually changes.
-- ----------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.prevent_user_id_reassignment()
RETURNS TRIGGER AS $$
BEGIN
  IF current_setting('app.enforced', true) = 'on'
     AND NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'user_id is immutable on shared table %', TG_TABLE_NAME
      USING ERRCODE = 'P0001',
            HINT = 'Ownership of shared rows cannot be transferred.';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = '';

-- ================================================================
-- AUTH TABLES (user must come first - referenced by others)
-- ================================================================

-- Table: user
CREATE TABLE IF NOT EXISTS "user" (
  "id" TEXT NOT NULL,
  "name" TEXT,
  "email" TEXT NOT NULL,
  "emailVerified" BOOLEAN DEFAULT FALSE,
  "image" TEXT,
  "createdAt" TIMESTAMPTZ DEFAULT NOW(),
  "updatedAt" TIMESTAMPTZ DEFAULT NOW(),
  "firstName" TEXT,
  "lastName" TEXT,
  "twoFactorEnabled" BOOLEAN DEFAULT FALSE,
  "role" TEXT NOT NULL DEFAULT 'user',
  "permissions" JSONB NOT NULL DEFAULT '{}',
  "disabled" BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY ("id"),
  CONSTRAINT "user_email_key" UNIQUE ("email")
);
ALTER TABLE "user" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "user_rls_deny" ON "user";
CREATE POLICY "user_rls_deny" ON "user" FOR ALL TO public USING (false);

-- Multi-user columns for installs that predate them (idempotent upgrade path).
-- role: 'admin' | 'user'. permissions: per-user grants (see lib/permissions.ts
-- for keys + defaults; missing key = default so new permissions need no
-- migration). disabled: blocks sign-in, sessions and API-key auth.
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "role" TEXT NOT NULL DEFAULT 'user';
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "permissions" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "disabled" BOOLEAN NOT NULL DEFAULT FALSE;

-- First account = admin. If no admin exists (fresh upgrade from the
-- single-user era, or a restored pre-multi-user backup), promote the
-- earliest-created user. Runs on every boot, so this is self-healing.
UPDATE "user" SET "role" = 'admin'
WHERE "id" = (SELECT "id" FROM "user" ORDER BY "createdAt" ASC LIMIT 1)
  AND NOT EXISTS (SELECT 1 FROM "user" WHERE "role" = 'admin');

-- Table: session
CREATE TABLE IF NOT EXISTS "session" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "token" TEXT NOT NULL,
  "expiresAt" TIMESTAMPTZ NOT NULL,
  "ipAddress" TEXT,
  "userAgent" TEXT,
  "createdAt" TIMESTAMPTZ DEFAULT NOW(),
  "updatedAt" TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY ("id"),
  CONSTRAINT "session_token_key" UNIQUE ("token")
);
ALTER TABLE "session" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "session_rls_deny" ON "session";
CREATE POLICY "session_rls_deny" ON "session" FOR ALL TO public USING (false);

-- Table: account
CREATE TABLE IF NOT EXISTS "account" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "accountId" TEXT NOT NULL,
  "providerId" TEXT NOT NULL,
  "accessToken" TEXT,
  "refreshToken" TEXT,
  "accessTokenExpiresAt" TIMESTAMPTZ,
  "refreshTokenExpiresAt" TIMESTAMPTZ,
  "scope" TEXT,
  "idToken" TEXT,
  "password" TEXT,
  "createdAt" TIMESTAMPTZ DEFAULT NOW(),
  "updatedAt" TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY ("id")
);
ALTER TABLE "account" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "account_rls_deny" ON "account";
CREATE POLICY "account_rls_deny" ON "account" FOR ALL TO public USING (false);

-- Table: twoFactor
CREATE TABLE IF NOT EXISTS "twoFactor" (
  "id" TEXT NOT NULL DEFAULT gen_random_uuid(),
  "secret" TEXT NOT NULL,
  "backupCodes" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "verified" BOOLEAN DEFAULT TRUE,
  "failedVerificationCount" INTEGER DEFAULT 0,
  "lockedUntil" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
-- Additive upgrade for installs that predate Better Auth 1.6's twoFactor schema.
ALTER TABLE "twoFactor" ADD COLUMN IF NOT EXISTS "verified" BOOLEAN DEFAULT TRUE;
-- Better Auth 1.7 rejects every auth request until these columns exist.
ALTER TABLE "twoFactor" ADD COLUMN IF NOT EXISTS "failedVerificationCount" INTEGER DEFAULT 0;
ALTER TABLE "twoFactor" ADD COLUMN IF NOT EXISTS "lockedUntil" TIMESTAMPTZ;
ALTER TABLE "twoFactor" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "twoFactor_rls_deny" ON "twoFactor";
CREATE POLICY "twoFactor_rls_deny" ON "twoFactor" FOR ALL TO public USING (false);

-- Table: verification
CREATE TABLE IF NOT EXISTS "verification" (
  "id" TEXT NOT NULL,
  "identifier" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  "expiresAt" TIMESTAMPTZ NOT NULL,
  "createdAt" TIMESTAMPTZ DEFAULT NOW(),
  "updatedAt" TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY ("id")
);
ALTER TABLE "verification" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "verification_rls_deny" ON "verification";
CREATE POLICY "verification_rls_deny" ON "verification" FOR ALL TO public USING (false);

-- ================================================================
-- SYSTEM TABLES
-- ================================================================

-- Table: user_preferences
CREATE TABLE IF NOT EXISTS "user_preferences" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" TEXT NOT NULL,
  "name" VARCHAR(255),
  "email" VARCHAR(255),
  "title" VARCHAR(255),
  "company_name" VARCHAR(255),
  "country" VARCHAR(100),
  "city" VARCHAR(100),
  "linkedin_url" VARCHAR(500),
  "timezone" VARCHAR(50),
  "welcome_dismissed" BOOLEAN NOT NULL DEFAULT FALSE,
  "created_at" TIMESTAMPTZ DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY ("id"),
  CONSTRAINT "user_preferences_user_id_key" UNIQUE ("user_id")
);

-- Dashboard onboarding: set once the user dismisses the welcome popup or
-- completes the tour (added after the table shipped, hence the ALTER).
ALTER TABLE "user_preferences" ADD COLUMN IF NOT EXISTS "welcome_dismissed" BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE "user_preferences" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "user_preferences_rls_select" ON "user_preferences";
CREATE POLICY "user_preferences_rls_select" ON "user_preferences" FOR SELECT TO public
  USING (user_id::text = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "user_preferences_rls_insert" ON "user_preferences";
CREATE POLICY "user_preferences_rls_insert" ON "user_preferences" FOR INSERT TO public
  WITH CHECK (user_id::text = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "user_preferences_rls_update" ON "user_preferences";
CREATE POLICY "user_preferences_rls_update" ON "user_preferences" FOR UPDATE TO public
  USING (user_id::text = (SELECT current_setting('app.current_user_id', true)))
  WITH CHECK (user_id::text = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "user_preferences_rls_delete" ON "user_preferences";
CREATE POLICY "user_preferences_rls_delete" ON "user_preferences" FOR DELETE TO public
  USING (user_id::text = (SELECT current_setting('app.current_user_id', true)));

-- Table: app_branding
-- Global, single-row login-screen branding (admin-managed). The login logo is
-- stored inline as base64 so it is (a) independent of the configured storage
-- provider — switching filesystem/S3/R2 never breaks it — and (b) readable by
-- the unauthenticated public serve endpoint before any user has logged in.
-- Enforcement is at the API layer (admin only); RLS here is permissive so the
-- pre-auth public logo endpoint can read the row.
CREATE TABLE IF NOT EXISTS "app_branding" (
  "id" INTEGER NOT NULL DEFAULT 1,
  "login_logo_data" TEXT,
  "login_logo_content_type" TEXT,
  "login_logo_filename" TEXT,
  "login_logo_updated_at" TIMESTAMPTZ,
  "login_logo_updated_by" TEXT,
  PRIMARY KEY ("id"),
  CONSTRAINT "app_branding_singleton" CHECK ("id" = 1)
);

ALTER TABLE "app_branding" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "app_branding_rls_all" ON "app_branding";
CREATE POLICY "app_branding_rls_all" ON "app_branding" FOR ALL TO public
  USING (true) WITH CHECK (true);

-- Seed the single row so reads/updates never have to branch on existence.
INSERT INTO "app_branding" ("id")
  SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM "app_branding");

-- Table: module_settings
CREATE TABLE IF NOT EXISTS "module_settings" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" TEXT NOT NULL,
  "module_id" VARCHAR(255) NOT NULL,
  "enabled" BOOLEAN DEFAULT TRUE,
  "settings" JSONB,
  "created_at" TIMESTAMPTZ DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY ("id"),
  CONSTRAINT "module_settings_user_id_module_id_key" UNIQUE ("user_id", "module_id")
);
ALTER TABLE "module_settings" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "module_settings_rls_select" ON "module_settings";
CREATE POLICY "module_settings_rls_select" ON "module_settings" FOR SELECT TO public
  USING (user_id::text = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "module_settings_rls_insert" ON "module_settings";
CREATE POLICY "module_settings_rls_insert" ON "module_settings" FOR INSERT TO public
  WITH CHECK (user_id::text = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "module_settings_rls_update" ON "module_settings";
CREATE POLICY "module_settings_rls_update" ON "module_settings" FOR UPDATE TO public
  USING (user_id::text = (SELECT current_setting('app.current_user_id', true)))
  WITH CHECK (user_id::text = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "module_settings_rls_delete" ON "module_settings";
CREATE POLICY "module_settings_rls_delete" ON "module_settings" FOR DELETE TO public
  USING (user_id::text = (SELECT current_setting('app.current_user_id', true)));

-- Table: module_migrations
CREATE TABLE IF NOT EXISTS "module_migrations" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "module_id" VARCHAR(255) NOT NULL,
  "migration_name" VARCHAR(255) NOT NULL,
  "applied_at" TIMESTAMPTZ DEFAULT NOW(),
  "applied_by" TEXT,
  PRIMARY KEY ("id"),
  CONSTRAINT "module_migrations_module_id_migration_name_key" UNIQUE ("module_id", "migration_name")
);
ALTER TABLE "module_migrations" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "module_migrations_rls_deny" ON "module_migrations";
CREATE POLICY "module_migrations_rls_deny" ON "module_migrations" FOR ALL TO public USING (false);

-- Module rename: morning-brief -> todays-brief (2026-09). Carries each user's
-- module_settings row (enabled state + settings JSONB, incl. the schema-install
-- hash) and any module_migrations rows to the new id so the rename needs no
-- reconfiguration. Runs before any authenticated load can bootstrap a fresh
-- empty row under the new id. No-op once migrated (or on fresh installs).
UPDATE "module_settings" SET "module_id" = 'todays-brief'
WHERE "module_id" = 'morning-brief'
  AND NOT EXISTS (
    SELECT 1 FROM "module_settings" ms2
    WHERE ms2."user_id" = "module_settings"."user_id" AND ms2."module_id" = 'todays-brief'
  );
UPDATE "module_migrations" SET "module_id" = 'todays-brief'
WHERE "module_id" = 'morning-brief'
  AND NOT EXISTS (
    SELECT 1 FROM "module_migrations" mm2
    WHERE mm2."module_id" = 'todays-brief'
      AND mm2."migration_name" = "module_migrations"."migration_name"
  );

-- ================================================================
-- API KEY TABLES
-- ================================================================

-- Table: api_keys
CREATE TABLE IF NOT EXISTS "api_keys" (
  "id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "label" VARCHAR(255) NOT NULL,
  "key_hash" TEXT NOT NULL,
  "key_prefix" VARCHAR(12) NOT NULL,
  "expires_at" TIMESTAMPTZ,
  "allowed_ips" TEXT[],
  "last_used_at" TIMESTAMPTZ,
  "request_count" INTEGER NOT NULL DEFAULT 0,
  "revoked" BOOLEAN NOT NULL DEFAULT FALSE,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("id")
);
ALTER TABLE "api_keys" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "api_keys_rls_select" ON "api_keys";
CREATE POLICY "api_keys_rls_select" ON "api_keys" FOR SELECT TO public
  USING (user_id = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "api_keys_rls_insert" ON "api_keys";
CREATE POLICY "api_keys_rls_insert" ON "api_keys" FOR INSERT TO public
  WITH CHECK (user_id = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "api_keys_rls_update" ON "api_keys";
CREATE POLICY "api_keys_rls_update" ON "api_keys" FOR UPDATE TO public
  USING (user_id = (SELECT current_setting('app.current_user_id', true)))
  WITH CHECK (user_id = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "api_keys_rls_delete" ON "api_keys";
CREATE POLICY "api_keys_rls_delete" ON "api_keys" FOR DELETE TO public
  USING (user_id = (SELECT current_setting('app.current_user_id', true)));

-- Table: api_key_usage_logs
CREATE TABLE IF NOT EXISTS "api_key_usage_logs" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "api_key_id" TEXT NOT NULL REFERENCES "api_keys"("id") ON DELETE CASCADE,
  "user_id" TEXT NOT NULL,
  "endpoint" TEXT NOT NULL,
  "method" VARCHAR(10) NOT NULL,
  "status_code" INTEGER NOT NULL,
  "ip_address" TEXT,
  "user_agent" TEXT,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("id")
);
ALTER TABLE "api_key_usage_logs" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "api_key_usage_logs_rls_select" ON "api_key_usage_logs";
CREATE POLICY "api_key_usage_logs_rls_select" ON "api_key_usage_logs" FOR SELECT TO public
  USING (user_id = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "api_key_usage_logs_rls_insert" ON "api_key_usage_logs";
CREATE POLICY "api_key_usage_logs_rls_insert" ON "api_key_usage_logs" FOR INSERT TO public
  WITH CHECK (user_id = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "api_key_usage_logs_rls_update" ON "api_key_usage_logs";
CREATE POLICY "api_key_usage_logs_rls_update" ON "api_key_usage_logs" FOR UPDATE TO public
  USING (user_id = (SELECT current_setting('app.current_user_id', true)))
  WITH CHECK (user_id = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "api_key_usage_logs_rls_delete" ON "api_key_usage_logs";
CREATE POLICY "api_key_usage_logs_rls_delete" ON "api_key_usage_logs" FOR DELETE TO public
  USING (user_id = (SELECT current_setting('app.current_user_id', true)));

-- ================================================================
-- ACTIVITY LOG
-- ================================================================

-- Table: activity_log
-- Central activity/audit trail. Rows are written post-response by
-- lib/activity-log.ts directly on the pool (no RLS transaction). SELECT is
-- admin-only: the policy reads app.current_user_role, which withUserContext()
-- sets from the server-verified user row. Enforced by Postgres on the app
-- role (request path) and defense-in-depth on the privileged role — any
-- viewer API route must still enforce admin access itself. Rows are immutable (no UPDATE);
-- DELETE is admin-only so a future viewer can offer log pruning.
CREATE TABLE IF NOT EXISTS "activity_log" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "user_email" TEXT,
  "event_type" VARCHAR(100) NOT NULL,
  "source" VARCHAR(100) NOT NULL,
  "description" TEXT NOT NULL,
  "metadata" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("id")
);
-- Additive upgrade for installs that predate user_email, then backfill any
-- rows written before the column existed (no-op once backfilled).
ALTER TABLE "activity_log" ADD COLUMN IF NOT EXISTS "user_email" TEXT;
UPDATE "activity_log" SET "user_email" = u."email"
  FROM "user" u
  WHERE "activity_log"."user_email" IS NULL AND u."id" = "activity_log"."user_id";
CREATE INDEX IF NOT EXISTS "idx_activity_log_created" ON "activity_log" ("created_at" DESC);
CREATE INDEX IF NOT EXISTS "idx_activity_log_user_created" ON "activity_log" ("user_id", "created_at" DESC);
ALTER TABLE "activity_log" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "activity_log_rls_select" ON "activity_log";
CREATE POLICY "activity_log_rls_select" ON "activity_log" FOR SELECT TO public
  USING ((SELECT current_setting('app.current_user_role', true)) = 'admin');
DROP POLICY IF EXISTS "activity_log_rls_insert" ON "activity_log";
CREATE POLICY "activity_log_rls_insert" ON "activity_log" FOR INSERT TO public
  WITH CHECK (user_id = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "activity_log_rls_update" ON "activity_log";
CREATE POLICY "activity_log_rls_update" ON "activity_log" FOR UPDATE TO public
  USING (false)
  WITH CHECK (false);
DROP POLICY IF EXISTS "activity_log_rls_delete" ON "activity_log";
CREATE POLICY "activity_log_rls_delete" ON "activity_log" FOR DELETE TO public
  USING ((SELECT current_setting('app.current_user_role', true)) = 'admin');

-- ================================================================
-- MODULE TABLES
-- ================================================================

-- Table: tasks
CREATE TABLE IF NOT EXISTS "tasks" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "title" TEXT NOT NULL,
  "assignees" TEXT[] DEFAULT '{}'::TEXT[],
  "due_date" DATE,
  "subtasks_completed" INTEGER DEFAULT 0,
  "subtasks_total" INTEGER DEFAULT 0,
  "status" TEXT,
  "priority" TEXT,
  "pinned" BOOLEAN DEFAULT FALSE,
  "completed" BOOLEAN DEFAULT FALSE,
  "created_at" TIMESTAMPTZ DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ DEFAULT NOW(),
  "order_index" INTEGER DEFAULT 0,
  "completion_count" INTEGER DEFAULT 0,
  "user_email" TEXT,
  "user_id" TEXT NOT NULL,
  "impact" INTEGER DEFAULT 3,
  "severity" INTEGER DEFAULT 3,
  "timeliness" INTEGER DEFAULT 3,
  "effort" INTEGER DEFAULT 3,
  "strategic_fit" INTEGER DEFAULT 3,
  "priority_score" NUMERIC DEFAULT 0,
  "project_id" UUID,
  "monster_type" TEXT,
  "monster_colors" JSONB,
  "assigned_agent_id" TEXT,
  PRIMARY KEY ("id")
);
-- Additive upgrade for installs that predate these columns.
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "assigned_agent_id" TEXT;
-- Per-record privacy. Defined here as well as in the tasks module's schema.sql
-- because this file re-runs on EVERY boot while the module's schema only runs
-- when the module is enabled — so the two policy sets must state the same
-- predicate or boot silently reverts the module's privacy rules.
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "is_private" BOOLEAN DEFAULT FALSE;
ALTER TABLE "tasks" ENABLE ROW LEVEL SECURITY;
-- Shared table with per-record privacy: masked (is_private) rows are only
-- visible/mutable by their owner. Enforced by Postgres on the app role; the
-- API applies the same predicate explicitly for the privileged-role fallback.
-- Keep in lockstep with modules-core/tasks/database/schema.sql.
DROP POLICY IF EXISTS "tasks_rls_select" ON "tasks";
CREATE POLICY "tasks_rls_select" ON "tasks" FOR SELECT TO public
  USING ((SELECT app.can_access_shared()) AND (is_private IS NOT TRUE OR user_id::text = (SELECT current_setting('app.current_user_id', true))));
DROP POLICY IF EXISTS "tasks_rls_insert" ON "tasks";
CREATE POLICY "tasks_rls_insert" ON "tasks" FOR INSERT TO public
  WITH CHECK (user_id::text = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "tasks_rls_update" ON "tasks";
CREATE POLICY "tasks_rls_update" ON "tasks" FOR UPDATE TO public
  USING ((SELECT app.can_access_shared()) AND (is_private IS NOT TRUE OR user_id::text = (SELECT current_setting('app.current_user_id', true))))
  WITH CHECK ((SELECT app.can_access_shared()) AND (is_private IS NOT TRUE OR user_id::text = (SELECT current_setting('app.current_user_id', true))));
DROP POLICY IF EXISTS "tasks_rls_delete" ON "tasks";
CREATE POLICY "tasks_rls_delete" ON "tasks" FOR DELETE TO public
  USING ((SELECT app.can_access_shared()) AND (is_private IS NOT TRUE OR user_id::text = (SELECT current_setting('app.current_user_id', true))));

-- Shared table: user_id may never be reassigned (see app.prevent_user_id_reassignment
-- in lib/db/setup.sql — inert until the app pool sets app.enforced).
DROP TRIGGER IF EXISTS tasks_user_id_immutable ON "tasks";
CREATE TRIGGER tasks_user_id_immutable
  BEFORE UPDATE ON "tasks"
  FOR EACH ROW
  WHEN (OLD.user_id IS DISTINCT FROM NEW.user_id)
  EXECUTE FUNCTION app.prevent_user_id_reassignment();

-- Table: quotes
CREATE TABLE IF NOT EXISTS "quotes" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" TEXT NOT NULL,
  "quote" TEXT NOT NULL,
  "author" TEXT,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("id")
);
ALTER TABLE "quotes" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "quotes_rls_select" ON "quotes";
CREATE POLICY "quotes_rls_select" ON "quotes" FOR SELECT TO public
  USING ((SELECT app.can_access_shared()));
DROP POLICY IF EXISTS "quotes_rls_insert" ON "quotes";
CREATE POLICY "quotes_rls_insert" ON "quotes" FOR INSERT TO public
  WITH CHECK (user_id::text = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "quotes_rls_update" ON "quotes";
CREATE POLICY "quotes_rls_update" ON "quotes" FOR UPDATE TO public
  USING ((SELECT app.can_access_shared()))
  WITH CHECK ((SELECT app.can_access_shared()));
DROP POLICY IF EXISTS "quotes_rls_delete" ON "quotes";
CREATE POLICY "quotes_rls_delete" ON "quotes" FOR DELETE TO public
  USING ((SELECT app.can_access_shared()));

-- Shared table: user_id may never be reassigned (see app.prevent_user_id_reassignment
-- in lib/db/setup.sql — inert until the app pool sets app.enforced).
DROP TRIGGER IF EXISTS quotes_user_id_immutable ON "quotes";
CREATE TRIGGER quotes_user_id_immutable
  BEFORE UPDATE ON "quotes"
  FOR EACH ROW
  WHEN (OLD.user_id IS DISTINCT FROM NEW.user_id)
  EXECUTE FUNCTION app.prevent_user_id_reassignment();

-- Table: music_playlist
CREATE TABLE IF NOT EXISTS "music_playlist" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" TEXT NOT NULL,
  "youtube_video_id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "position" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("id")
);
ALTER TABLE "music_playlist" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "music_playlist_rls_select" ON "music_playlist";
CREATE POLICY "music_playlist_rls_select" ON "music_playlist" FOR SELECT TO public
  USING (user_id = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "music_playlist_rls_insert" ON "music_playlist";
CREATE POLICY "music_playlist_rls_insert" ON "music_playlist" FOR INSERT TO public
  WITH CHECK (user_id = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "music_playlist_rls_update" ON "music_playlist";
CREATE POLICY "music_playlist_rls_update" ON "music_playlist" FOR UPDATE TO public
  USING (user_id = (SELECT current_setting('app.current_user_id', true)))
  WITH CHECK (user_id = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "music_playlist_rls_delete" ON "music_playlist";
CREATE POLICY "music_playlist_rls_delete" ON "music_playlist" FOR DELETE TO public
  USING (user_id = (SELECT current_setting('app.current_user_id', true)));

-- Table: notepad
CREATE TABLE IF NOT EXISTS "notepad" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" TEXT NOT NULL,
  "content" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("id"),
  CONSTRAINT "notepad_user_id_key" UNIQUE ("user_id")
);
ALTER TABLE "notepad" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "notepad_rls_select" ON "notepad";
CREATE POLICY "notepad_rls_select" ON "notepad" FOR SELECT TO public
  USING (user_id::text = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "notepad_rls_insert" ON "notepad";
CREATE POLICY "notepad_rls_insert" ON "notepad" FOR INSERT TO public
  WITH CHECK (user_id::text = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "notepad_rls_update" ON "notepad";
CREATE POLICY "notepad_rls_update" ON "notepad" FOR UPDATE TO public
  USING (user_id::text = (SELECT current_setting('app.current_user_id', true)))
  WITH CHECK (user_id::text = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "notepad_rls_delete" ON "notepad";
CREATE POLICY "notepad_rls_delete" ON "notepad" FOR DELETE TO public
  USING (user_id::text = (SELECT current_setting('app.current_user_id', true)));

-- Table: notepad_revisions
CREATE TABLE IF NOT EXISTS "notepad_revisions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" TEXT NOT NULL,
  "content" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "revision_number" INTEGER NOT NULL,
  PRIMARY KEY ("id")
);
ALTER TABLE "notepad_revisions" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "notepad_revisions_rls_select" ON "notepad_revisions";
CREATE POLICY "notepad_revisions_rls_select" ON "notepad_revisions" FOR SELECT TO public
  USING (user_id::text = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "notepad_revisions_rls_insert" ON "notepad_revisions";
CREATE POLICY "notepad_revisions_rls_insert" ON "notepad_revisions" FOR INSERT TO public
  WITH CHECK (user_id::text = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "notepad_revisions_rls_update" ON "notepad_revisions";
CREATE POLICY "notepad_revisions_rls_update" ON "notepad_revisions" FOR UPDATE TO public
  USING (user_id::text = (SELECT current_setting('app.current_user_id', true)))
  WITH CHECK (user_id::text = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "notepad_revisions_rls_delete" ON "notepad_revisions";
CREATE POLICY "notepad_revisions_rls_delete" ON "notepad_revisions" FOR DELETE TO public
  USING (user_id::text = (SELECT current_setting('app.current_user_id', true)));

-- Table: brainstorm_boards
CREATE TABLE IF NOT EXISTS "brainstorm_boards" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" TEXT NOT NULL REFERENCES public."user"("id") ON DELETE CASCADE,
  "name" VARCHAR(200) NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("id")
);
ALTER TABLE "brainstorm_boards" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "brainstorm_boards_rls_select" ON "brainstorm_boards";
CREATE POLICY "brainstorm_boards_rls_select" ON "brainstorm_boards" FOR SELECT TO public
  USING ((SELECT app.can_access_shared()));
DROP POLICY IF EXISTS "brainstorm_boards_rls_insert" ON "brainstorm_boards";
CREATE POLICY "brainstorm_boards_rls_insert" ON "brainstorm_boards" FOR INSERT TO public
  WITH CHECK (user_id::text = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "brainstorm_boards_rls_update" ON "brainstorm_boards";
CREATE POLICY "brainstorm_boards_rls_update" ON "brainstorm_boards" FOR UPDATE TO public
  USING ((SELECT app.can_access_shared()))
  WITH CHECK ((SELECT app.can_access_shared()));
DROP POLICY IF EXISTS "brainstorm_boards_rls_delete" ON "brainstorm_boards";
CREATE POLICY "brainstorm_boards_rls_delete" ON "brainstorm_boards" FOR DELETE TO public
  USING ((SELECT app.can_access_shared()));

-- Shared table: user_id may never be reassigned (see app.prevent_user_id_reassignment
-- in lib/db/setup.sql — inert until the app pool sets app.enforced).
DROP TRIGGER IF EXISTS brainstorm_boards_user_id_immutable ON "brainstorm_boards";
CREATE TRIGGER brainstorm_boards_user_id_immutable
  BEFORE UPDATE ON "brainstorm_boards"
  FOR EACH ROW
  WHEN (OLD.user_id IS DISTINCT FROM NEW.user_id)
  EXECUTE FUNCTION app.prevent_user_id_reassignment();

-- Table: brainstorm_nodes
CREATE TABLE IF NOT EXISTS "brainstorm_nodes" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "board_id" UUID NOT NULL REFERENCES "brainstorm_boards"("id") ON DELETE CASCADE,
  "user_id" TEXT NOT NULL REFERENCES public."user"("id") ON DELETE CASCADE,
  "text" TEXT NOT NULL DEFAULT '',
  "x" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "y" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "color" VARCHAR(32) NOT NULL DEFAULT 'slate',
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("id")
);
ALTER TABLE "brainstorm_nodes" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "brainstorm_nodes_rls_select" ON "brainstorm_nodes";
CREATE POLICY "brainstorm_nodes_rls_select" ON "brainstorm_nodes" FOR SELECT TO public
  USING ((SELECT app.can_access_shared()));
DROP POLICY IF EXISTS "brainstorm_nodes_rls_insert" ON "brainstorm_nodes";
CREATE POLICY "brainstorm_nodes_rls_insert" ON "brainstorm_nodes" FOR INSERT TO public
  WITH CHECK (user_id::text = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "brainstorm_nodes_rls_update" ON "brainstorm_nodes";
CREATE POLICY "brainstorm_nodes_rls_update" ON "brainstorm_nodes" FOR UPDATE TO public
  USING ((SELECT app.can_access_shared()))
  WITH CHECK ((SELECT app.can_access_shared()));
DROP POLICY IF EXISTS "brainstorm_nodes_rls_delete" ON "brainstorm_nodes";
CREATE POLICY "brainstorm_nodes_rls_delete" ON "brainstorm_nodes" FOR DELETE TO public
  USING ((SELECT app.can_access_shared()));

-- Shared table: user_id may never be reassigned (see app.prevent_user_id_reassignment
-- in lib/db/setup.sql — inert until the app pool sets app.enforced).
DROP TRIGGER IF EXISTS brainstorm_nodes_user_id_immutable ON "brainstorm_nodes";
CREATE TRIGGER brainstorm_nodes_user_id_immutable
  BEFORE UPDATE ON "brainstorm_nodes"
  FOR EACH ROW
  WHEN (OLD.user_id IS DISTINCT FROM NEW.user_id)
  EXECUTE FUNCTION app.prevent_user_id_reassignment();

-- Table: brainstorm_edges
CREATE TABLE IF NOT EXISTS "brainstorm_edges" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "board_id" UUID NOT NULL REFERENCES "brainstorm_boards"("id") ON DELETE CASCADE,
  "user_id" TEXT NOT NULL REFERENCES public."user"("id") ON DELETE CASCADE,
  "source_node_id" UUID NOT NULL REFERENCES "brainstorm_nodes"("id") ON DELETE CASCADE,
  "target_node_id" UUID NOT NULL REFERENCES "brainstorm_nodes"("id") ON DELETE CASCADE,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("id"),
  CONSTRAINT "brainstorm_edges_no_self_loop" CHECK (source_node_id <> target_node_id),
  CONSTRAINT "brainstorm_edges_unique_pair" UNIQUE (board_id, source_node_id, target_node_id)
);
ALTER TABLE "brainstorm_edges" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "brainstorm_edges_rls_select" ON "brainstorm_edges";
CREATE POLICY "brainstorm_edges_rls_select" ON "brainstorm_edges" FOR SELECT TO public
  USING ((SELECT app.can_access_shared()));
DROP POLICY IF EXISTS "brainstorm_edges_rls_insert" ON "brainstorm_edges";
CREATE POLICY "brainstorm_edges_rls_insert" ON "brainstorm_edges" FOR INSERT TO public
  WITH CHECK (user_id::text = (SELECT current_setting('app.current_user_id', true)));
DROP POLICY IF EXISTS "brainstorm_edges_rls_update" ON "brainstorm_edges";
CREATE POLICY "brainstorm_edges_rls_update" ON "brainstorm_edges" FOR UPDATE TO public
  USING ((SELECT app.can_access_shared()))
  WITH CHECK ((SELECT app.can_access_shared()));
DROP POLICY IF EXISTS "brainstorm_edges_rls_delete" ON "brainstorm_edges";
CREATE POLICY "brainstorm_edges_rls_delete" ON "brainstorm_edges" FOR DELETE TO public
  USING ((SELECT app.can_access_shared()));

-- Shared table: user_id may never be reassigned (see app.prevent_user_id_reassignment
-- in lib/db/setup.sql — inert until the app pool sets app.enforced).
DROP TRIGGER IF EXISTS brainstorm_edges_user_id_immutable ON "brainstorm_edges";
CREATE TRIGGER brainstorm_edges_user_id_immutable
  BEFORE UPDATE ON "brainstorm_edges"
  FOR EACH ROW
  WHEN (OLD.user_id IS DISTINCT FROM NEW.user_id)
  EXECUTE FUNCTION app.prevent_user_id_reassignment();

-- ================================================================
-- ARI INSTANCE (per-install identity for usage telemetry)
-- ================================================================

CREATE TABLE IF NOT EXISTS "ari_instance" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "telemetry_enabled" BOOLEAN NOT NULL DEFAULT TRUE,
  "first_signin_pinged" BOOLEAN NOT NULL DEFAULT FALSE,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("id")
);

ALTER TABLE "ari_instance" ADD COLUMN IF NOT EXISTS "first_signin_pinged" BOOLEAN NOT NULL DEFAULT FALSE;
-- Daily usage heartbeat (lib/telemetry/heartbeat.ts): when this install last
-- claimed its "ari_active" ping. NULL means one is due.
ALTER TABLE "ari_instance" ADD COLUMN IF NOT EXISTS "last_heartbeat_at" TIMESTAMPTZ;
-- DB-level RLS enforcement (Phase 2): the non-BYPASSRLS app role's password,
-- AES-encrypted with the key derived from BETTER_AUTH_SECRET (same scheme as
-- stored API keys), plus the last rotation stamp that guards against two
-- deployments with different secrets rotating each other's password. Written
-- by lib/db/app-role.ts on the privileged pool; this table is deny-all under
-- RLS so the app role itself can never read it.
ALTER TABLE "ari_instance" ADD COLUMN IF NOT EXISTS "app_role_secret" TEXT;
ALTER TABLE "ari_instance" ADD COLUMN IF NOT EXISTS "app_role_secret_rotated_at" TIMESTAMPTZ;

INSERT INTO "ari_instance" ("telemetry_enabled")
SELECT TRUE
WHERE NOT EXISTS (SELECT 1 FROM "ari_instance");

ALTER TABLE "ari_instance" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "ari_instance_rls_deny" ON "ari_instance";
CREATE POLICY "ari_instance_rls_deny" ON "ari_instance" FOR ALL TO public USING (false);

-- ================================================================
-- ONE-SHOT SCHEMA FIXUPS
-- ================================================================
-- ari_instance.schema_fixups tracks which one-time data fixups have run on
-- this install. Each fixup gates on a key (e.g. "hash_cleanup_v1"). After
-- it runs, the key is set, and subsequent boots skip the block. Add new
-- fixups with new keys (hash_cleanup_v2, etc.) — never re-use a key.

ALTER TABLE "ari_instance"
  ADD COLUMN IF NOT EXISTS "schema_fixups" JSONB NOT NULL DEFAULT '{}'::jsonb;

-- hash_cleanup_v1: a previous bug in installAndMark persisted the schema
-- install hash even when the install transaction rolled back, leaving rows
-- with a "success" marker but missing columns (e.g. documents.storage_bucket).
-- Clear all stored hashes so the schema-gate re-fires on next module access;
-- schema.sql files are idempotent, so re-running them is safe and cheap.
DO $$
DECLARE
  inst_id UUID;
BEGIN
  SELECT id INTO inst_id FROM "ari_instance"
    ORDER BY created_at ASC LIMIT 1;
  IF inst_id IS NULL THEN
    RETURN;
  END IF;

  IF NOT (
    SELECT COALESCE(schema_fixups, '{}'::jsonb) ? 'hash_cleanup_v1'
    FROM "ari_instance" WHERE id = inst_id
  ) THEN
    UPDATE "module_settings"
       SET settings = COALESCE(settings, '{}'::jsonb) - '__schema_installed_hash'
     WHERE settings ? '__schema_installed_hash';

    UPDATE "ari_instance"
       SET schema_fixups =
             COALESCE(schema_fixups, '{}'::jsonb)
             || jsonb_build_object('hash_cleanup_v1', to_jsonb(NOW()))
     WHERE id = inst_id;
  END IF;
END $$;

-- ================================================================
-- INDEXES
-- ================================================================

CREATE INDEX IF NOT EXISTS idx_user_email ON "user"("email");
CREATE INDEX IF NOT EXISTS idx_session_token ON "session"("token");
CREATE INDEX IF NOT EXISTS idx_session_user_id ON "session"("userId");
CREATE INDEX IF NOT EXISTS idx_account_user_id ON "account"("userId");
CREATE INDEX IF NOT EXISTS idx_twoFactor_user_id ON "twoFactor"("userId");
CREATE INDEX IF NOT EXISTS idx_user_preferences_user_id ON "user_preferences"("user_id");
CREATE INDEX IF NOT EXISTS idx_module_settings_user_id ON "module_settings"("user_id");
CREATE INDEX IF NOT EXISTS idx_module_settings_module_id ON "module_settings"("module_id");
CREATE INDEX IF NOT EXISTS idx_module_migrations_module_id ON "module_migrations"("module_id");
CREATE INDEX IF NOT EXISTS idx_api_keys_key_hash ON "api_keys"("key_hash");
CREATE INDEX IF NOT EXISTS idx_api_keys_user_id ON "api_keys"("user_id");
CREATE INDEX IF NOT EXISTS idx_api_key_usage_logs_key_created ON "api_key_usage_logs"("api_key_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS idx_api_key_usage_logs_user_id ON "api_key_usage_logs"("user_id");
-- Serves the per-user retention prune (lib/api-log-retention.ts):
-- DELETE ... WHERE user_id = $1 AND created_at < $2. The (user_id) index above
-- is a redundant prefix of this one but is left in place — dropping an index is
-- a destructive change and needs its own decision.
CREATE INDEX IF NOT EXISTS idx_api_key_usage_logs_user_created ON "api_key_usage_logs"("user_id", "created_at");
CREATE INDEX IF NOT EXISTS idx_tasks_user_id ON "tasks"("user_id");
CREATE INDEX IF NOT EXISTS idx_tasks_user_id_completed ON "tasks"("user_id", "completed");
-- Drop legacy duplicate indexes (now defined in module schema.sql files)
DROP INDEX IF EXISTS idx_tasks_completed;
DROP INDEX IF EXISTS idx_tasks_order_index;
DROP INDEX IF EXISTS idx_tasks_created_at;
DROP INDEX IF EXISTS idx_quotes_user_id;
CREATE INDEX IF NOT EXISTS idx_music_playlist_user_id ON "music_playlist"("user_id");
CREATE INDEX IF NOT EXISTS idx_music_playlist_user_position ON "music_playlist"("user_id", "position" ASC);
CREATE INDEX IF NOT EXISTS idx_notepad_user_id ON "notepad"("user_id");
CREATE INDEX IF NOT EXISTS idx_notepad_revisions_user_id ON "notepad_revisions"("user_id");
CREATE INDEX IF NOT EXISTS idx_brainstorm_boards_user_id ON "brainstorm_boards"("user_id");
CREATE INDEX IF NOT EXISTS idx_brainstorm_boards_user_updated ON "brainstorm_boards"("user_id", "updated_at" DESC);
CREATE INDEX IF NOT EXISTS idx_brainstorm_nodes_board_id ON "brainstorm_nodes"("board_id");
CREATE INDEX IF NOT EXISTS idx_brainstorm_nodes_user_board ON "brainstorm_nodes"("user_id", "board_id");
CREATE INDEX IF NOT EXISTS idx_brainstorm_edges_board_id ON "brainstorm_edges"("board_id");
CREATE INDEX IF NOT EXISTS idx_brainstorm_edges_user_board ON "brainstorm_edges"("user_id", "board_id");
CREATE INDEX IF NOT EXISTS idx_brainstorm_edges_source ON "brainstorm_edges"("source_node_id");
CREATE INDEX IF NOT EXISTS idx_brainstorm_edges_target ON "brainstorm_edges"("target_node_id");

SET session_replication_role = 'origin';

COMMIT;

-- ================================================================
-- Backup System RPC Functions
-- ================================================================
-- These functions power the dynamic table discovery used by the
-- backup system at /settings > Backups. Defined OUTSIDE the
-- transaction above so they install on a fresh database without
-- depending on any application table.
-- ================================================================

-- Returns all user (public-schema) tables, excluding system/internal ones.
DROP FUNCTION IF EXISTS public.get_all_user_tables();
CREATE OR REPLACE FUNCTION public.get_all_user_tables()
RETURNS TABLE(table_name text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
  SELECT t.table_name::text
  FROM information_schema.tables t
  WHERE t.table_schema = 'public'
    AND t.table_type = 'BASE TABLE'
    -- Keep in sync with EXCLUDED_TABLES in lib/backup/constants.ts
    -- (enforced by tests/unit/lib/backup/constants.test.ts).
    -- PostGIS/system tables, plus append-only telemetry that would otherwise
    -- dominate backup size without carrying user content.
    AND t.table_name NOT IN (
      'spatial_ref_sys',
      'schema_migrations',
      'pg_stat_statements',
      'geography_columns',
      'geometry_columns',
      'activity_log',
      'api_key_usage_logs'
    )
  ORDER BY t.table_name;
$$;

-- Callable only by the owner (the privileged DATABASE_URL role): EXECUTE is
-- revoked from PUBLIC and, where they exist (Supabase), from the PostgREST
-- roles anon/authenticated, which Supabase's default privileges would
-- otherwise grant on every new public function. A SECURITY DEFINER function
-- over information_schema is a table-name / row-count oracle for anyone who
-- can call it. Re-run every boot because the DROP FUNCTION above resets the
-- ACL. Phase 2 of DB-level RLS enforcement also revokes it from ari_app.
REVOKE ALL ON FUNCTION public.get_all_user_tables() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.get_all_user_tables() FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.get_all_user_tables() FROM authenticated;
  END IF;
END $$;

-- Returns column metadata for every public-schema table in one call.
DROP FUNCTION IF EXISTS public.get_all_table_columns();
CREATE OR REPLACE FUNCTION public.get_all_table_columns()
RETURNS TABLE(
  table_name text,
  column_name text,
  data_type text,
  is_nullable text,
  column_default text,
  character_maximum_length integer,
  ordinal_position integer
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
  SELECT
    c.table_name::text,
    c.column_name::text,
    c.data_type::text,
    c.is_nullable::text,
    c.column_default::text,
    c.character_maximum_length::integer,
    c.ordinal_position::integer
  FROM information_schema.columns c
  JOIN information_schema.tables t
    ON t.table_schema = c.table_schema
   AND t.table_name = c.table_name
  WHERE c.table_schema = 'public'
    AND t.table_type = 'BASE TABLE'
  ORDER BY c.table_name, c.ordinal_position;
$$;

-- Owner-only, same reasoning as get_all_user_tables() above.
REVOKE ALL ON FUNCTION public.get_all_table_columns() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.get_all_table_columns() FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.get_all_table_columns() FROM authenticated;
  END IF;
END $$;

-- Returns approximate row counts for every public-schema table.
DROP FUNCTION IF EXISTS public.get_table_row_counts();
CREATE OR REPLACE FUNCTION public.get_table_row_counts()
RETURNS TABLE(table_name text, row_count bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  rec record;
  cnt bigint;
BEGIN
  FOR rec IN
    SELECT t.table_name
    FROM information_schema.tables t
    WHERE t.table_schema = 'public'
      AND t.table_type = 'BASE TABLE'
  LOOP
    EXECUTE format('SELECT COUNT(*) FROM public.%I', rec.table_name) INTO cnt;
    table_name := rec.table_name;
    row_count := cnt;
    RETURN NEXT;
  END LOOP;
END;
$$;

-- Owner-only, same reasoning as get_all_user_tables() above.
REVOKE ALL ON FUNCTION public.get_table_row_counts() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.get_table_row_counts() FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.get_table_row_counts() FROM authenticated;
  END IF;
END $$;

-- exec_sql (an arbitrary-SQL SECURITY DEFINER helper once used by backup
-- discovery) has no callers anywhere in the codebase — the backup routes
-- query the catalogs directly through the pool. Drop it from existing
-- installs: an uncalled arbitrary-SQL definer function is pure attack
-- surface.
DROP FUNCTION IF EXISTS public.exec_sql(text);
