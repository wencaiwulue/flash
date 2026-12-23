import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolUseContext } from '../src/Tool.ts'
import type { HookInput } from '../src/entrypoints/agentSdkTypes.ts'
import { all, toArray } from '../src/utils/generators.ts'
import {
  clearHookEventState,
  registerHookEventHandler,
  setAllHookEventsEnabled,
  type HookExecutionEvent,
} from '../src/utils/hooks/hookEvents.ts'

const home = mkdtempSync(join(tmpdir(), 'wp2-hook-isolation-'))
const pluginRoot = mkdtempSync(join(tmpdir(), 'wp2-plugin-root-'))
const originalHome = process.env.HOME
const originalConfigDir = process.env.CLAUDE_CONFIG_DIR
process.env.HOME = home
process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')

let executeUserPromptSubmitHooks: typeof import('../src/utils/hooks.ts').executeUserPromptSubmitHooks
let executeHooksOutsideREPL: typeof import('../src/utils/hooks.ts').executeHooksOutsideREPL
let executeStopHooks: typeof import('../src/utils/hooks.ts').executeStopHooks
let executeMessageDisplayHooks: typeof import('../src/utils/hooks.ts').executeMessageDisplayHooks
let addFunctionHook: typeof import('../src/utils/hooks/sessionHooks.ts').addFunctionHook
let getMatchingHooks: typeof import('../src/utils/hooks.ts').getMatchingHooks
let registerHookCallbacks: typeof import('../src/bootstrap/state.ts').registerHookCallbacks
let clearRegisteredHooks: typeof import('../src/bootstrap/state.ts').clearRegisteredHooks
let setIsInteractive: typeof import('../src/bootstrap/state.ts').setIsInteractive
let getDefaultAppState: typeof import('../src/state/AppStateStore.ts').getDefaultAppState
let getInMemoryErrors: typeof import('../src/utils/log.ts').getInMemoryErrors
let release: (() => void) | undefined
let hookEvents: HookExecutionEvent[] = []

beforeAll(async () => {
  Object.assign(globalThis, {
    MACRO: {
      VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
      VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
    },
  })
  ;({
    executeUserPromptSubmitHooks,
    executeHooksOutsideREPL,
    executeStopHooks,
    executeMessageDisplayHooks,
    getMatchingHooks,
  } = await import('../src/utils/hooks.ts'))
  ;({ addFunctionHook } = await import('../src/utils/hooks/sessionHooks.ts'))
  ;({ registerHookCallbacks, clearRegisteredHooks, setIsInteractive } = await import('../src/bootstrap/state.ts'))
  ;({ getDefaultAppState } = await import('../src/state/AppStateStore.ts'))
  ;({ getInMemoryErrors } = await import('../src/utils/log.ts'))
  setIsInteractive(false)
})

beforeEach(() => {
  clearRegisteredHooks()
  clearHookEventState()
  hookEvents = []
  setAllHookEventsEnabled(true)
  registerHookEventHandler(event => hookEvents.push(event))
  release = undefined
})

afterAll(() => {
  release?.()
  clearRegisteredHooks()
  clearHookEventState()
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  rmSync(home, { recursive: true, force: true })
  rmSync(pluginRoot, { recursive: true, force: true })
})

