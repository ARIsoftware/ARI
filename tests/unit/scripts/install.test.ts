/**
 * Tests for the installer's pure helpers. Its download step is tested against
 * real git repositories in install.lab.test.ts.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { canWriteEnvValue, formatEnvValue, upsertEnvVars } from '@/lib/env-file'
import { hardEnvValues, loadLikeNext } from '../lib/env-file-fixtures'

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
  existingDatabaseUrl: (
    text: string,
    dbMode: string,
  ) => { url: string } | { unreadable: true } | null
  formatEnvValue: (value: string) => string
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
  parseDatabaseChoice: (answer: string) => string | null
  chooseDatabaseMode: (opts?: { ask?: (prompt: string) => Promise<string> }) => Promise<string>
  pickMacDatabase: (
    objectCount: (name: string) => number | null,
  ) => { name: string; action: 'create' | 'use' } | null
  dependenciesCheck: (result: CloneResult | null) => { name: string; ok: boolean; detail: string }
  scramVerifier: (password: string, salt?: Buffer, iterations?: number) => string
  upsertEnvVars: (source: string, updates: Record<string, string | null>) => string
  writeInstallerEnvFile: (
    targetDir: string,
    opts: { dbMode: string; dbUrl?: string | null },
  ) => void
}
type InstallEnv = { platform: string; pkgMgr: string; npmPrefix: () => string | null }
type Tool = { id: string; name: string; required: boolean; installCmds: unknown }
type ToolInstaller = {
  TOOLS: Tool[]
  getInstallCmd: (cmds: unknown, env: InstallEnv) => string | null
  installPrompt: (tool: Tool) => { label: string; defaultYes: boolean }
  detectClaudeCode: () => { installed: boolean; version: string | null }
  canWriteNpmPrefix: (prefix: string) => boolean
  pacmanUpgradeCmd: (cmd: string, opts: { omarchy: () => boolean }) => string | null
}
type WinService = { service: string; version: string; dataDir: string | null; running: boolean }
type WinPostgres = { version: string; service: string; dataDir: string }

let installer: Installer & ToolInstaller

const posix = process.platform === 'win32' ? describe.skip : describe

beforeAll(async () => {
  // Defines everything, runs nothing.
  vi.stubEnv('ARI_INSTALLER_IMPORT_ONLY', '1')
  installer = (await import('@/scripts/install.mjs')) as unknown as Installer & ToolInstaller
})

describe('install commands for tools that come from npm', () => {
  let prefix: string
  const isRoot = process.getuid?.() === 0

  beforeEach(() => {
    prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-install-npm-'))
  })
  afterEach(() => {
    fs.chmodSync(prefix, 0o755)
    fs.rmSync(prefix, { recursive: true, force: true })
  })

  const cmdFor = (id: string, platform: string, pkgMgr: string, npmPrefix: string | null) => {
    const tool = installer.TOOLS.find((t) => t.id === id)
    if (!tool) throw new Error(`no tool ${id}`)
    const lookup = vi.fn(() => npmPrefix)
    return {
      cmd: installer.getInstallCmd(tool.installCmds, { platform, pkgMgr, npmPrefix: lookup }),
      lookup,
    }
  }

  it('installs pnpm from the Arch repos, which works without npm (Omarchy)', () => {
    const { cmd, lookup } = cmdFor('pnpm', 'linux', 'pacman', null)
    expect(cmd).toBe('sudo pacman -S --noconfirm pnpm')
    expect(lookup).not.toHaveBeenCalled()
  })

  it.each([
    ['apt', 'sudo apt-get install -y npm'],
    ['dnf', 'sudo dnf install -y npm'],
    ['zypper', 'sudo zypper install -y npm'],
  ])('installs npm first on %s when node came without it', (pkgMgr, installNpm) => {
    expect(cmdFor('pnpm', 'linux', pkgMgr, null).cmd).toBe(
      `${installNpm} && sudo npm install -g pnpm`,
    )
  })

  it('installs npm first for the Vercel CLI on Arch, too', () => {
    expect(cmdFor('vercel', 'linux', 'pacman', null).cmd).toBe(
      'sudo pacman -S --noconfirm npm && sudo npm install -g vercel',
    )
  })

  it('offers no command without npm and a package manager that can install it', () => {
    expect(cmdFor('pnpm', 'linux', 'unknown', null).cmd).toBeNull()
  })

  it('needs no sudo when npm installs globals into a folder of the user (nvm, mise, fnm)', () => {
    expect(cmdFor('pnpm', 'linux', 'apt', prefix).cmd).toBe('npm install -g pnpm')
    expect(fs.existsSync(path.join(prefix, 'lib'))).toBe(false)
  })

  it.skipIf(isRoot || process.platform === 'win32')(
    'uses sudo when npm installs globals where only root can write (/usr)',
    () => {
      fs.chmodSync(prefix, 0o555)
      expect(cmdFor('pnpm', 'linux', 'apt', prefix).cmd).toBe('sudo npm install -g pnpm')
      expect(cmdFor('vercel', 'linux', 'dnf', prefix).cmd).toBe('sudo npm install -g vercel')
    },
  )

  it.skipIf(isRoot || process.platform === 'win32')(
    'uses sudo when either folder npm writes to is not writable',
    () => {
      fs.mkdirSync(path.join(prefix, 'bin'), { mode: 0o555 })
      expect(installer.canWriteNpmPrefix(prefix)).toBe(false)
      fs.chmodSync(path.join(prefix, 'bin'), 0o755)
      expect(installer.canWriteNpmPrefix(prefix)).toBe(true)
    },
  )

  it('installs Claude Code on Linux with its native installer, whatever the package manager', () => {
    for (const pkgMgr of ['apt', 'dnf', 'pacman', 'zypper', 'unknown']) {
      const { cmd, lookup } = cmdFor('claude-code', 'linux', pkgMgr, null)
      expect(cmd).toBe('curl -fsSL https://claude.ai/install.sh | bash')
      expect(lookup).not.toHaveBeenCalled()
    }
  })

  it('keeps macOS on Homebrew and Windows on npm, without looking at npm', () => {
    expect(cmdFor('pnpm', 'darwin', 'brew', null).cmd).toBe('brew install pnpm')
    expect(cmdFor('claude-code', 'darwin', 'brew', null).cmd).toBe(
      'brew install --cask claude-code',
    )
    for (const [id, pkg] of [
      ['pnpm', 'pnpm'],
      ['vercel', 'vercel'],
      ['claude-code', '@anthropic-ai/claude-code'],
    ]) {
      const { cmd, lookup } = cmdFor(id, 'win32', 'winget', null)
      expect(cmd).toBe(`npm install -g ${pkg}`)
      expect(lookup).not.toHaveBeenCalled()
    }
  })

  it('still picks the command of the package manager in use', () => {
    const gh = installer.TOOLS.find((t) => t.id === 'gh')!
    const env = { platform: 'linux', pkgMgr: 'pacman', npmPrefix: () => null }
    expect(installer.getInstallCmd(gh.installCmds, env)).toBe(
      'sudo pacman -S --noconfirm github-cli',
    )
    expect(installer.getInstallCmd(gh.installCmds, { ...env, pkgMgr: 'apt' })).toMatch(
      /apt-get install -y gh$/,
    )
  })
})

describe('the question asked before installing a tool', () => {
  const tool = (id: string) => {
    const found = installer.TOOLS.find((t) => t.id === id)
    if (!found) throw new Error(`no tool ${id}`)
    return found
  }

  it('makes Claude Code optional, and Enter skips it: ARI works with any AI, or none', () => {
    const claude = tool('claude-code')
    expect(claude.required).toBe(false)
    expect(installer.installPrompt(claude)).toEqual({
      label: expect.stringContaining('Install Claude Code? '),
      defaultYes: false,
    })
    expect(installer.installPrompt(claude).label).toContain('(optional)')
  })

  it('installs a required tool on Enter, without calling it optional', () => {
    expect(installer.installPrompt(tool('pnpm'))).toEqual({
      label: 'Install pnpm?',
      defaultYes: true,
    })
  })

  it('installs cloudflared on Enter, though it is optional', () => {
    const prompt = installer.installPrompt(tool('cloudflared'))
    expect(prompt.defaultYes).toBe(true)
    expect(prompt.label).toContain('(optional)')
  })
})

posix('finding Claude Code after its native installer on Linux', () => {
  let home: string
  const nativeBin = () => path.join(home, '.local', 'bin', 'claude')

  // The installer reads the platform and the home folder when it loads.
  async function linuxInstaller(): Promise<ToolInstaller> {
    vi.stubEnv('ARI_PLATFORM', 'linux')
    vi.resetModules()
    return (await import('@/scripts/install.mjs')) as unknown as ToolInstaller
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-install-claude-'))
    const emptyBin = path.join(home, 'empty-bin')
    fs.mkdirSync(emptyBin)
    vi.stubEnv('HOME', home)
    // No `claude` on PATH, not even the one on this machine.
    vi.stubEnv('PATH', emptyBin)
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    // Keep the file-wide guard: an import without it runs the installer.
    vi.stubEnv('ARI_INSTALLER_IMPORT_ONLY', '1')
    fs.rmSync(home, { recursive: true, force: true })
  })

  it('finds it in ~/.local/bin, where the native installer puts it, when that is not on PATH', async () => {
    fs.mkdirSync(path.dirname(nativeBin()), { recursive: true })
    fs.writeFileSync(nativeBin(), '#!/bin/sh\necho "2.1.3 (Claude Code)"\n', { mode: 0o755 })
    expect((await linuxInstaller()).detectClaudeCode()).toEqual({
      installed: true,
      version: '2.1.3',
    })
  })

  it('reports it missing when neither PATH nor ~/.local/bin has it', async () => {
    expect((await linuxInstaller()).detectClaudeCode()).toEqual({
      installed: false,
      version: null,
    })
  })
})

describe('the system upgrade suggested when a pacman install fails', () => {
  const omarchy = () => true
  const arch = () => false

  it('is `omarchy update` on Omarchy, whose pacman hook refuses a direct pacman -Syu', () => {
    expect(installer.pacmanUpgradeCmd('sudo pacman -S --noconfirm pnpm', { omarchy })).toBe(
      'omarchy update',
    )
  })

  it('is a full pacman upgrade on any other Arch system, never a partial -Sy', () => {
    expect(installer.pacmanUpgradeCmd('sudo pacman -S --noconfirm pnpm', { omarchy: arch })).toBe(
      'sudo pacman -Syu',
    )
  })

  it('also follows a command that installs npm with pacman first', () => {
    const cmd = 'sudo pacman -S --noconfirm npm && sudo npm install -g vercel'
    expect(installer.pacmanUpgradeCmd(cmd, { omarchy: arch })).toBe('sudo pacman -Syu')
  })

  it.each([
    'sudo apt-get install -y gh',
    'brew install pnpm',
    'curl -fsSL https://claude.ai/install.sh | bash',
    'sudo npm install -g pnpm',
  ])('is not suggested, and Omarchy not looked for, after %s', (cmd) => {
    const lookup = vi.fn(() => true)
    expect(installer.pacmanUpgradeCmd(cmd, { omarchy: lookup })).toBeNull()
    expect(lookup).not.toHaveBeenCalled()
  })

  it('follows every pacman command the installer can run', () => {
    const env = { platform: 'linux', pkgMgr: 'pacman', npmPrefix: () => null }
    const pacmanCmds = installer.TOOLS.map((t) =>
      installer.getInstallCmd(t.installCmds, env),
    ).filter((cmd): cmd is string => !!cmd && cmd.includes('pacman'))
    expect(pacmanCmds.length).toBeGreaterThan(5)
    for (const cmd of pacmanCmds) {
      expect(installer.pacmanUpgradeCmd(cmd, { omarchy: arch })).toBe('sudo pacman -Syu')
    }
  })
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
    [{ ...role, roleIsOurs: false, workingPassword: 'abc-DEF_123' }, 'refuse-not-ours'],
    [{ ...role, ownsOtherDatabases: true }, 'refuse-not-ours'],
    [{ ...role, databaseInUse: true }, 'refuse-in-use'],
    [role, 'reset'],
  ])('decides what to do with role "ari": %j → %s', (state, expected) => {
    expect(installer.planAriRole(state)).toBe(expected)
  })

  it('is not a superuser on PostgreSQL 15+, and may set the one setting setup.sql needs', () => {
    expect(installer.ariSetupSql('create', 'create', 'V', 150000)).toEqual([
      "CREATE ROLE ari LOGIN CREATEROLE NOSUPERUSER PASSWORD 'V'; " +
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
    // NOSUPERUSER: a role made on PostgreSQL 14 or older stops being a superuser.
    expect(installer.ariSetupSql('keep', 'use', 'V', 170004)).toEqual([
      'ALTER ROLE ari LOGIN CREATEROLE NOSUPERUSER;',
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

describe('the database setup question', () => {
  it.each([
    ['', 'postgres'],
    ['1', 'postgres'],
    [' 1 ', 'postgres'],
    ['2', 'supabaselocal'],
    ['3', 'supabasecloud'],
  ])('reads %j as %s', (answer, mode) => {
    expect(installer.parseDatabaseChoice(answer)).toBe(mode)
  })

  it.each([['n'], ['y'], ['4'], ['0'], ['13'], ['postgres'], ['1 2']])(
    'does not take %j as any choice',
    (answer) => {
      expect(installer.parseDatabaseChoice(answer)).toBeNull()
    },
  )

  describe('asked', () => {
    let printed: string[]
    beforeEach(() => {
      printed = []
      vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        printed.push(args.map(String).join(' '))
      })
    })
    afterEach(() => {
      vi.restoreAllMocks()
    })

    const answering = (...answers: string[]) => vi.fn(async () => answers.shift() ?? '')

    it('asks again after an answer that is not a choice, instead of taking the default', async () => {
      const ask = answering('n', 'x', '3')

      expect(await installer.chooseDatabaseMode({ ask })).toBe('supabasecloud')
      expect(ask).toHaveBeenCalledTimes(3)
      expect(printed.join('\n')).toContain('Please enter 1, 2 or 3')
    })

    it('takes Enter as local PostgreSQL, asking once', async () => {
      const ask = answering('')

      expect(await installer.chooseDatabaseMode({ ask })).toBe('postgres')
      expect(ask).toHaveBeenCalledTimes(1)
    })
  })
})

describe('the macOS database an install gets', () => {
  // name -> what is in it; a name that is missing has no database.
  const on = (databases: Record<string, number>) => (name: string) => databases[name] ?? null

  it('creates "ari" when there is none', () => {
    expect(installer.pickMacDatabase(on({}))).toEqual({ name: 'ari', action: 'create' })
  })

  it('uses an empty "ari"', () => {
    expect(installer.pickMacDatabase(on({ ari: 0 }))).toEqual({ name: 'ari', action: 'use' })
  })

  it('leaves an "ari" with anything in it alone and creates "ari_2"', () => {
    expect(installer.pickMacDatabase(on({ ari: 1 }))).toEqual({ name: 'ari_2', action: 'create' })
  })

  it('takes the first name that is new or empty', () => {
    expect(installer.pickMacDatabase(on({ ari: 40, ari_2: 12 }))).toEqual({
      name: 'ari_3',
      action: 'create',
    })
    expect(installer.pickMacDatabase(on({ ari: 40, ari_2: 0, ari_3: 5 }))).toEqual({
      name: 'ari_2',
      action: 'use',
    })
  })

  it('counts a database that could not be looked into as taken', () => {
    expect(installer.pickMacDatabase(on({ ari: Infinity }))).toEqual({
      name: 'ari_2',
      action: 'create',
    })
    expect(installer.pickMacDatabase(on({ ari: NaN }))).toEqual({
      name: 'ari_2',
      action: 'create',
    })
  })

  it('gives up when every name holds data', () => {
    expect(installer.pickMacDatabase(() => 3)).toBeNull()
  })
})

describe('the Dependencies check at the end', () => {
  it('passes only when pnpm install succeeded', () => {
    expect(
      installer.dependenciesCheck({ cloned: true, dir: '/home/you/ARI', depsInstalled: true }),
    ).toEqual({ name: 'Dependencies', ok: true, detail: 'installed' })
  })

  it.each([
    ['pnpm install failed', { cloned: true, dir: '/home/you/ARI', depsInstalled: false }],
    ['nothing was downloaded', { cloned: false, dir: null }],
    ['there is no result', null],
  ])('fails when %s, whatever is in node_modules', (_name, result) => {
    expect(installer.dependenciesCheck(result)).toEqual({
      name: 'Dependencies',
      ok: false,
      detail: 'not installed',
    })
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

  it('formats values like lib/env-file.ts does', () => {
    const values = hardEnvValues()
    expect(values.map(installer.formatEnvValue)).toEqual(values.map(formatEnvValue))
  })

  // Values as dotenv's parser gives them, before Next.js expands variables.
  const reads: [string, string | null][] = [
    ['KEY=value', 'value'],
    ['  KEY = value ', 'value'],
    ['KEY="a \\"b\\" c"', 'a \\"b\\" c'],
    ['KEY="line\\nbreak"', 'line\nbreak'],
    ["KEY='no\\nbreak'", 'no\\nbreak'],
    ['KEY=`back # tick`', 'back # tick'],
    ['KEY="two\nlines"', 'two\nlines'],
    ['KEY=', ''],
    ['KEY=1\nKEY=2', '2'],
    ['KEY=1\r\nOTHER=2\r\n', '1'],
    ["KEY='single quoted'", 'single quoted'],
    ['KEY=bare # comment', 'bare'],
    ['KEY=#only a comment', ''],
    ['KEY="quoted" # comment', 'quoted'],
    ['KEY: colon', 'colon'],
    ['export KEY=exported', 'exported'],
    ['OTHER=1', null],
  ]
  it.each(reads)('reads a value from %j', (text, expected) => {
    expect(installer.readEnvValue(text, 'KEY')).toBe(expected)
  })

  it('reads values the way Next.js loads them into ARI', () => {
    const named = (text: string) => text.replace(/\b(KEY|OTHER)\b/g, 'ARI_INSTALL_TEST_$1')
    for (const [text] of reads) {
      expect(installer.readEnvValue(named(text), 'ARI_INSTALL_TEST_KEY')).toBe(
        loadLikeNext(named(text)).ARI_INSTALL_TEST_KEY ?? null,
      )
    }
  })

  it('finds the DATABASE_URL this mode had, as ARI gets it', () => {
    const found = (text: string) => installer.existingDatabaseUrl(text, 'postgres')
    expect(found('ARI_DB_MODE=postgres\nDATABASE_URL=postgresql://a@localhost/ari\n')).toEqual({
      url: 'postgresql://a@localhost/ari',
    })
    expect(found('DATABASE_URL=postgresql://a@localhost/ari\n')).toEqual({
      url: 'postgresql://a@localhost/ari',
    })
    expect(found("DATABASE_URL='postgresql://a:p\\$ss@localhost/ari'")).toEqual({
      url: 'postgresql://a:p$ss@localhost/ari',
    })
    expect(found('ARI_DB_MODE=supabasecloud\nDATABASE_URL=postgresql://cloud\n')).toBeNull()
    expect(found('DATABASE_URL=\n')).toBeNull()
    expect(found('OTHER=1\n')).toBeNull()
  })

  it('reads back every DATABASE_URL it writes, $ included', () => {
    const urls = hardEnvValues().filter((value) => value && canWriteEnvValue(value))
    const changed = urls.filter((url) => {
      const text = installer.upsertEnvVars('ARI_DB_MODE=postgres\n', { DATABASE_URL: url })
      const found = installer.existingDatabaseUrl(text, 'postgres')
      return !(found && 'url' in found && found.url === url)
    })
    expect(changed).toEqual([])
  })

  it.each([
    'postgresql://ari:${DB_PASSWORD}@localhost/ari',
    'postgresql://ari:$DB_PASSWORD@localhost/ari',
    'postgresql://$1@localhost/ari',
  ])("can't read %s, which refers to other variables", (url) => {
    expect(installer.existingDatabaseUrl(`DATABASE_URL=${url}\n`, 'postgres')).toEqual({
      unreadable: true,
    })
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

  it.skipIf(process.platform === 'win32')(
    'makes an existing file and its backup readable only by their owner',
    () => {
      fs.writeFileSync(envFile(), 'BETTER_AUTH_SECRET=s\n')
      fs.chmodSync(envFile(), 0o644)
      installer.writeInstallerEnvFile(dir, { dbMode: 'postgres', dbUrl: 'postgresql://x' })
      const mode = (file: string) => fs.statSync(file).mode & 0o777
      expect(mode(envFile())).toBe(0o600)
      expect(backups()).toHaveLength(1)
      expect(mode(path.join(dir, backups()[0]))).toBe(0o600)
    },
  )

  it('adds a secret to an existing file that has an empty one', () => {
    fs.writeFileSync(envFile(), 'BETTER_AUTH_SECRET=\n')
    installer.writeInstallerEnvFile(dir, { dbMode: 'supabasecloud' })
    expect(installer.readEnvValue(read(), 'BETTER_AUTH_SECRET')?.length).toBeGreaterThan(40)
  })
})
