import { expect, test } from 'bun:test'
import {
  registerCleanup,
  runCleanupFunctions,
  runWithCleanupScope,
} from '../src/utils/cleanupRegistry.ts'

test('retries only failed scoped cleanup handlers', async () => {
  const scope = Symbol('wp1-cleanup-test')
  let failedCalls = 0
  let successfulCalls = 0
  runWithCleanupScope(scope, () => {
    registerCleanup(async () => {
      successfulCalls++
    })
    registerCleanup(async () => {
      failedCalls++
      if (failedCalls === 1) throw new Error('cleanup failed once')
    })
  })

  await expect(runCleanupFunctions(scope)).rejects.toThrow('cleanup failed once')
  expect({ failedCalls, successfulCalls }).toEqual({
    failedCalls: 1,
    successfulCalls: 1,
  })
  await runCleanupFunctions(scope)
  expect({ failedCalls, successfulCalls }).toEqual({
    failedCalls: 2,
    successfulCalls: 1,
  })
  await runCleanupFunctions(scope)
  expect({ failedCalls, successfulCalls }).toEqual({
    failedCalls: 2,
    successfulCalls: 1,
  })
})

test('does not run a process-shared watcher during scoped query cleanup', async () => {
  const queryScope = Symbol('wp1-query-owner')
  const sharedScope = Symbol('wp1-shared-watcher')
  let sharedCalls = 0
  runWithCleanupScope(sharedScope, () => {
    registerCleanup(async () => {
      sharedCalls++
    })
  })

  await runCleanupFunctions(queryScope, true)
  expect(sharedCalls).toBe(0)
  await runCleanupFunctions()
  expect(sharedCalls).toBe(1)
})
