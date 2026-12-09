import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import { randomUUID, type UUID } from 'crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ask } from '../QueryEngine.js'
import { getCommands } from '../commands.js'
import {
  setClientType,
  registerHookCallbacks,
  setCwdState,
  setIsInteractive,
  setOriginalCwd,
  setSessionSource,
  switchSession,
  isSessionPersistenceDisabled,
  setSessionPersistenceDisabled,
} from '../bootstrap/state.js'
import { enableConfigs } from './config.js'
import { getStartupConfigHomeSettings } from './configHomeSettings.js'
import { getGlobalClaudeFile } from './env.js'
import {
  type ClaudeConfigHomeResolution,
  isClaudeConfigHomePinned,
  pinClaudeConfigHome,
  resolveClaudeConfigHome,
  unpinClaudeConfigHome,
} from './envUtils.js'
import {
  isProjectDirectoryNamePinned,
  getProjectDirectoryName,
  pinProjectDirectoryName,
  unpinProjectDirectoryName,
} from './projectDirectoryName.js'
import {
  captureEnvironmentNetworkState,
  type EnvironmentNetworkState,
} from './proxy.js'
import {
  applyConfigEnvironmentVariables,
  applySafeConfigEnvironmentVariables,
  releaseSettingsEnvironment,
} from './managedEnv.js'
import { resetSettingsCache } from './settings/settingsCache.js'
import type {
  InternalOptions,
  InternalQuery,
  McpServerConfig,
  McpSdkServerConfigWithInstance,
} from '../entrypoints/sdk/runtimeTypes.js'
import type {
  HookEvent,
  McpServerStatus,
  PermissionMode,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
} from '../entrypoints/sdk/coreTypes.js'
import type { CanUseToolFn } from '../hooks/useCanUseTool.js'
import type {
  HookCallback as InternalHookCallback,
  HookCallbackMatcher as InternalHookCallbackMatcher,
} from '../types/hooks.js'
import { getMcpToolsCommandsAndResources, fetchToolsForClient } from '../services/mcp/client.js'
import { registerElicitationHandler } from '../services/mcp/elicitationHandler.js'
import type {
  MCPServerConnection,
  ScopedMcpServerConfig,
  ServerResource,
} from '../services/mcp/types.js'
import { getDefaultAppState } from '../state/AppStateStore.js'
import type { AppState } from '../state/AppStateStore.js'
import { assembleToolPool } from '../tools.js'
import { parseAgentsFromJson } from '../tools/AgentTool/loadAgentsDir.js'
import { createFileStateCacheWithSizeLimit } from '../utils/fileStateCache.js'
import { runCleanupFunctions, runWithCleanupScope } from './cleanupRegistry.js'
import { asSessionId } from '../types/ids.js'
import type { Message } from '../types/message.js'
import {
  clearSessionMetadata,
  flushSessionStorage,
  resetSessionFilePointer,
} from './sessionStorage.js'
import { canonicalizePath } from './sessionStoragePortable.js'
import {
  resolveSdkQuerySession,
  validateSdkQuerySessionOptions,
} from './sdkQuerySession.js'
import { FileCheckpointing } from './fileCheckpointing.js'
import { getModelOptions } from './model/modelOptions.js'
import { getMainLoopModel } from './model/model.js'
import {
  applySdkFlagSettings,
  getSdkContextUsage,
  getSdkSettings,
  reloadSdkPlugins,
  stopSdkTask,
} from './sdkControl.js'
import { initializeToolPermissionContext } from './permissions/permissionSetup.js'
import { hasPermissionsToUseTool } from './permissions/permissions.js'
import { getOauthAccountInfo, getClaudeAIOAuthTokens } from './auth.js'
import { getOrganizationUUID } from '../services/oauth/client.js'
import { getOauthConfig } from '../constants/oauth.js'
import { connectDaemonBridge } from '../assistant/daemonBridge.js'
import {
  startSdkRemoteControl,
  type SdkRemoteController,
} from './sdkRemoteControl.js'
import type { ThinkingConfig } from './thinking.js'
import { acquireManagedParentScope } from './managedParentScope.js'

export {
  acquireManagedParentScope,
  resetManagedParentScopesForTests,
} from './managedParentScope.js'

function debug(stage: string): void {
  if (process.env.SDK_DEBUG) console.error(`[sdk-query] ${stage}`)
}

// Session persistence is process-global in QueryEngine. Serialize only its
// configuration (not queries themselves), and reject combinations that cannot
// be represented safely. File checkpointing itself is per-query state.
let activePersistenceLease:
  | {
      persistSession: boolean
      previousDisabled: boolean
      users: number
    }
  | undefined

function acquireSessionPersistence(persistSession: boolean): () => void {
  if (
    activePersistenceLease &&
    activePersistenceLease.persistSession !== persistSession
  ) {
    throw new Error(
      'Concurrent SDK queries with different persistSession options are not supported because session persistence is process-global',
    )
  }

  if (!activePersistenceLease) {
    const previousDisabled = isSessionPersistenceDisabled()
    activePersistenceLease = {
      persistSession,
      previousDisabled,
      users: 0,
    }
    // Checkpoint backups are independent of this flag. In particular, never
    // enable transcript persistence just to make file snapshots available.
    setSessionPersistenceDisabled(previousDisabled || !persistSession)
  }
  activePersistenceLease.users++

  let released = false
  return () => {
    if (released) return
    const lease = activePersistenceLease
    if (!lease || lease.persistSession !== persistSession) {
      released = true
      return
    }
    if (lease.users > 0) lease.users--
    if (lease.users === 0) {
      setSessionPersistenceDisabled(lease.previousDisabled)
      activePersistenceLease = undefined
    }
    // A throwing restoration must remain retryable by the outer cleanup.
    released = true
  }
}

