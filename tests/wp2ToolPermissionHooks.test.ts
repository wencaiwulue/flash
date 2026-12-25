import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { Tool, ToolUseContext } from '../src/Tool.ts'
import type { AssistantMessage } from '../src/types/message.ts'
import type { PermissionDecision } from '../src/types/permissions.ts'
import type { Options } from '../src/entrypoints/sdk/runtimeTypes.ts'
import { registerHookCallbacks, clearRegisteredHooks, setIsInteractive } from '../src/bootstrap/state.ts'
import { getDefaultAppState } from '../src/state/AppStateStore.ts'
import { hasPermissionsToUseTool } from '../src/utils/permissions/permissions.ts'
import { runPermissionDeniedHooksForDecision } from '../src/services/tools/toolExecution.ts'
import { createSdkHarness, type SdkHarness } from './integration/support/sdk.ts'

const TIMEOUT = 25_000
let harness: SdkHarness | undefined
let release: (() => void) | undefined

beforeEach(() => setIsInteractive(false))
afterEach(async () => {
  release?.()
  release = undefined
  clearRegisteredHooks()
  await harness?.cleanup()
  harness = undefined
})

async function missing(path: string): Promise<void> {
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
}

function requests(h: SdkHarness) {
  return h.mock.requests.filter(request => request.path === '/v1/messages')
}

function permissionContext(): {
  context: ToolUseContext
  appState: ReturnType<typeof getDefaultAppState>
} {
  const appState = getDefaultAppState()
  Object.assign(appState.toolPermissionContext, {
    mode: 'default',
    shouldAvoidPermissionPrompts: true,
  })
  const context = {
    abortController: new AbortController(),
    getAppState: () => appState,
    setAppState: (updater: (previous: typeof appState) => typeof appState) => {
      Object.assign(appState, updater(appState))
    },
  } as unknown as ToolUseContext
  return { context, appState }
}

const askTool = {
  name: 'Bash',
  async checkPermissions() {
    return { behavior: 'ask' as const, message: 'offline permission required' }
  },
} as unknown as Tool

