/**
 * Tests for the installer's pure helpers. Its download step is tested against
 * real git repositories in install.lab.test.ts.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { upsertEnvVars } from '@/lib/env-file'

type CloneResult = {
  cloned: boolean
  dir: string | null
  depsInstalled?: boolean
  fatal?: string[]
}
type DbResult = { dbCreated?: boolean; supabaseStarted?: boolean } | null
type Installer = {
  concludeInstall: (result: CloneResult | null, db: DbResult, opts?: { dirFile?: string }) => number
  reportFatal: (result: CloneResult | null) => boolean
  installOutcome: (result: CloneResult | null) => string
  isYes: (answer: unknown, defaultYes: boolean) => boolean
  manualCloneCommand: (branch: string, repoUrl: string, targetDir?: string) => string
  parseWindowsPostgresServices: (json: string) => WinService[]
  pickWindowsPostgres: (services: WinService[], versions: string[]) => WinPostgres
  printWindowsAuthRecovery: (pg: WinPostgres) => void
  ariDatabaseUrl: (password: string, database?: string) => string
  ariPasswordFromEnv: (text: string) => string | null
  decideDatabaseAction: (state: { owner: string | null; objectCount: number }) => string
  isLocalDatabaseUrl: (url: string) => boolean
  ariSetupSql: (
    roleAction: string,
    dbAction: string,
    verifier: string,
    serverVersion: number,
  ) => string[]
  parseAriDatabaseState: (row: string) => {
    roleExists: boolean
    ownsOtherDatabases: boolean
    roleIsOurs: boolean
    serverVersion: number
    owner: string | null
  }
  planAriRole: (state: {
    roleExists: boolean
    workingPassword: string | null
    roleIsOurs: boolean
    ownsOtherDatabases: boolean
    databaseInUse: boolean
  }) => string
  readEnvValue: (text: string, key: string) => string | null
  scramVerifier: (password: string, salt?: Buffer, iterations?: number) => string
  upsertEnvVars: (source: string, updates: Record<string, string | null>) => string
  writeInstallerEnvFile: (
    targetDir: string,
    opts: { dbMode: string; dbUrl?: string | null },
  ) => void
}
type WinService = { service: string; version: string; dataDir: string | null; running: boolean }
type WinPostgres = { version: string; service: string; dataDir: string }

let installer: Installer

beforeAll(async () => {
  // Defines everything, runs nothing.
  vi.stubEnv('ARI_INSTALLER_IMPORT_ONLY', '1')
  installer = (await import('@/scripts/install.mjs')) as unknown as Installer
})

describe('isYes', () => {
  it.each([['y'], ['Y'], ['yes'], ['YES'], [' yes ']])('reads %j as yes', (answer) => {
    expect(installer.isYes(answer, false)).toBe(true)
  })

  it.each([['n'], ['no'], ['yikes'], ['yeah'], ['ok'], ['/Users/you/ARI'], ['y n']])(
    'reads %j as no',
    (answer) => {
      expect(installer.isYes(answer, true)).toBe(false)
    },
  )

  it('uses the default for an empty answer', () => {
    expect(installer.isYes('', true)).toBe(true)
    expect(installer.isYes('  ', false)).toBe(false)
  })
})

describe('installOutcome', () => {
  it('is complete only when ARI was downloaded and its dependencies installed', () => {
    expect(installer.installOutcome({ cloned: true, dir: '/x', depsInstalled: true })).toBe(
      'complete',
    )
  })

  it('says when the dependencies are missing', () => {
    expect(installer.installOutcome({ cloned: true, dir: '/x', depsInstalled: false })).toBe(
      'dependencies-missing',
    )
  })

  it.each([
    [null],
    [{ cloned: false, dir: null }],
    [{ cloned: false, dir: '/x' }],
    [{ cloned: true, dir: null }],
  ])('is not installed for %j', (result) => {
    expect(installer.installOutcome(result as CloneResult | null)).toBe('not-installed')
  })
})

describe('manualCloneCommand', () => {
  it('clones main without a branch flag, into a remote named upstream', () => {
    expect(installer.manualCloneCommand('main', 'https://example.test/ari.git', '/tmp/ARI')).toBe(
      'git clone --origin upstream https://example.test/ari.git "/tmp/ARI"',
    )
  })

  it('names another branch', () => {
    expect(installer.manualCloneCommand('develop', 'https://example.test/ari.git')).toBe(
      'git clone --origin upstream --branch develop https://example.test/ari.git',
    )
  })
})

describe('the end of the install', () => {
  const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g
  let printed: string[]
  let scratch: string
  let dirFile: string

  beforeEach(() => {
    printed = []
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(' ').replace(ANSI, ''))
    })
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-install-end-'))
    dirFile = path.join(scratch, 'install-dir')
  })
  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(scratch, { recursive: true, force: true })
  })

  const screen = () => printed.join('\n')
  const noted = () => (fs.existsSync(dirFile) ? fs.readFileSync(dirFile, 'utf8') : null)

  describe('when ARI was installed', () => {
    const installed = { cloned: true, dir: '/home/you/ARI', depsInstalled: true }

    it('says so, and exits 0', () => {
      expect(installer.concludeInstall(installed, {}, { dirFile })).toBe(0)
      expect(screen()).toContain('Installation Complete!')
      expect(screen()).not.toContain('Not Finished')
    })

    it('says how to start ARI', () => {
      installer.concludeInstall(installed, {}, { dirFile })

      expect(screen()).toContain('To start ARI')
      expect(screen()).toMatch(/ari(\.cmd)? start/)
    })

    it('tells the shell wrapper which folder to move into', () => {
      installer.concludeInstall(installed, {}, { dirFile })

      expect(noted()).toBe('/home/you/ARI')
    })
  })

  describe('when ARI was downloaded but its dependencies were not installed', () => {
    const halfDone = { cloned: true, dir: '/home/you/ARI', depsInstalled: false }

    it('does not call the install complete, and exits 1', () => {
      expect(installer.concludeInstall(halfDone, null, { dirFile })).toBe(1)
      expect(screen()).toContain('Installation Not Finished')
      expect(screen()).not.toContain('Installation Complete!')
    })

    it('says what is missing and how to finish', () => {
      installer.concludeInstall(halfDone, null, { dirFile })

      expect(screen()).toContain('its dependencies were not installed')
      expect(screen()).toContain('cd "/home/you/ARI" && pnpm install')
    })

    it('still notes the folder, which is there to be finished', () => {
      installer.concludeInstall(halfDone, null, { dirFile })

      expect(noted()).toBe('/home/you/ARI')
    })
  })

  describe.each([
    ['nothing was downloaded', { cloned: false, dir: null }],
    ['the download failed', { cloned: false, dir: null, depsInstalled: false }],
    // A folder was chosen, but nothing usable is in it.
    ['the download failed after a folder was chosen', { cloned: false, dir: '/home/you/ARI' }],
    ['there is no result at all', null],
  ])('when %s', (_name, result) => {
    it('does not call the install complete, and exits 1', () => {
      expect(installer.concludeInstall(result, null, { dirFile })).toBe(1)
      expect(screen()).toContain('Installation Not Finished')
      expect(screen()).not.toContain('Installation Complete!')
    })

    it('says ARI was not downloaded and how to get it by hand', () => {
      installer.concludeInstall(result, null, { dirFile })

      expect(screen()).toContain('ARI itself was not downloaded')
      expect(screen()).toContain(
        'git clone --origin upstream https://github.com/ARIsoftware/ARI.git',
      )
      expect(screen()).not.toContain('To start ARI, navigate')
    })

    it('notes no folder, so the shell wrapper has nowhere to move into', () => {
      installer.concludeInstall(result, null, { dirFile })

      expect(noted()).toBeNull()
    })
  })

  it('works without a place to note the folder', () => {
    const installed = { cloned: true, dir: '/home/you/ARI', depsInstalled: true }

    expect(installer.concludeInstall(installed, {}, { dirFile: '' })).toBe(0)
  })

  it('is not stopped by a note that cannot be written', () => {
    const installed = { cloned: true, dir: '/home/you/ARI', depsInstalled: true }
    const unwritable = path.join(scratch, 'no-such-folder', 'install-dir')

    expect(installer.concludeInstall(installed, {}, { dirFile: unwritable })).toBe(0)
  })

  describe('reportFatal', () => {
    it('prints the headline and every detail, and says it did', () => {
      const result = {
        cloned: false,
        dir: null,
        fatal: ['ARI 2.0.99 is not a released version.', 'See the list.', 'Or leave it unset.'],
      }

      expect(installer.reportFatal(result)).toBe(true)
      expect(screen()).toContain('ARI 2.0.99 is not a released version.')
      expect(screen()).toContain('See the list.')
      expect(screen()).toContain('Or leave it unset.')
    })

    it.each([
      [{ cloned: true, dir: '/x', depsInstalled: true }],
      [{ cloned: false, dir: null }],
      [null],
    ])('prints nothing for %j', (result) => {
      expect(installer.reportFatal(result as CloneResult | null)).toBe(false)
      expect(printed).toEqual([])
    })
  })
})

describe('the Windows Postgres that rejected our password', () => {
  const pathName = (v: string, dataDir: string) =>
    `"C:\\Program Files\\PostgreSQL\\${v}\\bin\\pg_ctl.exe" runservice -N "postgresql-x64-${v}" -D "${dataDir}" -w`

  it('reads the service name, version, data folder and state', () => {
    const json = JSON.stringify({
      Name: 'postgresql-x64-16',
      State: 'Running',
      PathName: pathName('16', 'D:\\pgdata'),
    })
    expect(installer.parseWindowsPostgresServices(json)).toEqual([
      { service: 'postgresql-x64-16', version: '16', dataDir: 'D:\\pgdata', running: true },
    ])
  })

  it('reads an unquoted data folder, and ignores services that are not EDB Postgres', () => {
    const json = JSON.stringify([
      {
        Name: 'postgresql-x64-15',
        State: 'Stopped',
        PathName: 'pg_ctl.exe runservice -D C:\\pg15 -w',
      },
      { Name: 'postgresql-other', State: 'Running', PathName: '' },
    ])
    expect(installer.parseWindowsPostgresServices(json)).toEqual([
      { service: 'postgresql-x64-15', version: '15', dataDir: 'C:\\pg15', running: false },
    ])
  })

  it.each([[''], ['not json'], ['null']])('finds no services in %j', (json) => {
    expect(installer.parseWindowsPostgresServices(json)).toEqual([])
  })

  it('names the running service over a newer stopped one', () => {
    const services = [
      { service: 'postgresql-x64-18', version: '18', dataDir: 'C:\\pg18', running: false },
      { service: 'postgresql-x64-16', version: '16', dataDir: 'D:\\pgdata', running: true },
    ]
    expect(installer.pickWindowsPostgres(services, ['18', '16'])).toEqual({
      version: '16',
      service: 'postgresql-x64-16',
      dataDir: 'D:\\pgdata',
    })
  })

  it('names the newest service when none is running', () => {
    const services = [
      { service: 'postgresql-x64-9.6', version: '9.6', dataDir: null, running: false },
      { service: 'postgresql-x64-15', version: '15', dataDir: null, running: false },
    ]
    expect(installer.pickWindowsPostgres(services, [])).toEqual({
      version: '15',
      service: 'postgresql-x64-15',
      dataDir: 'C:\\Program Files\\PostgreSQL\\15\\data',
    })
  })

  it('falls back to the newest folder on disk, then to 17', () => {
    expect(installer.pickWindowsPostgres([], ['16', '14']).service).toBe('postgresql-x64-16')
    expect(installer.pickWindowsPostgres([], [])).toEqual({
      version: '17',
      service: 'postgresql-x64-17',
      dataDir: 'C:\\Program Files\\PostgreSQL\\17\\data',
    })
  })

  it('puts that install in the recovery steps', () => {
    const printed: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(' '))
    })
    try {
      installer.printWindowsAuthRecovery({
        version: '16',
        service: 'postgresql-x64-16',
        dataDir: 'D:\\pgdata',
      })
    } finally {
      vi.restoreAllMocks()
    }
    const screen = printed.join('\n')
    expect(screen).toContain('winget uninstall PostgreSQL.PostgreSQL.16')
    expect(screen).toContain('Stop-Service postgresql-x64-16')
    expect(screen).toContain('Start-Service postgresql-x64-16')
    expect(screen).toContain('D:\\pgdata\\pg_hba.conf')
    expect(screen).toContain('Back them up first')
    expect(screen).not.toMatch(/17/)
  })
})

describe("ARI's own database login", () => {
  it('builds its DATABASE_URL over TCP, with the password encoded', () => {
    expect(installer.ariDatabaseUrl('abc-DEF_123')).toBe(
      'postgresql://ari:abc-DEF_123@127.0.0.1:5432/ari',
    )
    expect(installer.ariDatabaseUrl('abc-DEF_123', 'postgres')).toBe(
      'postgresql://ari:abc-DEF_123@127.0.0.1:5432/postgres',
    )
  })

  it.each([
    ['DATABASE_URL=postgresql://ari:abc-DEF_123@127.0.0.1:5432/ari', 'abc-DEF_123'],
    ['DATABASE_URL="postgresql://ari:abc-DEF_123@127.0.0.1:5432/ari"', 'abc-DEF_123'],
    ["DATABASE_URL='postgres://ari:abc-DEF_123@127.0.0.1:5432/ari'", 'abc-DEF_123'],
    ['DATABASE_URL=postgresql://postgres:abc-DEF_123@127.0.0.1:5432/ari', null],
    ['DATABASE_URL=postgresql://ari:short@127.0.0.1:5432/ari', null],
    ['DATABASE_URL=postgresql://ari:has%20space1@127.0.0.1:5432/ari', null],
    ['DATABASE_URL=postgresql://ari:%E0%A4%A@127.0.0.1:5432/ari', null],
    ['export DATABASE_URL=postgresql://ari:abc-DEF_123@127.0.0.1:5432/ari', 'abc-DEF_123'],
    ['OTHER=1', null],
  ])('reads the ari password from %j', (text, expected) => {
    expect(installer.ariPasswordFromEnv(`# x\n${text}\n`)).toBe(expected)
  })

  it.each([
    [
      't|f|t|170004|',
      {
        roleExists: true,
        ownsOtherDatabases: false,
        roleIsOurs: true,
        serverVersion: 170004,
        owner: null,
      },
    ],
    [
      'f|f|f|140011|postgres',
      {
        roleExists: false,
        ownsOtherDatabases: false,
        roleIsOurs: false,
        serverVersion: 140011,
        owner: 'postgres',
      },
    ],
    [
      't|t|f|150000|ari\n',
      {
        roleExists: true,
        ownsOtherDatabases: true,
        roleIsOurs: false,
        serverVersion: 150000,
        owner: 'ari',
      },
    ],
  ])('reads the state row %j', (row, expected) => {
    expect(installer.parseAriDatabaseState(row)).toEqual(expected)
  })

  it.each([
    [{ owner: null, objectCount: 0 }, 'create'],
    [{ owner: 'ari', objectCount: 12 }, 'use'],
    [{ owner: 'postgres', objectCount: 0 }, 'adopt'],
    [{ owner: 'postgres', objectCount: 3 }, 'refuse'],
  ])('decides what to do with database "ari": %j → %s', (state, expected) => {
    expect(installer.decideDatabaseAction(state)).toBe(expected)
  })

  const role = {
    roleExists: true,
    workingPassword: null,
    roleIsOurs: true,
    ownsOtherDatabases: false,
    databaseInUse: false,
  }
  it.each([
    [{ ...role, roleExists: false, roleIsOurs: false }, 'create'],
    [{ ...role, workingPassword: 'abc-DEF_123', databaseInUse: true }, 'keep'],
    [{ ...role, workingPassword: 'abc-DEF_123', ownsOtherDatabases: true }, 'keep'],
    [{ ...role, roleIsOurs: false }, 'refuse-not-ours'],
    [{ ...role, ownsOtherDatabases: true }, 'refuse-not-ours'],
    [{ ...role, databaseInUse: true }, 'refuse-in-use'],
    [role, 'reset'],
  ])('decides what to do with role "ari": %j → %s', (state, expected) => {
    expect(installer.planAriRole(state)).toBe(expected)
  })

  it('is not a superuser on PostgreSQL 15+, and may set the one setting setup.sql needs', () => {
    expect(installer.ariSetupSql('create', 'create', 'V', 150000)).toEqual([
      "CREATE ROLE ari LOGIN CREATEROLE PASSWORD 'V'; " +
        "COMMENT ON ROLE ari IS 'ARI database login, created by the ARI installer';",
      'GRANT SET ON PARAMETER session_replication_role TO ari;',
      'CREATE DATABASE ari OWNER ari;',
    ])
  })

  it('is a superuser on PostgreSQL 14 and older, which cannot grant that setting', () => {
    expect(installer.ariSetupSql('reset', 'adopt', 'V', 140011)).toEqual([
      "ALTER ROLE ari LOGIN SUPERUSER PASSWORD 'V';",
      'ALTER DATABASE ari OWNER TO ari;',
    ])
  })

  it('keeps the password and the database when both are in place', () => {
    expect(installer.ariSetupSql('keep', 'use', 'V', 170004)).toEqual([
      'ALTER ROLE ari LOGIN CREATEROLE;',
      'GRANT SET ON PARAMETER session_replication_role TO ari;',
    ])
  })

  it.each([
    ['postgresql://ari:x@127.0.0.1:5432/ari', true],
    ['postgresql://postgres@localhost:5432/ari', true],
    ['postgresql://ari:x@[::1]:5432/ari', true],
    ['postgresql:///ari', true],
    ['postgresql://u:p@db.abc.supabase.co:5432/postgres', false],
    ['not a url', false],
  ])('knows whether %s is on this machine', (url, expected) => {
    expect(installer.isLocalDatabaseUrl(url)).toBe(expected)
  })

  // RFC 7677 section 3: user "user", password "pencil". A verifier is right
  // when the RFC's client proof and server signature check out against it.
  it('stores a SCRAM-SHA-256 verifier that matches the RFC 7677 exchange', () => {
    const salt = Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64')
    const verifier = installer.scramVerifier('pencil', salt, 4096)
    const match = /^SCRAM-SHA-256\$4096:([^$]+)\$([^:]+):(.+)$/.exec(verifier)
    expect(match?.[1]).toBe('W22ZaJ0SNY7soEsUEjb6gQ==')
    const storedKey = Buffer.from(match![2], 'base64')
    const serverKey = Buffer.from(match![3], 'base64')

    const nonce = 'rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0'
    const authMessage = [
      'n=user,r=rOprNGfwEbeRWgbNEkqO',
      `r=${nonce},s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096`,
      `c=biws,r=${nonce}`,
    ].join(',')
    const hmac = (key: Buffer, text: string) =>
      crypto.createHmac('sha256', key).update(text).digest()

    expect(hmac(serverKey, authMessage).toString('base64')).toBe(
      '6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=',
    )
    const proof = Buffer.from('dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=', 'base64')
    const signature = hmac(storedKey, authMessage)
    const clientKey = Buffer.from(proof.map((byte, i) => byte ^ signature[i]))
    expect(crypto.createHash('sha256').update(clientKey).digest()).toEqual(storedKey)
  })

  it('uses a fresh salt each time', () => {
    expect(installer.scramVerifier('pencil-pencil')).not.toBe(
      installer.scramVerifier('pencil-pencil'),
    )
  })
})

describe('.env.local, as the installer writes it', () => {
  let dir: string
  const envFile = () => path.join(dir, '.env.local')
  const read = () => fs.readFileSync(envFile(), 'utf8')
  const backups = () => fs.readdirSync(dir).filter((f) => f.startsWith('.env.local-backup-'))

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-install-env-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it.each([
    ['A=1\nB=2\n', { A: 'x', C: 'y' }],
    ['A=1\r\n# note\r\nB=2', { B: null }],
    ['', { A: 'has space', B: 'quote"and\\slash' }],
    ['A=1\n\n\n', { Z: 'line\nbreak' }],
    ['export A=1\n  export B=2\nC=3\n', { A: 'x', B: null, C: 'y' }],
  ])('merges like lib/env-file.ts does: %j', (source, updates) => {
    expect(installer.upsertEnvVars(source, updates)).toBe(upsertEnvVars(source, updates))
  })

  it.each([
    ['KEY=value', 'value'],
    ['  KEY = value ', 'value'],
    ['KEY="a \\"b\\" c"', 'a "b" c'],
    ['KEY=', ''],
    ['KEY=1\nKEY=2', '2'],
    ["KEY='single quoted'", 'single quoted'],
    ['KEY=bare # comment', 'bare'],
    ['KEY="quoted" # comment', 'quoted'],
    ['export KEY=exported', 'exported'],
    ['OTHER=1', null],
  ])('reads a value from %j', (text, expected) => {
    expect(installer.readEnvValue(text, 'KEY')).toBe(expected)
  })

  it('writes a new file with a secret and the database', () => {
    installer.writeInstallerEnvFile(dir, {
      dbMode: 'postgres',
      dbUrl: 'postgresql://ari:p@127.0.0.1:5432/ari',
    })
    expect(installer.readEnvValue(read(), 'ARI_DB_MODE')).toBe('postgres')
    expect(installer.readEnvValue(read(), 'DATABASE_URL')).toBe(
      'postgresql://ari:p@127.0.0.1:5432/ari',
    )
    expect(installer.readEnvValue(read(), 'BETTER_AUTH_SECRET')?.length).toBeGreaterThan(40)
    expect(backups()).toEqual([])
  })

  it('keeps the secret and every other line of an existing file, and backs it up', () => {
    const before = [
      'BETTER_AUTH_SECRET=keep-me',
      'DATABASE_URL=postgresql://postgres@localhost:5432/ari',
      'OPENAI_API_KEY=sk-mine',
      '',
    ].join('\n')
    fs.writeFileSync(envFile(), before)

    installer.writeInstallerEnvFile(dir, {
      dbMode: 'postgres',
      dbUrl: 'postgresql://ari:p@127.0.0.1:5432/ari',
    })

    expect(installer.readEnvValue(read(), 'BETTER_AUTH_SECRET')).toBe('keep-me')
    expect(installer.readEnvValue(read(), 'OPENAI_API_KEY')).toBe('sk-mine')
    expect(installer.readEnvValue(read(), 'DATABASE_URL')).toBe(
      'postgresql://ari:p@127.0.0.1:5432/ari',
    )
    expect(installer.readEnvValue(read(), 'ARI_DB_MODE')).toBe('postgres')
    expect(backups()).toHaveLength(1)
    expect(fs.readFileSync(path.join(dir, backups()[0]), 'utf8')).toBe(before)
  })

  it('leaves the database alone when it has none to give', () => {
    fs.writeFileSync(
      envFile(),
      'ARI_DB_MODE=postgres\nBETTER_AUTH_SECRET=s\nDATABASE_URL=postgresql://mine\n',
    )
    installer.writeInstallerEnvFile(dir, { dbMode: 'postgres', dbUrl: null })
    expect(installer.readEnvValue(read(), 'DATABASE_URL')).toBe('postgresql://mine')
    expect(backups()).toEqual([])
  })

  it('drops the database of another mode, so /welcome asks again', () => {
    fs.writeFileSync(
      envFile(),
      'ARI_DB_MODE=postgres\nBETTER_AUTH_SECRET=s\nDATABASE_URL=postgresql://mine\n',
    )
    installer.writeInstallerEnvFile(dir, { dbMode: 'supabasecloud' })
    expect(installer.readEnvValue(read(), 'DATABASE_URL')).toBeNull()
    expect(installer.readEnvValue(read(), 'ARI_DB_MODE')).toBe('supabasecloud')
    expect(installer.readEnvValue(read(), 'BETTER_AUTH_SECRET')).toBe('s')
  })

  it('keeps the database of a file that predates ARI_DB_MODE', () => {
    fs.writeFileSync(envFile(), 'BETTER_AUTH_SECRET=s\nDATABASE_URL=postgresql://mine\n')
    installer.writeInstallerEnvFile(dir, { dbMode: 'postgres' })
    expect(installer.readEnvValue(read(), 'DATABASE_URL')).toBe('postgresql://mine')
  })

  it('adds a secret to an existing file that has an empty one', () => {
    fs.writeFileSync(envFile(), 'BETTER_AUTH_SECRET=\n')
    installer.writeInstallerEnvFile(dir, { dbMode: 'supabasecloud' })
    expect(installer.readEnvValue(read(), 'BETTER_AUTH_SECRET')?.length).toBeGreaterThan(40)
  })
})
