import { DatabaseSync } from 'node:sqlite'
import { betterAuth } from 'better-auth'
import { getMigrations } from 'better-auth/db/migration'
import { toNextJsHandler } from 'better-auth/next-js'
import { twoFactor } from 'better-auth/plugins/two-factor'
import { Pool } from 'pg'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AUTH_DATABASE_UNAVAILABLE,
  AUTH_FAILURE_MESSAGES,
  AUTH_RESTART_REQUIRED,
  classifyAuthFailure,
  withAuthFailureResponse,
} from '@/lib/auth-failure'

// The shape of Better Auth's SchemaMismatchError, which ARI cannot import.
function schemaMismatch() {
  return Object.assign(new Error('Database schema mismatch'), {
    code: 'SCHEMA_MISMATCH',
    findings: [],
  })
}

describe('classifyAuthFailure', () => {
  it('reads a schema mismatch as needing a restart', () => {
    expect(classifyAuthFailure(schemaMismatch())).toBe(AUTH_RESTART_REQUIRED)
  })

  it.each([
    'ECONNREFUSED',
    'ECONNRESET',
    'ENOTFOUND',
    'ETIMEDOUT',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'EAI_AGAIN',
    '57P01',
    '57P02',
    '57P03',
    '3D000',
    '28P01',
    '28000',
    '08006',
    '08001',
  ])('reads code %s as the database being unreachable', (code) => {
    expect(classifyAuthFailure(Object.assign(new Error('x'), { code }))).toBe(
      AUTH_DATABASE_UNAVAILABLE,
    )
  })

  it('reads a refused connection to localhost, which has no message, by its code', () => {
    const err = Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' })
    expect(classifyAuthFailure(err)).toBe(AUTH_DATABASE_UNAVAILABLE)
  })

  it('looks through wrapped errors', () => {
    const err = new Error('Failed query', { cause: { code: 'ECONNREFUSED' } })
    expect(classifyAuthFailure(err)).toBe(AUTH_DATABASE_UNAVAILABLE)
  })

  it.each(['Connection terminated unexpectedly', 'timeout exceeded when trying to connect'])(
    'reads the code-less pg message "%s" as the database being unreachable',
    (message) => {
      expect(classifyAuthFailure(new Error(message))).toBe(AUTH_DATABASE_UNAVAILABLE)
    },
  )

  it.each([
    ['a query error', Object.assign(new Error('syntax error'), { code: '42601' })],
    ['an error without a code', new Error('something else')],
    ['a non-error value', 'boom'],
    ['null', null],
  ])('leaves %s unexplained', (_label, err) => {
    expect(classifyAuthFailure(err)).toBeNull()
  })
})

describe('withAuthFailureResponse', () => {
  afterEach(() => vi.restoreAllMocks())

  it('passes a response through untouched', async () => {
    const response = new Response('ok')
    expect(await withAuthFailureResponse(async () => response)).toBe(response)
  })

  it('answers a schema mismatch with a 503 the sign-in form recognises', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const err = schemaMismatch()
    const res = await withAuthFailureResponse(async () => {
      throw err
    })
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({
      code: AUTH_RESTART_REQUIRED,
      message: AUTH_FAILURE_MESSAGES[AUTH_RESTART_REQUIRED],
    })
    // The log keeps Better Auth's error, which names the missing columns.
    expect(logged).toHaveBeenCalledWith(`[auth] ${AUTH_RESTART_REQUIRED}:`, err)
  })

  it('rethrows any other error unchanged', async () => {
    const err = new Error('something else')
    await expect(
      withAuthFailureResponse(async () => {
        throw err
      }),
    ).rejects.toBe(err)
  })
})

// The checks above use stand-in errors. These run real Better Auth, so they
// fail if an upgrade stops letting these errors escape its handler or changes
// how it reports them, which would bring back the unexplained 500.
describe('with a real Better Auth', () => {
  const baseOptions = {
    secret: 'test-secret-for-auth-failure-tests-only',
    baseURL: 'http://localhost:3000',
    plugins: [twoFactor()],
    logger: { disabled: true },
  }

  function getSession(auth: { handler: (request: Request) => Promise<Response> }) {
    const { GET } = toNextJsHandler(auth)
    return withAuthFailureResponse(() =>
      GET(new Request('http://localhost:3000/api/auth/get-session')),
    )
  }

  async function migratedDatabase() {
    const database = new DatabaseSync(':memory:')
    const { runMigrations } = await getMigrations({ ...baseOptions, database })
    await runMigrations()
    return database
  }

  afterEach(() => vi.restoreAllMocks())

  it('answers a missing column with restart-required until a restart', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const database = await migratedDatabase()
    database.exec('ALTER TABLE "twoFactor" DROP COLUMN "lockedUntil"')

    const auth = betterAuth({ ...baseOptions, database })
    const res = await getSession(auth)
    expect(res.status).toBe(503)
    expect((await res.json()).code).toBe(AUTH_RESTART_REQUIRED)

    // Adding the column back does not help the running instance...
    database.exec('ALTER TABLE "twoFactor" ADD COLUMN "lockedUntil" DATE')
    expect((await getSession(auth)).status).toBe(503)

    // ...but a fresh one, as after a restart, works.
    expect((await getSession(betterAuth({ ...baseOptions, database }))).status).toBe(200)
  })

  it('answers an unreachable database with database-unavailable', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    // Port 1 on loopback refuses at once, so this never waits on the network.
    const database = new Pool({ connectionString: 'postgres://user:pass@127.0.0.1:1/none' })
    try {
      const res = await getSession(betterAuth({ ...baseOptions, database }))
      expect(res.status).toBe(503)
      expect((await res.json()).code).toBe(AUTH_DATABASE_UNAVAILABLE)
    } finally {
      await database.end()
    }
  })
})
