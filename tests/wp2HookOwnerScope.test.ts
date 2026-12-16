import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ShellCommand } from '../src/utils/ShellCommand.ts'
import {
  checkForAsyncHookResponses,
  clearAllAsyncHooks,
  finalizePendingAsyncHooks,
  getPendingAsyncHooks,
  registerPendingAsyncHook,
} from '../src/utils/hooks/AsyncHookRegistry.ts'
import {
  getHookOwnerContext,
  setHookOwnerContext,
  setHookOwnerPromptId,
} from '../src/utils/hooks/hookOwnerContext.ts'
import { createBaseHookInput } from '../src/utils/hooks.ts'
import { getPromptId, setPromptId } from '../src/bootstrap/state.ts'
import {
  finalizeQueryScope,
  runWithParentSnapshot,
} from '../src/utils/sdkQueryScope.ts'
import { HookInputSchema } from '../src/entrypoints/sdk/coreSchemas.ts'
import { createSdkQuery } from '../src/utils/sdkQuery.ts'

const sdkHome = mkdtempSync(join(tmpdir(), 'wp2-sdk-owner-'))
const owners = new Set<object>()

afterEach(() => {
  clearAllAsyncHooks()
  for (const owner of owners) finalizeQueryScope(owner)
  owners.clear()
})
afterAll(() => rmSync(sdkHome, { recursive: true, force: true }))

function owner(): object {
  const value = {}
  owners.add(value)
  return value
}

function fakeShell(
  input: {
    status?: 'running' | 'completed' | 'killed'
    stdout?: string
    failFirstRead?: boolean
  } = {},
): ShellCommand {
  let status = input.status ?? 'running'
  let kills = 0
  let cleanups = 0
  let reads = 0
  const shell = {
    get status() {
      return status
    },
    result: Promise.resolve({ code: 0, stdout: '', stderr: '' }),
    taskOutput: {
      async getStdout() {
        reads++
        if (input.failFirstRead && reads === 1) {
          throw new Error('transient stdout failure')
        }
        return input.stdout ?? ''
      },
      getStderr() {
        return ''
      },
    },
    kill() {
      kills++
      status = 'killed'
    },
    cleanup() {
      cleanups++
    },
    get kills() {
      return kills
    },
    get cleanups() {
      return cleanups
    },
  }
  return shell as unknown as ShellCommand
}

function shellCounts(shell: ShellCommand): { kills: number; cleanups: number } {
  const counts = shell as unknown as { kills: number; cleanups: number }
  return { kills: counts.kills, cleanups: counts.cleanups }
}

function register(shell: ShellCommand, processId: string, timeout?: number): void {
  registerPendingAsyncHook({
    processId,
    hookId: `hook-${processId}`,
    asyncResponse: { async: true, ...(timeout === undefined ? {} : { asyncTimeout: timeout }) },
    hookName: 'UserPromptSubmit:Callback',
    hookEvent: 'UserPromptSubmit',
    command: 'fake-shell',
    shellCommand: shell,
  })
}

function pendingMessages(
  shell: ShellCommand,
  processId: string,
  onRegistered?: () => void,
): never {
  return {
    then(onFulfilled: (messages: never[]) => unknown) {
      register(shell, processId)
      onRegistered?.()
      return onFulfilled([])
    },
  } as never
}

function failingPendingMessages(shell: ShellCommand, error: Error): never {
  return {
    then() {
      register(shell, 'setup-failure')
      throw error
    },
  } as never
}

function sdkOptions() {
  return {
    tools: [],
    cwd: sdkHome,
    persistSession: false,
    settingSources: [],
    env: {
      ANTHROPIC_API_KEY: 'offline-test-placeholder',
      CLAUDE_CONFIG_DIR: join(sdkHome, '.claude'),
    },
  } as const
}

