import { describe, it, expect } from 'vitest'
import { hardEnvValues, loadLikeNext } from './env-file-fixtures'
import {
  canWriteEnvValue,
  keepsDatabaseUrl,
  welcomeEnvPreview,
  RUNNING_SECRET_COMMENT,
  formatEnvValue,
  upsertEnvVars,
  renderEnvFile,
  welcomeEnvUpdates,
  DEFAULT_POSTGRES_URL,
} from '@/lib/env-file'

// ─── formatEnvValue ─────────────────────────────────────────────────────────

describe('formatEnvValue', () => {
  it('writes empty and URL-safe values bare', () => {
    expect(formatEnvValue('')).toBe('')
    expect(formatEnvValue('hello123')).toBe('hello123')
    expect(formatEnvValue('http://localhost:3000')).toBe('http://localhost:3000')
    expect(formatEnvValue('abc_def-ghi.jkl/@')).toBe('abc_def-ghi.jkl/@')
  })

  it('puts anything else in single quotes, which dotenv reads as they are', () => {
    expect(formatEnvValue('hello world')).toBe("'hello world'")
    expect(formatEnvValue('abc#def')).toBe("'abc#def'")
    expect(formatEnvValue('path\\to\\file')).toBe("'path\\to\\file'")
    expect(formatEnvValue('say "hello"')).toBe('\'say "hello"\'')
    expect(formatEnvValue('café')).toBe("'café'")
    expect(formatEnvValue('key=value')).toBe("'key=value'")
  })

  it('writes every $ as \\$, so Next.js does not replace $NAME with a variable', () => {
    expect(formatEnvValue('pa$$word')).toBe("'pa\\$\\$word'")
    expect(formatEnvValue('${HOME}')).toBe("'\\${HOME}'")
  })

  it('uses the first quote the value can sit in', () => {
    expect(formatEnvValue("it's")).toBe("`it's`")
    expect(formatEnvValue("it's `x`")).toBe('"it\'s `x`"')
  })

  it('does not use double quotes around \\n or \\r, which they turn into line breaks', () => {
    expect(formatEnvValue("x'`a\\nb")).toBe("x'`a\\nb")
  })

  it('does not use quotes for a value ending in a backslash, which escapes the closing quote', () => {
    expect(formatEnvValue('ends\\')).toBe('ends\\')
    expect(formatEnvValue('a b\\')).toBe('a b\\')
  })
})

describe('canWriteEnvValue', () => {
  it('accepts values that fit in a quote, or need none', () => {
    for (const value of ['', 'plain', 'with space', `x'"\`y`, 'ends in \\']) {
      expect(canWriteEnvValue(value)).toBe(true)
    }
  })

  it('refuses line breaks and NUL', () => {
    expect(canWriteEnvValue('a\nb')).toBe(false)
    expect(canWriteEnvValue('a\rb')).toBe(false)
    expect(canWriteEnvValue('a\x00b')).toBe(false)
  })

  it('refuses a value no quote fits that bare would also change', () => {
    expect(canWriteEnvValue(`x'"\`#y`)).toBe(false) // # starts a comment
    expect(canWriteEnvValue(` x'"\``)).toBe(false) // whitespace at the ends is trimmed
    expect(canWriteEnvValue(`x'"\`\t`)).toBe(false)
    expect(canWriteEnvValue(`"x'\``)).toBe(false) // a leading quote is read as quoting
    expect(canWriteEnvValue(`x'\`\\n#`)).toBe(false) // in double quotes, \n is a line break
    expect(canWriteEnvValue('#x\\')).toBe(false) // a trailing backslash escapes any quote
  })

  it('writes every value it accepts so that Next.js reads it back unchanged', () => {
    const values = hardEnvValues().filter(canWriteEnvValue)
    const keys = values.map((_, i) => `ARI_ENV_FILE_TEST_${i}`)
    const file = upsertEnvVars('', Object.fromEntries(keys.map((key, i) => [key, values[i]])))

    const loaded = loadLikeNext(file)

    expect(values.length).toBeGreaterThan(3000)
    expect(values.filter((value, i) => loaded[keys[i]] !== value)).toEqual([])
  })
})

// ─── upsertEnvVars ──────────────────────────────────────────────────────────

