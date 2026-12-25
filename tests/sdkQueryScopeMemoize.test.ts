import { expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createSdkQuery } from '../src/utils/sdkQuery.ts'
import { loadAllPluginsCacheOnly } from '../src/utils/plugins/pluginLoader.ts'
import { registerCleanup } from '../src/utils/cleanupRegistry.ts'
import {
  getQueryScope,
  setQueryScopeMemoizedValue,
} from '../src/utils/sdkQueryScope.ts'

const managedEnvActual = await import('../src/utils/managedEnv.ts?actual')

test('evicts owner-keyed memoize entries on final query cleanup', async () => {
  const home = await mkdtemp(join('/tmp', 'sdk-query-scope-memoize-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  const baselineSize = loadAllPluginsCacheOnly.cache.size
  const query = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [], persistSession: false },
  })
  try {
    await query.getSettings()
    // Explicit reload also exercises loadAllPlugins()'s manual warm of the
    // cache-only memoize, not just resolver-populated entries.
    await query.reloadPlugins()
    expect(loadAllPluginsCacheOnly.cache.size).toBeGreaterThan(baselineSize)
    await query.return(undefined)
    expect(loadAllPluginsCacheOnly.cache.size).toBe(baselineSize)
  } finally {
    await query.return(undefined).catch(() => {})
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    await rm(home, { recursive: true, force: true })
  }
})

test('keeps one immutable owner scope through cleanup retry and evicts only at final success', async () => {
  let restoreCalls = 0
  mock.module('../src/utils/managedEnv.ts', () => ({
    ...managedEnvActual,
    releaseSettingsEnvironment: (hostNetworkState?: unknown) => {
      if (hostNetworkState !== undefined) {
        restoreCalls++
        if (restoreCalls === 1) throw new Error('environment retry required')
      }
      return managedEnvActual.releaseSettingsEnvironment(
        hostNetworkState as Parameters<typeof managedEnvActual.releaseSettingsEnvironment>[0],
      )
    },
  }))
  const { createSdkQuery: createRetryQuery } = await import(
    '../src/utils/sdkQuery.ts?scope-cleanup-retry'
  )
  const home = await mkdtemp(join('/tmp', 'sdk-query-scope-retry-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  const cache = loadAllPluginsCacheOnly.cache
  setQueryScopeMemoizedValue(cache, 'host-policy', Promise.resolve('host'))
  const hostBaselineSize = cache.size
  const scopeIds: number[] = []
  const scopeStores: Array<Map<symbol, unknown>> = []
  let handlerCalls = 0
  const first = createRetryQuery({
    prompt: (async function* () {})(),
    options: {
      tools: [],
      managedSettings: { permissions: { deny: ['Read(.a)'] } },
      persistSession: false,
    },
    session: { id: 'scope-retry-first' },
    initialMessages: {
      then(onFulfilled: (messages: never[]) => unknown) {
        registerCleanup(async () => {
          handlerCalls++
          const scope = getQueryScope()
          scopeIds.push(scope.id)
          scopeStores.push(scope.stores)
          setQueryScopeMemoizedValue(
            cache,
            `retry-entry-${handlerCalls}`,
            Promise.resolve(handlerCalls),
          )
          if (handlerCalls === 1) throw new Error('registry retry required')
        })
        return onFulfilled([])
      },
    } as never,
  })
  const second = createRetryQuery({
    prompt: (async function* () {})(),
    options: {
      tools: [],
      managedSettings: { permissions: { deny: ['Read(.a)'] } },
      persistSession: false,
    },
    session: { id: 'scope-retry-second' },
    initialMessages: {
      then(onFulfilled: (messages: never[]) => unknown) {
        setQueryScopeMemoizedValue(
          cache,
          'other-owner-policy',
          Promise.resolve('other-owner'),
        )
        return onFulfilled([])
      },
    } as never,
  })
  try {
    await first.getSettings()
    await expect(first.return(undefined)).rejects.toThrow('registry retry required')
    expect(restoreCalls).toBe(1)
    expect(scopeIds).toHaveLength(1)

    // Initialize a surviving owner only after the final-environment failure;
    // its cache must survive the failed query's subsequent cleanup retry.
    await second.getSettings()

    await first.return(undefined)
    expect(scopeIds).toHaveLength(2)
    expect(scopeIds[1]).toBe(scopeIds[0])
    expect(scopeStores[1]).toBe(scopeStores[0])
    expect(cache.has('host-policy')).toBe(true)
    expect(cache.has('other-owner-policy')).toBe(true)
    expect(cache.has('retry-entry-1')).toBe(false)
    expect(cache.has('retry-entry-2')).toBe(false)
    // The surviving owner has both its normal numeric plugin entry and the
    // explicit other-owner-policy entry; the failed owner contributed none.
    expect(cache.size).toBe(hostBaselineSize + 2)

    await second.return(undefined)
    expect(cache.has('host-policy')).toBe(true)
    expect(cache.has('other-owner-policy')).toBe(false)
    expect(cache.size).toBe(hostBaselineSize)
  } finally {
    await second.return(undefined).catch(() => {})
    await first.return(undefined).catch(() => {})
    cache.delete('host-policy')
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    await rm(home, { recursive: true, force: true })
    mock.module('../src/utils/managedEnv.ts', () => managedEnvActual)
  }
})
