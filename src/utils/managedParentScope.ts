import { SettingsSchema, type SettingsJson } from './settings/types.js'
import {
  getParentManagedSettings,
  runWithParentSnapshot,
  setParentManagedSettings,
} from './settings/managedSettingsRuntime.js'

export type ManagedParentScope = {
  parent: SettingsJson | undefined
  getParent(): SettingsJson | undefined
  withParent<T>(read: () => T | Promise<T>): Promise<T>
  markRunning(): void
  markIdle(): void
  release(): void
}

type ManagedParentOwner = {
  parent: SettingsJson | undefined
  canonicalKey: string
  running: boolean
  activatedAt: number
}

let owners: ManagedParentOwner[] = []
let currentOwner: ManagedParentOwner | undefined
let activationSequence = 0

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

function validateParentSnapshot(parent: SettingsJson | undefined): {
  snapshot: SettingsJson | undefined
  canonicalKey: string
} {
  if (parent === undefined) {
    return { snapshot: undefined, canonicalKey: 'undefined' }
  }
  try {
    const parsed = SettingsSchema().safeParse(parent)
    if (!parsed.success) throw new Error('schema validation failed')
    const canonicalKey = JSON.stringify(canonicalize(parsed.data))
    if (canonicalKey === undefined) throw new Error('serialization failed')
    return { snapshot: parsed.data, canonicalKey }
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

  const owner: ManagedParentOwner = {
    parent: snapshot,
    canonicalKey,
    running: false,
    activatedAt: ++activationSequence,
  }
  owners.push(owner)
  try {
    // Always install a fresh validated snapshot. This also repairs any mutation
    // of the publicly readable runtime object before an idle takeover.
    setParentManagedSettings(snapshot)
  } catch (error) {
    owners = owners.filter(candidate => candidate !== owner)
    throw error
  }
  currentOwner = owner

  let released = false
  return {
    parent: snapshot,
    getParent: () => getParentManagedSettings(),
    withParent: async read => {
      assertWithParentCompatible(owner)
      // Scoped async snapshots avoid temporary process-global parent swaps.
      // Nested and concurrent continuations retain their own validated parent,
      // even if this owner is released while the read is still pending.
      return runWithParentSnapshot(owner.parent, read)
    },
    markRunning: () => {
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
      // A previously idle owner can resume after another owner took over.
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
      // Restore by activation recency, not acquisition order. In particular,
      // closing a newer idle owner must not displace a resumed running owner.
      const restoreOwner = mostRecentOwner()
      setParentManagedSettings(restoreOwner?.parent)
      currentOwner = restoreOwner
      // A failed restoration remains retryable through query cleanup.
      released = true
    },
  }
}

export function resetManagedParentScopesForTests(): void {
  owners = []
  currentOwner = undefined
  activationSequence = 0
  setParentManagedSettings(undefined)
}
