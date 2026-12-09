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
const parentC = { permissions: { deny: ['Read(.c)'] } } as SettingsJson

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

  test('restores the running owner and then the most recent active owner', async () => {
    await withSdkTestHome(async () => {
      resetManagedParentScopesForTests()
      let finishFirstInput!: () => void
      const first = createSdkQuery({
        prompt: (async function* () {
          await new Promise<void>(resolve => {
            finishFirstInput = resolve
          })
        })(),
        options: { tools: [], managedSettings: parentA },
      })
      const second = createSdkQuery({
        prompt: (async function* () {})(),
        options: { tools: [], managedSettings: parentB },
      })
      const third = createSdkQuery({
        prompt: (async function* () {})(),
        options: { tools: [], managedSettings: parentC },
      })
      await first.getSettings()
      await second.getSettings()
      await third.getSettings()
      const firstNext = first.next()
      try {
        await first.getSettings()
        expect(getParentManagedSettings()).toEqual(parentA)
        await third.return(undefined)
        expect(getParentManagedSettings()).toEqual(parentA)
        finishFirstInput()
        await firstNext
        expect(getParentManagedSettings()).toEqual(parentB)
      } finally {
        finishFirstInput()
        await firstNext.catch(() => {})
        await third.return(undefined).catch(() => {})
        await second.return(undefined).catch(() => {})
        await first.return(undefined).catch(() => {})
      }
      expect(getParentManagedSettings()).toBeUndefined()
    })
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

  test('rejects a conflicting running query without replacing the active parent', async () => {
    await withSdkTestHome(async () => {
      resetManagedParentScopesForTests()
      let finishInput!: () => void
      const input = (async function* () {
        await new Promise<void>(resolve => {
          finishInput = resolve
        })
      })()
      const first = createSdkQuery({
        prompt: input,
        options: { tools: [], managedSettings: parentA },
      })
      const second = createSdkQuery({
        prompt: (async function* () {})(),
        options: { tools: [], managedSettings: parentB },
      })
      const firstNext = first.next()
      try {
        await first.getSettings()
        await expect(second.getSettings()).rejects.toThrow(
          'Conflicting SDK parent managed settings',
        )
        expect(getParentManagedSettings()).toEqual(parentA)
      } finally {
        await second.return(undefined).catch(() => {})
        finishInput()
        await firstNext
        await first.return(undefined).catch(() => {})
      }
      expect(getParentManagedSettings()).toBeUndefined()
    })
  })

  test('compares validated parent snapshots independent of key order', () => {
    resetManagedParentScopesForTests()
    const first = acquireManagedParentScope({
      permissions: { deny: ['Read(.a)'], ask: ['Bash(git status)'] },
      sandbox: { enabled: true },
    })
    first.markRunning()
    try {
      const second = acquireManagedParentScope({
        sandbox: { enabled: true },
        permissions: { ask: ['Bash(git status)'], deny: ['Read(.a)'] },
      })
      second.release()
    } finally {
      first.release()
    }
  })

  test('retains validated snapshots when the caller mutates its input', () => {
    resetManagedParentScopesForTests()
    const input = { permissions: { deny: ['Read(.a)'] } } as SettingsJson
    const first = acquireManagedParentScope(input)
    input.permissions!.deny!.push('Read(.mutated)')
    first.markRunning()
    try {
      const second = acquireManagedParentScope(parentA)
      second.release()
      expect(first.getParent()).toEqual(parentA)
      expect(first.parent).toEqual(parentA)
    } finally {
      first.release()
    }
  })

  test('treats an explicit no-parent owner as a conflicting running scope', () => {
    resetManagedParentScopesForTests()
    const noParent = acquireManagedParentScope()
    noParent.markRunning()
    try {
      expect(() => acquireManagedParentScope(parentA)).toThrow(
        'Conflicting SDK parent managed settings',
      )
      expect(noParent.getParent()).toBeUndefined()
    } finally {
      noParent.release()
    }
  })

  test('rejects invalid values without leaving a poisoned owner', () => {
    for (const invalid of [null, false, 0, '', []]) {
      resetManagedParentScopesForTests()
      expect(() => acquireManagedParentScope(invalid as SettingsJson)).toThrow(
        'Invalid parent managed settings JSON object',
      )
      const valid = acquireManagedParentScope(parentA)
      expect(valid.getParent()).toEqual(parentA)
      valid.release()
      expect(valid.getParent()).toBeUndefined()
    }
  })

  test('rejects unserializable snapshots without leaving a poisoned owner', () => {
    resetManagedParentScopesForTests()
    const cyclic = { permissions: { deny: ['Read(.a)'] } } as SettingsJson & {
      self?: unknown
    }
    cyclic.self = cyclic
    expect(() => acquireManagedParentScope(cyclic)).toThrow(
      'Invalid parent managed settings JSON object',
    )
    const valid = acquireManagedParentScope(parentA)
    expect(valid.getParent()).toEqual(parentA)
    valid.release()
    expect(valid.getParent()).toBeUndefined()
  })

  test('allows an idle managed query to take over and restores its parent', async () => {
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
        await second.getSettings()
        expect(getParentManagedSettings()).toEqual(parentB)
        await second.return(undefined)
        expect(getParentManagedSettings()).toEqual(parentA)
      } finally {
        await second.return(undefined).catch(() => {})
        await first.return(undefined).catch(() => {})
      }
      expect(getParentManagedSettings()).toBeUndefined()
    })
  })

  test('reads setup-only settings in the calling query parent snapshot', async () => {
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
        await second.getSettings()
        const settings = await first.getSettings()
        expect(settings.effective.permissions?.deny).toContain('Read(.a)')
        expect(settings.effective.permissions?.deny).not.toContain('Read(.b)')
        expect(getParentManagedSettings()).toEqual(parentB)
      } finally {
        await second.return(undefined).catch(() => {})
        await first.return(undefined).catch(() => {})
      }
    })
  })

  test('does not let an unmanaged query inherit an idle managed parent', async () => {
    await withSdkTestHome(async () => {
      resetManagedParentScopesForTests()
      const managed = createSdkQuery({
        prompt: (async function* () {})(),
        options: { tools: [], managedSettings: parentA },
      })
      const unmanaged = createSdkQuery({
        prompt: (async function* () {})(),
        options: { tools: [] },
      })
      try {
        await managed.getSettings()
        await unmanaged.getSettings()
        expect(getParentManagedSettings()).toBeUndefined()
        await unmanaged.return(undefined)
        expect(getParentManagedSettings()).toEqual(parentA)
      } finally {
        await unmanaged.return(undefined).catch(() => {})
        await managed.return(undefined).catch(() => {})
      }
      expect(getParentManagedSettings()).toBeUndefined()
    })
  })

  test('resuming an idle query restores its parent and detects a running overlap', async () => {
    await withSdkTestHome(async () => {
      resetManagedParentScopesForTests()
      let finishManagedInput!: () => void
      let finishUnmanagedInput!: () => void
      const managed = createSdkQuery({
        prompt: (async function* () {
          await new Promise<void>(resolve => {
            finishManagedInput = resolve
          })
        })(),
        options: { tools: [], managedSettings: parentA },
      })
      const unmanaged = createSdkQuery({
        prompt: (async function* () {
          await new Promise<void>(resolve => {
            finishUnmanagedInput = resolve
          })
        })(),
        options: { tools: [] },
      })
      try {
        await managed.getSettings()
        await unmanaged.getSettings()
        expect(getParentManagedSettings()).toBeUndefined()
        const managedNext = managed.next()
        await managed.getSettings()
        expect(getParentManagedSettings()).toEqual(parentA)
        const unmanagedNext = unmanaged.next()
        await expect(unmanagedNext).rejects.toThrow(
          'Conflicting SDK parent managed settings',
        )
        finishManagedInput()
        await managedNext
      } finally {
        finishManagedInput()
        finishUnmanagedInput()
        await unmanaged.return(undefined).catch(() => {})
        await managed.return(undefined).catch(() => {})
      }
      expect(getParentManagedSettings()).toBeUndefined()
    })
  })

  test('rejects invalid falsy managedSettings and cleans up failed acquisition', async () => {
    await withSdkTestHome(async () => {
      for (const invalid of [null, false, 0, '']) {
        resetManagedParentScopesForTests()
        const invalidQuery = createSdkQuery({
          prompt: (async function* () {})(),
          options: { tools: [], managedSettings: invalid as SettingsJson },
        })
        try {
          await expect(invalidQuery.getSettings()).rejects.toThrow(
            'Invalid parent managed settings JSON object',
          )
        } finally {
          await invalidQuery.return(undefined).catch(() => {})
        }
        const valid = createSdkQuery({
          prompt: (async function* () {})(),
          options: { tools: [], managedSettings: parentA },
        })
        try {
          await valid.getSettings()
          expect(getParentManagedSettings()).toEqual(parentA)
        } finally {
          await valid.return(undefined).catch(() => {})
        }
        expect(getParentManagedSettings()).toBeUndefined()
      }
    })
  })
})
