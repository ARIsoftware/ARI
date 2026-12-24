import { describe, it, expect } from 'vitest'
import { stripSystemSettings } from '@/lib/modules/user-settings'
import { TodaysBriefSettingsSchema } from '@/modules-core/todays-brief/lib/validation'

describe('stripSystemSettings', () => {
  it("removes ARI's own values and keeps the module's", () => {
    expect(
      stripSystemSettings({ __schema_installed_hash: 'abc', menuPriority: 3, selectedAiProvider: 'claude' })
    ).toEqual({ selectedAiProvider: 'claude' })
  })

  it.each([undefined, null, {}])('returns an empty object for %s', (settings) => {
    expect(stripSystemSettings(settings)).toEqual({})
  })

  it('lets stored settings pass a strict schema after a sidebar reorder', () => {
    const stored = { __schema_installed_hash: 'abc', menuPriority: 3, aiProviderModels: { claude: 'm' } }
    expect(TodaysBriefSettingsSchema.safeParse(stored).success).toBe(false)
    expect(TodaysBriefSettingsSchema.safeParse(stripSystemSettings(stored)).success).toBe(true)
  })
})
