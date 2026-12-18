import { NextRequest, NextResponse } from "next/server"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { pool } from "@/lib/db/pool"
import { auth } from "@/lib/auth"
import { withBootstrapUserCreate } from "@/lib/auth-bootstrap-gate"
import { setupSql } from "@/lib/db/setup-sql"
import { ensureAppRole } from "@/lib/db/app-role"
import { upsertEnvVars } from "@/lib/env-file"
import { writeEnvFile } from "@/lib/env-file-server"
import { checkRateLimit, getClientIp, isSameOriginRequest } from "@/lib/modules/public-route-security"
import { getPlatformLabel, isManagedDeployment } from "@/lib/deployment"
import { getPgCode } from "@/lib/db/postgres-error"
import { safeErrorResponse } from "@/lib/api-error"
import { BootstrapStatusSchema } from "@/lib/openapi/app-schemas"
import { registry } from "@/lib/openapi/registry"
import { ErrorResponseSchema } from "@/lib/openapi/common"

export const debugRole = "auth-bootstrap"
// Intentionally public — only succeeds when zero users exist (first-run admin setup)
export const isPublic = true

registry.registerPath({
  method: 'post',
  path: '/api/auth/bootstrap',
  operationId: 'authBootstrap',
  summary: 'First-run admin setup — installs schema (if missing) and creates initial admin from ARI_FIRST_RUN_ADMIN_EMAIL/PASSWORD env vars',
  description: 'Intentionally public, but only succeeds when zero users exist. Rate-limited and same-origin enforced.',
  tags: ['auth'],
  responses: {
    200: { description: 'Status object describing what happened', content: { 'application/json': { schema: BootstrapStatusSchema } } },
    403: { description: 'Cross-origin rejected', content: { 'application/json': { schema: ErrorResponseSchema } } },
    429: { description: 'Rate limit exceeded', content: { 'application/json': { schema: ErrorResponseSchema } } },
    500: { description: 'Install or signup error', content: { 'application/json': { schema: BootstrapStatusSchema } } },
    503: { description: 'Database not configured', content: { 'application/json': { schema: BootstrapStatusSchema } } },
  },
})

// Fast-path flag: skip all DB work once we've confirmed init in this process.
let initialized = false

// Constant key for pg_advisory_lock so concurrent first-visits serialize on
// schema install instead of racing.
const BOOTSTRAP_LOCK_KEY = 9173451

// Removes the one-shot admin credentials from .env.local + process.env after
// the admin row has been verified to exist. Best-effort: a write failure
// (read-only FS, permissions) must never block the bootstrap response.
async function clearFirstRunAdminCredentials(): Promise<void> {
  try {
    // On Vercel and Cloudflare the credentials live in the platform's env
    // vars / Worker secrets, not a file — there's nothing writable to clear.
    // Drop them from this process's env (best-effort) and rely on bootstrap
    // ignoring them once a user exists. The user may delete
    // ARI_FIRST_RUN_ADMIN_* in the platform dashboard.
    if (isManagedDeployment()) {
      delete process.env.ARI_FIRST_RUN_ADMIN_EMAIL
      delete process.env.ARI_FIRST_RUN_ADMIN_PASSWORD
      delete process.env.ARI_FIRST_RUN_ISSUED_AT
      return
    }
    const envPath = path.join(process.cwd(), ".env.local")
    let content = ""
    try {
      content = await readFile(envPath, "utf-8")
    } catch {
      return
    }
    const updated = upsertEnvVars(content, {
      ARI_FIRST_RUN_ADMIN_EMAIL: null,
      ARI_FIRST_RUN_ADMIN_PASSWORD: null,
    })
    if (updated !== content) {
      await writeEnvFile(envPath, updated)
    }
    delete process.env.ARI_FIRST_RUN_ADMIN_EMAIL
    delete process.env.ARI_FIRST_RUN_ADMIN_PASSWORD
  } catch (err) {
    console.warn(
      "Bootstrap: failed to clear admin credentials from .env.local",
      err,
    )
  }
}

