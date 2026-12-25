import { expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'fs/promises'
import { join } from 'path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { RemoteControlHandle } from '../src/entrypoints/agentSdkTypes.ts'

// Import actual modules with ?actual suffix first
const cleanupRegistryActual = await import('../src/utils/cleanupRegistry.ts?actual')
const sessionStorageActual = await import('../src/utils/sessionStorage.ts?actual')
const managedParentScopeActual = await import('../src/utils/managedParentScope.ts?actual')
const managedEnvActual = await import('../src/utils/managedEnv.ts?actual')
const commandsActual = await import('../src/commands.ts?actual')
const bootstrapStateActual = await import('../src/bootstrap/state.ts?actual')
const bootstrapState = await import('../src/bootstrap/state.ts')

function createRemoteHandle(teardown: () => Promise<void> = async () => {}): RemoteControlHandle {
  return {
    sessionUrl: 'https://example.invalid/session',
    environmentId: 'env-test',
    bridgeSessionId: 'bridge-test',
    write: () => {},
    sendResult: () => {},
    sendControlRequest: () => {},
    sendControlResponse: () => {},
    sendControlCancelRequest: () => {},
    inboundPrompts: async function* () {},
    controlRequests: async function* () {},
    permissionResponses: async function* () {},
    onStateChange: () => {},
    teardown,
  }
}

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
      withParentForCleanup: async <T>(read: () => T | Promise<T>): Promise<T> => read(),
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
      withParentForCleanup: async <T>(read: () => T | Promise<T>): Promise<T> => read(),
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
      withParentForCleanup: async <T>(read: () => T | Promise<T>): Promise<T> => read(),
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

test('remote controller stop does not wait on its own query cleanup', async () => {
  const { createSdkQuery } = await import('../src/utils/sdkQuery.ts?remote-stop-self-wait')
  const home = await mkdtemp(join('/tmp', 'sdk-query-remote-stop-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  let finishPrompt!: () => void
  const query = createSdkQuery({
    prompt: (async function* () {
      await new Promise<void>(resolve => {
        finishPrompt = resolve
      })
    })(),
    options: { tools: [] },
    organizationUUID: 'org-test',
    remoteControlFactory: async () => createRemoteHandle(),
  })
  let returning: Promise<unknown> | undefined
  try {
    await query.getSettings()
    await query.enableRemoteControl(true)
    returning = query.return(undefined)
    await Promise.race([
      returning,
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('remote stop self-wait')), 100)
      }),
    ])
  } finally {
    finishPrompt()
    void returning?.catch(() => {})
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    await rm(home, { recursive: true, force: true })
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

test('quiesces in-flight remote setup and tears down a late handle', async () => {
  const { createSdkQuery } = await import('../src/utils/sdkQuery.ts?remote-in-flight-close')
  const home = await mkdtemp(join('/tmp', 'sdk-query-remote-flight-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  let teardownCalls = 0
  let markFactoryStarted!: () => void
  const factoryStarted = new Promise<void>(resolve => {
    markFactoryStarted = resolve
  })
  let finishFactory!: () => void
  const factoryGate = new Promise<void>(resolve => {
    finishFactory = resolve
  })
  const query = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [] },
    organizationUUID: 'org-test',
    remoteControlFactory: async () => {
      markFactoryStarted()
      await factoryGate
      return createRemoteHandle(async () => {
        teardownCalls++
      })
    },
  })
  let returning: Promise<unknown> | undefined
  try {
    await query.getSettings()
    const enabling = query.enableRemoteControl(true)
    await factoryStarted
    returning = query.return(undefined)
    finishFactory()
    await expect(enabling).rejects.toThrow('SDK query is closed')
    await returning
    expect(teardownCalls).toBe(1)
  } finally {
    finishFactory()
    void returning?.catch(() => {})
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    await rm(home, { recursive: true, force: true })
  }
})

test('quiesces in-flight MCP setup and closes the late client', async () => {
  const { createSdkQuery } = await import('../src/utils/sdkQuery.ts?mcp-in-flight-close')
  const mcpServer = new McpServer(
    { name: 'late-client', version: '1.0.0' },
    { capabilities: { tools: {} } },
  )
  let closeCalls = 0
  const closeServer = mcpServer.close.bind(mcpServer)
  mcpServer.close = async () => {
    closeCalls++
    await closeServer()
  }
  let markConnectStarted!: () => void
  const connectStarted = new Promise<void>(resolve => {
    markConnectStarted = resolve
  })
  let finishConnect!: () => void
  const connectGate = new Promise<void>(resolve => {
    finishConnect = resolve
  })
  const connectServer = mcpServer.connect.bind(mcpServer)
  mcpServer.connect = async transport => {
    markConnectStarted()
    await connectGate
    return connectServer(transport)
  }
  const home = await mkdtemp(join('/tmp', 'sdk-query-mcp-flight-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  const query = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [] },
  })
  let returning: Promise<unknown> | undefined
  try {
    await query.getSettings()
    const setting = query.setMcpServers({
      late: { type: 'sdk', name: 'late', instance: mcpServer },
    })
    await connectStarted
    returning = query.return(undefined)
    finishConnect()
    await expect(setting).rejects.toThrow('SDK query is closed')
    await returning
    expect(closeCalls).toBe(1)
  } finally {
    finishConnect()
    void returning?.catch(() => {})
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    await rm(home, { recursive: true, force: true })
  }
})

test('retries failed cleanup stages without skipping or repeating other stages', async () => {
  let registryCalls = 0
  let flushCalls = 0
  mock.module('../src/utils/cleanupRegistry.ts', () => ({
    ...cleanupRegistryActual,
    runCleanupFunctions: async () => {
      registryCalls++
      if (registryCalls === 1) throw new Error('registry cleanup failed')
    },
  }))
  mock.module('../src/utils/sessionStorage.ts', () => ({
    ...sessionStorageActual,
    flushSessionStorage: async () => {
      flushCalls++
    },
  }))
  const { createSdkQuery } = await import('../src/utils/sdkQuery.ts?cleanup-stage-retry')
  const mcpServer = new McpServer(
    { name: 'cleanup-stage', version: '1.0.0' },
    { capabilities: { tools: {} } },
  )
  let closeCalls = 0
  const closeServer = mcpServer.close.bind(mcpServer)
  mcpServer.close = async () => {
    closeCalls++
    await closeServer()
  }
  const home = await mkdtemp(join('/tmp', 'sdk-query-cleanup-stages-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  const query = createSdkQuery({
    prompt: (async function* () {})(),
    options: {
      tools: [],
      mcpServers: {
        stage: { type: 'sdk', name: 'stage', instance: mcpServer },
      },
    },
  })
  try {
    await query.getSettings()
    await expect(query.return(undefined)).rejects.toThrow('registry cleanup failed')
    expect(registryCalls).toBe(1)
    expect(flushCalls).toBe(1)
    expect(closeCalls).toBe(1)
    await query.return(undefined)
    expect(registryCalls).toBe(2)
    expect(flushCalls).toBe(1)
    expect(closeCalls).toBe(1)
  } finally {
    await query.return(undefined).catch(() => {})
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    await rm(home, { recursive: true, force: true })
    mock.module('../src/utils/cleanupRegistry.ts', () => cleanupRegistryActual)
    mock.module('../src/utils/sessionStorage.ts', () => sessionStorageActual)
  }
})

test('stale environment release retry cannot overwrite a newer lease', async () => {
  let restoreCalls = 0
  mock.module('../src/utils/managedEnv.ts', () => ({
    ...managedEnvActual,
    releaseSettingsEnvironment: (hostNetworkState?: unknown) => {
      if (hostNetworkState !== undefined) {
        restoreCalls++
        if (restoreCalls === 1) throw new Error('environment restore failed')
      }
      return managedEnvActual.releaseSettingsEnvironment(
        hostNetworkState as Parameters<typeof managedEnvActual.releaseSettingsEnvironment>[0],
      )
    },
  }))
  const { createSdkQuery } = await import('../src/utils/sdkQuery.ts?stale-environment-retry')
  const home = await mkdtemp(join('/tmp', 'sdk-query-stale-env-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  const previousEnv = process.env.SDK_QUERY_CLEANUP_ENV
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  process.env.SDK_QUERY_CLEANUP_ENV = 'host'
  const first = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [], env: { SDK_QUERY_CLEANUP_ENV: 'old-lease' } },
  })
  const second = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [], env: { SDK_QUERY_CLEANUP_ENV: 'new-lease' } },
  })
  try {
    await first.getSettings()
    await expect(first.return(undefined)).rejects.toThrow('environment restore failed')
    await second.getSettings()
    expect(process.env.SDK_QUERY_CLEANUP_ENV).toBe('new-lease')
    await first.return(undefined)
    expect(process.env.SDK_QUERY_CLEANUP_ENV).toBe('new-lease')
    expect(restoreCalls).toBe(1)
    await second.return(undefined)
  } finally {
    await second.return(undefined).catch(() => {})
    await first.return(undefined).catch(() => {})
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    if (previousEnv === undefined) delete process.env.SDK_QUERY_CLEANUP_ENV
    else process.env.SDK_QUERY_CLEANUP_ENV = previousEnv
    await rm(home, { recursive: true, force: true })
  }
})

