import { NextRequest, NextResponse } from "next/server"
import { writeFile, copyFile } from "fs/promises"
import path from "path"
import { requireAdminIfUsersExist } from "@/lib/auth-helpers"
import { isCloudflare, isVercel } from "@/lib/deployment"
import { checkRateLimit, getClientIp, isSameOriginRequest } from "@/lib/modules/public-route-security"
import { welcomeEnvSaveRequestSchema, flattenZodErrors } from "@/lib/validation"
import { buildWelcomeEnvFile, readEnvFile, readEnvFilesBelowLocal } from "@/lib/env-file-server"
import { SaveEnvSuccessSchema } from "@/lib/openapi/app-schemas"
import { registry } from "@/lib/openapi/registry"
import { ErrorResponseSchema } from "@/lib/openapi/common"

// Public during setup — guarded below by user-count check
export const isPublic = true

registry.registerPath({
  method: 'post',
  path: '/api/download-env',
  operationId: 'downloadEnv',
  summary: 'Write .env.local from the /welcome setup wizard. Public during setup; auth-gated once a user exists.',
  tags: ['app'],
  responses: {
    200: { description: 'Wrote .env.local successfully', content: { 'application/json': { schema: SaveEnvSuccessSchema } } },
    400: { description: 'Invalid input', content: { 'application/json': { schema: ErrorResponseSchema } } },
    403: { description: 'Cross-origin rejected', content: { 'application/json': { schema: ErrorResponseSchema } } },
    429: { description: 'Rate limit exceeded', content: { 'application/json': { schema: ErrorResponseSchema } } },
  },
})

export async function POST(request: NextRequest) {
  // Vercel's filesystem is read-only — config is saved to the project's env
  // vars via /api/setup/vercel-configure instead.
  if (isVercel()) {
    return NextResponse.json(
      { error: "This deployment stores configuration in Vercel environment variables, not .env.local. Use the Vercel setup step in the welcome wizard." },
      { status: 400 }
    )
  }
  // Cloudflare Containers have an ephemeral disk — config is saved to the
  // Worker's secrets via /api/setup/cloudflare-configure instead.
  if (isCloudflare()) {
    return NextResponse.json(
      { error: "This deployment stores configuration in Cloudflare Worker secrets, not .env.local. Use the Cloudflare setup step in the welcome wizard." },
      { status: 400 }
    )
  }

  if (!checkRateLimit(`download-env:${getClientIp(request)}`, 3)) {
    return NextResponse.json(
      { error: "Rate limit exceeded. Please try again later." },
      { status: 429 }
    )
  }

  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "Cross-origin request rejected" }, { status: 403 })
  }

  const denied = await requireAdminIfUsersExist(request.headers)
  if (denied) return denied

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }

  const parsed = welcomeEnvSaveRequestSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: flattenZodErrors(parsed.error) },
      { status: 400 }
    )
  }

  const { localSupabaseDetected: _, dbMode, ...fields } = parsed.data

  const projectDir = process.cwd()
  const envPath = path.join(projectDir, ".env.local")

  // An existing file is updated in place, after a backup: its other settings,
  // its BETTER_AUTH_SECRET and its DATABASE_URL (unless a new one was typed
  // or the database mode changed) are kept. Only a missing file is written from the template, without a
  // secret or database URL that ARI already has from elsewhere (e.g. .env).
  let existing: string | null
  let hidden: Record<string, string>
  try {
    existing = await readEnvFile(envPath)
    hidden = await readEnvFilesBelowLocal(projectDir)
  } catch {
    return NextResponse.json(
      { error: "Could not read .env.local, so nothing was changed" },
      { status: 500 }
    )
  }

  const content = buildWelcomeEnvFile(existing, fields, {
    dbMode,
    sources: { hidden, env: process.env },
  })

  let backupPath: string | null = null
  if (existing !== null) {
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-")
    backupPath = path.join(projectDir, `.env.local-backup-${timestamp}`)
    try {
      await copyFile(envPath, backupPath)
    } catch {
      return NextResponse.json(
        { error: "Could not back up .env.local, so it was left unchanged" },
        { status: 500 }
      )
    }
  }

  try {
    await writeFile(envPath, content, { encoding: "utf-8", mode: 0o600 })
  } catch {
    return NextResponse.json(
      {
        error: backupPath
          ? `Could not write .env.local. Your previous file is backed up at ${backupPath}`
          : "Could not write .env.local",
      },
      { status: 500 }
    )
  }

  return NextResponse.json({ success: true, path: envPath })
}
