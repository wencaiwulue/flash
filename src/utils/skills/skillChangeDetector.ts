import chokidar, { type FSWatcher, type WatchOptions } from 'chokidar'
import type { Stats } from 'fs'
import * as platformPath from 'path'
import { getAdditionalDirectoriesForClaudeMd } from '../../bootstrap/state.js'
import {
  clearCommandMemoizationCaches,
  clearCommandsCache,
} from '../../commands.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import {
  clearSkillCaches,
  getSkillsPath,
  onDynamicSkillsLoaded,
} from '../../skills/loadSkillsDir.js'
import { handleDirectoryDeletion, getTrackedDirs } from '../../skills/skillLifecycle.js'
import { resetSentSkillNames } from '../attachments.js'
import { registerCleanup } from '../cleanupRegistry.js'
import { logForDebugging } from '../debug.js'
import { errorMessage } from '../errors.js'
import { getFsImplementation } from '../fsOperations.js'
import { executeConfigChangeHooks, hasBlockingResult } from '../hooks.js'
import { createSignal } from '../signal.js'
import {
  configChangeGate,
  type ConfigChangeLease,
} from '../settings/configChangeGate.js'
import {
  getQueryScope,
  getScopedStore,
  isQueryScopeActive,
  registerQueryScopeCleanup,
  runWithQueryScope,
  type SdkQueryScope,
} from '../sdkQueryScope.js'

/**
 * Time in milliseconds to wait for file writes to stabilize before processing.
 */
const FILE_STABILITY_THRESHOLD_MS = 1000

/**
 * Polling interval in milliseconds for checking file stability.
 */
const FILE_STABILITY_POLL_INTERVAL_MS = 500

/**
 * Time in milliseconds to debounce rapid skill change events into a single
 * reload. Prevents cascading reloads when many skill files change at once
 * (e.g. during auto-update or when another session modifies skill directories).
 * Without this, each file change triggers a full clearSkillCaches() +
 * clearCommandsCache() + listener notification cycle, which can deadlock the
 * event loop when dozens of events fire in rapid succession.
 */
const RELOAD_DEBOUNCE_MS = 300

/**
 * Polling interval for chokidar when usePolling is enabled.
 * Skill files change rarely (manual edits, git operations), so a 2s interval
 * trades negligible latency for far fewer stat() calls than the default 100ms.
 */
const POLLING_INTERVAL_MS = 2000

/**
 * Bun's native fs.watch() has a PathWatcherManager deadlock (oven-sh/bun#27469,
 * #26385): closing a watcher on the main thread while the File Watcher thread
 * is delivering events can hang both threads in __ulock_wait2 forever. Chokidar
 * with depth: 2 on large skill trees (hundreds of subdirs) triggers this
 * reliably when a git operation touches many directories at once — chokidar
 * internally closes/reopens per-directory FSWatchers as dirs are added/removed.
 *
 * Workaround: use stat() polling under Bun. No FSWatcher = no deadlock.
 * The fix is pending upstream; remove this once the Bun PR lands.
 */
const USE_POLLING = typeof Bun !== 'undefined'

type TimingOverrides = {
  stabilityThreshold?: number
  pollInterval?: number
  reloadDebounce?: number
  /** Chokidar fs.stat polling interval when USE_POLLING is active. */
  chokidarInterval?: number
}

type SkillDetectorState = {
  scope: SdkQueryScope
  watcher: FSWatcher | null
  reloadTimer: ReturnType<typeof setTimeout> | null
  pendingChangedPaths: Set<string>
  watchedDynamicDirs: Set<string>
  initialized: boolean
  disposed: boolean
  initializationGeneration: number
  unsubscribeDynamicSkills: (() => void) | null
  unregisterCleanup: (() => void) | null
  unregisterScopeCleanup: (() => void) | null
  skillsChanged: ReturnType<typeof createSignal>
  skillsLease: ConfigChangeLease | undefined
  testOverrides: TimingOverrides | null
}

const SKILL_DETECTOR_STATE = Symbol('skill-detector-state')

