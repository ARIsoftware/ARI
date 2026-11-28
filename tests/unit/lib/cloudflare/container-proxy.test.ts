import { describe, it, expect } from 'vitest'
import {
  buildContainerEnv,
  buildForwardRequest,
  containerUnavailableResponse,
  containerConfigHash,
  resolveInstanceType,
  DEFAULT_CONTAINER_INSTANCE,
} from '@/lib/cloudflare/container-proxy'

describe('resolveInstanceType', () => {
  it('accepts every instance type the durable_object policy supports', () => {
    for (const t of ['lite', 'basic', 'standard-1', 'standard-2', 'standard-3', 'standard-4']) {
      expect(resolveInstanceType(t)).toBe(t)
    }
  })

  it('falls back to basic for missing or unknown values', () => {
    expect(DEFAULT_CONTAINER_INSTANCE).toBe('basic')
    expect(resolveInstanceType(undefined)).toBe('basic')
    expect(resolveInstanceType('standard')).toBe('basic')
    expect(resolveInstanceType('dev')).toBe('basic')
    expect(resolveInstanceType(42)).toBe('basic')
  })
})

describe('buildContainerEnv', () => {
  it('keeps string bindings, drops objects and Worker-only vars, forces the target', () => {
    const env = buildContainerEnv({
      DATABASE_URL: 'postgres://x',
      BETTER_AUTH_SECRET: 's3cret',
      ARI_CONTAINER: { getByName: () => null },
      ARI_CONTAINER_INSTANCE: 'standard-1',
      SOME_NUMBER: 5,
      ARI_DEPLOYMENT_TARGET: 'local',
    })
    expect(env).toEqual({
      DATABASE_URL: 'postgres://x',
      BETTER_AUTH_SECRET: 's3cret',
      ARI_DEPLOYMENT_TARGET: 'cloudflare',
    })
  })

  it('sets the target even when no vars are configured yet (fresh deploy)', () => {
    expect(buildContainerEnv({})).toEqual({ ARI_DEPLOYMENT_TARGET: 'cloudflare' })
  })
})

describe('containerConfigHash', () => {
  it('is a stable sha-256 hex digest independent of key order', async () => {
    const a = await containerConfigHash({ A: '1', B: '2' }, 'basic')
    const b = await containerConfigHash({ B: '2', A: '1' }, 'basic')
    expect(a).toMatch(/^[0-9a-f]{64}$/)
    expect(a).toBe(b)
  })

  it('changes when any value, key or the instance size changes', async () => {
    const base = await containerConfigHash({ A: '1', B: '2' }, 'basic')
    expect(await containerConfigHash({ A: '1', B: '3' }, 'basic')).not.toBe(base)
    expect(await containerConfigHash({ A: '1', C: '2' }, 'basic')).not.toBe(base)
    expect(await containerConfigHash({ A: '1' }, 'basic')).not.toBe(base)
    expect(await containerConfigHash({ A: '1', B: '2' }, 'standard-1')).not.toBe(base)
  })
})

describe('buildForwardRequest', () => {
  it('switches only the protocol and keeps the public host, path and query', () => {
    const fwd = buildForwardRequest(new Request('https://ari.example.workers.dev/tasks?x=1'))
    expect(fwd.url).toBe('http://ari.example.workers.dev/tasks?x=1')
    expect(fwd.headers.get('x-forwarded-host')).toBe('ari.example.workers.dev')
    expect(fwd.headers.get('x-forwarded-proto')).toBe('https')
    expect(fwd.redirect).toBe('manual')
  })

  it('overwrites client-sent IP headers with CF-Connecting-IP (single value)', () => {
    const fwd = buildForwardRequest(
      new Request('https://ari.example.workers.dev/', {
        headers: {
          'cf-connecting-ip': ' 203.0.113.7 ',
          'x-forwarded-for': '1.2.3.4, 5.6.7.8',
          'x-real-ip': '9.9.9.9',
        },
      }),
    )
    expect(fwd.headers.get('x-real-ip')).toBe('203.0.113.7')
    expect(fwd.headers.get('x-forwarded-for')).toBe('203.0.113.7')
  })

  it('removes IP headers it cannot vouch for when CF-Connecting-IP is absent', () => {
    const fwd = buildForwardRequest(
      new Request('https://ari.example.workers.dev/', {
        headers: { 'x-forwarded-for': '1.2.3.4', 'x-real-ip': '9.9.9.9' },
      }),
    )
    expect(fwd.headers.get('x-real-ip')).toBeNull()
    expect(fwd.headers.get('x-forwarded-for')).toBeNull()
  })

  it('preserves method, other headers and the streamed body', async () => {
    const fwd = buildForwardRequest(
      new Request('https://ari.example.workers.dev/api/tasks', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: 'a=b',
          'cf-connecting-ip': '203.0.113.7',
        },
        body: JSON.stringify({ title: 'hi' }),
      }),
    )
    expect(fwd.method).toBe('POST')
    expect(fwd.headers.get('content-type')).toBe('application/json')
    expect(fwd.headers.get('cookie')).toBe('a=b')
    expect(await fwd.json()).toEqual({ title: 'hi' })
  })
})

describe('containerUnavailableResponse', () => {
  it('is an uncached, auto-refreshing 503 with the detail escaped', async () => {
    const res = containerUnavailableResponse('boom <script>"&')
    expect(res.status).toBe(503)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('retry-after')).toBe('15')
    expect(res.headers.get('content-type')).toContain('text/html')
    const html = await res.text()
    expect(html).toContain('Workers Paid')
    expect(html).toContain('boom &lt;script&gt;&quot;&amp;')
    expect(html).not.toContain('<script>')
  })
})
