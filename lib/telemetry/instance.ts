import { pool } from "@/lib/db/pool"

export interface AriInstance {
  id: string
  telemetryEnabled: boolean
  firstSigninPinged: boolean
}

/**
 * Read the singleton ari_instance row. Defensively inserts one if missing
 * (e.g. for installs that pre-date this table and never ran the migration).
 * Returns null if the DB is unreachable or the table doesn't exist yet.
 */
type AriInstanceRow = { id: string; telemetry_enabled: boolean; first_signin_pinged: boolean }

const mapRow = (r: AriInstanceRow): AriInstance => ({
  id: r.id,
  telemetryEnabled: r.telemetry_enabled,
  firstSigninPinged: r.first_signin_pinged,
})

export async function getAriInstance(): Promise<AriInstance | null> {
  if (!pool) return null
  try {
    const { rows } = await pool.query<AriInstanceRow>(
      'SELECT id, telemetry_enabled, first_signin_pinged FROM "ari_instance" LIMIT 1'
    )
    if (rows.length > 0) return mapRow(rows[0])
    const inserted = await pool.query<AriInstanceRow>(
      'INSERT INTO "ari_instance" ("telemetry_enabled") VALUES (TRUE) RETURNING id, telemetry_enabled, first_signin_pinged'
    )
    return mapRow(inserted.rows[0])
  } catch {
    return null
  }
}

export async function setTelemetryEnabled(enabled: boolean): Promise<void> {
  if (!pool) return
  await pool.query('UPDATE "ari_instance" SET "telemetry_enabled" = $1', [enabled])
}

/**
 * Atomic compare-and-set: flip first_signin_pinged from FALSE to TRUE.
 * Returns true only if this call won the race (the flag was FALSE and is
 * now TRUE). Callers should send the first-login ping only when this
 * returns true — prevents duplicate pings under concurrent sign-ins.
 */
export async function tryClaimFirstSigninPing(): Promise<boolean> {
  if (!pool) return false
  try {
    const { rows } = await pool.query<{ id: string }>(
      'UPDATE "ari_instance" SET "first_signin_pinged" = TRUE WHERE "first_signin_pinged" = FALSE RETURNING id'
    )
    return rows.length > 0
  } catch {
    return false
  }
}

/**
 * Minimum time between two daily heartbeats. Under 24 hours on purpose: with
 * checks every 30 minutes, a 24-hour minimum would let the gap creep past a
 * day and leave some calendar days with no heartbeat at all.
 */
export const HEARTBEAT_MIN_GAP_HOURS = 23

/**
 * Atomically claim this install's daily heartbeat. Succeeds only when telemetry
 * is on, the install has had its first sign-in, and the last heartbeat (or
 * other delivered ping, see countPingAsHeartbeat) is at least
 * HEARTBEAT_MIN_GAP_HOURS old, or there is none. Only the caller that won gets
 * a claim back (the stamp it wrote, for releaseHeartbeat); everyone else gets
 * null. Several server processes (e.g. Vercel instances) may check at once,
 * and only one may send. Uses the database clock so they all agree.
 */
export async function tryClaimHeartbeat(): Promise<string | null> {
  if (!pool) return null
  try {
    const { rows } = await pool.query<{ claim: string }>(
      `UPDATE "ari_instance" SET "last_heartbeat_at" = NOW()
       WHERE "telemetry_enabled" AND "first_signin_pinged"
         AND ("last_heartbeat_at" IS NULL
              OR "last_heartbeat_at" <= NOW() - make_interval(hours => $1::int))
       RETURNING "last_heartbeat_at"::text AS claim`,
      [HEARTBEAT_MIN_GAP_HOURS]
    )
    return rows[0]?.claim ?? null
  } catch {
    return null
  }
}

/**
 * A delivered startup or first-sign-in ping also counts as that day's
 * heartbeat, so the heartbeat does not follow it seconds later.
 */
export async function countPingAsHeartbeat(): Promise<void> {
  if (!pool) return
  try {
    await pool.query('UPDATE "ari_instance" SET "last_heartbeat_at" = NOW()')
  } catch {
    // the heartbeat may then follow the ping; harmless
  }
}

export interface HeartbeatState {
  /** Telemetry is on and the install has had its first sign-in. */
  active: boolean
  /** Milliseconds until a heartbeat may next be claimed; 0 when one is due. */
  msUntilDue: number
}

/**
 * Whether this install sends heartbeats, and when the next one is due, by the
 * database clock. Null without a database or an ari_instance row. Throws on
 * a database error, so the caller can try again later.
 */
export async function getHeartbeatState(): Promise<HeartbeatState | null> {
  if (!pool) return null
  const { rows } = await pool.query<{ active: boolean; seconds_until_due: number | null }>(
    `SELECT "telemetry_enabled" AND "first_signin_pinged" AS active,
            GREATEST(0, CEIL(EXTRACT(EPOCH FROM
              "last_heartbeat_at" + make_interval(hours => $1::int) - NOW())))::int AS seconds_until_due
     FROM "ari_instance" LIMIT 1`,
    [HEARTBEAT_MIN_GAP_HOURS]
  )
  if (rows.length === 0) return null
  return { active: rows[0].active === true, msUntilDue: (rows[0].seconds_until_due ?? 0) * 1000 }
}

/**
 * Give back a claimed heartbeat whose ping did not reach ARI-API, so the next
 * check retries instead of waiting a day. Only while the stamp is still this
 * claim's: a process frozen mid-ping (serverless) may come back after someone
 * else has claimed or pinged, and must not erase that.
 */
export async function releaseHeartbeat(claim: string): Promise<void> {
  if (!pool) return
  try {
    await pool.query(
      'UPDATE "ari_instance" SET "last_heartbeat_at" = NULL WHERE "last_heartbeat_at" = $1::timestamptz',
      [claim]
    )
  } catch {
    // the claim simply expires after HEARTBEAT_MIN_GAP_HOURS
  }
}
