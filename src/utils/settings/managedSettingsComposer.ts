import { uniq } from '../array.js'
import type { SettingsJson } from './types.js'

export type ManagedSourceKind = 'remote' | 'mdm' | 'file'

export type ManagedTier = {
  source: ManagedSourceKind
  settings: SettingsJson
}

const MANAGED_MODES = ['first-wins', 'merge'] as const
export type ManagedSourcesBehavior = (typeof MANAGED_MODES)[number]

const MODE_KEY = 'managedSourcesBehavior'
// Keys that never count as policy content when choosing the policy-body winner.
const NON_POLICY_KEYS = new Set([MODE_KEY, 'wslInheritsWindowsSettings'])

const STRICT_BOOLEAN_LOCKS = [
  'allowManagedHooksOnly',
  'disableAllHooks',
  'allowManagedPermissionRulesOnly',
  'allowManagedMcpServersOnly',
  'disableSkillShellExecution',
  'disableCommandPluginSources',
  'disableSideloadFlags',
  'disableClaudeAiConnectors',
  'disablePluginDirectory',
  'enforceAvailableModels',
] as const

const RESTRICTION_ALLOWLISTS = [
  'availableModels',
  'allowedMcpServers',
  'allowedProviders',
  'strictKnownMarketplaces',
  'allowedChannelPlugins',
] as const

// Upstream reads these keys only from the highest policy tier, even when that
// tier leaves them unset; lower tiers must not leak them through the merge.
const HIGHEST_SOURCE_ONLY_KEYS = [
  'apiKeyHelper',
  'awsAuthRefresh',
  'awsCredentialExport',
  'gcpAuthRefresh',
  'otelHeadersHelper',
  'proxyAuthHelper',
  'parentSettingsBehavior',
  'modelPicker',
  'policyHelper',
  'permissions.defaultMode',
] as const

const VALUE_WHOLE_PATHS = [
  'fallbackModel',
  'sandbox.credentials.awsPairs',
  'sandbox.ripgrep',
] as const

const DISABLING_VALUES = new Set(['disable'])
const STRICT_ENUM_PERMISSION_LOCKS = [
  'disableBypassPermissionsMode',
  'disableAutoMode',
] as const

const LOCAL_LOGIN_METHODS = new Set(['claudeai', 'console'])
const GATEWAY_METHOD = 'gateway'
// Gateway auth is never read from server-managed settings. Among the local
// admin sources, only the highest-ranked one carrying a policy key supplies it.
const GATEWAY_KEYS = ['forceLoginGatewayUrl', 'gatewayInternalNetworks'] as const

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Clone-on-write: composed output never aliases a caller-owned settings object.
function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(entry => cloneValue(entry)) as T
  }
  if (isObject(value)) {
    const copy: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      copy[key] = cloneValue(entry)
    }
    return copy as T
  }
  return value
}

