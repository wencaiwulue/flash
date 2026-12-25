import { expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'fs/promises'
import { join } from 'path'
import { registerCleanup } from '../src/utils/cleanupRegistry.ts'

test('cleanup retry never replays global handlers for another surviving query', async () => {
  let acquisitions = 0
  let releaseAttempts = 0
  mock.module('../src/utils/managedParentScope.ts', () => ({
    acquireManagedParentScope: () => {
      acquisitions++
      const shouldFail = acquisitions === 2
      return {
        parent: undefined,
        getParent: () => undefined,
        withParent: async <T>(read: () => T | Promise<T>): Promise<T> => read(),
        withParentForCleanup: async <T>(read: () => T | Promise<T>): Promise<T> => read(),
        markRunning: () => {},
        markIdle: () => {},
        release: () => {
          if (!shouldFail) return
          releaseAttempts++
          if (releaseAttempts === 1) throw new Error('parent release failed')
        },
      }
    },
    resetManagedParentScopesForTests: () => {},
  }))
  const { createSdkQuery } = await import('../src/utils/sdkQuery.ts?cleanup-global-owner')
  let globalCleanupCalls = 0
  const unregister = registerCleanup(async () => {
    globalCleanupCalls++
  })
  const home = await mkdtemp(join('/tmp', 'sdk-query-global-owner-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  const first = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [] },
  })
  const second = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [] },
  })
  try {
    await first.getSettings()
    await second.getSettings()
    await expect(second.return(undefined)).rejects.toThrow('parent release failed')
    await second.return(undefined)
    expect(globalCleanupCalls).toBe(0)
    await first.return(undefined)
    expect(globalCleanupCalls).toBe(1)
  } finally {
    await second.return(undefined).catch(() => {})
    await first.return(undefined).catch(() => {})
    unregister()
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    await rm(home, { recursive: true, force: true })
  }
})
