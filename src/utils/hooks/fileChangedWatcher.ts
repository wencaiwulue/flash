import chokidar, { type FSWatcher } from 'chokidar'
import { isAbsolute, join } from 'node:path'
import { registerCleanup } from '../cleanupRegistry.js'
import { logForDebugging } from '../debug.js'
import { errorMessage } from '../errors.js'
import {
  executeCwdChangedHooks,
  executeFileChangedHooks,
  type HookOutsideReplResult,
} from '../hooks.js'
import {
  beginHookEnvOperation,
  discardHookEnvOperation,
  disposeHookEnvOperations,
  publishHookEnvOperation,
} from '../sessionEnvironment.js'
import {
  getQueryScope,
  runWithQueryScope,
  type SdkQueryScope,
} from '../sdkQueryScope.js'
import { getHooksConfigFromSnapshot } from './hooksConfigSnapshot.js'

type PendingFileEvent = {
  path: string
  event: 'change' | 'add' | 'unlink'
}

type PendingEventQueue = {
  events: PendingFileEvent[]
  keys: Set<string>
}

type WatchTransition = {
  generation: number
  previous: FSWatcher[]
  queue: PendingEventQueue
  timers: Set<ReturnType<typeof setTimeout>>
}

type WatchState = {
  watcher: FSWatcher | null
  watchers: Set<FSWatcher>
  transition: WatchTransition | null
  cwd: string
  dynamicPaths: string[]
  initialized: boolean
  generation: number
  cwdPending: boolean
  pendingEvents: PendingEventQueue
  notifier: ((text: string, isError: boolean) => void) | null
  readiness: Promise<void>
  resolveReady: () => void
}

const MAX_PENDING_EVENTS = 1024
// Keep the old watcher alive through chokidar's complete awaitWriteFinish
// window. Its late events and the replacement's events share one dedup queue.
const OLD_WATCHER_DRAIN_MS = 800
const states = new Map<SdkQueryScope, WatchState>()

function emptyQueue(): PendingEventQueue {
  return { events: [], keys: new Set() }
}

function clearQueue(queue: PendingEventQueue): void {
  queue.events = []
  queue.keys.clear()
}

function enqueue(
  queue: PendingEventQueue,
  path: string,
  event: PendingFileEvent['event'],
): void {
  const key = `${path}\0${event}`
  if (queue.keys.has(key)) return
  if (queue.events.length === MAX_PENDING_EVENTS) {
    const dropped = queue.events.shift()!
    queue.keys.delete(`${dropped.path}\0${dropped.event}`)
  }
  queue.keys.add(key)
  queue.events.push({ path, event })
}

function mergeQueue(target: PendingEventQueue, source: PendingEventQueue): void {
  for (const event of source.events) enqueue(target, event.path, event.event)
  clearQueue(source)
}

function cancelTransitionTimers(transition: WatchTransition | null): void {
  if (!transition) return
  for (const timer of transition.timers) clearTimeout(timer)
  transition.timers.clear()
}

function state(scope: SdkQueryScope, cwd = process.cwd()): WatchState {
  let value = states.get(scope)
  if (!value) {
    value = {
      watcher: null, watchers: new Set(), transition: null,
      cwd, dynamicPaths: [], initialized: false,
      generation: 0, cwdPending: false, pendingEvents: emptyQueue(), notifier: null,
      readiness: Promise.resolve(), resolveReady: () => {},
    }
    states.set(scope, value)
  }
  return value
}

function resolvePaths(scope: SdkQueryScope): string[] {
  const current = state(scope)
  const config = getHooksConfigFromSnapshot()
  const staticPaths = (config?.FileChanged ?? []).flatMap(matcher =>
    (matcher.matcher ?? '').split('|').map(v => v.trim()).filter(Boolean)
      .map(name => isAbsolute(name) ? name : join(current.cwd, name)),
  )
  return [...new Set([...staticPaths, ...current.dynamicPaths])].sort()
}

function closeWatchers(watchers: Iterable<FSWatcher>): Promise<void> {
  return Promise.all([...watchers].map(watcher => watcher.close().catch(error => {
    logForDebugging(`Failed to close FileChanged watcher: ${errorMessage(error)}`, { level: 'error' })
  }))).then(() => undefined)
}

