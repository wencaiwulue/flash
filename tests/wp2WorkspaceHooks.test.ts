import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import chokidar, { type FSWatcher, type WatchOptions } from 'chokidar'
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import type { HookOutsideReplResult } from '../src/utils/hooks.ts'
import type { FileChangedHookInput } from '../src/entrypoints/agentSdkTypes.ts'

let reduceWatchPaths: typeof import('../src/utils/hooks/workspaceEventState.ts').reduceWatchPaths
let ConfigChangeGate: typeof import('../src/utils/settings/configChangeGate.ts').ConfigChangeGate
let configChangeGate: typeof import('../src/utils/settings/configChangeGate.ts').configChangeGate
let disposeFileChangedWatcher: typeof import('../src/utils/hooks/fileChangedWatcher.ts').disposeFileChangedWatcher
let getWatchedPathsForTesting: typeof import('../src/utils/hooks/fileChangedWatcher.ts').getWatchedPathsForTesting
let initializeFileChangedWatcher: typeof import('../src/utils/hooks/fileChangedWatcher.ts').initializeFileChangedWatcher
let onCwdChangedForHooks: typeof import('../src/utils/hooks/fileChangedWatcher.ts').onCwdChangedForHooks
let executeCwdChangedHooks: typeof import('../src/utils/hooks.ts').executeCwdChangedHooks
let executeFileChangedHooks: typeof import('../src/utils/hooks.ts').executeFileChangedHooks
let setEnvHookNotifier: typeof import('../src/utils/hooks/fileChangedWatcher.ts').setEnvHookNotifier
let updateWatchPaths: typeof import('../src/utils/hooks/fileChangedWatcher.ts').updateWatchPaths
let getQueryScope: typeof import('../src/utils/sdkQueryScope.ts').getQueryScope
let runWithParentSnapshot: typeof import('../src/utils/sdkQueryScope.ts').runWithParentSnapshot
let finalizeQueryScope: typeof import('../src/utils/sdkQueryScope.ts').finalizeQueryScope
let clearRegisteredHooks: typeof import('../src/bootstrap/state.ts').clearRegisteredHooks
let registerHookCallbacks: typeof import('../src/bootstrap/state.ts').registerHookCallbacks
let setIsInteractive: typeof import('../src/bootstrap/state.ts').setIsInteractive
let settingsChangeDetector: typeof import('../src/utils/settings/changeDetector.ts').settingsChangeDetector
let skillChangeDetector: typeof import('../src/utils/skills/skillChangeDetector.ts').skillChangeDetector
let getSessionEnvironmentVariables: typeof import('../src/utils/sessionEnvironment.ts').getSessionEnvironmentVariables
let invalidateSessionEnvCache: typeof import('../src/utils/sessionEnvironment.ts').invalidateSessionEnvCache
let getSessionEnvDirPath: typeof import('../src/utils/sessionEnvironment.ts').getSessionEnvDirPath
let runCleanupFunctions: typeof import('../src/utils/cleanupRegistry.ts').runCleanupFunctions
let getFsImplementation: typeof import('../src/utils/fsOperations.ts').getFsImplementation
let setFsImplementation: typeof import('../src/utils/fsOperations.ts').setFsImplementation
let clearAllAsyncHooks: typeof import('../src/utils/hooks/AsyncHookRegistry.ts').clearAllAsyncHooks
let setHookOwnerContext: typeof import('../src/utils/hooks/hookOwnerContext.ts').setHookOwnerContext
let getSessionId: typeof import('../src/bootstrap/state.ts').getSessionId
let switchSession: typeof import('../src/bootstrap/state.ts').switchSession
let getSettingsFilePathForSource: typeof import('../src/utils/settings/settings.ts').getSettingsFilePathForSource

const originalConfig = process.env.CLAUDE_CONFIG_DIR
const originalEnvFile = process.env.CLAUDE_ENV_FILE
const originalTestDir = process.env.WP2_TEST_DIR
const ownerA = {}
const ownerB = {}
let root: string
let previousApiKey: string | undefined

beforeAll(async () => {
  Object.assign(globalThis, { MACRO: {
    VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
    VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
  } })
  ;({ reduceWatchPaths } = await import('../src/utils/hooks/workspaceEventState.ts'))
  ;({ ConfigChangeGate, configChangeGate } = await import('../src/utils/settings/configChangeGate.ts'))
  ;({
    disposeFileChangedWatcher,
    getWatchedPathsForTesting,
    initializeFileChangedWatcher,
    onCwdChangedForHooks,
    setEnvHookNotifier,
    updateWatchPaths,
  } = await import('../src/utils/hooks/fileChangedWatcher.ts'))
  ;({ getQueryScope, runWithParentSnapshot, finalizeQueryScope } = await import('../src/utils/sdkQueryScope.ts'))
  ;({ clearRegisteredHooks, registerHookCallbacks, setIsInteractive } = await import('../src/bootstrap/state.ts'))
  ;({ executeCwdChangedHooks, executeFileChangedHooks } = await import('../src/utils/hooks.ts'))
  ;({ settingsChangeDetector } = await import('../src/utils/settings/changeDetector.ts'))
  ;({ skillChangeDetector } = await import('../src/utils/skills/skillChangeDetector.ts'))
  ;({
    getSessionEnvironmentVariables,
    invalidateSessionEnvCache,
    getSessionEnvDirPath,
  } = await import('../src/utils/sessionEnvironment.ts'))
  ;({ runCleanupFunctions } = await import('../src/utils/cleanupRegistry.ts'))
  ;({ getFsImplementation, setFsImplementation } = await import('../src/utils/fsOperations.ts'))
  ;({ clearAllAsyncHooks } = await import('../src/utils/hooks/AsyncHookRegistry.ts'))
  ;({ setHookOwnerContext } = await import('../src/utils/hooks/hookOwnerContext.ts'))
  ;({ getSessionId, switchSession } = await import('../src/bootstrap/state.ts'))
  ;({ getSettingsFilePathForSource } = await import('../src/utils/settings/settings.ts'))
  setIsInteractive(false)
})

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wp2-workspace-'))
  const { setCwdState } = await import('../src/bootstrap/state.ts')
  setCwdState(root)
  previousApiKey = process.env.ANTHROPIC_API_KEY
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
  process.env.WP2_TEST_DIR = root
  delete process.env.CLAUDE_ENV_FILE
  invalidateSessionEnvCache()
  clearRegisteredHooks()
  clearAllAsyncHooks()
})