function skillDetectorState(): SkillDetectorState {
  const scope = getQueryScope()
  return getScopedStore(SKILL_DETECTOR_STATE, () => ({
    scope,
    watcher: null,
    reloadTimer: null,
    pendingChangedPaths: new Set<string>(),
    watchedDynamicDirs: new Set<string>(),
    initialized: false,
    disposed: false,
    initializationGeneration: 0,
    unsubscribeDynamicSkills: null,
    unregisterCleanup: null,
    unregisterScopeCleanup: null,
    skillsChanged: createSignal(),
    skillsLease: undefined,
    testOverrides: null,
  }))
}

/** Initialize file watching for skill directories in the current query owner. */
export async function initialize(): Promise<void> {
  const state = skillDetectorState()
  const scope = state.scope
  if (state.initialized || state.disposed || !isQueryScopeActive(scope)) return
  const generation = ++state.initializationGeneration
  state.initialized = true
  state.skillsLease = configChangeGate.acquire(scope, 'skills')

  // Each owner subscribes with its own scope. A dynamic load in owner A must
  // never make owner B watch or delete A's directories (or vice versa).
  if (!state.unsubscribeDynamicSkills) {
    state.unsubscribeDynamicSkills = onDynamicSkillsLoaded(sourceScope => {
      if (sourceScope !== scope) return
      if (
        state.disposed ||
        !state.initialized ||
        !isQueryScopeActive(scope)
      ) {
        return
      }
      runWithQueryScope(scope, () => {
        // Clear memoization caches so new skills are picked up. Do not call
        // clearCommandsCache here because that would wipe the dynamic skills.
        clearCommandMemoizationCaches()
        state.skillsChanged.emit()
        watchNewDynamicDirs(state)
      })
    })
  }

  // Graceful shutdown can begin during the first asynchronous path scan.
  // Register before that await so the cleanup snapshot includes this detector.
  state.unregisterCleanup = registerCleanup(async () => {
    await runWithQueryScope(scope, dispose)
  })
  state.unregisterScopeCleanup = registerQueryScopeCleanup(scope, () => {
    void runWithQueryScope(scope, dispose).catch(() => undefined)
  })

  const paths = await getWatchablePaths()
  if (
    state.disposed ||
    generation !== state.initializationGeneration ||
    !isQueryScopeActive(scope)
  ) {
    return
  }
  if (paths.length === 0) return

  logForDebugging(
    `Watching for changes in skill/command directories: ${paths.join(', ')}...`,
  )

  const watcher = chokidar.watch(paths, {
    persistent: true,
    ignoreInitial: true,
    depth: 2, // Skills use skill-name/SKILL.md format
    awaitWriteFinish: {
      stabilityThreshold:
        state.testOverrides?.stabilityThreshold ?? FILE_STABILITY_THRESHOLD_MS,
      pollInterval:
        state.testOverrides?.pollInterval ?? FILE_STABILITY_POLL_INTERVAL_MS,
    },
    // Ignore special file types (sockets, FIFOs, devices) - they cannot be watched
    // and will error with EOPNOTSUPP on macOS. Only allow regular files and directories.
    ignored: ((path: string, stats?: Stats) => {
      if (stats && !stats.isFile() && !stats.isDirectory()) return true
      // Ignore .git directories
      return path.split(platformPath.sep).some(dir => dir === '.git')
    }) as WatchOptions['ignored'],
    ignorePermissionErrors: true,
    usePolling: USE_POLLING,
    interval: state.testOverrides?.chokidarInterval ?? POLLING_INTERVAL_MS,
    atomic: true,
  })
  state.watcher = watcher

  const isCurrent = () =>
    !state.disposed &&
    generation === state.initializationGeneration &&
    isQueryScopeActive(scope)
  const handleScopedChange = (path: string) => {
    if (!isCurrent()) return
    runWithQueryScope(scope, () => handleChange(state, path))
  }
  watcher.on('add', handleScopedChange)
  watcher.on('change', handleScopedChange)
  watcher.on('unlink', handleScopedChange)

  // Capture the owning scope and watcher generation at registration time.
  // Closing an owner invalidates late unlinkDir callbacks synchronously.
  watcher.on('unlinkDir', dirPath => {
    if (!isCurrent()) return
    runWithQueryScope(scope, () => {
      logForDebugging(`[skills] Detected directory deletion: ${dirPath}`)
      handleDirectoryDeletion(dirPath)
      unwatchDir(state, dirPath)
    })
  })
}

