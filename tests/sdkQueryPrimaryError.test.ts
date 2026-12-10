import { expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'

// Load the production dependency graph before ?actual modules to avoid the
// known commands/QueryEngine ESM initialization-order cycle.
await import('../src/utils/sdkQuery.ts')

const commandsActual = await import('../src/commands.ts?actual')
const managedParentScopeActual = await import('../src/utils/managedParentScope.ts?actual')

test('preserves the initialize error object and retries failed cleanup', async () => {
  const setupBoom = new Error('setup primary boom')
  let releaseShouldFail = true
  let releaseCalls = 0
  mock.module('../src/utils/managedParentScope.ts', () => ({
    acquireManagedParentScope: () => ({
      parent: undefined,
      getParent: () => undefined,
      withParent: async <T>(read: () => T | Promise<T>): Promise<T> => read(),
      withParentForCleanup: async <T>(read: () => T | Promise<T>): Promise<T> => read(),
      markRunning: () => {},
      markIdle: () => {},
      release: () => {
        releaseCalls++
        if (releaseShouldFail) throw new Error('cleanup secondary boom')
      },
    }),
    resetManagedParentScopesForTests: () => {},
  }))
  mock.module('../src/commands.ts', () => ({
    ...commandsActual,
    getCommands: async () => {
      throw setupBoom
    },
  }))
  const { createSdkQuery } = await import('../src/utils/sdkQuery.ts?primary-setup-error')
  const home = await mkdtemp(join('/tmp', 'sdk-query-primary-setup-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  const query = createSdkQuery({
    prompt: 'trigger setup',
    options: {
      tools: [],
      managedSettings: { permissions: { deny: ['Read(.a)'] } },
      persistSession: false,
    },
  })
  try {
    let caught: unknown
    try {
      await query.next()
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(setupBoom)
    expect(releaseCalls).toBe(1)

    releaseShouldFail = false
    await expect(query.return(undefined)).rejects.toBe(setupBoom)
    expect(releaseCalls).toBeGreaterThan(1)
  } finally {
    releaseShouldFail = false
    await query.return(undefined).catch(() => {})
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    await rm(home, { recursive: true, force: true })
    mock.module('../src/commands.ts', () => commandsActual)
    mock.module('../src/utils/managedParentScope.ts', () => managedParentScopeActual)
  }
})
