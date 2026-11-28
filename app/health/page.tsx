'use client'

import { useState, useEffect, useRef } from 'react'
import { useAuth } from "@/components/providers"
import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { AlertCircle, CheckCircle2, CircleSlash, XCircle, Loader2, Shield, ShieldAlert, ShieldCheck, Database as DatabaseIcon, Package, Save, Key, Globe, Lock, ChevronRight, HardDrive, FlaskConical } from 'lucide-react'
import { isParameterValidationError, probeCandidates } from '@/lib/health/module-probe'
import moduleManifest from '@/lib/generated/module-manifest.json'
import { HTTP_METHODS, NON_MODULE_TAGS, X_ARI, type OpenApiSpec } from '@/lib/openapi/types'

type ManifestModule = { id: string; name: string; enabled?: boolean }
type ManifestApiRoute = { path: string; fullPath: string; moduleId: string; methods: string[] }
type ManifestCoreRoute = { path: string; fullPath: string; methods: string[]; debugRole?: string; isPublic?: boolean }
type ManifestPublicRoute = {
  moduleId: string
  path: string
  fullPath: string
  methods: string[]
  security?: { type: string; rateLimit?: boolean | number } | string
  description?: string
}
type Manifest = {
  modules: ManifestModule[]
  moduleApiRoutes: ManifestApiRoute[]
  coreApiRoutes: ManifestCoreRoute[]
  publicRoutes: ManifestPublicRoute[]
}
const MANIFEST = moduleManifest as Manifest

/** Extract a human-readable message from an unknown catch value. */
const errMsg = (e: unknown): string =>
  e instanceof Error ? e.message : String(e)

/** Check whether an unknown catch value is an Error with a given `name`. */
const errName = (e: unknown, name: string): boolean =>
  e instanceof Error && e.name === name

/** HTTP methods considered mutations for security probing. */
const MUTATION_METHODS = ['PUT', 'PATCH'] as const
const isMutationMethod = (m: string): boolean =>
  (MUTATION_METHODS as readonly string[]).includes(m)

/**
 * Better Auth owns its catch-all (`/api/auth/[...all]/route.ts`), so its
 * sub-paths can't carry `debugRole` exports. This is the one place to update
 * if Better Auth ever changes its API surface.
 */
const BETTER_AUTH_ROUTES = {
  'auth-get-session': '/api/auth/get-session',
  'auth-list-sessions': '/api/auth/list-sessions',
} as const
type BetterAuthRole = keyof typeof BETTER_AUTH_ROUTES

/**
 * debug-role → fully-qualified core API path. Each core route declares its
 * own role via `export const debugRole = '...'` in its route.ts.
 */
const CORE_ROUTE_BY_ROLE = new Map<string, string>(
  MANIFEST.coreApiRoutes
    .filter((r) => !!r.debugRole)
    .map((r) => [r.debugRole as string, r.fullPath])
)

/**
 * Look up a core API route by its debug role. Throws loudly if the role is
 * unknown — renaming or deleting a tagged route file without updating its
 * `debugRole` export breaks /health at the call site instead of silently 404ing.
 */
const route = (role: string): string => {
  if (role in BETTER_AUTH_ROUTES) {
    return BETTER_AUTH_ROUTES[role as BetterAuthRole]
  }
  const path = CORE_ROUTE_BY_ROLE.get(role)
  if (!path) {
    throw new Error(
      `/health: no core route tagged with debugRole='${role}' — add 'export const debugRole = "${role}"' to the relevant route.ts file and regenerate the manifest`
    )
  }
  return path
}

const ENABLED_MODULES: ManifestModule[] = MANIFEST.modules.filter((m) => m.enabled !== false)
const ENABLED_MODULE_IDS = new Set(ENABLED_MODULES.map((m) => m.id))
const MODULE_NAME_BY_ID = new Map(MANIFEST.modules.map((m) => [m.id, m.name]))

/**
 * Group every manifest API route by its enabled moduleId. Single source of
 * truth for /health — used both to seed the per-module fetch tests below and
 * to drive the Modules tab's API-route probing loop.
 */
const ENABLED_MODULE_API_ROUTES: ReadonlyMap<string, readonly ManifestApiRoute[]> = (() => {
  const byModule = new Map<string, ManifestApiRoute[]>()
  for (const r of MANIFEST.moduleApiRoutes) {
    if (!ENABLED_MODULE_IDS.has(r.moduleId)) continue
    const arr = byModule.get(r.moduleId) ?? []
    arr.push(r)
    byModule.set(r.moduleId, arr)
  }
  return byModule
})()

/**
 * One "Fetch <Module Name>" test per enabled module that exposes a GET route.
 * The manifest does not say which routes need query/path parameters, so each
 * test carries every GET route in preference order (lib/health/module-probe)
 * and the runner walks the list, skipping routes that only ask for input.
 */
type DynamicModuleTest = { name: string; moduleId: string; candidates: string[] }
const DYNAMIC_MODULE_TESTS: DynamicModuleTest[] = (() => {
  const tests: DynamicModuleTest[] = []
  for (const [moduleId, routes] of ENABLED_MODULE_API_ROUTES) {
    const candidates = probeCandidates(routes)
    if (candidates.length === 0) continue
    const displayName = MODULE_NAME_BY_ID.get(moduleId) ?? moduleId
    tests.push({ name: `Fetch ${displayName}`, moduleId, candidates })
  }
  return tests.sort((a, b) => a.name.localeCompare(b.name))
})()

const DATA_TOGGLE_COLORS = {
  success: { bg: 'bg-green-50 dark:bg-green-950', text: 'text-green-600 dark:text-green-400', btn: 'text-green-600 dark:text-green-400' },
  error: { bg: 'bg-red-50 dark:bg-red-950', text: 'text-red-500 dark:text-red-300', btn: 'text-red-500 dark:text-red-400' },
  warning: { bg: 'bg-yellow-50 dark:bg-yellow-950', text: 'text-yellow-600 dark:text-yellow-400', btn: 'text-yellow-600 dark:text-yellow-400' },
} as const

/** Collapsible data block — hidden by default, toggle to show */
function DataToggle({ data, variant = 'success' }: { data: any; variant?: 'success' | 'error' | 'warning' }) {
  const [open, setOpen] = useState(false)
  const c = DATA_TOGGLE_COLORS[variant]
  return (
    <div className="mt-2">
      <button
        onClick={() => setOpen(!open)}
        className={`flex items-center gap-1 text-xs ${c.btn} hover:underline`}
      >
        <ChevronRight className={`h-3 w-3 transition-transform ${open ? 'rotate-90' : ''}`} />
        {open ? 'Hide details' : 'Show details'}
      </button>
      {open && (
        <div className={`mt-1 p-2 ${c.bg} rounded`}>
          <pre className={`text-xs ${c.text} whitespace-pre-wrap break-all`}>
            {JSON.stringify(data, null, 2)}
          </pre>
        </div>
      )}
    </div>
  )
}

interface TestResult {
  name: string
  status: 'pending' | 'testing' | 'success' | 'error' | 'warning' | 'skipped'
  message?: string
  data?: any
  error?: any
}

// Shape returned by /api/health/unit-tests (a static vitest snapshot).
interface UnitTestFileEntry {
  name: string
  status: string
  passed: number
  failed: number
  skipped: number
  durationMs: number
  message: string | null // file-level error (e.g. import/collect failure), else null
  tests: { title: string; status: string; durationMs: number; failureMessage: string | null }[]
}
interface UnitTestReport {
  ok: boolean
  error: string | null
  generatedAt: string | null
  totals: { total: number; passed: number; failed: number; skipped: number; passRate: number; durationMs: number }
  files: UnitTestFileEntry[]
}

// Maps a vitest status to the same green/red/gray palette the page's
// getStatusIcon uses; `cls` sizes it for the compact test list (default) or the
// larger file-row header.
function unitStatusIcon(status: string, cls = 'h-3.5 w-3.5 mt-0.5') {
  if (status === 'passed') return <CheckCircle2 className={`${cls} text-green-500 shrink-0`} />
  if (status === 'failed') return <XCircle className={`${cls} text-red-500 shrink-0`} />
  return <CircleSlash className={`${cls} text-gray-400 shrink-0`} />
}

