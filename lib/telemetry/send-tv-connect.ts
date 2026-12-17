import { MODULES_API_BASE } from "@/lib/license-helpers"
import { pool } from "@/lib/db/pool"
import { countPingAsHeartbeat, getAriInstance } from "./instance"

export type TelemetryEvent = "ari_started" | "first_login" | "ari_active"

/**
 * - "delivered": ARI-API answered. A 4xx counts too: the same ping would be
 *   rejected again, so retrying is pointless.
 * - "skipped":   not sent (no instance row, telemetry off, or gated).
 * - "failed":    network error, timeout, 429 or 5xx — worth retrying.
 */
export type TvConnectResult = "delivered" | "skipped" | "failed"

const PLATFORM: "darwin" | "linux" | "windows" =
  process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux"

/**
 * Fire-and-forget telemetry ping. Swallows all errors silently so it can
 * never break startup or sign-in. Three trigger paths:
 *   - "ari_started"  — sent on every server-process startup, but only AFTER
 *                      the first sign-in has occurred (gated on
 *                      first_signin_pinged so we don't emit "started"
 *                      events for installs that have never been used).
 *   - "first_login"  — sent exactly once per install, the first time any
 *                      user successfully signs in. Carries that user's
 *                      email as `username`. The caller is responsible for
 *                      claiming the once-per-install slot via
 *                      tryClaimFirstSigninPing() before invoking this.
 *   - "ari_active"   — daily heartbeat while the server runs. Sent by
 *                      lib/telemetry/heartbeat.ts, which claims the slot via
 *                      tryClaimHeartbeat() and uses the result to retry.
 */
export async function sendTvConnect(opts: { event?: TelemetryEvent; username?: string } = {}): Promise<TvConnectResult> {
  const event: TelemetryEvent = opts.event ?? "ari_started"
  try {
    const instance = await getAriInstance()
    if (!instance || !instance.telemetryEnabled) return "skipped"

    // Startup pings only fire after the first sign-in has registered the install.
    if (event === "ari_started" && !instance.firstSigninPinged) return "skipped"

    let username = opts.username ?? ""
    if (!username && pool) {
      try {
        // Always the install's first account (its owner). Without ORDER BY,
        // Postgres may return any row, so multi-user installs would report a
        // different user's email from one startup to the next.
        const { rows } = await pool.query<{ email: string }>(
          'SELECT email FROM "user" ORDER BY "createdAt" ASC, id ASC LIMIT 1'
        )
        if (rows.length > 0) username = rows[0].email || ""
      } catch {
        // user table may not exist yet on first boot
      }
    }

    const payload = {
      instance_id: instance.id,
      event,
      ari_version: process.env.NEXT_PUBLIC_ARI_VERSION || "0.0.0",
      platform: PLATFORM,
      timestamp: new Date().toISOString(),
      username,
    }

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 5000)
    try {
      const res = await fetch(`${MODULES_API_BASE}/tv/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      })
      if (res.status >= 500 || res.status === 429) return "failed"
      if (!res.ok) {
        // Not retried: the same ping would be rejected again. Most likely an
        // ARI-API that predates this event; say so instead of losing it silently.
        console.warn(`[telemetry] ${MODULES_API_BASE} rejected the "${event}" usage ping (HTTP ${res.status})`)
        return "delivered"
      }
      if (event !== "ari_active") await countPingAsHeartbeat()
      return "delivered"
    } finally {
      clearTimeout(timeout)
    }
  } catch {
    return "failed"
  }
}
