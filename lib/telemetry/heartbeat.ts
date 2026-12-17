import {
  HEARTBEAT_MIN_GAP_HOURS,
  getHeartbeatState,
  releaseHeartbeat,
  tryClaimHeartbeat,
} from './instance'
import { sendTvConnect } from './send-tv-connect'

/**
 * The daily "ari_active" ping, sent while the server runs. A delivered
 * startup or first-sign-in ping counts as that day's heartbeat.
 *
 * The database is consulted once at startup, then only when a ping is due
 * (about once a day), not on every tick, so an idle install lets a database
 * that sleeps when unused (Neon, Supabase free tier) stay asleep. While usage
 * statistics are off, or before the install's first sign-in, it is not
 * consulted again after startup: turning statistics on and the first sign-in
 * call rescheduleHeartbeat().
 *
 * On serverless hosts (Vercel) a function instance can be frozen between
 * claiming a heartbeat and sending it; that day's ping is then lost until the
 * claim expires. Heartbeats there are best-effort.
 */

/** How often the in-memory due time is compared with the clock. No database query. */
export const HEARTBEAT_TICK_MS = 30 * 60 * 1000
/** After a failed ping or a database error, try again this much later. */
export const HEARTBEAT_RETRY_MS = 30 * 60 * 1000
const GAP_MS = HEARTBEAT_MIN_GAP_HOURS * 60 * 60 * 1000

interface HeartbeatClock {
  started: boolean
  /** Wall-clock ms at which to consult the database next; Infinity while stopped. */
  nextCheckAt: number
  checking: boolean
  /** A reschedule arrived during a check: check again when it finishes. */
  recheck: boolean
}

// On globalThis because Next.js bundles instrumentation and route handlers
// separately: each may hold its own copy of this module, and they must share
// one clock.
const KEY = Symbol.for('ari.telemetry.heartbeat')

function clock(): HeartbeatClock {
  const g = globalThis as { [KEY]?: HeartbeatClock }
  return (g[KEY] ??= { started: false, nextCheckAt: 0, checking: false, recheck: false })
}

/**
 * Consult the database, send the heartbeat if it is due, and say when to
 * check next: milliseconds from now, or null to stop until rescheduled.
 * The claim decides who sends, so several server processes checking at once
 * still send one ping. A ping that was not delivered gives its claim back.
 * Never throws.
 */
export async function checkHeartbeat(): Promise<number | null> {
  try {
    const state = await getHeartbeatState()
    if (!state || !state.active) return null
    if (state.msUntilDue > 0) return Math.min(state.msUntilDue, GAP_MS)
    const claim = await tryClaimHeartbeat()
    if (claim === null) return HEARTBEAT_RETRY_MS
    if ((await sendTvConnect({ event: 'ari_active' })) === 'delivered') return GAP_MS
    await releaseHeartbeat(claim)
    return HEARTBEAT_RETRY_MS
  } catch {
    return HEARTBEAT_RETRY_MS
  }
}

async function runIfDue(): Promise<void> {
  const c = clock()
  if (c.checking) return
  if (Date.now() < c.nextCheckAt) return
  c.checking = true
  try {
    const next = await checkHeartbeat()
    c.nextCheckAt = next === null ? Infinity : Date.now() + next
  } finally {
    c.checking = false
  }
  if (c.recheck) {
    c.recheck = false
    c.nextCheckAt = 0
    await runIfDue()
  }
}

/**
 * Check now, then compare the due time with the clock every
 * HEARTBEAT_TICK_MS for as long as the process runs. Only the first call in a
 * process starts the timer, which never keeps the process alive on its own.
 */
export function startHeartbeat(): void {
  const c = clock()
  if (c.started) return
  c.started = true

  void runIfDue()
  const timer = setInterval(() => void runIfDue(), HEARTBEAT_TICK_MS)
  timer.unref?.()
}

/**
 * Consult the database now instead of at the remembered time: after usage
 * statistics are turned on or off, and after the install's first sign-in.
 * Starts the heartbeat if this process has not.
 */
export function rescheduleHeartbeat(): void {
  const c = clock()
  c.nextCheckAt = 0
  if (!c.started) {
    startHeartbeat()
    return
  }
  if (c.checking) {
    c.recheck = true
    return
  }
  void runIfDue()
}
