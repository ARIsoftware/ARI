# ARI Application - Claude Memory & Setup Documentation

This documentation reflects the current state of the ARI application, including Better Auth authentication and the module system.

## Overview
ARI is a Next.js 16 (React 19) application using Better Auth for authentication and PostgreSQL for database operations. The database can run as plain local Postgres, local Supabase, or Supabase Cloud — selected at install time via `ARI_DB_MODE` in `.env.local`. Authentication is always Better Auth regardless of which database mode is active; Supabase Auth is never used.

## Tech Stack
- **Framework**: Next.js 16 with React 19
- **Authentication**: Better Auth (email/password with Argon2 hashing)
- **Database**: PostgreSQL — plain local Postgres, local Supabase, or Supabase Cloud (with application-level security via `withRLS()`)
- **ORM**: Drizzle ORM (with RLS support via `withRLS()`)
- **Data Fetching**: TanStack Query (React Query) for client-side data fetching with optimistic updates
- **Styling**: Tailwind CSS + Shadcn/ui components
- **Font**: DM Sans
- **Testing**: Vitest with V8 coverage (centralized unit tests in `/tests/unit`, ratcheted coverage thresholds)
- **Linting/Formatting**: ESLint (native flat config) + Prettier
- **Deployment**: Vercel-ready

## Authentication Architecture

### Better Auth Integration
The app uses Better Auth for authentication with the following components:

#### 1. Authentication Flow
- **Sign In/Up**: Custom forms at `/sign-in` using Better Auth
- **Session Management**: Handled by Better Auth with secure HTTP-only cookies
- **Protected Routes**: Middleware validates sessions before allowing access
- **Password Hashing**: Argon2id (winner of Password Hashing Competition)
- **Rate Limiting**: Built-in protection against brute force attacks

#### 2. Key Authentication Files

##### `/lib/auth.ts`
Server-side Better Auth configuration:
```typescript
import { betterAuth } from "better-auth"
import { nextCookies } from "better-auth/next-js"

export const auth = betterAuth({
  database: pool,
  emailAndPassword: {
    enabled: true,
    password: { minLength: 18, hash: argon2Hash, verify: argon2Verify }
  },
  user: {
    additionalFields: {
      firstName: { type: "string", required: false },
      lastName: { type: "string", required: false },
    }
  },
  rateLimit: {
    enabled: true, window: 60, max: 30,
    customRules: {
      "/sign-in/*": { window: 300, max: 5 },
      "/sign-up/*": { window: 300, max: 3 },
      "/two-factor/verify-totp": { window: 60, max: 5 },
      "/get-session": { window: 60, max: 500 },
    }
  },
  plugins: [nextCookies()]
})
```

##### `/lib/auth-client.ts`
Client-side auth for React components:
```typescript
import { createAuthClient } from "better-auth/react"
export const authClient = createAuthClient({})
```

##### `/lib/auth-helpers.ts`
API route helper that provides backward-compatible interface:
```typescript
export async function getAuthenticatedUser() {
  // Returns: { user, session, withRLS }
}
```

##### `/components/providers.tsx`
- Global context provider using `authClient.useSession()`
- Exposes `useAuth()` hook for accessing auth context (user, session, isLoading)
- Note: Does NOT provide direct database access - use API routes instead

##### `/proxy.ts`
- Protects routes requiring authentication via `auth.api.getSession()`
- Redirects unauthenticated users to `/sign-in`
- Sets security headers (CSP, HSTS, X-Frame-Options, etc.)

##### `/components/auth/auth-form.tsx`
- Reusable authentication form component
- Uses `authClient.signIn.email()` for sign-in
- Email/password authentication only (sign-ups can be disabled)

##### `/app/api/auth/[...all]/route.ts`
- Better Auth API handler for all auth endpoints
- Handles sign-in, sign-out, session management

### Users, Roles & Permissions (multi-user)

- Roles: `admin` | `user`, stored on the Better Auth `user` table (`role`, `permissions` JSONB, `disabled` columns). The **first account is automatically an admin** — an idempotent backfill in `lib/db/setup.sql` promotes the earliest-created user whenever no admin exists (runs on every boot; covers upgrades from single-user installs and restored old backups).
- **Admins implicitly hold every permission** (stored grants ignored). Users resolve each key from `permissions` JSONB with per-key defaults in `lib/permissions.ts`: `manage_users`, `manage_admins` (off by default), `manage_modules`, `access_settings` (on by default), `generate_api_keys` (off). Missing key = default, so adding a new permission needs no migration.
- `getAuthenticatedUser()` returns `user.role` and `user.permissions` (effective), **always read fresh from the DB row** — never check permissions from the cookie-cached session. Disabled accounts fail auth entirely (sessions rejected, API keys stop working, sign-in blocked via session-create hook).
- Admin user CRUD is provided by the optional Users module (`ari-users`); core keeps `/api/users/me` (current account with effective permissions). Without the module, ARI is single-user — a Better Auth `user.create` hook in `lib/auth.ts` allows only the first account. Invariants enforced server-side by the module's API: the last active admin cannot be deleted/disabled/demoted; you cannot change your own role, disable or delete yourself; you can only grant permissions you hold yourself; creating/editing admins requires `manage_admins`.
- Gating new features: server-side use `requirePermission(user, 'key')` / `requireAdmin(user)` from `lib/api-helpers.ts` (return a 401/403 response or null), or the pure predicates `hasPermission` / `canManageRole` / `canViewUsers` from `lib/permissions.ts`; client-side use `useCurrentUser()` from `hooks/use-users.ts` (backed by `/api/users/me`) with the same `lib/permissions.ts` predicates. UI hiding is cosmetic — the API must always enforce.

#### Shared vs per-user data (multi-user data model)

ARI is a shared multi-user workspace. **Every content table is either per-user (private) or shared (collaborative)** — decide this when you create a module, and keep the RLS policy (`database/schema.sql`) and the API queries consistent.

