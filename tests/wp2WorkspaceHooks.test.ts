import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import chokidar from 'chokidar'
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import fs, { readFileSync, unlinkSync } from 'node:fs'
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
let waitForFileChangedWatcherReadyForTesting: typeof import('../src/utils/hooks/fileChangedWatcher.ts').waitForFileChangedWatcherReadyForTesting
let getQueryScope: typeof import('../src/utils/sdkQueryScope.ts').getQueryScope
let runWithParentSnapshot: typeof import('../src/utils/sdkQueryScope.ts').runWithParentSnapshot
let finalizeQueryScope: typeof import('../src/utils/sdkQueryScope.ts').finalizeQueryScope
let clearRegisteredHooks: typeof import('../src/bootstrap/state.ts').clearRegisteredHooks
let registerHookCallbacks: typeof import('../src/bootstrap/state.ts').registerHookCallbacks
let setIsInteractive: typeof import('../src/bootstrap/state.ts').setIsInteractive
let settingsChangeDetector: typeof import('../src/utils/settings/changeDetector.ts').settingsChangeDetector
let skillChangeDetector: typeof import('../src/utils/skills/skillChangeDetector.ts').skillChangeDetector
let getSessionEnvironmentVariables: typeof import('../src/utils/sessionEnvironment.ts').getSessionEnvironmentVariables
let getSessionEnvironmentScript: typeof import('../src/utils/sessionEnvironment.ts').getSessionEnvironmentScript
let invalidateSessionEnvCache: typeof import('../src/utils/sessionEnvironment.ts').invalidateSessionEnvCache
let beginHookEnvOperation: typeof import('../src/utils/sessionEnvironment.ts').beginHookEnvOperation
let discardHookEnvOperation: typeof import('../src/utils/sessionEnvironment.ts').discardHookEnvOperation
let publishHookEnvOperation: typeof import('../src/utils/sessionEnvironment.ts').publishHookEnvOperation
let disposeHookEnvOperations: typeof import('../src/utils/sessionEnvironment.ts').disposeHookEnvOperations
let getSessionEnvDirPath: typeof import('../src/utils/sessionEnvironment.ts').getSessionEnvDirPath
let runCleanupFunctions: typeof import('../src/utils/cleanupRegistry.ts').runCleanupFunctions
let getFsImplementation: typeof import('../src/utils/fsOperations.ts').getFsImplementation
let setFsImplementation: typeof import('../src/utils/fsOperations.ts').setFsImplementation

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
    waitForFileChangedWatcherReadyForTesting,
  } = await import('../src/utils/hooks/fileChangedWatcher.ts'))
  ;({ getQueryScope, runWithParentSnapshot, finalizeQueryScope } = await import('../src/utils/sdkQueryScope.ts'))
  ;({ clearRegisteredHooks, registerHookCallbacks, setIsInteractive } = await import('../src/bootstrap/state.ts'))
  ;({ executeCwdChangedHooks, executeFileChangedHooks } = await import('../src/utils/hooks.ts'))
  ;({ settingsChangeDetector } = await import('../src/utils/settings/changeDetector.ts'))
  ;({ skillChangeDetector } = await import('../src/utils/skills/skillChangeDetector.ts'))
  ;({
    getSessionEnvironmentVariables,
    getSessionEnvironmentScript,
    invalidateSessionEnvCache,
    beginHookEnvOperation,
    discardHookEnvOperation,
    publishHookEnvOperation,
    disposeHookEnvOperations,
    getSessionEnvDirPath,
  } = await import('../src/utils/sessionEnvironment.ts'))
  ;({ runCleanupFunctions } = await import('../src/utils/cleanupRegistry.ts'))
  ;({ getFsImplementation, setFsImplementation } = await import('../src/utils/fsOperations.ts'))
  setIsInteractive(false)
})

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wp2-workspace-'))
  process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
  process.env.WP2_TEST_DIR = root
  delete process.env.CLAUDE_ENV_FILE
  invalidateSessionEnvCache()
  clearRegisteredHooks()
})

