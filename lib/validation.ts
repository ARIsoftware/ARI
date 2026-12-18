// Shared validation schemas — core app only (welcome, settings, user-preferences).
// Module-specific validation lives inside each module's own lib/validation.ts.
import { z } from 'zod'
import { canWriteEnvValue } from '@/lib/env-file'

// ─── Welcome / Profile shared schemas ────────────────────────────────────
// Used by /welcome (account + personal tabs), /settings (workspace identity),
// /api/user-preferences, /api/download-env, /api/setup/vercel-configure.

// What any .env.local value must meet. A newline would inject a new env var
// into the file. Every other character (quotes, $, backticks, unicode) is
// written so that ARI reads it back unchanged (formatEnvValue in
// lib/env-file.ts), except in the rare mix canWriteEnvValue() refuses.
const ENV_SAFE_VALUE_RE = /^[^\x00\r\n]*$/
const envSafeMessage = 'Cannot contain newlines or null bytes'
const envWritableMessage =
  "This mix of quotes (' \" `), backslashes, # and spaces can't be saved. Change one of these characters."
const envSafe = (schema: z.ZodString) =>
  schema.regex(ENV_SAFE_VALUE_RE, envSafeMessage).refine(canWriteEnvValue, envWritableMessage)

export const welcomeEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .email('Invalid email address')
  .max(254, 'Email too long (max 254 characters)')

// 18-char min matches Better Auth's configured minLength; 256-char max
// prevents argon2 DoS. Not trimmed: spaces at either end are part of the
// password. Otherwise only the env-file rules above apply; all other
// printable chars (`<`, `>`, `"`, `$`, emoji, etc.) are accepted.
export const adminPasswordSchema = envSafe(
  z
    .string()
    .min(18, 'Password must be at least 18 characters')
    .max(256, 'Password too long (max 256 characters)'),
)

// Reject `<`, `>`, and control chars so stored names/titles/etc. are always
// safe to render and the DB stays clean.
const SAFE_TEXT_RE = /^[^<>\x00-\x1F\x7F]*$/
export const safeText = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `Too long (max ${max} characters)`)
    .regex(SAFE_TEXT_RE, 'Contains invalid characters (< > or control chars)')

// Blocks `javascript:` / `data:` so a stored URL can never become an XSS
// vector if it's later rendered as a link.
export const httpUrlSchema = z
  .string()
  .trim()
  .max(500, 'URL too long (max 500 characters)')
  .url('Invalid URL')
  .regex(/^https?:\/\//i, 'URL must start with http:// or https://')

export const envSafeString = (max = 5000) =>
  envSafe(z.string().trim().max(max, `Too long (max ${max} characters)`))

// Single source of truth for the user-preferences profile fields. Consumed by
// /welcome, /settings, and /api/user-preferences — all three stay in lockstep.
export const profileFieldSchemas = {
  name: safeText(255),
  email: welcomeEmailSchema,
  title: safeText(255),
  company_name: safeText(255),
  country: safeText(100),
  city: safeText(100),
  linkedin_url: httpUrlSchema,
} as const
export type ProfileFieldName = keyof typeof profileFieldSchemas

// Coerce empty/whitespace strings to null so the UI can clear a field and the
// server doesn't have to distinguish "never set" from "set to empty string".
export const emptyToNull = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
    schema.nullable().optional(),
  )

// Env values the /welcome wizard writes.
export const welcomeEnvFieldsSchema = z.object({
  betterAuthSecret: envSafeString(200).optional(),
  databaseUrl: envSafeString(2000).optional(),
  supabaseUrl: envSafeString(500).optional(),
  supabaseAnonKey: envSafeString(5000).optional(),
  supabaseSecretKey: envSafeString(5000).optional(),
  adminEmail: welcomeEmailSchema.optional(),
  adminPassword: adminPasswordSchema.optional(),
  resendApiKey: envSafeString(200).optional(),
  resendWebhookSecret: envSafeString(500).optional(),
})
export type WelcomeEnvFieldsInput = z.infer<typeof welcomeEnvFieldsSchema>

export const welcomeEnvSaveRequestSchema = welcomeEnvFieldsSchema.extend({
  localSupabaseDetected: z.boolean().optional(), // backward compat
  dbMode: z.enum(['postgres', 'supabaselocal', 'supabasecloud']).optional(),
})

// Body for /api/setup/vercel-configure — the Vercel branch of the /welcome
// wizard. The token is used once server-side and never stored or logged.
export const vercelConfigureRequestSchema = z.object({
  vercelToken: envSafeString(300).min(1, 'Vercel access token is required'),
  databaseUrl: envSafeString(2000).optional(),
  betterAuthSecret: envSafeString(200).optional(),
  githubToken: envSafeString(300).optional(),
  adminEmail: welcomeEmailSchema,
  adminPassword: adminPasswordSchema,
})

const githubNameSchema = z
  .string()
  .trim()
  .max(100)
  .regex(/^[A-Za-z0-9._-]+$/, 'Use only letters, numbers, ".", "_" and "-"')

/**
 * A branch name typed into the setup wizard. It is saved as GITHUB_BRANCH and
 * becomes part of GitHub API paths (`/git/refs/heads/<branch>`), so besides
 * the allowed characters it follows git's ref rules that matter in a path:
 * no `..`, no empty or dot-led segments (so no leading, trailing or double
 * slash) and no `.lock` or `.` ending.
 */
export const githubBranchSchema = z
  .string()
  .trim()
  .max(255)
  .regex(/^[A-Za-z0-9._/-]+$/, 'Invalid branch name')
  .refine(
    (branch) =>
      !branch.includes('..') &&
      !branch.endsWith('.') &&
      branch
        .split('/')
        .every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock')),
    'Invalid branch name',
  )

// Body for /api/setup/cloudflare-configure — the Cloudflare Containers branch
// of the /welcome wizard. The API token is used once server-side and never
// stored or logged. accountId is only sent when the token can't list the
// account that runs ARI; the GitHub repo fields only when Workers Builds
// can't report the repository.
export const cloudflareConfigureRequestSchema = z.object({
  cloudflareToken: envSafeString(300).min(1, 'Cloudflare API token is required'),
  databaseUrl: envSafeString(2000).optional(),
  betterAuthSecret: envSafeString(200).optional(),
  adminEmail: welcomeEmailSchema,
  adminPassword: adminPasswordSchema,
  accountId: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{32}$/i, 'Cloudflare account IDs are 32 hexadecimal characters')
    .optional(),
  githubToken: envSafeString(300).optional(),
  githubRepoOwner: githubNameSchema.optional(),
  githubRepoName: githubNameSchema.optional(),
  githubBranch: githubBranchSchema.optional(),
})

// Return the first validation error message from a Zod schema, or null if the
// value is valid. Used by forms that want inline per-field error text.
export function firstZodError(schema: z.ZodTypeAny, value: unknown): string | null {
  const result = schema.safeParse(value)
  if (result.success) return null
  return result.error.issues[0]?.message ?? 'Invalid value'
}

// Flatten a ZodError into the compact shape that clients render
// ({ path: 'field.name', message: '...' }[]). Keeps bytes small and
// decouples callers from the full Zod error schema.
export function flattenZodErrors(error: z.ZodError): Array<{ path: string; message: string }> {
  return error.issues.map((e) => ({ path: e.path.join('.'), message: e.message }))
}