function dispatchFileEvent(
  scope: SdkQueryScope,
  current: WatchState,
  generation: number,
  path: string,
  event: PendingFileEvent['event'],
): void {
  const operation = beginHookEnvOperation(scope, { replaceAll: false })
  void (async () => {
    try {
      const { results, watchPathsUpdate, systemMessages } = await runWithQueryScope(
        scope,
        () => operation.run(() => executeFileChangedHooks(path, event)),
      )
      if (
        states.get(scope) !== current ||
        current.generation !== generation ||
        !operation.isCurrent()
      ) return
      if (watchPathsUpdate.kind === 'replace') updateWatchPaths(watchPathsUpdate.paths, scope)
      const commitGeneration = current.generation
      const published = await publishHookEnvOperation(operation)
      if (
        !published ||
        states.get(scope) !== current ||
        current.generation !== commitGeneration ||
        !operation.isCurrent()
      ) return
      for (const text of systemMessages) current.notifier?.(text, false)
      for (const result of results) {
        if (!result.succeeded && result.output) current.notifier?.(result.output, true)
      }
    } catch (error) {
      if (
        states.get(scope) !== current ||
        current.generation !== generation ||
        !operation.isCurrent()
      ) return
      const text = errorMessage(error)
      logForDebugging(`FileChanged hook failed: ${text}`, { level: 'error' })
      current.notifier?.(text, true)
    } finally {
      await discardHookEnvOperation(operation)
    }
  })().catch(error => {
    logForDebugging(`FileChanged operation cleanup failed: ${errorMessage(error)}`, { level: 'error' })
  })
}

function finishTransition(
  scope: SdkQueryScope,
  current: WatchState,
  transition: WatchTransition,
): void {
  if (current.transition !== transition) return
  current.transition = null
  cancelTransitionTimers(transition)
  const currentGeneration = current.generation === transition.generation && !current.cwdPending
  if (!currentGeneration) mergeQueue(current.pendingEvents, transition.queue)
  const pending = transition.queue.events.splice(0)
  transition.queue.keys.clear()
  current.resolveReady()
  current.resolveReady = () => {}
  if (!currentGeneration) return
  for (const { path, event } of pending) {
    if (states.get(scope) !== current || current.generation !== transition.generation) return
    dispatchFileEvent(scope, current, transition.generation, path, event)
  }
}

async function retireAndReplay(
  scope: SdkQueryScope,
  current: WatchState,
  transition: WatchTransition,
): Promise<void> {
  await closeWatchers(transition.previous)
  for (const watcher of transition.previous) current.watchers.delete(watcher)
  finishTransition(scope, current, transition)
}

function onReplacementReady(
  scope: SdkQueryScope,
  current: WatchState,
  transition: WatchTransition,
): void {
  if (current.transition !== transition) return
  if (transition.previous.length === 0) {
    finishTransition(scope, current, transition)
    return
  }
  const timer = setTimeout(() => {
    transition.timers.delete(timer)
    void retireAndReplay(scope, current, transition)
  }, OLD_WATCHER_DRAIN_MS)
  timer.unref()
  transition.timers.add(timer)
}

function startWatching(scope: SdkQueryScope): void {
  const current = state(scope)
  current.generation++
  const generation = current.generation
  current.resolveReady()
  current.cwdPending = false
  cancelTransitionTimers(current.transition)

  const queue = emptyQueue()
  mergeQueue(queue, current.pendingEvents)
  if (current.transition) mergeQueue(queue, current.transition.queue)
  const previous = [...current.watchers]
  const paths = resolvePaths(scope)
  let resolveReady!: () => void
  current.readiness = new Promise<void>(resolve => { resolveReady = resolve })
  current.resolveReady = resolveReady
  const transition: WatchTransition = {
    generation, previous, queue, timers: new Set(),
  }
  current.transition = transition

  if (!current.initialized) {
    finishTransition(scope, current, transition)
    return
  }

  const watcher = paths.length === 0 ? null : chokidar.watch(paths, {
    persistent: true, ignoreInitial: true, useFsEvents: false,
    awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 200 },
    ignorePermissionErrors: true,
  })
  current.watcher = watcher
  if (!watcher) {
    queueMicrotask(() => onReplacementReady(scope, current, transition))
    return
  }
  current.watchers.add(watcher)
  const onEvent = (path: string, event: PendingFileEvent['event']) => {
    if (states.get(scope) !== current) return
    if (current.cwdPending) {
      enqueue(current.pendingEvents, path, event)
      return
    }
    if (current.transition) {
      enqueue(current.transition.queue, path, event)
      return
    }
    if (current.watcher !== watcher || current.generation !== generation) return
    dispatchFileEvent(scope, current, generation, path, event)
  }
  watcher.on('change', path => onEvent(path, 'change'))
  watcher.on('add', path => onEvent(path, 'add'))
  watcher.on('unlink', path => onEvent(path, 'unlink'))
  watcher.once('ready', () => onReplacementReady(scope, current, transition))
  watcher.once('close', () => {
    if (current.transition === transition) finishTransition(scope, current, transition)
  })
}

