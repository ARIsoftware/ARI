/**
 * Cloudflare REST API client — server-only, used by the /welcome Cloudflare
 * setup flow (app/api/setup/cloudflare-configure) to find the ARI Worker the
 * request came through and write its secrets. Writing secrets deploys a new
 * Worker version; the Durable Object then restarts the ARI container with
 * them (lib/cloudflare/container-controller.ts).
 *
 * The API token is passed per-call and never stored. Error messages carry
 * only Cloudflare's *response* detail (status + message) — never request
 * data, so the token and secret values can't leak into logs or responses.
 */

const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4'
/** Upper bound on account pages walked (50 per page). */
const MAX_ACCOUNT_PAGES = 20
/** Accounts whose workers.dev subdomain is looked up in parallel. */
const SUBDOMAIN_LOOKUP_BATCH = 10

export class CloudflareApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = 'CloudflareApiError'
    this.status = status
  }
}

/**
 * Setup must run on the Worker's `<worker>.<subdomain>.workers.dev` address:
 * the workers.dev subdomain is unique to one Cloudflare account, which is how
 * ARI proves the API token belongs to the account running this Worker.
 */
export class WorkerNotIdentifiedError extends CloudflareApiError {
  constructor() {
    super(
      'Finish setup at this Worker’s workers.dev address (Workers & Pages → your Worker → Settings → Domains & Routes): ARI uses it to check that the API token belongs to the account running ARI. You can move ARI to a custom domain after setup.',
      400,
    )
    this.name = 'WorkerNotIdentifiedError'
  }
}

/** None of the accounts the token lists owns this Worker; the wizard then asks for the account ID. */
export class AccountNotFoundError extends CloudflareApiError {
  constructor() {
    super(
      'ARI couldn’t find the Cloudflare account that runs this Worker with this token. Enter the account ID, and check that the token was created for that account.',
      403,
    )
    this.name = 'AccountNotFoundError'
  }
}

interface CloudflareEnvelope<T> {
  success?: boolean
  errors?: Array<{ code?: number; message?: string }>
  result?: T
  result_info?: { page?: number; total_pages?: number }
}

async function cfFetch(
  endpoint: string,
  token: string,
  options: { method?: string; body?: unknown } = {},
): Promise<Response> {
  return fetch(`${CLOUDFLARE_API}${endpoint}`, {
    method: options.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    // Never follow redirects with a bearer token attached.
    redirect: 'error',
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  })
}

/** Extract Cloudflare's error message from a failed response without echoing the request. */
async function responseError(response: Response, context: string): Promise<CloudflareApiError> {
  let detail = response.statusText
  try {
    const body = (await response.json()) as CloudflareEnvelope<unknown>
    const message = body?.errors?.find((e) => e?.message)?.message
    if (message) detail = message
  } catch {
    /* non-JSON body — statusText is fine */
  }
  return new CloudflareApiError(`${context}: ${response.status} ${detail}`, response.status)
}

async function cfJson<T>(response: Response, context: string): Promise<CloudflareEnvelope<T>> {
  if (!response.ok) throw await responseError(response, context)
  return (await response.json()) as CloudflareEnvelope<T>
}

/**
 * Account-owned API tokens (prefix `cfat_`) can't call the Workers Builds API
 * ("Invalid token") — the wizard asks for a user API token (My Profile → API
 * Tokens; prefix `cfut_`, or no prefix for older tokens).
 */
export function isAccountOwnedToken(token: string): boolean {
  return token.trim().startsWith('cfat_')
}

/** `<worker>.<subdomain>.workers.dev` → its parts, else null. */
export function parseWorkersDevHost(
  host: string,
): { scriptName: string; subdomain: string } | null {
  const hostname = host.toLowerCase().replace(/:\d+$/, '')
  const match = /^([a-z0-9-]+)\.([a-z0-9-]+)\.workers\.dev$/.exec(hostname)
  return match ? { scriptName: match[1], subdomain: match[2] } : null
}

export interface ResolvedWorker {
  accountId: string
  scriptName: string
  /** Immutable Worker id — the Workers Builds API takes this, not the name. */
  scriptTag: string
}

async function listAccounts(token: string): Promise<Array<{ id: string }>> {
  const accounts: Array<{ id: string }> = []
  for (let page = 1; page <= MAX_ACCOUNT_PAGES; page++) {
    const body = await cfJson<Array<{ id: string }>>(
      await cfFetch(`/accounts?per_page=50&page=${page}`, token),
      'Could not list the token’s Cloudflare accounts',
    )
    accounts.push(...(body.result ?? []))
    if (page >= (body.result_info?.total_pages ?? 1)) break
  }
  return accounts
}

