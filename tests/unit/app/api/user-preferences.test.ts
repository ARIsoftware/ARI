import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { drizzle } from 'drizzle-orm/node-postgres'

// PUT /api/user-preferences is an upsert. A partial body such as
// { welcome_dismissed: true } once wiped the rest of the profile, because
// absent fields were written as NULL. The route relies on Drizzle leaving
// undefined fields out of the INSERT and the ON CONFLICT SET, so these tests
// build the route's real query and check the SQL it would run: only the
// fields sent may be written. user_preferences is per-user, so every query
// must also be scoped to the signed-in user.

vi.mock('@/lib/auth-helpers', () => ({ getAuthenticatedUser: vi.fn() }))
vi.mock('@/lib/activity-log', () => ({ logActivity: vi.fn() }))
// The generated schema barrel also re-exports modules-custom schemas, which
// tests can't resolve (@/modules/* points at modules-core only); core is enough.
vi.mock('@/lib/db/schema', () => import('@/lib/db/schema/core-schema'))

import { GET, PUT } from '@/app/api/user-preferences/route'
import { getAuthenticatedUser } from '@/lib/auth-helpers'

const mockAuth = vi.mocked(getAuthenticatedUser)

type Query = { sql: string; params: unknown[] }
let queries: Query[]

// A Drizzle instance with no connection: the route's callback builds its real
// query on it, and we record the SQL instead of running it.
const mockDb = drizzle.mock()
const withRLS = vi.fn(async (fn: (db: typeof mockDb) => { toSQL(): Query }) => {
  queries.push(fn(mockDb).toSQL())
  return [{ userId: 'u1' }]
})

beforeEach(() => {
  queries = []
  withRLS.mockClear()
  mockAuth.mockResolvedValue({
    user: { id: 'u1', email: 'u1@example.com', role: 'user', permissions: {} },
    session: {},
    withRLS,
  } as never)
})

function put(body: Record<string, unknown>) {
  return PUT(
    new NextRequest('http://localhost:3000/api/user-preferences', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    undefined,
  )
}

const PROFILE_COLUMNS = [
  'name',
  'email',
  'title',
  'company_name',
  'country',
  'city',
  'linkedin_url',
  'timezone',
  'welcome_dismissed',
]

/** Columns the upsert writes, each with the value it would write. */
function upsertOf(q: Query) {
  const m = q.sql.match(
    /^insert into "user_preferences" \((.+?)\) values \((.+?)\) on conflict \("user_id"\) do update set (.+?) returning/,
  )
  if (!m) throw new Error(`not the expected upsert: ${q.sql}`)
  const value = (placeholder: string) =>
    placeholder === 'default' ? 'DEFAULT' : q.params[Number(placeholder.slice(1)) - 1]
  const cols = m[1].split(', ').map((c) => c.replace(/"/g, ''))
  const vals = m[2].split(', ')
  const insert = Object.fromEntries(cols.map((c, i) => [c, value(vals[i])]))
  const set = Object.fromEntries(
    m[3].split(', ').map((pair) => {
      const [col, placeholder] = pair.split(' = ')
      return [col.replace(/"/g, ''), value(placeholder)]
    }),
  )
  return { insert, set }
}

describe('PUT /api/user-preferences', () => {
  it('writes only the field that was sent', async () => {
    const res = await put({ welcome_dismissed: true })
    expect(res.status).toBe(200)

    const { insert, set } = upsertOf(queries[0])
    expect(Object.keys(set).sort()).toEqual(['updated_at', 'welcome_dismissed'])
    expect(set.welcome_dismissed).toBe(true)
    // A first save inserts the row: unsent columns take their defaults, not NULL.
    for (const col of PROFILE_COLUMNS.filter((c) => c !== 'welcome_dismissed')) {
      expect(insert[col], col).toBe('DEFAULT')
    }
  })

  it('writes every field that was sent, and nothing else', async () => {
    await put({ city: 'Lisbon', timezone: 'Europe/Lisbon' })
    const { set } = upsertOf(queries[0])
    expect(set).toEqual({
      city: 'Lisbon',
      timezone: 'Europe/Lisbon',
      updated_at: expect.any(String),
    })
  })

  it('clears a field sent as an empty string', async () => {
    await put({ city: '' })
    const { set } = upsertOf(queries[0])
    expect(Object.keys(set).sort()).toEqual(['city', 'updated_at'])
    expect(set.city).toBeNull()
  })

  it('always writes the row for the signed-in user', async () => {
    await put({ name: 'Ada', user_id: 'someone-else', userId: 'someone-else' })
    const { insert, set } = upsertOf(queries[0])
    expect(insert.user_id).toBe('u1')
    expect(set).not.toHaveProperty('user_id')
    expect(queries[0].params).not.toContain('someone-else')
  })

  it('rejects an invalid field without writing anything', async () => {
    const res = await put({ email: 'not-an-email' })
    expect(res.status).toBe(400)
    expect(withRLS).not.toHaveBeenCalled()
  })

  it('requires a signed-in user', async () => {
    mockAuth.mockResolvedValue({ user: null, session: null, withRLS: null } as never)
    const res = await put({ name: 'Ada' })
    expect(res.status).toBe(401)
    expect(withRLS).not.toHaveBeenCalled()
  })
})

describe('GET /api/user-preferences', () => {
  it("reads only the signed-in user's row", async () => {
    await GET(new NextRequest('http://localhost:3000/api/user-preferences'), undefined)
    expect(queries[0].sql).toMatch(
      /from "user_preferences" where "user_preferences"\."user_id" = \$1/,
    )
    expect(queries[0].params[0]).toBe('u1')
  })
})