- **Per-user (private) — the safe default.** Each user only sees their own rows (fitness, health, journal, notes; and all config/secrets — `module_settings`, `user_preferences`, `api_keys`, OAuth tokens). RLS: `USING (user_id = (SELECT current_setting('app.current_user_id', true)))`. **API must filter every SELECT/UPDATE/DELETE by `user_id = user.id`.**
- **Shared (collaborative).** All authenticated users read/write the same rows (tasks, contacts, quotes, brainstorm, documents, knowledge-manager, motivation). RLS SELECT/UPDATE/DELETE use `(SELECT app.can_access_shared())` (defined in `lib/db/setup.sql`; returns true for any authenticated context) and the table attaches the `app.prevent_user_id_reassignment()` trigger. **API must NOT filter reads/writes by `user_id`.**
- **Per-record privacy (shared tables only).** A shared table MAY carry an `is_private BOOLEAN DEFAULT FALSE` column letting a record's owner carve it out of the shared view (tasks has this; see `modules-core/tasks/lib/task-query.ts` `visibleTo()`). Every read/write on such a table must AND in `(is_private IS NOT TRUE OR user_id = user.id)` — this is the ONLY user-based condition shared reads may carry; a bare `user_id = user.id` filter is still wrong (it hides teammates' shared rows). Only the record's owner may flip `is_private`, and paths that miss a masked record must 404 (never 403 — that reveals the record exists).
- **INSERT stamps `user_id = user.id` (the owner) in both models.**
- **Both layers enforce the rule — keep the API filter AND get the policy right.** Request-path queries (`withRLS`/`withUserContext`) run as the non-BYPASSRLS `ari_app` role, so Postgres evaluates every policy; the explicit API filter stays mandatory because ARI falls back to the privileged role whenever the app role is unavailable (kill switch, no `CREATEROLE`, connect failure). A per-user query missing its filter leaks other users' rows; a shared query keeping one hides shared rows (the `is_private` visibility predicate above is the one exception). See `docs/SECURITY.md` and the fully-commented `modules-core/module-template/database/schema.sql` + `api/data/route.ts` for the canonical patterns.
- **DB-level RLS enforcement (the `ari_app` role).** Provisioned at boot by `lib/db/app-role.ts` (password stored encrypted in `ari_instance`), used by `lib/db/app-pool.ts`, selected inside `withUserContext()` at connection time only. Kill switch: `ARI_DISABLE_RLS_ENFORCEMENT=1` (also disables the ownership trigger). `/health` → RLS tab shows the real state. Rules that `pnpm test` enforces: policies use `current_setting('app.…', true)` wrapped as `(SELECT …)`, spell out `WITH CHECK` on UPDATE, index `user_id`, attach the ownership trigger on shared tables, follow `SECURITY DEFINER` with `REVOKE ALL … FROM PUBLIC` (`tests/unit/lib/db/policy-contract.test.ts`); and **never read a deny-all table (`user`, `session`, `account`, `verification`, `twoFactor`, `ari_instance`, admin-only `activity_log`) through `withRLS`** — on the app role that returns no rows silently; use `withAdminDb` after your own authorization check (`tests/unit/route-security-scan.test.ts`). Grants for new module tables are automatic (`ALTER DEFAULT PRIVILEGES`); never write `GRANT`/`OWNER TO` in module SQL.
- Module enable/disable is per-user (`module_settings`); shared modules present per-user *views* over the same shared data. Cross-user file serving (`/api/storage/serve`) is allowed only for buckets in `SHARED_STORAGE_BUCKETS`.

## Database Schema

### Database Modes

ARI supports three Postgres backends, all using the same schema and the same Drizzle pool. The mode is set via `ARI_DB_MODE` in `.env.local`:

| `ARI_DB_MODE` | Backend | Notes |
|---|---|---|
| `postgres` | Plain local PostgreSQL | Default. No Docker required. |
| `supabaselocal` | Local Supabase stack | Requires Docker; managed by `./ari start`. |
| `supabasecloud` | Supabase.com hosted project | User configures in `/welcome`. |

The single source of truth for mode detection is `getDbMode()` in `lib/db/mode.ts`. There is also `isSupabaseMode()` for the common "either Supabase variant" check. **Use these helpers** in any new conditional logic instead of inspecting env vars directly.

For installs that predate `ARI_DB_MODE`, mode is inferred from `NEXT_PUBLIC_SUPABASE_URL`. Supabase Auth is **never** used — Better Auth handles all auth in every mode.

### Main Tables

All table definitions are centralized in `/lib/db/schema/schema.ts` using Drizzle ORM. Key tables include:

- **`tasks`**: Task management with priority scoring
- **`fitness_database`**: Daily fitness tracking
- **`contacts`**: Contact management
- **`northstar`**: Goal tracking
- **`journal`**: Journal entries
- **`hyrox_workouts`**, **`hyrox_workout_stations`**, **`hyrox_station_records`**: HYROX training
- **`shipments`**: Shipment tracking
- **`quotes`**: Quotes collection
- **`major_projects`**: Project tracking
- **`motivation_content`**: Motivation board content
- **`documents`**, **`document_folders`**, **`document_tags`**, **`document_tag_assignments`**: Document management
- **`travel`**, **`travel_activities`**, **`travel_flights`**: Travel planning
- **`gratitude_entries`**: Gratitude journal
- **`contribution_graph`**: Activity contribution tracking
- **`mail_stream_events`**, **`mail_stream_settings`**: Mail stream module
- **`memento_settings`**, **`memento_milestones`**, **`memento_eras`**: Life timeline
- **`ari_launch_entries`**: ARI Launch module
- **`module_settings`**: Per-user module preferences (JSONB)
- **`module_migrations`**: Module migration tracking
- **`user_preferences`**: User settings
- **`user`**, **`session`**, **`account`**, **`verification`**: Better Auth system tables

### Security Implementation
User data isolation is enforced at the application level using Drizzle ORM with RLS:

#### Using `withRLS()` for Database Operations
```typescript
const { user, withRLS } = await getAuthenticatedUser()
if (!user || !withRLS) return unauthorized()

// SELECT - RLS filters automatically by user_id
const tasks = await withRLS((db) =>
  db.select().from(tasks).orderBy(desc(tasks.createdAt))
)

// INSERT - must set user_id explicitly (RLS validates but doesn't auto-populate)
const newTask = await withRLS((db) =>
  db.insert(tasks).values({ title: 'New', user_id: user.id })
)
```

### SQL Development Tips

#### Writing Sample Data SQL
For sample data or seed scripts that need a `user_id`, query the Better Auth `user` table:

```sql
DO $$
DECLARE
  my_user_id TEXT;
  my_collection_id UUID;
BEGIN
  -- Get user ID from Better Auth user table
  SELECT id INTO my_user_id FROM public."user" LIMIT 1;

  -- Use RETURNING INTO to capture generated IDs for foreign keys
  INSERT INTO collections (user_id, name)
  VALUES (my_user_id, 'My Collection')
  RETURNING id INTO my_collection_id;

  -- Now use both IDs
  INSERT INTO items (user_id, collection_id, title)
  VALUES (my_user_id, my_collection_id, 'My Item');
END $$;
```

**Key patterns:**
- Use PL/pgSQL `DO $$ ... END $$` blocks for multi-step inserts
- `RETURNING id INTO variable` captures auto-generated UUIDs
- Query `public."user"` (Better Auth table) to get user IDs for sample data

### Database Schema Changes

The local ARI schema lives in `lib/db/setup.sql`. This file:

- Is the **single source of truth** for ARI's database schema.
- Is **auto-applied on every Next.js boot** via `instrumentation.ts` → `lib/db/ensure-schema.ts`.
- Therefore: any schema change you add here rolls out to existing installs on their next start. No manual migration step required.

**Rules when editing `setup.sql`** — every statement must be safe to run repeatedly:

