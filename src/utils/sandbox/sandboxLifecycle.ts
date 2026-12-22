export type SandboxLifecycleLease = {
  release(): void
}

// sandbox-runtime keeps its proxy policy and parts of wrap generation in
// process-global state. A query owns that state until every command, hook and
// cleanup continuation belonging to the query has finished.
let tail: Promise<void> = Promise.resolve()

export async function acquireSandboxLifecycleLease(
  signal?: AbortSignal,
): Promise<SandboxLifecycleLease> {
  if (signal?.aborted) {
    throw signal.reason ?? new Error('Sandbox lifecycle lease acquisition aborted')
  }
  const predecessor = tail
  let grant!: () => void
  tail = new Promise<void>(resolve => {
    grant = resolve
  })

  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(signal?.reason ?? new Error('Sandbox lifecycle lease acquisition aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
  try {
    // Cancelling this acquisition must not cancel the predecessor barrier:
    // successors still wait for the active owner before taking the runtime.
    await (signal ? Promise.race([predecessor, aborted]) : predecessor)
    if (signal?.aborted) {
      throw signal.reason ?? new Error('Sandbox lifecycle lease acquisition aborted')
    }
  } catch (error) {
    void predecessor.then(grant)
    throw error
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }

  let released = false
  return {
    release() {
      if (released) return
      released = true
      grant()
    },
  }
}
