import { expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'

await import('../src/utils/sdkQuery.ts')

const managedParentScopeActual = await import('../src/utils/managedParentScope.ts?actual')
const queryEngineActual = await import('../src/QueryEngine.ts?actual')

test('preserves the run error object over finally cleanup failure and retries cleanup', async () => {
  const runBoom = new Error('run primary boom')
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
  mock.module('../src/QueryEngine.ts', () => ({
    ...queryEngineActual,
    ask: async function* () {
      throw runBoom
    },
  }))
  const { createSdkQuery } = await import('../src/utils/sdkQuery.ts?primary-run-error')
  const home = await mkdtemp(join('/tmp', 'sdk-query-primary-run-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  const query = createSdkQuery({
    prompt: 'trigger run',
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
    expect(caught).toBe(runBoom)
    expect(releaseCalls).toBe(1)

    releaseShouldFail = false
    await query.return(undefined)
    expect(releaseCalls).toBeGreaterThan(1)
  } finally {
    releaseShouldFail = false
    await query.return(undefined).catch(() => {})
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    await rm(home, { recursive: true, force: true })
    mock.module('../src/QueryEngine.ts', () => queryEngineActual)
    mock.module('../src/utils/managedParentScope.ts', () => managedParentScopeActual)
  }
})