describe('WP2-A hook owner scope', () => {
  test('SDK ALS values never fall back to another owner and host has no SDK override', async () => {
    const a = owner()
    const b = owner()
    await runWithParentSnapshot(
      undefined,
      async () => {
        setHookOwnerContext({
          sessionId: 'session-a',
          promptId: 'prompt-a',
          transcriptPath: '/virtual/a.jsonl',
          cwd: '/virtual/a',
        })
        setHookOwnerPromptId('prompt-a-2')
        expect(createBaseHookInput()).toMatchObject({
          session_id: 'session-a',
          prompt_id: 'prompt-a-2',
          transcript_path: '/virtual/a.jsonl',
          cwd: '/virtual/a',
        })
        expect(getHookOwnerContext()?.sessionId).toBe('session-a')
        await Bun.sleep(1)
      },
      a,
    )
    await runWithParentSnapshot(
      undefined,
      async () => {
        expect(getHookOwnerContext()).toBeUndefined()
        setHookOwnerContext({
          sessionId: 'session-b',
          promptId: 'prompt-b',
          transcriptPath: '/virtual/b.jsonl',
          cwd: '/virtual/b',
        })
        expect(createBaseHookInput()).toMatchObject({
          session_id: 'session-b',
          prompt_id: 'prompt-b',
          transcript_path: '/virtual/b.jsonl',
          cwd: '/virtual/b',
        })
      },
      b,
    )
    expect(getHookOwnerContext()).toBeUndefined()
  })

  test('an existing owner with no promptId never falls back to a concurrent owner global', async () => {
    const a = owner()
    const b = owner()
    const previousPromptId = getPromptId()
    let markAReady!: () => void
    let markBDone!: () => void
    const aReady = new Promise<void>(resolve => {
      markAReady = resolve
    })
    const bDone = new Promise<void>(resolve => {
      markBDone = resolve
    })
    try {
      const queryA = runWithParentSnapshot(
        undefined,
        async () => {
          setHookOwnerContext({
            sessionId: 'session-a',
            promptId: undefined,
            transcriptPath: '/virtual/a.jsonl',
            cwd: '/virtual/a',
          })
          setPromptId('global-prompt-from-a')
          setHookOwnerPromptId('prompt-a')
          markAReady()
          await bDone
          expect(createBaseHookInput().prompt_id).toBe('prompt-a')
        },
        a,
      )
      await aReady
      const queryB = runWithParentSnapshot(
        undefined,
        async () => {
          setHookOwnerContext({
            sessionId: 'session-b',
            promptId: undefined,
            transcriptPath: '/virtual/b.jsonl',
            cwd: '/virtual/b',
          })
          expect(getPromptId()).toBe('global-prompt-from-a')
          expect(createBaseHookInput()).toMatchObject({
            session_id: 'session-b',
            transcript_path: '/virtual/b.jsonl',
            cwd: '/virtual/b',
          })
          expect(createBaseHookInput().prompt_id).toBeUndefined()
          expect(createBaseHookInput()).not.toHaveProperty('prompt_id')
        },
        b,
      )
      try {
        await queryB
      } finally {
        markBDone()
        await queryA
      }
    } finally {
      markBDone()
      setPromptId(previousPromptId)
    }
  })

  test('base hook schema accepts the runtime prompt_id', () => {
    const parsed = HookInputSchema().parse({
      session_id: 's',
      transcript_path: '/tmp/s.jsonl',
      cwd: '/tmp',
      prompt_id: 'p',
      hook_event_name: 'UserPromptSubmit',
      prompt: 'hello',
    })
    expect(parsed).toMatchObject({ prompt_id: 'p', prompt: 'hello' })
  })

  test('same process id is partitioned and finalizing A neither reads nor kills B', async () => {
    const a = owner()
    const b = owner()
    const shellA = fakeShell()
    const shellB = fakeShell()
    let intervalStopsA = 0
    let intervalStopsB = 0
    await runWithParentSnapshot(
      undefined,
      () => {
        register(shellA, 'shared')
        const pending = getPendingAsyncHooks()[0]!
        const stop = pending.stopProgressInterval
        pending.stopProgressInterval = () => {
          intervalStopsA++
          stop()
        }
      },
      a,
    )
    await runWithParentSnapshot(
      undefined,
      async () => {
        register(shellB, 'shared')
        const pending = getPendingAsyncHooks()[0]!
        const stop = pending.stopProgressInterval
        pending.stopProgressInterval = () => {
          intervalStopsB++
          stop()
        }
        expect(getPendingAsyncHooks()).toHaveLength(1)
        expect(getPendingAsyncHooks()[0]?.shellCommand).toBe(shellB)
      },
      b,
    )
    await runWithParentSnapshot(
      undefined,
      async () => {
        expect(getPendingAsyncHooks()).toHaveLength(1)
        expect(getPendingAsyncHooks()[0]?.shellCommand).toBe(shellA)
        await finalizePendingAsyncHooks()
        expect(getPendingAsyncHooks()).toEqual([])
        expect(shellCounts(shellA).kills).toBe(1)
        expect(intervalStopsA).toBe(1)
        expect(intervalStopsB).toBe(0)
      },
      a,
    )
    await runWithParentSnapshot(
      undefined,
      async () => {
        expect(getPendingAsyncHooks()).toHaveLength(1)
        expect(shellCounts(shellB).kills).toBe(0)
        expect(intervalStopsB).toBe(0)
        await finalizePendingAsyncHooks()
        expect(intervalStopsB).toBe(1)
      },
      b,
    )
  })

  test('host print finalize leaves every SDK owner pending', async () => {
    const sdkOwner = owner()
    const sdkShell = fakeShell()
    const hostShell = fakeShell()
    await runWithParentSnapshot(
      undefined,
      () => register(sdkShell, 'sdk'),
      sdkOwner,
    )
    register(hostShell, 'host')
    await finalizePendingAsyncHooks()
    expect(getPendingAsyncHooks()).toEqual([])
    await runWithParentSnapshot(
      undefined,
      async () => {
        expect(getPendingAsyncHooks()).toHaveLength(1)
        expect(shellCounts(sdkShell).kills).toBe(0)
      },
      sdkOwner,
    )
  })

  test('response polling is owner-local', async () => {
    const a = owner()
    const b = owner()
    await runWithParentSnapshot(
      undefined,
      () =>
        register(
          fakeShell({
            status: 'completed',
            stdout: '{"systemMessage":"A_DONE"}\n',
          }),
          'a',
        ),
      a,
    )
    await runWithParentSnapshot(
      undefined,
      async () => {
        register(
          fakeShell({
            status: 'completed',
            stdout: '{"systemMessage":"B_DONE"}\n',
          }),
          'b',
        )
        expect(await checkForAsyncHookResponses()).toHaveLength(1)
        expect(getPendingAsyncHooks()).toEqual([])
      },
      b,
    )
    await runWithParentSnapshot(
      undefined,
      async () => {
        const responses = await checkForAsyncHookResponses()
        expect(responses).toHaveLength(1)
        expect(responses[0]?.response.systemMessage).toBe('A_DONE')
        expect(getPendingAsyncHooks()).toEqual([])
      },
      a,
    )
  })

  test('response polling applies deadlines only in the current owner', async () => {
    const a = owner()
    const b = owner()
    const expired = fakeShell()
    const peer = fakeShell()
    await runWithParentSnapshot(
      undefined,
      () => {
        register(expired, 'expired', 1)
        getPendingAsyncHooks()[0]!.startTime = Date.now() - 10
      },
      a,
    )
    await runWithParentSnapshot(
      undefined,
      async () => {
        register(peer, 'peer')
        expect(await checkForAsyncHookResponses()).toEqual([])
        expect(shellCounts(expired).kills).toBe(0)
      },
      b,
    )
    await runWithParentSnapshot(
      undefined,
      async () => {
        expect(await checkForAsyncHookResponses()).toEqual([])
        expect(shellCounts(expired).kills).toBe(1)
        expect(shellCounts(expired).cleanups).toBe(1)
        expect(getPendingAsyncHooks()).toEqual([])
      },
      a,
    )
  })

  test('failed finalize remains retryable and successful peer cleanup is not repeated', async () => {
    const a = owner()
    const flaky = fakeShell({
      status: 'completed',
      stdout: 'ok',
      failFirstRead: true,
    })
    const healthy = fakeShell({ status: 'completed', stdout: 'ok' })
    await runWithParentSnapshot(
      undefined,
      async () => {
        register(flaky, 'flaky')
        register(healthy, 'healthy')
        await expect(finalizePendingAsyncHooks()).rejects.toThrow(
          'Failed to finalize async hooks',
        )
        expect(getPendingAsyncHooks().map(hook => hook.processId)).toEqual([
          'flaky',
        ])
        expect(shellCounts(healthy).cleanups).toBe(1)
        await finalizePendingAsyncHooks()
        expect(getPendingAsyncHooks()).toEqual([])
        expect(shellCounts(healthy).cleanups).toBe(1)
        expect(shellCounts(flaky).cleanups).toBe(1)
      },
      a,
    )
  })

  test('real SDK A/B pending-next keeps identical process ids owner-local', async () => {
    const shellA = fakeShell()
    const shellB = fakeShell()
    let inputA: ReturnType<typeof createBaseHookInput> | undefined
    let inputB: ReturnType<typeof createBaseHookInput> | undefined
    const queryA = createSdkQuery({
      prompt: (async function* () {})(),
      options: sdkOptions(),
      session: { id: 'wp2-sdk-a' },
      initialMessages: pendingMessages(shellA, 'shared-real', () => {
        inputA = createBaseHookInput()
      }),
    })
    const queryB = createSdkQuery({
      prompt: (async function* () {})(),
      options: sdkOptions(),
      session: { id: 'wp2-sdk-b' },
      initialMessages: pendingMessages(shellB, 'shared-real', () => {
        inputB = createBaseHookInput()
      }),
    })
    try {
      await queryA.getSettings()
      await queryB.getSettings()
      expect(inputA).toMatchObject({ session_id: 'wp2-sdk-a', cwd: sdkHome })
      expect(inputB).toMatchObject({ session_id: 'wp2-sdk-b', cwd: sdkHome })

      expect((await queryA.next()).done).toBe(true)
      expect(shellCounts(shellA)).toEqual({ kills: 1, cleanups: 1 })
      expect(shellCounts(shellB)).toEqual({ kills: 0, cleanups: 0 })

      expect((await queryB.next()).done).toBe(true)
      expect(shellCounts(shellB)).toEqual({ kills: 1, cleanups: 1 })
    } finally {
      await queryB.return(undefined).catch(() => {})
      await queryA.return(undefined).catch(() => {})
    }
  })

  test('real SDK initialization failure finalizes its current owner', async () => {
    const shell = fakeShell()
    const setupError = new Error('wp2 setup failure')
    const query = createSdkQuery({
      prompt: (async function* () {})(),
      options: sdkOptions(),
      session: { id: 'wp2-sdk-init-failure' },
      initialMessages: failingPendingMessages(shell, setupError),
    })
    try {
      await expect(query.next()).rejects.toBe(setupError)
      expect(shellCounts(shell)).toEqual({ kills: 1, cleanups: 1 })
    } finally {
      await query.return(undefined).catch(() => {})
    }
  })

  test('real SDK return finalizes its current owner', async () => {
    const shell = fakeShell()
    const query = createSdkQuery({
      prompt: (async function* () {})(),
      options: sdkOptions(),
      session: { id: 'wp2-sdk-return' },
      initialMessages: pendingMessages(shell, 'return'),
    })
    try {
      await query.getSettings()
      await query.return(undefined)
      expect(shellCounts(shell)).toEqual({ kills: 1, cleanups: 1 })
    } finally {
      await query.return(undefined).catch(() => {})
    }
  })

  test('real SDK close finalizes its current owner', async () => {
    const shell = fakeShell()
    const query = createSdkQuery({
      prompt: (async function* () {})(),
      options: sdkOptions(),
      session: { id: 'wp2-sdk-close' },
      initialMessages: pendingMessages(shell, 'close'),
    })
    try {
      await query.getSettings()
      await query.close('wp2 test close')
      expect(shellCounts(shell)).toEqual({ kills: 1, cleanups: 1 })
    } finally {
      await query.return(undefined).catch(() => {})
    }
  })

  test('real SDK abort finalizes its current owner', async () => {
    const shell = fakeShell()
    const abortController = new AbortController()
    const query = createSdkQuery({
      prompt: (async function* () {})(),
      options: { ...sdkOptions(), abortController },
      session: { id: 'wp2-sdk-abort' },
      initialMessages: pendingMessages(shell, 'abort'),
    })
    try {
      await query.getSettings()
      abortController.abort('wp2 test abort')
      expect((await query.next()).done).toBe(true)
      expect(shellCounts(shell)).toEqual({ kills: 1, cleanups: 1 })
    } finally {
      await query.return(undefined).catch(() => {})
    }
  })

  test('real SDK cleanup retries only the failed async hook stage', async () => {
    const shell = fakeShell({ status: 'completed', failFirstRead: true })
    const query = createSdkQuery({
      prompt: (async function* () {})(),
      options: sdkOptions(),
      session: { id: 'wp2-sdk-retry' },
      initialMessages: pendingMessages(shell, 'retry'),
    })
    try {
      await query.getSettings()
      await expect(query.return(undefined)).rejects.toThrow(
        'Failed to finalize async hooks',
      )
      expect(shellCounts(shell).cleanups).toBe(0)
      await query.return(undefined)
      expect(shellCounts(shell).cleanups).toBe(1)
    } finally {
      await query.return(undefined).catch(() => {})
    }
  })
})
