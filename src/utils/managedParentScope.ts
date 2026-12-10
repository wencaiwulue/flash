import { SettingsSchema, type SettingsJson } from './settings/types.js'
import { finalizeQueryScope } from './sdkQueryScope.js'
import {
  getHostParentManagedSettings,
  getParentManagedSettings,
  runWithParentSnapshot,
  setParentManagedSettings,
} from './settings/managedSettingsRuntime.js'

export type ManagedParentScope = {
  parent: SettingsJson | undefined
  getParent(): SettingsJson | undefined
  withParent<T>(read: () => T | Promise<T>): Promise<T>
  withParentForCleanup<T>(read: () => T | Promise<T>): Promise<T>
  markRunning(): void
  markIdle(): void
  release(): void
  finalizeCleanup(): void
}

type ManagedParentOwner = {
  parent: SettingsJson | undefined
  canonicalKey: string
  running: boolean
  activatedAt: number
}

let owners: ManagedParentOwner[] = []
let currentOwner: ManagedParentOwner | undefined
let hostBaseline: SettingsJson | undefined
let activationSequence = 0

function cloneJsonValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('non-JSON number')
    return value
  }
  if (typeof value !== 'object' || value === undefined) {
    throw new Error('non-JSON value')
  }
  if (seen.has(value)) throw new Error('cyclic value')
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map(item => cloneJsonValue(item, seen))
    }
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error('non-JSON object')
    }
    const output: Record<string, unknown> = Object.create(null)
    for (const key of Object.keys(value)) {
      output[key] = cloneJsonValue(
        (value as Record<string, unknown>)[key],
        seen,
      )
    }
    return output
  } finally {
    seen.delete(value)
  }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map(key => [key, canonicalize(record[key])]),
    )
  }
  return value
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

function validateParentSnapshot(parent: SettingsJson | undefined): {
  snapshot: SettingsJson | undefined
  canonicalKey: string
} {
  if (parent === undefined) {
    return { snapshot: undefined, canonicalKey: 'undefined' }
  }
  try {
    // Clone before Zod so passthrough fields cannot retain caller-owned aliases.
    const cloned = cloneJsonValue(parent, new WeakSet())
    const parsed = SettingsSchema().safeParse(cloned)
    if (!parsed.success) throw new Error('schema validation failed')
    const canonical = canonicalize(parsed.data)
    const canonicalKey = JSON.stringify(canonical)
    if (canonicalKey === undefined) throw new Error('serialization failed')
    return {
      snapshot: deepFreeze(canonical) as SettingsJson,
      canonicalKey,
    }
  } catch {
    throw new Error('Invalid parent managed settings JSON object')
  }
}

function mostRecentOwner(): ManagedParentOwner | undefined {
  return owners.reduce<ManagedParentOwner | undefined>((latest, candidate) => {
    if (!latest || candidate.activatedAt > latest.activatedAt) return candidate
    return latest
  }, undefined)
}

function assertWithParentCompatible(owner: ManagedParentOwner): void {
  const conflict = owners.some(
    candidate =>
      candidate !== owner &&
      candidate.running &&
      candidate.canonicalKey !== owner.canonicalKey,
  )
  if (conflict) {
    throw new Error(
      'Conflicting SDK parent managed settings: overlapping queries must share parent settings',
    )
  }
}

export function acquireManagedParentScope(
  parent?: SettingsJson,
): ManagedParentScope {
  // Validate and serialize before publishing either the owner or global parent.
  const { snapshot, canonicalKey } = validateParentSnapshot(parent)
  const running = owners.find(owner => owner.running)
  if (running && running.canonicalKey !== canonicalKey) {
    throw new Error(
      'Conflicting SDK parent managed settings: overlapping queries must share parent settings',
    )
  }
  if (owners.length === 0) hostBaseline = getHostParentManagedSettings()

  const owner: ManagedParentOwner = {
    parent: snapshot,
    canonicalKey,
    running: false,
    activatedAt: ++activationSequence,
  }
  owners.push(owner)
  try {
    setParentManagedSettings(snapshot)
  } catch (error) {
    owners = owners.filter(candidate => candidate !== owner)
    throw error
  }
  currentOwner = owner

  let released = false
  const assertActive = () => {
    if (released || !owners.includes(owner)) {
      throw new Error('SDK parent scope is released')
    }
  }
  return {
    parent: snapshot,
    getParent: () => {
      assertActive()
      return getParentManagedSettings()
    },
    withParent: async read => {
      assertActive()
      assertWithParentCompatible(owner)
      return runWithParentSnapshot(owner.parent, read, owner)
    },
    withParentForCleanup: read =>
      // Cleanup is a continuation of the owner, even after its release latch
      // has started. It must never inherit the next host owner's policy.
      runWithParentSnapshot(owner.parent, read, owner),
    markRunning: () => {
      assertActive()
      assertWithParentCompatible(owner)
      setParentManagedSettings(owner.parent)
      owner.running = true
      owner.activatedAt = ++activationSequence
      currentOwner = owner
    },
    markIdle: () => {
      owner.running = false
    },
    release: () => {
      if (released) return
      owners = owners.filter(candidate => candidate !== owner)
      if (currentOwner !== owner) {
        released = true
        return
      }
      const restoreOwner = mostRecentOwner()
      setParentManagedSettings(restoreOwner ? restoreOwner.parent : hostBaseline)
      currentOwner = restoreOwner
      if (!restoreOwner) hostBaseline = undefined
      // A failed restoration remains retryable through query cleanup.
      released = true
    },
    finalizeCleanup: () => {
      finalizeQueryScope(owner)
    },
  }
}

export function resetManagedParentScopesForTests(): void {
  owners = []
  currentOwner = undefined
  hostBaseline = undefined
  activationSequence = 0
  setParentManagedSettings(undefined)
}
