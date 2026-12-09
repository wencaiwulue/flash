import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'fs/promises'
import { join } from 'path'
import type { SettingsJson } from '../src/utils/settings/types.ts'
import {
  acquireManagedParentScope,
  createSdkQuery,
  resetManagedParentScopesForTests,
} from '../src/utils/sdkQuery.ts'
import { getParentManagedSettings } from '../src/utils/settings/managedSettingsRuntime.ts'

const parentA = { permissions: { deny: ['Read(.a)'] } } as SettingsJson
const parentB = { permissions: { deny: ['Read(.b)'] } } as SettingsJson

async function withSdkTestHome(run: () => Promise<void>): Promise<void> {
  const home = await mkdtemp(join('/tmp', 'sdk-managed-parent-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  try {
    await run()
  } finally {
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    await rm(home, { recursive: true, force: true })
    resetManagedParentScopesForTests()
  }
}

describe('SDK managed parent scope', () => {
  test('stores and restores parent settings across owner release', () => {
    resetManagedParentScopesForTests()
    const first = acquireManagedParentScope(parentA)
    expect(first.getParent()).toEqual(parentA)
    const second = acquireManagedParentScope(parentB)
    expect(second.getParent()).toEqual(parentB)
    second.release()
    expect(first.getParent()).toEqual(parentA)
    first.release()
    expect(first.getParent()).toBeUndefined()
  })

  test('rejects a running conflicting parent owner', () => {
    resetManagedParentScopesForTests()
    const first = acquireManagedParentScope(parentA)
    first.markRunning()
    expect(() => acquireManagedParentScope(parentB)).toThrow(
      'Conflicting SDK parent managed settings',
    )
    first.release()
    resetManagedParentScopesForTests()
  })

  test('applies managedSettings during setup and releases it with query cleanup', async () => {
    await withSdkTestHome(async () => {
      resetManagedParentScopesForTests()
      const query = createSdkQuery({
        prompt: (async function* () {})(),
        options: { tools: [], managedSettings: parentA },
      })
      try {
        await query.getSettings()
        expect(getParentManagedSettings()).toEqual(parentA)
      } finally {
        await query.return(undefined)
      }
      expect(getParentManagedSettings()).toBeUndefined()
    })
  })

  test('rejects a conflicting query without replacing the active parent', async () => {
    await withSdkTestHome(async () => {
      resetManagedParentScopesForTests()
      const first = createSdkQuery({
        prompt: (async function* () {})(),
        options: { tools: [], managedSettings: parentA },
      })
      const second = createSdkQuery({
        prompt: (async function* () {})(),
        options: { tools: [], managedSettings: parentB },
      })
      try {
        await first.getSettings()
        await expect(second.getSettings()).rejects.toThrow(
          'Conflicting SDK parent managed settings',
        )
        expect(getParentManagedSettings()).toEqual(parentA)
      } finally {
        await second.return(undefined).catch(() => {})
        await first.return(undefined)
      }
      expect(getParentManagedSettings()).toBeUndefined()
    })
  })
})
