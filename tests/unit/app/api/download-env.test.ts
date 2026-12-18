import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import fs from 'fs'
import os from 'os'
import path from 'path'

// The /welcome Save step must update an existing .env.local, never replace it:
// the installer may already have written a working DATABASE_URL with a
// password, and a new BETTER_AUTH_SECRET makes stored API keys unreadable.

vi.mock('@/lib/auth-helpers', () => ({
  requireAdminIfUsersExist: vi.fn(async () => null),
}))
// Real file operations unless a test makes one fail.
const fsFail: { copyFile?: Error; writeFile?: Error } = {}
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>()
  return {
    ...actual,
    copyFile: (...args: Parameters<typeof actual.copyFile>) =>
      fsFail.copyFile ? Promise.reject(fsFail.copyFile) : actual.copyFile(...args),
    writeFile: (...args: Parameters<typeof actual.writeFile>) =>
      fsFail.writeFile ? Promise.reject(fsFail.writeFile) : actual.writeFile(...args),
  }
})
vi.mock('@/lib/modules/public-route-security', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/modules/public-route-security')>()),
  checkRateLimit: vi.fn(() => true),
}))

import { POST } from '@/app/api/download-env/route'
import { readEnvValue } from '@/lib/env-file-server'

let dir: string

function save(body: Record<string, unknown>) {
  return POST(
    new NextRequest('http://localhost:3000/api/download-env', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ari-request': '1' },
      body: JSON.stringify(body),
    }),
  )
}

