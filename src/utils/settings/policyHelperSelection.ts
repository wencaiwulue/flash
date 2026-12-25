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
      kind: 'invalid'
      diagnostics: HelperDiagnostic[]
    }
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
  const diagnostics: HelperDiagnostic[] = plural.diagnostics.map(diagnostic => {
    if (document.source !== 'remote' || !diagnostic.startupFatal) {
      return diagnostic
    }
    const { startupFatal: _startupFatal, ...warning } = diagnostic
    return { ...warning, severity: 'warning', statusOnly: true }
  })
  const chain = platform === 'wsl' ? ['wsl', 'linux'] : [platform]
  let fallback = plural.defaultPayload
  for (const key of chain) {
    const payload =
      plural.entries[key as 'macos' | 'linux' | 'windows' | 'wsl']
        ?.defaultSettings
    if (payload) {
      fallback = payload
      break
    }
  }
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
        fallback,
        diagnostics,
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
        diagnostics,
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
      diagnostics,
    }
  }
  // Server-managed settings never execute the singular policyHelper key.
  if (document.source === 'remote') {
    return diagnostics.length > 0 ? { kind: 'invalid', diagnostics } : null
  }
  const singular = raw.policyHelper === undefined
    ? { config: null, diagnostics: [] }
    : parseSingularPolicyHelper(raw.policyHelper)
  if (singular.config) {
    return {
      kind: 'helper',
      serving: 'helper',
      entryKey: 'policyHelper',
      config: singular.config,
      fromPerOs: false,
      baseSettings: document.settings,
      diagnostics: [...diagnostics, ...singular.diagnostics],
    }
  }
  const allDiagnostics = [...diagnostics, ...singular.diagnostics]
  return allDiagnostics.length > 0
    ? { kind: 'invalid', diagnostics: allDiagnostics }
    : null
}

const HELPER_WHOLE_PATHS = [
  'fallbackModel',
  'forceLoginOrgUUID',
  'gatewayInternalNetworks',
  'sandbox.filesystem.allowRead',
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
  const merged = mergeWith({}, left, right, (
    objValue: unknown,
    srcValue: unknown,
    key: string,
  ) => {
    if (key === 'modelPicker' && srcValue !== undefined) return srcValue
    if (
      (key === 'managedMcpServers' || key === 'extraKnownMarketplaces') &&
      objValue &&
      srcValue &&
      typeof objValue === 'object' &&
      typeof srcValue === 'object' &&
      !Array.isArray(objValue) &&
      !Array.isArray(srcValue)
    ) {
      return {
        ...(objValue as Record<string, unknown>),
        ...(srcValue as Record<string, unknown>),
      }
    }
    if (
      key === 'awsPairs' &&
      Array.isArray(objValue) &&
      Array.isArray(srcValue)
    ) {
      return [...srcValue, ...awsPairSuppressors(objValue, srcValue)]
    }
    if (Array.isArray(objValue) && Array.isArray(srcValue)) {
      return uniq([...srcValue, ...objValue])
    }
    return undefined
  }) as SettingsJson
  if (left.env && right.env) {
    merged.env = mergeEnvironment(
      left.env as Record<string, string>,
      right.env as Record<string, string>,
    )
  }
  return merged
}

function mergeEnvironment(
  base: Record<string, string>,
  helper: Record<string, string>,
): Record<string, string> {
  const helperByUppercase = new Map<string, string>()
  for (const [key, value] of Object.entries(helper)) {
    const uppercase = key.toUpperCase()
    if (!helperByUppercase.has(uppercase)) helperByUppercase.set(uppercase, value)
  }
  const merged: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    merged[key] = helperByUppercase.get(key.toUpperCase()) ?? value
  }
  return Object.assign(merged, helper)
}

const RESERVED_AWS_VARIABLES = new Set([
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
])

function awsPairSuppressors(
  base: unknown[],
  helper: unknown[],
): Record<string, string>[] {
  const helperNames = new Set(awsPairVariableNames(helper))
  return uniq(awsPairVariableNames(base))
    .filter(name => RESERVED_AWS_VARIABLES.has(name) && !helperNames.has(name))
    .map((name, index) => ({
      accessKeyIdVar: name,
      secretAccessKeyVar: `_PARENT_PAIR_SUPPRESSOR_${index + 1}_`,
    }))
}

function awsPairVariableNames(pairs: unknown[]): string[] {
  return pairs.flatMap(pair => {
    if (!pair || typeof pair !== 'object' || Array.isArray(pair)) return []
    const record = pair as Record<string, unknown>
    return [
      record.accessKeyIdVar,
      record.secretAccessKeyVar,
      record.sessionTokenVar,
    ].filter((name): name is string => typeof name === 'string')
  })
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
