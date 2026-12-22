export type SandboxLifecycleLease = {
  release(): void
}

// sandbox-runtime keeps its proxy policy and parts of wrap generation in
// process-global state. A query owns that state until every command, hook and
// cleanup continuation belonging to the query has finished.
let tail: Promise<void> = Promise.resolve()

export async function acquireSandboxLifecycleLease(): Promise<SandboxLifecycleLease> {
  const predecessor = tail
  let grant!: () => void
  tail = new Promise<void>(resolve => {
    grant = resolve
  })

  // Deliberately not abortable: once setup commits to the queue it must either
  // finish initialization and clean up, or fail and clean up. Abandoning only
  // the wait would leave the query's committed initialization untracked.
  await predecessor

  let released = false
  return {
    release() {
      if (released) return
      released = true
      grant()
    },
  }
}