function hasPolicyKey(settings: SettingsJson): boolean {
  return Object.keys(settings).some(key => !NON_POLICY_KEYS.has(key))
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
  // Mode selection: the highest tier carrying the behavior key or a policy key.
  // This is deliberately independent from the policy-body winner below, which
  // only considers real policy keys.
  const modeTier = tiers.find(
    candidate =>
      Object.keys(candidate.settings).some(
        key => key !== 'wslInheritsWindowsSettings',
      ),
  )
  return definedMode(modeTier?.settings ?? {}) ?? 'first-wins'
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

function getPath(settings: unknown, path: string): unknown {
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

// env merges per variable across admin tiers under both modes; the higher tier
// wins each variable.
function mergeEnv(target: Record<string, unknown>, tiers: ManagedTier[]): void {
  const env: Record<string, unknown> = {}
  for (const candidate of [...tiers].reverse()) {
    if (isObject(candidate.settings.env)) {
      Object.assign(env, candidate.settings.env)
    }
  }
  delete target.env
  if (Object.keys(env).length > 0) target.env = env
}

function mergeManagedMcpServers(
  target: Record<string, unknown>,
  tiers: ManagedTier[],
): void {
  const union: Record<string, unknown> = {}
  for (const candidate of [...tiers].reverse()) {
    const servers = candidate.settings.managedMcpServers
    if (!isObject(servers)) continue
    for (const [name, config] of Object.entries(servers)) {
      // Same-named servers take the higher tier's whole entry.
      union[name] = cloneValue(config)
    }
  }
  delete target.managedMcpServers
  if (Object.keys(union).length > 0) target.managedMcpServers = union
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
  target.modelOverrides = cloneValue(tiers[overridesIndex]!.settings.modelOverrides)
}

function applyHighestSourceOnlyKeys(
  target: Record<string, unknown>,
  highest: ManagedTier,
): void {
  for (const path of HIGHEST_SOURCE_ONLY_KEYS) {
    // Suppress lower-tier values even when the highest tier omits the key.
    deletePath(target, path)
    const value = getPath(highest.settings, path)
    if (value !== undefined) setPath(target, path, cloneValue(value))
  }
}

function mergeRestrictions(
  target: Record<string, unknown>,
  tiers: ManagedTier[],
): void {
  for (const key of STRICT_BOOLEAN_LOCKS) {
    if (tiers.some(candidate => candidate.settings[key] === true)) {
      target[key] = true
    }
  }

  // strictPluginOnlyCustomization: `true` locks every surface and is the
  // strictest value; otherwise the highest defining tier supplies the value.
  if (
    tiers.some(candidate => candidate.settings.strictPluginOnlyCustomization === true)
  ) {
    target.strictPluginOnlyCustomization = true
  } else {
    const highest = tiers.find(
      candidate => candidate.settings.strictPluginOnlyCustomization !== undefined,
    )
    if (highest) {
      target.strictPluginOnlyCustomization = cloneValue(
        highest.settings.strictPluginOnlyCustomization,
      )
    }
  }

  for (const key of RESTRICTION_ALLOWLISTS) {
    const highest = tiers.find(
      candidate => candidate.settings[key] !== undefined,
    )
    const value = highest?.settings[key]
    if (value !== undefined) target[key] = cloneValue(value)
  }

  for (const path of VALUE_WHOLE_PATHS) {
    const highest = tiers.find(
      candidate => getPath(candidate.settings, path) !== undefined,
    )
    if (!highest) continue
    setPath(target, path, cloneValue(getPath(highest.settings, path)))
  }

  const permissionsTiers = tiers
    .map(candidate => candidate.settings.permissions)
    .filter(isObject)
  if (permissionsTiers.length > 0) {
    // Start with the highest tier's complete object so ordinary and future
    // restrictive fields are not lost when rule arrays are rebuilt below.
    const permissions = cloneValue(permissionsTiers[0])
    for (const key of ['allow', 'ask', 'deny', 'additionalDirectories']) {
      // Lower-first append, then dedupe; the highest tier's entries come last.
      const values = [...permissionsTiers]
        .reverse()
        .map(entry => entry[key])
        .filter(Array.isArray)
        .flat()
      if (values.length > 0) permissions[key] = uniq(values as string[])
    }
    for (const key of STRICT_ENUM_PERMISSION_LOCKS) {
      if (permissionsTiers.some(entry => DISABLING_VALUES.has(entry[key] as string))) {
        permissions[key] = 'disable'
      }
    }
    for (const key of [
      'blockReadsOutsideWorkingDirectories',
      'blockWritesOutsideWorkingDirectories',
    ] as const) {
      if (permissionsTiers.some(entry => entry[key] === true)) {
        permissions[key] = true
      }
    }
    if (Object.keys(permissions).length > 0) {
      target.permissions = permissions
    } else {
      delete target.permissions
    }
  }
}

// Local MDM/file login pins take precedence over server-managed auth pins. Each
// pin is chosen independently from the highest local tier that defines it, so
// an org UUID in one local tier and a method in another are both preserved.
function applyLocalLoginPins(
  target: Record<string, unknown>,
  highest: ManagedTier,
  tiers: ManagedTier[],
): void {
  if (highest.source !== 'remote') return
  const localTiers = tiers.filter(candidate => candidate.source !== 'remote')
  const orgTier = localTiers.find(
    candidate => candidate.settings.forceLoginOrgUUID !== undefined,
  )
  const methodTier = localTiers.find(candidate =>
    LOCAL_LOGIN_METHODS.has(getPath(candidate.settings, 'forceLoginMethod') as string),
  )
  if (!orgTier && !methodTier) return
  delete target.forceLoginMethod
  delete target.forceLoginOrgUUID
  if (orgTier) {
    target.forceLoginOrgUUID = cloneValue(orgTier.settings.forceLoginOrgUUID)
  }
  if (methodTier) {
    target.forceLoginMethod = getPath(methodTier.settings, 'forceLoginMethod')
  }
}

function applyGatewayAuth(
  target: Record<string, unknown>,
  tiers: ManagedTier[],
): void {
  for (const key of GATEWAY_KEYS) delete target[key]
  if (getPath(target, 'forceLoginMethod') === GATEWAY_METHOD) {
    delete target.forceLoginMethod
  }
  const localWinner = tiers.find(candidate => candidate.source !== 'remote')
  if (!localWinner) return
  for (const key of GATEWAY_KEYS) {
    const value = getPath(localWinner.settings, key)
    if (value !== undefined) target[key] = cloneValue(value)
  }
  if (getPath(localWinner.settings, 'forceLoginMethod') === GATEWAY_METHOD) {
    target.forceLoginMethod = GATEWAY_METHOD
  }
}

function composeFirstWins(tiers: ManagedTier[]): SettingsJson {
  const highest = tiers[0]!
  const body = cloneValue(highest.settings) as Record<string, unknown>
  delete body.managedSourcesBehavior
  mergeEnv(body, tiers)
  applyLocalLoginPins(body, highest, tiers)
  applyGatewayAuth(body, tiers)
  return body as SettingsJson
}

function composeMerge(tiers: ManagedTier[]): SettingsJson {
  const merged: Record<string, unknown> = {}
  const highest = tiers[0]!
  for (const candidate of [...tiers].reverse()) {
    for (const [key, value] of Object.entries(candidate.settings)) {
      if (key === MODE_KEY || key === 'env') continue
      const existing = merged[key]
      if (Array.isArray(existing) && Array.isArray(value)) {
        // Ordinary arrays append lower-first with dedupe.
        merged[key] = uniq([...existing, ...value])
      } else {
        // Scalars and ordinary objects are taken whole from the highest source
        // that defines them; unrelated lower objects are not recursively merged.
        merged[key] = cloneValue(value)
      }
    }
  }
  mergeEnv(merged, tiers)
  mergeManagedMcpServers(merged, tiers)
  mergeRestrictions(merged, tiers)
  applyHighestSourceOnlyKeys(merged, highest)
  mergeModelOverrides(merged, tiers)
  applyLocalLoginPins(merged, highest, tiers)
  applyGatewayAuth(merged, tiers)
  for (const key of Object.keys(merged)) {
    if (merged[key] === undefined) delete merged[key]
  }
  return merged as SettingsJson
}

export function composeManagedSettings(
  tiers: ManagedTier[],
): SettingsJson | null {
  // Policy-body winner: only real policy keys count. A tier carrying just the
  // behavior key selects the mode but never supplies the policy body; with no
  // policy tier the caller falls back to HKCU settings.
  const policyTiers = tiers.filter(candidate => hasPolicyKey(candidate.settings))
  if (policyTiers.length === 0) return null
  const mode = getManagedSourcesBehavior(tiers)
  return mode === 'first-wins'
    ? composeFirstWins(policyTiers)
    : composeMerge(policyTiers)
}

export function removeManagedComposerKeys(
  settings: SettingsJson,
): SettingsJson {
  const copy = cloneValue(settings) as Record<string, unknown>
  delete copy.managedSourcesBehavior
  deletePath(copy, 'parentSettingsBehavior')
  return copy as SettingsJson
}
