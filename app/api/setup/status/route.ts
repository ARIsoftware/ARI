import { NextRequest, NextResponse } from 'next/server'
import path from 'path'
import { getDeploymentTarget } from '@/lib/deployment'
import { ENV_REGISTRY, getMissingRequiredConfig, isSetupComplete } from '@/lib/env-registry'
import { getDbMode } from '@/lib/db/mode'
import { existingEnvOf, readEnvFile, readEnvFilesBelowLocal } from '@/lib/env-file-server'
import { checkUsersExistInDb, getAuthenticatedUser } from '@/lib/auth-helpers'
import { checkRateLimit, getClientIp } from '@/lib/modules/public-route-security'
import { withApiLogging } from '@/lib/api-logging'
import { SetupStatusSchema } from '@/lib/openapi/app-schemas'
import { registry } from '@/lib/openapi/registry'
import { ErrorResponseSchema } from '@/lib/openapi/common'

// Public: the /welcome wizard needs this before any user exists, and the
// post-configure deployment poll runs unauthenticated. The base fields expose
// no secrets; the detail fields (missing-var names, projectDir) are additionally
// gated below — anonymous callers only see them while no user can authenticate.
export const isPublic = true
// Security contract for the /health public-endpoint tester: open by design.
// This is a rate-limited read that the wizard MUST reach unauthenticated before
// any user exists (and the cross-deployment poll runs anonymously), so a
// header-less 200 is in-contract — the per-IP rate limit is the guard, and the
// only detail fields are admin-gated above. Same contract as branding/login-logo.
export const publicSecurity = 'rate_limit_only'
// The poll must always see the current deployment's env, never a cached body.
export const dynamic = 'force-dynamic'

registry.registerPath({
  method: 'get',
  path: '/api/setup/status',
  operationId: 'getSetupStatus',
  summary:
    'Setup state for the /welcome wizard — deployment target, DB mode, and missing required config',
  tags: ['app'],
  responses: {
    200: {
      description: 'Setup status',
      content: { 'application/json': { schema: SetupStatusSchema } },
    },
    429: {
      description: 'Rate limit exceeded',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
})

// Short-TTL memo around the users-table probe. The deploy-wait poll hits this
// route every 5s unauthenticated; with an unreachable database each probe can
// hang for the pool's 15s connection timeout, stacking concurrent dials. The
// gate's answer cannot meaningfully change within a few seconds.
const USERS_CHECK_TTL_MS = 10_000
let usersCheckCache: { at: number; result: Awaited<ReturnType<typeof checkUsersExistInDb>> } | null =
  null
async function checkUsersExistInDbCached() {
  if (usersCheckCache && Date.now() - usersCheckCache.at < USERS_CHECK_TTL_MS) {
    return usersCheckCache.result
  }
  const result = await checkUsersExistInDb()
  usersCheckCache = { at: Date.now(), result }
  return result
}

async function handleGET(request: NextRequest) {
  if (!checkRateLimit(`setup-status:${getClientIp(request)}`, 30)) {
    return NextResponse.json(
      { error: 'Rate limit exceeded. Please try again later.' },
      { status: 429 },
    )
  }

  const deploymentTarget = getDeploymentTarget()
  const setupComplete = isSetupComplete()

  // Detail gate. checkUsersExistInDb queries the user table DIRECTLY (no
  // isSetupComplete short-circuit — that shortcut would report no-env for an
  // established install whose env broke, silently reopening the disclosure):
  //  - no-users / no-table / no-pool: nobody CAN authenticate → genuine
  //    first-run window, the wizard gets the detail it needs.
  //  - has-users: admin only. In setup mode getAuthenticatedUser returns
  //    NULL_AUTH, so an established install that re-entered setup mode
  //    (botched .env.local edit) discloses nothing to anonymous callers.
  //  - db-error: split decision (below) — `missing` is wizard-critical and
  //    low-sensitivity (documented var NAMES), so an unreachable database
  //    during first-run setup (Docker down, paused Neon, typo'd URL) must
  //    not blank the wizard; projectDir (absolute path) stays withheld
  //    because users may exist but be unknowable.
  // Denied callers still get the base fields; the cross-deployment poll only
  // needs setupComplete.
  const usersState = (await checkUsersExistInDbCached()).status
  const missingVars = setupComplete ? [] : getMissingRequiredConfig()
  let isAdminCaller = false
  let canSeeDetail = false
  if (usersState === 'no-users' || usersState === 'no-table' || usersState === 'no-pool') {
    canSeeDetail = true
  } else if (usersState === 'has-users') {
    const { user } = await getAuthenticatedUser()
    isAdminCaller = user?.role === 'admin'
    canSeeDetail = isAdminCaller
  }
  const canSeeMissing = canSeeDetail || (usersState === 'db-error' && !setupComplete)

  // projectDir (absolute path, typically containing the OS username) gets a
  // stricter rule than `missing`: anonymous callers see it only when the
  // install is demonstrably NOT an established one — the DB is affirmatively
  // empty (no-users), or NOTHING required is configured (a truly fresh
  // wizard run). An install that lost just DATABASE_URL (no-pool with
  // BETTER_AUTH_SECRET still present) looks like a broken established
  // install, so the path is withheld; its Save step shows a placeholder.
  const requiredCount = ENV_REGISTRY.filter((s) => s.required).length
  const fullyUnconfigured = !setupComplete && missingVars.length >= requiredCount
  const canSeeProjectDir = isAdminCaller || usersState === 'no-users' || fullyUnconfigured

  // Whether .env.local exists and which values the Save step keeps
  // (booleans only, never the values), so the wizard can preview a merge
  // instead of a new file. Same audience as `missing`.
  let existingEnv: ReturnType<typeof existingEnvOf> | null = null
  if (deploymentTarget === 'local' && canSeeMissing) {
    try {
      const projectDir = process.cwd()
      const text = await readEnvFile(path.join(projectDir, '.env.local'))
      const hidden = await readEnvFilesBelowLocal(projectDir)
      existingEnv = existingEnvOf(text, { hidden, env: process.env })
    } catch {
      // .env.local can't be read: leave existingEnv out. Save reads it
      // again and refuses to write when it still can't.
    }
  }

  // dbMode is always included (it's not sensitive, and the wizard needs it to
  // pick the right step order even for a signed-in admin revisiting /welcome).
  // projectDir is included whenever the caller may see detail — a configured
  // install's Save step (admin regenerating .env.local) still needs the real
  // path, not a placeholder.
  const body = {
    setupComplete,
    deploymentTarget,
    dbMode: getDbMode(),
    ...(!setupComplete && canSeeMissing ? { missing: missingVars } : {}),
    ...(existingEnv ? { existingEnv } : {}),
    // Filesystem paths are only meaningful (and only safe to reveal) on
    // local installs, where the wizard shows where .env.local will land.
    ...(deploymentTarget === 'local' && canSeeProjectDir ? { projectDir: process.cwd() } : {}),
  }

  return NextResponse.json(body, { headers: { 'Cache-Control': 'no-store' } })
}

export const GET = withApiLogging(handleGET)
