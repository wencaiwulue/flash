import {
  extractDangerousSettings,
  hasDangerousSettings,
} from '../../components/ManagedSettingsSecurityDialog/utils.js'
import { getPlatform } from '../platform.js'
import type { SettingsJson } from './types.js'
import type { PolicyHelperOsKey } from './policyHelperConfig.js'
import { runPolicyHelper } from './policyHelperRunner.js'
import {
  clearPendingPolicyHelperRefusal,
  PolicyHelperRefusalError,
  retirePolicyHelper,
  runPolicyHelperPass,
} from './policyHelperRuntime.js'
import {
  selectPolicyHelper,
  type PolicyHelperBaseDocument,
} from './policyHelperSelection.js'
import { getStartupPolicyHelperDocument } from './policyHelperSources.js'

export type RemotePolicyDecision = {
  settings: SettingsJson | null
  verified: boolean
  approved: boolean
}

export type RemotePolicyDecisionListener = (
  decision: RemotePolicyDecision,
) => void | Promise<void>

export type PolicyHelperRemoteOptions = {
  runner?: typeof runPolicyHelper
  schedule?: boolean
  startsSession?: boolean
  isActive?: () => boolean
  onRefusal?: (error: Error) => void
  onChange?: () => void
}

export async function handleRemotePolicyDecision(
  decision: RemotePolicyDecision,
  options: PolicyHelperRemoteOptions = {},
): Promise<void> {
  if (options.isActive && !options.isActive()) return
  clearPendingPolicyHelperRefusal()
  const settings = decision.settings ?? {}
  const document: PolicyHelperBaseDocument = {
    source: 'remote',
    settings,
    verified: decision.verified,
    approved: decision.approved,
  }
  const platform = getPlatform() as PolicyHelperOsKey
  const selection = selectPolicyHelper(document, platform)
  try {
    if (selection?.kind === 'default') {
      const dangerous = extractDangerousSettings(selection.fallback.settings)
      if (!decision.approved && hasDangerousSettings(dangerous)) {
        retirePolicyHelper('remote static payload is not approved')
        return
      }
    }
    if (selection) {
      await runPolicyHelperPass({
        document,
        platform,
        runner: options.runner,
        schedule: options.schedule,
        startsSession: options.startsSession,
        onChange: options.onChange,
      })
      return
    }
    retirePolicyHelper('remote helper configuration was removed')
    // Only a verified remote document with no policy keys left can unshadow a
    // local OS-admin helper. Any remaining payload continues to shadow it.
    if (decision.verified && Object.keys(settings).length === 0) {
      const local = await getStartupPolicyHelperDocument()
      if (options.isActive && !options.isActive()) return
      if (local && local.source !== 'remote') {
        await runPolicyHelperPass({
          document: local,
          platform,
          runner: options.runner,
          schedule: options.schedule,
          startsSession: options.startsSession,
          onChange: options.onChange,
        })
      }
    }
  } catch (error) {
    if (
      error instanceof PolicyHelperRefusalError &&
      error.code === 'aborted'
    ) {
      return
    }
    if (options.onRefusal) {
      options.onRefusal(error instanceof Error ? error : new Error(String(error)))
      return
    }
    throw error
  }
}