export async function POST(request: NextRequest) {
  // Initialized short-circuit FIRST: the sign-in page fires this POST on
  // every fresh browser session, so on a healthy install the request must
  // never consume rate-limit budget (a shared 'direct' bucket would 429 the
  // 4th new session in a minute and bounce real users to /setup-error).
  // Costs nothing security-wise: it's a module-level flag, no input touched.
  if (initialized) {
    return NextResponse.json({ status: "already_initialized" })
  }

  // 10/min (was 3): with no per-client identity on direct installs the
  // bucket is shared, and concurrent first-visit sessions are normal. The
  // expensive path stays bounded (advisory lock serializes schema work).
  if (!checkRateLimit(`bootstrap:${getClientIp(request)}`, 10)) {
    return NextResponse.json(
      { error: "Rate limit exceeded. Please try again later." },
      { status: 429 }
    )
  }

  if (!isSameOriginRequest(request)) {
    return NextResponse.json(
      { error: "Cross-origin request rejected" },
      { status: 403 }
    )
  }

  if (!pool) {
    return NextResponse.json({ status: "no_database" }, { status: 503 })
  }

  const client = await pool.connect()
  let lockHeld = false
  try {
    await client.query("SELECT pg_advisory_lock($1::bigint)", [BOOTSTRAP_LOCK_KEY])
    lockHeld = true

    // Check whether the schema is installed by looking for the canary user table.
    const regResult = await client.query(`SELECT to_regclass('public."user"') AS reg`)
    const schemaPresent = regResult.rows[0]?.reg !== null

    if (!schemaPresent) {
      try {
        await client.query(setupSql)
      } catch (installError: unknown) {
        // This endpoint is unauthenticated, so the response must not carry raw
        // Postgres detail. The full error (message + pgCode) still goes to the
        // server log, where the operator can read it.
        const pgCode = getPgCode(installError)
        console.error("Bootstrap install failed:", { pgCode, error: installError })
        return NextResponse.json(
          { status: "install_failed", error: safeErrorResponse(installError) },
          { status: 500 }
        )
      }
    }

    // Fresh installs (notably Vercel, where instrumentation ran before the
    // schema existed): provision the non-BYPASSRLS app role now that
    // setup.sql is in place. Uses its own client + transaction-scoped lock,
    // so it does not interact with the session lock held above. Never throws.
    await ensureAppRole()

    const countResult = await client.query('SELECT COUNT(*) FROM public."user"')
    const count = parseInt(countResult.rows[0].count, 10)

    if (count > 0) {
      initialized = true
      return NextResponse.json({ status: "already_initialized" })
    }

    const email = process.env.ARI_FIRST_RUN_ADMIN_EMAIL
    const password = process.env.ARI_FIRST_RUN_ADMIN_PASSWORD

    if (!email || !password) {
      // Schema is present but no admin to create. Caller decides UX.
      return NextResponse.json({ status: schemaPresent ? "no_users" : "installed" })
    }

    // On Vercel and Cloudflare the one-shot credentials can't be deleted after
    // use (the platform env isn't writable without a token), so wizard-stamped
    // credentials expire instead: /welcome writes ARI_FIRST_RUN_ISSUED_AT and
    // anything older than the TTL is ignored — pointing DATABASE_URL at a
    // fresh database months later must not silently re-create an admin with
    // the original setup password. Credentials WITHOUT a stamp (set by hand
    // for a manual deployment) keep the documented behavior; the docs
    // advise deleting them after first sign-in.
    const issuedAtRaw = process.env.ARI_FIRST_RUN_ISSUED_AT
    if (isManagedDeployment() && issuedAtRaw) {
      const FIRST_RUN_CREDENTIAL_TTL_MS = 24 * 60 * 60 * 1000
      const issuedAt = Number(issuedAtRaw)
      if (!Number.isFinite(issuedAt) || Date.now() - issuedAt > FIRST_RUN_CREDENTIAL_TTL_MS) {
        console.warn(
          `Bootstrap: ignoring expired ARI_FIRST_RUN_ADMIN_* credentials (stamped more than 24h ago). Delete them in the ${getPlatformLabel()} dashboard; set fresh values to bootstrap a new admin.`,
        )
        return NextResponse.json({ status: schemaPresent ? "no_users" : "installed" })
      }
    }

    try {
      // withBootstrapUserCreate opens the auth-layer gate: lib/auth.ts
      // rejects every other Better Auth user-creation path outright.
      const response = await withBootstrapUserCreate(() =>
        auth.api.signUpEmail({
          body: {
            email,
            password,
            name: email.split("@")[0],
          },
        })
      )

      if (!response) {
        return NextResponse.json({ status: "error" }, { status: 500 })
      }

      // Verify the row actually landed before clearing the one-shot credentials.
      // signUpEmail returning truthy is the normal "success" signal, but we want
      // affirmative DB evidence before deleting the only recovery path.
      const verify = await client.query(
        'SELECT 1 FROM public."user" WHERE email = $1 LIMIT 1',
        [email],
      )
      if (verify.rowCount === 0) {
        return NextResponse.json({ status: "error" }, { status: 500 })
      }

      // First account = admin. setup.sql's boot-time backfill also promotes
      // the earliest user when no admin exists, but doing it here means the
      // very first session already carries the admin role.
      await client.query('UPDATE "user" SET "role" = \'admin\' WHERE email = $1', [email])

      initialized = true
      await clearFirstRunAdminCredentials()
      return NextResponse.json({ status: "created" })
    } catch (error: unknown) {
      // Race-safety: another request created the user between our count and signUp.
      const message = error instanceof Error ? error.message : ""
      const code = getPgCode(error)
      if (message.includes("already exists") || code === "23505") {
        initialized = true
        // The unique-constraint violation proves the row exists, so credential
        // cleanup is safe even though we lost the race.
        await clearFirstRunAdminCredentials()
        return NextResponse.json({ status: "already_initialized" })
      }
      console.error("Bootstrap signup error:", error)
      return NextResponse.json({ status: "error" }, { status: 500 })
    }
  } catch (error: unknown) {
    // Same reasoning as the install path above — no raw DB detail over the wire.
    const pgCode = getPgCode(error)
    console.error("Bootstrap error:", { pgCode, error })
    return NextResponse.json(
      { status: "error", error: safeErrorResponse(error) },
      { status: 500 }
    )
  } finally {
    if (lockHeld) {
      try {
        await client.query("SELECT pg_advisory_unlock($1::bigint)", [BOOTSTRAP_LOCK_KEY])
      } catch {}
    }
    client.release()
  }
}
