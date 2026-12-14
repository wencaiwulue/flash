import mergeWith from 'lodash-es/mergeWith.js'
import { uniq } from '../array.js'
import {
  parsePolicyHelpers,
  parseSingularPolicyHelper,
  type HelperConfig,
  type HelperDiagnostic,
  type StaticPolicyPayload,
} from './policyHelperConfig.js'
import type { SettingsJson } from './types.js'

export type PolicyHelperSource =
  | 'remote'
  | 'plist'
  | 'hklm'
  | 'file'
  | 'hkcu'
  | 'parent'
export type PolicyHelperBaseDocument = {
  source: PolicyHelperSource
  settings: SettingsJson
  verified: boolean
  approved: boolean
}
export type PolicyHelperSelection =
  | {
      kind: 'helper'
      serving: 'helper'
      entryKey: string
      config: HelperConfig
      fromPerOs: boolean
      baseSettings: SettingsJson
      fallback?: StaticPolicyPayload
      diagnostics: HelperDiagnostic[]
    }
  | {
      kind: 'default'
      serving: 'default'
      entryKey: string
      baseSettings: SettingsJson
      fallback: StaticPolicyPayload
      diagnostics: HelperDiagnostic[]
    }

export function selectPolicyHelper(
  document: PolicyHelperBaseDocument,
  platform: 'macos' | 'linux' | 'windows' | 'wsl',
): PolicyHelperSelection | null {
  if (document.source === 'hkcu' || document.source === 'parent') return null
  const raw = document.settings as Record<string, unknown>
  const plural = parsePolicyHelpers(raw.policyHelpers)
  const chain = platform === 'wsl' ? ['wsl', 'linux'] : [platform]
  for (const key of chain) {
    const entry = plural.entries[key as 'macos' | 'linux' | 'windows' | 'wsl']
    if (entry?.path || entry?.script) {
      return {
        kind: 'helper',
        serving: 'helper',
        entryKey: key,
        config: entry,
        fromPerOs: true,
        baseSettings: document.settings,
        fallback: entry.defaultSettings ?? plural.defaultPayload,
        diagnostics: plural.diagnostics,
      }
    }
  }
  for (const key of chain) {
    const entry = plural.entries[key as 'macos' | 'linux' | 'windows' | 'wsl']
    if (entry?.defaultSettings) {
      return {
        kind: 'default',
        serving: 'default',
        entryKey: key,
        baseSettings: document.settings,
        fallback: entry.defaultSettings,
        diagnostics: plural.diagnostics,
      }
    }
  }
  if (plural.defaultPayload) {
    return {
      kind: 'default',
      serving: 'default',
      entryKey: 'default',
      baseSettings: document.settings,
      fallback: plural.defaultPayload,
      diagnostics: plural.diagnostics,
    }
  }
  // Server-managed settings never execute the singular policyHelper key.
  if (document.source === 'remote') return null
  const singular = parseSingularPolicyHelper(raw.policyHelper)
  if (singular.config) {
    return {
      kind: 'helper',
      serving: 'helper',
      entryKey: 'policyHelper',
      config: singular.config,
      fromPerOs: false,
      baseSettings: document.settings,
      diagnostics: singular.diagnostics,
    }
  }
  return null
}

const HELPER_WHOLE_PATHS = [
  'fallbackModel',
  'forceLoginOrgUUID',
  'gatewayInternalNetworks',
  'sandbox.filesystem.allowRead',
  'sandbox.credentials.awsPairs',
  'sandbox.ripgrep',
  'availableModels',
  'allowedMcpServers',
  'allowedProviders',
  'strictKnownMarketplaces',
  'allowedChannelPlugins',
  'allowedHttpHookUrls',
  'httpHookAllowedEnvVars',
] as const

export function mergeHelperManagedSettings(
  base: SettingsJson,
  helper: SettingsJson,
): SettingsJson {
  const left = structuredClone(base) as Record<string, unknown>
  const right = structuredClone(helper) as Record<string, unknown>
  delete left.policyHelper
  delete left.policyHelpers
  delete right.policyHelper
  delete right.policyHelpers
  for (const path of HELPER_WHOLE_PATHS) {
    if (getPath(right, path) !== undefined) {
      const parts = path.split('.')
      let cursor: Record<string, unknown> | undefined = left
      for (const part of parts.slice(0, -1)) {
        const next: unknown = cursor?.[part]
        cursor =
          next && typeof next === 'object' && !Array.isArray(next)
            ? (next as Record<string, unknown>)
            : undefined
      }
      if (cursor) delete cursor[parts.at(-1)!]
    }
  }
  return mergeWith({}, left, right, (objValue: unknown, srcValue: unknown) => {
    if (Array.isArray(objValue) && Array.isArray(srcValue)) {
      return uniq([...objValue, ...srcValue])
    }
    return undefined
  }) as SettingsJson
}

function getPath(
  object: Record<string, unknown>,
  dottedPath: string,
): unknown {
  let current: unknown = object
  for (const part of dottedPath.split('.')) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      return undefined
    }
    current = (current as Record<string, unknown>)[part]
  }
  return current
}
