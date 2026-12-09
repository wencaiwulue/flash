import { getRemoteManagedSettingsSyncFromCache } from '../../services/remoteManagedSettings/syncCacheState.js'
import { getHkcuSettings, getMdmSettings } from './mdm/settings.js'
import {
  composeManagedSettings,
  getManagedSourcesBehavior,
  type ManagedTier,
} from './managedSettingsComposer.js'
import { filterParentManagedSettings } from './parentManagedSettingsFilter.js'
import { SettingsSchema } from './types.js'
import type { SettingsJson } from './types.js'

let parentManagedSettings: SettingsJson | undefined

export function getParentManagedSettings(): SettingsJson | undefined {
  return parentManagedSettings
}

export function setParentManagedSettings(
  settings: SettingsJson | undefined,
): void {
  if (settings === undefined) {
    parentManagedSettings = undefined
    return
  }
  const parsed = SettingsSchema().safeParse(settings)
  if (!parsed.success) {
    throw new Error('Invalid parent managed settings JSON object')
  }
  parentManagedSettings = parsed.data
}

export function composePolicySettings(): {
  settings: SettingsJson | null
  errors: string[]
} {
  const remote = getRemoteManagedSettingsSyncFromCache()
  const parsedRemote = remote ? SettingsSchema().safeParse(remote) : null
  const preserveInvalidRemoteOrgPin =
    remote !== null &&
    parsedRemote !== null &&
    !parsedRemote.success &&
    Object.prototype.hasOwnProperty.call(remote, 'forceLoginOrgUUID')
  const withRemoteOrgPin = (settings: SettingsJson | null): SettingsJson | null => {
    if (!preserveInvalidRemoteOrgPin) return settings
    return {
      ...(settings ?? {}),
      forceLoginOrgUUID: remote.forceLoginOrgUUID,
    } as SettingsJson
  }

  const mdm = getMdmSettings().settings
  const file = getFileManagedSettings()
  const tiers: ManagedTier[] = []
  if (parsedRemote?.success && Object.keys(parsedRemote.data).length > 0) {
    tiers.push({ source: 'remote', settings: parsedRemote.data })
  }
  if (Object.keys(mdm).length > 0) {
    tiers.push({ source: 'mdm', settings: mdm })
  }
  if (file.settings && Object.keys(file.settings).length > 0) {
    tiers.push({ source: 'file', settings: file.settings })
  }

  const composedAdmin = composeManagedSettings(tiers)
  if (composedAdmin === null) {
    const hkcu = getHkcuSettings().settings
    const fallback = Object.keys(hkcu).length > 0 ? hkcu : null
    const parent = parentManagedSettings
    if (fallback === null && parent === undefined) {
      return { settings: withRemoteOrgPin(null), errors: [] }
    }
    if (fallback === null) {
      return {
        settings: withRemoteOrgPin(filterParentManagedSettings(parent!, null)),
        errors: [],
      }
    }
    return { settings: withRemoteOrgPin(fallback), errors: [] }
  }

  if (parentManagedSettings === undefined) {
    return { settings: withRemoteOrgPin(composedAdmin), errors: [] }
  }

  const mode = composedAdmin.parentSettingsBehavior ?? getManagedSourcesBehavior(tiers)
  if (mode === 'first-wins') {
    return { settings: withRemoteOrgPin(composedAdmin), errors: [] }
  }
  const parent = filterParentManagedSettings(parentManagedSettings, composedAdmin)
  if (Object.keys(parent).length === 0) {
    return { settings: withRemoteOrgPin(composedAdmin), errors: [] }
  }
  return {
    settings: withRemoteOrgPin({
      ...parent,
      ...composedAdmin,
    }),
    errors: [],
  }
}

function getFileManagedSettings(): {
  settings: SettingsJson | null
  errors: string[]
} {
  // Implemented in settings.ts because the file loader and drop-in paths live
  // there. The function is injected to keep this module free of cycles.
  if (!fileManagedSettingsLoader) {
    throw new Error('Managed file loader is not initialized')
  }
  return fileManagedSettingsLoader()
}

let fileManagedSettingsLoader:
  | (() => { settings: SettingsJson | null; errors: string[] })
  | undefined

export function setFileManagedSettingsLoader(
  loader: () => { settings: SettingsJson | null; errors: string[] },
): void {
  fileManagedSettingsLoader = loader
}
