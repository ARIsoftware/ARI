/**
 * The installer's download step with the paths of the computer it runs on. On
 * Windows (the windows-installer job in CI) those hold backslashes, which the
 * installer once refused in every install folder.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

type Installer = {
  cloneAndSetup: (
    options: Record<string, unknown>,
  ) => Promise<{ cloned: boolean; dir: string | null }>
  isUnsafeInstallPath: (target: string, platform?: string) => boolean
}

let installer: Installer
let root: string

beforeAll(async () => {
  vi.stubEnv('ARI_INSTALLER_IMPORT_ONLY', '1')
  installer = (await import('@/scripts/install.mjs')) as unknown as Installer
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-install-path-'))
})
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

it('downloads ARI into a folder of this computer', { timeout: 60_000 }, async () => {
  const source = path.join(root, 'source')
  fs.mkdirSync(source)
  fs.writeFileSync(path.join(source, 'package.json'), '{"name":"lab","version":"1.0.0"}')
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: source,
    })
  git('init', '-q', '-b', 'main')
  git('add', '-A')
  git('commit', '-q', '-m', 'lab')

  const target = path.join(root, 'My Files', 'ARI')
  const result = await installer.cloneAndSetup({
    version: 'edge',
    branch: 'main',
    repoUrl: source.replaceAll('\\', '/'),
    ask: async () => target,
    confirm: async () => true,
    install: async (dir: string) => ({ cloned: true, dir, depsInstalled: true }),
  })

  expect(result).toMatchObject({ cloned: true, dir: target })
  expect(fs.existsSync(path.join(target, 'package.json'))).toBe(true)
})

describe('which install folders are refused', () => {
  it.each(['C:\\Users\\me\\ARI', 'C:/ARI', "C:\\Users\\O'Brien\\ARI", 'D:\\Work Files\\ARI'])(
    'accepts %s on Windows',
    (p) => expect(installer.isUnsafeInstallPath(path.win32.resolve(p), 'win32')).toBe(false),
  )
  it.each(['C:\\a"b', 'C:\\%TEMP%\\ARI', 'C:\\a&b', 'C:\\$x', 'C:\\a`b'])(
    'rejects %s on Windows',
    (p) => expect(installer.isUnsafeInstallPath(p, 'win32')).toBe(true),
  )
  it('still rejects a backslash and shell characters elsewhere', () => {
    expect(installer.isUnsafeInstallPath('/home/me/ARI', 'linux')).toBe(false)
    for (const p of ['/home/a\\b', '/home/$(id)', "/home/o'b"])
      expect(installer.isUnsafeInstallPath(p, 'linux')).toBe(true)
  })
})
