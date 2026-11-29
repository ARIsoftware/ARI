import { NextRequest, NextResponse } from 'next/server'
import { requireAdminIfUsersExist } from '@/lib/auth-helpers'
import {
  checkRateLimit,
  getClientIp,
  isSameOriginRequest,
} from '@/lib/modules/public-route-security'
import { cloudflareConfigureRequestSchema, flattenZodErrors } from '@/lib/validation'
import { isCloudflare } from '@/lib/deployment'
import {
  AccountNotFoundError,
  buildCloudflareSecretPlan,
  CloudflareApiError,
  configuredWorkerNames,
  findPlainTextConflicts,
  getBuildRepository,
  isAccountOwnedToken,
  listWorkerSecretNames,
  putWorkerSecrets,
  resolveWorkerFromHost,
  type ResolvedWorker,
} from '@/lib/cloudflare/api'
import { testDatabaseConnection } from '@/lib/setup/db-preflight'
import { isSetupComplete } from '@/lib/env-registry'
import { CloudflareConfigureSuccessSchema } from '@/lib/openapi/app-schemas'
import { registry } from '@/lib/openapi/registry'
import { ErrorResponseSchema } from '@/lib/openapi/common'

// Public during setup — guarded below by the user-count check, rate limit, and
// same-origin gate, exactly like /api/setup/vercel-configure (its Vercel twin).
export const isPublic = true

