import { uniq } from '../array.js'
import type { SettingsJson } from './types.js'

export type ManagedSourceKind = 'remote' | 'mdm' | 'file'

export type ManagedTier = {
  source: ManagedSourceKind
  settings: SettingsJson
}

const MANAGED_MODES = ['first-wins', 'merge'] as const
export type ManagedSourcesBehavior = (typeof MANAGED_MODES)[number]

const STRICT_BOOLEAN_LOCKS = [
  'allowManagedHooksOnly',
  'allowManagedPermissionRulesOnly',
  'allowManagedMcpServersOnly',
  'allowManagedMcpServersOnly',
  'disableSkillShellExecution',
  'disableCommandPluginSources',
  'disableSideloadFlags',
  'disableClaudeAiConnectors',
  'disablePluginDirectory',
  'enforceAvailableModels',
] as const

const DISABLING_VALUES = new Set(['disable'])
const RESTRICTION_ALLOWLISTS = [
  'availableModels',
  'allowedMcpServers',
  'allowedProviders',
  'strictKnownMarketplaces',
  'allowedChannelPlugins',
] as const

const HIGHEST_SOURCE_ONLY_KEYS = [
  'apiKeyHelper',
  'awsAuthRefresh',
  'awsCredentialExport',
  'gcpAuthRefresh',
  'otelHeadersHelper',
  'proxyAuthHelper',
  'parentSettingsBehavior',
  'modelPicker',
  'permissions.defaultMode',
] as const

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function policyKeyCount(settings: SettingsJson): number {
  return Object.keys(settings).filter(
    key => key !== 'wslInheritsWindowsSettings',
  ).length
}

function definedMode(settings: SettingsJson): ManagedSourcesBehavior | undefined {
  const value = settings.managedSourcesBehavior
  if (value === undefined) return undefined
  if (!MANAGED_MODES.includes(value as ManagedSourcesBehavior)) {
    throw new Error(
      `managedSourcesBehavior must be one of ${MANAGED_MODES.join(', ')}`,
    )
  }
  return value as ManagedSourcesBehavior
}

export function getManagedSourcesBehavior(
  tiers: ManagedTier[],
): ManagedSourcesBehavior {
  const highestPolicyTier = tiers.find(
    candidate => policyKeyCount(candidate.settings) > 0,
  )
  return definedMode(highestPolicyTier?.settings ?? {}) ?? 'first-wins'
}

function deletePath(settings: Record<string, unknown>, path: string): void {
  const segments = path.split('.')
  let current: Record<string, unknown> | undefined = settings
  for (const segment of segments.slice(0, -1)) {
    const next: unknown = current?.[segment]
    if (!isObject(next)) return
    current = next
  }
  delete current?.[segments.at(-1)!]
}

function getPath(settings: SettingsJson, path: string): unknown {
  let current: unknown = settings
  for (const segment of path.split('.')) {
    if (!isObject(current)) return undefined
    current = current[segment]
  }
  return current
}

function setPath(
  target: Record<string, unknown>,
  path: string,
  value: unknown,
): void {
  const segments = path.split('.')
  let current = target
  for (const segment of segments.slice(0, -1)) {
    const existing = current[segment]
    if (!isObject(existing)) current[segment] = {}
    current = current[segment] as Record<string, unknown>
  }
  current[segments.at(-1)!] = value
}

function mergeEnv(
  target: Record<string, unknown>,
  higher: SettingsJson,
  lower: SettingsJson,
): void {
  const merged = {
    ...isObject(lower.env) ? lower.env : {},
    ...isObject(higher.env) ? higher.env : {},
  }
  if (Object.keys(merged).length > 0) target.env = merged
}

