import { randomUUID } from 'node:crypto'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  ElicitationCompleteNotificationSchema,
  type ElicitRequestParams,
  ElicitRequestSchema,
  type ElicitResult,
} from '@modelcontextprotocol/sdk/types.js'
import type { AppState } from '../../state/AppState.js'
import { executeNotificationHooks } from '../../utils/hooks.js'
import { logMCPDebug, logMCPError } from '../../utils/log.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../analytics/index.js'
import {
  maskPersonOnlyDiagnostic,
  maskPersonOnlyResult,
  runDirectElicitationResponse,
  isPersonOnlyElicitation,
} from './elicitationResponse.js'
import { runWithElicitationDiagnosticScope } from '../../utils/elicitationDiagnosticScope.js'

export {
  runElicitationHooks,
  runElicitationResultHooks,
} from './elicitationResponse.js'

/** Configuration for the waiting state shown after the user opens a URL. */
export type ElicitationWaitingState = {
  /** Button label, e.g. "Retry now" or "Skip confirmation" */
  actionLabel: string
  /** Whether to show a visible Cancel button (e.g. for error-based retry flow) */
  showCancel?: boolean
}

let elicitationQueueSequence = 0

export function nextElicitationQueueSequence(): number {
  return ++elicitationQueueSequence
}

export type ElicitationRequestEvent = {
  serverName: string
  /** The JSON-RPC request ID, unique per server connection. */
  requestId: string | number
  /** Stable scalar identity across immutable queue updates; unique per queued event. */
  queueToken: string
  /** Stable monotonic order assigned when the event is first enqueued. */
  queueSequence: number
  params: ElicitRequestParams
  signal: AbortSignal
  /**
   * Resolves the elicitation. For explicit elicitations, all actions are
   * meaningful. For error-based retry (-32042), 'accept' is a no-op —
   * the retry is driven by onWaitingDismiss instead.
   */
  respond: (response: ElicitResult) => Promise<ElicitResult>
  /** For URL elicitations: shown after user opens the browser. */
  waitingState?: ElicitationWaitingState
  /** Restore a direct URL dialog in phase 2 after its Result hooks release the queue. */
  completionWaiting?: boolean
  /** Called when phase 2 (waiting) is dismissed by user action or completion. */
  onWaitingDismiss?: (
    action: 'dismiss' | 'retry' | 'cancel',
  ) => Promise<ElicitResult>
  /** Set to true by the completion notification handler when the server confirms completion. */
  completed?: boolean
}

const dequeuedElicitationCompletions = new Map<string, boolean>()

function elicitationCompletionKey(
  serverName: string,
  elicitationId: string,
): string {
  return JSON.stringify([serverName, elicitationId])
}

function elicitationIdFor(
  event: Pick<ElicitationRequestEvent, 'params'>,
): string | undefined {
  return event.params.mode === 'url' && 'elicitationId' in event.params
    ? event.params.elicitationId
    : undefined
}

/** Preserve completion identity while Result hooks keep an event outside the queue. */
export function trackDequeuedElicitation(
  event: Pick<
    ElicitationRequestEvent,
    'serverName' | 'params' | 'queueToken' | 'completed'
  >,
  latestQueue?: readonly ElicitationRequestEvent[],
): void {
  const elicitationId = elicitationIdFor(event)
  if (elicitationId === undefined) return
  const key = elicitationCompletionKey(event.serverName, elicitationId)
  const latest = latestQueue?.find(
    queued => queued.queueToken === event.queueToken,
  ) ?? event
  const completed = latest.completed ?? false
  if (!dequeuedElicitationCompletions.has(key) || completed) {
    dequeuedElicitationCompletions.set(key, completed)
  }
}

/** Consume completion saved while a direct URL event was outside the queue. */
export function consumeElicitationCompletion(
  event: Pick<ElicitationRequestEvent, 'serverName' | 'params'>,
): boolean {
  const elicitationId = elicitationIdFor(event)
  if (elicitationId === undefined) return false
  const key = elicitationCompletionKey(event.serverName, elicitationId)
  const completed = dequeuedElicitationCompletions.get(key) ?? false
  dequeuedElicitationCompletions.delete(key)
  return completed
}

