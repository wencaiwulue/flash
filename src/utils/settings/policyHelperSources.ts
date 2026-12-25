import { isRemoteManagedSettingsEligible } from '../../services/remoteManagedSettings/syncCache.js'
import { getRemoteManagedSettingsSyncFromCache } from '../../services/remoteManagedSettings/syncCacheState.js'
import { applyPrePolicyConfigEnvironmentVariables } from '../managedEnv.js'
import { getPlatform } from '../platform.js'
import { getMdmSettings } from './mdm/settings.js'
import { getFileManagedSettingsForPolicyHelper } from './managedSettingsRuntime.js'
import type { PolicyHelperBaseDocument } from './policyHelperSelection.js'
import type { SettingsJson } from './types.js'

function carriesPolicy(settings: SettingsJson): boolean {
  return Object.keys(settings).some(
    key => key !== 'managedSourcesBehavior' && key !== 'wslInheritsWindowsSettings',
  )
}

export async function getStartupPolicyHelperDocument(): Promise<PolicyHelperBaseDocument | null> {
  applyPrePolicyConfigEnvironmentVariables()
  isRemoteManagedSettingsEligible()
  const remote = getRemoteManagedSettingsSyncFromCache()
  if (remote && carriesPolicy(remote)) {
    return { source: 'remote', settings: remote, verified: false, approved: false }
  }
  const mdm = getMdmSettings().settings
  if (carriesPolicy(mdm)) {
    return {
      source: getPlatform() === 'macos' ? 'plist' : 'hklm',
      settings: mdm,
      verified: true,
      approved: true,
    }
  }
  const file = getFileManagedSettingsForPolicyHelper().settings
  if (file && carriesPolicy(file)) {
    return { source: 'file', settings: file, verified: true, approved: true }
  }
  return null
}
