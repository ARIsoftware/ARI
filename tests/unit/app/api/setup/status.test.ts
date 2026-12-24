import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { ENV_REGISTRY } from '@/lib/env-registry'

// This route answers anyone, signed in or not. `existingEnv` says what
// .env.local holds (true/false only), so it goes to the same callers as the
// list of missing settings, and only on a local install, where the wizard
// saves a .env.local.

const state = vi.hoisted(() => ({
  users: 'no-users' as 'no-users' | 'no-table' | 'no-pool' | 'has-users' | 'db-error',
  user: null as { role: string } | null,
}))

vi.mock('@/lib/auth-helpers', () => ({
  checkUsersExistInDb: vi.fn(async () => ({ status: state.users })),
  getAuthenticatedUser: vi.fn(async () => ({ user: state.user })),
}))
vi.mock('@/lib/modules/public-route-security', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/modules/public-route-security')>()),
  checkRateLimit: vi.fn(() => true),
}))

const REQUIRED = ENV_REGISTRY.filter((s) => s.required).map((s) => s.key)
const SECRET = 'a-secret-that-must-never-be-sent'
const DB_PASSWORD = 'db-password-never-sent'

let dir: string

// A fresh copy of the route per request: it remembers the users check for 10s.
async function status(): Promise<Record<string, unknown>> {
  vi.resetModules()
  const { GET } = await import('@/app/api/setup/status/route')
  // No route params: the context is unused.
  const res = await GET(new NextRequest('http://localhost:3000/api/setup/status'), undefined)
  expect(res.status).toBe(200)
  return res.json()
}

function setupComplete(complete: boolean) {
  for (const key of REQUIRED) vi.stubEnv(key, complete ? `set-${key}` : '')
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-setup-status-'))
  fs.writeFileSync(
    path.join(dir, '.env.local'),
    `BETTER_AUTH_SECRET=${SECRET}\nDATABASE_URL=postgresql://ari:${DB_PASSWORD}@localhost:5432/ari\n`,
  )
  vi.spyOn(process, 'cwd').mockReturnValue(dir)
  vi.stubEnv('ARI_DEPLOYMENT_TARGET', 'local')
  setupComplete(false)
  state.users = 'no-users'
  state.user = null
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('GET /api/setup/status: existingEnv', () => {
  it('tells the first-run wizard what .env.local holds, as true/false only', async () => {
    const body = await status()
    expect(body.existingEnv).toMatchObject({
      file: true,
      betterAuthSecret: true,
      databaseUrl: true,
    })
    const sent = JSON.stringify(body)
    expect(sent).not.toContain(SECRET)
    expect(sent).not.toContain(DB_PASSWORD)
  })

  it.each(['vercel', 'cloudflare'])(
    'leaves it out on %s, which has no .env.local',
    async (target) => {
      vi.stubEnv('ARI_DEPLOYMENT_TARGET', target)
      const body = await status()
      expect(body).not.toHaveProperty('existingEnv')
      expect(body).toHaveProperty('missing')
    },
  )

  it.each([
    ['an anonymous caller', true, null],
    ['an anonymous caller', false, null],
    ['a signed-in user who is not an admin', true, { role: 'user' }],
    ['a signed-in user who is not an admin', false, { role: 'user' }],
  ])(
    'hides it from %s once users exist, setup complete or not (%s)',
    async (_who, complete, user) => {
      state.users = 'has-users'
      state.user = user
      setupComplete(complete)
      const body = await status()
      expect(body).not.toHaveProperty('existingEnv')
      expect(body).not.toHaveProperty('missing')
    },
  )

  it('shows it to an admin of a configured ARI', async () => {
    state.users = 'has-users'
    state.user = { role: 'admin' }
    setupComplete(true)
    expect((await status()).existingEnv).toMatchObject({ file: true, betterAuthSecret: true })
  })

  it('shows it, like the missing settings, when the database is unreachable during setup, but not after', async () => {
    state.users = 'db-error'
    expect(await status()).toHaveProperty('existingEnv')
    setupComplete(true)
    expect(await status()).not.toHaveProperty('existingEnv')
  })

  it('leaves it out, and still answers, when .env.local cannot be read', async () => {
    fs.rmSync(path.join(dir, '.env.local'))
    fs.mkdirSync(path.join(dir, '.env.local'))
    const body = await status()
    expect(body).not.toHaveProperty('existingEnv')
    expect(body).toHaveProperty('missing')
  })
})
