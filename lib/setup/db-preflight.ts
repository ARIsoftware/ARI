/**
 * Database pre-flight for the hosted-platform setup routes
 * (app/api/setup/vercel-configure, app/api/setup/cloudflare-configure).
 *
 * Tests the connection string before anything is written to the platform, so
 * a typo'd DATABASE_URL fails in the wizard instead of after a redeploy or
 * restart. One-off client; ssl comes from the same helper the real pool uses
 * (lib/db/pool.ts), so the pre-flight can't pass under a policy the running
 * app won't apply.
 */

import { Client } from 'pg'
import { sslConfigFor } from '@/lib/db/pool'
import { classifyBootstrapError } from '@/lib/setup-error-dictionary'
import { getPgCode } from '@/lib/db/postgres-error'

/** Returns null when the database answers, otherwise a user-facing explanation. */
export async function testDatabaseConnection(databaseUrl: string): Promise<string | null> {
  // Constructor inside the try: a connection string that throws at parse time
  // must land in the classified-error path below, not escape to the caller's
  // generic 500 handler.
  let client: Client | null = null
  try {
    client = new Client({
      connectionString: databaseUrl,
      connectionTimeoutMillis: 8000,
      ssl: sslConfigFor(databaseUrl),
    })
    await client.connect()
    await client.query('SELECT 1')
    return null
  } catch (error) {
    const explanation = classifyBootstrapError(
      undefined,
      error instanceof Error ? error.message : String(error),
      getPgCode(error),
    )
    return `${explanation.title}. ${explanation.summary}`
  } finally {
    try {
      await client?.end()
    } catch {
      /* connection never opened */
    }
  }
}
