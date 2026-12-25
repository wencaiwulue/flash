import { getIsInteractive } from './bootstrap/state.js'
import { init } from './entrypoints/init.js'
import { subscribeRemotePolicyDecisions } from './services/remoteManagedSettings/index.js'
import { registerCleanup } from './utils/cleanupRegistry.js'
import { enableConfigs } from './utils/config.js'
import { logForDebugging } from './utils/debug.js'
import { getPlatform } from './utils/platform.js'
import { applyConfigEnvironmentVariables } from './utils/managedEnv.js'
import { settingsChangeDetector } from './utils/settings/changeDetector.js'
import { exitWithError } from './utils/process.js'
import { ensureMdmSettingsLoaded } from './utils/settings/mdm/settings.js'
import type { PolicyHelperOsKey } from './utils/settings/policyHelperConfig.js'
import { handleRemotePolicyDecision } from './utils/settings/policyHelperRemote.js'
import {
  disposePolicyHelper,
  recordPendingPolicyHelperRefusal,
  runPolicyHelperPass,
} from './utils/settings/policyHelperRuntime.js'
import { getStartupPolicyHelperDocument } from './utils/settings/policyHelperSources.js'

let releaseHostRemoteSubscription: (() => void) | undefined
let hostRemoteStartsSession = true
let hostRemoteCleanupRequested = false
const pendingHostRemotePolicyDecisions = new Set<Promise<void>>()

function ensureHostRemotePolicyDecisionSubscription(): void {
  if (releaseHostRemoteSubscription) return

  hostRemoteCleanupRequested = false
  const release = subscribeRemotePolicyDecisions(decision => {
    if (hostRemoteCleanupRequested) return
    const pending = handleRemotePolicyDecision(decision, {
      startsSession: hostRemoteStartsSession,
      isActive: () => !hostRemoteCleanupRequested,
      onChange: notifyHostPolicyHelperChange,
      onRefusal: error => {
        if (!hostRemoteStartsSession) {
          logForDebugging(`Remote policy helper refusal: ${error.message}`)
          return
        }
        if (getIsInteractive()) {
          recordPendingPolicyHelperRefusal(error)
          return
        }
        exitWithError(error.message)
      },
    })
    pendingHostRemotePolicyDecisions.add(pending)
    void pending.then(
      () => pendingHostRemotePolicyDecisions.delete(pending),
      () => pendingHostRemotePolicyDecisions.delete(pending),
    )
    return pending
  })
  releaseHostRemoteSubscription = release
  const unregister = registerCleanup(async () => {
    hostRemoteCleanupRequested = true
    release()
    if (releaseHostRemoteSubscription === release) {
      releaseHostRemoteSubscription = undefined
    }
    unregister()
    await disposePolicyHelper()
    try {
      await Promise.all([...pendingHostRemotePolicyDecisions])
    } finally {
      await disposePolicyHelper()
    }
  })
}

export function shouldRunPolicyHelperForArgv(argv: string[]): boolean {
  if (argv.length === 1 && ['--version', '-v', '-V'].includes(argv[0]!)) {
    return false
  }
  if (
    argv[0] === 'daemon' &&
    (argv.length === 1 ||
      ['status', 'ps', 'logs', 'kill'].includes(argv[1] ?? ''))
  ) {
    return false
  }
  if (argv[0] === 'auth' && argv[1] === 'status') return false
  return true
}

function notifyHostPolicyHelperChange(): void {
  settingsChangeDetector.notifyChange('policySettings')
  applyConfigEnvironmentVariables()
}

export async function runStartupPolicyHelperPass(
  startsSession = true,
  hostRemoteDecisions = true,
  onChange: () => void = notifyHostPolicyHelperChange,
): Promise<void> {
  hostRemoteStartsSession = startsSession
  if (hostRemoteDecisions) ensureHostRemotePolicyDecisionSubscription()
  enableConfigs()
  await ensureMdmSettingsLoaded()
  const document = await getStartupPolicyHelperDocument()
  if (!document) return
  await runPolicyHelperPass(
    { document, platform: getPlatform() as PolicyHelperOsKey, startsSession, onChange },
    undefined,
  )
}

export async function runMainPreActionInitialization(
  commandName?: string,
): Promise<void> {
  if (
    commandName !== 'status' &&
    shouldRunPolicyHelperForArgv(process.argv.slice(2))
  ) {
    await runStartupPolicyHelperPass(
      !['install', 'update', 'upgrade'].includes(commandName ?? ''),
    )
  }
  await init()
}