describe('upsertEnvVars', () => {
  it('updates an existing key in place', () => {
    const src = 'FOO=old\nBAR=keep\n'
    const result = upsertEnvVars(src, { FOO: 'new' })
    expect(result).toContain('FOO=new')
    expect(result).toContain('BAR=keep')
    expect(result).not.toContain('FOO=old')
  })

  it('appends a new key that does not exist', () => {
    const src = 'FOO=old\n'
    const result = upsertEnvVars(src, { NEW_KEY: 'val' })
    expect(result).toContain('FOO=old')
    expect(result).toContain('NEW_KEY=val')
  })

  it('removes a key when value is null', () => {
    const src = 'FOO=old\nBAR=keep\n'
    const result = upsertEnvVars(src, { FOO: null })
    expect(result).not.toContain('FOO')
    expect(result).toContain('BAR=keep')
  })

  it('ignores null for a key that does not exist', () => {
    const src = 'BAR=keep\n'
    const result = upsertEnvVars(src, { MISSING: null })
    expect(result).toBe(src)
  })

  it('handles empty source string', () => {
    const result = upsertEnvVars('', { FOO: 'bar' })
    expect(result).toContain('FOO=bar')
  })

  it('preserves comment lines', () => {
    const src = '# comment\nFOO=old\n'
    const result = upsertEnvVars(src, { FOO: 'new' })
    expect(result).toContain('# comment')
    expect(result).toContain('FOO=new')
  })

  it('formats values that need quoting', () => {
    const src = 'FOO=old\n'
    const result = upsertEnvVars(src, { FOO: 'has space' })
    expect(result).toContain("FOO='has space'")
  })

  it('always ends with a newline', () => {
    const result = upsertEnvVars('FOO=a', { BAR: 'b' })
    expect(result.endsWith('\n')).toBe(true)
  })

  it('handles multiple updates at once', () => {
    const src = 'A=1\nB=2\nC=3\n'
    const result = upsertEnvVars(src, { A: 'new_a', C: null, D: 'new_d' })
    expect(result).toContain('A=new_a')
    expect(result).toContain('B=2')
    expect(result).not.toContain('C=')
    expect(result).toContain('D=new_d')
  })

  it('handles CRLF line endings', () => {
    const src = 'FOO=old\r\nBAR=keep\r\n'
    const result = upsertEnvVars(src, { FOO: 'new' })
    expect(result).toContain('FOO=new')
    expect(result).toContain('BAR=keep')
  })

  it('trims trailing blank lines before appending new keys', () => {
    const src = 'FOO=old\n\n\n'
    const result = upsertEnvVars(src, { NEW: 'val' })
    // Should not have multiple blank lines before the new key
    expect(result).toContain('FOO=old\n\nNEW=val\n')
  })

  it('appends without blank separator when source was only whitespace', () => {
    const result = upsertEnvVars('\n\n', { FOO: 'bar' })
    expect(result).toContain('FOO=bar')
  })
})

describe('upsertEnvVars — export prefix', () => {
  it('updates an `export KEY=` line in place instead of appending a second one', () => {
    const result = upsertEnvVars('export DATABASE_URL=old\nOTHER=1\n', { DATABASE_URL: 'new' })
    expect(result).toBe('export DATABASE_URL=new\nOTHER=1\n')
  })

  it('removes an `export KEY=` line on null', () => {
    expect(upsertEnvVars('export A=1\nB=2\n', { A: null })).toBe('B=2\n')
  })
})

// ─── renderEnvFile ───────────────────────────────────────────────────────────

