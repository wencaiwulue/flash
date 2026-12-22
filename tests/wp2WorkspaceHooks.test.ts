import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { access, mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises'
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
let publishHookEnvOperation: typeof import('../src/utils/sessionEnvironment.ts').publishHookEnvOperation
let disposeHookEnvOperations: typeof import('../src/utils/sessionEnvironment.ts').disposeHookEnvOperations
let getSessionEnvDirPath: typeof import('../src/utils/sessionEnvironment.ts').getSessionEnvDirPath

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
  ;({ settingsChangeDetector } = await import('../src/utils/settings/changeDetector.ts'))
  ;({ skillChangeDetector } = await import('../src/utils/skills/skillChangeDetector.ts'))
  ;({
    getSessionEnvironmentVariables,
    getSessionEnvironmentScript,
    invalidateSessionEnvCache,
    beginHookEnvOperation,
    publishHookEnvOperation,
    disposeHookEnvOperations,
    getSessionEnvDirPath,
  } = await import('../src/utils/sessionEnvironment.ts'))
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
      updateWatchPaths([target], scope)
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