/** The account's workers.dev subdomain, or null if it has none or the token can't read it. */
async function getWorkersSubdomain(token: string, accountId: string): Promise<string | null> {
  const response = await cfFetch(
    `/accounts/${encodeURIComponent(accountId)}/workers/subdomain`,
    token,
  )
  if (response.status === 403 || response.status === 404) return null
  const body = await cfJson<{ subdomain?: string }>(
    response,
    'Could not read the workers.dev subdomain',
  )
  return body.result?.subdomain?.toLowerCase() ?? null
}

async function getScriptTag(token: string, accountId: string, scriptName: string): Promise<string> {
  const body = await cfJson<Array<{ id?: string; tag?: string }>>(
    await cfFetch(`/accounts/${encodeURIComponent(accountId)}/workers/scripts`, token),
    'Could not list the account’s Workers',
  )
  const script = (body.result ?? []).find((s) => s.id === scriptName)
  if (!script?.tag) {
    throw new CloudflareApiError(
      `The Worker “${scriptName}” wasn’t found in this Cloudflare account. Check the Worker name, and that the token has Workers Scripts permission on the account that owns it.`,
      404,
    )
  }
  return script.tag
}

/**
 * Find the Worker serving `host` (`<worker>.<subdomain>.workers.dev`) in the
 * account the token belongs to. This is the token gate: it runs before
 * anything else touches user input (above all the outbound DB connection
 * test), and it only passes for a token whose account owns the workers.dev
 * subdomain this request arrived on — a token for some other account, or for
 * some other Worker, never gets past it.
 *
 * `accountId` skips listing the token's accounts (for tokens that can't list
 * them); the subdomain check still applies.
 */
export async function resolveWorkerFromHost(
  token: string,
  host: string,
  accountId?: string,
): Promise<ResolvedWorker> {
  const parsed = parseWorkersDevHost(host)
  if (!parsed) throw new WorkerNotIdentifiedError()

  const worker = async (id: string): Promise<ResolvedWorker> => ({
    accountId: id,
    scriptName: parsed.scriptName,
    scriptTag: await getScriptTag(token, id, parsed.scriptName),
  })

  if (accountId) {
    if ((await getWorkersSubdomain(token, accountId)) !== parsed.subdomain) {
      throw new CloudflareApiError(
        `The Cloudflare account ${accountId} doesn’t own ${parsed.scriptName}.${parsed.subdomain}.workers.dev, or the token can’t read it. Check the account ID and the token’s permissions.`,
        403,
      )
    }
    return worker(accountId)
  }

  let accounts: Array<{ id: string }>
  try {
    accounts = await listAccounts(token)
  } catch (error) {
    if (error instanceof CloudflareApiError && error.status === 403)
      throw new AccountNotFoundError()
    throw error
  }
  // Batched and settled: a token that sees many accounts isn't walked one
  // request at a time, and one account failing doesn't hide a later one that
  // owns this Worker. A failure is reported only if no account matched.
  let firstError: unknown
  for (let i = 0; i < accounts.length; i += SUBDOMAIN_LOOKUP_BATCH) {
    const batch = accounts.slice(i, i + SUBDOMAIN_LOOKUP_BATCH)
    const subdomains = await Promise.allSettled(
      batch.map((account) => getWorkersSubdomain(token, account.id)),
    )
    for (const [index, result] of subdomains.entries()) {
      if (result.status === 'rejected') firstError ??= result.reason
      else if (result.value === parsed.subdomain) return worker(batch[index].id)
    }
  }
  if (firstError) throw firstError
  throw new AccountNotFoundError()
}

export interface BuildRepository {
  owner: string
  repo: string
  branch: string
}

/**
 * The GitHub repository + branch Workers Builds deploys this Worker from —
 * where module installs must be committed. Needs a *user* token with Workers
 * CI (Builds) Read; returns null when the token lacks it, the Worker isn't
 * connected to Git, or the repo isn't on GitHub, so the wizard can fall back
 * to asking.
 */
export async function getBuildRepository(
  token: string,
  worker: ResolvedWorker,
): Promise<BuildRepository | null> {
  const response = await cfFetch(
    `/accounts/${encodeURIComponent(worker.accountId)}/builds/workers/${encodeURIComponent(worker.scriptTag)}`,
    token,
  )
  if (!response.ok) return null
  const body = (await response.json()) as CloudflareEnvelope<{
    git_repository?: {
      provider_type?: string
      provider_account_name?: string
      repo_name?: string
      branch?: string
    }
  }>
  const git = body.result?.git_repository
  if (git?.provider_type !== 'github' || !git.provider_account_name || !git.repo_name) return null
  return { owner: git.provider_account_name, repo: git.repo_name, branch: git.branch || 'main' }
}

/**
 * Create or update the Worker's secrets in one call: one new Worker version,
 * deployed immediately. Secrets not listed are left unchanged.
 */