- `CREATE TABLE IF NOT EXISTS` (not bare `CREATE TABLE`)
- `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` (not bare `ADD COLUMN`)
- `CREATE INDEX IF NOT EXISTS` (not bare `CREATE INDEX`)
- `CREATE OR REPLACE FUNCTION` (not bare `CREATE FUNCTION`)
- For policies: `DROP POLICY IF EXISTS "name" ON "table"; CREATE POLICY ...;` (Postgres < 16 has no `CREATE POLICY IF NOT EXISTS`)
- For seed rows: `INSERT ... SELECT ... WHERE NOT EXISTS (...)`

Never write destructive changes (`DROP TABLE`, `DROP COLUMN`, etc.) directly. If a column must go, soft-deprecate first, then remove in a later release after confirming no readers remain.

After editing `setup.sql`, regenerate the TS export and commit both files together:

```bash
node scripts/generate-setup-sql.js
```

Module-specific schemas live in `modules-{core,custom}/<id>/database/schema.sql` and follow the same idempotency rule — they auto-apply when the module is enabled.

## Application Features

### Core Features

#### Task Management
- Create, edit, delete tasks
- Advanced priority scoring system with radar chart visualization
- Task prioritization based on Impact, Severity, Timeliness, Effort, and Strategic Fit (1-5 scale)
- Bulk operations support
- Real-time updates

#### Fitness Tracking
- Daily fitness tasks
- HYROX training module
- Progress tracking and analytics
- Performance statistics dashboard

#### Contact Management
- Add and manage contacts
- Contact categorization
- Quick contact actions

#### Northstar Goals
- Goal setting and tracking
- Progress visualization
- Milestone management

#### AI Assistant
- ChatGPT-powered conversational interface
- Located at `/assist` route
- Real-time streaming responses
- Clean, minimal chat UI with user/assistant message distinction

#### ARI File Storage System
- Central file storage with authenticated API endpoints
- Upload: `POST /api/storage/upload` (FormData with `bucket` and `file`)
- Serve: `GET /api/storage/serve/{bucket}/{filename}` (streams binary, auth required)
- List: `GET /api/storage/list?bucket={name}`
- Delete: `DELETE /api/storage/delete` (JSON body with `bucket` and `filename`)
- Files stored at `data/storage/{user_id}/{bucket}/` on local filesystem
- All endpoints require authentication — no public file URLs
- Storage provider abstraction in `/lib/storage/` (local filesystem, S3, R2, Supabase Storage S3)
- Storage provider configured via env vars (`ARI_STORAGE_PROVIDER` + `ARI_S3_*` / `ARI_R2_*` / `ARI_SUPABASE_S3_*`). Defaults to `filesystem` when unset.
- Settings → Storage tab is documentation-only; it shows the active provider and the env-var names. There is no DB-backed config and no save button.
- Modules can read `process.env.ARI_STORAGE_PROVIDER` directly for provider-aware logic; otherwise `getStorageProvider(readStorageConfig())` returns the right backend automatically.

#### Task Priority Radar System
- Interactive radar chart visualization showing task priorities
- 5-axis priority calculation: Impact, Severity, Timeliness, Effort, Strategic Fit
- Tasks closer to center = higher priority (lower calculated score)
- Color-coded by due date urgency (red=overdue, orange=soon, green=not urgent)
- Click-to-edit priority factors via modal interface
- Automatic priority score calculation using weighted Euclidean distance

### UI Components

#### Focus Timer System
- Global timer state using window object
- Integrated with TaskAnnouncement component
- Visual feedback in topbar (expands when active)
- Time options: 5, 10, 20, 30 minutes
- Completion notification: "FOCUS TIME COMPLETE 💪"

