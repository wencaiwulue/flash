import {
  getHostQueryScope,
  getScopedStore,
  getScopedStoreForScope,
} from '../sdkQueryScope.js'
import type { SettingSource } from './constants.js'
import type { SettingsJson } from './types.js'
import type { SettingsWithErrors, ValidationError } from './validation.js'

type ParsedSettings = {
  settings: SettingsJson | null
  errors: ValidationError[]
  allowHookEntryRecovery: boolean
}

type SettingsCacheState = {
  sessionSettingsCache: SettingsWithErrors | null
  perSourceCache: Map<SettingSource, SettingsJson | null>
  parseFileCache: Map<string, ParsedSettings>
  pluginSettingsBase: Record<string, unknown> | undefined
}

const SETTINGS_CACHE_STATE = Symbol('settings-cache-state')

function createCacheState(): SettingsCacheState {
  return {
    sessionSettingsCache: null,
    perSourceCache: new Map(),
    parseFileCache: new Map(),
    pluginSettingsBase: undefined,
  }
}

function cacheState(): SettingsCacheState {
  return getScopedStore(SETTINGS_CACHE_STATE, createCacheState)
}

export function getSessionSettingsCache(): SettingsWithErrors | null {
  return cacheState().sessionSettingsCache
}

export function setSessionSettingsCache(value: SettingsWithErrors): void {
  cacheState().sessionSettingsCache = value
}

export function getCachedSettingsForSource(
  source: SettingSource,
): SettingsJson | null | undefined {
  const cache = cacheState().perSourceCache
  // undefined = cache miss; null = cached "no settings for this source"
  return cache.has(source) ? cache.get(source) : undefined
}

export function setCachedSettingsForSource(
  source: SettingSource,
  value: SettingsJson | null,
): void {
  cacheState().perSourceCache.set(source, value)
}

export function getCachedParsedFile(path: string): ParsedSettings | undefined {
  return cacheState().parseFileCache.get(path)
}

export function setCachedParsedFile(path: string, value: ParsedSettings): void {
  cacheState().parseFileCache.set(path, value)
}

function resetCacheState(state: SettingsCacheState): void {
  state.sessionSettingsCache = null
  state.perSourceCache.clear()
  state.parseFileCache.clear()
}

export function resetSettingsCache(): void {
  resetCacheState(cacheState())
}

export function resetHostSettingsCache(): void {
  resetCacheState(
    getScopedStoreForScope(
      getHostQueryScope(),
      SETTINGS_CACHE_STATE,
      createCacheState,
    ),
  )
}

/**
 * Plugin settings base layer for the settings cascade. It is scoped to the
 * same query owner as the settings caches, so one query cannot populate another
 * query's (or the host's) policy-derived state.
 */
export function getPluginSettingsBase(): Record<string, unknown> | undefined {
  return cacheState().pluginSettingsBase
}

export function setPluginSettingsBase(
  settings: Record<string, unknown> | undefined,
): void {
  cacheState().pluginSettingsBase = settings
}

export function clearPluginSettingsBase(): void {
  cacheState().pluginSettingsBase = undefined
}
