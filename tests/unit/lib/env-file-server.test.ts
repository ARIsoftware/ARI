import { describe, it, expect, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  readEnvValue,
  existingEnvOf,
  buildWelcomeEnvFile,
  readEnvFile,
  readEnvFilesBelowLocal,
} from '@/lib/env-file-server'

// What the /welcome Save step reads from .env.local must match what ARI
// itself reads (dotenv), or it keeps a secret ARI doesn't have, or replaces
// one ARI does have.

// ─── readEnvValue ───────────────────────────────────────────────────────────

describe('readEnvValue', () => {
  it('returns null when the key is absent', () => {
    expect(readEnvValue('A=1\n', 'B')).toBeNull()
  })

  it('reads bare, double-quoted and single-quoted values', () => {
    const text = 'A=bare\nB="has spaces # and a hash"\nC=\'single # not a comment\'\n'
    expect(readEnvValue(text, 'A')).toBe('bare')
    expect(readEnvValue(text, 'B')).toBe('has spaces # and a hash')
    expect(readEnvValue(text, 'C')).toBe('single # not a comment')
  })

  it('drops inline comments, and reads a value that is only a comment as empty', () => {
    expect(readEnvValue('A=value # note\n', 'A')).toBe('value')
    expect(readEnvValue('A="value" # note\n', 'A')).toBe('value')
    expect(readEnvValue('BETTER_AUTH_SECRET=   # fill me\n', 'BETTER_AUTH_SECRET')).toBe('')
  })

  it('reads `export KEY=` lines', () => {
    expect(readEnvValue('export BETTER_AUTH_SECRET=old\n', 'BETTER_AUTH_SECRET')).toBe('old')
  })

  it('takes the last assignment and ignores commented-out lines', () => {
    expect(readEnvValue('A=1\n# A=2\nA=3\r\n', 'A')).toBe('3')
  })
})

// ─── existingEnvOf ──────────────────────────────────────────────────────────

