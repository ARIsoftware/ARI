'use client'

/**
 * Cloudflare Containers branch of the /welcome wizard (replaces the Save
 * step). Sends the configuration and a Cloudflare API token to
 * /api/setup/cloudflare-configure, which stores it as secrets on the ARI
 * Worker; the container then restarts with them. This tab is served by the
 * container being replaced, so it polls /api/setup/status until the restarted
 * one answers `setupComplete: true`.
 *
 * Kept separate from the inline Vercel step in page.tsx so the Vercel flow
 * stays exactly as it was.
 */

import { useEffect, useState } from 'react'
import { AlertCircle, ArrowRight, Check, ExternalLink, Info, Loader2, Save } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Button } from '@/components/ui/button'
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

/** Survives reloads while the container restarts (the poll can take minutes). */
export const CLOUDFLARE_CONFIGURING_KEY = 'ari:welcome:cloudflare-configuring'

// A secret change reaches an active Durable Object within ~5 minutes, then
// the container cold-starts; beyond 10 minutes something needs a look.
const RESTART_TIMEOUT_MS = 10 * 60 * 1000
const POLL_INTERVAL_MS = 5000

type Status = 'idle' | 'submitting' | 'waiting' | 'complete' | 'timeout' | 'error'

interface CloudflareDeployStepProps {
  databaseUrl: string
  onDatabaseUrlChange: (value: string) => void
  betterAuthSecret: string
  onRegenerateAuthSecret: () => void
  adminEmail: string
  adminPassword: string
  adminCredsValid: boolean
  needsDatabaseUrl: boolean
  needsAuthSecret: boolean
  initialStatus?: 'idle' | 'waiting' | 'complete'
  onBack: () => void
}

function StepHeading({ number, children }: { number: number; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3">
      <div className="flex w-10 h-10 items-center justify-center rounded-full bg-zinc-900 text-sm font-semibold text-white">
        {number}
      </div>
      <h3 className="font-semibold text-zinc-900" style={{ fontSize: '1.2rem' }}>
        {children}
      </h3>
    </div>
  )
}

function ExternalA({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 font-medium text-zinc-900 hover:underline"
    >
      {children}
      <ExternalLink className="h-3 w-3" />
    </a>
  )
}

