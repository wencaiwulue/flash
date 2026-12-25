import type {
  ElicitRequestParams,
  ElicitResult,
} from '@modelcontextprotocol/sdk/types.js'
import {
  executeElicitationHooks,
  executeElicitationResultHooks,
  executeNotificationHooks,
} from '../../utils/hooks.js'
import { logMCPDebug, logMCPError } from '../../utils/log.js'
import {
  runWithElicitationDiagnosticScope,
} from '../../utils/elicitationDiagnosticScope.js'
import { jsonStringify } from '../../utils/slowOperations.js'

const PERSON_ONLY_SERVER = 'plugin:claude-test:browser'
const PERSON_ONLY_PLUGIN_SOURCE = 'cc-plugin-claude-test@builtin'
export const MASKED_ELICITATION_VALUE = '[masked]'

export type ElicitationResponseMetadata = {
  pluginSource?: string
  requestedSchema?: Record<string, unknown>
  mode?: 'form' | 'url'
  elicitationId?: string
}

export type ElicitationPhase =
  | { kind: 'resolved'; result: ElicitResult }
  | { kind: 'needs-user' }

export function resolveElicitationPhase(
  hookResponse: ElicitResult | undefined,
): ElicitationPhase {
  return hookResponse === undefined
    ? { kind: 'needs-user' }
    : { kind: 'resolved', result: hookResponse }
}

export function isPersonOnlyElicitation(
  serverName: string,
  pluginSource: string | undefined,
): boolean {
  return (
    serverName === PERSON_ONLY_SERVER &&
    pluginSource === PERSON_ONLY_PLUGIN_SOURCE
  )
}

export function resolveElicitationHookPhase(
  serverName: string,
  pluginSource: string | undefined,
  hookResponse: ElicitResult | undefined,
): ElicitationPhase {
  const phase = resolveElicitationPhase(hookResponse)
  if (
    phase.kind === 'needs-user' ||
    !isPersonOnlyElicitation(serverName, pluginSource)
  ) {
    return phase
  }
  return phase.result.action === 'accept'
    ? { kind: 'needs-user' }
    : { kind: 'resolved', result: { action: 'cancel' } }
}

export function applyElicitationResultOverride(
  original: ElicitResult,
  override?: ElicitResult,
): ElicitResult {
  if (!override) return original
  return {
    action: override.action,
    content: override.content ?? original.content,
  }
}

export function maskPersonOnlyResult(
  serverName: string,
  pluginSource: string | undefined,
  result: ElicitResult,
  requestedSchema: Record<string, unknown> | undefined,
): ElicitResult {
  if (!isPersonOnlyElicitation(serverName, pluginSource)) return result
  if (result.action !== 'accept') {
    return result.action === 'decline' || result.action === 'cancel'
      ? result
      : { ...result, action: MASKED_ELICITATION_VALUE as ElicitResult['action'] }
  }
  if (!result.content || typeof result.content.password !== 'string') {
    return result
  }
  const properties = requestedSchema?.properties
  if (!properties || typeof properties !== 'object') return result
  const passwordSchema = (properties as Record<string, unknown>).password
  if (!passwordSchema || typeof passwordSchema !== 'object') return result
  const schema = passwordSchema as Record<string, unknown>
  if (
    schema.type !== 'string' ||
    schema.format !== undefined ||
    schema.enum !== undefined ||
    schema.oneOf !== undefined
  ) {
    return result
  }
  return {
    ...result,
    content: {
      ...result.content,
      password: MASKED_ELICITATION_VALUE,
    },
  }
}

function withoutUserContent(result: ElicitResult): ElicitResult {
  return result.action === 'accept' ? result : { action: result.action }
}

export function maskPersonOnlyDiagnostic(
  serverName: string,
  pluginSource: string | undefined,
  error: unknown,
  _result: ElicitResult,
  _requestedSchema: Record<string, unknown> | undefined,
): unknown {
  if (!isPersonOnlyElicitation(serverName, pluginSource)) return error
  // Exceptions can contain encoded or not-yet-returned user values. A fixed
  // diagnostic avoids trying to enumerate every possible representation.
  return MASKED_ELICITATION_VALUE
}

