import { afterEach, expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { ShellCommand } from '../src/utils/ShellCommand.ts'
import {
  clearAllAsyncHooks,
  finalizePendingAsyncHooks,
  getPendingAsyncHooks,
  registerPendingAsyncHook,
} from '../src/utils/hooks/AsyncHookRegistry.ts'
import {
  finalizeQueryScope,
  getQueryScopeCacheKey,
  runWithParentSnapshot,
} from '../src/utils/sdkQueryScope.ts'

await import('../src/utils/sdkQuery.ts')
const commandsActual = await import('../src/commands.ts?actual')

function fakeShell(): {
  shell: ShellCommand
  state: { kills: number; cleanups: number }
} {
  let status: 'running' | 'completed' | 'killed' = 'running'
  const state = { kills: 0, cleanups: 0 }
  const shell = {
    get status() { return status },
    result: Promise.resolve({ code: 0, stdout: '', stderr: '' }),
    taskOutput: {
      async getStdout() { return '' },
      getStderr() { return '' },
    },
    kill() { state.kills++; status = 'killed' },
    cleanup() { state.cleanups++ },
  }
  return { shell: shell as unknown as ShellCommand, state }
}

function registerShared(shell: ShellCommand): void {
  registerPendingAsyncHook({
    processId: 'shared-init-process',
    hookId: 'shared-init-hook',
    asyncResponse: { async: true },
    hookName: 'UserPromptSubmit:Callback',
    hookEvent: 'UserPromptSubmit',
    command: 'controlled-init-failure',
    shellCommand: shell,
  })
}

afterEach(() => {
  clearAllAsyncHooks()
  mock.module('../src/commands.ts', () => commandsActual)
})

test('initialization failure clears only its own pending process and interval', async () => {
  const setupBoom = new Error('WP2_CONTROLLED_INIT_FAILURE')
  const a = fakeShell()
  const b = fakeShell()
  const ownerB = {}
  let ownerAId = -1
  let ownerBId = -1
  let pendingAtFailure: string[] = []
  let intervalStopsA = 0
  let intervalStopsB = 0

  await runWithParentSnapshot(undefined, () => {
    ownerBId = getQueryScopeCacheKey()
    registerShared(b.shell)
    const pending = getPendingAsyncHooks()[0]!
    const stop = pending.stopProgressInterval
    pending.stopProgressInterval = () => { intervalStopsB++; stop() }
  }, ownerB)

  mock.module('../src/commands.ts', () => ({
    ...commandsActual,
    getCommands: async () => {
      ownerAId = getQueryScopeCacheKey()
      registerShared(a.shell)
      const pending = getPendingAsyncHooks()[0]!
      const stop = pending.stopProgressInterval
      pending.stopProgressInterval = () => { intervalStopsA++; stop() }
      pendingAtFailure = getPendingAsyncHooks().map(hook => hook.processId)
      throw setupBoom
    },
  }))
  const { createSdkQuery } = await import('../src/utils/sdkQuery.ts?wp2-async-init-failure')
  const home = await mkdtemp(join('/tmp', 'wp2-async-init-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  const query = createSdkQuery({
    prompt: 'fail after async registration',
    options: { tools: [], persistSession: false },
  })
  try {
    await expect(query.next()).rejects.toBe(setupBoom)
    expect(pendingAtFailure).toEqual(['shared-init-process'])
    expect(ownerAId).toBeGreaterThan(0)
    expect(ownerBId).toBeGreaterThan(0)
    expect(ownerAId).not.toBe(ownerBId)
    expect(getPendingAsyncHooks(ownerAId)).toEqual([])
    expect(a.state).toEqual({ kills: 1, cleanups: 1 })
    expect(intervalStopsA).toBe(1)

    await runWithParentSnapshot(undefined, async () => {
      expect(getPendingAsyncHooks().map(hook => hook.processId)).toEqual(['shared-init-process'])
      expect(b.state).toEqual({ kills: 0, cleanups: 0 })
      expect(intervalStopsB).toBe(0)
      await finalizePendingAsyncHooks()
      expect(getPendingAsyncHooks()).toEqual([])
    }, ownerB)
    expect(b.state).toEqual({ kills: 1, cleanups: 1 })
    expect(intervalStopsB).toBe(1)
    expect(intervalStopsA).toBe(1)
    await expect(query.return(undefined)).rejects.toBe(setupBoom)
  } finally {
    await query.return(undefined).catch(() => {})
    finalizeQueryScope(ownerB)
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    await rm(home, { recursive: true, force: true })
  }
})
