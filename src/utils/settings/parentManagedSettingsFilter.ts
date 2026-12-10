import type { SettingsJson } from './types.js'

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isRemovalRule(rule: unknown): boolean {
  return typeof rule === 'string' && rule.startsWith('!')
}

function definedAdminValue(admin: SettingsJson | null, key: string): unknown {
  return admin?.[key as keyof SettingsJson]
}

function definedAdminPath(admin: SettingsJson | null, path: string): unknown {
  let current: unknown = admin
  for (const segment of path.split('.')) {
    if (!isObject(current)) return undefined
    current = current[segment]
  }
  return current
}

function filterPermissions(
  parent: SettingsJson,
  admin: SettingsJson | null,
): Record<string, unknown> | undefined {
  const input = parent.permissions
  if (!isObject(input)) return undefined
  const output: Record<string, unknown> = {}

  for (const key of ['deny', 'ask'] as const) {
    const rules = input[key]
    if (Array.isArray(rules)) {
      const kept = rules.filter(rule => !isRemovalRule(rule))
      if (kept.length > 0) output[key] = kept
    }
  }

  if (input.disableBypassPermissionsMode === 'disable') {
    output.disableBypassPermissionsMode = 'disable'
  }
  if (input.disableAutoMode === 'disable') {
    output.disableAutoMode = 'disable'
  }
  if (input.blockReadsOutsideWorkingDirectories === true) {
    output.blockReadsOutsideWorkingDirectories = true
  }

  const adminAllowsManagedOnly =
    definedAdminValue(admin, 'allowManagedPermissionRulesOnly') === true ||
    definedAdminPath(admin, 'permissions.allowManagedPermissionRulesOnly') === true
  if (!adminAllowsManagedOnly) {
    if (Array.isArray(input.allow) && input.allow.length > 0) {
      output.allow = [...input.allow]
    }
    if (Array.isArray(input.additionalDirectories)) {
      output.additionalDirectories = [...input.additionalDirectories]
    }
  }

  return Object.keys(output).length > 0 ? output : undefined
}

function filterSandbox(
  parent: SettingsJson,
  admin: SettingsJson | null,
): Record<string, unknown> | undefined {
  const input = parent.sandbox
  if (!isObject(input)) return undefined
  const output: Record<string, unknown> = {}

  const network: Record<string, unknown> = isObject(input.network)
    ? (input.network as Record<string, unknown>)
    : {}
  const networkOutput: Record<string, unknown> = {}
  if (Array.isArray(network.deniedDomains) && network.deniedDomains.length > 0) {
    networkOutput.deniedDomains = [...network.deniedDomains]
  }
  if (
    definedAdminPath(admin, 'sandbox.network.allowManagedDomainsOnly') !== true &&
    Array.isArray(network.allowedDomains)
  ) {
    networkOutput.allowedDomains = [...network.allowedDomains]
  }
  if (Object.keys(networkOutput).length > 0) output.network = networkOutput

  const filesystem = isObject(input.filesystem) ? input.filesystem : {}
  const filesystemOutput: Record<string, unknown> = {}
  for (const key of ['denyRead', 'denyWrite'] as const) {
    const rules = filesystem[key]
    if (Array.isArray(rules) && rules.length > 0) {
      filesystemOutput[key] = [...rules]
    }
  }
  if (
    definedAdminPath(admin, 'sandbox.filesystem.allowManagedReadPathsOnly') !== true &&
    Array.isArray(filesystem.allowRead)
  ) {
    filesystemOutput.allowRead = [...filesystem.allowRead]
  }
  if (Object.keys(filesystemOutput).length > 0) output.filesystem = filesystemOutput

  const credentials = isObject(input.credentials) ? input.credentials : {}
  const credentialsOutput: Record<string, unknown> = {}
  if (Array.isArray(credentials.envVars)) {
    const denied = credentials.envVars.flatMap(entry =>
      isObject(entry) && entry.mode === 'deny'
        ? [{ name: entry.name, mode: 'deny' }]
        : [],
    )
    if (denied.length > 0) credentialsOutput.envVars = denied
  }
  if (Array.isArray(credentials.files)) {
    const denied = credentials.files.flatMap(entry => {
      if (!isObject(entry)) return []
      if (entry.mode === 'deny') return [{ path: entry.path, mode: 'deny' }]
      if (entry.mode === 'mask') {
        // Parent policy may tighten a mask to sentinel-only, never grant an
        // injection destination or extraction behavior.
        return [{ path: entry.path, mode: 'mask', injectHosts: [] }]
      }
      return []
    })
    if (denied.length > 0) credentialsOutput.files = denied
  }
  if (isObject(credentials.sigv4)) {
    const denied = Object.fromEntries(
      Object.entries(credentials.sigv4).filter(
        ([, mode]) => mode === 'deny',
      ),
    )
    if (Object.keys(denied).length > 0) credentialsOutput.sigv4 = denied
  }
  if (Object.keys(credentialsOutput).length > 0) {
    output.credentials = credentialsOutput
  }

  return Object.keys(output).length > 0 ? output : undefined
}

export function filterParentManagedSettings(
  parent: SettingsJson,
  admin: SettingsJson | null,
): SettingsJson {
  const output: Record<string, unknown> = {}

  for (const key of [
    'allowManagedHooksOnly',
    'allowManagedPermissionRulesOnly',
    'allowManagedMcpServersOnly',
    'disableAllHooks',
    'disableSkillShellExecution',
    'disableCommandPluginSources',
    'disableSideloadFlags',
    'disableClaudeAiConnectors',
    'disablePluginDirectory',
    'enforceAvailableModels',
    'strictPluginOnlyCustomization',
  ] as const) {
    const value = parent[key as keyof SettingsJson]
    if (value !== undefined && value !== false) {
      output[key] = Array.isArray(value) ? [...value] : value
    }
  }

  if (parent.disableAutoMode === 'disable') {
    output.disableAutoMode = 'disable'
  }

  if (Array.isArray(parent.deniedModels) && parent.deniedModels.length > 0) {
    output.deniedModels = [...parent.deniedModels]
  }
  if (
    Array.isArray(parent.deniedMcpServers) &&
    parent.deniedMcpServers.length > 0
  ) {
    output.deniedMcpServers = [...parent.deniedMcpServers]
  }
  if (
    Array.isArray(parent.blockedMarketplaces) &&
    parent.blockedMarketplaces.length > 0
  ) {
    output.blockedMarketplaces = [...parent.blockedMarketplaces]
  }

  for (const key of RESTRICTIVE_ALLOWLIST_KEYS) {
    if (definedAdminValue(admin, key) !== undefined) continue
    const value = parent[key as keyof SettingsJson]
    if (value !== undefined) {
      output[key] = Array.isArray(value) ? [...value] : value
    }
  }

  if (admin?.forceLoginOrgUUID === undefined && parent.forceLoginOrgUUID) {
    output.forceLoginOrgUUID = parent.forceLoginOrgUUID
  }

  const permissions = filterPermissions(parent, admin)
  if (permissions) output.permissions = permissions
  const sandbox = filterSandbox(parent, admin)
  if (sandbox) output.sandbox = sandbox

  return output as SettingsJson
}

const RESTRICTIVE_ALLOWLIST_KEYS = [
  'availableModels',
  'allowedMcpServers',
  'allowedProviders',
  'strictKnownMarketplaces',
  'allowedChannelPlugins',
] as const