describe('existingEnvOf', () => {
  it('reports nothing for a missing file and an empty environment', () => {
    expect(existingEnvOf(null)).toEqual({
      file: false,
      betterAuthSecret: false,
      runningSecret: false,
      databaseUrl: false,
      dbMode: 'postgres',
    })
  })

  it('treats empty and comment-only values as absent', () => {
    expect(existingEnvOf('BETTER_AUTH_SECRET= # generate one\nDATABASE_URL=""\n')).toEqual({
      file: true,
      betterAuthSecret: false,
      runningSecret: false,
      databaseUrl: false,
      dbMode: 'postgres',
    })
  })

  it('reports non-empty values, including `export` lines', () => {
    expect(existingEnvOf('export BETTER_AUTH_SECRET=abc\nDATABASE_URL=postgresql://x\n')).toEqual({
      file: true,
      betterAuthSecret: true,
      runningSecret: false,
      databaseUrl: true,
      dbMode: 'postgres',
    })
  })

  it('counts a secret and a database URL from an env file .env.local takes precedence over', () => {
    const hidden = { BETTER_AUTH_SECRET: 'from-dot-env', DATABASE_URL: 'postgresql://me:pw@db/ari' }
    expect(existingEnvOf(null, { hidden })).toEqual({
      file: false,
      betterAuthSecret: true,
      runningSecret: false,
      databaseUrl: true,
      dbMode: 'postgres',
    })
    expect(existingEnvOf('A=1\n', { hidden })).toEqual({
      file: true,
      betterAuthSecret: true,
      runningSecret: false,
      databaseUrl: true,
      dbMode: 'postgres',
    })
  })

  it('ignores a value .env.local hides by defining the key, even empty, as Next.js does', () => {
    const hidden = { BETTER_AUTH_SECRET: 'hidden', DATABASE_URL: 'postgresql://hidden' }
    expect(existingEnvOf('BETTER_AUTH_SECRET=\nDATABASE_URL=\n', { hidden })).toEqual({
      file: true,
      betterAuthSecret: false,
      runningSecret: false,
      databaseUrl: false,
      dbMode: 'postgres',
    })
  })

  it('reports a secret only the running server has, but not a database URL from the environment', () => {
    // In local Supabase mode the environment's DATABASE_URL comes from
    // .env.supabase.local, which says nothing about the URL to keep.
    const env = { BETTER_AUTH_SECRET: 'from-shell', DATABASE_URL: 'postgresql://supabase-local' }
    expect(existingEnvOf(null, { env })).toEqual({
      file: false,
      betterAuthSecret: false,
      runningSecret: true,
      databaseUrl: false,
      dbMode: 'postgres',
    })
    expect(existingEnvOf('A=1\n', { env: { BETTER_AUTH_SECRET: '  ' } }).runningSecret).toBe(false)
  })

  it('does not report the running secret when an env file holds one', () => {
    const env = { BETTER_AUTH_SECRET: 'stale' }
    expect(existingEnvOf('BETTER_AUTH_SECRET=current\n', { env })).toMatchObject({
      betterAuthSecret: true,
      runningSecret: false,
    })
    expect(existingEnvOf(null, { env, hidden: { BETTER_AUTH_SECRET: 'x' } })).toMatchObject({
      betterAuthSecret: true,
      runningSecret: false,
    })
  })

  it('reports the database mode the env files are set up for', () => {
    const env = { ARI_DB_MODE: 'supabaselocal' }
    expect(existingEnvOf('ARI_DB_MODE=supabasecloud\n', { env }).dbMode).toBe('supabasecloud')
    expect(existingEnvOf(null, { env, hidden: { ARI_DB_MODE: 'postgres' } }).dbMode).toBe(
      'postgres',
    )
    // .env.local's value wins over .env's.
    expect(
      existingEnvOf('ARI_DB_MODE=supabasecloud\n', { hidden: { ARI_DB_MODE: 'postgres' } }).dbMode,
    ).toBe('supabasecloud')
  })

  it('falls back to the mode ARI is running in when the files set none (older installs)', () => {
    expect(existingEnvOf('A=1\n', { env: { ARI_DB_MODE: 'supabaselocal' } }).dbMode).toBe(
      'supabaselocal',
    )
    expect(
      existingEnvOf('A=1\n', { env: { NEXT_PUBLIC_SUPABASE_URL: 'https://x.supabase.co' } }).dbMode,
    ).toBe('supabasecloud')
    // An unknown value in the file is inferred as getDbMode() does.
    expect(
      existingEnvOf('ARI_DB_MODE=bogus\n', {
        env: { NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321' },
      }).dbMode,
    ).toBe('supabaselocal')
  })
})

// ─── buildWelcomeEnvFile ────────────────────────────────────────────────────

describe('buildWelcomeEnvFile', () => {
  const installerFile = [
    '# ARI Environment Configuration',
    'ARI_DB_MODE=postgres',
    'DATABASE_URL=postgresql://ari:pw@127.0.0.1:5432/ari',
    'BETTER_AUTH_SECRET=keep-me',
    'OPENAI_API_KEY=sk-user',
    '',
  ].join('\n')

  it('keeps the secret, the database URL and unrelated keys of an installer-written file', () => {
    const merged = buildWelcomeEnvFile(
      installerFile,
      { betterAuthSecret: 'fresh', adminEmail: 'a@b.c', adminPassword: 'pw' },
      { dbMode: 'postgres' },
    )
    expect(readEnvValue(merged, 'BETTER_AUTH_SECRET')).toBe('keep-me')
    expect(readEnvValue(merged, 'DATABASE_URL')).toBe('postgresql://ari:pw@127.0.0.1:5432/ari')
    expect(readEnvValue(merged, 'OPENAI_API_KEY')).toBe('sk-user')
    expect(readEnvValue(merged, 'ARI_FIRST_RUN_ADMIN_EMAIL')).toBe('a@b.c')
    expect(merged.startsWith('# ARI Environment Configuration\n')).toBe(true)
  })

  it('keeps an `export`-prefixed secret and adds no second one', () => {
    const merged = buildWelcomeEnvFile('export BETTER_AUTH_SECRET=old\n', {
      betterAuthSecret: 'new',
    })
    expect(readEnvValue(merged, 'BETTER_AUTH_SECRET')).toBe('old')
    expect(merged.match(/BETTER_AUTH_SECRET=/g)).toHaveLength(1)
  })

  it('fills in a secret that is empty or only a comment, on the same line', () => {
    expect(
      readEnvValue(
        buildWelcomeEnvFile('BETTER_AUTH_SECRET=\n', { betterAuthSecret: 'a' }),
        'BETTER_AUTH_SECRET',
      ),
    ).toBe('a')

    const merged = buildWelcomeEnvFile('BETTER_AUTH_SECRET=   # fill me\nX=1\n', {
      betterAuthSecret: 'fresh',
    })
    expect(merged).toBe('BETTER_AUTH_SECRET=fresh\nX=1\n')
  })

  it('does not put a secret in an existing file when ARI has one from elsewhere', () => {
    const merged = buildWelcomeEnvFile(
      'X=1\n',
      { betterAuthSecret: 'fresh' },
      {
        sources: { hidden: { BETTER_AUTH_SECRET: 'from-dot-env' } },
      },
    )
    expect(readEnvValue(merged, 'BETTER_AUTH_SECRET')).toBeNull()
  })

  it('does not write the default database URL when ARI has one from .env (postgres mode)', () => {
    const merged = buildWelcomeEnvFile(
      'X=1\n',
      {},
      { dbMode: 'postgres', sources: { hidden: { DATABASE_URL: 'postgresql://me:pw@db/ari' } } },
    )
    expect(readEnvValue(merged, 'DATABASE_URL')).toBeNull()
  })

  it('writes a new file from the template, with the secret', () => {
    const text = buildWelcomeEnvFile(null, { betterAuthSecret: 'fresh' }, { dbMode: 'postgres' })
    expect(readEnvValue(text, 'BETTER_AUTH_SECRET')).toBe('fresh')
    expect(readEnvValue(text, 'DATABASE_URL')).toBe('postgresql://localhost:5432/ari')
  })

  it('writes a new file without a secret line when an env file it hides has one', () => {
    const text = buildWelcomeEnvFile(
      null,
      { betterAuthSecret: 'fresh' },
      {
        dbMode: 'postgres',
        sources: {
          hidden: { BETTER_AUTH_SECRET: 'from-dot-env' },
          env: { BETTER_AUTH_SECRET: 'from-dot-env' },
        },
      },
    )
    expect(readEnvValue(text, 'BETTER_AUTH_SECRET')).toBeNull()
  })

  it('writes the secret ARI is running with when no env file holds one, not a new one', () => {
    // .env.local was deleted while ARI ran: only process.env still has the
    // secret that encrypts the stored API keys.
    const sources = { env: { BETTER_AUTH_SECRET: 'running' } }
    const fresh = buildWelcomeEnvFile(
      null,
      { betterAuthSecret: 'new' },
      { dbMode: 'postgres', sources },
    )
    expect(readEnvValue(fresh, 'BETTER_AUTH_SECRET')).toBe('running')

    const merged = buildWelcomeEnvFile('X=1\n', { betterAuthSecret: 'new' }, { sources })
    expect(readEnvValue(merged, 'BETTER_AUTH_SECRET')).toBe('running')
    expect(readEnvValue(merged, 'X')).toBe('1')
  })

  it('replaces the database URL when the database mode changes', () => {
    const cloudFile = 'ARI_DB_MODE=supabasecloud\nDATABASE_URL=postgresql://cloud\n'
    // To Local PostgreSQL: the default local URL.
    expect(
      readEnvValue(buildWelcomeEnvFile(cloudFile, {}, { dbMode: 'postgres' }), 'DATABASE_URL'),
    ).toBe('postgresql://localhost:5432/ari')
    // To Supabase Cloud without a typed URL: emptied, never the local one.
    const merged = buildWelcomeEnvFile(installerFile, {}, { dbMode: 'supabasecloud' })
    expect(readEnvValue(merged, 'DATABASE_URL')).toBe('')
    expect(readEnvValue(merged, 'ARI_DB_MODE')).toBe('supabasecloud')
    // A new file over a .env URL for another mode writes its own line.
    const text = buildWelcomeEnvFile(
      null,
      {},
      {
        dbMode: 'postgres',
        sources: { hidden: { ARI_DB_MODE: 'supabasecloud', DATABASE_URL: 'postgresql://cloud' } },
      },
    )
    expect(readEnvValue(text, 'DATABASE_URL')).toBe('postgresql://localhost:5432/ari')
  })

  it.each(['postgres', 'supabasecloud'] as const)(
    'writes a new file without a DATABASE_URL line when ARI has one from .env (%s)',
    (dbMode) => {
      const text = buildWelcomeEnvFile(
        null,
        {},
        {
          dbMode,
          sources: { hidden: { ARI_DB_MODE: dbMode, DATABASE_URL: 'postgresql://me:pw@db/ari' } },
        },
      )
      expect(readEnvValue(text, 'DATABASE_URL')).toBeNull()
    },
  )

  it('still writes a database URL the user typed', () => {
    const text = buildWelcomeEnvFile(
      null,
      { databaseUrl: 'postgresql://typed' },
      { dbMode: 'supabasecloud', sources: { hidden: { DATABASE_URL: 'postgresql://old' } } },
    )
    expect(readEnvValue(text, 'DATABASE_URL')).toBe('postgresql://typed')
  })
})

// ─── readEnvFile / readEnvFilesBelowLocal ───────────────────────────────────

describe('readEnvFile', () => {
  let dir: string | undefined

  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
    dir = undefined
  })

  it('returns the content, or null when the file does not exist', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-env-read-'))
    const envPath = path.join(dir, '.env.local')
    await expect(readEnvFile(envPath)).resolves.toBeNull()
    fs.writeFileSync(envPath, 'A=1\n')
    await expect(readEnvFile(envPath)).resolves.toBe('A=1\n')
  })

  it('throws any other read error instead of reporting the file as missing', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-env-read-'))
    // A directory in place of the file: EISDIR, not ENOENT.
    const envPath = path.join(dir, '.env.local')
    fs.mkdirSync(envPath)
    await expect(readEnvFile(envPath)).rejects.toMatchObject({ code: 'EISDIR' })
  })
})

