/**
 * Client-side reader for the /welcome wizard's setup POSTs (local .env.local,
 * Vercel, Cloudflare). The server can answer hard errors with non-JSON (dev
 * error pages, proxy failures, the Cloudflare "ARI is starting" page), so the
 * raw text is the fallback message.
 */

/** A failed setup request. `body` is the parsed JSON (empty if it wasn't JSON). */
export class SetupApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'SetupApiError'
  }
}

/** The parsed body on success; otherwise throws SetupApiError with the most specific message available. */
export async function readApiResultOrThrow(res: Response): Promise<Record<string, unknown>> {
  const rawBody = await res.text()
  let data: Record<string, unknown> = {}
  try {
    data = rawBody ? JSON.parse(rawBody) : {}
  } catch {
    // non-JSON body
  }
  if (!res.ok || !data.success) {
    const details = Array.isArray(data.details) ? data.details : []
    const first = details[0] as { path?: string; message?: string } | undefined
    const detail = first?.message ? `${first.path || 'value'}: ${first.message}` : null
    throw new SetupApiError(
      detail ||
        (typeof data.error === 'string' ? data.error : null) ||
        rawBody.slice(0, 200) ||
        `HTTP ${res.status}`,
      res.status,
      data,
    )
  }
  return data
}
