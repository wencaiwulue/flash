/**
 * Hook execution observations. Print uses the host handler; classic SDK uses
 * the current SdkQueryScope store so overlapping owners never share handlers.
 */
import { randomUUID } from 'crypto'
import { HOOK_EVENTS } from 'src/entrypoints/sdk/coreTypes.js'
import type { StdoutMessage } from 'src/entrypoints/sdk/controlTypes.js'
import { getSessionId } from '../../bootstrap/state.js'
import { logForDebugging } from '../debug.js'
import { maskElicitationDiagnostic } from '../elicitationDiagnosticScope.js'
import { getQueryScope, getScopedStore } from '../sdkQueryScope.js'
import { redactTerminalSequenceTextForDiagnostics } from './terminalSequence.js'

const ALWAYS_EMITTED_HOOK_EVENTS = ['SessionStart', 'Setup'] as const
const MAX_PENDING_EVENTS = 100

export type HookStartedEvent = {
  type: 'started'
  hookId: string
  hookName: string
  hookEvent: string
}

export type HookProgressEvent = {
  type: 'progress'
  hookId: string
  hookName: string
  hookEvent: string
  stdout: string
  stderr: string
  output: string
}

export type HookResponseEvent = {
  type: 'response'
  hookId: string
  hookName: string
  hookEvent: string
  output: string
  stdout: string
  stderr: string
  exitCode?: number
  outcome: 'success' | 'error' | 'cancelled'
}

export type HookExecutionEvent =
  | HookStartedEvent
  | HookProgressEvent
  | HookResponseEvent
export type HookEventHandler = (event: HookExecutionEvent) => void

type ScopedEvents = {
  handler: HookEventHandler | null
  enabled: boolean
  pending: HookExecutionEvent[]
}

const scopedKey = Symbol('wp2-scoped-hook-events')
const pendingEvents: HookExecutionEvent[] = []
let eventHandler: HookEventHandler | null = null
let allHookEventsEnabled = false

function scoped(create = true): ScopedEvents | undefined {
  if (getQueryScope().id === 0) return undefined
  if (!create) return undefined
  return getScopedStore(scopedKey, (): ScopedEvents => ({
    handler: null,
    enabled: false,
    pending: [],
  }))
}

function appendPending(
  events: HookExecutionEvent[],
  event: HookExecutionEvent,
): void {
  events.push(event)
  if (events.length > MAX_PENDING_EVENTS) events.shift()
}

export function registerHookEventHandler(
  handler: HookEventHandler | null,
): void {
  const owner = scoped()
  if (owner) {
    owner.handler = handler
    if (handler && owner.pending.length > 0) {
      for (const event of owner.pending.splice(0)) handler(event)
    }
    return
  }
  eventHandler = handler
  if (handler && pendingEvents.length > 0) {
    for (const event of pendingEvents.splice(0)) handler(event)
  }
}

export function registerHookEventDisplay(
  write: (message: StdoutMessage) => void,
): void {
  registerHookEventHandler(event => {
    const message: StdoutMessage = (() => {
      switch (event.type) {
        case 'started':
          return {
            type: 'system' as const,
            subtype: 'hook_started' as const,
            hook_id: event.hookId,
            hook_name: event.hookName,
            hook_event: event.hookEvent,
            uuid: randomUUID(),
            session_id: getSessionId(),
          }
        case 'progress':
          return {
            type: 'system' as const,
            subtype: 'hook_progress' as const,
            hook_id: event.hookId,
            hook_name: event.hookName,
            hook_event: event.hookEvent,
            stdout: event.stdout,
            stderr: event.stderr,
            output: event.output,
            uuid: randomUUID(),
            session_id: getSessionId(),
          }
        case 'response':
          return {
            type: 'system' as const,
            subtype: 'hook_response' as const,
            hook_id: event.hookId,
            hook_name: event.hookName,
            hook_event: event.hookEvent,
            output: event.output,
            stdout: event.stdout,
            stderr: event.stderr,
            exit_code: event.exitCode,
            outcome: event.outcome,
            uuid: randomUUID(),
            session_id: getSessionId(),
          }
      }
    })()
    write(message)
  })
}