export function CloudflareDeployStep({
  databaseUrl,
  onDatabaseUrlChange,
  betterAuthSecret,
  onRegenerateAuthSecret,
  adminEmail,
  adminPassword,
  adminCredsValid,
  needsDatabaseUrl,
  needsAuthSecret,
  initialStatus = 'idle',
  onBack,
}: CloudflareDeployStepProps) {
  const [status, setStatus] = useState<Status>(initialStatus)
  const [error, setError] = useState<string | null>(null)
  const [cloudflareToken, setCloudflareToken] = useState('')
  const [githubToken, setGithubToken] = useState('')
  // Only asked for when the server can't work them out itself.
  const [needsAccountId, setNeedsAccountId] = useState(false)
  const [accountId, setAccountId] = useState('')
  const [needsGithubRepo, setNeedsGithubRepo] = useState(false)
  const [githubRepoOwner, setGithubRepoOwner] = useState('')
  const [githubRepoName, setGithubRepoName] = useState('')
  const [githubBranch, setGithubBranch] = useState('main')

  const isReady =
    adminCredsValid &&
    !!cloudflareToken.trim() &&
    (!needsDatabaseUrl || !!databaseUrl.trim()) &&
    (!needsAuthSecret || !!betterAuthSecret) &&
    (!needsAccountId || !!accountId.trim()) &&
    (!needsGithubRepo ||
      !githubToken.trim() ||
      (!!githubRepoOwner.trim() && !!githubRepoName.trim()))

  const handleConfigure = async () => {
    setStatus('submitting')
    setError(null)
    try {
      const res = await fetch('/api/setup/cloudflare-configure', {
        method: 'POST',
        // x-ari-request: same-origin proof for the CSRF gate.
        headers: { 'Content-Type': 'application/json', 'x-ari-request': '1' },
        body: JSON.stringify({
          cloudflareToken: cloudflareToken.trim(),
          ...(databaseUrl.trim() ? { databaseUrl: databaseUrl.trim() } : {}),
          ...(needsAuthSecret ? { betterAuthSecret } : {}),
          adminEmail,
          adminPassword,
          ...(needsAccountId ? { accountId: accountId.trim() } : {}),
          ...(githubToken.trim() ? { githubToken: githubToken.trim() } : {}),
          ...(githubToken.trim() && needsGithubRepo
            ? {
                githubRepoOwner: githubRepoOwner.trim(),
                githubRepoName: githubRepoName.trim(),
                githubBranch: githubBranch.trim() || 'main',
              }
            : {}),
        }),
      })
      const rawBody = await res.text()
      let data: Record<string, unknown> = {}
      try {
        data = rawBody ? JSON.parse(rawBody) : {}
      } catch {
        // non-JSON body (e.g. a proxy error page)
      }
      if (!res.ok || !data.success) {
        if (data.needsAccountId) setNeedsAccountId(true)
        if (data.needsGithubRepo) setNeedsGithubRepo(true)
        const details = Array.isArray(data.details) ? data.details : []
        const first = details[0] as { path?: string; message?: string } | undefined
        throw new Error(
          (first?.message ? `${first.path || 'value'}: ${first.message}` : null) ||
            (typeof data.error === 'string' ? data.error : null) ||
            rawBody.slice(0, 200) ||
            `HTTP ${res.status}`,
        )
      }
      setCloudflareToken('')
      setGithubToken('')
      sessionStorage.setItem(CLOUDFLARE_CONFIGURING_KEY, '1')
      setStatus('waiting')
    } catch (err) {
      setStatus('error')
      setError(err instanceof Error ? err.message : 'Failed to configure Cloudflare')
    }
  }

  // The old container keeps answering setupComplete:false until the Worker's
  // Durable Object restarts it with the new secrets; while it restarts the
  // Worker serves a 503 page (non-JSON) — both mean "keep waiting".
  // One request at a time: while the container restarts, the Durable Object
  // holds each request for up to its readiness wait, so a fixed interval
  // would pile requests up behind it. The next poll is scheduled only once
  // the previous one settles, and the deadline is checked against the clock.
  useEffect(() => {
    if (status !== 'waiting') return
    const deadline = Date.now() + RESTART_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    let cancelled = false
    const poll = async () => {
      const controller = new AbortController()
      const abort = setTimeout(() => controller.abort(), Math.max(0, deadline - Date.now()))
      try {
        const res = await fetch('/api/setup/status', {
          cache: 'no-store',
          signal: controller.signal,
        })
        const data = await res.json()
        if (cancelled) return
        if (data.setupComplete) {
          sessionStorage.removeItem(CLOUDFLARE_CONFIGURING_KEY)
          setStatus('complete')
          return
        }
      } catch {
        // container restarting (or this poll hit the deadline) — keep going
      } finally {
        clearTimeout(abort)
      }
      if (cancelled) return
      if (Date.now() >= deadline) {
        sessionStorage.removeItem(CLOUDFLARE_CONFIGURING_KEY)
        // NOT 'error': the secrets were saved; resubmitting can't help.
        setStatus('timeout')
        return
      }
      timer = setTimeout(poll, POLL_INTERVAL_MS)
    }
    timer = setTimeout(poll, POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [status])

  const showProgress = status === 'waiting' || status === 'complete' || status === 'timeout'

  return (
    <div>
      {/* Header section with gradient background */}
      <div
        className="border-b border-zinc-100"
        style={{
          padding: '25px',
          background: 'linear-gradient(to right, rgba(244, 244, 245, 0.5), transparent)',
        }}
      >
        <h2 className="text-2xl font-semibold text-zinc-900">Deploy</h2>
        <p className="mt-3 text-base text-black" style={{ lineHeight: '1.7' }}>
          You&apos;re running on Cloudflare. Your configuration will be stored securely as secrets
          on your ARI Worker, then ARI restarts itself so the new settings take effect.
        </p>
      </div>

      <div className="space-y-6" style={{ padding: '25px' }}>
        {showProgress ? (
          <div className="space-y-6">
            <div className="rounded-lg border border-blue-200 bg-blue-50 p-5 space-y-3">
              <h3 className="text-base font-semibold text-blue-900">
                {status === 'complete'
                  ? 'Setup complete'
                  : status === 'timeout'
                    ? 'Still restarting...'
                    : 'Finishing ARI installation...'}
              </h3>
              <div className="space-y-2 text-sm text-blue-800">
                <div className="flex items-center gap-2">
                  <Check className="w-4 h-4 text-green-600" />
                  Configuration saved to your Cloudflare Worker
                </div>
                <div className="flex items-center gap-2">
                  {status === 'complete' ? (
                    <Check className="w-4 h-4 text-green-600" />
                  ) : status === 'timeout' ? (
                    <AlertCircle className="w-4 h-4 text-blue-600" />
                  ) : (
                    <Loader2 className="w-4 h-4 animate-spin text-blue-600" />
                  )}
                  {status === 'complete'
                    ? 'ARI restarted with the new settings'
                    : status === 'timeout'
                      ? 'The restart is taking longer than usual'
                      : 'Waiting for ARI to restart with the new settings (usually 1–5 minutes)...'}
                </div>
              </div>
              {status === 'complete' ? (
                <p className="text-sm text-blue-800">
                  Sign in with the admin email and password you chose — your account and database
                  tables are created automatically on first sign-in.
                </p>
              ) : status === 'timeout' ? (
                <p className="text-sm text-blue-800">
                  Your configuration was saved — nothing needs to be resubmitted. Check your
                  Worker&apos;s logs in the{' '}
                  <a
                    href="https://dash.cloudflare.com/?to=/:account/workers-and-pages"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-medium underline hover:no-underline"
                  >
                    Cloudflare dashboard
                  </a>
                  , then reload this page.
                </p>
              ) : (
                <p className="text-sm text-blue-800">
                  Keep this tab open — you&apos;ll be able to sign in the moment ARI is back. If a
                  &ldquo;ARI is starting&rdquo; page appears meanwhile, that&apos;s expected.
                </p>
              )}
            </div>

            {status === 'complete' && (
              <Button
                onClick={() => {
                  // Clear any stale bootstrap cache from earlier visits.
                  sessionStorage.removeItem('ari:bootstrap')
                  window.location.href = '/sign-in'
                }}
                className="w-full rounded-lg bg-blue-600 hover:bg-blue-500 text-white"
              >
                Sign in to ARI
                <ArrowRight className="w-4 h-4 ml-2" />
              </Button>
            )}
          </div>
        ) : (
          <>
            {/* Step 1: Database */}
            <StepHeading number={1}>Database</StepHeading>
            {needsDatabaseUrl ? (
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <Label
                    htmlFor="cloudflare-database-url"
                    className="text-sm font-medium text-gray-900"
                  >
                    Postgres Connection String
                  </Label>
                  <Tooltip>
                    <TooltipTrigger>
                      <Info className="h-4 w-4 text-gray-400 hover:text-gray-600" />
                    </TooltipTrigger>
                    <TooltipContent>
                      <p className="text-xs max-w-xs">
                        Any hosted Postgres works — Neon, Supabase, Railway, RDS. Copy the
                        connection string from your provider&apos;s dashboard.
                      </p>
                    </TooltipContent>
                  </Tooltip>
                </div>
                <Input
                  id="cloudflare-database-url"
                  value={databaseUrl}
                  onChange={(e) => onDatabaseUrlChange(e.target.value)}
                  placeholder="postgresql://user:password@host:5432/postgres"
                  className="text-sm"
                  style={{ fontFamily: 'Geist Mono, monospace' }}
                />
                <p className="text-xs text-zinc-500">
                  Need a free Postgres database? Try{' '}
                  <ExternalA href="https://neon.tech">Neon</ExternalA> or{' '}
                  <ExternalA href="https://supabase.com">Supabase</ExternalA>. On Supabase, use the{' '}
                  <strong>Session pooler</strong> or direct connection string (port 5432) — not the
                  Transaction pooler (port 6543), which can&apos;t hold the lock ARI takes while
                  creating your admin account.
                </p>
              </div>
            ) : (
              <div className="flex items-center gap-2 text-sm text-gray-900">
                <Check className="w-4 h-4 text-green-500" />
                Database already configured on your Worker
              </div>
            )}

            {/* Step 2: Auth secret */}
            <StepHeading number={2}>Authentication Secret</StepHeading>
            {needsAuthSecret ? (
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <Label
                    htmlFor="cloudflare-auth-secret"
                    className="text-sm font-medium text-gray-900"
                  >
                    Auth Secret
                  </Label>
                  <Tooltip>
                    <TooltipTrigger>
                      <Info className="h-4 w-4 text-gray-400 hover:text-gray-600" />
                    </TooltipTrigger>
                    <TooltipContent>
                      <p className="text-xs max-w-xs">
                        Used to sign authentication sessions and encrypt stored API keys. Generated
                        for you — it&apos;s saved as a Worker secret, which can&apos;t be read back.
                      </p>
                    </TooltipContent>
                  </Tooltip>
                </div>
                <div className="flex gap-2">
                  <Input
                    id="cloudflare-auth-secret"
                    value={betterAuthSecret}
                    placeholder="Generating..."
                    className="text-sm flex-1"
                    style={{ fontFamily: 'Geist Mono, monospace' }}
                    readOnly
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={onRegenerateAuthSecret}
                    className="border-zinc-200"
                  >
                    Regenerate
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-2 text-sm text-gray-900">
                <Check className="w-4 h-4 text-green-500" />
                Auth secret already configured on your Worker
              </div>
            )}

            {/* Step 3: Cloudflare API token */}
            <StepHeading number={3}>Cloudflare API Token</StepHeading>
            <div className="space-y-2">
              <Label htmlFor="cloudflare-token" className="text-sm font-medium text-gray-900">
                API Token
              </Label>
              <Input
                id="cloudflare-token"
                type="password"
                value={cloudflareToken}
                onChange={(e) => setCloudflareToken(e.target.value)}
                placeholder="Paste your Cloudflare API token"
                className="text-sm"
                autoComplete="off"
              />
              <p className="text-xs text-zinc-500">
                Create a <strong>user</strong> API token at{' '}
                <ExternalA href="https://dash.cloudflare.com/profile/api-tokens">
                  dash.cloudflare.com/profile/api-tokens
                </ExternalA>{' '}
                (not an account token) with these permissions on the account that runs ARI:{' '}
                <strong>Workers Scripts: Edit</strong>, <strong>Account Settings: Read</strong> and{' '}
                <strong>Workers CI: Read</strong>. ARI uses it once — to save your configuration —
                and never stores it. You can delete the token afterwards.
              </p>
            </div>

            {needsAccountId && (
              <div className="space-y-2">
                <Label
                  htmlFor="cloudflare-account-id"
                  className="text-sm font-medium text-gray-900"
                >
                  Account ID
                </Label>
                <Input
                  id="cloudflare-account-id"
                  value={accountId}
                  onChange={(e) => setAccountId(e.target.value)}
                  placeholder="32-character account ID"
                  className="text-sm"
                  style={{ fontFamily: 'Geist Mono, monospace' }}
                />
                <p className="text-xs text-zinc-500">
                  Shown on the Workers &amp; Pages overview in the Cloudflare dashboard, and in the
                  dashboard&apos;s address bar.
                </p>
              </div>
            )}

            {/* Step 4: GitHub token (optional — enables module installs) */}
            <StepHeading number={4}>
              GitHub Token <span className="text-sm font-normal text-zinc-500">(optional)</span>
            </StepHeading>
            <div className="space-y-2">
              <Label
                htmlFor="cloudflare-github-token"
                className="text-sm font-medium text-gray-900"
              >
                GitHub Token
              </Label>
              <Input
                id="cloudflare-github-token"
                type="password"
                value={githubToken}
                onChange={(e) => setGithubToken(e.target.value)}
                placeholder="Paste a GitHub token (optional)"
                className="text-sm"
                autoComplete="off"
              />
              <p className="text-xs text-zinc-500">
                Lets you install new modules from the Modules page. A Cloudflare container&apos;s
                disk is wiped on every restart, so ARI installs modules by committing them to the
                GitHub repository Cloudflare deploys from — Cloudflare then rebuilds ARI with them.
                Create a fine-grained token at{' '}
                <ExternalA href="https://github.com/settings/personal-access-tokens/new">
                  github.com/settings/personal-access-tokens
                </ExternalA>{' '}
                scoped to your ARI repository with &quot;Contents: Read and write&quot; permission.
              </p>
            </div>

            {needsGithubRepo && githubToken.trim() && (
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-2">
                  <Label
                    htmlFor="cloudflare-github-owner"
                    className="text-sm font-medium text-gray-900"
                  >
                    Repository Owner
                  </Label>
                  <Input
                    id="cloudflare-github-owner"
                    value={githubRepoOwner}
                    onChange={(e) => setGithubRepoOwner(e.target.value)}
                    placeholder="your-github-name"
                    className="text-sm"
                  />
                </div>
                <div className="space-y-2">
                  <Label
                    htmlFor="cloudflare-github-repo"
                    className="text-sm font-medium text-gray-900"
                  >
                    Repository Name
                  </Label>
                  <Input
                    id="cloudflare-github-repo"
                    value={githubRepoName}
                    onChange={(e) => setGithubRepoName(e.target.value)}
                    placeholder="ari"
                    className="text-sm"
                  />
                </div>
                <div className="space-y-2">
                  <Label
                    htmlFor="cloudflare-github-branch"
                    className="text-sm font-medium text-gray-900"
                  >
                    Branch
                  </Label>
                  <Input
                    id="cloudflare-github-branch"
                    value={githubBranch}
                    onChange={(e) => setGithubBranch(e.target.value)}
                    placeholder="main"
                    className="text-sm"
                  />
                </div>
              </div>
            )}

            {status === 'error' && error && (
              <Alert className="bg-red-50 border-red-200">
                <AlertCircle className="w-4 h-4 text-red-600" />
                <AlertTitle className="text-red-800">Setup failed</AlertTitle>
                <AlertDescription className="text-red-700">{error}</AlertDescription>
              </Alert>
            )}

            <Button
              onClick={handleConfigure}
              disabled={!isReady || status === 'submitting'}
              className="w-full rounded-lg bg-green-600 hover:bg-green-700 text-white"
            >
              {status === 'submitting' ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                  Saving configuration...
                </>
              ) : status === 'error' ? (
                <>Try Again</>
              ) : (
                <>
                  <Save className="w-4 h-4 mr-2" />
                  Configure &amp; Restart
                </>
              )}
            </Button>
          </>
        )}

        {!showProgress && (
          <div className="mt-8 flex items-center justify-between border-t border-zinc-200 pt-6">
            <button
              onClick={onBack}
              className="inline-flex items-center justify-center px-4 py-2 text-base font-medium text-zinc-900 bg-white border border-zinc-200 hover:bg-zinc-50 transition-colors"
              style={{ borderRadius: '6px' }}
            >
              Back
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
