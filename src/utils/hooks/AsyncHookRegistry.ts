import { readFile } from 'fs/promises'
import type {
  AsyncHookJSONOutput,
  HookEvent,
  SyncHookJSONOutput,
} from 'src/entrypoints/agentSdkTypes.js'
import { logForDebugging } from '../debug.js'
import {
  MASKED_ELICITATION_DIAGNOSTIC,
  maskElicitationDiagnostic,
  runWithElicitationDiagnosticScope,
  shouldMaskElicitationDiagnostic,
} from '../elicitationDiagnosticScope.js'
import { getQueryScopeCacheKey } from '../sdkQueryScope.js'
import type { ShellCommand } from '../ShellCommand.js'
import { invalidateSessionEnvCache } from '../sessionEnvironment.js'
import { jsonParse, jsonStringify } from '../slowOperations.js'
import { emitHookResponse, startHookProgressInterval } from './hookEvents.js'
import {
  redactTerminalSequenceForDiagnostics,
  redactTerminalSequenceTextForDiagnostics,
} from './terminalSequence.js'

export type PendingAsyncHook = {
  processId: string
  hookId: string
  hookName: string
  hookEvent: HookEvent | 'StatusLine' | 'FileSuggestion'
  toolName?: string
  pluginId?: string
  startTime: number
  timeout: number
  command: string
  responseAttachmentSent: boolean
  maskDiagnostic: boolean
  pollInFlight?: boolean
  finalization?: Promise<void>
  shellCommand?: ShellCommand
  stopProgressInterval: () => void
}

const pendingHooks = new Map<number, Map<string, PendingAsyncHook>>()

function hooksForOwner(
  ownerId: number,
  create = true,
): Map<string, PendingAsyncHook> {
  let hooks = pendingHooks.get(ownerId)
  if (!hooks && create) {
    hooks = new Map<string, PendingAsyncHook>()
    pendingHooks.set(ownerId, hooks)
  }
  return hooks ?? new Map<string, PendingAsyncHook>()
}

function currentOwnerHooks(): Map<string, PendingAsyncHook> {
  return hooksForOwner(getQueryScopeCacheKey())
}

async function readControlStdout(shellCommand: ShellCommand): Promise<string> {
  const stdout = await withFinalizeIoGrace(
    (async () => {
      try {
        await shellCommand.taskOutput.flush()
        return await readFile(shellCommand.taskOutput.path, 'utf8')
      } catch {
        return shellCommand.taskOutput.getStdout()
      }
    })(),
  )
  return stdout === FINALIZE_IO_TIMEOUT ? '' : stdout
}

export function registerPendingAsyncHook({
  processId,
  hookId,
  asyncResponse,
  hookName,
  hookEvent,
  command,
  shellCommand,
  toolName,
  pluginId,
}: {
  processId: string
  hookId: string
  asyncResponse: AsyncHookJSONOutput
  hookName: string
  hookEvent: HookEvent | 'StatusLine' | 'FileSuggestion'
  command: string
  shellCommand: ShellCommand
  toolName?: string
  pluginId?: string
}): void {
  const ownerId = getQueryScopeCacheKey()
  const ownerHooks = hooksForOwner(ownerId)
  const maskDiagnostic = shouldMaskElicitationDiagnostic()
  const timeout = asyncResponse.asyncTimeout || 15000 // Default 15s
  logForDebugging(
    `Hooks: Registering async hook ${processId} (${hookName}) with timeout ${timeout}ms`,
  )
  const stopProgressInterval = startHookProgressInterval({
    hookId,
    hookName,
    hookEvent,
    getOutput: () => runWithElicitationDiagnosticScope(maskDiagnostic, async () => {
      const taskOutput = ownerHooks.get(processId)?.shellCommand?.taskOutput
      if (!taskOutput) {
        return { stdout: '', stderr: '', output: '' }
      }
      const stdout = await taskOutput.getStdout()
      const stderr = taskOutput.getStderr()
      return {
        stdout: maskElicitationDiagnostic(stdout),
        stderr: maskElicitationDiagnostic(stderr),
        output: maskElicitationDiagnostic(stdout + stderr),
      }
    }),
  })
  ownerHooks.set(processId, {
    processId,
    hookId,
    hookName,
    hookEvent,
    toolName,
    pluginId,
    command,
    startTime: Date.now(),
    timeout,
    responseAttachmentSent: false,
    maskDiagnostic,
    shellCommand,
    stopProgressInterval,
  })
}

