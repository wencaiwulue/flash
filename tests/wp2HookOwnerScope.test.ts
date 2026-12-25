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
  clearHookEventState,
  registerHookEventHandler,
  setAllHookEventsEnabled,
  startHookProgressInterval,
  type HookExecutionEvent,
} from '../src/utils/hooks/hookEvents.ts'
import {
  getHookOwnerContext,
  setHookOwnerContext,
  setHookOwnerPromptId,
} from '../src/utils/hooks/hookOwnerContext.ts'
import { createBaseHookInput } from '../src/utils/hooks.ts'
import { getPromptId, setPromptId } from '../src/bootstrap/state.ts'
import {
  finalizeQueryScope,
  getQueryScopeCacheKey,
  runWithParentSnapshot,
} from '../src/utils/sdkQueryScope.ts'
import { HookInputSchema } from '../src/entrypoints/sdk/coreSchemas.ts'
import { createSdkQuery } from '../src/utils/sdkQuery.ts'
import { withTimeout } from '../src/utils/sleep.ts'

const sdkHome = mkdtempSync(join(tmpdir(), 'wp2-sdk-owner-'))
const owners = new Set<object>()

afterEach(() => {
  clearAllAsyncHooks()
  clearHookEventState()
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

function register(
  shell: ShellCommand,
  processId: string,
  timeout?: number,
  hookId = `hook-${processId}`,
): void {
  registerPendingAsyncHook({
    processId,
    hookId,
    asyncResponse: { async: true, ...(timeout === undefined ? {} : { asyncTimeout: timeout }) },
    hookName: 'UserPromptSubmit:Callback',
    hookEvent: 'UserPromptSubmit',
    command: 'fake-shell',
    shellCommand: shell,
  })
}

function controlledShell(finalStdout: string) {
  let status: 'running' | 'completed' | 'killed' = 'running'
  let stdout = finalStdout
  let kills = 0
  let cleanups = 0
  let reads = 0
  let markProgressStarted!: () => void
  const progressStarted = new Promise<void>(resolve => {
    markProgressStarted = resolve
  })
  let releaseProgress!: (stdout: string) => void
  const firstRead = new Promise<string>(resolve => {
    releaseProgress = resolve
  })
  const shell = {
    get status() {
      return status
    },
    result: Promise.resolve({ code: 0, stdout: '', stderr: '' }),
    taskOutput: {
      async getStdout() {
        reads++
        if (reads === 1) {
          markProgressStarted()
          return firstRead
        }
        return stdout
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
  } as unknown as ShellCommand
  return {
    shell,
    progressStarted,
    releaseProgress,
    get reads() {
      return reads
    },
    complete(output: string) {
      stdout = output
      status = 'completed'
    },
  }
}

function gatedFinalReadShell(stdout: string) {
  let status: 'running' | 'completed' | 'killed' = 'completed'
  let kills = 0
  let cleanups = 0
  let reads = 0
  let markFinalReadStarted!: () => void
  const finalReadStarted = new Promise<void>(resolve => {
    markFinalReadStarted = resolve
  })
  let finalReadPending = false
  let markTerminalStarted!: () => void
  const terminalStarted = new Promise<void>(resolve => {
    markTerminalStarted = resolve
  })
  let resolveFinalRead!: (value: string) => void
  let rejectFinalRead!: (error: Error) => void
  const finalRead = new Promise<string>((resolve, reject) => {
    resolveFinalRead = resolve
    rejectFinalRead = reject
  })
  const shell = {
    get status() {
      return status
    },
    get result() {
      if (finalReadPending) markTerminalStarted()
      return Promise.resolve({ code: 0, stdout: '', stderr: '' })
    },
    taskOutput: {
      getStdout() {
        reads++
        if (reads === 3) {
          finalReadPending = true
          markFinalReadStarted()
          return finalRead
        }
        return Promise.resolve(stdout)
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
  } as unknown as ShellCommand
  return {
    shell,
    finalReadStarted,
    terminalStarted,
    succeedFinalRead() {
      resolveFinalRead(stdout)
    },
    failFinalRead() {
      rejectFinalRead(new Error('transient finalization stdout failure'))
    },
    get reads() {
      return reads
    },
  }
}

function trackHookProgressIntervals() {
  const originalSetInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  const active = new Set<ReturnType<typeof setInterval>>()
  let created = 0
  globalThis.setInterval = ((callback: () => void, ms: number, ...args: unknown[]) => {
    const isHookProgress = new Error().stack?.includes('startHookProgressInterval')
    const interval = originalSetInterval(callback, ms, ...args)
    if (isHookProgress) {
      created++
      active.add(interval)
    }
    return interval
  }) as typeof setInterval
  globalThis.clearInterval = ((interval: ReturnType<typeof setInterval>) => {
    active.delete(interval)
    return originalClearInterval(interval)
  }) as typeof clearInterval
  return {
    active,
    get created() {
      return created
    },
    restore() {
      globalThis.setInterval = originalSetInterval
      globalThis.clearInterval = originalClearInterval
    },
  }
}

function pendingMessages(
  shell: ShellCommand,
  processId: string,
  onRegistered?: () => void,
  hookId?: string,
): never {
  return {
    then(onFulfilled: (messages: never[]) => unknown) {
      register(shell, processId, undefined, hookId)
      onRegistered?.()
      return onFulfilled([])
    },
  } as never
}

function failingPendingMessages(
  shell: ShellCommand,
  error: Error,
  options: {
    processId?: string
    hookId?: string
    beforeFailure?: Promise<void>
    onRegistered?: () => void
  } = {},
): never {
  return {
    then(
      _onFulfilled: (messages: never[]) => unknown,
      onRejected: (error: Error) => unknown,
    ) {
      register(shell, options.processId ?? 'setup-failure', undefined, options.hookId)
      options.onRegistered?.()
      if (options.beforeFailure) {
        void options.beforeFailure.then(() => onRejected(error))
        return
      }
      throw error
    },
  } as never
}

function sdkOptions() {
  return {
    tools: [],
    cwd: sdkHome,
    persistSession: false,
    includeHookEvents: true,
    settingSources: [],    env: {
      ANTHROPIC_API_KEY: 'offline-test-placeholder',
      CLAUDE_CONFIG_DIR: join(sdkHome, '.claude'),
    },
  } as const
}

async function waitForCondition(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await Bun.sleep(5)
  }
}

async function drainQuery(
  query: ReturnType<typeof createSdkQuery>,
  events: HookExecutionEvent[],
  terminate?: () => void | Promise<void>,
): Promise<void> {
  let next = query.next()
  await terminate?.()
  for (let reads = 0; reads < 8; reads++) {
    const result = await next
    if (result.done) return
    const message = result.value
    if (message.type === 'system' && message.subtype === 'hook_response') {
      events.push({
        type: 'response',
        hookId: message.hook_id,
        hookName: message.hook_name,
        hookEvent: message.hook_event,
        output: message.output,
        stdout: message.stdout,
        stderr: message.stderr,
        ...(message.exit_code === undefined ? {} : { exitCode: message.exit_code }),
        outcome: message.outcome,
      })
    }
    next = query.next()
  }
  throw new Error('Query did not finish within 8 reads')
}

describe('WP2-A hook owner scope', () => {
  test('progress read rejection is contained while another owner keeps emitting', async () => {
    const events: HookExecutionEvent[] = []
    const unhandled: unknown[] = []
    const onUnhandled = (error: unknown) => unhandled.push(error)
    process.on('unhandledRejection', onUnhandled)
    setAllHookEventsEnabled(true)
    registerHookEventHandler(event => events.push(event))
    let failedReads = 0
    const stopFailed = startHookProgressInterval({
      hookId: 'hook-a',
      hookName: 'owner-a',
      hookEvent: 'UserPromptSubmit',
      intervalMs: 2,
      getOutput: async () => {
        failedReads++
        throw new Error('owner-a-progress-read')
      },
    })
    const stopHealthy = startHookProgressInterval({
      hookId: 'hook-b',
      hookName: 'owner-b',
      hookEvent: 'UserPromptSubmit',
      intervalMs: 2,
      getOutput: async () => ({
        stdout: 'owner-b-progress',
        stderr: '',
        output: 'owner-b-progress',
      }),
    })
    try {
      await waitForCondition(
        () =>
          failedReads >= 3 &&
          events.some(
            event => event.type === 'progress' && event.hookId === 'hook-b',
          ),
      )
      await Bun.sleep(20)
      expect(unhandled).toEqual([])
      expect(
        events.some(
          event => event.type === 'progress' && event.hookId === 'hook-b',
        ),
      ).toBe(true)
    } finally {
      stopFailed()
      stopHealthy()
      process.off('unhandledRejection', onUnhandled)
    }
  })

  test('stop detaches an in-flight progress read before its late resolution', async () => {
    const events: HookExecutionEvent[] = []
    setAllHookEventsEnabled(true)
    registerHookEventHandler(event => events.push(event))
    let markReadStarted!: () => void
    const readStarted = new Promise<void>(resolve => {
      markReadStarted = resolve
    })
    let resolveRead!: (output: {
      stdout: string
      stderr: string
      output: string
    }) => void
    let reads = 0
    const stop = startHookProgressInterval({
      hookId: 'hook-a',
      hookName: 'owner-a',
      hookEvent: 'UserPromptSubmit',
      intervalMs: 2,
      getOutput: () => {
        reads++
        markReadStarted()
        return new Promise(resolve => {
          resolveRead = resolve
        })
      },
    })
    await readStarted
    stop()
    resolveRead({
      stdout: 'owner-a-late',
      stderr: '',
      output: 'owner-a-late',
    })
    await Bun.sleep(20)
    expect(reads).toBe(1)
    expect(events).toEqual([])
  })

  test('stop returns with a never-settling read detached from delivery', async () => {
    const events: HookExecutionEvent[] = []
    setAllHookEventsEnabled(true)
    registerHookEventHandler(event => events.push(event))
    let markReadStarted!: () => void
    const readStarted = new Promise<void>(resolve => {
      markReadStarted = resolve
    })
    let reads = 0
    const stop = startHookProgressInterval({
      hookId: 'hook-a',
      hookName: 'owner-a',
      hookEvent: 'UserPromptSubmit',
      intervalMs: 2,
      getOutput: () => {
        reads++
        markReadStarted()
        return new Promise(() => {})
      },
    })
    await readStarted
    stop()
    await Bun.sleep(20)
    expect(reads).toBe(1)
    expect(events).toEqual([])
  })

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

  test.each([
    { name: 'killed', status: 'killed' as const, stdout: '', outcome: 'cancelled', kills: 0 },
    { name: 'empty completed', status: 'completed' as const, stdout: '', outcome: 'success', kills: 0 },
    { name: 'timeout', status: 'running' as const, stdout: 'partial', outcome: 'cancelled', kills: 1 },
    { name: 'normal completed', status: 'completed' as const, stdout: '{"systemMessage":"ASYNC_DONE"}\n', outcome: 'success', kills: 0 },
  ])('polling $name cleans up once and emits exactly one terminal response', async scenario => {
    const shell = fakeShell({ status: scenario.status, stdout: scenario.stdout })
    const events: HookExecutionEvent[] = []
    setAllHookEventsEnabled(true)
    registerHookEventHandler(event => events.push(event))
    register(shell, scenario.name, scenario.name === 'timeout' ? 1 : undefined)
    if (scenario.name === 'timeout') {
      getPendingAsyncHooks()[0]!.startTime = Date.now() - 10
    }

    const responses = await withTimeout(
      checkForAsyncHookResponses(),
      500,
      `${scenario.name} polling did not terminate`,
    )
    if (scenario.name === 'normal completed') {
      expect(responses).toHaveLength(1)
      expect(responses[0]?.response.systemMessage).toBe('ASYNC_DONE')
    }
    expect(shellCounts(shell)).toEqual({ kills: scenario.kills, cleanups: 1 })
    expect(getPendingAsyncHooks()).toEqual([])
    expect(events.filter(event => event.type === 'response')).toEqual([
      expect.objectContaining({
        hookId: `hook-${scenario.name}`,
        outcome: scenario.outcome,
      }),
    ])

    expect(await checkForAsyncHookResponses()).toEqual([])
    expect(shellCounts(shell).cleanups).toBe(1)
    expect(events.filter(event => event.type === 'response')).toHaveLength(1)
  })

  test.each([
    { name: 'killed', status: 'killed' as const, stdout: '', outcome: 'cancelled', kills: 0 },
    { name: 'empty', status: 'completed' as const, stdout: '', outcome: 'success', kills: 0 },
    { name: 'timeout', status: 'running' as const, stdout: 'partial', outcome: 'cancelled', kills: 1 },
    { name: 'completed', status: 'completed' as const, stdout: '{"systemMessage":"CONCURRENT_ASYNC_DONE"}\n', outcome: 'success', kills: 0 },
  ])('overlapping poll and finalize share the $name terminal cleanup and response', async scenario => {
    const shell = fakeShell({ status: scenario.status, stdout: scenario.stdout })
    const events: HookExecutionEvent[] = []
    setAllHookEventsEnabled(true)
    registerHookEventHandler(event => events.push(event))
    register(shell, `concurrent-${scenario.name}`, scenario.name === 'timeout' ? 1 : undefined)
    if (scenario.name === 'timeout') {
      getPendingAsyncHooks()[0]!.startTime = Date.now() - 10
    }

    const [responses] = await withTimeout(
      Promise.all([
        checkForAsyncHookResponses(),
        finalizePendingAsyncHooks(),
      ]),
      500,
      `${scenario.name} overlapping finalization did not terminate`,
    )
    if (scenario.name === 'completed') {
      expect(responses).toHaveLength(1)
      expect(responses[0]?.response.systemMessage).toBe('CONCURRENT_ASYNC_DONE')
    } else {
      expect(responses).toEqual([])
    }
    expect(shellCounts(shell)).toEqual({ kills: scenario.kills, cleanups: 1 })
    expect(getPendingAsyncHooks()).toEqual([])
    expect(events.filter(event => event.type === 'response')).toEqual([
      expect.objectContaining({
        hookId: `hook-concurrent-${scenario.name}`,
        outcome: scenario.outcome,
      }),
    ])

    await finalizePendingAsyncHooks()
    expect(await checkForAsyncHookResponses()).toEqual([])
    expect(shellCounts(shell).cleanups).toBe(1)
    expect(events.filter(event => event.type === 'response')).toHaveLength(1)
  })

  test('completed poll retries a transient finalization read failure with normal JSON', async () => {
    const controlled = gatedFinalReadShell(
      '{"systemMessage":"RETRY_NORMAL_JSON"}\n',
    )
    const events: HookExecutionEvent[] = []
    setAllHookEventsEnabled(true)
    registerHookEventHandler(event => events.push(event))
    register(controlled.shell, 'poll-retry-normal-json')

    const firstPoll = checkForAsyncHookResponses()
    await controlled.finalReadStarted
    controlled.failFinalRead()
    await expect(firstPoll).resolves.toEqual([])
    expect(controlled.reads).toBe(3)
    expect(getPendingAsyncHooks()).toHaveLength(1)
    expect(getPendingAsyncHooks()[0]?.responseAttachmentSent).toBe(false)
    expect(shellCounts(controlled.shell)).toEqual({ kills: 0, cleanups: 0 })
    expect(events.filter(event => event.type === 'response')).toEqual([])

    const responses = await checkForAsyncHookResponses()
    expect(responses).toHaveLength(1)
    expect(responses[0]?.response.systemMessage).toBe('RETRY_NORMAL_JSON')
    expect(shellCounts(controlled.shell)).toEqual({ kills: 0, cleanups: 1 })
    expect(getPendingAsyncHooks()).toEqual([])
    expect(events.filter(event => event.type === 'response')).toHaveLength(1)
  })

  test('overlapping polls claim one completed payload without early removal', async () => {
    const controlled = gatedFinalReadShell(
      '{"systemMessage":"ONE_POLL_DELIVERY"}\n',
    )
    const events: HookExecutionEvent[] = []
    setAllHookEventsEnabled(true)
    registerHookEventHandler(event => events.push(event))
    register(controlled.shell, 'overlapping-polls')

    const firstPoll = checkForAsyncHookResponses()
    await controlled.finalReadStarted
    let secondSettled = false
    const secondPoll = checkForAsyncHookResponses().then(responses => {
      secondSettled = true
      return responses
    })
    await Bun.sleep(10)
    const secondSettledBeforeRelease = secondSettled
    const pendingBeforeRelease = getPendingAsyncHooks().length
    controlled.succeedFinalRead()

    const [firstResponses, secondResponses] = await Promise.all([
      firstPoll,
      secondPoll,
    ])
    expect(secondSettledBeforeRelease).toBe(true)
    expect(pendingBeforeRelease).toBe(1)
    expect(firstResponses).toHaveLength(1)
    expect(firstResponses[0]?.response.systemMessage).toBe('ONE_POLL_DELIVERY')
    expect(secondResponses).toEqual([])
    expect(shellCounts(controlled.shell)).toEqual({ kills: 0, cleanups: 1 })
    expect(getPendingAsyncHooks()).toEqual([])
    expect(events.filter(event => event.type === 'response')).toHaveLength(1)
  })

  test('poll retries a failed finalization shared with finalize', async () => {
    const controlled = gatedFinalReadShell(
      '{"systemMessage":"FINALIZE_RETRY_JSON"}\n',
    )
    const events: HookExecutionEvent[] = []
    setAllHookEventsEnabled(true)
    registerHookEventHandler(event => events.push(event))
    register(controlled.shell, 'poll-finalize-retry')

    const firstPoll = checkForAsyncHookResponses()
    await controlled.finalReadStarted
    const terminal = finalizePendingAsyncHooks()
    await controlled.terminalStarted
    controlled.failFinalRead()
    const terminalExpectation = expect(terminal).rejects.toThrow(
      'Failed to finalize async hooks',
    )
    await expect(firstPoll).resolves.toEqual([])
    await terminalExpectation
    expect(getPendingAsyncHooks()).toHaveLength(1)
    expect(getPendingAsyncHooks()[0]?.responseAttachmentSent).toBe(false)
    expect(shellCounts(controlled.shell)).toEqual({ kills: 0, cleanups: 0 })
    expect(events.filter(event => event.type === 'response')).toEqual([])

    const responses = await checkForAsyncHookResponses()
    expect(responses).toHaveLength(1)
    expect(responses[0]?.response.systemMessage).toBe('FINALIZE_RETRY_JSON')
    expect(shellCounts(controlled.shell)).toEqual({ kills: 0, cleanups: 1 })
    expect(getPendingAsyncHooks()).toEqual([])
    expect(events.filter(event => event.type === 'response')).toHaveLength(1)
  })

  test.each(['return', 'close', 'abort'] as const)(
    'poll retries a failed finalization shared with SDK %s',
    async terminal => {
      const controlled = gatedFinalReadShell(
        `{"systemMessage":"${terminal.toUpperCase()}_RETRY_JSON"}\n`,
      )
      const events: HookExecutionEvent[] = []
      const abortController = new AbortController()
      let ownerId = 0
      let startPoll!: () => void
      let startRetry!: () => void
      const pollTrigger = new Promise<void>(resolve => {
        startPoll = resolve
      })
      const retryTrigger = new Promise<void>(resolve => {
        startRetry = resolve
      })
      let poll!: ReturnType<typeof checkForAsyncHookResponses>
      let retry!: ReturnType<typeof checkForAsyncHookResponses>
      setAllHookEventsEnabled(true)
      registerHookEventHandler(event => events.push(event))
      const query = createSdkQuery({
        prompt: (async function* () {})(),
        options: { ...sdkOptions(), abortController },
        session: { id: `wp2-sdk-poll-retry-${terminal}` },
        initialMessages: pendingMessages(
          controlled.shell,
          `poll-${terminal}-retry`,
          () => {
            ownerId = getQueryScopeCacheKey()
            registerHookEventHandler(event => events.push(event))
            poll = pollTrigger.then(() => checkForAsyncHookResponses())
            retry = retryTrigger.then(() => {
              // Terminal cleanup disables owner events; observe the retry explicitly.
              setAllHookEventsEnabled(true)
              registerHookEventHandler(event => events.push(event))
              return checkForAsyncHookResponses()
            })
          },
        ),
      })
      try {
        await query.getSettings()
        startPoll()
        await controlled.finalReadStarted
        let terminalResult: Promise<unknown>
        if (terminal === 'return') {
          terminalResult = query.return(undefined)
        } else if (terminal === 'close') {
          terminalResult = query.close('wp2 poll retry close')
        } else {
          terminalResult = drainQuery(query, events, () => {
            abortController.abort('wp2 poll retry abort')
          })
        }
        await controlled.terminalStarted
        controlled.failFinalRead()
        const terminalExpectation = expect(terminalResult).rejects.toThrow(
          'Failed to finalize async hooks',
        )
        await expect(poll).resolves.toEqual([])
        await terminalExpectation
        expect(getPendingAsyncHooks(ownerId)).toHaveLength(1)
        expect(getPendingAsyncHooks(ownerId)[0]?.responseAttachmentSent).toBe(
          false,
        )
        expect(shellCounts(controlled.shell)).toEqual({
          kills: 0,
          cleanups: 0,
        })
        expect(events.filter(event => event.type === 'response')).toEqual([])

        startRetry()
        const responses = await retry
        expect(responses).toHaveLength(1)
        expect(responses[0]?.response.systemMessage).toBe(
          `${terminal.toUpperCase()}_RETRY_JSON`,
        )
        expect(shellCounts(controlled.shell)).toEqual({
          kills: 0,
          cleanups: 1,
        })
        expect(getPendingAsyncHooks(ownerId)).toEqual([])
        expect(events.filter(event => event.type === 'response')).toHaveLength(1)
      } finally {
        controlled.succeedFinalRead()
        await query.return(undefined).catch(() => {})
      }
    },
  )

  test('polling a completed hook with a pending result still finalizes once', async () => {
    const shell = fakeShell({ status: 'completed', stdout: 'terminal output' })
    shell.result = new Promise(() => {})
    const events: HookExecutionEvent[] = []
    setAllHookEventsEnabled(true)
    registerHookEventHandler(event => events.push(event))
    register(shell, 'poll-completed-pending-result')

    await expect(
      withTimeout(
        checkForAsyncHookResponses(),
        500,
        'polling waited for a completed result forever',
      ),
    ).resolves.toHaveLength(1)
    expect(shellCounts(shell)).toEqual({ kills: 0, cleanups: 1 })
    expect(getPendingAsyncHooks()).toEqual([])
    expect(events.filter(event => event.type === 'response')).toEqual([
      expect.objectContaining({
        hookId: 'hook-poll-completed-pending-result',
        outcome: 'error',
        exitCode: 1,
      }),
    ])

    expect(await checkForAsyncHookResponses()).toEqual([])
    expect(shellCounts(shell).cleanups).toBe(1)
    expect(events.filter(event => event.type === 'response')).toHaveLength(1)
  })

  test('completed result and stdout waits are bounded without repeating peer cleanup or responses', async () => {
    const stuck = fakeShell({ status: 'completed', stdout: 'stuck' })
    stuck.result = new Promise(() => {})
    const healthy = fakeShell({ status: 'completed', stdout: 'healthy' })
    const events: HookExecutionEvent[] = []
    setAllHookEventsEnabled(true)
    registerHookEventHandler(event => events.push(event))
    register(stuck, 'completed-pending-result')
    register(healthy, 'completed-healthy-peer')

    await expect(
      withTimeout(
        finalizePendingAsyncHooks(),
        500,
        'completed result wait was not bounded',
      ),
    ).resolves.toBeUndefined()
    expect(shellCounts(stuck)).toEqual({ kills: 0, cleanups: 1 })
    expect(shellCounts(healthy)).toEqual({ kills: 0, cleanups: 1 })
    expect(getPendingAsyncHooks()).toEqual([])
    expect(events.filter(event => event.type === 'response')).toHaveLength(2)
    expect(events.filter(event => event.type === 'response')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          hookId: 'hook-completed-pending-result',
          outcome: 'error',
          exitCode: 1,
        }),
        expect.objectContaining({
          hookId: 'hook-completed-healthy-peer',
          outcome: 'success',
          exitCode: 0,
        }),
      ]),
    )

    await finalizePendingAsyncHooks()
    expect(shellCounts(stuck).cleanups).toBe(1)
    expect(shellCounts(healthy).cleanups).toBe(1)
    expect(events.filter(event => event.type === 'response')).toHaveLength(2)
  })

  test('completed result success still bounds a never-settling stdout read', async () => {
    const shell = fakeShell({ status: 'completed' })
    shell.taskOutput.getStdout = () => new Promise<string>(() => {})
    const events: HookExecutionEvent[] = []
    setAllHookEventsEnabled(true)
    registerHookEventHandler(event => events.push(event))
    register(shell, 'completed-pending-stdout')

    await expect(
      withTimeout(
        finalizePendingAsyncHooks(),
        250,
        'completed stdout wait was not bounded',
      ),
    ).resolves.toBeUndefined()
    expect(shellCounts(shell)).toEqual({ kills: 0, cleanups: 1 })
    expect(getPendingAsyncHooks()).toEqual([])
    expect(events.filter(event => event.type === 'response')).toEqual([
      expect.objectContaining({
        hookId: 'hook-completed-pending-stdout',
        outcome: 'success',
        stdout: '',
      }),
    ])
  })

  test('finalize bounds a never-settling stdout read and still emits cancelled', async () => {
    const shell = fakeShell()
    shell.taskOutput.getStdout = () => new Promise<string>(() => {})
    const events: HookExecutionEvent[] = []
    const unhandled: unknown[] = []
    const onUnhandled = (error: unknown) => unhandled.push(error)
    const intervals = trackHookProgressIntervals()
    process.on('unhandledRejection', onUnhandled)
    setAllHookEventsEnabled(true)
    registerHookEventHandler(event => events.push(event))
    try {
      register(shell, 'never-settling-stdout')
      await expect(
        withTimeout(
          finalizePendingAsyncHooks(),
          250,
          'finalize waited for never-settling stdout',
        ),
      ).resolves.toBeUndefined()
      expect(shellCounts(shell)).toEqual({ kills: 1, cleanups: 1 })
      expect(getPendingAsyncHooks()).toEqual([])
      expect(intervals.active.size).toBe(0)
      expect(events).toEqual([
        expect.objectContaining({
          type: 'response',
          hookId: 'hook-never-settling-stdout',
          outcome: 'cancelled',
          stdout: '',
        }),
      ])
      await Bun.sleep(20)
      expect(unhandled).toEqual([])
    } finally {
      intervals.restore()
      process.off('unhandledRejection', onUnhandled)
    }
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

  test('real SDK A/B normal exhaustion keeps pending progress and responses owner-local', async () => {
    const processId = 'shared-normal-exhaustion'
    const sessionA = 'wp2-sdk-a-normal-exhaustion'
    const sessionB = 'wp2-sdk-b-normal-exhaustion'
    const hookIdA = 'hook-a-normal-exhaustion'
    const hookIdB = 'hook-b-normal-exhaustion'
    const markerA = 'FINAL_A_NORMAL_EXHAUSTION'
    const markerB = 'FINAL_B_NORMAL_EXHAUSTION'
    const shellA = controlledShell(markerA)
    const shellB = controlledShell('')
    const events: HookExecutionEvent[] = []
    const unhandled: unknown[] = []
    const onUnhandled = (error: unknown) => unhandled.push(error)
    const unhandledListenersBefore = process.listenerCount('unhandledRejection')
    process.on('unhandledRejection', onUnhandled)
    setAllHookEventsEnabled(true)
    registerHookEventHandler(event => events.push(event))
    const intervals = trackHookProgressIntervals()
    let inputA: ReturnType<typeof createBaseHookInput> | undefined
    let inputB: ReturnType<typeof createBaseHookInput> | undefined
    let responseInputB: ReturnType<typeof createBaseHookInput> | undefined
    let ownerIdA = 0
    let ownerIdB = 0
    let responseOwnerIdB = 0
    let registeredA: ReturnType<typeof getPendingAsyncHooks>[number] | undefined
    let registeredB: ReturnType<typeof getPendingAsyncHooks>[number] | undefined
    let startBPoll!: () => void
    const bPoll = new Promise<void>(resolve => {
      startBPoll = resolve
    })
    let responsesB!: ReturnType<typeof checkForAsyncHookResponses>
    const queryA = createSdkQuery({
      prompt: (async function* () {})(),
      options: sdkOptions(),
      session: { id: sessionA },
      initialMessages: pendingMessages(
        shellA.shell,
        processId,
        () => {
          inputA = createBaseHookInput()
          ownerIdA = getQueryScopeCacheKey()
          registeredA = getPendingAsyncHooks()[0]
        },
        hookIdA,
      ),
    })
    const queryB = createSdkQuery({
      prompt: (async function* () {})(),
      options: sdkOptions(),
      session: { id: sessionB },
      initialMessages: pendingMessages(
        shellB.shell,
        processId,
        () => {
          inputB = createBaseHookInput()
          ownerIdB = getQueryScopeCacheKey()
          registeredB = getPendingAsyncHooks()[0]
          responsesB = bPoll.then(() => {
            responseInputB = createBaseHookInput()
            responseOwnerIdB = getQueryScopeCacheKey()
            return checkForAsyncHookResponses()
          })
        },
        hookIdB,
      ),
    })
    try {
      await queryA.getSettings()
      await queryB.getSettings()
      await Promise.all([shellA.progressStarted, shellB.progressStarted])
      expect(intervals.created).toBe(2)
      expect(intervals.active.size).toBe(2)
      expect(inputA).toMatchObject({ session_id: sessionA, cwd: sdkHome })
      expect(inputB).toMatchObject({ session_id: sessionB, cwd: sdkHome })
      expect(registeredA).toMatchObject({
        processId,
        hookId: hookIdA,
        shellCommand: shellA.shell,
      })
      expect(registeredB).toMatchObject({
        processId,
        hookId: hookIdB,
        shellCommand: shellB.shell,
      })

      const readsBBeforeExhaustion = shellB.reads
      await drainQuery(queryA, events)
      expect(getPendingAsyncHooks(ownerIdA)).toEqual([])
      expect(getPendingAsyncHooks(ownerIdB)).toHaveLength(1)
      expect(shellCounts(shellA.shell)).toEqual({ kills: 1, cleanups: 1 })
      expect(shellCounts(shellB.shell)).toEqual({ kills: 0, cleanups: 0 })
      expect(shellB.reads).toBe(readsBBeforeExhaustion)
      expect(intervals.active.size).toBe(1)
      expect(events.filter(event => event.type === 'response')).toEqual([
        expect.objectContaining({
          hookId: hookIdA,
          output: markerA,
          outcome: 'cancelled',
        }),
      ])

      shellA.releaseProgress('LATE_PROGRESS_A_NORMAL_EXHAUSTION')
      await Bun.sleep(10)
      expect(
        events.some(
          event => event.type === 'progress' && event.hookId === hookIdA,
        ),
      ).toBe(false)

      shellB.complete(`{"systemMessage":"${markerB}"}\n`)
      startBPoll()
      const responses = await responsesB
      expect(responseOwnerIdB).toBe(ownerIdB)
      expect(responseInputB).toMatchObject({ session_id: sessionB, cwd: sdkHome })
      expect(responses).toHaveLength(1)
      expect(responses[0]).toMatchObject({
        processId,
        hookName: 'UserPromptSubmit:Callback',
        hookEvent: 'UserPromptSubmit',
        response: { systemMessage: markerB },
        stdout: `{"systemMessage":"${markerB}"}\n`,
      })
      expect(getPendingAsyncHooks(ownerIdB)).toEqual([])
      expect(shellCounts(shellB.shell)).toEqual({ kills: 0, cleanups: 1 })
      expect(intervals.active.size).toBe(0)
      await drainQuery(queryB, events)

      shellB.releaseProgress('LATE_PROGRESS_B_NORMAL_EXHAUSTION')
      await Bun.sleep(10)
      expect(events.filter(event => event.type === 'progress')).toEqual([])
      expect(events.filter(event => event.type === 'response')).toEqual([
        expect.objectContaining({
          hookId: hookIdA,
          output: markerA,
          outcome: 'cancelled',
        }),
        expect.objectContaining({
          hookId: hookIdB,
          output: responses[0]!.stdout,
          outcome: 'success',
        }),
      ])
      expect(unhandled).toEqual([])
    } finally {
      shellA.releaseProgress('CLEANUP_A_NORMAL_EXHAUSTION')
      shellB.releaseProgress('CLEANUP_B_NORMAL_EXHAUSTION')
      await queryB.return(undefined).catch(() => {})
      await queryA.return(undefined).catch(() => {})
      intervals.restore()
      process.off('unhandledRejection', onUnhandled)
    }
    expect(process.listenerCount('unhandledRejection')).toBe(
      unhandledListenersBefore,
    )
  })

  test.each(['initialization failure', 'return', 'close', 'abort'] as const)(
    'real SDK A/B %s keeps pending progress and responses owner-local',
    async terminal => {
      const processId = `shared-${terminal.replaceAll(' ', '-')}`
      const sessionA = `wp2-sdk-a-${terminal.replaceAll(' ', '-')}`
      const sessionB = `wp2-sdk-b-${terminal.replaceAll(' ', '-')}`
      const hookIdA = `hook-a-${terminal.replaceAll(' ', '-')}`
      const hookIdB = `hook-b-${terminal.replaceAll(' ', '-')}`
      const markerA = `FINAL_A_${terminal}`
      const markerB = `FINAL_B_${terminal}`
      const shellA = controlledShell(markerA)
      const shellB = controlledShell('')
      const events: HookExecutionEvent[] = []
      const unhandled: unknown[] = []
      const onUnhandled = (error: unknown) => unhandled.push(error)
      const unhandledListenersBefore = process.listenerCount('unhandledRejection')
      process.on('unhandledRejection', onUnhandled)
      setAllHookEventsEnabled(true)
      registerHookEventHandler(event => events.push(event))
      const intervals = trackHookProgressIntervals()
      const abortController = new AbortController()
      const setupError = new Error(`wp2 setup failure: ${terminal}`)
      let inputA: ReturnType<typeof createBaseHookInput> | undefined
      let inputB: ReturnType<typeof createBaseHookInput> | undefined
      let ownerIdA = 0
      let ownerIdB = 0
      let registeredA: ReturnType<typeof getPendingAsyncHooks>[number] | undefined
      let registeredB: ReturnType<typeof getPendingAsyncHooks>[number] | undefined
      let startBPoll!: () => void
      const bPoll = new Promise<void>(resolve => {
        startBPoll = resolve
      })
      let responsesB!: ReturnType<typeof checkForAsyncHookResponses>
      const initialMessagesA =
        terminal === 'initialization failure'
          ? failingPendingMessages(shellA.shell, setupError, {
              processId,
              hookId: hookIdA,
              beforeFailure: shellA.progressStarted,
              onRegistered: () => {
                inputA = createBaseHookInput()
                ownerIdA = getQueryScopeCacheKey()
                registeredA = getPendingAsyncHooks()[0]
                registerHookEventHandler(event => events.push(event))
              },
            })
          : pendingMessages(
              shellA.shell,
              processId,
              () => {
                inputA = createBaseHookInput()
                ownerIdA = getQueryScopeCacheKey()
                registeredA = getPendingAsyncHooks()[0]
              },
              hookIdA,
            )
      const queryA = createSdkQuery({
        prompt: (async function* () {})(),
        options:
          terminal === 'abort'
            ? { ...sdkOptions(), abortController }
            : sdkOptions(),
        session: { id: sessionA },
        initialMessages: initialMessagesA,
      })
      const queryB = createSdkQuery({
        prompt: (async function* () {})(),
        options: sdkOptions(),
        session: { id: sessionB },
        initialMessages: pendingMessages(
          shellB.shell,
          processId,
          () => {
            inputB = createBaseHookInput()
            ownerIdB = getQueryScopeCacheKey()
            registeredB = getPendingAsyncHooks()[0]
            responsesB = bPoll.then(() => checkForAsyncHookResponses())
          },
          hookIdB,
        ),
      })
      try {
        await queryB.getSettings()
        if (terminal === 'initialization failure') {
          const nextA = queryA.next()
          await shellA.progressStarted
          await expect(nextA).rejects.toBe(setupError)
        } else {
          await queryA.getSettings()
        }
        await Promise.all([shellA.progressStarted, shellB.progressStarted])
        expect(intervals.created).toBe(2)
        expect(intervals.active.size).toBe(
          terminal === 'initialization failure' ? 1 : 2,
        )
        expect(inputA).toMatchObject({ session_id: sessionA, cwd: sdkHome })
        expect(inputB).toMatchObject({ session_id: sessionB, cwd: sdkHome })
        expect(registeredA).toMatchObject({
          processId,
          hookId: hookIdA,
          shellCommand: shellA.shell,
        })
        expect(registeredB).toMatchObject({
          processId,
          hookId: hookIdB,
          shellCommand: shellB.shell,
        })

        const readsBBeforeTerminal = shellB.reads
        await drainQuery(queryA, events, async () => {
          if (terminal === 'return') await queryA.return(undefined)
          if (terminal === 'close') await queryA.close('wp2 test close')
          if (terminal === 'abort') abortController.abort('wp2 test abort')
        })

        expect(getPendingAsyncHooks(ownerIdA)).toEqual([])
        expect(getPendingAsyncHooks(ownerIdB)).toHaveLength(1)
        expect(shellCounts(shellA.shell)).toEqual({ kills: 1, cleanups: 1 })
        expect(shellCounts(shellB.shell)).toEqual({ kills: 0, cleanups: 0 })
        expect(shellB.reads).toBe(readsBBeforeTerminal)
        expect(intervals.active.size).toBe(1)
        expect(events.filter(event => event.type === 'response')).toEqual([
          expect.objectContaining({
            hookId: hookIdA,
            output: markerA,
            outcome: 'cancelled',
          }),
        ])

        shellA.releaseProgress(`LATE_PROGRESS_A_${terminal}`)
        await Bun.sleep(10)
        expect(
          events.some(
            event => event.type === 'progress' && event.hookId === hookIdA,
          ),
        ).toBe(false)

        shellB.complete(`{"systemMessage":"${markerB}"}\n`)
        startBPoll()
        const responses = await responsesB
        expect(responses).toHaveLength(1)
        expect(responses[0]).toMatchObject({
          processId,
          response: { systemMessage: markerB },
          stdout: `{"systemMessage":"${markerB}"}\n`,
        })
        expect(getPendingAsyncHooks(ownerIdB)).toEqual([])
        expect(shellCounts(shellB.shell)).toEqual({ kills: 0, cleanups: 1 })
        expect(intervals.active.size).toBe(0)
        await drainQuery(queryB, events)

        shellB.releaseProgress(`LATE_PROGRESS_B_${terminal}`)
        await Bun.sleep(10)
        expect(events.filter(event => event.type === 'progress')).toEqual([])
        expect(events.filter(event => event.type === 'response')).toEqual([
          expect.objectContaining({ hookId: hookIdA, output: markerA }),
          expect.objectContaining({ hookId: hookIdB, output: responses[0]!.stdout }),
        ])
        expect(unhandled).toEqual([])
      } finally {
        shellA.releaseProgress(`CLEANUP_A_${terminal}`)
        shellB.releaseProgress(`CLEANUP_B_${terminal}`)
        await queryB.return(undefined).catch(() => {})
        await queryA.return(undefined).catch(() => {})
        intervals.restore()
        process.off('unhandledRejection', onUnhandled)
      }
      expect(process.listenerCount('unhandledRejection')).toBe(
        unhandledListenersBefore,
      )
    },
  )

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