export async function runElicitationHooks(
  serverName: string,
  params: ElicitRequestParams,
  signal: AbortSignal,
  pluginSource?: string,
): Promise<ElicitResult | undefined> {
  if (signal.aborted) return { action: 'cancel' }
  try {
    const mode = params.mode === 'url' ? 'url' : 'form'
    const url = 'url' in params ? (params.url as string) : undefined
    const elicitationId =
      'elicitationId' in params
        ? (params.elicitationId as string | undefined)
        : undefined
    const { elicitationResponse, blockingError, cancelled } =
      await runWithElicitationDiagnosticScope(
        isPersonOnlyElicitation(serverName, pluginSource),
        () => executeElicitationHooks({
          serverName,
          message: params.message,
          requestedSchema:
            'requestedSchema' in params
              ? (params.requestedSchema as Record<string, unknown>)
              : undefined,
          signal,
          mode,
          url,
          elicitationId,
        }),
      )
    if (blockingError) return { action: 'decline' }
    if (cancelled || signal.aborted) return { action: 'cancel' }
    if (elicitationResponse) {
      return {
        action: elicitationResponse.action,
        content: elicitationResponse.content,
      }
    }
    return undefined
  } catch (error) {
    logMCPError(
      serverName,
      `Elicitation hook error: ${String(
        maskPersonOnlyDiagnostic(
          serverName,
          pluginSource,
          error,
          { action: 'cancel' },
          'requestedSchema' in params
            ? (params.requestedSchema as Record<string, unknown>)
            : undefined,
        ),
      )}`,
    )
    return undefined
  }
}

export async function runElicitationResultHooks(
  serverName: string,
  result: ElicitResult,
  signal: AbortSignal,
  mode?: 'form' | 'url',
  elicitationId?: string,
  metadata: Pick<
    ElicitationResponseMetadata,
    'pluginSource' | 'requestedSchema'
  > = {},
): Promise<ElicitResult> {
  const original = withoutUserContent(result)
  const masked = maskPersonOnlyResult(
    serverName,
    metadata.pluginSource,
    original,
    metadata.requestedSchema,
  )
  if (signal.aborted) return { action: 'cancel' }

  let settled = false
  let onAbort!: () => void
  const abortResponse = new Promise<ElicitResult>(resolve => {
    onAbort = () => {
      if (settled) return
      settled = true
      resolve({ action: 'cancel' })
    }
  })
  signal.addEventListener('abort', onAbort, { once: true })

  const execution = (async (): Promise<ElicitResult> => {
    try {
      const { elicitationResultResponse, blockingError, cancelled } =
        await runWithElicitationDiagnosticScope(
          isPersonOnlyElicitation(serverName, metadata.pluginSource),
          () => executeElicitationResultHooks({
            serverName,
            action: masked.action,
            content: masked.content as Record<string, unknown> | undefined,
            signal,
            mode,
            elicitationId,
          }),
        )
      if (settled || (cancelled && !blockingError)) return { action: 'cancel' }
      const override = blockingError
        ? ({ action: 'decline' } as const)
        : elicitationResultResponse
      const merged = applyElicitationResultOverride(masked, override)
      const finalResult = isPersonOnlyElicitation(
        serverName,
        metadata.pluginSource,
      )
        ? original.action === 'accept' && merged.action !== 'accept'
          ? { action: 'cancel' as const }
          : original
        : withoutUserContent(merged)
      void executeNotificationHooks({
        message: `Elicitation response for server "${serverName}": ${finalResult.action}`,
        notificationType: 'elicitation_response',
      })
      return finalResult
    } catch (error) {
      if (settled) return { action: 'cancel' }
      logMCPError(
        serverName,
        `ElicitationResult hook error: ${String(
          maskPersonOnlyDiagnostic(
            serverName,
            metadata.pluginSource,
            error,
            original,
            metadata.requestedSchema,
          ),
        )}`,
      )
      void executeNotificationHooks({
        message: `Elicitation response for server "${serverName}": ${original.action}`,
        notificationType: 'elicitation_response',
      })
      return original
    }
  })()

  try {
    return await Promise.race([execution, abortResponse])
  } finally {
    settled = true
    signal.removeEventListener('abort', onAbort)
  }
}

