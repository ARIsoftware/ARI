import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  AccountNotFoundError,
  buildCloudflareSecretPlan,
  configuredWorkerNames,
  findPlainTextConflicts,
  CloudflareApiError,
  getBuildRepository,
  isAccountOwnedToken,
  listWorkerSecretNames,
  parseWorkersDevHost,
  putWorkerSecrets,
  resolveWorkerFromHost,
  WorkerNotIdentifiedError,
  type ResolvedWorker,
} from '@/lib/cloudflare/api'

const TOKEN = 'cfut_test_token_abc123'
const API = 'https://api.cloudflare.com/client/v4'

const fetchMock = vi.fn()

function cf(status: number, result: unknown, extra: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({ success: status < 400, errors: [], result, ...extra }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function cfError(status: number, message: string): Response {
  return new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message }] }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/** Route mocked fetches by URL path so tests don't depend on call order. */
function routes(table: Record<string, () => Response>) {
  fetchMock.mockImplementation(async (url: string) => {
    const path = url.replace(API, '')
    const handler = table[path]
    if (!handler) throw new Error(`unexpected request ${path}`)
    return handler()
  })
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const WORKER: ResolvedWorker = {
  accountId: 'acc1',
  scriptName: 'ari',
  scriptTag: 'tag123',
}

describe('isAccountOwnedToken', () => {
  it('flags only account-owned (cfat_) tokens', () => {
    expect(isAccountOwnedToken('cfat_abc')).toBe(true)
    expect(isAccountOwnedToken('  cfat_abc ')).toBe(true)
    expect(isAccountOwnedToken('cfut_abc')).toBe(false)
    expect(isAccountOwnedToken('legacyTokenWithoutPrefix')).toBe(false)
  })
})

describe('parseWorkersDevHost', () => {
  it('splits <worker>.<subdomain>.workers.dev, case- and port-insensitively', () => {
    expect(parseWorkersDevHost('ari.noam.workers.dev')).toEqual({
      scriptName: 'ari',
      subdomain: 'noam',
    })
    expect(parseWorkersDevHost('ARI.Noam.workers.dev:443')).toEqual({
      scriptName: 'ari',
      subdomain: 'noam',
    })
  })

  it('rejects anything else', () => {
    expect(parseWorkersDevHost('ari.example.com')).toBeNull()
    expect(parseWorkersDevHost('noam.workers.dev')).toBeNull()
    expect(parseWorkersDevHost('v1-ari.x.noam.workers.dev')).toBeNull()
    expect(parseWorkersDevHost('ari.noam.workers.dev.evil.com')).toBeNull()
  })
})

describe('resolveWorkerFromHost', () => {
  it('finds the account by workers.dev subdomain and the script tag; sends the bearer header', async () => {
    routes({
      '/accounts?per_page=50&page=1': () =>
        cf(
          200,
          [
            { id: 'acc0', name: 'Other' },
            { id: 'acc1', name: 'Noam' },
          ],
          { result_info: { total_pages: 1 } },
        ),
      '/accounts/acc0/workers/subdomain': () => cf(200, { subdomain: 'someone-else' }),
      '/accounts/acc1/workers/subdomain': () => cf(200, { subdomain: 'Noam' }),
      '/accounts/acc1/workers/scripts': () =>
        cf(200, [
          { id: 'other', tag: 'x' },
          { id: 'ari', tag: 'tag123' },
        ]),
    })
    await expect(resolveWorkerFromHost(TOKEN, 'ari.noam.workers.dev')).resolves.toEqual(WORKER)
    const [, init] = fetchMock.mock.calls[0]
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`)
    expect(init.redirect).toBe('error')
  })

  it('walks every account page', async () => {
    routes({
      '/accounts?per_page=50&page=1': () =>
        cf(200, [{ id: 'acc0', name: 'A' }], { result_info: { total_pages: 2 } }),
      '/accounts?per_page=50&page=2': () =>
        cf(200, [{ id: 'acc1', name: 'Noam' }], { result_info: { total_pages: 2 } }),
      '/accounts/acc0/workers/subdomain': () => cfError(404, 'no subdomain'),
      '/accounts/acc1/workers/subdomain': () => cf(200, { subdomain: 'noam' }),
      '/accounts/acc1/workers/scripts': () => cf(200, [{ id: 'ari', tag: 'tag123' }]),
    })
    await expect(resolveWorkerFromHost(TOKEN, 'ari.noam.workers.dev')).resolves.toMatchObject({
      accountId: 'acc1',
    })
  })

  it('skips accounts whose subdomain the token cannot read', async () => {
    routes({
      '/accounts?per_page=50&page=1': () => cf(200, [{ id: 'acc0', name: 'A' }]),
      '/accounts/acc0/workers/subdomain': () => cfError(403, 'forbidden'),
    })
    const err = await resolveWorkerFromHost(TOKEN, 'ari.noam.workers.dev').catch((e) => e)
    expect(err).toBeInstanceOf(AccountNotFoundError)
    expect(err.status).toBe(403)
    expect(err.message).toMatch(/Enter the account ID/)
  })

  it('handles an account without a subdomain or with an empty listing', async () => {
    routes({
      '/accounts?per_page=50&page=1': () => cf(200, [{ id: 'acc0', name: 'A' }]),
      '/accounts/acc0/workers/subdomain': () => cf(200, {}),
    })
    await expect(resolveWorkerFromHost(TOKEN, 'ari.noam.workers.dev')).rejects.toBeInstanceOf(
      AccountNotFoundError,
    )

    routes({ '/accounts?per_page=50&page=1': () => cf(200, null) })
    await expect(resolveWorkerFromHost(TOKEN, 'ari.noam.workers.dev')).rejects.toBeInstanceOf(
      AccountNotFoundError,
    )
  })

  it('rethrows an invalid token with Cloudflare’s message and no request data', async () => {
    routes({ '/accounts?per_page=50&page=1': () => cfError(401, 'Invalid API Token') })
    const err = await resolveWorkerFromHost(TOKEN, 'ari.noam.workers.dev').catch((e) => e)
    expect(err.status).toBe(401)
    expect(err.message).toBe(
      'Could not list the token’s Cloudflare accounts: 401 Invalid API Token',
    )
    expect(err.message).not.toContain(TOKEN)
  })

  it('falls back to statusText for a non-JSON error body', async () => {
    fetchMock.mockResolvedValue(new Response('<html>', { status: 502, statusText: 'Bad Gateway' }))
    await expect(resolveWorkerFromHost(TOKEN, 'ari.noam.workers.dev')).rejects.toThrow(
      'Could not list the token’s Cloudflare accounts: 502 Bad Gateway',
    )
  })

  it('surfaces a subdomain lookup failure other than 403/404', async () => {
    routes({
      '/accounts?per_page=50&page=1': () => cf(200, [{ id: 'acc0', name: 'A' }]),
      '/accounts/acc0/workers/subdomain': () => cfError(500, 'boom'),
    })
    await expect(resolveWorkerFromHost(TOKEN, 'ari.noam.workers.dev')).rejects.toThrow(
      'Could not read the workers.dev subdomain: 500 boom',
    )
  })

  it('finds the owning account even when another account’s lookup fails', async () => {
    routes({
      '/accounts?per_page=50&page=1': () =>
        cf(200, [
          { id: 'acc0', name: 'A' },
          { id: 'acc1', name: 'Noam' },
        ]),
      '/accounts/acc0/workers/subdomain': () => cfError(500, 'boom'),
      '/accounts/acc1/workers/subdomain': () => cf(200, { subdomain: 'noam' }),
      '/accounts/acc1/workers/scripts': () => cf(200, [{ id: 'ari', tag: 'tag123' }]),
    })
    await expect(resolveWorkerFromHost(TOKEN, 'ari.noam.workers.dev')).resolves.toEqual(WORKER)
  })

  it('looks accounts up in batches of ten', async () => {
    const accounts = Array.from({ length: 12 }, (_, i) => ({ id: `acc${i}`, name: `A${i}` }))
    const table: Record<string, () => Response> = {
      '/accounts?per_page=50&page=1': () => cf(200, accounts),
      '/accounts/acc11/workers/scripts': () => cf(200, [{ id: 'ari', tag: 't11' }]),
    }
    for (const a of accounts) {
      table[`/accounts/${a.id}/workers/subdomain`] = () =>
        cf(200, { subdomain: a.id === 'acc11' ? 'noam' : `other${a.id}` })
    }
    routes(table)
    await expect(resolveWorkerFromHost(TOKEN, 'ari.noam.workers.dev')).resolves.toMatchObject({
      accountId: 'acc11',
      scriptTag: 't11',
    })
  })

  it('reports a missing Worker in the matched account', async () => {
    routes({
      '/accounts?per_page=50&page=1': () => cf(200, [{ id: 'acc1', name: 'Noam' }]),
      '/accounts/acc1/workers/subdomain': () => cf(200, { subdomain: 'noam' }),
      '/accounts/acc1/workers/scripts': () => cf(200, [{ id: 'other', tag: 'x' }]),
    })
    const err = await resolveWorkerFromHost(TOKEN, 'ari.noam.workers.dev').catch((e) => e)
    expect(err.status).toBe(404)
    expect(err.message).toMatch(/Worker “ari” wasn’t found/)
  })

  it('throws WorkerNotIdentifiedError for a non-workers.dev host without calling the API', async () => {
    await expect(resolveWorkerFromHost(TOKEN, 'ari.example.com')).rejects.toBeInstanceOf(
      WorkerNotIdentifiedError,
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('resolveWorkerFromHost with an explicit account ID', () => {
  it('skips listing accounts and verifies the account owns the subdomain', async () => {
    routes({
      '/accounts/acc1/workers/subdomain': () => cf(200, { subdomain: 'noam' }),
      '/accounts/acc1/workers/scripts': () => cf(200, [{ id: 'ari', tag: 'tag123' }]),
    })
    await expect(resolveWorkerFromHost(TOKEN, 'ari.noam.workers.dev', 'acc1')).resolves.toEqual(
      WORKER,
    )
  })

  it('rejects an account that does not own this workers.dev subdomain', async () => {
    routes({ '/accounts/evil/workers/subdomain': () => cf(200, { subdomain: 'attacker' }) })
    const err = await resolveWorkerFromHost(TOKEN, 'ari.noam.workers.dev', 'evil').catch((e) => e)
    expect(err).toBeInstanceOf(CloudflareApiError)
    expect(err.status).toBe(403)
    expect(err.message).toMatch(/doesn’t own ari\.noam\.workers\.dev/)
  })

  it('reports the Worker as missing when the account lists no scripts', async () => {
    routes({
      '/accounts/acc1/workers/subdomain': () => cf(200, { subdomain: 'noam' }),
      '/accounts/acc1/workers/scripts': () => cf(200, null),
    })
    await expect(resolveWorkerFromHost(TOKEN, 'ari.noam.workers.dev', 'acc1')).rejects.toThrow(
      /Worker “ari” wasn’t found/,
    )
  })

  it('rejects an account whose subdomain the token cannot read', async () => {
    routes({ '/accounts/acc1/workers/subdomain': () => cfError(403, 'forbidden') })
    await expect(resolveWorkerFromHost(TOKEN, 'ari.noam.workers.dev', 'acc1')).rejects.toThrow(
      /doesn’t own/,
    )
  })

  it('maps a forbidden account listing to AccountNotFoundError, other failures pass through', async () => {
    routes({ '/accounts?per_page=50&page=1': () => cfError(403, 'forbidden') })
    await expect(resolveWorkerFromHost(TOKEN, 'ari.noam.workers.dev')).rejects.toBeInstanceOf(
      AccountNotFoundError,
    )
    routes({ '/accounts?per_page=50&page=1': () => cfError(500, 'boom') })
    const err = await resolveWorkerFromHost(TOKEN, 'ari.noam.workers.dev').catch((e) => e)
    expect(err).not.toBeInstanceOf(AccountNotFoundError)
    expect(err.status).toBe(500)
  })
})

describe('getBuildRepository', () => {
  const path = '/accounts/acc1/builds/workers/tag123'

  it('returns the GitHub repository and branch Workers Builds deploys from', async () => {
    routes({
      [path]: () =>
        cf(200, {
          git_repository: {
            provider_type: 'github',
            provider_account_name: 'noam',
            repo_name: 'my-ari',
            branch: 'main',
          },
        }),
    })
    await expect(getBuildRepository(TOKEN, WORKER)).resolves.toEqual({
      owner: 'noam',
      repo: 'my-ari',
      branch: 'main',
    })
  })

  it('defaults the branch to main', async () => {
    routes({
      [path]: () =>
        cf(200, {
          git_repository: {
            provider_type: 'github',
            provider_account_name: 'noam',
            repo_name: 'r',
          },
        }),
    })
    await expect(getBuildRepository(TOKEN, WORKER)).resolves.toMatchObject({ branch: 'main' })
  })

  it('returns null without access, without a Git connection, or for non-GitHub repos', async () => {
    routes({ [path]: () => cfError(401, 'Invalid token') })
    await expect(getBuildRepository(TOKEN, WORKER)).resolves.toBeNull()
    routes({ [path]: () => cf(200, {}) })
    await expect(getBuildRepository(TOKEN, WORKER)).resolves.toBeNull()
    routes({ [path]: () => cf(200, null) })
    await expect(getBuildRepository(TOKEN, WORKER)).resolves.toBeNull()
    routes({
      [path]: () =>
        cf(200, {
          git_repository: { provider_type: 'gitlab', provider_account_name: 'n', repo_name: 'r' },
        }),
    })
    await expect(getBuildRepository(TOKEN, WORKER)).resolves.toBeNull()
  })
})

describe('putWorkerSecrets', () => {
  it('PATCHes all secrets in one bulk call', async () => {
    fetchMock.mockResolvedValueOnce(cf(200, {}))
    await putWorkerSecrets(TOKEN, WORKER, { DATABASE_URL: 'postgres://x', BETTER_AUTH_SECRET: 's' })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(`${API}/accounts/acc1/workers/scripts/ari/secrets-bulk`)
    expect(init.method).toBe('PATCH')
    expect(JSON.parse(init.body)).toEqual({
      secrets: {
        DATABASE_URL: { name: 'DATABASE_URL', type: 'secret_text', text: 'postgres://x' },
        BETTER_AUTH_SECRET: { name: 'BETTER_AUTH_SECRET', type: 'secret_text', text: 's' },
      },
    })
  })

  it('throws without echoing the secret values', async () => {
    fetchMock.mockResolvedValueOnce(cfError(403, 'Authentication error'))
    const err = await putWorkerSecrets(TOKEN, WORKER, { DATABASE_URL: 'postgres://secret' }).catch(
      (e) => e,
    )
    expect(err.message).toBe(
      'Could not save secrets to the Cloudflare Worker: 403 Authentication error',
    )
    expect(err.message).not.toContain('postgres://secret')
  })
})

describe('listWorkerSecretNames', () => {
  it('returns the names only', async () => {
    fetchMock.mockResolvedValueOnce(
      cf(200, [
        { name: 'DATABASE_URL', type: 'secret_text' },
        { type: 'secret_text' },
        { name: 'X', type: 'secret_text' },
      ]),
    )
    await expect(listWorkerSecretNames(TOKEN, WORKER)).resolves.toEqual(
      new Set(['DATABASE_URL', 'X']),
    )
    expect(fetchMock.mock.calls[0][0]).toBe(`${API}/accounts/acc1/workers/scripts/ari/secrets`)
  })

  it('handles an empty result and errors', async () => {
    fetchMock.mockResolvedValueOnce(cf(200, null))
    await expect(listWorkerSecretNames(TOKEN, WORKER)).resolves.toEqual(new Set())
    fetchMock.mockResolvedValueOnce(cfError(500, 'oops'))
    await expect(listWorkerSecretNames(TOKEN, WORKER)).rejects.toThrow(
      'Could not read the Worker’s secrets: 500 oops',
    )
  })
})

describe('buildCloudflareSecretPlan', () => {
  const base = {
    adminEmail: 'a@b.co',
    adminPassword: 'p'.repeat(18),
    host: 'ARI.noam.workers.dev',
    issuedAt: '1700000000000',
  }

  it('writes credentials, the stamp and https app URLs', () => {
    expect(
      buildCloudflareSecretPlan({ ...base, databaseUrl: 'postgres://x', betterAuthSecret: 's' }),
    ).toEqual({
      DATABASE_URL: 'postgres://x',
      BETTER_AUTH_SECRET: 's',
      ARI_FIRST_RUN_ADMIN_EMAIL: 'a@b.co',
      ARI_FIRST_RUN_ADMIN_PASSWORD: 'p'.repeat(18),
      ARI_FIRST_RUN_ISSUED_AT: '1700000000000',
      NEXT_PUBLIC_APP_URL: 'https://ari.noam.workers.dev',
      BETTER_AUTH_URL: 'https://ari.noam.workers.dev',
      ARI_DB_MODE: 'postgres',
    })
  })

  it('omits DATABASE_URL / BETTER_AUTH_SECRET when not provided', () => {
    const plan = buildCloudflareSecretPlan(base)
    expect(plan).not.toHaveProperty('DATABASE_URL')
    expect(plan).not.toHaveProperty('BETTER_AUTH_SECRET')
  })

  it('adds GitHub settings and keeps existing derived values', () => {
    const plan = buildCloudflareSecretPlan(
      { ...base, github: { token: 'ghp_x', owner: 'noam', repo: 'my-ari', branch: 'main' } },
      new Set(['BETTER_AUTH_URL', 'NEXT_PUBLIC_APP_URL', 'GITHUB_BRANCH']),
    )
    expect(plan).toMatchObject({
      GITHUB_TOKEN: 'ghp_x',
      GITHUB_REPO_OWNER: 'noam',
      GITHUB_REPO_NAME: 'my-ari',
    })
    expect(plan).not.toHaveProperty('BETTER_AUTH_URL')
    expect(plan).not.toHaveProperty('NEXT_PUBLIC_APP_URL')
    expect(plan).not.toHaveProperty('GITHUB_BRANCH')
  })
})

describe('configuredWorkerNames', () => {
  it('adds every non-empty environment value to the stored secret names', () => {
    const names = configuredWorkerNames(new Set(['DATABASE_URL']), {
      GITHUB_REPO_OWNER: 'noam',
      BETTER_AUTH_URL: '',
      NEXT_PUBLIC_APP_URL: undefined,
    })
    expect([...names].sort()).toEqual(['DATABASE_URL', 'GITHUB_REPO_OWNER'])
  })
})

describe('findPlainTextConflicts', () => {
  const plan = { DATABASE_URL: 'x', ARI_FIRST_RUN_ADMIN_EMAIL: 'a@b.c', GITHUB_TOKEN: 't' }

  it('flags plan entries that exist only as environment values (plain-text variables)', () => {
    expect(
      findPlainTextConflicts(plan, new Set(['DATABASE_URL']), {
        DATABASE_URL: 'postgres://stored-secret',
        ARI_FIRST_RUN_ADMIN_EMAIL: 'old@example.com',
        GITHUB_TOKEN: '',
      }),
    ).toEqual(['ARI_FIRST_RUN_ADMIN_EMAIL'])
  })

  it('finds nothing on a fresh Worker', () => {
    expect(findPlainTextConflicts(plan, new Set(), {})).toEqual([])
  })
})