const envPath = () => path.join(dir, '.env.local')
const backups = () => fs.readdirSync(dir).filter((f) => f.startsWith('.env.local-backup-'))

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-download-env-'))
  vi.spyOn(process, 'cwd').mockReturnValue(dir)
  // As if no env file or shell outside .env.local sets a secret or a mode.
  vi.stubEnv('BETTER_AUTH_SECRET', '')
  vi.stubEnv('ARI_DB_MODE', '')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', '')
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  delete fsFail.copyFile
  delete fsFail.writeFile
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('POST /api/download-env', () => {
  it('writes a new file from the template when none exists', async () => {
    const res = await save({ betterAuthSecret: 'fresh', dbMode: 'postgres' })
    expect(res.status).toBe(200)
    const text = fs.readFileSync(envPath(), 'utf8')
    expect(readEnvValue(text, 'BETTER_AUTH_SECRET')).toBe('fresh')
    expect(readEnvValue(text, 'DATABASE_URL')).toBe('postgresql://localhost:5432/ari')
    expect(backups()).toEqual([])
  })

  it('keeps the secret, the database URL and other keys of an existing file, after a backup', async () => {
    const original = [
      'ARI_DB_MODE=postgres',
      'DATABASE_URL=postgresql://ari:pw@127.0.0.1:5432/ari',
      'BETTER_AUTH_SECRET=keep-me',
      'OPENAI_API_KEY=sk-user',
      '',
    ].join('\n')
    fs.writeFileSync(envPath(), original)

    const res = await save({
      betterAuthSecret: 'fresh',
      dbMode: 'postgres',
      adminEmail: 'admin@example.com',
      adminPassword: 'a-long-enough-password-123',
    })
    expect(res.status).toBe(200)

    const text = fs.readFileSync(envPath(), 'utf8')
    expect(readEnvValue(text, 'BETTER_AUTH_SECRET')).toBe('keep-me')
    expect(readEnvValue(text, 'DATABASE_URL')).toBe('postgresql://ari:pw@127.0.0.1:5432/ari')
    expect(readEnvValue(text, 'OPENAI_API_KEY')).toBe('sk-user')
    expect(readEnvValue(text, 'ARI_FIRST_RUN_ADMIN_EMAIL')).toBe('admin@example.com')
    expect(backups()).toHaveLength(1)
    expect(fs.readFileSync(path.join(dir, backups()[0]), 'utf8')).toBe(original)
  })

  it('writes the secret ARI is running with when no env file holds it', async () => {
    // .env.local was deleted while ARI ran: the stored API keys are encrypted
    // with the secret still in process.env, so that one is written, not a new one.
    vi.stubEnv('BETTER_AUTH_SECRET', 'running')
    const res = await save({ betterAuthSecret: 'fresh', dbMode: 'postgres' })
    expect(res.status).toBe(200)
    expect(readEnvValue(fs.readFileSync(envPath(), 'utf8'), 'BETTER_AUTH_SECRET')).toBe('running')
  })

  it('replaces the database URL when the database mode changes', async () => {
    fs.writeFileSync(
      envPath(),
      'ARI_DB_MODE=postgres\nDATABASE_URL=postgresql://ari:pw@127.0.0.1:5432/ari\nBETTER_AUTH_SECRET=keep-me\n',
    )
    const res = await save({ dbMode: 'supabasecloud', databaseUrl: 'postgresql://cloud' })
    expect(res.status).toBe(200)
    const text = fs.readFileSync(envPath(), 'utf8')
    expect(readEnvValue(text, 'ARI_DB_MODE')).toBe('supabasecloud')
    expect(readEnvValue(text, 'DATABASE_URL')).toBe('postgresql://cloud')

    // Back to Local PostgreSQL: the cloud URL is not kept.
    expect((await save({ dbMode: 'postgres' })).status).toBe(200)
    expect(readEnvValue(fs.readFileSync(envPath(), 'utf8'), 'DATABASE_URL')).toBe(
      'postgresql://localhost:5432/ari',
    )
  })

  it('saves even when an env file below .env.local cannot be read, as Next.js skips it', async () => {
    fs.mkdirSync(path.join(dir, '.env'))
    const res = await save({ betterAuthSecret: 'fresh', dbMode: 'postgres' })
    expect(res.status).toBe(200)
    expect(readEnvValue(fs.readFileSync(envPath(), 'utf8'), 'BETTER_AUTH_SECRET')).toBe('fresh')
  })

  it.skipIf(process.platform === 'win32')(
    'makes an existing .env.local and its backup readable only by their owner',
    async () => {
      fs.writeFileSync(envPath(), 'ARI_DB_MODE=postgres\nBETTER_AUTH_SECRET=keep-me\n')
      fs.chmodSync(envPath(), 0o644)
      expect((await save({ dbMode: 'postgres' })).status).toBe(200)
      const mode = (file: string) => fs.statSync(file).mode & 0o777
      expect(mode(envPath())).toBe(0o600)
      expect(backups()).toHaveLength(1)
      expect(mode(path.join(dir, backups()[0]))).toBe(0o600)
    },
  )

  it('keeps an `export`-prefixed secret', async () => {
    fs.writeFileSync(envPath(), 'export BETTER_AUTH_SECRET=old\n')
    const res = await save({ betterAuthSecret: 'fresh', dbMode: 'postgres' })
    expect(res.status).toBe(200)
    expect(readEnvValue(fs.readFileSync(envPath(), 'utf8'), 'BETTER_AUTH_SECRET')).toBe('old')
  })

  it('refuses to write when an existing .env.local cannot be read', async () => {
    fs.mkdirSync(envPath()) // EISDIR on read
    const res = await save({ betterAuthSecret: 'fresh', dbMode: 'postgres' })
    expect(res.status).toBe(500)
    expect((await res.json()).error).toBe('Could not read .env.local, so nothing was changed')
    expect(fs.statSync(envPath()).isDirectory()).toBe(true)
    expect(backups()).toEqual([])
  })

  it('keeps a secret and a database URL that live in .env out of a new .env.local', async () => {
    // .env.local takes precedence over .env: writing either here would replace them.
    fs.writeFileSync(
      path.join(dir, '.env'),
      'BETTER_AUTH_SECRET=from-dot-env\nDATABASE_URL=postgresql://me:pw@db/ari\n',
    )
    const res = await save({ betterAuthSecret: 'fresh', dbMode: 'postgres' })
    expect(res.status).toBe(200)
    const text = fs.readFileSync(envPath(), 'utf8')
    expect(readEnvValue(text, 'BETTER_AUTH_SECRET')).toBeNull()
    expect(readEnvValue(text, 'DATABASE_URL')).toBeNull()
  })

  it('adds no default database URL to an existing .env.local when .env has one', async () => {
    fs.writeFileSync(path.join(dir, '.env'), 'DATABASE_URL=postgresql://me:pw@db/ari\n')
    fs.writeFileSync(envPath(), 'BETTER_AUTH_SECRET=keep-me\n')
    const res = await save({ dbMode: 'postgres' })
    expect(res.status).toBe(200)
    expect(readEnvValue(fs.readFileSync(envPath(), 'utf8'), 'DATABASE_URL')).toBeNull()
  })

  it('leaves .env.local unchanged and says why when the backup fails', async () => {
    fs.writeFileSync(envPath(), 'BETTER_AUTH_SECRET=keep-me\n')
    fsFail.copyFile = Object.assign(new Error('no space'), { code: 'ENOSPC' })
    const res = await save({ betterAuthSecret: 'fresh', dbMode: 'postgres' })
    expect(res.status).toBe(500)
    expect((await res.json()).error).toBe('Could not back up .env.local, so it was left unchanged')
    expect(fs.readFileSync(envPath(), 'utf8')).toBe('BETTER_AUTH_SECRET=keep-me\n')
  })

  it('names the backup when writing the new file fails', async () => {
    fs.writeFileSync(envPath(), 'BETTER_AUTH_SECRET=keep-me\n')
    fsFail.writeFile = Object.assign(new Error('read-only'), { code: 'EROFS' })
    const res = await save({ betterAuthSecret: 'fresh', dbMode: 'postgres' })
    expect(res.status).toBe(500)
    const { error } = await res.json()
    expect(error).toContain('Could not write .env.local. Your previous file is backed up at ')
    expect(error).toContain(path.join(dir, backups()[0]))
  })

  it('reports a failed write of a new file without a backup', async () => {
    fsFail.writeFile = Object.assign(new Error('read-only'), { code: 'EROFS' })
    const res = await save({ betterAuthSecret: 'fresh', dbMode: 'postgres' })
    expect(res.status).toBe(500)
    expect((await res.json()).error).toBe('Could not write .env.local')
  })
})
