import { getMainThreadAgentType } from '../bootstrap/state.js'
import type { AppState } from '../state/AppState.js'
import type { ExitReason } from '../entrypoints/agentSdkTypes.js'
import type { Command } from '../types/command.js'
import type { HookResultMessage, Message } from '../types/message.js'
import { createAttachmentMessage } from './attachments.js'
import { logForDebugging } from './debug.js'
import { withDiagnosticsTiming } from './diagLogs.js'
import { isBareMode } from './envUtils.js'
import { addWatchPaths, getWatchPathsVersion, updateWatchPaths } from './hooks/fileChangedWatcher.js'
import { shouldAllowManagedHooksOnly } from './hooks/hooksConfigSnapshot.js'
import {
  checkForAsyncHookResponses,
} from './hooks/AsyncHookRegistry.js'
import {
  executeSessionEndHooks,
  executeSessionStartHooks,
  executeSetupHooks,
  getSessionEndHookTimeoutMs,
  type SessionStartSource,
} from './hooks.js'
import { logError } from './log.js'
import { loadPluginHooks } from './plugins/loadPluginHooks.js'
import { getScopedStore } from './sdkQueryScope.js'
import { cacheSessionTitle } from './sessionStorage.js'
import { getTokenCountFromUsage, getTokenUsage } from './tokens.js'
import { MODEL_COSTS } from './modelCost.js'
import { firstPartyNameToCanonical } from './model/model.js'
import { isAbsolute } from 'node:path'
import type { SyncHookJSONOutput } from '../entrypoints/agentSdkTypes.js'

export type { SessionStartSource } from './hooks.js'
export type SessionStartHooksOptions = {
  sessionId?: string
  agentType?: string
  model?: string
  sessionTitle?: string
  resumedMessages?: readonly Message[]
  forceSyncExecution?: boolean
}
export type ResumeCacheFields = {
  seconds_since_last_response?: number
  context_tokens?: number
  prompt_cache_likely_expired?: boolean
  estimated_cache_write_usd?: number
}

type SessionStartState = {
  pendingInitial?: string
  lateInitial?: string
  initialAssigned: boolean
  reloadSkills: boolean
  reloadPromise?: Promise<Command[]>
}
const stateKey = Symbol('session-start-state')
function state(): SessionStartState {
  return getScopedStore(stateKey, () => ({ initialAssigned: false, reloadSkills: false }))
}

type SessionEndLease = { armed: boolean; completed: boolean; promise?: Promise<void> }
const endLeaseKey = Symbol('session-end-lease')
function endLease(): SessionEndLease {
  return getScopedStore(endLeaseKey, () => ({ armed: false, completed: false }))
}
export function armSessionEndHooks(newLifecycle: boolean): void {
  const lease = endLease()
  if (newLifecycle && lease.completed) {
    lease.promise = undefined
    lease.completed = false
  }
  lease.armed = true
}
export function runSessionEndHooksOnce(
  reason: ExitReason,
  options: {
    getAppState?: () => AppState
    setAppState?: (updater: (prev: AppState) => AppState) => void
    signal?: AbortSignal
    extraHookTimeoutsSeconds?: readonly (number | undefined)[]
  } = {},
): Promise<void> {
  const lease = endLease()
  if (lease.promise) return lease.promise
  if (!lease.armed) return Promise.resolve()
  lease.armed = false
  lease.promise = (async () => {
    const controller = new AbortController()
    const budgetMs = getSessionEndHookTimeoutMs(options.extraHookTimeoutsSeconds ?? [])
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const executor = executeSessionEndHooks(reason, {
        getAppState: options.getAppState,
        setAppState: options.setAppState,
        signal: controller.signal,
        timeoutMs: budgetMs,
      })
      const observedExecutor = executor.catch(error => {
        logForDebugging(`SessionEnd cleanup failed: ${String(error).slice(0, 160)}`, { level: 'error' })
      })
      await Promise.race([
        observedExecutor,
        new Promise<void>(resolve => {
          timer = setTimeout(() => {
            controller.abort('session-end-budget')
            resolve()
          }, budgetMs)
        }),
      ])
    } catch (error) {
      logForDebugging(`SessionEnd cleanup failed: ${String(error).slice(0, 160)}`, { level: 'error' })
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      lease.completed = true
    }
  })()
  return lease.promise
}