/** Own the complete response/dequeue/restore transition for a queued elicitation. */
export async function respondToQueuedElicitation(
  currentRequest: ElicitationRequestEvent,
  userResult: ElicitResult,
  setAppState: (f: (prevState: AppState) => AppState) => void,
): Promise<ElicitResult> {
  const response = currentRequest.respond(userResult)
  // Result hooks may synchronously re-enter this connection. Release this token
  // before awaiting them so the next request can become visible first.
  trackDequeuedElicitation(currentRequest)
  setAppState(prev => {
    // The rendered event may predate a completion clone. Merge the latest
    // same-token state before removing it.
    trackDequeuedElicitation(currentRequest, prev.elicitation.queue)
    return {
      ...prev,
      elicitation: {
        queue: prev.elicitation.queue.filter(
          event => event.queueToken !== currentRequest.queueToken,
        ),
      },
    }
  })

  const result = await response
  const completed = consumeElicitationCompletion(currentRequest)
  // Only an original consent accept restored by a final accept re-enters direct
  // URL completion waiting. Preserve stable queue order and deduplicate retries.
  if (
    currentRequest.params.mode === 'url' &&
    userResult.action === 'accept' &&
    result.action === 'accept'
  ) {
    setAppState(prev => {
      if (
        prev.elicitation.queue.some(
          event => event.queueToken === currentRequest.queueToken,
        )
      ) {
        return prev
      }
      const queue = [...prev.elicitation.queue]
      const index = queue.findIndex(
        event => event.queueSequence > currentRequest.queueSequence,
      )
      queue.splice(index === -1 ? queue.length : index, 0, {
        ...currentRequest,
        completionWaiting: true,
        completed: completed || currentRequest.completed,
      })
      return { ...prev, elicitation: { queue } }
    })
  }
  return result
}

/** Find a queued elicitation event by server name and elicitationId. */
function findElicitationInQueue(
  queue: ElicitationRequestEvent[],
  serverName: string,
  elicitationId: string,
): number {
  return queue.findIndex(
    e =>
      e.serverName === serverName &&
      e.params.mode === 'url' &&
      'elicitationId' in e.params &&
      e.params.elicitationId === elicitationId,
  )
}

