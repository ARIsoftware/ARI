/**
 * Database mode configuration.
 *
 * ARI supports three database backends:
 *   - postgres:       Local PostgreSQL (default, no Docker required)
 *   - supabaselocal:  Local Supabase stack (requires Docker)
 *   - supabasecloud:  Supabase.com hosted project
 *
 * Set via ARI_DB_MODE in .env.local. Existing installs without the
 * variable are auto-detected from NEXT_PUBLIC_SUPABASE_URL presence.
 */

export type DbMode = 'postgres' | 'supabaselocal' | 'supabasecloud'

export function isDbMode(value: unknown): value is DbMode {
  return value === 'postgres' || value === 'supabaselocal' || value === 'supabasecloud'
}

export function getDbMode(): DbMode {
  return dbModeOf(process.env)
}

// The mode the given environment selects (getDbMode reads process.env).
export function dbModeOf(env: Record<string, string | undefined>): DbMode {
  const explicit = env.ARI_DB_MODE
  if (isDbMode(explicit)) return explicit
  // Backward compat for existing installs without ARI_DB_MODE
  const supabaseUrl = env.NEXT_PUBLIC_SUPABASE_URL
  if (!supabaseUrl) return 'postgres'
  if (supabaseUrl.includes('127.0.0.1') || supabaseUrl.includes('localhost')) return 'supabaselocal'
  return 'supabasecloud'
}

export function isSupabaseMode(): boolean {
  const mode = getDbMode()
  return mode === 'supabaselocal' || mode === 'supabasecloud'
}