function emit(event: HookExecutionEvent): void {
  const owner = scoped()
  if (owner) {
    if (owner.handler) owner.handler(event)
    else appendPending(owner.pending, event)
    return
  }
  if (eventHandler) eventHandler(event)
  else appendPending(pendingEvents, event)
}

function shouldEmit(hookEvent: string): boolean {
  if ((ALWAYS_EMITTED_HOOK_EVENTS as readonly string[]).includes(hookEvent)) {
    return true
  }
  const enabled = scoped()?.enabled ?? allHookEventsEnabled
  return enabled && (HOOK_EVENTS as readonly string[]).includes(hookEvent)
}

export function emitHookStarted(
  hookId: string,
  hookName: string,
  hookEvent: string,
): void {
  if (shouldEmit(hookEvent)) {
    emit({ type: 'started', hookId, hookName, hookEvent })
  }
}

export function emitHookProgress(data: {
  hookId: string
  hookName: string
  hookEvent: string
  stdout: string
  stderr: string
  output: string
}): void {
  if (shouldEmit(data.hookEvent)) {
    emit({
      type: 'progress',
      ...data,
      stdout: maskElicitationDiagnostic(data.stdout),
      stderr: maskElicitationDiagnostic(data.stderr),
      output: maskElicitationDiagnostic(data.output),
    })
  }
}

export function startHookProgressInterval(params: {
  hookId: string
  hookName: string
  hookEvent: string
  getOutput: () => Promise<{ stdout: string; stderr: string; output: string }>
  intervalMs?: number
}): () => void {
  if (!shouldEmit(params.hookEvent)) return () => {}

  let lastEmittedOutput = ''
  let stopped = false
  const interval = setInterval(() => {
    void params
      .getOutput()
      .then(({ stdout, stderr, output }) => {
        if (stopped || output === lastEmittedOutput) return
        lastEmittedOutput = output
        emitHookProgress({
          hookId: params.hookId,
          hookName: params.hookName,
          hookEvent: params.hookEvent,
          stdout,
          stderr,
          output,
        })
      })
      .catch(() => {
        if (!stopped) {
          logForDebugging(`Hook progress read failed for ${params.hookEvent}`)
        }
      })
  }, params.intervalMs ?? 1000)
  interval.unref()

  return () => {
    // Detach event delivery; an arbitrary getOutput promise cannot be cancelled.
    stopped = true
    clearInterval(interval)
  }
}

export function emitHookResponse(data: {
  hookId: string
  hookName: string
  hookEvent: string
  output: string
  stdout: string
  stderr: string
  exitCode?: number
  outcome: 'success' | 'error' | 'cancelled'
}): void {
  const diagnosticData = {
    ...data,
    stdout: maskElicitationDiagnostic(data.stdout),
    stderr: maskElicitationDiagnostic(data.stderr),
    output: maskElicitationDiagnostic(data.output),
  }
  const outputToLog = redactTerminalSequenceTextForDiagnostics(
    diagnosticData.stdout || diagnosticData.stderr || diagnosticData.output,
  )
  if (outputToLog) {
    logForDebugging(
      `Hook ${data.hookName} (${data.hookEvent}) ${data.outcome}:\n${outputToLog}`,
    )
  }
  if (shouldEmit(data.hookEvent)) {
    emit({ type: 'response', ...diagnosticData })
  }
}

export function setAllHookEventsEnabled(enabled: boolean): void {
  const owner = scoped()
  if (owner) owner.enabled = enabled
  else allHookEventsEnabled = enabled
}

export function clearHookEventState(): void {
  eventHandler = null
  pendingEvents.length = 0
  allHookEventsEnabled = false
}