registry.registerPath({
  method: 'post',
  path: '/api/setup/cloudflare-configure',
  operationId: 'cloudflareConfigure',
  summary:
    'Cloudflare Containers branch of the /welcome wizard: writes the configuration as secrets on the ARI Worker via the Cloudflare API; the container restarts with them on the next request. Public during setup; admin-gated once a user exists.',
  description:
    'The Cloudflare API token in the request body is used for this one request and never stored, logged, or returned.',
  tags: ['app'],
  responses: {
    200: {
      description: 'Secrets saved; ARI restarts with them',
      content: { 'application/json': { schema: CloudflareConfigureSuccessSchema } },
    },
    400: {
      description: 'Invalid input, DB unreachable, or not a Cloudflare deployment',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Cross-origin rejected',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    429: {
      description: 'Rate limit exceeded',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    502: {
      description: 'Cloudflare API failure',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
})

export async function POST(request: NextRequest) {
  // Higher than vercel-configure's 3: the wizard can need several round trips
  // here (it asks for an account ID or the GitHub repo only when the server
  // can't work them out), and the token gate runs before any outbound DB check.
  if (!checkRateLimit(`cloudflare-configure:${getClientIp(request)}`, 10)) {
    return NextResponse.json(
      { error: 'Rate limit exceeded. Please try again later.' },
      { status: 429 },
    )
  }

  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: 'Cross-origin request rejected' }, { status: 403 })
  }

  const denied = await requireAdminIfUsersExist(request.headers)
  if (denied) return denied

  if (!isCloudflare()) {
    return NextResponse.json(
      {
        error:
          'This endpoint only runs on Cloudflare deployments. Local installs save .env.local instead.',
      },
      { status: 400 },
    )
  }

  // Setup-only endpoint: once ARI has its required config, a resubmission
  // (e.g. an admin revisiting /welcome) must not rewrite secrets.
  // Reconfiguration happens in the Cloudflare dashboard.
  if (isSetupComplete()) {
    return NextResponse.json(
      {
        error:
          'ARI is already configured. Manage its secrets in the Cloudflare dashboard (Workers & Pages → your Worker → Settings).',
      },
      { status: 400 },
    )
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const parsed = cloudflareConfigureRequestSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid input', details: flattenZodErrors(parsed.error) },
      { status: 400 },
    )
  }
  const data = parsed.data

  if (isAccountOwnedToken(data.cloudflareToken)) {
    return NextResponse.json(
      {
        error:
          'This is an account API token. ARI needs a user API token: create one under My Profile → API Tokens in the Cloudflare dashboard.',
      },
      { status: 400 },
    )
  }

  // The Worker in front of the container sets X-Forwarded-Host to the public
  // hostname (lib/cloudflare/container-proxy.ts); Host carries the same value.
  const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host') ?? ''

  try {
    // Token auth comes FIRST: everything below (including the outbound DB
    // connection test) must only run for a caller whose Cloudflare token
    // belongs to the account that owns the workers.dev address this request
    // arrived on — otherwise this public-during-setup route would be an
    // SSRF/port-scan oracle for arbitrary databaseUrl values. Neither a
    // custom domain nor a caller-chosen account/Worker can prove that, so
    // setup runs on workers.dev only (resolveWorkerFromHost).
    let worker: ResolvedWorker
    try {
      worker = await resolveWorkerFromHost(data.cloudflareToken, host, data.accountId)
    } catch (error) {
      if (error instanceof AccountNotFoundError) {
        return NextResponse.json({ error: error.message, needsAccountId: true }, { status: 400 })
      }
      throw error
    }

    // Presence is checked against the Worker's stored secrets (the source of
    // truth). An existing BETTER_AUTH_SECRET is never overwritten: rotating it
    // bricks every stored API key (lib/crypto.ts).
    const existingNames = await listWorkerSecretNames(data.cloudflareToken, worker)
    const hasStoredSecret =
      existingNames.has('BETTER_AUTH_SECRET') || !!process.env.BETTER_AUTH_SECRET
    const betterAuthSecret = hasStoredSecret ? undefined : data.betterAuthSecret
    if (!hasStoredSecret && !betterAuthSecret) {
      return NextResponse.json({ error: 'BETTER_AUTH_SECRET is required' }, { status: 400 })
    }
    const hasStoredDbUrl = existingNames.has('DATABASE_URL') || !!process.env.DATABASE_URL
    if (!data.databaseUrl && !hasStoredDbUrl) {
      return NextResponse.json({ error: 'DATABASE_URL is required' }, { status: 400 })
    }

    // Pre-check whichever connection string we can actually see. A stored
    // secret is write-only — nothing to test in that case.
    const testableDbUrl = data.databaseUrl || process.env.DATABASE_URL
    if (testableDbUrl) {
      const dbError = await testDatabaseConnection(testableDbUrl)
      if (dbError) {
        return NextResponse.json(
          { error: `Database connection failed — nothing was saved. ${dbError}` },
          { status: 400 },
        )
      }
    }

    // Module installs commit to the repo Workers Builds deploys from. Prefer
    // what the user typed; otherwise ask Cloudflare.
    let github: { token: string; owner: string; repo: string; branch: string } | undefined
    if (data.githubToken) {
      const repo =
        data.githubRepoOwner && data.githubRepoName
          ? {
              owner: data.githubRepoOwner,
              repo: data.githubRepoName,
              branch: data.githubBranch || 'main',
            }
          : await getBuildRepository(data.cloudflareToken, worker)
      if (!repo) {
        return NextResponse.json(
          {
            error:
              'ARI couldn’t detect the GitHub repository this Worker deploys from. Enter the repository owner and name.',
            needsGithubRepo: true,
          },
          { status: 400 },
        )
      }
      github = { token: data.githubToken, ...repo }
    }

    const plan = buildCloudflareSecretPlan(
      {
        databaseUrl: data.databaseUrl,
        betterAuthSecret,
        adminEmail: data.adminEmail,
        adminPassword: data.adminPassword,
        host,
        // Stamps the one-shot admin credentials so bootstrap can expire them —
        // they can't be deleted from the Worker after use (no stored token).
        issuedAt: String(Date.now()),
        github,
      },
      // Values the user set by hand (secrets or dashboard variables) win.
      configuredWorkerNames(existingNames, process.env),
    )
    const conflicts = findPlainTextConflicts(plan, existingNames, process.env)
    if (conflicts.length > 0) {
      const one = conflicts.length === 1
      return NextResponse.json(
        {
          error:
            `${conflicts.join(', ')} ${one ? 'is set as a plain-text variable' : 'are set as plain-text variables'} ` +
            `on your Worker, so ARI can't save ${one ? 'it as a secret' : 'them as secrets'}. ` +
            `Delete ${one ? 'it' : 'them'} under Workers & Pages → your Worker → Settings → Variables and Secrets, then try again.`,
        },
        { status: 400 },
      )
    }
    await putWorkerSecrets(data.cloudflareToken, worker, plan)

    return NextResponse.json({
      success: true,
      appUrl: plan.BETTER_AUTH_URL ?? `https://${host.toLowerCase()}`,
      workerName: worker.scriptName,
    })
  } catch (error) {
    // CloudflareApiError messages carry only Cloudflare's response detail —
    // never the request (and never the token). Anything else stays generic.
    if (error instanceof CloudflareApiError) {
      if (error.status === 401) {
        return NextResponse.json(
          {
            error:
              'Cloudflare rejected the API token. Create a new user API token (My Profile → API Tokens) with Workers Scripts: Edit, Account Settings: Read and Workers Builds Configuration: Read, and try again.',
          },
          { status: 400 },
        )
      }
      const status = error.status >= 400 && error.status < 500 ? 400 : 502
      return NextResponse.json({ error: error.message }, { status })
    }
    console.error(
      'Cloudflare configure failed:',
      error instanceof Error ? error.message : 'unknown error',
    )
    return NextResponse.json(
      { error: 'Unexpected error while configuring Cloudflare. Please try again.' },
      { status: 500 },
    )
  }
}
