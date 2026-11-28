import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { getConfiguredAppUrl, getPublicOrigin } from '@/lib/public-origin'

const VARS = [
  'ARI_DEPLOYMENT_TARGET',
  'VERCEL',
  'VERCEL_ENV',
  'BETTER_AUTH_URL',
  'NEXT_PUBLIC_APP_URL',
] as const
let saved: Record<string, string | undefined>

beforeEach(() => {
  saved = Object.fromEntries(VARS.map((k) => [k, process.env[k]]))
  for (const k of VARS) delete process.env[k]
})

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

const request = (origin: string) => ({ nextUrl: { origin } })

describe('getPublicOrigin', () => {
  it('uses the request origin on Vercel even when an app URL is configured', () => {
    process.env.VERCEL = '1'
    process.env.VERCEL_ENV = 'preview'
    process.env.BETTER_AUTH_URL = 'https://ari.example.com'
    expect(getPublicOrigin(request('https://ari-git-branch.vercel.app'))).toBe(
      'https://ari-git-branch.vercel.app',
    )
  })

  it('uses BETTER_AUTH_URL on Cloudflare, not the bind address', () => {
    process.env.ARI_DEPLOYMENT_TARGET = 'cloudflare'
    process.env.BETTER_AUTH_URL = 'https://ari.noam.workers.dev/'
    expect(getPublicOrigin(request('http://0.0.0.0:3000'))).toBe('https://ari.noam.workers.dev')
  })

  it('falls back to NEXT_PUBLIC_APP_URL, then the request origin', () => {
    process.env.ARI_DEPLOYMENT_TARGET = 'cloudflare'
    process.env.NEXT_PUBLIC_APP_URL = 'https://ari.example.com/app'
    expect(getPublicOrigin(request('http://0.0.0.0:3000'))).toBe('https://ari.example.com')
    delete process.env.NEXT_PUBLIC_APP_URL
    expect(getPublicOrigin(request('http://0.0.0.0:3000'))).toBe('http://0.0.0.0:3000')
  })

  it('uses the configured URL locally and ignores a malformed one', () => {
    process.env.BETTER_AUTH_URL = 'http://localhost:3000'
    expect(getPublicOrigin(request('http://localhost:3000'))).toBe('http://localhost:3000')
    process.env.BETTER_AUTH_URL = 'not a url'
    expect(getPublicOrigin(request('http://localhost:3001'))).toBe('http://localhost:3001')
  })
})

describe('getConfiguredAppUrl', () => {
  it('prefers BETTER_AUTH_URL, then NEXT_PUBLIC_APP_URL, else undefined', () => {
    expect(getConfiguredAppUrl()).toBeUndefined()
    process.env.NEXT_PUBLIC_APP_URL = 'https://public.example'
    expect(getConfiguredAppUrl()).toBe('https://public.example')
    process.env.BETTER_AUTH_URL = 'https://auth.example'
    expect(getConfiguredAppUrl()).toBe('https://auth.example')
    process.env.BETTER_AUTH_URL = ''
    expect(getConfiguredAppUrl()).toBe('https://public.example')
  })
})
