import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

// The route's gates and their ORDER are the security property under test:
// nothing — above all the outbound database pre-flight — may run for a caller
// without a Cloudflare token that owns this Worker.

vi.mock('@/lib/auth-helpers', () => ({
  requireAdminIfUsersExist: vi.fn(async () => null),
}))
vi.mock('@/lib/setup/db-preflight', () => ({
  testDatabaseConnection: vi.fn(async () => null),
}))

import { POST } from '@/app/api/setup/cloudflare-configure/route'
import { requireAdminIfUsersExist } from '@/lib/auth-helpers'
import { testDatabaseConnection } from '@/lib/setup/db-preflight'

const API = 'https://api.cloudflare.com/client/v4'
const HOST = 'ari.noam.workers.dev'
const VARS = [
  'ARI_DEPLOYMENT_TARGET',
  'DATABASE_URL',
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'NEXT_PUBLIC_APP_URL',
  'ARI_DB_MODE',
  'ARI_FIRST_RUN_ADMIN_EMAIL',
  'GITHUB_REPO_OWNER',
  'VERCEL',
  'VERCEL_ENV',
] as const

const fetchMock = vi.fn()
let saved: Record<string, string | undefined>
let ipCounter = 0

function cf(result: unknown, status = 200): Response {
  return new Response(JSON.stringify({ success: status < 400, errors: [], result }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/** Cloudflare API happy path for the Worker at HOST in account acc1. */
function cloudflareApi(overrides: Record<string, () => Response> = {}) {
  const table: Record<string, () => Response> = {
    'GET /accounts?per_page=50&page=1': () => cf([{ id: 'acc1', name: 'Noam' }]),
    'GET /accounts/acc1/workers/subdomain': () => cf({ subdomain: 'noam' }),
    'GET /accounts/acc1/workers/scripts': () => cf([{ id: 'ari', tag: 'tag123' }]),
    'GET /accounts/acc1/workers/scripts/ari/secrets': () => cf([]),
    'GET /accounts/acc1/builds/workers/tag123': () =>
      cf({
        git_repository: {
          provider_type: 'github',
          provider_account_name: 'noam',
          repo_name: 'my-ari',
          branch: 'main',
        },
      }),
    'PATCH /accounts/acc1/workers/scripts/ari/secrets-bulk': () => cf({}),
    ...overrides,
  }
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    const key = `${init.method ?? 'GET'} ${url.replace(API, '')}`
    const handler = table[key]
    if (!handler) throw new Error(`unexpected request ${key}`)
    return handler()
  })
}

const VALID_BODY = {
  cloudflareToken: 'cfut_token',
  databaseUrl: 'postgres://u:p@db.example.com:5432/postgres',
  betterAuthSecret: 'x'.repeat(44),
  adminEmail: 'admin@example.com',
  adminPassword: 'a-long-enough-password',
}

function request(body: unknown, headers: Record<string, string> = {}) {
  // A fresh client IP per request keeps the per-minute rate limit out of the way.
  ipCounter++
  return new NextRequest(`http://${HOST}/api/setup/cloudflare-configure`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-ari-request': '1',
      'x-forwarded-host': HOST,
      'x-real-ip': `203.0.113.${ipCounter}`,
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

function patchedSecrets(): Record<string, { name: string; type: string; text: string }> {
  const call = fetchMock.mock.calls.find(([, init]) => init.method === 'PATCH')
  return JSON.parse(call![1].body).secrets
}

beforeEach(() => {
  saved = Object.fromEntries(VARS.map((k) => [k, process.env[k]]))
  for (const k of VARS) delete process.env[k]
  process.env.ARI_DEPLOYMENT_TARGET = 'cloudflare'
  vi.clearAllMocks()
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

describe('POST /api/setup/cloudflare-configure', () => {
  it('saves every secret in one call and returns the https app URL', async () => {
    cloudflareApi()
    const res = await POST(request({ ...VALID_BODY, githubToken: 'ghp_x' }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      success: true,
      appUrl: `https://${HOST}`,
      workerName: 'ari',
    })
    const secrets = patchedSecrets()
    expect(Object.keys(secrets).sort()).toEqual(
      [
        'ARI_DB_MODE',
        'ARI_FIRST_RUN_ADMIN_EMAIL',
        'ARI_FIRST_RUN_ADMIN_PASSWORD',
        'ARI_FIRST_RUN_ISSUED_AT',
        'BETTER_AUTH_SECRET',
        'BETTER_AUTH_URL',
        'DATABASE_URL',
        'GITHUB_BRANCH',
        'GITHUB_REPO_NAME',
        'GITHUB_REPO_OWNER',
        'GITHUB_TOKEN',
        'NEXT_PUBLIC_APP_URL',
      ].sort(),
    )
    expect(secrets.BETTER_AUTH_URL.text).toBe(`https://${HOST}`)
    expect(secrets.GITHUB_REPO_OWNER.text).toBe('noam')
    expect(testDatabaseConnection).toHaveBeenCalledWith(VALID_BODY.databaseUrl)
  })

  it('refuses on any other deployment target before touching anything', async () => {
    process.env.ARI_DEPLOYMENT_TARGET = 'local'
    const res = await POST(request(VALID_BODY))
    expect(res.status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects cross-origin requests', async () => {
    const res = await POST(
      request(VALID_BODY, { 'x-ari-request': '0', origin: 'https://evil.example' }),
    )
    expect(res.status).toBe(403)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('defers to the admin gate once users exist', async () => {
    vi.mocked(requireAdminIfUsersExist).mockResolvedValueOnce(
      new Response(null, { status: 401 }) as never,
    )
    const res = await POST(request(VALID_BODY))
    expect(res.status).toBe(401)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses once ARI is configured', async () => {
    process.env.DATABASE_URL = 'postgres://x'
    process.env.BETTER_AUTH_SECRET = 's'
    const res = await POST(request(VALID_BODY))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/already configured/)
  })

  it('validates the body', async () => {
    expect((await POST(request('{not json'))).status).toBe(400)
    const res = await POST(request({ ...VALID_BODY, cloudflareToken: '' }))
    expect(res.status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects account-owned tokens before calling Cloudflare', async () => {
    const res = await POST(request({ ...VALID_BODY, cloudflareToken: 'cfat_abc' }))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/user API token/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('never runs the database pre-flight for a token that does not authenticate', async () => {
    cloudflareApi({
      'GET /accounts?per_page=50&page=1': () =>
        new Response(
          JSON.stringify({ success: false, errors: [{ message: 'Invalid API Token' }] }),
          {
            status: 401,
          },
        ),
    })
    const res = await POST(request(VALID_BODY))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/rejected the API token/)
    expect(testDatabaseConnection).not.toHaveBeenCalled()
  })

  it('refuses a custom-domain host before calling Cloudflare or the database', async () => {
    cloudflareApi()
    const res = await POST(request(VALID_BODY, { 'x-forwarded-host': 'ari.example.com' }))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/workers\.dev address/)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(testDatabaseConnection).not.toHaveBeenCalled()
  })

  it('never runs the database pre-flight for a caller-chosen account that does not own this Worker', async () => {
    // An attacker's own valid token + own account ID during the public setup
    // window: their account's workers.dev subdomain isn't this one.
    const accountId = 'abcdefabcdefabcdefabcdefabcdefab'
    cloudflareApi({
      [`GET /accounts/${accountId}/workers/subdomain`]: () => cf({ subdomain: 'attacker' }),
      [`GET /accounts/${accountId}/workers/scripts`]: () => cf([{ id: 'ari', tag: 'evil' }]),
    })
    const res = await POST(
      request({ ...VALID_BODY, databaseUrl: 'postgres://10.0.0.5:6379/x', accountId }),
    )
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/doesn’t own ari\.noam\.workers\.dev/)
    expect(testDatabaseConnection).not.toHaveBeenCalled()
    expect(fetchMock.mock.calls.some(([, init]) => init.method === 'PATCH')).toBe(false)
  })

  it('asks for the account ID when the token cannot list accounts', async () => {
    cloudflareApi({
      'GET /accounts?per_page=50&page=1': () => cf(null, 403),
    })
    const res = await POST(request(VALID_BODY))
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ needsAccountId: true })
    expect(testDatabaseConnection).not.toHaveBeenCalled()
  })

  it('accepts an explicit account ID that owns this workers.dev subdomain', async () => {
    const accountId = '0123456789abcdef0123456789abcdef'
    cloudflareApi({
      [`GET /accounts/${accountId}/workers/subdomain`]: () => cf({ subdomain: 'noam' }),
      [`GET /accounts/${accountId}/workers/scripts`]: () => cf([{ id: 'ari', tag: 'tag123' }]),
      [`GET /accounts/${accountId}/workers/scripts/ari/secrets`]: () => cf([]),
      [`PATCH /accounts/${accountId}/workers/scripts/ari/secrets-bulk`]: () => cf({}),
    })
    const res = await POST(request({ ...VALID_BODY, accountId }))
    expect(res.status).toBe(200)
    expect(patchedSecrets().BETTER_AUTH_URL.text).toBe(`https://${HOST}`)
  })

  it('never overwrites a stored BETTER_AUTH_SECRET', async () => {
    cloudflareApi({
      'GET /accounts/acc1/workers/scripts/ari/secrets': () =>
        cf([{ name: 'BETTER_AUTH_SECRET', type: 'secret_text' }]),
    })
    const res = await POST(request(VALID_BODY))
    expect(res.status).toBe(200)
    expect(patchedSecrets()).not.toHaveProperty('BETTER_AUTH_SECRET')
  })

  it('keeps values set by hand as dashboard variables instead of writing secrets over them', async () => {
    cloudflareApi()
    // The Worker passes its plain-text variables to the container as env.
    process.env.BETTER_AUTH_URL = 'https://ari.example.com'
    process.env.GITHUB_REPO_OWNER = 'someone-else'
    const res = await POST(request({ ...VALID_BODY, githubToken: 'ghp_x' }))
    expect(res.status).toBe(200)
    const secrets = patchedSecrets()
    expect(secrets.BETTER_AUTH_URL).toBeUndefined()
    expect(secrets.GITHUB_REPO_OWNER).toBeUndefined()
    expect(secrets.NEXT_PUBLIC_APP_URL.text).toBe(`https://${HOST}`)
    expect(secrets.GITHUB_REPO_NAME.text).toBe('my-ari')
  })

  it('refuses to save a secret over a plain-text variable of the same name', async () => {
    cloudflareApi()
    process.env.ARI_FIRST_RUN_ADMIN_EMAIL = 'old@example.com'
    const res = await POST(request(VALID_BODY))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(
      /^ARI_FIRST_RUN_ADMIN_EMAIL is set as a plain-text variable on your Worker/,
    )
    expect(fetchMock.mock.calls.some(([, init]) => init.method === 'PATCH')).toBe(false)
  })

  it('names every clashing variable at once', async () => {
    cloudflareApi()
    process.env.ARI_FIRST_RUN_ADMIN_EMAIL = 'old@example.com'
    process.env.DATABASE_URL = 'postgres://typed-by-hand'
    const res = await POST(request(VALID_BODY))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(
      /^DATABASE_URL, ARI_FIRST_RUN_ADMIN_EMAIL are set as plain-text variables on your Worker, so ARI can't save them as secrets\./,
    )
  })

  it('requires the secret and database URL when none are stored', async () => {
    cloudflareApi()
    const noSecret = await POST(request({ ...VALID_BODY, betterAuthSecret: undefined }))
    expect((await noSecret.json()).error).toBe('BETTER_AUTH_SECRET is required')
    const noDb = await POST(request({ ...VALID_BODY, databaseUrl: undefined }))
    expect((await noDb.json()).error).toBe('DATABASE_URL is required')
  })

  it('saves nothing when the database is unreachable', async () => {
    cloudflareApi()
    vi.mocked(testDatabaseConnection).mockResolvedValueOnce('Connection refused. Check the host.')
    const res = await POST(request(VALID_BODY))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/nothing was saved/)
    expect(fetchMock.mock.calls.some(([, init]) => init.method === 'PATCH')).toBe(false)
  })

  it('asks for the GitHub repo when Workers Builds cannot report it, and uses typed values', async () => {
    cloudflareApi({ 'GET /accounts/acc1/builds/workers/tag123': () => cf(null, 403) })
    const missing = await POST(request({ ...VALID_BODY, githubToken: 'ghp_x' }))
    expect(await missing.json()).toMatchObject({ needsGithubRepo: true })

    const typed = await POST(
      request({
        ...VALID_BODY,
        githubToken: 'ghp_x',
        githubRepoOwner: 'me',
        githubRepoName: 'ari-fork',
      }),
    )
    expect(typed.status).toBe(200)
    expect(patchedSecrets()).toMatchObject({
      GITHUB_REPO_OWNER: { text: 'me' },
      GITHUB_REPO_NAME: { text: 'ari-fork' },
      GITHUB_BRANCH: { text: 'main' },
    })
  })

  it('maps Cloudflare failures to 400/502 and hides unexpected errors', async () => {
    cloudflareApi({
      'PATCH /accounts/acc1/workers/scripts/ari/secrets-bulk': () =>
        new Response(JSON.stringify({ success: false, errors: [{ message: 'Internal' }] }), {
          status: 500,
        }),
    })
    expect((await POST(request(VALID_BODY))).status).toBe(502)

    cloudflareApi({ 'GET /accounts/acc1/workers/scripts': () => cf([]) })
    expect((await POST(request(VALID_BODY))).status).toBe(400)

    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    fetchMock.mockRejectedValue(new Error('network down'))
    const res = await POST(request(VALID_BODY))
    expect(res.status).toBe(500)
    expect((await res.json()).error).not.toContain('network down')
    spy.mockRestore()
  })
})
