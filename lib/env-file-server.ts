// Server-only .env.local reading and writing. Parsing goes through dotenv,
// the same parser that loads these files into ARI, so what the wizard thinks
// a file holds is what ARI will actually see (an `export ` prefix, a value
// that is only a comment, the last of two assignments...). Kept apart from
// lib/env-file.ts, which the browser also loads.

import { chmod, copyFile, readFile, writeFile } from 'fs/promises'
import path from 'path'
import { parse } from 'dotenv'
import { dbModeOf, type DbMode } from '@/lib/db/mode'
import {
  keepsDatabaseUrl,
  renderEnvFile,
  upsertEnvVars,
  welcomeEnvUpdates,
  type ExistingEnv,
  type WelcomeEnvFields,
} from '@/lib/env-file'

// The value of `key` as dotenv reads `text`; null when the key is absent.
export function readEnvValue(text: string, key: string): string | null {
  return parse(text)[key] ?? null
}

// Where else ARI's settings come from, besides .env.local.
export interface EnvSources {
  // Values from the env files .env.local takes precedence over
  // (readEnvFilesBelowLocal): writing a key to .env.local hides them.
  hidden?: Record<string, string>
  // The running server's environment.
  env?: Record<string, string | undefined>
}

// What Save must keep. `text` is .env.local's content, null when it does not
// exist. A key counts when ARI would actually get a non-empty value for it:
// Next.js takes each key from the first env file that defines it, even
// empty, so a key .env.local defines hides the same key in .env.
export function existingEnvOf(text: string | null, sources: EnvSources = {}): ExistingEnv {
  const local = text === null ? {} : parse(text)
  const hidden = sources.hidden ?? {}
  const effective = (key: string): string | undefined =>
    Object.prototype.hasOwnProperty.call(local, key) ? local[key] : hidden[key]
  const isSet = (value: string | undefined): boolean => !!value?.trim()
  const env = sources.env ?? {}
  const fileSecret = isSet(effective('BETTER_AUTH_SECRET'))
  const fileMode = effective('ARI_DB_MODE')
  return {
    file: text !== null,
    betterAuthSecret: fileSecret,
    // The environment can be stale: process.env keeps a value from a file
    // that was edited or deleted after startup. Save writes it down.
    runningSecret: !fileSecret && isSet(env.BETTER_AUTH_SECRET),
    // Not from the environment: in local Supabase mode it holds the URL from
    // .env.supabase.local, which is loaded over .env.local either way.
    databaseUrl: isSet(effective('DATABASE_URL')),
    // Files without ARI_DB_MODE (older installs): the mode ARI is running in.
    dbMode: dbModeOf(fileMode === undefined ? env : { ...env, ARI_DB_MODE: fileMode }),
  }
}

// The .env.local content Save writes. An existing file is updated in place:
// every other line is kept, and so are its secret and (for the same database
// mode) its database URL. A new file is written from the template, leaving
// out a secret or database URL that ARI already has from elsewhere
// (.env.local would hide them). A secret only the running server has is
// written in place of the wizard's generated one.
export function buildWelcomeEnvFile(
  existingText: string | null,
  fields: WelcomeEnvFields,
  options: { dbMode?: DbMode; sources?: EnvSources } = {},
): string {
  const { dbMode, sources } = options
  const existing = existingEnvOf(existingText, sources)
  const written = existing.runningSecret
    ? { ...fields, betterAuthSecret: sources?.env?.BETTER_AUTH_SECRET }
    : fields
  if (existingText === null) {
    return renderEnvFile(written, {
      dbMode,
      secretKeptElsewhere: existing.betterAuthSecret,
      databaseUrlKeptElsewhere: keepsDatabaseUrl(existing, dbMode),
    })
  }
  return upsertEnvVars(existingText, welcomeEnvUpdates(written, { dbMode, existing }))
}

// The values of the env files Next.js reads after .env.local, merged the way
// it merges them (first file wins): .env.development (.env.production under
// `next start`), then .env.
export async function readEnvFilesBelowLocal(
  projectDir: string,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): Promise<Record<string, string>> {
  const mode = nodeEnv === 'production' ? 'production' : 'development'
  const values: Record<string, string> = {}
  for (const name of [`.env.${mode}`, '.env']) {
    // Like Next.js, skip a file that can't be read (wrong owner, a folder
    // named .env...): ARI doesn't get its values either.
    const text = await readFile(path.join(projectDir, name), 'utf-8').catch(() => null)
    if (text === null) continue
    for (const [key, value] of Object.entries(parse(text))) {
      if (!Object.prototype.hasOwnProperty.call(values, key)) values[key] = value
    }
  }
  return values
}

// An env file's content, or null when it does not exist. Any other read error
// is thrown: treating an unreadable .env.local as missing would write the
// template over it.
export async function readEnvFile(envPath: string): Promise<string | null> {
  try {
    return await readFile(envPath, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

// Env files hold secrets, so only their owner may read them. writeFile's
// mode applies only to a file it creates, and a copy keeps its original's
// permissions, so an existing file is made private before it is backed up or
// written. One owned by another user can't be; the write still goes ahead.
async function makePrivate(envPath: string): Promise<void> {
  await chmod(envPath, 0o600).catch(() => {})
}

export async function backUpEnvFile(envPath: string, backupPath: string): Promise<void> {
  await makePrivate(envPath)
  await copyFile(envPath, backupPath)
}

export async function writeEnvFile(envPath: string, content: string): Promise<void> {
  await makePrivate(envPath)
  await writeFile(envPath, content, { encoding: 'utf-8', mode: 0o600 })
}