test('failed idle takeover preserves the previous environment owner', async () => {
  let takeoverCalls = 0
  mock.module('../src/utils/managedEnv.ts', () => ({
    ...managedEnvActual,
    releaseSettingsEnvironment: (hostNetworkState?: unknown) => {
      if (hostNetworkState === undefined) {
        takeoverCalls++
        if (takeoverCalls === 1) throw new Error('takeover failed')
      }
      return managedEnvActual.releaseSettingsEnvironment(
        hostNetworkState as Parameters<typeof managedEnvActual.releaseSettingsEnvironment>[0],
      )
    },
  }))
  const { createSdkQuery } = await import('../src/utils/sdkQuery.ts?takeover-restoration-failure')
  const home = await mkdtemp(join('/tmp', 'sdk-query-takeover-failure-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  const previousEnv = process.env.SDK_QUERY_CLEANUP_ENV
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  process.env.SDK_QUERY_CLEANUP_ENV = 'host'
  const first = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [], env: { SDK_QUERY_CLEANUP_ENV: 'first' } },
  })
  const second = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [], env: { SDK_QUERY_CLEANUP_ENV: 'second' } },
  })
  const third = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [], env: { SDK_QUERY_CLEANUP_ENV: 'second' } },
  })
  try {
    await first.getSettings()
    await expect(second.getSettings()).rejects.toThrow('takeover failed')
    expect(process.env.SDK_QUERY_CLEANUP_ENV).toBe('first')
    await first.getSettings()
    expect(process.env.SDK_QUERY_CLEANUP_ENV).toBe('first')
    await third.getSettings()
    expect(process.env.SDK_QUERY_CLEANUP_ENV).toBe('second')
  } finally {
    await third.return(undefined).catch(() => {})
    await second.return(undefined).catch(() => {})
    await first.return(undefined).catch(() => {})
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    if (previousEnv === undefined) delete process.env.SDK_QUERY_CLEANUP_ENV
    else process.env.SDK_QUERY_CLEANUP_ENV = previousEnv
    await rm(home, { recursive: true, force: true })
  }
})
