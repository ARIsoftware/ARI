import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/lib/auth-helpers', () => ({ getAuthenticatedUser: vi.fn() }))
vi.mock('@/modules/todays-brief/lib/llm-clients', () => ({ callLLM: vi.fn() }))
vi.mock('@/modules/todays-brief/lib/provider-keys', () => ({
  getProviderCredentials: vi.fn(async () => ({ apiKey: 'k', model: 'm' })),
}))
vi.mock('@/lib/db/schema', async () => ({
  ...(await import('@/lib/db/schema/core-schema')),
  ...(await import('@/modules-core/todays-brief/database/schema')),
}))

import { GET } from '@/modules-core/todays-brief/api/greeting/route'
import { getAuthenticatedUser } from '@/lib/auth-helpers'
import { callLLM } from '@/modules/todays-brief/lib/llm-clients'

const withRLS = vi.fn()

function request(method: string) {
  return new NextRequest('http://localhost:3000/api/modules/todays-brief/greeting', { method })
}

beforeEach(() => {
  vi.mocked(callLLM).mockReset()
  withRLS.mockReset()
  vi.mocked(getAuthenticatedUser).mockResolvedValue({
    user: { id: 'u1', email: 'u1@example.com' },
    session: {},
    withRLS,
  } as never)
})

/** No name saved, no cached greeting, Claude selected; then the insert. */
function primeUncachedDay() {
  withRLS
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ settings: { selectedAiProvider: 'claude' } }])
    .mockResolvedValueOnce([{ message: 'A calm day ahead.' }])
}

describe('greeting route', () => {
  it('answers a HEAD probe without calling the AI provider or the database', async () => {
    const res = await GET(request('HEAD'))
    expect(res.status).toBe(200)
    expect(callLLM).not.toHaveBeenCalled()
    expect(withRLS).not.toHaveBeenCalled()
  })

  it('writes and saves the message on a GET', async () => {
    primeUncachedDay()
    vi.mocked(callLLM).mockResolvedValue({ text: '"A calm day ahead."' })
    const res = await GET(request('GET'))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ message: 'A calm day ahead.', cached: false })
    expect(withRLS).toHaveBeenCalledTimes(4)
  })

  it.each([
    ['the provider call fails', () => vi.mocked(callLLM).mockRejectedValue(new Error('empty reply'))],
    ['the reply is only quotes', () => vi.mocked(callLLM).mockResolvedValue({ text: '""' })],
  ])('returns 502 and saves nothing when %s', async (_name, prime) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    primeUncachedDay()
    prime()
    const res = await GET(request('GET'))
    expect(res.status).toBe(502)
    expect(withRLS).toHaveBeenCalledTimes(3)
  })
})
