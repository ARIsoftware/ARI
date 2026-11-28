import { describe, it, expect, vi, beforeEach } from 'vitest'

const client = {
  connect: vi.fn(),
  query: vi.fn(),
  end: vi.fn(),
}
const ClientCtor = vi.fn()

vi.mock('pg', () => ({
  Client: function (this: unknown, config: unknown) {
    ClientCtor(config)
    return client
  },
}))

import { testDatabaseConnection } from '@/lib/setup/db-preflight'

beforeEach(() => {
  vi.clearAllMocks()
  client.connect.mockResolvedValue(undefined)
  client.query.mockResolvedValue({ rows: [{ '?column?': 1 }] })
  client.end.mockResolvedValue(undefined)
})

describe('testDatabaseConnection', () => {
  it('returns null when the database answers, with the pool’s ssl policy', async () => {
    await expect(
      testDatabaseConnection('postgres://u:p@db.example.com:5432/postgres'),
    ).resolves.toBeNull()
    expect(ClientCtor).toHaveBeenCalledWith({
      connectionString: 'postgres://u:p@db.example.com:5432/postgres',
      connectionTimeoutMillis: 8000,
      ssl: { rejectUnauthorized: false },
    })
    expect(client.query).toHaveBeenCalledWith('SELECT 1')
    expect(client.end).toHaveBeenCalled()
  })

  it('disables ssl for a local database', async () => {
    await testDatabaseConnection('postgres://postgres@localhost:5432/postgres')
    expect(ClientCtor.mock.calls[0][0].ssl).toBe(false)
  })

  it('explains a failed connection and still closes the client', async () => {
    client.connect.mockRejectedValueOnce(
      Object.assign(new Error('password authentication failed for user "u"'), { code: '28P01' }),
    )
    const result = await testDatabaseConnection('postgres://u:wrong@db.example.com/postgres')
    expect(typeof result).toBe('string')
    expect(result!.length).toBeGreaterThan(0)
    expect(client.end).toHaveBeenCalled()
  })

  it('handles non-Error throws and a failing end()', async () => {
    client.connect.mockRejectedValueOnce('socket hang up')
    client.end.mockRejectedValueOnce(new Error('not connected'))
    await expect(testDatabaseConnection('postgres://db.example.com/postgres')).resolves.toEqual(
      expect.any(String),
    )
  })
})
