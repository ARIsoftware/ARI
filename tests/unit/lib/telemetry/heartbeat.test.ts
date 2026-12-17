/**
 * Tests for lib/telemetry/heartbeat.ts
 *
 * The daily "ari_active" ping: the database is consulted only when a ping is
 * due (not on every 30-minute tick), never while usage statistics are off or
 * before the first sign-in, and a ping that was not delivered is retried.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const KEY = Symbol.for('ari.telemetry.heartbeat')
const HOUR = 60 * 60 * 1000
const GAP = 23 * HOUR
const CLAIM = '2026-12-08 21:24:42.123456-05'

let mockState: ReturnType<typeof vi.fn>
let mockClaim: ReturnType<typeof vi.fn>
let mockRelease: ReturnType<typeof vi.fn>
let mockSend: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.resetModules()
  delete (globalThis as Record<symbol, unknown>)[KEY]
  mockState = vi.fn().mockResolvedValue({ active: true, msUntilDue: 0 })
  mockClaim = vi.fn().mockResolvedValue(CLAIM)
  mockRelease = vi.fn().mockResolvedValue(undefined)
  mockSend = vi.fn().mockResolvedValue('delivered')
  vi.doMock('@/lib/telemetry/instance', () => ({
    HEARTBEAT_MIN_GAP_HOURS: 23,
    getHeartbeatState: mockState,
    tryClaimHeartbeat: mockClaim,
    releaseHeartbeat: mockRelease,
  }))
  vi.doMock('@/lib/telemetry/send-tv-connect', () => ({ sendTvConnect: mockSend }))
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
  delete (globalThis as Record<symbol, unknown>)[KEY]
})

const load = () => import('@/lib/telemetry/heartbeat')
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
}
// Fake only the interval timer and the clock; setImmediate stays real for flush().
const fakeClock = () => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })

// ── checkHeartbeat ─────────────────────────────────────────────────────────────

describe('checkHeartbeat', () => {
  it('stops when there is no database or instance row', async () => {
    mockState.mockResolvedValue(null)
    const { checkHeartbeat } = await load()
    await expect(checkHeartbeat()).resolves.toBeNull()
    expect(mockClaim).not.toHaveBeenCalled()
  })

  it('stops while usage statistics are off or before the first sign-in', async () => {
    mockState.mockResolvedValue({ active: false, msUntilDue: 0 })
    const { checkHeartbeat } = await load()
    await expect(checkHeartbeat()).resolves.toBeNull()
    expect(mockClaim).not.toHaveBeenCalled()
  })

  it('waits until the next heartbeat is due, at most one gap', async () => {
    const { checkHeartbeat } = await load()
    mockState.mockResolvedValue({ active: true, msUntilDue: 5 * HOUR })
    await expect(checkHeartbeat()).resolves.toBe(5 * HOUR)
    mockState.mockResolvedValue({ active: true, msUntilDue: 40 * HOUR })
    await expect(checkHeartbeat()).resolves.toBe(GAP)
    expect(mockClaim).not.toHaveBeenCalled()
  })

  it('sends ari_active when due, and next checks one gap later', async () => {
    const { checkHeartbeat } = await load()
    await expect(checkHeartbeat()).resolves.toBe(GAP)
    expect(mockSend).toHaveBeenCalledWith({ event: 'ari_active' })
    expect(mockRelease).not.toHaveBeenCalled()
  })

  it('sends nothing when another process claimed it first, and checks again later', async () => {
    mockClaim.mockResolvedValue(null)
    const { checkHeartbeat, HEARTBEAT_RETRY_MS } = await load()
    await expect(checkHeartbeat()).resolves.toBe(HEARTBEAT_RETRY_MS)
    expect(mockSend).not.toHaveBeenCalled()
  })

  it.each(['failed', 'skipped'])(
    'gives the claim back and retries when the ping was %s',
    async (result) => {
      mockSend.mockResolvedValue(result)
      const { checkHeartbeat, HEARTBEAT_RETRY_MS } = await load()
      await expect(checkHeartbeat()).resolves.toBe(HEARTBEAT_RETRY_MS)
      expect(mockRelease).toHaveBeenCalledWith(CLAIM)
    },
  )

  it('retries later on a database error', async () => {
    mockState.mockRejectedValue(new Error('DB gone'))
    const { checkHeartbeat, HEARTBEAT_RETRY_MS } = await load()
    await expect(checkHeartbeat()).resolves.toBe(HEARTBEAT_RETRY_MS)
  })
})

// ── startHeartbeat / rescheduleHeartbeat ───────────────────────────────────────

describe('heartbeat clock', () => {
  it('consults the database at start, then not again until the heartbeat is due', async () => {
    fakeClock()
    mockState.mockResolvedValue({ active: true, msUntilDue: 2 * HOUR })
    const { startHeartbeat, HEARTBEAT_TICK_MS } = await load()
    expect(HEARTBEAT_TICK_MS).toBe(30 * 60 * 1000)

    startHeartbeat()
    await flush()
    expect(mockState).toHaveBeenCalledTimes(1)

    // Three ticks inside the two hours: no database query.
    await vi.advanceTimersByTimeAsync(90 * 60 * 1000)
    expect(mockState).toHaveBeenCalledTimes(1)

    // The tick at two hours finds it due.
    mockState.mockResolvedValue({ active: true, msUntilDue: 0 })
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000)
    await flush()
    expect(mockState).toHaveBeenCalledTimes(2)
    expect(mockSend).toHaveBeenCalledTimes(1)

    // After sending, the next query is 23 hours later: 45 ticks with none.
    await vi.advanceTimersByTimeAsync(GAP - 30 * 60 * 1000)
    expect(mockState).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000)
    await flush()
    expect(mockState).toHaveBeenCalledTimes(3)
  })

  it('makes no database queries at all while usage statistics are off', async () => {
    fakeClock()
    mockState.mockResolvedValue({ active: false, msUntilDue: 0 })
    const { startHeartbeat } = await load()
    startHeartbeat()
    await flush()
    await vi.advanceTimersByTimeAsync(7 * 24 * HOUR)
    expect(mockState).toHaveBeenCalledTimes(1)
  })

  it('checks at once when rescheduled, e.g. after usage statistics are turned on', async () => {
    fakeClock()
    mockState.mockResolvedValue({ active: false, msUntilDue: 0 })
    const { startHeartbeat, rescheduleHeartbeat } = await load()
    startHeartbeat()
    await flush()

    mockState.mockResolvedValue({ active: true, msUntilDue: 0 })
    rescheduleHeartbeat()
    await flush()
    expect(mockState).toHaveBeenCalledTimes(2)
    expect(mockSend).toHaveBeenCalledWith({ event: 'ari_active' })
  })

  it('checks again after the current check when rescheduled during it', async () => {
    fakeClock()
    let finishFirst!: (v: unknown) => void
    mockState.mockReturnValueOnce(new Promise((resolve) => (finishFirst = resolve)))
    const { startHeartbeat, rescheduleHeartbeat } = await load()
    startHeartbeat()
    await flush()

    rescheduleHeartbeat() // statistics turned on while the first check still runs
    finishFirst({ active: false, msUntilDue: 0 })
    await flush()
    expect(mockState).toHaveBeenCalledTimes(2)
    expect(mockSend).toHaveBeenCalledTimes(1)
  })

  it('skips a tick that arrives while a check is still running', async () => {
    fakeClock()
    let finish!: (v: unknown) => void
    mockState.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    const { startHeartbeat } = await load()
    startHeartbeat()
    await flush()

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000) // tick during the slow check
    expect(mockState).toHaveBeenCalledTimes(1)
    finish({ active: false, msUntilDue: 0 })
    await flush()
    expect(mockState).toHaveBeenCalledTimes(1)
  })

  it('starts the heartbeat when rescheduled in a process that has not', async () => {
    fakeClock()
    const { rescheduleHeartbeat } = await load()
    rescheduleHeartbeat()
    await flush()
    expect(mockState).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)
  })

  it('starts only once per process, sharing one clock between module copies', async () => {
    fakeClock()
    const first = await load()
    vi.resetModules()
    const second = await load()
    first.startHeartbeat()
    second.startHeartbeat()
    await flush()
    expect(vi.getTimerCount()).toBe(1)
    expect(mockState).toHaveBeenCalledTimes(1)
  })

  it('never keeps the process alive, and works where timers have no unref', async () => {
    const unref = vi.fn()
    const spy = vi.spyOn(globalThis, 'setInterval')
    spy.mockReturnValueOnce({ unref } as unknown as ReturnType<typeof setInterval>)
    let { startHeartbeat } = await load()
    startHeartbeat()
    expect(unref).toHaveBeenCalledTimes(1)

    delete (globalThis as Record<symbol, unknown>)[KEY]
    vi.resetModules()
    spy.mockReturnValueOnce(1 as unknown as ReturnType<typeof setInterval>)
    ;({ startHeartbeat } = await load())
    expect(() => startHeartbeat()).not.toThrow()
    await flush()
  })
})
