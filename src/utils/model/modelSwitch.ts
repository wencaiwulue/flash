import type { Message } from '../../types/message.js'
import {
  executePreModelSwitchHooks,
  type AggregatedHookResult,
} from '../hooks.js'
import { getScopedStore } from '../sdkQueryScope.js'
import {
  buildModelSwitchFields,
  type ModelSwitchFields,
  type ModelSwitchSource,
} from './modelSwitchPricing.js'
import { canonicalizeModelForMatch } from './model.js'
import { schedulePostModelSwitch } from './postModelSwitchQueue.js'

export type PreModelSwitchSource = 'command' | 'picker' | 'sdk'
export type ModelSwitchResult =
  | { status: 'applied' | 'unchanged'; fields: ModelSwitchFields }
  | { status: 'denied'; reason: string; fields?: ModelSwitchFields }

export type PreModelSwitchExecutor = (
  fields: ModelSwitchFields & { source: PreModelSwitchSource },
  signal?: AbortSignal,
  timeoutMs?: number,
) => AsyncGenerator<AggregatedHookResult>

export type CoordinateModelSwitchOptions = {
  fromModel: string
  toModel: string
  requestedModel: string | null
  source: PreModelSwitchSource
  getMessages: () => readonly Message[]
  getCurrentModel: () => string
  apply: () => void | Promise<void>
  applyOnUnchanged?: () => void | Promise<void>
  confirmAsk?: (reason: string) => Promise<boolean>
  signal?: AbortSignal
  timeoutMs?: number
  executePre?: PreModelSwitchExecutor
}

type PickStore = { latest: number }
const pickStoreKey = Symbol('wp2-model-switch-latest-pick')
const STALE_REASON = 'Model changed during PreModelSwitch; switch aborted'
const SUPERSEDED_REASON = 'Model switch superseded by a newer request'