describe('readEnvFilesBelowLocal', () => {
  let dir: string

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('merges .env.<mode> over .env, first file wins, and skips missing files', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-env-below-'))
    await expect(readEnvFilesBelowLocal(dir, 'development')).resolves.toEqual({})

    fs.writeFileSync(path.join(dir, '.env'), 'A=from-env\nB=from-env\n')
    fs.writeFileSync(path.join(dir, '.env.development'), 'A=from-development\n')
    fs.writeFileSync(path.join(dir, '.env.production'), 'B=from-production\n')
    fs.writeFileSync(path.join(dir, '.env.local'), 'A=from-local\n')

    await expect(readEnvFilesBelowLocal(dir, 'development')).resolves.toEqual({
      A: 'from-development',
      B: 'from-env',
    })
    await expect(readEnvFilesBelowLocal(dir, 'production')).resolves.toEqual({
      A: 'from-env',
      B: 'from-production',
    })
  })

  it('reads the mode from NODE_ENV by default', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-env-below-'))
    fs.writeFileSync(path.join(dir, '.env.development'), 'A=dev\n')
    // Vitest runs with NODE_ENV=test: anything but production reads .env.development.
    await expect(readEnvFilesBelowLocal(dir)).resolves.toEqual({ A: 'dev' })
  })

  it('skips a file that cannot be read, as Next.js does', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-env-below-'))
    fs.mkdirSync(path.join(dir, '.env.development'))
    fs.writeFileSync(path.join(dir, '.env'), 'A=from-env\n')
    await expect(readEnvFilesBelowLocal(dir, 'development')).resolves.toEqual({ A: 'from-env' })
  })
})
