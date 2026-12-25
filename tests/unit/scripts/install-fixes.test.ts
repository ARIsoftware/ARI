import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse } from 'dotenv'

let m: any
beforeAll(async () => {
  vi.stubEnv('ARI_INSTALLER_IMPORT_ONLY', '1')
  m = await import('@/scripts/install.mjs')
})

describe('files', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-fix-'))
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it.each(['postgres', 'supabasecloud'])('sets .env.supabase.local aside for %s', (dbMode) => {
    fs.writeFileSync(path.join(dir, '.env.supabase.local'), 'DATABASE_URL=old\n')
    m.writeInstallerEnvFile(dir, { dbMode, dbUrl: null })
    expect(fs.existsSync(path.join(dir, '.env.supabase.local'))).toBe(false)
    const [backup] = fs.readdirSync(dir).filter((f) => f.startsWith('.env.supabase.local-backup-'))
    expect(parse(fs.readFileSync(path.join(dir, backup), 'utf8')).DATABASE_URL).toBe('old')
  })
  it('keeps it for Local Supabase', () => {
    fs.writeFileSync(path.join(dir, '.env.supabase.local'), 'DATABASE_URL=old\n')
    m.writeInstallerEnvFile(dir, { dbMode: 'supabaselocal' })
    expect(fs.existsSync(path.join(dir, '.env.supabase.local'))).toBe(true)
  })
  it('knows ARI from another Node project', () => {
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"my-shop"}')
    expect(m.isAriCheckout(dir)).toBe(false)
    expect(m.isAriCheckout(process.cwd())).toBe(true)
  })
  it.each([
    ['nothing', null, false],
    ['the client only', 'lib/postgresql/16/bin/pg_isready', false],
    ['Debian, Ubuntu', 'lib/postgresql/16/bin/postgres', true],
    ['Arch, Fedora', 'bin/postgres', true],
    ['openSUSE', 'lib/postgresql16/bin/postgres', true],
    ['postgresql.org RPMs', 'pgsql-17/bin/postgres', true],
  ])('finds a Linux server: %s', (_n, file, found) => {
    if (file) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      fs.writeFileSync(path.join(dir, file), '')
    }
    vi.stubEnv('PATH', '/usr/bin:/bin')
    expect(m.findLinuxPostgresServer([path.join(dir, 'lib/postgresql'), dir])).toBe(found)
  })
})

it('picks the Homebrew PostgreSQL to use', () => {
  expect(m.parseMacPostgresFormulas('libpq\npostgresql@14\npostgresql@18\n')).toEqual([
    'postgresql@18',
    'postgresql@14',
  ])
  expect(m.parseMacPostgresFormulas('postgresql@18\npostgresql@17')[0]).toBe('postgresql@17')
  expect(m.parseMacPostgresFormulas(null)).toEqual([])
})

it('sets up new servers with password logins and no trust', () => {
  const linux = m.TOOLS.find((t: { id: string }) => t.id === 'postgresql').installCmds.linux
  for (const mgr of ['dnf', 'pacman', 'zypper']) {
    expect(linux[mgr]).toContain('--auth-local=peer --auth-host=scram-sha-256')
    execFileSync('sh', ['-n', '-c', linux[mgr]])
  }
})

it('finds the archive for this computer in Supabase checksums', () => {
  const h = 'a'.repeat(64)
  const text = `${h}  supabase_3.8.0_linux_amd64.deb\n${h}  supabase_3.8.0_linux_amd64.tar.gz\n`
  expect(m.supabaseLinuxAsset(text, 'amd64')).toEqual({
    name: 'supabase_3.8.0_linux_amd64.tar.gz',
    sha256: h,
  })
  expect(m.supabaseLinuxAsset(text, 'arm64')).toBeNull()
})

it('asks again when Local Supabase cannot run', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const answers = ['2', '1']
  expect(
    await m.chooseDatabaseMode({
      ask: async () => answers.shift(),
      supabaseReady: async () => false,
    }),
  ).toBe('postgres')
  vi.restoreAllMocks()
})

describe('the Node.js minimum', () => {
  const min = () =>
    /MIN_NODE_VERSION = '([\d.]+)'/.exec(fs.readFileSync('scripts/install.mjs', 'utf8'))![1]
  it('is the same in both launchers', () => {
    expect(fs.readFileSync('scripts/install.sh', 'utf8')).toContain(`MIN_NODE="${min()}"`)
    expect(fs.readFileSync('scripts/install.ps1', 'utf8')).toContain(`$MinNode = "${min()}"`)
  })
  it.each([
    ['18.20.8', false],
    ['20.20.2', false],
    ['22.13.0', false],
    ['22.19.0', true],
    ['24.1.0', true],
    ['0', false],
  ])('install.sh judges %s', (v, ok) => {
    const src = fs.readFileSync('scripts/install.sh', 'utf8')
    const fn = src.slice(src.indexOf('version_at_least() {'), src.indexOf('install_node() {'))
    const out = execFileSync(
      'bash',
      ['-c', `${fn}\nversion_at_least ${v} ${min()} && echo yes || echo no`],
      { encoding: 'utf8' },
    )
    expect(out.trim()).toBe(ok ? 'yes' : 'no')
  })
})
