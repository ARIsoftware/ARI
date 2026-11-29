import { describe, it, expect } from 'vitest'
import { readApiResultOrThrow, SetupApiError } from '@/lib/setup/api-result'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

async function failure(res: Response): Promise<SetupApiError> {
  return readApiResultOrThrow(res).then(
    () => {
      throw new Error('expected a failure')
    },
    (err) => err,
  )
}

describe('readApiResultOrThrow', () => {
  it('returns the parsed body of a successful response', async () => {
    await expect(readApiResultOrThrow(json({ success: true, appUrl: 'x' }))).resolves.toEqual({
      success: true,
      appUrl: 'x',
    })
  })

  it('prefers the first validation detail, then the error, and keeps the body', async () => {
    const err = await failure(
      json(
        { error: 'Invalid input', details: [{ path: 'adminEmail', message: 'Invalid email' }] },
        400,
      ),
    )
    expect(err).toBeInstanceOf(SetupApiError)
    expect(err.message).toBe('adminEmail: Invalid email')
    expect(err.status).toBe(400)

    const flagged = await failure(
      json({ error: 'Enter the account ID', needsAccountId: true }, 400),
    )
    expect(flagged.message).toBe('Enter the account ID')
    expect(flagged.body.needsAccountId).toBe(true)
  })

  it('labels a detail without a path as "value"', async () => {
    const err = await failure(json({ details: [{ message: 'Required' }] }, 400))
    expect(err.message).toBe('value: Required')
  })

  it('treats a 200 without success as a failure', async () => {
    expect((await failure(json({ error: 'nope' }))).message).toBe('nope')
  })

  it('falls back to the raw text of a non-JSON body, then the status', async () => {
    const html = await failure(new Response('<html>ARI is starting</html>', { status: 503 }))
    expect(html.message).toBe('<html>ARI is starting</html>')
    expect(html.body).toEqual({})
    expect((await failure(new Response('', { status: 502 }))).message).toBe('HTTP 502')
  })
})
