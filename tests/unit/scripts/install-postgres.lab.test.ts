/**
 * The installer's PostgreSQL steps, run against stand-ins: shell scripts for
 * pg_isready, psql, createdb, sudo, brew and systemctl that only note that
 * they ran, and a `pg` module that accepts only the URLs a test names. No
 * real database can be reached: the stand-ins come first on PATH, Homebrew's
 * PostgreSQL folders are already on it (so the installer doesn't put them
 * first), and without lib/db/setup.sql the schema step never falls back to a
 * real psql.
 *
 * A lab suite: it runs programs. See vitest.config.ts.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { readEnvValue } from '@/lib/env-file-server'

type Result = { dbCreated: boolean; dbUnchecked?: boolean }
type Installer = {
  setupLocalPostgres: (targetDir: string) => Promise<Result>
  showNewPostgresPassword: () => void
}

const posix = process.platform === 'win32' ? describe.skip : describe

// Each stand-in's exit code: sudo and systemctl refuse. psql fails with
// ARI_TEST_PSQL_ERROR when a test sets it.
const TOOLS = { pg_isready: 0, psql: 0, createdb: 0, sudo: 1, brew: 0, systemctl: 1 }
const PSQL_ERROR =
  'if [ -n "$ARI_TEST_PSQL_ERROR" ]; then echo "$ARI_TEST_PSQL_ERROR" >&2; exit 2; fi\n'

const FAKE_PG = `
class Client {
  constructor({ connectionString }) { this.url = connectionString }
  async connect() {
    if (!(process.env.ARI_TEST_PG_URLS || '').split('\\n').includes(this.url)) {
      throw new Error('password authentication failed')
    }
  }
  async query() { return { rows: [] } }
  async end() {}
}
module.exports = { Client }
`

posix('the installer, against stand-in PostgreSQL tools', () => {
  let root: string
  let target: string
  let consoleLog: MockInstance

  // The installer reads the platform, and its postgres password, when it loads.
  async function installerOn(platform: string): Promise<Installer> {
    vi.stubEnv('ARI_PLATFORM', platform)
    vi.resetModules()
    return (await import('@/scripts/install.mjs')) as unknown as Installer
  }

  const log = () => path.join(root, 'ran.log')
  const ran = () => (fs.existsSync(log()) ? fs.readFileSync(log(), 'utf8').trim().split('\n') : [])
  const printed = () => consoleLog.mock.calls.map((args) => args.join(' ')).join('\n')

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-install-pg-'))
    target = path.join(root, 'ARI')
    const bin = path.join(root, 'bin')
    fs.mkdirSync(bin)
    for (const [tool, exitCode] of Object.entries(TOOLS)) {
      const script = [
        '#!/bin/sh',
        `echo "${tool} $*" >> "$ARI_TEST_RAN_LOG"`,
        tool === 'psql' ? PSQL_ERROR : '',
        `exit ${exitCode}`,
        '',
      ].join('\n')
      fs.writeFileSync(path.join(bin, tool), script, { mode: 0o755 })
    }
    fs.mkdirSync(path.join(target, 'node_modules', 'pg'), { recursive: true })
    fs.writeFileSync(path.join(target, 'node_modules', 'pg', 'index.js'), FAKE_PG)

    const homebrew = ['/opt/homebrew/opt/postgresql@17/bin', '/usr/local/opt/postgresql@17/bin']
    vi.stubEnv('PATH', [bin, ...homebrew, '/usr/bin', '/bin'].join(path.delimiter))
    // No earlier install in ~/ARI to take a postgres password from.
    vi.stubEnv('HOME', root)
    vi.stubEnv('ARI_POSTGRES_PASSWORD', '')
    vi.stubEnv('ARI_TEST_RAN_LOG', log())
    vi.stubEnv('ARI_TEST_PG_URLS', '')
    vi.stubEnv('ARI_TEST_PSQL_ERROR', '')
    vi.stubEnv('ARI_INSTALLER_IMPORT_ONLY', '1')
    consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    fs.rmSync(root, { recursive: true, force: true })
  })

  describe('Local PostgreSQL, run again on an install that has a DATABASE_URL', () => {
    const envFile = () => path.join(target, '.env.local')
    const databaseUrl = () => readEnvValue(fs.readFileSync(envFile(), 'utf8'), 'DATABASE_URL')

    it('keeps a DATABASE_URL that connects on macOS, without creating database "ari"', async () => {
      const url = 'postgresql://me@localhost:5432/mine'
      fs.writeFileSync(
        envFile(),
        `ARI_DB_MODE=postgres\nDATABASE_URL=${url}\nBETTER_AUTH_SECRET=s\n`,
      )
      vi.stubEnv('ARI_TEST_PG_URLS', url)

      const result = await (await installerOn('darwin')).setupLocalPostgres(target)

      expect(databaseUrl()).toBe(url)
      expect(ran()).toEqual(['pg_isready -q'])
      expect(result.dbCreated).toBe(true)
    })

    it('leaves a DATABASE_URL that connects exactly as written', async () => {
      // Quoted as ARI 2.2.0 writes it. Requoted as '…pa\$!…', the ./ari of
      // 2.2.0 and earlier would read the backslash as part of the password.
      const url = 'postgresql://ari:pa$!@127.0.0.1:5432/ari'
      const before = `ARI_DB_MODE=postgres\nDATABASE_URL="${url}"\nBETTER_AUTH_SECRET=s\n`
      fs.writeFileSync(envFile(), before)
      vi.stubEnv('ARI_TEST_PG_URLS', url)

      const result = await (await installerOn('linux')).setupLocalPostgres(target)

      expect(fs.readFileSync(envFile(), 'utf8')).toBe(before)
      expect(ran()).toEqual(['pg_isready -q'])
      expect(result.dbCreated).toBe(true)
    })

    it('creates database "ari" on macOS when the DATABASE_URL does not connect', async () => {
      fs.writeFileSync(
        envFile(),
        'ARI_DB_MODE=postgres\nDATABASE_URL=postgresql://me@localhost:5432/gone\nBETTER_AUTH_SECRET=s\n',
      )

      const result = await (await installerOn('darwin')).setupLocalPostgres(target)

      expect(ran()).toContain('createdb ari')
      expect(databaseUrl()).toBe('postgresql://localhost:5432/ari')
      expect(result.dbCreated).toBe(true)
    })

    it('leaves a DATABASE_URL that refers to other variables as it is, unchecked', async () => {
      const before = [
        'ARI_DB_MODE=postgres',
        'DB_PASSWORD=pw',
        'DATABASE_URL=postgresql://ari:${DB_PASSWORD}@127.0.0.1:5432/ari',
        'BETTER_AUTH_SECRET=s',
        '',
      ].join('\n')
      fs.writeFileSync(envFile(), before)
      // What ARI connects with, once Next.js has filled in DB_PASSWORD.
      vi.stubEnv('ARI_TEST_PG_URLS', 'postgresql://ari:pw@127.0.0.1:5432/ari')

      const result = await (await installerOn('linux')).setupLocalPostgres(target)

      expect(fs.readFileSync(envFile(), 'utf8')).toBe(before)
      expect(ran()).toEqual(['pg_isready -q'])
      expect(result.dbUnchecked).toBe(true)
    })
  })

  describe('the postgres password this run gave a new PostgreSQL on Windows', () => {
    const shown = /postgres password, set by this install: [A-Za-z0-9]{8,}/

    it('is shown as soon as PostgreSQL has it, since nothing saves it', async () => {
      ;(await installerOn('win32')).showNewPostgresPassword()
      expect(ran()).toHaveLength(1)
      expect(printed()).toMatch(shown)
    })

    it('is not shown when PostgreSQL turns it down: an earlier data folder keeps its own', async () => {
      vi.stubEnv('ARI_TEST_PSQL_ERROR', 'FATAL: password authentication failed for user "postgres"')
      ;(await installerOn('win32')).showNewPostgresPassword()
      expect(printed()).not.toMatch(shown)
    })

    it('is not shown when it came from ARI_POSTGRES_PASSWORD', async () => {
      vi.stubEnv('ARI_POSTGRES_PASSWORD', 'given-password-1')
      ;(await installerOn('win32')).showNewPostgresPassword()
      expect(ran()).toEqual([])
      expect(printed()).toBe('')
    })
  })
})
