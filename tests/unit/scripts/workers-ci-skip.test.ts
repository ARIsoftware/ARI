import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const SCRIPT = path.join(process.cwd(), 'scripts', 'workers-ci-skip.mjs')
let cwd: string

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'ari-workers-ci-'))
})

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true })
})

function run(env: Record<string, string | undefined>) {
  const childEnv = { ...process.env, ...env }
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete childEnv[k]
  return spawnSync(process.execPath, [SCRIPT], { cwd, env: childEnv, encoding: 'utf8' })
}

const commitFile = () => path.join(cwd, '.ari-build-commit')

describe('scripts/workers-ci-skip.mjs', () => {
  it('exits 0 (skip the build) only on Cloudflare Workers Builds', () => {
    const result = run({ WORKERS_CI: '1', WORKERS_CI_COMMIT_SHA: undefined })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Skipped on Cloudflare Workers Builds')
    expect(existsSync(commitFile())).toBe(false)
  })

  it('records the commit being deployed for the image build', () => {
    const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
    expect(run({ WORKERS_CI: '1', WORKERS_CI_COMMIT_SHA: sha }).status).toBe(0)
    expect(readFileSync(commitFile(), 'utf8')).toBe(`${sha}\n`)
  })

  it('ignores a commit value that is not a SHA', () => {
    expect(run({ WORKERS_CI: '1', WORKERS_CI_COMMIT_SHA: '$(touch x)' }).status).toBe(0)
    expect(existsSync(commitFile())).toBe(false)
  })

  it('exits 1 (run the build) everywhere else, writing nothing', () => {
    expect(run({ WORKERS_CI: undefined }).status).toBe(1)
    expect(
      run({ WORKERS_CI: '0', CI: 'true', VERCEL: '1', WORKERS_CI_COMMIT_SHA: 'abc1234' }).status,
    ).toBe(1)
    expect(existsSync(commitFile())).toBe(false)
  })
})
