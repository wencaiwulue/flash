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
let getMatchingHooks: typeof import('../src/utils/hooks.ts').getMatchingHooks
let registerHookCallbacks: typeof import('../src/bootstrap/state.ts').registerHookCallbacks
let clearRegisteredHooks: typeof import('../src/bootstrap/state.ts').clearRegisteredHooks
let setIsInteractive: typeof import('../src/bootstrap/state.ts').setIsInteractive
let getDefaultAppState: typeof import('../src/state/AppStateStore.ts').getDefaultAppState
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
    getMatchingHooks,
  } = await import('../src/utils/hooks.ts'))
  ;({ registerHookCallbacks, clearRegisteredHooks, setIsInteractive } = await import('../src/bootstrap/state.ts'))
  ;({ getDefaultAppState } = await import('../src/state/AppStateStore.ts'))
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
        output: 'Hook cancelled', blocked: false,
      }])
      expect(JSON.stringify(results)).not.toContain('LATE_SYSTEM_MESSAGE')
      expect(JSON.stringify(results)).not.toContain('LATE_HSO')
      const response = hookEvents.find(event => event.type === 'response')
      expect(response).toMatchObject({ outcome: 'cancelled', output: 'Hook cancelled' })
      expect(JSON.stringify(response)).not.toContain('LATE_HSO')
      expect(response).not.toHaveProperty('exitCode')
    },
  )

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

  test('unknown events do not execute and matching errors are not silent no-ops', async () => {
    const secretInput = {
      session_id: 's', transcript_path: '/tmp/t', cwd: '/tmp',
      hook_event_name: 'UnknownHook', secret: 'DO_NOT_LEAK',
    } as unknown as HookInput
    const results = await executeHooksOutsideREPL({
      hookInput: secretInput,
      timeoutMs: 100,
      toolUseContext: context(),
    })
    expect(results).toEqual([{
      command: 'UnknownHook',
      succeeded: false,
      output: 'Unsupported hook event: UnknownHook',
      blocked: false,
    }])
    expect(JSON.stringify(results)).not.toContain('DO_NOT_LEAK')
    await expect(getMatchingHooks(
      undefined, 's', 'PreToolUse', null as unknown as HookInput,
    )).rejects.toThrow('Failed to match hooks for PreToolUse')
  })
})