async function cleanupDetector(state: SkillDetectorState): Promise<void> {
  state.disposed = true
  state.initializationGeneration++
  if (state.skillsLease) configChangeGate.dispose(state.skillsLease)
  state.skillsLease = undefined
  if (state.unsubscribeDynamicSkills) {
    state.unsubscribeDynamicSkills()
    state.unsubscribeDynamicSkills = null
  }
  if (state.unregisterCleanup) {
    state.unregisterCleanup()
    state.unregisterCleanup = null
  }
  if (state.unregisterScopeCleanup) {
    state.unregisterScopeCleanup()
    state.unregisterScopeCleanup = null
  }
  const closePromise = state.watcher
    ? state.watcher.close()
    : Promise.resolve()
  state.watcher = null
  if (state.reloadTimer) {
    clearTimeout(state.reloadTimer)
    state.reloadTimer = null
  }
  state.pendingChangedPaths.clear()
  state.watchedDynamicDirs.clear()
  state.skillsChanged.clear()
  await closePromise
}

/** Clean up only the current query owner's file watcher. */
export function dispose(): Promise<void> {
  return cleanupDetector(skillDetectorState())
}

/** Subscribe to skill changes in the current query owner. */
export const subscribe = (listener: () => void): (() => void) =>
  skillDetectorState().skillsChanged.subscribe(listener)

async function getWatchablePaths(): Promise<string[]> {
  const fs = getFsImplementation()
  const paths: string[] = []

  // User skills directory (~/.claude/skills)
  const userSkillsPath = getSkillsPath('userSettings', 'skills')
  if (userSkillsPath) {
    try {
      await fs.stat(userSkillsPath)
      paths.push(userSkillsPath)
    } catch {
      // Path doesn't exist, skip it
    }
  }

  // User commands directory (~/.claude/commands)
  const userCommandsPath = getSkillsPath('userSettings', 'commands')
  if (userCommandsPath) {
    try {
      await fs.stat(userCommandsPath)
      paths.push(userCommandsPath)
    } catch {
      // Path doesn't exist, skip it
    }
  }

  // Project skills directory (.claude/skills)
  const projectSkillsPath = getSkillsPath('projectSettings', 'skills')
  if (projectSkillsPath) {
    try {
      // For project settings, resolve to absolute path
      const absolutePath = platformPath.resolve(projectSkillsPath)
      await fs.stat(absolutePath)
      paths.push(absolutePath)
    } catch {
      // Path doesn't exist, skip it
    }
  }

  // Project commands directory (.claude/commands)
  const projectCommandsPath = getSkillsPath('projectSettings', 'commands')
  if (projectCommandsPath) {
    try {
      // For project settings, resolve to absolute path
      const absolutePath = platformPath.resolve(projectCommandsPath)
      await fs.stat(absolutePath)
      paths.push(absolutePath)
    } catch {
      // Path doesn't exist, skip it
    }
  }

  // Additional directories (--add-dir) skills
  for (const dir of getAdditionalDirectoriesForClaudeMd()) {
    const additionalSkillsPath = platformPath.join(dir, '.claude', 'skills')
    try {
      await fs.stat(additionalSkillsPath)
      paths.push(additionalSkillsPath)
    } catch {
      // Path doesn't exist, skip it
    }
  }

  return paths
}

function handleChange(state: SkillDetectorState, path: string): void {
  logForDebugging(`Detected skill change: ${path}`)
  logEvent('tengu_skill_file_changed', {
    source:
      'chokidar' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })

  scheduleReload(state, path)
}

