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
    const parsed = safeParseJSON(input)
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
    logError(new Error(message))
    process.stderr.write(message)
    exit(1)
  }
}
