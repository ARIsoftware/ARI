import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

// A backup holds every user's rows and a restore rewrites them, so export,
// import, import-validation and verify are admin only. A non-admin must be
// refused before the route reads the upload or touches the database, whatever
// permissions they have been granted.

vi.mock('@/lib/auth-helpers', () => ({ getAuthenticatedUser: vi.fn() }))

const { dbTouched, touch } = vi.hoisted(() => {
  const dbTouched = vi.fn()
  const touch = (what: string) => () => {
    dbTouched(what)
    throw new Error(`database touched: ${what}`)
  }
  return { dbTouched, touch }
})
vi.mock('@/lib/db', () => ({
  getPoolClient: vi.fn(touch('getPoolClient')),
  withAdminDb: vi.fn(touch('withAdminDb')),
  withUserContext: vi.fn(touch('withUserContext')),
}))
vi.mock('@/lib/db/pool', () => ({
  pool: { query: vi.fn(touch('pool.query')), connect: vi.fn(touch('pool.connect')) },
}))
vi.mock('@/lib/db/ensure-schema', () => ({ reapplySchema: vi.fn(touch('reapplySchema')) }))
vi.mock('@/lib/activity-log', () => ({ logActivity: vi.fn() }))
vi.mock('@/lib/auth', () => ({ auth: {} }))
// The generated schema barrel also re-exports modules-custom schemas, which
// tests can't resolve (@/modules/* points at modules-core only); core is enough.
vi.mock('@/lib/db/schema', () => import('@/lib/db/schema/core-schema'))

import { POST as exportBackup } from '@/app/api/backup/export/route'
import { POST as importBackup, PUT as validateBackup } from '@/app/api/backup/import/route'
import { GET as verifyBackup } from '@/app/api/backup/verify/route'
import { getAuthenticatedUser } from '@/lib/auth-helpers'

const mockAuth = vi.mocked(getAuthenticatedUser)

const ALL_PERMISSIONS = {
  manage_users: true,
  manage_admins: true,
  manage_modules: true,
  access_settings: true,
  generate_api_keys: true,
}

function signInAs(role: 'admin' | 'user' | null) {
  mockAuth.mockResolvedValue(
    (role
      ? {
          user: { id: 'u1', email: 'u1@example.com', role, permissions: ALL_PERMISSIONS },
          session: {},
          withRLS: vi.fn(touch('withRLS')),
        }
      : { user: null, session: null, withRLS: null }) as never,
  )
}

// Each request carries a body the route would act on if it got that far.
function backupForm() {
  const form = new FormData()
  form.append('file', new File(['-- ARI backup\n'], 'backup.sql', { type: 'application/sql' }))
  return form
}
const url = (p: string) => `http://localhost:3000/api/backup/${p}`

const routes = [
  {
    name: 'POST /api/backup/export',
    call: () =>
      exportBackup(
        new NextRequest(url('export'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        }),
        undefined,
      ),
  },
  {
    name: 'POST /api/backup/import',
    call: () =>
      importBackup(
        new NextRequest(url('import'), { method: 'POST', body: backupForm() }),
        undefined,
      ),
  },
  {
    name: 'PUT /api/backup/import',
    call: () =>
      validateBackup(
        new NextRequest(url('import'), { method: 'PUT', body: backupForm() }),
        undefined,
      ),
  },
  {
    name: 'GET /api/backup/verify',
    call: () => verifyBackup(new NextRequest(url('verify')), undefined),
  },
]

beforeEach(() => {
  dbTouched.mockClear()
  // An admin is only turned away when backups are switched off; keep them on.
  vi.stubEnv('ALLOW_BACKUP_OPERATIONS', '')
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe.each(routes)('$name', ({ call }) => {
  it('refuses a non-admin, even one holding every permission', async () => {
    signInAs('user')
    const res = await call()
    expect(res.status).toBe(403)
    expect(dbTouched).not.toHaveBeenCalled()
  })

  it('refuses a request with no signed-in user', async () => {
    signInAs(null)
    const res = await call()
    expect(res.status).toBe(401)
    expect(dbTouched).not.toHaveBeenCalled()
  })

  it('lets an admin past the role check', async () => {
    // Shows the 403 above comes from the role check, not from the request:
    // the same request from an admin goes on to the database (mocked to fail).
    signInAs('admin')
    const res = await call()
    expect(res.status).not.toBe(401)
    expect(res.status).not.toBe(403)
  })
})
