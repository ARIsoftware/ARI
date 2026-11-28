import { hasSessionCookie, hasApiKeyHeader } from "@/lib/auth-middleware"
import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'
// Import the generated module manifest to get public routes
// This is regenerated on build/dev via generate-module-registry script
import moduleManifest from '@/lib/generated/module-manifest.json'
import { isSetupComplete } from '@/lib/env-registry'

const isDev = process.env.NODE_ENV !== 'production'

// Content Security Policy — computed once at startup
const cspHeader = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ''} https://js.pusher.com https://stats.pusher.com https://sockjs-us3.pusher.com https://www.youtube.com https://youtube.com`,
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: https: blob:",
  "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://js.pusher.com https://sockjs-us3.pusher.com wss://ws-us3.pusher.com",
  "frame-src 'self' https://www.youtube.com https://youtube.com",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  // blob: for synthesized TTS audio (e.g. Today's Brief read-aloud); the Google
  // Storage host serves ElevenLabs' premade voice preview clips; data: for
  // small embedded UI sound effects (e.g. the Tasks module's tactile clips).
  "media-src 'self' blob: data: https://storage.googleapis.com"
].join("; ")

/** Apply all security headers to any response (redirects, errors, etc.) */
function withSecurityHeaders(res: NextResponse): NextResponse {
  res.headers.set("X-Robots-Tag", "noindex, nofollow")
  res.headers.set("Content-Security-Policy", cspHeader)
  res.headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload")
  res.headers.set("X-Frame-Options", "DENY")
  res.headers.set("X-Content-Type-Options", "nosniff")
  res.headers.set("X-XSS-Protection", "1; mode=block")
  res.headers.set("Referrer-Policy", "strict-origin-when-cross-origin")
  res.headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
  return res
}

const protectedRoutes = [
  "/",
  "/tasks",
  "/dashboard",
  "/daily-fitness",
  "/add-fitness",
  "/edit-fitness",
  "/northstar",
  "/major-projects",
  "/contacts",
  "/hyrox",
  "/shipments",
  "/motivation",
  "/assist",
  "/backups",
  "/tests",
  "/settings",
  "/modules",
  "/profile",
  "/logs",
  "/health",
  "/api-docs",
  "/api" // All API routes require authentication (defense-in-depth)
]

// Static public routes that the manifest cannot describe:
//   /sign-in, /auth, /database-error — UI pages (not API routes)
//   /api/auth — Better Auth's catch-all (owned by Better Auth, can't be tagged)
const staticPublicRoutes = ["/sign-in", "/auth", "/api/auth", "/database-error", "/welcome", "/setup-error", "/robots.txt", "/manifest.json"]

// All other public API routes are sourced from the manifest. Both module
// routes (declared in module.json) and core routes (declared via
// `export const isPublic = true`) flow through manifest.publicRoutes — see
// scripts/generate-module-registry.js.
const modulePublicRoutes: string[] = (moduleManifest.publicRoutes || []).map(
  (route: { fullPath: string }) => route.fullPath
)

const publicRoutes = [...staticPublicRoutes, ...modulePublicRoutes]

export async function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl

  // Block the sign-up endpoint UNCONDITIONALLY — only the server-side
  // bootstrap may create accounts. This MUST run before the setup-mode
  // branch below: that branch allowlists all of /api/auth and returns early,
  // and an instance in setup mode with a reachable database (DATABASE_URL
  // set, BETTER_AUTH_SECRET missing) would otherwise let an anonymous caller
  // claim the first account — which setup.sql's boot-time backfill then
  // promotes to admin.
  if (pathname.startsWith('/api/auth/sign-up')) {
    return withSecurityHeaders(new NextResponse(JSON.stringify({ error: 'Sign-up is disabled' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    }))
  }

  // SETUP MODE: If required config is missing, redirect to welcome wizard
  // Only allow /welcome, the setup APIs, and /api/auth (for post-setup login)
  if (!isSetupComplete()) {
    const setupApiRoutes = [
      "/api/download-env",
      "/api/setup/status",
      "/api/setup/vercel-configure",
      "/api/setup/cloudflare-configure",
    ]
    const isSetupAllowed = pathname === "/welcome" ||
                           pathname.startsWith("/welcome/") ||
                           pathname === "/setup-error" ||
                           pathname.startsWith("/api/auth") ||
                           setupApiRoutes.includes(pathname)

    if (!isSetupAllowed) {
      return withSecurityHeaders(NextResponse.redirect(new URL("/welcome", req.url)))
    }

    return withSecurityHeaders(NextResponse.next({ request: req }))
  }

  // NOTE: ARI intentionally does not implement IP allowlisting here. Request
  // headers (X-Forwarded-For, etc.) are client-controlled and trivially spoofed
  // or omitted, so any proxy-level IP check can be bypassed and only
  // creates false confidence. Restrict access at the network edge instead —
  // see docs/SECURITY.md.

  // NORMAL MODE: Setup complete, existing auth logic below
  const response = withSecurityHeaders(NextResponse.next({ request: req }))

  // Allow public routes without any auth checks
  if (publicRoutes.some(route => pathname.startsWith(route))) {
    return response
  }

  // Check authentication for protected routes
  const isProtectedRoute = protectedRoutes.some(route => pathname.startsWith(route))

  if (isProtectedRoute) {
    // Quick check: does a session cookie exist?
    // Full session validation happens in API routes/server components
    const hasSession = hasSessionCookie(req.cookies)

    if (!hasSession) {
      // For API routes, check for API key header as alternative auth.
      // Match `/api/` (with trailing slash) so other top-level pages whose
      // name happens to start with "api" (e.g. /api-docs) are treated as
      // page routes and redirected to /sign-in instead of getting JSON 401.
      if (pathname.startsWith('/api/')) {
        if (hasApiKeyHeader(req.headers)) {
          // Format looks valid — let request through for full validation
          // in getAuthenticatedUser()
          return response
        }
        // No session cookie and no valid API key header
        return withSecurityHeaders(NextResponse.json(
          { error: 'Unauthorized' },
          { status: 401 }
        ))
      }
      // For page routes, redirect to sign-in
      return withSecurityHeaders(NextResponse.redirect(new URL('/sign-in', req.url)))
    }

    // Session cookie exists - allow request to proceed
    // Full validation will happen in the actual route/API
    // Note: Feature flag checking removed for now - can be re-added via API call
  }

  return response
}

export const config = {
  matcher: [
    // Skip Next.js internals and all static files, unless found in search params
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    // Always run for API routes
    "/(api|trpc)(.*)",
  ]
}
