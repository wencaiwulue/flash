// Settings registers the managed-file loader with managedSettingsRuntime.
// Initialize it first so this module is also safe as the CLI's earliest import.
import './utils/settings/settings.js'
import { extractEagerCliFlagValues } from './utils/cliArgs.js'
import { safeParseJSON } from './utils/json.js'
import { errorMessage } from './utils/errors.js'
import { logError } from './utils/log.js'
import { setParentManagedSettings } from './utils/settings/managedSettingsRuntime.js'
import { SettingsSchema, type SettingsJson } from './utils/settings/types.js'

function handleParentManagedSettingsError(
  error: unknown,
  exit: (code: number) => never,
): never {
  if (error instanceof Error && error.message === 'process.exit(1)') throw error
  const message = `Error processing --managed-settings: ${errorMessage(error)}\n`
  logError(error)
  process.stderr.write(message)
  exit(1)
}

function parseParentManagedSettingsValue(
  input: string,
  exit: (code: number) => never,
): SettingsJson {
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
    return result.data
  } catch (error) {
    return handleParentManagedSettingsError(error, exit)
  }
}

function installParsedParentManagedSettings(
  settings: SettingsJson,
  exit: (code: number) => never,
): void {
  try {
    setParentManagedSettings(settings)
  } catch (error) {
    handleParentManagedSettingsError(error, exit)
  }
}

export function parseParentManagedSettingsFlag(
  input: string,
  exit: (code: number) => never,
): void {
  installParsedParentManagedSettings(
    parseParentManagedSettingsValue(input, exit),
    exit,
  )
}

/**
 * Validate every occurrence so an invalid overwritten value cannot bypass
 * validation, but reset the settings cache only for Commander's effective
 * last value. Each JSON occurrence is parsed exactly once.
 */
export function installParentManagedSettingsFromArgv(
  argv: string[] = process.argv,
  exit: (code: number) => never = code => process.exit(code),
): void {
  const { values } = extractEagerCliFlagValues('--managed-settings', argv)
  let effective: SettingsJson | undefined
  for (const input of values) {
    effective = parseParentManagedSettingsValue(input, exit)
  }
  if (effective !== undefined) {
    installParsedParentManagedSettings(effective, exit)
  }
}

/**
 * Remove managed-settings options from SSH's local argv in linear time and
 * forward only the effective last value. The local entrypoint has already
 * validated every occurrence, so remote last-value semantics are unchanged.
 */
export function extractParentManagedSettingsFlags(argv: string[]): string[] {
  const { values, remaining } = extractEagerCliFlagValues(
    '--managed-settings',
    argv,
  )
  for (let i = 0; i < remaining.length; i++) argv[i] = remaining[i]!
  argv.length = remaining.length
  const effective = values.at(-1)
  return effective === undefined
    ? []
    : ['--managed-settings', effective]
}