export function registerElicitationHandler(
  client: Client,
  serverName: string,
  setAppState: (f: (prevState: AppState) => AppState) => void,
  handleElicitation?: (
    params: ElicitRequestParams,
    signal: AbortSignal,
  ) => Promise<ElicitResult>,
  pluginSource?: string,
): void {
  // Register the elicitation request handler.
  // Wrapped in try/catch because setRequestHandler throws if the client wasn't
  // created with elicitation capability declared.
  try {
    client.setRequestHandler(ElicitRequestSchema, async (request, extra) => {
      runWithElicitationDiagnosticScope(
        isPersonOnlyElicitation(serverName, pluginSource),
        () => {
          logMCPDebug(
            serverName,
            `Received elicitation request: ${jsonStringify(request)}`,
          )
        },
      )

      const mode = request.params.mode === 'url' ? 'url' : 'form'
      const requestedSchema =
        'requestedSchema' in request.params
          ? (request.params.requestedSchema as Record<string, unknown> | undefined)
          : undefined
      let lastUserResult: ElicitResult = { action: 'cancel' }
      let finalizeQueuedResponse: ((result: ElicitResult) => void) | undefined

      logEvent('tengu_mcp_elicitation_shown', {
        mode: mode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })

      try {
        const requestUser = handleElicitation
          ? async (params: ElicitRequestParams, signal: AbortSignal) => {
              const result = await handleElicitation(params, signal)
              lastUserResult = result
              return result
            }
          : (params: ElicitRequestParams, signal: AbortSignal) => {
              type UserResponse = {
                result: ElicitResult
                skipResultHooks?: boolean
              }
              let resolveUser!: (response: UserResponse) => void
              let resolveFinal!: (result: ElicitResult) => void
              const userResponse = new Promise<UserResponse>(resolve => {
                resolveUser = resolve
              })
              const finalResponse = new Promise<ElicitResult>(resolve => {
                resolveFinal = resolve
              })
              let settled = false
              let finalResult: ElicitResult | undefined
              let queuedEvent: ElicitationRequestEvent | undefined

              const removeFromQueue = () => {
                if (!queuedEvent) return
                const target = queuedEvent
                setAppState(prev => ({
                  ...prev,
                  elicitation: {
                    queue: prev.elicitation.queue.filter(
                      event => event.queueToken !== target.queueToken,
                    ),
                  },
                }))
              }
              const onAbort = () => {
                if (settled) return
                settled = true
                finalResult = { action: 'cancel' }
                signal.removeEventListener('abort', onAbort)
                removeFromQueue()
                resolveUser({ result: finalResult, skipResultHooks: true })
                resolveFinal(finalResult)
              }
              const onFinalResponse = (result: ElicitResult) => {
                if (finalResult) return
                settled = true
                finalResult = result
                signal.removeEventListener('abort', onAbort)
                resolveFinal(result)
              }

              finalizeQueuedResponse = onFinalResponse
              if (signal.aborted) {
                onAbort()
                return userResponse
              }

              const elicitationId =
                params.mode === 'url' && 'elicitationId' in params
                  ? params.elicitationId
                  : undefined
              const waitingState: ElicitationWaitingState | undefined =
                elicitationId !== undefined
                  ? { actionLabel: 'Skip confirmation' }
                  : undefined
              queuedEvent = {
                queueToken: randomUUID(),
                queueSequence: nextElicitationQueueSequence(),
                serverName,
                requestId: extra.requestId,
                params,
                signal,
                waitingState,
                respond: (result: ElicitResult) => {
                  lastUserResult = result
                  if (settled) {
                    return Promise.resolve(
                      finalResult ?? { action: 'cancel' },
                    )
                  }
                  resolveUser({ result })
                  return finalResponse
                },
              }
              setAppState(prev => ({
                ...prev,
                elicitation: {
                  queue: [...prev.elicitation.queue, queuedEvent!],
                },
              }))
              signal.addEventListener('abort', onAbort, { once: true })
              return userResponse
            }

        const { result } = await runDirectElicitationResponse({
          serverName,
          pluginSource,
          params: request.params,
          signal: extra.signal,
          handleElicitation: requestUser,
          onFinalResponse: result => finalizeQueuedResponse?.(result),
        })
        logEvent('tengu_mcp_elicitation_response', {
          mode: mode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          action: maskPersonOnlyResult(
            serverName,
            pluginSource,
            result,
            requestedSchema,
          ).action as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        return result
      } catch (error) {
        logMCPError(
          serverName,
          `Elicitation error: ${String(
            maskPersonOnlyDiagnostic(
              serverName,
              pluginSource,
              error,
              lastUserResult,
              requestedSchema,
            ),
          )}`,
        )
        return { action: 'cancel' as const }
      }
    })

    // Register handler for elicitation completion notifications (URL mode).
    // Sets `completed: true` on the matching queue event; the dialog reacts to this flag.
    client.setNotificationHandler(
      ElicitationCompleteNotificationSchema,
      notification => {
        const { elicitationId } = notification.params
        logMCPDebug(
          serverName,
          `Received elicitation completion notification: ${elicitationId}`,
        )
        void executeNotificationHooks({
          message: `MCP server "${serverName}" confirmed elicitation ${elicitationId} complete`,
          notificationType: 'elicitation_complete',
        })
        let found = false
        let saved = false
        setAppState(prev => {
          const idx = findElicitationInQueue(
            prev.elicitation.queue,
            serverName,
            elicitationId,
          )
          if (idx === -1) {
            const key = elicitationCompletionKey(serverName, elicitationId)
            if (dequeuedElicitationCompletions.has(key)) {
              dequeuedElicitationCompletions.set(key, true)
              saved = true
            }
            return prev
          }
          found = true
          const queue = [...prev.elicitation.queue]
          queue[idx] = { ...queue[idx]!, completed: true }
          return { ...prev, elicitation: { queue } }
        })
        if (!found && !saved) {
          logMCPDebug(
            serverName,
            `Ignoring completion notification for unknown elicitation: ${elicitationId}`,
          )
        }
      },
    )
  } catch {
    // Client wasn't created with elicitation capability - nothing to register
    return
  }
}
