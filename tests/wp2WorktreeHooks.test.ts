import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import React from 'react'
import type { ToolUseContext } from '../src/Tool.ts'
import type { WorktreeSession } from '../src/utils/worktree.ts'

const testHome = await mkdtemp(join(tmpdir(), 'wp2-worktree-home-'))
const originalHome = process.env.HOME
const originalConfigDir = process.env.CLAUDE_CONFIG_DIR
const launchCwd = process.cwd()
process.env.HOME = testHome
process.env.CLAUDE_CONFIG_DIR = join(testHome, '.claude')

let executeWorktreeCreateHook: typeof import('../src/utils/hooks.ts').executeWorktreeCreateHook
let executeWorktreeRemoveHook: typeof import('../src/utils/hooks.ts').executeWorktreeRemoveHook
let registerHookCallbacks: typeof import('../src/bootstrap/state.ts').registerHookCallbacks
let clearRegisteredHooks: typeof import('../src/bootstrap/state.ts').clearRegisteredHooks
let setIsInteractive: typeof import('../src/bootstrap/state.ts').setIsInteractive
let setCwdState: typeof import('../src/bootstrap/state.ts').setCwdState
let setOriginalCwd: typeof import('../src/bootstrap/state.ts').setOriginalCwd
let setProjectRoot: typeof import('../src/bootstrap/state.ts').setProjectRoot
let createWorktreeForSession: typeof import('../src/utils/worktree.ts').createWorktreeForSession
let cleanupWorktree: typeof import('../src/utils/worktree.ts').cleanupWorktree
let removeAgentWorktree: typeof import('../src/utils/worktree.ts').removeAgentWorktree
let restoreWorktreeSession: typeof import('../src/utils/worktree.ts').restoreWorktreeSession
let getCurrentWorktreeSession: typeof import('../src/utils/worktree.ts').getCurrentWorktreeSession
let saveCurrentProjectConfig: typeof import('../src/utils/config.ts').saveCurrentProjectConfig
let getCurrentProjectConfig: typeof import('../src/utils/config.ts').getCurrentProjectConfig
let ExitWorktreeTool: typeof import('../src/tools/ExitWorktreeTool/ExitWorktreeTool.ts').ExitWorktreeTool
let WorktreeExitDialog: typeof import('../src/components/WorktreeExitDialog.tsx').WorktreeExitDialog
let createRoot: typeof import('../src/ink.ts').createRoot
let AppStateProvider: typeof import('../src/state/AppState.tsx').AppStateProvider
let getDefaultAppState: typeof import('../src/state/AppState.tsx').getDefaultAppState
let KeybindingSetup: typeof import('../src/keybindings/KeybindingProviderSetup.tsx').KeybindingSetup
let directory: string

beforeAll(async () => {
  Object.assign(globalThis, {
    MACRO: {
      VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
      VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
    },
  })
  ;({ executeWorktreeCreateHook, executeWorktreeRemoveHook } = await import('../src/utils/hooks.ts'))
  ;({ registerHookCallbacks, clearRegisteredHooks, setIsInteractive, setCwdState, setOriginalCwd, setProjectRoot } = await import('../src/bootstrap/state.ts'))
  ;({ createWorktreeForSession, cleanupWorktree, removeAgentWorktree, restoreWorktreeSession, getCurrentWorktreeSession } = await import('../src/utils/worktree.ts'))
  ;({ saveCurrentProjectConfig, getCurrentProjectConfig } = await import('../src/utils/config.ts'))
  ;({ ExitWorktreeTool } = await import('../src/tools/ExitWorktreeTool/ExitWorktreeTool.ts'))
  ;({ WorktreeExitDialog } = await import('../src/components/WorktreeExitDialog.tsx'))
  ;({ createRoot } = await import('../src/ink.ts'))
  ;({ AppStateProvider, getDefaultAppState } = await import('../src/state/AppState.tsx'))
  ;({ KeybindingSetup } = await import('../src/keybindings/KeybindingProviderSetup.tsx'))
  setIsInteractive(false)
})

beforeEach(async () => {
  clearRegisteredHooks()
  restoreWorktreeSession(null)
  directory = await mkdtemp(join(tmpdir(), 'wp2-worktree-'))
  process.chdir(directory)
  setCwdState(directory)
  setOriginalCwd(directory)
  setProjectRoot(directory)
  saveCurrentProjectConfig(current => ({ ...current, activeWorktreeSession: undefined }))
})