afterEach(async () => {
  await settingsChangeDetector.resetForTesting()
  await skillChangeDetector.resetForTesting()
  await disposeFileChangedWatcher()
  clearRegisteredHooks()
  clearAllAsyncHooks()
  for (const owner of [ownerA, ownerB]) {
    await runWithParentSnapshot(undefined, async () => {
      await disposeFileChangedWatcher()
      clearRegisteredHooks()
      clearAllAsyncHooks()
    }, owner)
  }
  invalidateSessionEnvCache()
  if (originalConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfig
  if (originalEnvFile === undefined) delete process.env.CLAUDE_ENV_FILE
  else process.env.CLAUDE_ENV_FILE = originalEnvFile
  if (originalTestDir === undefined) delete process.env.WP2_TEST_DIR
  else process.env.WP2_TEST_DIR = originalTestDir
  if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
  else process.env.ANTHROPIC_API_KEY = previousApiKey
  await rm(root, { recursive: true, force: true })
})

afterAll(() => {
  finalizeQueryScope(ownerA)
  finalizeQueryScope(ownerB)
})

const result = (watchPaths?: string[]): HookOutsideReplResult => ({
  succeeded: true, blocked: false, output: '', command: 'fixture', watchPaths,
} as HookOutsideReplResult)

async function eventually(condition: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (!(await condition())) {
    if (Date.now() >= deadline) return false
    await Bun.sleep(20)
  }
  return true
}

async function withRealWatcher(start: () => void | Promise<void>): Promise<{
  watcher: FSWatcher
  options: WatchOptions | undefined
}> {
  const originalWatch = chokidar.watch
  let watcher: FSWatcher | undefined
  let options: WatchOptions | undefined
  let signalReady!: () => void
  const ready = new Promise<void>(resolve => { signalReady = resolve })
  chokidar.watch = ((...args: Parameters<typeof chokidar.watch>) => {
    options = args[1]
    watcher = originalWatch(...args)
    watcher.once('ready', signalReady)
    return watcher
  }) as typeof chokidar.watch
  try {
    await start()
    expect(watcher).toBeDefined()
    await ready
    return { watcher: watcher!, options }
  } finally {
    chokidar.watch = originalWatch
  }
}

function commandHook(command: string, matcher?: string) {
  registerHookCallbacks({ ConfigChange: [{
    matcher,
    hooks: [{ type: 'command', command }],
  }] })
}

function gatedCommand(dir: string): string {
  return `if mkdir '${dir}/first-hook' 2>/dev/null; then
  : > '${dir}/first-started'
  while [ ! -f '${dir}/release-first' ]; do sleep 0.02; done
  : > '${dir}/first-finished'
fi`
}

async function checkPluginRefreshDuringCwd(
  refresh: 'full-load' | 'prune',
  phase: 'clear-env' | 'hook',
): Promise<void> {
  const a = join(root, `${refresh}-${phase}-a`)
  const b = join(root, `${refresh}-${phase}-b`)
  const initialPath = join(root, `${refresh}-${phase}-initial.env`)
  const committedPath = join(root, `${refresh}-${phase}-committed.env`)
  await mkdir(a, { recursive: true })
  await writeFile(initialPath, 'initial')
  await writeFile(committedPath, 'committed')
  const pluginLoader = await import('../src/utils/plugins/pluginLoader.ts')
  const pluginHooks = await import('../src/utils/plugins/loadPluginHooks.ts')
  const { clearAllCaches } = await import('../src/utils/plugins/cacheUtils.ts')
  const loader = spyOn(pluginLoader, 'loadAllPluginsCacheOnly').mockImplementation((async () => ({
    enabled: [], disabled: [], errors: [],
  })) as typeof pluginLoader.loadAllPluginsCacheOnly)
  pluginHooks.clearPluginHookCache()

  let signalHookStarted!: () => void
  let releaseHook!: () => void
  const hookStarted = new Promise<void>(resolve => { signalHookStarted = resolve })
  const hookRelease = new Promise<void>(resolve => { releaseHook = resolve })
  const systemMessage = `${refresh}-${phase}-committed`
  let calls = 0
  registerHookCallbacks({ CwdChanged: [{ hooks: [async () => {
    calls++
    if (phase === 'hook') {
      signalHookStarted()
      await hookRelease
    }
    return {
      systemMessage,
      hookSpecificOutput: { hookEventName: 'CwdChanged', watchPaths: [committedPath] },
    }
  }] }] })
  const notifications: string[] = []
  initializeFileChangedWatcher(a)
  setEnvHookNotifier(text => notifications.push(text))
  const { watcher: staleWatcher } = await withRealWatcher(() => updateWatchPaths([initialPath]))

  let signalClearStarted!: () => void
  let releaseClear!: () => void
  const clearStarted = new Promise<void>(resolve => { signalClearStarted = resolve })
  const clearRelease = new Promise<void>(resolve => { releaseClear = resolve })
  const envDir = await getSessionEnvDirPath()
  const fsPromises = await import('node:fs/promises')
  const originalReaddir = fsPromises.readdir
  let clearIntercepted = false
  const readdir = spyOn(fsPromises, 'readdir').mockImplementation((async (
    target: string,
    options?: { encoding?: BufferEncoding | null; withFileTypes?: false; recursive?: boolean },
  ) => {
    if (phase === 'clear-env' && target === envDir && !clearIntercepted) {
      clearIntercepted = true
      signalClearStarted()
      await clearRelease
    }
    return originalReaddir(target, options)
  }) as typeof fsPromises.readdir)

  const pending = onCwdChangedForHooks(a, b)
  try {
    await (phase === 'clear-env' ? clearStarted : hookStarted)
    if (refresh === 'full-load') await pluginHooks.loadPluginHooks()
    else clearAllCaches()
    expect(await eventually(() => staleWatcher.closed)).toBe(true)
    if (phase === 'clear-env') releaseClear()
    else releaseHook()
    await pending
    expect(calls).toBe(1)
    expect(getWatchedPathsForTesting()).toEqual([committedPath])
    expect(notifications).toEqual([systemMessage])
  } finally {
    releaseClear()
    releaseHook()
    await pending
    readdir.mockRestore()
    loader.mockRestore()
    pluginHooks.clearPluginHookCache()
  }
}

describe('WP2-D upstream workspace lifecycle', () => {
  test('distinguishes missing watchPaths from an explicit empty replacement', () => {
    expect(reduceWatchPaths([result(), result(undefined)])).toEqual({ kind: 'unchanged' })
    expect(reduceWatchPaths([result(), result([])])).toEqual({ kind: 'replace', paths: [] })
    expect(reduceWatchPaths([result(['/b', '/a', '/a', 'relative'])])).toEqual({
      kind: 'replace', paths: ['/a', '/b'],
    })
  })

  test('config tickets use content digests and only the newest batch remains current', async () => {
    const firstPath = join(root, 'settings.json')
    const secondPath = join(root, 'skills.json')
    const gate = new ConfigChangeGate()
    const lease = gate.acquire(getQueryScope(), 'settings-test')
    try {
      await writeFile(firstPath, '{"token":"first-secret"}')
      await writeFile(secondPath, '{}')
      const first = await gate.begin(lease, [firstPath])
      expect(first).not.toHaveProperty('key')
      await writeFile(firstPath, '{"token":"second-secret"}')
      expect(await gate.isCurrent(lease, first)).toBe(false)
      const second = await gate.begin(lease, [firstPath])
      expect(await gate.isCurrent(lease, second)).toBe(true)
      const pendingCheck = gate.isCurrent(lease, second)
      const third = await gate.begin(lease, [firstPath, secondPath])
      expect(await pendingCheck).toBe(false)
      expect(await gate.isCurrent(lease, second)).toBe(false)
      expect(await gate.isCurrent(lease, third)).toBe(true)
      gate.dispose(lease)
      expect(await gate.isCurrent(lease, third)).toBe(false)
      expect(JSON.stringify(first)).not.toContain('first-secret')
      expect(JSON.stringify(second)).not.toContain('second-secret')
    } finally {
      gate.dispose(lease)
    }
  })

  test('config generations are per path with disjoint commits and no generation reuse', async () => {
    const firstPath = join(root, 'first.json')
    const secondPath = join(root, 'second.json')
    const thirdPath = join(root, 'third.json')
    for (const path of [firstPath, secondPath, thirdPath]) await writeFile(path, '{}')
    const gate = new ConfigChangeGate()
    const lease = gate.acquire(getQueryScope(), 'settings-test')
    try {
      const first = await gate.begin(lease, [firstPath])
      const disjoint = await gate.begin(lease, [secondPath])
      expect(await gate.isCurrent(lease, first)).toBe(true)
      expect(await gate.isCurrent(lease, disjoint)).toBe(true)

      const afterCleanup = await gate.begin(lease, [firstPath])
      expect(afterCleanup.generation).toBeGreaterThan(first.generation)
      expect(await gate.isCurrent(lease, first)).toBe(false)
      expect(await gate.isCurrent(lease, afterCleanup)).toBe(true)

      const overlapping = await gate.begin(lease, [firstPath, secondPath])
      const newerOverlap = await gate.begin(lease, [secondPath, thirdPath])
      expect(await gate.isCurrent(lease, overlapping)).toBe(false)
      expect(await gate.isCurrent(lease, newerOverlap)).toBe(true)
    } finally {
      gate.dispose(lease)
    }
  })

  test('config digests use bounded streaming SHA-256 for begin and revalidation', async () => {
    const paths = Array.from({ length: 12 }, (_, index) => join(root, `digest-${index}.txt`))
    for (const [index, path] of paths.entries()) {
      await writeFile(path, `${index}-${'x'.repeat(16_384)}`)
    }
    const fs = await import('node:fs')
    const fsPromises = await import('node:fs/promises')
    const originalCreateReadStream = fs.createReadStream
    const originalReadFile = fsPromises.readFile
    let active = 0
    let maxActive = 0
    let streamReads = 0
    let bufferedReads = 0
    const createReadStream = spyOn(fs, 'createReadStream').mockImplementation(((
      path: string,
      options?: BufferEncoding,
    ) => {
      streamReads++
      active++
      maxActive = Math.max(maxActive, active)
      const stream = originalCreateReadStream(path, options)
      stream.once('end', () => { active-- })
      stream.once('error', () => { active-- })
      return stream
    }) as typeof fs.createReadStream)
    const readFile = spyOn(fsPromises, 'readFile').mockImplementation((async (
      path: string,
      options?: BufferEncoding,
    ) => {
      if (paths.includes(path)) bufferedReads++
      return originalReadFile(path, options)
    }) as typeof fsPromises.readFile)
    const gate = new ConfigChangeGate()
    const lease = gate.acquire(getQueryScope(), 'digest-test')
    try {
      const ticket = await gate.begin(lease, paths)
      expect(await gate.isCurrent(lease, ticket)).toBe(true)
      expect(streamReads).toBe(paths.length * 2)
      expect(bufferedReads).toBe(0)
      expect(maxActive).toBeGreaterThan(0)
      expect(maxActive).toBeLessThanOrEqual(4)
    } finally {
      gate.dispose(lease)
      createReadStream.mockRestore()
      readFile.mockRestore()
    }
  })

  test('a controlled stream failure drains digest workers before the next batch', async () => {
    const failurePath = join(root, 'a-failure.txt')
    const blockedPaths = ['b', 'c', 'd'].map(label => join(root, `${label}-blocked.txt`))
    const tailPath = join(root, 'e-tail.txt')
    const nextPath = join(root, 'z-next.txt')
    const firstPaths = [failurePath, ...blockedPaths, tailPath]
    for (const path of [...firstPaths, nextPath]) await writeFile(path, path)
    const fs = await import('node:fs')
    const originalCreateReadStream = fs.createReadStream
    const blocked: Readable[] = []
    let releaseFailure!: () => void
    const failed = new Promise<void>(resolve => { releaseFailure = resolve })
    let tailOpened = false
    let nextStarted = false
    const createReadStream = spyOn(fs, 'createReadStream').mockImplementation(((
      path: string,
      options?: BufferEncoding,
    ) => {
      if (path === failurePath) {
        const stream = Readable.from((async function * () {
          throw new Error('CONTROLLED_DIGEST_FAILURE')
        })())
        stream.once('error', releaseFailure)
        return stream
      }
      if (blockedPaths.includes(path)) {
        const stream = new Readable({ read() {} })
        blocked.push(stream)
        return stream
      }
      if (path === tailPath) {
        tailOpened = true
        return Readable.from(['unexpected tail'])
      }
      if (path === nextPath) nextStarted = true
      return originalCreateReadStream(path, options)
    }) as typeof fs.createReadStream)
    const gate = new ConfigChangeGate()
    const lease = gate.acquire(getQueryScope(), 'digest-failure-test')
    try {
      let catchStarted = false
      const next = gate.begin(lease, firstPaths).catch(error => {
        catchStarted = true
        return gate.begin(lease, [nextPath])
      })
      await failed
      await Bun.sleep(20)
      const observedBeforeRelease = {
        catchStarted, nextStarted, tailOpened,
      }
      for (const stream of blocked) stream.push(null)
      const ticket = await next
      expect(observedBeforeRelease).toEqual({
        catchStarted: false, nextStarted: false, tailOpened: false,
      })
      expect(tailOpened).toBe(false)
      expect(await gate.isCurrent(lease, ticket)).toBe(true)
    } finally {
      for (const stream of blocked) stream.push(null)
      gate.dispose(lease)
      createReadStream.mockRestore()
    }
  })

  test('a controlled revalidation error conditionally finishes the ticket', async () => {
    const path = join(root, 'revalidation-error.txt')
    await writeFile(path, 'stable')
    const gate = new ConfigChangeGate()
    const lease = gate.acquire(getQueryScope(), 'digest-revalidation-test')
    const fs = await import('node:fs')
    let createReadStream: ReturnType<typeof spyOn> | undefined
    try {
      const ticket = await gate.begin(lease, [path])
      createReadStream = spyOn(fs, 'createReadStream').mockImplementation((() =>
        Readable.from((async function * () {
          throw new Error('CONTROLLED_REVALIDATION_FAILURE')
        })())
      ) as typeof fs.createReadStream)
      await expect(gate.isCurrent(lease, ticket)).rejects.toThrow('CONTROLLED_REVALIDATION_FAILURE')
      createReadStream.mockRestore()
      createReadStream = undefined
      expect(await gate.isCurrent(lease, ticket)).toBe(false)
      const next = await gate.begin(lease, [path])
      expect(await gate.isCurrent(lease, next)).toBe(true)
    } finally {
      createReadStream?.mockRestore()
      gate.dispose(lease)
    }
  })

  test('real FileChanged hooks can clear dynamic paths exactly once', async () => {
    const target = join(root, '.envrc')
    const scope = getQueryScope()
    const events: FileChangedHookInput[] = []
    await writeFile(target, 'A=1')
    registerHookCallbacks({ FileChanged: [{
      hooks: [async input => {
        events.push(input as FileChangedHookInput)
        return { hookSpecificOutput: { hookEventName: 'FileChanged', watchPaths: [] } }
      }],
      pluginRoot: root, pluginName: 'wp2-watch', pluginId: 'wp2-watch@local',
    }] })
    initializeFileChangedWatcher(root)
    await withRealWatcher(() => updateWatchPaths([target], scope))
    await writeFile(target, 'A=2')
    expect(await eventually(() => events.length > 0, 10_000)).toBe(true)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ file_path: target, event: 'change' })
    expect(getWatchedPathsForTesting(scope)).toEqual([])
  }, 15_000)

  test('a registered plugin matcher alone starts a real FileChanged watcher', async () => {
    const target = join(root, '.envrc')
    await writeFile(target, 'A=1')
    const events: FileChangedHookInput[] = []
    registerHookCallbacks({ FileChanged: [{
      matcher: '.envrc',
      hooks: [async input => {
        events.push(input as FileChangedHookInput)
        return {}
      }],
      pluginRoot: root, pluginName: 'wp2-static', pluginId: 'wp2-static@local',
    }] })

    await withRealWatcher(() => initializeFileChangedWatcher(root))
    expect(getWatchedPathsForTesting()).toEqual([target])
    await writeFile(target, 'A=2')
    expect(await eventually(() => events.length > 0, 10_000)).toBe(true)
    expect(events[0]).toMatchObject({ file_path: target, event: 'change' })
  }, 15_000)

  test('a delayed real plugin load rebuilds an already initialized static watcher', async () => {
    const target = join(root, '.envrc')
    await writeFile(target, 'A=1')
    const events: FileChangedHookInput[] = []
    const pluginLoader = await import('../src/utils/plugins/pluginLoader.ts')
    const pluginHooks = await import('../src/utils/plugins/loadPluginHooks.ts')
    let releaseLoad!: () => void
    let markStarted!: () => void
    const loadGate = new Promise<void>(resolve => { releaseLoad = resolve })
    const started = new Promise<void>(resolve => { markStarted = resolve })
    const plugin = {
      name: 'wp2-delayed', path: root, source: 'wp2-delayed@local',
      repository: 'wp2-delayed@local', manifest: { name: 'wp2-delayed' },
      hooksConfig: { FileChanged: [{
        matcher: '.envrc',
        hooks: [async (input: unknown) => {
          events.push(input as FileChangedHookInput)
          return {}
        }],
      }] },
    } as import('../src/types/plugin.ts').LoadedPlugin
    const loader = spyOn(pluginLoader, 'loadAllPluginsCacheOnly').mockImplementation((async () => {
      markStarted()
      await loadGate
      return { enabled: [plugin], disabled: [], errors: [] }
    }) as typeof pluginLoader.loadAllPluginsCacheOnly)
    pluginHooks.clearPluginHookCache()
    try {
      initializeFileChangedWatcher(root)
      const loading = pluginHooks.loadPluginHooks()
      await started
      await withRealWatcher(async () => {
        releaseLoad()
        await loading
      })
      expect(getWatchedPathsForTesting()).toEqual([target])
      await writeFile(target, 'A=2')
      expect(await eventually(() => events.length > 0, 10_000)).toBe(true)
      expect(events[0]).toMatchObject({ file_path: target, event: 'change' })
    } finally {
      releaseLoad()
      loader.mockRestore()
      pluginHooks.clearPluginHookCache()
    }
  }, 15_000)

  test('a real plugin hot reload rebuilds only its owner static watcher', async () => {
    const pluginLoader = await import('../src/utils/plugins/pluginLoader.ts')
    const pluginHooks = await import('../src/utils/plugins/loadPluginHooks.ts')
    const configurations = new Map<number, import('../src/types/plugin.ts').LoadedPlugin[]>()
    const plugin = (label: string, matcher: string, events: FileChangedHookInput[]) => ({
      name: `wp2-${label}`, path: root, source: `wp2-${label}@local`,
      repository: `wp2-${label}@local`, manifest: { name: `wp2-${label}` },
      hooksConfig: { FileChanged: [{
        matcher,
        hooks: [async (input: unknown) => {
          events.push(input as FileChangedHookInput)
          return {}
        }],
      }] },
    }) as import('../src/types/plugin.ts').LoadedPlugin
    const loader = spyOn(pluginLoader, 'loadAllPluginsCacheOnly').mockImplementation((async () => ({
      enabled: configurations.get(getQueryScope().id) ?? [], disabled: [], errors: [],
    })) as typeof pluginLoader.loadAllPluginsCacheOnly)
    const eventsA: FileChangedHookInput[] = []
    const eventsB: FileChangedHookInput[] = []
    const initialA = join(root, 'initial-a.env')
    const reloadedA = join(root, 'reloaded-a.env')
    const staticB = join(root, 'static-b.env')
    for (const path of [initialA, reloadedA, staticB]) await writeFile(path, 'initial')
    try {
      for (const [owner, label, path, events] of [
        [ownerA, 'a', initialA, eventsA],
        [ownerB, 'b', staticB, eventsB],
      ] as const) {
        await runWithParentSnapshot(undefined, async () => {
          pluginHooks.clearPluginHookCache()
          initializeFileChangedWatcher(root)
          configurations.set(getQueryScope().id, [plugin(label, basename(path), events)])
          await withRealWatcher(() => pluginHooks.loadPluginHooks())
        }, owner)
      }
      await runWithParentSnapshot(undefined, async () => {
        pluginHooks.clearPluginHookCache()
        configurations.set(getQueryScope().id, [plugin('a-reloaded', basename(reloadedA), eventsA)])
        await withRealWatcher(() => pluginHooks.loadPluginHooks())
        expect(getWatchedPathsForTesting()).toEqual([reloadedA])
      }, ownerA)
      expect(await runWithParentSnapshot(
        undefined, () => getWatchedPathsForTesting(), ownerB,
      )).toEqual([staticB])

      await writeFile(reloadedA, 'changed')
      await writeFile(staticB, 'changed')
      expect(await eventually(() => eventsA.length > 0 && eventsB.length > 0, 10_000)).toBe(true)
      expect(eventsA[0]).toMatchObject({ file_path: reloadedA, event: 'change' })
      expect(eventsB[0]).toMatchObject({ file_path: staticB, event: 'change' })
    } finally {
      loader.mockRestore()
      await runWithParentSnapshot(undefined, () => pluginHooks.clearPluginHookCache(), ownerA)
      await runWithParentSnapshot(undefined, () => pluginHooks.clearPluginHookCache(), ownerB)
    }
  }, 20_000)

  test('disabling a plugin through cache cleanup prunes its static watcher without reload', async () => {
    const removedPath = join(root, 'removed-plugin.env')
    const currentPath = join(root, 'current-sdk.env')
    for (const path of [removedPath, currentPath]) await writeFile(path, 'initial')
    const events: FileChangedHookInput[] = []
    const pluginLoader = await import('../src/utils/plugins/pluginLoader.ts')
    const pluginHooks = await import('../src/utils/plugins/loadPluginHooks.ts')
    const { clearAllCaches } = await import('../src/utils/plugins/cacheUtils.ts')
    const plugin = {
      name: 'wp2-disabled', path: root, source: 'wp2-disabled@local',
      repository: 'wp2-disabled@local', manifest: { name: 'wp2-disabled' },
      hooksConfig: { FileChanged: [{
        matcher: basename(removedPath),
        hooks: [async () => ({})],
      }] },
    } as import('../src/types/plugin.ts').LoadedPlugin
    let enabled = [plugin]
    const loader = spyOn(pluginLoader, 'loadAllPluginsCacheOnly').mockImplementation((async () => ({
      enabled, disabled: [], errors: [],
    })) as typeof pluginLoader.loadAllPluginsCacheOnly)
    const observe = async (input: unknown) => {
      events.push(input as FileChangedHookInput)
      return {}
    }
    registerHookCallbacks({ FileChanged: [
      { matcher: basename(currentPath), hooks: [observe] },
      { hooks: [observe] },
    ] })
    pluginHooks.clearPluginHookCache()
    try {
      initializeFileChangedWatcher(root)
      const { watcher: pluginWatcher } = await withRealWatcher(() => pluginHooks.loadPluginHooks())
      expect(getWatchedPathsForTesting()).toEqual([currentPath, removedPath])

      enabled = []
      await withRealWatcher(async () => {
        clearAllCaches()
        expect(await eventually(() => pluginWatcher.closed)).toBe(true)
      })
      expect(getWatchedPathsForTesting()).toEqual([currentPath])

      await writeFile(removedPath, 'removed-plugin-change')
      await writeFile(currentPath, 'current-sdk-change')
      expect(await eventually(() => events.some(event =>
        event.file_path === currentPath && event.event === 'change'
      ), 10_000)).toBe(true)
      expect(events.some(event => event.file_path === removedPath)).toBe(false)
    } finally {
      loader.mockRestore()
      pluginHooks.clearPluginHookCache()
    }
  }, 20_000)

  test('explicit owner rebuilds retain their own registered static paths', async () => {
    const staticA = join(root, 'static-a.env')
    const staticB = join(root, 'static-b.env')
    const dynamicA = join(root, 'dynamic-a.env')
    const scopeA = await runWithParentSnapshot(undefined, () => {
      registerHookCallbacks({ FileChanged: [{
        matcher: 'static-a.env', hooks: [async () => ({})],
        pluginRoot: root, pluginName: 'wp2-a', pluginId: 'wp2-a@local',
      }] })
      initializeFileChangedWatcher(root)
      return getQueryScope()
    }, ownerA)
    const scopeB = await runWithParentSnapshot(undefined, () => {
      registerHookCallbacks({ FileChanged: [{
        matcher: 'static-b.env', hooks: [async () => ({})],
        pluginRoot: root, pluginName: 'wp2-b', pluginId: 'wp2-b@local',
      }] })
      initializeFileChangedWatcher(root)
      return getQueryScope()
    }, ownerB)

    updateWatchPaths([dynamicA], scopeA)
    expect(getWatchedPathsForTesting(scopeA)).toEqual([dynamicA, staticA])
    expect(getWatchedPathsForTesting(scopeB)).toEqual([staticB])
  })

  test('managed-only mode excludes registered plugin paths from the static watcher', async () => {
    const settingsModule = await import('../src/utils/settings/settings.ts')
    const original = settingsModule.getSettingsForSource
    const policy = spyOn(settingsModule, 'getSettingsForSource').mockImplementation(source =>
      source === 'policySettings' ? { allowManagedHooksOnly: true } : original(source),
    )
    try {
      registerHookCallbacks({ FileChanged: [{
        matcher: '.envrc', hooks: [async () => ({})],
        pluginRoot: root, pluginName: 'wp2-static', pluginId: 'wp2-static@local',
      }] })
      initializeFileChangedWatcher(root)
      expect(getWatchedPathsForTesting()).toEqual([])
    } finally {
      policy.mockRestore()
    }
  })

  test('a simple watcher delivers add change and unlink with upstream options', async () => {
    const watched = join(root, 'watched')
    const added = join(watched, 'added.env')
    const changed = join(watched, 'changed.env')
    const removed = join(watched, 'removed.env')
    await mkdir(watched, { recursive: true })
    await writeFile(changed, 'before')
    await writeFile(removed, 'remove')
    const events: FileChangedHookInput[] = []
    registerHookCallbacks({ FileChanged: [{ hooks: [async input => {
      events.push(input as FileChangedHookInput)
      return {}
    }] }] })
    initializeFileChangedWatcher(root)
    const { options } = await withRealWatcher(() => updateWatchPaths([watched]))
    expect(options).toMatchObject({
      persistent: true,
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 200 },
      ignorePermissionErrors: true,
    })
    await writeFile(added, 'new')
    expect(await eventually(() => events.some(event =>
      event.file_path === added && event.event === 'add'), 10_000)).toBe(true)
    await writeFile(changed, 'after')
    expect(await eventually(() => events.some(event =>
      event.file_path === changed && event.event === 'change'), 10_000)).toBe(true)
    await unlink(removed)
    expect(await eventually(() => events.some(event =>
      event.file_path === removed && event.event === 'unlink'), 10_000)).toBe(true)
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ file_path: added, event: 'add' }),
      expect.objectContaining({ file_path: changed, event: 'change' }),
      expect.objectContaining({ file_path: removed, event: 'unlink' }),
    ]))
  }, 15_000)

  test('watcher errors are consumed once per generation without uncaught exceptions', async () => {
    const first = join(root, 'error-first.env')
    const second = join(root, 'error-second.env')
    await writeFile(first, 'first')
    await writeFile(second, 'second')
    const notifications: string[] = []
    initializeFileChangedWatcher(root)
    setEnvHookNotifier((text, isError) => { if (isError) notifications.push(text) })
    const { watcher } = await withRealWatcher(() => updateWatchPaths([first]))

    expect(() => watcher.emit('error', new Error('WATCHER_IO_FAILURE'))).not.toThrow()
    expect(() => watcher.emit('error', new Error('WATCHER_IO_FAILURE_AGAIN'))).not.toThrow()
    expect(notifications).toEqual(['WATCHER_IO_FAILURE'])

    const staleErrorListener = watcher.listeners('error')[0]!
    updateWatchPaths([second])
    staleErrorListener(new Error('STALE_WATCHER_FAILURE'))
    expect(notifications).toEqual(['WATCHER_IO_FAILURE'])
  })

  test('watchPaths replacement closes the old watcher before creating its replacement', async () => {
    const first = join(root, 'first.env')
    const second = join(root, 'second.env')
    await writeFile(first, 'first')
    await writeFile(second, 'second')
    initializeFileChangedWatcher(root)
    const { watcher } = await withRealWatcher(() => updateWatchPaths([first]))
    const lifecycle: string[] = []
    const close = watcher.close.bind(watcher)
    watcher.close = () => {
      lifecycle.push('close-old')
      return close()
    }
    const originalWatch = chokidar.watch
    chokidar.watch = ((...args: Parameters<typeof chokidar.watch>) => {
      lifecycle.push('create-new')
      return originalWatch(...args)
    }) as typeof chokidar.watch
    try {
      updateWatchPaths([second])
    } finally {
      chokidar.watch = originalWatch
    }
    expect(lifecycle).toEqual(['close-old', 'create-new'])
    expect(getWatchedPathsForTesting()).toEqual([second])
  })

  test('a gated settings command only reloads the newest content', async () => {
    const config = join(root, 'config')
    const path = join(config, 'settings.json')
    await mkdir(config, { recursive: true })
    await writeFile(path, '{"value":0}')
    commandHook(gatedCommand(root), 'user_settings')
    await settingsChangeDetector.resetForTesting({ stabilityThreshold: 20, pollInterval: 10 })
    const notifications: string[] = []
    const unsubscribe = settingsChangeDetector.subscribe(() => {
      notifications.push(readFileSync(path, 'utf8'))
    })
    try {
      await withRealWatcher(() => settingsChangeDetector.initialize())
      await writeFile(path, '{"value":1}')
      expect(await eventually(() => access(join(root, 'first-started')).then(() => true, () => false))).toBe(true)
      await writeFile(path, '{"value":2}')
      expect(await eventually(() => notifications.length === 1)).toBe(true)
      expect(notifications).toEqual(['{"value":2}'])
      await writeFile(join(root, 'release-first'), '')
      expect(await eventually(() => access(join(root, 'first-finished')).then(() => true, () => false))).toBe(true)
      await Bun.sleep(50)
      expect(notifications).toEqual(['{"value":2}'])
    } finally {
      unsubscribe()
      await writeFile(join(root, 'release-first'), '')
    }
  })

  test('a blocked disjoint settings ticket does not cancel an older valid reload', async () => {
    const userPath = getSettingsFilePathForSource('userSettings')!
    const localPath = getSettingsFilePathForSource('localSettings')!
    await mkdir(dirname(userPath), { recursive: true })
    await mkdir(dirname(localPath), { recursive: true })
    await writeFile(userPath, '{"value":0}')
    await writeFile(localPath, '{"value":0}')
    registerHookCallbacks({ ConfigChange: [
      { matcher: 'user_settings', hooks: [{ type: 'command', command: gatedCommand(root) }] },
      { matcher: 'local_settings', hooks: [{ type: 'command', command:
        `: > '${root}/local-blocked'\nexit 2` }] },
    ] })
    await settingsChangeDetector.resetForTesting({ stabilityThreshold: 20, pollInterval: 10 })
    const notifications: string[] = []
    const unsubscribe = settingsChangeDetector.subscribe(source => { notifications.push(source) })
    try {
      await withRealWatcher(() => settingsChangeDetector.initialize())
      await writeFile(userPath, '{"value":1}')
      expect(await eventually(() => access(join(root, 'first-started')).then(() => true, () => false))).toBe(true)
      await writeFile(localPath, '{"value":1}')
      expect(await eventually(() => access(join(root, 'local-blocked')).then(() => true, () => false))).toBe(true)
      await writeFile(join(root, 'release-first'), '')
      expect(await eventually(() => notifications.includes('userSettings'))).toBe(true)
      expect(notifications).toEqual(['userSettings'])
    } finally {
      unsubscribe()
      await writeFile(join(root, 'release-first'), '')
    }
  })

  test('skills revalidate every file in a gated two-file batch', async () => {
    const skills = join(root, 'config', 'skills')
    const first = join(skills, 'first', 'SKILL.md')
    const second = join(skills, 'second', 'SKILL.md')
    await mkdir(join(skills, 'first'), { recursive: true })
    await mkdir(join(skills, 'second'), { recursive: true })
    await writeFile(first, 'first-0')
    await writeFile(second, 'second-0')
    commandHook(gatedCommand(root), 'skills')
    await skillChangeDetector.resetForTesting({
      stabilityThreshold: 20, pollInterval: 10, reloadDebounce: 30, chokidarInterval: 20,
    })
    let notifications = 0
    const unsubscribe = skillChangeDetector.subscribe(() => { notifications++ })
    try {
      await withRealWatcher(() => skillChangeDetector.initialize())
      await writeFile(first, 'first-1')
      await writeFile(second, 'second-1')
      expect(await eventually(() => access(join(root, 'first-started')).then(() => true, () => false))).toBe(true)
      await writeFile(second, 'second-2')
      expect(await eventually(() => notifications === 1)).toBe(true)
      expect(await readFile(second, 'utf8')).toBe('second-2')
      await writeFile(join(root, 'release-first'), '')
      expect(await eventually(() => access(join(root, 'first-finished')).then(() => true, () => false))).toBe(true)
      await Bun.sleep(50)
      expect(notifications).toBe(1)
    } finally {
      unsubscribe()
      await writeFile(join(root, 'release-first'), '')
    }
  })

  test('settings and skills detector resets only cancel their own lease', async () => {
    const config = join(root, 'config')
    const settingsPath = join(config, 'settings.json')
    await mkdir(config, { recursive: true })
    await writeFile(settingsPath, '{"value":0}')
    commandHook(gatedCommand(root), 'user_settings')
    await settingsChangeDetector.resetForTesting({ stabilityThreshold: 20, pollInterval: 10 })
    let settingsNotifications = 0
    const unsubscribeSettings = settingsChangeDetector.subscribe(() => { settingsNotifications++ })
    await withRealWatcher(() => settingsChangeDetector.initialize())
    await writeFile(settingsPath, '{"value":1}')
    expect(await eventually(() => access(join(root, 'first-started')).then(() => true, () => false))).toBe(true)
    await skillChangeDetector.resetForTesting()
    await writeFile(join(root, 'release-first'), '')
    expect(await eventually(() => settingsNotifications === 1)).toBe(true)
    unsubscribeSettings()
    await settingsChangeDetector.resetForTesting()
    clearRegisteredHooks()

    const skillRoot = join(root, 'skill-reset')
    const skillDir = join(config, 'skills', 'example')
    const skillPath = join(skillDir, 'SKILL.md')
    await mkdir(skillDir, { recursive: true })
    await mkdir(skillRoot, { recursive: true })
    await writeFile(skillPath, 'skill-0')
    commandHook(gatedCommand(skillRoot), 'skills')
    await skillChangeDetector.resetForTesting({
      stabilityThreshold: 20, pollInterval: 10, reloadDebounce: 20, chokidarInterval: 20,
    })
    let skillNotifications = 0
    const unsubscribeSkills = skillChangeDetector.subscribe(() => { skillNotifications++ })
    try {
      await withRealWatcher(() => skillChangeDetector.initialize())
      await writeFile(skillPath, 'skill-1')
      expect(await eventually(() => access(join(skillRoot, 'first-started')).then(() => true, () => false))).toBe(true)
      await settingsChangeDetector.resetForTesting()
      await writeFile(join(skillRoot, 'release-first'), '')
      expect(await eventually(() => skillNotifications === 1)).toBe(true)
    } finally {
      unsubscribeSkills()
      await writeFile(join(skillRoot, 'release-first'), '')
    }
  })

  test('CwdChanged preserves omitted watchPaths and clears an explicit empty list', async () => {
    const a = join(root, 'a')
    const b = join(root, 'b')
    const c = join(root, 'c')
    const target = join(root, 'watched.env')
    await mkdir(a, { recursive: true })
    await writeFile(target, 'initial')
    let output = { systemMessage: 'keep' } as Record<string, unknown>
    registerHookCallbacks({ CwdChanged: [{ hooks: [async () => output] }] })
    const notifications: string[] = []
    initializeFileChangedWatcher(a)
    setEnvHookNotifier((text, isError) => { if (!isError) notifications.push(text) })
    updateWatchPaths([target])
    await onCwdChangedForHooks(a, b)
    expect(getWatchedPathsForTesting()).toEqual([target])
    output = {
      systemMessage: 'clear',
      hookSpecificOutput: { hookEventName: 'CwdChanged', watchPaths: [] },
    }
    await onCwdChangedForHooks(b, c)
    expect(getWatchedPathsForTesting()).toEqual([])
    expect(notifications).toEqual(['keep', 'clear'])
  })

  test('Cwd and File commands write canonical env files and Cwd clears prior values', async () => {
    const a = join(root, 'canonical-a')
    const b = join(root, 'canonical-b')
    const target = join(root, 'canonical.env')
    await mkdir(a, { recursive: true })
    await writeFile(target, 'initial')
    registerHookCallbacks({
      CwdChanged: [{ hooks: [{ type: 'command', command: `printf '%s' "$CLAUDE_ENV_FILE" > '${root}/cwd-env-path'
printf 'export WP2_CWD=C\n' > "$CLAUDE_ENV_FILE"` }] }],
      FileChanged: [{ hooks: [{ type: 'command', command: `printf '%s' "$CLAUDE_ENV_FILE" > '${root}/file-env-path'
printf 'export WP2_FILE=F\n' > "$CLAUDE_ENV_FILE"
printf '%s\n' '{"systemMessage":"FILE","hookSpecificOutput":{"hookEventName":"FileChanged"}}'` }] }],
    })
    const notifications: string[] = []
    initializeFileChangedWatcher(a)
    setEnvHookNotifier(text => notifications.push(text))
    await onCwdChangedForHooks(a, b)
    const envDir = await getSessionEnvDirPath()
    expect(await readFile(join(root, 'cwd-env-path'), 'utf8')).toBe(join(envDir, 'cwdchanged-hook-0.sh'))
    expect(await getSessionEnvironmentVariables()).toEqual({ WP2_CWD: 'C' })
    await withRealWatcher(() => updateWatchPaths([target]))
    await writeFile(target, 'changed')
    expect(await eventually(() => notifications.includes('FILE'), 10_000)).toBe(true)
    expect(await readFile(join(root, 'file-env-path'), 'utf8')).toBe(join(envDir, 'filechanged-hook-0.sh'))
    expect(await getSessionEnvironmentVariables()).toEqual({ WP2_CWD: 'C', WP2_FILE: 'F' })
    await onCwdChangedForHooks(b, a)
    expect(await getSessionEnvironmentVariables()).toEqual({ WP2_CWD: 'C' })
  }, 15_000)

  test('current A/B Cwd and File hooks keep canonical env paths cleanup and loading owner-local', async () => {
    const originalSessionId = getSessionId()
    const cwdA = join(root, 'owner-env-a')
    const cwdB = join(root, 'owner-env-b')
    const nextCwd = join(root, 'owner-env-next')
    const fileA = join(root, 'owner-env-a.env')
    const fileB = join(root, 'owner-env-b.env')
    await mkdir(cwdA, { recursive: true })
    await mkdir(cwdB, { recursive: true })
    await writeFile(fileA, 'a')
    await writeFile(fileB, 'b')
    for (const [owner, label, cwd, target] of [
      [ownerA, 'A', cwdA, fileA],
      [ownerB, 'B', cwdB, fileB],
    ] as const) {
      await runWithParentSnapshot(undefined, async () => {
        setHookOwnerContext({
          sessionId: `owner-session-${label}`,
          promptId: undefined,
          transcriptPath: join(root, `${label}.jsonl`),
          cwd,
        })
        registerHookCallbacks({
          CwdChanged: [{ hooks: [{ type: 'command', command:
            `printf '%s' "$CLAUDE_ENV_FILE" > '${root}/cwd-env-path-${label}'
printf 'export WP2_OWNER_CWD=${label}\n' > "$CLAUDE_ENV_FILE"` }] }],
          FileChanged: [{ hooks: [{ type: 'command', command:
            `printf '%s' "$CLAUDE_ENV_FILE" > '${root}/file-env-path-${label}'
printf 'export WP2_OWNER_FILE=${label}\n' > "$CLAUDE_ENV_FILE"` }] }],
        })
        initializeFileChangedWatcher(cwd)
      }, owner)
    }
    try {
      // The other query's global session switch must not reroute A's current hooks.
      switchSession('global-session-b' as typeof originalSessionId)
      for (const [owner, label, cwd, target] of [
        [ownerA, 'A', cwdA, fileA],
        [ownerB, 'B', cwdB, fileB],
      ] as const) {
        await runWithParentSnapshot(undefined, () => onCwdChangedForHooks(cwd, nextCwd), owner)
        await withRealWatcher(() => runWithParentSnapshot(
          undefined,
          () => updateWatchPaths([target]),
          owner,
        ))
        await writeFile(target, `${label}-changed`)
        expect(await eventually(() => access(join(root, `file-env-path-${label}`)).then(() => true, () => false), 10_000)).toBe(true)
        expect(await readFile(join(root, `cwd-env-path-${label}`), 'utf8')).toBe(join(
          root, 'config', 'session-env', `owner-session-${label}`, 'cwdchanged-hook-0.sh',
        ))
        expect(await readFile(join(root, `file-env-path-${label}`), 'utf8')).toBe(join(
          root, 'config', 'session-env', `owner-session-${label}`, 'filechanged-hook-0.sh',
        ))
        expect(await runWithParentSnapshot(undefined, () => getSessionEnvironmentVariables(), owner)).toEqual({
          WP2_OWNER_CWD: label,
          WP2_OWNER_FILE: label,
        })
      }

      await runWithParentSnapshot(undefined, () => onCwdChangedForHooks(nextCwd, cwdA), ownerA)
      expect(await runWithParentSnapshot(undefined, () => getSessionEnvironmentVariables(), ownerA)).toEqual({
        WP2_OWNER_CWD: 'A',
      })
      expect(await runWithParentSnapshot(undefined, () => getSessionEnvironmentVariables(), ownerB)).toEqual({
        WP2_OWNER_CWD: 'B',
        WP2_OWNER_FILE: 'B',
      })
    } finally {
      switchSession(originalSessionId)
    }
  }, 25_000)

  test.each([
    { refresh: 'full-load', phase: 'clear-env' },
    { refresh: 'full-load', phase: 'hook' },
    { refresh: 'prune', phase: 'clear-env' },
    { refresh: 'prune', phase: 'hook' },
  ] as const)('$refresh refresh during Cwd $phase wait still commits exactly once', async scenario => {
    await checkPluginRefreshDuringCwd(scenario.refresh, scenario.phase)
  }, 15_000)

  test('reverse Cwd completion cannot commit stale paths or notifications', async () => {
    const a = join(root, 'a')
    const b = join(root, 'b')
    const c = join(root, 'c')
    const watchA = join(root, 'a.env')
    const watchC = join(root, 'c.env')
    await mkdir(a, { recursive: true })
    await writeFile(watchA, 'a')
    await writeFile(watchC, 'c')
    let slowStarted = false
    let releaseSlow = false
    registerHookCallbacks({ CwdChanged: [{ hooks: [async input => {
      const cwd = (input as { new_cwd: string }).new_cwd
      if (cwd === b) {
        slowStarted = true
        while (!releaseSlow) await Bun.sleep(10)
        return {
          systemMessage: 'A',
          hookSpecificOutput: { hookEventName: 'CwdChanged', watchPaths: [watchA] },
        }
      }
      return {
        systemMessage: 'C',
        hookSpecificOutput: { hookEventName: 'CwdChanged', watchPaths: [watchC] },
      }
    }] }] })
    const notifications: string[] = []
    initializeFileChangedWatcher(a)
    setEnvHookNotifier(text => notifications.push(text))
    const slow = onCwdChangedForHooks(a, b)
    try {
      expect(await eventually(() => slowStarted)).toBe(true)
      await onCwdChangedForHooks(b, c)
      expect(getWatchedPathsForTesting()).toEqual([watchC])
      releaseSlow = true
      await slow
      expect(getWatchedPathsForTesting()).toEqual([watchC])
      expect(notifications).toEqual(['C'])
    } finally {
      releaseSlow = true
      await slow
    }
  })

  test('a stale FileChanged result cannot replace newer paths or notify', async () => {
    const target = join(root, 'target.env')
    const stale = join(root, 'stale.env')
    await writeFile(target, 'initial')
    let calls = 0
    let releaseFirst = false
    registerHookCallbacks({ FileChanged: [{ hooks: [async () => {
      calls++
      if (calls === 1) {
        while (!releaseFirst) await Bun.sleep(10)
        return {
          systemMessage: 'A',
          hookSpecificOutput: { hookEventName: 'FileChanged', watchPaths: [stale] },
        }
      }
      return { systemMessage: 'B' }
    }] }] })
    const notifications: string[] = []
    initializeFileChangedWatcher(root)
    setEnvHookNotifier(text => notifications.push(text))
    await withRealWatcher(() => updateWatchPaths([target]))
    try {
      await writeFile(target, 'A')
      expect(await eventually(() => calls > 0, 10_000)).toBe(true)
      updateWatchPaths([stale])
      releaseFirst = true
      await Bun.sleep(50)
      expect(getWatchedPathsForTesting()).toEqual([stale])
      expect(notifications).toEqual([])
    } finally {
      releaseFirst = true
    }
  }, 15_000)

  test('async Cwd commands background and retain direct canonical writes', async () => {
    const a = join(root, 'async-a')
    const b = join(root, 'async-b')
    await mkdir(a, { recursive: true })
    registerHookCallbacks({ CwdChanged: [{ hooks: [{
      type: 'command', async: true,
      command: `printf 'export WP2_ENV=A\n' > "$CLAUDE_ENV_FILE"
: > '${root}/async-started'
while [ ! -f '${root}/release-async' ]; do sleep 0.02; done
printf 'export WP2_ENV=LATE\n' >> "$CLAUDE_ENV_FILE"
: > '${root}/async-finished'`,
    }] }] })
    initializeFileChangedWatcher(a)
    let settled = false
    const pending = onCwdChangedForHooks(a, b).then(() => { settled = true })
    try {
      expect(await eventually(() => access(join(root, 'async-started')).then(() => true, () => false))).toBe(true)
      expect(await eventually(() => settled, 250)).toBe(true)
      expect(await getSessionEnvironmentVariables()).toEqual({ WP2_ENV: 'A' })
      expect(await access(join(root, 'async-finished')).then(() => true, () => false)).toBe(false)
    } finally {
      await writeFile(join(root, 'release-async'), '')
      await pending
    }
  })

  test('first-line async protocol backgrounds instead of returning final plain output', async () => {
    registerHookCallbacks({ CwdChanged: [{ hooks: [{
      type: 'command',
      command: `printf '%s\n' '{"async":true}'
: > '${root}/protocol-started'
while [ ! -f '${root}/release-protocol' ]; do sleep 0.02; done
printf 'plain-final\n'`,
    }] }] })
    let settled = false
    const pending = executeCwdChangedHooks(root, join(root, 'next')).then(output => {
      settled = true
      return output
    })
    try {
      expect(await eventually(() => access(join(root, 'protocol-started')).then(() => true, () => false))).toBe(true)
      expect(await eventually(() => settled, 250)).toBe(true)
      const output = await pending
      expect(output.results[0]).toMatchObject({ succeeded: true })
      expect(output.results[0]?.output).not.toContain('plain-final')
    } finally {
      await writeFile(join(root, 'release-protocol'), '')
      await pending
    }
  })

  test('settings reset invalidates an older pending initialize scan', async () => {
    const path = join(root, 'config', 'settings.json')
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, '{}')
    const fsPromises = await import('node:fs/promises')
    const originalStat = fsPromises.stat
    const originalWatch = chokidar.watch
    const releases: Array<() => void> = []
    const watchers: FSWatcher[] = []
    let scans = 0
    let signalSecondScan!: () => void
    const secondScan = new Promise<void>(resolve => { signalSecondScan = resolve })
    const stat = spyOn(fsPromises, 'stat').mockImplementation((async (
      target: string,
      options?: { bigint?: false },
    ) => {
      scans++
      if (scans <= 2) {
        if (scans === 2) signalSecondScan()
        await new Promise<void>(resolve => { releases.push(resolve) })
      }
      return originalStat(target, options)
    }) as typeof fsPromises.stat)
    chokidar.watch = ((...args: Parameters<typeof chokidar.watch>) => {
      const value = originalWatch(...args)
      watchers.push(value)
      return value
    }) as typeof chokidar.watch
    try {
      const first = settingsChangeDetector.initialize()
      expect(await eventually(() => scans === 1)).toBe(true)
      await settingsChangeDetector.resetForTesting()
      const second = settingsChangeDetector.initialize()
      await secondScan
      for (const release of releases) release()
      await Promise.all([first, second])
      expect(watchers).toHaveLength(1)
      await settingsChangeDetector.resetForTesting()
      expect(watchers.every(value => value.closed)).toBe(true)
    } finally {
      for (const release of releases) release()
      stat.mockRestore()
      chokidar.watch = originalWatch
      await Promise.all(watchers.map(value => value.close()))
      await settingsChangeDetector.resetForTesting()
    }
  })

  test('skills reset invalidates an older pending initialize scan', async () => {
    const skillDir = join(root, 'config', 'skills', 'example')
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), 'skill')
    const originalFs = getFsImplementation()
    const originalWatch = chokidar.watch
    const releases: Array<() => void> = []
    const watchers: FSWatcher[] = []
    let scans = 0
    let signalSecondScan!: () => void
    const secondScan = new Promise<void>(resolve => { signalSecondScan = resolve })
    setFsImplementation({
      ...originalFs,
      stat: async (target: string) => {
        scans++
        if (scans <= 2) {
          if (scans === 2) signalSecondScan()
          await new Promise<void>(resolve => { releases.push(resolve) })
        }
        return originalFs.stat(target)
      },
    })
    chokidar.watch = ((...args: Parameters<typeof chokidar.watch>) => {
      const value = originalWatch(...args)
      watchers.push(value)
      return value
    }) as typeof chokidar.watch
    try {
      const first = skillChangeDetector.initialize()
      expect(await eventually(() => scans === 1)).toBe(true)
      await skillChangeDetector.resetForTesting()
      const second = skillChangeDetector.initialize()
      await secondScan
      for (const release of releases) release()
      await Promise.all([first, second])
      expect(watchers).toHaveLength(1)
      await skillChangeDetector.resetForTesting()
      expect(watchers.every(value => value.closed)).toBe(true)
    } finally {
      for (const release of releases) release()
      setFsImplementation(originalFs)
      chokidar.watch = originalWatch
      await Promise.all(watchers.map(value => value.close()))
      await skillChangeDetector.resetForTesting()
    }
  })

  test('settings production cleanup after the first digest await prevents hook startup', async () => {
    const path = join(root, 'config', 'settings.json')
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, '{"value":0}')
    commandHook(`: > '${root}/settings-hook-started'`, 'user_settings')
    await settingsChangeDetector.resetForTesting({ stabilityThreshold: 20, pollInterval: 10 })
    const originalBegin = configChangeGate.begin.bind(configChangeGate)
    let signalSnapshot!: () => void
    let releaseSnapshot!: () => void
    const snapshotStarted = new Promise<void>(resolve => { signalSnapshot = resolve })
    const snapshotRelease = new Promise<void>(resolve => { releaseSnapshot = resolve })
    let intercept = true
    const begin = spyOn(configChangeGate, 'begin').mockImplementation(async (lease, paths) => {
      const ticket = await originalBegin(lease, paths)
      if (intercept) {
        intercept = false
        signalSnapshot()
        await snapshotRelease
      }
      return ticket
    })
    try {
      await withRealWatcher(() => settingsChangeDetector.initialize())
      await writeFile(path, '{"value":1}')
      await snapshotStarted
      await runCleanupFunctions()
      releaseSnapshot()
      await Bun.sleep(100)
      expect(await access(join(root, 'settings-hook-started')).then(() => true, () => false)).toBe(false)
    } finally {
      releaseSnapshot()
      begin.mockRestore()
      await settingsChangeDetector.resetForTesting()
    }
  })

  test('skills production cleanup after the first digest await prevents hook startup', async () => {
    const skillDir = join(root, 'config', 'skills', 'example')
    const path = join(skillDir, 'SKILL.md')
    await mkdir(skillDir, { recursive: true })
    await writeFile(path, 'skill-0')
    commandHook(`: > '${root}/skills-hook-started'`, 'skills')
    await skillChangeDetector.resetForTesting({
      stabilityThreshold: 20, pollInterval: 10, reloadDebounce: 20, chokidarInterval: 20,
    })
    const originalBegin = configChangeGate.begin.bind(configChangeGate)
    let signalSnapshot!: () => void
    let releaseSnapshot!: () => void
    const snapshotStarted = new Promise<void>(resolve => { signalSnapshot = resolve })
    const snapshotRelease = new Promise<void>(resolve => { releaseSnapshot = resolve })
    let intercept = true
    const begin = spyOn(configChangeGate, 'begin').mockImplementation(async (lease, paths) => {
      const ticket = await originalBegin(lease, paths)
      if (intercept) {
        intercept = false
        signalSnapshot()
        await snapshotRelease
      }
      return ticket
    })
    try {
      await withRealWatcher(() => skillChangeDetector.initialize())
      await writeFile(path, 'skill-1')
      await snapshotStarted
      await runCleanupFunctions()
      releaseSnapshot()
      await Bun.sleep(100)
      expect(await access(join(root, 'skills-hook-started')).then(() => true, () => false)).toBe(false)
    } finally {
      releaseSnapshot()
      begin.mockRestore()
      await skillChangeDetector.resetForTesting()
    }
  })

  test('skills production cleanup during the first path-scan await prevents a late watcher', async () => {
    const skillDir = join(root, 'config', 'skills', 'example')
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), 'skill')
    const originalFs = getFsImplementation()
    const originalWatch = chokidar.watch
    let signalScan!: () => void
    let releaseScan!: () => void
    const scanStarted = new Promise<void>(resolve => { signalScan = resolve })
    const scanRelease = new Promise<void>(resolve => { releaseScan = resolve })
    let intercepted = false
    let watchCalls = 0
    let initializing: Promise<void> | undefined
    setFsImplementation({
      ...originalFs,
      stat: async (path: string) => {
        if (!intercepted) {
          intercepted = true
          signalScan()
          await scanRelease
        }
        return originalFs.stat(path)
      },
    })
    chokidar.watch = ((...args: Parameters<typeof chokidar.watch>) => {
      watchCalls++
      return originalWatch(...args)
    }) as typeof chokidar.watch
    try {
      initializing = skillChangeDetector.initialize()
      await scanStarted
      await runCleanupFunctions()
      releaseScan()
      await initializing
      expect(watchCalls).toBe(0)
    } finally {
      releaseScan()
      if (initializing) await initializing
      setFsImplementation(originalFs)
      chokidar.watch = originalWatch
      await skillChangeDetector.resetForTesting()
    }
  })

  test('skills graceful cleanup closes a real watcher before ready', async () => {
    const skillDir = join(root, 'config', 'skills', 'example')
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), 'skill')
    const originalWatch = chokidar.watch
    let realWatcher: FSWatcher | undefined
    let signalCreated!: () => void
    const created = new Promise<void>(resolve => { signalCreated = resolve })
    chokidar.watch = ((...args: Parameters<typeof chokidar.watch>) => {
      realWatcher = originalWatch(...args)
      signalCreated()
      return realWatcher
    }) as typeof chokidar.watch
    try {
      await skillChangeDetector.initialize()
      await created
      await runCleanupFunctions()
      expect(realWatcher!.closed).toBe(true)
    } finally {
      chokidar.watch = originalWatch
      await skillChangeDetector.resetForTesting()
    }
  })

  test('HTTP Cwd and File hooks preserve watchPaths and systemMessage', async () => {
    for (const event of ['CwdChanged', 'FileChanged'] as const) {
      clearRegisteredHooks()
      const server = Bun.serve({
        port: 0,
        fetch: () => Response.json({
          systemMessage: `http-${event}`,
          hookSpecificOutput: { hookEventName: event, watchPaths: [] },
        }),
      })
      try {
        registerHookCallbacks({ [event]: [{ hooks: [{
          type: 'http', url: `http://127.0.0.1:${server.port}`,
        }] }] })
        const output = event === 'CwdChanged'
          ? await executeCwdChangedHooks(root, join(root, 'next'))
          : await executeFileChangedHooks(join(root, 'file.env'), 'change')
        expect(output.results[0]).toMatchObject({
          succeeded: true, watchPaths: [], systemMessage: `http-${event}`,
        })
        expect(output.watchPathsUpdate).toEqual({ kind: 'replace', paths: [] })
        expect(output.systemMessages).toEqual([`http-${event}`])
      } finally {
        server.stop(true)
      }
    }
  })

  test.each([
    { event: 'CwdChanged', transport: 'callback' },
    { event: 'CwdChanged', transport: 'command' },
    { event: 'CwdChanged', transport: 'http' },
    { event: 'FileChanged', transport: 'callback' },
    { event: 'FileChanged', transport: 'command' },
    { event: 'FileChanged', transport: 'http' },
  ] as const)('wrong $transport $event output cannot clear watchers or notify', async scenario => {
    const watched = join(root, 'existing-watch.env')
    await writeFile(watched, 'initial')
    const response = {
      systemMessage: `WRONG_${scenario.event}_${scenario.transport}`,
      hookSpecificOutput: { hookEventName: 'SessionStart' as const, watchPaths: [] },
    }
    let invocations = 0
    const invokedMarker = join(root, `invoked-${scenario.transport}`)
    let server: ReturnType<typeof Bun.serve> | undefined
    const hook = scenario.transport === 'callback'
      ? { type: 'callback' as const, callback: async () => {
          invocations++
          return response
        } }
      : scenario.transport === 'command'
        ? { type: 'command' as const, command:
            `: > '${invokedMarker}'\nprintf '%s' '${JSON.stringify(response)}'` }
        : { type: 'http' as const, url: '' }
    if (scenario.transport === 'http') {
      server = Bun.serve({
        port: 0,
        fetch: () => {
          invocations++
          return Response.json(response)
        },
      })
      hook.url = `http://127.0.0.1:${server.port}`
    }
    const notifications: string[] = []
    try {
      registerHookCallbacks({ [scenario.event]: [{ hooks: [hook] }] })
      initializeFileChangedWatcher(root)
      setEnvHookNotifier(text => notifications.push(text))
      if (scenario.event === 'CwdChanged') {
        updateWatchPaths([watched])
        await onCwdChangedForHooks(root, join(root, `next-${scenario.transport}`))
      } else {
        await withRealWatcher(() => updateWatchPaths([watched]))
        await writeFile(watched, 'changed')
        expect(await eventually(() => scenario.transport === 'command'
          ? access(invokedMarker).then(() => true, () => false)
          : invocations > 0, 10_000)).toBe(true)
        await Bun.sleep(50)
      }
      expect(getWatchedPathsForTesting()).toEqual([watched])
      expect(notifications).toEqual([])
    } finally {
      server?.stop(true)
    }
  }, 15_000)

  test('late owner A cleanup cannot change owner B paths or notifications', async () => {
    const a = join(root, 'owner-a')
    const b = join(root, 'owner-b')
    const watchB = join(root, 'owner-b.env')
    await mkdir(a, { recursive: true })
    await mkdir(b, { recursive: true })
    await writeFile(watchB, 'b')
    let slowStarted = false
    let releaseSlow = false
    const notificationsA: string[] = []
    const notificationsB: string[] = []
    await runWithParentSnapshot(undefined, async () => {
      registerHookCallbacks({ CwdChanged: [{ hooks: [async () => {
        slowStarted = true
        while (!releaseSlow) await Bun.sleep(10)
        return {
          systemMessage: 'A',
          hookSpecificOutput: { hookEventName: 'CwdChanged', watchPaths: [] },
        }
      }] }] })
      initializeFileChangedWatcher(a)
      setEnvHookNotifier(text => notificationsA.push(text))
    }, ownerA)
    await runWithParentSnapshot(undefined, async () => {
      registerHookCallbacks({ CwdChanged: [{ hooks: [async () => ({
        systemMessage: 'B',
        hookSpecificOutput: { hookEventName: 'CwdChanged', watchPaths: [watchB] },
      })] }] })
      initializeFileChangedWatcher(b)
      setEnvHookNotifier(text => notificationsB.push(text))
    }, ownerB)
    const slowA = runWithParentSnapshot(undefined, () => onCwdChangedForHooks(a, b), ownerA)
    try {
      expect(await eventually(() => slowStarted)).toBe(true)
      await runWithParentSnapshot(undefined, () => onCwdChangedForHooks(a, b), ownerB)
      await runWithParentSnapshot(undefined, () => disposeFileChangedWatcher(), ownerA)
      releaseSlow = true
      await slowA
      expect(await runWithParentSnapshot(undefined, () => getWatchedPathsForTesting(), ownerB)).toEqual([watchB])
      expect(notificationsA).toEqual([])
      expect(notificationsB).toEqual(['B'])
    } finally {
      releaseSlow = true
      await slowA
    }
  })
})