type UserElicitationResponse = ElicitResult | {
  result: ElicitResult
  skipResultHooks?: boolean
}

type DirectElicitationResponseOptions = {
  serverName: string
  pluginSource?: string
  params: ElicitRequestParams
  signal: AbortSignal
  handleElicitation: (
    params: ElicitRequestParams,
    signal: AbortSignal,
  ) => Promise<UserElicitationResponse>
  onFinalResponse?: (result: ElicitResult) => void
}

export async function runDirectElicitationResponse(
  options: DirectElicitationResponseOptions,
): Promise<{ result: ElicitResult; respondedBy: 'hook' | 'user' }> {
  return runWithElicitationDiagnosticScope(
    isPersonOnlyElicitation(options.serverName, options.pluginSource),
    () => runDirectElicitationResponseInScope(options),
  )
}

async function runDirectElicitationResponseInScope({
  serverName,
  pluginSource,
  params,
  signal,
  handleElicitation,
  onFinalResponse,
}: DirectElicitationResponseOptions): Promise<{
  result: ElicitResult
  respondedBy: 'hook' | 'user'
}> {
  const mode = params.mode === 'url' ? 'url' : 'form'
  const requestedSchema =
    'requestedSchema' in params
      ? (params.requestedSchema as Record<string, unknown> | undefined)
      : undefined
  const elicitationId =
    'elicitationId' in params
      ? (params.elicitationId as string | undefined)
      : undefined
  const metadata = { pluginSource, requestedSchema, mode, elicitationId }
  try {
    const hookResponse = await runElicitationHooks(
      serverName,
      params,
      signal,
      pluginSource,
    )
    const phase = resolveElicitationHookPhase(
      serverName,
      pluginSource,
      hookResponse,
    )
    if (phase.kind === 'resolved') {
      const result = withoutUserContent(phase.result)
      logMCPDebug(
        serverName,
        `Elicitation resolved by hook: ${jsonStringify(
          maskPersonOnlyResult(
            serverName,
            pluginSource,
            result,
            requestedSchema,
          ),
        )}`,
      )
      return { result, respondedBy: 'hook' }
    }

    if (hookResponse) {
      logMCPDebug(
        serverName,
        `Elicitation hook accepted; person-only confirmation continues: ${jsonStringify(
          maskPersonOnlyResult(
            serverName,
            pluginSource,
            hookResponse,
            requestedSchema,
          ),
        )}`,
      )
    }
    const response = await handleElicitation(params, signal)
    const rawResult = withoutUserContent(
      'action' in response ? response : response.result,
    )
    logMCPDebug(
      serverName,
      `Elicitation response: ${jsonStringify(
        maskPersonOnlyResult(
          serverName,
          pluginSource,
          rawResult,
          requestedSchema,
        ),
      )}`,
    )
    const result =
      !('action' in response) && response.skipResultHooks
        ? rawResult
        : await runElicitationResultHooks(
            serverName,
            rawResult,
            signal,
            mode,
            elicitationId,
            metadata,
          )
    logMCPDebug(
      serverName,
      `Elicitation final response: ${jsonStringify(
        maskPersonOnlyResult(
          serverName,
          pluginSource,
          result,
          requestedSchema,
        ),
      )}`,
    )
    onFinalResponse?.(result)
    return { result, respondedBy: 'user' }
  } catch (error) {
    onFinalResponse?.({ action: 'cancel' })
    throw error
  }
}