function beginPick(): { ticket: number; store: PickStore } {
  const store = getScopedStore(pickStoreKey, (): PickStore => ({ latest: 0 }))
  store.latest++
  return { ticket: store.latest, store }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function decide(
  fields: ModelSwitchFields & { source: PreModelSwitchSource },
  options: CoordinateModelSwitchOptions,
): Promise<string | undefined> {
  if (options.signal?.aborted) return 'PreModelSwitch aborted'
  const controller = new AbortController()
  let resolveAbort: (() => void) | undefined
  const abort = () => {
    controller.abort(options.signal?.reason)
    resolveAbort?.()
  }
  options.signal?.addEventListener('abort', abort, { once: true })
  const timeoutMs = options.timeoutMs ?? 30_000
  let timer: ReturnType<typeof setTimeout> | undefined
  const execute = options.executePre ?? executePreModelSwitchHooks
  const pending = (async (): Promise<AggregatedHookResult[]> => {
    try {
      const output: AggregatedHookResult[] = []
      for await (const result of execute(fields, controller.signal, timeoutMs)) {
        output.push(result)
      }
      return output
    } catch (error) {
      return [{ blockingError: { blockingError: errorMessage(error), command: 'PreModelSwitch' } }]
    }
  })()
  try {
    const outcome = await Promise.race([
      pending,
      new Promise<'timeout' | 'abort'>(resolve => {
        timer = setTimeout(() => {
          controller.abort()
          resolve('timeout')
        }, timeoutMs)
        if (options.signal) {
          resolveAbort = () => resolve('abort')
        }
      }),
    ])
    if (outcome === 'timeout') return `PreModelSwitch timed out after ${timeoutMs}ms`
    if (outcome === 'abort') return 'PreModelSwitch aborted'
    const deny = outcome.find(result => result.blockingError)?.blockingError?.blockingError ??
      outcome.find(result => result.permissionBehavior === 'deny')?.hookPermissionDecisionReason ??
      (outcome.some(result => result.permissionBehavior === 'deny')
        ? 'PreModelSwitch hook denied model switch'
        : undefined)
    if (deny !== undefined) return deny
    const ask = outcome.find(result => result.permissionBehavior === 'ask')
    if (!ask) return undefined
    const reason = ask.hookPermissionDecisionReason ?? 'PreModelSwitch hook requested confirmation'
    if (!options.confirmAsk || !(await options.confirmAsk(reason))) return reason
    return undefined
  } finally {
    if (timer) clearTimeout(timer)
    options.signal?.removeEventListener('abort', abort)
    void pending.catch(() => {})
  }
}

export async function coordinateModelSwitch(
  options: CoordinateModelSwitchOptions,
): Promise<ModelSwitchResult> {
  const pick = beginPick()
  const isCurrent = () => pick.store.latest === pick.ticket
  let fields: ModelSwitchFields & { source: PreModelSwitchSource }
  try {
    if (canonicalizeModelForMatch(options.getCurrentModel()) === canonicalizeModelForMatch(options.toModel)) {
      const unchangedFields = buildModelSwitchFields({
        fromModel: options.fromModel, toModel: options.toModel,
        requestedModel: options.requestedModel, source: options.source,
        getMessages: options.getMessages,
      })
      await options.applyOnUnchanged?.()
      return { status: 'unchanged', fields: unchangedFields }
    }
    fields = buildModelSwitchFields({
      fromModel: options.fromModel, toModel: options.toModel,
      requestedModel: options.requestedModel, source: options.source,
      getMessages: options.getMessages,
    }) as ModelSwitchFields & { source: PreModelSwitchSource }
  } catch (error) {
    return { status: 'denied', reason: errorMessage(error) }
  }

  let reason = await decide(fields, options)
  if (reason !== undefined) return { status: 'denied', reason, fields }
  if (!isCurrent()) return { status: 'denied', reason: SUPERSEDED_REASON, fields }
  const observed = options.getCurrentModel()
  if (canonicalizeModelForMatch(observed) === canonicalizeModelForMatch(options.toModel)) {
    await options.applyOnUnchanged?.()
    return { status: 'unchanged', fields }
  }
  if (observed !== options.fromModel) {
    try {
      fields = buildModelSwitchFields({
        fromModel: observed, toModel: options.toModel,
        requestedModel: options.requestedModel, source: options.source,
        getMessages: options.getMessages,
      }) as ModelSwitchFields & { source: PreModelSwitchSource }
    } catch (error) {
      return { status: 'denied', reason: errorMessage(error), fields }
    }
    reason = await decide(fields, options)
    if (reason !== undefined) return { status: 'denied', reason, fields }
    if (options.getCurrentModel() !== observed) {
      return { status: 'denied', reason: STALE_REASON, fields }
    }
  }
  if (!isCurrent()) return { status: 'denied', reason: SUPERSEDED_REASON, fields }
  await options.apply()
  return { status: 'applied', fields }
}

export function scheduleModelSwitchPost(options: {
  fromModel: string
  toModel: string
  requestedModel: string | null
  source: ModelSwitchSource
  getMessages: () => readonly Message[]
}): ModelSwitchFields | undefined {
  if (canonicalizeModelForMatch(options.fromModel) === canonicalizeModelForMatch(options.toModel)) return undefined
  const fields = buildModelSwitchFields(options)
  schedulePostModelSwitch(fields)
  return fields
}

export async function switchModelWithHooks(
  options: CoordinateModelSwitchOptions,
): Promise<ModelSwitchResult> {
  const result = await coordinateModelSwitch(options)
  if (
    result.status === 'applied' &&
    canonicalizeModelForMatch(result.fields.from_model) !==
      canonicalizeModelForMatch(result.fields.to_model)
  ) schedulePostModelSwitch(result.fields)
  return result
}

export function createModelCalloutHandler(options: {
  getCurrentModel: () => string
  getMessages: () => readonly Message[]
  apply: (model: string) => void | Promise<void>
  onDenied: (reason: string) => void
}): (selection: string, modelAlias?: string) => Promise<void> {
  return async (selection, modelAlias) => {
    if (selection !== 'switch' || !modelAlias) return
    const result = await switchModelWithHooks({
      fromModel: options.getCurrentModel(),
      toModel: modelAlias,
      requestedModel: modelAlias,
      source: 'picker',
      getMessages: options.getMessages,
      getCurrentModel: options.getCurrentModel,
      apply: () => options.apply(modelAlias),
    })
    if (result.status === 'denied') options.onDenied(result.reason)
  }
}
