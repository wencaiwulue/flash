import type { Message } from '../../types/message.js'
import {
  executePostModelSwitchHooks,
  type AggregatedHookResult,
} from '../hooks.js'
import { logError } from '../log.js'
import { getScopedStore } from '../sdkQueryScope.js'
import {
  buildModelSwitchFields,
  type ModelSwitchFields,
} from './modelSwitchPricing.js'
import { canonicalizeModelForMatch } from './model.js'

export const POST_MODEL_SWITCH_EXECUTION_TIMEOUT_MS = 30_000
export const POST_MODEL_SWITCH_DRAIN_WAIT_MS = 5_000

export type PostModelSwitchExecutor = (
  fields: ModelSwitchFields,
  signal?: AbortSignal,
  timeoutMs?: number,
) => AsyncGenerator<AggregatedHookResult>

type Pending = { generation: number; toModel: string; text: string }
type Flight = {
  generation: number
  toModel: string
  controller: AbortController
  promise: Promise<void>
}
type QueueState = {
  generation: number
  landedOn: string | undefined
  lastObserved: string | undefined
  pending: Pending[]
  inFlight: Set<Flight>
  closed: boolean
}
type QueueHolder = { value: QueueState | undefined }

const queueKey = Symbol('wp2-post-model-switch-queue')
const queueHolder = () => getScopedStore(queueKey, (): QueueHolder => ({ value: undefined }))
const fresh = (): QueueState => ({
  generation: 0, landedOn: undefined, lastObserved: undefined,
  pending: [], inFlight: new Set(), closed: false,
})
function state(): QueueState {
  const holder = queueHolder()
  holder.value ??= fresh()
  return holder.value
}
function addPending(
  current: QueueState,
  generation: number,
  target: string,
  signal: AbortSignal,
  values: Array<string | undefined>,
): void {
  if (current.closed || signal.aborted || current.generation !== generation) return
  for (const value of values) {
    if (value !== undefined && value.length > 0) {
      current.pending.push({ generation, toModel: target, text: value })
    }
  }
}

export function schedulePostModelSwitch(
  fields: ModelSwitchFields,
  options: { execute?: PostModelSwitchExecutor; timeoutMs?: number } = {},
): void {
  const current = state()
  if (current.closed) return
  if (
    canonicalizeModelForMatch(fields.from_model) ===
    canonicalizeModelForMatch(fields.to_model)
  ) return
  const generation = ++current.generation
  const toModel = canonicalizeModelForMatch(fields.to_model)
  current.landedOn = toModel
  current.lastObserved = toModel
  current.pending = current.pending.filter(entry => entry.generation >= generation)
  const controller = new AbortController()
  const timeoutMs = options.timeoutMs ?? POST_MODEL_SWITCH_EXECUTION_TIMEOUT_MS
  const execute = options.execute ?? executePostModelSwitchHooks
  const flight = { generation, toModel, controller } as Flight
  const execution = (async (): Promise<void> => {
    for await (const result of execute(fields, controller.signal, timeoutMs)) {
      addPending(current, generation, toModel, controller.signal, [
        ...(result.additionalContexts ?? []),
        result.plainTextOutput,
      ])
    }
  })()
  // Keep observing the original promise after the deadline so late rejection is
  // handled, while the raced flight can settle and detach at exactly 30s.
  const observedExecution = execution.catch(error => {
    logError(error)
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      controller.abort()
      current.inFlight.delete(flight)
      resolve()
    }, timeoutMs)
  })
  flight.promise = Promise.race([observedExecution, deadline]).finally(() => {
    if (timer) clearTimeout(timer)
    current.inFlight.delete(flight)
  })
  current.inFlight.add(flight)
  void flight.promise
}

export async function drainPostModelSwitch(
  toModel: string,
  options: { waitMs?: number } = {},
): Promise<string[]> {
  const current = state()
  const target = canonicalizeModelForMatch(toModel)
  const generation = current.generation
  if (current.closed || current.landedOn !== target) return []
  const waiting = [...current.inFlight].filter(
    flight => flight.generation === generation && flight.toModel === target,
  )
  if (waiting.length > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.allSettled(waiting.map(flight => flight.promise)),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, options.waitMs ?? POST_MODEL_SWITCH_DRAIN_WAIT_MS)
      }),
    ])
    if (timer) clearTimeout(timer)
  }
  if (
    current.closed || current.generation !== generation ||
    current.landedOn !== target
  ) return []
  if ([...current.inFlight].some(
    flight => flight.generation === generation && flight.toModel === target,
  )) return []
  const latest = current.pending.filter(
    entry => entry.generation === generation && entry.toModel === target,
  )
  current.pending = current.pending.filter(entry => entry.generation > generation)
  const seen = new Set<string>()
  const output: string[] = []
  for (const entry of latest) {
    if (seen.has(entry.text)) continue
    seen.add(entry.text)
    output.push(entry.text)
  }
  return output
}

export function observeModelForRequest(options: {
  toModel: string
  getMessages: () => readonly Message[]
  execute?: PostModelSwitchExecutor
}): void {
  const current = state()
  if (current.closed) return
  const toModel = canonicalizeModelForMatch(options.toModel)
  const previous = current.lastObserved
  current.lastObserved = toModel
  if (previous === undefined || previous === toModel) return
  try {
    schedulePostModelSwitch(buildModelSwitchFields({
      fromModel: previous,
      toModel,
      requestedModel: null,
      source: 'auto',
      getMessages: options.getMessages,
    }), { execute: options.execute })
  } catch (error) {
    logError(error)
  }
}

export function closePostModelSwitchQueue(): void {
  const current = state()
  current.closed = true
  current.generation++
  current.landedOn = undefined
  current.lastObserved = undefined
  current.pending = []
  for (const flight of current.inFlight) flight.controller.abort()
  current.inFlight.clear()
}

export function resetPostModelSwitchQueueForTesting(): void {
  queueHolder().value = undefined
}
