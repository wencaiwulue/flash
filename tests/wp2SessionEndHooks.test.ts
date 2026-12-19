import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import type { SDKUserMessage } from '../src/entrypoints/sdk/coreTypes.ts'
import type { ShellCommand } from '../src/utils/ShellCommand.ts'
Object.assign(globalThis, { MACRO: {
  VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
  VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
} })
const { armSessionEndHooks, pollLateSessionStartResponses, runSessionEndHooksOnce } = await import('../src/utils/sessionStart.ts')
const { UserMessageChannel } = await import('../src/utils/sdkQuery.ts')
const { clearRegisteredHooks, registerHookCallbacks } = await import('../src/bootstrap/state.ts')
const {
  checkForAsyncHookResponses,
  clearAllAsyncHooks,
  getPendingAsyncHooks,
  registerPendingAsyncHook,
} = await import('../src/utils/hooks/AsyncHookRegistry.ts')

beforeEach(() => clearRegisteredHooks())
afterEach(() => {
  clearRegisteredHooks()
  clearAllAsyncHooks()
  delete process.env.CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS
})
function user(text: string): SDKUserMessage {
  return {
    type: 'user', message: { role: 'user', content: text },
    parent_tool_use_id: null, session_id: '', uuid: randomUUID(),
  }
}

describe('WP2-B SessionEnd lease and channel', () => {
  test('unarmed does not fire; armed and retry share one Promise', async () => {
    let calls = 0
    registerHookCallbacks({ SessionEnd: [{ hooks: [{
      type: 'callback', callback: async () => { calls++; return {} },
    }] }] })
    await runSessionEndHooksOnce('other')
    expect(calls).toBe(0)
    armSessionEndHooks(true)
    const first = runSessionEndHooksOnce('other')
    const retry = runSessionEndHooksOnce('other')
    expect(first).toBe(retry)
    await Promise.all([first, retry])
    expect(calls).toBe(1)
  })

  test('aborted turn signal is not cleanup signal and total budget is bounded', async () => {
    process.env.CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS = '40'
    const turn = new AbortController()
    turn.abort('turn-aborted')
    let cleanupSignal: AbortSignal | undefined
    registerHookCallbacks({ SessionEnd: [{ hooks: [{
      type: 'callback', callback: async (_input, _id, signal) => {
        cleanupSignal = signal
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 5_000)
          signal?.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
        })
        return {}
      },
    }] }] })
    armSessionEndHooks(true)
    const started = Date.now()
    await runSessionEndHooksOnce('other', { signal: turn.signal })
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(cleanupSignal).toBeDefined()
    expect(cleanupSignal).not.toBe(turn.signal)
  })

  test('generic attachment polling leaves SessionStart for the dedicated late consumer', async () => {
    const response = { hookSpecificOutput: {
      hookEventName: 'SessionStart', initialUserMessage: 'LATE_FROM_DEDICATED_POLL',
    } }
    const shellCommand = {
      status: 'completed',
      result: Promise.resolve({ code: 0, stdout: '', stderr: '' }),
      taskOutput: { getStdout: async () => `${JSON.stringify(response)}\n`, getStderr: () => '' },
      kill() {}, cleanup() {},
    } as unknown as ShellCommand
    registerPendingAsyncHook({
      processId: 'late-session-start', hookId: 'late-session-start-hook',
      asyncResponse: { async: true }, hookName: 'SessionStart:Callback',
      hookEvent: 'SessionStart', command: 'completed-test-hook', shellCommand,
    })
    expect(await checkForAsyncHookResponses({ excludeHookEvent: 'SessionStart' })).toEqual([])
    expect(getPendingAsyncHooks().map(hook => hook.hookEvent)).toEqual(['SessionStart'])
    expect((await pollLateSessionStartResponses()).initialUserMessage).toBe('LATE_FROM_DEDICATED_POLL')
  })

  test('initial precedes explicit, late is independent and explicit object is not copied', async () => {
    const channel = new UserMessageChannel()
    const explicit = user('EXPLICIT')
    channel.push(explicit)
    channel.close()
    channel.prependInternal(user('INITIAL'))
    const iterator = channel.iterate()
    expect((await iterator.next()).value.message.content).toBe('INITIAL')
    expect((await iterator.next()).value).toBe(explicit)
    channel.retainInternal()
    const pendingLate = iterator.next()
    const late = user('LATE')
    channel.pushInternal(late)
    expect((await pendingLate).value).toBe(late)
    channel.sealInternal()
    expect((await iterator.next()).done).toBe(true)
    expect(explicit.message.content).toBe('EXPLICIT')
  })
})
