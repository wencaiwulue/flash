import { AsyncLocalStorage } from 'async_hooks'
import memoize from 'lodash-es/memoize.js'
import type { SettingsJson } from './settings/types.js'

type QueryScopeMemoizedCache = {
  size: number
  clear(): void
  delete(key: unknown): boolean
  has(key: unknown): boolean
  set(key: unknown, value: unknown): unknown
}

type TrackedMemoize = {
  cache: QueryScopeMemoizedCache
  keysByScope: Map<number, Set<unknown>>
}

const trackedMemoizes = new Set<TrackedMemoize>()

/**
 * Scope-aware lodash memoize. Resolver keys are recorded per owner so normal
 * query cleanup can evict results without touching the long-lived host cache.
 */
export function memoizeWithQueryScope<T extends (...args: any[]) => any>(
  fn: T,
  resolver: (...args: Parameters<T>) => unknown,
): T & { cache: QueryScopeMemoizedCache } {
  const keysByScope: TrackedMemoize['keysByScope'] = new Map()
  const memoized = memoize(fn, (...args: Parameters<T>) => {
    const scopeId = getQueryScopeCacheKey()
    const key = resolver(...args)
    let keys = keysByScope.get(scopeId)
    if (!keys) {
      keys = new Set()
      keysByScope.set(scopeId, keys)
    }
    keys.add(key)
    return key
  })
  trackedMemoizes.add({
    cache: memoized.cache as unknown as QueryScopeMemoizedCache,
    keysByScope,
  })
  return memoized as unknown as T & { cache: QueryScopeMemoizedCache }
}

function trackMemoizeKey(
  cache: QueryScopeMemoizedCache,
  scopeId: number,
  key: unknown,
): void {
  for (const tracked of trackedMemoizes) {
    if (tracked.cache !== cache) continue
    let keys = tracked.keysByScope.get(scopeId)
    if (!keys) {
      keys = new Set()
      tracked.keysByScope.set(scopeId, keys)
    }
    keys.add(key)
    return
  }
}

export function setQueryScopeMemoizedValue(
  cache: QueryScopeMemoizedCache,
  key: unknown,
  value: unknown,
): void {
  trackMemoizeKey(cache, getQueryScopeCacheKey(), key)
  cache.set(key, value)
}

function evictMemoizesForScope(scopeId: number): void {
  for (const tracked of trackedMemoizes) {
    const keys = tracked.keysByScope.get(scopeId)
    if (!keys) continue
    for (const key of keys) tracked.cache.delete(key)
    tracked.keysByScope.delete(scopeId)
  }
}

/** Clear only the calling owner's entries in one scope-aware memoized cache. */
export function clearQueryScopeMemoizedCache(
  cache: QueryScopeMemoizedCache,
): void {
  const scopeId = getQueryScopeCacheKey()
  for (const tracked of trackedMemoizes) {
    if (tracked.cache !== cache) continue
    const keys = tracked.keysByScope.get(scopeId)
    if (!keys) continue
    for (const key of keys) tracked.cache.delete(key)
    keys.clear()
    return
  }
}

export type SdkQueryScope = {
  id: number
  parent: SettingsJson | undefined
  stores: Map<symbol, unknown>
  active: boolean
  finalizers: Set<() => void>
}

const hostScope: SdkQueryScope = {
  id: 0,
  parent: undefined,
  stores: new Map(),
  active: true,
  finalizers: new Set(),
}
const scopeStorage = new AsyncLocalStorage<SdkQueryScope>()
const ownerScopes = new WeakMap<object, SdkQueryScope>()
let nextScopeId = 1

export function getQueryScope(): SdkQueryScope {
  return scopeStorage.getStore() ?? hostScope
}

export function getHostQueryScope(): SdkQueryScope {
  return hostScope
}

export function isQueryScopeActive(scope: SdkQueryScope): boolean {
  return scope.active
}

export function getAmbientParentScope(): SdkQueryScope | undefined {
  return scopeStorage.getStore()
}

export function getQueryScopeCacheKey(): number {
  return getQueryScope().id
}

export function getScopedStoreForScope<T>(
  scope: SdkQueryScope,
  key: symbol,
  create: () => T,
): T {
  if (!scope.stores.has(key)) scope.stores.set(key, create())
  return scope.stores.get(key) as T
}

export function getScopedStore<T>(key: symbol, create: () => T): T {
  return getScopedStoreForScope(getQueryScope(), key, create)
}

export async function runWithParentSnapshot<T>(
  parent: SettingsJson | undefined,
  read: () => T | Promise<T>,
  owner?: object,
): Promise<T> {
  let scope = owner ? ownerScopes.get(owner) : undefined
  if (!scope) {
    scope = {
      id: nextScopeId++,
      parent,
      stores: new Map(),
      active: true,
      finalizers: new Set(),
    }
    if (owner) ownerScopes.set(owner, scope)
  }
  return scopeStorage.run(scope, read)
}

export async function runWithQueryScope<T>(
  scope: SdkQueryScope,
  read: () => T | Promise<T>,
): Promise<T> {
  return scopeStorage.run(scope, read)
}

export function registerQueryScopeCleanup(
  scope: SdkQueryScope,
  cleanup: () => void,
): () => void {
  if (!scope.active) return () => {}
  scope.finalizers.add(cleanup)
  return () => scope.finalizers.delete(cleanup)
}

export function finalizeQueryScope(owner: object): void {
  const scope = ownerScopes.get(owner)
  if (!scope) return
  scope.active = false
  const finalizers = [...scope.finalizers]
  scope.finalizers.clear()
  for (const finalize of finalizers) {
    try {
      finalize()
    } catch {
      // Scope eviction must continue even when one resource cleanup fails.
    }
  }
  evictMemoizesForScope(scope.id)
  ownerScopes.delete(owner)
}