type QueryEnvironmentOwner = {
  id: symbol
  env: Record<string, string | undefined>
  previousEnv: Map<string, string | undefined>
  runtimeSnapshot?: Map<string, string | undefined>
  running: boolean
}

type QueryEnvironmentLease = {
  users: number
  owners: QueryEnvironmentOwner[]
  currentOwnerId: symbol | undefined
  currentEnv: Record<string, string | undefined>
  previousEnv: Map<string, string | undefined>
  networkState: EnvironmentNetworkState
  configPinned: boolean
  projectPinned: boolean
  settingSources: readonly unknown[] | undefined
  cwd: string
  configResolution?: ClaudeConfigHomeResolution
  projectName?: string
  runtimeInitialized: boolean
}

let activeQueryEnvironment: QueryEnvironmentLease | undefined

const CONFIG_SCOPED_ENV_KEYS = [
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_PROJECT_DIR_NAME',
  'CLAUDE_CODE_MANAGED_SETTINGS_PATH',
  'CLAUDE_CODE_CUSTOM_OAUTH_URL',
  'HOME',
  'USERPROFILE',
  'USE_LOCAL_OAUTH',
  'USE_STAGING_OAUTH',
  'USER_TYPE',
  'NODE_ENV',
] as const

function queryEnvironmentKey(key: string): string {
  return process.platform === 'win32' ? key.toUpperCase() : key
}

function environmentValue(
  record: Record<string, string | undefined>,
  key: string,
): string | undefined {
  return Object.entries(record).find(
    ([name]) => queryEnvironmentKey(name) === queryEnvironmentKey(key),
  )?.[1]
}

function sameEnvironmentValues(
  left: Record<string, string | undefined>,
  right: Record<string, string | undefined>,
): boolean {
  const canonical = (record: Record<string, string | undefined>) =>
    Object.fromEntries(
      Object.entries(record).map(([key, value]) => [queryEnvironmentKey(key), value]),
    )
  const canonicalLeft = canonical(left)
  const canonicalRight = canonical(right)
  const keys = new Set([...Object.keys(canonicalLeft), ...Object.keys(canonicalRight)])
  return [...keys].every(key => canonicalLeft[key] === canonicalRight[key])
}

