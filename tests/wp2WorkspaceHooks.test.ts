import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import chokidar, { type FSWatcher, type WatchOptions } from 'chokidar'
import { access, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { HookOutsideReplResult } from '../src/utils/hooks.ts'
import type { FileChangedHookInput } from '../src/entrypoints/agentSdkTypes.ts'

let reduceWatchPaths: typeof import('../src/utils/hooks/workspaceEventState.ts').reduceWatchPaths
let ConfigChangeGate: typeof import('../src/utils/settings/configChangeGate.ts').ConfigChangeGate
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

const originalConfig = process.env.CLAUDE_CONFIG_DIR
const originalEnvFile = process.env.CLAUDE_ENV_FILE
const originalTestDir = process.env.WP2_TEST_DIR
const ownerA = {}
const ownerB = {}
let root: string

beforeAll(async () => {
  Object.assign(globalThis, { MACRO: {
    VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
    VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
  } })
  ;({ reduceWatchPaths } = await import('../src/utils/hooks/workspaceEventState.ts'))
  ;({ ConfigChangeGate } = await import('../src/utils/settings/configChangeGate.ts'))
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
  setIsInteractive(false)
})

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wp2-workspace-'))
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
