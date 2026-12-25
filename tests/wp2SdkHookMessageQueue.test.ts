import { describe, expect, test } from 'bun:test'
import type { SDKMessage } from '../src/entrypoints/sdk/coreTypes.ts'
import {
  SdkHookMessageChannel,
  mergeSdkAskWithHooks,
} from '../src/utils/sdkHookMessageChannel.ts'

function message(marker: string): SDKMessage {
  return { type: 'system', subtype: 'hook_progress', marker } as SDKMessage
}

describe('SdkHookMessageChannel', () => {
  test('closes and cancels a single waiter without leaking its listener', async () => {
    const channel = new SdkHookMessageChannel()
    const controller = new AbortController()
    const waiting = channel.next(controller.signal)
    controller.abort()
    expect((await waiting).done).toBe(true)
    expect(channel.hasWaiter).toBe(false)
    channel.push(message('after-cancel'))
    expect((await channel.next()).value).toMatchObject({ marker: 'after-cancel' })
    const closed = channel.next()
    channel.close()
    expect((await closed).done).toBe(true)
    expect(channel.hasWaiter).toBe(false)
  })

  test('drains buffered values before surfacing failure and rejects a waiting reader', async () => {
    const channel = new SdkHookMessageChannel()
    const boom = new Error('hook channel failed')
    channel.push(message('buffered'))
    channel.fail(boom)
    expect((await channel.next()).value).toMatchObject({ marker: 'buffered' })
    await expect(channel.next()).rejects.toBe(boom)
    const other = new SdkHookMessageChannel()
    const waiting = other.next()
    other.fail(boom)
    await expect(waiting).rejects.toBe(boom)
    expect(other.hasWaiter).toBe(false)
  })
})

describe('mergeSdkAskWithHooks', () => {
  test('delivers progress while the model is gated without concurrent ask.next', async () => {
    let resolveModel!: (value: SDKMessage) => void
    const modelGate = new Promise<SDKMessage>(resolve => { resolveModel = resolve })
    let lastAskNext: Promise<IteratorResult<SDKMessage, void>> | undefined
    let nextCalls = 0
    let closed = false
    async function* ask(): AsyncGenerator<SDKMessage, void> {
      try {
        nextCalls++
        yield await modelGate
      } finally {
        closed = true
      }
    }
    const iterator = ask()
    const tracked: AsyncGenerator<SDKMessage, void> = {
      next() {
        const next = iterator.next()
        lastAskNext = next
        return next
      },
      return: value => iterator.return(value),
      throw: error => iterator.throw(error),
      [Symbol.asyncIterator]() { return this },
    }
    const channel = new SdkHookMessageChannel()
    const merged = mergeSdkAskWithHooks(tracked, channel, () => {})
    const first = merged.next()
    channel.push(message('ONE'))
    expect((await first).value).toMatchObject({ marker: 'ONE' })
    const second = merged.next()
    channel.push(message('TWO'))
    expect((await second).value).toMatchObject({ marker: 'TWO' })
    expect(nextCalls).toBe(1)
    resolveModel(message('model'))
    await lastAskNext
    channel.push(message('queued'))
    const third = merged.next()
    expect((await third).value).toMatchObject({ marker: 'model' })
    expect((await merged.next()).value).toMatchObject({ marker: 'queued' })
    expect((await merged.next()).done).toBe(true)
    expect(closed).toBe(true)
    expect(channel.hasWaiter).toBe(false)
  })

  test('delivers an already-ready hook response before the result', async () => {
    let resolveResult!: (value: SDKMessage) => void
    const resultGate = new Promise<SDKMessage>(resolve => { resolveResult = resolve })
    async function* ask(): AsyncGenerator<SDKMessage, void> {
      yield await resultGate
    }
    const channel = new SdkHookMessageChannel()
    const merged = mergeSdkAskWithHooks(ask(), channel, () => {})
    const first = merged.next()
    channel.push(message('started'))
    expect((await first).value).toMatchObject({ marker: 'started' })
    channel.push(message('response'))
    resolveResult({ type: 'result', subtype: 'success' } as SDKMessage)
    const second = merged.next()
    expect((await second).value).toMatchObject({ marker: 'response' })
    expect((await merged.next()).value).toMatchObject({ type: 'result' })
    expect((await merged.next()).done).toBe(true)
  })

  test('drains a queued hook before preserving the primary ask error', async () => {
    const boom = new Error('model failed')
    let rejectModel!: (error: Error) => void
    const gate = new Promise<SDKMessage>((_, reject) => { rejectModel = reject })
    async function* ask(): AsyncGenerator<SDKMessage, void> {
      await gate
      yield message('unreachable')
    }
    const channel = new SdkHookMessageChannel()
    const merged = mergeSdkAskWithHooks(ask(), channel, () => {})
    const first = merged.next()
    channel.push(message('first'))
    expect((await first).value).toMatchObject({ marker: 'first' })
    const terminal = merged.next()
    rejectModel(boom)
    queueMicrotask(() => channel.push(message('drained')))
    expect((await terminal).value).toMatchObject({ marker: 'drained' })
    await expect(merged.next()).rejects.toBe(boom)
    expect(channel.hasWaiter).toBe(false)
  })
})
