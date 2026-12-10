import { AsyncLocalStorage } from 'async_hooks'
import type { SettingsJson } from './settings/types.js'

export type SdkQueryScope = {
  id: number
  parent: SettingsJson | undefined
  stores: Map<symbol, unknown>
}

const hostScope: SdkQueryScope = {
  id: 0,
  parent: undefined,
  stores: new Map(),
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
    scope = { id: nextScopeId++, parent, stores: new Map() }
    if (owner) ownerScopes.set(owner, scope)
  }
  return scopeStorage.run(scope, read)
}
