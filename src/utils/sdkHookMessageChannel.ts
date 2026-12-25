import type { SDKMessage } from '../entrypoints/sdk/coreTypes.js'

type Waiter = {
  resolve(result: IteratorResult<SDKMessage, void>): void
  reject(error: unknown): void
  signal?: AbortSignal
  onAbort?: () => void
}

export class SdkHookMessageChannel {
  private values: SDKMessage[] = []
  private waiter: Waiter | undefined
  private closed = false
  private failed = false
  private failure: unknown

  get bufferedCount(): number { return this.values.length }
  get hasWaiter(): boolean { return this.waiter !== undefined }
  get isClosed(): boolean { return this.closed }

  push(message: SDKMessage): void {
    if (this.closed) return
    if (this.waiter) {
      const waiter = this.takeWaiter()
      waiter.resolve({ done: false, value: message })
      return
    }
    this.values.push(message)
  }

  next(waitSignal?: AbortSignal): Promise<IteratorResult<SDKMessage, void>> {
    if (this.values.length > 0) {
      return Promise.resolve({ done: false, value: this.values.shift()! })
    }
    if (this.failed) return Promise.reject(this.failure)
    if (this.closed || waitSignal?.aborted) {
      return Promise.resolve({ done: true, value: undefined })
    }
    if (this.waiter) throw new Error('Only one pending SDK hook read is allowed')
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { resolve, reject }
      if (waitSignal) {
        waiter.signal = waitSignal
        waiter.onAbort = () => {
          if (this.waiter === waiter) this.takeWaiter()
          resolve({ done: true, value: undefined })
        }
        waitSignal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      this.waiter = waiter
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.waiter) this.takeWaiter().resolve({ done: true, value: undefined })
  }

  fail(error: unknown): void {
    if (this.closed || this.failed) return
    this.closed = true
    this.failed = true
    this.failure = error
    if (this.waiter) this.takeWaiter().reject(error)
  }

  drain(): SDKMessage[] { return this.values.splice(0) }

  private takeWaiter(): Waiter {
    const waiter = this.waiter!
    this.waiter = undefined
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort)
    }
    return waiter
  }
}

type MergeWinner =
  | { source: 'ask'; result: IteratorResult<SDKMessage, void> }
  | { source: 'hook'; result: IteratorResult<SDKMessage, void> }

export async function* mergeSdkAskWithHooks(
  askIterator: AsyncGenerator<SDKMessage, void>,
  hookMessages: SdkHookMessageChannel,
  cancelAsk: () => void,
): AsyncGenerator<SDKMessage, void> {
  let askDone = false
  let hookDone = false
  let preferHook = false
  let pendingAsk: Promise<MergeWinner> | undefined
  let pendingHook: Promise<MergeWinner> | undefined
  const hookWait = new AbortController()
  let primaryError: unknown

  try {
    while (!askDone) {
      pendingAsk ??= askIterator.next().then(result => ({ source: 'ask' as const, result }))
      if (!hookDone) {
        pendingHook ??= hookMessages.next(hookWait.signal).then(result => ({ source: 'hook' as const, result }))
      }
      const candidates: Promise<MergeWinner>[] = hookDone
        ? [pendingAsk]
        : preferHook
          ? [pendingHook!, pendingAsk]
          : [pendingAsk, pendingHook!]
      const winner = await Promise.race(candidates)
      if (winner.source === 'hook') {
        pendingHook = undefined
        if (winner.result.done) {
          hookDone = true
          continue
        }
        preferHook = false
        yield winner.result.value
        continue
      }
      pendingAsk = undefined
      preferHook = true
      if (winner.result.done) {
        askDone = true
        break
      }
      if (winner.result.value.type === 'result') {
        // A result is a terminal-order barrier: every already-ready hook value
        // is delivered first, but a still-waiting hook is never awaited here.
        if (pendingHook && !hookMessages.hasWaiter) {
          const readyHook = await pendingHook
          pendingHook = undefined
          if (readyHook.source === 'hook' && !readyHook.result.done) {
            yield readyHook.result.value
          }
        }
        for (const message of hookMessages.drain()) yield message
      }
      yield winner.result.value
    }
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    hookWait.abort()
    let hookError: unknown
    if (pendingHook) {
      try {
        const result = await pendingHook
        if (result.source === 'hook' && !result.result.done) {
          yield result.result.value
        }
      } catch (error) { hookError = error }
    }
    for (const message of hookMessages.drain()) yield message
    if (!askDone) {
      try {
        cancelAsk()
        if (pendingAsk) await pendingAsk.catch(() => {})
        await askIterator.return(undefined)
      } catch (error) {
        if (primaryError === undefined) throw error
      }
    }
    if (primaryError === undefined && hookError !== undefined) throw hookError
  }
}
