/**
 * The installer's macOS database step, and its dependency install, run
 * against stand-ins: shell scripts for pg_isready, psql, createdb, brew and
 * pnpm that note how they ran and answer from the test's own list of
 * databases, and a `pg` module that accepts only the URLs a test names and
 * notes what each one was sent. No real database can be reached: the
 * stand-ins come first on PATH, Homebrew's PostgreSQL folders are already on
 * it (so the installer doesn't put them first), and the schema step's psql
 * fallback is a stand-in too.
 *
 * A lab suite: it runs programs. See vitest.config.ts.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'

type Result = { pgReady: boolean; dbCreated: boolean; dbName?: string | null }
type Installer = {
  setupLocalPostgres: (targetDir: string) => Promise<Result>
  installDependencies: (targetDir: string) => Promise<{ depsInstalled: boolean }>
}

const posix = process.platform === 'win32' ? describe.skip : describe

// ARI_TEST_DATABASES lists the databases there are, as name=objects:
// "ari=12 ari_2=0". objects=ERR makes looking into that one fail.
// ARI_TEST_PSQL_ERROR makes every psql fail with that message.
const PSQL = `#!/bin/sh
echo "psql $*" >> "$ARI_TEST_RAN_LOG"
if [ -n "$ARI_TEST_PSQL_ERROR" ]; then echo "$ARI_TEST_PSQL_ERROR" >&2; exit 2; fi
sql=$(cat)
db=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-d" ]; then db="$2"; fi
  shift
done
case "$sql" in
  *pg_database*)
    for entry in $ARI_TEST_DATABASES; do echo "\${entry%%=*}"; done ;;
  *pg_namespace*)
    for entry in $ARI_TEST_DATABASES; do
      if [ "\${entry%%=*}" = "$db" ]; then
        if [ "\${entry#*=}" = ERR ]; then echo "permission denied for database $db" >&2; exit 2; fi
        echo "\${entry#*=}"
      fi
    done ;;
esac
exit 0
`

const NOTE_ONLY = (tool: string, exitCode: number) =>
  `#!/bin/sh\necho "${tool} $*" >> "$ARI_TEST_RAN_LOG"\nexit ${exitCode}\n`

const FAKE_PG = `
const fs = require('fs')
class Client {
  constructor({ connectionString }) { this.url = connectionString }
  async connect() {
    if (!(process.env.ARI_TEST_PG_URLS || '').split(' ').includes(this.url)) {
      throw new Error('database does not exist')
    }
  }
  async query() {
    fs.appendFileSync(process.env.ARI_TEST_PG_LOG, this.url + '\\n')
    return { rows: [] }
  }
  async end() {}
}
module.exports = { Client }
`

posix('the installer on macOS, against stand-in PostgreSQL tools', () => {
  let root: string
  let target: string
  let consoleLog: MockInstance

  // The installer reads the platform when it loads.
  async function installer(): Promise<Installer> {
    vi.stubEnv('ARI_PLATFORM', 'darwin')
    vi.resetModules()
    return (await import('@/scripts/install.mjs')) as unknown as Installer
  }

  const lines = (file: string) =>
    fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : []
  const ran = () => lines(path.join(root, 'ran.log'))
  // The databases setup.sql was sent to.
  const schemaSentTo = () => lines(path.join(root, 'pg.log'))
  const printed = () =>
    consoleLog.mock.calls.map((args) => args.join(' ').replace(/\x1b\[[0-9;]*m/g, '')).join('\n')
  const envFile = () => path.join(target, '.env.local')
  const databaseUrl = () =>
    /^DATABASE_URL=(.*)$/m.exec(fs.readFileSync(envFile(), 'utf8'))?.[1] ?? null

  const url = (database: string) => `postgresql://localhost:5432/${database}`

  // The databases there are, and the URLs the stand-in pg accepts: every one
  // of them, as on a real server.
  function databases(list: Record<string, number | 'ERR'>) {
    const entries = Object.entries(list)
    vi.stubEnv('ARI_TEST_DATABASES', entries.map(([name, n]) => `${name}=${n}`).join(' '))
    vi.stubEnv('ARI_TEST_PG_URLS', entries.map(([name]) => url(name)).join(' '))
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-install-mac-db-'))
    target = path.join(root, 'ARI')
    const bin = path.join(root, 'bin')
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, 'psql'), PSQL, { mode: 0o755 })
    fs.writeFileSync(
      path.join(bin, 'createdb'),
      '#!/bin/sh\necho "createdb $*" >> "$ARI_TEST_RAN_LOG"\nexit 0\n',
      { mode: 0o755 },
    )
    for (const [tool, exitCode] of Object.entries({ pg_isready: 0, brew: 0, pnpm: 1 })) {
      fs.writeFileSync(path.join(bin, tool), NOTE_ONLY(tool, exitCode), { mode: 0o755 })
    }
    fs.mkdirSync(path.join(target, 'node_modules', 'pg'), { recursive: true })
    fs.writeFileSync(path.join(target, 'node_modules', 'pg', 'index.js'), FAKE_PG)
    // The schema step needs a setup.sql to send.
    fs.mkdirSync(path.join(target, 'lib', 'db'), { recursive: true })
    fs.writeFileSync(path.join(target, 'lib', 'db', 'setup.sql'), 'SELECT 1;\n')

    const homebrew = ['/opt/homebrew/opt/postgresql@17/bin', '/usr/local/opt/postgresql@17/bin']
    vi.stubEnv('PATH', [bin, ...homebrew, '/usr/bin', '/bin'].join(path.delimiter))
    vi.stubEnv('HOME', root)
    vi.stubEnv('ARI_TEST_RAN_LOG', path.join(root, 'ran.log'))
    vi.stubEnv('ARI_TEST_PG_LOG', path.join(root, 'pg.log'))
    vi.stubEnv('ARI_TEST_PSQL_ERROR', '')
    vi.stubEnv('ARI_INSTALLER_IMPORT_ONLY', '1')
    databases({})
    consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    fs.rmSync(root, { recursive: true, force: true })
  })

  // The URL of a database this run creates, which then connects.
  const afterCreating = (name: string) =>
    vi.stubEnv('ARI_TEST_PG_URLS', `${process.env.ARI_TEST_PG_URLS} ${url(name)}`.trim())

  it('creates database "ari" when there is none', async () => {
    afterCreating('ari')

    const result = await (await installer()).setupLocalPostgres(target)

    expect(ran()).toContain('createdb ari')
    expect(databaseUrl()).toBe(url('ari'))
    expect(schemaSentTo()).toEqual([url('ari')])
    expect(result).toMatchObject({ dbCreated: true, dbName: 'ari' })
  })

  it('leaves an "ari" that holds data alone, and uses a new "ari_2"', async () => {
    databases({ ari: 214 })
    afterCreating('ari_2')

    const result = await (await installer()).setupLocalPostgres(target)

    expect(ran()).toContain('createdb ari_2')
    expect(ran()).not.toContain('createdb ari')
    // "ari" was only looked into: the one psql run against it is the count.
    expect(ran().filter((line) => / -d ari( |$)/.test(line))).toHaveLength(1)
    expect(schemaSentTo()).toEqual([url('ari_2')])
    expect(databaseUrl()).toBe(url('ari_2'))
    expect(result).toMatchObject({ dbCreated: true, dbName: 'ari_2' })
    expect(printed()).toContain('Database "ari" already holds data')
    expect(printed()).toContain('This install uses "ari_2"')
  })

  it('takes the next free name when "ari_2" holds data too', async () => {
    databases({ ari: 214, ari_2: 198 })
    afterCreating('ari_3')

    await (await installer()).setupLocalPostgres(target)

    expect(ran()).toContain('createdb ari_3')
    expect(schemaSentTo()).toEqual([url('ari_3')])
    expect(databaseUrl()).toBe(url('ari_3'))
  })

  it('uses an "ari" that is empty, without creating anything', async () => {
    databases({ ari: 0 })

    await (await installer()).setupLocalPostgres(target)

    expect(ran().filter((line) => line.startsWith('createdb'))).toEqual([])
    expect(schemaSentTo()).toEqual([url('ari')])
    expect(databaseUrl()).toBe(url('ari'))
  })

  it('counts an "ari" it cannot look into as taken', async () => {
    databases({ ari: 'ERR' })
    afterCreating('ari_2')

    await (await installer()).setupLocalPostgres(target)

    expect(ran()).toContain('createdb ari_2')
    expect(schemaSentTo()).toEqual([url('ari_2')])
  })

  it('keeps the database a re-run finds in its own .env.local, even one with data', async () => {
    databases({ ari: 214 })
    fs.writeFileSync(
      envFile(),
      `ARI_DB_MODE=postgres\nDATABASE_URL=${url('ari')}\nBETTER_AUTH_SECRET=s\n`,
    )

    const result = await (await installer()).setupLocalPostgres(target)

    expect(ran()).toEqual(['brew list --formula -1', 'pg_isready -q'])
    expect(databaseUrl()).toBe(url('ari'))
    expect(result).toMatchObject({ dbCreated: true, dbName: 'ari' })
  })

  it("does not keep another database mode's DATABASE_URL", async () => {
    // Local Supabase's database, which connects.
    const supabase = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
    vi.stubEnv('ARI_TEST_PG_URLS', supabase)
    afterCreating('ari')
    fs.writeFileSync(
      envFile(),
      `ARI_DB_MODE=supabaselocal\nDATABASE_URL=${supabase}\nBETTER_AUTH_SECRET=s\n`,
    )

    await (await installer()).setupLocalPostgres(target)

    expect(ran()).toContain('createdb ari')
    expect(databaseUrl()).toBe(url('ari'))
  })

  it('explains a missing PostgreSQL role and creates nothing', async () => {
    vi.stubEnv('ARI_TEST_PSQL_ERROR', 'FATAL:  role "you" does not exist')

    const result = await (await installer()).setupLocalPostgres(target)

    expect(ran().filter((line) => line.startsWith('createdb'))).toEqual([])
    expect(schemaSentTo()).toEqual([])
    expect(result.dbCreated).toBe(false)
    expect(printed()).toContain('Your macOS account has no PostgreSQL role')
    expect(databaseUrl()).toBeNull()
  })

  it('names security software when pnpm install fails', async () => {
    const result = await (await installer()).installDependencies(target)

    expect(ran()).toEqual(['pnpm install'])
    expect(result.depsInstalled).toBe(false)
    expect(printed()).toContain('operation not permitted')
    expect(printed()).toContain('Bitdefender Safe Files')
  })
})
