import mergeWith from 'lodash-es/mergeWith.js'
import { getRemoteManagedSettingsSyncFromCache } from '../../services/remoteManagedSettings/syncCacheState.js'
import { uniq } from '../array.js'
import { getHkcuSettings, getMdmSettings } from './mdm/settings.js'
import {
  composeManagedSettings,
  type ManagedTier,
} from './managedSettingsComposer.js'
import { filterParentManagedSettings } from './parentManagedSettingsFilter.js'
import { mergeHelperManagedSettings } from './policyHelperSelection.js'
import { getPolicyHelperSnapshot } from './policyHelperState.js'
import { resetHostSettingsCache } from './settingsCache.js'
import {
  getAmbientParentScope,
  runWithParentSnapshot,
} from '../sdkQueryScope.js'
import { SettingsSchema } from './types.js'
import type { SettingsJson } from './types.js'
import { formatZodError, type ValidationError } from './validation.js'

let parentManagedSettings: SettingsJson | undefined

export { runWithParentSnapshot } from '../sdkQueryScope.js'

export function getParentManagedSettings(): SettingsJson | undefined {
  const scoped = getAmbientParentScope()
  return scoped ? scoped.parent : parentManagedSettings
}

export function getHostParentManagedSettings(): SettingsJson | undefined {
  return parentManagedSettings
}

export function setParentManagedSettings(
  settings: SettingsJson | undefined,
): void {
  if (settings === undefined) {
    parentManagedSettings = undefined
    resetHostSettingsCache()
    return
  }
  const parsed = SettingsSchema().safeParse(settings)
  if (!parsed.success) {
    throw new Error('Invalid parent managed settings JSON object')
  }
  parentManagedSettings = parsed.data
  resetHostSettingsCache()
}

function composePolicySettingsUnfiltered(): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  const errors: ValidationError[] = []
  const helperSnapshot = getPolicyHelperSnapshot()
  if (helperSnapshot?.output.managedSettings !== undefined) {
    const helperPolicy = helperSnapshot.output.managedSettings
    errors.push(...helperSnapshot.warnings)
    return {
      settings: helperSnapshot.mergesOutput
        ? mergeHelperManagedSettings(helperSnapshot.baseSettings, helperPolicy)
        : structuredClone(helperPolicy),
      errors,
    }
  }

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
    if (parent !== undefined) {
      return {
        settings: withRemoteOrgPin(filterParentManagedSettings(parent, null)),
        errors,
      }
    }
    return { settings: withRemoteOrgPin(fallback), errors }
  }

  if (parent === undefined) {
    return { settings: withRemoteOrgPin(composedAdmin), errors }
  }

  const mode = composedAdmin.parentSettingsBehavior ?? 'first-wins'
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

export function composePolicySettings(): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  const composed = composePolicySettingsUnfiltered()
  if (composed.settings === null) return composed
  const settings = structuredClone(composed.settings)
  delete settings.policyHelper
  delete settings.policyHelpers
  return { settings, errors: composed.errors }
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

export function getFileManagedSettingsForPolicyHelper(): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  return getFileManagedSettings()
}

let fileManagedSettingsLoader:
  | (() => { settings: SettingsJson | null; errors: ValidationError[] })
  | undefined

export function setFileManagedSettingsLoader(
  loader: () => { settings: SettingsJson | null; errors: ValidationError[] },
): void {
  fileManagedSettingsLoader = loader
}
