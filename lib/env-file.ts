// Shared .env.local helpers — server writes and client preview both render
// through these so the output stays identical. Callers SHOULD still reject
// values containing `\r`, `\n`, or `\x00` for a clean error message, but
// `formatEnvValue` is the choke point: it strips those bytes itself, so a
// caller that forgets validation can never emit a value that injects an
// extra line into the file (line-oriented consumers like the ari CLI or
// --env-file loaders would ingest an injected `KEY=...` line as real).

import type { DbMode } from '@/lib/db/mode'

// The ways of writing a value that Next.js reads back unchanged. It loads env
// files with dotenv, which keeps text in quotes as it is, except that a
// backslash before the closing quote escapes it and double quotes turn \n and
// \r into line breaks. Without quotes ("") it reads the rest of the line up to
// a #, trimmed, and a value starting with a quote would be read as quoted.
const ENV_QUOTES = ["'", "`", '"', ""]

function readsBackAs(value: string, quote: string): boolean {
  if (quote === "") return !/^['"`\s]|\s$|#/.test(value)
  return (
    !value.includes(quote) &&
    !value.endsWith("\\") &&
    (quote !== '"' || !/\\[nr]/.test(value))
  )
}

// Whether formatEnvValue can write `value` so that ARI reads it back
// unchanged. Not with a line break or NUL, and not when no quote fits (the
// value ends in a backslash, or has ' and ` and also " or \n or \r) while the
// value also has a #, starts with a quote or whitespace, or ends with
// whitespace.
export function canWriteEnvValue(value: string): boolean {
  return !/[\x00\r\n]/.test(value) && ENV_QUOTES.some((quote) => readsBackAs(value, quote))
}

// Letters, digits and `_-./:@` are written bare; any other value goes in the
// first of ENV_QUOTES it reads back from, with every `$` written `\$`:
// Next.js replaces `$NAME` and `${NAME}` with other variables (dotenv-expand),
// and `\$` is the one escape it reads. Control bytes that would break the
// line-oriented format are stripped, not escaped — this module is also
// imported client-side for the live preview, so it must sanitize rather than
// throw. Validation keeps values canWriteEnvValue() refuses from being saved.
export function formatEnvValue(value: string): string {
  const sanitized = value.replace(/[\x00\r\n]/g, "")
  if (/^[A-Za-z0-9_\-./:@]*$/.test(sanitized)) return sanitized
  const quote = ENV_QUOTES.find((q) => readsBackAs(sanitized, q)) ?? ""
  return `${quote}${sanitized.replace(/\$/g, "\\$")}${quote}`
}

// Upsert KEY=VALUE pairs in a dotenv-format string. null value removes the key.
export function upsertEnvVars(
  source: string,
  updates: Record<string, string | null>,
): string {
  const lines = source.split(/\r?\n/)
  const seen = new Set<string>()

  const result: string[] = []
  for (const line of lines) {
    // dotenv also accepts an `export ` prefix; such a line is updated in place.
    const match = line.match(/^\s*(export\s+)?([A-Z_][A-Z0-9_]*)\s*=/)
    if (match && Object.prototype.hasOwnProperty.call(updates, match[2])) {
      const key = match[2]
      seen.add(key)
      const nextValue = updates[key]
      if (nextValue === null) {
        continue
      }
      result.push(`${match[1] ? "export " : ""}${key}=${formatEnvValue(nextValue)}`)
      continue
    }
    result.push(line)
  }

  const appended: string[] = []
  for (const [key, value] of Object.entries(updates)) {
    if (seen.has(key) || value === null) continue
    appended.push(`${key}=${formatEnvValue(value)}`)
  }

  if (appended.length > 0) {
    while (result.length > 0 && result[result.length - 1].trim() === "") {
      result.pop()
    }
    if (result.length > 0) {
      result.push("")
    }
    result.push(...appended)
  }

  let output = result.join("\n")
  if (!output.endsWith("\n")) output += "\n"
  return output
}

// What the /welcome Save step must not overwrite, as computed server-side by
// existingEnvOf() in lib/env-file-server.ts (booleans only, never values).
export interface ExistingEnv {
  // .env.local exists: Save updates it in place instead of writing a new file.
  file: boolean
  // An env file (.env.local, or one it takes precedence over, like .env)
  // holds a non-empty BETTER_AUTH_SECRET. It is never replaced.
  betterAuthSecret: boolean
  // No env file holds a secret, but the running server has one (set in the
  // shell, or removed from its file since ARI started). Save writes that
  // secret into .env.local, so ARI still has it after a restart.
  runningSecret: boolean
  // An env file (.env.local, or one it takes precedence over, like .env)
  // holds a non-empty DATABASE_URL. See keepsDatabaseUrl().
  databaseUrl: boolean
  // The database mode those env files are set up for.
  dbMode: DbMode
}

export const DEFAULT_POSTGRES_URL = "postgresql://localhost:5432/ari"

const DATABASE_URL_KEPT_COMMENT =
  "# DATABASE_URL is already set elsewhere (e.g. .env) and is kept there."

// Shown instead of the secret ARI is running with: the browser never gets it.
export const RUNNING_SECRET_COMMENT =
  "# BETTER_AUTH_SECRET: Save writes the secret ARI is running with (not shown here)."

// Whether Save keeps ARI's existing DATABASE_URL: only one the user did not
// replace, and only for the database mode it was set up for. After a switch
// it would point at the wrong database, so Local PostgreSQL gets the default
// local URL and Supabase Cloud needs one typed in (local Supabase takes its
// URL from .env.supabase.local either way).
export function keepsDatabaseUrl(
  existing: ExistingEnv | null | undefined,
  dbMode: DbMode | undefined,
): boolean {
  return !!existing?.databaseUrl && (dbMode === undefined || existing.dbMode === dbMode)
}

// The keys /welcome sets in an .env.local that already exists, for
// upsertEnvVars; every other line of the file is kept. An existing
// BETTER_AUTH_SECRET is never replaced: it keys the encryption of stored API
// keys (lib/crypto.ts), so a new one would make them unreadable. An existing
// DATABASE_URL is replaced only by one the user typed in or by a switch of
// database mode (keepsDatabaseUrl) — postgres mode has no input for it, and
// the installer may have written a working URL with a password.
export function welcomeEnvUpdates(
  fields: WelcomeEnvFields,
  options: { dbMode?: DbMode; existing: ExistingEnv },
): Record<string, string> {
  const { dbMode, existing } = options
  const updates: Record<string, string> = {}
  const set = (key: string, value: string | undefined): void => {
    const trimmed = value?.trim()
    if (trimmed) updates[key] = trimmed
  }

  if (dbMode) updates.ARI_DB_MODE = dbMode
  if (!existing.betterAuthSecret) set("BETTER_AUTH_SECRET", fields.betterAuthSecret)
  set("DATABASE_URL", fields.databaseUrl)
  if (!updates.DATABASE_URL && !keepsDatabaseUrl(existing, dbMode)) {
    if (dbMode === "postgres") updates.DATABASE_URL = DEFAULT_POSTGRES_URL
    // A URL for another mode must not stay behind; the wizard asks for one.
    else if (dbMode === "supabasecloud" && existing.databaseUrl) updates.DATABASE_URL = ""
  }
  set("NEXT_PUBLIC_SUPABASE_URL", fields.supabaseUrl)
  set("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", fields.supabaseAnonKey)
  set("SUPABASE_SECRET_KEY", fields.supabaseSecretKey)
  if (fields.adminEmail?.trim() && fields.adminPassword) {
    set("ARI_FIRST_RUN_ADMIN_EMAIL", fields.adminEmail)
    // As typed: spaces at either end are part of the password.
    updates.ARI_FIRST_RUN_ADMIN_PASSWORD = fields.adminPassword
  }
  if (fields.resendApiKey?.trim()) {
    set("RESEND_API_KEY", fields.resendApiKey)
    set("RESEND_WEBHOOK_SECRET", fields.resendWebhookSecret)
  }
  return updates
}

// What /welcome shows before Save: the whole new file, or the lines Save sets
// in an existing one. Mirrors buildWelcomeEnvFile() in lib/env-file-server.ts,
// except that a secret only the running server has is shown as a comment.
export function welcomeEnvPreview(
  fields: WelcomeEnvFields,
  options: { dbMode?: DbMode; existing: ExistingEnv | null },
): string {
  const { dbMode, existing } = options
  const hideSecret = !!existing?.runningSecret
  if (existing?.file) {
    // Leaves the wizard's generated secret out, as Save will.
    const shown = hideSecret ? { ...existing, betterAuthSecret: true } : existing
    const lines = upsertEnvVars("", welcomeEnvUpdates(fields, { dbMode, existing: shown }))
    return hideSecret ? `${RUNNING_SECRET_COMMENT}\n${lines}` : lines
  }
  return renderEnvFile(fields, {
    dbMode,
    secretKeptElsewhere: !!existing?.betterAuthSecret,
    runningSecretHidden: hideSecret,
    databaseUrlKeptElsewhere: keepsDatabaseUrl(existing, dbMode),
  })
}

export interface WelcomeEnvFields {
  betterAuthSecret?: string
  databaseUrl?: string
  supabaseUrl?: string
  supabaseAnonKey?: string
  supabaseSecretKey?: string
  adminEmail?: string
  adminPassword?: string
  resendApiKey?: string
  resendWebhookSecret?: string
}

// Renders the .env.local content based on database mode.
//
// - postgres:       DATABASE_URL only, no Supabase vars
// - supabaselocal:  Points to .env.supabase.local (auto-generated by CLI)
// - supabasecloud:  Full Supabase vars from user input
//
// `secretKeptElsewhere` / `databaseUrlKeptElsewhere`: ARI already has that
// value from another env file (e.g. .env), or the environment for the secret.
// The new file then has no line for it at all: .env.local takes precedence,
// so even an empty value would hide the existing one. A DATABASE_URL the user
// typed is still written. `runningSecretHidden` (preview only): the secret
// line is RUNNING_SECRET_COMMENT instead of a value.
export function renderEnvFile(
  fields: WelcomeEnvFields,
  options: {
    dbMode?: DbMode
    secretKeptElsewhere?: boolean
    runningSecretHidden?: boolean
    databaseUrlKeptElsewhere?: boolean
  } = {},
): string {
  const lines: string[] = []
  const write = (key: string, value: string | undefined): void => {
    lines.push(`${key}=${value === undefined ? "" : formatEnvValue(value)}`)
  }
  const trimmed = (v: string | undefined): string | undefined => {
    if (v === undefined) return undefined
    const s = v.trim()
    return s === "" ? undefined : s
  }

  const dbMode = options.dbMode

  lines.push("# ARI Application Environment Configuration")
  lines.push("# Generated by onboarding wizard")
  lines.push("")

  // Persist ARI_DB_MODE if known
  if (dbMode) {
    write("ARI_DB_MODE", dbMode)
    lines.push("")
  }

  lines.push(
    "## Set this to localhost. On your host (e.g., Vercel) set it to your domain name.",
  )
  lines.push("NEXT_PUBLIC_APP_URL=http://localhost:3000")
  lines.push("")

  lines.push("# Better Auth Configuration (Required)")
  if (options.secretKeptElsewhere) {
    lines.push("# BETTER_AUTH_SECRET is already set elsewhere (e.g. .env) and is kept there.")
  } else if (options.runningSecretHidden) {
    lines.push(RUNNING_SECRET_COMMENT)
  } else {
    write("BETTER_AUTH_SECRET", trimmed(fields.betterAuthSecret) ?? "")
  }
  lines.push("BETTER_AUTH_URL=http://localhost:3000")
  lines.push("")

  const dbUrl = trimmed(fields.databaseUrl)

  if (dbMode === 'postgres') {
    // PostgreSQL mode — DATABASE_URL only, no Supabase vars
    lines.push("# Database")
    if (dbUrl || !options.databaseUrlKeptElsewhere) {
      write("DATABASE_URL", dbUrl ?? DEFAULT_POSTGRES_URL)
    } else {
      lines.push(DATABASE_URL_KEPT_COMMENT)
    }
    lines.push("DATABASE_POOL_MAX=")
    lines.push("")
  } else if (dbMode === 'supabaselocal' && !dbUrl) {
    // Local Supabase — vars come from .env.supabase.local
    lines.push(
      "# Supabase: Using local Supabase (configured via .env.supabase.local)",
    )
    lines.push(
      "# To use a remote Supabase instance, add DATABASE_URL, NEXT_PUBLIC_SUPABASE_URL,",
    )
    lines.push(
      "# NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, and SUPABASE_SECRET_KEY here.",
    )
    lines.push("")
  } else {
    // supabasecloud (or fallback) — full Supabase vars from user input
    lines.push("## PRODUCTION SUPABASE")
    if (dbUrl || !options.databaseUrlKeptElsewhere) {
      write("DATABASE_URL", dbUrl ?? "")
    } else {
      lines.push(DATABASE_URL_KEPT_COMMENT)
    }
    lines.push("DATABASE_POOL_MAX=")
    write("NEXT_PUBLIC_SUPABASE_URL", trimmed(fields.supabaseUrl) ?? "")
    write(
      "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
      trimmed(fields.supabaseAnonKey) ?? "",
    )
    write("SUPABASE_SECRET_KEY", trimmed(fields.supabaseSecretKey) ?? "")
    lines.push("")
  }

  lines.push("# Allow the user to take manual backups on the /settings page.")
  lines.push("# Default: true")
  lines.push("ALLOW_BACKUP_OPERATIONS=true")
  lines.push("")

  lines.push("## Optional: Pre-fill the license key for module activation.")
  lines.push("## If set, users won't need to manually enter it in the UI.")
  lines.push("ARI_LICENSE_KEY=")
  lines.push("")

  lines.push("# Show the Next.js dev indicator overlay (the floating badge shown in dev mode).")
  lines.push("# Set to true to show it, false to hide it. Default: false (hidden).")
  lines.push("devIndicators=false")
  lines.push("")

  lines.push("# Top Bar Customization (optional)")
  lines.push('# NEXT_PUBLIC_TOP_BAR_MESSAGE="Custom Message"')
  lines.push('# NEXT_PUBLIC_TOP_BAR_COLOR="#c00"')
  lines.push("")

  const adminEmail = trimmed(fields.adminEmail)
  // As typed: spaces at either end are part of the password.
  const adminPassword = fields.adminPassword
  if (adminEmail && adminPassword) {
    lines.push("# Initial Admin Account (First-Run Bootstrap)")
    lines.push(
      "# These credentials are used ONLY to create your admin account when the user table is empty.",
    )
    lines.push(
      "# These two lines are removed automatically by the app once your admin account is created.",
    )
    write("ARI_FIRST_RUN_ADMIN_EMAIL", adminEmail)
    write("ARI_FIRST_RUN_ADMIN_PASSWORD", adminPassword)
    lines.push("")
  }

  const resendApiKey = trimmed(fields.resendApiKey)
  if (resendApiKey) {
    lines.push("# Resend Email Service")
    write("RESEND_API_KEY", resendApiKey)
    const resendWebhook = trimmed(fields.resendWebhookSecret)
    if (resendWebhook) {
      write("RESEND_WEBHOOK_SECRET", resendWebhook)
    }
    lines.push("")
  }

  return lines.join("\n")
}