export function deriveResumeCacheFields(
  messages: readonly Message[],
  model: string | undefined,
  nowMs = Date.now(),
): ResumeCacheFields {
  const last = messages.findLast(message => getTokenUsage(message) !== undefined)
  const usage = last ? getTokenUsage(last) : undefined
  const timestamp = last ? Date.parse(last.timestamp) : NaN
  if (!last || !usage || !model || !Number.isFinite(timestamp)) return {}
  const creation = (usage as unknown as {
    cache_creation?: { ephemeral_1h_input_tokens?: number }
  }).cache_creation
  const ttlMs = (creation?.ephemeral_1h_input_tokens ?? 0) > 0 ? 3_600_000 : 300_000
  const elapsedMs = Math.max(0, nowMs - timestamp)
  const contextTokens = getTokenCountFromUsage(usage)
  const canonical = firstPartyNameToCanonical(model)
  const modelCosts = Object.hasOwn(MODEL_COSTS, canonical) ? MODEL_COSTS[canonical] : undefined
  return {
    seconds_since_last_response: Math.floor(elapsedMs / 1000),
    context_tokens: contextTokens,
    prompt_cache_likely_expired: elapsedMs > ttlMs,
    ...(modelCosts ? {
      estimated_cache_write_usd:
        contextTokens * modelCosts.promptCacheWriteTokens / 1_000_000,
    } : {}),
  }
}

export function takeInitialUserMessage(): string | undefined {
  const current = state()
  const value = current.pendingInitial
  current.pendingInitial = undefined
  return value
}

export function takeLateInitialUserMessage(): string | undefined {
  const current = state()
  const value = current.lateInitial
  current.lateInitial = undefined
  return value
}

export function takeSessionStartReloadSkills(): boolean {
  const current = state()
  const value = current.reloadSkills
  current.reloadSkills = false
  return value
}

export function reloadSkillsAfterSessionStart(cwd: string): Promise<Command[] | undefined> {
  const current = state()
  if (current.reloadPromise) return current.reloadPromise
  if (!takeSessionStartReloadSkills()) return Promise.resolve(undefined)
  const promise = (async () => {
    const { clearCommandsCache, getCommands } = await import('../commands.js')
    clearCommandsCache()
    const commands = await getCommands(cwd)
    logForDebugging('SessionStart skill reload completed')
    return commands
  })()
  current.reloadPromise = promise
  void promise.then(
    () => {
      if (current.reloadPromise === promise) current.reloadPromise = undefined
    },
    () => {
      if (current.reloadPromise === promise) {
        current.reloadPromise = undefined
        current.reloadSkills = true
      }
    },
  )
  return promise
}

export function captureLateSessionStartResponse(
  response: SyncHookJSONOutput,
  pluginId?: string,
): string | undefined {
  const output = response.hookSpecificOutput
  if (output?.hookEventName !== 'SessionStart') return undefined
  const current = state()
  if (!pluginId && !current.initialAssigned && output.initialUserMessage) {
    current.initialAssigned = true
    current.lateInitial = output.initialUserMessage
  }
  if (output.reloadSkills === true) current.reloadSkills = true
  if (output.watchPaths) addWatchPaths(output.watchPaths.filter(isAbsolute))
  return current.lateInitial
}

export type LateSessionStartPollResult = {
  messages: HookResultMessage[]
  initialUserMessage?: string
}

export async function pollLateSessionStartResponses(): Promise<LateSessionStartPollResult> {
  const responses = await checkForAsyncHookResponses({ hookEvent: 'SessionStart' })
  const messages: HookResultMessage[] = []
  let initialUserMessage: string | undefined
  for (const item of responses) {
    initialUserMessage = captureLateSessionStartResponse(item.response, item.pluginId) ?? initialUserMessage
    messages.push(createAttachmentMessage({
      type: 'async_hook_response', processId: item.processId,
      hookName: item.hookName, hookEvent: item.hookEvent,
      toolName: item.toolName, response: item.response,
      stdout: item.stdout, stderr: item.stderr, exitCode: item.exitCode,
    }))
  }
  return { messages, initialUserMessage: takeLateInitialUserMessage() ?? initialUserMessage }
}

export function clearSessionStartStateForTesting(): void {
  const current = state()
  current.pendingInitial = undefined
  current.lateInitial = undefined
  current.initialAssigned = false
  current.reloadSkills = false
  current.reloadPromise = undefined
}