function mergeManagedMcpServers(
  target: Record<string, unknown>,
  higher: SettingsJson,
  lower: SettingsJson,
): void {
  const higherServers = higher.managedMcpServers
  const lowerServers = lower.managedMcpServers
  if (!isObject(higherServers) && !isObject(lowerServers)) return
  const union = {
    ...isObject(lowerServers) ? lowerServers : {},
    ...isObject(higherServers) ? higherServers : {},
  }
  if (Object.keys(union).length === 0) return
  target.managedMcpServers = union
}

function mergeModelOverrides(
  target: Record<string, unknown>,
  tiers: ManagedTier[],
): void {
  const availableModelsIndex = tiers.findIndex(
    candidate => candidate.settings.availableModels !== undefined,
  )
  const overridesIndex = tiers.findIndex(
    candidate => candidate.settings.modelOverrides !== undefined,
  )
  if (overridesIndex === -1) return
  if (availableModelsIndex !== -1 && availableModelsIndex < overridesIndex) {
    delete target.modelOverrides
    return
  }
  target.modelOverrides = tiers[overridesIndex]!.settings.modelOverrides
}

function mergeHighestSourceOnlyKeys(
  target: Record<string, unknown>,
  highest: SettingsJson,
): void {
  for (const path of HIGHEST_SOURCE_ONLY_KEYS) {
    const value = getPath(highest, path)
    if (value !== undefined) setPath(target, path, value)
  }
}

function mergeRestrictions(
  target: Record<string, unknown>,
  tiers: ManagedTier[],
): void {
  for (const key of STRICT_BOOLEAN_LOCKS) {
    const strictValue = tiers.some(
      candidate => candidate.settings[key as keyof SettingsJson] === true,
    )
    if (strictValue) target[key] = true
  }
  for (const key of RESTRICTION_ALLOWLISTS) {
    const highest = tiers.find(
      candidate => candidate.settings[key as keyof SettingsJson] !== undefined,
    )
    const value = highest?.settings[key as keyof SettingsJson]
    if (value !== undefined) target[key] = value
  }
  for (const path of ['sandbox.credentials.awsPairs', 'sandbox.ripgrep']) {
    const highest = tiers.find(
      candidate => getPath(candidate.settings, path) !== undefined,
    )
    const value = highest === undefined ? undefined : getPath(highest.settings, path)
    if (value !== undefined) setPath(target, path, value)
  }
  const permissionsTiers = tiers
    .map(candidate => candidate.settings.permissions)
    .filter(isObject)
    .reverse()
  if (permissionsTiers.length > 0) {
    const permissions: Record<string, unknown> = {}
    for (const key of ['allow', 'ask', 'deny', 'additionalDirectories']) {
      const values = permissionsTiers
        .map(entry => entry[key])
        .filter(Array.isArray)
        .flat()
      if (values.length > 0) permissions[key] = uniq(values as string[])
    }
    const disableBypass = permissionsTiers.find(
      entry => entry.disableBypassPermissionsMode === 'disable',
    )?.disableBypassPermissionsMode
    if (disableBypass !== undefined) {
      permissions.disableBypassPermissionsMode = disableBypass
    }
    if (Object.keys(permissions).length > 0) target.permissions = permissions
  }
}

function deepMergeHigherWins(
  base: Record<string, unknown>,
  override: SettingsJson,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(override)) {
    const existing = merged[key]
    if (Array.isArray(existing) && Array.isArray(value)) {
      merged[key] = uniq([...existing, ...value])
    } else if (isObject(existing) && isObject(value)) {
      merged[key] = deepMergeHigherWins(existing, value as SettingsJson)
    } else {
      merged[key] = value
    }
  }
  return merged
}