/**
 * Debounce rapid skill changes into a single reload. When many skill files
 * change at once (e.g. auto-update installs a new binary and a new session
 * touches skill directories), each file fires its own chokidar event. Without
 * debouncing, each event triggers clearSkillCaches() + clearCommandsCache() +
 * listener notification — 30 events means 30 full reload cycles, which can
 * deadlock the Bun event loop via rapid FSWatcher watch/unwatch churn.
 */
async function processSkillsReload(
  state: SkillDetectorState,
  paths: string[],
): Promise<void> {
  const scope = state.scope
  const lease = state.skillsLease
  if (!lease || state.disposed || !isQueryScopeActive(scope)) return

  let ticket
  try {
    ticket = await configChangeGate.begin(lease, paths)
  } catch {
    logForDebugging(`ConfigChange snapshot failed for skill paths: ${paths.join(', ')}`, { level: 'error' })
    return
  }
  if (
    state.disposed ||
    state.skillsLease !== lease ||
    !isQueryScopeActive(scope)
  ) {
    return
  }

  let results: Awaited<ReturnType<typeof executeConfigChangeHooks>> = []
  try {
    results = await runWithQueryScope(scope, () =>
      executeConfigChangeHooks('skills', paths[0]!),
    )
  } catch (error) {
    logForDebugging(`ConfigChange skill hook execution failed: ${errorMessage(error)}`)
  }

  let current: boolean
  try {
    current = await configChangeGate.isCurrent(lease, ticket)
  } catch {
    logForDebugging(`ConfigChange snapshot failed for skill paths: ${paths.join(', ')}`, { level: 'error' })
    return
  }
  if (
    !current ||
    state.disposed ||
    state.skillsLease !== lease ||
    !isQueryScopeActive(scope)
  ) {
    return
  }
  if (hasBlockingResult(results)) {
    logForDebugging(
      `ConfigChange hook blocked skill reload (${paths.length} paths)`,
    )
    return
  }
  runWithQueryScope(scope, () => {
    clearSkillCaches()
    clearCommandsCache()
    resetSentSkillNames()
    state.skillsChanged.emit()
  })
}

function scheduleReload(state: SkillDetectorState, changedPath: string): void {
  state.pendingChangedPaths.add(changedPath)
  if (state.reloadTimer) clearTimeout(state.reloadTimer)
  state.reloadTimer = setTimeout(() => {
    state.reloadTimer = null
    const paths = [...state.pendingChangedPaths]
    state.pendingChangedPaths.clear()
    // Fire ConfigChange hook once for the batch and validate the whole ticket
    // afterwards; any changed file invalidates a slow hook's reload.
    void processSkillsReload(state, paths).catch(() => {
      logForDebugging('ConfigChange skill processing failed', { level: 'error' })
    })
  }, state.testOverrides?.reloadDebounce ?? RELOAD_DEBOUNCE_MS)
}

/** Watch newly discovered dynamic skill directories for the current owner. */
function watchNewDynamicDirs(state: SkillDetectorState): void {
  if (!state.watcher || state.disposed) return

  for (const dir of getTrackedDirs()) {
    if (!state.watchedDynamicDirs.has(dir)) {
      logForDebugging(`[skills] Now watching dynamically discovered dir: ${dir}`)
      state.watcher.add(dir)
      state.watchedDynamicDirs.add(dir)
    }
  }
}

/** Unwatch a directory for the current owner (idempotent). */
function unwatchDir(state: SkillDetectorState, dir: string): void {
  if (state.watchedDynamicDirs.has(dir)) {
    state.watcher?.unwatch(dir)
    state.watchedDynamicDirs.delete(dir)
  }
}

/** Reset only the current query owner's internal state for testing. */
export async function resetForTesting(
  overrides?: TimingOverrides,
): Promise<void> {
  const state = skillDetectorState()
  await cleanupDetector(state)
  state.initialized = false
  state.disposed = false
  state.testOverrides = overrides ?? null
}

export const skillChangeDetector = {
  initialize,
  dispose,
  subscribe,
  resetForTesting,
}