export async function processSessionStartHooks(
  source: SessionStartSource,
  options: SessionStartHooksOptions = {},
): Promise<HookResultMessage[]> {
  if (isBareMode()) return []
  const watchPathsVersion = getWatchPathsVersion()
  const current = state()
  current.pendingInitial = undefined
  current.lateInitial = undefined
  current.initialAssigned = false
  current.reloadSkills = false
  current.reloadPromise = undefined
  const hookMessages: HookResultMessage[] = []
  const additionalContexts: string[] = []
  let watchPaths: string[] | undefined
  let canonicalTitle: string | undefined
  let aliasTitle: string | undefined
  try {
    if (shouldAllowManagedHooksOnly()) {
      logForDebugging('Skipping plugin hooks - allowManagedHooksOnly is enabled')
    } else {
      try {
        await withDiagnosticsTiming('load_plugin_hooks', () => loadPluginHooks())
      } catch (error) {
        logError(error instanceof Error ? error : new Error(String(error)))
        logForDebugging('Failed to load plugin hooks; continuing without them', { level: 'warn' })
      }
    }
    const cache = source === 'resume' || source === 'fork'
      ? deriveResumeCacheFields(options.resumedMessages ?? [], options.model)
      : {}
    const fields = {
      ...(options.sessionTitle === undefined ? {} : { session_title: options.sessionTitle }),
      ...cache,
    }
    for await (const result of executeSessionStartHooks(
      source, options.sessionId, options.agentType ?? getMainThreadAgentType(),
      options.model, undefined, undefined, options.forceSyncExecution, fields,
    )) {
      if (result.message) hookMessages.push(result.message)
      if (result.additionalContexts) additionalContexts.push(...result.additionalContexts)
      if (result.plainTextOutput) additionalContexts.push(result.plainTextOutput)
      if (!current.initialAssigned && result.initialUserMessage) {
        current.initialAssigned = true
        current.pendingInitial = result.initialUserMessage
      }
      if (result.watchPaths !== undefined) {
        watchPaths = [...(watchPaths ?? []), ...result.watchPaths.filter(isAbsolute)]
      }
      if ((source === 'startup' || source === 'resume' || source === 'fork')) {
        if (result.sessionTitle !== undefined) canonicalTitle = result.sessionTitle
        if (result.title !== undefined) aliasTitle = result.title
      }
      if (result.reloadSkills === true) current.reloadSkills = true
    }
    if (watchPaths !== undefined) {
      const paths = [...new Set(watchPaths)]
      if (getWatchPathsVersion() !== watchPathsVersion) addWatchPaths(paths)
      else updateWatchPaths(paths)
    }
    if (additionalContexts.length > 0) {
      hookMessages.push(createAttachmentMessage({
        type: 'hook_additional_context', content: additionalContexts,
        hookName: 'SessionStart', toolUseID: 'SessionStart', hookEvent: 'SessionStart',
      }))
    }
    const title = canonicalTitle ?? aliasTitle
    if (title !== undefined) cacheSessionTitle(title)
    armSessionEndHooks(source !== 'compact')
    return hookMessages
  } catch (error) {
    clearSessionStartStateForTesting()
    if (getWatchPathsVersion() === watchPathsVersion) updateWatchPaths([])
    throw error
  }
}

export async function processSetupHooks(
  trigger: 'init' | 'maintenance',
  { forceSyncExecution }: { forceSyncExecution?: boolean } = {},
): Promise<HookResultMessage[]> {
  if (isBareMode()) return []
  const hookMessages: HookResultMessage[] = []
  const additionalContexts: string[] = []
  if (shouldAllowManagedHooksOnly()) {
    logForDebugging('Skipping plugin hooks - allowManagedHooksOnly is enabled')
  } else {
    try {
      await loadPluginHooks()
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      logForDebugging(
        `Warning: Failed to load plugin hooks. Setup hooks from plugins will not execute. Error: ${errorMessage}`,
        { level: 'warn' },
      )
    }
  }
  for await (const hookResult of executeSetupHooks(
    trigger, undefined, undefined, forceSyncExecution,
  )) {
    if (hookResult.message) hookMessages.push(hookResult.message)
    if (hookResult.additionalContexts && hookResult.additionalContexts.length > 0) {
      additionalContexts.push(...hookResult.additionalContexts)
    }
  }
  if (additionalContexts.length > 0) {
    hookMessages.push(createAttachmentMessage({
      type: 'hook_additional_context',
      content: additionalContexts,
      hookName: 'Setup',
      toolUseID: 'Setup',
      hookEvent: 'Setup',
    }))
  }
  return hookMessages
}