afterEach(async () => {
  await settingsChangeDetector.resetForTesting()
  await skillChangeDetector.resetForTesting()
  await disposeFileChangedWatcher()
  await disposeHookEnvOperations(getQueryScope())
  clearRegisteredHooks()
  for (const owner of [ownerA, ownerB]) {
    await runWithParentSnapshot(undefined, async () => {
      await disposeFileChangedWatcher()
      await disposeHookEnvOperations(getQueryScope())
      clearRegisteredHooks()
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

describe('WP2-D workspace state', () => {
  test('distinguishes missing watchPaths from an explicit empty replacement', () => {
    expect(reduceWatchPaths([result(), result(undefined)])).toEqual({ kind: 'unchanged' })
    expect(reduceWatchPaths([result(), result([])])).toEqual({ kind: 'replace', paths: [] })
    expect(reduceWatchPaths([result(['/b', '/a', '/a', 'relative'])])).toEqual({
      kind: 'replace', paths: ['/a', '/b'],
    })
  })

  test('rejects stale config generations and changed content without logging secrets', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wp2-config-gate-'))
    const path = join(dir, 'settings.json')
    const gate = new ConfigChangeGate()
    const lease = gate.acquire(getQueryScope(), 'settings-test')
    try {
      await writeFile(path, '{"token":"first-secret"}')
      const first = await gate.begin(lease, [path])
      await writeFile(path, '{"token":"second-secret"}')
      expect(await gate.isCurrent(lease, first)).toBe(false)
      const second = await gate.begin(lease, [path])
      expect(await gate.isCurrent(lease, second)).toBe(true)
      const pendingCheck = gate.isCurrent(lease, second)
      const third = await gate.begin(lease, [path])
      expect(await pendingCheck).toBe(false)
      expect(await gate.isCurrent(lease, third)).toBe(true)
      gate.dispose(lease)
      expect(await gate.isCurrent(lease, second)).toBe(false)
      expect(JSON.stringify(first)).not.toContain('first-secret')
      expect(JSON.stringify(second)).not.toContain('second-secret')
    } finally {
      gate.dispose(lease)
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('real FileChanged hooks can clear dynamic paths exactly once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wp2-watch-'))
    const target = join(dir, '.envrc')
    const scope = getQueryScope()
    const events: FileChangedHookInput[] = []
    try {
      await writeFile(target, 'A=1')
      registerHookCallbacks({ FileChanged: [{
        hooks: [async input => {
          events.push(input as FileChangedHookInput)
          return { hookSpecificOutput: { hookEventName: 'FileChanged', watchPaths: [] } }
        }],
        pluginRoot: dir, pluginName: 'wp2-watch', pluginId: 'wp2-watch@local',
      }] })
      initializeFileChangedWatcher(dir)
      const originalWatch = chokidar.watch
      let watcher: ReturnType<typeof chokidar.watch> | undefined
      chokidar.watch = ((...args: Parameters<typeof chokidar.watch>) => {
        watcher = originalWatch(...args)
        return watcher
      }) as typeof chokidar.watch
      try {
        updateWatchPaths([target], scope)
      } finally {
        chokidar.watch = originalWatch
      }
      // Wait for the real watcher to attach, not for its initial scan to ready.
      expect(await eventually(() => Object.keys(watcher!.getWatched()).length > 0)).toBe(true)
      await writeFile(target, 'A=2')
      const deadline = Date.now() + 10_000
      while (events.length === 0 && Date.now() < deadline) await Bun.sleep(20)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({ file_path: target, event: 'change' })
      expect(getWatchedPathsForTesting(scope)).toEqual([])
    } finally {
      await disposeFileChangedWatcher(scope)
      clearRegisteredHooks()
      await rm(dir, { recursive: true, force: true })
    }
  }, 15_000)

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
      await settingsChangeDetector.initialize()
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
      await skillChangeDetector.initialize()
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
    await settingsChangeDetector.initialize()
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
      await skillChangeDetector.initialize()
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

  test('reverse Cwd completion only publishes C and late staging cannot contaminate it', async () => {
    const a = join(root, 'a')
    const b = join(root, 'b')
    const c = join(root, 'c')
    const watchA = join(root, 'a.env')
    const watchC = join(root, 'c.env')
    await mkdir(a, { recursive: true })
    await writeFile(watchA, 'a')
    await writeFile(watchC, 'c')
    const output = (label: string, path: string) => JSON.stringify({
      systemMessage: label,
      hookSpecificOutput: { hookEventName: 'CwdChanged', watchPaths: [path] },
    })
    const command = `if mkdir '${root}/a-invocation' 2>/dev/null; then
  printf 'export WP2_ENV=A\n' > "$CLAUDE_ENV_FILE"
  printf '%s' "$CLAUDE_ENV_FILE" > '${root}/a-staging-path'
  : > '${root}/a-started'
  while [ ! -f '${root}/release-a' ]; do sleep 0.02; done
  printf 'export WP2_LATE=A\n' >> "$CLAUDE_ENV_FILE"
  printf '%s\n' '${output('A', watchA)}'
elif mkdir '${root}/c-invocation' 2>/dev/null; then
  printf 'export WP2_ENV=C\n' > "$CLAUDE_ENV_FILE"
  printf '%s' "$CLAUDE_ENV_FILE" > '${root}/c-staging-path'
  printf '%s\n' '${output('C', watchC)}'
else
  printf 'export WP2_ENV=D\n' > "$CLAUDE_ENV_FILE"
  printf '%s' "$CLAUDE_ENV_FILE" > '${root}/d-staging-path'
  : > '${root}/d-started'
  while [ ! -f '${root}/release-d' ]; do sleep 0.02; done
  printf 'export WP2_DISPOSED=D\n' >> "$CLAUDE_ENV_FILE"
  printf '%s\n' '${output('D', watchA)}'
fi`
    registerHookCallbacks({ CwdChanged: [{ hooks: [{ type: 'command', command }] }] })
    const notifications: string[] = []
    const scope = getQueryScope()
    initializeFileChangedWatcher(a)
    setEnvHookNotifier((text, isError) => { if (!isError) notifications.push(text) })
    try {
      const slowA = onCwdChangedForHooks(a, b)
      expect(await eventually(() => access(join(root, 'a-started')).then(() => true, () => false))).toBe(true)
      await onCwdChangedForHooks(b, c)
      expect(getWatchedPathsForTesting()).toEqual([watchC])
      expect(await getSessionEnvironmentVariables()).toEqual({ WP2_ENV: 'C' })
      const aStaging = await readFile(join(root, 'a-staging-path'), 'utf8')
      const cStaging = await readFile(join(root, 'c-staging-path'), 'utf8')
      expect(aStaging).not.toBe(cStaging)
      await writeFile(join(root, 'release-a'), '')
      await slowA
      expect(getWatchedPathsForTesting()).toEqual([watchC])
      expect(notifications).toEqual(['C'])
      expect(await getSessionEnvironmentVariables()).toEqual({ WP2_ENV: 'C' })
      expect(await getSessionEnvironmentScript()).not.toContain(aStaging)
      await expect(access(aStaging)).rejects.toThrow()

      const disposedD = onCwdChangedForHooks(c, a)
      expect(await eventually(() => access(join(root, 'd-started')).then(() => true, () => false))).toBe(true)
      const dStaging = await readFile(join(root, 'd-staging-path'), 'utf8')
      await disposeFileChangedWatcher(scope)
      await writeFile(join(root, 'release-d'), '')
      await disposedD
      expect(await getSessionEnvironmentVariables()).toEqual({ WP2_ENV: 'C' })
      expect(notifications).toEqual(['C'])
      await expect(access(dStaging)).rejects.toThrow()
    } finally {
      await writeFile(join(root, 'release-a'), '')
      await writeFile(join(root, 'release-d'), '')
    }
  })

  test('published snapshots remain readable until an active loader releases them', async () => {
    const scope = getQueryScope()
    const first = beginHookEnvOperation(scope, { replaceAll: true })
    await mkdir(first.directory, { recursive: true })
    await writeFile(join(first.directory, 'cwdchanged-hook-0.sh'), 'export WP2_ENV=C\n')
    expect(await publishHookEnvOperation(first)).toBe(true)
    const envDir = await getSessionEnvDirPath()
    const publishedName = (await readdir(envDir)).find(name => name.startsWith('.published-'))
    expect(publishedName).toBeDefined()
    const published = join(envDir, publishedName!)
    const fifo = join(published, 'cwdchanged-hook-0.sh')
    await unlink(fifo)
    const mkfifo = Bun.spawn({ cmd: ['mkfifo', fifo], stdout: 'pipe', stderr: 'pipe' })
    expect(await mkfifo.exited).toBe(0)

    const loading = getSessionEnvironmentVariables()
    const writer = Bun.spawn({
      cmd: ['sh', '-c', `exec 3>'${fifo}'
: > '${root}/writer-opened'
while [ ! -f '${root}/release-writer' ]; do sleep 0.02; done
printf 'export WP2_ENV=C\n' >&3
exec 3>&-`],
      stdout: 'pipe',
      stderr: 'pipe',
    })
    try {
      expect(await eventually(() => access(join(root, 'writer-opened')).then(() => true, () => false))).toBe(true)
      const second = beginHookEnvOperation(scope, { replaceAll: true })
      await mkdir(second.directory, { recursive: true })
      await writeFile(join(second.directory, 'cwdchanged-hook-0.sh'), 'export WP2_ENV=Q\n')
      expect(await publishHookEnvOperation(second)).toBe(true)
      expect(await access(published).then(() => true, () => false)).toBe(true)
    } finally {
      await writeFile(join(root, 'release-writer'), '')
      expect(await loading).toEqual({ WP2_ENV: 'C' })
      expect(await writer.exited).toBe(0)
    }
    expect(await eventually(() => access(published).then(() => false, () => true))).toBe(true)
  })

  test('a stale FileChanged operation cannot replace newer watchPaths or notify', async () => {
    const cwd = join(root, 'cwd')
    const target = join(root, 'target.env')
    const stale = join(root, 'stale.env')
    await mkdir(cwd, { recursive: true })
    await writeFile(target, 'initial')
    let calls = 0
    let aStarted = false
    let aReturned = false
    let releaseA = false
    registerHookCallbacks({ FileChanged: [{ hooks: [async () => {
      calls++
      if (calls === 1) {
        aStarted = true
        while (!releaseA) await Bun.sleep(10)
        aReturned = true
        return {
          systemMessage: 'A',
          hookSpecificOutput: { hookEventName: 'FileChanged', watchPaths: [stale] },
        }
      }
      return { systemMessage: 'B' }
    }] }] })
    const notifications: string[] = []
    initializeFileChangedWatcher(cwd)
    setEnvHookNotifier(text => notifications.push(text))
    updateWatchPaths([target])
    await waitForFileChangedWatcherReadyForTesting()
    try {
      await writeFile(target, 'A')
      expect(await eventually(() => aStarted)).toBe(true)
      await writeFile(target, 'B-changed')
      expect(await eventually(() => notifications.includes('B'))).toBe(true)
      releaseA = true
      expect(await eventually(() => aReturned)).toBe(true)
      await Bun.sleep(50)
      expect(getWatchedPathsForTesting()).toEqual([target])
      expect(notifications).toEqual(['B'])
    } finally {
      releaseA = true
    }
  })

  test('FileChanged merges into the published snapshot and the next Cwd replaces it', async () => {
    const cwd = join(root, 'cwd')
    const next = join(root, 'next')
    const target = join(root, 'merge.env')
    await mkdir(cwd, { recursive: true })
    await writeFile(target, 'initial')
    registerHookCallbacks({
      CwdChanged: [{ hooks: [{ type: 'command', command: `printf 'export WP2_ENV=C\n' > "$CLAUDE_ENV_FILE"` }] }],
      FileChanged: [{ hooks: [{ type: 'command', command: `printf 'export WP2_FILE=F\n' > "$CLAUDE_ENV_FILE"
printf '%s\n' '{"systemMessage":"FILE","hookSpecificOutput":{"hookEventName":"FileChanged"}}'` }] }],
    })
    const notifications: string[] = []
    initializeFileChangedWatcher(cwd)
    setEnvHookNotifier(text => notifications.push(text))
    await onCwdChangedForHooks(cwd, next)
    expect(await getSessionEnvironmentVariables()).toEqual({ WP2_ENV: 'C' })
    updateWatchPaths([target])
    await waitForFileChangedWatcherReadyForTesting()
    await writeFile(target, 'changed')
    expect(await eventually(() => notifications.includes('FILE'))).toBe(true)
    expect(await getSessionEnvironmentVariables()).toEqual({ WP2_ENV: 'C', WP2_FILE: 'F' })
    expect(getWatchedPathsForTesting()).toEqual([target])
    await onCwdChangedForHooks(next, cwd)
    expect(await getSessionEnvironmentVariables()).toEqual({ WP2_ENV: 'C' })
  })

  test('a real File change awaiting write stabilization during a slow Cwd hook is delivered exactly once', async () => {
    const a = join(root, 'slow-a')
    const b = join(root, 'slow-b')
    const target = join(root, 'slow.env')
    await mkdir(a, { recursive: true })
    await writeFile(target, 'A')
    let cwdStarted = false
    let releaseCwd = false
    const events: FileChangedHookInput[] = []
    registerHookCallbacks({
      CwdChanged: [{ hooks: [async () => {
        cwdStarted = true
        while (!releaseCwd) await Bun.sleep(10)
        return {}
      }] }],
      FileChanged: [{ hooks: [async input => {
        events.push(input as FileChangedHookInput)
        return { systemMessage: 'file-delivered' }
      }] }],
    })
    const originalWatch = chokidar.watch
    let oldWatcher: ReturnType<typeof chokidar.watch> | undefined
    chokidar.watch = ((...args: Parameters<typeof chokidar.watch>) => {
      oldWatcher = originalWatch(...args)
      return oldWatcher
    }) as typeof chokidar.watch
    try {
      initializeFileChangedWatcher(a)
      updateWatchPaths([target])
    } finally {
      chokidar.watch = originalWatch
    }
    await waitForFileChangedWatcherReadyForTesting()
    expect(events).toEqual([])
    const rawObserved = new Promise<void>(resolve => {
      oldWatcher!.once('raw', () => resolve())
    })
    const pending = onCwdChangedForHooks(a, b)
    try {
      expect(await eventually(() => cwdStarted)).toBe(true)
      await writeFile(target, 'B')
      await rawObserved
      // Release before awaitWriteFinish has emitted the old watcher's change.
      expect(events).toEqual([])
      releaseCwd = true
      await pending
      expect(await eventually(() => events.length > 0)).toBe(true)
      await waitForFileChangedWatcherReadyForTesting()
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({ file_path: target, event: 'change' })
    } finally {
      releaseCwd = true
      await pending
    }
  }, 15_000)

  test('two independent AWF change batches during a slow Cwd hook are both delivered', async () => {
    const a = join(root, 'awf-a')
    const b = join(root, 'awf-b')
    const target = join(root, 'awf.env')
    await mkdir(a, { recursive: true })
    await writeFile(target, 'A')
    let cwdStarted = false
    let releaseCwd = false
    const events: FileChangedHookInput[] = []
    registerHookCallbacks({
      CwdChanged: [{ hooks: [async () => {
        cwdStarted = true
        while (!releaseCwd) await Bun.sleep(10)
        return {}
      }] }],
      FileChanged: [{ hooks: [async input => {
        events.push(input as FileChangedHookInput)
        return {}
      }] }],
    })
    const originalWatch = chokidar.watch
    let signalFirst!: () => void
    let signalSecond!: () => void
    const firstEmitted = new Promise<void>(resolve => { signalFirst = resolve })
    const secondEmitted = new Promise<void>(resolve => { signalSecond = resolve })
    chokidar.watch = ((...args: Parameters<typeof chokidar.watch>) => {
      const watcher = originalWatch(...args)
      let emitted = 0
      watcher.on('change', () => {
        emitted++
        if (emitted === 1) signalFirst()
        if (emitted === 2) signalSecond()
      })
      return watcher
    }) as typeof chokidar.watch
    try {
      initializeFileChangedWatcher(a)
      updateWatchPaths([target])
      await waitForFileChangedWatcherReadyForTesting()
    } finally {
      chokidar.watch = originalWatch
    }
    const pending = onCwdChangedForHooks(a, b)
    try {
      expect(await eventually(() => cwdStarted)).toBe(true)
      await writeFile(target, 'B')
      await firstEmitted
      await writeFile(target, 'C')
      await secondEmitted
      expect(events).toEqual([])
      releaseCwd = true
      await pending
      await waitForFileChangedWatcherReadyForTesting()
      expect(await eventually(() => events.length === 2)).toBe(true)
      expect(events).toEqual([
        expect.objectContaining({ file_path: target, event: 'change' }),
        expect.objectContaining({ file_path: target, event: 'change' }),
      ])
    } finally {
      releaseCwd = true
      await pending
    }
  }, 15_000)

  for (const count of [1025, 2049] as const) {
    test(`${count} distinct real file events have bounded overflow recovery or explicit loss`, async () => {
      const a = join(root, 'overflow-a')
      const b = join(root, 'overflow-b')
      const watched = join(root, 'overflow-watched')
      await mkdir(a, { recursive: true })
      await mkdir(watched, { recursive: true })
      let cwdStarted = false
      let releaseCwd = false
      const events: FileChangedHookInput[] = []
      const notifications: { text: string; isError: boolean }[] = []
      registerHookCallbacks({
        CwdChanged: [{ hooks: [async () => {
          cwdStarted = true
          while (!releaseCwd) await Bun.sleep(10)
          return {}
        }] }],
        FileChanged: [{ hooks: [async input => {
          events.push(input as FileChangedHookInput)
          return {}
        }] }],
      })
      const originalWatch = chokidar.watch
      let signalBatch!: () => void
      const batchEmitted = new Promise<void>(resolve => { signalBatch = resolve })
      chokidar.watch = ((...args: Parameters<typeof chokidar.watch>) => {
        const watcher = originalWatch(...args)
        let emitted = 0
        watcher.on('add', () => {
          emitted++
          if (emitted === count) signalBatch()
        })
        return watcher
      }) as typeof chokidar.watch
      try {
        initializeFileChangedWatcher(a)
        setEnvHookNotifier((text, isError) => notifications.push({ text, isError }))
        updateWatchPaths([watched])
        await waitForFileChangedWatcherReadyForTesting()
      } finally {
        chokidar.watch = originalWatch
      }
      const pending = onCwdChangedForHooks(a, b)
      try {
        expect(await eventually(() => cwdStarted)).toBe(true)
        for (let first = 0; first < count; first += 64) {
          await Promise.all(Array.from({ length: Math.min(64, count - first) }, (_, offset) =>
            writeFile(join(watched, `event-${String(first + offset).padStart(4, '0')}.env`), 'x'),
          ))
        }
        await batchEmitted
        releaseCwd = true
        await pending
        await waitForFileChangedWatcherReadyForTesting()
        const recoverable = Math.min(count, 2048)
        expect(await eventually(() => events.length === recoverable)).toBe(true)
        expect(new Set(events.map(event => event.file_path)).size).toBe(recoverable)
        expect(notifications.some(item => item.text.includes('overflow') && !item.isError)).toBe(count === 1025)
        expect(notifications.some(item => item.text.includes('lost') && item.isError)).toBe(count === 2049)
      } finally {
        releaseCwd = true
        await pending
      }
    }, 15_000)
  }

  test('an unlink in the old watcher close gap is delivered exactly once', async () => {
    const a = join(root, 'close-a')
    const b = join(root, 'close-b')
    const target = join(root, 'close.env')
    await mkdir(a, { recursive: true })
    await writeFile(target, 'A')
    const events: FileChangedHookInput[] = []
    registerHookCallbacks({ FileChanged: [{ hooks: [async input => {
      events.push(input as FileChangedHookInput)
      return {}
    }] }] })
    const originalWatch = chokidar.watch
    let unlinked = false
    chokidar.watch = ((...args: Parameters<typeof chokidar.watch>) => {
      const watcher = originalWatch(...args)
      const close = watcher.close.bind(watcher)
      watcher.close = () => {
        const closing = close()
        // Deterministically delete after the old close and before the old
        // implementation can take its replacement baseline.
        if (!unlinked) {
          unlinked = true
          unlinkSync(target)
        }
        return closing
      }
      return watcher
    }) as typeof chokidar.watch
    try {
      initializeFileChangedWatcher(a)
      updateWatchPaths([target])
      await waitForFileChangedWatcherReadyForTesting()
      await onCwdChangedForHooks(a, b)
      await waitForFileChangedWatcherReadyForTesting()
      expect(await eventually(() => events.length > 0)).toBe(true)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({ file_path: target, event: 'unlink' })
    } finally {
      chokidar.watch = originalWatch
    }
  }, 15_000)

  for (const kind of ['directory', 'glob'] as const) {
    test(`${kind} watchPaths do not replay unchanged initial files after Cwd restart`, async () => {
      const a = join(root, `${kind}-a`)
      const b = join(root, `${kind}-b`)
      const watched = join(root, `${kind}-watched`)
      const target = join(watched, '.envrc')
      await mkdir(a, { recursive: true })
      await mkdir(watched, { recursive: true })
      await writeFile(target, 'unchanged')
      const events: FileChangedHookInput[] = []
      registerHookCallbacks({ FileChanged: [{ hooks: [async input => {
        events.push(input as FileChangedHookInput)
        return {}
      }] }] })
      initializeFileChangedWatcher(a)
      updateWatchPaths([kind === 'directory' ? watched : join(watched, '**/*')])
      await waitForFileChangedWatcherReadyForTesting()
      events.length = 0
      await onCwdChangedForHooks(a, b)
      await waitForFileChangedWatcherReadyForTesting()
      await Bun.sleep(100)
      expect(events).toEqual([])
    }, 15_000)
  }

  test('symlinked directory watchPaths do not replay unchanged files and still deliver changes', async () => {
    const a = join(root, 'symlink-a')
    const b = join(root, 'symlink-b')
    const watched = join(root, 'symlink-watched')
    const actual = join(root, 'symlink-actual')
    const linked = join(watched, 'config')
    const target = join(linked, '.envrc')
    await mkdir(a, { recursive: true })
    await mkdir(watched, { recursive: true })
    await mkdir(actual, { recursive: true })
    await writeFile(join(actual, '.envrc'), 'unchanged')
    await symlink(actual, linked, 'dir')
    const events: FileChangedHookInput[] = []
    registerHookCallbacks({ FileChanged: [{ hooks: [async input => {
      events.push(input as FileChangedHookInput)
      return {}
    }] }] })
    initializeFileChangedWatcher(a)
    updateWatchPaths([watched])
    await waitForFileChangedWatcherReadyForTesting()
    events.length = 0
    await onCwdChangedForHooks(a, b)
    await waitForFileChangedWatcherReadyForTesting()
    await Bun.sleep(100)
    expect(events).toEqual([])
    await writeFile(target, 'changed')
    expect(await eventually(() => events.length > 0)).toBe(true)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ file_path: target, event: 'change' })
  }, 15_000)

  test('Cwd restart performs no synchronous glob scan or per-file stat', async () => {
    const a = join(root, 'scan-a')
    const b = join(root, 'scan-b')
    const watched = join(root, 'scan-watched')
    await mkdir(a, { recursive: true })
    await mkdir(watched, { recursive: true })
    await writeFile(join(watched, '.envrc'), 'unchanged')
    initializeFileChangedWatcher(a)
    updateWatchPaths([join(watched, '**/*')])
    await waitForFileChangedWatcherReadyForTesting()
    const originalScanSync = Bun.Glob.prototype.scanSync
    const originalStatSync = fs.statSync
    let scanCalls = 0
    let statCalls = 0
    Object.defineProperty(Bun.Glob.prototype, 'scanSync', {
      configurable: true,
      writable: true,
      value: function (this: Bun.Glob, ...args: unknown[]) {
        scanCalls++
        return Reflect.apply(originalScanSync, this, args)
      },
    })
    fs.statSync = ((path: fs.PathLike, options?: fs.StatSyncOptions) => {
      statCalls++
      return originalStatSync(path, options)
    }) as typeof fs.statSync
    try {
      await onCwdChangedForHooks(a, b)
      await waitForFileChangedWatcherReadyForTesting()
    } finally {
      Object.defineProperty(Bun.Glob.prototype, 'scanSync', {
        configurable: true, writable: true, value: originalScanSync,
      })
      fs.statSync = originalStatSync
    }
    expect(scanCalls).toBe(0)
    expect(statCalls).toBe(0)
  }, 15_000)

  test('initial watcher delivers real add and change while its initial scan is pending', async () => {
    const cwd = join(root, 'initial-cwd')
    const watched = join(root, 'initial-watched')
    const changed = join(watched, 'changed.env')
    const added = join(watched, 'added.env')
    await mkdir(cwd, { recursive: true })
    await mkdir(watched, { recursive: true })
    await writeFile(changed, 'before')
    const events: FileChangedHookInput[] = []
    registerHookCallbacks({ FileChanged: [{ hooks: [async input => {
      events.push(input as FileChangedHookInput)
      return {}
    }] }] })
    initializeFileChangedWatcher(cwd)
    const originalWatch = chokidar.watch
    let watcher: ReturnType<typeof chokidar.watch> | undefined
    chokidar.watch = ((...args: Parameters<typeof chokidar.watch>) => {
      watcher = originalWatch(...args)
      return watcher
    }) as typeof chokidar.watch
    try {
      updateWatchPaths([watched])
    } finally {
      chokidar.watch = originalWatch
    }
    expect(await eventually(() => Object.keys(watcher!.getWatched()).length > 0)).toBe(true)
    await Promise.all([writeFile(changed, 'after'), writeFile(added, 'new')])
    await waitForFileChangedWatcherReadyForTesting()
    expect(await eventually(() => events.length === 2)).toBe(true)
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ file_path: changed, event: 'change' }),
      expect.objectContaining({ file_path: added, event: 'add' }),
    ]))
  }, 15_000)

  test('async Cwd command waits for final completion before publishing its env', async () => {
    const a = join(root, 'async-a')
    const b = join(root, 'async-b')
    await mkdir(a, { recursive: true })
    registerHookCallbacks({ CwdChanged: [{ hooks: [{
      type: 'command', async: true,
      command: `exec 3>"$CLAUDE_ENV_FILE"
printf 'export WP2_ENV=A\n' >&3
: > '${root}/async-started'
while [ ! -f '${root}/release-async' ]; do sleep 0.02; done
printf 'export WP2_ENV=LATE\n' >&3
exec 3>&-
: > '${root}/async-finished'
printf '%s\n' '{"systemMessage":"async-done","hookSpecificOutput":{"hookEventName":"CwdChanged"}}'`,
    }] }] })
    initializeFileChangedWatcher(a)
    let settled = false
    const pending = onCwdChangedForHooks(a, b).then(() => { settled = true })
    try {
      expect(await eventually(() => access(join(root, 'async-started')).then(() => true, () => false))).toBe(true)
      await Bun.sleep(100)
      const settledBeforeRelease = settled
      await writeFile(join(root, 'release-async'), '')
      await pending
      expect(await eventually(() => access(join(root, 'async-finished')).then(() => true, () => false))).toBe(true)
      expect(settledBeforeRelease).toBe(false)
      expect(await getSessionEnvironmentVariables()).toEqual({ WP2_ENV: 'LATE' })
    } finally {
      await writeFile(join(root, 'release-async'), '')
      await pending
    }
  }, 15_000)

  test('a detached descendant cannot modify the published env inode after Cwd publication', async () => {
    const a = join(root, 'detached-a')
    const b = join(root, 'detached-b')
    await mkdir(a, { recursive: true })
    registerHookCallbacks({ CwdChanged: [{ hooks: [{
      type: 'command',
      command: `exec 3>"$CLAUDE_ENV_FILE"
printf 'export WP2_ENV=A\n' >&3
( sleep 0.2
  printf 'export WP2_ENV=LATE\n' >&3
  : > '${root}/detached-finished'
) </dev/null >/dev/null 2>&1 &
printf '%s\n' '{"systemMessage":"detached-done","hookSpecificOutput":{"hookEventName":"CwdChanged"}}'`,
    }] }] })
    initializeFileChangedWatcher(a)
    await onCwdChangedForHooks(a, b)
    expect(await getSessionEnvironmentVariables()).toEqual({ WP2_ENV: 'A' })
    expect(await eventually(() => access(join(root, 'detached-finished')).then(() => true, () => false))).toBe(true)
    invalidateSessionEnvCache()
    expect(await getSessionEnvironmentVariables()).toEqual({ WP2_ENV: 'A' })
  }, 15_000)

  test('first-line async protocol publishes its structured final Cwd result after late descriptor writes', async () => {
    const a = join(root, 'protocol-a')
    const b = join(root, 'protocol-b')
    const target = join(root, 'protocol.env')
    await mkdir(a, { recursive: true })
    await writeFile(target, 'initial')
    registerHookCallbacks({ CwdChanged: [{ hooks: [{
      type: 'command',
      command: `printf '%s\n' '{"async":true,"asyncTimeout":10000}'
exec 3>"$CLAUDE_ENV_FILE"
printf 'export WP2_ENV=A\n' >&3
: > '${root}/protocol-started'
while [ ! -f '${root}/release-protocol' ]; do sleep 0.02; done
printf 'export WP2_ENV=LATE\n' >&3
exec 3>&-
printf '%s\n' '{"systemMessage":"protocol-done","hookSpecificOutput":{"hookEventName":"CwdChanged","watchPaths":[]}}'`,
    }] }] })
    const notifications: string[] = []
    initializeFileChangedWatcher(a)
    setEnvHookNotifier(text => notifications.push(text))
    updateWatchPaths([target])
    let settled = false
    const pending = onCwdChangedForHooks(a, b).then(() => { settled = true })
    try {
      expect(await eventually(() => access(join(root, 'protocol-started')).then(() => true, () => false))).toBe(true)
      await Bun.sleep(100)
      expect(settled).toBe(false)
      expect(notifications).toEqual([])
      expect(await getSessionEnvironmentVariables()).toEqual({})
      await writeFile(join(root, 'release-protocol'), '')
      await pending
      expect(notifications).toEqual(['protocol-done'])
      expect(getWatchedPathsForTesting()).toEqual([])
      expect(await getSessionEnvironmentVariables()).toEqual({ WP2_ENV: 'LATE' })
    } finally {
      await writeFile(join(root, 'release-protocol'), '')
      await pending
    }
  }, 15_000)

  test('first-line async protocol preserves a plain text final Cwd result', async () => {
    registerHookCallbacks({ CwdChanged: [{ hooks: [{
      type: 'command',
      command: `printf '%s\n' '{"async":true}'
printf 'plain-final\n'`,
    }] }] })
    const output = await executeCwdChangedHooks(root, join(root, 'next'))
    expect(output.results).toHaveLength(1)
    expect(output.results[0]).toMatchObject({ succeeded: true, output: 'plain-final\n' })
  })

  test('multiple final JSON values remain invalid with and without an async protocol line', async () => {
    for (const firstLine of ['', `printf '%s\n' '{"async":true}'\n`]) {
      clearRegisteredHooks()
      registerHookCallbacks({ CwdChanged: [{ hooks: [{
        type: 'command',
        command: `${firstLine}printf '%s\n' '{"systemMessage":"one"}' '{"systemMessage":"two"}'`,
      }] }] })
      const output = await executeCwdChangedHooks(root, join(root, 'next'))
      expect(output.results[0]).toMatchObject({
        succeeded: false,
        output: 'Invalid hook output: expected JSON matching the hook output schema',
      })
    }
  })

  test('async File command cannot write through a descriptor after publication', async () => {
    const cwd = join(root, 'async-file-cwd')
    const target = join(root, 'async-file.env')
    await mkdir(cwd, { recursive: true })
    await writeFile(target, 'initial')
    const notifications: string[] = []
    registerHookCallbacks({ FileChanged: [{ hooks: [{
      type: 'command', async: true,
      command: `exec 3>"$CLAUDE_ENV_FILE"
printf 'export WP2_ENV=A\n' >&3
: > '${root}/async-file-started'
while [ ! -f '${root}/release-async-file' ]; do sleep 0.02; done
printf 'export WP2_ENV=LATE\n' >&3
exec 3>&-
: > '${root}/async-file-finished'
printf '%s\n' '{"systemMessage":"async-file-done","hookSpecificOutput":{"hookEventName":"FileChanged"}}'`,
    }] }] })
    initializeFileChangedWatcher(cwd)
    setEnvHookNotifier(text => notifications.push(text))
    updateWatchPaths([target])
    await waitForFileChangedWatcherReadyForTesting()
    try {
      await writeFile(target, 'changed')
      expect(await eventually(() => access(join(root, 'async-file-started')).then(() => true, () => false))).toBe(true)
      await Bun.sleep(100)
      expect(notifications).not.toContain('async-file-done')
      expect(await getSessionEnvironmentVariables()).toEqual({})
      await writeFile(join(root, 'release-async-file'), '')
      expect(await eventually(() => access(join(root, 'async-file-finished')).then(() => true, () => false))).toBe(true)
      expect(await eventually(() => notifications.includes('async-file-done'))).toBe(true)
      expect(await getSessionEnvironmentVariables()).toEqual({ WP2_ENV: 'LATE' })
    } finally {
      await writeFile(join(root, 'release-async-file'), '')
    }
  }, 15_000)

  test('failed Cwd publication restores the old snapshot and restarts watching without unhandled rejection', async () => {
    const a = join(root, 'publish-a')
    const b = join(root, 'publish-b')
    const c = join(root, 'publish-c')
    const target = join(root, 'publish.env')
    await mkdir(a, { recursive: true })
    await writeFile(target, 'initial')
    registerHookCallbacks({
      CwdChanged: [{ hooks: [{ type: 'command', command: `if mkdir '${root}/old-invocation' 2>/dev/null; then
  printf 'export WP2_ENV=OLD\n' > "$CLAUDE_ENV_FILE"
else
  printf 'export WP2_ENV=NEW\n' > "$CLAUDE_ENV_FILE"
  : > '${root}/publish-started'
  while [ ! -f '${root}/release-publish' ]; do sleep 0.02; done
fi` }] }],
      FileChanged: [{ hooks: [{ type: 'command', command: `printf 'export WP2_FILE=F\n' > "$CLAUDE_ENV_FILE"
printf '%s\n' '{"systemMessage":"PUBLISH_FILE","hookSpecificOutput":{"hookEventName":"FileChanged"}}'` }] }],
    })
    const notifications: { text: string; isError: boolean }[] = []
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    initializeFileChangedWatcher(a)
    setEnvHookNotifier((text, isError) => notifications.push({ text, isError }))
    updateWatchPaths([target])
    await waitForFileChangedWatcherReadyForTesting()
    await onCwdChangedForHooks(a, b)
    expect(await getSessionEnvironmentVariables()).toEqual({ WP2_ENV: 'OLD' })
    const envDir = await getSessionEnvDirPath()
    try {
      const pending = onCwdChangedForHooks(b, c)
      void pending
      expect(await eventually(() => access(join(root, 'publish-started')).then(() => true, () => false))).toBe(true)
      await chmod(envDir, 0o555)
      await writeFile(join(root, 'release-publish'), '')
      expect(await eventually(() => notifications.some(item => item.isError))).toBe(true)
      await chmod(envDir, 0o755)
      await waitForFileChangedWatcherReadyForTesting()
      expect(await getSessionEnvironmentVariables()).toEqual({ WP2_ENV: 'OLD' })
      await writeFile(target, 'changed')
      expect(await eventually(() => notifications.some(item => item.text === 'PUBLISH_FILE'))).toBe(true)
      expect(await getSessionEnvironmentVariables()).toEqual({ WP2_ENV: 'OLD', WP2_FILE: 'F' })
      expect(unhandled).toEqual([])
    } finally {
      await chmod(envDir, 0o755)
      await writeFile(join(root, 'release-publish'), '')
      process.off('unhandledRejection', onUnhandled)
    }
  }, 15_000)

  for (const detectorName of ['settings', 'skills'] as const) {
    for (const method of ['dispose', 'resetForTesting'] as const) {
      test(`${detectorName} initialize settles when ${method} runs before real watcher ready`, async () => {
        const config = join(root, 'config')
        const skillDir = join(config, 'skills', 'example')
        await mkdir(skillDir, { recursive: true })
        await writeFile(join(config, 'settings.json'), '{}')
        await writeFile(join(skillDir, 'SKILL.md'), 'skill')
        const detector = detectorName === 'settings' ? settingsChangeDetector : skillChangeDetector
        const originalWatch = chokidar.watch
        let signalCreated!: () => void
        const created = new Promise<void>(resolve => { signalCreated = resolve })
        chokidar.watch = ((...args: Parameters<typeof chokidar.watch>) => {
          const realWatcher = originalWatch(...args)
          signalCreated()
          return realWatcher
        }) as typeof chokidar.watch
        let initializing!: Promise<void>
        try {
          initializing = detector.initialize()
          await created
          await detector[method]()
        } finally {
          chokidar.watch = originalWatch
        }
        const outcome = await Promise.race([
          initializing.then(() => 'settled'),
          Bun.sleep(250).then(() => 'pending'),
        ])
        expect(outcome).toBe('settled')
      })
    }
  }

  test('skills production cleanup during the first path-scan await prevents a late watcher', async () => {
    const config = join(root, 'config')
    const skillDir = join(config, 'skills', 'example')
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

  test('skills graceful cleanup closes a real watcher and settles initialize before ready', async () => {
    const config = join(root, 'config')
    const skillDir = join(config, 'skills', 'example')
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), 'skill')
    const originalWatch = chokidar.watch
    let realWatcher: ReturnType<typeof chokidar.watch> | undefined
    let signalCreated!: () => void
    const created = new Promise<void>(resolve => { signalCreated = resolve })
    chokidar.watch = ((...args: Parameters<typeof chokidar.watch>) => {
      realWatcher = originalWatch(...args)
      signalCreated()
      return realWatcher
    }) as typeof chokidar.watch
    try {
      const initializing = skillChangeDetector.initialize()
      await created
      await runCleanupFunctions()
      const outcome = await Promise.race([
        initializing.then(() => 'settled'),
        Bun.sleep(250).then(() => 'pending'),
      ])
      expect(outcome).toBe('settled')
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

  test('a newer config path-set supersedes the previous ticket without retaining generations', async () => {
    const firstPath = join(root, 'first.json')
    const secondPath = join(root, 'second.json')
    await writeFile(firstPath, '{}')
    await writeFile(secondPath, '{}')
    const gate = new ConfigChangeGate()
    const lease = gate.acquire(getQueryScope(), 'generation-cleanup')
    try {
      const first = await gate.begin(lease, [firstPath])
      const second = await gate.begin(lease, [firstPath, secondPath])
      expect(await gate.isCurrent(lease, first)).toBe(false)
      expect(await gate.isCurrent(lease, second)).toBe(true)
    } finally {
      gate.dispose(lease)
    }
  })

  test('failed staging cleanup retries the same path after a transient permission error', async () => {
    const operation = beginHookEnvOperation(getQueryScope(), { replaceAll: true })
    const locked = join(operation.directory, 'locked')
    await mkdir(locked, { recursive: true })
    await writeFile(join(locked, 'env.sh'), 'export WP2_ENV=A\n')
    await chmod(locked, 0o555)
    try {
      await discardHookEnvOperation(operation)
      expect(await access(operation.directory).then(() => true, () => false)).toBe(true)
      await chmod(locked, 0o755)
      expect(await eventually(() => access(operation.directory).then(() => false, () => true))).toBe(true)
    } finally {
      await chmod(locked, 0o755).catch(() => {})
      await discardHookEnvOperation(operation)
    }
  })

  test('lifecycle dispose immediately sweeps staging with an active first retry timer', async () => {
    const scope = getQueryScope()
    const operation = beginHookEnvOperation(scope, { replaceAll: true })
    const locked = join(operation.directory, 'locked')
    await mkdir(locked, { recursive: true })
    await writeFile(join(locked, 'env.sh'), 'export WP2_ENV=A\n')
    await chmod(locked, 0o555)
    try {
      await discardHookEnvOperation(operation)
      expect(await access(operation.directory).then(() => true, () => false)).toBe(true)
      await chmod(locked, 0o755)
      await disposeHookEnvOperations(scope)
      await expect(access(operation.directory)).rejects.toThrow()
    } finally {
      await chmod(locked, 0o755).catch(() => {})
      await disposeHookEnvOperations(scope)
    }
  })

  test('lifecycle dispose retries staging after the three timer retries are exhausted', async () => {
    const scope = getQueryScope()
    const operation = beginHookEnvOperation(scope, { replaceAll: true })
    const locked = join(operation.directory, 'locked')
    await mkdir(locked, { recursive: true })
    await writeFile(join(locked, 'env.sh'), 'export WP2_ENV=A\n')
    await chmod(locked, 0o555)
    try {
      await discardHookEnvOperation(operation)
      // The three unref'd retries fire at 25/50/75ms. Keep the real
      // permission failure in place beyond all of them before recovering.
      await Bun.sleep(250)
      expect(await access(operation.directory).then(() => true, () => false)).toBe(true)
      await chmod(locked, 0o755)
      await disposeHookEnvOperations(scope)
      await expect(access(operation.directory)).rejects.toThrow()
    } finally {
      await chmod(locked, 0o755).catch(() => {})
      await disposeHookEnvOperations(scope)
    }
  })

  test('a new operation sweeps staging whose timer retries were exhausted', async () => {
    const scope = getQueryScope()
    const operation = beginHookEnvOperation(scope, { replaceAll: true })
    const locked = join(operation.directory, 'locked')
    await mkdir(locked, { recursive: true })
    await writeFile(join(locked, 'env.sh'), 'export WP2_ENV=A\n')
    await chmod(locked, 0o555)
    let next: ReturnType<typeof beginHookEnvOperation> | undefined
    try {
      await discardHookEnvOperation(operation)
      await Bun.sleep(250)
      expect(await access(operation.directory).then(() => true, () => false)).toBe(true)
      await chmod(locked, 0o755)
      next = beginHookEnvOperation(scope, { replaceAll: false })
      expect(await eventually(() => access(operation.directory).then(() => false, () => true))).toBe(true)
    } finally {
      await chmod(locked, 0o755).catch(() => {})
      if (next) await discardHookEnvOperation(next)
      await disposeHookEnvOperations(scope)
    }
  })

  test('Cwd watchPaths replacement starts only one real watcher', async () => {
    const a = join(root, 'replace-a')
    const b = join(root, 'replace-b')
    const target = join(root, 'replace.env')
    await mkdir(a, { recursive: true })
    await writeFile(target, 'initial')
    const output = {
      hookSpecificOutput: { hookEventName: 'CwdChanged', watchPaths: [target] },
    }
    registerHookCallbacks({ CwdChanged: [{ hooks: [async () => output] }] })
    initializeFileChangedWatcher(a)
    const originalWatch = chokidar.watch
    let starts = 0
    chokidar.watch = ((...args: Parameters<typeof chokidar.watch>) => {
      starts++
      return originalWatch(...args)
    }) as typeof chokidar.watch
    try {
      await onCwdChangedForHooks(a, b)
      await waitForFileChangedWatcherReadyForTesting()
      expect(starts).toBe(1)
    } finally {
      chokidar.watch = originalWatch
    }
  })

  test('late owner A cleanup does not change owner B watcher or environment', async () => {
    const a = join(root, 'owner-a')
    const b = join(root, 'owner-b')
    const watchB = join(root, 'owner-b.env')
    await mkdir(a, { recursive: true })
    await mkdir(b, { recursive: true })
    await writeFile(watchB, 'b')
    const commandA = `printf 'export WP2_ENV=A\n' > "$CLAUDE_ENV_FILE"
: > '${a}/started'
while [ ! -f '${a}/release' ]; do sleep 0.02; done
printf 'export WP2_LATE=A\n' >> "$CLAUDE_ENV_FILE"
printf '%s\n' '{"systemMessage":"A","hookSpecificOutput":{"hookEventName":"CwdChanged","watchPaths":[]}}'`
    const commandB = `printf 'export WP2_ENV=B\n' > "$CLAUDE_ENV_FILE"
printf '%s\n' '${JSON.stringify({
      systemMessage: 'B',
      hookSpecificOutput: { hookEventName: 'CwdChanged', watchPaths: [watchB] },
    })}'`
    const notificationsA: string[] = []
    const notificationsB: string[] = []
    await runWithParentSnapshot(undefined, async () => {
      registerHookCallbacks({ CwdChanged: [{ hooks: [{ type: 'command', command: commandA }] }] })
      initializeFileChangedWatcher(a)
      setEnvHookNotifier(text => notificationsA.push(text))
    }, ownerA)
    await runWithParentSnapshot(undefined, async () => {
      registerHookCallbacks({ CwdChanged: [{ hooks: [{ type: 'command', command: commandB }] }] })
      initializeFileChangedWatcher(b)
      setEnvHookNotifier(text => notificationsB.push(text))
    }, ownerB)
    try {
      const slowA = runWithParentSnapshot(undefined, () => onCwdChangedForHooks(a, b), ownerA)
      expect(await eventually(() => access(join(a, 'started')).then(() => true, () => false))).toBe(true)
      await runWithParentSnapshot(undefined, () => onCwdChangedForHooks(a, b), ownerB)
      expect(await runWithParentSnapshot(undefined, () => getSessionEnvironmentVariables(), ownerB)).toEqual({ WP2_ENV: 'B' })
      await runWithParentSnapshot(undefined, () => disposeFileChangedWatcher(), ownerA)
      await writeFile(join(a, 'release'), '')
      await slowA
      expect(await runWithParentSnapshot(undefined, () => getSessionEnvironmentVariables(), ownerA)).toEqual({})
      expect(await runWithParentSnapshot(undefined, () => getSessionEnvironmentVariables(), ownerB)).toEqual({ WP2_ENV: 'B' })
      expect(await runWithParentSnapshot(undefined, () => getWatchedPathsForTesting(), ownerB)).toEqual([watchB])
      expect(notificationsA).toEqual([])
      expect(notificationsB).toEqual(['B'])
    } finally {
      await writeFile(join(a, 'release'), '')
    }
  })
})