export function composeManagedSettings(
  tiers: ManagedTier[],
): SettingsJson | null {
  const policyTiers = tiers.filter(
    candidate => policyKeyCount(candidate.settings) > 0,
  )
  if (policyTiers.length === 0) return null
  const mode = getManagedSourcesBehavior(policyTiers)
  const highest = policyTiers[0]!

  if (mode === 'first-wins') {
    const body: Record<string, unknown> = { ...highest.settings }
    delete body.managedSourcesBehavior
    const lowerTiers = policyTiers.slice(1)
    const lowerEnv = lowerTiers.reduce<Record<string, unknown>>(
      (merged, candidate) => ({
        ...isObject(candidate.settings.env) ? candidate.settings.env : {},
        ...merged,
      }),
      {},
    )
    if (isObject(body.env)) {
      body.env = { ...lowerEnv, ...body.env }
    } else if (Object.keys(lowerEnv).length > 0) {
      body.env = lowerEnv
    }

    if (highest.source === 'remote') {
      const localAuthTier = lowerTiers.find(candidate =>
        candidate.settings.forceLoginOrgUUID !== undefined ||
        candidate.settings.forceLoginMethod === 'claudeai' ||
        candidate.settings.forceLoginMethod === 'console',
      )
      if (localAuthTier) {
        delete body.forceLoginMethod
        delete body.forceLoginOrgUUID
        if (localAuthTier.settings.forceLoginOrgUUID !== undefined) {
          body.forceLoginOrgUUID = localAuthTier.settings.forceLoginOrgUUID
        }
        if (
          localAuthTier.settings.forceLoginMethod === 'claudeai' ||
          localAuthTier.settings.forceLoginMethod === 'console'
        ) {
          body.forceLoginMethod = localAuthTier.settings.forceLoginMethod
        }
      }
    }
    return body as SettingsJson
  }

  const merged: Record<string, unknown> = {}
  const lowerToHigher = [...policyTiers].reverse()
  for (const candidate of lowerToHigher) {
    const body: Record<string, unknown> = { ...candidate.settings }
    delete body.managedSourcesBehavior
    Object.assign(merged, deepMergeHigherWins(merged, body as SettingsJson))
  }
  mergeEnv(merged, highest.settings, {
    env: lowerToHigher.slice(0, -1).reduce<Record<string, unknown>>(
      (all, candidate) => ({
        ...isObject(candidate.settings.env) ? candidate.settings.env : {},
        ...all,
      }),
      {},
    ),
  } as SettingsJson)
  mergeManagedMcpServers(
    merged,
    highest.settings,
    lowerToHigher.slice(0, -1).reduce<SettingsJson>(
      (all, candidate) => ({
        managedMcpServers: {
          ...isObject(all.managedMcpServers) ? all.managedMcpServers : {},
          ...isObject(candidate.settings.managedMcpServers)
            ? candidate.settings.managedMcpServers
            : {},
        },
      }),
      {},
    ),
  )
  mergeRestrictions(merged, policyTiers)
  mergeHighestSourceOnlyKeys(merged, highest.settings)
  mergeModelOverrides(merged, policyTiers)

  if (highest.source === 'remote') {
    const localTier = lowerToHigher.find(candidate =>
      candidate.settings.forceLoginOrgUUID !== undefined ||
      candidate.settings.forceLoginMethod === 'claudeai' ||
      candidate.settings.forceLoginMethod === 'console',
    )
    if (localTier) {
      delete merged.forceLoginMethod
      delete merged.forceLoginOrgUUID
      if (localTier.settings.forceLoginOrgUUID !== undefined) {
        merged.forceLoginOrgUUID = localTier.settings.forceLoginOrgUUID
      }
      if (
        localTier.settings.forceLoginMethod === 'claudeai' ||
        localTier.settings.forceLoginMethod === 'console'
      ) {
        merged.forceLoginMethod = localTier.settings.forceLoginMethod
      }
    }
  }

  for (const key of Object.keys(merged)) {
    if (merged[key] === undefined) delete merged[key]
  }
  return merged as SettingsJson
}

export function removeManagedComposerKeys(
  settings: SettingsJson,
): SettingsJson {
  const copy: Record<string, unknown> = { ...settings }
  delete copy.managedSourcesBehavior
  deletePath(copy, 'parentSettingsBehavior')
  void Object.keys(copy)
  return copy as SettingsJson
}
