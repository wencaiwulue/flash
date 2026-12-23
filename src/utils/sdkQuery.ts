import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import { randomUUID, type UUID } from 'crypto'
import { resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ask } from '../QueryEngine.js'
import { clearCommandsCache, getCommands } from '../commands.js'
import {
  setClientType,
  registerHookCallbacks,
  setCwdState,
  setIsInteractive,
  setOriginalCwd,
  setSessionSource,
  switchSession,
  getSessionId,
  isSessionPersistenceDisabled,
  setSessionPersistenceDisabled,
  setInlinePlugins,
  removeSessionCronTasksForOwner,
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
import { settingsChangeDetector } from './settings/changeDetector.js'
import {
  getSdkFlagSettingsInline,
  setSdkFlagSettingsInline,
} from './settings/settings.js'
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
import { getAllMcpConfigs } from '../services/mcp/config.js'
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
import {
  acquireCronOwner,
  beginCronOwnerClose,
  finishCronOwnerClose,
  releaseCronOwner,
} from './cronOwner.js'
import { finalizePendingAsyncHooks, hasPendingSessionStartHooks } from './hooks/AsyncHookRegistry.js'
import { initializeFileChangedWatcher } from './hooks/fileChangedWatcher.js'
import {
  getHookOwnerContext,
  setHookOwnerContext,
} from './hooks/hookOwnerContext.js'
import { captureHooksConfigSnapshot } from './hooks/hooksConfigSnapshot.js'
import { setTerminalSequenceWriter } from './hooks/terminalSequence.js'
import {
  registerHookEventHandler,
  setAllHookEventsEnabled,
  type HookExecutionEvent,
} from './hooks/hookEvents.js'
import {
  SdkHookMessageChannel,
  mergeSdkAskWithHooks,
} from './sdkHookMessageChannel.js'
import { asSessionId } from '../types/ids.js'
import type { Message } from '../types/message.js'
import {
  clearSessionMetadata,
  flushSessionStorage,
  getCurrentSessionTitle,
  getTranscriptPathForSession,
  resetSessionFilePointer,
} from './sessionStorage.js'
import {
  pollLateSessionStartResponses,
  processSessionStartHooks,
  reloadSkillsAfterSessionStart,
  runSessionEndHooksOnce,
  takeInitialUserMessage,
} from './sessionStart.js'
import { canonicalizePath } from './sessionStoragePortable.js'
import {
  resolveSdkQuerySession,
  validateSdkQuerySessionOptions,
} from './sdkQuerySession.js'
import { FileCheckpointing } from './fileCheckpointing.js'
import { getModelOptions } from './model/modelOptions.js'
import {
  getDefaultMainLoopModel,
  getMainLoopModel,
  parseUserSpecifiedModel,
} from './model/model.js'
import {
  scheduleModelSwitchPost,
  switchModelWithHooks,
} from './model/modelSwitch.js'
import { getLastResponseModel } from './model/modelSwitchPricing.js'
import { closePostModelSwitchQueue } from './model/postModelSwitchQueue.js'
import {
  applySdkFlagSettings,
  createSdkRepoRootRegistrationState,
  getSdkContextUsage,
  getSdkSettings,
  registerSdkRepoRoot,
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
import { runStartupPolicyHelperPass } from '../mainPolicyHelper.js'
import { subscribeRemotePolicyDecisions } from '../services/remoteManagedSettings/index.js'
import { handleRemotePolicyDecision } from './settings/policyHelperRemote.js'
import { disposePolicyHelper } from './settings/policyHelperRuntime.js'
import { CompletedMessageDisplay } from './hooks/messageDisplay.js'
import { applyPermissionUpdate } from './permissions/PermissionUpdate.js'
import { SandboxManager } from './sandbox/sandbox-adapter.js'
import { acquireSandboxLifecycleLease } from './sandbox/sandboxLifecycle.js'
import {
  clearMemoryFileCaches,
  explicitlyReloadDirectoryClaudeMd,
} from './claudemd.js'
import { clearUserContextCache } from '../context.js'
import { executeDirectoryAddedHooks } from './hooks.js'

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
  controlCount: number
}

function isQueryEnvironmentOwnerActive(owner: QueryEnvironmentOwner): boolean {
  return owner.running || owner.controlCount > 0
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
    lease.owners.some(isQueryEnvironmentOwnerActive)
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
    controlCount: 0,
  }
  const previousOwner = lease.owners.at(-1)
  if (previousOwner && !sameEnvironmentValues(lease.currentEnv, owner.env)) {
    // An idle takeover must not inherit either options or settings-only keys
    // from the previous owner. Final host restoration still uses the outer map.
    previousOwner.runtimeSnapshot = snapshotEnvironment()
    try {
      restoreEnvironmentMap(previousOwner.previousEnv)
      releaseSettingsEnvironment()
    } catch (error) {
      // Do not publish the new owner after a failed takeover. Restore the old
      // owner's complete runtime state so its lease still matches process.env.
      replaceEnvironment(previousOwner.runtimeSnapshot)
      throw error
    }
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
      if (activeQueryEnvironment && activeQueryEnvironment !== lease) {
        // A newer lease owns the process environment. An old retry must not
        // restore its stale snapshot over that newer query.
        released = true
        return
      }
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

      if (activeQueryEnvironment === lease) activeQueryEnvironment = undefined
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

function activateQueryEnvironment(owner: QueryEnvironmentOwner): () => void {
  const lease = activeQueryEnvironment
  if (!lease || !lease.owners.includes(owner)) {
    throw new Error('SDK query environment is released')
  }
  const conflict = lease.owners.some(
    candidate =>
      candidate !== owner &&
      isQueryEnvironmentOwnerActive(candidate) &&
      !sameEnvironmentValues(candidate.env, owner.env),
  )
  if (conflict) {
    throw new Error(
      'Conflicting SDK query environments: overlapping queries must share a running environment',
    )
  }

  const current = lease.owners.find(
    candidate => candidate.id === lease.currentOwnerId,
  )
  if (current !== owner) {
    if (current) {
      current.runtimeSnapshot = snapshotEnvironment()
      restoreEnvironmentMap(current.previousEnv)
      releaseSettingsEnvironment()
    }
    lease.currentOwnerId = owner.id
    lease.currentEnv = owner.env
  }
  for (const [key, value] of Object.entries(owner.env)) {
    setLeasedQueryEnv(lease, owner, key, value)
  }
  resetSettingsCache()
  applySafeConfigEnvironmentVariables()
  applyConfigEnvironmentVariables()
  owner.controlCount++
  owner.running = true
  let active = true
  return () => {
    if (!active) return
    active = false
    owner.controlCount = Math.max(0, owner.controlCount - 1)
  }
}

export class UserMessageChannel {
  private queue: SDKUserMessage[] = []
  private closed = false
  private started = false
  private internalOpen = false
  private error: unknown
  private waiters: Array<{ resolve(): void; reject(error: unknown): void }> = []

  push(message: SDKUserMessage): void {
    if (this.closed) throw new Error('Cannot stream input after the query closes')
    this.queue.push(message)
    this.notify()
  }
  prependInternal(message: SDKUserMessage): void {
    if (this.started) this.queue.push(message)
    else this.queue.unshift(message)
    this.notify()
  }
  pushInternal(message: SDKUserMessage): void {
    this.queue.push(message)
    this.notify()
  }
  retainInternal(): void { this.internalOpen = true }
  sealInternal(): void { this.internalOpen = false; this.notify() }
  close(): void { this.closed = true; this.notify() }
  fail(error: unknown): void { this.error = error; this.closed = true; this.sealInternal() }
  isClosedAndDrained(): boolean { return this.closed && !this.internalOpen && this.queue.length === 0 }
  private notify(): void {
    for (const waiter of this.waiters.splice(0)) {
      if (this.error !== undefined) waiter.reject(this.error)
      else waiter.resolve()
    }
  }
  async *iterate(): AsyncGenerator<SDKUserMessage, void> {
    while (true) {
      const message = this.queue.shift()
      if (message) {
        this.started = true
        yield message
        continue
      }
      if (this.closed && !this.internalOpen) {
        if (this.error !== undefined) throw this.error
        return
      }
      await new Promise<void>((resolve, reject) => this.waiters.push({ resolve, reject }))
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
          config.pluginSource,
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

function sdkHookMessage(event: HookExecutionEvent, sessionId: string): SDKMessage {
  const base = {
    hook_id: event.hookId,
    hook_name: event.hookName,
    hook_event: event.hookEvent,
    uuid: randomUUID(),
    session_id: sessionId,
  }
  switch (event.type) {
    case 'started':
      return { type: 'system', subtype: 'hook_started', ...base }
    case 'progress':
      return {
        type: 'system',
        subtype: 'hook_progress',
        ...base,
        stdout: event.stdout,
        stderr: event.stderr,
        output: event.output,
      }
    case 'response':
      return {
        type: 'system',
        subtype: 'hook_response',
        ...base,
        output: event.output,
        stdout: event.stdout,
        stderr: event.stderr,
        ...(event.exitCode === undefined ? {} : { exit_code: event.exitCode }),
        outcome: event.outcome,
      }
  }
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
  const launchCwd = resolve(options.cwd ?? process.cwd())
  const launchAdditionalDirectories = [...(options.additionalDirectories ?? [])]
  const registrationState = createSdkRepoRootRegistrationState(
    launchCwd,
    launchAdditionalDirectories,
  )
  const abortController = options.abortController ?? new AbortController()
  const directoryAddedOwner = new AbortController()
  const directoryAddedTasks = new Set<Promise<void>>()
  const abortDirectoryAdded = () => {
    directoryAddedOwner.abort(abortController.signal.reason)
  }
  if (abortController.signal.aborted) abortDirectoryAdded()
  else abortController.signal.addEventListener('abort', abortDirectoryAdded, { once: true })
  const queryCleanupScope = Symbol('sdk-query-cleanup')
  const channel = new UserMessageChannel()
  const hookMessages = new SdkHookMessageChannel()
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
  let deliveredSetupError: unknown
  let setupErrorWasDelivered = false

  let releasePersistence: (() => void) | undefined
  let releaseHooks: (() => void) | undefined
  let restoreTerminalSequenceWriter: (() => void) | undefined
  let releaseRemotePolicyDecisionSubscription: (() => void) | undefined
  const pendingRemotePolicyDecisions = new Set<Promise<void>>()
  let restoreEnv: (() => void) | undefined
  let environmentOwner: QueryEnvironmentOwner | undefined
  let ownedEnvironmentLease: QueryEnvironmentLease | undefined
  let parentScope: ReturnType<typeof acquireManagedParentScope> | undefined
  let releaseSandboxLifecycleLease: (() => void) | undefined
  let sandboxLifecycleAcquisition: Promise<void> | undefined
  let runRequested = false
  let generatorRunning = false
  let activeGeneratorStep: {
    promise: Promise<void>
    settle(): void
    pending: number
  } | undefined
  const settleActiveGeneratorStep = () => {
    const step = activeGeneratorStep
    if (!step) return
    activeGeneratorStep = undefined
    step.settle()
  }
  let setupAppState: AppState | undefined
  let sdkSessionId: string | undefined
  let sdkCronOwnerKey: string | undefined
  let cronOwnerReleased = false
  let activeControls = 0
  let cleanupRequested = false
  let controlsDrained = true
  let controlsDrainPromise: Promise<void> | undefined
  let notifyControlsDrained: (() => void) | undefined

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

  const ensureSandboxLifecycle = () => {
    if (releaseSandboxLifecycleLease) return Promise.resolve()
    sandboxLifecycleAcquisition ??= (async () => {
      const lease = await acquireSandboxLifecycleLease(abortController.signal)
      releaseSandboxLifecycleLease = lease.release
      // A previous query may have left a live proxy and initialization
      // promise. Replace both before reading this query's configuration.
      await SandboxManager.reset()
    })()
    return sandboxLifecycleAcquisition
  }

  const initialize = () => {
    setupPromise ??= runWithCleanupScope(queryCleanupScope, async () => {
      parentScope = acquireManagedParentScope(options.managedSettings)
      parentScope.markRunning()
      return parentScope.withParent(async () => {
      if (options.sandbox !== undefined) {
        setSdkFlagSettingsInline({
          ...(getSdkFlagSettingsInline() ?? {}),
          sandbox: structuredClone(options.sandbox),
        })
      }
      validateSdkQuerySessionOptions(options)
      const cwd = launchCwd
      const storageCwd = await canonicalizePath(cwd)
      setOriginalCwd(storageCwd)
      setCwdState(cwd)
      const requiresSandboxLifecycleLease =
        options.sandbox?.enabled ?? SandboxManager.isSandboxEnabledInSettings()
      if (options.sandbox?.enabled === undefined) {
        // This probe runs before the query environment applies its config home.
        // Do not let its cached host snapshot supply this query's hooks/session.
        resetSettingsCache()
      }
      if (requiresSandboxLifecycleLease) {
        await ensureSandboxLifecycle()
      }
      assertCompatibleQueryEnvironment(options, storageCwd)
      setIsInteractive(false)
      setClientType('sdk')
      setSessionSource('sdk')

      const environment = acquireQueryEnvironment(
        options,
        storageCwd,
        queryCleanupScope,
      )
      environmentOwner = environment.owner
      ownedEnvironmentLease = environment.lease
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

      const onPolicyHelperChange = () => {
        const owner = environmentOwner
        if (cleanupRequested || !owner) return
        const lease = activeQueryEnvironment
        if (
          lease?.currentOwnerId !== owner.id ||
          !isQueryEnvironmentOwnerActive(owner)
        ) {
          return
        }
        resetSettingsCache()
        applySafeConfigEnvironmentVariables()
        applyConfigEnvironmentVariables()
      }
      releaseRemotePolicyDecisionSubscription = subscribeRemotePolicyDecisions(
        decision => {
          if (cleanupRequested) return
          // Remote continuations update the owner's ALS store without activating
          // its process-global parent over another running query.
          const pending = parentScope!.withParentForCleanup(async () => {
            if (cleanupRequested) return
            await handleRemotePolicyDecision(decision, {
              startsSession: true,
              isActive: () => !cleanupRequested,
              onChange: onPolicyHelperChange,
              onRefusal: error => abortController.abort(error),
            })
          })
          pendingRemotePolicyDecisions.add(pending)
          void pending.then(
            () => pendingRemotePolicyDecisions.delete(pending),
            () => pendingRemotePolicyDecisions.delete(pending),
          )
          return pending
        },
      )
      await runStartupPolicyHelperPass(true, false, onPolicyHelperChange)

      setAllHookEventsEnabled(options.includeHookEvents === true)
      registerHookEventHandler(event => {
        const sessionId = getHookOwnerContext()?.sessionId ?? getSessionId()
        hookMessages.push(sdkHookMessage(event, sessionId))
      })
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

      const ownerSessionId = resolvedSession?.id ?? getSessionId()
      sdkSessionId = ownerSessionId
      sdkCronOwnerKey = acquireCronOwner()
      setHookOwnerContext({
        sessionId: ownerSessionId,
        cronOwnerKey: sdkCronOwnerKey,
        promptId: undefined,
        transcriptPath: getTranscriptPathForSession(ownerSessionId),
        cwd,
      })

      debug('init:start')
      enableConfigs()
      applySafeConfigEnvironmentVariables()
      applyConfigEnvironmentVariables()
      captureHooksConfigSnapshot()
      restoreTerminalSequenceWriter = setTerminalSequenceWriter({
        write: sequence => { process.stderr.write(sequence) },
      })
      if (options.plugins) {
        setInlinePlugins(options.plugins.map(plugin => plugin.path))
      }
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
        addDirs: launchAdditionalDirectories,
      })
      Object.assign(appState, {
        toolPermissionContext: {
          ...toolPermissionContext,
          // The in-process SDK has no local permission UI. Let
          // PermissionRequest hooks decide before the headless fallback deny.
          shouldAvoidPermissionPrompts: true,
        },
      })
      if (requiresSandboxLifecycleLease) {
        // Permissions and launch directories are now visible to the config
        // conversion. No SessionStart hook or command can run before this.
        await SandboxManager.initialize()
      }
      debug('permissions:done')

      const resumedMessages = (await resolvedInitialMessages) ?? []
      let userSpecifiedModel = options.model
      const isResume = resumedMessages.length > 0 && (
        options.continue || options.resume || session !== undefined || initialMessages !== undefined
      )
      if (isResume) {
        const restoredModel = getLastResponseModel(resumedMessages)
        const fromModel = userSpecifiedModel
          ? parseUserSpecifiedModel(userSpecifiedModel)
          : getMainLoopModel()
        if (!userSpecifiedModel && restoredModel) {
          userSpecifiedModel = restoredModel
          Object.assign(appState, {
            mainLoopModel: restoredModel,
            mainLoopModelForSession: null,
          })
        }
        const toModel = userSpecifiedModel
          ? parseUserSpecifiedModel(userSpecifiedModel)
          : getMainLoopModel()
        scheduleModelSwitchPost({
          fromModel,
          toModel,
          requestedModel: restoredModel ?? toModel,
          source: 'resume',
          getMessages: () => resumedMessages,
        })
      }
      const sessionStartSource = options.continue || options.resume ||
        session !== undefined || initialMessages !== undefined
        ? (options.forkSession ? 'fork' : 'resume')
        : 'startup'
      initializeFileChangedWatcher(cwd)
      const sessionStartMessages = await processSessionStartHooks(sessionStartSource, {
        sessionId: ownerSessionId,
        agentType: options.agent,
        model: userSpecifiedModel ?? getMainLoopModel(),
        sessionTitle: getCurrentSessionTitle(ownerSessionId),
        resumedMessages,
      })
      const initial = takeInitialUserMessage()
      if (initial) {
        channel.prependInternal({
          type: 'user', message: { role: 'user', content: initial },
          parent_tool_use_id: null, session_id: ownerSessionId, uuid: randomUUID(),
        })
      }
      const reloadedCommands = await reloadSkillsAfterSessionStart(cwd)
      const mutableMessages = [...resumedMessages, ...sessionStartMessages]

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
        ...(reloadedCommands ?? await getCommands(cwd)),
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
        userSpecifiedModel,
        readFileCache: createFileStateCacheWithSizeLimit(100),
        mutableMessages,
        fileCheckpointing,
        releasePersistence: releasePersistence!,
      }
      })
    })
    void setupPromise.then(
      () => {
        if (!runRequested && activeControls === 0) {
          if (environmentOwner) environmentOwner.running = false
          parentScope?.markIdle()
        }
      },
      () => {},
    )
    void setupPromise.catch(() => cleanup().catch(() => {}))
    return setupPromise
  }

  const ownMessage = (message: SDKMessage): SDKMessage => {
    if (
      !sdkSessionId ||
      !('session_id' in message) ||
      message.session_id === sdkSessionId
    ) {
      return message
    }
    return { ...message, session_id: sdkSessionId }
  }

  const run = async function* (): AsyncGenerator<SDKMessage, void> {
    const setup = await initialize()
    const {
      appState,
      readFileCache,
      mutableMessages,
    } = setup
    channel.retainInternal()
    let latePollInFlight: Promise<void> | undefined
    const pollLate = () => {
      if (latePollInFlight || cleanupRequested) return
      latePollInFlight = parentScope!.withParentForCleanup(async () => {
        const late = await pollLateSessionStartResponses()
        setup.mutableMessages?.push(...late.messages)
        if (late.initialUserMessage) {
          channel.pushInternal({
            type: 'user', message: { role: 'user', content: late.initialUserMessage },
            parent_tool_use_id: null, session_id: sdkSessionId ?? '', uuid: randomUUID(),
          })
        }
        if (!hasPendingSessionStartHooks()) channel.sealInternal()
      }).catch(error => debug(`late-session-start:${String(error)}`))
        .finally(() => { latePollInFlight = undefined })
    }
    const latePollTimer = setInterval(pollLate, 50)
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
    let deferredResult: SDKMessage | undefined
    const throwTerminalError = (result: SDKResultMessage): never => {
      const diagnostic =
        result.subtype === 'success'
          ? result.result
          : result.errors.join('\n')
      throw new Error(
        diagnostic || `SDK query ended with ${result.subtype}`,
      )
    }

    let primaryError: unknown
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
        const messageDisplay = new CompletedMessageDisplay()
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
          const askIterator = ask({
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
          })
          const firstAskOutput = await askIterator.next()
          if (!firstAskOutput.done) {
            yield await messageDisplay.transform(ownMessage(firstAskOutput.value))
          }
          for await (const output of mergeSdkAskWithHooks(
            askIterator,
            hookMessages,
            () => turnAbortController.abort('return'),
          )) {
            const ownedOutput = ownMessage(output)
            const displayedOutput = await messageDisplay.transform(ownedOutput)
            debug(`message:${displayedOutput.type}`)
            if (displayedOutput.type === 'result') {
              if (displayedOutput.subtype !== 'success' || displayedOutput.is_error) {
                terminalErrorResult = displayedOutput
              }
              deferredResult = displayedOutput
              continue
            }
            yield displayedOutput
          }
          debug('ask:done')
          await finalizePendingAsyncHooks({ excludeHookEvent: 'SessionStart' })
          for (const message of hookMessages.drain()) yield ownMessage(message)
          if (deferredResult) {
            yield deferredResult
            deferredResult = undefined
          }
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
      primaryError = error
      debug(`error:${error instanceof Error ? error.stack : String(error)}`)
      throw error
    } finally {
      clearInterval(latePollTimer)
      channel.sealInternal()
      await latePollInFlight
      // The execution face is settled before cleanup starts. An external abort
      // waiting on this barrier can therefore never deadlock this generator's
      // own finally cleanup.
      settleActiveGeneratorStep()
      let cleanupError: unknown
      try {
        await cleanup()
      } catch (error) {
        // Cleanup remains retryable through query.return(), but a secondary
        // cleanup failure must not replace the business error from run().
        if (primaryError === undefined) cleanupError = error
      }
      for (const message of hookMessages.drain()) yield message
      hookMessages.close()
      if (deferredResult) yield deferredResult
      if (cleanupError !== undefined) throw cleanupError
    }
  }

  const runInQueryEnvironment = async function* (): AsyncGenerator<SDKMessage, void> {
    runRequested = true
    try {
      await initialize()
    } catch (error) {
      // The setup rejection also triggers fire-and-forget cleanup. Await the
      // shared attempt so next() cannot reject while owned globals are live.
      // A cleanup failure is retryable and must not replace the setup error.
      settleActiveGeneratorStep()
      try {
        await cleanup()
      } catch {
        // Preserve the original initialize() error object.
      }
      hookMessages.close()
      deliveredSetupError = error
      setupErrorWasDelivered = true
      throw error
    }
    const owner = environmentOwner!
    generatorRunning = true
    let deactivateEnvironment = () => {}
    let runStarted = false
    try {
      deactivateEnvironment = activateQueryEnvironment(owner)
      parentScope?.markRunning()
      runStarted = true
      yield* iterateWithParentSnapshot(() =>
        runWithCleanupScope(queryCleanupScope, () => run()),
      )
    } finally {
      deactivateEnvironment()
      generatorRunning = false
      if (activeControls === 0) {
        owner.running = false
        parentScope?.markIdle()
      } else {
        owner.running = true
      }
      // markRunning can reject before run() installs its own finally cleanup.
      settleActiveGeneratorStep()
      if (!runStarted) await cleanup()
      if (finalizeCleanupAfterRun) parentScope?.finalizeCleanup?.()
    }
  }

  const query = runInQueryEnvironment() as InternalQuery
  let remoteCleanupDone = false
  let registryCleanupDone = false
  let mcpCleanupDone = false
  let sessionFlushDone = false
  let abortCleanupDone = false
  let asyncHooksCleanupDone = false
  let hookEventsCleanupDone = false
  let hooksReleaseDone = false
  let terminalWriterCleanupDone = false
  let remotePolicySubscriptionCleanupDone = false
  let policyHelperDisposeDone = false
  let parentReleaseDone = false
  let environmentReleaseDone = false
  let persistenceReleaseDone = false
  let directoryAddedCleanupDone = false
  let sandboxLifecycleReleaseDone = false
  let finalizeCleanupAfterRun = false
  let cleanupPromise: Promise<void> | undefined
  const cleanupOwnedSnapshot = async () => {
    directoryAddedOwner.abort('cleanup')
    channel.sealInternal()
    cleanupRequested = true
    const closingCronOwnerKey = sdkCronOwnerKey
    if (closingCronOwnerKey) beginCronOwnerClose(closingCronOwnerKey)
    closePostModelSwitchQueue()
    let cleanupFailed = false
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
      if (sdkCronOwnerKey && sdkCronOwnerKey !== closingCronOwnerKey) {
        beginCronOwnerClose(sdkCronOwnerKey)
      }
      await waitForControls()
      try {
        await runSessionEndHooksOnce('other', {
          getAppState: () => (setup?.appState ?? setupAppState)!,
          setAppState: updater => {
            const target = setup?.appState ?? setupAppState
            if (target) Object.assign(target, updater(target))
          },
          extraHookTimeoutsSeconds: (options.hooks?.SessionEnd ?? []).map(matcher => matcher.timeout),
        })
      } finally {
        if (sdkCronOwnerKey) {
          finishCronOwnerClose(sdkCronOwnerKey)
          removeSessionCronTasksForOwner(sdkCronOwnerKey)
          if (!cronOwnerReleased) {
            cronOwnerReleased = true
            releaseCronOwner(sdkCronOwnerKey)
          }
        }
      }
      let cleanupError: unknown
      const attempt = async (
        done: () => boolean,
        markDone: () => void,
        operation: () => void | Promise<void>,
      ) => {
        if (done()) return
        try {
          await operation()
          markDone()
        } catch (error) {
          cleanupError ??= error
        }
      }

      await attempt(
        () => directoryAddedCleanupDone,
        () => { directoryAddedCleanupDone = true },
        async () => {
          const tasks = [...directoryAddedTasks]
          if (tasks.length === 0) return
          let timeout: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([
              Promise.allSettled(tasks),
              new Promise<never>((_, reject) => {
                timeout = setTimeout(() => {
                  reject(new Error(
                    `DirectoryAdded cleanup did not settle after abort; sandbox lease retained (${tasks.length} task(s))`,
                  ))
                }, 1000)
              }),
            ])
          } finally {
            if (timeout) clearTimeout(timeout)
          }
        },
      )

      if (!remoteCleanupDone && remoteController) {
        const controller = remoteController
        remoteController = undefined
        try {
          await controller.stop()
          remoteCleanupDone = true
        } catch (error) {
          remoteController ??= controller
          cleanupError ??= error
        }
      }
      const appState = setup?.appState ?? setupAppState
      if (appState) {
        const ownsFinalEnvironment =
          ownedEnvironmentLease?.owners.length === 1 &&
          ownedEnvironmentLease.owners[0] === environmentOwner
        await attempt(
          () => registryCleanupDone,
          () => {
            registryCleanupDone = true
          },
          () => runCleanupFunctions(queryCleanupScope, ownsFinalEnvironment),
        )
        await Promise.all([
          attempt(
            () => mcpCleanupDone,
            () => {
              mcpCleanupDone = true
            },
            () => cleanupClients(appState.mcp.clients),
          ),
          attempt(
            () => sessionFlushDone,
            () => {
              sessionFlushDone = true
            },
            () => flushSessionStorage(),
          ),
        ])
      }
      await attempt(
        () => abortCleanupDone,
        () => {
          abortCleanupDone = true
        },
        () => {
          abortController.signal.removeEventListener(
            'abort',
            closeChannelOnExternalAbort,
          )
          abortController.signal.removeEventListener('abort', abortDirectoryAdded)
          abortController.signal.removeEventListener('abort', cleanupOnExternalAbort)
        },
      )
      await attempt(
        () => asyncHooksCleanupDone,
        () => {
          asyncHooksCleanupDone = true
        },
        () => finalizePendingAsyncHooks(),
      )
      await attempt(
        () => hookEventsCleanupDone,
        () => {
          hookEventsCleanupDone = true
        },
        () => {
          registerHookEventHandler(null)
          setAllHookEventsEnabled(false)
        },
      )
      await attempt(
        () => terminalWriterCleanupDone,
        () => { terminalWriterCleanupDone = true },
        () => restoreTerminalSequenceWriter?.(),
      )
      await attempt(
        () => hooksReleaseDone,
        () => {
          hooksReleaseDone = true
        },
        () => releaseHooks?.(),
      )
      await attempt(
        () => remotePolicySubscriptionCleanupDone,
        () => {
          remotePolicySubscriptionCleanupDone = true
        },
        () => releaseRemotePolicyDecisionSubscription?.(),
      )
      await attempt(
        () => policyHelperDisposeDone,
        () => {
          policyHelperDisposeDone = true
        },
        async () => {
          await disposePolicyHelper()
          try {
            await Promise.all([...pendingRemotePolicyDecisions])
          } finally {
            await disposePolicyHelper()
          }
        },
      )
      await attempt(
        () => parentReleaseDone,
        () => {
          parentReleaseDone = true
        },
        () => parentScope?.release(),
      )
      await attempt(
        () => environmentReleaseDone,
        () => {
          environmentReleaseDone = true
        },
        () => restoreEnv?.(),
      )
      await attempt(
        () => persistenceReleaseDone,
        () => {
          persistenceReleaseDone = true
        },
        () => releasePersistence?.(),
      )
      if (cleanupError !== undefined) {
        cleanupFailed = true
        throw cleanupError
      }
      await attempt(
        () => sandboxLifecycleReleaseDone,
        () => {
          sandboxLifecycleReleaseDone = true
        },
        () => releaseSandboxLifecycleLease?.(),
      )
      if (setupFailed) throw setupError
    })()
    try {
      await pending
      // Owner identity remains immutable through every retry. If run() still
      // has post-cleanup messages to deliver, evict only after that drain ends.
      if (generatorRunning) finalizeCleanupAfterRun = true
      else parentScope?.finalizeCleanup?.()
    } catch (error) {
      if (cleanupFailed && cleanupPromise === pending) cleanupPromise = undefined
      // A permanent setup error is not a cleanup-stage failure: all resources
      // are already released, so final eviction must still complete.
      if (!cleanupFailed) {
        if (generatorRunning) finalizeCleanupAfterRun = true
        else parentScope?.finalizeCleanup?.()
      }
      throw error
    }
  }
  const cleanup = async () => {
    if (!parentScope) return cleanupOwnedSnapshot()
    return parentScope.withParentForCleanup(() => cleanupOwnedSnapshot())
  }
  const iterateWithParentSnapshot = async function* (
    makeIterator: () => AsyncGenerator<SDKMessage, void>,
  ): AsyncGenerator<SDKMessage, void> {
    const scope = parentScope
    if (!scope) throw new Error('SDK parent scope is not initialized')
    const iterator = makeIterator()
    let completed = false
    let primaryError: unknown
    try {
      while (true) {
        const next = cleanupRequested
          ? await scope.withParentForCleanup(() => iterator.next())
          : await scope.withParent(() => iterator.next())
        if (next.done) {
          completed = true
          return
        }
        yield next.value
      }
    } catch (error) {
      primaryError = error
      throw error
    } finally {
      if (!completed) {
        try {
          await scope.withParentForCleanup(() => iterator.return(undefined))
        } catch (error) {
          // Secondary cleanup errors must not replace the caller's primary error.
          if (primaryError === undefined) throw error
        }
      }
    }
  }
  const withQueryControl = async <T>(
    read: (
      setup: NonNullable<Awaited<typeof setupPromise>>,
    ) => T | Promise<T>,
  ): Promise<T> => {
    if (cleanupRequested) throw new Error('SDK query is closed')
    activeControls++
    controlsDrained = false
    controlsDrainPromise ??= new Promise<void>(resolve => {
      notifyControlsDrained = resolve
    })
    try {
      const setup = await initialize()
      if (cleanupRequested) throw new Error('SDK query is closed')
      const deactivateEnvironment = activateQueryEnvironment(environmentOwner!)
      try {
        return await parentScope!.withParent(() => read(setup))
      } finally {
        deactivateEnvironment()
      }
    } finally {
      activeControls--
      if (activeControls === 0) {
        if (!generatorRunning) {
          if (environmentOwner) environmentOwner.running = false
          parentScope?.markIdle()
        }
        controlsDrained = true
        notifyControlsDrained?.()
        notifyControlsDrained = undefined
        controlsDrainPromise = undefined
      }
    }
  }
  const waitForControls = async () => {
    while (!controlsDrained) await controlsDrainPromise
  }
  const replaceMcpClients = async (
    setup: NonNullable<Awaited<typeof setupPromise>>,
    configs: Record<string, ScopedMcpServerConfig>,
  ) => {
    const previousNames = new Set(
      setup.appState.mcp.clients.map(client => client.name),
    )
    await cleanupClients(setup.appState.mcp.clients)
    for (const name of previousNames) fetchToolsForClient.cache.delete(name)
    setup.appState.mcp = {
      ...setup.appState.mcp,
      clients: [],
      tools: [],
      commands: [],
      resources: {},
    }
    await connectMcpConfigs({
      configs,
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
    if (cleanupRequested) {
      await cleanupClients(setup.appState.mcp.clients)
      setup.appState.mcp = {
        ...setup.appState.mcp,
        clients: [],
        tools: [],
        commands: [],
        resources: {},
      }
      throw new Error('SDK query is closed')
    }
    setup.tools = assembleSdkToolPool(setup.appState, options.tools)
  }
  const reconcilePluginMcp = async (
    setup: NonNullable<Awaited<typeof setupPromise>>,
  ) => {
    const { servers } = await getAllMcpConfigs()
    const configs = Object.fromEntries(
      Object.entries(servers).filter(([, config]) => {
        const type = config.type
        return type === undefined || type === 'stdio' || type === 'sse' ||
          type === 'http' || type === 'sdk'
      }),
    )
    for (const [name, config] of Object.entries(
      toScopedConfigs(options.mcpServers),
    )) {
      if (!(name in configs)) configs[name] = config
    }
    await replaceMcpClients(setup, configs)
  }
  const cleanupOnExternalAbort = () => {
    // Control-only and never-iterated queries have no active step and clean up
    // independently. A running step owns the runtime until it actually settles;
    // abort delivery alone is not that settlement barrier.
    const activeStep = activeGeneratorStep?.promise
    void (async () => {
      if (activeStep) {
        let timeout: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            activeStep,
            new Promise<never>((_, reject) => {
              timeout = setTimeout(() => {
                reject(new Error(
                  'Active generator step did not settle after abort; sandbox lease retained',
                ))
              }, 1000)
            }),
          ])
        } finally {
          if (timeout) clearTimeout(timeout)
        }
      }
      await cleanup()
    })().catch(error => {
      debug(`external-abort-cleanup:${String(error)}`)
    })
  }
  if (abortController.signal.aborted) queueMicrotask(cleanupOnExternalAbort)
  else {
    abortController.signal.addEventListener('abort', cleanupOnExternalAbort, {
      once: true,
    })
  }

  const originalNext = query.next.bind(query)
  query.next = async (value?: unknown) => {
    let step = activeGeneratorStep
    if (!step) {
      let settle!: () => void
      const promise = new Promise<void>(resolve => { settle = resolve })
      step = { promise, settle, pending: 0 }
      activeGeneratorStep = step
    }
    step.pending++
    try {
      return await originalNext(value)
    } finally {
      step.pending--
      // Multiple callers may queue next() on one generator. Only the last
      // pending result proves that none of them is still executing.
      if (step.pending === 0 && activeGeneratorStep === step) {
        settleActiveGeneratorStep()
      }
    }
  }

  const originalReturn = query.return.bind(query)
  query.return = async (value: void | undefined) => {
    channel.close()
    try {
      return await originalReturn(value)
    } finally {
      await cleanup()
    }
  }
  const originalThrow = query.throw.bind(query)
  query.throw = async (error?: unknown) => {
    channel.close()
    try {
      return await originalThrow(error)
    } finally {
      await cleanup()
    }
  }

  return Object.assign(query, {
    interrupt: async () => {
      currentTurnAbortController?.abort('interrupt')
    },
    setPermissionMode: async (mode: PermissionMode) => {
      return withQueryControl(({ appState }) => {
        Object.assign(appState, {
          toolPermissionContext: {
            ...appState.toolPermissionContext,
            mode,
          },
        })
      })
    },
    setModel: async (model?: string) => {
      return withQueryControl(async setup => {
        const readModel = () => setup.userSpecifiedModel
          ? parseUserSpecifiedModel(setup.userSpecifiedModel)
          : getMainLoopModel()
        const result = await switchModelWithHooks({
          fromModel: readModel(),
          toModel: model ? parseUserSpecifiedModel(model) : getDefaultMainLoopModel(),
          requestedModel: model ?? null,
          source: 'sdk',
          getMessages: () => setup.mutableMessages ?? [],
          getCurrentModel: readModel,
          apply: () => {
            setup.userSpecifiedModel = model
            Object.assign(setup.appState, { mainLoopModel: model ?? null })
          },
        })
        if (result.status === 'denied') throw new Error(result.reason)
      })
    },
    setMaxThinkingTokens: async (maxThinkingTokens: number | null) => {
      return withQueryControl(setup => {
        setup.thinkingConfig =
          maxThinkingTokens === null
            ? { type: 'disabled' }
            : { type: 'enabled', budgetTokens: maxThinkingTokens }
      })
    },
    supportedCommands: async () => {
      return withQueryControl(({ commands }) => commands.map(command => ({
        name: command.name,
        description: command.description,
        argumentHint: command.argumentHint,
      })))
    },
    supportedModels: async () => {
      return withQueryControl(() =>
        getModelOptions().map(model => ({
          value: model.value,
          label: model.label,
          description: model.description,
        })),
      )
    },
    mcpServerStatus: async () => {
      return withQueryControl(({ appState }) => toMcpStatus(appState.mcp.clients))
    },
    accountInfo: async () => {
      return withQueryControl(() => {
        const account = getOauthAccountInfo()
        if (!account) throw new Error('No authenticated account is available')
        return account
      })
    },
    rewindFiles: async (
      userMessageId: string,
      rewindOptions?: { dryRun?: boolean },
    ) => {
      return withQueryControl(setup => {
        if (options.enableFileCheckpointing === false) {
          return {
            canRewind: false,
            error: 'File checkpointing is not enabled for this SDK query',
          }
        }
        return setup.fileCheckpointing.rewindFiles(
          userMessageId,
          rewindOptions,
        )
      })
    },
    setMcpServers: async (servers: Record<string, McpServerConfig>) => {
      return withQueryControl(async setup => {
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
      if (cleanupRequested) {
        await cleanupClients(setup.appState.mcp.clients)
        setup.appState.mcp = {
          ...setup.appState.mcp,
          clients: [],
          tools: [],
          commands: [],
          resources: {},
        }
        throw new Error('SDK query is closed')
      }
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
      })
    },
    streamInput: async (stream: AsyncIterable<SDKUserMessage>) => {
      for await (const message of stream) channel.push(message)
    },
    close: async (reason?: string) => {
      abortController.abort(reason)
      try {
        await query.return(undefined)
      } catch (error) {
        // next() already delivered this permanent setup failure. close() is a
        // cleanup retry, not a second copy of the initialization error.
        if (!setupErrorWasDelivered || error !== deliveredSetupError) throw error
      }
    },
    getContextUsage: async () => {
      return withQueryControl(setup =>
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
    registerRepoRoot: async (
      directory: string,
      registerOptions?: {
        reloadClaudeMd?: boolean
        reloadPlugins?: boolean
        reloadSkills?: boolean
      },
    ) => {
      return withQueryControl(async setup => {
        const cwd = launchCwd
        const setAppState = (f: (prev: AppState) => AppState) => {
          Object.assign(setup.appState, f(setup.appState))
        }
        const refreshCommands = async () => {
          setup.commands = [
            ...await getCommands(cwd),
            ...setup.appState.mcp.commands,
          ]
        }
        return registerSdkRepoRoot({
          directory,
          cwd,
          launchAdditionalDirectories,
          registrationState,
          getAppState: () => setup.appState,
          setAppState,
          applyDirectories: async resolved => {
            setAppState(prev => ({
              ...prev,
              toolPermissionContext: applyPermissionUpdate(
                prev.toolPermissionContext,
                {
                  type: 'addDirectories',
                  directories: [resolved],
                  destination: 'session',
                },
              ),
            }))
            setup.tools = assembleSdkToolPool(setup.appState, options.tools)
          },
          refreshSandbox: () => SandboxManager.refreshConfig(),
          runDirectoryAdded: async resolved => {
            const task = (async () => {
              for await (const result of executeDirectoryAddedHooks(
                resolved,
                'register_repo_root',
                directoryAddedOwner.signal,
              )) {
                if (result.blockingError) {
                  debug(`directory-added:${result.blockingError.blockingError}`)
                }
                const message = result.message
                if (message && 'attachment' in message && message.attachment) {
                  const attachment = message.attachment
                  if (attachment.type === 'hook_system_message') {
                    debug(`directory-added:${attachment.content}`)
                  } else if (attachment.type === 'hook_non_blocking_error') {
                    debug(`directory-added:${attachment.stderr}`)
                  } else if (attachment.type === 'hook_error_during_execution') {
                    debug(`directory-added:${attachment.content}`)
                  } else if (attachment.type === 'hook_cancelled') {
                    debug('directory-added:hook cancelled or timed out')
                  }
                }
              }
            })()
            directoryAddedTasks.add(task)
            try {
              await task
            } finally {
              directoryAddedTasks.delete(task)
            }
          },
          reloadClaudeMd: registerOptions?.reloadClaudeMd
            ? resolved => {
                explicitlyReloadDirectoryClaudeMd(resolved)
                clearMemoryFileCaches()
                clearUserContextCache()
              }
            : undefined,
          reloadPlugins: registerOptions?.reloadPlugins
            ? async () => {
                await reloadSdkPlugins({
                  cwd,
                  loadCommands: getCommands,
                  mcpServers: toMcpStatus(setup.appState.mcp.clients),
                  agents: options.agents,
                  getAppState: () => setup.appState,
                  setAppState,
                })
                await reconcilePluginMcp(setup)
                await refreshCommands()
              }
            : undefined,
          reloadSkills: registerOptions?.reloadSkills
            ? async () => {
                clearCommandsCache()
                await refreshCommands()
              }
            : undefined,
          signal: abortController.signal,
        })
      })
    },
    reloadPlugins: async () => {
      return withQueryControl(async setup => {
        const response = await reloadSdkPlugins({
          cwd: launchCwd,
          loadCommands: getCommands,
          mcpServers: toMcpStatus(setup.appState.mcp.clients),
          agents: options.agents,
          getAppState: () => setup.appState,
          setAppState: f => {
            Object.assign(setup.appState, f(setup.appState))
          },
        })
        await reconcilePluginMcp(setup)
        setup.commands = [
          ...await getCommands(launchCwd),
          ...setup.appState.mcp.commands,
        ]
        return {
          ...response,
          commands: setup.commands.map(command => ({
            name: command.name,
            description: command.description,
            argumentHint: command.argumentHint || '',
          })),
          mcpServers: toMcpStatus(setup.appState.mcp.clients),
        }
      })
    },
    stopTask: async (taskId: string) => {
      return withQueryControl(setup => stopSdkTask(taskId, {
        getAppState: () => setup.appState,
        setAppState: f => {
          Object.assign(setup.appState, f(setup.appState))
        },
      }))
    },
    applyFlagSettings: async (settings: Record<string, unknown>) => {
      return withQueryControl(async setup => {
        const apply = async (includeModel: boolean) => {
          const incoming = { ...settings }
          if (!includeModel) delete incoming.model
          const enablesSandbox =
            !releaseSandboxLifecycleLease &&
            (incoming.sandbox as { enabled?: boolean } | undefined)?.enabled === true
          if (enablesSandbox) await ensureSandboxLifecycle()
          applySdkFlagSettings(incoming, !enablesSandbox)
          if (includeModel && 'model' in settings) {
            setup.userSpecifiedModel = settings.model == null
              ? undefined
              : String(settings.model)
            Object.assign(setup.appState, {
              mainLoopModel: setup.userSpecifiedModel ?? null,
            })
          }
          if (enablesSandbox) {
            await SandboxManager.initialize()
            settingsChangeDetector.notifyChange('flagSettings')
          }
        }
        if (!('model' in settings)) {
          await apply(false)
          return
        }
        const readModel = () => setup.userSpecifiedModel
          ? parseUserSpecifiedModel(setup.userSpecifiedModel)
          : getMainLoopModel()
        const result = await switchModelWithHooks({
          fromModel: readModel(),
          toModel: settings.model == null
            ? getDefaultMainLoopModel()
            : parseUserSpecifiedModel(String(settings.model)),
          requestedModel: settings.model == null ? null : String(settings.model),
          source: 'sdk',
          getMessages: () => setup.mutableMessages ?? [],
          getCurrentModel: readModel,
          apply: () => apply(true),
          applyOnUnchanged: () => apply(false),
        })
        if (result.status === 'denied') throw new Error(result.reason)
      })
    },
    getSettings: async () => {
      return withQueryControl(setup => getSdkSettings(setup.appState))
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
      return withQueryControl(async setup => {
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
        if (cleanupRequested) {
          await handle.teardown()
          throw new Error('SDK query is closed')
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
