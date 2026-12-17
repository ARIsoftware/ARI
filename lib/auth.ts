import { randomBytes } from "node:crypto"
import { betterAuth } from "better-auth"
import { APIError, createAuthMiddleware } from "better-auth/api"
import { nextCookies } from "better-auth/next-js"
import { twoFactor } from "better-auth/plugins/two-factor"
import { hash as argon2Hash, verify as argon2Verify } from "@node-rs/argon2"
import { pool } from "@/lib/db/pool"
// Regenerated on every predev/prebuild — reflects the modules actually on
// disk in this build (same pattern as middleware.ts).
import { isMultiUserInstall } from "@/lib/multi-user"
import { isBootstrapUserCreateAllowed } from "@/lib/auth-bootstrap-gate"
import { privateNetworkTrustedOrigins, tunnelTrustedOrigins } from "@/lib/auth-origins"
import { getConfiguredAppUrl } from "@/lib/public-origin"
import { getAriInstance, tryClaimFirstSigninPing } from "@/lib/telemetry/instance"
import { sendTvConnect } from "@/lib/telemetry/send-tv-connect"
import { rescheduleHeartbeat } from "@/lib/telemetry/heartbeat"
import { logActivity } from "@/lib/activity-log"

// Short-circuits the session-create hook after we've confirmed (or sent) the
// one-shot first-login ping. Keeps subsequent sign-ins from hitting the DB
// for a flag that can never flip back.
let firstSigninPingResolved = false

// Build trusted origins
const staticTrustedOrigins: string[] = []

// Add production domain from env
if (process.env.NEXT_PUBLIC_APP_URL) {
  staticTrustedOrigins.push(process.env.NEXT_PUBLIC_APP_URL)
}

// Add Vercel preview URLs
if (process.env.VERCEL_URL) {
  staticTrustedOrigins.push(`https://${process.env.VERCEL_URL}`)
}

// Add the Vercel production domain (covers deployments where NEXT_PUBLIC_APP_URL
// isn't set yet, e.g. the first boot after a Deploy Button install)
if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
  staticTrustedOrigins.push(`https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`)
}

// Only add localhost origins in development
if (process.env.NODE_ENV !== 'production') {
  staticTrustedOrigins.push(
    "http://localhost:3000",
    "http://localhost:3001",
    "http://localhost:3002",
    "http://localhost:3003"
  )
}

/**
 * In development, also trust the request's own origin when it's a literal
 * private/loopback address — that's what `./ari start --lan` serves on, and
 * the machine's LAN IP can't be known at boot. See lib/auth-origins.ts for
 * why only address literals (never DNS names) qualify. `./ari start --tunnel`
 * adds its Cloudflare Quick Tunnel origin the same way (ARI_TUNNEL_ORIGIN, set
 * by the CLI on this process only). Production keeps the static list only:
 * origins there are configured, not inferred.
 */
const trustedOrigins =
  process.env.NODE_ENV !== 'production'
    ? (request?: Request) => [
        ...staticTrustedOrigins,
        ...privateNetworkTrustedOrigins(request),
        ...tunnelTrustedOrigins(),
      ]
    : staticTrustedOrigins

/**
 * Hash a password with Argon2id (winner of the Password Hashing Competition).
 * Shared by the Better Auth config below and the Users module's admin API
 * (modules-custom/ari-users/api), so admin-set passwords hash identically to
 * sign-up ones.
 */
export async function hashPassword(password: string): Promise<string> {
  return await argon2Hash(password, {
    memoryCost: 19456, // 19 MiB
    timeCost: 2,
    parallelism: 1,
  })
}

// When BETTER_AUTH_SECRET is unset (a zero-env Vercel Deploy Button build, or
// any unconfigured first boot), better-auth would otherwise fall back to its
// built-in default secret and THROW in production ("You are using the default
// secret") — the throw becomes an unhandled promise rejection that crashes the
// build. We pass a setup-mode placeholder instead. It MUST be random per
// process, never a constant: Better Auth's endpoints stay reachable in setup
// mode and its cookie cache validates the session_data cookie purely by HMAC
// against this secret — a public constant would let anyone mint valid signed
// session cookies for an instance whose real secret went missing. Random
// means any such cookies die with the process, and once the real secret is
// configured the restart/redeploy uses it.
const authSecret =
  process.env.BETTER_AUTH_SECRET || randomBytes(32).toString("base64")

