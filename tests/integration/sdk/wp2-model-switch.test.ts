import { afterEach, describe, expect, test } from 'bun:test'
import type { Options } from '../../../src/entrypoints/sdk/runtimeTypes.ts'
import type { PostModelSwitchHookInput } from '../../../src/entrypoints/sdk/coreTypes.generated.ts'
import {
  createSdkHarness,
  createUserInput,
  pauseAtResult,
  userMessage,
  type SdkHarness,
} from '../support/sdk.ts'

let harness: SdkHarness | undefined
const TIMEOUT = 45_000

afterEach(async () => {
  await harness?.cleanup()
  harness = undefined
})

function base(h: SdkHarness): Options {
  return {
    ...h.baseOptions,
    env: { ...h.baseOptions.env, CLAUDE_CODE_MAX_RETRIES: '0' },
    tools: [], persistSession: false, includeHookEvents: true,
  }
}

function modelRequests(h: SdkHarness) {
  return h.mock.requests.filter(request => request.path === '/v1/messages')
}

function occurrence(text: string, token: string): number {
  return text.split(token).length - 1
}

function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

describe('WP2-C real dist SDK model switch', () => {
  test('setModel allow/deny/ask and applyFlagSettings are atomic with exact reasons', async () => {
    harness = await createSdkHarness()
    const h = harness
    let decision: 'allow' | 'deny' | 'ask' = 'deny'
    let preCalls = 0
    let postCalls = 0
    const input = createUserInput()
    const query = h.track(h.sdk.query({
      prompt: input.input,
      options: {
        ...base(h), model: 'model-a',
        hooks: {
          PreModelSwitch: [{ hooks: [async () => {
            preCalls++
            return {
              hookSpecificOutput: {
                hookEventName: 'PreModelSwitch', permissionDecision: decision,
                permissionDecisionReason: `REASON_${decision}`,
              },
            }
          }] }],
          PostModelSwitch: [{ hooks: [async () => {
            postCalls++
            return {}
          }] }],
        },
      },
    }))
    await expect(query.applyFlagSettings({ model: 'model-b', verbose: true }))
      .rejects.toThrow('REASON_deny')
    let settings = await query.getSettings()
    expect(settings.applied.model).toBe('model-a')
    expect(JSON.stringify(settings.sources)).not.toContain('"verbose":true')

    decision = 'ask'
    await expect(query.setModel('model-c')).rejects.toThrow('REASON_ask')
    expect((await query.getSettings()).applied.model).toBe('model-a')

    decision = 'allow'
    await query.applyFlagSettings({ model: 'model-b', verbose: true })
    settings = await query.getSettings()
    expect(settings.applied.model).toBe('model-b')
    expect(JSON.stringify(settings.sources)).toContain('"verbose":true')
    await h.waitFor(() => postCalls === 1, 1_000)
    const callsBeforeSameValue = preCalls
    const postsBeforeSameValue = postCalls
    await query.setModel('model-b')
    expect(preCalls).toBe(callsBeforeSameValue)
    await query.applyFlagSettings({ model: 'model-b', verbose: false })
    settings = await query.getSettings()
    expect(settings.applied.model).toBe('model-b')
    expect(JSON.stringify(settings.sources)).toContain('"verbose":false')
    expect(preCalls).toBe(callsBeforeSameValue)
    expect(postCalls).toBe(postsBeforeSameValue)
    h.mock.enqueue({ type: 'text', text: 'FLAGS_ALLOWED' })
    input.push(userMessage('verify flags'))
    input.close()
    expect((await h.collect(query)).error).toBeUndefined()
    expect(modelRequests(h).at(-1)?.body?.model).toBe('model-b')
  }, TIMEOUT)

  test('non-cooperative callback is capped at 30s and late settle does not apply', async () => {
    harness = await createSdkHarness()
    const h = harness
    let settled = false
    const input = createUserInput()
    const query = h.track(h.sdk.query({
      prompt: input.input,
      options: {
        ...base(h), model: 'model-a',
        hooks: { PreModelSwitch: [{ hooks: [async () => {
          await Bun.sleep(30_500)
          settled = true
          return {}
        }] }] },
      },
    }))
    const started = Date.now()
    await expect(query.setModel('model-b')).rejects.toThrow('30000ms')
    expect(Date.now() - started).toBeLessThan(32_000)
    expect((await query.getSettings()).applied.model).toBe('model-a')
    await h.waitFor(() => settled, 2_000)
    expect((await query.getSettings()).applied.model).toBe('model-a')
    input.close()
    await query.return(undefined)
  }, 40_000)

  test('Post context/plain stdout reaches only the latest next request with dedup and A/B isolation', async () => {
    harness = await createSdkHarness({
      projectSettings: { hooks: { PostModelSwitch: [{ hooks: [{
        type: 'command', command: `cat >/dev/null; printf SHARED`,
      }] }] } },
    })
    const h = harness
    const late = gate()
    const makeOptions = (label: 'A' | 'B'): Options => ({
      ...base(h), model: 'model-a',
      hooks: { PostModelSwitch: [{ hooks: [async input => {
        if (input.hook_event_name !== 'PostModelSwitch') return {}
        if (input.to_model === 'model-late') await late.promise
        return { hookSpecificOutput: {
          hookEventName: 'PostModelSwitch',
          additionalContext: `${label}_${input.to_model}`,
        } }
      }, async () => ({ hookSpecificOutput: {
        hookEventName: 'PostModelSwitch', additionalContext: 'SHARED',
      } }), async () => ({ hookSpecificOutput: {
        hookEventName: 'PostModelSwitch', additionalContext: 'SHARED',
      } })] }] },
    })
    const inputA = createUserInput()
    const inputB = createUserInput()
    h.mock.enqueue(
      { type: 'text', text: 'A1' }, { type: 'text', text: 'B1' },
      { type: 'text', text: 'A2' }, { type: 'text', text: 'B2' },
      { type: 'text', text: 'B3' },
    )
    const a = h.track(h.sdk.query({ prompt: inputA.input, options: makeOptions('A') }))
    const b = h.track(h.sdk.query({ prompt: inputB.input, options: makeOptions('B') }))
    inputA.push(userMessage('A first'))
    inputB.push(userMessage('B first'))
    await pauseAtResult(a)
    await pauseAtResult(b)
    await a.setModel('model-b')
    await b.setModel('model-b')
    await a.setModel('model-c')
    await b.setModel('model-c')
    inputA.push(userMessage('A second'))
    inputB.push(userMessage('B second'))
    await pauseAtResult(a)
    await pauseAtResult(b)
    const requests = modelRequests(h)
    const secondA = requests.find(request => JSON.stringify(request.body).includes('A second'))
    const secondB = requests.find(request => JSON.stringify(request.body).includes('B second'))
    expect(secondA?.body?.model).toBe('model-c')
    expect(secondB?.body?.model).toBe('model-c')
    expect(JSON.stringify(secondA?.body)).toContain('A_model-c')
    expect(JSON.stringify(secondA?.body)).not.toContain('A_model-b')
    expect(JSON.stringify(secondA?.body)).not.toContain('B_model-c')
    expect(JSON.stringify(secondB?.body)).toContain('B_model-c')
    expect(JSON.stringify(secondB?.body)).not.toContain('A_model-c')
    expect(occurrence(JSON.stringify(secondA?.body), 'SHARED')).toBe(1)
    expect(occurrence(JSON.stringify(secondB?.body), 'SHARED')).toBe(1)

    await a.setModel('model-late')
    const closing = a.return(undefined)
    late.release()
    await closing
    await Bun.sleep(50)
    inputB.push(userMessage('B third'))
    await pauseAtResult(b)
    expect(JSON.stringify(modelRequests(h).at(-1)?.body)).not.toContain('model-late')
    inputA.close()
    inputB.close()
  }, TIMEOUT)

  test('A to B to A never delivers or revives an older A generation', async () => {
    harness = await createSdkHarness()
    const h = harness
    const oldA = gate()
    const input = createUserInput()
    const query = h.track(h.sdk.query({
      prompt: input.input,
      options: {
        ...base(h), model: 'model-initial',
        hooks: { PostModelSwitch: [{ hooks: [async input => {
          if (input.hook_event_name !== 'PostModelSwitch') return {}
          const isOldA = input.from_model === 'model-initial' && input.to_model === 'model-a'
          if (isOldA) await oldA.promise
          return { hookSpecificOutput: {
            hookEventName: 'PostModelSwitch',
            additionalContext: isOldA ? 'OLD_A' : input.to_model === 'model-a' ? 'NEW_A' : 'OLD_B',
          } }
        }] }] },
      },
    }))
    h.mock.enqueue(
      { type: 'text', text: 'GENERATION_FIRST' },
      { type: 'text', text: 'GENERATION_SECOND' },
      { type: 'text', text: 'GENERATION_THIRD' },
    )
    input.push(userMessage('generation first'))
    await pauseAtResult(query)
    await query.setModel('model-a')
    await query.setModel('model-b')
    await query.setModel('model-a')
    input.push(userMessage('generation second'))
    await pauseAtResult(query)
    const second = modelRequests(h).at(-1)
    expect(second?.body?.model).toBe('model-a')
    expect(JSON.stringify(second?.body)).toContain('NEW_A')
    expect(JSON.stringify(second?.body)).not.toContain('OLD_A')
    expect(JSON.stringify(second?.body)).not.toContain('OLD_B')
    oldA.release()
    input.push(userMessage('generation third'))
    await pauseAtResult(query)
    expect(JSON.stringify(modelRequests(h).at(-1)?.body)).not.toContain('OLD_A')
    input.close()
  }, TIMEOUT)

  test('a Post longer than 5s is deferred to the following real request', async () => {
    harness = await createSdkHarness()
    const h = harness
    const input = createUserInput()
    const query = h.track(h.sdk.query({
      prompt: input.input,
      options: {
        ...base(h), model: 'model-a',
        hooks: { PostModelSwitch: [{ hooks: [async () => {
          await Bun.sleep(5_200)
          return { hookSpecificOutput: {
            hookEventName: 'PostModelSwitch', additionalContext: 'DEFERRED_POST',
          } }
        }] }] },
      },
    }))
    h.mock.enqueue(
      { type: 'text', text: 'ONE' }, { type: 'text', text: 'TWO' },
      { type: 'text', text: 'THREE' },
    )
    input.push(userMessage('first'))
    await pauseAtResult(query)
    await query.setModel('model-b')
    input.push(userMessage('second'))
    await pauseAtResult(query)
    expect(JSON.stringify(modelRequests(h).at(-1)?.body)).not.toContain('DEFERRED_POST')
    input.push(userMessage('third'))
    await pauseAtResult(query)
    expect(JSON.stringify(modelRequests(h).at(-1)?.body)).toContain('DEFERRED_POST')
    input.close()
  }, TIMEOUT)

  test('non-cooperative Post is detached at 30s and late settlement never delivers', async () => {
    harness = await createSdkHarness()
    const h = harness
    let settled = false
    const input = createUserInput()
    const query = h.track(h.sdk.query({
      prompt: input.input,
      options: {
        ...base(h), model: 'model-a',
        hooks: { PostModelSwitch: [{ hooks: [async () => {
          await Bun.sleep(30_500)
          settled = true
          return { hookSpecificOutput: {
            hookEventName: 'PostModelSwitch', additionalContext: 'LATE_AFTER_30S',
          } }
        }] }] },
      },
    }))
    h.mock.enqueue(
      { type: 'text', text: 'POST_FIRST' }, { type: 'text', text: 'POST_SECOND' },
      { type: 'text', text: 'POST_THIRD' },
    )
    input.push(userMessage('post first'))
    await pauseAtResult(query)
    await query.setModel('model-b')
    await Bun.sleep(30_200)
    input.push(userMessage('post second'))
    await pauseAtResult(query)
    expect(JSON.stringify(modelRequests(h).at(-1)?.body)).not.toContain('LATE_AFTER_30S')
    await h.waitFor(() => settled, 2_000)
    input.push(userMessage('post third'))
    await pauseAtResult(query)
    expect(JSON.stringify(modelRequests(h).at(-1)?.body)).not.toContain('LATE_AFTER_30S')
    input.close()
  }, 45_000)

  test('single-turn 529 fallback does not emit PostModelSwitch', async () => {
    harness = await createSdkHarness()
    const h = harness
    const posts: PostModelSwitchHookInput[] = []
    h.mock.enqueue(
      { type: 'error', status: 529, body: { type: 'error', error: { type: 'overloaded_error', message: 'busy' } } },
      { type: 'error', status: 529, body: { type: 'error', error: { type: 'overloaded_error', message: 'busy' } } },
      { type: 'error', status: 529, body: { type: 'error', error: { type: 'overloaded_error', message: 'busy' } } },
      {
        type: 'tool_use', id: 'fallback-tool-use', name: 'Bash',
        input: { command: `printf FALLBACK_TOOL_RAN`, description: 'Prove the tool continuation stays in this turn' },
      },
      { type: 'text', text: 'FALLBACK_DONE' },
    )
    const query = h.track(h.sdk.query({
      prompt: 'fallback negative',
      options: {
        ...base(h), model: 'claude-opus-4-6', fallbackModel: 'model-fallback',
        tools: ['Bash'],
        canUseTool: async (_name, input) => ({ behavior: 'allow', updatedInput: input }),
        env: {
          ...base(h).env,
          CLAUDE_CODE_MAX_RETRIES: '2',
          FALLBACK_FOR_ALL_PRIMARY_MODELS: '1',
        },
        hooks: { PostModelSwitch: [{ hooks: [async input => {
          if (input.hook_event_name !== 'PostModelSwitch') return {}
          posts.push(input)
          return {}
        }] }] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    expect(JSON.stringify(result.messages)).toContain('FALLBACK_TOOL_RAN')
    expect(JSON.stringify(result.messages)).toContain('FALLBACK_DONE')
    expect(modelRequests(h)).toHaveLength(5)
    expect(modelRequests(h).at(-2)?.body?.model).toBe('model-fallback')
    expect(modelRequests(h).at(-1)?.body?.model).toBe('model-fallback')
    expect(modelRequests(h).at(-1)?.body?.messages?.some(
      (message: { content?: unknown }) => JSON.stringify(message.content).includes('fallback-tool-use'),
    )).toBe(true)
    expect(posts).toEqual([])
  }, TIMEOUT)
})