function restoreEnvironmentMap(
  values: Map<string, string | undefined>,
): void {
  for (const [key, value] of values) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

function snapshotEnvironment(): Map<string, string | undefined> {
  return new Map(Object.entries(process.env))
}

function replaceEnvironment(
  snapshot: Map<string, string | undefined>,
): void {
  for (const key of Object.keys(process.env)) {
    if (!snapshot.has(key)) delete process.env[key]
  }
  restoreEnvironmentMap(snapshot)
}

function assertCompatibleQueryEnvironment(
  options: InternalOptions,
  storageCwd: string,
): void {
  const lease = activeQueryEnvironment
  if (!lease) return
  const nextEnv = options.env ?? {}
  const configConflict =
    !lease.runtimeInitialized ||
    lease.cwd !== storageCwd ||
    JSON.stringify(lease.settingSources) !== JSON.stringify(options.settingSources) ||
    CONFIG_SCOPED_ENV_KEYS.some(
      key => environmentValue(lease.currentEnv, key) !== environmentValue(nextEnv, key),
    )
  const executionConflict =
    !sameEnvironmentValues(lease.currentEnv, nextEnv) &&
    lease.owners.some(owner => owner.running)
  if (configConflict || executionConflict) {
    throw new Error(
      'Conflicting SDK query environments: overlapping queries must share config sources and cannot replace a running environment',
    )
  }
}

function acquireQueryEnvironment(
  options: InternalOptions,
  storageCwd: string,
  cleanupScope: symbol,
): {
  lease: QueryEnvironmentLease
  owner: QueryEnvironmentOwner
  release(): void
} {
  const lease = activeQueryEnvironment ?? {
    users: 0,
    owners: [],
    currentOwnerId: undefined,
    currentEnv: { ...(options.env ?? {}) },
    previousEnv: new Map<string, string | undefined>(),
    networkState: captureEnvironmentNetworkState(),
    configPinned: false,
    projectPinned: false,
    settingSources: options.settingSources,
    cwd: storageCwd,
    runtimeInitialized: false,
  }
  const owner: QueryEnvironmentOwner = {
    id: cleanupScope,
    env: { ...(options.env ?? {}) },
    previousEnv: new Map<string, string | undefined>(),
    running: true,
  }
  const previousOwner = lease.owners.at(-1)
  if (previousOwner && !sameEnvironmentValues(lease.currentEnv, owner.env)) {
    // An idle takeover must not inherit either options or settings-only keys
    // from the previous owner. Final host restoration still uses the outer map.
    previousOwner.runtimeSnapshot = snapshotEnvironment()
    restoreEnvironmentMap(previousOwner.previousEnv)
    releaseSettingsEnvironment()
  }
  activeQueryEnvironment = lease
  lease.owners.push(owner)
  lease.users = lease.owners.length
  lease.currentOwnerId = owner.id
  lease.currentEnv = owner.env
  let released = false
  return {
    lease,
    owner,
    release() {
      if (released) return
      lease.owners = lease.owners.filter(candidate => candidate !== owner)
      lease.users = lease.owners.length
      const wasCurrent = lease.currentOwnerId === owner.id

      if (lease.users > 0) {
        if (!wasCurrent) {
          released = true
          return
        }
        const previousOwner = lease.owners.at(-1)!
        if (previousOwner.runtimeSnapshot) {
          replaceEnvironment(previousOwner.runtimeSnapshot)
        } else {
          restoreEnvironmentMap(owner.previousEnv)
        }
        releaseSettingsEnvironment()
        resetSettingsCache()
        applySafeConfigEnvironmentVariables()
        applyConfigEnvironmentVariables()
        lease.currentOwnerId = previousOwner.id
        lease.currentEnv = previousOwner.env
        released = true
        return
      }

      activeQueryEnvironment = undefined
      try {
        // Restore the host before rebuilding process-global network clients.
        restoreEnvironmentMap(lease.previousEnv)
        releaseSettingsEnvironment(lease.networkState)
      } finally {
        if (lease.projectPinned) unpinProjectDirectoryName()
        if (lease.configPinned) unpinClaudeConfigHome()
        resetSettingsCache()
        getGlobalClaudeFile.cache.clear?.()
      }
      // A failed restoration remains retryable; do not latch released first.
      released = true
    },
  }
}

function setLeasedQueryEnv(
  lease: QueryEnvironmentLease,
  owner: QueryEnvironmentOwner,
  key: string,
  value: string | undefined,
): void {
  const identity = queryEnvironmentKey(key)
  if (!lease.previousEnv.has(identity)) {
    lease.previousEnv.set(identity, process.env[key])
  }
  if (!owner.previousEnv.has(identity)) {
    owner.previousEnv.set(identity, process.env[key])
  }
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

export class UserMessageChannel {
  private queue: SDKUserMessage[] = []
  private closed = false
  private error: unknown
  private waiters: Array<{
    resolve: () => void
    reject: (error: unknown) => void
  }> = []

  push(message: SDKUserMessage): void {
    if (this.closed) throw new Error('Cannot stream input after the query closes')
    this.queue.push(message)
    this.notify()
  }

  close(): void {
    this.closed = true
    this.notify()
  }

  fail(error: unknown): void {
    this.error = error
    this.closed = true
    this.notify()
  }

  isClosedAndDrained(): boolean {
    return this.closed && this.queue.length === 0
  }

  private notify(): void {
    const waiters = this.waiters.splice(0)
    for (const waiter of waiters) {
      if (this.error !== undefined) waiter.reject(this.error)
      else waiter.resolve()
    }
  }

  async *iterate(): AsyncGenerator<SDKUserMessage, void> {
    while (true) {
      const message = this.queue.shift()
      if (message) {
        yield message
        continue
      }
      if (this.closed) {
        if (this.error !== undefined) throw this.error
        return
      }
      await new Promise<void>((resolve, reject) => {
        this.waiters.push({ resolve, reject })
      })
    }
  }
}

function toScopedConfigs(
  configs: Record<string, McpServerConfig> | undefined,
): Record<string, ScopedMcpServerConfig> {
  return Object.fromEntries(
    Object.entries(configs ?? {}).map(([name, config]) => [
      name,
      { ...config, scope: 'dynamic' as const } as ScopedMcpServerConfig,
    ]),
  )
}

function hasMcpInstance(
  config: ScopedMcpServerConfig,
): config is ScopedMcpServerConfig & McpSdkServerConfigWithInstance {
  return config.type === 'sdk' && 'instance' in config
}

async function connectMcpConfigs({
  configs,
  onConnection,
  onElicitation,
  setAppState,
}: {
  configs: Record<string, ScopedMcpServerConfig>
  onConnection: Parameters<typeof getMcpToolsCommandsAndResources>[0]
  onElicitation: InternalOptions['onElicitation']
  setAppState: (f: (prevState: AppState) => AppState) => void
}): Promise<void> {
  const processConfigs = Object.fromEntries(
    Object.entries(configs).filter(([, config]) => !hasMcpInstance(config)),
  )
  const inProcessConfigs = Object.entries(configs).filter(([, config]) =>
    hasMcpInstance(config),
  )
  debug(`mcp:args:configs=${Object.keys(configs).join(',')};callback=${typeof onConnection}`)
  debug(`mcp:kinds:${Object.entries(configs).map(([name, config]) => `${name}:${config.type}:${hasMcpInstance(config)}`).join(',')}`)

  await Promise.all([
    getMcpToolsCommandsAndResources(onConnection, processConfigs),
    ...inProcessConfigs.map(async ([name, config]) => {
      if (!hasMcpInstance(config)) return
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair()
      const client = new Client(
        { name: 'claude-code-sdk', version: '1.0.0' },
        { capabilities: { elicitation: {} } },
      )
      const connection: MCPServerConnection = {
        type: 'connected',
        name,
        capabilities: {},
        client,
        config,
        cleanup: async () => {
          await Promise.all([client.close(), config.instance.close()])
        },
      }
      try {
        // Servers may legally elicit from oninitialized. Install the handler
        // before either side starts connecting and exchanging initialization.
        registerElicitationHandler(
          client,
          name,
          setAppState,
          async (params, signal) => {
            // URL elicitation is outside the in-process SDK scope. Form mode
            // follows hooks -> callback -> decline -> result hooks.
            if (params.mode === 'url' || !onElicitation) {
              return { action: 'decline' }
            }
            return onElicitation({ ...params, serverName: name }, { signal })
          },
        )
        await Promise.all([
          client.connect(clientTransport),
          config.instance.connect(serverTransport),
        ])
        connection.capabilities = client.getServerCapabilities() ?? {}
        // This is a new client even when its server name was used by an earlier
        // query. Name-keyed tool wrappers must not retain a closed client.
        fetchToolsForClient.cache.delete(name)
        const tools = await fetchToolsForClient(connection)
        onConnection({ client: connection, tools, commands: [] })
      } catch (error) {
        await connection.cleanup().catch(() => {})
        onConnection({
          client: {
            type: 'failed',
            name,
            config,
            error: error instanceof Error ? error.message : String(error),
          },
          tools: [],
          commands: [],
        })
      }
    }),
  ])
}

async function cleanupClients(clients: MCPServerConnection[]): Promise<void> {
  await Promise.all(
    clients.map(async client => {
      if (client.type === 'connected') {
        await client.cleanup().catch(() => {})
      }
    }),
  )
}

function registerSdkHooks(hooks: InternalOptions['hooks']): () => void {
  if (!hooks) return () => {}
  const registered: Partial<Record<HookEvent, InternalHookCallbackMatcher[]>> = {}
  for (const [event, matchers] of Object.entries(hooks)) {
    registered[event as HookEvent] = matchers.map(matcher => ({
      matcher: matcher.matcher,
      hooks: matcher.hooks.map((callback): InternalHookCallback => ({
        type: 'callback',
        timeout: matcher.timeout,
        callback: (input, toolUseID, signal) =>
          callback(input, toolUseID ?? undefined, {
            signal: signal ?? new AbortController().signal,
          }),
      })),
    }))
  }
  return registerHookCallbacks(registered)
}

function resolveThinkingConfig(
  options: InternalOptions,
): ThinkingConfig | undefined {
  const configured = options.thinkingConfig
  if (configured) {
    if (configured.type === 'enabled') {
      if (typeof configured.budgetTokens !== 'number') {
        throw new Error('thinkingConfig.enabled requires budgetTokens')
      }
      return {
        type: 'enabled',
        budgetTokens: configured.budgetTokens,
      }
    }
    return configured
  }
  if (options.maxThinkingTokens === null) return { type: 'disabled' }
  if (options.maxThinkingTokens !== undefined) {
    return { type: 'enabled', budgetTokens: options.maxThinkingTokens }
  }
  return undefined
}

function toResourceMap(
  resources: ServerResource[] | Record<string, ServerResource[]> | undefined,
  fallback: Record<string, ServerResource[]>,
): Record<string, ServerResource[]> {
  if (!resources) return fallback
  if (!Array.isArray(resources)) return resources
  return Object.fromEntries(resources.map(resource => [resource.uri, [resource]]))
}

function assembleSdkToolPool(
  appState: AppState,
  toolOption: InternalOptions['tools'],
): ReturnType<typeof assembleToolPool> {
  const pool = assembleToolPool(
    appState.toolPermissionContext,
    appState.mcp.tools,
  )
  if (Array.isArray(toolOption) && toolOption.length === 0) {
    return pool.filter(tool => tool.isMcp)
  }
  return pool
}

function toMcpStatus(clients: MCPServerConnection[]): McpServerStatus[] {
  return clients.map(client => ({
    name: client.name,
    status:
      client.type === 'connected'
        ? 'connected'
        : client.type === 'failed'
          ? 'failed'
          : client.type === 'needs-auth'
            ? 'needs-auth'
            : 'pending',
    ...(client.type === 'connected' && client.serverInfo
      ? { serverInfo: client.serverInfo }
      : {}),
  }))
}

export function createSdkQuery({
  prompt,
  options = {},
  initialMessages,
  session,
  remoteControlFactory = connectDaemonBridge,
  organizationUUID,
}: {
  prompt: string | AsyncIterable<SDKUserMessage>
  options?: InternalOptions
  initialMessages?: Message[] | Promise<Message[]>
  session?: { id: string; projectDir?: string | Promise<string | undefined> }
  remoteControlFactory?: typeof connectDaemonBridge
  organizationUUID?: string
}): InternalQuery {
  const abortController = options.abortController ?? new AbortController()
  const queryCleanupScope = Symbol('sdk-query-cleanup')
  const channel = new UserMessageChannel()
  let currentTurnAbortController: AbortController | undefined
  let remoteController: SdkRemoteController | undefined
  let setupPromise: Promise<{
    appState: AppState
    commands: Awaited<ReturnType<typeof getCommands>>
    tools: ReturnType<typeof assembleToolPool>
    thinkingConfig: ThinkingConfig | undefined
    userSpecifiedModel: string | undefined
    readFileCache: ReturnType<typeof createFileStateCacheWithSizeLimit>
    mutableMessages: Parameters<typeof ask>[0]['mutableMessages']
    fileCheckpointing: FileCheckpointing
    releasePersistence: () => void
  }> | undefined

  let releasePersistence: (() => void) | undefined
  let releaseHooks: (() => void) | undefined
  let restoreEnv: (() => void) | undefined
  let environmentOwner: QueryEnvironmentOwner | undefined
  let parentScope: ReturnType<typeof acquireManagedParentScope> | undefined
  let runRequested = false
  let setupAppState: AppState | undefined

  if (typeof prompt === 'string') {
    channel.push({
      type: 'user',
      message: { role: 'user', content: prompt },
      parent_tool_use_id: null,
      session_id: '',
      uuid: randomUUID(),
    })
    channel.close()
  } else {
    void (async () => {
      try {
        for await (const message of prompt) channel.push(message)
        channel.close()
      } catch (error) {
        channel.fail(error)
      }
    })()
  }

  const closeChannelOnExternalAbort = () => channel.close()
  if (abortController.signal.aborted) closeChannelOnExternalAbort()
  else {
    abortController.signal.addEventListener('abort', closeChannelOnExternalAbort, {
      once: true,
    })
  }

  const initialize = () => {
    setupPromise ??= runWithCleanupScope(queryCleanupScope, async () => {
      validateSdkQuerySessionOptions(options)
      const cwd = options.cwd ?? process.cwd()
      const storageCwd = await canonicalizePath(cwd)
      assertCompatibleQueryEnvironment(options, storageCwd)
      setOriginalCwd(storageCwd)
      setCwdState(cwd)
      setIsInteractive(false)
      setClientType('sdk')
      setSessionSource('sdk')

      const environment = acquireQueryEnvironment(
        options,
        storageCwd,
        queryCleanupScope,
      )
      environmentOwner = environment.owner
      restoreEnv = environment.release
      for (const [key, value] of Object.entries(options.env ?? {})) {
        setLeasedQueryEnv(environment.lease, environment.owner,key, value)
      }

      if (!environment.lease.runtimeInitialized) {
        const configHome = resolveClaudeConfigHome(getStartupConfigHomeSettings())
        if (configHome.source === 'user' || configHome.source === 'managed') {
          setLeasedQueryEnv(environment.lease, environment.owner,'CLAUDE_CONFIG_DIR', configHome.path)
          // Discard pre-pass reads so remaining settings and session resolution
          // use the redirected query-owned config home.
          resetSettingsCache()
        }
        const ownsConfigPin = !isClaudeConfigHomePinned()
        pinClaudeConfigHome(configHome)
        environment.lease.configPinned ||= ownsConfigPin
        const ownsProjectPin = !isProjectDirectoryNamePinned()
        pinProjectDirectoryName()
        environment.lease.projectPinned ||= ownsProjectPin
        environment.lease.configResolution = configHome
        environment.lease.projectName = getProjectDirectoryName()
        environment.lease.runtimeInitialized = true
      }

      parentScope = acquireManagedParentScope(options.managedSettings)
      parentScope.markRunning()
      releaseHooks = registerSdkHooks(options.hooks)
      releasePersistence = acquireSessionPersistence(
        options.persistSession !== false,
      )

      let resolvedSession = session
      let resolvedInitialMessages = initialMessages
      if (!resolvedSession) {
        const classicSession = await resolveSdkQuerySession(options, storageCwd)
        resolvedSession = classicSession.session
        resolvedInitialMessages = classicSession.initialMessages
      }
      if (resolvedSession) {
        switchSession(
          asSessionId(resolvedSession.id),
          (await resolvedSession.projectDir) ?? null,
        )
        clearSessionMetadata()
        await resetSessionFilePointer()
      }

      debug('init:start')
      enableConfigs()
      applySafeConfigEnvironmentVariables()
      applyConfigEnvironmentVariables()
      debug('init:done')

      const appState = getDefaultAppState()
      setupAppState = appState
      Object.assign(appState, {
        mainLoopModel: options.model ?? null,
        verbose: options.verbose ?? false,
        agent: options.agent,
        fileHistory: {
          ...appState.fileHistory,
          checkpointingEnabled: options.enableFileCheckpointing,
        },
        agentDefinitions: {
          activeAgents: [],
          allAgents: [],
        },
      })
      const { toolPermissionContext } = await initializeToolPermissionContext({
        allowedToolsCli: options.allowedTools ?? [],
        disallowedToolsCli: options.disallowedTools ?? [],
        baseToolsCli: Array.isArray(options.tools) ? options.tools : undefined,
        permissionMode: options.permissionMode ?? 'default',
        allowDangerouslySkipPermissions:
          options.allowDangerouslySkipPermissions ?? false,
        addDirs: options.additionalDirectories ?? [],
      })
      Object.assign(appState, { toolPermissionContext })
      debug('permissions:done')

      const scopedConfigs = toScopedConfigs(options.mcpServers)
      debug(`mcp:config:${Object.keys(options.mcpServers ?? {}).join(',')};scoped:${Object.keys(scopedConfigs).join(',')}`)
      await connectMcpConfigs({
        configs: scopedConfigs,
        onElicitation: options.onElicitation,
        setAppState: updater => Object.assign(appState, updater(appState)),
        onConnection: ({ client, tools, commands, resources }) => {
          appState.mcp = {
            ...appState.mcp,
            clients: [...appState.mcp.clients, client],
            tools: [...appState.mcp.tools, ...tools],
            commands: [...appState.mcp.commands, ...commands],
            resources: toResourceMap(resources, appState.mcp.resources),
          }
        },
      })
      debug(`mcp:done:${appState.mcp.clients.map(client => `${client.name}:${client.type}${client.type === 'failed' ? `:${client.error}` : ''}`).join(',')}`)
      const commands = [
        ...(await getCommands(cwd)),
        ...appState.mcp.commands,
      ]
      debug('commands:done')
      const tools = assembleSdkToolPool(appState, options.tools)
      debug(`tools:${tools.map(tool => tool.name).join(',')}`)
      const thinkingConfig = resolveThinkingConfig(options)
      const fileCheckpointing = new FileCheckpointing(
        () => appState.fileHistory,
        updater => {
          Object.assign(appState, {
            fileHistory: updater(appState.fileHistory),
          })
        },
      )

      return {
        appState,
        commands,
        tools,
        thinkingConfig,
        userSpecifiedModel: options.model,
        readFileCache: createFileStateCacheWithSizeLimit(100),
        mutableMessages: (await resolvedInitialMessages) ?? [],
        fileCheckpointing,
        releasePersistence: releasePersistence!,
      }
    })
    void setupPromise.then(
      () => {
        if (!runRequested) {
          if (environmentOwner) environmentOwner.running = false
          parentScope?.markIdle()
        }
      },
      () => {},
    )
    void setupPromise.catch(() => cleanup().catch(() => {}))
    return setupPromise
  }

  const run = async function* (): AsyncGenerator<SDKMessage, void> {
    const setup = await initialize()
    const {
      appState,
      readFileCache,
      mutableMessages,
    } = setup
    const canUseTool: CanUseToolFn = async (
      tool,
      input,
      context,
      assistantMessage,
      toolUseID,
      forceDecision,
    ) => {
      if (remoteController) {
        return remoteController.requestPermission(tool.name, input, toolUseID)
      }
      if (options.canUseTool) {
        const result = await options.canUseTool(tool.name, input, {
          signal: context.abortController.signal,
          ...(forceDecision?.behavior === 'ask' && {
            suggestions: forceDecision.suggestions,
            blockedPath: forceDecision.blockedPath,
          }),
          toolUseID,
          ...(context.agentId ? { agentID: context.agentId } : {}),
        })
        if (result.behavior === 'allow') {
          return {
            behavior: 'allow',
            ...(result.updatedInput
              ? { updatedInput: result.updatedInput }
              : {}),
            ...(result.toolUseID ? { toolUseID: result.toolUseID } : {}),
          }
        }
        return {
          behavior: 'deny',
          message: result.message,
          decisionReason: {
            type: 'hook',
            hookName: 'SDK canUseTool',
            reason: result.message,
          },
          ...(result.interrupt !== undefined
            ? { interrupt: result.interrupt }
            : {}),
          ...(result.toolUseID ? { toolUseID: result.toolUseID } : {}),
        }
      }
      return hasPermissionsToUseTool(
        tool,
        input,
        context,
        assistantMessage,
        toolUseID,
        forceDecision,
      )
    }

    let terminalErrorResult: SDKResultMessage | undefined
    const throwTerminalError = (result: SDKResultMessage): never => {
      const diagnostic =
        result.subtype === 'success'
          ? result.result
          : result.errors.join('\n')
      throw new Error(
        diagnostic || `SDK query ended with ${result.subtype}`,
      )
    }

    try {
      for await (const message of channel.iterate()) {
        terminalErrorResult = undefined
        const turnAbortController = new AbortController()
        const forwardExternalAbort = () => {
          turnAbortController.abort(abortController.signal.reason)
        }
        if (abortController.signal.aborted) forwardExternalAbort()
        else {
          abortController.signal.addEventListener('abort', forwardExternalAbort, {
            once: true,
          })
        }
        currentTurnAbortController = turnAbortController
        try {
          const content = message.message.content
          const promptContent: string | ContentBlockParam[] =
            typeof content === 'string' ? content : content
          if (!message.isSynthetic) {
            // A user-visible checkpoint is usable only after its initial state
            // has been committed. QueryEngine's fire-and-forget duplicate is
            // deduplicated by fileHistoryMakeSnapshot.
            await setup.fileCheckpointing.makeSnapshot(message.uuid as UUID)
          }
          debug('ask:start')
          for await (const output of ask({
            commands: setup.commands,
            prompt: promptContent,
            promptUuid: message.uuid,
            isMeta: message.isSynthetic,
            cwd: options.cwd ?? process.cwd(),
            tools: setup.tools,
            mcpClients: setup.appState.mcp.clients,
            verbose: options.verbose,
            thinkingConfig: setup.thinkingConfig,
            maxTurns: options.maxTurns,
            maxBudgetUsd: options.maxBudgetUsd,
            taskBudget: options.taskBudget,
            canUseTool,
            mutableMessages,
            getReadFileCache: () => setup.readFileCache,
            setReadFileCache: cache => {
              setup.readFileCache = cache
            },
            customSystemPrompt:
              options.systemPrompt === undefined
                ? ''
                : typeof options.systemPrompt === 'string'
                  ? options.systemPrompt
                  : undefined,
            appendSystemPrompt:
              typeof options.systemPrompt === 'object' &&
              options.systemPrompt.type === 'preset'
                ? options.systemPrompt.append
                : undefined,
            userSpecifiedModel: setup.userSpecifiedModel,
            fallbackModel: options.fallbackModel,
            jsonSchema: options.outputFormat?.schema,
            getAppState: () => setup.appState,
            setAppState: f => {
              Object.assign(setup.appState, f(setup.appState))
            },
            abortController: turnAbortController,
            replayUserMessages: options.replayUserMessages,
            includePartialMessages: options.includePartialMessages,
            agents: parseAgentsFromJson(options.agents ?? {}),
          })) {
            debug(`message:${output.type}`)
            if (
              output.type === 'result' &&
              (output.subtype !== 'success' || output.is_error)
            ) {
              terminalErrorResult = output
            }
            yield output
          }
          debug('ask:done')
        } finally {
          abortController.signal.removeEventListener(
            'abort',
            forwardExternalAbort,
          )
          if (currentTurnAbortController === turnAbortController) {
            currentTurnAbortController = undefined
          }
        }

        if (
          terminalErrorResult &&
          (channel.isClosedAndDrained() || abortController.signal.aborted)
        ) {
          throwTerminalError(terminalErrorResult)
        }
        if (abortController.signal.aborted) return
      }
      if (terminalErrorResult) throwTerminalError(terminalErrorResult)
    } catch (error) {
      debug(`error:${error instanceof Error ? error.stack : String(error)}`)
      throw error
    } finally {
      await cleanup()
    }
  }

  const runInQueryEnvironment = async function* (): AsyncGenerator<SDKMessage, void> {
    runRequested = true
    try {
      await initialize()
    } catch (error) {
      // The setup rejection also triggers fire-and-forget cleanup. Await the
      // shared attempt so next() cannot reject while owned globals are live.
      await cleanup()
      throw error
    }
    const owner = environmentOwner!
    const lease = activeQueryEnvironment
    if (lease && !sameEnvironmentValues(lease.currentEnv, owner.env)) {
      const error = new Error(
        'Conflicting SDK query environments: this query is not the active environment owner',
      )
      await cleanup()
      throw error
    }
    owner.running = true
    let runStarted = false
    try {
      parentScope?.markRunning()
      runStarted = true
      yield* runWithCleanupScope(queryCleanupScope, () => run())
    } finally {
      owner.running = false
      parentScope?.markIdle()
      // markRunning can reject before run() installs its own finally cleanup.
      if (!runStarted) await cleanup()
    }
  }

  const query = runInQueryEnvironment() as InternalQuery
  let cleanupPromise: Promise<void> | undefined
  const cleanup = async () => {
    let releaseFailed = false
    const pending = cleanupPromise ??= (async () => {
      let setup: Awaited<typeof setupPromise>
      let setupError: unknown
      let setupFailed = false
      try {
        setup = await setupPromise
      } catch (error) {
        setupFailed = true
        setupError = error
      }
      try {
        if (remoteController) {
          const controller = remoteController
          remoteController = undefined
          await controller.stop()
        }
        const appState = setup?.appState ?? setupAppState
        if (appState) {
          await runCleanupFunctions(
            queryCleanupScope,
            activeQueryEnvironment?.users === 1,
          )
          await Promise.all([
            cleanupClients(appState.mcp.clients),
            flushSessionStorage(),
          ])
        }
      } finally {
        abortController.signal.removeEventListener(
          'abort',
          closeChannelOnExternalAbort,
        )
        let releaseError: unknown
        const attemptRelease = (
          release: (() => void) | undefined,
          clear: () => void,
        ) => {
          if (!release) return
          try {
            release()
            clear()
          } catch (error) {
            releaseError ??= error
          }
        }
        attemptRelease(releaseHooks, () => {
          releaseHooks = undefined
        })
        attemptRelease(parentScope?.release, () => {
          parentScope = undefined
        })
        attemptRelease(restoreEnv, () => {
          restoreEnv = undefined
        })
        attemptRelease(releasePersistence, () => {
          releasePersistence = undefined
        })
        if (releaseError !== undefined) {
          releaseFailed = true
          throw releaseError
        }
      }
      if (setupFailed) throw setupError
    })()
    try {
      await pending
    } catch (error) {
      if (releaseFailed && cleanupPromise === pending) cleanupPromise = undefined
      throw error
    }
  }
  const withParentSnapshot = async <T>(
    read: () => T | Promise<T>,
  ): Promise<T> => {
    const scope = parentScope
    return scope ? scope.withParent(read) : read()
  }
  const originalReturn = query.return.bind(query)
  query.return = async (value: void | undefined) => {
    try {
      return await originalReturn(value)
    } finally {
      await cleanup()
    }
  }

  return Object.assign(query, {
    interrupt: async () => {
      currentTurnAbortController?.abort('interrupt')
    },
    setPermissionMode: async (mode: PermissionMode) => {
      const { appState } = await initialize()
      Object.assign(appState, {
        toolPermissionContext: {
          ...appState.toolPermissionContext,
          mode,
        },
      })
    },
    setModel: async (model?: string) => {
      const setup = await initialize()
      setup.userSpecifiedModel = model
      Object.assign(setup.appState, { mainLoopModel: model ?? null })
    },
    setMaxThinkingTokens: async (maxThinkingTokens: number | null) => {
      const setup = await initialize()
      setup.thinkingConfig =
        maxThinkingTokens === null
          ? { type: 'disabled' }
          : { type: 'enabled', budgetTokens: maxThinkingTokens }
    },
    supportedCommands: async () => {
      const { commands } = await initialize()
      return commands.map(command => ({
        name: command.name,
        description: command.description,
        argumentHint: command.argumentHint,
      }))
    },
    supportedModels: async () => {
      await initialize()
      return withParentSnapshot(() =>
        getModelOptions().map(model => ({
          value: model.value,
          label: model.label,
          description: model.description,
        })),
      )
    },
    mcpServerStatus: async () => {
      const { appState } = await initialize()
      return toMcpStatus(appState.mcp.clients)
    },
    accountInfo: async () => {
      await initialize()
      const account = getOauthAccountInfo()
      if (!account) throw new Error('No authenticated account is available')
      return account
    },
    rewindFiles: async (
      userMessageId: string,
      rewindOptions?: { dryRun?: boolean },
    ) => {
      if (options.enableFileCheckpointing === false) {
        return {
          canRewind: false,
          error: 'File checkpointing is not enabled for this SDK query',
        }
      }
      const setup = await initialize()
      return setup.fileCheckpointing.rewindFiles(
        userMessageId,
        rewindOptions,
      )
    },
    setMcpServers: async (servers: Record<string, McpServerConfig>) => {
      const setup = await initialize()
      const previousNames = new Set(
        setup.appState.mcp.clients.map(client => client.name),
      )
      await cleanupClients(setup.appState.mcp.clients)
      // Tool wrappers capture their client. Invalidate name-keyed discovery
      // entries before same-name replacement so the fresh instance is called.
      for (const name of previousNames) fetchToolsForClient.cache.delete(name)
      setup.appState.mcp = {
        ...setup.appState.mcp,
        clients: [],
        tools: [],
        commands: [],
        resources: {},
      }
      await connectMcpConfigs({
        configs: toScopedConfigs(servers),
        onElicitation: options.onElicitation,
        setAppState: updater =>
          Object.assign(setup.appState, updater(setup.appState)),
        onConnection: ({ client, tools, commands, resources }) => {
          setup.appState.mcp = {
            ...setup.appState.mcp,
            clients: [...setup.appState.mcp.clients, client],
            tools: [...setup.appState.mcp.tools, ...tools],
            commands: [...setup.appState.mcp.commands, ...commands],
            resources: toResourceMap(resources, setup.appState.mcp.resources),
          }
        },
      })
      setup.tools = assembleSdkToolPool(setup.appState, options.tools)
      const added: string[] = []
      const errors: Record<string, string> = {}
      for (const client of setup.appState.mcp.clients) {
        if (!previousNames.has(client.name)) added.push(client.name)
        if (client.type === 'failed') {
          errors[client.name] = client.error ?? 'Unknown MCP connection error'
        }
      }
      return {
        added,
        removed: [...previousNames].filter(name => !(name in servers)),
        errors,
      }
    },
    streamInput: async (stream: AsyncIterable<SDKUserMessage>) => {
      for await (const message of stream) channel.push(message)
    },
    close: async (reason?: string) => {
      abortController.abort(reason)
      await query.return(undefined)
    },
    getContextUsage: async () => {
      const setup = await initialize()
      return withParentSnapshot(() =>
        getSdkContextUsage({
          messages: setup.mutableMessages ?? [],
          tools: setup.tools,
          getAppState: () => setup.appState,
          setAppState: f => {
            Object.assign(setup.appState, f(setup.appState))
          },
          systemPrompt:
            typeof options.systemPrompt === 'string'
              ? options.systemPrompt
              : undefined,
          appendSystemPrompt:
            typeof options.systemPrompt === 'object' &&
            options.systemPrompt.type === 'preset'
              ? options.systemPrompt.append
              : undefined,
        }),
      )
    },
    reloadPlugins: async () => {
      const setup = await initialize()
      return withParentSnapshot(() =>
        reloadSdkPlugins({
          cwd: options.cwd ?? process.cwd(),
          loadCommands: getCommands,
          mcpServers: toMcpStatus(setup.appState.mcp.clients),
          agents: options.agents,
          getAppState: () => setup.appState,
          setAppState: f => {
            Object.assign(setup.appState, f(setup.appState))
          },
        }),
      )
    },
    stopTask: async (taskId: string) => {
      const setup = await initialize()
      await stopSdkTask(taskId, {
        getAppState: () => setup.appState,
        setAppState: f => {
          Object.assign(setup.appState, f(setup.appState))
        },
      })
    },
    applyFlagSettings: async (settings: Record<string, unknown>) => {
      const setup = await initialize()
      applySdkFlagSettings(settings)
      if ('model' in settings) {
        setup.userSpecifiedModel =
          settings.model == null ? undefined : String(settings.model)
        Object.assign(setup.appState, {
          mainLoopModel: setup.userSpecifiedModel ?? null,
        })
      }
    },
    getSettings: async () => {
      const setup = await initialize()
      return withParentSnapshot(() => getSdkSettings(setup.appState))
    },
    enableRemoteControl: async (enabled: boolean) => {
      if (!enabled) {
        const controller = remoteController
        remoteController = undefined
        await controller?.stop()
        return
      }
      if (remoteController) {
        return {
          session_url: remoteController.handle.sessionUrl,
          connect_url: remoteController.handle.sessionUrl,
          environment_id: remoteController.handle.environmentId,
        }
      }
      const setup = await initialize()
      return withParentSnapshot(async () => {
        const orgUUID = organizationUUID ?? (await getOrganizationUUID())
        if (!orgUUID) {
          throw new Error('Remote control requires an organization UUID')
        }
        const handle = await remoteControlFactory({
          dir: options.cwd ?? process.cwd(),
          name: 'flash SDK',
          workerType: 'sdk',
          getAccessToken: () => getClaudeAIOAuthTokens()?.accessToken,
          baseUrl: getOauthConfig().BASE_API_URL,
          orgUUID,
          model: setup.userSpecifiedModel ?? getMainLoopModel(),
        })
        if (!handle) {
          throw new Error('Remote control initialization failed')
        }
        remoteController = startSdkRemoteControl({
          handle,
          query,
          channel,
        })
        return {
          session_url: handle.sessionUrl,
          connect_url: handle.sessionUrl,
          environment_id: handle.environmentId,
        }
      })
    },
  })
}
