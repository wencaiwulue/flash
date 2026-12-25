import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { SDKAssistantMessage, SDKMessage } from '../src/entrypoints/sdk/coreTypes.ts'
Object.assign(globalThis, { MACRO: {
  VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
  VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
} })
const { clearRegisteredHooks, registerHookCallbacks } = await import('../src/bootstrap/state.ts')
const {
  CompletedMessageDisplay,
  InteractiveMessageDisplay,
} = await import('../src/utils/hooks/messageDisplay.ts')

beforeEach(() => clearRegisteredHooks())
afterEach(() => clearRegisteredHooks())
function deferred() {
  let release!: () => void
  return { promise: new Promise<void>(resolve => { release = resolve }), release: () => release() }
}
function assistant(content: unknown[]): SDKAssistantMessage {
  return {
    type: 'assistant', parent_tool_use_id: null, session_id: 's', uuid: crypto.randomUUID(),
    message: {
      id: 'msg_api_id_must_not_be_hook_message_id', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
      content, stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  } as SDKAssistantMessage
}

describe('WP2-B MessageDisplay', () => {
  test('interactive emits complete lines, 100ms partial, final empty delta and stable IDs', async () => {
    const inputs: Record<string, unknown>[] = []
    const displayed: string[] = []
    registerHookCallbacks({ MessageDisplay: [{ hooks: [{
      type: 'callback', callback: async input => {
        inputs.push(input as unknown as Record<string, unknown>)
        return { hookSpecificOutput: { hookEventName: 'MessageDisplay', displayContent: String((input as { delta: string }).delta).toUpperCase() } }
      },
    }] }] })
    const state = new InteractiveMessageDisplay({ turnId: 'turn-1', onDelta: value => displayed.push(value) })
    await state.push('first\nsecond\n')
    await state.push('partial')
    await Bun.sleep(140)
    await state.finish()
    expect(displayed).toEqual(['FIRST\n', 'SECOND\n', 'PARTIAL', ''])
    expect(inputs.map(input => input.index)).toEqual([0, 1, 2, 3])
    expect(inputs.map(input => input.final)).toEqual([false, false, false, true])
    expect(new Set(inputs.map(input => input.turn_id))).toEqual(new Set(['turn-1']))
    expect(state.messageId).toBe(inputs[0]!.message_id)
    expect(inputs[0]!.message_id).toBe(inputs[3]!.message_id)
    expect(inputs[0]!.message_id).not.toBe('msg_api_id_must_not_be_hook_message_id')
  })

  test('at most three hooks are in flight and failed batch alone falls back to raw text', async () => {
    const gates = Array.from({ length: 5 }, deferred)
    let active = 0
    let maxActive = 0
    const displayed: string[] = []
    registerHookCallbacks({ MessageDisplay: [{ hooks: [{
      type: 'callback', async callback(input) {
        const index = (input as { index: number }).index
        active++
        maxActive = Math.max(maxActive, active)
        await gates[index]!.promise
        active--
        if (index === 1) throw new Error('batch failure')
        return { hookSpecificOutput: { hookEventName: 'MessageDisplay', displayContent: `R${index}` } }
      },
    }] }] })
    const state = new InteractiveMessageDisplay({ turnId: 'turn', onDelta: value => displayed.push(value) })
    for (let index = 0; index < 5; index++) await state.push(`raw${index}\n`)
    await Bun.sleep(30)
    expect(maxActive).toBe(3)
    gates.forEach(gate => gate.release())
    await state.finish()
    expect(displayed.slice(0, 5)).toEqual(['R0', 'raw1\n', 'R2', 'R3', 'R4'])
  })

  test('final waits for earlier in-flight hooks', async () => {
    const gate = deferred()
    const inputs: Array<{ final: boolean }> = []
    registerHookCallbacks({ MessageDisplay: [{ hooks: [{
      type: 'callback', async callback(input) {
        const fields = input as unknown as { final: boolean; delta: string }
        inputs.push({ final: fields.final })
        if (!fields.final) await gate.promise
        return { hookSpecificOutput: { hookEventName: 'MessageDisplay', displayContent: fields.delta } }
      },
    }] }] })
    const state = new InteractiveMessageDisplay({ turnId: 'turn', onDelta: () => {} })
    await state.push('raw\n')
    const finishing = state.finish()
    await Bun.sleep(30)
    expect(inputs).toEqual([{ final: false }])
    gate.release()
    await finishing
    expect(inputs).toEqual([{ final: false }, { final: true }])
  })

  test('abandoned suppresses every late emission', async () => {
    const gate = deferred()
    const displayed: string[] = []
    registerHookCallbacks({ MessageDisplay: [{ hooks: [{
      type: 'callback', async callback() {
        await gate.promise
        return { hookSpecificOutput: { hookEventName: 'MessageDisplay', displayContent: 'LATE' } }
      },
    }] }] })
    const state = new InteractiveMessageDisplay({ turnId: 'turn', onDelta: value => displayed.push(value) })
    await state.push('raw\n')
    state.abandon()
    gate.release()
    await state.finish()
    expect(displayed).toEqual([])
  })

  test('completed transform accepts empty replacement, clears later text blocks and preserves non-text', async () => {
    const inputs: Record<string, unknown>[] = []
    registerHookCallbacks({ MessageDisplay: [{ hooks: [{
      type: 'callback', async callback(input) {
        inputs.push(input as unknown as Record<string, unknown>)
        return { hookSpecificOutput: { hookEventName: 'MessageDisplay', displayContent: '' } }
      },
    }] }] })
    const original = assistant([
      { type: 'text', text: 'ONE' },
      { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/tmp/a' } },
      { type: 'text', text: 'TWO' },
    ])
    const display = new CompletedMessageDisplay()
    const transformed = await display.transform(original)
    if (transformed.type !== 'assistant') throw new Error('wrong type')
    expect(transformed.message.content).toEqual([
      { type: 'text', text: '' },
      { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/tmp/a' } },
      { type: 'text', text: '' },
    ])
    expect(original.message.content[0]).toEqual({ type: 'text', text: 'ONE' })
    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toMatchObject({ index: 0, final: true, delta: 'ONETWO' })
    expect(inputs[0]!.message_id).not.toBe('msg_api_id_must_not_be_hook_message_id')
    const result = {
      type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1,
      num_turns: 1, result: 'ONETWO', stop_reason: 'end_turn', session_id: 's', total_cost_usd: 0,
      usage: {}, modelUsage: {}, permission_denials: [], uuid: crypto.randomUUID(),
    } as SDKMessage
    expect(await display.transform(result)).toMatchObject({ result: '' })
  })

  test('turn id survives tool results and replay/meta users until the next real prompt', async () => {
    const inputs: Array<{ turn_id: string; delta: string }> = []
    registerHookCallbacks({ MessageDisplay: [{ hooks: [{
      type: 'callback', async callback(input) {
        const fields = input as unknown as { turn_id: string; delta: string }
        inputs.push(fields)
        return { hookSpecificOutput: { hookEventName: 'MessageDisplay', displayContent: fields.delta } }
      },
    }] }] })
    const display = new CompletedMessageDisplay()
    await display.transform(assistant([{ type: 'text', text: 'A1' }]))
    await display.transform({
      type: 'user', uuid: 'tool-result', session_id: 's', parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'OK' }] },
      toolUseResult: { content: 'OK' },
    } as unknown as SDKMessage)
    await display.transform(assistant([{ type: 'text', text: 'A2' }]))
    await display.transform({
      type: 'user', uuid: 'meta-user', isMeta: true, session_id: 's', parent_tool_use_id: null,
      message: { role: 'user', content: 'META' },
    } as unknown as SDKMessage)
    await display.transform({
      type: 'user', uuid: 'replay-user', isReplay: true, session_id: 's', parent_tool_use_id: null,
      message: { role: 'user', content: 'REPLAY' },
    } as unknown as SDKMessage)
    await display.transform(assistant([{ type: 'text', text: 'A3' }]))
    await display.transform({
      type: 'user', uuid: 'next-real-prompt', session_id: 's', parent_tool_use_id: null,
      message: { role: 'user', content: 'NEXT' },
    } as unknown as SDKMessage)
    await display.transform(assistant([{ type: 'text', text: 'A4' }]))
    expect(inputs.map(input => input.delta)).toEqual(['A1', 'A2', 'A3', 'A4'])
    expect(inputs[1]!.turn_id).toBe(inputs[0]!.turn_id)
    expect(inputs[2]!.turn_id).toBe(inputs[0]!.turn_id)
    expect(inputs[3]!.turn_id).toBe('next-real-prompt')
  })

  test('per-hook timeout falls back to the original assistant', async () => {
    registerHookCallbacks({ MessageDisplay: [{ hooks: [{
      type: 'callback', timeout: 0.02, callback: async (_input, _id, signal) => {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 5_000)
          signal?.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
        })
        return { hookSpecificOutput: { hookEventName: 'MessageDisplay', displayContent: 'LATE_REPLACEMENT' } }
      },
    }] }] })
    const original = assistant([{ type: 'text', text: 'TIMEOUT_ORIGINAL' }])
    const transformed = await new CompletedMessageDisplay().transform(original)
    expect(transformed).toMatchObject({ message: { content: [{ type: 'text', text: 'TIMEOUT_ORIGINAL' }] } })
  })

  test('tool-only and failed/timeout hooks preserve original and result uses replacement only', async () => {
    let calls = 0
    registerHookCallbacks({ MessageDisplay: [{ hooks: [{
      type: 'callback', async callback() { calls++; throw new Error('failure') },
    }] }] })
    const display = new CompletedMessageDisplay()
    const toolOnly = assistant([{ type: 'tool_use', id: 't', name: 'Read', input: {} }])
    expect(await display.transform(toolOnly)).toBe(toolOnly)
    expect(calls).toBe(0)
    const original = assistant([{ type: 'text', text: 'ORIGINAL' }])
    const fallback = await display.transform(original)
    expect(fallback).toMatchObject({ message: { content: [{ type: 'text', text: 'ORIGINAL' }] } })
    expect(fallback).not.toBe(original)
    const result = {
      type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1,
      num_turns: 1, result: 'ORIGINAL', stop_reason: 'end_turn', session_id: 's', total_cost_usd: 0,
      usage: {}, modelUsage: {}, permission_denials: [], uuid: crypto.randomUUID(),
    } as SDKMessage
    expect(await display.transform(result)).toMatchObject({ result: 'ORIGINAL' })
  })
})