export async function putWorkerSecrets(
  token: string,
  worker: ResolvedWorker,
  secrets: Record<string, string>,
): Promise<void> {
  const body = {
    secrets: Object.fromEntries(
      Object.entries(secrets).map(([name, text]) => [name, { name, type: 'secret_text', text }]),
    ),
  }
  const response = await cfFetch(
    `/accounts/${encodeURIComponent(worker.accountId)}/workers/scripts/${encodeURIComponent(worker.scriptName)}/secrets-bulk`,
    token,
    { method: 'PATCH', body },
  )
  if (!response.ok) {
    throw await responseError(response, 'Could not save secrets to the Cloudflare Worker')
  }
}

/**
 * Names of the secrets already stored on the Worker (values are never
 * readable) — lets setup avoid clobbering configuration, above all an existing
 * BETTER_AUTH_SECRET, which derives the key for stored API keys.
 */
export async function listWorkerSecretNames(
  token: string,
  worker: ResolvedWorker,
): Promise<Set<string>> {
  const body = await cfJson<Array<{ name?: string }>>(
    await cfFetch(
      `/accounts/${encodeURIComponent(worker.accountId)}/workers/scripts/${encodeURIComponent(worker.scriptName)}/secrets`,
      token,
    ),
    'Could not read the Worker’s secrets',
  )
  return new Set((body.result ?? []).map((s) => s.name).filter((n): n is string => !!n))
}

/**
 * Map setup fields to Worker secrets. Pure — unit-tested directly.
 *
 * - DATABASE_URL / BETTER_AUTH_SECRET are included iff provided (the caller
 *   never passes a BETTER_AUTH_SECRET over an existing one).
 * - The app URL must be https: proxy.ts only reads the `__Secure-` session
 *   cookie in production, and Better Auth adds that prefix only for an https
 *   base URL — an http URL would loop every page back to /sign-in.
 * - Derived defaults (URLs, DB mode, GitHub repo) are written only when the
 *   secret doesn't exist yet, so hand-set values (custom domain) survive.
 * - `issuedAt` stamps the one-shot admin credentials: Worker secrets can't be
 *   deleted after bootstrap (no stored token), so /api/auth/bootstrap
 *   refuses stamped credentials older than its TTL.
 */
export function buildCloudflareSecretPlan(
  fields: {
    databaseUrl?: string
    betterAuthSecret?: string
    adminEmail: string
    adminPassword: string
    host: string
    issuedAt: string
    github?: { token: string; owner: string; repo: string; branch: string }
  },
  existingNames: Set<string> = new Set(),
): Record<string, string> {
  const appUrl = `https://${fields.host.toLowerCase()}`
  const plan: Record<string, string> = {}
  if (fields.databaseUrl) plan.DATABASE_URL = fields.databaseUrl
  if (fields.betterAuthSecret) plan.BETTER_AUTH_SECRET = fields.betterAuthSecret
  plan.ARI_FIRST_RUN_ADMIN_EMAIL = fields.adminEmail
  plan.ARI_FIRST_RUN_ADMIN_PASSWORD = fields.adminPassword
  plan.ARI_FIRST_RUN_ISSUED_AT = fields.issuedAt
  if (fields.github) plan.GITHUB_TOKEN = fields.github.token

  const derived: Array<[string, string | undefined]> = [
    ['NEXT_PUBLIC_APP_URL', appUrl],
    ['BETTER_AUTH_URL', appUrl],
    ['ARI_DB_MODE', 'postgres'],
    ['GITHUB_REPO_OWNER', fields.github?.owner],
    ['GITHUB_REPO_NAME', fields.github?.repo],
    ['GITHUB_BRANCH', fields.github?.branch],
  ]
  for (const [name, value] of derived) {
    if (value && !existingNames.has(name)) plan[name] = value
  }
  return plan
}

/**
 * Names the Worker already has configured: its secrets plus the plain-text
 * variables added in the dashboard. The secrets listing omits variables, but
 * the Worker passes every string binding to the container, so they show up
 * in ARI's own environment.
 */
export function configuredWorkerNames(
  secretNames: Set<string>,
  env: Record<string, string | undefined>,
): Set<string> {
  const names = new Set(secretNames)
  for (const [name, value] of Object.entries(env)) if (value) names.add(name)
  return names
}

/**
 * Plan entries that collide with a plain-text variable of the same name.
 * A secret can replace a secret, but Cloudflare won't give a secret the name
 * of an existing variable.
 */
export function findPlainTextConflicts(
  plan: Record<string, string>,
  secretNames: Set<string>,
  env: Record<string, string | undefined>,
): string[] {
  return Object.keys(plan).filter((name) => !secretNames.has(name) && !!env[name])
}