describe('renderEnvFile', () => {
  it('generates postgres mode output', () => {
    const result = renderEnvFile(
      { betterAuthSecret: 'mysecret', databaseUrl: 'postgresql://localhost/ari' },
      { dbMode: 'postgres' },
    )
    expect(result).toContain('ARI_DB_MODE=postgres')
    expect(result).toContain('DATABASE_URL=postgresql://localhost/ari')
    expect(result).not.toContain('NEXT_PUBLIC_SUPABASE_URL')
    expect(result).not.toContain('SUPABASE_SECRET_KEY')
  })

  it('generates supabaselocal mode output without DATABASE_URL', () => {
    const result = renderEnvFile({}, { dbMode: 'supabaselocal' })
    expect(result).toContain('ARI_DB_MODE=supabaselocal')
    expect(result).toContain('.env.supabase.local')
    expect(result).not.toContain('DATABASE_URL=')
  })

  it('generates supabaselocal mode output with DATABASE_URL (falls through to cloud branch)', () => {
    // When supabaselocal but dbUrl is provided, it goes to the else (cloud) branch
    const result = renderEnvFile(
      { databaseUrl: 'postgresql://remote/db' },
      { dbMode: 'supabaselocal' },
    )
    expect(result).toContain('DATABASE_URL=postgresql://remote/db')
    expect(result).toContain('NEXT_PUBLIC_SUPABASE_URL')
  })

  it('generates supabasecloud mode output', () => {
    const result = renderEnvFile(
      {
        databaseUrl: 'postgresql://cloud/db',
        supabaseUrl: 'https://abc.supabase.co',
        supabaseAnonKey: 'anon-key',
        supabaseSecretKey: 'secret-key',
      },
      { dbMode: 'supabasecloud' },
    )
    expect(result).toContain('ARI_DB_MODE=supabasecloud')
    expect(result).toContain('DATABASE_URL=postgresql://cloud/db')
    expect(result).toContain('NEXT_PUBLIC_SUPABASE_URL=https://abc.supabase.co')
    expect(result).toContain('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=anon-key')
    expect(result).toContain('SUPABASE_SECRET_KEY=secret-key')
  })

  it('generates output without dbMode (fallback to else branch)', () => {
    const result = renderEnvFile({})
    expect(result).not.toContain('ARI_DB_MODE=')
    // Falls through to else (supabasecloud) branch
    expect(result).toContain('NEXT_PUBLIC_SUPABASE_URL')
  })

  it('includes admin credentials when both are provided', () => {
    const result = renderEnvFile({
      adminEmail: 'admin@example.com',
      adminPassword: 'supersecretpassword123',
    })
    expect(result).toContain('ARI_FIRST_RUN_ADMIN_EMAIL=admin@example.com')
    expect(result).toContain('ARI_FIRST_RUN_ADMIN_PASSWORD=supersecretpassword123')
  })

  it('omits admin credentials block when only email provided', () => {
    const result = renderEnvFile({ adminEmail: 'admin@example.com' })
    expect(result).not.toContain('ARI_FIRST_RUN_ADMIN_EMAIL')
  })

  it('omits admin credentials block when only password provided', () => {
    const result = renderEnvFile({ adminPassword: 'supersecretpassword123' })
    expect(result).not.toContain('ARI_FIRST_RUN_ADMIN_PASSWORD')
  })

  it('writes the admin password as typed, spaces at its ends included', () => {
    const result = renderEnvFile({
      adminEmail: ' admin@example.com ',
      adminPassword: '  supersecretpassword123 ',
    })
    expect(result).toContain('ARI_FIRST_RUN_ADMIN_EMAIL=admin@example.com')
    expect(result).toContain("ARI_FIRST_RUN_ADMIN_PASSWORD='  supersecretpassword123 '")
  })

  it('trims whitespace from field values', () => {
    const result = renderEnvFile({ betterAuthSecret: '  mysecret  ' }, { dbMode: 'postgres' })
    expect(result).toContain('BETTER_AUTH_SECRET=mysecret')
  })

  it('treats blank string fields as undefined', () => {
    const result = renderEnvFile({ betterAuthSecret: '   ' }, { dbMode: 'postgres' })
    expect(result).toContain('BETTER_AUTH_SECRET=')
  })

  it('writes no BETTER_AUTH_SECRET line at all when ARI already has one elsewhere', () => {
    // .env.local wins over .env, so even an empty line would hide that secret.
    const result = renderEnvFile(
      { betterAuthSecret: 'generated' },
      { dbMode: 'postgres', secretKeptElsewhere: true },
    )
    expect(result).not.toMatch(/^BETTER_AUTH_SECRET=/m)
    expect(result).toContain('# BETTER_AUTH_SECRET is already set elsewhere')
  })

  it('includes resend API key when provided', () => {
    const result = renderEnvFile({ resendApiKey: 're_abc123' })
    expect(result).toContain('RESEND_API_KEY=re_abc123')
  })

  it('includes resend webhook secret when both resend fields provided', () => {
    const result = renderEnvFile({
      resendApiKey: 're_abc123',
      resendWebhookSecret: 'whsec_xyz',
    })
    expect(result).toContain('RESEND_WEBHOOK_SECRET=whsec_xyz')
  })

  it('omits resend block when no API key', () => {
    const result = renderEnvFile({ resendWebhookSecret: 'whsec_xyz' })
    expect(result).not.toContain('RESEND_API_KEY')
    expect(result).not.toContain('RESEND_WEBHOOK_SECRET')
  })

  it('includes standard boilerplate regardless of mode', () => {
    const result = renderEnvFile({}, { dbMode: 'postgres' })
    expect(result).toContain('BETTER_AUTH_URL=http://localhost:3000')
    expect(result).toContain('ALLOW_BACKUP_OPERATIONS=true')
    expect(result).toContain('ARI_LICENSE_KEY=')
    expect(result).toContain('devIndicators=false')
  })

  it('uses default postgres DATABASE_URL when not provided', () => {
    const result = renderEnvFile({}, { dbMode: 'postgres' })
    expect(result).toContain('DATABASE_URL=postgresql://localhost:5432/ari')
  })
})