type RegisterSdkRepoRootOptions = {
  directory: string
  cwd: string
  launchAdditionalDirectories: string[]
  registrationState: import('../src/utils/sdkControl.ts').SdkRepoRootRegistrationState
  reloadClaudeMd?: (resolved: string) => void | Promise<void>
  reloadPlugins?: () => void | Promise<void>
  reloadSkills?: () => void | Promise<void>
  getAppState: () => import('../src/state/AppStateStore.ts').AppState
  setAppState: (updater: (prev: import('../src/state/AppStateStore.ts').AppState) => import('../src/state/AppStateStore.ts').AppState) => void
  applyDirectories: (resolved: string) => Promise<void>
  refreshSandbox: () => void
  runDirectoryAdded: (resolved: string) => Promise<void>
  signal: AbortSignal
}

type RegisterSdkRepoRoot = (
  options: RegisterSdkRepoRootOptions,
) => Promise<{ directory: string }>

async function loadRegisterSdkRepoRoot(): Promise<RegisterSdkRepoRoot> {
  const module = await import('../src/utils/sdkControl.ts')
  return (module as unknown as { registerSdkRepoRoot: RegisterSdkRepoRoot }).registerSdkRepoRoot
}

async function registrationHarness(
  launchAdditionalDirectories: string[] = [],
  includeCwdAlias = false,
) {
  const [{ applyPermissionUpdate }, { getDefaultAppState }, { createSdkRepoRootRegistrationState }] = await Promise.all([
    import('../src/utils/permissions/PermissionUpdate.ts'),
    import('../src/state/AppStateStore.ts'),
    import('../src/utils/sdkControl.ts'),
  ])
  let appState = getDefaultAppState()
  for (const [directory, source] of [
    ...launchAdditionalDirectories.map(directory => [directory, 'cliArg'] as const),
    ...(includeCwdAlias ? [[root, 'session'] as const] : []),
  ]) {
    appState = {
      ...appState,
      toolPermissionContext: applyPermissionUpdate(appState.toolPermissionContext, {
        type: 'addDirectories', directories: [directory], destination: source,
      }),
    }
  }
  const observed: string[] = []
  const options: RegisterSdkRepoRootOptions = {
    directory: 'nested',
    cwd: root,
    launchAdditionalDirectories,
    registrationState: createSdkRepoRootRegistrationState(root, launchAdditionalDirectories),
    getAppState: () => appState,
    setAppState: updater => { appState = updater(appState) },
    applyDirectories: async resolved => {
      observed.push(`permissions:${resolved}`)
      const toolPermissionContext = applyPermissionUpdate(appState.toolPermissionContext, {
        type: 'addDirectories', directories: [resolved], destination: 'session',
      })
      appState = { ...appState, toolPermissionContext }
    },
    refreshSandbox: () => { observed.push('sandbox') },
    runDirectoryAdded: resolved => {
      observed.push(`hooks:${resolved}`)
      return Promise.resolve()
    },
    reloadClaudeMd: async () => { observed.push('claude-md') },
    reloadPlugins: async () => { observed.push('plugins') },
    reloadSkills: async () => { observed.push('skills') },
    signal: new AbortController().signal,
  }
  return { options, observed, getAppState: () => appState }
}

