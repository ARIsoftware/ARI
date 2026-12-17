/**
 * Tests for lib/telemetry/instance.ts
 *
 * Covers getAriInstance(), setTelemetryEnabled(), tryClaimFirstSigninPing(),
 * tryClaimHeartbeat(), countPingAsHeartbeat(), releaseHeartbeat(), getHeartbeatState().
 * All pool queries are mocked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

let mockQuery: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.resetModules()
  mockQuery = vi.fn()
})

async function loadInstance(pool: { query: ReturnType<typeof vi.fn> } | null) {
  vi.doMock('@/lib/db/pool', () => ({ pool }))
  return await import('@/lib/telemetry/instance')
}

// ── getAriInstance ─────────────────────────────────────────────────────────────

describe('getAriInstance', () => {
  it('returns null when pool is null', async () => {
    const { getAriInstance } = await loadInstance(null)
    const result = await getAriInstance()
    expect(result).toBeNull()
  })

  it('returns mapped AriInstance when row exists', async () => {
    mockQuery.mockResolvedValue({
      rows: [{ id: 'inst-1', telemetry_enabled: true, first_signin_pinged: false }],
    })
    const { getAriInstance } = await loadInstance({ query: mockQuery })
    const result = await getAriInstance()

    expect(result).toEqual({
      id: 'inst-1',
      telemetryEnabled: true,
      firstSigninPinged: false,
    })
  })

  it('inserts a row when none exists and returns the inserted row', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [] }) // SELECT returns empty
      .mockResolvedValueOnce({
        rows: [{ id: 'new-inst', telemetry_enabled: true, first_signin_pinged: false }],
      }) // INSERT RETURNING

    const { getAriInstance } = await loadInstance({ query: mockQuery })
    const result = await getAriInstance()

    expect(result).toEqual({
      id: 'new-inst',
      telemetryEnabled: true,
      firstSigninPinged: false,
    })
    // Should have called query twice: SELECT then INSERT
    expect(mockQuery).toHaveBeenCalledTimes(2)
  })

  it('returns null on DB error (catch branch)', async () => {
    mockQuery.mockRejectedValue(new Error('connection error'))
    const { getAriInstance } = await loadInstance({ query: mockQuery })
    const result = await getAriInstance()
    expect(result).toBeNull()
  })

  it('maps firstSigninPinged=true correctly', async () => {
    mockQuery.mockResolvedValue({
      rows: [{ id: 'inst-2', telemetry_enabled: false, first_signin_pinged: true }],
    })
    const { getAriInstance } = await loadInstance({ query: mockQuery })
    const result = await getAriInstance()
    expect(result?.firstSigninPinged).toBe(true)
    expect(result?.telemetryEnabled).toBe(false)
  })
})

// ── setTelemetryEnabled ────────────────────────────────────────────────────────

describe('setTelemetryEnabled', () => {
  it('does nothing when pool is null', async () => {
    const { setTelemetryEnabled } = await loadInstance(null)
    await expect(setTelemetryEnabled(true)).resolves.toBeUndefined()
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('calls pool.query with enabled=true', async () => {
    mockQuery.mockResolvedValue({})
    const { setTelemetryEnabled } = await loadInstance({ query: mockQuery })
    await setTelemetryEnabled(true)

    expect(mockQuery).toHaveBeenCalledWith(
      expect.stringContaining('telemetry_enabled'),
      [true]
    )
  })

  it('calls pool.query with enabled=false', async () => {
    mockQuery.mockResolvedValue({})
    const { setTelemetryEnabled } = await loadInstance({ query: mockQuery })
    await setTelemetryEnabled(false)

    expect(mockQuery).toHaveBeenCalledWith(
      expect.stringContaining('telemetry_enabled'),
      [false]
    )
  })
})

// ── tryClaimFirstSigninPing ────────────────────────────────────────────────────

describe('tryClaimFirstSigninPing', () => {
  it('returns false when pool is null', async () => {
    const { tryClaimFirstSigninPing } = await loadInstance(null)
    const result = await tryClaimFirstSigninPing()
    expect(result).toBe(false)
  })

  it('returns true when UPDATE changes a row (wins the race)', async () => {
    mockQuery.mockResolvedValue({ rows: [{ id: 'inst-1' }] })
    const { tryClaimFirstSigninPing } = await loadInstance({ query: mockQuery })
    const result = await tryClaimFirstSigninPing()
    expect(result).toBe(true)
  })

  it('returns false when UPDATE changes no rows (already pinged)', async () => {
    mockQuery.mockResolvedValue({ rows: [] })
    const { tryClaimFirstSigninPing } = await loadInstance({ query: mockQuery })
    const result = await tryClaimFirstSigninPing()
    expect(result).toBe(false)
  })

  it('returns false on DB error (catch branch)', async () => {
    mockQuery.mockRejectedValue(new Error('DB error'))
    const { tryClaimFirstSigninPing } = await loadInstance({ query: mockQuery })
    const result = await tryClaimFirstSigninPing()
    expect(result).toBe(false)
  })
})

// ── tryClaimHeartbeat / releaseHeartbeat ───────────────────────────────────────

describe('tryClaimHeartbeat', () => {
  it('returns null when pool is null', async () => {
    const { tryClaimHeartbeat } = await loadInstance(null)
    await expect(tryClaimHeartbeat()).resolves.toBeNull()
  })

  it('returns the stamp it wrote when the UPDATE claims the row', async () => {
    mockQuery.mockResolvedValue({ rows: [{ claim: '2026-12-08 21:24:42.123456-05' }] })
    const { tryClaimHeartbeat } = await loadInstance({ query: mockQuery })
    await expect(tryClaimHeartbeat()).resolves.toBe('2026-12-08 21:24:42.123456-05')
  })

  it('returns null when nothing is due (no row updated)', async () => {
    mockQuery.mockResolvedValue({ rows: [] })
    const { tryClaimHeartbeat } = await loadInstance({ query: mockQuery })
    await expect(tryClaimHeartbeat()).resolves.toBeNull()
  })

  it('returns null on DB error, e.g. before the column exists', async () => {
    mockQuery.mockRejectedValue(new Error('column "last_heartbeat_at" does not exist'))
    const { tryClaimHeartbeat } = await loadInstance({ query: mockQuery })
    await expect(tryClaimHeartbeat()).resolves.toBeNull()
  })

  it('claims only for opted-in, used installs whose last ping is old enough, on the DB clock', async () => {
    mockQuery.mockResolvedValue({ rows: [] })
    const { tryClaimHeartbeat, HEARTBEAT_MIN_GAP_HOURS } = await loadInstance({ query: mockQuery })
    await tryClaimHeartbeat()

    const [sql, params] = mockQuery.mock.calls[0]
    const flat = sql.replace(/\s+/g, ' ')
    expect(flat).toContain('SET "last_heartbeat_at" = NOW()')
    expect(flat).toContain('WHERE "telemetry_enabled" AND "first_signin_pinged"')
    expect(flat).toContain(
      '("last_heartbeat_at" IS NULL OR "last_heartbeat_at" <= NOW() - make_interval(hours => $1::int))'
    )
    // Returned as text so it compares exactly (microseconds) when released.
    expect(flat).toContain('RETURNING "last_heartbeat_at"::text AS claim')
    expect(params).toEqual([HEARTBEAT_MIN_GAP_HOURS])
    // Under 24h so that, with checks every 30 minutes, every calendar day gets one.
    expect(HEARTBEAT_MIN_GAP_HOURS).toBe(23)
  })
})

describe('countPingAsHeartbeat', () => {
  it('does nothing when pool is null', async () => {
    const { countPingAsHeartbeat } = await loadInstance(null)
    await expect(countPingAsHeartbeat()).resolves.toBeUndefined()
  })

  it('stamps the heartbeat time', async () => {
    mockQuery.mockResolvedValue({ rows: [] })
    const { countPingAsHeartbeat } = await loadInstance({ query: mockQuery })
    await countPingAsHeartbeat()
    expect(mockQuery).toHaveBeenCalledWith('UPDATE "ari_instance" SET "last_heartbeat_at" = NOW()')
  })

  it('swallows DB errors', async () => {
    mockQuery.mockRejectedValue(new Error('DB gone'))
    const { countPingAsHeartbeat } = await loadInstance({ query: mockQuery })
    await expect(countPingAsHeartbeat()).resolves.toBeUndefined()
  })
})

describe('releaseHeartbeat', () => {
  it('does nothing when pool is null', async () => {
    const { releaseHeartbeat } = await loadInstance(null)
    await expect(releaseHeartbeat('2026-12-08 21:24:42.123456-05')).resolves.toBeUndefined()
  })

  it('clears only its own claim, so a newer claim or ping is never erased', async () => {
    mockQuery.mockResolvedValue({ rows: [] })
    const { releaseHeartbeat } = await loadInstance({ query: mockQuery })
    await releaseHeartbeat('2026-12-08 21:24:42.123456-05')
    expect(mockQuery).toHaveBeenCalledWith(
      'UPDATE "ari_instance" SET "last_heartbeat_at" = NULL WHERE "last_heartbeat_at" = $1::timestamptz',
      ['2026-12-08 21:24:42.123456-05']
    )
  })

  it('swallows DB errors', async () => {
    mockQuery.mockRejectedValue(new Error('DB gone'))
    const { releaseHeartbeat } = await loadInstance({ query: mockQuery })
    await expect(releaseHeartbeat('2026-12-08 21:24:42.123456-05')).resolves.toBeUndefined()
  })
})

describe('getHeartbeatState', () => {
  it('returns null without a pool or an instance row', async () => {
    let { getHeartbeatState } = await loadInstance(null)
    await expect(getHeartbeatState()).resolves.toBeNull()

    vi.resetModules()
    mockQuery.mockResolvedValue({ rows: [] })
    ;({ getHeartbeatState } = await loadInstance({ query: mockQuery }))
    await expect(getHeartbeatState()).resolves.toBeNull()
  })

  it('reports whether heartbeats are active and the time until the next one, in ms', async () => {
    mockQuery.mockResolvedValue({ rows: [{ active: true, seconds_until_due: 90 }] })
    const { getHeartbeatState, HEARTBEAT_MIN_GAP_HOURS } = await loadInstance({ query: mockQuery })
    await expect(getHeartbeatState()).resolves.toEqual({ active: true, msUntilDue: 90_000 })

    const [sql, params] = mockQuery.mock.calls[0]
    const flat = sql.replace(/\s+/g, ' ')
    expect(flat).toContain('"telemetry_enabled" AND "first_signin_pinged" AS active')
    expect(flat).toContain('"last_heartbeat_at" + make_interval(hours => $1::int) - NOW()')
    expect(params).toEqual([HEARTBEAT_MIN_GAP_HOURS])
  })

  it('treats a missing countdown (never sent) as due, and a null flag as inactive', async () => {
    mockQuery.mockResolvedValue({ rows: [{ active: null, seconds_until_due: null }] })
    const { getHeartbeatState } = await loadInstance({ query: mockQuery })
    await expect(getHeartbeatState()).resolves.toEqual({ active: false, msUntilDue: 0 })
  })

  it('throws on a database error so the caller can retry', async () => {
    mockQuery.mockRejectedValue(new Error('DB gone'))
    const { getHeartbeatState } = await loadInstance({ query: mockQuery })
    await expect(getHeartbeatState()).rejects.toThrow('DB gone')
  })
})