// ── formatEnvValue — control-byte choke point ─────────────────────────────────

describe('formatEnvValue — strips line-breaking control bytes', () => {
  it('strips \\n, \\r, and \\x00 so a value can never inject an extra env line', () => {
    expect(formatEnvValue('abc\nINJECTED=1')).toBe("'abcINJECTED=1'")
    expect(formatEnvValue('abc\r\ndef')).toBe('abcdef')
    expect(formatEnvValue('a\x00b')).toBe('ab')
  })

  it('returns empty string when the value is only control bytes', () => {
    expect(formatEnvValue('\n\r\x00')).toBe('')
  })
})

// ─── welcomeEnvUpdates ──────────────────────────────────────────────────────

describe('welcomeEnvUpdates', () => {
  const none = {
    file: true,
    betterAuthSecret: false,
    runningSecret: false,
    databaseUrl: false,
    dbMode: 'postgres' as const,
  }
  const both = { ...none, betterAuthSecret: true, databaseUrl: true }

  it('never replaces an existing BETTER_AUTH_SECRET', () => {
    const updates = welcomeEnvUpdates({ betterAuthSecret: 'new' }, { existing: both })
    expect(updates).not.toHaveProperty('BETTER_AUTH_SECRET')
  })

  it('sets BETTER_AUTH_SECRET when the file has none', () => {
    expect(welcomeEnvUpdates({ betterAuthSecret: ' new ' }, { existing: none })).toEqual({
      BETTER_AUTH_SECRET: 'new',
    })
  })

  it('keeps an existing DATABASE_URL in postgres mode when none was typed', () => {
    const updates = welcomeEnvUpdates({ databaseUrl: '  ' }, { dbMode: 'postgres', existing: both })
    expect(updates).toEqual({ ARI_DB_MODE: 'postgres' })
  })

  it('writes the default DATABASE_URL in postgres mode only when the file has none', () => {
    expect(welcomeEnvUpdates({}, { dbMode: 'postgres', existing: none }).DATABASE_URL).toBe(
      DEFAULT_POSTGRES_URL,
    )
  })

  it('replaces DATABASE_URL with one the user typed', () => {
    const updates = welcomeEnvUpdates(
      { databaseUrl: 'postgresql://cloud' },
      { dbMode: 'supabasecloud', existing: both },
    )
    expect(updates.DATABASE_URL).toBe('postgresql://cloud')
  })

  it('does not write a DATABASE_URL in Supabase modes when none was typed', () => {
    expect(welcomeEnvUpdates({}, { dbMode: 'supabaselocal', existing: none })).toEqual({
      ARI_DB_MODE: 'supabaselocal',
    })
  })

  it('sets Supabase keys, admin credentials and Resend keys only when given', () => {
    expect(
      welcomeEnvUpdates(
        {
          supabaseUrl: 'https://x.supabase.co',
          supabaseAnonKey: 'anon',
          supabaseSecretKey: 'secret',
          adminEmail: 'a@b.c',
          adminPassword: 'pw',
          resendApiKey: 're_1',
          resendWebhookSecret: 'wh',
        },
        { existing: both },
      ),
    ).toEqual({
      NEXT_PUBLIC_SUPABASE_URL: 'https://x.supabase.co',
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'anon',
      SUPABASE_SECRET_KEY: 'secret',
      ARI_FIRST_RUN_ADMIN_EMAIL: 'a@b.c',
      ARI_FIRST_RUN_ADMIN_PASSWORD: 'pw',
      RESEND_API_KEY: 're_1',
      RESEND_WEBHOOK_SECRET: 'wh',
    })
  })

  it('replaces a DATABASE_URL set up for another database mode', () => {
    const cloud = { ...both, dbMode: 'supabasecloud' as const }
    expect(welcomeEnvUpdates({}, { dbMode: 'postgres', existing: cloud }).DATABASE_URL).toBe(
      DEFAULT_POSTGRES_URL,
    )
    expect(welcomeEnvUpdates({}, { dbMode: 'supabasecloud', existing: both }).DATABASE_URL).toBe('')
    // Local Supabase takes its URL from .env.supabase.local: the line is left alone.
    expect(welcomeEnvUpdates({}, { dbMode: 'supabaselocal', existing: both })).toEqual({
      ARI_DB_MODE: 'supabaselocal',
    })
  })

  it('skips admin credentials unless both are given, and the webhook secret without a Resend key', () => {
    expect(
      welcomeEnvUpdates(
        { adminEmail: 'a@b.c', adminPassword: '', resendWebhookSecret: 'wh' },
        { existing: both },
      ),
    ).toEqual({})
    expect(welcomeEnvUpdates({ adminEmail: ' ', adminPassword: 'pw' }, { existing: both })).toEqual(
      {},
    )
  })

  it('writes the admin password as typed, spaces at its ends included', () => {
    expect(
      welcomeEnvUpdates(
        { adminEmail: ' a@b.c ', adminPassword: ' pass word ' },
        { existing: both },
      ),
    ).toEqual({ ARI_FIRST_RUN_ADMIN_EMAIL: 'a@b.c', ARI_FIRST_RUN_ADMIN_PASSWORD: ' pass word ' })
  })
})

