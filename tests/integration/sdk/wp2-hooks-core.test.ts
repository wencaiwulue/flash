import { afterEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import type { Options } from '../../../src/entrypoints/sdk/runtimeTypes.ts'
import type { SDKMessage } from '../../../src/entrypoints/sdk/coreTypes.ts'
import { createSdkHarness, type SdkHarness } from '../support/sdk.ts'
import { createResponseGate } from '../support/mock-anthropic.ts'

const TIMEOUT = 25_000
let harness: SdkHarness | undefined

afterEach(async () => {
  await harness?.cleanup()
  harness = undefined
})

function eventOrder(messages: unknown[]): string[] {
  return messages.map(message => {
    const value = message as { type: string; subtype?: string }
    return value.type === 'system' ? `${value.type}:${value.subtype}` : value.type
  })
}

function requestsCount(h: SdkHarness): number {
  return h.mock.requests.filter(request => request.path === '/v1/messages').length
}

function base(h: SdkHarness): Options {
  return {
    ...h.baseOptions,
    env: { ...h.baseOptions.env, CLAUDE_CODE_MAX_RETRIES: '0' },
    tools: [], persistSession: false, includeHookEvents: true,
  }
}

async function waitFile(path: string): Promise<void> {
  const deadline = Date.now() + 3_000
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${path}`)
    await Bun.sleep(10)
  }
}

describe('WP2-A dist SDK observations and terminal states', () => {
  test('normal exhaustion emits owner-local started/response before result', async () => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.enqueue({ type: 'text', text: 'DIST_HOOK_ORDER_DONE' })
    const query = h.track(h.sdk.query({
      prompt: 'observe callbacks',
      options: {
        ...base(h),
        hooks: {
          UserPromptSubmit: [{ hooks: [async () => ({
            systemMessage: 'SDK_CALLBACK_SUCCESS_OUTPUT',
          })] }],
          Stop: [{ hooks: [async () => {
            throw new Error('SDK_CALLBACK_SECRET_' + 'x'.repeat(2_000))
          }] }],
        },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    const order = eventOrder(result.messages)
    const resultIndex = order.indexOf('result')
    expect(order[0]).toBe('system:init')
    const responses = result.messages.filter(message =>
      message.type === 'system' && 'subtype' in message && message.subtype === 'hook_response',
    )
    const promptResponse = responses.find(message => JSON.stringify(message).includes('UserPromptSubmit'))!
    const stopResponse = responses.find(message => JSON.stringify(message).includes('Stop'))!
    expect(promptResponse).toMatchObject({
      outcome: 'success', output: 'SDK_CALLBACK_SUCCESS_OUTPUT',
    })
    expect(stopResponse).toMatchObject({
      outcome: 'error', output: 'Callback failed for Stop',
    })
    expect(JSON.stringify(stopResponse)).not.toContain('SDK_CALLBACK_SECRET')
    expect(JSON.stringify(stopResponse).length).toBeLessThan(500)
    for (const response of [promptResponse, stopResponse]) {
      const serialized = JSON.stringify(response)
      const hookEvent = response === promptResponse ? 'UserPromptSubmit' : 'Stop'
      const startedIndex = result.messages.findIndex(message =>
        JSON.stringify(message).includes('hook_started') && JSON.stringify(message).includes(hookEvent),
      )
      const responseIndex = result.messages.findIndex(message => message === response)
      expect(startedIndex).toBeGreaterThan(0)
      expect(responseIndex).toBeGreaterThan(startedIndex)
      expect(responseIndex).toBeLessThan(resultIndex)
      expect(serialized).toContain((result.messages[0] as { session_id: string }).session_id)
      expect(response).not.toHaveProperty('exit_code')
      expect(response).not.toHaveProperty('exitCode')
    }
    expect(JSON.stringify(result.messages)).not.toContain('SDK_CALLBACK_SECRET')
  }, TIMEOUT)

  test('async command emits owner-local started, progress, response, then result', async () => {
    const doneName = 'sdk-async-done'
    const releaseName = 'sdk-async-release'
    harness = await createSdkHarness({
      projectSettings: { hooks: {
        UserPromptSubmit: [{ hooks: [{
          type: 'command',
          command: `printf '{"async":true,"asyncTimeout":15000}\\n'; printf 'SDK_PROGRESS_ONE\\n'; sleep 1.2; printf 'SDK_PROGRESS_TWO\\n'; while [ ! -f '${releaseName}' ]; do sleep 0.05; done; printf '{"systemMessage":"SDK_ASYNC_DONE"}\\n'; printf done > '${doneName}'`,
        }] }],
      } },
    })
    const h = harness
    const done = join(h.sandbox.project, doneName)
    h.mock.enqueue(
      { type: 'text', text: 'SDK_ASYNC_FIRST_MODEL' },
      { type: 'text', text: 'SDK_ASYNC_FINAL_MODEL' },
    )
    let stopCalls = 0
    const query = h.track(h.sdk.query({
      prompt: 'observe async progress',
      options: {
        ...base(h),
        hooks: { Stop: [{ hooks: [async () => {
          stopCalls++
          if (stopCalls === 1) {
            while (!existsSync(done)) await Bun.sleep(10)
            await Bun.sleep(50)
            return { decision: 'block', reason: 'SDK_ASYNC_DELIVER_BEFORE_RESULT' }
          }
          return {}
        }] }] },
      },
    }))
    const messages: SDKMessage[] = []
    let error: unknown
    const pending = (async () => {
      try {
        while (true) {
          const next = await query.next()
          if (next.done) break
          messages.push(next.value)
        }
      } catch (caught) {
        error = caught
      }
    })()
    const release = join(h.sandbox.project, releaseName)
    try {
      await h.waitFor(() => messages.some(message => {
        const serialized = JSON.stringify(message)
        return serialized.includes('hook_progress') && serialized.includes('SDK_PROGRESS_TWO')
      }), 5_000)
    } finally {
      await writeFile(release, 'release')
    }
    await pending
    expect(error).toBeUndefined()
    const hookMessages = messages.filter(message => {
      const serialized = JSON.stringify(message)
      return serialized.includes('UserPromptSubmit') && serialized.includes('hook_')
    })
    const subtypes = hookMessages.map(message => JSON.stringify(message).match(/"subtype":"([^"]+)"/)?.[1])
    const started = subtypes.indexOf('hook_started')
    const progressOne = hookMessages.findIndex(message =>
      message.type === 'system' && 'subtype' in message && message.subtype === 'hook_progress' &&
      JSON.stringify(message).includes('SDK_PROGRESS_ONE'),
    )
    const progressTwo = hookMessages.findIndex(message =>
      message.type === 'system' && 'subtype' in message && message.subtype === 'hook_progress' &&
      JSON.stringify(message).includes('SDK_PROGRESS_TWO'),
    )
    const response = subtypes.indexOf('hook_response')
    const resultIndex = messages.findIndex(message => message.type === 'result')
    expect(started).toBeGreaterThanOrEqual(0)
    expect(progressOne).toBeGreaterThan(started)
    expect(progressTwo).toBeGreaterThan(progressOne)
    expect(response).toBeGreaterThan(progressTwo)
    expect(resultIndex).toBeGreaterThan(-1)
    expect(messages.findIndex(message => message === hookMessages[response])).toBeLessThan(resultIndex)
    const sessionId = (messages[0] as { session_id: string }).session_id
    const hookId = JSON.stringify(hookMessages[started]).match(/"hook_id":"([^"]+)"/)?.[1]
    expect(hookId).toBeTruthy()
    for (const message of hookMessages) {
      expect(JSON.stringify(message)).toContain(sessionId)
      expect(JSON.stringify(message)).toContain(hookId!)
    }
    expect(JSON.stringify(hookMessages[progressOne])).toContain('SDK_PROGRESS_ONE')
    expect(JSON.stringify(hookMessages[progressTwo])).toContain('SDK_PROGRESS_TWO')
    expect(hookMessages[response]).toMatchObject({ outcome: 'success', exit_code: 0 })
    expect(JSON.stringify(hookMessages[response])).toContain('SDK_ASYNC_DONE')
    expect(messages.at(-1)?.type).toBe('result')
  }, TIMEOUT)

  test('spilled stdout preserves terminal JSON beyond the display boundary', async () => {
    harness = await createSdkHarness({
      projectSettings: { hooks: { UserPromptSubmit: [{ hooks: [{
        type: 'command',
        command: `cat >/dev/null; printf '{"async":true,"asyncTimeout":15000}\\n'; printf 'LARGE_PROGRESS_%040000d\\n' 0; printf '{"systemMessage":"LARGE_PROGRESS_ASYNC_DONE"}\\n'; printf done > large-progress-done`,
      }] }] } },
    })
    const h = harness
    h.mock.enqueue(
      { type: 'text', text: 'LARGE_PROGRESS_FIRST_MODEL' },
      { type: 'text', text: 'LARGE_PROGRESS_FINAL_MODEL' },
    )
    let stopCalls = 0
    const query = h.track(h.sdk.query({
      prompt: 'large async progress',
      options: {
        ...base(h),
        hooks: { Stop: [{ hooks: [async () => {
          stopCalls++
          if (stopCalls === 1) {
            await waitFile(join(h.sandbox.project, 'large-progress-done'))
            await Bun.sleep(50)
            return { decision: 'block', reason: 'DELIVER_LARGE_PROGRESS_ASYNC' }
          }
          return {}
        }] }] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    expect(stopCalls).toBe(2)
    const terminalResponse = result.messages.find(message =>
      JSON.stringify(message).includes('hook_response') &&
      JSON.stringify(message).includes('LARGE_PROGRESS_ASYNC_DONE'),
    )
    expect(terminalResponse).toBeDefined()
    expect((terminalResponse as { stdout: string }).stdout.length).toBeLessThanOrEqual(30_000)
    const requests = h.mock.requests.filter(request => request.path === '/v1/messages')
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1]?.body)).toContain('LARGE_PROGRESS_ASYNC_DONE')
    expect(JSON.stringify(result.messages.at(-1))).toContain('result')
  }, TIMEOUT)

  test('two active owners do not exchange payloads or hook messages', async () => {
    harness = await createSdkHarness({
      projectSettings: { hooks: { UserPromptSubmit: [{ hooks: [{
        type: 'command',
        command: `input=$(cat); if [[ "$input" == *OWNER_A_PROMPT* ]]; then label=A; else label=B; fi; printf '%s' "$input" > "$label-input"; printf '{"async":true,"asyncTimeout":15000}\\n'; printf '%s_HOOK_MARKER_PROGRESS\\n' "$label"; printf started > "$label-started"; trap 'printf stopped > "$label-stopped"; exit 0' TERM INT; while [ ! -f "$label-release" ]; do sleep 0.05; done; printf '{"systemMessage":"%s_HOOK_MARKER_DONE"}\\n' "$label"; printf finished > "$label-finished"`,
      }] }] } },
    })
    const h = harness
    const gateA = createResponseGate()
    const gateB = createResponseGate()
    h.mock.setRouter(request => {
      const body = JSON.stringify(request.body)
      return body.includes('OWNER_A_PROMPT')
        ? { type: 'text', text: 'OWNER_A_RESPONSE', gate: gateA }
        : { type: 'text', text: 'OWNER_B_RESPONSE', gate: gateB }
    })
    const stopCalls = { A: 0, B: 0 }
    const makeOptions = (label: 'A' | 'B'): Options => ({
      ...base(h),
      hooks: { Stop: [{ hooks: [async () => {
        stopCalls[label]++
        if (stopCalls[label] === 1) {
          while (!existsSync(join(h.sandbox.project, `${label}-finished`))) await Bun.sleep(10)
          await Bun.sleep(50)
          return { decision: 'block', reason: `${label}_ASYNC_DELIVER` }
        }
        return {}
      }] }] },
    })
    const a = h.track(h.sdk.query({ prompt: 'OWNER_A_PROMPT', options: makeOptions('A') }))
    const b = h.track(h.sdk.query({ prompt: 'OWNER_B_PROMPT', options: makeOptions('B') }))
    const messagesA: SDKMessage[] = []
    const messagesB: SDKMessage[] = []
    const collectLive = async (
      query: Parameters<SdkHarness['collect']>[0],
      messages: SDKMessage[],
    ): Promise<unknown> => {
      try {
        while (true) {
          const next = await query.next()
          if (next.done) break
          messages.push(next.value)
        }
        return undefined
      } catch (error) {
        return error
      }
    }
    const pendingA = collectLive(a, messagesA)
    const pendingB = collectLive(b, messagesB)
    const inputsA: string[] = []
    const inputsB: string[] = []
    let errorA: unknown
    let errorB: unknown
    try {
      await waitFile(join(h.sandbox.project, 'A-input'))
      await waitFile(join(h.sandbox.project, 'B-input'))
      inputsA.push(await Bun.file(join(h.sandbox.project, 'A-input')).text())
      inputsB.push(await Bun.file(join(h.sandbox.project, 'B-input')).text())
      await h.waitFor(() => requestsCount(h) === 2)
      await h.waitFor(() =>
        messagesA.some(message => JSON.stringify(message).includes('hook_progress') && JSON.stringify(message).includes('A_HOOK_MARKER_PROGRESS')) &&
        messagesB.some(message => JSON.stringify(message).includes('hook_progress') && JSON.stringify(message).includes('B_HOOK_MARKER_PROGRESS')),
      5_000)
      await writeFile(join(h.sandbox.project, 'A-release'), 'release')
      await writeFile(join(h.sandbox.project, 'B-release'), 'release')
      gateA.release()
      gateB.release()
      ;[errorA, errorB] = await Promise.all([pendingA, pendingB])
    } finally {
      gateA.release()
      gateB.release()
      await writeFile(join(h.sandbox.project, 'A-release'), 'release').catch(() => {})
      await writeFile(join(h.sandbox.project, 'B-release'), 'release').catch(() => {})
    }
    expect(errorA).toBeUndefined()
    expect(errorB).toBeUndefined()
    expect(stopCalls).toEqual({ A: 2, B: 2 })
    expect(inputsA).toHaveLength(1)
    expect(inputsB).toHaveLength(1)
    expect(inputsA[0]).toContain('OWNER_A_PROMPT')
    expect(inputsA[0]).not.toContain('OWNER_B_PROMPT')
    expect(inputsB[0]).toContain('OWNER_B_PROMPT')
    expect(inputsB[0]).not.toContain('OWNER_A_PROMPT')
    const sessionA = inputsA[0]!.match(/"session_id":"([^"]+)"/)?.[1]
    const sessionB = inputsB[0]!.match(/"session_id":"([^"]+)"/)?.[1]
    expect(sessionA).toBeTruthy()
    expect(sessionB).toBeTruthy()
    expect(sessionA).not.toBe(sessionB)
    expect(inputsA[0]).toContain(`${sessionA}.jsonl`)
    expect(inputsB[0]).toContain(`${sessionB}.jsonl`)
    const promptA = inputsA[0]!.match(/"prompt_id":"([^"]+)"/)?.[1]
    const promptB = inputsB[0]!.match(/"prompt_id":"([^"]+)"/)?.[1]
    expect(promptA).toBeTruthy()
    expect(promptB).toBeTruthy()
    expect(promptA).not.toBe(promptB)
    const ownerEvidence = (messages: SDKMessage[], marker: 'A_HOOK_MARKER' | 'B_HOOK_MARKER') => {
      const hookMessages = messages.filter(message => {
        const serialized = JSON.stringify(message)
        return serialized.includes('UserPromptSubmit') && serialized.includes('hook_')
      })
      const subtypes = hookMessages.map(message => JSON.stringify(message).match(/"subtype":"([^"]+)"/)?.[1])
      const started = subtypes.indexOf('hook_started')
      const progress = hookMessages.findIndex(message =>
        JSON.stringify(message).includes('hook_progress') && JSON.stringify(message).includes(`${marker}_PROGRESS`),
      )
      const response = hookMessages.findIndex(message =>
        JSON.stringify(message).includes('hook_response') && JSON.stringify(message).includes(`${marker}_DONE`),
      )
      const result = messages.findIndex(message => message.type === 'result')
      expect(started).toBeGreaterThanOrEqual(0)
      expect(progress).toBeGreaterThan(started)
      expect(response).toBeGreaterThan(progress)
      expect(result).toBeGreaterThan(-1)
      expect(messages.findIndex(message => message === hookMessages[response])).toBeLessThan(result)
      const hookId = JSON.stringify(hookMessages[started]).match(/"hook_id":"([^"]+)"/)?.[1]
      expect(hookId).toBeTruthy()
      return { hookMessages, started, progress, response, hookId: hookId! }
    }
    const evidenceA = ownerEvidence(messagesA, 'A_HOOK_MARKER')
    const evidenceB = ownerEvidence(messagesB, 'B_HOOK_MARKER')
    for (const [messages, evidence, session] of [
      [messagesA, evidenceA, sessionA],
      [messagesB, evidenceB, sessionB],
    ] as const) {
      for (const index of [evidence.started, evidence.progress, evidence.response]) {
        expect(messages.find(message => message === evidence.hookMessages[index])).toMatchObject({
          session_id: session, hook_id: evidence.hookId,
        })
      }
    }
    const serializedA = JSON.stringify(messagesA)
    const serializedB = JSON.stringify(messagesB)
    expect(serializedA).toContain('OWNER_A_RESPONSE')
    expect(serializedA).not.toContain('OWNER_B_RESPONSE')
    expect(serializedB).toContain('OWNER_B_RESPONSE')
    expect(serializedB).not.toContain('OWNER_A_RESPONSE')
    expect(serializedA).not.toContain(sessionB!)
    expect(serializedA).not.toContain(evidenceB.hookId)
    expect(serializedA).not.toContain('B_HOOK_MARKER')
    expect(serializedB).not.toContain(sessionA!)
    expect(serializedB).not.toContain(evidenceA.hookId)
    expect(serializedB).not.toContain('A_HOOK_MARKER')
  }, TIMEOUT)

  test('initialization failure preserves a pending async owner and later delivery', async () => {
    harness = await createSdkHarness({
      projectSettings: { hooks: { UserPromptSubmit: [{ hooks: [{
        type: 'command',
        command: `cat >/dev/null; printf '{"async":true,"asyncTimeout":30000}\\n'; printf 'INIT_B_PROGRESS\\n'; printf started > init-b-started; trap 'printf stopped > init-b-stopped; exit 0' TERM INT; while [ ! -f init-b-release ]; do sleep 0.05; done; printf '{"systemMessage":"INIT_B_ASYNC_DONE"}\\n'; printf finished > init-b-finished`,
      }] }] } },
    })
    const h = harness
    const gateB = createResponseGate()
    let modelCalls = 0
    h.mock.setRouter(() => {
      modelCalls++
      return {
        type: 'text', text: `INIT_B_MODEL_${modelCalls}`,
        ...(modelCalls === 1 ? { gate: gateB } : {}),
      }
    })
    let otherCalls = 0
    let stopCalls = 0
    const other = h.track(h.sdk.query({
      prompt: 'OTHER_OWNER_SURVIVES',
      options: {
        ...base(h),
        hooks: {
          UserPromptSubmit: [{ hooks: [async () => { otherCalls++; return {} }] }],
          Stop: [{ hooks: [async () => {
            stopCalls++
            return stopCalls === 1 ? { decision: 'block', reason: 'INIT_B_DELIVER' } : {}
          }] }],
        },
      },
    }))
    const messages: SDKMessage[] = []
    const pending = (async (): Promise<unknown> => {
      try {
        while (true) {
          const next = await other.next()
          if (next.done) break
          messages.push(next.value)
        }
        return undefined
      } catch (error) {
        return error
      }
    })()
    try {
      await waitFile(join(h.sandbox.project, 'init-b-started'))
      await h.waitFor(() => messages.some(message => {
        const serialized = JSON.stringify(message)
        return serialized.includes('hook_progress') && serialized.includes('INIT_B_PROGRESS')
      }), 5_000)
      const failed = h.sdk.query({
        prompt: 'must not run',
        options: {
          ...base(h), thinkingConfig: { type: 'enabled' } as Options['thinkingConfig'],
        },
      })
      expect((await h.collect(failed)).error).toBeInstanceOf(Error)
      await failed.return(undefined).catch(() => {})
      await failed.return(undefined).catch(() => {})
      expect(existsSync(join(h.sandbox.project, 'init-b-stopped'))).toBe(false)
      expect(existsSync(join(h.sandbox.project, 'init-b-finished'))).toBe(false)

      await writeFile(join(h.sandbox.project, 'init-b-release'), 'release')
      await waitFile(join(h.sandbox.project, 'init-b-finished'))
      gateB.release()
      expect(await pending).toBeUndefined()
      expect(otherCalls).toBe(1)
      expect(stopCalls).toBe(2)
      expect(modelCalls).toBe(2)
      expect(JSON.stringify(h.mock.requests.at(-1)?.body)).toContain('INIT_B_ASYNC_DONE')
      expect(JSON.stringify(messages)).toContain('INIT_B_ASYNC_DONE')
      expect(existsSync(join(h.sandbox.project, 'init-b-stopped'))).toBe(false)
    } finally {
      gateB.release()
      await writeFile(join(h.sandbox.project, 'init-b-release'), 'release').catch(() => {})
      await other.close('init-failure-final-B').catch(() => {})
    }
  }, TIMEOUT)

  test.each(['exhaust', 'return', 'close', 'abort'] as const)('%s finalizes A while B stays pending and deliverable', async mode => {
    harness = await createSdkHarness({
      projectSettings: { hooks: { UserPromptSubmit: [{ hooks: [{
        type: 'command',
        command: `input=$(cat); if [[ "$input" == *OWNER_A* ]]; then label=a; else label=b; fi; printf '{"async":true,"asyncTimeout":30000}\\n'; printf '%s_PROGRESS\\n' "$label"; printf started > "$label-started"; trap 'printf stopped > "$label-stopped"; exit 0' TERM INT; while [ ! -f "$label-release" ]; do sleep 0.05; done; printf '{"systemMessage":"ASYNC_DONE_%s"}\\n' "$label"; printf finished > "$label-finished"`,
      }] }] } },
    })
    const h = harness
    const gateA = createResponseGate()
    const gateB = createResponseGate()
    const abortA = new AbortController()
    let modelB = 0
    h.mock.setRouter(request => {
      const body = JSON.stringify(request.body)
      if (body.includes('OWNER_A')) return { type: 'text', text: 'OWNER_A_MODEL', gate: gateA }
      modelB++
      return {
        type: 'text', text: `OWNER_B_MODEL_${modelB}`,
        ...(modelB === 1 ? { gate: gateB } : {}),
      }
    })
    let stopB = 0
    const a = h.track(h.sdk.query({
      prompt: 'OWNER_A start async',
      options: { ...base(h), abortController: abortA },
    }))
    const b = h.track(h.sdk.query({
      prompt: 'OWNER_B start async',
      options: {
        ...base(h),
        hooks: { Stop: [{ hooks: [async () => {
          stopB++
          if (stopB === 1) return { decision: 'block', reason: 'DELIVER_B_ASYNC' }
          return {}
        }] }] },
      },
    }))
    const collectLive = async (
      query: Parameters<SdkHarness['collect']>[0],
      messages: SDKMessage[],
    ): Promise<unknown> => {
      try {
        while (true) {
          const next = await query.next()
          if (next.done) break
          messages.push(next.value)
        }
        return undefined
      } catch (error) {
        return error
      }
    }
    const messagesA: SDKMessage[] = []
    const messagesB: SDKMessage[] = []
    let bDone = false
    const pendingA = collectLive(a, messagesA)
    const pendingB = collectLive(b, messagesB).finally(() => { bDone = true })
    try {
      await waitFile(join(h.sandbox.project, 'a-started'))
      await waitFile(join(h.sandbox.project, 'b-started'))
      await h.waitFor(() => requestsCount(h) === 2)
      await h.waitFor(() =>
        messagesA.some(message => {
          const serialized = JSON.stringify(message)
          return serialized.includes('hook_progress') && serialized.includes('a_PROGRESS')
        }) && messagesB.some(message => {
          const serialized = JSON.stringify(message)
          return serialized.includes('hook_progress') && serialized.includes('b_PROGRESS')
        }),
      5_000)

      gateA.release()
      if (mode === 'return') await a.return(undefined)
      if (mode === 'close') await a.close('wp2-close-A')
      if (mode === 'abort') {
        abortA.abort('wp2-abort-A')
        await a.return(undefined).catch(() => {})
      }
      await pendingA
      if (mode === 'exhaust') expect(await pendingA).toBeUndefined()
      await waitFile(join(h.sandbox.project, 'a-stopped'))
      expect(existsSync(join(h.sandbox.project, 'b-stopped'))).toBe(false)
      expect(existsSync(join(h.sandbox.project, 'b-finished'))).toBe(false)
      expect(bDone).toBe(false)

      await writeFile(join(h.sandbox.project, 'b-release'), 'release')
      await waitFile(join(h.sandbox.project, 'b-finished'))
      gateB.release()
      expect(await pendingB).toBeUndefined()
      expect(stopB).toBe(2)
      const requestsB = h.mock.requests.filter(request =>
        request.path === '/v1/messages' && JSON.stringify(request.body).includes('OWNER_B'),
      )
      expect(requestsB).toHaveLength(2)
      expect(JSON.stringify(requestsB[1]?.body)).toContain('ASYNC_DONE_b')
      expect(JSON.stringify(requestsB[1]?.body)).not.toContain('ASYNC_DONE_a')
      const responsesB = messagesB.filter(message =>
        JSON.stringify(message).includes('hook_response') && JSON.stringify(message).includes('UserPromptSubmit'),
      )
      expect(responsesB.some(message => JSON.stringify(message).includes('ASYNC_DONE_b'))).toBe(true)
      const terminalEvidence = (
        messages: SDKMessage[], progressMarker: 'a_PROGRESS' | 'b_PROGRESS', responseMarker?: 'ASYNC_DONE_b',
      ) => {
        const hookMessages = messages.filter(message => {
          const serialized = JSON.stringify(message)
          return serialized.includes('UserPromptSubmit') && serialized.includes('hook_')
        })
        const started = hookMessages.findIndex(message => JSON.stringify(message).includes('hook_started'))
        const progress = hookMessages.findIndex(message =>
          JSON.stringify(message).includes('hook_progress') && JSON.stringify(message).includes(progressMarker),
        )
        const response = responseMarker
          ? hookMessages.findIndex(message =>
              JSON.stringify(message).includes('hook_response') && JSON.stringify(message).includes(responseMarker),
            )
          : -1
        expect(started).toBeGreaterThanOrEqual(0)
        expect(progress).toBeGreaterThan(started)
        if (responseMarker) expect(response).toBeGreaterThan(progress)
        const sessionId = (messages[0] as { session_id: string }).session_id
        const hookId = JSON.stringify(hookMessages[started]).match(/"hook_id":"([^"]+)"/)?.[1]
        expect(sessionId).toBeTruthy()
        expect(hookId).toBeTruthy()
        for (const index of [started, progress, ...(response >= 0 ? [response] : [])]) {
          expect(hookMessages[index]).toMatchObject({ session_id: sessionId, hook_id: hookId })
        }
        for (const message of hookMessages.filter(message => JSON.stringify(message).includes('hook_response'))) {
          expect(message).toMatchObject({ session_id: sessionId, hook_id: hookId })
        }
        return { sessionId, hookId: hookId! }
      }
      const evidenceA = terminalEvidence(messagesA, 'a_PROGRESS')
      const evidenceB = terminalEvidence(messagesB, 'b_PROGRESS', 'ASYNC_DONE_b')
      const serializedA = JSON.stringify(messagesA)
      const serializedB = JSON.stringify(messagesB)
      expect(serializedA).toContain('a_PROGRESS')
      expect(serializedA).not.toContain('b_PROGRESS')
      expect(serializedA).not.toContain('ASYNC_DONE_b')
      expect(serializedA).not.toContain(evidenceB.sessionId)
      expect(serializedA).not.toContain(evidenceB.hookId)
      expect(serializedB).toContain('b_PROGRESS')
      expect(serializedB).toContain('ASYNC_DONE_b')
      expect(serializedB).not.toContain('a_PROGRESS')
      expect(serializedB).not.toContain('ASYNC_DONE_a')
      expect(serializedB).not.toContain(evidenceA.sessionId)
      expect(serializedB).not.toContain(evidenceA.hookId)
      const finalResponse = messagesB.findLastIndex(message =>
        JSON.stringify(message).includes('hook_response') && JSON.stringify(message).includes('UserPromptSubmit'),
      )
      expect(messagesB.slice(finalResponse + 1).filter(message =>
        JSON.stringify(message).includes('hook_progress'),
      )).toEqual([])
      expect(serializedA).not.toContain('OWNER_B_MODEL')
      expect(serializedB).not.toContain('OWNER_A_MODEL')
      expect(existsSync(join(h.sandbox.project, 'b-stopped'))).toBe(false)
      await b.close('wp2-close-B')
    } finally {
      gateA.release()
      gateB.release()
      await writeFile(join(h.sandbox.project, 'a-release'), 'release').catch(() => {})
      await writeFile(join(h.sandbox.project, 'b-release'), 'release').catch(() => {})
      await a.close('wp2-final-A').catch(() => {})
      await b.close('wp2-final-B').catch(() => {})
    }
  }, TIMEOUT)

  test('SDK_DEBUG does not write spilled async secrets to host stderr without hook events', async () => {
    const secret = 'SDK_HOST_STDERR_SECRET_' + 't'.repeat(2_000)
    harness = await createSdkHarness({
      projectSettings: { hooks: { UserPromptSubmit: [{ hooks: [{
        type: 'command',
        command: `cat >/dev/null; printf '{"async":true,"asyncTimeout":15000}\\n'; printf '%s\\n' "$WP2_TEST_SECRET"; printf '{"systemMessage":"HOST_STDERR_ASYNC_DONE"}\\n'`,
      }] }] } },
    })
    const h = harness
    h.mock.enqueue({ type: 'text', text: 'HOST_STDERR_MODEL_DONE' })
    const hostStderr: string[] = []
    const originalConsoleError = console.error
    console.error = (...args: unknown[]) => {
      hostStderr.push(args.map(value => String(value)).join(' '))
    }
    try {
      const query = h.track(h.sdk.query({
        prompt: 'debug stderr privacy',
        options: {
          ...base(h),
          includeHookEvents: false,
          env: { ...base(h).env, SDK_DEBUG: '1', WP2_TEST_SECRET: secret },
        },
      }))
      const result = await h.collect(query)
      expect(result.error).toBeUndefined()
      expect(result.messages.some(message => JSON.stringify(message).includes('hook_'))).toBe(false)
      await h.cleanup()
      harness = undefined
    } finally {
      console.error = originalConsoleError
    }
    const diagnostics = hostStderr.join('\n')
    expect(diagnostics).not.toContain('WP2_SPILLED_STDOUT')
    expect(diagnostics).not.toContain(secret)
  }, TIMEOUT)

  test('generator command diagnostics keep valid output and bound schema or malformed JSON secrets', async () => {
    const schemaSecret = 'SDK_GENERATOR_SCHEMA_SECRET_' + 's'.repeat(2_000)
    const malformedSecret = 'SDK_GENERATOR_MALFORMED_SECRET_' + 'm'.repeat(2_000)
    const expectedDiagnostic = 'Invalid hook output: expected JSON matching the hook output schema'
    harness = await createSdkHarness({
      projectSettings: { hooks: { UserPromptSubmit: [{ hooks: [{
        type: 'command',
        command: `input=$(cat); if [[ "$input" == *VALID_GENERATOR_CASE* ]]; then printf '%s\\n' '{"systemMessage":"VALID_GENERATOR_OUTPUT"}'; elif [[ "$input" == *SCHEMA_GENERATOR_CASE* ]]; then printf '{"continue":1,"secret":"%s"}\\n' "$WP2_SDK_GENERATOR_SCHEMA_SECRET"; else printf '{"systemMessage":"%s"\\n' "$WP2_SDK_GENERATOR_MALFORMED_SECRET"; fi`,
      }] }] } },
    })
    const h = harness
    for (const prompt of ['VALID_GENERATOR_CASE', 'SCHEMA_GENERATOR_CASE', 'MALFORMED_GENERATOR_CASE']) {
      h.mock.enqueue({ type: 'text', text: `MODEL_${prompt}_DONE` })
      const query = h.track(h.sdk.query({
        prompt,
        options: {
          ...base(h),
          env: {
            ...base(h).env,
            WP2_SDK_GENERATOR_SCHEMA_SECRET: schemaSecret,
            WP2_SDK_GENERATOR_MALFORMED_SECRET: malformedSecret,
          },
        },
      }))
      const result = await h.collect(query)
      expect(result.error).toBeUndefined()
      const response = result.messages.find(message =>
        JSON.stringify(message).includes('hook_response') &&
        JSON.stringify(message).includes('UserPromptSubmit'),
      )
      expect(response).toBeDefined()
      if (prompt === 'VALID_GENERATOR_CASE') {
        expect(response).toMatchObject({ outcome: 'success' })
        expect(JSON.stringify(response)).toContain('VALID_GENERATOR_OUTPUT')
        continue
      }
      const secret = prompt === 'SCHEMA_GENERATOR_CASE' ? schemaSecret : malformedSecret
      expect(response).toMatchObject({
        outcome: 'error',
        output: expectedDiagnostic,
        stdout: '',
        stderr: expectedDiagnostic,
      })
      expect(JSON.stringify(response).length).toBeLessThan(500)
      expect(JSON.stringify(result.messages)).not.toContain(secret)
      expect(JSON.stringify(result.messages)).not.toContain('Hook JSON output validation failed')
      expect(JSON.stringify(result.messages)).not.toContain('Expected schema')
    }
  }, TIMEOUT)

  test('OutsideREPL command diagnostics keep valid output and bound invalid JSON secrets', async () => {
    const schemaSecret = 'SDK_SCHEMA_SECRET_' + 's'.repeat(2_000)
    const malformedSecret = 'SDK_MALFORMED_SECRET_' + 'm'.repeat(2_000)
    const expectedDiagnostic = 'Invalid hook output: expected JSON matching the hook output schema'
    harness = await createSdkHarness({
      projectSettings: { hooks: { StopFailure: [{ hooks: [{
        type: 'command',
        command: `input=$(cat); if [[ "$input" == *VALID_OUTPUT_CASE* ]]; then printf '%s\\n' '{"systemMessage":"VALID_COMMAND_OUTPUT"}'; elif [[ "$input" == *SCHEMA_OUTPUT_CASE* ]]; then printf '%s\\n' '{"continue":"not-a-boolean","secret":"${schemaSecret}"}'; else printf '%s\\n' '{"systemMessage":"UNCLOSED","secret":"${malformedSecret}"'; fi`,
      }] }] } },
    })
    const h = harness
    for (const prompt of ['VALID_OUTPUT_CASE', 'SCHEMA_OUTPUT_CASE', 'MALFORMED_OUTPUT_CASE']) {
      h.mock.enqueue({
        type: 'error', status: 400,
        body: { type: 'error', error: { type: 'invalid_request_error', message: `ORIGINAL_${prompt}` } },
      })
      const query = h.track(h.sdk.query({ prompt, options: base(h) }))
      const result = await h.collect(query)
      expect(result.error).toBeInstanceOf(Error)
      expect((result.error as Error).message).toContain(`ORIGINAL_${prompt}`)
      const response = result.messages.find(message =>
        JSON.stringify(message).includes('hook_response') &&
        JSON.stringify(message).includes('StopFailure'),
      )
      expect(response).toBeDefined()
      if (prompt === 'VALID_OUTPUT_CASE') {
        expect(response).toMatchObject({ outcome: 'success' })
        expect(JSON.stringify(response)).toContain('VALID_COMMAND_OUTPUT')
        expect(JSON.stringify(response)).not.toContain(expectedDiagnostic)
        continue
      }
      const secret = prompt === 'SCHEMA_OUTPUT_CASE' ? schemaSecret : malformedSecret
      expect(response).toMatchObject({
        outcome: 'error',
        output: expectedDiagnostic,
        stdout: '',
        stderr: expectedDiagnostic,
      })
      expect(JSON.stringify(response)).not.toContain(secret)
      expect(JSON.stringify(response)).not.toContain('not-a-boolean')
      expect(JSON.stringify(response)).not.toContain('UNCLOSED')
      expect(JSON.stringify(response).length).toBeLessThan(500)
    }
  }, TIMEOUT)

  test('OutsideREPL HTTP diagnostics bound schema and malformed JSON secrets', async () => {
    const schemaSecret = 'SDK_HTTP_SCHEMA_SECRET_' + 's'.repeat(2_000)
    const malformedSecret = 'SDK_HTTP_MALFORMED_SECRET_' + 'm'.repeat(2_000)
    const expectedDiagnostic = 'Invalid hook output: expected JSON matching the hook output schema'
    const server = Bun.serve({
      port: 0,
      fetch: async request => {
        const input = await request.text()
        return new Response(
          input.includes('SCHEMA_HTTP_OUTSIDE')
            ? JSON.stringify({ continue: 1, secret: schemaSecret })
            : `{"systemMessage":"${malformedSecret}"`,
          { headers: { 'content-type': 'application/json' } },
        )
      },
    })
    try {
      harness = await createSdkHarness({
        projectSettings: { hooks: { StopFailure: [{ hooks: [{
          type: 'http', url: `http://127.0.0.1:${server.port}`,
        }] }] } },
      })
      const h = harness
      for (const prompt of ['SCHEMA_HTTP_OUTSIDE', 'MALFORMED_HTTP_OUTSIDE']) {
        h.mock.enqueue({
          type: 'error', status: 400,
          body: { type: 'error', error: { type: 'invalid_request_error', message: `ORIGINAL_${prompt}` } },
        })
        const query = h.track(h.sdk.query({ prompt, options: base(h) }))
        const result = await h.collect(query)
        expect(result.error).toBeInstanceOf(Error)
        expect((result.error as Error).message).toContain(`ORIGINAL_${prompt}`)
        const response = result.messages.find(message =>
          JSON.stringify(message).includes('hook_response') &&
          JSON.stringify(message).includes('StopFailure'),
        )
        expect(response).toMatchObject({
          outcome: 'error',
          output: expectedDiagnostic,
          stdout: '',
          stderr: expectedDiagnostic,
        })
        expect(JSON.stringify(response).length).toBeLessThan(500)
        expect(JSON.stringify(result.messages)).not.toContain(
          prompt === 'SCHEMA_HTTP_OUTSIDE' ? schemaSecret : malformedSecret,
        )
        expect(JSON.stringify(result.messages)).not.toContain('Hook JSON output validation failed')
        expect(JSON.stringify(result.messages)).not.toContain('Expected schema')
      }
    } finally {
      server.stop(true)
    }
  }, TIMEOUT)

  test('async StopFailure emits one registry terminal response before the error result', async () => {
    harness = await createSdkHarness({
      projectSettings: { hooks: { StopFailure: [{ hooks: [{
        type: 'command',
        command: `cat >/dev/null; printf '{"async":true,"asyncTimeout":15000}\\n'; printf 'STOP_FAILURE_ASYNC_PROGRESS\\n'; sleep 0.2; printf '{"systemMessage":"STOP_FAILURE_ASYNC_DONE"}\\n'; printf done > stop-failure-async-done`,
      }] }] } },
    })
    const h = harness
    h.mock.enqueue({
      type: 'error', status: 400,
      body: { type: 'error', error: { type: 'invalid_request_error', message: 'STOP_FAILURE_ASYNC_ORIGINAL' } },
    })
    const query = h.track(h.sdk.query({
      prompt: 'async failure ordering',
      options: {
        ...base(h),
        hooks: { StopFailure: [{ hooks: [async () => {
          await waitFile(join(h.sandbox.project, 'stop-failure-async-done'))
          await Bun.sleep(50)
          return {}
        }] }] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeInstanceOf(Error)
    expect((result.error as Error).message).toContain('STOP_FAILURE_ASYNC_ORIGINAL')
    const terminalResponse = result.messages.find(message =>
      JSON.stringify(message).includes('hook_response') &&
      JSON.stringify(message).includes('STOP_FAILURE_ASYNC_DONE'),
    )
    expect(terminalResponse).toBeDefined()
    const hookId = JSON.stringify(terminalResponse).match(/"hook_id":"([^"]+)"/)?.[1]
    expect(hookId).toBeTruthy()
    const commandMessages = result.messages.filter(message =>
      JSON.stringify(message).includes(`"hook_id":"${hookId}"`),
    )
    const responses = commandMessages.filter(message =>
      JSON.stringify(message).includes('hook_response'),
    )
    expect(responses).toHaveLength(1)
    expect(responses[0]).toMatchObject({ outcome: 'success', exit_code: 0 })
    const serializedOrder = result.messages.map(message => JSON.stringify(message))
    const startedIndex = serializedOrder.findIndex(message =>
      message.includes('hook_started') && message.includes(`"hook_id":"${hookId}"`),
    )
    const responseIndex = result.messages.findIndex(message => message === responses[0])
    const resultIndex = result.messages.findIndex(message => message.type === 'result')
    expect(startedIndex).toBeGreaterThanOrEqual(0)
    expect(responseIndex).toBeGreaterThan(startedIndex)
    expect(resultIndex).toBeGreaterThan(responseIndex)
  }, TIMEOUT)

  test('StopFailure hook response precedes the preserved terminal error result', async () => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.enqueue({
      type: 'error', status: 400,
      body: { type: 'error', error: { type: 'invalid_request_error', message: 'DIST_STOP_FAILURE_ERROR' } },
    })
    const query = h.track(h.sdk.query({
      prompt: 'failure ordering',
      options: { ...base(h), hooks: { StopFailure: [{ hooks: [async () => ({})] }] } },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeInstanceOf(Error)
    expect((result.error as Error).message).toContain('DIST_STOP_FAILURE_ERROR')
    const serialized = result.messages.map(message => JSON.stringify(message))
    const hookIndex = serialized.findIndex(message => message.includes('hook_response') && message.includes('StopFailure'))
    const resultIndex = result.messages.findIndex(message => message.type === 'result')
    expect(hookIndex).toBeGreaterThanOrEqual(0)
    expect(resultIndex).toBeGreaterThan(hookIndex)
  }, TIMEOUT)
})
