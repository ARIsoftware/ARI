/**
 * Shared by the tests of lib/env-file.ts and of the installer's copy of it:
 * values that are hard to write to an env file, and the loader that reads
 * them back the way ARI does.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

// Every printable ASCII character and a few others (no line breaks or NUL,
// which can't be written), alone, doubled, at either end and in the middle;
// values made to break quoting; and seeded random mixes of the characters
// env files treat specially.
export function hardEnvValues(): string[] {
  const chars = [
    ...Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)),
    ...['\t', '\v', '\f', '\u00a0', '\u2028', '\ufeff', 'é', '中', '😀'],
  ]
  const values = chars.flatMap((c) => [c, `${c}${c}`, `${c}x`, `x${c}`, `x${c}y`])
  values.push(
    'MyStrongPass$HOME\\x"1',
    '$HOME',
    '${HOME}',
    '${HOME:-fallback}',
    'a$',
    '\\$HOME',
    'a\\nb',
    'a\\rb',
    'ends in \\',
    'a\\"b',
    "it's `x`",
    `'"\``,
    `x'"\`#`,
    `'quoted'`,
    '"quoted"',
    '`quoted`',
    '  spaced  ',
    '#lead',
    'x #y',
    'KEY=VAL',
    '',
  )
  const special = ['a', 'Z', '0', ' ', '\t', '#', '$', '{', '}', '\\', "'", '"', '`', '=', 'n', 'é']
  let seed = 20261217
  const random = () => (seed = (seed * 48271) % 2147483647)
  for (let i = 0; i < 3000; i++) {
    const length = 1 + (random() % 16)
    values.push(Array.from({ length }, () => special[random() % special.length]).join(''))
  }
  return values
}

type Log = { info: (...args: unknown[]) => void; error: (...args: unknown[]) => void }
type NextEnv = {
  loadEnvConfig: (
    dir: string,
    dev: boolean,
    log: Log,
    forceReload: boolean,
  ) => { parsedEnv?: Record<string, string | undefined> }
}

// @next/env is what Next.js loads env files with: dotenv's parser, then
// dotenv-expand. pnpm keeps it beside `next`, so it is resolved from there.
const requireHere = createRequire(import.meta.url)
const { loadEnvConfig } = createRequire(requireHere.resolve('next/package.json'))(
  '@next/env',
) as NextEnv

const failLoudly: Log = {
  info() {},
  error(...args) {
    throw new Error(args.map(String).join(' '))
  },
}

// The variables Next.js sets from env file `text`. It leaves a key that is
// already in the environment alone, so callers use names of their own.
export function loadLikeNext(text: string): Record<string, string | undefined> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-next-env-'))
  const before = { ...process.env }
  try {
    // .env is loaded in every mode; .env.local is skipped under NODE_ENV=test.
    fs.writeFileSync(path.join(dir, '.env'), text)
    return { ...loadEnvConfig(dir, false, failLoudly, true).parsedEnv }
  } finally {
    // loadEnvConfig rewrites process.env: put back what was there.
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key]
    Object.assign(process.env, before)
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
