import { init } from './entrypoints/init.js'
import { enableConfigs } from './utils/config.js'
import { getPlatform } from './utils/platform.js'
import { ensureMdmSettingsLoaded } from './utils/settings/mdm/settings.js'
import type { PolicyHelperOsKey } from './utils/settings/policyHelperConfig.js'
import { runPolicyHelperPass } from './utils/settings/policyHelperRuntime.js'
import { getStartupPolicyHelperDocument } from './utils/settings/policyHelperSources.js'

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

export async function runStartupPolicyHelperPass(
  startsSession = true,
): Promise<void> {
  enableConfigs()
  await ensureMdmSettingsLoaded()
  const document = await getStartupPolicyHelperDocument()
  if (!document) return
  await runPolicyHelperPass(
    { document, platform: getPlatform() as PolicyHelperOsKey, startsSession },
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
