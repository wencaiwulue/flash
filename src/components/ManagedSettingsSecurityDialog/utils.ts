import {
  DANGEROUS_SHELL_SETTINGS,
  SAFE_ENV_VARS,
} from '../../utils/managedEnvConstants.js'
import type { SettingsJson } from '../../utils/settings/types.js'
import { jsonStringify } from '../../utils/slowOperations.js'

type DangerousShellSetting = (typeof DANGEROUS_SHELL_SETTINGS)[number]

export type DangerousSettings = {
  shellSettings: Partial<Record<DangerousShellSetting | string, string>>
  envVars: Record<string, string>
  hasHooks: boolean
  hooks?: unknown
  policyPayloads: Record<string, unknown>
}

/**
 * Extract dangerous settings from a settings object.
 *
 * Dangerous env vars are determined by checking against SAFE_ENV_VARS -
 * any env var NOT in SAFE_ENV_VARS is considered dangerous.
 * See managedEnv.ts for the authoritative list and threat categories.
 */
export function extractDangerousSettings(
  settings: SettingsJson | null | undefined,
): DangerousSettings {
  if (!settings) {
    return {
      shellSettings: {},
      envVars: {},
      hasHooks: false,
      policyPayloads: {},
    }
  }

  // Extract dangerous shell settings
  const shellSettings: Partial<Record<DangerousShellSetting, string>> = {}
  for (const key of DANGEROUS_SHELL_SETTINGS) {
    const value = settings[key]
    if (typeof value === 'string' && value.length > 0) {
      shellSettings[key] = value
    }
  }

  // Extract dangerous env vars - any var NOT in SAFE_ENV_VARS is dangerous
  const envVars: Record<string, string> = {}
  if (settings.env && typeof settings.env === 'object') {
    for (const [key, value] of Object.entries(settings.env)) {
      if (typeof value === 'string' && value.length > 0) {
        // Check if this env var is NOT in the safe list
        if (!SAFE_ENV_VARS.has(key.toUpperCase())) {
          envVars[key] = value
        }
      }
    }
  }

  // Check for hooks
  const hasHooks =
    settings.hooks !== undefined &&
    settings.hooks !== null &&
    typeof settings.hooks === 'object' &&
    Object.keys(settings.hooks).length > 0

  const output: DangerousSettings = {
    shellSettings,
    envVars,
    hasHooks,
    hooks: hasHooks ? settings.hooks : undefined,
    policyPayloads: {},
  }
  collectPolicyHelpers(settings, output)
  return output
}

function collectPolicyHelpers(
  settings: SettingsJson,
  output: DangerousSettings,
): void {
  const raw = settings.policyHelpers
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
  for (const [osKey, rawEntry] of Object.entries(raw)) {
    if (osKey === 'default') {
      collectStaticPayload(rawEntry, 'policyHelpers.default', output)
      continue
    }
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      continue
    }
    const entry = rawEntry as Record<string, unknown>
    if (typeof entry.path === 'string') {
      output.shellSettings[`policyHelpers.${osKey}`] = entry.path
    }
    if (typeof entry.script === 'string') {
      output.shellSettings[`policyHelpers.${osKey}`] = entry.script
    }
    collectStaticPayload(
      entry.defaultSettings,
      `policyHelpers.${osKey}.defaultSettings`,
      output,
    )
  }
}

function collectStaticPayload(
  payload: unknown,
  field: string,
  output: DangerousSettings,
): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return
  const sanitized = { ...(payload as SettingsJson) }
  delete sanitized.policyHelper
  delete sanitized.policyHelpers
  const nested = extractDangerousSettings(sanitized)
  Object.assign(output.shellSettings, nested.shellSettings)
  Object.assign(output.envVars, nested.envVars)
  output.hasHooks ||= nested.hasHooks
  if (nested.hasHooks) output.hooks = nested.hooks
  output.policyPayloads[field] = {
    shellSettings: nested.shellSettings,
    envVars: nested.envVars,
    hasHooks: nested.hasHooks,
    hooks: nested.hooks,
  }
}

/**
 * Check if settings contain any dangerous settings
 */
export function hasDangerousSettings(dangerous: DangerousSettings): boolean {
  return (
    Object.keys(dangerous.shellSettings).length > 0 ||
    Object.keys(dangerous.envVars).length > 0 ||
    dangerous.hasHooks
  )
}

/**
 * Compare two sets of dangerous settings to see if the new settings
 * have changed or added dangerous settings compared to the old settings
 */
export function hasDangerousSettingsChanged(
  oldSettings: SettingsJson | null | undefined,
  newSettings: SettingsJson | null | undefined,
): boolean {
  const oldDangerous = extractDangerousSettings(oldSettings)
  const newDangerous = extractDangerousSettings(newSettings)

  // If new settings don't have any dangerous settings, no prompt needed
  if (!hasDangerousSettings(newDangerous)) {
    return false
  }

  // If old settings didn't have dangerous settings but new does, prompt needed
  if (!hasDangerousSettings(oldDangerous)) {
    return true
  }

  // Compare the dangerous settings - any change triggers a prompt
  const oldJson = jsonStringify({
    shellSettings: oldDangerous.shellSettings,
    envVars: oldDangerous.envVars,
    hooks: oldDangerous.hooks,
    policyPayloads: oldDangerous.policyPayloads,
  })
  const newJson = jsonStringify({
    shellSettings: newDangerous.shellSettings,
    envVars: newDangerous.envVars,
    hooks: newDangerous.hooks,
    policyPayloads: newDangerous.policyPayloads,
  })

  return oldJson !== newJson
}

/**
 * Format dangerous settings as a human-readable list for the UI
 * Only returns setting names, not values
 */
export function formatDangerousSettingsList(
  dangerous: DangerousSettings,
): string[] {
  const items: string[] = []

  // Shell settings (names only)
  for (const key of Object.keys(dangerous.shellSettings)) {
    items.push(key)
  }

  // Env vars (names only)
  for (const key of Object.keys(dangerous.envVars)) {
    items.push(key)
  }

  // Hooks
  if (dangerous.hasHooks) {
    items.push('hooks')
  }

  return items
}