function context(abortController = new AbortController()): ToolUseContext {
  const appState = getDefaultAppState()
  return {
    abortController,
    getAppState: () => appState,
    setAppState: updater => Object.assign(appState, updater(appState)),
  } as unknown as ToolUseContext
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${path}`)
    await Bun.sleep(10)
  }
}

async function waitForCondition(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await Bun.sleep(5)
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

async function settleWithin<T>(
  promise: Promise<T>,
  timeoutMs = 250,
): Promise<
  | { status: 'resolved'; value: T }
  | { status: 'rejected'; error: unknown }
  | { status: 'timeout' }
> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.then(
        value => ({ status: 'resolved' as const, value }),
        error => ({ status: 'rejected' as const, error }),
      ),
      new Promise<{ status: 'timeout' }>(resolve => {
        timer = setTimeout(() => resolve({ status: 'timeout' }), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

describe('WP2-A execution isolation', () => {
  test('all closes every iterator and aborts the batch after rejection', async () => {
    const batch = new AbortController()
    let siblingClosed = false
    async function* failing(): AsyncGenerator<string, void> {
      yield 'first'
      throw new Error('scheduler failure')
    }
    async function* sibling(): AsyncGenerator<string, void> {
      try {
        yield 'sibling'
        yield 'sibling-must-not-complete'
      } finally {
        siblingClosed = true
      }
    }
    const iterator = all([failing(), sibling()], Infinity, batch)
    expect(await iterator.next()).toEqual({ done: false, value: 'first' })
    await expect(toArray(iterator)).rejects.toThrow('scheduler failure')
    expect(batch.signal.aborted).toBe(true)
    expect(siblingClosed).toBe(true)
  })

  test('all rejection does not wait behind a never-settling sibling next', async () => {
    const batch = new AbortController()
    let cooperativeClosed = false
    let stuckReturnRequested = false
    async function* failing(): AsyncGenerator<string, void> {
      yield 'first'
      throw new Error('pending-next scheduler failure')
    }
    async function* cooperative(): AsyncGenerator<string, void> {
      try {
        yield 'cooperative'
        await new Promise<void>(resolve => {
          batch.signal.addEventListener('abort', () => resolve(), { once: true })
        })
      } finally {
        cooperativeClosed = true
      }
    }
    async function* stuck(): AsyncGenerator<string, void> {
      yield 'stuck'
      await new Promise<void>(() => {})
    }
    const stuckGenerator = stuck()
    const originalReturn = stuckGenerator.return.bind(stuckGenerator)
    stuckGenerator.return = value => {
      stuckReturnRequested = true
      return originalReturn(value)
    }

    const iterator = all([failing(), cooperative(), stuckGenerator], Infinity, batch)
    expect(await iterator.next()).toEqual({ done: false, value: 'first' })
    const outcome = await settleWithin(toArray(iterator))
    expect(outcome.status).toBe('rejected')
    if (outcome.status === 'rejected') {
      expect(outcome.error).toEqual(new Error('pending-next scheduler failure'))
    }
    expect(batch.signal.aborted).toBe(true)
    expect(stuckReturnRequested).toBe(true)
    await waitForCondition(() => cooperativeClosed)
  })

  test('all handles a prefetched rejection that arrives after early return', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (error: unknown) => unhandled.push(error)
    process.on('unhandledRejection', onUnhandled)
    let rejectNext: ((error: Error) => void) | undefined
    async function* source(): AsyncGenerator<string, void> {
      yield 'one'
      await new Promise<void>((_resolve, reject) => {
        rejectNext = reject
      })
    }
    async function* sibling(): AsyncGenerator<string, void> {
      yield 'two'
      yield 'sibling-must-not-complete'
    }
    const iterator = all([source(), sibling()])
    try {
      expect((await iterator.next()).value).toBe('one')
      expect((await iterator.next()).value).toBe('two')
      expect(rejectNext).toBeDefined()
      const closeOutcome = await settleWithin(iterator.return(undefined))
      expect(closeOutcome.status).toBe('resolved')
      rejectNext?.(new Error('late-prefetch'))
      await Bun.sleep(25)
      expect(unhandled).toEqual([])
    } finally {
      rejectNext?.(new Error('late-prefetch-cleanup'))
      await iterator.return(undefined)
      await Bun.sleep(0)
      process.off('unhandledRejection', onUnhandled)
    }
  })

  test('all closes a yielded sibling on early return', async () => {
    let closed = false
    async function* one(): AsyncGenerator<string, void> {
      yield 'one'
    }
    async function* two(): AsyncGenerator<string, void> {
      try {
        yield 'two'
        yield 'two-again'
      } finally {
        closed = true
      }
    }
    const iterator = all([one(), two()], 2)
    await iterator.next()
    await iterator.return(undefined)
    expect(closed).toBe(true)
  })

  test('throwing and wrong-event callbacks are isolated without leaking secrets', async () => {
    const toolUseContext = context()
    release = registerHookCallbacks({
      UserPromptSubmit: [{
        hooks: [
          { type: 'callback', callback: async () => {
            throw new Error('SECRET_CALLBACK_MESSAGE')
          } },
          { type: 'callback', callback: async () => ({
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'allow',
            },
          }) },
          { type: 'callback', callback: async () => ({
            hookSpecificOutput: {
              hookEventName: 'UserPromptSubmit',
              additionalContext: 'GOOD_CALLBACK_CONTEXT',
            },
          }) },
        ],
      }],
    })

    const results = await toArray(executeUserPromptSubmitHooks(
      'prompt', 'default', toolUseContext,
    ))
    const serialized = JSON.stringify(results)
    expect(serialized).toContain('GOOD_CALLBACK_CONTEXT')
    expect(serialized).toContain('hook_error_during_execution')
    expect(serialized).not.toContain('SECRET_CALLBACK_MESSAGE')
    expect(results.some(result => result.additionalContexts?.includes('GOOD_CALLBACK_CONTEXT'))).toBe(true)
  })

  test('OutsideREPL callback diagnostics are bounded and secret-free', async () => {
    release = registerHookCallbacks({ UserPromptSubmit: [{ hooks: [{
      type: 'callback', callback: async () => {
        throw new Error('OUTSIDE_SECRET_' + 'x'.repeat(2_000))
      },
    }] }] })
    const results = await executeHooksOutsideREPL({
      hookInput: {
        session_id: 's', transcript_path: '/tmp/s.jsonl', cwd: '/tmp',
        hook_event_name: 'UserPromptSubmit', prompt: 'p',
        secret: 'INPUT_SECRET',
      } as unknown as HookInput,
      timeoutMs: 100,
      toolUseContext: context(),
    })
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ succeeded: false, blocked: false })
    expect(results[0]?.output).toBe('Callback failed for UserPromptSubmit')
    expect(results[0]!.output.length).toBeLessThan(160)
    expect(JSON.stringify(results)).not.toContain('OUTSIDE_SECRET')
    expect(JSON.stringify(results)).not.toContain('INPUT_SECRET')
    const response = hookEvents.find(event => event.type === 'response')
    expect(response).toMatchObject({
      outcome: 'error', output: 'Callback failed for UserPromptSubmit',
    })
    expect(response).not.toHaveProperty('exitCode')
    expect(JSON.stringify(response)).not.toContain('OUTSIDE_SECRET')
  })

  test('OutsideREPL success response preserves actual output without an exit code', async () => {
    release = registerHookCallbacks({ UserPromptSubmit: [{ hooks: [{
      type: 'callback', callback: async () => ({
        systemMessage: 'OUTSIDE_SUCCESS_OUTPUT',
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit', additionalContext: 'OUTSIDE_HSO',
        },
      }),
    }] }] })
    const results = await executeHooksOutsideREPL({
      hookInput: {
        session_id: 's', transcript_path: '/tmp/s.jsonl', cwd: '/tmp',
        hook_event_name: 'UserPromptSubmit', prompt: 'p',
      },
      timeoutMs: 100,
      toolUseContext: context(),
    })
    expect(results).toEqual([{
      command: 'callback', succeeded: true,
      output: 'OUTSIDE_SUCCESS_OUTPUT', blocked: false,
      systemMessage: 'OUTSIDE_SUCCESS_OUTPUT',
      blockingReason: undefined, watchPaths: undefined,
    }])
    expect(hookEvents.map(event => event.type)).toEqual(['started', 'response'])
    expect(hookEvents[1]).toMatchObject({
      type: 'response', output: 'OUTSIDE_SUCCESS_OUTPUT', outcome: 'success',
    })
    expect(hookEvents[1]).not.toHaveProperty('exitCode')
  })

  test.each(['parent-abort', 'timeout'] as const)(
    'OutsideREPL %s discards a normally returned late result',
    async mode => {
      const parent = new AbortController()
      let callbackSignal: AbortSignal | undefined
      release = registerHookCallbacks({ UserPromptSubmit: [{
        hooks: [{
          type: 'callback', timeout: mode === 'timeout' ? 0.02 : undefined,
          callback: async (_input, _id, signal) => {
            callbackSignal = signal
            if (!signal) throw new Error('Expected OutsideREPL callback signal')
            await new Promise<void>(resolve => {
              const timer = setTimeout(resolve, 5_000)
              signal.addEventListener('abort', () => {
                clearTimeout(timer)
                resolve()
              }, { once: true })
            })
            return {
              systemMessage: 'LATE_SYSTEM_MESSAGE',
              hookSpecificOutput: {
                hookEventName: 'UserPromptSubmit', additionalContext: 'LATE_HSO',
              },
            }
          },
        }],
      }] })
      const pending = executeHooksOutsideREPL({
        hookInput: {
          session_id: 's', transcript_path: '/tmp/s.jsonl', cwd: '/tmp',
          hook_event_name: 'UserPromptSubmit', prompt: 'p',
        },
        timeoutMs: 1_000,
        signal: parent.signal,
        toolUseContext: context(parent),
      })
      await waitForCondition(() => callbackSignal !== undefined)
      if (mode === 'parent-abort') parent.abort('outside-parent-abort')
      const results = await pending
      expect(callbackSignal?.aborted).toBe(true)
      expect(results).toEqual([{
        command: 'callback', succeeded: false,
        output: 'Hook cancelled', blocked: false, cancelled: true,
      }])
      expect(JSON.stringify(results)).not.toContain('LATE_SYSTEM_MESSAGE')
      expect(JSON.stringify(results)).not.toContain('LATE_HSO')
      const response = hookEvents.find(event => event.type === 'response')
      expect(response).toMatchObject({ outcome: 'cancelled', output: 'Hook cancelled' })
      expect(JSON.stringify(response)).not.toContain('LATE_HSO')
      expect(response).not.toHaveProperty('exitCode')
    },
  )

  test('downstream close aborts a pending function hook through the batch signal', async () => {
    const parent = new AbortController()
    const sessionId = 'wp2-function-batch'
    const toolUseContext = Object.assign(context(parent), {
      agentId: sessionId as ToolUseContext['agentId'],
    })
    let functionSignal: AbortSignal | undefined
    addFunctionHook(
      toolUseContext.setAppState,
      sessionId,
      'Stop',
      '',
      async (_messages, signal) => {
        functionSignal = signal
        await new Promise<void>(resolve => {
          if (!signal) {
            resolve()
            return
          }
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
        return true
      },
      'FUNCTION_BATCH_CANCEL',
    )
    release = registerHookCallbacks({
      Stop: [{ hooks: [{ type: 'callback', callback: async () => ({}) }] }],
    })
    const iterator = executeStopHooks(
      'default', parent.signal, 1_000, false, undefined, toolUseContext, [],
    )
    try {
      let next = await iterator.next()
      while (!next.done && next.value.message?.type === 'progress') {
        next = await iterator.next()
      }
      expect(next.done).toBe(false)
      await waitForCondition(() => functionSignal !== undefined)
      const closeOutcome = await settleWithin(iterator.return(undefined))
      expect(closeOutcome.status).toBe('resolved')
      expect(functionSignal?.aborted).toBe(true)
    } finally {
      parent.abort()
      await iterator.return(undefined)
    }
  })

  test('function discards a blocking result when aborted after callback resolution', async () => {
    const parent = new AbortController()
    const sessionId = 'wp2-function-post-await'
    const toolUseContext = Object.assign(context(parent), {
      agentId: sessionId as ToolUseContext['agentId'],
    })
    let resolveCallback: ((passed: boolean) => void) | undefined
    let started = false
    addFunctionHook(
      toolUseContext.setAppState,
      sessionId,
      'Stop',
      '',
      () => {
        started = true
        return new Promise<boolean>(resolve => {
          resolveCallback = resolve
        })
      },
      'LATE_FUNCTION_BLOCKING',
    )
    const iterator = executeStopHooks(
      'default', parent.signal, 1_000, false, undefined, toolUseContext, [],
    )
    try {
      const progress = await iterator.next()
      expect(progress.value.message?.type).toBe('progress')
      const pending = iterator.next()
      await waitForCondition(() => started)
      resolveCallback?.(false)
      queueMicrotask(() => parent.abort())
      const outcome = await settleWithin(pending)
      expect(outcome.status).toBe('resolved')
      if (outcome.status === 'resolved') {
        expect(outcome.value.done).toBe(true)
        expect(JSON.stringify(outcome.value)).not.toContain('LATE_FUNCTION_BLOCKING')
      }
    } finally {
      parent.abort()
      await iterator.return(undefined)
    }
  })

  test('function discards a rejection when aborted after callback rejection', async () => {
    const parent = new AbortController()
    const sessionId = 'wp2-function-post-await-rejection'
    const toolUseContext = Object.assign(context(parent), {
      agentId: sessionId as ToolUseContext['agentId'],
    })
    let rejectCallback: ((error: Error) => void) | undefined
    let started = false
    addFunctionHook(
      toolUseContext.setAppState,
      sessionId,
      'Stop',
      '',
      () => {
        started = true
        return new Promise<boolean>((_resolve, reject) => {
          rejectCallback = reject
        })
      },
      'LATE_FUNCTION_REJECTION',
    )
    const iterator = executeStopHooks(
      'default', parent.signal, 1_000, false, undefined, toolUseContext, [],
    )
    try {
      const progress = await iterator.next()
      expect(progress.value.message?.type).toBe('progress')
      const pending = iterator.next()
      await waitForCondition(() => started)
      rejectCallback?.(new Error('LATE_FUNCTION_REJECTION_SECRET'))
      // Land after the callback chain's rejection handler, but before await resumes.
      queueMicrotask(() => queueMicrotask(() => parent.abort()))
      const outcome = await settleWithin(pending)
      expect(outcome.status).toBe('resolved')
      if (outcome.status === 'resolved') {
        expect(outcome.value.done).toBe(true)
        expect(JSON.stringify(outcome.value)).not.toContain('non_blocking_error')
        expect(JSON.stringify(outcome.value)).not.toContain('LATE_FUNCTION_REJECTION')
      }
    } finally {
      parent.abort()
      await iterator.return(undefined)
    }
  })

  test('function throw diagnostics are fixed, bounded, and secret-free', async () => {
    const errorReportingKeys = [
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_FOUNDRY',
      'DISABLE_ERROR_REPORTING',
      'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
    ] as const
    const previousErrorReporting = errorReportingKeys.map(key => [key, process.env[key]] as const)
    for (const key of errorReportingKeys) delete process.env[key]
    const previousErrorCount = getInMemoryErrors().length
    try {
      const sessionId = 'wp2-function-throw'
      const toolUseContext = Object.assign(context(), {
        agentId: sessionId as ToolUseContext['agentId'],
      })
      addFunctionHook(
        toolUseContext.setAppState,
        sessionId,
        'Stop',
        '',
        async () => {
          throw new Error('FUNCTION_SECRET_' + 'x'.repeat(2_000))
        },
        'safe function validation error',
      )
      const results = await toArray(executeStopHooks(
        'default', undefined, 1_000, false, undefined, toolUseContext, [],
      ))
      const serialized = JSON.stringify(results)
      expect(serialized).toContain('Function failed for Stop')
      expect(serialized).not.toContain('FUNCTION_SECRET')
      expect(serialized.length).toBeLessThan(1_500)

      const diagnostics = getInMemoryErrors().slice(previousErrorCount)
      const serializedDiagnostics = JSON.stringify(diagnostics)
      expect(serializedDiagnostics).not.toContain('FUNCTION_SECRET')
      expect(diagnostics[0]?.error.split('\n')[0]).toBe('Error: Function failed for Stop')
      expect(serializedDiagnostics.length).toBeLessThan(1_500)
    } finally {
      for (const [key, value] of previousErrorReporting) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  test('a bad callback cannot reject the batch and parent abort reaps a real command', async () => {
    const abortController = new AbortController()
    const toolUseContext = context(abortController)
    const started = join(home, 'command-started')
    const stopped = join(home, 'command-stopped')
    const command = `printf started > '${started}'; trap "printf stopped > '${stopped}'; exit 0" TERM INT; sleep 30 & wait $!`
    release = registerHookCallbacks({
      UserPromptSubmit: [{
        pluginRoot,
        pluginName: 'wp2-isolation',
        pluginId: 'wp2-isolation@local',
        hooks: [
          { type: 'callback', callback: async () => { throw new Error('bad callback') } },
          { type: 'command', command },
        ],
      }],
    })

    const iterator = executeUserPromptSubmitHooks('prompt', 'default', toolUseContext)
    let observedCallbackFailure = false
    try {
      while (!observedCallbackFailure) {
        const next = await iterator.next()
        expect(next.done).toBe(false)
        if (JSON.stringify(next.value).includes('hook_error_during_execution')) {
          observedCallbackFailure = true
        }
      }
      await waitForFile(started)
      abortController.abort()
      const remaining: import('../src/utils/hooks.ts').AggregatedHookResult[] = []
      while (true) {
        const next = await iterator.next()
        if (next.done) break
        remaining.push(next.value)
      }
      expect(JSON.stringify(remaining)).not.toContain('bad callback')
      await waitForFile(stopped)
      expect(readFileSync(stopped, 'utf8')).toBe('stopped')
    } finally {
      abortController.abort()
      await iterator.return(undefined)
    }
  })

  test('command abort SIGKILLs a TERM-ignoring descendant and settles execution', async () => {
    if (process.platform === 'win32') return
    const abortController = new AbortController()
    const toolUseContext = context(abortController)
    const started = join(home, 'fallback-command-started')
    const stopped = join(home, 'fallback-command-stopped')
    const descendantPidPath = join(home, 'fallback-descendant-pid')
    const command = `trap "printf stopped > '${stopped}'; exit 0" TERM INT; sh -c 'trap "" TERM; printf "%s" "$$" > "${descendantPidPath}"; exec sleep 30' & child=$!; printf started > '${started}'; wait $child`
    release = registerHookCallbacks({
      UserPromptSubmit: [{
        pluginRoot,
        pluginName: 'wp2-isolation',
        pluginId: 'wp2-isolation@local',
        hooks: [{ type: 'command', command }],
      }],
    })
    const iterator = executeUserPromptSubmitHooks('prompt', 'default', toolUseContext)
    let descendantPid: number | undefined
    try {
      const progress = await iterator.next()
      expect(progress.value.message?.type).toBe('progress')
      const pending = iterator.next()
      await waitForFile(started)
      await waitForFile(descendantPidPath)
      descendantPid = Number(readFileSync(descendantPidPath, 'utf8'))
      expect(Number.isInteger(descendantPid)).toBe(true)
      abortController.abort()
      const outcome = await settleWithin(pending, 1_500)
      expect(outcome.status).toBe('resolved')
      await waitForFile(stopped)
      expect(readFileSync(stopped, 'utf8')).toBe('stopped')
      await waitForCondition(() => !isProcessAlive(descendantPid!))
    } finally {
      abortController.abort()
      if (descendantPid && isProcessAlive(descendantPid)) {
        process.kill(descendantPid, 'SIGKILL')
      }
      await iterator.return(undefined)
    }
  })

  for (const mode of ['schema', 'malformed'] as const) {
    test(`OutsideREPL HTTP ${mode} diagnostics are fixed, bounded, and secret-free`, async () => {
      const secret = `OUTSIDE_HTTP_${mode}_SECRET_` + 'x'.repeat(2_000)
      const server = Bun.serve({
        port: 0,
        fetch: () => new Response(
          mode === 'schema'
            ? JSON.stringify({ continue: 1, secret })
            : `{"systemMessage":"${secret}"`,
          { headers: { 'content-type': 'application/json' } },
        ),
      })
      const expectedDiagnostic = 'Invalid hook output: expected JSON matching the hook output schema'
      try {
        release = registerHookCallbacks({
          UserPromptSubmit: [{ hooks: [{
            type: 'http', url: `http://127.0.0.1:${server.port}`,
          }] }],
        })
        const results = await executeHooksOutsideREPL({
          hookInput: {
            session_id: 's', transcript_path: '/tmp/s.jsonl', cwd: '/tmp',
            hook_event_name: 'UserPromptSubmit', prompt: 'p',
          },
          timeoutMs: 1_000,
          toolUseContext: context(),
        })
        expect(results).toEqual([{
          command: `http://127.0.0.1:${server.port}`,
          succeeded: false,
          output: expectedDiagnostic,
          blocked: false,
        }])
        const response = hookEvents.find(event => event.type === 'response')
        expect(response).toMatchObject({
          outcome: 'error',
          output: expectedDiagnostic,
          stdout: '',
          stderr: expectedDiagnostic,
        })
        const exposed = JSON.stringify({ results, response })
        expect(exposed.length).toBeLessThan(1_000)
        expect(exposed).not.toContain(secret)
        expect(exposed).not.toContain('Hook JSON output validation failed')
        expect(exposed).not.toContain('Expected schema')
        expect(exposed).not.toContain('parsing failed')
      } finally {
        server.stop(true)
      }
    })
  }

  for (const hookType of ['command', 'http'] as const) {
    for (const mode of ['schema', 'malformed'] as const) {
      test(`generator ${hookType} ${mode} diagnostics are fixed, bounded, and secret-free`, async () => {
        const secret = `GENERATOR_${hookType}_${mode}_SECRET_` + 'x'.repeat(2_000)
        const previousSecret = process.env.WP2_GENERATOR_SECRET
        process.env.WP2_GENERATOR_SECRET = secret
        const server = hookType === 'http'
          ? Bun.serve({
              port: 0,
              fetch: () => new Response(
                mode === 'schema'
                  ? JSON.stringify({ continue: 1, secret })
                  : `{"systemMessage":"${secret}"`,
                { headers: { 'content-type': 'application/json' } },
              ),
            })
          : undefined
        const expectedDiagnostic = 'Invalid hook output: expected JSON matching the hook output schema'
        try {
          release = registerHookCallbacks({
            UserPromptSubmit: [{ hooks: [hookType === 'command'
              ? {
                  type: 'command',
                  command: mode === 'schema'
                    ? `cat >/dev/null; printf '{"continue":1,"secret":"%s"}\\n' "$WP2_GENERATOR_SECRET"`
                    : `cat >/dev/null; printf '{"systemMessage":"%s"\\n' "$WP2_GENERATOR_SECRET"`,
                }
              : { type: 'http', url: `http://127.0.0.1:${server!.port}` },
            ] }],
          })
          const results = await toArray(executeUserPromptSubmitHooks(
            'invalid generator output', 'default', context(),
          ))
          const errorResult = results.find(result =>
            JSON.stringify(result).includes('hook_non_blocking_error'),
          )
          expect(errorResult).toBeDefined()
          const response = hookEvents.find(event => event.type === 'response')
          expect(response).toMatchObject({
            outcome: 'error',
            output: expectedDiagnostic,
            stdout: '',
            stderr: expectedDiagnostic,
          })
          expect(JSON.stringify(response).length).toBeLessThan(500)
          expect(errorResult?.message).toMatchObject({
            attachment: {
              type: 'hook_non_blocking_error',
              stdout: '',
              stderr: expectedDiagnostic,
            },
          })
          const exposed = JSON.stringify({ results, response })
          expect(exposed).not.toContain(secret)
          expect(exposed).not.toContain('Hook JSON output validation failed')
          expect(exposed).not.toContain('Expected schema')
          expect(exposed).not.toContain('parsing failed')
        } finally {
          release?.()
          server?.stop(true)
          if (previousSecret === undefined) delete process.env.WP2_GENERATOR_SECRET
          else process.env.WP2_GENERATOR_SECRET = previousSecret
        }
      })
    }
  }

  test('generator unknown-event diagnostics are fixed, bounded, and secret-free', async () => {
    const unknownEvent = 'UNKNOWN_SECRET_' + 'x'.repeat(2_000)
    const results = await toArray(executeMessageDisplayHooks({
      hook_event_name: unknownEvent,
    } as unknown as Parameters<typeof executeMessageDisplayHooks>[0]))
    const serialized = JSON.stringify(results)
    expect(results).toHaveLength(1)
    expect(serialized).toContain('Unsupported hook event')
    expect(serialized).not.toContain('UNKNOWN_SECRET')
    expect(serialized.length).toBeLessThan(600)
  })

  test('unknown events do not execute and matching errors are not silent no-ops', async () => {
    const unknownEvent = 'UNKNOWN_SECRET_' + 'x'.repeat(2_000)
    const secretInput = {
      session_id: 's', transcript_path: '/tmp/t', cwd: '/tmp',
      hook_event_name: unknownEvent, secret: 'DO_NOT_LEAK',
    } as unknown as HookInput
    const results = await executeHooksOutsideREPL({
      hookInput: secretInput,
      timeoutMs: 100,
      toolUseContext: context(),
    })
    expect(results).toEqual([{
      command: 'unknown',
      succeeded: false,
      output: 'Unsupported hook event',
      blocked: false,
    }])
    expect(JSON.stringify(results)).not.toContain('UNKNOWN_SECRET')
    expect(JSON.stringify(results)).not.toContain('DO_NOT_LEAK')
    expect(JSON.stringify(results).length).toBeLessThan(200)
    await expect(getMatchingHooks(
      undefined, 's', 'PreToolUse', null as unknown as HookInput,
    )).rejects.toThrow('Failed to match hooks for PreToolUse')
  })
})
