/**
 * The public origin (scheme + host) browsers reach ARI on, for building
 * absolute redirect URLs in route handlers.
 *
 * `request.nextUrl.origin` is only right where the platform makes it right:
 * on Vercel, Next trusts the Host header. Under `next start` (a local install,
 * or the Cloudflare container) it is the server's bind address —
 * `http://localhost:3000` or `http://0.0.0.0:3000` — never the public URL, so
 * a redirect built from it sends a browser on Cloudflare to a dead address.
 * There the configured app URL (BETTER_AUTH_URL, written by the setup
 * wizard) is authoritative.
 */

import { isVercel } from '@/lib/deployment'

/**
 * The app's configured public URL: BETTER_AUTH_URL, else NEXT_PUBLIC_APP_URL.
 * Better Auth's baseURL (lib/auth.ts) uses this same precedence, so redirects
 * built here always point where sessions and OAuth callbacks live.
 */
export function getConfiguredAppUrl(): string | undefined {
  return process.env.BETTER_AUTH_URL || process.env.NEXT_PUBLIC_APP_URL || undefined
}

export function getPublicOrigin(request: { nextUrl: { origin: string } }): string {
  // Vercel: unchanged behaviour — the request origin is the public one, and
  // it stays correct on preview deployments, which share production's
  // BETTER_AUTH_URL.
  if (isVercel()) return request.nextUrl.origin

  const configured = getConfiguredAppUrl()
  if (configured) {
    try {
      return new URL(configured).origin
    } catch {
      // Malformed value — fall through to the request's own origin.
    }
  }
  return request.nextUrl.origin
}
