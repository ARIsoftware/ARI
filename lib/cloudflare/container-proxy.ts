/**
 * Request and environment plumbing for ARI on Cloudflare Containers.
 *
 * Runs inside the Worker / Durable Object in front of the container
 * (cloudflare/worker.ts), not inside ARI itself, so it may only use Web
 * platform APIs (Request, Headers, crypto.subtle) — no Node built-ins and no
 * `@/` imports. It lives in lib/ so it is unit-tested under the coverage
 * ratchet like the rest of ARI's logic.
 *
 * "Cloudflare" here means Cloudflare Containers, not the Cloudflare Quick
 * Tunnel used by `./ari start --tunnel` (lib/auth-origins.ts).
 */

/**
 * Worker vars that configure the Worker itself and are not passed to ARI.
 * ARI_CONTAINER_INSTANCE still restarts the container when it changes: it is
 * part of containerConfigHash().
 */
const WORKER_ONLY_VARS = new Set(['ARI_CONTAINER_INSTANCE'])

/**
 * Instance types accepted by `ctx.container.start({ instance })` under the
 * `durable_object` scheduling policy (workerd VALID_CONTAINER_INSTANCE_TYPES).
 */
export const CONTAINER_INSTANCE_TYPES = [
  'lite',
  'basic',
  'standard-1',
  'standard-2',
  'standard-3',
  'standard-4',
] as const

export type ContainerInstanceType = (typeof CONTAINER_INSTANCE_TYPES)[number]

/** Smallest size that runs ARI (1/4 vCPU, 1 GiB); `lite` (256 MiB) is too small. */
export const DEFAULT_CONTAINER_INSTANCE: ContainerInstanceType = 'basic'

/** ARI_CONTAINER_INSTANCE from wrangler.jsonc, falling back to the default for anything unknown. */
export function resolveInstanceType(value: unknown): ContainerInstanceType {
  return (CONTAINER_INSTANCE_TYPES as readonly unknown[]).includes(value)
    ? (value as ContainerInstanceType)
    : DEFAULT_CONTAINER_INSTANCE
}

/**
 * The environment ARI's process starts with: every string-valued Worker
 * binding (wrangler `vars` and secrets — DO namespaces and other bindings are
 * objects and are dropped), plus ARI_DEPLOYMENT_TARGET=cloudflare so
 * lib/deployment.ts always detects this target even if the var was edited.
 */
export function buildContainerEnv(workerEnv: Record<string, unknown>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(workerEnv)) {
    if (typeof value === 'string' && !WORKER_ONLY_VARS.has(key)) env[key] = value
  }
  env.ARI_DEPLOYMENT_TARGET = 'cloudflare'
  return env
}

/**
 * Stable fingerprint of what a container was started with: its environment
 * and its instance size. The Durable Object stores the hash of the running
 * container; a different hash means a secret, var or ARI_CONTAINER_INSTANCE
 * changed since, so the container must restart to pick it up (a running
 * process keeps its startup environment and size).
 */
export async function containerConfigHash(
  env: Record<string, string>,
  instance: ContainerInstanceType,
): Promise<string> {
  const canonical = JSON.stringify({
    instance,
    env: Object.keys(env)
      .sort()
      .map((key) => [key, env[key]]),
  })
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Turn the browser's request into the request ARI receives.
 *
 * - Only the protocol changes (HTTPS to a container is unsupported). The host
 *   stays public: workerd sets the Host header from the URL, so Next.js sees
 *   the real hostname.
 * - X-Forwarded-Host / X-Forwarded-Proto describe the public URL (Server
 *   Actions compare Origin against X-Forwarded-Host).
 * - X-Real-IP and X-Forwarded-For are OVERWRITTEN with CF-Connecting-IP, the
 *   client address Cloudflare's edge determined. workerd passes every other
 *   header through unchanged, so a client-sent X-Forwarded-For would
 *   otherwise reach ARI, whose rate limits trust these headers on this target
 *   (lib/modules/public-route-security.ts getClientIp). Without
 *   CF-Connecting-IP both are removed rather than trusted.
 * - Redirects are never followed here; ARI's 3xx responses go to the browser.
 */
export function buildForwardRequest(request: Request): Request {
  const publicUrl = new URL(request.url)
  const target = new URL(publicUrl)
  target.protocol = 'http:'

  const forwarded = new Request(new Request(target.toString(), request), { redirect: 'manual' })
  const headers = forwarded.headers
  headers.set('x-forwarded-host', publicUrl.host)
  headers.set('x-forwarded-proto', publicUrl.protocol.replace(':', ''))

  const clientIp = request.headers.get('cf-connecting-ip')?.trim()
  if (clientIp) {
    headers.set('x-real-ip', clientIp)
    headers.set('x-forwarded-for', clientIp)
  } else {
    headers.delete('x-real-ip')
    headers.delete('x-forwarded-for')
  }
  return forwarded
}

/** Page shown when the container can't be started or never became ready. */
export function containerUnavailableResponse(detail: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="15">
<title>ARI is starting</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: system-ui, sans-serif; max-width: 36rem; margin: 15vh auto; padding: 0 1rem; line-height: 1.5; }
  code { font-size: 0.9em; }
</style>
</head>
<body>
<h1>ARI is starting</h1>
<p>The ARI container didn't answer yet. This page retries automatically every 15 seconds.</p>
<p>If it keeps appearing, check in the Cloudflare dashboard that the account is on the
<strong>Workers Paid</strong> plan (required for Containers) and look at the Worker's logs.</p>
<p><small>${escapeHtml(detail)}</small></p>
</body>
</html>`
  return new Response(html, {
    status: 503,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'retry-after': '15',
    },
  })
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
