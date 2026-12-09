import type { SettingsJson } from './settings/types.js'
import {
  getParentManagedSettings,
  setParentManagedSettings,
} from './settings/managedSettingsRuntime.js'

export type ManagedParentScope = {
  parent: SettingsJson
  getParent(): SettingsJson | undefined
  markRunning(): void
  release(): void
}

type ManagedParentOwner = {
  parent: SettingsJson
  running: boolean
}

let owners: ManagedParentOwner[] = []

export function acquireManagedParentScope(
  parent: SettingsJson,
): ManagedParentScope {
  const current = getParentManagedSettings()
  if (current !== undefined && owners.some(owner => owner.running)) {
    const sameParent = JSON.stringify(current) === JSON.stringify(parent)
    if (!sameParent) {
      throw new Error(
        'Conflicting SDK parent managed settings: overlapping queries must share parent settings',
      )
    }
  }

  const owner: ManagedParentOwner = { parent, running: false }
  const previous = owners.at(-1)
  owners.push(owner)
  if (!previous || JSON.stringify(previous.parent) !== JSON.stringify(parent)) {
    setParentManagedSettings(parent)
  }
  let released = false
  return {
    parent,
    getParent: () => getParentManagedSettings(),
    markRunning: () => {
      owner.running = true
    },
    release: () => {
      if (released) return
      released = true
      owners = owners.filter(candidate => candidate !== owner)
      const next = owners.at(-1)
      if (
        next &&
        JSON.stringify(getParentManagedSettings()) !== JSON.stringify(next.parent)
      ) {
        setParentManagedSettings(next.parent)
      }
      if (owners.length === 0) setParentManagedSettings(undefined)
    },
  }
}

export function resetManagedParentScopesForTests(): void {
  owners = []
  setParentManagedSettings(undefined)
}