export function setEnvHookNotifier(cb: ((text: string, isError: boolean) => void) | null): void {
  state(getQueryScope()).notifier = cb
}

export function initializeFileChangedWatcher(cwd: string): void {
  const scope = getQueryScope()
  const current = state(scope, cwd)
  if (current.initialized) return
  current.cwd = cwd
  current.initialized = true
  registerCleanup(async () => disposeFileChangedWatcher(scope))
  startWatching(scope)
}

export function updateWatchPaths(paths: string[], scope = getQueryScope()): boolean {
  const current = state(scope)
  if (!current.initialized) return false
  const next = [...new Set(paths.filter(isAbsolute))].sort()
  if (JSON.stringify(next) === JSON.stringify(current.dynamicPaths)) return false
  current.dynamicPaths = next
  startWatching(scope)
  return true
}

export async function onCwdChangedForHooks(oldCwd: string, newCwd: string): Promise<void> {
  if (oldCwd === newCwd) return
  const scope = getQueryScope()
  const current = state(scope)
  current.cwd = newCwd
  const generation = ++current.generation
  current.cwdPending = true
  const operation = beginHookEnvOperation(scope, { replaceAll: true })
  const fallback = {
    results: [] as HookOutsideReplResult[],
    watchPathsUpdate: { kind: 'unchanged' } as const,
    systemMessages: [] as string[],
  }
  try {
    const result = await runWithQueryScope(
      scope,
      () => operation.run(() => executeCwdChangedHooks(oldCwd, newCwd)),
    ).catch(error => {
      if (states.get(scope) === current && current.generation === generation) {
        current.notifier?.(errorMessage(error), true)
      }
      return fallback
    })
    if (states.get(scope) !== current || current.generation !== generation) return
    const published = await publishHookEnvOperation(operation)
    if (
      !published ||
      states.get(scope) !== current ||
      current.generation !== generation ||
      !operation.isCurrent()
    ) return
    current.cwdPending = false
    let watcherStarted = false
    if (result.watchPathsUpdate.kind === 'replace') {
      watcherStarted = updateWatchPaths(result.watchPathsUpdate.paths, scope)
    }
    for (const text of result.systemMessages) current.notifier?.(text, false)
    for (const item of result.results) {
      if (!item.succeeded && item.output) current.notifier?.(item.output, true)
    }
    if (!watcherStarted) startWatching(scope)
  } catch (error) {
    if (states.get(scope) === current && current.generation === generation) {
      current.cwdPending = false
      startWatching(scope)
      const text = errorMessage(error)
      logForDebugging(`CwdChanged publication failed: ${text}`, { level: 'error' })
      current.notifier?.(text, true)
    }
  } finally {
    await discardHookEnvOperation(operation)
  }
}

export async function disposeFileChangedWatcher(scope = getQueryScope()): Promise<void> {
  const current = states.get(scope)
  if (!current) return
  current.generation++
  current.resolveReady()
  cancelTransitionTimers(current.transition)
  clearQueue(current.pendingEvents)
  if (current.transition) clearQueue(current.transition.queue)
  const watchers = [...current.watchers]
  current.watchers.clear()
  current.watcher = null
  current.transition = null
  states.delete(scope)
  const envDisposed = disposeHookEnvOperations(scope)
  await closeWatchers(watchers)
  await envDisposed
}

export function resetFileChangedWatcherForTesting(): void {
  const current = state(getQueryScope())
  current.generation++
  current.resolveReady()
  cancelTransitionTimers(current.transition)
  clearQueue(current.pendingEvents)
  if (current.transition) clearQueue(current.transition.queue)
  const watchers = [...current.watchers]
  current.watchers.clear()
  current.watcher = null
  current.transition = null
  void closeWatchers(watchers)
  current.dynamicPaths = []
  current.initialized = false
  current.cwdPending = false
  current.notifier = null
}

export async function waitForFileChangedWatcherReadyForTesting(
  scope = getQueryScope(),
): Promise<void> {
  await states.get(scope)?.readiness
}

export function getWatchedPathsForTesting(scope = getQueryScope()): string[] {
  return resolvePaths(scope)
}
