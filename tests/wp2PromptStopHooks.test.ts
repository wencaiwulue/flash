import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { UserPromptExpansionHookInput } from '../src/entrypoints/agentSdkTypes.ts'
import {
  createSdkHarness as createSharedSdkHarness,
  type SdkHarness,
  withDeadline,
} from './integration/support/sdk.ts'
import type { SDKMessage } from '../src/entrypoints/sdk/coreTypes.ts'
import { createResponseGate } from './integration/support/mock-anthropic.ts'

const TIMEOUT = 25_000
let harness: SdkHarness | undefined

afterEach(async () => {
  await harness?.cleanup()
  harness = undefined
})

async function createSdkHarness(
  sandboxOptions: Parameters<typeof createSharedSdkHarness>[0] = {},
): Promise<SdkHarness> {
  return createSharedSdkHarness(sandboxOptions, { isolateDist: true })
}

function requests(h: SdkHarness) {
  return h.mock.requests.filter(request => request.path === '/v1/messages')
}

async function commandFile(h: SdkHarness, name: string, text: string): Promise<void> {
  const dir = join(h.sandbox.project, '.claude', 'commands')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, `${name}.md`), `---\ndescription: ${name}\n---\n${text}`)
}

describe('WP2-A prompt, stop and aligned guards', () => {
  // Each harness loads an independent dist copy and isolated settings snapshot.
  test('UserPromptExpansion stdout, stop, empty, timeout and abort reach the consumer', async () => {
    harness = await createSdkHarness({
      projectSettings: { hooks: { UserPromptExpansion: [
        { matcher: 'plain', hooks: [{
          type: 'command', command: "printf 'PLAIN_EXPANSION_CONTEXT'",
        }] },
        { matcher: 'stop', hooks: [{
          type: 'command', command: "printf '%s' '{\"continue\":false,\"stopReason\":\"EXPANSION_CONTINUE_FALSE\"}'",
        }] },
        { matcher: 'empty', hooks: [{
          type: 'command', command: "printf '%s' '{\"hookSpecificOutput\":{\"hookEventName\":\"UserPromptExpansion\",\"suppressOriginalPrompt\":true}}'",
        }] },
        { matcher: 'slow', hooks: [{
          type: 'command', command: "sleep 5; printf 'LATE_EXPANSION_CONTEXT'", timeout: 0.02,
        }] },
        { matcher: 'abort', hooks: [{ type: 'command', command: "printf '%s' \"$$\" > expansion-abort-started.pid; sleep 30" }] },
      ] } },
    })
    const h = harness
    await commandFile(h, 'plain', 'ORIGINAL_EXPANDED_PROMPT')
    await commandFile(h, 'stop', 'MUST_NOT_QUERY')
    await commandFile(h, 'empty', '')
    await commandFile(h, 'slow', 'ORIGINAL_AFTER_TIMEOUT')
    await commandFile(h, 'abort', 'MUST_NOT_QUERY')
    const options = {
      ...h.baseOptions,
      env: { ...h.baseOptions.env, CLAUDE_CODE_USE_NATIVE_FILE_SEARCH: '1' },
      tools: [], persistSession: false,
    }
    h.mock.enqueue({ type: 'text', text: 'EXPANSION_DONE' })
    const plain = h.track(h.sdk.query({ prompt: '/plain argument', options }))
    expect((await h.collect(plain)).error).toBeUndefined()
    const body = JSON.stringify(requests(h)[0]?.body)
    expect(body).toContain('ORIGINAL_EXPANDED_PROMPT')
    expect(body).toContain('PLAIN_EXPANSION_CONTEXT')
    expect(requests(h)).toHaveLength(1)

    const stopped = h.track(h.sdk.query({ prompt: '/stop', options }))
    expect((await h.collect(stopped)).error).toBeUndefined()
    expect(requests(h)).toHaveLength(1)

    const empty = h.track(h.sdk.query({ prompt: '/empty', options }))
    expect((await h.collect(empty)).error).toBeUndefined()
    expect(requests(h)).toHaveLength(1)

    h.mock.enqueue({ type: 'text', text: 'EXPANSION_TIMEOUT_DONE' })
    const timed = h.track(h.sdk.query({ prompt: '/slow', options }))
    expect((await h.collect(timed)).error).toBeUndefined()
    const timeoutBody = JSON.stringify(requests(h)[1]?.body)
    expect(timeoutBody).toContain('ORIGINAL_AFTER_TIMEOUT')
    expect(timeoutBody).not.toContain('LATE_EXPANSION_CONTEXT')
    expect(requests(h)).toHaveLength(2)

    const abort = new AbortController()
    const aborted = h.track(h.sdk.query({
      prompt: '/abort', options: { ...options, abortController: abort },
    }))
    const pending = h.collect(aborted)
    const startedMarker = join(h.sandbox.project, 'expansion-abort-started.pid')
    await h.waitFor(() => Bun.file(startedMarker).exists())
    const childPid = Number(await Bun.file(startedMarker).text())
    expect(Number.isInteger(childPid)).toBe(true)
    abort.abort('expansion-abort')
    await pending
    expect(abort.signal.aborted).toBe(true)
    expect(requests(h)).toHaveLength(2)
    await h.waitFor(() => {
      try {
        process.kill(childPid, 0)
        return false
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true
        throw error
      }
    })
  }, TIMEOUT)


  test('UserPromptSubmit block prevents a request and context reaches the next request', async () => {
    harness = await createSdkHarness()
    const h = harness
    let blockedCalls = 0
    const blocked = h.track(h.sdk.query({
      prompt: 'blocked prompt',
      options: {
        ...h.baseOptions, tools: [], persistSession: false,
        hooks: { UserPromptSubmit: [{ hooks: [async () => {
          blockedCalls++
          return { decision: 'block', reason: 'PROMPT_BLOCK_REASON' }
        }] }] },
      },
    }))
    const blockedResult = await h.collect(blocked)
    expect(blockedResult.error).toBeUndefined()
    expect(blockedCalls).toBe(1)
    const warning = blockedResult.messages.find(message =>
      message.type === 'system' && 'level' in message && message.level === 'warning',
    )
    expect(JSON.stringify(warning)).toContain('PROMPT_BLOCK_REASON')
    expect(requests(h)).toHaveLength(0)

    h.mock.enqueue({ type: 'text', text: 'PROMPT_CONTEXT_DONE' })
    const allowed = h.track(h.sdk.query({
      prompt: 'allowed prompt',
      options: {
        ...h.baseOptions, tools: [], persistSession: false,
        hooks: { UserPromptSubmit: [{ hooks: [async () => ({
          hookSpecificOutput: {
            hookEventName: 'UserPromptSubmit', additionalContext: 'PROMPT_CONTEXT_MARKER',
          },
        })] }] },
      },
    }))
    expect((await h.collect(allowed)).error).toBeUndefined()
    expect(JSON.stringify(requests(h)[0]?.body)).toContain('PROMPT_CONTEXT_MARKER')
  }, TIMEOUT)

  test('UserPromptSubmit continue:false prevents a request', async () => {
    harness = await createSdkHarness()
    const h = harness
    const query = h.track(h.sdk.query({
      prompt: 'stop before model',
      options: {
        ...h.baseOptions, tools: [], persistSession: false,
        hooks: { UserPromptSubmit: [{ hooks: [async () => ({
          continue: false, stopReason: 'PROMPT_CONTINUE_FALSE',
        })] }] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    const stop = result.messages.find(message =>
      message.type === 'user' && JSON.stringify(message.message.content).includes('Operation stopped by hook'),
    )
    expect(JSON.stringify(stop)).toContain('PROMPT_CONTINUE_FALSE')
    expect(requests(h)).toHaveLength(0)
  }, TIMEOUT)

  test('Stop continue:false terminates and block is capped at eight continuations', async () => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.enqueue({ type: 'text', text: 'STOP_CONTINUE_FALSE' })
    let stopCalls = 0
    let stopInput: unknown
    const stopped = h.track(h.sdk.query({
      prompt: 'stop normally',
      options: {
        ...h.baseOptions, tools: [], persistSession: false,
        hooks: { Stop: [{ hooks: [async input => {
          stopCalls++
          stopInput = input
          return { continue: false, stopReason: 'STOP_CONTINUE_FALSE_REASON' }
        } ] } ] },
      },
    }))
    expect((await h.collect(stopped)).error).toBeUndefined()
    expect(stopCalls).toBe(1)
    expect(stopInput).toMatchObject({
      stop_hook_active: false, last_assistant_message: 'STOP_CONTINUE_FALSE',
    })
    expect(requests(h)).toHaveLength(1)

    h.mock.enqueue(...Array.from({ length: 9 }, (_, index) => ({
      type: 'text' as const, text: `STOP_CAP_RESPONSE_${index}`,
    })))
    const active: boolean[] = []
    const capped = h.track(h.sdk.query({
      prompt: 'loop until cap',
      options: {
        ...h.baseOptions, tools: [], persistSession: false,
        hooks: { Stop: [{ hooks: [async input => {
          active.push(input.hook_event_name === 'Stop' && 'stop_hook_active' in input
            ? input.stop_hook_active : false)
          return { decision: 'block', reason: 'STOP_CAP_FEEDBACK' }
        } ] } ] },
      },
    }))
    const result = await h.collect(capped)
    expect(result.error).toBeUndefined()
    expect(active).toEqual([false, true, true, true, true, true, true, true, true])
    expect(requests(h)).toHaveLength(10)
    expect(JSON.stringify(result.messages)).toContain('STOP_CAP_RESPONSE_8')
  }, TIMEOUT)

  test('Stop cap survives max-output continuation', async () => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.enqueue(
      { type: 'text', text: 'MAX_CAP_INITIAL' },
      { type: 'text', text: 'MAX_CAP_TRUNCATED', stopReason: 'max_tokens' },
      ...Array.from({ length: 8 }, (_, index) => ({
        type: 'text' as const, text: `MAX_CAP_AFTER_RECOVERY_${index}`,
      })),
    )
    const active: boolean[] = []
    const query = h.track(h.sdk.query({
      prompt: 'stop cap across max output',
      options: {
        ...h.baseOptions, tools: [], persistSession: false,
        hooks: { Stop: [{ hooks: [async input => {
          active.push(input.hook_event_name === 'Stop' && 'stop_hook_active' in input
            ? input.stop_hook_active : false)
          return { decision: 'block', reason: 'MAX_CAP_FEEDBACK' }
        } ] } ] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    expect(active).toEqual([false, true, true, true, true, true, true, true, true])
    expect(requests(h)).toHaveLength(10)
    expect(JSON.stringify(result.messages)).toContain('MAX_CAP_AFTER_RECOVERY_7')
    expect(JSON.stringify(requests(h)[1]?.body)).toContain('MAX_CAP_FEEDBACK')
    expect(JSON.stringify(requests(h)[2]?.body)).toContain('Output token limit hit')
  }, TIMEOUT)

  test('Stop cap survives reactive compact continuation', async () => {
    harness = await createSdkHarness()
    const h = harness
    let mainRequestCount = 0
    h.mock.setRouter(request => {
      const body = JSON.stringify(request.body)
      if (body.includes('Your task is to create a detailed summary of the conversation')) {
        return { type: 'text', text: 'REACTIVE_COMPACT_SUMMARY' }
      }
      mainRequestCount++
      if (mainRequestCount === 3) {
        // Direct API 400 + this text reaches errors.ts prompt-too-long recovery;
        // status 413 instead becomes "Request too large" and cannot drive it.
        return {
          type: 'error', status: 400,
          body: { type: 'error', error: {
            type: 'invalid_request_error', message: 'Prompt is too long: offline reactive compact fixture',
          } },
        }
      }
      return { type: 'text', text: `COMPACT_CAP_RESPONSE_${mainRequestCount}` }
    })
    const active: boolean[] = []
    const query = h.track(h.sdk.query({
      prompt: 'stop cap across compact',
      options: {
        ...h.baseOptions,
        env: { ...h.baseOptions.env, CLAUDE_CODE_MAX_RETRIES: '0' },
        tools: [], persistSession: false,
        hooks: { Stop: [{ hooks: [async input => {
          active.push(input.hook_event_name === 'Stop' && 'stop_hook_active' in input
            ? input.stop_hook_active : false)
          return { decision: 'block', reason: 'COMPACT_CAP_FEEDBACK' }
        } ] } ] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    expect(active).toEqual([false, true, true, true, true, true, true, true, true])
    expect(mainRequestCount).toBe(10)
    expect(requests(h)).toHaveLength(11)
    expect(JSON.stringify(result.messages)).toContain('COMPACT_CAP_RESPONSE_10')
    expect(JSON.stringify(requests(h))).toContain('REACTIVE_COMPACT_SUMMARY')
  }, TIMEOUT)

  test('StopFailure awaits the callback, preserves API error and passes parent signal', async () => {
    harness = await createSdkHarness()
    const h = harness
    const trace: string[] = []
    let signal: AbortSignal | undefined
    h.mock.setRouter(request => {
      if (!JSON.stringify(request.body).includes('trigger API failure')) {
        throw new Error(`Unexpected StopFailure request: ${request.method} ${request.path}`)
      }
      return {
        type: 'error', status: 400,
        body: { type: 'error', error: { type: 'invalid_request_error', message: 'STOP_FAILURE_ORIGINAL' } },
      }
    })
    const query = h.track(h.sdk.query({
      prompt: 'trigger API failure',
      options: {
        ...h.baseOptions,
        env: { ...h.baseOptions.env, CLAUDE_CODE_MAX_RETRIES: '0' },
        tools: [], persistSession: false,
        hooks: { StopFailure: [{ matcher: '*', hooks: [async (input, _id, options) => {
          trace.push('stop-failure-start')
          signal = options.signal
          expect(input.hook_event_name).toBe('StopFailure')
          expect(JSON.stringify(input)).toContain('STOP_FAILURE_ORIGINAL')
          await Bun.sleep(30)
          trace.push('stop-failure-end')
          return {}
        } ] } ] },
      },
    }))
    const messages: SDKMessage[] = []
    let resultError: unknown
    const deadline = Date.now() + TIMEOUT
    try {
      while (true) {
        const next = await withDeadline(
          query.next(), 'StopFailure result ordering', Math.max(1, deadline - Date.now()),
        )
        if (next.done) break
        messages.push(next.value)
        if (next.value.type === 'result') {
          trace.push('result-arrival')
          expect(trace).toEqual([
            'stop-failure-start', 'stop-failure-end', 'result-arrival',
          ])
        }
      }
    } catch (error) {
      resultError = error
    }
    expect(resultError).toBeInstanceOf(Error)
    expect((resultError as Error).message).toContain('STOP_FAILURE_ORIGINAL')
    expect(trace).toEqual(['stop-failure-start', 'stop-failure-end', 'result-arrival'])
    expect(signal).toBeInstanceOf(AbortSignal)
    expect(messages.map(message => message.type).at(-1)).toBe('result')
    expect(requests(h)).toHaveLength(1)
    expect(JSON.stringify(requests(h)[0]?.body)).toContain('trigger API failure')
  }, TIMEOUT)

  test('StopFailure error matcher has matching and non-matching branches', async () => {
    harness = await createSdkHarness()
    const h = harness
    let matchingCalls = 0
    let nonMatchingCalls = 0
    let observedError: string | undefined
    h.mock.setRouter(request => {
      if (!JSON.stringify(request.body).includes('stop failure matcher')) {
        throw new Error(`Unexpected StopFailure matcher request: ${request.method} ${request.path}`)
      }
      return {
        type: 'error', status: 401,
        body: { type: 'error', error: {
          type: 'authentication_error', message: 'STOP_FAILURE_MATCHER_ORIGINAL',
        } },
      }
    })
    const query = h.track(h.sdk.query({
      prompt: 'stop failure matcher',
      options: {
        ...h.baseOptions,
        env: { ...h.baseOptions.env, CLAUDE_CODE_MAX_RETRIES: '0' },
        tools: [], persistSession: false,
        hooks: { StopFailure: [
          { matcher: 'authentication_failed', hooks: [async input => {
            matchingCalls++
            if (input.hook_event_name === 'StopFailure') observedError = input.error
            return {}
          }] },
          { matcher: 'rate_limit', hooks: [async () => {
            nonMatchingCalls++
            return {}
          }] },
        ] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeInstanceOf(Error)
    expect(matchingCalls).toBe(1)
    expect(nonMatchingCalls).toBe(0)
    expect(observedError).toBe('authentication_failed')
    expect((result.error as Error).message).toContain('STOP_FAILURE_MATCHER_ORIGINAL')
    expect(requests(h)).toHaveLength(1)
    expect(JSON.stringify(requests(h)[0]?.body)).toContain('stop failure matcher')
  }, TIMEOUT)

  test('PostToolBatch serializes success/failure and timeout cannot inject context', async () => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.enqueue(
      { type: 'tool_batch', calls: [
        { id: 'batch-ok', name: 'Bash', input: { command: "printf BATCH_OK", description: 'ok' } },
        { id: 'batch-fail', name: 'Bash', input: { command: "printf BATCH_FAIL >&2; exit 4", description: 'fail' } },
      ] },
      { type: 'text', text: 'BATCH_DONE' },
    )
    let batchInput: Record<string, unknown> | undefined
    const query = h.track(h.sdk.query({
      prompt: 'run two tools',
      options: {
        ...h.baseOptions, tools: ['Bash'], allowedTools: ['Bash'], persistSession: false,
        hooks: { PostToolBatch: [{ hooks: [async input => {
          batchInput = input as unknown as Record<string, unknown>
          return { hookSpecificOutput: {
            hookEventName: 'PostToolBatch', additionalContext: 'BATCH_CONTEXT_NEXT_REQUEST',
          } }
        } ] } ] },
      },
    }))
    expect((await h.collect(query)).error).toBeUndefined()
    expect(JSON.stringify(batchInput)).toContain('BATCH_OK')
    expect(JSON.stringify(batchInput)).toContain('BATCH_FAIL')
    expect(batchInput?.tool_calls).toHaveLength(2)
    const second = JSON.stringify(requests(h)[1]?.body)
    expect(second).toContain('BATCH_CONTEXT_NEXT_REQUEST')
    expect(second).toContain('BATCH_FAIL')

    const timeoutHarness = await createSdkHarness()
    try {
      timeoutHarness.mock.enqueue(
        { type: 'tool_batch', calls: [{ id: 'batch-timeout', name: 'Bash', input: { command: 'true', description: 'timeout' } }] },
        { type: 'text', text: 'BATCH_TIMEOUT_DONE' },
      )
      const timed = timeoutHarness.track(timeoutHarness.sdk.query({
        prompt: 'timeout batch',
        options: {
          ...timeoutHarness.baseOptions, tools: ['Bash'], allowedTools: ['Bash'], persistSession: false,
          hooks: { PostToolBatch: [{ timeout: 0.02, hooks: [async (_input, _id, { signal }) => {
            await new Promise<void>(resolve => {
              const timer = setTimeout(resolve, 5_000)
              signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
            })
            return { hookSpecificOutput: {
              hookEventName: 'PostToolBatch', additionalContext: 'TIMEOUT_MUST_NOT_APPEAR',
            } }
          } ] } ] },
        },
      }))
      expect((await timeoutHarness.collect(timed)).error).toBeUndefined()
      expect(JSON.stringify(requests(timeoutHarness)[1]?.body)).not.toContain('TIMEOUT_MUST_NOT_APPEAR')
    } finally {
      await timeoutHarness.cleanup()
    }
  }, TIMEOUT)

  test.each([
    { kind: 'blockingError', output: { decision: 'block' as const, reason: 'BATCH_BLOCK_STOP' } },
    { kind: 'preventContinuation', output: { continue: false as const, stopReason: 'BATCH_CONTINUE_STOP' } },
  ])('PostToolBatch $kind emits stop result and prevents the next request', async ({ output }) => {
    harness = await createSdkHarness()
    const h = harness
    const sideEffect = join(h.sandbox.project, 'batch-stop-ran.txt')
    h.mock.enqueue({ type: 'tool_batch', calls: [
      { id: 'batch-stop-ok', name: 'Bash', input: {
        command: `printf 'run\\n' >> '${sideEffect}'`, description: 'batch stop success',
      } },
      { id: 'batch-stop-fail', name: 'Bash', input: {
        command: "printf 'BATCH_STOP_ORIGINAL_FAILURE' >&2; exit 4", description: 'batch stop failure',
      } },
    ] })
    let hookCalls = 0
    const query = h.track(h.sdk.query({
      prompt: 'stop after tool batch',
      options: {
        ...h.baseOptions, tools: ['Bash'], allowedTools: ['Bash'], persistSession: false,
        hooks: { PostToolBatch: [{ hooks: [async () => { hookCalls++; return output }] }] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    expect(hookCalls).toBe(1)
    expect(requests(h)).toHaveLength(1)
    expect(await Bun.file(sideEffect).text()).toBe('run\n')
    const resultIndex = result.messages.findIndex(message => message.type === 'result')
    expect(resultIndex).toBeGreaterThan(0)
    expect(result.messages[resultIndex]).toMatchObject({ type: 'result', subtype: 'success' })
    expect(result.messages.at(-1)).toBe(result.messages[resultIndex])
    expect(JSON.stringify(result.messages)).toContain('BATCH_STOP_ORIGINAL_FAILURE')
    expect(JSON.stringify(result.messages)).not.toContain('response queue is empty')
  }, TIMEOUT)

  test('MCP expansion payload keeps source and raw prompt', async () => {
    harness = await createSdkHarness()
    let observed: UserPromptExpansionHookInput | undefined
    const { executeUserPromptExpansionHooks } = await import('../src/utils/hooks.ts')
    const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
    const { registerHookCallbacks, clearRegisteredHooks, setIsInteractive } = await import('../src/bootstrap/state.ts')
    clearRegisteredHooks()
    setIsInteractive(false)
    const appState = getDefaultAppState()
    const context = {
      abortController: new AbortController(), getAppState: () => appState,
    } as unknown as import('../src/Tool.ts').ToolUseContext
    const release = registerHookCallbacks({ UserPromptExpansion: [{ matcher: 'mcp-command', hooks: [{
      type: 'callback', callback: async input => {
        observed = input as UserPromptExpansionHookInput
        return { hookSpecificOutput: {
          hookEventName: 'UserPromptExpansion', additionalContext: 'MCP_SOURCE_CONTEXT',
        } }
      },
    }] }] })
    try {
      const results: import('../src/utils/hooks.ts').AggregatedHookResult[] = []
      for await (const result of executeUserPromptExpansionHooks(
        'mcp_prompt', 'mcp-command', 'a b', 'mcp:server', '/mcp-command a b', context,
      )) results.push(result)
      expect(results.some(result => result.additionalContexts?.includes('MCP_SOURCE_CONTEXT'))).toBe(true)
    } finally {
      release()
    }
    expect(observed).toMatchObject({
      expansion_type: 'mcp_prompt', command_name: 'mcp-command',
      command_args: 'a b', command_source: 'mcp:server', prompt: '/mcp-command a b',
    })
  }, TIMEOUT)

  test('one gated mock turn preserves the complete cross-event consumer trace', async () => {
    harness = await createSdkHarness()
    const h = harness
    const gate = createResponseGate()
    const sideEffect = join(h.sandbox.project, 'full-turn-success.txt')
    const trace: string[] = []
    h.mock.enqueue(
      { type: 'tool_batch', gate, calls: [
        { id: 'batch-ok', name: 'Bash', input: {
          command: 'printf FULL_TURN_SIDE_EFFECT > full-turn-success.txt', description: 'full turn success',
        } },
        { id: 'batch-fail', name: 'Bash', input: {
          command: "sh -c 'printf FULL_TURN_ORIGINAL_FAILURE >&2; exit 7'",
          description: 'full turn failure',
        } },
      ] },
      { type: 'text', text: 'FULL_TURN_DONE' },
    )
    const query = h.track(h.sdk.query({
      prompt: 'complete turn trace',
      options: {
        ...h.baseOptions, tools: ['Bash'], persistSession: false,
        hooks: {
          UserPromptSubmit: [{ hooks: [async () => { trace.push('prompt'); return {} }] }],
          PreToolUse: [{ matcher: 'Bash', hooks: [async input => {
            if (input.hook_event_name === 'PreToolUse') trace.push(`pre:${input.tool_use_id}`)
            return { hookSpecificOutput: {
              hookEventName: 'PreToolUse', permissionDecision: 'ask',
            } }
          } ] } ],
          PermissionRequest: [{ matcher: 'Bash', hooks: [async (input, toolUseID) => {
            if (input.hook_event_name === 'PermissionRequest') {
              trace.push(`permission:${toolUseID}`)
              return { hookSpecificOutput: {
                hookEventName: 'PermissionRequest',
                decision: { behavior: 'allow', updatedInput: input.tool_input },
              } }
            }
            return {}
          } ] } ],
          PostToolUse: [{ matcher: 'Bash', hooks: [async input => {
            if (input.hook_event_name === 'PostToolUse') trace.push(`post:${input.tool_use_id}`)
            return { hookSpecificOutput: {
              hookEventName: 'PostToolUse', additionalContext: 'FULL_TURN_POST_CONTEXT',
            } }
          } ] } ],
          PostToolUseFailure: [{ matcher: 'Bash', hooks: [async input => {
            if (input.hook_event_name === 'PostToolUseFailure') {
              trace.push(`failure:${input.tool_use_id}`)
              expect(input.error).toContain('FULL_TURN_ORIGINAL_FAILURE')
            }
            return { hookSpecificOutput: {
              hookEventName: 'PostToolUseFailure', additionalContext: 'FULL_TURN_FAILURE_CONTEXT',
            } }
          } ] } ],
          PostToolBatch: [{ hooks: [async input => {
            expect(JSON.stringify(input)).toContain('FULL_TURN_SIDE_EFFECT')
            expect(JSON.stringify(input)).toContain('FULL_TURN_ORIGINAL_FAILURE')
            trace.push('batch')
            return { hookSpecificOutput: {
              hookEventName: 'PostToolBatch', additionalContext: 'FULL_TURN_BATCH_CONTEXT',
            } }
          } ] } ],
          Stop: [{ hooks: [async () => { trace.push('stop'); return {} }] }],
        },
      },
    }))
    const pending = h.collect(query)
    try {
      await h.waitFor(() => requests(h).length === 1)
      gate.release()
      const result = await pending
      expect(result.error).toBeUndefined()
      // Bash is not concurrency-safe: runToolsSerially finishes each tool's
      // pre → permission → execution → post/failure chain before the next.
      expect(trace).toEqual([
        'prompt',
        'pre:batch-ok', 'permission:batch-ok', 'post:batch-ok',
        'pre:batch-fail', 'permission:batch-fail', 'failure:batch-fail',
        'batch', 'stop',
      ])
      expect(await Bun.file(sideEffect).text()).toBe('FULL_TURN_SIDE_EFFECT')
      expect(requests(h)).toHaveLength(2)
      const second = JSON.stringify(requests(h)[1]?.body)
      expect(second).toContain('FULL_TURN_POST_CONTEXT')
      expect(second).toContain('FULL_TURN_FAILURE_CONTEXT')
      expect(second).toContain('FULL_TURN_BATCH_CONTEXT')
      expect(second).toContain('FULL_TURN_ORIGINAL_FAILURE')
    } finally {
      gate.release()
    }
  }, TIMEOUT)

  test('UserPromptSubmit and PostToolBatch abort stop late output and further requests', async () => {
    harness = await createSdkHarness()
    const h = harness
    const promptAbort = new AbortController()
    let promptSignal: AbortSignal | undefined
    const promptQuery = h.track(h.sdk.query({
      prompt: 'abort prompt hook',
      options: {
        ...h.baseOptions, tools: [], persistSession: false, abortController: promptAbort,
        hooks: { UserPromptSubmit: [{ hooks: [async (_input, _id, { signal }) => {
          promptSignal = signal
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 5_000)
            signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
          })
          return { hookSpecificOutput: {
            hookEventName: 'UserPromptSubmit', additionalContext: 'ABORTED_PROMPT_CONTEXT',
          } }
        } ] } ] },
      },
    }))
    const promptPending = h.collect(promptQuery)
    await h.waitFor(() => promptSignal !== undefined)
    promptAbort.abort('prompt-hook-abort')
    await promptPending
    expect(promptSignal?.aborted).toBe(true)
    expect(requests(h)).toHaveLength(0)

    await h.cleanup()
    harness = await createSdkHarness()
    const batchHarness = harness
    const batchAbort = new AbortController()
    let batchSignal: AbortSignal | undefined
    batchHarness.mock.enqueue({
      type: 'tool_batch', calls: [{
        id: 'batch-abort', name: 'Bash', input: { command: 'true', description: 'abort batch' },
      }],
    })
    const batchQuery = batchHarness.track(batchHarness.sdk.query({
      prompt: 'abort batch hook',
      options: {
        ...batchHarness.baseOptions, tools: ['Bash'], allowedTools: ['Bash'],
        persistSession: false, abortController: batchAbort,
        hooks: { PostToolBatch: [{ hooks: [async (_input, _id, { signal }) => {
          batchSignal = signal
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 5_000)
            signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
          })
          return { hookSpecificOutput: {
            hookEventName: 'PostToolBatch', additionalContext: 'ABORTED_BATCH_CONTEXT',
          } }
        } ] } ] },
      },
    }))
    const batchPending = batchHarness.collect(batchQuery)
    await batchHarness.waitFor(() => batchSignal !== undefined)
    batchAbort.abort('batch-hook-abort')
    await batchPending
    expect(batchSignal?.aborted).toBe(true)
    expect(requests(batchHarness)).toHaveLength(1)
    expect(JSON.stringify(requests(batchHarness))).not.toContain('ABORTED_BATCH_CONTEXT')
  }, TIMEOUT)

  test('StopFailure propagates parent abort without an unhandled rejection', async () => {
    harness = await createSdkHarness()
    const { executeStopFailureHooks } = await import('../src/utils/hooks.ts')
    const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
    const { registerHookCallbacks, clearRegisteredHooks, setIsInteractive } = await import('../src/bootstrap/state.ts')
    clearRegisteredHooks()
    setIsInteractive(false)
    const appState = getDefaultAppState()
    const abortController = new AbortController()
    const context = {
      abortController, getAppState: () => appState,
    } as unknown as import('../src/Tool.ts').ToolUseContext
    let callbackSignal: AbortSignal | undefined
    const release = registerHookCallbacks({ StopFailure: [{ hooks: [{
      type: 'callback', callback: async (_input, _id, signal) => {
        callbackSignal = signal
        if (!signal) throw new Error('Expected StopFailure callback signal')
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 5_000)
          signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
        })
        return {}
      },
    }] }] })
    const lastMessage = {
      message: { content: [{ type: 'text', text: 'partial assistant' }] },
      error: 'rate_limit', errorDetails: 'OFFLINE_ABORT_DETAILS',
    } as unknown as import('../src/types/message.ts').AssistantMessage
    try {
      const pending = executeStopFailureHooks(lastMessage, context, 1_000)
      const deadline = Date.now() + 2_000
      while (!callbackSignal) {
        if (Date.now() > deadline) throw new Error('StopFailure callback did not start')
        await Bun.sleep(5)
      }
      abortController.abort('stop-failure-parent-abort')
      const results = await pending
      expect(callbackSignal.aborted).toBe(true)
      expect(results).toHaveLength(1)
      expect(results[0]).toMatchObject({ succeeded: false, blocked: false })
    } finally {
      release()
    }
  }, TIMEOUT)
})