describe('WP2-D register_repo_root and DirectoryAdded consumers', () => {
  test('control schema accepts the complete register_repo_root request', async () => {
    const { SDKControlRequestSchema } = await import('../src/entrypoints/sdk/controlSchemas.ts')
    const parsed = SDKControlRequestSchema().safeParse({
      type: 'control_request',
      request_id: 'register-1',
      request: {
        subtype: 'register_repo_root',
        directory: 'nested',
        reload_claude_md: true,
        reload_plugins: true,
        reload_skills: true,
      },
    })
    expect(parsed.success).toBe(true)
  })

  test('classic SDK freezes launch cwd and additional directories at query creation', async () => {
    const { createSdkQuery } = await import('../src/utils/sdkQuery.ts')
    const launch = join(root, 'classic-launch')
    const outside = join(root, '..', 'classic-outside')
    await mkdir(launch, { recursive: true })
    await mkdir(join(outside, 'repo'), { recursive: true })
    const options = {
      cwd: launch,
      additionalDirectories: [launch],
      tools: [] as never[],
    }
    const query = createSdkQuery({
      prompt: (async function* () {})(), options,
    })
    try {
      await query.getSettings()
      options.cwd = outside
      options.additionalDirectories[0] = outside
      await expect(query.registerRepoRoot(join(outside, 'repo'))).rejects.toThrow()
    } finally {
      await query.return(undefined).catch(() => {})
    }

    const originalCwd = process.cwd()
    const fallback = createSdkQuery({
      prompt: (async function* () {})(), options: { tools: [] },
    })
    try {
      await fallback.getSettings()
      process.chdir(outside)
      await expect(fallback.registerRepoRoot('repo')).rejects.toThrow()
    } finally {
      process.chdir(originalCwd)
      await fallback.return(undefined).catch(() => {})
    }
  })

  test('classic SDK rejects a launch cwd symlink redirected after initialization', async () => {
    const { createSdkQuery } = await import('../src/utils/sdkQuery.ts')
    const targetA = join(root, 'classic-target-a')
    const targetB = join(root, 'classic-target-b')
    const launch = join(root, 'classic-symlink-launch')
    await mkdir(join(targetA, 'repo'), { recursive: true })
    await mkdir(join(targetB, 'repo'), { recursive: true })
    await symlink(targetA, launch, 'dir')
    const query = createSdkQuery({
      prompt: (async function* () {})(),
      options: { cwd: launch, tools: [] },
    })
    try {
      await query.getSettings()
      await unlink(launch)
      await symlink(targetB, launch, 'dir')
      await expect(query.registerRepoRoot('repo')).rejects.toThrow()
    } finally {
      await query.return(undefined).catch(() => {})
    }
  })

  test('classic SDK resolves a relative launch cwd exactly once', async () => {
    const { createSdkQuery } = await import('../src/utils/sdkQuery.ts')
    const launchBase = join(root, 'relative-cwd-base')
    await mkdir(join(launchBase, 'launch', 'repo'), { recursive: true })
    const originalCwd = process.cwd()
    process.chdir(launchBase)
    const query = createSdkQuery({
      prompt: (async function* () {})(),
      options: { cwd: 'launch', tools: [] },
    })
    try {
      await query.getSettings()
      await expect(query.registerRepoRoot('repo')).resolves.toEqual({
        directory: await realpath(join(launchBase, 'launch', 'repo')),
      })
    } finally {
      process.chdir(originalCwd)
      await query.return(undefined).catch(() => {})
    }
  })

  test('register_repo_root commits permissions before background DirectoryAdded', async () => {
    const registerSdkRepoRoot = await loadRegisterSdkRepoRoot()
    await mkdir(join(root, 'nested'), { recursive: true })
    const { options, observed, getAppState } = await registrationHarness()
    const result = await registerSdkRepoRoot(options)
    expect(result.directory).toBe(await realpath(join(root, 'nested')))
    expect(observed.slice(0, 3)).toEqual([
      `permissions:${result.directory}`, 'sandbox', `hooks:${result.directory}`,
    ])
    expect(getAppState().toolPermissionContext.additionalWorkingDirectories.has(result.directory)).toBe(true)
    const { getAdditionalDirectoriesForClaudeMd } = await import('../src/bootstrap/state.ts')
    expect(getAdditionalDirectoriesForClaudeMd()).toContain(result.directory)
  })

  test.each([
    { label: 'cwd itself', path: () => root },
    { label: 'sibling', path: () => join(root, '..', 'wp2-outside') },
    { label: 'symlink escape', path: () => join(root, 'escape') },
    { label: 'NT namespace', path: () => '\\\\?\\C:\\outside' },
    { label: 'UNC', path: () => '\\\\server\\share\\outside' },
  ])('rejects $label without committing permissions or hooks', async scenario => {
    const registerSdkRepoRoot = await loadRegisterSdkRepoRoot()
    const outside = join(root, '..', 'wp2-outside')
    await mkdir(outside, { recursive: true })
    if (scenario.label === 'symlink escape') await symlink(outside, join(root, 'escape'), 'dir')
    const { options, observed, getAppState } = await registrationHarness()
    await expect(registerSdkRepoRoot({ ...options, directory: scenario.path() })).rejects.toThrow()
    expect(observed).toEqual([])
    expect(getAppState().toolPermissionContext.additionalWorkingDirectories.size).toBe(0)
  })

  test('spelling rejection happens before realpath filesystem access', async () => {
    const registerSdkRepoRoot = await loadRegisterSdkRepoRoot()
    const fs = await import('node:fs/promises')
    const access = spyOn(fs, 'realpath')
    const { options, observed } = await registrationHarness()
    access.mockClear()
    try {
      await expect(registerSdkRepoRoot({
        ...options, directory: '//server/share/outside',
      })).rejects.toThrow()
      expect(access).not.toHaveBeenCalled()
      expect(observed).toEqual([])
    } finally {
      access.mockRestore()
    }
  })

  test('a strict child of a launch additional directory succeeds with its realpath', async () => {
    const registerSdkRepoRoot = await loadRegisterSdkRepoRoot()
    const launch = join(root, 'launch')
    await mkdir(join(launch, 'repo'), { recursive: true })
    const { options, observed } = await registrationHarness([launch])
    const result = await registerSdkRepoRoot({ ...options, directory: join(launch, 'repo') })
    expect(result.directory).toBe(await realpath(join(launch, 'repo')))
    expect(observed.slice(0, 3)).toEqual([
      `permissions:${result.directory}`, 'sandbox', `hooks:${result.directory}`,
    ])
  })

  test('a session-source realpath alias of launch cwd still permits its strict children', async () => {
    const registerSdkRepoRoot = await loadRegisterSdkRepoRoot()
    await mkdir(join(root, 'nested'), { recursive: true })
    const { options, observed } = await registrationHarness([], true)
    const result = await registerSdkRepoRoot(options)
    expect(result.directory).toBe(await realpath(join(root, 'nested')))
    expect(observed.filter(value => value.startsWith('hooks:'))).toEqual([
      `hooks:${result.directory}`,
    ])
  })

  test('an ancestor of a launch additional directory is rejected as nested', async () => {
    const registerSdkRepoRoot = await loadRegisterSdkRepoRoot()
    const launch = join(root, 'parent', 'launch')
    await mkdir(launch, { recursive: true })
    const { options, observed } = await registrationHarness([launch])
    await expect(registerSdkRepoRoot({
      ...options, directory: join(root, 'parent'),
    })).rejects.toThrow()
    expect(observed).toEqual([])
  })

  test('duplicate and nested registrations cannot expand launch roots or re-fire hooks', async () => {
    const registerSdkRepoRoot = await loadRegisterSdkRepoRoot()
    await mkdir(join(root, 'parent', 'child'), { recursive: true })
    const { options, observed, getAppState } = await registrationHarness()
    const first = await registerSdkRepoRoot({ ...options, directory: 'parent/child' })
    for (const candidate of [first.directory, join(first.directory, 'nested'), join(root, 'parent')]) {
      await mkdir(candidate, { recursive: true })
      await expect(registerSdkRepoRoot({ ...options, directory: candidate })).rejects.toThrow()
    }
    expect(observed.filter(value => value.startsWith('hooks:'))).toEqual([`hooks:${first.directory}`])
    expect(getAppState().toolPermissionContext.additionalWorkingDirectories.size).toBe(1)
  })

  test('concurrent duplicate and nested registrations commit exactly one root and hook', async () => {
    const registerSdkRepoRoot = await loadRegisterSdkRepoRoot()
    await mkdir(join(root, 'parent', 'child'), { recursive: true })
    for (const candidates of [
      ['parent/child', 'parent/child'],
      ['parent', 'parent/child'],
    ]) {
      const { options, observed, getAppState } = await registrationHarness()
      let applyCalls = 0
      const applyDirectories = options.applyDirectories
      options.applyDirectories = async resolved => {
        applyCalls++
        if (applyCalls === 1) await Bun.sleep(100)
        await applyDirectories(resolved)
      }
      const results = await Promise.allSettled(candidates.map(directory =>
        registerSdkRepoRoot({ ...options, directory }),
      ))
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
      expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
      expect(observed.filter(value => value.startsWith('hooks:'))).toHaveLength(1)
      expect(getAppState().toolPermissionContext.additionalWorkingDirectories.size).toBe(1)
      await rm(join(root, 'parent'), { recursive: true })
      await mkdir(join(root, 'parent', 'child'), { recursive: true })
    }
  })

  test('a deleted registered directory still blocks its ancestor', async () => {
    const registerSdkRepoRoot = await loadRegisterSdkRepoRoot()
    await mkdir(join(root, 'parent', 'child'), { recursive: true })
    const { options, observed } = await registrationHarness()
    await registerSdkRepoRoot({ ...options, directory: 'parent/child' })
    await rm(join(root, 'parent', 'child'), { recursive: true })
    await expect(registerSdkRepoRoot({ ...options, directory: 'parent' })).rejects.toThrow()
    expect(observed.filter(value => value.startsWith('hooks:'))).toHaveLength(1)
  })

  test('one missing launch additional root neither vetoes cwd children nor permits its ancestor', async () => {
    const registerSdkRepoRoot = await loadRegisterSdkRepoRoot()
    const missingLaunch = join(root, 'parent', 'launch')
    await mkdir(join(root, 'nested'), { recursive: true })
    await mkdir(join(root, 'parent'), { recursive: true })
    const { options, observed } = await registrationHarness([missingLaunch])
    await expect(registerSdkRepoRoot(options)).resolves.toEqual({
      directory: await realpath(join(root, 'nested')),
    })
    await expect(registerSdkRepoRoot({
      ...options,
      directory: join(root, 'parent'),
    })).rejects.toThrow()
    expect(observed.filter(value => value.startsWith('hooks:'))).toHaveLength(1)
  })

  test('each reload flag reaches only its consumer and reload failure does not roll back registration', async () => {
    const registerSdkRepoRoot = await loadRegisterSdkRepoRoot()
    await mkdir(join(root, 'nested'), { recursive: true })
    const { options, observed, getAppState } = await registrationHarness()
    await expect(registerSdkRepoRoot({
      ...options,
      reloadPlugins: () => { throw new Error('RELOAD_PLUGIN_FAILURE') },
    })).rejects.toThrow('RELOAD_PLUGIN_FAILURE')
    expect(observed).toEqual([
      `permissions:${await realpath(join(root, 'nested'))}`,
      'sandbox',
      `hooks:${await realpath(join(root, 'nested'))}`,
      'claude-md',
    ])
    expect(getAppState().toolPermissionContext.additionalWorkingDirectories.size).toBe(1)
    await expect(registerSdkRepoRoot(options)).rejects.toThrow()
    expect(observed.filter(value => value.startsWith('hooks:'))).toHaveLength(1)
  })

  test('classic additional directory consumers do not leak into a later query', async () => {
    const { createSdkQuery } = await import('../src/utils/sdkQuery.ts')
    const launchA = join(root, 'query-a')
    const launchB = join(root, 'query-b')
    const skill = join(launchA, 'repo', '.claude', 'skills', 'query-a-only')
    await mkdir(skill, { recursive: true })
    await mkdir(launchB, { recursive: true })
    await writeFile(join(skill, 'SKILL.md'), [
      '---',
      'name: query-a-only',
      'description: Query A only',
      '---',
      'QUERY_A_ONLY',
    ].join('\n'))
    const queryA = createSdkQuery({
      prompt: (async function* () {})(),
      options: { cwd: launchA, settingSources: ['project'], tools: [] },
    })
    try {
      await queryA.registerRepoRoot('repo', { reloadSkills: true })
      expect((await queryA.supportedCommands()).map(command => command.name)).toContain('query-a-only')
    } finally {
      await queryA.return(undefined).catch(() => {})
    }
    const queryB = createSdkQuery({
      prompt: (async function* () {})(),
      options: { cwd: launchB, settingSources: ['project'], tools: [] },
    })
    try {
      expect((await queryB.supportedCommands()).map(command => command.name)).not.toContain('query-a-only')
    } finally {
      await queryB.return(undefined).catch(() => {})
    }
  })

  test('sandbox refresh failure rolls back registration and permits a hook-once retry', async () => {
    const registerSdkRepoRoot = await loadRegisterSdkRepoRoot()
    await mkdir(join(root, 'nested'), { recursive: true })
    const { options, observed, getAppState } = await registrationHarness()
    const resolved = await realpath(join(root, 'nested'))
    options.refreshSandbox = () => {
      observed.push('sandbox')
      throw new Error('SANDBOX_REFRESH_FAILURE')
    }
    await expect(registerSdkRepoRoot(options)).rejects.toThrow('SANDBOX_REFRESH_FAILURE')
    expect(getAppState().toolPermissionContext.additionalWorkingDirectories.size).toBe(0)
    const { getAdditionalDirectoriesForClaudeMd } = await import('../src/bootstrap/state.ts')
    expect(getAdditionalDirectoriesForClaudeMd()).not.toContain(resolved)
    expect(observed.filter(value => value.startsWith('hooks:'))).toEqual([])
    options.refreshSandbox = () => { observed.push('sandbox') }
    await expect(registerSdkRepoRoot(options)).resolves.toEqual({ directory: resolved })
    expect(observed.filter(value => value.startsWith('hooks:'))).toEqual([`hooks:${resolved}`])
  })

  test('a slow older skills scan cannot overwrite the newest commands', async () => {
    const { createLatestGenerationCommitter } = await import('../src/commands.ts')
    const committed: string[][] = []
    const reload = createLatestGenerationCommitter<string[]>(commands => {
      committed.push(commands)
    })
    let releaseOld!: (commands: string[]) => void
    const oldCommands = new Promise<string[]>(resolve => { releaseOld = resolve })
    const slow = reload(() => oldCommands)
    const latest = reload(async () => ['new-skill'])
    await latest
    releaseOld(['old-skill'])
    await slow
    expect(committed).toEqual([['new-skill']])
  })

  test.each(['return', 'exhaustion'] as const)('classic %s aborts a background DirectoryAdded callback', async mode => {
    const { createSdkQuery } = await import('../src/utils/sdkQuery.ts')
    await mkdir(join(root, `cleanup-${mode}`), { recursive: true })
    const abortController = new AbortController()
    let signalHookStarted!: () => void
    const hookStarted = new Promise<void>(resolve => { signalHookStarted = resolve })
    let hookAborted = false
    const query = createSdkQuery({
      prompt: (async function* () {})(),
      options: {
        cwd: root,
        tools: [],
        abortController,
        hooks: { DirectoryAdded: [{ hooks: [async (_input, _toolUseId, { signal }) => {
          signalHookStarted()
          await new Promise<void>(resolve => {
            if (signal.aborted) {
              hookAborted = true
              resolve()
              return
            }
            signal.addEventListener('abort', () => {
              hookAborted = true
              resolve()
            }, { once: true })
          })
          return {}
        }] }] },
      },
    })
    try {
      await query.registerRepoRoot(`cleanup-${mode}`)
      await hookStarted
      if (mode === 'return') {
        await query.return(undefined)
      } else {
        for await (const _message of query) {
          // Exhaust the empty prompt so normal run cleanup owns the hook.
        }
      }
      expect(hookAborted).toBe(true)
    } finally {
      abortController.abort('test-cleanup')
      await query.close('test-cleanup').catch(() => {})
    }
  })

  test('startup and Permissions directory updates never execute DirectoryAdded', async () => {
    const directory = join(root, 'permissions-only')
    await mkdir(directory, { recursive: true })
    let calls = 0
    registerHookCallbacks({ DirectoryAdded: [{ hooks: [async () => {
      calls++
      return { systemMessage: 'UNEXPECTED_DIRECTORY_ADDED' }
    }] }] })
    const { initializeToolPermissionContext } = await import('../src/utils/permissions/permissionSetup.ts')
    const { applyPermissionUpdate } = await import('../src/utils/permissions/PermissionUpdate.ts')
    const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
    const initialized = await initializeToolPermissionContext({
      allowedToolsCli: [], disallowedToolsCli: [], permissionMode: 'default',
      allowDangerouslySkipPermissions: false, addDirs: [directory],
    })
    const appState = getDefaultAppState()
    const permissionUpdate = applyPermissionUpdate(appState.toolPermissionContext, {
      type: 'addDirectories', directories: [join(root, 'permissions-ui')], destination: 'session',
    })
    expect(initialized.toolPermissionContext.additionalWorkingDirectories.size).toBeGreaterThan(0)
    expect(permissionUpdate.additionalWorkingDirectories.size).toBe(1)
    await Bun.sleep(50)
    expect(calls).toBe(0)
  })

  test('remote register_repo_root returns directory only in the standard response payload', async () => {
    const { startSdkRemoteControl } = await import('../src/utils/sdkRemoteControl.ts')
    const responses: unknown[] = []
    const directory = await realpath(root)
    const query = {
      registerRepoRoot: async (value: string, flags: unknown) => {
        expect(value).toBe('nested')
        expect(flags).toEqual({ reloadClaudeMd: true })
        return { directory }
      },
      interrupt: async () => {},
      return: async () => ({ done: true, value: undefined }),
      [Symbol.asyncIterator]: async function* () {},
    } as unknown as import('../src/entrypoints/sdk/runtimeTypes.ts').InternalQuery
    const handle: import('../src/entrypoints/agentSdkTypes.ts').RemoteControlHandle = {
      sessionUrl: 'https://claude.ai/code/cse_wp2', environmentId: '', bridgeSessionId: 'cse_wp2',
      write: () => {}, sendResult: () => {}, sendControlRequest: () => {},
      sendControlResponse: response => { responses.push(response) }, sendControlCancelRequest: () => {},
      inboundPrompts: async function* () {},
      controlRequests: async function* () {
        yield {
          type: 'control_request', request_id: 'register-remote',
          request: { subtype: 'register_repo_root', directory: 'nested', reload_claude_md: true },
        }
      },
      permissionResponses: async function* () {}, onStateChange: () => {}, teardown: async () => {},
    }
    const controller = startSdkRemoteControl({
      handle, query, channel: { push: () => {} } as never,
    })
    expect(await eventually(() => responses.length === 1)).toBe(true)
    expect(responses[0]).toEqual({
      type: 'control_response',
      response: {
        subtype: 'success', request_id: 'register-remote', response: { directory },
      },
    })
    expect(responses[0]).not.toHaveProperty('directory')
    await controller.stop()
  })

  test('add-dir appends one proactive system message after its first reply', async () => {
    const { call } = await import('../src/commands/add-dir/add-dir.tsx')
    const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
    let appState = getDefaultAppState()
    const abortController = new AbortController()
    const messages: import('../src/types/message.ts').Message[] = []
    const replies: string[] = []
    registerHookCallbacks({ DirectoryAdded: [{ hooks: [async () => ({
      systemMessage: 'WP2_ADD_DIR_PROACTIVE',
    })] }] })
    const context = {
      abortController,
      getAppState: () => appState,
      setAppState: (updater: (prev: typeof appState) => typeof appState) => { appState = updater(appState) },
      setMessages: (updater: (prev: typeof messages) => typeof messages) => {
        const next = updater(messages)
        messages.splice(0, messages.length, ...next)
      },
    } as unknown as import('../src/commands.ts').LocalJSXCommandContext
    const directory = join(root, 'slash-target')
    await mkdir(directory, { recursive: true })
    const element = await call((result?: string) => { replies.push(result ?? '') }, context, directory) as {
      props: { onAddDirectory: (path: string, remember?: boolean) => Promise<void> }
    }
    await element.props.onAddDirectory(directory, false)
    expect(replies).toHaveLength(1)
    expect(replies[0]).toContain('Added')
    expect(await eventually(() => messages.length === 1)).toBe(true)
    expect(messages[0]).toMatchObject({
      type: 'system', subtype: 'informational', content: 'WP2_ADD_DIR_PROACTIVE', level: 'info',
    })
    expect(replies).toHaveLength(1)
  })

  test('later cancelled or successful add-dir calls preserve every committed hook reply', async () => {
    const { call } = await import('../src/commands/add-dir/add-dir.tsx')
    const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
    let releaseHook!: () => void
    let signalHookStarted!: () => void
    const hookGate = new Promise<void>(resolve => { releaseHook = resolve })
    const hookStarted = new Promise<void>(resolve => { signalHookStarted = resolve })
    let appState = getDefaultAppState()
    const abortController = new AbortController()
    const messages: import('../src/types/message.ts').Message[] = []
    registerHookCallbacks({ DirectoryAdded: [{ hooks: [async input => {
      const directory = (input as { directory: string }).directory
      if (directory === join(root, 'slash-first-target')) {
        signalHookStarted()
        await hookGate
        return { systemMessage: 'WP2_FIRST_ADDITION_SURVIVES_CANCEL' }
      }
      return { systemMessage: 'WP2_SECOND_ADDITION_REPLY' }
    }] }] })
    const context = {
      abortController,
      getAppState: () => appState,
      setAppState: (updater: (prev: typeof appState) => typeof appState) => { appState = updater(appState) },
      setMessages: (updater: (prev: typeof messages) => typeof messages) => {
        const next = updater(messages)
        messages.splice(0, messages.length, ...next)
      },
    } as unknown as import('../src/commands.ts').LocalJSXCommandContext
    const directory = join(root, 'slash-first-target')
    await mkdir(directory, { recursive: true })
    const first = await call(() => {}, context, directory) as {
      props: { onAddDirectory: (path: string, remember?: boolean) => Promise<void> }
    }
    await first.props.onAddDirectory(directory, false)
    await hookStarted
    await call(() => {}, context, join(root, 'missing-cancelled-target'))
    const secondDirectory = join(root, 'slash-second-target')
    await mkdir(secondDirectory, { recursive: true })
    const second = await call(() => {}, context, secondDirectory) as {
      props: { onAddDirectory: (path: string, remember?: boolean) => Promise<void> }
    }
    await second.props.onAddDirectory(secondDirectory, false)
    releaseHook()
    expect(await eventually(() => messages.length === 2)).toBe(true)
    expect(messages.map(message => JSON.stringify(message))).toEqual(expect.arrayContaining([
      expect.stringContaining('WP2_FIRST_ADDITION_SURVIVES_CANCEL'),
      expect.stringContaining('WP2_SECOND_ADDITION_REPLY'),
    ]))
  })

  test('add-dir surfaces DirectoryAdded timeout or cancellation while its owner stays open', async () => {
    const { call } = await import('../src/commands/add-dir/add-dir.tsx')
    const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
    let appState = getDefaultAppState()
    const messages: import('../src/types/message.ts').Message[] = []
    registerHookCallbacks({ DirectoryAdded: [{ hooks: [{
      type: 'command', command: 'sleep 1', timeout: 0.05,
    }] }] })
    const context = {
      abortController: new AbortController(),
      getAppState: () => appState,
      setAppState: (updater: (prev: typeof appState) => typeof appState) => { appState = updater(appState) },
      setMessages: (updater: (prev: typeof messages) => typeof messages) => {
        const next = updater(messages)
        messages.splice(0, messages.length, ...next)
      },
    } as unknown as import('../src/commands.ts').LocalJSXCommandContext
    const directory = join(root, 'slash-timeout-target')
    await mkdir(directory, { recursive: true })
    const element = await call(() => {}, context, directory) as {
      props: { onAddDirectory: (path: string, remember?: boolean) => Promise<void> }
    }
    await element.props.onAddDirectory(directory, false)
    expect(await eventually(() => messages.length === 1)).toBe(true)
    expect(messages[0]).toMatchObject({ level: 'error' })
    expect(JSON.stringify(messages[0])).toMatch(/cancelled|timed out/)
  })

  test('add-dir surfaces a callback timeout while its owner stays open', async () => {
    const { call } = await import('../src/commands/add-dir/add-dir.tsx')
    const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
    let appState = getDefaultAppState()
    const messages: import('../src/types/message.ts').Message[] = []
    registerHookCallbacks({ DirectoryAdded: [{ hooks: [{
      type: 'callback', timeout: 0.05,
      callback: async () => {
        await Bun.sleep(200)
        return {}
      },
    }] }] })
    const context = {
      abortController: new AbortController(),
      getAppState: () => appState,
      setAppState: (updater: (prev: typeof appState) => typeof appState) => { appState = updater(appState) },
      setMessages: (updater: (prev: typeof messages) => typeof messages) => {
        const next = updater(messages)
        messages.splice(0, messages.length, ...next)
      },
    } as unknown as import('../src/commands.ts').LocalJSXCommandContext
    const directory = join(root, 'slash-callback-timeout-target')
    await mkdir(directory, { recursive: true })
    const element = await call(() => {}, context, directory) as {
      props: { onAddDirectory: (path: string, remember?: boolean) => Promise<void> }
    }
    await element.props.onAddDirectory(directory, false)
    expect(await eventually(() => messages.length === 1)).toBe(true)
    expect(messages[0]).toMatchObject({ level: 'error' })
    expect(JSON.stringify(messages[0])).toMatch(/cancelled|timed out/)
  })

  test('add-dir appends hook failure as an independent error reply', async () => {
    const { call } = await import('../src/commands/add-dir/add-dir.tsx')
    const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
    let appState = getDefaultAppState()
    const messages: import('../src/types/message.ts').Message[] = []
    const replies: string[] = []
    registerHookCallbacks({ DirectoryAdded: [{ hooks: [async () => {
      throw new Error('WP2_DIRECTORY_VISIBLE_FAILURE')
    }] }] })
    const context = {
      abortController: new AbortController(),
      getAppState: () => appState,
      setAppState: (updater: (prev: typeof appState) => typeof appState) => { appState = updater(appState) },
      setMessages: (updater: (prev: typeof messages) => typeof messages) => {
        const next = updater(messages)
        messages.splice(0, messages.length, ...next)
      },
    } as unknown as import('../src/commands.ts').LocalJSXCommandContext
    const directory = join(root, 'slash-failure-target')
    await mkdir(directory, { recursive: true })
    const element = await call((result?: string) => { replies.push(result ?? '') }, context, directory) as {
      props: { onAddDirectory: (path: string, remember?: boolean) => Promise<void> }
    }
    await element.props.onAddDirectory(directory, false)
    expect(replies).toHaveLength(1)
    expect(await eventually(() => messages.length === 1)).toBe(true)
    expect(messages[0]).toMatchObject({ type: 'system', subtype: 'informational', level: 'error' })
    expect(JSON.stringify(messages[0])).toContain('Callback failed for DirectoryAdded')
    expect(replies).toHaveLength(1)
  })

  test('direct production clear invalidates gated add-dir feedback without an abort controller', async () => {
    const { call } = await import('../src/commands/add-dir/add-dir.tsx')
    const { clearConversation } = await import('../src/commands/clear/conversation.ts')
    const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
    const { setOriginalCwd } = await import('../src/bootstrap/state.ts')
    let releaseHook!: () => void
    let signalHookStarted!: () => void
    const hookGate = new Promise<void>(resolve => { releaseHook = resolve })
    const hookStarted = new Promise<void>(resolve => { signalHookStarted = resolve })
    let appState = getDefaultAppState()
    const messages: import('../src/types/message.ts').Message[] = []
    registerHookCallbacks({ DirectoryAdded: [{ hooks: [async () => {
      signalHookStarted()
      await hookGate
      return { systemMessage: 'WP2_PLAN_OR_IDLE_OLD_FEEDBACK' }
    }] }] })
    const context = {
      abortController: new AbortController(),
      getAppState: () => appState,
      setAppState: (updater: (prev: typeof appState) => typeof appState) => { appState = updater(appState) },
      setMessages: (updater: (prev: typeof messages) => typeof messages) => {
        const next = updater(messages)
        messages.splice(0, messages.length, ...next)
      },
    } as unknown as import('../src/commands.ts').LocalJSXCommandContext
    const directory = join(root, 'plan-or-idle-clear-target')
    await mkdir(directory, { recursive: true })
    const element = await call(() => {}, context, directory) as {
      props: { onAddDirectory: (path: string, remember?: boolean) => Promise<void> }
    }
    await element.props.onAddDirectory(directory, false)
    await hookStarted
    const coordinatorActual = await import('../src/coordinator/coordinatorMode.ts?actual')
    mock.module('../src/coordinator/coordinatorMode.ts', () => ({
      ...coordinatorActual,
      isCoordinatorMode: () => false,
    }))
    setOriginalCwd(root)
    try {
      await clearConversation({
        setMessages: context.setMessages,
        readFileState: { clear: () => {} } as never,
      })
    } finally {
      releaseHook()
      mock.module('../src/coordinator/coordinatorMode.ts', () => coordinatorActual)
    }
    await Bun.sleep(100)
    expect(messages).toEqual([])
  })

  test('clear starts the new session before loading instructions with the new payload', async () => {
    const { clearConversation } = await import('../src/commands/clear/conversation.ts')
    const { getUserContext, clearUserContextCache } = await import('../src/context.ts')
    const { resetGetMemoryFilesCache } = await import('../src/utils/claudemd.ts')
    const state = await import('../src/bootstrap/state.ts')
    state.setOriginalCwd(root)
    await writeFile(join(root, 'CLAUDE.md'), 'WP2_CLEAR_INSTRUCTIONS')
    clearUserContextCache()
    resetGetMemoryFilesCache('session_start')
    const events: Array<{
      event: string
      sessionId?: unknown
      transcriptPath?: unknown
      source?: unknown
    }> = []
    const record = (event: string, input: unknown) => {
      const value = input as Record<string, unknown>
      events.push({
        event,
        sessionId: value.session_id,
        transcriptPath: value.transcript_path,
        source: value.source ?? value.reason,
      })
    }
    registerHookCallbacks({
      SessionEnd: [{ hooks: [async input => {
        record('SessionEnd', input)
        return {}
      }] }],
      SessionStart: [{ hooks: [async input => {
        await Bun.sleep(100)
        record('SessionStart', input)
        return {}
      }] }],
      InstructionsLoaded: [{ hooks: [async input => {
        record('InstructionsLoaded', input)
        return {}
      }] }],
    })
    const actualRegenerate = state.regenerateSessionId
    const regenerate = spyOn(state, 'regenerateSessionId').mockImplementation(options => {
      events.push({ event: 'regenerate' })
      return actualRegenerate(options)
    })
    try {
      await clearConversation({
        setMessages: () => {},
        readFileState: { clear: () => {} } as never,
      })
      expect(events.map(value => value.event)).not.toContain('InstructionsLoaded')
      await getUserContext()
      expect(await eventually(() => events.some(value => value.event === 'InstructionsLoaded'))).toBe(true)
    } finally {
      regenerate.mockRestore()
    }

    expect(events.map(value => value.event)).toEqual([
      'SessionEnd',
      'regenerate',
      'SessionStart',
      'InstructionsLoaded',
    ])
    expect(events[1]?.sessionId).toBeUndefined()
    const sessionEnd = events[0]!
    const sessionStart = events[2]!
    const instructions = events[3]!
    expect(sessionStart.source).toBe('clear')
    expect(instructions.sessionId).toBe(sessionStart.sessionId)
    expect(instructions.transcriptPath).toBe(sessionStart.transcriptPath)
    expect(instructions.sessionId).not.toBe(sessionEnd.sessionId)
  })

  test('resume cache clearing does not eagerly fire InstructionsLoaded', async () => {
    const { clearSessionCaches } = await import('../src/commands/clear/caches.ts')
    const { getUserContext, clearUserContextCache } = await import('../src/context.ts')
    const { resetGetMemoryFilesCache } = await import('../src/utils/claudemd.ts')
    const state = await import('../src/bootstrap/state.ts')
    state.setOriginalCwd(root)
    await writeFile(join(root, 'CLAUDE.md'), 'WP2_RESUME_INSTRUCTIONS')
    clearUserContextCache()
    resetGetMemoryFilesCache('session_start')
    const events: unknown[] = []
    registerHookCallbacks({
      InstructionsLoaded: [{ hooks: [async input => {
        events.push(input)
        return {}
      }] }],
    })

    await clearSessionCaches()
    expect(events).toEqual([])

    await getUserContext()
    expect(await eventually(() => events.length === 1)).toBe(true)
    expect((events[0] as Record<string, unknown>).load_reason).toBe('session_start')
  })

  test.each(['clear', 'resume'] as const)('compact load followed by %s keeps only the new generation', async kind => {
    const { clearConversation } = await import('../src/commands/clear/conversation.ts')
    const { clearSessionCaches } = await import('../src/commands/clear/caches.ts')
    const { runPostCompactCleanup } = await import('../src/services/compact/postCompactCleanup.ts')
    const { getUserContext, clearUserContextCache } = await import('../src/context.ts')
    const { resetGetMemoryFilesCache } = await import('../src/utils/claudemd.ts')
    const state = await import('../src/bootstrap/state.ts')
    state.setOriginalCwd(root)
    const memoryPath = join(root, 'CLAUDE.md')
    await writeFile(memoryPath, 'INITIAL_HANDOFF_MEMORY')
    clearUserContextCache()
    resetGetMemoryFilesCache('session_start')
    const events: Array<Record<string, unknown>> = []
    const record = (event: string, input: unknown) => {
      const value = input as Record<string, unknown>
      events.push({
        event,
        reason: value.load_reason ?? value.source ?? value.reason,
        sessionId: value.session_id,
        transcriptPath: value.transcript_path,
      })
    }
    registerHookCallbacks({
      SessionEnd: [{ hooks: [async input => { record('SessionEnd', input); return {} }] }],
      SessionStart: [{ hooks: [async input => { record('SessionStart', input); return {} }] }],
      InstructionsLoaded: [{ hooks: [async input => { record('InstructionsLoaded', input); return {} }] }],
    })
    await getUserContext()
    events.length = 0

    const originalFs = getFsImplementation()
    let reads = 0
    let releaseFirst!: () => void
    let releaseSecond!: () => void
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
    const secondGate = new Promise<void>(resolve => { releaseSecond = resolve })
    setFsImplementation({
      ...originalFs,
      readFile: async (path, options) => {
        if (path === memoryPath) {
          reads++
          if (reads === 1) {
            await firstGate
            return 'P1_HANDOFF_MEMORY'
          }
          if (reads === 2) {
            await secondGate
            return 'P2_HANDOFF_MEMORY'
          }
        }
        return originalFs.readFile(path, options)
      },
    })
    const actualRegenerate = state.regenerateSessionId
    const regenerate = spyOn(state, 'regenerateSessionId').mockImplementation(options => {
      events.push({ event: 'regenerate' })
      return actualRegenerate(options)
    })
    try {
      runPostCompactCleanup(undefined, undefined, { reloadMemory: true })
      const first = getUserContext()
      expect(await eventually(() => reads === 1)).toBe(true)
      if (kind === 'clear') {
        await clearConversation({
          setMessages: () => {},
          readFileState: { clear: () => {} } as never,
        })
      } else {
        await clearSessionCaches()
      }
      const second = getUserContext()
      expect(await eventually(() => reads >= 2)).toBe(true)
      releaseSecond()
      await second
      releaseFirst()
      await first
      await Bun.sleep(50)

      expect(state.getCachedClaudeMdContent()).toContain('P2_HANDOFF_MEMORY')
      expect(state.getCachedClaudeMdContent()).not.toContain('P1_HANDOFF_MEMORY')
      expect(events.filter(value => value.reason === 'compact')).toEqual([])
      expect(events.filter(value => value.event === 'InstructionsLoaded')).toHaveLength(1)
      if (kind === 'clear') {
        expect(events.map(value => value.event)).toEqual([
          'SessionEnd', 'regenerate', 'SessionStart', 'InstructionsLoaded',
        ])
        expect(events[3]?.sessionId).toBe(events[2]?.sessionId)
        expect(events[3]?.transcriptPath).toBe(events[2]?.transcriptPath)
      }
      expect(events.at(-1)?.reason).toBe('session_start')
    } finally {
      releaseFirst()
      releaseSecond()
      regenerate.mockRestore()
      setFsImplementation(originalFs)
    }
  })

  test('clear or resume invalidates gated add-dir feedback for the old conversation', async () => {
    const { call, invalidateAddDirOwner } = await import('../src/commands/add-dir/add-dir.tsx')
    const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
    let releaseHook!: () => void
    let signalHookStarted!: () => void
    const hookGate = new Promise<void>(resolve => { releaseHook = resolve })
    const hookStarted = new Promise<void>(resolve => { signalHookStarted = resolve })
    let appState = getDefaultAppState()
    const abortController = new AbortController()
    const messages: import('../src/types/message.ts').Message[] = []
    registerHookCallbacks({ DirectoryAdded: [{ hooks: [async () => {
      signalHookStarted()
      await hookGate
      return { systemMessage: 'WP2_OLD_CONVERSATION_FEEDBACK' }
    }] }] })
    const context = {
      abortController,
      getAppState: () => appState,
      setAppState: (updater: (prev: typeof appState) => typeof appState) => { appState = updater(appState) },
      setMessages: (updater: (prev: typeof messages) => typeof messages) => {
        const next = updater(messages)
        messages.splice(0, messages.length, ...next)
      },
    } as unknown as import('../src/commands.ts').LocalJSXCommandContext
    const directory = join(root, 'slash-clear-target')
    await mkdir(directory, { recursive: true })
    const element = await call(() => {}, context, directory) as {
      props: { onAddDirectory: (path: string, remember?: boolean) => Promise<void> }
    }
    await element.props.onAddDirectory(directory, false)
    await hookStarted
    try {
      invalidateAddDirOwner()
      messages.splice(0, messages.length)
    } finally {
      releaseHook()
    }
    await Bun.sleep(100)
    expect(messages).toEqual([])
  })

  test('add-dir reports hook failure but never appends after owner abort', async () => {
    const { call } = await import('../src/commands/add-dir/add-dir.tsx')
    const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
    let releaseHook!: () => void
    let signalHookStarted!: () => void
    const hookGate = new Promise<void>(resolve => { releaseHook = resolve })
    const hookStarted = new Promise<void>(resolve => { signalHookStarted = resolve })
    let appState = getDefaultAppState()
    const abortController = new AbortController()
    const messages: import('../src/types/message.ts').Message[] = []
    const replies: string[] = []
    registerHookCallbacks({ DirectoryAdded: [{ hooks: [async () => {
      signalHookStarted()
      await hookGate
      throw new Error('WP2_DIRECTORY_HOOK_FAILURE')
    }] }] })
    const context = {
      abortController,
      getAppState: () => appState,
      setAppState: (updater: (prev: typeof appState) => typeof appState) => { appState = updater(appState) },
      setMessages: (updater: (prev: typeof messages) => typeof messages) => {
        const next = updater(messages)
        messages.splice(0, messages.length, ...next)
      },
    } as unknown as import('../src/commands.ts').LocalJSXCommandContext
    const directory = join(root, 'slash-abort-target')
    await mkdir(directory, { recursive: true })
    const element = await call((result?: string) => { replies.push(result ?? '') }, context, directory) as {
      props: { onAddDirectory: (path: string, remember?: boolean) => Promise<void> }
    }
    const adding = element.props.onAddDirectory(directory, false)
    await adding
    expect(replies).toHaveLength(1)
    await hookStarted
    abortController.abort()
    releaseHook()
    await Bun.sleep(100)
    expect(messages).toEqual([])
    expect(replies).toHaveLength(1)
  })
})