afterEach(async () => {
  clearRegisteredHooks()
  restoreWorktreeSession(null)
  process.chdir(launchCwd)
  setCwdState(launchCwd)
  setOriginalCwd(launchCwd)
  setProjectRoot(launchCwd)
  saveCurrentProjectConfig(current => ({ ...current, activeWorktreeSession: undefined }))
  await rm(directory, { recursive: true, force: true })
})

afterAll(async () => {
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  await rm(testHome, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '' },
  }).trim()
}

async function makeRepo(): Promise<string> {
  const repo = join(directory, 'repo')
  await mkdir(repo)
  git(directory, 'init', '-q', repo)
  git(repo, 'config', 'user.email', 'wp2@example.invalid')
  git(repo, 'config', 'user.name', 'WP2 Test')
  await writeFile(join(repo, 'tracked'), 'base')
  git(repo, 'add', 'tracked')
  git(repo, 'commit', '-q', '-m', 'base')
  return repo
}

function registerCreatePath(path: string): void {
  registerHookCallbacks({ WorktreeCreate: [{ hooks: [{
    type: 'callback',
    callback: async () => ({
      hookSpecificOutput: { hookEventName: 'WorktreeCreate', worktreePath: path },
    }),
  }] }] })
}

function registerRemove(callback: () => Promise<void>): { calls: () => number } {
  let calls = 0
  registerHookCallbacks({ WorktreeRemove: [{ hooks: [{
    type: 'callback',
    callback: async () => {
      calls++
      await callback()
      return {}
    },
  }] }] })
  return { calls: () => calls }
}

function session(worktreePath: string, originalCwd = directory): WorktreeSession {
  return {
    originalCwd,
    worktreePath,
    worktreeName: 'wp2-test',
    sessionId: 'wp2-session',
    hookBased: true,
  }
}

function activate(worktreePath: string, originalCwd = directory): WorktreeSession {
  const value = session(worktreePath, originalCwd)
  restoreWorktreeSession(value)
  saveCurrentProjectConfig(current => ({ ...current, activeWorktreeSession: value }))
  process.chdir(worktreePath)
  setCwdState(worktreePath)
  return value
}

async function waitFor(condition: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(message)
    await Bun.sleep(10)
  }
}

