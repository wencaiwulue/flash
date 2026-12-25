import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import type { SDKUserMessage } from '../src/entrypoints/sdk/coreTypes.ts'
import type { AppState } from '../src/state/AppState.ts'
import type { ToolUseContext } from '../src/Tool.ts'
import type { AttachmentMessage } from '../src/types/message.ts'
import type { ShellCommand } from '../src/utils/ShellCommand.ts'
Object.assign(globalThis, { MACRO: {
  VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
  VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
} })
const { armSessionEndHooks, pollLateSessionStartResponses, runSessionEndHooksOnce } = await import('../src/utils/sessionStart.ts')
const { UserMessageChannel } = await import('../src/utils/sdkQuery.ts')
const { getAttachmentMessages } = await import('../src/utils/attachments.ts')
const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
const { createFileStateCacheWithSizeLimit } = await import('../src/utils/fileStateCache.ts')
const { EXIT_REASONS: publicExitReasons } = await import('../src/entrypoints/sdk/coreTypes.ts')
const { EXIT_REASONS: schemaExitReasons } = await import('../src/entrypoints/sdk/coreSchemas.ts')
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
function attachmentContext(): ToolUseContext {
  const appState = getDefaultAppState()
  return {
    options: {
      commands: [], debug: false, mainLoopModel: 'test-model', tools: [], verbose: false,
      thinkingConfig: { type: 'disabled' }, mcpClients: [], mcpResources: {},
      isNonInteractiveSession: false, agentDefinitions: { activeAgents: [] },
    },
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(),
    getAppState: () => appState,
    setAppState: (updater: (previous: AppState) => AppState) => {
      Object.assign(appState, updater(appState))
    },
    messages: [],
  } as unknown as ToolUseContext
}
function registerLateSessionStart(initialUserMessage: string): void {
  const response = { hookSpecificOutput: {
    hookEventName: 'SessionStart', initialUserMessage,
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
}
async function collectAsyncHookAttachments(
  querySource: 'repl_main_thread' | 'sdk',
  options?: { excludeHookEvent?: 'SessionStart' },
): Promise<AttachmentMessage[]> {
  const messages: AttachmentMessage[] = []
  for await (const message of getAttachmentMessages(
    null, attachmentContext(), null, [], [], querySource, options,
  )) {
    if (message.attachment.type === 'async_hook_response') messages.push(message)
  }
  return messages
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

  test('non-cooperative executor cannot outwait the budget or reject unhandled later', async () => {
    process.env.CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS = '40'
    let calls = 0
    let rejectCallback: ((error: Error) => void) | undefined
    registerHookCallbacks({ SessionEnd: [{ hooks: [{
      type: 'callback', callback: async () => {
        calls++
        await new Promise<void>((_resolve, reject) => { rejectCallback = reject })
        return {}
      },
    }] }] })
    armSessionEndHooks(true)
    const outcome = await Promise.race([
      runSessionEndHooksOnce('other').then(() => 'settled'),
      Bun.sleep(300).then(() => 'timeout'),
    ])
    expect(outcome).toBe('settled')
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      rejectCallback?.(new Error('late-session-end-rejection'))
      await Bun.sleep(20)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    expect(unhandled).toEqual([])
    await runSessionEndHooksOnce('other')
    expect(calls).toBe(1)
  })

  test('generic attachment polling leaves SessionStart for the dedicated late consumer', async () => {
    registerLateSessionStart('LATE_FROM_DEDICATED_POLL')
    expect(await collectAsyncHookAttachments('sdk', { excludeHookEvent: 'SessionStart' })).toEqual([])
    expect(await checkForAsyncHookResponses({ excludeHookEvent: 'SessionStart' })).toEqual([])
    expect(getPendingAsyncHooks().map(hook => hook.hookEvent)).toEqual(['SessionStart'])
    expect((await pollLateSessionStartResponses()).initialUserMessage).toBe('LATE_FROM_DEDICATED_POLL')
    expect(await collectAsyncHookAttachments('sdk')).toEqual([])
  })

  test('REPL generic consumer delivers SessionStart once without a dedicated poll', async () => {
    registerLateSessionStart('LATE_FROM_GENERIC_REPL')
    const messages = await collectAsyncHookAttachments('repl_main_thread')
    expect(messages).toHaveLength(1)
    expect(messages[0]?.attachment).toMatchObject({
      type: 'async_hook_response', hookEvent: 'SessionStart',
      response: { hookSpecificOutput: {
        hookEventName: 'SessionStart', initialUserMessage: 'LATE_FROM_GENERIC_REPL',
      } },
    })
    expect(getPendingAsyncHooks()).toEqual([])
    expect((await pollLateSessionStartResponses()).messages).toEqual([])
  })

  test('public exit reasons match the schema', () => {
    expect(publicExitReasons).toEqual(schemaExitReasons)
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
