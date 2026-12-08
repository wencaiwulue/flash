import type { ClaudeConfigHomeSettings } from './envUtils.js'
import { isSettingSourceEnabled } from './settings/constants.js'
import { getSettingsForSource } from './settings/settings.js'

export function getStartupConfigHomeSettings(): ClaudeConfigHomeSettings {
  return {
    user: isSettingSourceEnabled('userSettings')
      ? getSettingsForSource('userSettings')?.env?.CLAUDE_CONFIG_DIR
      : undefined,
    managed: getSettingsForSource('policySettings')?.env?.CLAUDE_CONFIG_DIR,
  }
}
