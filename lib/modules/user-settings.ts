/**
 * ARI keeps some of its own values in a module's `module_settings.settings`
 * JSONB, next to the settings the module defines: `__`-prefixed bookkeeping
 * (e.g. `__schema_installed_hash`) and `menuPriority`, written when the user
 * reorders the sidebar (app/api/modules/order).
 */
const SYSTEM_SETTING_KEYS: ReadonlySet<string> = new Set(['menuPriority'])

/**
 * The module's own settings, without ARI's values.
 *
 * Use it in a module's settings GET: settings panels send back what they
 * loaded, and a `.strict()` PUT schema rejects keys it doesn't know. The PUT
 * must merge into the stored JSONB so the values left out here are kept.
 */
export function stripSystemSettings(settings: unknown): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(settings ?? {}).filter(
      ([key]) => !key.startsWith('__') && !SYSTEM_SETTING_KEYS.has(key)
    )
  )
}
