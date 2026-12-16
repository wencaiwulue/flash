const NO_VALUE = Symbol('NO_VALUE')

export async function lastX<A>(as: AsyncGenerator<A>): Promise<A> {
  let lastValue: A | typeof NO_VALUE = NO_VALUE
  for await (const a of as) {
    lastValue = a
  }
  if (lastValue === NO_VALUE) {
    throw new Error('No items in generator')
  }
  return lastValue
}

export async function returnValue<A>(
  as: AsyncGenerator<unknown, A>,
): Promise<A> {
  let e
  do {
    e = await as.next()
  } while (!e.done)
  return e.value
}

type QueuedGenerator<A> = {
  done: boolean | void
  value: A | void
  generator: AsyncGenerator<A, void>
  promise: Promise<QueuedGenerator<A>>
}

// Run all generators concurrently up to a concurrency cap, yielding values as they come in
export async function* all<A>(
  generators: AsyncGenerator<A, void>[],
  concurrencyCap = Infinity,
  batchAbortController?: AbortController,
): AsyncGenerator<A, void> {
  const waiting = [...generators]
  const promises = new Set<Promise<QueuedGenerator<A>>>()
  const pendingGenerators = new Set<AsyncGenerator<A, void>>()
  const next = (generator: AsyncGenerator<A, void>) => {
    pendingGenerators.add(generator)
    const promise: Promise<QueuedGenerator<A>> = generator.next().then(
      ({ done, value }) => {
        pendingGenerators.delete(generator)
        return {
          done,
          value,
          generator,
          promise,
        }
      },
      error => {
        pendingGenerators.delete(generator)
        throw error
      },
    )
    promise.catch(() => {})
    return promise
  }

  try {
    while (promises.size < concurrencyCap && waiting.length > 0) {
      const generator = waiting.shift()!
      promises.add(next(generator))
    }

    while (promises.size > 0) {
      const { done, value, generator, promise } = await Promise.race(promises)
      promises.delete(promise)
      if (!done) {
        if (value !== undefined) yield value
        promises.add(next(generator))
      } else if (waiting.length > 0) {
        const nextGenerator = waiting.shift()!
        promises.add(next(nextGenerator))
      }
    }
  } finally {
    batchAbortController?.abort()
    const returnsToAwait: Promise<IteratorResult<A, void>>[] = []
    for (const generator of generators) {
      const returnPromise = generator.return(undefined)
      if (pendingGenerators.has(generator)) {
        returnPromise.catch(() => {})
      } else {
        returnsToAwait.push(returnPromise)
      }
    }
    await Promise.allSettled(returnsToAwait)
  }
}

export async function toArray<A>(
  generator: AsyncGenerator<A, void>,
): Promise<A[]> {
  const result: A[] = []
  for await (const a of generator) {
    result.push(a)
  }
  return result
}

export async function* fromArray<T>(values: T[]): AsyncGenerator<T, void> {
  for (const value of values) {
    yield value
  }
}
