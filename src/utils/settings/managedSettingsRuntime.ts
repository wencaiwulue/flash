import { AsyncLocalStorage } from 'async_hooks'
import mergeWith from 'lodash-es/mergeWith.js'
import { getRemoteManagedSettingsSyncFromCache } from '../../services/remoteManagedSettings/syncCacheState.js'
import { uniq } from '../array.js'
import { getHkcuSettings, getMdmSettings } from './mdm/settings.js'
import {
  composeManagedSettings,
  getManagedSourcesBehavior,
  type ManagedTier,
} from './managedSettingsComposer.js'
import { filterParentManagedSettings } from './parentManagedSettingsFilter.js'
import { resetSettingsCache } from './settingsCache.js'
import { SettingsSchema } from './types.js'
import type { SettingsJson } from './types.js'
import { formatZodError, type ValidationError } from './validation.js'

let parentManagedSettings: SettingsJson | undefined

const parentSnapshotStorage = new AsyncLocalStorage<{
  parent: SettingsJson | undefined
}>()

export function getParentManagedSettings(): SettingsJson | undefined {
  // A wrapper distinguishes an explicit no-parent snapshot from no ALS scope.
  const scoped = parentSnapshotStorage.getStore()
  return scoped ? scoped.parent : parentManagedSettings
}

export async function runWithParentSnapshot<T>(
  parent: SettingsJson | undefined,
  read: () => T | Promise<T>,
): Promise<T> {
  return parentSnapshotStorage.run({ parent }, read)
}

export function setParentManagedSettings(
  settings: SettingsJson | undefined,
): void {
  if (settings === undefined) {
    parentManagedSettings = undefined
    resetSettingsCache()
    return
  }
  const parsed = SettingsSchema().safeParse(settings)
  if (!parsed.success) {
    throw new Error('Invalid parent managed settings JSON object')
  }
  parentManagedSettings = parsed.data
  resetSettingsCache()
}

export function composePolicySettings(): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  const errors: ValidationError[] = []
  const parent = getParentManagedSettings()
  const remote = getRemoteManagedSettingsSyncFromCache()
  const parsedRemote = remote ? SettingsSchema().safeParse(remote) : null
  if (parsedRemote && !parsedRemote.success) {
    errors.push(...formatZodError(parsedRemote.error, 'remote managed settings'))
  }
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

  const mdmResult = getMdmSettings()
  const mdm = mdmResult.settings
  errors.push(...mdmResult.errors)
  const file = getFileManagedSettings()
  errors.push(...file.errors)
  const hkcuResult = getHkcuSettings()
  errors.push(...hkcuResult.errors)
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
    const hkcu = hkcuResult.settings
    const fallback = Object.keys(hkcu).length > 0 ? hkcu : null
    if (fallback === null && parent === undefined) {
      return { settings: withRemoteOrgPin(null), errors }
    }
    if (fallback === null) {
      return {
        settings: withRemoteOrgPin(filterParentManagedSettings(parent!, null)),
        errors,
      }
    }
    return { settings: withRemoteOrgPin(fallback), errors }
  }

  if (parent === undefined) {
    return { settings: withRemoteOrgPin(composedAdmin), errors }
  }

  const mode = composedAdmin.parentSettingsBehavior ?? getManagedSourcesBehavior(tiers)
  if (mode === 'first-wins') {
    return { settings: withRemoteOrgPin(composedAdmin), errors }
  }
  const filteredParent = filterParentManagedSettings(parent, composedAdmin)
  if (Object.keys(filteredParent).length === 0) {
    return { settings: withRemoteOrgPin(composedAdmin), errors }
  }
  return {
    settings: withRemoteOrgPin(
      mergeWith({}, filteredParent, composedAdmin, (objValue: unknown, srcValue: unknown) => {
        if (Array.isArray(objValue) && Array.isArray(srcValue)) {
          return uniq([...objValue, ...srcValue])
        }
        return undefined
      }) as SettingsJson,
    ),
    errors,
  }
}

function getFileManagedSettings(): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  // Implemented in settings.ts because the file loader and drop-in paths live
  // there. The function is injected to keep this module free of cycles.
  if (!fileManagedSettingsLoader) {
    throw new Error('Managed file loader is not initialized')
  }
  return fileManagedSettingsLoader()
}

let fileManagedSettingsLoader:
  | (() => { settings: SettingsJson | null; errors: ValidationError[] })
  | undefined

export function setFileManagedSettingsLoader(
  loader: () => { settings: SettingsJson | null; errors: ValidationError[] },
): void {
  fileManagedSettingsLoader = loader
}
