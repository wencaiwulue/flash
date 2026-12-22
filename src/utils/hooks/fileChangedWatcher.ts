import chokidar, { type FSWatcher } from 'chokidar'
import { statSync, type Stats } from 'node:fs'
import { isAbsolute, join, parse, relative, sep } from 'node:path'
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

type WatchState = {
  watcher: FSWatcher | null
  cwd: string
  dynamicPaths: string[]
  initialized: boolean
  generation: number
  cwdPending: boolean
  pendingEvents: PendingFileEvent[]
  notifier: ((text: string, isError: boolean) => void) | null
  readiness: Promise<void>
  resolveReady: () => void
}
const states = new Map<SdkQueryScope, WatchState>()
function state(scope: SdkQueryScope, cwd = process.cwd()): WatchState {
  let value = states.get(scope)
  if (!value) {
    value = {
      watcher: null, cwd, dynamicPaths: [], initialized: false,
      generation: 0, cwdPending: false, pendingEvents: [], notifier: null,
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
function closeWatcher(current: WatchState): void {
  current.generation++
  current.resolveReady()
  current.readiness = Promise.resolve()
  current.resolveReady = () => {}
  if (current.watcher) void current.watcher.close()
  current.watcher = null
}
function fileSignature(stats: Stats): string {
  return `${stats.mtimeMs}:${stats.ctimeMs}:${stats.size}`
}
function pathSignature(path: string): string | undefined {
  try {
    return fileSignature(statSync(path))
  } catch {
    return undefined
  }
}
function expandInitialFiles(path: string): string[] {
  try {
    if (statSync(path).isDirectory()) {
      return [...new Bun.Glob('**/*').scanSync({
        cwd: path, absolute: true, dot: true,
      })]
    }
    return [path]
  } catch {
    try {
      const root = parse(path).root
      const pattern = sep === '/'
        ? path
        : relative(root, path).split(sep).join('/')
      return [...new Bun.Glob(pattern).scanSync({
        cwd: root, absolute: true, dot: true,
      })]
    } catch {
      return []
    }
  }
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
function startWatching(scope: SdkQueryScope): void {
  const current = state(scope)
  closeWatcher(current)
  const paths = resolvePaths(scope)
  if (!current.initialized) return
  const generation = current.generation
  const initialStats = new Map<string, string>()
  for (const path of paths.flatMap(expandInitialFiles)) {
    const signature = pathSignature(path)
    if (signature !== undefined) initialStats.set(path, signature)
  }
  const replayPending = () => {
    const pending = current.pendingEvents.splice(0)
    for (const { path, event } of pending) {
      if (states.get(scope) !== current || current.generation !== generation) return
      dispatchFileEvent(scope, current, generation, path, event)
    }
  }
  if (paths.length === 0) {
    replayPending()
    return
  }
  const initialAdds = new Set<string>()
  let resolveReady!: () => void
  current.readiness = new Promise<void>(resolve => { resolveReady = resolve })
  current.resolveReady = resolveReady
  const watcher = chokidar.watch(paths, {
    persistent: true, ignoreInitial: false,
    awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 200 },
    ignorePermissionErrors: true,
  })
  current.watcher = watcher
  const onEvent = (path: string, event: PendingFileEvent['event']) => {
    if (states.get(scope) !== current) return
    if (current.cwdPending && current.watcher === watcher) {
      current.pendingEvents.push({ path, event })
      return
    }
    if (current.watcher !== watcher || current.generation !== generation) return
    dispatchFileEvent(scope, current, generation, path, event)
  }
  const onAdd = (path: string, stats?: Stats) => {
    const initial = initialStats.get(path)
    if (initial !== undefined && !initialAdds.has(path)) {
      initialAdds.add(path)
      const currentSignature = stats ? fileSignature(stats) : pathSignature(path)
      if (currentSignature === undefined || currentSignature === initial) return
      onEvent(path, 'change')
      return
    }
    onEvent(path, 'add')
  }
  watcher.on('change', path => onEvent(path, 'change'))
  watcher.on('add', onAdd)
  watcher.on('unlink', path => onEvent(path, 'unlink'))
  watcher.once('ready', resolveReady)
  watcher.once('close', resolveReady)
  replayPending()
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
  const watcher = current.watcher
  closeWatcher(current)
  states.delete(scope)
  const envDisposed = disposeHookEnvOperations(scope)
  await watcher?.close()
  await envDisposed
}
export function resetFileChangedWatcherForTesting(): void {
  const current = state(getQueryScope())
  closeWatcher(current)
  current.dynamicPaths = []
  current.initialized = false
  current.cwdPending = false
  current.pendingEvents = []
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
