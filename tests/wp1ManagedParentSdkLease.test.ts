import { describe, expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'fs/promises'
import { join } from 'path'
import type { SettingsJson } from '../src/utils/settings/types.ts'
import { getModelOptions } from '../src/utils/model/modelOptions.ts'
import {
  acquireManagedParentScope,
  createSdkQuery,
  resetManagedParentScopesForTests,
} from '../src/utils/sdkQuery.ts'
import {
  getParentManagedSettings,
  setParentManagedSettings,
} from '../src/utils/settings/managedSettingsRuntime.ts'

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
    expect(getParentManagedSettings()).toBeUndefined()
  })

  test('restores the host parent baseline after the final SDK release', () => {
    resetManagedParentScopesForTests()
    const host = { permissions: { deny: ['Read(.host)'] } } as SettingsJson
    setParentManagedSettings(host)
    const scope = acquireManagedParentScope(parentA)
    scope.release()
    expect(getParentManagedSettings()).toEqual(host)
    resetManagedParentScopesForTests()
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
      expect(getParentManagedSettings()).toBeUndefined()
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
    expect(getParentManagedSettings()).toBeUndefined()
  })

  test('rejects non-JSON objects and severs caller-owned passthrough aliases', () => {
    resetManagedParentScopesForTests()
    expect(() => acquireManagedParentScope(Promise.resolve({}) as SettingsJson)).toThrow(
      'Invalid parent managed settings JSON object',
    )
    const deniedModels = ['model-A']
    const scope = acquireManagedParentScope({ deniedModels })
    deniedModels.push('model-B')
    expect(scope.parent?.deniedModels).toEqual(['model-A'])
    expect(() => scope.parent?.deniedModels?.push('model-C')).toThrow()
    scope.release()
  })

  test('released owners reject new reads and activation', async () => {
    resetManagedParentScopesForTests()
    const scope = acquireManagedParentScope(parentA)
    scope.release()
    expect(() => scope.markRunning()).toThrow('released')
    await expect(scope.withParent(() => 'wrong')).rejects.toThrow('released')
    expect(() => scope.getParent()).toThrow('released')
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

  test('withParent rejects a different parent while another owner is running', async () => {
    resetManagedParentScopesForTests()
    const idle = acquireManagedParentScope(parentB)
    const running = acquireManagedParentScope(parentA)
    running.markRunning()
    try {
      await expect(idle.withParent(() => 'wrong')).rejects.toThrow(
        'Conflicting SDK parent managed settings',
      )
      expect(getParentManagedSettings()).toEqual(parentA)
    } finally {
      running.release()
      idle.release()
    }
  })

  test('withParent restores the previous owner after a rejected read', async () => {
    resetManagedParentScopesForTests()
    const first = acquireManagedParentScope(parentA)
    const second = acquireManagedParentScope(parentB)
    try {
      await expect(first.withParent(async () => {
        expect(getParentManagedSettings()).toEqual(parentA)
        throw new Error('read failed')
      })).rejects.toThrow('read failed')
      expect(getParentManagedSettings()).toEqual(parentB)
    } finally {
      second.release()
      first.release()
    }
  })

  test('withParent keeps host state unchanged and survives release during a read', async () => {
    resetManagedParentScopesForTests()
    const first = acquireManagedParentScope(parentA)
    const second = acquireManagedParentScope(parentB)
    let markStarted!: () => void
    const started = new Promise<void>(resolve => {
      markStarted = resolve
    })
    let finishRead!: () => void
    const gate = new Promise<void>(resolve => {
      finishRead = resolve
    })
    const read = first.withParent(async () => {
      expect(getParentManagedSettings()).toEqual(parentA)
      markStarted()
      await gate
      expect(getParentManagedSettings()).toEqual(parentA)
    })
    try {
      await started
      expect(getParentManagedSettings()).toEqual(parentB)
      first.release()
      expect(getParentManagedSettings()).toEqual(parentB)
      finishRead()
      await read
      expect(getParentManagedSettings()).toEqual(parentB)
    } finally {
      finishRead()
      await read.catch(() => {})
      second.release()
      first.release()
    }
  })

  test('nested withParent reads restore the enclosing async snapshot', async () => {
    resetManagedParentScopesForTests()
    const first = acquireManagedParentScope(parentA)
    const second = acquireManagedParentScope(parentB)
    try {
      const operation = first.withParent(async () => {
        expect(getParentManagedSettings()).toEqual(parentA)
        await second.withParent(async () => {
          expect(getParentManagedSettings()).toEqual(parentB)
        })
        expect(getParentManagedSettings()).toEqual(parentA)
      })
      await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('nested withParent timed out')), 100)
        }),
      ])
      expect(getParentManagedSettings()).toEqual(parentB)
    } finally {
      second.release()
      first.release()
    }
  })

  test('isolates concurrent reloadPlugins parent snapshots and preserves the host owner', async () => {
    const sdkControlActual = await import('../src/utils/sdkControl.ts?actual')
    const seenParents: string[] = []
    let releaseFirst: () => void = () => {}
    let markFirstStarted!: () => void
    const firstStarted = new Promise<void>(resolve => {
      markFirstStarted = resolve
    })
    mock.module('../src/utils/sdkControl.ts', () => ({
      ...sdkControlActual,
      reloadSdkPlugins: async () => {
        seenParents.push(
          getParentManagedSettings()?.permissions?.deny?.[0] ?? 'no-parent',
        )
        if (seenParents.length === 1) {
          markFirstStarted()
          await new Promise<void>(resolve => {
            releaseFirst = resolve
          })
        }
        return {
          commands: [],
          agents: [],
          plugins: [],
          mcpServers: [],
          error_count: 0,
        }
      },
    }))
    const { createSdkQuery: createRacedQuery } = await import(
      '../src/utils/sdkQuery.ts?with-parent-reload-race'
    )
    await withSdkTestHome(async () => {
      const first = createRacedQuery({
        prompt: (async function* () {})(),
        options: { tools: [], managedSettings: parentA },
      })
      const second = createRacedQuery({
        prompt: (async function* () {})(),
        options: { tools: [], managedSettings: parentB },
      })
      let firstReload: Promise<unknown> | undefined
      let secondReload: Promise<unknown> | undefined
      try {
        await first.getSettings()
        await second.getSettings()
        expect(getParentManagedSettings()).toEqual(parentB)
        firstReload = first.reloadPlugins()
        await firstStarted
        secondReload = second.reloadPlugins()
        await new Promise(resolve => setTimeout(resolve, 0))
        expect(seenParents).toEqual(['Read(.a)', 'Read(.b)'])
        releaseFirst()
        await Promise.all([firstReload, secondReload])
        expect(seenParents).toEqual(['Read(.a)', 'Read(.b)'])
        expect(getParentManagedSettings()).toEqual(parentB)
      } finally {
        releaseFirst()
        await Promise.allSettled([firstReload, secondReload])
        await second.return(undefined).catch(() => {})
        await first.return(undefined).catch(() => {})
        mock.module('../src/utils/sdkControl.ts', () => sdkControlActual)
      }
    })
  })

  test('scopes nested initialize and every generator next to the nested owner', async () => {
    await withSdkTestHome(async () => {
      const queryEngineActual = await import('../src/QueryEngine.ts?actual')
      const configHomeActual = await import('../src/utils/configHomeSettings.ts?actual')
      const initializeParents: string[] = []
      let runParent: string | undefined
      mock.module('../src/utils/configHomeSettings.ts', () => ({
        ...configHomeActual,
        getStartupConfigHomeSettings: () => {
          initializeParents.push(
            getParentManagedSettings()?.permissions?.deny?.[0] ?? 'no-parent',
          )
          return configHomeActual.getStartupConfigHomeSettings()
        },
      }))
      mock.module('../src/QueryEngine.ts', () => ({
        ...queryEngineActual,
        ask: async function* () {
          runParent = getParentManagedSettings()?.permissions?.deny?.[0]
        },
      }))
      const { createSdkQuery: createNestedQuery } = await import(
        '../src/utils/sdkQuery.ts?nested-owner-boundary'
      )
      resetManagedParentScopesForTests()
      const outer = acquireManagedParentScope(parentA)
      try {
        await outer.withParent(async () => {
          const inner = createNestedQuery({
            prompt: 'nested run',
            options: { tools: [], managedSettings: parentB },
          })
          try {
            await inner.supportedModels()
            expect(initializeParents[0]).toBe('Read(.b)')
            await inner.next()
            expect(runParent).toBe('Read(.b)')
          } finally {
            await inner.return(undefined).catch(() => {})
          }
        })
      } finally {
        outer.release()
        mock.module('../src/utils/configHomeSettings.ts', () => configHomeActual)
        mock.module('../src/QueryEngine.ts', () => queryEngineActual)
        resetManagedParentScopesForTests()
      }
    })
  })

  test('does not populate host model settings cache from a query owner', async () => {
    await withSdkTestHome(async () => {
      setParentManagedSettings({ availableModels: ['sonnet[1m]'] })
      const hostBefore = getModelOptions().map(model => model.value)
      expect(hostBefore).toContain('sonnet[1m]')
      const query = createSdkQuery({
        prompt: (async function* () {})(),
        options: { tools: [], managedSettings: { availableModels: ['model-A'] } },
      })
      try {
        await query.supportedModels()
      } finally {
        await query.return(undefined)
      }
      const hostAfter = getModelOptions().map(model => model.value)
      expect(hostAfter).toContain('sonnet[1m]')
      expect(hostAfter).not.toContain('model-A')
    })
  })

  test('overlapping controls stay active until the slowest operation completes', async () => {
    await withSdkTestHome(async () => {
      let markFactoryStarted!: () => void
      const factoryStarted = new Promise<void>(resolve => {
        markFactoryStarted = resolve
      })
      let finishFactory!: () => void
      const factoryGate = new Promise<void>(resolve => {
        finishFactory = resolve
      })
      let factoryEnvironment: string | undefined
      const first = createSdkQuery({
        prompt: (async function* () {})(),
        options: { tools: [], env: { SDK_QUERY_CLEANUP_ENV: 'first' } },
        organizationUUID: 'org-test',
        remoteControlFactory: async () => {
          markFactoryStarted()
          await factoryGate
          factoryEnvironment = process.env.SDK_QUERY_CLEANUP_ENV
          return null
        },
      })
      const second = createSdkQuery({
        prompt: (async function* () {})(),
        options: { tools: [], env: { SDK_QUERY_CLEANUP_ENV: 'second' } },
      })
      let slow: Promise<unknown> | undefined
      try {
        await first.getSettings()
        slow = first.enableRemoteControl(true)
        await factoryStarted
        await first.getSettings()
        await expect(second.getSettings()).rejects.toThrow(
          'Conflicting SDK query environments',
        )
        finishFactory()
        await expect(slow).rejects.toThrow('Remote control initialization failed')
        expect(factoryEnvironment).toBe('first')
      } finally {
        finishFactory()
        void slow?.catch(() => {})
        await second.return(undefined).catch(() => {})
        await first.return(undefined).catch(() => {})
      }
    })
  })

  test('post-release public controls fail closed', async () => {
    await withSdkTestHome(async () => {
      const query = createSdkQuery({
        prompt: (async function* () {})(),
        options: { tools: [], managedSettings: parentA },
      })
      await query.getSettings()
      await query.return(undefined)
      await expect(query.getSettings()).rejects.toThrow('SDK query is closed')
      await expect(query.supportedModels()).rejects.toThrow('SDK query is closed')
      await expect(query.supportedCommands()).rejects.toThrow('SDK query is closed')
      await expect(query.setModel('model-A')).rejects.toThrow('SDK query is closed')
    })
  })

  test('preserves the primary prompt error over secondary cleanup errors', async () => {
    await withSdkTestHome(async () => {
      const boom = new Error('prompt boom')
      const query = createSdkQuery({
        prompt: (async function* () {
          throw boom
        })(),
        options: { tools: [], managedSettings: parentA },
      })
      try {
        let caught: unknown
        try {
          await query.next()
        } catch (error) {
          caught = error
        }
        expect(caught).toBe(boom)
      } finally {
        await query.return(undefined).catch(() => {})
      }
    })
  })

  test('uses real model options, settings cache, and environment for the calling owner', async () => {
    await withSdkTestHome(async () => {
      const first = createSdkQuery({
        prompt: (async function* () {})(),
        options: {
          tools: [],
          managedSettings: { availableModels: ['model-A'] },
          env: {
            ANTHROPIC_CUSTOM_MODEL_OPTION: 'model-A',
            ANTHROPIC_MODEL: 'model-A',
          },
        },
      })
      const second = createSdkQuery({
        prompt: (async function* () {})(),
        options: {
          tools: [],
          managedSettings: { availableModels: ['model-B'] },
          env: {
            ANTHROPIC_CUSTOM_MODEL_OPTION: 'model-B',
            ANTHROPIC_MODEL: 'model-B',
          },
        },
      })
      try {
        await first.getSettings()
        await second.getSettings()
        const settings = await first.getSettings()
        expect(settings.effective.availableModels).toEqual(['model-A'])
        const values = (await first.supportedModels()).map(model => model.value)
        expect(values).toContain('model-A')
        expect(values).not.toContain('model-B')
        expect(settings.applied.model).toBe('model-A')
      } finally {
        await second.return(undefined).catch(() => {})
        await first.return(undefined).catch(() => {})
      }
    })
  })

  test('uses parent snapshots for model, context, and remote-control setup reads', async () => {
    const sdkControlActual = await import('../src/utils/sdkControl.ts?actual')
    const modelOptionsActual = await import('../src/utils/model/modelOptions.ts?actual')
    mock.module('../src/utils/model/modelOptions.ts', () => ({
      ...modelOptionsActual,
      getModelOptions: () => [{
        value: getParentManagedSettings()?.permissions?.deny?.[0] ?? 'no-parent',
        label: 'parent probe',
        description: 'parent probe',
      }],
    }))
    mock.module('../src/utils/sdkControl.ts', () => ({
      ...sdkControlActual,
      getSdkContextUsage: () => ({
        parent: getParentManagedSettings()?.permissions?.deny?.[0] ?? 'no-parent',
      }),
    }))
    const { createSdkQuery: createSetupQuery } = await import(
      '../src/utils/sdkQuery.ts?with-parent-setup-reads'
    )
    await withSdkTestHome(async () => {
      let remoteParent: string | undefined
      const first = createSetupQuery({
        prompt: (async function* () {})(),
        options: { tools: [], managedSettings: parentA },
        organizationUUID: 'org-test',
        remoteControlFactory: async () => {
          remoteParent = getParentManagedSettings()?.permissions?.deny?.[0]
          return null
        },
      })
      const second = createSetupQuery({
        prompt: (async function* () {})(),
        options: { tools: [], managedSettings: parentB },
      })
      try {
        await first.getSettings()
        await second.getSettings()
        const models = await first.supportedModels()
        expect(models[0]?.value).toBe('Read(.a)')
        const usage = await first.getContextUsage()
        expect((usage as unknown as { parent: string }).parent).toBe('Read(.a)')
        await expect(first.enableRemoteControl(true)).rejects.toThrow(
          'Remote control initialization failed',
        )
        expect(remoteParent).toBe('Read(.a)')
        expect(getParentManagedSettings()).toEqual(parentB)
      } finally {
        await second.return(undefined).catch(() => {})
        await first.return(undefined).catch(() => {})
        mock.module('../src/utils/sdkControl.ts', () => sdkControlActual)
        mock.module('../src/utils/model/modelOptions.ts', () => modelOptionsActual)
      }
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