describe('WP2-D WorktreeCreate output parsing', () => {
  test('command output uses the last non-empty line after stripping ANSI', async () => {
    const { parseWorktreeCreateResults } = await import('../src/utils/worktreeHookPath.ts')
    expect(parseWorktreeCreateResults([{
      command: 'create', succeeded: true, blocked: false,
      output: 'banner\n[32m/tmp/worktree[0m\n \n',
    }])).toBe('/tmp/worktree')
  })

  test('any failed matching hook fails creation even when another hook returns a path', async () => {
    const { parseWorktreeCreateResults } = await import('../src/utils/worktreeHookPath.ts')
    expect(() => parseWorktreeCreateResults([
      { command: 'good', succeeded: true, blocked: false, output: '/tmp/worktree\n' },
      { command: 'bad', succeeded: false, blocked: false, output: 'failure' },
    ])).toThrow('WorktreeCreate hook failed')
  })

  test('failed-hook diagnostics are bounded across all matching hooks', async () => {
    const { parseWorktreeCreateResults } = await import('../src/utils/worktreeHookPath.ts')
    let message = ''
    try {
      parseWorktreeCreateResults(Array.from({ length: 20 }, (_, index) => ({
        command: `bad-${index}`, succeeded: false, blocked: false,
        output: `failure-${index}-${'x'.repeat(1_000)}`,
      })))
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toContain('WorktreeCreate hook failed')
    expect(message.length).toBeLessThan(300)
  })

  test('successful hooks with no path fail with a bounded diagnostic', async () => {
    const { parseWorktreeCreateResults } = await import('../src/utils/worktreeHookPath.ts')
    expect(() => parseWorktreeCreateResults([{
      command: 'empty', succeeded: true, blocked: false, output: ' \n[31m[0m\n',
    }])).toThrow('returned no worktree path')
  })
})

describe('WP2-D worktree hook path validation', () => {
  test.each(['git', 'non-git'] as const)('%s accepts relative and trusted external real directories', async kind => {
    const { validateWorktreeHookPath } = await import('../src/utils/worktreeHookPath.ts')
    const root = kind === 'git' ? await makeRepo() : join(directory, 'launch')
    if (kind === 'non-git') await mkdir(root)
    const local = join(root, 'local')
    const external = join(directory, 'external')
    await mkdir(local)
    await mkdir(external)
    const boundary = kind === 'git'
      ? { kind: 'git' as const, repoRoot: root }
      : { kind: 'non-git' as const, baseCwd: root }
    expect(await validateWorktreeHookPath('local', { cwd: root, boundary })).toBe(await realpath(local))
    expect(await validateWorktreeHookPath(external, { cwd: root, boundary })).toBe(await realpath(external))
  })

  test.each(['git', 'non-git'] as const)('%s rejects absolute dot segments and non-directories without deleting them', async kind => {
    const { validateWorktreeHookPath } = await import('../src/utils/worktreeHookPath.ts')
    const root = kind === 'git' ? await makeRepo() : join(directory, 'launch')
    if (kind === 'non-git') await mkdir(root)
    const target = join(root, 'target')
    await mkdir(target)
    const file = join(root, 'file')
    await writeFile(file, 'keep')
    const boundary = kind === 'git'
      ? { kind: 'git' as const, repoRoot: root }
      : { kind: 'non-git' as const, baseCwd: root }
    await expect(validateWorktreeHookPath(`${root}/./target`, { cwd: root, boundary })).rejects.toThrow('dot segments')
    await expect(validateWorktreeHookPath(`${root}/child/../target`, { cwd: root, boundary })).rejects.toThrow('dot segments')
    await expect(validateWorktreeHookPath(file, { cwd: root, boundary })).rejects.toThrow('not a directory')
    expect(await readFile(file, 'utf8')).toBe('keep')
    expect(existsSync(target)).toBe(true)
  })

  test.each(['git', 'non-git'] as const)('%s rejects every symlink within the launch boundary', async kind => {
    const { validateWorktreeHookPath } = await import('../src/utils/worktreeHookPath.ts')
    const root = kind === 'git' ? await makeRepo() : join(directory, 'launch')
    if (kind === 'non-git') await mkdir(root)
    const target = join(root, 'target')
    const link = join(root, 'link')
    await mkdir(target)
    await symlink(target, link, 'dir')
    const boundary = kind === 'git'
      ? { kind: 'git' as const, repoRoot: root }
      : { kind: 'non-git' as const, baseCwd: root }
    await expect(validateWorktreeHookPath(link, { cwd: root, boundary })).rejects.toThrow('symlink')
    expect(existsSync(target)).toBe(true)
  })

  test.each(['git', 'non-git'] as const)('%s accepts a trusted external symlink only after stat and realpath', async kind => {
    const { validateWorktreeHookPath } = await import('../src/utils/worktreeHookPath.ts')
    const root = kind === 'git' ? await makeRepo() : join(directory, 'launch')
    if (kind === 'non-git') await mkdir(root)
    const target = join(directory, 'external-target')
    const link = join(directory, 'external-link')
    await mkdir(target)
    await symlink(target, link, 'dir')
    const boundary = kind === 'git'
      ? { kind: 'git' as const, repoRoot: root }
      : { kind: 'non-git' as const, baseCwd: root }
    expect(await validateWorktreeHookPath(link, { cwd: root, boundary })).toBe(await realpath(target))
  })

  test('a repository-internal symlink cannot escape to an external directory', async () => {
    const { validateWorktreeHookPath } = await import('../src/utils/worktreeHookPath.ts')
    const repo = await makeRepo()
    const target = join(directory, 'outside')
    const link = join(repo, 'escape')
    await mkdir(target)
    await symlink(target, link, 'dir')
    await expect(validateWorktreeHookPath(link, {
      cwd: repo, boundary: { kind: 'git', repoRoot: repo },
    })).rejects.toThrow('symlink')
    expect(existsSync(target)).toBe(true)
  })
})

describe('WP2-D Create session commit', () => {
  test('a hook path validation failure does not commit session or project config', async () => {
    const invalid = join(directory, 'missing')
    registerCreatePath(invalid)
    await expect(createWorktreeForSession('session-create', 'bad-path')).rejects.toThrow('not a directory')
    expect(getCurrentWorktreeSession()).toBeNull()
    expect(getCurrentProjectConfig().activeWorktreeSession).toBeUndefined()
    expect(existsSync(invalid)).toBe(false)
  })

  test('an HTTP/callback worktreePath is validated and returned by the real Create consumer', async () => {
    const worktree = join(directory, 'callback-worktree')
    await mkdir(worktree)
    registerCreatePath(worktree)
    const created = await createWorktreeForSession('session-create', 'callback-path')
    expect(created.worktreePath).toBe(await realpath(worktree))
    expect(created.hookBased).toBe(true)
    expect(getCurrentWorktreeSession()).toEqual(created)
    expect(getCurrentProjectConfig().activeWorktreeSession).toEqual(created)
  })
})

describe('WP2-D WorktreeRemove state machine', () => {
  test.each([
    { succeeds: true, exists: true, kind: 'kept' },
    { succeeds: true, exists: false, kind: 'removed' },
    { succeeds: false, exists: true, kind: 'failed' },
    { succeeds: false, exists: false, kind: 'removed' },
  ] as const)('success=$succeeds directoryExists=$exists returns $kind', async ({ succeeds, exists, kind }) => {
    const worktree = join(directory, 'remove-target')
    await mkdir(worktree)
    registerRemove(async () => {
      if (!exists) await rm(worktree, { recursive: true, force: true })
      if (!succeeds) throw new Error('remove failed')
    })
    const result = await executeWorktreeRemoveHook(worktree)
    expect(result).toMatchObject({ kind, path: worktree })
    if (kind === 'failed') expect(result.error).toBeTruthy()
  })

  test('failed cleanup preserves config, restores the active cwd, and can retry exactly once', async () => {
    const worktree = join(directory, 'retry-worktree')
    await mkdir(worktree)
    let shouldFail = true
    const remove = registerRemove(async () => {
      if (shouldFail) throw new Error('retry removal')
      await rm(worktree, { recursive: true, force: true })
    })
    const active = activate(worktree)
    await expect(cleanupWorktree()).rejects.toThrow('WorktreeRemove')
    expect(getCurrentWorktreeSession()).toEqual(active)
    expect(getCurrentProjectConfig().activeWorktreeSession).toEqual(active)
    expect(process.cwd()).toBe(await realpath(worktree))
    expect(remove.calls()).toBe(1)
    shouldFail = false
    await cleanupWorktree()
    expect(remove.calls()).toBe(2)
    expect(getCurrentWorktreeSession()).toBeNull()
    expect(getCurrentProjectConfig().activeWorktreeSession).toBeUndefined()
  })

  test('Create-hook-only interactive cleanup can use git fallback without deleting a hook branch', async () => {
    const repo = await makeRepo()
    const worktree = join(repo, '.claude', 'worktrees', 'hook-created')
    await mkdir(join(repo, '.claude', 'worktrees'), { recursive: true })
    git(repo, 'worktree', 'add', '-q', '-b', 'hook-branch', worktree, 'HEAD')
    activate(worktree, repo)
    await cleanupWorktree()
    expect(existsSync(worktree)).toBe(false)
    expect(getCurrentWorktreeSession()).toBeNull()
    expect(git(repo, 'branch', '--list', 'hook-branch')).toBe('hook-branch')
  })

  test('agent/workflow cleanup never runs Remove hooks or git fallback for hook-created worktrees', async () => {
    const worktree = join(directory, 'agent-worktree')
    await mkdir(worktree)
    const remove = registerRemove(async () => { await rm(worktree, { recursive: true }) })
    const removed = await removeAgentWorktree(worktree, undefined, directory, true)
    expect(removed).toBe(false)
    expect(remove.calls()).toBe(0)
    expect(existsSync(worktree)).toBe(true)
  })
})

describe('WP2-D real ExitWorktreeTool failure recovery', () => {
  test('a failed Remove preserves retry state and succeeds only after cleanup', async () => {
    const worktree = join(directory, 'tool-worktree')
    await mkdir(worktree)
    let shouldFail = true
    const remove = registerRemove(async () => {
      if (shouldFail) throw new Error('tool retry')
      await rm(worktree, { recursive: true, force: true })
    })
    const active = activate(worktree)
    const input = { action: 'remove' as const, discard_changes: true }
    await expect(ExitWorktreeTool.call(input, {} as ToolUseContext)).rejects.toThrow('WorktreeRemove')
    expect(getCurrentWorktreeSession()).toEqual(active)
    expect(getCurrentProjectConfig().activeWorktreeSession).toEqual(active)
    expect(process.cwd()).toBe(await realpath(worktree))
    shouldFail = false
    const result = await ExitWorktreeTool.call(input, {} as ToolUseContext)
    expect(result.data.action).toBe('remove')
    expect(remove.calls()).toBe(2)
    expect(getCurrentWorktreeSession()).toBeNull()
    expect(process.cwd()).toBe(await realpath(directory))
  })
})

describe('WP2-D real WorktreeExitDialog failure recovery', () => {
  test('a failed automatic cleanup stays retryable and a retry commits once', async () => {
    const worktree = join(directory, 'dialog-worktree')
    await mkdir(worktree)
    let shouldFail = true
    const remove = registerRemove(async () => {
      if (shouldFail) throw new Error('dialog retry')
      await rm(worktree, { recursive: true, force: true })
    })
    const active = activate(worktree)
    const stdout = new PassThrough()
    Object.assign(stdout, { columns: 120, rows: 40 })
    const stdin = new PassThrough()
    Object.assign(stdin, {
      isTTY: true,
      isRaw: false,
      setRawMode: (mode: boolean) => {
        Object.assign(stdin, { isRaw: mode })
        return stdin
      },
      ref: () => stdin,
      unref: () => stdin,
    })
    let output = ''
    stdout.on('data', chunk => { output += chunk.toString() })
    let selectOnChange: ((value: string) => void) | undefined
    const selectModule = await import('../src/components/CustomSelect/select.tsx')
    const selectSpy = spyOn(selectModule, 'Select').mockImplementation(((
      props: { onChange?: (value: string) => void },
    ) => {
      selectOnChange = props.onChange
      return null
    }) as unknown as typeof selectModule.Select)
    const done: string[] = []
    const dialog = () => React.createElement(
      AppStateProvider,
      { initialState: getDefaultAppState() },
      React.createElement(
        KeybindingSetup,
        null,
        React.createElement(WorktreeExitDialog, {
          onDone: message => { done.push(message ?? '') },
        }),
      ),
    )
    const rootOptions = {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stdout as unknown as NodeJS.WriteStream,
      patchConsole: false,
      exitOnCtrlC: false,
    }
    const root = await createRoot(rootOptions)
    root.render(dialog())
    try {
      await waitFor(
        () => remove.calls() === 1 && output.includes('cleanup failed'),
        `dialog did not expose cleanup failure; calls=${remove.calls()} done=${JSON.stringify(done)} cwd=${process.cwd()} session=${JSON.stringify(getCurrentWorktreeSession())} output=${JSON.stringify(output)}`,
      )
      expect(done).toEqual([])
      expect(output).not.toContain('exiting anyway')
      expect(getCurrentWorktreeSession()).toEqual(active)
      expect(getCurrentProjectConfig().activeWorktreeSession).toEqual(active)
      expect(process.cwd()).toBe(await realpath(worktree))
      shouldFail = false
      expect(selectOnChange).toBeDefined()
      // Drive the Dialog's actual selection handler while retaining the real
      // cleanup, hook executor, session store, and project config consumers.
      await selectOnChange!('remove')
      await waitFor(
        () => remove.calls() === 2 && getCurrentWorktreeSession() === null,
        `dialog retry did not commit; calls=${remove.calls()} cwd=${process.cwd()} session=${JSON.stringify(getCurrentWorktreeSession())} output=${JSON.stringify(output)}`,
      )
      expect(remove.calls()).toBe(2)
      expect(getCurrentWorktreeSession()).toBeNull()
      expect(getCurrentProjectConfig().activeWorktreeSession).toBeUndefined()
    } finally {
      root.unmount()
      selectSpy.mockRestore()
    }
  })
})
