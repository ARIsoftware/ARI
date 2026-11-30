import { getErrorMessages, getPgCode } from '@/lib/db/postgres-error'
import { logger } from '@/lib/logger'

/**
 * Explains the auth failures that would otherwise reach the sign-in form as a
 * bare 500.
 *
 * Better Auth checks the database schema before it handles each request, and
 * outside its own error handling, so a failed check escapes the /api/auth
 * route. It fails in two ways that need different advice:
 *
 * - A column is missing. Better Auth keeps that verdict until the process
 *   restarts, even after the column is added. A restart also applies
 *   setup.sql, which adds the columns the installed Better Auth needs.
 * - The database cannot be reached. That is not kept, so the next request
 *   tries again.
 */
export const AUTH_RESTART_REQUIRED = 'ARI_RESTART_REQUIRED'
export const AUTH_DATABASE_UNAVAILABLE = 'ARI_DATABASE_UNAVAILABLE'

export type AuthFailureCode = typeof AUTH_RESTART_REQUIRED | typeof AUTH_DATABASE_UNAVAILABLE

export const AUTH_FAILURE_MESSAGES: Record<AuthFailureCode, string> = {
  [AUTH_RESTART_REQUIRED]:
    'ARI was updated and needs a restart to finish. Restart ARI, then sign in again. If this continues after a restart, the server log lists what is missing.',
  [AUTH_DATABASE_UNAVAILABLE]:
    'Could not connect to database. Ensure that it is running and try again.',
}

// Better Auth's SchemaMismatchError. Matched by its code because the class is
// only exported from an internal path of a package ARI does not depend on directly.
const SCHEMA_MISMATCH_CODE = 'SCHEMA_MISMATCH'

// Node socket errors, and Postgres SQLSTATEs outside class 08 (connection
// exception), that mean ARI cannot open a working database connection.
const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now (the server is starting up)
  '3D000', // the database does not exist
  '28P01', // password authentication failed
  '28000', // the role is missing or was rejected
])

// pg and pg-pool raise these without a code.
const UNREACHABLE_MESSAGES = ['connection terminated', 'timeout exceeded when trying to connect']

/** Which of the explained failures `err` is, or null for any other error. */
export function classifyAuthFailure(err: unknown): AuthFailureCode | null {
  const code = getPgCode(err)
  if (code === SCHEMA_MISMATCH_CODE) return AUTH_RESTART_REQUIRED
  if (code && (UNREACHABLE_CODES.has(code) || code.startsWith('08'))) {
    return AUTH_DATABASE_UNAVAILABLE
  }
  const messages = getErrorMessages(err).map((message) => message.toLowerCase())
  if (messages.some((message) => UNREACHABLE_MESSAGES.some((text) => message.includes(text)))) {
    return AUTH_DATABASE_UNAVAILABLE
  }
  return null
}

/**
 * Runs an auth handler and answers the explained failures with a 503 whose
 * `code` the sign-in form reads. Any other error is rethrown unchanged.
 */
export async function withAuthFailureResponse(handle: () => Promise<Response>): Promise<Response> {
  try {
    return await handle()
  } catch (err) {
    const code = classifyAuthFailure(err)
    if (!code) throw err
    logger.error(`[auth] ${code}:`, err)
    return Response.json({ code, message: AUTH_FAILURE_MESSAGES[code] }, { status: 503 })
  }
}