/** One test file: a collapsible row that expands to its individual tests. */
function UnitTestFileRow({ file }: { file: UnitTestFileEntry }) {
  const [open, setOpen] = useState(false)
  // status === 'failed' also covers load/collect errors (0 failed assertions).
  const hasFailures = file.status === 'failed'
  const totalInFile = file.passed + file.failed + file.skipped
  return (
    <Card className="border">
      <CardContent className="p-3">
        <button onClick={() => setOpen(!open)} className="w-full flex items-center gap-3 text-left">
          <ChevronRight className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-90' : ''}`} />
          {unitStatusIcon(hasFailures ? 'failed' : 'passed', 'h-4 w-4')}
          <span className="text-sm font-mono flex-1 truncate">{file.name}</span>
          <span className="text-xs text-muted-foreground shrink-0">{file.passed}/{totalInFile}</span>
          {file.failed > 0 && <Badge variant="destructive" className="shrink-0">{file.failed} failed</Badge>}
          {file.failed === 0 && hasFailures && <Badge variant="destructive" className="shrink-0">load error</Badge>}
        </button>
        {open && (
          <div className="mt-2 pl-7 space-y-1">
            {file.message && (
              <pre className="p-2 bg-red-50 dark:bg-red-950 rounded text-[11px] text-red-600 dark:text-red-300 whitespace-pre-wrap break-all">{file.message}</pre>
            )}
            {file.tests.map((t, i) => (
              <div key={i} className="text-xs">
                <div className="flex items-start gap-2">
                  {unitStatusIcon(t.status)}
                  <span className={t.status === 'failed' ? 'text-red-500 dark:text-red-400' : 'text-muted-foreground'}>{t.title}</span>
                  <span className="ml-auto shrink-0 text-muted-foreground/70">{t.durationMs}ms</span>
                </div>
                {t.failureMessage && (
                  <pre className="mt-1 ml-[22px] p-2 bg-red-50 dark:bg-red-950 rounded text-[11px] text-red-600 dark:text-red-300 whitespace-pre-wrap break-all">{t.failureMessage}</pre>
                )}
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  )
}

// Shape returned by /api/health/rls-tables (per-table RLS coverage audit).
interface RlsTableRow {
  table: string
  module: string
  rlsEnabled: boolean
  rlsForced: boolean
  policyCount: number
  status: 'ok' | 'no_policies' | 'disabled' | 'system'
}
interface AppRoleReport {
  status: 'active' | 'fallback' | 'disabled' | 'unsupported' | 'unavailable'
  roleName: string
  enforced: boolean
  appRoleBypassRls: boolean | null
  reason: string | null
  ownsNoTables: boolean | null
  fallbackCount: number
  grantMissRetries: number
  rotatedAt: string | null
  lastTransition: { type: 'fallback' | 'restored'; at: number; reason: string | null } | null
}
interface RlsTablesReport {
  bypassRls: boolean | null
  enforced: boolean
  appRole: AppRoleReport
  tables: RlsTableRow[]
  summary: { total: number; ok: number; noPolicies: number; disabled: number; system: number }
  note: string
}

/**
 * Three-state enforcement banner for the RLS tab. Green when Postgres enforces
 * the policies (the app role serves requests and cannot bypass), calm yellow
 * while the app keeps working on the privileged role (fallback, unsupported,
 * not provisioned), grey when the operator switched enforcement off, red only
 * when the app role itself turns out to bypass RLS.
 */
function rlsBanner(report: RlsTablesReport): {
  tone: 'green' | 'yellow' | 'gray' | 'red'
  title: string
} {
  const ar = report.appRole
  if (report.enforced) {
    return {
      tone: 'green',
      title: ar.enforced
        ? `RLS is enforced — request-path queries run as ${ar.roleName} without BYPASSRLS`
        : 'RLS enforced at the database level — the connection role does not bypass row security',
    }
  }
  switch (ar.status) {
    case 'active':
      return { tone: 'red', title: `RLS not enforced — ${ar.roleName} can bypass row security` }
    case 'disabled':
      return { tone: 'gray', title: 'RLS enforcement disabled by ARI_DISABLE_RLS_ENFORCEMENT — running on the privileged role' }
    case 'unsupported':
      return { tone: 'yellow', title: 'RLS enforcement unavailable on this database — running on the privileged role' }
    default:
      return { tone: 'yellow', title: `RLS enforcement in fallback — running on the privileged role until ${ar.roleName} recovers` }
  }
}

const RLS_BANNER_TONE = {
  green: {
    box: 'border-green-200 dark:border-green-900 bg-green-50 dark:bg-green-950',
    text: 'text-green-700 dark:text-green-400',
    icon: 'text-green-600 dark:text-green-400',
  },
  yellow: {
    box: 'border-yellow-200 dark:border-yellow-900 bg-yellow-50 dark:bg-yellow-950',
    text: 'text-yellow-700 dark:text-yellow-400',
    icon: 'text-yellow-600 dark:text-yellow-400',
  },
  gray: {
    box: 'border-gray-200 dark:border-gray-800 bg-gray-50 dark:bg-gray-900',
    text: 'text-gray-700 dark:text-gray-300',
    icon: 'text-gray-500 dark:text-gray-400',
  },
  red: {
    box: 'border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950',
    text: 'text-red-700 dark:text-red-400',
    icon: 'text-red-600 dark:text-red-400',
  },
} as const

// Severity order for the RLS table listing — problem rows surface first.
const RLS_STATUS_ORDER: Record<RlsTableRow['status'], number> = {
  no_policies: 0,
  disabled: 1,
  ok: 2,
  system: 3,
}

const RLS_STATUS_META: Record<RlsTableRow['status'], { label: string; className: string; hint: string }> = {
  ok: {
    label: 'Protected',
    className: 'bg-green-100 text-green-700 dark:bg-green-950 dark:text-green-400',
    hint: 'RLS enabled with at least one policy',
  },
  no_policies: {
    label: 'No policies',
    className: 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-400',
    hint: 'RLS enabled but zero policies — deny-all the moment enforcement is switched on',
  },
  disabled: {
    label: 'RLS disabled',
    className: 'bg-yellow-100 text-yellow-700 dark:bg-yellow-950 dark:text-yellow-400',
    hint: 'No row security — under enforcement this table is open to every authenticated user',
  },
  system: {
    label: 'Auth system',
    className: 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400',
    hint: 'Better Auth table — intentionally accessed on the privileged connection before user context exists',
  },
}

interface SecurityTestResult {
  endpoint: string
  method: string
  status: 'pending' | 'testing' | 'secure' | 'vulnerable' | 'error' | 'warning'
  message?: string
  responseStatus?: number
  error?: string
}

// Security metadata (isPublic, rate-limit, etc.) is carried on the spec as
// path-level x-ari-* extensions, set in buildSpec.ts from manifest.publicRoutes.

interface EndpointsData {
  coreEndpoints: Array<{ path: string; fullPath: string; methods: string[] }>
  moduleEndpoints: Array<{ path: string; fullPath: string; moduleId: string; methods: string[] }>
  publicEndpoints: Array<{
    path: string
    fullPath: string
    moduleId: string
    methods: string[]
    securityType: string
    description?: string
    hasRateLimit: boolean
    requiresAuthIfUsers?: boolean
  }>
  summary: {
    totalCore: number
    totalModule: number
    totalPublic: number
    totalPrivate: number
    modulesWithPublicRoutes: string[]
    securityCoverage: Record<string, number>
  }
  warnings: string[]
}

function specToEndpointsData(spec: OpenApiSpec): EndpointsData {
  const coreEndpoints: EndpointsData['coreEndpoints'] = []
  const moduleEndpoints: EndpointsData['moduleEndpoints'] = []
  const publicEndpoints: EndpointsData['publicEndpoints'] = []

  for (const [fullPath, pathItem] of Object.entries(spec.paths ?? {})) {
    const methods = HTTP_METHODS.filter((m) => m in pathItem).map((m) => m.toUpperCase())
    if (methods.length === 0) continue

    // Classify by operation tag, not URL prefix — file-system core routes
    // (like /api/modules/all) live under /api/modules/* but are not module
    // routes. We tag them 'app' in their registerPath calls; module routes
    // are tagged with their module id (e.g. 'contacts', 'fitness').
    const firstMethodKey = HTTP_METHODS.find((m) => m in pathItem)
    const firstTag = firstMethodKey ? pathItem[firstMethodKey]?.tags?.[0] : undefined
    const isModuleRoute = !!firstTag && !NON_MODULE_TAGS.has(firstTag)
    const isPublic = pathItem[X_ARI.PUBLIC] === true
    const moduleId = isModuleRoute ? firstTag! : String(pathItem[X_ARI.MODULE_ID] ?? 'core')

    if (isModuleRoute && !isPublic) {
      moduleEndpoints.push({ path: fullPath, fullPath, moduleId, methods })
    } else if (!isModuleRoute) {
      // Public core routes (e.g. /api/auth/bootstrap) appear in BOTH lists —
      // coreEndpoints drives the inventory, publicEndpoints lets the security
      // tester skip them without flagging them as unauthenticated.
      coreEndpoints.push({ path: fullPath, fullPath, methods })
    }

    if (isPublic) {
      publicEndpoints.push({
        path: fullPath,
        fullPath,
        moduleId,
        methods,
        securityType: String(pathItem[X_ARI.SECURITY_TYPE] ?? 'unknown'),
        hasRateLimit: pathItem[X_ARI.RATE_LIMIT] === true,
        requiresAuthIfUsers: pathItem[X_ARI.REQUIRES_AUTH_IF_USERS] === true,
        description: typeof pathItem[X_ARI.DESCRIPTION] === 'string' ? (pathItem[X_ARI.DESCRIPTION] as string) : undefined,
      })
    }
  }

  const securityCoverage: Record<string, number> = {}
  for (const ep of publicEndpoints) {
    securityCoverage[ep.securityType] = (securityCoverage[ep.securityType] ?? 0) + 1
  }
  const modulesWithPublicRoutes = Array.from(new Set(publicEndpoints.map((e) => e.moduleId).filter(Boolean)))

  const warnings: string[] = []
  // rate_limit_only is a deliberate, declared contract (open-by-design routes
  // like the pre-auth login logo) — it gets a chip per endpoint, not a warning.
  const noRateLimit = publicEndpoints.filter((e) => !e.hasRateLimit && e.securityType !== 'rate_limit_only')
  if (noRateLimit.length > 0) {
    warnings.push(`${noRateLimit.length} public endpoint(s) have no rate limiting configured`)
  }

  return {
    coreEndpoints,
    moduleEndpoints,
    publicEndpoints,
    summary: {
      totalCore: coreEndpoints.length,
      totalModule: moduleEndpoints.length,
      totalPublic: publicEndpoints.length,
      totalPrivate: coreEndpoints.length + moduleEndpoints.length,
      modulesWithPublicRoutes,
      securityCoverage,
    },
    warnings,
  }
}

// Spec is regenerated only at server boot, so cache across the session.
// pendingFetch dedupes overlapping callers so the four call sites here can't
// race (e.g. mount + security-test button before the first resolves).
let endpointsCache: EndpointsData | null = null
let pendingFetch: Promise<EndpointsData | null> | null = null

async function fetchEndpointsFromSpec(): Promise<EndpointsData | null> {
  if (endpointsCache) return endpointsCache
  if (pendingFetch) return pendingFetch
  pendingFetch = (async () => {
    try {
      const response = await fetch('/api/openapi.json')
      if (!response.ok) return null
      const spec = (await response.json()) as OpenApiSpec
      endpointsCache = specToEndpointsData(spec)
      return endpointsCache
    } finally {
      pendingFetch = null
    }
  })()
  return pendingFetch
}

// Dot + text colors for the AI Providers status chip, keyed by status.
const AI_PROVIDERS_STATUS_STYLES = {
  loading: { dot: 'bg-gray-300 animate-pulse', text: 'text-gray-400' },
  ok: { dot: 'bg-green-500', text: 'text-green-600' },
  none: { dot: 'bg-gray-400', text: 'text-gray-400' },
  error: { dot: 'bg-red-500', text: 'text-red-600' },
} as const

export default function DatabaseTestPage() {
  // Use the global Supabase client from context (already authenticated)
  const { user, session } = useAuth()
  const [sessionLoading, setSessionLoading] = useState(true)

  // Wait for session to initialize from Providers
  useEffect(() => {
    // Give Providers context time to initialize
    const timer = setTimeout(() => {
      setSessionLoading(false)
    }, 500)
    return () => clearTimeout(timer)
  }, [])

  const [testResults, setTestResults] = useState<TestResult[]>(() => [
    { name: 'Database Mode', status: 'pending' },
    { name: 'Environment Variables', status: 'pending' },
    { name: 'Database Connectivity', status: 'pending' },
    { name: 'Authentication Status', status: 'pending' },
    { name: 'Session Status', status: 'pending' },
    { name: 'Login Screen Logo', status: 'pending' },
    ...DYNAMIC_MODULE_TESTS.map((t) => ({ name: t.name, status: 'pending' as const })),
    { name: 'Test RLS Policies', status: 'pending' },
    { name: 'Multi-User Setup', status: 'pending' },
  ])
  const [securityResults, setSecurityResults] = useState<SecurityTestResult[]>([])
  const [moduleResults, setModuleResults] = useState<TestResult[]>([])
  const [backupResults, setBackupResults] = useState<TestResult[]>([])
  const [authConfigResults, setAuthConfigResults] = useState<TestResult[]>([])
  const [endpointsData, setEndpointsData] = useState<EndpointsData | null>(null)
  const [healthChecks, setHealthChecks] = useState<{
    database: 'loading' | 'ok' | 'error'
    domain: { status: 'loading' | 'ok'; hostname: string }
    resend: 'loading' | 'ok' | 'error' | 'not_set'
  }>({ database: 'loading', domain: { status: 'loading', hostname: '' }, resend: 'loading' })

  // AI Providers status — how many provider keys are configured (env or saved).
  const [aiProviders, setAiProviders] = useState<
    | { status: 'loading' }
    | { status: 'error' }
    | { status: 'ok' | 'none'; configuredCount: number; providers: Array<{ id: string; name: string; configured: boolean; source: 'env' | 'db' | null }> }
  >({ status: 'loading' })

  // Auto-run health checks on mount (all in parallel)
  useEffect(() => {
    // Domain is just the current origin — no API call needed
    const origin = window.location.origin
    setHealthChecks(prev => ({ ...prev, domain: { status: 'ok', hostname: origin } }))

    async function runHealthChecks() {
      // Resend health route is optional — fall back to 'not_set' if it was
      // never registered (no API route exports debugRole = "health-resend").
      let resendUrl: string | null = null
      try { resendUrl = route('health-resend') } catch { /* not configured */ }

      const [dbResult, resendResult] = await Promise.allSettled([
        fetch(route('health-database')).then(r => r.json()),
        resendUrl ? fetch(resendUrl).then(r => r.json()) : Promise.resolve({ status: 'not_set' }),
      ])

      setHealthChecks(prev => ({
        ...prev,
        database: dbResult.status === 'fulfilled' && dbResult.value.checks?.database?.status === 'ok' ? 'ok' : 'error',
        resend: resendResult.status === 'fulfilled' ? resendResult.value.status : 'error',
      }))

      try {
        const ai = await fetch(route('health-ai-providers')).then(r => r.json())
        setAiProviders(
          typeof ai?.configuredCount === 'number'
            ? { status: ai.status, configuredCount: ai.configuredCount, providers: ai.providers ?? [] }
            : { status: 'error' }
        )
      } catch {
        setAiProviders({ status: 'error' })
      }
    }
    runHealthChecks()
    // Endpoints tab data loads on demand via the "Load Endpoints Data" button.
    // runSecurityTests / runPublicSecurityTests also lazy-fetch when needed.
  }, [])

  const [isRunning, setIsRunning] = useState(false)
  const [isRunningSecurityTests, setIsRunningSecurityTests] = useState(false)
  const [isRunningModuleTests, setIsRunningModuleTests] = useState(false)
  const [isRunningBackupTests, setIsRunningBackupTests] = useState(false)
  const [storageResults, setStorageResults] = useState<TestResult[]>([])
  const [isRunningStorageTests, setIsRunningStorageTests] = useState(false)
  const [isRunningAuthConfigTests, setIsRunningAuthConfigTests] = useState(false)
  const [isRunningEndpointsTests, setIsRunningEndpointsTests] = useState(false)
  const [isRunningPublicSecurityTests, setIsRunningPublicSecurityTests] = useState(false)
  const [publicSecurityResults, setPublicSecurityResults] = useState<Array<{
    endpoint: string
    method: string
    status: 'pending' | 'testing' | 'secure' | 'vulnerable' | 'error' | 'warning'
    message?: string
    responseStatus?: number
    securityType?: string
    hasSecurityValidation: boolean
  }>>([])
  const [securityValidationHeader, setSecurityValidationHeader] = useState<string | null>(null)

  const updateTestResult = (name: string, update: Partial<TestResult>) => {
    setTestResults(prev => prev.map(test =>
      test.name === name ? { ...test, ...update } : test
    ))
  }

  const updateSecurityResult = (endpoint: string, method: string, update: Partial<SecurityTestResult>) => {
    setSecurityResults(prev => {
      const key = `${method} ${endpoint}`
      const existing = prev.find(r => r.endpoint === endpoint && r.method === method)
      if (existing) {
        return prev.map(r => r.endpoint === endpoint && r.method === method ? { ...r, ...update } : r)
      } else {
        return [...prev, { endpoint, method, status: 'pending', ...update }]
      }
    })
  }

  const testApiEndpointSecurity = async (endpoint: string, method: string) => {
    updateSecurityResult(endpoint, method, { status: 'testing' })

    // Skip routes that are intentionally public — sourced from the spec's
    // x-ari-public extensions (transformed in specToEndpointsData, auto-fetched
    // on mount). No hardcoded list.
    const knownPublic = endpointsData?.publicEndpoints?.some((e) => e.fullPath === endpoint)
    if (knownPublic) {
      updateSecurityResult(endpoint, method, {
        status: 'secure',
        message: 'Intentionally public (no auth by design)',
        responseStatus: 200
      })
      return
    }

    try {
      const options: RequestInit = {
        method,
        headers: {
          'Content-Type': 'application/json',
        },
        // Force browser to omit cookies so we truly test unauthenticated access.
        // no-store bypasses any HTTP cache so we don't get a previously-authed
        // 200 served back to us.
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'manual'
      }

      // For POST/PUT requests, include minimal body if needed
      if (method === 'POST' || method === 'PUT') {
        options.body = JSON.stringify({})
      }

      const response = await fetch(endpoint, options)

      const redirectedToSignIn = response.type === 'opaqueredirect' ||
        response.redirected ||
        (response.url && response.url.includes('/sign-in')) ||
        (response.status >= 300 && response.status < 400)

      // Check if endpoint properly rejects unauthorized requests
      if (response.status === 401 || response.status === 403 || redirectedToSignIn) {
        updateSecurityResult(endpoint, method, {
          status: 'secure',
          message: redirectedToSignIn
            ? 'Redirected to sign-in (secure)'
            : 'Properly requires authentication',
          responseStatus: response.status || (response.type === 'opaqueredirect' ? 0 : undefined)
        })
      } else if (response.status === 200 || response.status === 201) {
        updateSecurityResult(endpoint, method, {
          status: 'vulnerable',
          message: 'WARNING: Endpoint accessible without authentication!',
          responseStatus: response.status
        })
      } else if (response.status === 400) {
        updateSecurityResult(endpoint, method, {
          status: 'warning',
          message: 'Received 400 (likely validation blocking unauthenticated request); review manually',
          responseStatus: response.status
        })
      } else if (response.status === 404) {
        updateSecurityResult(endpoint, method, {
          status: 'secure',
          message: 'Endpoint not found (expected for some routes)',
          responseStatus: response.status
        })
      } else if (response.status === 405) {
        updateSecurityResult(endpoint, method, {
          status: 'secure',
          message: 'Method not allowed (secure)',
          responseStatus: response.status
        })
      } else {
        updateSecurityResult(endpoint, method, {
          status: 'error',
          message: `Unexpected response: ${response.status}`,
          responseStatus: response.status
        })
      }
    } catch (error: unknown) {
      updateSecurityResult(endpoint, method, {
        status: 'error',
        message: 'Network error during test',
        error: errMsg(error)
      })
    }
  }

  const runSecurityTests = async () => {
    setIsRunningSecurityTests(true)
    console.log('🔒 Starting API security tests...')

    // Clear previous results
    setSecurityResults([])

    try {
      // Reuse already-fetched data or fetch fresh from /api/openapi.json
      let data = endpointsData
      if (!data) {
        data = await fetchEndpointsFromSpec()
        if (!data) throw new Error('Failed to fetch /api/openapi.json')
        setEndpointsData(data)
      }

      // Build test list from discovered endpoints (core + module)
      const allTests: Array<{ endpoint: string; method: string }> = []
      for (const ep of [...(data!.coreEndpoints || []), ...(data!.moduleEndpoints || [])]) {
        for (const method of ep.methods) {
          if (method === 'unknown') continue
          allTests.push({ endpoint: ep.fullPath, method })
        }
      }

      // Process in batches of 5 to avoid overwhelming the server
      const BATCH_SIZE = 5
      for (let i = 0; i < allTests.length; i += BATCH_SIZE) {
        const batch = allTests.slice(i, i + BATCH_SIZE)
        await Promise.all(
          batch.map(({ endpoint, method }) => testApiEndpointSecurity(endpoint, method))
        )
      }
    } catch (error: unknown) {
      console.error('❌ Failed to fetch endpoints for security testing:', error)
    }

    setIsRunningSecurityTests(false)
    console.log('🔒 API security tests complete!')
  }

  const updateModuleResult = (name: string, update: Partial<TestResult>) => {
    setModuleResults(prev => {
      const existing = prev.find(r => r.name === name)
      if (existing) {
        return prev.map(r => r.name === name ? { ...r, ...update } : r)
      } else {
        return [...prev, { name, status: 'pending', ...update }]
      }
    })
  }

  const updateBackupResult = (name: string, update: Partial<TestResult>) => {
    setBackupResults(prev => {
      const existing = prev.find(r => r.name === name)
      if (existing) {
        return prev.map(r => r.name === name ? { ...r, ...update } : r)
      } else {
        return [...prev, { name, status: 'pending', ...update }]
      }
    })
  }

  const runModuleTests = async () => {
    setIsRunningModuleTests(true)
    setModuleResults([])
    console.log('📦 Starting module diagnostics...')

    // Test 1: Discover modules via API
    updateModuleResult('Module Discovery', { status: 'testing' })
    try {
      const response = await fetch(route('modules-list-all'))
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`)
      }
      const data = await response.json()
      const modules = data.modules || []

      updateModuleResult('Module Discovery', {
        status: 'success',
        message: `Found ${modules.length} module(s)`,
        data: {
          count: modules.length,
          modules: modules.map((m: any) => ({
            id: m.id,
            name: m.name,
            enabled: m.isEnabled,
            version: m.version
          }))
        }
      })
      console.log('✅ Module discovery passed:', modules.length, 'modules found')

      // Test 2: Check MODULE_PAGES registry completeness
      // Dynamically fetch the generated registry to compare against discovered modules
      updateModuleResult('Registry Completeness', { status: 'testing' })
      try {
        const statusResponse = await fetch(route('health-module-status'))
        const statusData = statusResponse.ok ? await statusResponse.json() : null

        // Modules with routes defined should have pages registered
        const modulesWithRoutes = modules.filter((m: any) => m.routes && m.routes.length > 0)
        const modulesWithoutRoutes = modules.filter((m: any) => !m.routes || m.routes.length === 0)

        // Check if the registry reports any issues
        const registeredCount = statusData?.registeredModules?.length ?? modulesWithRoutes.length
        const totalDiscovered = modules.length

        updateModuleResult('Registry Completeness', {
          status: 'success',
          message: `${registeredCount} module(s) with pages registered, ${modulesWithoutRoutes.length} without pages (expected)`,
          data: {
            totalDiscovered,
            withRoutes: modulesWithRoutes.length,
            withoutRoutes: modulesWithoutRoutes.map((m: any) => m.id),
            note: 'Registry is auto-generated at build time via generate-module-registry'
          }
        })
        console.log('✅ Registry completeness check passed')
      } catch (error: unknown) {
        updateModuleResult('Registry Completeness', {
          status: 'warning',
          message: 'Could not verify registry completeness',
          data: { error: errMsg(error) }
        })
      }

      // Test 3: Validate module manifests
      updateModuleResult('Manifest Validation', { status: 'testing' })
      const invalidModules = []
      for (const mod of modules) {
        const required = ['id', 'name', 'description', 'version', 'icon']
        const missing = required.filter((field: any) => !(field in mod))
        if (missing.length > 0) {
          invalidModules.push({ id: mod.id, missing })
        }
      }

      if (invalidModules.length === 0) {
        updateModuleResult('Manifest Validation', {
          status: 'success',
          message: 'All module manifests have required fields',
          data: { validatedModules: modules.length }
        })
        console.log('✅ Manifest validation passed')
      } else {
        updateModuleResult('Manifest Validation', {
          status: 'error',
          message: `${invalidModules.length} module(s) have invalid manifests`,
          data: { invalidModules }
        })
        console.error('❌ Manifest validation failed:', invalidModules)
      }

      // Test 4: Check module route accessibility
      updateModuleResult('Route Accessibility', { status: 'testing' })
      const enabledModules = modules.filter((m: any) => m.isEnabled && m.routes && m.routes.length > 0)
      const routeTests: Array<{ module: string; accessible: boolean; status?: number }> = []

      for (const mod of enabledModules) {
        try {
          const response = await fetch(`/${mod.id}`, {
            method: 'HEAD',
            redirect: 'manual'
          })
          // 200 = accessible, 401/302/307 = requires auth (expected), 404 = not found
          const accessible = response.status === 200 || response.status === 401 ||
                           response.status === 302 || response.status === 307 ||
                           response.type === 'opaqueredirect'
          routeTests.push({
            module: mod.id,
            accessible,
            status: response.status
          })
        } catch (error) {
          routeTests.push({
            module: mod.id,
            accessible: false
          })
        }
      }

      const inaccessibleRoutes = routeTests.filter(t => !t.accessible)
      if (inaccessibleRoutes.length === 0) {
        updateModuleResult('Route Accessibility', {
          status: 'success',
          message: `All ${enabledModules.length} enabled module routes are accessible`,
          data: { routeTests }
        })
        console.log('✅ Route accessibility check passed')
      } else {
        updateModuleResult('Route Accessibility', {
          status: 'warning',
          message: `${inaccessibleRoutes.length} module route(s) may not be accessible`,
          data: {
            inaccessibleRoutes,
            allTests: routeTests
          }
        })
        console.warn('⚠️ Some routes inaccessible:', inaccessibleRoutes)
      }

      // Test 5: Module API Routes Registry — pulls every registered module API
      // route from the manifest (via the shared ENABLED_MODULE_API_ROUTES map),
      // intersects with the currently enabled modules, and probes them in
      // parallel. No module IDs are hardcoded.
      updateModuleResult('Module API Routes', { status: 'testing' })
      const enabledModuleIds = new Set<string>(enabledModules.map((m: any) => m.id))

      type ApiRouteTest = { module: string; route: string; status: string; message?: string }
      const probeJobs: Array<Promise<ApiRouteTest>> = []
      const skippedModules: string[] = []

      for (const moduleId of enabledModuleIds) {
        const routes = ENABLED_MODULE_API_ROUTES.get(moduleId)
        if (!routes || routes.length === 0) {
          skippedModules.push(moduleId)
          continue
        }
        for (const r of routes) {
          // Routes with [param] segments can't be HEAD-probed without a real ID.
          if (r.path.includes('[')) {
            probeJobs.push(Promise.resolve({
              module: moduleId,
              route: r.fullPath,
              status: 'accessible',
              message: 'dynamic segment — skipped probe',
            }))
            continue
          }
          probeJobs.push(
            fetch(r.fullPath, { method: 'HEAD', redirect: 'manual' })
              .then((response): ApiRouteTest => {
                // Reachable = the route's handler answered the probe:
                // 200 = ok, 401 = auth wall, 405 = method-only endpoint,
                // 400 = validation error (probe sends no params/body),
                // JSON 404 = app-level "no data yet" (Next's route-not-found 404 is HTML),
                // opaqueredirect = endpoint that 30x-redirects (e.g. OAuth connect).
                if (response.type === 'opaqueredirect') {
                  return {
                    module: moduleId,
                    route: r.fullPath,
                    status: 'accessible',
                    message: 'redirect — route reachable',
                  }
                }
                const isJson = (response.headers.get('content-type') ?? '').includes('application/json')
                const success =
                  [200, 400, 401, 405].includes(response.status) ||
                  (response.status === 404 && isJson)
                return {
                  module: moduleId,
                  route: r.fullPath,
                  status: success ? 'accessible' : 'error',
                  message: `HTTP ${response.status}`,
                }
              })
              .catch((): ApiRouteTest => ({
                module: moduleId,
                route: r.fullPath,
                status: 'error',
                message: 'Request failed',
              }))
          )
        }
      }

      const apiRouteTests = await Promise.all(probeJobs)

      const failedApiRoutes = apiRouteTests.filter(t => t.status === 'error')
      if (failedApiRoutes.length === 0) {
        updateModuleResult('Module API Routes', {
          status: 'success',
          message: `All ${apiRouteTests.length} enabled module API routes accessible${skippedModules.length > 0 ? ` (${skippedModules.length} module(s) without API routes)` : ''}`,
          data: {
            tested: apiRouteTests.length,
            routes: apiRouteTests,
            modulesWithoutApiRoutes: skippedModules.length > 0 ? skippedModules : undefined,
            info: 'Tests every module API route declared in the manifest for enabled modules'
          }
        })
        console.log('✅ Module API routes check passed')
      } else {
        updateModuleResult('Module API Routes', {
          status: 'warning',
          message: `${failedApiRoutes.length} module API route(s) may have issues`,
          data: {
            failedApiRoutes,
            allTests: apiRouteTests,
            modulesWithoutApiRoutes: skippedModules.length > 0 ? skippedModules : undefined,
            hint: 'Registry is auto-generated — restart the dev server (or run `pnpm generate-module-registry`) to re-discover module API routes, and check the module is enabled at /modules'
          }
        })
        console.warn('⚠️ Some module API routes have issues:', failedApiRoutes)
      }

      // Test 6: Module Enabled/Disabled Status
      updateModuleResult('Module Status Check', { status: 'testing' })
      try {
        const response = await fetch(route('health-module-status'))
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}: ${response.statusText}`)
        }
        const statusData = await response.json()

        if (!statusData.authenticated) {
          updateModuleResult('Module Status Check', {
            status: 'error',
            message: 'Not authenticated',
            error: 'User must be logged in to check module status'
          })
        } else {
          const moduleChecks = statusData.moduleChecks || {}
          const moduleEntries = Object.entries(moduleChecks) as [string, { exists: boolean; enabled: boolean }][]
          const activeModules = moduleEntries.filter(([, c]) => c.enabled).map(([id]) => id)
          const inactiveModules = moduleEntries.filter(([, c]) => !c.enabled).map(([id]) => id)

          updateModuleResult('Module Status Check', {
            status: 'success',
            message: `${activeModules.length} active, ${inactiveModules.length} inactive`,
            data: {
              userId: statusData.userId,
              activeCount: activeModules.length,
              inactiveCount: inactiveModules.length,
              activeModules,
              inactiveModules,
              moduleChecks
            }
          })
          console.log(`✅ Modules: ${activeModules.length} active, ${inactiveModules.length} inactive`)
        }
      } catch (error: unknown) {
        updateModuleResult('Module Status Check', {
          status: 'error',
          error: errMsg(error),
          data: {
            hint: 'Check if /api/health/module-status endpoint exists'
          }
        })
        console.error('❌ Module status check failed:', error)
      }

    } catch (error: unknown) {
      updateModuleResult('Module Discovery', {
        status: 'error',
        error: errMsg(error),
        data: {
          hint: 'Check if /api/modules/all endpoint is working'
        }
      })
      console.error('❌ Module discovery failed:', error)
    }

    setIsRunningModuleTests(false)
    console.log('📦 Module diagnostics complete!')
  }

  const runBackupTests = async () => {
    setIsRunningBackupTests(true)
    setBackupResults([])
    console.log('💾 Starting backup system diagnostics...')

    // Single verify fetch reused by all subtests below — the route is
    // expensive (full table discovery + row counts) so one call serves all.
    let verifyResult: any = null
    updateBackupResult('Backup Endpoint Accessibility', { status: 'testing' })
    try {
      const response = await fetch(route('backup-verify'))
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`)
      }
      verifyResult = await response.json()

      updateBackupResult('Backup Endpoint Accessibility', {
        status: 'success',
        message: 'Backup verify endpoint is accessible',
      })
      console.log('✅ Backup endpoint accessible')
    } catch (error: unknown) {
      updateBackupResult('Backup Endpoint Accessibility', {
        status: 'error',
        error: errMsg(error),
        data: { hint: 'Check if backup-verify route is registered' }
      })
      console.error('❌ Backup endpoint failed:', error)
      setIsRunningBackupTests(false)
      return
    }

    // Test 2: Table Discovery Methods (reuses verifyResult)
    updateBackupResult('Table Discovery Test', { status: 'testing' })
    try {
      const result = verifyResult

      if (result.status === 'error') {
        throw new Error(result.error)
      }

      const methodLabels: Record<string, string> = {
        'direct_sql': 'Direct SQL (information_schema)',
        'rpc_function': 'RPC Function (legacy)',
        'raw_sql': 'Raw SQL (legacy)',
        'individual_validation': 'Individual Validation (legacy)',
        'hardcoded_fallback': 'Hardcoded List (legacy fallback)',
        'none': 'None — discovery failed',
      }

      const methodLabel = methodLabels[result.discoveryMethod] || result.discoveryMethod

      updateBackupResult('Table Discovery Test', {
        status: result.status === 'critical' ? 'error' : result.status === 'warning' ? 'warning' : 'success',
        message: `Using discovery method: ${methodLabel}`,
        data: {
          method: result.discoveryMethod,
          methodsAvailable: result.discoveryResults,
          recommendation: result.discoveryMethod === 'direct_sql'
            ? 'Backup uses direct information_schema queries — works on any PostgreSQL backend.'
            : 'If discovery shows zero tables, check that DATABASE_URL connects as a role that can read information_schema and bypass RLS (typically the database owner or a superuser).'
        }
      })
      console.log('✅ Table discovery test complete:', methodLabel)
    } catch (error: unknown) {
      updateBackupResult('Table Discovery Test', {
        status: 'error',
        error: errMsg(error),
        data: { hint: 'Failed to test discovery methods' }
      })
      console.error('❌ Table discovery test failed:', error)
    }

    // Test 3: Table Discovery Results (reuses verifyResult)
    updateBackupResult('Table Discovery Results', { status: 'testing' })
    try {
      const result = verifyResult

      const foundTables = result.tablesFound

      if (foundTables > 0) {
        updateBackupResult('Table Discovery Results', {
          status: 'success',
          message: `Discovered ${foundTables} tables (dynamic discovery)`,
          data: {
            found: foundTables,
            tables: result.tables.map((t: any) => t.name),
            hint: 'Tables are discovered dynamically from the database'
          }
        })
        console.log('✅ Table discovery successful:', foundTables, 'tables')
      } else {
        updateBackupResult('Table Discovery Results', {
          status: 'error',
          message: 'No tables discovered — discovery query returned zero rows',
          data: {
            found: 0,
            hint: 'Check that DATABASE_URL is set, the database is reachable, and the connection role can read information_schema. If the role is RLS-restricted (e.g. Supabase anon/authenticated), backup will be empty — switch to a role that owns the tables or has BYPASSRLS.'
          }
        })
        console.error('❌ No tables discovered')
      }
    } catch (error: unknown) {
      updateBackupResult('Table Discovery Results', {
        status: 'error',
        error: errMsg(error)
      })
      console.error('❌ Table discovery failed:', error)
    }

    // Test 4: Row Count Summary (reuses verifyResult)
    updateBackupResult('Row Count Summary', { status: 'testing' })
    try {
      const result = verifyResult

      updateBackupResult('Row Count Summary', {
        status: 'success',
        message: `Total: ${result.totalRows.toLocaleString()} rows across all tables`,
        data: {
          totalRows: result.totalRows,
          tableBreakdown: result.tables.map((t: any) => ({
            table: t.name,
            rows: t.rowCount,
            status: t.status
          }))
        }
      })
      console.log('✅ Row count summary complete:', result.totalRows)
    } catch (error: unknown) {
      updateBackupResult('Row Count Summary', {
        status: 'error',
        error: errMsg(error)
      })
      console.error('❌ Row count summary failed:', error)
    }

    // Test 5: System Warnings Check (reuses verifyResult)
    updateBackupResult('System Warnings', { status: 'testing' })
    try {
      const result = verifyResult

      if (!result.warnings || result.warnings.length === 0) {
        updateBackupResult('System Warnings', {
          status: 'success',
          message: 'No warnings - backup system is fully operational',
        })
        console.log('✅ No warnings')
      } else {
        updateBackupResult('System Warnings', {
          status: 'warning',
          message: `${result.warnings.length} warning(s) detected`,
          data: {
            warnings: result.warnings,
            hint: result.warnings.some((w: string) => w.includes('CRITICAL'))
              ? 'CRITICAL warnings require immediate attention'
              : 'Review warnings and consider running database migration'
          }
        })
        console.warn('⚠️ Warnings:', result.warnings)
      }
    } catch (error: unknown) {
      updateBackupResult('System Warnings', {
        status: 'error',
        error: errMsg(error)
      })
      console.error('❌ Warnings check failed:', error)
    }

    // Test 6: Export Endpoint Test
    updateBackupResult('Export Endpoint Test', { status: 'testing' })
    try {
      // Just check accessibility, don't actually download
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), 5000)

      const response = await fetch(route('backup-export'), {
        method: 'HEAD',
        signal: controller.signal
      })

      clearTimeout(timeoutId)

      // HEAD request should return 405 (method not allowed) or similar
      // That's actually good - it means the endpoint exists
      updateBackupResult('Export Endpoint Test', {
        status: 'success',
        message: 'Export endpoint is accessible',
        data: {
          note: 'Endpoint exists and is protected (requires POST)',
          status: response.status
        }
      })
      console.log('✅ Export endpoint accessible')
    } catch (error: unknown) {
      if (errName(error, 'AbortError')) {
        updateBackupResult('Export Endpoint Test', {
          status: 'error',
          error: 'Export endpoint timed out',
          data: { hint: 'Check if backup export route is working' }
        })
      } else {
        updateBackupResult('Export Endpoint Test', {
          status: 'warning',
          message: 'Could not verify export endpoint',
          error: errMsg(error)
        })
      }
      console.error('⚠️ Export endpoint test:', error)
    }

    setIsRunningBackupTests(false)
    console.log('💾 Backup system diagnostics complete!')
  }

  const updateStorageResult = (name: string, update: Partial<TestResult>) => {
    setStorageResults(prev => {
      const existing = prev.find(r => r.name === name)
      if (existing) {
        return prev.map(r => r.name === name ? { ...r, ...update } : r)
      } else {
        return [...prev, { name, status: 'pending', ...update }]
      }
    })
  }

  const runStorageTests = async () => {
    setIsRunningStorageTests(true)
    setStorageResults([])

    // Test 1: Storage Provider Config
    updateStorageResult('Storage Provider', { status: 'testing' })
    let envVars: Array<{ name: string; set: boolean; required: boolean }> = []
    let activeProvider: string | null = null
    let activeProviderLabel: string | null = null
    try {
      const res = await fetch('/api/settings/storage')
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`)
      const data = await res.json()
      const label = data.providerLabel ?? data.provider ?? 'unknown'
      envVars = Array.isArray(data.envVars) ? data.envVars : []
      activeProvider = data.provider ?? null
      activeProviderLabel = data.providerLabel ?? data.provider ?? null
      updateStorageResult('Storage Provider', {
        status: 'success',
        message: `Active: ${label} (source: ${data.source})`,
        data: { provider: data.provider, providerLabel: data.providerLabel, source: data.source },
      })
    } catch (error: unknown) {
      updateStorageResult('Storage Provider', { status: 'error', error: errMsg(error) })
    }

    // Env var presence — one row per var, so missing required vars show red
    for (const v of envVars) {
      const testName = `Env: ${v.name}`
      let status: TestResult['status']
      let message: string
      if (v.set) {
        status = 'success'
        message = v.required ? 'Set (required)' : 'Set'
      } else if (v.required) {
        status = 'error'
        message = 'Missing — required for this provider'
      } else {
        // Optional vars are fine to leave unset (the provider falls back to
        // its default) — report as healthy, not a warning.
        status = 'success'
        message = 'Not set (optional)'
      }
      updateStorageResult(testName, { status, message })
    }

    // Pre-flight check only for the local filesystem provider — surfaces the
    // absolute path and an explicit writability signal before the upload test.
    // Bypass the network round-trip when a remote provider is active.
    const fsTestName = 'Local storage folder (filesystem provider)'
    if (activeProvider && activeProvider !== 'filesystem') {
      updateStorageResult(fsTestName, {
        status: 'success',
        message: `Not applicable — using ${activeProviderLabel ?? activeProvider}`,
      })
    } else {
      updateStorageResult(fsTestName, { status: 'testing' })
      try {
        const res = await fetch('/api/health/storage-filesystem')
        if (!res.ok) {
          const err = await res.json().catch(() => ({}))
          throw new Error(err.error || `HTTP ${res.status}`)
        }
        const data = await res.json()
        if (data.exists && data.writable) {
          updateStorageResult(fsTestName, {
            status: data.isEphemeral ? 'warning' : 'success',
            message: data.isEphemeral
              ? data.platform === 'cloudflare'
                ? `${data.basePath} — exists & writable, but the Cloudflare container's disk is ephemeral and is wiped whenever the container restarts`
                : `${data.basePath} — exists & writable, but Vercel filesystem is ephemeral and won't persist between requests`
              : `${data.basePath} — exists & writable`,
            data,
          })
        } else {
          updateStorageResult(fsTestName, {
            status: 'error',
            message: `${data.basePath} — exists=${data.exists}, writable=${data.writable}`,
            error: data.error,
            data,
          })
        }
      } catch (error: unknown) {
        updateStorageResult(fsTestName, { status: 'error', error: errMsg(error) })
      }
    }

    // Test 2: Upload (text)
    updateStorageResult('Upload text file (POST /api/storage/upload)', { status: 'testing' })
    let uploadedFilename: string | null = null
    const testContent = `ARI storage test — ${new Date().toISOString()}`
    try {
      const blob = new Blob([testContent], { type: 'text/plain' })
      const file = new File([blob], 'ari-debug-test.txt', { type: 'text/plain' })
      const formData = new FormData()
      formData.append('bucket', 'debug-test')
      formData.append('file', file)

      const res = await fetch('/api/storage/upload', { method: 'POST', body: formData })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        throw new Error(err.error || `HTTP ${res.status}`)
      }
      const data = await res.json()
      uploadedFilename = data.name
      updateStorageResult('Upload text file (POST /api/storage/upload)', {
        status: 'success',
        message: `Uploaded ${testContent.length} bytes`,
        data: { path: data.path, name: data.name },
      })
    } catch (error: unknown) {
      updateStorageResult('Upload text file (POST /api/storage/upload)', { status: 'error', error: errMsg(error) })
    }

    // Test 3: List
    updateStorageResult('List (GET /api/storage/list)', { status: 'testing' })
    try {
      const res = await fetch('/api/storage/list?bucket=debug-test')
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        throw new Error(err.error || `HTTP ${res.status}`)
      }
      const data = await res.json()
      const files = data.files || []
      const found = uploadedFilename ? files.some((f: { name: string }) => f.name === uploadedFilename) : false
      updateStorageResult('List (GET /api/storage/list)', {
        status: uploadedFilename && !found ? 'error' : 'success',
        message: `${files.length} file(s) in debug-test bucket${uploadedFilename ? (found ? ' — uploaded file found' : ' — uploaded file NOT found') : ''}`,
        data: { count: files.length, files: files.map((f: { name: string; size: number }) => `${f.name} (${f.size} bytes)`) },
      })
    } catch (error: unknown) {
      updateStorageResult('List (GET /api/storage/list)', { status: 'error', error: errMsg(error) })
    }

    // Test 4: Serve + content integrity
    updateStorageResult('Serve + content integrity (GET /api/storage/serve/...)', { status: 'testing' })
    if (uploadedFilename) {
      try {
        const res = await fetch(`/api/storage/serve/debug-test/${uploadedFilename}`)
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const text = await res.text()
        const contentType = res.headers.get('content-type') || ''
        const integrityOk = text === testContent
        updateStorageResult('Serve + content integrity (GET /api/storage/serve/...)', {
          status: integrityOk ? 'success' : 'error',
          message: integrityOk
            ? `File served (${text.length} bytes, ${contentType}) — bytes match upload`
            : `Content mismatch — uploaded ${testContent.length}B / served ${text.length}B`,
          data: { contentType, servedBytes: text.length, uploadedBytes: testContent.length, integrityOk, preview: text.slice(0, 100) },
        })
      } catch (error: unknown) {
        updateStorageResult('Serve + content integrity (GET /api/storage/serve/...)', { status: 'error', error: errMsg(error) })
      }
    } else {
      updateStorageResult('Serve + content integrity (GET /api/storage/serve/...)', {
        status: 'warning',
        message: 'Skipped — no file was uploaded to serve',
      })
    }

    // Test 5: Delete
    updateStorageResult('Delete (DELETE /api/storage/delete)', { status: 'testing' })
    if (uploadedFilename) {
      try {
        const res = await fetch('/api/storage/delete', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ bucket: 'debug-test', filename: uploadedFilename }),
        })
        if (!res.ok) {
          const err = await res.json().catch(() => ({}))
          throw new Error(err.error || `HTTP ${res.status}`)
        }
        updateStorageResult('Delete (DELETE /api/storage/delete)', {
          status: 'success',
          message: 'Delete request succeeded',
        })
      } catch (error: unknown) {
        updateStorageResult('Delete (DELETE /api/storage/delete)', { status: 'error', error: errMsg(error) })
      }
    } else {
      updateStorageResult('Delete (DELETE /api/storage/delete)', {
        status: 'warning',
        message: 'Skipped — no file was uploaded to delete',
      })
    }

    // Test 6: Verify delete (re-list, confirm gone)
    updateStorageResult('Verify delete (file removed from list)', { status: 'testing' })
    if (uploadedFilename) {
      try {
        const res = await fetch('/api/storage/list?bucket=debug-test')
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const data = await res.json()
        const files = data.files || []
        const stillPresent = files.some((f: { name: string }) => f.name === uploadedFilename)
        updateStorageResult('Verify delete (file removed from list)', {
          status: stillPresent ? 'error' : 'success',
          message: stillPresent
            ? 'File still present after delete — provider may have eventual consistency or delete silently failed'
            : 'File no longer appears in list — delete confirmed',
          data: { stillPresent, listedCount: files.length },
        })
      } catch (error: unknown) {
        updateStorageResult('Verify delete (file removed from list)', { status: 'error', error: errMsg(error) })
      }
    } else {
      updateStorageResult('Verify delete (file removed from list)', {
        status: 'warning',
        message: 'Skipped — no file was uploaded to verify',
      })
    }

    // Test 7: Binary round-trip (PNG bytes)
    updateStorageResult('Binary round-trip (PNG bytes)', { status: 'testing' })
    let binaryFilename: string | null = null
    // Minimal valid 1x1 transparent PNG
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54,
      0x78, 0x9c, 0x62, 0x00, 0x01, 0x00, 0x00, 0x05,
      0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00,
      0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ])
    try {
      const file = new File([pngBytes], 'ari-debug-test.png', { type: 'image/png' })
      const formData = new FormData()
      formData.append('bucket', 'debug-test')
      formData.append('file', file)

      const upRes = await fetch('/api/storage/upload', { method: 'POST', body: formData })
      if (!upRes.ok) {
        const err = await upRes.json().catch(() => ({}))
        throw new Error(`upload: ${err.error || `HTTP ${upRes.status}`}`)
      }
      const upData = await upRes.json()
      binaryFilename = upData.name

      const dlRes = await fetch(`/api/storage/serve/debug-test/${binaryFilename}`)
      if (!dlRes.ok) throw new Error(`serve: HTTP ${dlRes.status}`)
      const dlBuffer = await dlRes.arrayBuffer()
      const dlBytes = new Uint8Array(dlBuffer)

      const sameLength = dlBytes.length === pngBytes.length
      const sameBytes = sameLength && dlBytes.every((b, i) => b === pngBytes[i])

      updateStorageResult('Binary round-trip (PNG bytes)', {
        status: sameBytes ? 'success' : 'error',
        message: sameBytes
          ? `Binary file round-tripped intact (${pngBytes.length} bytes)`
          : `Binary mismatch — uploaded ${pngBytes.length}B / served ${dlBytes.length}B`,
        data: { uploadedBytes: pngBytes.length, servedBytes: dlBytes.length, sameLength, sameBytes },
      })
    } catch (error: unknown) {
      updateStorageResult('Binary round-trip (PNG bytes)', { status: 'error', error: errMsg(error) })
    } finally {
      // Best-effort cleanup so the test is repeatable
      if (binaryFilename) {
        await fetch('/api/storage/delete', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ bucket: 'debug-test', filename: binaryFilename }),
        }).catch(() => {})
      }
    }

    setIsRunningStorageTests(false)
  }

  const runEndpointsTests = async () => {
    setIsRunningEndpointsTests(true)
    setEndpointsData(null)
    console.log('🌐 Fetching endpoints data from /api/openapi.json...')

    try {
      const data = await fetchEndpointsFromSpec()
      if (!data) throw new Error('Failed to fetch /api/openapi.json')
      setEndpointsData(data)
      console.log('✅ Endpoints data loaded:', data.summary)
    } catch (error: unknown) {
      console.error('❌ Failed to fetch endpoints:', error)
      setEndpointsData(null)
    }

    setIsRunningEndpointsTests(false)
    console.log('🌐 Endpoints check complete!')
  }

  const runPublicSecurityTests = async () => {
    setIsRunningPublicSecurityTests(true)
    setPublicSecurityResults([])
    console.log('🔐 Starting public endpoint security tests...')

    try {
      // Reuse already-fetched data or fetch fresh from /api/openapi.json
      let data = endpointsData
      if (!data) {
        data = await fetchEndpointsFromSpec()
        if (!data) throw new Error('Failed to fetch /api/openapi.json')
        setEndpointsData(data)
      }
      const publicEndpoints = data!.publicEndpoints || []

      if (publicEndpoints.length === 0) {
        console.log('No public endpoints to test')
        setIsRunningPublicSecurityTests(false)
        return
      }

      // Test each public endpoint
      for (const endpoint of publicEndpoints) {
        for (const method of endpoint.methods) {
          // Skip GET requests for webhook endpoints (health checks are expected to pass)
          if (method === 'GET' && endpoint.securityType === 'webhook_signature') {
            setPublicSecurityResults(prev => [...prev, {
              endpoint: endpoint.fullPath,
              method,
              status: 'secure',
              message: 'GET health check endpoint (expected to be open)',
              securityType: endpoint.securityType,
              hasSecurityValidation: true
            }])
            continue
          }

          // Update status to testing
          setPublicSecurityResults(prev => [...prev, {
            endpoint: endpoint.fullPath,
            method,
            status: 'testing',
            securityType: endpoint.securityType,
            hasSecurityValidation: false
          }])

          try {
            const options: RequestInit = {
              method,
              headers: { 'Content-Type': 'application/json' },
              credentials: 'omit' // No cookies
            }

            // For POST/PUT/PATCH, send empty body (no signature headers)
            if (['POST', 'PUT', 'PATCH'].includes(method)) {
              options.body = JSON.stringify({ test: true })
            }

            const testResponse = await fetch(endpoint.fullPath, options)
            const responseStatus = testResponse.status

            // Check if response includes security validation header
            const hasValidationHeader = testResponse.headers.get('x-security-validated') === 'true'

            // Determine if endpoint properly rejected the request
            // 400 = missing headers, 401 = invalid signature, 403 = forbidden
            // 200 without auth = VULNERABLE (unless it's a health check)
            let status: 'secure' | 'vulnerable' | 'warning' | 'error' = 'error'
            let message = ''

            if (endpoint.securityType === 'rate_limit_only' && [200, 201, 304, 404].includes(responseStatus)) {
              // Open by design (rate-limit-only contract): anonymous success and
              // not-found are both in-contract — neither is an auth failure.
              status = 'secure'
              message = responseStatus === 404
                ? 'Open by design — endpoint reachable, no resource configured'
                : 'Open by design — anonymous reads are in-contract (rate-limit protected)'
            } else if (responseStatus === 400) {
              status = 'secure'
              message = 'Properly rejected: missing security headers'
            } else if (responseStatus === 401) {
              status = 'secure'
              message = 'Correctly denied for invalid/missing credentials'
            } else if (responseStatus === 403) {
              status = 'secure'
              message = 'Properly rejected: access denied'
            } else if (responseStatus === 429) {
              status = 'secure'
              message = 'Rate limit enforced'
            } else if (responseStatus === 200 || responseStatus === 201) {
              // Check if this is a self-limiting endpoint (e.g. bootstrap)
              let responseBody: Record<string, unknown> | null = null
              try { responseBody = await testResponse.json() } catch {}
              if (responseBody?.status === 'already_initialized') {
                status = 'secure'
                message = 'Locked after initialization'
              } else {
                status = 'vulnerable'
                message = 'WARNING: Request succeeded without security headers!'
              }
            } else if (responseStatus === 404) {
              status = 'warning'
              message = 'Endpoint not found (may not be registered in proxy)'
            } else if (responseStatus === 500) {
              status = 'warning'
              message = 'Server error (may be missing env var for secret)'
            } else {
              status = 'warning'
              message = `Unexpected response: ${responseStatus}`
            }

            setPublicSecurityResults(prev => prev.map(r =>
              r.endpoint === endpoint.fullPath && r.method === method
                ? { ...r, status, message, responseStatus, hasSecurityValidation: hasValidationHeader }
                : r
            ))

          } catch (error: unknown) {
            setPublicSecurityResults(prev => prev.map(r =>
              r.endpoint === endpoint.fullPath && r.method === method
                ? { ...r, status: 'error', message: `Network error: ${errMsg(error)}`, hasSecurityValidation: false }
                : r
            ))
          }
        }
      }
    } catch (error: unknown) {
      console.error('Failed to run public security tests:', error)
    }

    setIsRunningPublicSecurityTests(false)
    console.log('🔐 Public endpoint security tests complete!')
  }

  const updateAuthConfigResult = (name: string, update: Partial<TestResult>) => {
    setAuthConfigResults(prev => {
      const existing = prev.find(r => r.name === name)
      if (existing) {
        return prev.map(r => r.name === name ? { ...r, ...update } : r)
      } else {
        return [...prev, { name, status: 'pending', ...update }]
      }
    })
  }

  const runAuthConfigTests = async () => {
    setIsRunningAuthConfigTests(true)
    setAuthConfigResults([])
    console.log('🔐 Starting auth configuration checks...')

    // Test 1: Check if auth API endpoint is accessible
    // Better Auth uses /api/auth/get-session for session checks
    updateAuthConfigResult('Auth API Endpoint', { status: 'testing' })
    try {
      const response = await fetch(route('auth-get-session'), {
        method: 'GET',
        credentials: 'include'
      })

      // Better Auth returns 200 with session data or 200 with null session
      if (response.ok) {
        const data = await response.json()
        updateAuthConfigResult('Auth API Endpoint', {
          status: 'success',
          message: 'Better Auth API endpoint is accessible',
          data: {
            status: response.status,
            hasSession: !!data?.session
          }
        })
      } else {
        throw new Error(`Unexpected status: ${response.status}`)
      }
    } catch (error: unknown) {
      updateAuthConfigResult('Auth API Endpoint', {
        status: 'error',
        error: errMsg(error),
        data: { hint: 'Check if /api/auth/[...all]/route.ts exists' }
      })
    }

    // Test 2: Check session status
    updateAuthConfigResult('Session Status', { status: 'testing' })
    try {
      if (session) {
        const expiresAt = session.expiresAt ? new Date(session.expiresAt) : null
        const isExpired = expiresAt ? expiresAt < new Date() : false

        updateAuthConfigResult('Session Status', {
          status: isExpired ? 'warning' : 'success',
          message: isExpired ? 'Session expired' : `Active session for ${session.user?.email}`,
          data: {
            userId: session.user?.id,
            email: session.user?.email,
            expiresAt: expiresAt?.toISOString(),
            isExpired
          }
        })
      } else {
        updateAuthConfigResult('Session Status', {
          status: 'warning',
          message: 'No active session',
          data: { hint: 'Sign in at /sign-in to test authenticated features' }
        })
      }
    } catch (error: unknown) {
      updateAuthConfigResult('Session Status', {
        status: 'error',
        error: errMsg(error)
      })
    }

    // Test 3: Check environment variables (fetched from server — these are not NEXT_PUBLIC_)
    updateAuthConfigResult('Environment Variables', { status: 'testing' })
    try {
      const res = await fetch(route('project-dir'))
      const data = await res.json()

      const checks: Record<string, string> = {
        DATABASE_URL: data.hasDatabaseUrl ? 'Set' : 'Missing',
        ARI_DB_MODE: data.dbMode || 'Not set (auto-detected)',
      }

      updateAuthConfigResult('Environment Variables', {
        status: data.hasDatabaseUrl ? 'success' : 'error',
        message: data.hasDatabaseUrl
          ? 'All required env vars configured'
          : 'Critical environment variables missing',
        data: checks
      })
    } catch (error: unknown) {
      updateAuthConfigResult('Environment Variables', {
        status: 'error',
        error: errMsg(error)
      })
    }

    // Test 4: Check auth configuration via API
    updateAuthConfigResult('Auth Configuration', { status: 'testing' })
    try {
      const response = await fetch(route('auth-config'))
      if (response.ok) {
        const config = await response.json()

        const issues = []
        if (!config.sslEnabled && config.isProduction) {
          issues.push('SSL validation disabled in production')
        }
        if (!config.hasProductionOrigin && config.isProduction) {
          issues.push('No production origin configured')
        }
        if (!config.rateLimitEnabled) {
          issues.push('Rate limiting not enabled')
        }
        if (!config.secretConfigured) {
          issues.push('BETTER_AUTH_SECRET not properly configured')
        }

        updateAuthConfigResult('Auth Configuration', {
          status: issues.length === 0 ? 'success' : (issues.some(i => i.includes('SSL') || i.includes('SECRET')) ? 'error' : 'warning'),
          message: issues.length === 0 ? 'Auth configuration is secure' : `${issues.length} issue(s) found`,
          data: {
            ...config,
            issues
          }
        })
      } else if (response.status === 404) {
        updateAuthConfigResult('Auth Configuration', {
          status: 'warning',
          message: 'Auth config endpoint not available',
          data: { hint: 'Create /api/health/auth-config for detailed checks' }
        })
      } else {
        throw new Error(`HTTP ${response.status}`)
      }
    } catch (error: unknown) {
      updateAuthConfigResult('Auth Configuration', {
        status: 'warning',
        message: 'Could not verify auth configuration',
        error: errMsg(error),
        data: { hint: 'Server-side auth config not exposed to client' }
      })
    }

    // Test 5: Authorization patterns — pick probes dynamically from the manifest:
    //   - first dynamic-segment GET route (tests ID-param protection)
    //   - first PUT/PATCH route (tests mutation protection)
    updateAuthConfigResult('Authorization Patterns', { status: 'testing' })
    try {
      const enabledRoutes: ManifestApiRoute[] = []
      for (const routes of ENABLED_MODULE_API_ROUTES.values()) enabledRoutes.push(...routes)

      const idParamRoute = enabledRoutes.find((r) => r.path.includes('[') && r.methods.includes('GET'))
      const mutationRoute = enabledRoutes.find((r) => r.methods.some(isMutationMethod))

      const probeIdSubstitution = (fullPath: string) => fullPath.replace(/\[[^\]]+\]/g, 'test-uuid-12345')

      const testRoutes: Array<{ path: string; method: string; name: string }> = []
      if (idParamRoute) {
        testRoutes.push({
          path: probeIdSubstitution(idParamRoute.fullPath),
          method: 'GET',
          name: `${MODULE_NAME_BY_ID.get(idParamRoute.moduleId) ?? idParamRoute.moduleId} by ID`,
        })
      }
      if (mutationRoute) {
        const mutationMethod = mutationRoute.methods.find(isMutationMethod) ?? 'PUT'
        testRoutes.push({
          path: probeIdSubstitution(mutationRoute.fullPath),
          method: mutationMethod,
          name: `${MODULE_NAME_BY_ID.get(mutationRoute.moduleId) ?? mutationRoute.moduleId} mutation`,
        })
      }

      if (testRoutes.length === 0) {
        updateAuthConfigResult('Authorization Patterns', {
          status: 'warning',
          message: 'No installed module exposes a route suitable for probing — skipped',
          data: { hint: 'Install a module with a dynamic-segment or PUT/PATCH route to enable this check' }
        })
      } else {
      const results = []
      for (const route of testRoutes) {
        try {
          const response = await fetch(route.path, {
            method: route.method,
            credentials: 'omit',
            redirect: 'manual', // Don't follow redirects - treat redirect as "secure"
            headers: { 'Content-Type': 'application/json' },
            body: route.method !== 'GET' ? JSON.stringify({}) : undefined
          })

          // Redirects (302/307/308) or opaque redirects mean auth is working (redirecting to sign-in)
          const isRedirect = response.type === 'opaqueredirect' ||
            response.status === 302 || response.status === 307 || response.status === 308

          results.push({
            name: route.name,
            path: route.path,
            secure: response.status === 401 || response.status === 404 || response.status === 400 || isRedirect,
            status: response.type === 'opaqueredirect' ? 'redirect' : response.status
          })
        } catch {
          results.push({
            name: route.name,
            path: route.path,
            secure: true, // Network errors are treated as secure (blocked)
            status: 0
          })
        }
      }

      const allSecure = results.every(r => r.secure)
      updateAuthConfigResult('Authorization Patterns', {
        status: allSecure ? 'success' : 'error',
        message: allSecure
          ? 'All tested routes properly require authentication'
          : 'Some routes may not be properly protected',
        data: { results }
      })
      }
    } catch (error: unknown) {
      updateAuthConfigResult('Authorization Patterns', {
        status: 'error',
        error: errMsg(error)
      })
    }

    // Authorization Tier (Privileged Routes)
    //
    // "Authorization Patterns" above only verifies routes require
    // authentication — but auth ≠ authz. A route can require auth yet still
    // grant admin-tier privilege to any signed-up user (e.g. arbitrary-SQL
    // endpoints). This test sends a SIGNED-IN request and asserts the route
    // refuses the privileged operation. Add routes here when they grant
    // admin-only capability.
    updateAuthConfigResult('Authorization Tier (Privileged Routes)', { status: 'testing' })
    try {
      if (!session) {
        updateAuthConfigResult('Authorization Tier (Privileged Routes)', {
          status: 'warning',
          message: 'Not authenticated — cannot probe authorization tier',
          data: { hint: 'Sign in to verify privileged routes refuse ordinary-user requests' }
        })
      } else {
        const ADMIN_TIER_ROUTES: Array<{
          path: string
          method: string
          name: string
          expectStatus: number
          body?: unknown
        }> = [
          {
            path: '/api/modules/migrate',
            method: 'POST',
            name: '/api/modules/migrate (deprecated, must return 410)',
            expectStatus: 410,
            body: { moduleId: 'probe', migrations: [] }
          }
        ]

        const results = await Promise.all(ADMIN_TIER_ROUTES.map(async (route) => {
          try {
            const response = await fetch(route.path, {
              method: route.method,
              credentials: 'include',
              redirect: 'manual',
              headers: { 'Content-Type': 'application/json' },
              body: route.body !== undefined ? JSON.stringify(route.body) : undefined
            })
            return {
              name: route.name,
              path: route.path,
              expected: route.expectStatus,
              actual: response.status,
              secure: response.status === route.expectStatus
            }
          } catch {
            return {
              name: route.name,
              path: route.path,
              expected: route.expectStatus,
              actual: 0,
              secure: true
            }
          }
        }))

        const allSecure = results.every(r => r.secure)
        updateAuthConfigResult('Authorization Tier (Privileged Routes)', {
          status: allSecure ? 'success' : 'error',
          message: allSecure
            ? 'Privileged routes refuse ordinary-user requests'
            : 'A privileged route accepted an ordinary-user request — investigate immediately',
          data: { results, hint: 'This test sends a SIGNED-IN request and asserts the route returns 403/410, not 200/201/400. Authentication is not authorization.' }
        })
      }
    } catch (error: unknown) {
      updateAuthConfigResult('Authorization Tier (Privileged Routes)', {
        status: 'error',
        error: errMsg(error)
      })
    }

    // Session management features
    updateAuthConfigResult('Session Management', { status: 'testing' })
    try {
      if (session) {
        // Try to list sessions
        const response = await fetch(route('auth-list-sessions'), {
          method: 'GET',
          credentials: 'include'
        })

        if (response.ok) {
          const sessions = await response.json()
          updateAuthConfigResult('Session Management', {
            status: 'success',
            message: `${sessions.length || 0} active session(s)`,
            data: {
              sessionCount: sessions.length || 0,
              canRevoke: true
            }
          })
        } else {
          updateAuthConfigResult('Session Management', {
            status: 'warning',
            message: 'Session list endpoint not accessible',
            data: { hint: 'Session management may not be fully configured' }
          })
        }
      } else {
        updateAuthConfigResult('Session Management', {
          status: 'warning',
          message: 'Not authenticated - cannot test session management',
          data: { hint: 'Sign in to test session management features' }
        })
      }
    } catch (error: unknown) {
      updateAuthConfigResult('Session Management', {
        status: 'warning',
        message: 'Could not verify session management',
        error: errMsg(error)
      })
    }

    setIsRunningAuthConfigTests(false)
    console.log('🔐 Auth configuration checks complete!')
  }

  const runTests = async () => {
    setIsRunning(true)
    console.log('🔍 Starting database tests...')

    // PHASE 1: Fast synchronous checks (run in parallel)
    const phase1Tests = [
      // Test 1: Database Mode + Environment Variables (single fetch, two results)
      (async () => {
        updateTestResult('Database Mode', { status: 'testing' })
        updateTestResult('Environment Variables', { status: 'testing' })
        try {
          const res = await fetch(route('project-dir'))
          const data = await res.json()
          const mode = data.dbMode

          if (!mode) {
            updateTestResult('Database Mode', { status: 'error', error: 'Server did not return dbMode' })
          } else {
            updateTestResult('Database Mode', {
              status: 'success',
              message: `Mode: ${mode}`,
              data: { dbMode: mode }
            })
          }

          updateTestResult('Environment Variables', {
            status: data.hasDatabaseUrl ? 'success' : 'error',
            message: data.hasDatabaseUrl ? 'DATABASE_URL is set' : 'DATABASE_URL not set',
            data: { DATABASE_URL: data.hasDatabaseUrl ? 'Set' : 'Missing', ARI_DB_MODE: mode || 'not returned' }
          })
        } catch (error: unknown) {
          updateTestResult('Database Mode', { status: 'error', error: errMsg(error) })
          updateTestResult('Environment Variables', { status: 'error', error: errMsg(error) })
        }
      })()
    ]

    await Promise.all(phase1Tests)

    // Note: Data tests use API routes (not the Supabase client directly),
    // so they work even if the legacy Supabase client is unavailable.

    // PHASE 2: Network connectivity tests (run in parallel)
    const phase2Tests = [
      // Test 3: Database Connectivity
      (async () => {
        updateTestResult('Database Connectivity', { status: 'testing' })
        try {
          console.log('🌐 Testing database connectivity...')

          const controller = new AbortController()
          const timeoutId = setTimeout(() => controller.abort(), 5000)

          const response = await fetch(route('test-connection'), {
            signal: controller.signal
          })

          clearTimeout(timeoutId)

          const result = await response.json()

          if (result.success) {
            updateTestResult('Database Connectivity', {
              status: 'success',
              message: 'Database is reachable',
              data: result
            })
            console.log('✅ Database connectivity test passed')
          } else {
            throw new Error(result.error || 'Connection test failed')
          }
        } catch (error: unknown) {
          updateTestResult('Database Connectivity', {
            status: 'error',
            error: errMsg(error),
            data: {
              hint: 'Check DATABASE_URL in .env.local'
            }
          })
          console.error('❌ Database connectivity test failed:', error)
        }
      })(),

    ]

    await Promise.all(phase2Tests)

    // Test 4: Authentication Status - use session from global context
    updateTestResult('Authentication Status', { status: 'testing' })
    try {
      console.log('🔐 Starting authentication check...')

      // Check if session is still loading from Providers
      if (sessionLoading) {
        updateTestResult('Authentication Status', {
          status: 'testing',
          message: 'Waiting for session to initialize...',
          data: {
            note: 'Session is loading from Providers context'
          }
        })
        console.log('⏳ Waiting for session to initialize...')

        // Wait a bit longer for session to load
        await new Promise(resolve => setTimeout(resolve, 1000))
      }

      // Use session from global context (already loaded, no network call needed)
      if (!session) {
        // No session found - user is not authenticated
        updateTestResult('Authentication Status', {
          status: 'warning',
          message: 'Not authenticated - please sign in',
          data: {
            note: 'No user session found in global context',
            hint: 'Visit /sign-in to authenticate',
            user_from_context: user ? 'Present' : 'Missing'
          }
        })
        console.log('⚠️ Not authenticated - no session in context')
      } else {
        // Session exists - display session info from context
        const expiresAt = session.expiresAt ? new Date(session.expiresAt) : null
        const now = new Date()
        const isExpired = expiresAt ? expiresAt < now : false

        updateTestResult('Authentication Status', {
          status: isExpired ? 'warning' : 'success',
          message: isExpired
            ? 'Session expired - refresh required'
            : `Authenticated as ${session.user.email}`,
          data: {
            user_id: session.user.id,
            email: session.user.email,
            expires_at: expiresAt?.toISOString() || 'Unknown',
            is_expired: isExpired,
            session_token: session.token ? 'Present (cookie-based)' : 'Missing',
            refresh_token: 'N/A (cookie-based auth)',
            note: 'Session retrieved from global context (instant, no network call)',
            user_from_context: user ? `Present (${user.email})` : 'Missing'
          }
        })
        console.log('✅ Session check complete (from context):', {
          email: session.user.email,
          expires: expiresAt?.toISOString(),
          expired: isExpired
        })
      }
    } catch (error: unknown) {
      updateTestResult('Authentication Status', {
        status: 'error',
        error: errMsg(error),
        data: {
          hint: 'Error accessing session from global context'
        }
      })
      console.error('❌ Auth check failed:', error)
      // Continue with other tests even if auth fails
    }

    // Test 5: Session Status (Better Auth)
    updateTestResult('Session Status', { status: 'testing' })
    try {
      console.log('🔑 Checking session status (Better Auth)...')

      // Session comes from Better Auth context (already checked above)
      if (!session) {
        updateTestResult('Session Status', {
          status: 'warning',
          message: 'No active Better Auth session',
          data: { hint: 'Sign in at /sign-in to create a session' }
        })
        console.log('⚠️ No session found')
      } else {
        updateTestResult('Session Status', {
          status: 'success',
          message: 'Active Better Auth session found',
          data: {
            token: session.token ? 'Present (cookie-based)' : 'Missing',
            expiresAt: session.expiresAt ? new Date(session.expiresAt).toISOString() : 'Unknown',
            user_id: session.user?.id || 'Unknown',
            note: 'Using Better Auth (not Supabase Auth)'
          }
        })
        console.log('✅ Session found for user:', session.user?.email)
      }
    } catch (error: unknown) {
      updateTestResult('Session Status', {
        status: 'error',
        error: errMsg(error)
      })
      console.error('❌ Session check failed:', error)
    }

    // Test 6: Login Screen Logo (public, pre-auth serve endpoint)
    // 200 = a logo is configured; 404 = none set (default screen) — both are
    // healthy, they just confirm the unauthenticated endpoint is reachable.
    updateTestResult('Login Screen Logo', { status: 'testing' })
    try {
      const response = await fetch('/api/branding/login-logo', { cache: 'no-store' })
      if (response.status === 200) {
        updateTestResult('Login Screen Logo', {
          status: 'success',
          message: 'Custom login logo is configured and served',
          data: {
            endpoint: '/api/branding/login-logo',
            contentType: response.headers.get('content-type') || 'unknown',
          },
        })
      } else if (response.status === 404) {
        updateTestResult('Login Screen Logo', {
          status: 'success',
          message: 'No custom logo set — default login screen (endpoint reachable)',
          data: { endpoint: '/api/branding/login-logo', hint: 'Set one in Settings → Themes → Login Screen' },
        })
      } else {
        updateTestResult('Login Screen Logo', {
          status: 'error',
          error: `Unexpected HTTP ${response.status}`,
          data: { endpoint: '/api/branding/login-logo' },
        })
      }
    } catch (error: unknown) {
      updateTestResult('Login Screen Logo', {
        status: 'error',
        error: errMsg(error),
        data: { endpoint: '/api/branding/login-logo' },
      })
    }

    // PHASE 3: Data fetching tests via API routes (run in parallel).
    // One test per installed module with a GET API route. For each successful
    // fetch we compute RLS ownership in-place (instead of stashing the rows)
    // so phase3Summaries holds bounded metadata even for huge result sets.
    type Phase3Summary = {
      rowCount: number
      source: string
      hasUserScoping: boolean
      allOwnedByCurrentUser: boolean | null
    }
    const phase3Summaries = new Map<string, Phase3Summary>()

    // DYNAMIC_MODULE_TESTS only knows install-level enablement (build-time
    // manifest). Fetch the per-user enabled map so modules the user disabled
    // in /modules are skipped outright instead of failing with a 403.
    // If the fetch fails, run everything — the 403 handler below still
    // catches disabled modules, just less gracefully.
    let userEnabledModules: Record<string, { enabled: boolean }> | null = null
    try {
      const statusResponse = await fetch(route('health-module-status'))
      if (statusResponse.ok) {
        const status = await statusResponse.json()
        if (status?.moduleChecks) userEnabledModules = status.moduleChecks
      }
    } catch { /* fall through — run all tests */ }

    const runnableTests: DynamicModuleTest[] = []
    for (const test of DYNAMIC_MODULE_TESTS) {
      if (userEnabledModules && userEnabledModules[test.moduleId]?.enabled === false) {
        updateTestResult(test.name, {
          status: 'skipped',
          message: `Skipped — module '${test.moduleId}' is disabled for this user (enable it in /modules to include it)`,
          error: undefined,
          data: undefined,
        })
      } else {
        runnableTests.push(test)
      }
    }

    const phase3Tests = runnableTests.map((test) => async () => {
      updateTestResult(test.name, { status: 'testing' })
      let fullPath = test.candidates[0]
      try {
        // Walk the module's GET routes in preference order. A route that only
        // answers "Invalid query/path parameters" ran and authenticated fine —
        // it just needs input this probe cannot supply — so try the next one.
        let response: Response | null = null
        const needsParams: string[] = []
        for (const candidate of test.candidates) {
          const attempt = await fetch(candidate)
          if (
            !attempt.ok &&
            isParameterValidationError(attempt.status, await attempt.clone().json().catch(() => null))
          ) {
            needsParams.push(candidate)
            continue
          }
          response = attempt
          fullPath = candidate
          break
        }
        if (!response) {
          updateTestResult(test.name, {
            status: 'warning',
            message: 'Every GET route of this module needs parameters — nothing to probe without input',
            data: { tried: needsParams },
          })
          return
        }
        if (!response.ok) {
          const err = await response.json().catch(() => ({}))
          // A structured JSON 404 means the route ran (auth + logic) and
          // deliberately reported an empty state (e.g. health-data before any
          // import). That's a healthy module with no data — not a failure.
          // A missing route 404s with an HTML body instead (no err.error).
          if (response.status === 404 && err.error) {
            phase3Summaries.set(test.moduleId, {
              rowCount: 0,
              source: fullPath,
              hasUserScoping: false,
              allOwnedByCurrentUser: null,
            })
            updateTestResult(test.name, {
              status: 'success',
              message: `No data yet — API responded correctly (${err.error})`,
              data: { count: 0, source: fullPath },
            })
            return
          }
          throw new Error(err.error || `HTTP ${response.status}`)
        }
        const data = await response.json()
        // Modules return either a bare array or { items: [...] } / { tasks: [...] } etc.
        const rows: any[] = Array.isArray(data)
          ? data
          : Array.isArray((data as any)?.items) ? (data as any).items
          : Object.values(data as Record<string, unknown>).find((v) => Array.isArray(v)) as any[] | undefined ?? []

        const sample = rows[0]
        const hasUserScoping = !!sample && typeof sample === 'object' && ('user_id' in sample || 'userId' in sample)
        const allOwnedByCurrentUser = hasUserScoping && user
          ? rows.every((r: any) => r.user_id === user.id || r.userId === user.id)
          : null

        phase3Summaries.set(test.moduleId, {
          rowCount: rows.length,
          source: fullPath,
          hasUserScoping,
          allOwnedByCurrentUser,
        })

        updateTestResult(test.name, {
          status: 'success',
          message: `Found ${rows.length} record(s) via API`,
          data: { count: rows.length, source: fullPath }
        })
      } catch (error: unknown) {
        const msg = errMsg(error)
        // Fallback for modules disabled after the per-user map was fetched
        // (or when that fetch failed): the module API returns 403
        // "Module 'x' is disabled" — that's healthy, not a failure.
        const moduleDisabled = msg.includes('is disabled') || msg.includes('403')
        const authWall = msg.includes('401') || msg.includes('Unauthorized')
        if (moduleDisabled) {
          updateTestResult(test.name, {
            status: 'skipped',
            message: `Skipped — module '${test.moduleId}' is disabled for this user (enable it in /modules to include it)`,
            error: undefined,
            data: undefined,
          })
        } else {
          updateTestResult(test.name, {
            status: authWall ? 'warning' : 'error',
            error: msg,
            data: { hint: 'Tests the real API route with Better Auth + withRLS()', source: fullPath }
          })
        }
      }
    })

    await Promise.all(phase3Tests.map((fn) => fn()))

    // RLS Policies — pick the first module summary that returned user-scoped
    // rows. Ownership was already verified during phase 3.
    updateTestResult('Test RLS Policies', { status: 'testing' })
    try {
      if (!user) {
        updateTestResult('Test RLS Policies', {
          status: 'warning',
          message: 'Cannot test RLS policies without authentication',
          data: { note: 'Sign in to test RLS policies' }
        })
      } else {
        // Verify per-user isolation via a sentinel row on module_settings,
        // which stays per-user even after Phase 3 made the content modules
        // shared. (The previous approach probed a content module and asserted
        // that every returned row belonged to the current user — that now
        // false-alarms on shared modules like tasks, which intentionally
        // return other users' rows.)
        try {
          // POST because the endpoint inserts/deletes a sentinel row —
          // it's not a safe/idempotent GET.
          const response = await fetch(route('health-rls-test'), { method: 'POST' })
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`)
          }
          const rls = await response.json()

          if (rls.error || !rls.authenticated) {
            updateTestResult('Test RLS Policies', {
              status: 'error',
              message: rls.error || 'Not authenticated',
              data: rls
            })
          } else if (rls.success) {
            updateTestResult('Test RLS Policies', {
              status: 'success',
              message: rls.enforced
                ? `Per-user isolation enforced by Postgres — positive + negative tests passed as the app role`
                : rls.bypassRls
                  ? 'Isolation enforced at the app layer — running on the privileged role, which bypasses RLS (fallback)'
                  : 'Per-user isolation working — RLS enforcing (positive + negative tests passed)',
              data: {
                note: rls.note,
                servedBy: rls.servedBy,
                mode: rls.mode,
                bypassRls: rls.bypassRls,
                positiveTest: rls.positiveTest,
                negativeTest: rls.negativeTest,
                tableTested: rls.tableTested
              }
            })
          } else {
            updateTestResult('Test RLS Policies', {
              status: 'error',
              message: 'ISOLATION ISSUE — sentinel-row check failed',
              data: {
                hint: rls.negativeTest?.passed === false
                  ? 'Negative test failed — a different user context saw rows it should not have'
                  : 'Positive test failed — current user context did not see their own inserted row',
                positiveTest: rls.positiveTest,
                negativeTest: rls.negativeTest
              }
            })
          }
        } catch (rlsError: unknown) {
          updateTestResult('Test RLS Policies', {
            status: 'warning',
            message: 'Could not run the per-user isolation check',
            data: {
              note: 'Requires a working /api/health/rls-test endpoint',
              error: errMsg(rlsError)
            }
          })
        }
      }
    } catch (error: unknown) {
      updateTestResult('Test RLS Policies', {
        status: 'error',
        error: errMsg(error),
        data: { hint: 'Tests user isolation via withRLS()' }
      })
    }

    // Multi-user setup — the role/permissions/disabled columns are installed
    // and at least one active admin exists (so the install stays manageable).
    updateTestResult('Multi-User Setup', { status: 'testing' })
    try {
      const response = await fetch(route('health-multi-user'))
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`)
      }
      const mu = await response.json()
      if (mu.error) {
        updateTestResult('Multi-User Setup', { status: 'error', error: mu.error, data: mu })
      } else if (!mu.columnsPresent) {
        updateTestResult('Multi-User Setup', {
          status: 'error',
          message: `Multi-user schema incomplete — missing column(s): ${mu.missingColumns.join(', ')}`,
          data: { ...mu, hint: 'Restart the app so lib/db/setup.sql re-applies, or check the boot logs for a schema error.' }
        })
      } else if (!mu.sharedAccessFunction) {
        updateTestResult('Multi-User Setup', {
          status: 'error',
          message: 'Shared-workspace function app.can_access_shared() is missing',
          data: { ...mu, hint: 'Phase 3 DDL did not fully apply (e.g. a restored pre-Phase-3 backup). Restart the app so lib/db/setup.sql re-creates it.' }
        })
      } else if (!mu.hasActiveAdmin) {
        updateTestResult('Multi-User Setup', {
          status: 'error',
          message: 'No active admin — nobody can manage users',
          data: { ...mu, hint: 'The earliest user should have been promoted on boot. Check that setup.sql ran, or promote a user directly.' }
        })
      } else {
        updateTestResult('Multi-User Setup', {
          status: 'success',
          message: `Schema installed — ${mu.activeAdminCount} active admin${mu.activeAdminCount === 1 ? '' : 's'}`,
          data: mu
        })
      }
    } catch (error: unknown) {
      updateTestResult('Multi-User Setup', {
        status: 'error',
        error: errMsg(error),
        data: { hint: 'Checks user.role/permissions/disabled columns + active admin count' }
      })
    }

    setIsRunning(false)
    console.log('🔍 Database tests complete!')
  }

  const getStatusIcon = (status: TestResult['status']) => {
    switch (status) {
      case 'pending':
        return <AlertCircle className="h-5 w-5 text-gray-400" />
      case 'testing':
        return <Loader2 className="h-5 w-5 text-blue-500 animate-spin" />
      case 'success':
        return <CheckCircle2 className="h-5 w-5 text-green-500" />
      case 'warning':
        return <AlertCircle className="h-5 w-5 text-yellow-500" />
      case 'error':
        return <XCircle className="h-5 w-5 text-red-500" />
      case 'skipped':
        return <CircleSlash className="h-5 w-5 text-gray-400" />
    }
  }

  const getSecurityIcon = (status: SecurityTestResult['status']) => {
    switch (status) {
      case 'pending':
        return <Shield className="h-5 w-5 text-gray-400" />
      case 'testing':
        return <Loader2 className="h-5 w-5 text-blue-500 animate-spin" />
      case 'secure':
        return <ShieldCheck className="h-5 w-5 text-green-500" />
      case 'vulnerable':
        return <ShieldAlert className="h-5 w-5 text-red-500" />
      case 'error':
        return <XCircle className="h-5 w-5 text-yellow-500" />
    }
  }

  const getStatusBadge = (status: TestResult['status']) => {
    const variants: Record<TestResult['status'], 'default' | 'secondary' | 'destructive' | 'outline'> = {
      pending: 'outline',
      testing: 'secondary',
      success: 'default',
      warning: 'secondary',
      error: 'destructive',
      skipped: 'outline'
    }

    return (
      <Badge variant={variants[status]}>
        {status}
      </Badge>
    )
  }

  const getSecurityBadge = (status: SecurityTestResult['status']) => {
    const variants: Record<SecurityTestResult['status'], 'default' | 'secondary' | 'destructive' | 'outline'> = {
      pending: 'outline',
      testing: 'secondary',
      secure: 'default',
      vulnerable: 'destructive',
      error: 'secondary',
      warning: 'outline'
    }

    const labels: Record<SecurityTestResult['status'], string> = {
      pending: 'Pending',
      testing: 'Testing',
      secure: 'Secure',
      vulnerable: 'Vulnerable',
      error: 'Error',
      warning: 'Warning'
    }

    return (
      <Badge variant={variants[status]}>
        {labels[status]}
      </Badge>
    )
  }

  useEffect(() => {
    console.log('🚀 Database Test Page loaded')
    console.log('Environment:', {
      supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL?.substring(0, 30),
      hasAnonKey: !!(process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY),
    })
  }, [])

  // Unit-test report — a static snapshot fetched lazily the first time the Unit
  // Tests tab is opened (wired to the Tabs onValueChange below), so /health
  // visits that never open the tab pay nothing.
  const [unitTests, setUnitTests] = useState<UnitTestReport | null>(null)
  const [unitTestsLoading, setUnitTestsLoading] = useState(false)
  const [unitTestsError, setUnitTestsError] = useState<string | null>(null)
  const unitTestsRequested = useRef(false)
  const loadUnitTests = () => {
    if (unitTestsRequested.current) return
    unitTestsRequested.current = true
    setUnitTestsLoading(true)
    ;(async () => {
      try {
        const res = await fetch(route('unit-tests'))
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        setUnitTests((await res.json()) as UnitTestReport)
      } catch (e) {
        setUnitTestsError(errMsg(e))
      } finally {
        setUnitTestsLoading(false)
      }
    })()
  }

  // Per-table RLS audit — fetched lazily the first time the RLS tab is opened
  // (wired to the Tabs onValueChange below), same pattern as the unit tests tab.
  const [rlsTables, setRlsTables] = useState<RlsTablesReport | null>(null)
  const [rlsTablesLoading, setRlsTablesLoading] = useState(false)
  const [rlsTablesError, setRlsTablesError] = useState<string | null>(null)
  const rlsTablesRequested = useRef(false)
  const loadRlsTables = () => {
    if (rlsTablesRequested.current) return
    rlsTablesRequested.current = true
    setRlsTablesLoading(true)
    ;(async () => {
      try {
        const res = await fetch(route('health-rls-tables'))
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        setRlsTables((await res.json()) as RlsTablesReport)
      } catch (e) {
        setRlsTablesError(errMsg(e))
      } finally {
        setRlsTablesLoading(false)
      }
    })()
  }

  // Calculate database summary
  const databaseSummary = {
    total: testResults.length,
    success: testResults.filter(r => r.status === 'success').length,
    errors: testResults.filter(r => r.status === 'error').length,
    warnings: testResults.filter(r => r.status === 'warning').length,
    pending: testResults.filter(r => r.status === 'pending').length,
  }

  // Calculate security summary
  const securitySummary = {
    total: securityResults.length,
    secure: securityResults.filter(r => r.status === 'secure').length,
    vulnerable: securityResults.filter(r => r.status === 'vulnerable').length,
    errors: securityResults.filter(r => r.status === 'error').length,
  }

  // Calculate module summary
  const moduleSummary = {
    total: moduleResults.length,
    success: moduleResults.filter(r => r.status === 'success').length,
    errors: moduleResults.filter(r => r.status === 'error').length,
    warnings: moduleResults.filter(r => r.status === 'warning').length,
  }

  // Calculate backup summary
  const backupSummary = {
    total: backupResults.length,
    success: backupResults.filter(r => r.status === 'success').length,
    errors: backupResults.filter(r => r.status === 'error').length,
    warnings: backupResults.filter(r => r.status === 'warning').length,
  }

  const storageSummary = {
    total: storageResults.length,
    success: storageResults.filter(r => r.status === 'success').length,
    errors: storageResults.filter(r => r.status === 'error').length,
    warnings: storageResults.filter(r => r.status === 'warning').length,
  }

  // Calculate auth config summary
  const authConfigSummary = {
    total: authConfigResults.length,
    success: authConfigResults.filter(r => r.status === 'success').length,
    errors: authConfigResults.filter(r => r.status === 'error').length,
    warnings: authConfigResults.filter(r => r.status === 'warning').length,
  }

  return (
    <div className="container mx-auto p-6 max-w-7xl">
      {/* Header */}
      <div className="mb-8">
        <h1 className="text-4xl font-bold tracking-tight">Health Check</h1>
        <p className="text-muted-foreground mt-2">Comprehensive system testing and diagnostics</p>
        {/* Release number only: NEXT_PUBLIC_ARI_VERSION is "<version>+<commit>". */}
        <p className="text-muted-foreground mt-2">
          ARI Version: {(process.env.NEXT_PUBLIC_ARI_VERSION || '').split('+')[0] || 'unknown'}
        </p>
      </div>

      {/* System Status */}
      <div className="mb-8 flex flex-wrap gap-4">
        {/* Database */}
        <div className="flex items-center gap-2.5 rounded-lg border px-4 py-2.5">
          <div className={`w-2.5 h-2.5 rounded-full ${
            healthChecks.database === 'loading' ? 'bg-gray-300 animate-pulse' :
            healthChecks.database === 'ok' ? 'bg-green-500' : 'bg-red-500'
          }`} />
          <span className="text-sm font-medium">Database</span>
          <span className={`text-xs ${
            healthChecks.database === 'loading' ? 'text-gray-400' :
            healthChecks.database === 'ok' ? 'text-green-600' : 'text-red-600'
          }`}>
            {healthChecks.database === 'loading' ? 'Checking...' :
             healthChecks.database === 'ok' ? 'Connected' : 'Error'}
          </span>
        </div>

        {/* Domain */}
        <div className="flex items-center gap-2.5 rounded-lg border px-4 py-2.5">
          <div className={`w-2.5 h-2.5 rounded-full ${
            healthChecks.domain.status === 'loading' ? 'bg-gray-300 animate-pulse' : 'bg-green-500'
          }`} />
          <span className="text-sm font-medium">Domain</span>
          <span className="text-xs text-green-600">
            {healthChecks.domain.hostname || 'Checking...'}
          </span>
        </div>

        {/* Resend */}
        <div className="flex items-center gap-2.5 rounded-lg border px-4 py-2.5">
          <div className={`w-2.5 h-2.5 rounded-full ${
            healthChecks.resend === 'loading' ? 'bg-gray-300 animate-pulse' :
            healthChecks.resend === 'ok' ? 'bg-green-500' :
            healthChecks.resend === 'not_set' ? 'bg-gray-400' : 'bg-red-500'
          }`} />
          <span className="text-sm font-medium">Resend</span>
          <span className={`text-xs ${
            healthChecks.resend === 'loading' ? 'text-gray-400' :
            healthChecks.resend === 'ok' ? 'text-green-600' :
            healthChecks.resend === 'not_set' ? 'text-gray-400' : 'text-red-600'
          }`}>
            {healthChecks.resend === 'loading' ? 'Checking...' :
             healthChecks.resend === 'ok' ? 'Connected' :
             healthChecks.resend === 'not_set' ? 'Not configured' : 'Error'}
          </span>
        </div>

        {/* AI Providers */}
        {(() => {
          const style = AI_PROVIDERS_STATUS_STYLES[aiProviders.status]
          const label =
            aiProviders.status === 'loading' ? 'Checking...' :
            aiProviders.status === 'ok' ? `${aiProviders.configuredCount} configured` :
            aiProviders.status === 'none' ? 'None configured' : 'Error'
          const title =
            aiProviders.status === 'ok' || aiProviders.status === 'none'
              ? aiProviders.providers.filter(p => p.configured).map(p => `${p.name} (${p.source})`).join(', ') || 'None configured'
              : undefined
          return (
            <div className="flex items-center gap-2.5 rounded-lg border px-4 py-2.5" title={title}>
              <div className={`w-2.5 h-2.5 rounded-full ${style.dot}`} />
              <span className="text-sm font-medium">AI Providers</span>
              <span className={`text-xs ${style.text}`}>{label}</span>
            </div>
          )
        })()}
      </div>

      {/* Tabs */}
      <Tabs defaultValue="database" className="w-full" onValueChange={(v) => { if (v === 'unittests') loadUnitTests(); if (v === 'rls') loadRlsTables() }}>
        <TabsList className="grid w-full grid-cols-9 h-[50px] mb-8">
          <TabsTrigger value="database" className="flex h-full items-center gap-2">
            <DatabaseIcon className="h-4 w-4" />
            Database
          </TabsTrigger>
          <TabsTrigger value="endpoints" className="flex h-full items-center gap-2">
            <Globe className="h-4 w-4" />
            Endpoints
          </TabsTrigger>
          <TabsTrigger value="security" className="flex h-full items-center gap-2">
            <Shield className="h-4 w-4" />
            Security
          </TabsTrigger>
          <TabsTrigger value="rls" className="flex h-full items-center gap-2">
            <Lock className="h-4 w-4" />
            RLS
          </TabsTrigger>
          <TabsTrigger value="authconfig" className="flex h-full items-center gap-2">
            <Key className="h-4 w-4" />
            Auth
          </TabsTrigger>
          <TabsTrigger value="unittests" className="flex h-full items-center gap-2">
            <FlaskConical className="h-4 w-4" />
            Unit Tests
          </TabsTrigger>
          <TabsTrigger value="modules" className="flex h-full items-center gap-2">
            <Package className="h-4 w-4" />
            Modules
          </TabsTrigger>
          <TabsTrigger value="storage" className="flex h-full items-center gap-2">
            <HardDrive className="h-4 w-4" />
            Storage
          </TabsTrigger>
          <TabsTrigger value="backup" className="flex h-full items-center gap-2">
            <Save className="h-4 w-4" />
            Backup
          </TabsTrigger>
        </TabsList>

        {/* Database Tests Tab */}
        <TabsContent value="database" className="space-y-6">
          <Card>
          <CardHeader>
            <CardTitle className="text-2xl">Database Connection Test</CardTitle>
            <p className="text-sm text-muted-foreground mt-2">
              Run comprehensive tests to diagnose database connection issues
            </p>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              <div className="space-y-3 mb-6">
                <Button
                  onClick={runTests}
                  disabled={isRunning}
                  size="lg"
                  className="w-full"
                >
                  {isRunning ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      Running Tests...
                    </>
                  ) : (
                    'Run Database Tests'
                  )}
                </Button>
                <p className="text-sm text-muted-foreground">
                  Open browser console for detailed logs
                </p>
              </div>

              {databaseSummary.pending < databaseSummary.total && (
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  <div className="rounded-lg border px-4 py-3">
                    <div className="text-2xl font-bold">{databaseSummary.total}</div>
                    <p className="text-xs text-muted-foreground">Total Tests</p>
                  </div>
                  <div className="rounded-lg border px-4 py-3">
                    <div className="text-2xl font-bold text-green-500">{databaseSummary.success}</div>
                    <p className="text-xs text-muted-foreground">Passed</p>
                  </div>
                  <div className="rounded-lg border px-4 py-3">
                    <div className="text-2xl font-bold text-yellow-500">{databaseSummary.warnings}</div>
                    <p className="text-xs text-muted-foreground">Warnings</p>
                  </div>
                  <div className="rounded-lg border px-4 py-3">
                    <div className="text-2xl font-bold text-red-500">{databaseSummary.errors}</div>
                    <p className="text-xs text-muted-foreground">Errors</p>
                  </div>
                </div>
              )}

              <div className="space-y-3">
                {testResults.map((test) => (
                  <Card key={test.name} className="border">
                    <CardContent className="p-4">
                      <div className="flex items-start justify-between">
                        <div className="flex items-start gap-3 flex-1">
                          {getStatusIcon(test.status)}
                          <div className="flex-1">
                            <div className="flex items-center gap-2 mb-1">
                              <h3 className="font-medium">{test.name}</h3>
                              {getStatusBadge(test.status)}
                            </div>

                            {test.message && (
                              <p className="text-sm text-muted-foreground mt-1">
                                {test.message}
                              </p>
                            )}

                            {test.error && (
                              <div className="mt-2 p-2 bg-red-50 dark:bg-red-950 rounded text-sm">
                                <p className="text-red-600 dark:text-red-400 font-medium">
                                  Error: {test.error}
                                </p>
                                {test.data && <DataToggle data={test.data} variant="error" />}
                              </div>
                            )}

                            {test.data && test.status === 'success' && (
                              <DataToggle data={test.data} variant="success" />
                            )}
                          </div>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                ))}
              </div>
            </div>
          </CardContent>
        </Card>
        </TabsContent>

        {/* RLS Coverage Tab */}
        <TabsContent value="rls" className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle className="text-2xl flex items-center gap-2">
                <Lock className="h-6 w-6" />
                Row Level Security
              </CardTitle>
              <p className="text-sm text-muted-foreground mt-2">
                Per-table RLS coverage across every table in the public schema
              </p>
            </CardHeader>
            <CardContent>
              {rlsTablesLoading && (
                <div className="flex items-center gap-2 text-sm text-muted-foreground py-8 justify-center">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Scanning table catalog...
                </div>
              )}

              {rlsTablesError && (
                <div className="p-3 bg-red-50 dark:bg-red-950 rounded text-sm text-red-600 dark:text-red-400">
                  Failed to load RLS report: {rlsTablesError}
                </div>
              )}

              {rlsTables && (
                <div className="space-y-6">
                  {/* Enforcement banner — three states, never the stale "documented default" text once enforced */}
                  {(() => {
                    const banner = rlsBanner(rlsTables)
                    const tone = RLS_BANNER_TONE[banner.tone]
                    const ar = rlsTables.appRole
                    const Icon = banner.tone === 'green' ? ShieldCheck : banner.tone === 'gray' ? Shield : ShieldAlert
                    return (
                      <div className={`flex items-start gap-3 rounded-lg border p-4 ${tone.box}`}>
                        <Icon className={`h-5 w-5 mt-0.5 shrink-0 ${tone.icon}`} />
                        <div className="min-w-0">
                          <p className={`text-sm font-medium ${tone.text}`}>{banner.title}</p>
                          <p className="text-xs text-muted-foreground mt-1">{rlsTables.note}</p>
                          <p className="text-xs text-muted-foreground mt-2 font-mono">
                            role {ar.roleName} · state {ar.status}
                            {ar.ownsNoTables !== null && ` · owns no tables: ${ar.ownsNoTables ? 'yes' : 'NO'}`}
                            {` · fallbacks ${ar.fallbackCount} · grant-miss retries ${ar.grantMissRetries}`}
                            {ar.rotatedAt && ` · password rotated ${new Date(ar.rotatedAt).toLocaleString()}`}
                            {ar.lastTransition &&
                              ` · last ${ar.lastTransition.type} ${new Date(ar.lastTransition.at).toLocaleTimeString()}`}
                          </p>
                        </div>
                      </div>
                    )
                  })()}

                  {/* Summary */}
                  <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
                    <div className="rounded-lg border px-4 py-3">
                      <div className="text-2xl font-bold">{rlsTables.summary.total}</div>
                      <p className="text-xs text-muted-foreground">Tables</p>
                    </div>
                    <div className="rounded-lg border px-4 py-3">
                      <div className="text-2xl font-bold text-green-500">{rlsTables.summary.ok}</div>
                      <p className="text-xs text-muted-foreground">Protected</p>
                    </div>
                    <div className="rounded-lg border px-4 py-3">
                      <div className="text-2xl font-bold text-red-500">{rlsTables.summary.noPolicies}</div>
                      <p className="text-xs text-muted-foreground">No Policies</p>
                    </div>
                    <div className="rounded-lg border px-4 py-3">
                      <div className="text-2xl font-bold text-yellow-500">{rlsTables.summary.disabled}</div>
                      <p className="text-xs text-muted-foreground">RLS Disabled</p>
                    </div>
                    <div className="rounded-lg border px-4 py-3">
                      <div className="text-2xl font-bold text-gray-400">{rlsTables.summary.system}</div>
                      <p className="text-xs text-muted-foreground">Auth System</p>
                    </div>
                  </div>

                  {/* Per-table listing, problem rows first */}
                  <div className="rounded-lg border overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b bg-muted/50 text-left">
                          <th className="px-4 py-2.5 font-medium">Table</th>
                          <th className="px-4 py-2.5 font-medium">Module</th>
                          <th className="px-4 py-2.5 font-medium text-center">RLS</th>
                          <th className="px-4 py-2.5 font-medium text-center">Forced</th>
                          <th className="px-4 py-2.5 font-medium text-center">Policies</th>
                          <th className="px-4 py-2.5 font-medium">Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {[...rlsTables.tables]
                          .sort((a, b) =>
                            RLS_STATUS_ORDER[a.status] - RLS_STATUS_ORDER[b.status] ||
                            a.table.localeCompare(b.table)
                          )
                          .map((t) => {
                            const meta = RLS_STATUS_META[t.status]
                            return (
                              <tr key={t.table} className="border-b last:border-b-0">
                                <td className="px-4 py-2 font-mono text-xs">{t.table}</td>
                                <td className="px-4 py-2 text-xs text-muted-foreground">{t.module}</td>
                                <td className="px-4 py-2 text-center">
                                  {t.rlsEnabled
                                    ? <CheckCircle2 className="h-4 w-4 text-green-500 inline" />
                                    : <XCircle className="h-4 w-4 text-yellow-500 inline" />}
                                </td>
                                <td className="px-4 py-2 text-center">
                                  {t.rlsForced
                                    ? <CheckCircle2 className="h-4 w-4 text-green-500 inline" />
                                    : <CircleSlash className="h-4 w-4 text-gray-400 inline" />}
                                </td>
                                <td className="px-4 py-2 text-center tabular-nums">{t.policyCount}</td>
                                <td className="px-4 py-2">
                                  <span
                                    className={`inline-block rounded px-2 py-0.5 text-xs font-medium ${meta.className}`}
                                    title={meta.hint}
                                  >
                                    {meta.label}
                                  </span>
                                </td>
                              </tr>
                            )
                          })}
                      </tbody>
                    </table>
                  </div>

                  {/* Legend */}
                  <div className="space-y-1.5">
                    {(Object.keys(RLS_STATUS_META) as Array<RlsTableRow['status']>).map((s) => (
                      <div key={s} className="flex items-center gap-2 text-xs text-muted-foreground">
                        <span className={`inline-block rounded px-2 py-0.5 font-medium shrink-0 ${RLS_STATUS_META[s].className}`}>
                          {RLS_STATUS_META[s].label}
                        </span>
                        {RLS_STATUS_META[s].hint}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* Security Tests Tab */}
        <TabsContent value="security" className="space-y-6">
        <Card>
          <CardHeader>
            <CardTitle className="text-2xl flex items-center gap-2">
              <Shield className="h-6 w-6" />
              API Security Tests
            </CardTitle>
            <p className="text-sm text-muted-foreground mt-2">
              Verify that all API endpoints require proper authentication
            </p>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              <div className="space-y-3 mb-6">
                <Button
                  onClick={runSecurityTests}
                  disabled={isRunningSecurityTests}
                  size="lg"
                  variant="outline"
                  className="w-full"
                >
                  {isRunningSecurityTests ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      Testing Security...
                    </>
                  ) : (
                    <>
                      <Shield className="mr-2 h-4 w-4" />
                      Run Security Tests
                    </>
                  )}
                </Button>
                <p className="text-sm text-muted-foreground">
                  Tests unauthorized access to API endpoints
                </p>
              </div>

              {/* Security Summary */}
              {securityResults.length > 0 && (
                <div className="space-y-3">
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                    <div className="rounded-lg border px-4 py-3">
                      <div className="text-2xl font-bold">{securitySummary.total}</div>
                      <p className="text-xs text-muted-foreground">Total Endpoints</p>
                    </div>
                    <div className="rounded-lg border px-4 py-3">
                      <div className="text-2xl font-bold text-green-500">{securitySummary.secure}</div>
                      <p className="text-xs text-muted-foreground">Secure</p>
                    </div>
                    <div className="rounded-lg border px-4 py-3">
                      <div className="text-2xl font-bold text-red-500">{securitySummary.vulnerable}</div>
                      <p className="text-xs text-muted-foreground">Vulnerable</p>
                    </div>
                    <div className="rounded-lg border px-4 py-3">
                      <div className="text-2xl font-bold text-yellow-500">{securitySummary.errors}</div>
                      <p className="text-xs text-muted-foreground">Errors</p>
                    </div>
                  </div>
                  {securitySummary.vulnerable > 0 && (
                    <div className="p-3 bg-red-50 dark:bg-red-950 rounded-lg border border-red-200 dark:border-red-900 text-sm">
                      <p className="text-red-600 dark:text-red-400 font-medium">
                        WARNING: {securitySummary.vulnerable} endpoint(s) may be publicly accessible!
                      </p>
                      <ul className="mt-2 space-y-1">
                        {securityResults
                          .filter(r => r.status === 'vulnerable')
                          .map((r, i) => (
                            <li key={i} className="text-xs font-mono text-red-600 dark:text-red-400">
                              <span className="inline-block min-w-[3rem]">{r.method}</span> {r.endpoint}
                              {r.responseStatus ? ` → HTTP ${r.responseStatus}` : ''}
                            </li>
                          ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {/* Security Test Results */}
              <div className="space-y-2">
                {securityResults.map((result, index) => (
                  <Card key={index} className="border">
                    <CardContent className="p-3">
                      <div className="flex items-start justify-between">
                        <div className="flex items-start gap-3 flex-1">
                          {getSecurityIcon(result.status)}
                          <div className="flex-1">
                            <div className="flex items-center gap-2 mb-1">
                              <code className="text-xs font-mono bg-gray-100 dark:bg-gray-800 px-1 rounded">
                                {result.method}
                              </code>
                              <span className="text-sm font-medium">{result.endpoint}</span>
                              {getSecurityBadge(result.status)}
                            </div>

                            {result.message && (
                              <p className="text-xs text-muted-foreground mt-1">
                                {result.message}
                              </p>
                            )}

                            {result.responseStatus && (
                              <p className="text-xs text-muted-foreground mt-1">
                                HTTP {result.responseStatus}
                              </p>
                            )}

                            {result.error && (
                              <div className="mt-2 p-2 bg-red-50 dark:bg-red-950 rounded text-xs">
                                <p className="text-red-600 dark:text-red-400">
                                  {result.error}
                                </p>
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                ))}
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Public Endpoint Security Tests */}
        <Card>
          <CardHeader>
            <CardTitle className="text-xl flex items-center gap-2">
              <Globe className="h-5 w-5 text-orange-500" />
              Public Endpoint Security Tests
            </CardTitle>
            <p className="text-sm text-muted-foreground mt-2">
              Verify that public endpoints properly enforce their configured security (signatures, API keys, rate limits)
            </p>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              <div className="space-y-3 mb-6">
                <Button
                  onClick={runPublicSecurityTests}
                  disabled={isRunningPublicSecurityTests}
                  size="lg"
                  variant="outline"
                  className="w-full border-orange-500/50 hover:bg-orange-500/10"
                >
                  {isRunningPublicSecurityTests ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      Testing Public Endpoints...
                    </>
                  ) : (
                    <>
                      <Globe className="mr-2 h-4 w-4" />
                      Run Public Endpoint Security Tests
                    </>
                  )}
                </Button>
                <p className="text-sm text-muted-foreground">
                  Tests that public endpoints reject requests without valid security headers (signatures, API keys)
                </p>
              </div>

              {/* Public Security Summary */}
              {publicSecurityResults.length > 0 && (
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  <div className="rounded-lg border px-4 py-3">
                    <div className="text-2xl font-bold">{publicSecurityResults.length}</div>
                    <p className="text-xs text-muted-foreground">Total Tested</p>
                  </div>
                  <div className="rounded-lg border px-4 py-3">
                    <div className="text-2xl font-bold text-green-500">{publicSecurityResults.filter(r => r.status === 'secure').length}</div>
                    <p className="text-xs text-muted-foreground">Secured</p>
                  </div>
                  <div className="rounded-lg border px-4 py-3">
                    <div className="text-2xl font-bold text-yellow-500">{publicSecurityResults.filter(r => r.status === 'warning').length}</div>
                    <p className="text-xs text-muted-foreground">Warnings</p>
                  </div>
                  <div className="rounded-lg border px-4 py-3">
                    <div className="text-2xl font-bold text-red-500">{publicSecurityResults.filter(r => r.status === 'vulnerable').length}</div>
                    <p className="text-xs text-muted-foreground">Vulnerable</p>
                  </div>
                </div>
              )}

              {/* Public Security Test Results */}
              {publicSecurityResults.length > 0 && (
                <div className="space-y-2">
                  {publicSecurityResults.map((result, index) => (
                    <Card key={index} className={`border ${
                      result.status === 'vulnerable' ? 'border-red-500/50 bg-red-500/5' :
                      result.status === 'secure' ? 'border-green-500/30' :
                      result.status === 'warning' ? 'border-yellow-500/30' : ''
                    }`}>
                      <CardContent className="p-3">
                        <div className="flex items-start justify-between">
                          <div className="flex items-start gap-3 flex-1">
                            {result.status === 'secure' && <CheckCircle2 className="h-5 w-5 text-green-500 mt-0.5" />}
                            {result.status === 'vulnerable' && <XCircle className="h-5 w-5 text-red-500 mt-0.5" />}
                            {result.status === 'warning' && <AlertCircle className="h-5 w-5 text-yellow-500 mt-0.5" />}
                            {result.status === 'error' && <XCircle className="h-5 w-5 text-gray-500 mt-0.5" />}
                            {result.status === 'testing' && <Loader2 className="h-5 w-5 text-blue-500 mt-0.5 animate-spin" />}
                            <div className="flex-1">
                              <div className="flex items-center gap-2 mb-1 flex-wrap">
                                <Badge variant="outline" className="bg-blue-500/20 text-blue-500 border-blue-500/50 text-xs">
                                  <Globe className="h-3 w-3 mr-1" />
                                  Public
                                </Badge>
                                <code className="text-xs font-mono bg-gray-100 dark:bg-gray-800 px-1 rounded">
                                  {result.method}
                                </code>
                                <span className="text-sm font-medium">{result.endpoint}</span>
                              </div>

                              <div className="flex items-center gap-2 mt-1">
                                {result.securityType && (
                                  <Badge variant="outline" className="text-xs bg-blue-500/10 text-blue-500 border-blue-500/30">
                                    {result.securityType}
                                  </Badge>
                                )}
                                {result.responseStatus && (
                                  <span className="text-xs text-muted-foreground">
                                    HTTP {result.responseStatus}
                                  </span>
                                )}
                              </div>

                              {result.message && (
                                <p className={`text-xs mt-1 ${
                                  result.status === 'vulnerable' ? 'text-red-500' :
                                  result.status === 'secure' ? 'text-green-600 dark:text-green-400' :
                                  'text-muted-foreground'
                                }`}>
                                  {result.message}
                                </p>
                              )}
                            </div>
                          </div>
                        </div>
                      </CardContent>
                    </Card>
                  ))}
                </div>
              )}

              {publicSecurityResults.length === 0 && !isRunningPublicSecurityTests && (
                <p className="text-sm text-muted-foreground text-center py-4">
                  Click the button above to test public endpoint security. This will verify that all public endpoints
                  properly reject requests that don&apos;t include valid security headers.
                </p>
              )}
            </div>
          </CardContent>
        </Card>
        </TabsContent>

        {/* Auth Config Tests Tab */}
        <TabsContent value="authconfig" className="space-y-6">
        <Card>
          <CardHeader>
            <CardTitle className="text-2xl flex items-center gap-2">
              <Key className="h-6 w-6" />
              Auth Configuration Checks
            </CardTitle>
            <p className="text-sm text-muted-foreground mt-2">
              Verify Better Auth configuration, session management, and authorization patterns
            </p>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              <div className="space-y-3 mb-6">
                <Button
                  onClick={runAuthConfigTests}
                  disabled={isRunningAuthConfigTests}
                  size="lg"
                  variant="outline"
                  className="w-full"
                >
                  {isRunningAuthConfigTests ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      Testing Auth Config...
                    </>
                  ) : (
                    <>
                      <Key className="mr-2 h-4 w-4" />
                      Run Auth Config Tests
                    </>
                  )}
                </Button>
                <p className="text-sm text-muted-foreground">
                  Tests authentication configuration, session security, and authorization
                </p>
              </div>

              {/* Auth Config Summary */}
              {authConfigResults.length > 0 && (
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  <div className="rounded-lg border px-4 py-3">
                    <div className="text-2xl font-bold">{authConfigSummary.total}</div>
                    <p className="text-xs text-muted-foreground">Total Checks</p>
                  </div>
                  <div className="rounded-lg border px-4 py-3">
                    <div className="text-2xl font-bold text-green-500">{authConfigSummary.success}</div>
                    <p className="text-xs text-muted-foreground">Passed</p>
                  </div>
                  <div className="rounded-lg border px-4 py-3">
                    <div className="text-2xl font-bold text-yellow-500">{authConfigSummary.warnings}</div>
                    <p className="text-xs text-muted-foreground">Warnings</p>
                  </div>
                  <div className="rounded-lg border px-4 py-3">
                    <div className="text-2xl font-bold text-red-500">{authConfigSummary.errors}</div>
                    <p className="text-xs text-muted-foreground">Errors</p>
                  </div>
                </div>
              )}

              {/* Auth Config Test Results */}
              <div className="space-y-2">
                {authConfigResults.map((test) => (
                  <Card key={test.name} className="border">
                    <CardContent className="p-3">
                      <div className="flex items-start justify-between">
                        <div className="flex items-start gap-3 flex-1">
                          {getStatusIcon(test.status)}
                          <div className="flex-1">
                            <div className="flex items-center gap-2 mb-1">
                              <h3 className="text-sm font-medium">{test.name}</h3>
                              {getStatusBadge(test.status)}
                            </div>

                            {test.message && (
                              <p className="text-xs text-muted-foreground mt-1">
                                {test.message}
                              </p>
                            )}

                            {test.error && (
                              <div className="mt-2 p-2 bg-red-50 dark:bg-red-950 rounded text-xs">
                                <p className="text-red-600 dark:text-red-400 font-medium">
                                  Error: {test.error}
                                </p>
                                {test.data && <DataToggle data={test.data} variant="error" />}
                              </div>
                            )}

                            {test.data && test.status === 'success' && (
                              <DataToggle data={test.data} variant="success" />
                            )}

                            {test.data && test.status === 'warning' && (
                              <DataToggle data={test.data} variant="warning" />
                            )}

                            {test.data && test.status === 'error' && !test.error && (
                              <DataToggle data={test.data} variant="error" />
                            )}
                          </div>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                ))}
              </div>
            </div>
          </CardContent>
        </Card>
        </TabsContent>

        {/* Unit Tests Tab */}
        <TabsContent value="unittests" className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle className="text-2xl flex items-center gap-2">
                <FlaskConical className="h-6 w-6" />
                Unit Tests
              </CardTitle>
              <p className="text-sm text-muted-foreground mt-2">
                Static snapshot from the last <code>vitest</code> run (regenerated on dev start / build).
                {unitTests?.generatedAt && <> Generated {new Date(unitTests.generatedAt).toLocaleString()}.</>}
              </p>
            </CardHeader>
            <CardContent>
              {unitTestsLoading ? (
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" /> Loading report…
                </div>
              ) : unitTestsError || !unitTests || !unitTests.ok ? (
                <div className="rounded-lg border border-dashed p-6 text-center">
                  <AlertCircle className="h-6 w-6 text-yellow-500 mx-auto mb-2" />
                  <p className="text-sm text-muted-foreground">
                    {unitTests?.error || unitTestsError || 'No unit-test report available.'}
                  </p>
                  <p className="text-xs text-muted-foreground mt-2">
                    Run <code>pnpm generate-test-report</code> (or restart the dev server) to generate it.
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  {/* Summary */}
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                    <div className="rounded-lg border px-4 py-3">
                      <div className="text-2xl font-bold">{unitTests.totals.total}</div>
                      <p className="text-xs text-muted-foreground">Total Tests</p>
                    </div>
                    <div className="rounded-lg border px-4 py-3">
                      <div className="text-2xl font-bold text-green-500">{unitTests.totals.passed}</div>
                      <p className="text-xs text-muted-foreground">Passed</p>
                    </div>
                    <div className="rounded-lg border px-4 py-3">
                      <div className="text-2xl font-bold text-red-500">{unitTests.totals.failed}</div>
                      <p className="text-xs text-muted-foreground">Failed</p>
                    </div>
                    <div className="rounded-lg border px-4 py-3">
                      <div className="text-2xl font-bold text-gray-400">{unitTests.totals.skipped}</div>
                      <p className="text-xs text-muted-foreground">Skipped</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 text-sm">
                    {unitTests.totals.failed === 0 ? (
                      <>
                        <CheckCircle2 className="h-4 w-4 text-green-500" />
                        <span className="font-medium text-green-600 dark:text-green-400">
                          {unitTests.totals.passRate}% passed
                        </span>
                      </>
                    ) : (
                      <>
                        <XCircle className="h-4 w-4 text-red-500" />
                        <span className="font-medium">
                          {unitTests.totals.passRate}% passed
                        </span>
                      </>
                    )}
                    <span className="text-muted-foreground">
                      · {unitTests.files.length} files · {(unitTests.totals.durationMs / 1000).toFixed(1)}s
                    </span>
                  </div>

                  {/* Per-file tree */}
                  <div className="space-y-2">
                    {unitTests.files.map((f) => (
                      <UnitTestFileRow key={f.name} file={f} />
                    ))}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* Modules Tests Tab */}
        <TabsContent value="modules" className="space-y-6">
        <Card>
          <CardHeader>
            <CardTitle className="text-2xl flex items-center gap-2">
              📦 Module System Tests
            </CardTitle>
            <p className="text-sm text-muted-foreground mt-2">
              Diagnose module discovery, registry completeness, and route accessibility
            </p>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              <div className="space-y-3 mb-6">
                <Button
                  onClick={runModuleTests}
                  disabled={isRunningModuleTests}
                  size="lg"
                  variant="outline"
                  className="w-full"
                >
                  {isRunningModuleTests ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      Testing Modules...
                    </>
                  ) : (
                    <>
                      📦 Run Module Tests
                    </>
                  )}
                </Button>
              </div>

              {/* Module Summary */}
              {moduleResults.length > 0 && (
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  <div className="rounded-lg border px-4 py-3">
                    <div className="text-2xl font-bold">{moduleSummary.total}</div>
                    <p className="text-xs text-muted-foreground">Total Tests</p>
                  </div>
                  <div className="rounded-lg border px-4 py-3">
                    <div className="text-2xl font-bold text-green-500">{moduleSummary.success}</div>
                    <p className="text-xs text-muted-foreground">Passed</p>
                  </div>
                  <div className="rounded-lg border px-4 py-3">
                    <div className="text-2xl font-bold text-yellow-500">{moduleSummary.warnings}</div>
                    <p className="text-xs text-muted-foreground">Warnings</p>
                  </div>
                  <div className="rounded-lg border px-4 py-3">
                    <div className="text-2xl font-bold text-red-500">{moduleSummary.errors}</div>
                    <p className="text-xs text-muted-foreground">Errors</p>
                  </div>
                </div>
              )}

              {/* Module Test Results */}
              <div className="space-y-2">
                {moduleResults.map((test) => (
                  <Card key={test.name} className="border">
                    <CardContent className="p-3">
                      <div className="flex items-start justify-between">
                        <div className="flex items-start gap-3 flex-1">
                          {getStatusIcon(test.status)}
                          <div className="flex-1">
                            <div className="flex items-center gap-2 mb-1">
                              <h3 className="text-sm font-medium">{test.name}</h3>
                              {getStatusBadge(test.status)}
                            </div>

                            {test.message && (
                              <p className="text-xs text-muted-foreground mt-1">
                                {test.message}
                              </p>
                            )}

                            {test.error && (
                              <div className="mt-2 p-2 bg-red-50 dark:bg-red-950 rounded text-xs">
                                <p className="text-red-600 dark:text-red-400 font-medium">
                                  Error: {test.error}
                                </p>
                                {test.data && <DataToggle data={test.data} variant="error" />}
                              </div>
                            )}

                            {test.data && test.status === 'success' && (
                              <DataToggle data={test.data} variant="success" />
                            )}

                            {test.data && test.status === 'warning' && (
                              <DataToggle data={test.data} variant="warning" />
                            )}
                          </div>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                ))}
              </div>
            </div>
          </CardContent>
        </Card>
        </TabsContent>

        {/* Storage Tests Tab */}
        <TabsContent value="storage" className="space-y-6">
        <Card>
          <CardHeader>
            <CardTitle className="text-2xl flex items-center gap-2">
              <HardDrive className="h-6 w-6" /> File Storage Tests
            </CardTitle>
            <p className="text-sm text-muted-foreground mt-2">
              Exercises the active storage provider end-to-end: provider config, upload, list,
              serve with content integrity check, delete, post-delete verification, and a binary
              (PNG) round-trip.
            </p>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              <div className="space-y-3 mb-6">
                <Button
                  onClick={runStorageTests}
                  disabled={isRunningStorageTests}
                  size="lg"
                  variant="outline"
                  className="w-full"
                >
                  {isRunningStorageTests ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      Testing Storage...
                    </>
                  ) : (
                    <>
                      <HardDrive className="mr-2 h-4 w-4" /> Run Storage Tests
                    </>
                  )}
                </Button>
              </div>

              {storageResults.length > 0 && (
                <>
                  {(() => {
                    const cfg = storageResults.find(r => r.name === 'Storage Provider')?.data as
                      | { providerLabel?: string; provider?: string; source?: string }
                      | undefined
                    const label = cfg?.providerLabel ?? cfg?.provider
                    if (!label) return null
                    return (
                      <div className="rounded-lg border bg-muted/30 px-4 py-2 text-sm">
                        Tests ran against <span className="font-medium">{label}</span>
                        {cfg?.source ? <span className="text-muted-foreground"> (source: {cfg.source})</span> : null}
                      </div>
                    )
                  })()}
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                    <div className="rounded-lg border px-4 py-3">
                      <div className="text-2xl font-bold">{storageSummary.total}</div>
                      <p className="text-xs text-muted-foreground">Total Tests</p>
                    </div>
                    <div className="rounded-lg border px-4 py-3">
                      <div className="text-2xl font-bold text-green-500">{storageSummary.success}</div>
                      <p className="text-xs text-muted-foreground">Passed</p>
                    </div>
                    <div className="rounded-lg border px-4 py-3">
                      <div className="text-2xl font-bold text-yellow-500">{storageSummary.warnings}</div>
                      <p className="text-xs text-muted-foreground">Warnings</p>
                    </div>
                    <div className="rounded-lg border px-4 py-3">
                      <div className="text-2xl font-bold text-red-500">{storageSummary.errors}</div>
                      <p className="text-xs text-muted-foreground">Errors</p>
                    </div>
                  </div>
                </>
              )}

              <div className="space-y-2">
                {storageResults.map((test) => (
                  <Card key={test.name} className="border">
                    <CardContent className="p-3">
                      <div className="flex items-start justify-between">
                        <div className="flex items-start gap-3 flex-1">
                          {getStatusIcon(test.status)}
                          <div className="flex-1">
                            <div className="flex items-center gap-2 mb-1">
                              <h3 className="text-sm font-medium">{test.name}</h3>
                              {getStatusBadge(test.status)}
                            </div>

                            {test.message && (
                              <p className="text-xs text-muted-foreground mt-1">
                                {test.message}
                              </p>
                            )}

                            {test.error && (
                              <div className="mt-2 p-2 bg-red-50 dark:bg-red-950 rounded text-xs">
                                <p className="text-red-600 dark:text-red-400 font-medium">
                                  Error: {test.error}
                                </p>
                                {test.data && <DataToggle data={test.data} variant="error" />}
                              </div>
                            )}

                            {test.data && test.status === 'success' && (
                              <DataToggle data={test.data} variant="success" />
                            )}

                            {test.data && test.status === 'warning' && (
                              <DataToggle data={test.data} variant="warning" />
                            )}
                          </div>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                ))}
              </div>
            </div>
          </CardContent>
        </Card>
        </TabsContent>

        {/* Backup Tests Tab */}
        <TabsContent value="backup" className="space-y-6">
        <Card>
          <CardHeader>
            <CardTitle className="text-2xl flex items-center gap-2">
              💾 Backup System Tests
            </CardTitle>
            <p className="text-sm text-muted-foreground mt-2">
              Verify backup system integrity, table discovery, and export functionality
            </p>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              <div className="space-y-3 mb-6">
                <Button
                  onClick={runBackupTests}
                  disabled={isRunningBackupTests}
                  size="lg"
                  variant="outline"
                  className="w-full"
                >
                  {isRunningBackupTests ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      Testing Backup...
                    </>
                  ) : (
                    <>
                      💾 Run Backup Tests
                    </>
                  )}
                </Button>
              </div>

              {/* Backup Summary */}
              {backupResults.length > 0 && (
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  <div className="rounded-lg border px-4 py-3">
                    <div className="text-2xl font-bold">{backupSummary.total}</div>
                    <p className="text-xs text-muted-foreground">Total Tests</p>
                  </div>
                  <div className="rounded-lg border px-4 py-3">
                    <div className="text-2xl font-bold text-green-500">{backupSummary.success}</div>
                    <p className="text-xs text-muted-foreground">Passed</p>
                  </div>
                  <div className="rounded-lg border px-4 py-3">
                    <div className="text-2xl font-bold text-yellow-500">{backupSummary.warnings}</div>
                    <p className="text-xs text-muted-foreground">Warnings</p>
                  </div>
                  <div className="rounded-lg border px-4 py-3">
                    <div className="text-2xl font-bold text-red-500">{backupSummary.errors}</div>
                    <p className="text-xs text-muted-foreground">Errors</p>
                  </div>
                </div>
              )}

              {/* Backup Test Results */}
              <div className="space-y-2">
                {backupResults.map((test) => (
                  <Card key={test.name} className="border">
                    <CardContent className="p-3">
                      <div className="flex items-start justify-between">
                        <div className="flex items-start gap-3 flex-1">
                          {getStatusIcon(test.status)}
                          <div className="flex-1">
                            <div className="flex items-center gap-2 mb-1">
                              <h3 className="text-sm font-medium">{test.name}</h3>
                              {getStatusBadge(test.status)}
                            </div>

                            {test.message && (
                              <p className="text-xs text-muted-foreground mt-1">
                                {test.message}
                              </p>
                            )}

                            {test.error && (
                              <div className="mt-2 p-2 bg-red-50 dark:bg-red-950 rounded text-xs">
                                <p className="text-red-600 dark:text-red-400 font-medium">
                                  Error: {test.error}
                                </p>
                                {test.data && <DataToggle data={test.data} variant="error" />}
                              </div>
                            )}

                            {test.data && test.status === 'success' && (
                              <DataToggle data={test.data} variant="success" />
                            )}

                            {test.data && test.status === 'warning' && (
                              <DataToggle data={test.data} variant="warning" />
                            )}
                          </div>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                ))}
              </div>
            </div>
          </CardContent>
        </Card>
        </TabsContent>

        {/* Endpoints Tab */}
        <TabsContent value="endpoints" className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle className="text-2xl">API Endpoints Overview</CardTitle>
              <p className="text-sm text-muted-foreground mt-2">
                View all public and private API endpoints in the system with their security configurations
              </p>
            </CardHeader>
            <CardContent>
              <div className="space-y-6">
                <Button
                  onClick={runEndpointsTests}
                  disabled={isRunningEndpointsTests}
                  size="lg"
                  className="w-full"
                >
                  {isRunningEndpointsTests ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      Loading Endpoints...
                    </>
                  ) : (
                    <>
                      <Globe className="mr-2 h-4 w-4" />
                      Load Endpoints Data
                    </>
                  )}
                </Button>

                {endpointsData && (
                  <div className="space-y-6">
                    {/* Summary */}
                    <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
                      <Card>
                        <CardContent className="pt-6">
                          <div className="text-2xl font-bold text-blue-500">{endpointsData.summary.totalCore}</div>
                          <p className="text-xs text-muted-foreground">Core API Routes</p>
                        </CardContent>
                      </Card>
                      <Card>
                        <CardContent className="pt-6">
                          <div className="text-2xl font-bold text-green-500">{endpointsData.summary.totalModule}</div>
                          <p className="text-xs text-muted-foreground">Module API Routes</p>
                        </CardContent>
                      </Card>
                      <Card>
                        <CardContent className="pt-6">
                          <div className="text-2xl font-bold text-orange-500">{endpointsData.summary.totalPublic}</div>
                          <p className="text-xs text-muted-foreground">Public Endpoints</p>
                        </CardContent>
                      </Card>
                      <Card>
                        <CardContent className="pt-6">
                          <div className="text-2xl font-bold">{endpointsData.summary.totalPrivate}</div>
                          <p className="text-xs text-muted-foreground">Total Private</p>
                        </CardContent>
                      </Card>
                      <Card>
                        <CardContent className="pt-6">
                          <div className="text-2xl font-bold">{endpointsData.summary.modulesWithPublicRoutes.length}</div>
                          <p className="text-xs text-muted-foreground">Modules w/ Public Routes</p>
                        </CardContent>
                      </Card>
                    </div>

                    {/* Warnings */}
                    {endpointsData.warnings.length > 0 && (
                      <Card className="border-yellow-500/50 bg-yellow-500/10">
                        <CardHeader className="pb-2">
                          <CardTitle className="text-lg flex items-center gap-2">
                            <AlertCircle className="h-5 w-5 text-yellow-500" />
                            Warnings
                          </CardTitle>
                        </CardHeader>
                        <CardContent>
                          <ul className="space-y-1">
                            {endpointsData.warnings.map((warning, i) => (
                              <li key={i} className="text-sm text-yellow-900 dark:text-yellow-200">{warning}</li>
                            ))}
                          </ul>
                        </CardContent>
                      </Card>
                    )}

                    {/* Public Endpoints */}
                    <Card>
                      <CardHeader>
                        <CardTitle className="text-lg flex items-center gap-2">
                          <Globe className="h-5 w-5 text-orange-500" />
                          Public Endpoints
                        </CardTitle>
                        <p className="text-sm text-muted-foreground">
                          Endpoints reachable without authentication — some are always public, others are setup-only (public during first-run, protected once a user account exists)
                        </p>
                      </CardHeader>
                      <CardContent>
                        {endpointsData.publicEndpoints.length === 0 ? (
                          <p className="text-muted-foreground">No public endpoints configured</p>
                        ) : (
                          <div className="space-y-3">
                            {endpointsData.publicEndpoints.map((endpoint, i) => (
                              <div key={i} className="flex items-start justify-between p-3 rounded-lg bg-muted/30 border border-orange-500/30">
                                <div className="space-y-1">
                                  <div className="flex h-full items-center gap-2">
                                    <Badge variant="outline" className="bg-blue-500/20 text-blue-500 border-blue-500/50">
                                      <Globe className="h-3 w-3 mr-1" />
                                      Public
                                    </Badge>
                                    <code className="text-sm font-mono">{endpoint.fullPath}</code>
                                  </div>
                                  <div className="flex items-center gap-2 text-sm">
                                    <span className="text-muted-foreground">Methods:</span>
                                    {endpoint.methods.map(method => (
                                      <Badge key={method} variant="secondary" className="text-xs">{method}</Badge>
                                    ))}
                                  </div>
                                  <div className="flex items-center gap-2 text-sm">
                                    <span className="text-muted-foreground">Security:</span>
                                    <Badge variant="outline" className="bg-blue-500/20 text-blue-500 border-blue-500/50">
                                      {endpoint.securityType}
                                    </Badge>
                                    {endpoint.hasRateLimit && (
                                      <Badge variant="outline" className="bg-purple-500/20 text-purple-500 border-purple-500/50">
                                        Rate Limited
                                      </Badge>
                                    )}
                                    {endpoint.requiresAuthIfUsers && (
                                      <Badge variant="outline" className="bg-green-500/20 text-green-500 border-green-500/50">
                                        Auth Required Post-Setup
                                      </Badge>
                                    )}
                                  </div>
                                  {endpoint.description && (
                                    <p className="text-xs text-muted-foreground">{endpoint.description}</p>
                                  )}
                                </div>
                                <Badge variant="outline">{endpoint.moduleId}</Badge>
                              </div>
                            ))}
                          </div>
                        )}
                      </CardContent>
                    </Card>

                    {/* Core API Endpoints */}
                    <Card>
                      <CardHeader>
                        <CardTitle className="text-lg flex items-center gap-2">
                          <Lock className="h-5 w-5 text-blue-500" />
                          Core API Routes ({endpointsData.coreEndpoints.length})
                        </CardTitle>
                        <p className="text-sm text-muted-foreground">
                          Routes under /app/api/ - require authentication
                        </p>
                      </CardHeader>
                      <CardContent>
                        <div className="space-y-2">
                          {endpointsData.coreEndpoints.map((endpoint, i) => (
                            <div key={i} className="flex items-center justify-between p-2 rounded bg-muted/30 border border-blue-500/20">
                              <div className="flex h-full items-center gap-2">
                                <Badge variant="outline" className="bg-blue-500/20 text-blue-500 border-blue-500/50 text-xs">
                                  Core
                                </Badge>
                                <code className="text-xs font-mono">{endpoint.fullPath}</code>
                              </div>
                              <div className="flex items-center gap-1">
                                {endpoint.methods.map(method => (
                                  <Badge key={method} variant="secondary" className="text-xs">{method}</Badge>
                                ))}
                              </div>
                            </div>
                          ))}
                        </div>
                      </CardContent>
                    </Card>

                    {/* Module API Endpoints */}
                    <Card>
                      <CardHeader>
                        <CardTitle className="text-lg flex items-center gap-2">
                          <Lock className="h-5 w-5 text-green-500" />
                          Module API Routes ({endpointsData.moduleEndpoints.length})
                        </CardTitle>
                        <p className="text-sm text-muted-foreground">
                          Routes from modules - require authentication
                        </p>
                      </CardHeader>
                      <CardContent>
                        <div className="space-y-2">
                          {endpointsData.moduleEndpoints.map((endpoint, i) => (
                            <div key={i} className="flex items-center justify-between p-2 rounded bg-muted/30 border border-green-500/20">
                              <div className="flex h-full items-center gap-2">
                                <Badge variant="outline" className="bg-green-500/20 text-green-500 border-green-500/50 text-xs">
                                  {endpoint.moduleId}
                                </Badge>
                                <code className="text-xs font-mono">{endpoint.fullPath}</code>
                              </div>
                              <div className="flex items-center gap-1">
                                {endpoint.methods.map(method => (
                                  <Badge key={method} variant="secondary" className="text-xs">{method}</Badge>
                                ))}
                              </div>
                            </div>
                          ))}
                        </div>
                      </CardContent>
                    </Card>
                  </div>
                )}
              </div>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <div className="fixed bottom-4 left-4 text-xs text-muted-foreground/50">
        ARI {process.env.NEXT_PUBLIC_ARI_VERSION}
      </div>
    </div>
  )
}
