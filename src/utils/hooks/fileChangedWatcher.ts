import chokidar, { type FSWatcher } from 'chokidar'
import { isAbsolute, join } from 'node:path'
import { getRegisteredHooks } from '../../bootstrap/state.js'
import { registerCleanup } from '../cleanupRegistry.js'
import { logForDebugging } from '../debug.js'
import { errorMessage } from '../errors.js'
import {
  executeCwdChangedHooks,
  executeFileChangedHooks,
  type HookOutsideReplResult,
} from '../hooks.js'
import { clearCwdEnvFiles } from '../sessionEnvironment.js'
import {
  getQueryScope,
  runWithQueryScope,
  type SdkQueryScope,
} from '../sdkQueryScope.js'
import { getHooksConfigFromSnapshot, shouldAllowManagedHooksOnly } from './hooksConfigSnapshot.js'

type WatchState = {
  watcher: FSWatcher | null
  cwd: string
  dynamicPaths: string[]
  initialized: boolean
  watcherGeneration: number
  cwdGeneration: number
  watchPathsVersion: number
  notifier: ((text: string, isError: boolean) => void) | null
}

const states = new Map<SdkQueryScope, WatchState>()
let nextWatchPathsVersion = 1

function state(scope: SdkQueryScope, cwd = process.cwd()): WatchState {
  let value = states.get(scope)
  if (!value) {
    value = {
      watcher: null, cwd, dynamicPaths: [], initialized: false,
      watcherGeneration: 0, cwdGeneration: 0,
      watchPathsVersion: nextWatchPathsVersion++, notifier: null,
    }
    states.set(scope, value)
  }
  return value
}

function resolvePaths(scope: SdkQueryScope): string[] {
  const current = state(scope)
  const config = getHooksConfigFromSnapshot()
  const managedOnly = shouldAllowManagedHooksOnly()
  const registered = (getRegisteredHooks(scope)?.FileChanged ?? []).filter(
    matcher => !(managedOnly && 'pluginRoot' in matcher),
  )
  const staticPaths = [...(config?.FileChanged ?? []), ...registered].flatMap(matcher =>
    (matcher.matcher ?? '').split('|').map(v => v.trim()).filter(Boolean)
      .map(name => isAbsolute(name) ? name : join(current.cwd, name)),
  )
  return [...new Set([...staticPaths, ...current.dynamicPaths])].sort()
}

function closeWatcher(current: WatchState): void {
  current.watcherGeneration++
  if (current.watcher) void current.watcher.close()
  current.watcher = null
}

function startWatching(scope: SdkQueryScope): void {
  const current = state(scope)
  closeWatcher(current)
  const paths = resolvePaths(scope)
  if (!current.initialized || paths.length === 0) return
  const generation = current.watcherGeneration
  current.watcher = chokidar.watch(paths, {
    persistent: true, ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 200 },
    ignorePermissionErrors: true,
  })
  const onEvent = (path: string, event: 'change' | 'add' | 'unlink') => {
    if (states.get(scope) !== current || current.watcherGeneration !== generation) return
    void runWithQueryScope(scope, () => executeFileChangedHooks(path, event))
      .then(({ results, watchPathsUpdate, systemMessages }) => {
        if (states.get(scope) !== current || current.watcherGeneration !== generation) return
        if (watchPathsUpdate.kind === 'replace') {
          updateWatchPaths(watchPathsUpdate.paths, scope)
        }
        for (const text of systemMessages) current.notifier?.(text, false)
        for (const result of results) {
          if (!result.succeeded && result.output) current.notifier?.(result.output, true)
        }
      })
      .catch(error => {
        if (states.get(scope) !== current || current.watcherGeneration !== generation) return
        const text = errorMessage(error)
        logForDebugging(`FileChanged hook failed: ${text}`, { level: 'error' })
        current.notifier?.(text, true)
      })
  }
  let errorReported = false
  current.watcher.on('error', error => {
    if (states.get(scope) !== current || current.watcherGeneration !== generation) return
    if (errorReported) return
    errorReported = true
    const text = errorMessage(error)
    logForDebugging(`FileChanged watcher failed: ${text}`, { level: 'error' })
    current.notifier?.(text, true)
  })
  current.watcher.on('change', path => onEvent(path, 'change'))
  current.watcher.on('add', path => onEvent(path, 'add'))
  current.watcher.on('unlink', path => onEvent(path, 'unlink'))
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

export function getWatchPathsVersion(scope = getQueryScope()): number {
  return state(scope).watchPathsVersion
}

function replaceDynamicPaths(current: WatchState, paths: string[]): boolean {
  const next = [...new Set(paths.filter(isAbsolute))].sort()
  if (JSON.stringify(next) === JSON.stringify(current.dynamicPaths)) return false
  current.dynamicPaths = next
  current.watchPathsVersion = nextWatchPathsVersion++
  return true
}

export function refreshFileChangedWatcher(scope = getQueryScope()): void {
  if (!state(scope).initialized) return
  startWatching(scope)
}

export function updateWatchPaths(paths: string[], scope = getQueryScope()): void {
  const current = state(scope)
  if (!current.initialized) return
  if (!replaceDynamicPaths(current, paths)) return
  startWatching(scope)
}

export function addWatchPaths(paths: string[], scope = getQueryScope()): void {
  const current = state(scope)
  updateWatchPaths([...current.dynamicPaths, ...paths], scope)
}

export async function onCwdChangedForHooks(oldCwd: string, newCwd: string): Promise<void> {
  if (oldCwd === newCwd) return
  const scope = getQueryScope()
  const current = state(scope)
  current.cwd = newCwd
  const generation = ++current.cwdGeneration
  await clearCwdEnvFiles()
  if (states.get(scope) !== current || current.cwdGeneration !== generation) return
  const fallback = {
    results: [] as HookOutsideReplResult[],
    watchPathsUpdate: { kind: 'unchanged' } as const,
    systemMessages: [] as string[],
  }
  const result = await runWithQueryScope(
    scope,
    () => executeCwdChangedHooks(oldCwd, newCwd),
  ).catch(error => {
    if (states.get(scope) === current && current.cwdGeneration === generation) {
      current.notifier?.(errorMessage(error), true)
    }
    return fallback
  })
  if (states.get(scope) !== current || current.cwdGeneration !== generation) return
  if (result.watchPathsUpdate.kind === 'replace') {
    replaceDynamicPaths(current, result.watchPathsUpdate.paths)
  }
  for (const text of result.systemMessages) current.notifier?.(text, false)
  for (const item of result.results) {
    if (!item.succeeded && item.output) current.notifier?.(item.output, true)
  }
  startWatching(scope)
}

export async function disposeFileChangedWatcher(scope = getQueryScope()): Promise<void> {
  const current = states.get(scope)
  if (!current) return
  const watcher = current.watcher
  current.watcherGeneration++
  current.cwdGeneration++
  current.watcher = null
  states.delete(scope)
  await watcher?.close()
}

export function resetFileChangedWatcherForTesting(): void {
  const current = state(getQueryScope())
  closeWatcher(current)
  replaceDynamicPaths(current, [])
  current.initialized = false
  current.notifier = null
}

export function getWatchedPathsForTesting(scope = getQueryScope()): string[] {
  return resolvePaths(scope)
}