export const auth = betterAuth({
  baseURL: getConfiguredAppUrl() || "http://localhost:3000",
  secret: authSecret,
  database: pool as any, // Will be null during build, but auth-helpers catches this
  trustedOrigins,
  emailAndPassword: {
    enabled: true,
    password: {
      minLength: 18,
      hash: hashPassword,
      verify: async ({ hash: storedHash, password }: { hash: string; password: string }) => {
        // Verify with Argon2
        return await argon2Verify(storedHash, password)
      },
    },
  },
  user: {
    additionalFields: {
      firstName: { type: "string", required: false },
      lastName: { type: "string", required: false },
      // Multi-user fields. input: false — only the Users admin API may set
      // these; they must never be client-assignable at sign-up. Authoritative
      // permission checks read the DB row (lib/permissions.ts), not the
      // session payload, so a stale cookie cache can't grant stale access.
      role: { type: "string", required: false, input: false, defaultValue: "user" },
      disabled: { type: "boolean", required: false, input: false, defaultValue: false },
    },
  },
  // Cache session in a signed cookie to avoid DB hits on every get-session call
  // This prevents 429s when many tabs are open simultaneously.
  //
  // maxAge also bounds how long a revoked/disabled account can keep calling
  // Better Auth's OWN endpoints (e.g. update-user, two-factor) that validate
  // from this cache without a DB read. ARI's own API routes are unaffected —
  // getAuthenticatedUser re-reads the live DB row (and verifies the session
  // still exists) on every request — so 60s is a safe, tighter bound for the
  // few self-scoped Better Auth endpoints while keeping get-session cheap.
  session: {
    expiresIn: 60 * 60 * 24 * 30, // 30 days
    updateAge: 60 * 60 * 24,       // refresh session expiry every 1 day of activity
    // Better Auth gates /list-sessions behind a session "freshness" check
    // (default 24h, measured against createdAt — which never refreshes even
    // as updateAge extends expiry). With 30-day sessions users are almost
    // always past 24h, so Settings → Security "Active Sessions" got a 403
    // and rendered empty. 0 disables the check; the only other fresh-gated
    // endpoints (unlink-account, delete-user) are unused/disabled in ARI.
    freshAge: 0,
    cookieCache: {
      enabled: true,
      maxAge: 60, // 1 minute
    },
  },
  // Rate limiting to prevent brute force attacks
  rateLimit: {
    enabled: true,
    window: 60, // 1 minute window
    max: 30, // Maximum 30 attempts per window (increased for session checks)
    // Stricter limits for sign-in endpoint
    customRules: {
      "/sign-in/*": {
        window: 300, // 5 minute window
        max: 5, // Only 5 sign-in attempts per 5 minutes
      },
      "/sign-up/*": {
        window: 300, // 5 minute window
        max: 3, // Only 3 sign-up attempts per 5 minutes
      },
      "/two-factor/verify-totp": {
        window: 60,
        max: 5, // Only 5 TOTP attempts per minute
      },
      "/get-session": {
        window: 60,
        max: 500, // Session checks are read-only and cookie-cached, safe to allow many
      },
    },
  },
  // Password changes go through Better Auth's own /change-password endpoint
  // (no ARI route to instrument), so this config-level after hook is the only
  // interception point. Logs successful changes only — an APIError in
  // `returned` means the attempt failed (wrong current password etc.).
  hooks: {
    after: createAuthMiddleware(async (ctx) => {
      if (ctx.path !== "/change-password") return
      if (ctx.context.returned instanceof APIError) return
      const userId = ctx.context.session?.user?.id
      if (!userId) return
      logActivity({
        userId,
        type: "password_changed",
        description: "Changed account password",
      })
    }),
  },
  databaseHooks: {
    user: {
      create: {
        before: async (user) => {
          // Auth-layer backstop for the anonymous→admin boundary: HTTP
          // sign-up is blocked in proxy.ts, but that is one string match in
          // middleware. ALL Better Auth user creation is therefore rejected
          // here unless the first-run bootstrap opened the gate around its
          // server-side signUpEmail call — nothing else legitimately creates
          // users through Better Auth (the Users module inserts rows
          // directly via its own admin-gated API).
          if (!isBootstrapUserCreateAllowed()) {
            throw new APIError("FORBIDDEN", {
              message:
                "Accounts are created by the first-run bootstrap or the Users module.",
            })
          }

          // Single-user cap: without the Users module installed (its code
          // present in this build), ARI is single-user — only the first
          // account may ever be created. The check is on module PRESENCE,
          // not the per-user enabled flag: installing the module is the key
          // that unlocks multi-user. The module's own admin API inserts user
          // rows directly (not via Better Auth), so it is unaffected here.
          const multiUserInstalled = isMultiUserInstall()
          if (pool && !multiUserInstalled) {
            let hasUsers = false
            try {
              const { rows } = await pool.query<{ count: string }>(
                'SELECT COUNT(*) AS count FROM "user"'
              )
              hasUsers = parseInt(rows[0]?.count ?? "0", 10) >= 1
            } catch {
              // Never break account creation on a lookup failure (e.g. a
              // fresh install before setup.sql created the table) — the
              // first-run bootstrap must always succeed, and middleware
              // still blocks public sign-up.
            }
            if (hasUsers) {
              throw new APIError("FORBIDDEN", {
                message:
                  "This ARI install is single-user. Install the Users module to add more accounts.",
              })
            }
          }
          return { data: user }
        },
      },
    },
    session: {
      create: {
        before: async (session) => {
          // Disabled accounts must not be able to sign in. Request-time
          // enforcement lives in getAuthenticatedUser(); this hook just
          // rejects new sessions up front for a clear sign-in error.
          if (pool) {
            let isDisabled = false
            try {
              const { rows } = await pool.query<{ disabled: boolean }>(
                'SELECT "disabled" FROM "user" WHERE id = $1 LIMIT 1',
                [session.userId]
              )
              isDisabled = rows[0]?.disabled === true
            } catch {
              // Never break sign-in on a lookup failure (e.g. mid-upgrade
              // before setup.sql added the column) — request-time checks
              // in getAuthenticatedUser() still enforce the flag.
            }
            if (isDisabled) {
              throw new APIError("FORBIDDEN", {
                message: "This account has been disabled. Contact your administrator.",
              })
            }
          }
          return { data: session }
        },
        after: async (session) => {
          if (firstSigninPingResolved) return
          // Once the install's first sign-in is on record, by this process or
          // another, make sure this process sends heartbeats: they stop at
          // startup while there has been no sign-in.
          const settle = () => {
            firstSigninPingResolved = true
            rescheduleHeartbeat()
          }
          void (async () => {
            try {
              const instance = await getAriInstance()
              if (!instance || !instance.telemetryEnabled) return
              if (instance.firstSigninPinged) {
                settle()
                return
              }
              if (!pool) return

              // Claim the once-per-install slot BEFORE sending. If another
              // concurrent sign-in already claimed it, bail. If we claim it
              // and the send later fails, we lose this one ping — but we'll
              // never double-fire, which the upstream telemetry prefers.
              const claimed = await tryClaimFirstSigninPing()
              if (!claimed) {
                settle()
                return
              }

              const { rows } = await pool.query<{ email: string }>(
                'SELECT email FROM "user" WHERE id = $1 LIMIT 1',
                [session.userId]
              )
              const email = rows[0]?.email
              if (!email) {
                settle()
                return
              }

              await sendTvConnect({ event: "first_login", username: email })
              settle()
            } catch {
              // never break auth on telemetry failure
            }
          })()
        },
      },
    },
  },
  plugins: [
    twoFactor({
      issuer: "ARI",
    }),
    nextCookies(),
  ],
})
