import { expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'fs/promises'
import { join } from 'path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

// Import actual modules with ?actual suffix first
const cleanupRegistryActual = await import('../src/utils/cleanupRegistry.ts?actual')
const sessionStorageActual = await import('../src/utils/sessionStorage.ts?actual')
const managedParentScopeActual = await import('../src/utils/managedParentScope.ts?actual')
const managedEnvActual = await import('../src/utils/managedEnv.ts?actual')
const commandsActual = await import('../src/commands.ts?actual')
const bootstrapStateActual = await import('../src/bootstrap/state.ts?actual')
const bootstrapState = await import('../src/bootstrap/state.ts')

test('query.return runs cleanup and session flush exactly once', async () => {
  const calls: string[] = []

  // Set up mocks
  mock.module('../src/utils/cleanupRegistry.ts', () => ({
    ...cleanupRegistryActual,
    runCleanupFunctions: async () => {
      calls.push('cleanup')
    },
  }))
  mock.module('../src/utils/sessionStorage.ts', () => ({
    ...sessionStorageActual,
    flushSessionStorage: async () => {
      calls.push('flush')
    },
  }))

  // Now import the module under test
  const { createSdkQuery } = await import('../src/utils/sdkQuery.ts')
  const home = await mkdtemp(join('/tmp', 'sdk-query-lifecycle-'))
  try {
    process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
    process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
    const query = createSdkQuery({
      prompt: (async function* () {})(),
      options: { tools: [] },
    })
    // Initialize the query by calling one of its methods
    await query.getSettings()
    await query.return(undefined)
    await query.return(undefined)
    expect(calls).toEqual(['cleanup', 'flush'])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('parent release failure still restores environment and persistence and can retry', async () => {
  let parentReleaseCalls = 0
  mock.module('../src/utils/managedParentScope.ts', () => ({
    acquireManagedParentScope: () => ({
      parent: undefined,
      getParent: () => undefined,
      withParent: async <T>(read: () => T | Promise<T>): Promise<T> => read(),
      markRunning: () => {},
      markIdle: () => {},
      release: () => {
        parentReleaseCalls++
        if (parentReleaseCalls === 1) {
          throw new Error('parent release failed')
        }
      },
    }),
    resetManagedParentScopesForTests: () => {},
  }))
  const { createSdkQuery } = await import('../src/utils/sdkQuery.ts?parent-release-failure')
  const home = await mkdtemp(join('/tmp', 'sdk-query-parent-release-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  const previousEnv = process.env.SDK_QUERY_CLEANUP_ENV
  const previousDisabled = bootstrapState.isSessionPersistenceDisabled()
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  process.env.SDK_QUERY_CLEANUP_ENV = 'host'
  bootstrapState.setSessionPersistenceDisabled(false)
  const query = createSdkQuery({
    prompt: (async function* () {})(),
    options: {
      tools: [],
      managedSettings: { permissions: { deny: ['Read(.a)'] } },
      persistSession: false,
      env: { SDK_QUERY_CLEANUP_ENV: 'query' },
    },
  })
  try {
    await query.getSettings()
    expect(process.env.SDK_QUERY_CLEANUP_ENV).toBe('query')
    expect(bootstrapState.isSessionPersistenceDisabled()).toBe(true)
    await expect(query.return(undefined)).rejects.toThrow('parent release failed')
    expect(process.env.SDK_QUERY_CLEANUP_ENV).toBe('host')
    expect(bootstrapState.isSessionPersistenceDisabled()).toBe(false)
    await query.return(undefined)
    expect(parentReleaseCalls).toBe(2)
  } finally {
    await query.return(undefined).catch(() => {})
    bootstrapState.setSessionPersistenceDisabled(previousDisabled)
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    if (previousEnv === undefined) delete process.env.SDK_QUERY_CLEANUP_ENV
    else process.env.SDK_QUERY_CLEANUP_ENV = previousEnv
    await rm(home, { recursive: true, force: true })
    mock.module('../src/utils/managedParentScope.ts', () => managedParentScopeActual)
  }
})

test('markRunning rejection automatically cleans up every query resource', async () => {
  let markRunningCalls = 0
  let parentReleaseCalls = 0
  let hookReleaseCalls = 0
  let mcpCloseCalls = 0
  mock.module('../src/utils/managedParentScope.ts', () => ({
    acquireManagedParentScope: () => ({
      parent: undefined,
      getParent: () => undefined,
      withParent: async <T>(read: () => T | Promise<T>): Promise<T> => read(),
      markRunning: () => {
        markRunningCalls++
        if (markRunningCalls === 2) throw new Error('mark running failed')
      },
      markIdle: () => {},
      release: () => {
        parentReleaseCalls++
      },
    }),
    resetManagedParentScopesForTests: () => {},
  }))
  mock.module('../src/bootstrap/state.ts', () => ({
    ...bootstrapStateActual,
    registerHookCallbacks: (
      hooks: Parameters<typeof bootstrapStateActual.registerHookCallbacks>[0],
    ) => {
      const release = bootstrapStateActual.registerHookCallbacks(hooks)
      return () => {
        hookReleaseCalls++
        release()
      }
    },
  }))
  const { createSdkQuery } = await import('../src/utils/sdkQuery.ts?mark-running-rejection')
  const mcpServer = new McpServer(
    { name: 'cleanup-test', version: '1.0.0' },
    { capabilities: { tools: {} } },
  )
  const closeMcpServer = mcpServer.close.bind(mcpServer)
  mcpServer.close = async () => {
    mcpCloseCalls++
    await closeMcpServer()
  }
  const home = await mkdtemp(join('/tmp', 'sdk-query-mark-running-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  const previousEnv = process.env.SDK_QUERY_CLEANUP_ENV
  const previousDisabled = bootstrapState.isSessionPersistenceDisabled()
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  process.env.SDK_QUERY_CLEANUP_ENV = 'host'
  bootstrapState.setSessionPersistenceDisabled(false)
  const query = createSdkQuery({
    prompt: (async function* () {})(),
    options: {
      tools: [],
      managedSettings: { permissions: { deny: ['Read(.a)'] } },
      persistSession: false,
      env: { SDK_QUERY_CLEANUP_ENV: 'query' },
      hooks: { PreToolUse: [{ hooks: [async () => ({})] }] },
      mcpServers: {
        cleanup: { type: 'sdk', name: 'cleanup', instance: mcpServer },
      },
    },
  })
  try {
    await query.getSettings()
    expect(process.env.SDK_QUERY_CLEANUP_ENV).toBe('query')
    expect(bootstrapState.isSessionPersistenceDisabled()).toBe(true)
    expect(mcpCloseCalls).toBe(0)
    await expect(query.next()).rejects.toThrow('mark running failed')
    expect(process.env.SDK_QUERY_CLEANUP_ENV).toBe('host')
    expect(bootstrapState.isSessionPersistenceDisabled()).toBe(false)
    expect(parentReleaseCalls).toBe(1)
    expect(hookReleaseCalls).toBe(1)
    expect(mcpCloseCalls).toBe(1)
    await query.return(undefined)
    expect(parentReleaseCalls).toBe(1)
    expect(hookReleaseCalls).toBe(1)
    expect(mcpCloseCalls).toBe(1)
  } finally {
    await query.return(undefined).catch(() => {})
    bootstrapState.setSessionPersistenceDisabled(previousDisabled)
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    if (previousEnv === undefined) delete process.env.SDK_QUERY_CLEANUP_ENV
    else process.env.SDK_QUERY_CLEANUP_ENV = previousEnv
    await rm(home, { recursive: true, force: true })
    mock.module('../src/utils/managedParentScope.ts', () => managedParentScopeActual)
    mock.module('../src/bootstrap/state.ts', () => bootstrapStateActual)
  }
})

test('setup failure surfaces and retries release errors without repeating successful releases', async () => {
  let parentReleaseCalls = 0
  let parentReleaseShouldFail = true
  let setupShouldFail = true
  mock.module('../src/utils/managedParentScope.ts', () => ({
    acquireManagedParentScope: () => ({
      parent: undefined,
      getParent: () => undefined,
      withParent: async <T>(read: () => T | Promise<T>): Promise<T> => read(),
      markRunning: () => {},
      markIdle: () => {},
      release: () => {
        parentReleaseCalls++
        if (parentReleaseShouldFail) {
          throw new Error('parent release failed')
        }
      },
    }),
    resetManagedParentScopesForTests: () => {},
  }))
  mock.module('../src/commands.ts', () => ({
    ...commandsActual,
    getCommands: async (cwd: string) => {
      if (setupShouldFail) throw new Error('setup failed')
      return commandsActual.getCommands(cwd)
    },
  }))
  const { createSdkQuery } = await import('../src/utils/sdkQuery.ts?setup-and-release-failure')
  const home = await mkdtemp(join('/tmp', 'sdk-query-setup-release-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  const previousEnv = process.env.SDK_QUERY_CLEANUP_ENV
  const previousDisabled = bootstrapState.isSessionPersistenceDisabled()
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  process.env.SDK_QUERY_CLEANUP_ENV = 'host'
  bootstrapState.setSessionPersistenceDisabled(false)
  const query = createSdkQuery({
    prompt: (async function* () {})(),
    options: {
      tools: [],
      managedSettings: { permissions: { deny: ['Read(.a)'] } },
      persistSession: false,
      env: { SDK_QUERY_CLEANUP_ENV: 'query' },
    },
  })
  try {
    await expect(query.getSettings()).rejects.toThrow('setup failed')
    await expect(query.return(undefined)).rejects.toThrow('parent release failed')
    const callsAfterFirstReturn = parentReleaseCalls
    expect(process.env.SDK_QUERY_CLEANUP_ENV).toBe('host')
    expect(bootstrapState.isSessionPersistenceDisabled()).toBe(false)
    await expect(query.return(undefined)).rejects.toThrow('parent release failed')
    expect(parentReleaseCalls).toBe(callsAfterFirstReturn + 1)
    parentReleaseShouldFail = false
    await expect(query.return(undefined)).rejects.toThrow('setup failed')
    const callsAfterSuccessfulRelease = parentReleaseCalls
    await expect(query.return(undefined)).rejects.toThrow('setup failed')
    expect(parentReleaseCalls).toBe(callsAfterSuccessfulRelease)
  } finally {
    setupShouldFail = false
    await query.return(undefined).catch(() => {})
    bootstrapState.setSessionPersistenceDisabled(previousDisabled)
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    if (previousEnv === undefined) delete process.env.SDK_QUERY_CLEANUP_ENV
    else process.env.SDK_QUERY_CLEANUP_ENV = previousEnv
    await rm(home, { recursive: true, force: true })
    mock.module('../src/utils/managedParentScope.ts', () => managedParentScopeActual)
    mock.module('../src/commands.ts', () => commandsActual)
  }
})

test('environment restoration failure does not skip persistence or block retry', async () => {
  let restoreCalls = 0
  mock.module('../src/utils/managedEnv.ts', () => ({
    ...managedEnvActual,
    releaseSettingsEnvironment: (hostNetworkState?: unknown) => {
      if (hostNetworkState !== undefined) {
        restoreCalls++
        if (restoreCalls === 1) {
          throw new Error('environment restore failed')
        }
      }
      return managedEnvActual.releaseSettingsEnvironment(
        hostNetworkState as Parameters<typeof managedEnvActual.releaseSettingsEnvironment>[0],
      )
    },
  }))
  const { createSdkQuery } = await import('../src/utils/sdkQuery.ts?environment-restore-failure')
  const home = await mkdtemp(join('/tmp', 'sdk-query-env-release-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  const previousDisabled = bootstrapState.isSessionPersistenceDisabled()
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  bootstrapState.setSessionPersistenceDisabled(false)
  const query = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [], persistSession: false },
  })
  try {
    await query.getSettings()
    expect(bootstrapState.isSessionPersistenceDisabled()).toBe(true)
    await expect(query.return(undefined)).rejects.toThrow('environment restore failed')
    expect(restoreCalls).toBe(1)
    expect(bootstrapState.isSessionPersistenceDisabled()).toBe(false)
    await query.return(undefined)
    expect(restoreCalls).toBe(2)
  } finally {
    await query.return(undefined).catch(() => {})
    bootstrapState.setSessionPersistenceDisabled(previousDisabled)
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    await rm(home, { recursive: true, force: true })
  }
})