describe('WP2-A real tool and permission consumers', () => {
  test('settings deny wins over PreToolUse allow and no file is written', async () => {
    harness = await createSdkHarness({
      projectSettings: { permissions: { deny: ['Bash(*)'] } },
    })
    const h = harness
    const output = join(h.sandbox.project, 'rule-denied.txt')
    h.mock.enqueue(
      { type: 'tool_use', id: 'wp2-rule-deny', name: 'Bash', input: {
        command: `printf bad > '${output}'`, description: 'rule denial',
      } },
      { type: 'text', text: 'RULE_DENY_DONE' },
    )
    const query = h.track(h.sdk.query({
      prompt: 'attempt the denied command',
      options: {
        ...h.baseOptions, tools: ['Bash'], persistSession: false,
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [async () => ({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse', permissionDecision: 'allow',
            permissionDecisionReason: 'hook must not override rule deny',
          },
        })] }] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    await missing(output)
    expect(requests(h)).toHaveLength(2)
    const second = JSON.stringify(requests(h)[1]?.body)
    expect(second).toContain('wp2-rule-deny')
    expect(second).toContain('"is_error":true')
  }, TIMEOUT)

  test.each([
    { content: [{ type: 'text' as const, text: 'UPDATED_CONTENT' }], isError: true },
    { content: [], isError: false },
  ])('PostToolUse applies a complete MCP replacement (isError=$isError)', async ({
    content, isError,
  }) => {
    harness = await createSdkHarness()
    const h = harness
    const server = h.sdk.createSdkMcpServer({
      name: 'mock',
      version: '1.0.0',
      tools: [h.sdk.tool(
        'echo',
        'Return original output and metadata',
        { text: z.string() },
        async () => ({
          content: [{ type: 'text', text: 'ORIGINAL_MCP_OUTPUT' }],
          structuredContent: { marker: 'ORIGINAL_STRUCTURED' },
          _meta: { marker: 'ORIGINAL_META' },
        }),
      )],
    })
    h.mock.enqueue(
      { type: 'tool_use', id: 'wp2-post-mcp', name: 'mcp__mock__echo', input: { text: 'input' } },
      { type: 'text', text: 'POST_MCP_DONE' },
    )
    const query = h.track(h.sdk.query({
      prompt: 'call MCP',
      options: {
        ...h.baseOptions, tools: [], allowedTools: ['mcp__mock__echo'],
        mcpServers: { mock: server }, persistSession: false,
        hooks: { PostToolUse: [{ matcher: 'mcp__mock__echo', hooks: [async () => ({
          hookSpecificOutput: {
            hookEventName: 'PostToolUse',
            additionalContext: 'POST_CONTEXT_NEXT_REQUEST',
            updatedMCPToolOutput: {
              content,
              structuredContent: { marker: 'UPDATED_STRUCTURED' },
              isError,
              _meta: { marker: 'UPDATED_META' },
            },
          },
        })] }] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    expect(requests(h)).toHaveLength(2)
    const second = JSON.stringify(requests(h)[1]?.body)
    expect(second).toContain('POST_CONTEXT_NEXT_REQUEST')
    expect(second).toContain('UPDATED_STRUCTURED')
    expect(second).not.toContain('ORIGINAL_MCP_OUTPUT')
    expect(second).not.toContain('ORIGINAL_STRUCTURED')
    if (isError) expect(second).toContain('"is_error":true')
    else expect(second).not.toContain('completed with no output')
    const sdkMessages = JSON.stringify(result.messages)
    expect(sdkMessages).toContain('UPDATED_META')
    expect(sdkMessages).not.toContain('ORIGINAL_META')
  }, TIMEOUT)

  test('PostToolUse timeout and abort discard late output at the real consumer', async () => {
    for (const mode of ['timeout', 'abort'] as const) {
      await harness?.cleanup()
      harness = await createSdkHarness()
      const h = harness
      const parent = new AbortController()
      let postSignal: AbortSignal | undefined
      h.mock.enqueue(
        { type: 'tool_use', id: `post-${mode}`, name: 'Bash', input: {
          command: 'printf ORIGINAL_POST_OUTPUT', description: 'post cancel guard',
        } },
        ...(mode === 'timeout' ? [{ type: 'text' as const, text: 'POST_TIMEOUT_DONE' }] : []),
      )
      const query = h.track(h.sdk.query({
        prompt: `post ${mode}`,
        options: {
          ...h.baseOptions, tools: ['Bash'], allowedTools: ['Bash'],
          persistSession: false, abortController: parent,
          hooks: { PostToolUse: [{
            matcher: 'Bash', timeout: mode === 'timeout' ? 0.02 : undefined,
            hooks: [async (_input, _id, { signal }) => {
              postSignal = signal
              await new Promise<void>(resolve => {
                const timer = setTimeout(resolve, 5_000)
                signal.addEventListener('abort', () => {
                  clearTimeout(timer)
                  resolve()
                }, { once: true })
              })
              return { hookSpecificOutput: {
                hookEventName: 'PostToolUse', additionalContext: 'LATE_POST_CONTEXT',
              } }
            }],
          }] },
        },
      }))
      const pending = h.collect(query)
      await h.waitFor(() => postSignal !== undefined)
      if (mode === 'abort') parent.abort('post-parent-abort')
      const result = await pending
      expect(postSignal?.aborted).toBe(true)
      expect(JSON.stringify(result.messages)).not.toContain('LATE_POST_CONTEXT')
      if (mode === 'timeout') {
        expect(result.error).toBeUndefined()
        expect(requests(h)).toHaveLength(2)
        const second = JSON.stringify(requests(h)[1]?.body)
        expect(second).toContain('ORIGINAL_POST_OUTPUT')
        expect(second).not.toContain('LATE_POST_CONTEXT')
      } else {
        expect(requests(h)).toHaveLength(1)
        expect(JSON.stringify(requests(h))).not.toContain('LATE_POST_CONTEXT')
      }
    }
  }, TIMEOUT)

  test('PostToolUseFailure preserves the shell error and injects context', async () => {
    harness = await createSdkHarness()
    const h = harness
    let observed: Record<string, unknown> | undefined
    h.mock.enqueue(
      { type: 'tool_use', id: 'wp2-failure', name: 'Bash', input: {
        command: "printf 'ORIGINAL_SHELL_FAILURE' >&2; exit 7", description: 'fail offline',
      } },
      { type: 'text', text: 'FAILURE_CONTEXT_DONE' },
    )
    const query = h.track(h.sdk.query({
      prompt: 'run failing shell',
      options: {
        ...h.baseOptions, tools: ['Bash'], allowedTools: ['Bash'], persistSession: false,
        hooks: {
          PostToolUseFailure: [{
            matcher: 'Bash',
            hooks: [async input => {
              observed = input as unknown as Record<string, unknown>
              return { hookSpecificOutput: {
                hookEventName: 'PostToolUseFailure',
                additionalContext: 'FAILURE_CONTEXT_NEXT_REQUEST',
              } }
            }],
          }],
        },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    expect(observed).toMatchObject({ tool_use_id: 'wp2-failure', is_interrupt: false })
    expect(String(observed?.error)).toContain('ORIGINAL_SHELL_FAILURE')
    const second = JSON.stringify(requests(h)[1]?.body)
    expect(second).toContain('ORIGINAL_SHELL_FAILURE')
    expect(second).toContain('FAILURE_CONTEXT_NEXT_REQUEST')
    expect(second).toContain('"is_error":true')
  }, TIMEOUT)

  test('PostToolUseFailure block reaches the next request without replacing the tool error', async () => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.enqueue(
      { type: 'tool_use', id: 'failure-block', name: 'Bash', input: {
        command: "printf 'FAILURE_BLOCK_ORIGINAL' >&2; exit 9", description: 'failure block',
      } },
      { type: 'text', text: 'FAILURE_BLOCK_DONE' },
    )
    const query = h.track(h.sdk.query({
      prompt: 'failure block',
      options: {
        ...h.baseOptions, tools: ['Bash'], allowedTools: ['Bash'], persistSession: false,
        hooks: { PostToolUseFailure: [{ matcher: 'Bash', hooks: [async () => ({
          decision: 'block', reason: 'FAILURE_BLOCK_REASON',
          hookSpecificOutput: { hookEventName: 'PostToolUseFailure' },
        })] }] },
      },
    }))
    expect((await h.collect(query)).error).toBeUndefined()
    expect(requests(h)).toHaveLength(2)
    const second = JSON.stringify(requests(h)[1]?.body)
    expect(second).toContain('FAILURE_BLOCK_ORIGINAL')
    expect(second).toContain('FAILURE_BLOCK_REASON')
    expect(second).toContain('"is_error":true')
  }, TIMEOUT)

  test('PostToolUseFailure timeout and cancel preserve the original error and drop late context', async () => {
    for (const mode of ['timeout', 'cancel'] as const) {
      await harness?.cleanup()
      harness = await createSdkHarness()
      const h = harness
      const parent = new AbortController()
      let failureSignal: AbortSignal | undefined
      h.mock.enqueue(
        { type: 'tool_use', id: `failure-${mode}`, name: 'Bash', input: {
          command: "printf 'FAILURE_CANCEL_ORIGINAL' >&2; exit 6", description: 'failure cancel',
        } },
        ...(mode === 'timeout' ? [{ type: 'text' as const, text: 'FAILURE_TIMEOUT_DONE' }] : []),
      )
      const query = h.track(h.sdk.query({
        prompt: `failure ${mode}`,
        options: {
          ...h.baseOptions, tools: ['Bash'], allowedTools: ['Bash'],
          persistSession: false, abortController: parent,
          hooks: { PostToolUseFailure: [{
            matcher: 'Bash', timeout: mode === 'timeout' ? 0.02 : undefined,
            hooks: [async (_input, _id, { signal }) => {
              failureSignal = signal
              await new Promise<void>(resolve => {
                const timer = setTimeout(resolve, 5_000)
                signal.addEventListener('abort', () => {
                  clearTimeout(timer)
                  resolve()
                }, { once: true })
              })
              return { hookSpecificOutput: {
                hookEventName: 'PostToolUseFailure', additionalContext: 'LATE_FAILURE_CONTEXT',
              } }
            }],
          }] },
        },
      }))
      const pending = h.collect(query)
      await h.waitFor(() => failureSignal !== undefined)
      if (mode === 'cancel') parent.abort('failure-parent-abort')
      const result = await pending
      expect(failureSignal?.aborted).toBe(true)
      expect(JSON.stringify(result.messages)).toContain('FAILURE_CANCEL_ORIGINAL')
      expect(JSON.stringify(result.messages)).not.toContain('LATE_FAILURE_CONTEXT')
      if (mode === 'timeout') {
        expect(result.error).toBeUndefined()
        expect(requests(h)).toHaveLength(2)
        const second = JSON.stringify(requests(h)[1]?.body)
        expect(second).toContain('FAILURE_CANCEL_ORIGINAL')
        expect(second).not.toContain('LATE_FAILURE_CONTEXT')
      } else {
        expect(requests(h)).toHaveLength(1)
      }
    }
  }, TIMEOUT)

  test('PermissionRequest applies updatedInput, session updates and interrupt denial', async () => {
    const first = permissionContext()
    release = registerHookCallbacks({ PermissionRequest: [{ matcher: 'Bash', hooks: [{
      type: 'callback', callback: async () => ({
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: {
            behavior: 'allow',
            updatedInput: { command: 'printf updated' },
            updatedPermissions: [{
              type: 'addRules', behavior: 'allow', destination: 'session',
              rules: [{ toolName: 'Bash', ruleContent: 'printf *' }],
            }],
          },
        },
      }),
    }] }] })
    const allowed = await hasPermissionsToUseTool(
      askTool, { command: 'printf original' }, first.context,
      {} as AssistantMessage, 'permission-allow',
    )
    expect(allowed).toMatchObject({ behavior: 'allow', updatedInput: { command: 'printf updated' } })
    expect(JSON.stringify(first.appState.toolPermissionContext)).toContain('printf *')
    release()
    clearRegisteredHooks()

    const second = permissionContext()
    release = registerHookCallbacks({ PermissionRequest: [{ matcher: 'Bash', hooks: [{
      type: 'callback', callback: async () => ({
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: {
            behavior: 'deny', message: 'INTERRUPT_FROM_PERMISSION', interrupt: true,
          },
        },
      }),
    }] }] })
    const denied = await hasPermissionsToUseTool(
      askTool, { command: 'printf denied' }, second.context,
      {} as AssistantMessage, 'permission-deny',
    )
    expect(denied).toMatchObject({ behavior: 'deny', message: 'INTERRUPT_FROM_PERMISSION' })
    expect(second.context.abortController.signal.aborted).toBe(true)
  })

  test.each([
    { verdict: true, expectedCalls: 1, expectRetry: true },
    { verdict: false, expectedCalls: 0, expectRetry: false },
  ])('real dist auto-mode denial with verdict=$verdict drives the correct retry consumer', async ({
    verdict, expectedCalls, expectRetry,
  }) => {
    harness = await createSdkHarness()
    const h = harness
    const retryMessage =
      'The PermissionDenied hook indicated this command is now approved. You may retry it if you would like.'
    const output = join(h.sandbox.project, `auto-denied-${verdict}.txt`)
    let hookCalls = 0
    let mainRequests = 0
    h.mock.setRouter(request => {
      const classifier = (request.body?.tool_choice as { name?: string } | undefined)?.name === 'classify_result'
      if (classifier) {
        return verdict
          ? { type: 'tool_use', id: 'classifier-deny', name: 'classify_result', input: {
              thinking: 'unsafe offline action', shouldBlock: true, reason: 'DIST_AUTO_CLASSIFIER_DENY',
            } }
          : { type: 'error', status: 500, body: {
              type: 'error', error: { type: 'api_error', message: 'DIST_CLASSIFIER_UNAVAILABLE' },
            } }
      }
      mainRequests++
      if (mainRequests === 1) {
        return { type: 'tool_use', id: `auto-denial-${verdict}`, name: 'Bash', input: {
          command: `printf denied > '${output}'`, description: 'auto classifier denial',
        } }
      }
      return { type: 'text', text: `AUTO_DENIAL_DONE_${verdict}` }
    })
    const query = h.track(h.sdk.query({
      prompt: 'exercise real auto-mode denial',
      options: {
        ...h.baseOptions,
        env: { ...h.baseOptions.env, CLAUDE_CODE_MAX_RETRIES: '0' },
        // auto is an internal permission mode: the public Zod schema intentionally
        // remains unchanged; this cast reaches the real dist runToolUse consumer.
        permissionMode: 'auto' as unknown as Options['permissionMode'],
        tools: ['Bash'], persistSession: false,
        hooks: { PermissionDenied: [{ matcher: 'Bash', hooks: [async () => {
          hookCalls++
          return { hookSpecificOutput: { hookEventName: 'PermissionDenied', retry: true } }
        }]}] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    expect(hookCalls).toBe(expectedCalls)
    await missing(output)
    const main = requests(h).filter(request =>
      (request.body?.tool_choice as { name?: string } | undefined)?.name !== 'classify_result',
    )
    expect(main).toHaveLength(2)
    const second = JSON.stringify(main[1]?.body)
    expect(second).toContain(`auto-denial-${verdict}`)
    expect(second).toContain('"is_error":true')
    if (expectRetry) expect(second).toContain(retryMessage)
    else expect(second).not.toContain(retryMessage)
  }, TIMEOUT)

  test('PermissionDenied retry runs only for an explicit auto-mode verdict', async () => {
    const { context } = permissionContext()
    let calls = 0
    release = registerHookCallbacks({ PermissionDenied: [{ matcher: 'Bash', hooks: [{
      type: 'callback', callback: async () => {
        calls++
        return { hookSpecificOutput: { hookEventName: 'PermissionDenied', retry: true } }
      },
    }] }] })
    const withoutVerdict: PermissionDecision = {
      behavior: 'deny', message: 'classifier unavailable',
      decisionReason: {
        type: 'classifier', classifier: 'auto-mode', reason: 'Classifier unavailable',
      },
    }
    expect(await runPermissionDeniedHooksForDecision(
      askTool, 'denied-no-verdict', { command: 'false' }, withoutVerdict, context, 'auto',
    )).toBe(false)
    expect(calls).toBe(0)

    const withVerdict: PermissionDecision = {
      behavior: 'deny', message: 'classifier denied',
      decisionReason: {
        type: 'classifier', classifier: 'auto-mode', reason: 'unsafe', verdict: 'deny',
      },
    }
    expect(await runPermissionDeniedHooksForDecision(
      askTool, 'denied-verdict', { command: 'false' }, withVerdict, context, 'auto',
    )).toBe(true)
    expect(calls).toBe(1)
  })

  test('PreToolUse ask uses updated input and continue:false prevents execution', async () => {
    harness = await createSdkHarness()
    const h = harness
    const output = join(h.sandbox.project, 'pre-ask.txt')
    let permissionInput: Record<string, unknown> | undefined
    h.mock.enqueue(
      { type: 'tool_use', id: 'pre-ask', name: 'Bash', input: {
        command: `printf original > '${output}'`, description: 'ask path',
      } },
      { type: 'text', text: 'PRE_ASK_DONE' },
    )
    const asked = h.track(h.sdk.query({
      prompt: 'exercise ask',
      options: {
        ...h.baseOptions, tools: ['Bash'], persistSession: false,
        canUseTool: async (_name, input) => {
          permissionInput = input
          return { behavior: 'deny', message: 'PRE_ASK_PERMISSION_DENY' }
        },
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [async input => ({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse', permissionDecision: 'ask',
            updatedInput: {
              ...(input as { tool_input: Record<string, unknown> }).tool_input,
              command: `printf updated > '${output}'`,
            },
            additionalContext: 'PRE_ASK_CONTEXT',
          },
        })] }] },
      },
    }))
    expect((await h.collect(asked)).error).toBeUndefined()
    expect(permissionInput).toMatchObject({ command: `printf updated > '${output}'` })
    await missing(output)
    const second = JSON.stringify(requests(h)[1]?.body)
    expect(second).toContain('PRE_ASK_CONTEXT')
    expect(second).toContain('PRE_ASK_PERMISSION_DENY')

    await h.cleanup()
    harness = await createSdkHarness()
    const stoppedHarness = harness
    let permissionCalls = 0
    stoppedHarness.mock.enqueue({
      type: 'tool_use', id: 'pre-stop', name: 'Bash', input: {
        command: `printf stopped > '${output}'`, description: 'continue false',
      },
    })
    const stopped = stoppedHarness.track(stoppedHarness.sdk.query({
      prompt: 'stop in pre hook',
      options: {
        ...stoppedHarness.baseOptions, tools: ['Bash'], persistSession: false,
        canUseTool: async () => {
          permissionCalls++
          return { behavior: 'allow', updatedInput: {} }
        },
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [async () => ({
          continue: false, stopReason: 'PRE_CONTINUE_FALSE',
        })] }] },
      },
    }))
    expect((await stoppedHarness.collect(stopped)).error).toBeUndefined()
    expect(permissionCalls).toBe(0)
    expect(requests(stoppedHarness)).toHaveLength(1)
    await missing(output)
  }, TIMEOUT)

  test('PreToolUse and PermissionRequest timeouts cannot apply late decisions', async () => {
    harness = await createSdkHarness()
    const h = harness
    const output = join(h.sandbox.project, 'pre-timeout.txt')
    let preSignal: AbortSignal | undefined
    h.mock.enqueue(
      { type: 'tool_use', id: 'pre-timeout', name: 'Bash', input: {
        command: `printf allowed > '${output}'`, description: 'timeout path',
      } },
      { type: 'text', text: 'PRE_TIMEOUT_DONE' },
    )
    const query = h.track(h.sdk.query({
      prompt: 'timeout pre hook',
      options: {
        ...h.baseOptions, tools: ['Bash'], allowedTools: ['Bash'], persistSession: false,
        hooks: { PreToolUse: [{ matcher: 'Bash', timeout: 0.02, hooks: [async (_input, _id, { signal }) => {
          preSignal = signal
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 5_000)
            signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
          })
          return { hookSpecificOutput: {
            hookEventName: 'PreToolUse', permissionDecision: 'deny',
            permissionDecisionReason: 'LATE_PRE_DENY',
          } }
        }]}] },
      },
    }))
    expect((await h.collect(query)).error).toBeUndefined()
    expect(preSignal?.aborted).toBe(true)
    expect(await Bun.file(output).text()).toBe('allowed')
    expect(JSON.stringify(requests(h)[1]?.body)).not.toContain('LATE_PRE_DENY')

    const { context } = permissionContext()
    let permissionSignal: AbortSignal | undefined
    release = registerHookCallbacks({ PermissionRequest: [{
      matcher: 'Bash',
      hooks: [{
        type: 'callback', timeout: 0.02,
        callback: async (_input, _id, signal) => {
          permissionSignal = signal
          if (!signal) throw new Error('Expected PermissionRequest callback signal')
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 5_000)
            signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
          })
          return { hookSpecificOutput: {
            hookEventName: 'PermissionRequest', decision: { behavior: 'allow' },
          } }
        },
      }],
    }] })
    const decision = await hasPermissionsToUseTool(
      askTool, { command: 'false' }, context, {} as AssistantMessage, 'permission-timeout',
    )
    expect(decision.behavior).toBe('deny')
    expect(permissionSignal?.aborted).toBe(true)
  }, TIMEOUT)

  test('PostToolUseFailure forwards an explicit interrupt payload', async () => {
    const { context } = permissionContext()
    let interrupted: boolean | undefined
    release = registerHookCallbacks({ PostToolUseFailure: [{ matcher: 'Bash', hooks: [{
      type: 'callback', callback: async input => {
        if (input.hook_event_name === 'PostToolUseFailure') interrupted = input.is_interrupt
        return { hookSpecificOutput: {
          hookEventName: 'PostToolUseFailure', additionalContext: 'INTERRUPT_CONTEXT',
        } }
      },
    }] }] })
    const { executePostToolUseFailureHooks } = await import('../src/utils/hooks.ts')
    const results: import('../src/utils/hooks.ts').AggregatedHookResult[] = []
    for await (const result of executePostToolUseFailureHooks(
      'Bash', 'interrupted-tool', { command: 'sleep 30' }, 'interrupted by user',
      context, true, 'default', context.abortController.signal,
    )) results.push(result)
    expect(interrupted).toBe(true)
    expect(results.some(result => result.additionalContexts?.includes('INTERRUPT_CONTEXT'))).toBe(true)
  })
})
