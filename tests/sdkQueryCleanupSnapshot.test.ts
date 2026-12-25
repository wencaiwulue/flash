import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'fs/promises'
import { join } from 'path'
import { registerCleanup } from '../src/utils/cleanupRegistry.ts'
import {
  acquireManagedParentScope,
  createSdkQuery,
} from '../src/utils/sdkQuery.ts'
import { getParentManagedSettings } from '../src/utils/settings/managedSettingsRuntime.ts'

test('query and final global cleanup handlers run in the cleaned query snapshot', async () => {
  const parentA = { permissions: { deny: ['Read(.a)'] } }
  const parentB = { permissions: { deny: ['Read(.b)'] } }
  const handlerParents: Array<string | undefined> = []
  const home = await mkdtemp(join('/tmp', 'sdk-query-cleanup-parent-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  const query = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [], managedSettings: parentB },
    session: { id: 'cleanup-parent-test' },
    initialMessages: {
      then(onFulfilled: (messages: never[]) => unknown) {
        registerCleanup(async () => {
          handlerParents.push(
            getParentManagedSettings()?.permissions?.deny?.[0],
          )
        })
        return onFulfilled([])
      },
    } as never,
  })
  const unregisterGlobal = registerCleanup(async () => {
    handlerParents.push(getParentManagedSettings()?.permissions?.deny?.[0])
  })
  let hostOwner: ReturnType<typeof acquireManagedParentScope> | undefined
  try {
    await query.getSettings()
    hostOwner = acquireManagedParentScope(parentA)
    await query.return(undefined)
    expect(handlerParents).toEqual(['Read(.b)', 'Read(.b)'])
  } finally {
    await query.return(undefined).catch(() => {})
    hostOwner?.release()
    unregisterGlobal()
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    await rm(home, { recursive: true, force: true })
  }
})