export function getPendingAsyncHooks(
  ownerId = getQueryScopeCacheKey(),
): PendingAsyncHook[] {
  return Array.from(hooksForOwner(ownerId, false).values()).filter(
    hook => !hook.responseAttachmentSent,
  )
}

const FINALIZE_IO_GRACE_MS = 100
const FINALIZE_IO_TIMEOUT = Symbol('finalize-io-timeout')

async function withFinalizeIoGrace<T>(
  operation: Promise<T>,
): Promise<T | typeof FINALIZE_IO_TIMEOUT> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation,
      new Promise<typeof FINALIZE_IO_TIMEOUT>(resolve => {
        timer = setTimeout(
          resolve,
          FINALIZE_IO_GRACE_MS,
          FINALIZE_IO_TIMEOUT,
        )
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function readFinalizeStdout(
  taskOutput: ShellCommand['taskOutput'],
): Promise<string> {
  // Terminal tasks can leave stdout pending forever. Allow one short final read
  // so completed output is delivered without letting shutdown hang on it.
  const stdout = await withFinalizeIoGrace(taskOutput.getStdout())
  return stdout === FINALIZE_IO_TIMEOUT ? '' : stdout
}

function finalizeHook(
  hook: PendingAsyncHook,
  exitCode: number,
  outcome: 'success' | 'error' | 'cancelled',
): Promise<void> {
  if (hook.finalization) return hook.finalization

  const finalization = runWithElicitationDiagnosticScope(
    hook.maskDiagnostic,
    async () => {
      hook.stopProgressInterval()
      const taskOutput = hook.shellCommand?.taskOutput
      const stdout = taskOutput ? await readFinalizeStdout(taskOutput) : ''
      const stderr = taskOutput?.getStderr() ?? ''
      hook.shellCommand?.cleanup()
      emitHookResponse({
        hookId: hook.hookId,
        hookName: hook.hookName,
        hookEvent: hook.hookEvent,
        output: stdout + stderr,
        stdout,
        stderr,
        exitCode,
        outcome,
      })
    },
  )
  hook.finalization = finalization
  void finalization.catch(() => {
    if (hook.finalization === finalization) {
      hook.finalization = undefined
    }
  })
  return finalization
}

export async function checkForAsyncHookResponses(
  filter: { hookEvent?: 'SessionStart'; excludeHookEvent?: 'SessionStart' } = {},
): Promise<Array<{
  processId: string
  response: SyncHookJSONOutput
  hookName: string
  hookEvent: HookEvent | 'StatusLine' | 'FileSuggestion'
  toolName?: string
  pluginId?: string
  stdout: string
  stderr: string
  maskDiagnostic: boolean
  exitCode?: number
}>> {
  const responses: Array<{
    processId: string
    response: SyncHookJSONOutput
    hookName: string
    hookEvent: HookEvent | 'StatusLine' | 'FileSuggestion'
    toolName?: string
    pluginId?: string
    stdout: string
    stderr: string
    maskDiagnostic: boolean
    exitCode?: number
  }> = []

  const ownerHooks = currentOwnerHooks()
  const pendingCount = ownerHooks.size
  logForDebugging(`Hooks: Found ${pendingCount} total hooks in registry`)

  // Snapshot hooks before processing — we'll mutate the map after.
  const hooks = Array.from(ownerHooks.values()).filter(
    hook =>
      (filter.hookEvent === undefined || hook.hookEvent === filter.hookEvent) &&
      hook.hookEvent !== filter.excludeHookEvent,
  )

  const settled = await Promise.allSettled(
    hooks.map(hook => runWithElicitationDiagnosticScope(hook.maskDiagnostic, async () => {
      if (hook.pollInFlight) return { type: 'skip' as const }
      hook.pollInFlight = true
      try {
        const stdout = hook.shellCommand
          ? await readFinalizeStdout(hook.shellCommand.taskOutput)
          : ''
        const stderr = hook.shellCommand?.taskOutput.getStderr() ?? ''
        logForDebugging(
          `Hooks: Checking hook ${hook.processId} (${hook.hookName}) - attachmentSent: ${hook.responseAttachmentSent}, stdout length: ${stdout.length}`,
        )

        if (!hook.shellCommand) {
          logForDebugging(
            `Hooks: Hook ${hook.processId} has no shell command, removing from registry`,
          )
          hook.stopProgressInterval()
          return { type: 'remove' as const, processId: hook.processId }
        }

        logForDebugging(`Hooks: Hook shell status ${hook.shellCommand.status}`)

        if (hook.shellCommand.status === 'killed') {
          logForDebugging(
            `Hooks: Hook ${hook.processId} is ${hook.shellCommand.status}, finalizing as cancelled`,
          )
          await finalizeHook(hook, 1, 'cancelled')
          return { type: 'remove' as const, processId: hook.processId }
        }

        if (Date.now() - hook.startTime >= hook.timeout) {
          hook.shellCommand.kill()
          await finalizeHook(hook, 1, 'cancelled')
          return { type: 'remove' as const, processId: hook.processId }
        }

        if (hook.shellCommand.status !== 'completed') {
          hook.pollInFlight = false
          return { type: 'skip' as const }
        }

        const controlStdout = await readControlStdout(hook.shellCommand)
        if (hook.responseAttachmentSent) {
          logForDebugging(
            `Hooks: Skipping hook ${hook.processId} - response already delivered`,
          )
          hook.stopProgressInterval()
          return { type: 'remove' as const, processId: hook.processId }
        }

        const execResult = await withFinalizeIoGrace(hook.shellCommand.result)
        const exitCode = execResult === FINALIZE_IO_TIMEOUT ? 1 : execResult.code
        if (!controlStdout.trim()) {
          logForDebugging(
            `Hooks: Finalizing hook ${hook.processId} with empty stdout`,
          )
          await finalizeHook(
            hook,
            exitCode,
            exitCode === 0 ? 'success' : 'error',
          )
          return { type: 'remove' as const, processId: hook.processId }
        }

        const lines = controlStdout.split('\n')
        logForDebugging(
          `Hooks: Processing ${lines.length} lines of stdout for ${hook.processId}`,
        )

        let response: SyncHookJSONOutput = {}
        for (const line of lines) {
          if (line.trim().startsWith('{')) {
            const diagnosticLine = redactTerminalSequenceTextForDiagnostics(line.trim())
            logForDebugging(
              `Hooks: Found JSON line: ${diagnosticLine.substring(0, 100)}...`,
            )
            try {
              const parsed = jsonParse(
                line.trim(),
                undefined,
                maskElicitationDiagnostic,
              )
              if (!('async' in parsed)) {
                logForDebugging(
                  `Hooks: Found sync response from ${hook.processId}: ${jsonStringify(redactTerminalSequenceForDiagnostics(parsed))}`,
                )
                response = parsed
                break
              }
            } catch {
              logForDebugging(
                `Hooks: Failed to parse JSON from ${hook.processId}: ${diagnosticLine}`,
              )
            }
          }
        }

        await finalizeHook(hook, exitCode, exitCode === 0 ? 'success' : 'error')
        hook.responseAttachmentSent = true

        return {
          type: 'response' as const,
          processId: hook.processId,
          isSessionStart: hook.hookEvent === 'SessionStart',
          payload: {
            processId: hook.processId,
            response: hook.maskDiagnostic ? {} : response,
            hookName: hook.hookName,
            hookEvent: hook.hookEvent,
            toolName: hook.toolName,
            pluginId: hook.pluginId,
            stdout: hook.maskDiagnostic ? MASKED_ELICITATION_DIAGNOSTIC : stdout,
            stderr: hook.maskDiagnostic ? MASKED_ELICITATION_DIAGNOSTIC : stderr,
            maskDiagnostic: hook.maskDiagnostic,
            exitCode,
          },
        }
      } catch (error) {
        hook.pollInFlight = false
        throw error
      }
    })),
  )

  // allSettled — isolate failures so one throwing callback doesn't orphan
  // already-applied side effects (responseAttachmentSent, finalizeHook) from others.
  let sessionStartCompleted = false
  for (const [index, s] of settled.entries()) {
    if (s.status !== 'fulfilled') {
      runWithElicitationDiagnosticScope(hooks[index]!.maskDiagnostic, () => {
        logForDebugging(
          `Hooks: checkForAsyncHookResponses callback rejected: ${s.reason}`,
          { level: 'error' },
        )
      })
      continue
    }
    const r = s.value
    if (r.type === 'remove') {
      ownerHooks.delete(r.processId)
    } else if (r.type === 'response') {
      responses.push(r.payload)
      ownerHooks.delete(r.processId)
      if (r.isSessionStart) sessionStartCompleted = true
    }
  }

  if (sessionStartCompleted) {
    logForDebugging(
      `Invalidating session env cache after SessionStart hook completed`,
    )
    invalidateSessionEnvCache()
  }

  logForDebugging(
    `Hooks: checkForNewResponses returning ${responses.length} responses`,
  )
  return responses
}

export function removeDeliveredAsyncHooks(processIds: string[]): void {
  const ownerHooks = currentOwnerHooks()
  for (const processId of processIds) {
    const hook = ownerHooks.get(processId)
    if (hook?.responseAttachmentSent) {
      logForDebugging(`Hooks: Removing delivered hook ${processId}`)
      hook.stopProgressInterval()
      ownerHooks.delete(processId)
    }
  }
}

export function hasPendingSessionStartHooks(): boolean {
  return getPendingAsyncHooks().some(hook => hook.hookEvent === 'SessionStart')
}

export async function finalizePendingAsyncHooks(
  filter: { excludeHookEvent?: 'SessionStart' } = {},
): Promise<void> {
  const ownerId = getQueryScopeCacheKey()
  const ownerHooks = currentOwnerHooks()
  const hooks = Array.from(ownerHooks.values()).filter(
    hook => hook.hookEvent !== filter.excludeHookEvent,
  )
  const settled = await Promise.allSettled(
    hooks.map(hook => runWithElicitationDiagnosticScope(hook.maskDiagnostic, async () => {
      if (hook.shellCommand?.status === 'completed') {
        const finalization = hook.finalization
        const result = await withFinalizeIoGrace(hook.shellCommand.result)
        const exitCode = result === FINALIZE_IO_TIMEOUT ? 1 : result.code
        if (finalization) {
          await finalization
        } else {
          await finalizeHook(
            hook,
            exitCode,
            exitCode === 0 ? 'success' : 'error',
          )
        }
      } else {
        if (hook.shellCommand && hook.shellCommand.status !== 'killed') {
          hook.shellCommand.kill()
        }
        await finalizeHook(hook, 1, 'cancelled')
      }
      if (ownerHooks.get(hook.processId) === hook) {
        ownerHooks.delete(hook.processId)
      }
    })),
  )
  if (ownerHooks.size === 0) pendingHooks.delete(ownerId)
  const errors = settled.flatMap((result, index) =>
    result.status === 'rejected'
      ? [runWithElicitationDiagnosticScope(
          hooks[index]!.maskDiagnostic,
          () => maskElicitationDiagnostic(result.reason),
        )]
      : [],
  )
  if (errors.length > 0) {
    throw new AggregateError(errors, 'Failed to finalize async hooks')
  }
}

// Test utility function to clear all hooks
export function clearAllAsyncHooks(): void {
  for (const ownerHooks of pendingHooks.values()) {
    for (const hook of ownerHooks.values()) {
      hook.stopProgressInterval()
      if (hook.shellCommand && hook.shellCommand.status !== 'killed') {
        hook.shellCommand.kill()
      }
      hook.shellCommand?.cleanup()
    }
  }
  pendingHooks.clear()
}