#### Exercise Reminder System
- Hourly reminders at :50 and :51 minutes
- Modal popup with exercise prompt
- Dark blue background (#091a32)
- Dismissible only via "DONE" button

#### User Profile Dropdown
- Custom profile management UI
- Update user information
- Change password functionality
- Sign out option
- Located in sidebar footer

#### Keyboard Shortcuts
| Shortcut | Action |
|----------|--------|
| `Cmd+K` | Open command palette |
| `Cmd+B` | Toggle sidebar visibility |
| `Cmd+D` | Enter drag-and-drop mode for sidebar reordering |

#### Sidebar Module Reordering
- Press `Cmd+D` to enter drag-and-drop mode
- Sidebar module groups display blue outlines with glow effect
- Main content fades to 10% opacity
- Top bar shows instruction text with X button to exit
- Drag entire groups to reorder them (modules within a group stay together)
- Click X to save order and exit
- Order is persisted per-user in `module_settings.settings.menuPriority`
- Uses `@dnd-kit` (`@dnd-kit/core`, `@dnd-kit/sortable`, `@dnd-kit/utilities`) for drag-and-drop

#### Sidebar View Settings
- Go to Settings > Themes > Sidebar section
- **Default**: Shows group labels (Overview, Dashboard, Todo, etc.)
- **Compressed**: Hides group labels for a more compact sidebar
- **Mini**: Icon-only rail (`3.25rem`) that expands to the full `16rem` on hover (150ms
  hover-intent delay in, 120ms out) or on keyboard focus, pushing the page content across
  with it. Everything after a row's leading icon — labels, chevrons, any submenu group
  label — is faded out while collapsed via the `.mini-sidebar` rules in `app/globals.css`
  (scoped by class, so module-owned submenu components are covered too); the main nav
  omits group labels entirely, like Compressed. Module submenus render in the rail exactly
  as in Default. Falls back to the normal rendering on mobile, on touch-only devices
  (`hooks/use-can-hover.ts` — no hover means no way to reveal the labels), and in drag mode
  (`Cmd+D`), where full-width groups are needed.

## File Structure

### Key Directories
```
/app                    # Next.js app router pages
  /sign-in             # Authentication
  /profile             # User profile
  /settings            # App settings
  /api                 # API routes
    /auth/[...all]     # Better Auth handler
    /modules/[module]  # Module API router
    /backup            # Backup export/import/verify

/components            # React components
  /ui                  # Shadcn/ui components
  /auth                # Authentication components
  /providers.tsx       # Global providers (useAuth hook)
  /app-sidebar.tsx     # Main navigation
  /query-provider.tsx  # TanStack Query provider

/lib                   # Utilities and helpers
  /auth.ts             # Better Auth server configuration
  /auth-client.ts      # Better Auth client for React
  /auth-helpers.ts     # getAuthenticatedUser() helper
  /db/schema/          # Drizzle ORM schema (auto-generated barrel + core)
    core-schema.ts     # Hand-maintained: auth, system, shared tables
    core-relations.ts  # Hand-maintained: auth relations
    schema.ts          # AUTO-GENERATED barrel re-exporting core + module schemas
    relations.ts       # AUTO-GENERATED barrel re-exporting core + module relations
    index.ts           # Re-exports schema.ts + relations.ts
  /api-helpers.ts      # API validation helpers
  /hooks/              # TanStack Query hooks (use-tasks.ts, use-contacts.ts, etc.)
  /modules/            # Module system infrastructure
  /generated/          # Auto-generated module registry

/proxy.ts               # Route protection & security headers (Next 16 proxy convention)

/modules-core           # Core modules (self-contained features)
  /[module-id]/         # Each module folder
    module.json         # Module manifest (see /docs/MODULES.md)
    /app/page.tsx       # Module main page
    /api/               # Module API routes
    /components/        # Module components
    /hooks/             # Module-specific TanStack Query hooks
    /database/          # Database files
      schema.sql        # Idempotent SQL — auto-run on every module enable
      schema.ts         # Drizzle table definitions (auto-included in barrel)
      relations.ts      # Drizzle relations (optional, auto-included)
      uninstall.sql     # Manual-only teardown script — never auto-runs

/modules-custom         # User-created modules (same structure as modules-core)

/themes-core            # Built-in themes — one folder per theme id
  /[theme-id]/
    theme.json          # id, name, category, order, colors (HSL tokens)
    theme.css           # Optional CSS scoped to [data-theme="<id>"]
/themes-custom          # User themes (untracked; same-id folder overrides core)

/tests/unit             # Centralized Vitest unit tests — mirrors source paths
  /lib/                 # Tests for root lib/** (e.g. auth-helpers.test.ts)
  /modules-core/        # Tests for core modules' lib/** code

vitest.config.ts        # Vitest + V8 coverage config (scope + ratcheted thresholds)
eslint.config.mjs       # ESLint native flat config
.prettierrc.json        # Prettier style config (.prettierignore excludes Markdown)
.github/workflows/ci.yml # CI: typecheck, lint (report-only), tests + coverage, build
```

### Module Top Bar Icons

Modules can add quick access icons to the global top navigation bar by configuring `topBarIcon` in their `module.json`:

```json
{
  "topBarIcon": {
    "icon": "CheckSquare",
    "route": "/tasks",
    "tooltip": "Open Tasks"
  }
}
```

Modules can declare runtime npm packages in `module.json` under `npmDependencies` (same shape as `package.json` `dependencies`). When the user installs the module from `/modules`, the install API auto-runs `pnpm add` for them locally (or, on Vercel and Cloudflare, merges them into the root `package.json` read from the GitHub branch — never the running deployment's older copy — and commits on top of that exact commit; installs in one server process take turns via `lib/modules/hosted-install-lock.ts`, and a commit refused because the branch moved asks the user to install again). Version conflicts with existing root deps abort the install safely. For modules added to `modules-custom/` by hand (not via `/modules`), `./ari start` syncs their `npmDependencies` into root `package.json` automatically before installing (conflicts warn, never block startup); `./ari fix-deps` runs the same sync explicitly. See `/docs/MODULES.md` for full behavior.

For full module documentation, see `/docs/MODULES.md`.

### Theme System (file-based)

Themes follow the same core/custom split as modules: built-ins live in
`themes-core/<id>/` (overwritten on upgrade — never edit), user themes in
`themes-custom/<id>/` (untracked, preserved on upgrade; a folder whose
`theme.json` `id` matches a core theme fully replaces it, CSS included). Each
theme is a `theme.json` (id, name, category, `order`, `colors` as `"H S% L%"`
HSL tokens per `ThemeColors` in `lib/theme/types.ts`, optional
`defaultFont`/`defaultFontSize`) plus an optional `theme.css` whose selectors
must be scoped to `[data-theme="<id>"]`.

`scripts/generate-theme-registry.js` (invoked by `pnpm generate-module-registry`,
so it runs on every dev boot, build, and CI) compiles everything into the
gitignored `lib/generated/theme-registry.ts` (the `THEME_PRESETS` array —
re-exported through `lib/theme/presets.ts`, which also keeps `getThemeById` and
`DEFAULT_THEME_ID`) and `lib/generated/theme-styles.css` (imported by
`app/layout.tsx` after `globals.css`). **Never change an existing theme id** —
users' saved selections reference ids — and never remove `default`, `dark`,
`light`, or `sovereign-day` (the generator hard-fails if they're missing). A
broken custom theme is warn-skipped; a broken core theme fails the build. After
adding or editing themes, restart ARI or run `pnpm generate-module-registry`.
Full documentation: `/docs/THEMES.md`.

### Fonts (self-hosted)

Browsers must never contact Google for fonts, so the CSP allows no font hosts.
The picker's fonts live in `app/fonts/` (`.woff2` files, `fonts.css`, licenses),
written by `scripts/vendor-google-fonts.mjs` and committed. To add one, add it to
`FAMILIES` in that script and to `lib/theme/fonts.ts`, then run the script.
`tests/unit/lib/theme/vendored-fonts.test.ts` fails if a picker font isn't vendored.

## Environment Variables

### Local Development
`.env.supabase.local` is auto-generated by the installer and `./ari start`. It contains only the local Supabase connection vars and overrides `.env.local` via `next.config.mjs` (dotenv with `override: true`).

```env
# Auto-generated by ./ari start — only Supabase connection vars
NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321
NEXT_PUBLIC_SUPABASE_ANON_KEY=<from supabase status>
SUPABASE_SERVICE_ROLE_KEY=<from supabase status>
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres
```

All other env vars (`BETTER_AUTH_SECRET`, `ARI_FIRST_RUN_ADMIN_*`, `OPENAI_API_KEY`, etc.) are configured in `.env.local` via the `/welcome` setup flow or manually.

### Production / Cloud Supabase
For production or Supabase Cloud, configure `.env.local`:
```env
# Better Auth
BETTER_AUTH_SECRET=<generate with: openssl rand -base64 32>
BETTER_AUTH_URL=https://your-domain.com
DATABASE_URL=postgresql://...  # Supabase PostgreSQL connection string

# Supabase (for database access)
NEXT_PUBLIC_SUPABASE_URL=your_supabase_project_url
SUPABASE_SERVICE_KEY=your_service_role_key  # Server-side only
```

### Optional
```env
NEXT_PUBLIC_APP_URL=https://your-domain.com  # For trusted origins
OPENAI_API_KEY=your_openai_api_key  # For AI Assistant feature
```

## Development Guide

### Local Development
```bash
# Start ARI (Supabase + dev server)
./ari start

# Stop Supabase containers
./ari stop

# Check Supabase status
./ari status

# Update to the latest release (or a specific newer one / unreleased main)
./ari update
./ari update 2.0.5
./ari update --edge
```

`./ari start` checks Docker, starts Supabase (idempotent), regenerates `.env.supabase.local`, and runs `pnpm dev`. On Windows, use `.\ari.cmd start`.

Flags combine freely: `--lan` also binds to the local network, `--verbose` streams full logs, and `--tunnel` additionally opens a temporary public HTTPS URL through a Cloudflare Quick Tunnel (needs the `cloudflared` binary — offered by the installer — and a completed setup with at least one user; the CLI refuses otherwise so the password-less `/welcome` wizard is never exposed). The tunnel URL changes on every restart and dies with the process. The CLI hands the tunnel origin to the dev server as `ARI_TUNNEL_ORIGIN` (process env only, never `.env.local`), which `lib/auth.ts` adds to Better Auth's trusted origins and `next.config.mjs` adds to `allowedDevOrigins` — see `tunnelTrustedOrigins()` in `lib/auth-origins.ts`. `BETTER_AUTH_URL` stays on localhost, so OAuth callbacks (e.g. Today's Brief Google sign-in) only work from the owner's machine. Docs: https://ari.software/docs/tunnel.

### ARI CLI — Tracked in Git
The `./ari` command runs `.ari/cli.js`. All three files (`./ari`, `./ari.cmd`, `.ari/cli.js`) are **tracked in git** — `./ari update` keeps the CLI fresh (a plain `git pull` also does, but it follows `main`, i.e. an edge update). To modify CLI behavior, edit `.ari/cli.js` directly.

Line endings and the executable bit are pinned via `.gitattributes` (`ari` = LF, `ari.cmd` = CRLF) and `git update-index --chmod=+x ari`. Don't normalize line endings or strip the +x bit.

Other files inside `.ari/` (e.g. `.ari/pgweb.pid`) are runtime state and remain gitignored via `.ari/*` + `!.ari/cli.js`.

### Updates & Releases

ARI releases are **annotated git tags named `X.Y.Z`** (no `v` prefix — `.npmrc` sets `tag-version-prefix=""`) on `ARIsoftware/ARI`. Users move between releases; only `--edge` follows `main`.

- `./ari update` → latest release. `./ari update <version>` → that release, **forward only** (a version older than the installed one is refused; there are no down-migrations). `./ari update --edge` → merges `upstream/main`.
- The release list always comes from the remote (`git ls-remote --tags upstream`) and the update merges the tag's **commit sha**, never the local tag name — local tags can be missing, stale, or conflicting. History decides "already up to date" (`git merge-base --is-ancestor`), not `package.json`, because installs that followed `main` sit ahead of the latest tag.
- The CLI never resets, force-moves, or checks out over a user's install. The one `git checkout -B main <sha>` lives in the installer and only runs on a clone it just created.
- **Where the code lives.** The rules are in `scripts/lib/update-target.js` (which tags are releases, what a request means, what counts as a yes). The update command and the startup check are in `scripts/lib/updater.js`: they take the install's root, `ask`, `log` and the environment as arguments and **return an exit code instead of calling `process.exit`**, so the whole flow runs under test. `.ari/cli.js` only connects them to the terminal — never put update logic there, it cannot be imported by a test. The installer (`scripts/install.mjs`) is a standalone file downloaded on its own, so it cannot import either module and carries its own copy of the release-tag and yes/no rules — keep them in sync.
- **Tests.** `tests/unit/ari-cli/update.lab.test.ts` runs the real CLI as a child process; `tests/unit/scripts/lib/updater.lab.test.ts` runs the flow in-process; `tests/unit/scripts/install.lab.test.ts` runs the installer's real download step (it imports `install.mjs` with `ARI_INSTALLER_IMPORT_ONLY=1`, which defines everything and runs nothing). `tests/unit/ari-cli/upgrade-paths.lab.test.ts` takes the updater of every past release out of this repository's own tags (`released-updaters.ts`) and runs it against today's code, because an update is carried out by the version already installed; `tests/unit/scripts/check-release-tag.lab.test.ts` runs the real release check script. All of them use `tests/unit/ari-cli/harness.ts`, which builds a throwaway upstream with tagged releases in a temp directory — no network, nothing outside the temp directory, and nothing inherited from the caller's git or ssh environment. A test that publishes a release uses a lab of its own (`ownLab()`), never the shared one.
- **Lab suites (`*.lab.test.ts`)** take about half a minute together. `pnpm test` and CI run them; the test report generated on every dev boot and build sets `ARI_SKIP_LAB_TESTS=1` and leaves them out (`vitest.config.ts`, `scripts/generate-test-report.mjs`). That report is reused on later boots while nothing has changed: the commit at HEAD, the size and mtime of every modified or untracked file, the Node version and the calendar day (some tests read the real clock) are fingerprinted into its `inputsFingerprint`, and a failing report is never reused. `ARI_FORCE_TEST_REPORT=1` forces a run. Name any test that builds git repositories or spawns the CLI `*.lab.test.ts`, so that starting ARI never waits for it. **Any change to update or install behaviour needs a test there that fails without the change.** Assert on where the install ends up (its HEAD) and the exit code; assert on wording only where the wording is the behaviour.
- Startup notice (`checkForRelease()` in `scripts/lib/updater.js`) compares the installed version with the latest tag on the **same `upstream` remote** `./ari update` uses (the official URL is only the fallback when no remote exists), so it never advertises a release the update can't see. It must never delay startup or prompt: the network lookup is started before the function returns (so it runs alongside the synchronous work `start()` does next, instead of queueing behind it), it settles on its own 3s timer, and it runs git with prompts disabled. `./ari update` itself is interactive and runs git with the user's own configuration and visible output, so private mirrors can authenticate and failures show git's real error. When nobody is present (`isAttended()` is false: stdin is not a terminal; a Git Bash window on Windows is the exception, recognised by `TERM_PROGRAM=mintty` — `MSYSTEM` alone is set for every command run through Git's bash and is not enough) git's prompts are switched off and a time limit applies, so an unattended update fails instead of hanging. The user's own ssh setup (`GIT_SSH_COMMAND`, `GIT_SSH`, `core.sshCommand`) is never overridden.
- Every yes/no prompt goes through `parseYesNo()`: Enter takes the prompt's default, `y`/`yes` is yes, and **anything else is no** — an unclear answer is never consent. `classifyUpdate()` turns the version relation plus git history into the outcome; `package.json` alone never decides.
- A release asked for by name must be delivered or the command fails: the installer aborts on an unknown `ARI_VERSION` before cloning. Only the default (`latest`) falls back to `main` when no release can be found.
- Fresh installs land on the latest release. `ARI_VERSION=2.0.5` installs a specific release, `ARI_VERSION=edge` installs `main`; `ARI_BRANCH=<branch>` still installs that branch as-is.
- The in-app "New version is available" dialog is fed by `api.ari.software/version/latest`, which reports the newest `X.Y.Z` tag on `ARIsoftware/ARI` (cached for up to an hour) — the same releases `./ari update` sees. It does not read `package.json`.

**Release checklist** (every release):

1. In `CHANGELOG.md`, rename `## Unreleased` to `## X.Y.Z` and commit it with the work it describes. `./ari update` links users to this file.
2. Bump `"version"` in `package.json` to the new `X.Y.Z` and commit **only that file**: `git commit -m "Bump version to X.Y.Z" -- package.json`. The bump must be the last commit of the release, with everything it ships already committed before it.
3. Tag that commit with an annotated tag: `git tag -a X.Y.Z -m "ARI X.Y.Z"`. The tag name must equal the `package.json` version exactly.
4. Check it before pushing: `node scripts/check-release-tag.mjs X.Y.Z` (compares with your local `main`). CI runs the same check on every pushed tag (`.github/workflows/release-check.yml`): annotated `X.Y.Z` tag, on `main`, equal to `package.json`, with a changelog entry.
5. `git push --atomic upstream main X.Y.Z` — the commit and its tag must reach GitHub in one step.
6. Never push a `package.json` version bump without its tag: installs that follow `main` would report a version that no release matches.
7. `scripts/install.mjs` is always downloaded from `main` but installs the latest **release**, so it must stay compatible with the code in the latest tag.
8. Never move or delete a published tag, and tag only commits on `main`.

`pnpm version <patch|minor|major>` is not used: it refuses to run while the working tree has untracked files ("Working tree is not clean"), and `modules-custom/` and `themes-custom/` are untracked by design.

For manual control without the CLI:
```bash
pnpm install          # Install dependencies
supabase start        # Start local Supabase (requires Docker)
pnpm dev              # Run development server
pnpm build            # Build for production
pnpm start            # Run production build
```

### Unit Tests (Vitest)

Unit tests use Vitest with V8 coverage. All tests live centrally in `/tests/unit/`, mirroring source paths (e.g. `tests/unit/lib/auth-helpers.test.ts`, `tests/unit/modules-core/<module-id>/...`) — never next to the source files.

```bash
pnpm test            # Run the full suite once
pnpm test:watch      # Watch mode
pnpm test:coverage   # Run with coverage report (HTML/lcov in coverage/)
pnpm coverage:bump   # Raise the coverage ratchet floor after adding tests
```

Key rules (see `vitest.config.ts` for the authoritative config):

- **Coverage scope is business logic only**: root `lib/**/*.ts` plus each core module's `modules-core/**/lib/**/*.ts`. React components, pages, thin API-route glue, generated code, and Drizzle schema definitions are out of scope. `modules-custom/` is untracked (local-only) and intentionally excluded so CI matches a fresh checkout.
- **Thresholds are a ratchet** (currently 99% lines/functions/statements, 97% branches): only ever raise them via `pnpm coverage:bump`, never lower them by hand. A drop below the floor fails CI.
- **Every in-scope file counts toward coverage**, even if no test imports it — new logic in `lib/` or a core module's `lib/` needs matching tests or it shows as 0% and drags the suite below the ratchet.
- Use the `@/` path alias in test imports and `vi.mock` ids (never hardcoded absolute paths). `@/modules/*` resolves `modules-custom` first, then `modules-core` — same as tsconfig.

### Linting & Formatting (ESLint + Prettier)

```bash
pnpm lint            # ESLint over the repo
pnpm lint:fix        # ESLint with --fix
pnpm format          # Prettier --write .
pnpm format:check    # Prettier --check .
pnpm typecheck       # tsc --noEmit
```

- ESLint uses a **native flat config** (`eslint.config.mjs`) that spreads `eslint-config-next`'s flat arrays directly — do NOT reintroduce `FlatCompat`/`@eslint/eslintrc`. `eslint-config-prettier` is last so it disables stylistic rules that would fight the formatter.
- Prettier style (`.prettierrc.json`): no semicolons, single quotes, 100-char print width, trailing commas.
- **Markdown is deliberately excluded from Prettier** (`.prettierignore`) — docs are hand-maintained; don't let Prettier reflow them.
- Build output, runtime assets, and generated code (`lib/generated/`, `lib/db/schema/schema.ts`, `lib/db/schema/relations.ts`) are ignored by both tools — never hand-edit or lint-fix generated files.

### Continuous Integration

`.github/workflows/ci.yml` runs on pushes to `main` and on PRs: it checks out the full history with tags (`fetch-depth: 0` — the upgrade-path tests read past releases from the tags and fail in CI when there are none), regenerates `lib/generated/*` and the schema barrel (fresh checkouts don't have them), then runs `typecheck` → `lint` → `test:coverage` → `build`. Lint is currently **report-only** (`continue-on-error`) while the initial backlog is burned down — findings show in the PR log without failing CI; drop `continue-on-error` to make it a hard gate. The coverage ratchet **is** a hard gate.

### Authentication Testing
1. Sign in at `/sign-in` with existing credentials
2. For local dev, create your account via the `/welcome` setup flow on first run
3. Better Auth stores users in `public."user"` and sessions in `public."session"` tables
4. Test protected routes redirect to `/sign-in` when not authenticated
5. Monitor auth state via `authClient.useSession()` in browser DevTools

### Database Management
- Local: Supabase Studio at http://127.0.0.1:54323
- Cloud: Use Supabase dashboard for schema changes
- Test RLS policies before deploying
- Use migrations for production changes

## Security Considerations

### Authentication
- All routes protected by middleware using Better Auth sessions
- Sessions stored in HTTP-only cookies (not localStorage)
- Passwords hashed with Argon2id (OWASP recommended)
- Rate limiting on auth endpoints (5 sign-in attempts/minute, 3 sign-up attempts/5 minutes)
- HTTPS required in production

### Database
- Application-level RLS via `withRLS()` helper
- User isolation enforced in Drizzle queries
- No direct database access from client components
- Service role key only used server-side

### API Security
- All API routes require authentication via `getAuthenticatedUser()`
- Comprehensive Zod validation on all endpoints
- Rate limiting via Better Auth
- Input validation on all endpoints
- Security headers set in middleware (CSP, HSTS, X-Frame-Options)

## Deployment

### Deployment targets

ARI runs in three places, detected by `getDeploymentTarget()` in `lib/deployment.ts` (the single source of truth): `local`, `vercel` and `cloudflare` (Cloudflare Containers — not the `./ari start --tunnel` Quick Tunnel, which is a local install). Branch on target only through its helpers: `isVercel()`, `isCloudflare()`, `isManagedDeployment()` (true on Vercel and Cloudflare: config lives in platform env vars, the disk doesn't persist, modules install via a GitHub commit) and `getPlatformLabel()` for copy. **Any change to deployment behaviour must keep all three working**, with tests for each; Vercel's behaviour must not change as a side effect of Cloudflare work.

### Vercel Deployment (Deploy Button)

A zero-prompt Vercel Deploy Button (`https://vercel.com/new/clone?repository-url=...` with no `env` param) starts this flow (the README no longer carries the badge):

1. One-click deploy — the app builds and boots with **no env vars at all** (the prebuild test-report step is skipped when `VERCEL` is set; the DB pool is null-safe).
2. First visit lands on `/welcome` (middleware setup mode: `isSetupComplete()` from `lib/env-registry.ts` is false). The wizard fetches `GET /api/setup/status` and branches to the Vercel step order (`account` → `personal` → `vercel-deploy`).
3. The `vercel-deploy` step collects a Postgres `DATABASE_URL`, an auto-generated `BETTER_AUTH_SECRET`, a **Vercel access token**, and an optional **GitHub token** (written as `GITHUB_TOKEN` to enable module installs on Vercel's read-only filesystem). `POST /api/setup/vercel-configure` pre-checks the DB connection, then uses the token to write the project's env vars via the Vercel REST API (`POST /v10/projects/{id}/env?upsert=true`, sensitive types from the registry) and trigger a production redeploy (`POST /v13/deployments?forceNew=1`). The token is used in that single request and never stored, logged, or returned.
4. The wizard polls `/api/setup/status` until the new deployment answers `setupComplete: true`, then sends the user to `/sign-in`, where the existing bootstrap creates the admin from `ARI_FIRST_RUN_ADMIN_EMAIL/PASSWORD` (written as env vars alongside an `ARI_FIRST_RUN_ISSUED_AT` stamp; still safe to delete in the dashboard afterwards, and bootstrap refuses stamped credentials older than 24h — so a future fresh/swapped database cannot be silently re-bootstrapped with the original setup password).

Key building blocks:

- `lib/deployment.ts` — `getDeploymentTarget()` / `isVercel()` / `getVercelInfo()`. **Never check `process.env.VERCEL` directly in app code**; call these helpers.
- `lib/env-registry.ts` — canonical env-var registry; `isSetupComplete()` / `getMissingRequiredConfig()` are the single source of truth for setup mode (middleware + auth-helpers use them).
- `lib/vercel/api.ts` — server-only Vercel REST client (token verification, team-aware project resolution, env upsert, redeploy).
- Env-file writers (`/api/download-env`, `/api/settings/github` POST) return 400 on Vercel and Cloudflare (no persistent filesystem); bootstrap's cred-strip skips file I/O there (`isManagedDeployment()`).
- Never overwrite an existing `BETTER_AUTH_SECRET` — it derives the AES key for stored API keys (`lib/crypto.ts`).

Notes: preview deployments share the production `DATABASE_URL` (env target `production`+`preview`); filesystem storage doesn't persist on Vercel (configure `ARI_STORAGE_PROVIDER`, see Settings → Storage); module installs on Vercel additionally need `GITHUB_TOKEN` — collected as an optional field in the setup wizard, or set later in the dashboard (owner/repo/branch come from `VERCEL_GIT_*`).

### Cloudflare Deployment (Deploy Button)

The "Deploy to Cloudflare" button (`https://deploy.workers.cloudflare.com/?url=https://github.com/ARIsoftware/ARI`) copies the repo into the user's GitHub account and connects Workers Builds, which runs `wrangler deploy` on every push to the production branch. **Requires the Workers Paid plan** (Containers aren't available on Free).

How it runs:

- `wrangler.jsonc` (repo root) declares a Worker (`cloudflare/worker.ts`), one Durable Object class `AriContainer` and a container image built from the root `Dockerfile` (`scheduling_policy: "durable_object"` — immutable once deployed; `default` is deprecated). The DO uses the `ctx.container` API, not the deprecated `@cloudflare/containers` package. `vars` holds only `ARI_DEPLOYMENT_TARGET=cloudflare` and `ARI_CONTAINER_INSTANCE` (default `basic`); everything else is a Worker **secret** — never add a secret's name under `vars` (a deploy would replace the secret).
- Every request goes Worker → `getByName('ari')` (a single container: ARI keeps per-process state) → `next start` on port 3000. The logic lives in `lib/cloudflare/` (unit-tested, inside the coverage ratchet; Web APIs only, relative imports — wrangler bundles it): `container-controller.ts` starts the container with `enableInternet: true` and the Worker's string bindings as env, waits until it answers, restores the inactivity timeout + `monitor()` after a DO restart, and **restarts the container when it is stale** — a new image (module-install rebuild) or a changed hash of its env + instance size (secret change, new `ARI_CONTAINER_INSTANCE`); a running process keeps its startup env, size and image otherwise. A failed staleness check is retried on the next request. `container-proxy.ts` forwards requests keeping the public host, sets `X-Forwarded-Host/Proto`, and **overwrites `X-Real-IP`/`X-Forwarded-For` with `CF-Connecting-IP`** — the container is reachable only through the Worker, so `getClientIp` trusts those headers on this target.
- `cloudflare/` has its own tsconfig (hand-written Workers types in `cloudflare/workers-env.d.ts`, no extra dependency) and is excluded from the root one; `pnpm typecheck` checks both.
- Build: the button pre-fills `pnpm run build`, so `scripts/workers-ci-skip.mjs` turns `prebuild`/`build` into no-ops when `WORKERS_CI=1` — the real build runs inside the Docker image (`ARI_SKIP_TEST_REPORT=1`, `NEXT_PUBLIC_APP_URL` deliberately unset at build so it's read at runtime).

Setup flow: the first visit lands on `/welcome` → `account` → `personal` → `cloudflare-deploy` (`app/welcome/components/cloudflare-deploy-step.tsx`). It collects `DATABASE_URL` (Supabase: session pooler or direct URL, not the 6543 transaction pooler — bootstrap holds a session-level advisory lock), an auto-generated `BETTER_AUTH_SECRET`, a Cloudflare **user** API token (account-owned `cfat_` tokens are rejected: the Builds API needs a user token; permissions Workers Scripts Edit, Account Settings Read, Workers Builds Configuration Read) and an optional GitHub token. `POST /api/setup/cloudflare-configure` (`lib/cloudflare/api.ts`) finds the Worker from the `<worker>.<subdomain>.workers.dev` host and passes only when the token's account owns that subdomain (an optional account ID only skips listing accounts) — setup is refused on a custom domain, where nothing proves the token owns this Worker, so the public route can't be turned into a DB-probing oracle. Then it pre-checks the DB, reads the build repo from Workers Builds, and writes all secrets in one `PATCH …/secrets-bulk` call (one Worker version). The app URL is always `https://` — `proxy.ts` reads only the `__Secure-` session cookie in production. The DO picks the new secrets up (an active DO can take up to ~5 minutes), restarts the container, and the wizard's poll of `/api/setup/status` flips to `setupComplete`.

Modules install through the same GitHub-commit path as Vercel (repo from `GITHUB_REPO_OWNER`/`GITHUB_REPO_NAME`/`GITHUB_BRANCH` — there is no `VERCEL_GIT_*` fallback; `wrangler.jsonc` sets `keep_vars: true` so variables added in the dashboard survive the rebuild's deploy); on Cloudflare the commit also carries a regenerated `pnpm-lock.yaml` (`pnpm install --lockfile-only` in a temp copy), because the image build installs with a frozen lockfile. Storage must be R2 (`ARI_STORAGE_PROVIDER=r2` + `ARI_R2_*` as Worker secrets). Absolute redirects in route handlers must use `getPublicOrigin()` (`lib/public-origin.ts`; `tests/unit/route-security-scan.test.ts` fails on a route that builds one from the request): under `next start` `request.nextUrl.origin` is the bind address (`http://0.0.0.0:3000`), not the public URL (it stays the request origin on Vercel). Today's Brief's Google OAuth routes in `modules-core` use it — a maintainer-approved exception to the no-core-edits rule.

### Manual Vercel Deployment
1. Connect GitHub repository
2. Set environment variables in Vercel dashboard
3. Deploy with automatic builds on push
4. Monitor performance and errors

### Post-Deployment
- Verify authentication flow works with Better Auth
- Test all protected routes redirect properly
- Confirm `withRLS()` queries filter by user correctly
- Monitor error logs

## Backup System

Comprehensive database backup and restore system with dynamic table discovery. Managed via `/settings` > Backups tab.

- **Export**: `/app/api/backup/export/route.ts` — discovers schema from `pg_catalog` inside one REPEATABLE READ snapshot and writes format v3: one-line `E'...'`-escaped multi-row INSERTs, exact column types/defaults, PK/UNIQUE/CHECK inline, FKs as single-line `ALTER TABLE ... ADD CONSTRAINT` statements after the data, verbatim indexes, and a `contentSha256` in the metadata line covering every byte after it
- **Import**: `/app/api/backup/import/route.ts` — quote-aware statement parser (legacy v2.1 backups with multi-line values restore correctly), dangerous-pattern scan over non-INSERT statements only (row data is never scanned as code), row-count integrity check inside the transaction before COMMIT (mismatch → full rollback + 500). Post-restore healing: module `__schema_installed_hash` values are invalidated in-transaction so module schemas (RLS/policies/FKs/indexes) reinstall on next authenticated load, and `reapplySchema()` runs after COMMIT for core
- **Verify**: `/app/api/backup/verify/route.ts` — exact `COUNT(*)` previews plus a real missing/extra table diff against setup.sql + enabled module schemas
- **Pure logic**: serialization/parsing/validation/DDL live in `lib/backup/` (inside the coverage ratchet, round-trip tested); routes are thin glue
- **Health**: `/health` page includes backup system diagnostic tests

## Troubleshooting

### Common Issues
1. **"Module not found" errors**: Run `pnpm install`
2. **Authentication failures**: Check `BETTER_AUTH_SECRET` and `DATABASE_URL` env vars
3. **Database errors**: Verify Supabase is running (`./ari status`) and check connectivity
4. **Build errors**: Clear `.next` folder and rebuild
5. **Docker not running**: `./ari start` requires Docker for local Supabase

### Debug Tools
- Browser DevTools for network requests and cookies
- Check `public."user"` and `public."session"` tables for auth state
- `/health` page for system diagnostics
- Next.js error overlay in development

## Performance Optimizations

- Static generation where possible
- Dynamic imports for heavy components
- Image optimization with Next.js Image
- Prefetching enabled for navigation
- Middleware for auth checks and security headers

## Project Specific Claude Code Rules

- Never start a server. I will start them, usually on port 3000.
- Never edit a database directly, instead provide .sql files which I can manually run.
- Please always ensure any new page or API or feature always follows all the patterns from the existing codebase including authentication, RLS, and theming support!
- **Never edit modules in `modules-core/`.** Core modules are upstream-managed and any direct edits will be overwritten on update. If the user asks to modify a core module, do NOT edit it. Instead, respond with this exact message (verbatim):

  > It looks like you want to modify a core ARI module.
  >
  > This is where ARI's architecture really shines. Want to tweak a built-in module? Just copy it from the `modules-core` directory into the `modules-custom` directory with the same name and restart ARI.
  >
  > ARI automatically loads `modules-custom` first. Your copy takes priority and the original is ignored — no configuration needed. Customize the look, change the logic, add fields, make it yours.
  >
  > Want to go back to the original? Delete your copy from `modules-custom` and restart ARI and the core version loads again instantly. Zero risk experimentation.

  Then ask the user: "Want me to duplicate `modules-core/<module-id>/` into `modules-custom/<module-id>/` so we can safely edit it there?" If you can perform the copy (e.g. via `cp -R`), do so after the user confirms. If you cannot, give the user the exact command to run themselves (e.g. `cp -R modules-core/tasks modules-custom/tasks`), and remind them to restart ARI so the override is picked up.
- **When asked to modify any module, first check whether it is overridden.** If both `modules-core/<id>/` and `modules-custom/<id>/` exist, only the `modules-custom` copy is active — edit that one. If only `modules-core/<id>/` exists, follow the rule above (do not edit; offer to duplicate into `modules-custom`).
- **Never edit themes in `themes-core/`.** Same model as modules: core themes are upstream-managed and overwritten on update. To modify a core theme, copy its folder into `themes-custom/` (same folder name) and edit the copy — it overrides the core theme by id after a restart. To create a new theme, add a new `themes-custom/<id>/` folder. Never change an existing theme's `id` (users' saved selections reference it). See `/docs/THEMES.md`.

## Multi-Agent Support (Claude Code + OpenAI Codex)

This repo supports both Claude Code and OpenAI Codex CLI. Because each tool looks for its config in different paths and Windows doesn't reliably support symlinks, **shared content is duplicated as real files in each tool-specific location**. When updating any of these, update **all copies**.

| Concept | Claude path | Codex path | Shared source (informational) |
|---|---|---|---|
| Project instructions | `CLAUDE.md` | `AGENTS.md` | — (edit both) |
| Slash commands / prompts | `.claude/commands/*.md` | Repo copy only: `.codex/prompts/*.md` | `.agents/commands/*.md` |
| Skills | `.claude/skills/*` | *(no equivalent)* | — (Claude-only) |

- **When adding or editing a shared command prompt:** update the file in `.agents/commands/`, `.claude/commands/`, AND the repo copy in `.codex/prompts/`. They must stay in sync manually; `tests/unit/command-prompts.test.ts` fails when a copy is missing or differs.
- **Important for Codex:** repo-local `.codex/prompts/` files are only portable reference copies. Codex custom prompts are loaded from `~/.codex/prompts/` and invoked as `/prompts:<name>`. Custom prompts are deprecated upstream in favor of skills.
- **When editing project instructions:** update both `CLAUDE.md` and `AGENTS.md`.
- Claude-only (no Codex equivalent): `.claude/agents/` subagents, `.claude/settings.local.json` permissions, hooks. Don't try to port these.
- MCP servers: Claude reads project-level `.mcp.json`; Codex only reads global `~/.codex/config.toml`. If MCP servers are added, configure both separately.

---

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
