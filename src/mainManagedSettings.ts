// Settings registers the managed-file loader with managedSettingsRuntime.
// Initialize it first so this module is also safe as the CLI's earliest import.
import './utils/settings/settings.js'
import { eagerParseCliFlagValues } from './utils/cliArgs.js'
import { safeParseJSON } from './utils/json.js'
import { errorMessage } from './utils/errors.js'
import { logError } from './utils/log.js'
import { setParentManagedSettings } from './utils/settings/managedSettingsRuntime.js'
import { SettingsSchema } from './utils/settings/types.js'

export function parseParentManagedSettingsFlag(
  input: string,
  exit: (code: number) => never,
): void {
  try {
    const parsed = safeParseJSON(input, false)
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      const message = `Error: --managed-settings ignored: invalid JSON object\n`
      logError(new Error(message))
      process.stderr.write(message)
      exit(1)
    }
    const result = SettingsSchema().safeParse(parsed)
    if (!result.success) {
      const message = `Error: --managed-settings ignored: invalid managed settings object\n`
      logError(new Error(message))
      process.stderr.write(message)
      exit(1)
    }
    setParentManagedSettings(result.data)
  } catch (error) {
    if (error instanceof Error && error.message === 'process.exit(1)') throw error
    const message = `Error processing --managed-settings: ${errorMessage(error)}\n`
    logError(error)
    process.stderr.write(message)
    exit(1)
  }
}

/**
 * Install parent policy before entrypoint fast paths can execute hooks or other
 * side effects. Validate every occurrence so an invalid overwritten value
 * cannot bypass validation; Commander's effective value is the last one.
 */
export function installParentManagedSettingsFromArgv(
  argv: string[] = process.argv,
  exit: (code: number) => never = code => process.exit(code),
): void {
  for (const input of eagerParseCliFlagValues('--managed-settings', argv)) {
    parseParentManagedSettingsFlag(input, exit)
  }
}

/**
 * Remove managed-settings options from SSH's local argv and return them in a
 * form suitable for remote forwarding. Every occurrence is preserved so the
 * remote applies the same last-value-wins policy as the local parent.
 */
export function extractParentManagedSettingsFlags(argv: string[]): string[] {
  const forwarded: string[] = []
  for (let i = 0; i < argv.length; ) {
    const arg = argv[i]
    if (arg === '--') break
    if (arg === '--managed-settings') {
      forwarded.push('--managed-settings', argv[i + 1] ?? '')
      argv.splice(i, 2)
      continue
    }
    if (arg?.startsWith('--managed-settings=')) {
      forwarded.push(
        '--managed-settings',
        arg.slice('--managed-settings='.length),
      )
      argv.splice(i, 1)
      continue
    }
    i++
  }
  return forwarded
}