// ─── keepsDatabaseUrl ───────────────────────────────────────────────────────

describe('keepsDatabaseUrl', () => {
  const existing = {
    file: true,
    betterAuthSecret: false,
    runningSecret: false,
    databaseUrl: true,
    dbMode: 'postgres' as const,
  }

  it('keeps an existing URL for the mode it was set up for, or when no mode is given', () => {
    expect(keepsDatabaseUrl(existing, 'postgres')).toBe(true)
    expect(keepsDatabaseUrl(existing, undefined)).toBe(true)
  })

  it('does not keep it after a mode switch, or when there is none', () => {
    expect(keepsDatabaseUrl(existing, 'supabasecloud')).toBe(false)
    expect(keepsDatabaseUrl({ ...existing, databaseUrl: false }, 'postgres')).toBe(false)
    expect(keepsDatabaseUrl(null, 'postgres')).toBe(false)
  })
})

// ─── welcomeEnvPreview ──────────────────────────────────────────────────────

describe('welcomeEnvPreview', () => {
  const base = {
    file: false,
    betterAuthSecret: false,
    runningSecret: false,
    databaseUrl: false,
    dbMode: 'postgres' as const,
  }

  it('shows the whole template when there is no .env.local', () => {
    const fields = { betterAuthSecret: 'gen' }
    expect(welcomeEnvPreview(fields, { dbMode: 'postgres', existing: null })).toBe(
      renderEnvFile(fields, { dbMode: 'postgres' }),
    )
  })

  it('shows only the lines Save sets in an existing .env.local', () => {
    expect(
      welcomeEnvPreview(
        { betterAuthSecret: 'gen' },
        { dbMode: 'postgres', existing: { ...base, file: true, betterAuthSecret: true } },
      ),
    ).toBe(`ARI_DB_MODE=postgres\nDATABASE_URL=${DEFAULT_POSTGRES_URL}\n`)
  })

  it('keeps a database URL from elsewhere only for the same mode', () => {
    const existing = { ...base, databaseUrl: true, dbMode: 'supabasecloud' as const }
    expect(welcomeEnvPreview({}, { dbMode: 'supabasecloud', existing })).toContain(
      'DATABASE_URL is already set elsewhere',
    )
    expect(welcomeEnvPreview({}, { dbMode: 'postgres', existing })).toContain(
      `DATABASE_URL=${DEFAULT_POSTGRES_URL}`,
    )
  })

  it('shows a comment for a secret only the running server has, never a value', () => {
    const existing = { ...base, runningSecret: true }
    const fresh = welcomeEnvPreview({ betterAuthSecret: 'gen' }, { dbMode: 'postgres', existing })
    expect(fresh).toContain(RUNNING_SECRET_COMMENT)
    expect(fresh).not.toMatch(/^BETTER_AUTH_SECRET=/m)

    const merged = welcomeEnvPreview(
      { betterAuthSecret: 'gen' },
      { dbMode: 'postgres', existing: { ...existing, file: true } },
    )
    expect(merged.startsWith(`${RUNNING_SECRET_COMMENT}\n`)).toBe(true)
    expect(merged).not.toContain('gen')
  })
})
