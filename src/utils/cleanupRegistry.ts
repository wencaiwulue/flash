/**
 * Global registry for cleanup functions that should run during graceful shutdown.
 * This module is separate from gracefulShutdown.ts to avoid circular dependencies.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

const cleanupScopeStorage = new AsyncLocalStorage<symbol>()
const cleanupFunctions = new Map<() => Promise<void>, symbol | undefined>()

export function runWithCleanupScope<T>(scope: symbol, fn: () => T): T {
  return cleanupScopeStorage.run(scope, fn)
}

/**
 * Register a cleanup function to run during graceful shutdown.
 * @param cleanupFn - Function to run during cleanup (can be sync or async)
 * @returns Unregister function that removes the cleanup handler
 */
export function registerCleanup(cleanupFn: () => Promise<void>): () => void {
  cleanupFunctions.set(cleanupFn, cleanupScopeStorage.getStore())
  return () => cleanupFunctions.delete(cleanupFn)
}

/**
 * Run registered cleanup functions. Without a scope this preserves the global
 * process-shutdown behavior. A scoped query cleans only its own registrations;
 * includeGlobal is enabled only for the final overlapping query owner.
 */
export async function runCleanupFunctions(
  scope?: symbol,
  includeGlobal = false,
): Promise<void> {
  const selected = [...cleanupFunctions].filter(([, owner]) =>
    scope === undefined || owner === scope || (includeGlobal && owner === undefined),
  )
  const results = await Promise.allSettled(selected.map(([fn]) => fn()))
  if (scope !== undefined) {
    for (const [index, [fn, owner]] of selected.entries()) {
      if (
        (owner === scope || (includeGlobal && owner === undefined)) &&
        results[index]?.status === 'fulfilled'
      ) {
        cleanupFunctions.delete(fn)
      }
    }
  }
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  )
  if (failure) throw failure.reason
}
