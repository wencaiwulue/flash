import {
  getEnabledSettingSources,
  SETTING_SOURCES,
  type SettingSource,
} from '../settings/constants.js'
import { getSettingsForSource } from '../settings/settings.js'
import { type EnvironmentResource, fetchEnvironments } from './environments.js'

export type IgnoredEnvironment = {
  id: string
  source: SettingSource
}

export type DefaultEnvironmentResolution = {
  id: string | undefined
  source: SettingSource | undefined
  ignoredEnvironment: IgnoredEnvironment | null
}

/** Resolve defaults by source, ignoring repository-controlled self-hosted pools. */
export function resolveDefaultEnvironment(): DefaultEnvironmentResolution {
  let ignoredEnvironment: IgnoredEnvironment | null = null
  const enabledSources = new Set(getEnabledSettingSources())

  for (let i = SETTING_SOURCES.length - 1; i >= 0; i--) {
    const source = SETTING_SOURCES[i]!
    if (!enabledSources.has(source)) continue
    const id = getSettingsForSource(source)?.remote?.defaultEnvironmentId
    if (typeof id !== 'string') continue

    const trustedPoolSource =
      source === 'userSettings' ||
      source === 'flagSettings' ||
      source === 'policySettings'
    if (id.startsWith('ccpool_') && !trustedPoolSource) {
      ignoredEnvironment ??= { id, source }
      continue
    }

    return {
      id,
      source,
      ignoredEnvironment:
        ignoredEnvironment?.id === id ? null : ignoredEnvironment,
    }
  }

  return { id: undefined, source: undefined, ignoredEnvironment }
}

export function selectFallbackEnvironment(
  environments: EnvironmentResource[],
): EnvironmentResource | undefined {
  return (
    environments.find(env => env.kind === 'anthropic_cloud') ??
    environments.find(env => env.kind !== 'bridge') ??
    environments[0]
  )
}

export type EnvironmentSelectionInfo = {
  availableEnvironments: EnvironmentResource[]
  selectedEnvironment: EnvironmentResource | null
  selectedEnvironmentSource: SettingSource | null
  ignoredEnvironment: IgnoredEnvironment | null
}

/**
 * Gets information about available environments and the currently selected one.
 *
 * @returns Promise<EnvironmentSelectionInfo> containing:
 *   - availableEnvironments: all environments from the API
 *   - selectedEnvironment: the environment that would be used (based on settings or first available),
 *     or null if no environments are available
 *   - selectedEnvironmentSource: the SettingSource where defaultEnvironmentId is configured,
 *     or null if using the default (first environment)
 *   - ignoredEnvironment: a repository-scoped ccpool_ value that was not applied
 */
export async function getEnvironmentSelectionInfo(): Promise<EnvironmentSelectionInfo> {
  const resolution = resolveDefaultEnvironment()
  const environments = await fetchEnvironments()

  if (environments.length === 0) {
    return {
      availableEnvironments: [],
      selectedEnvironment: null,
      selectedEnvironmentSource: null,
      ignoredEnvironment: resolution.ignoredEnvironment,
    }
  }

  let selectedEnvironment: EnvironmentResource =
    selectFallbackEnvironment(environments)!
  let selectedEnvironmentSource: SettingSource | null = null

  if (resolution.id) {
    const matchingEnvironment = environments.find(
      env => env.environment_id === resolution.id,
    )

    if (matchingEnvironment) {
      selectedEnvironment = matchingEnvironment
      selectedEnvironmentSource = resolution.source ?? null
    }
  }

  return {
    availableEnvironments: environments,
    selectedEnvironment,
    selectedEnvironmentSource,
    ignoredEnvironment: resolution.ignoredEnvironment,
  }
}
