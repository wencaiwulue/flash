import { AsyncResource } from 'node:async_hooks'
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runWithParentSnapshot } from '../src/utils/sdkQueryScope.ts'
import { getPlatform } from '../src/utils/platform.ts'
import type { SettingsJson } from '../src/utils/settings/types.ts'
import type { RemotePolicyDecision } from '../src/utils/settings/policyHelperRemote.ts'

const os = getPlatform()
const remoteListeners = new Set<
  (decision: RemotePolicyDecision) => void | Promise<void>
>()

const mdmSettingsActual = await import('../src/utils/settings/mdm/settings.ts?actual')
const syncCacheActual = await import(
  '../src/services/remoteManagedSettings/syncCache.ts?actual'
)
const syncCacheStateActual = await import(
  '../src/services/remoteManagedSettings/syncCacheState.ts?actual'
)
const remoteManagedSettingsActual = await import(
  '../src/services/remoteManagedSettings/index.ts?actual'
)

mock.module('../src/utils/settings/mdm/settings.ts', () => ({
  ...mdmSettingsActual,
  ensureMdmSettingsLoaded: async () => {},
  getMdmSettings: () => ({ settings: {}, errors: [] }),
  getHkcuSettings: () => ({ settings: {}, errors: [] }),
}))
mock.module('../src/services/remoteManagedSettings/syncCache.ts', () => ({
  ...syncCacheActual,
  isRemoteManagedSettingsEligible: () => false,
}))
mock.module('../src/services/remoteManagedSettings/syncCacheState.ts', () => ({
  ...syncCacheStateActual,
  getRemoteManagedSettingsSyncFromCache: () => null,
}))
mock.module('../src/services/remoteManagedSettings/index.ts', () => ({
  ...remoteManagedSettingsActual,
  subscribeRemotePolicyDecisions: (
    listener: (decision: RemotePolicyDecision) => void | Promise<void>,
  ) => {
    remoteListeners.add(listener)
    return () => {
      remoteListeners.delete(listener)
    }
  },
}))

const policyHelperEvents: string[] = []
let sdkRefreshEnv = 'before'
let remoteSourceGate: Promise<void> | undefined
let notifyRemoteSourceStarted: (() => void) | undefined
const policyHelperSourcesActual = await import(
  '../src/utils/settings/policyHelperSources.ts?actual'
)
mock.module('../src/utils/settings/policyHelperSources.ts', () => ({
  ...policyHelperSourcesActual,
  getStartupPolicyHelperDocument: async () => {
    if (remoteSourceGate) {
      policyHelperEvents.push('source')
      notifyRemoteSourceStarted?.()
      await remoteSourceGate
    }
    return policyHelperSourcesActual.getStartupPolicyHelperDocument()
  },
}))
const policyHelperRuntimeActual = await import(
  '../src/utils/settings/policyHelperRuntime.ts?actual'
)
mock.module('../src/utils/settings/policyHelperRuntime.ts', () => ({
  ...policyHelperRuntimeActual,
  disposePolicyHelper: async () => {
    policyHelperEvents.push('dispose')
    return policyHelperRuntimeActual.disposePolicyHelper()
  },
}))
const policyHelperRunnerActual = await import(
  '../src/utils/settings/policyHelperRunner.ts?actual'
)
mock.module('../src/utils/settings/policyHelperRunner.ts', () => ({
  ...policyHelperRunnerActual,
  runPolicyHelper: async (
    config: Parameters<typeof policyHelperRunnerActual.runPolicyHelper>[0],
  ) => {
    policyHelperEvents.push(`runner:${config.path ?? 'script'}`)
    return {
      attempts: 1,
      output: {
        managedSettings: {
          permissions: { deny: ['LateLocal'] },
          ...(config.path === '/opt/sdk-refresh'
            ? { env: { WP1C_SDK_REFRESH_ENV: sdkRefreshEnv } }
            : {}),
        },
      },
    }
  },
}))

const {
  acquireManagedParentScope,
  createSdkQuery,
  resetManagedParentScopesForTests,
} = await import('../src/utils/sdkQuery.ts')
const {
  composePolicySettings,
  setFileManagedSettingsLoader,
} = await import('../src/utils/settings/managedSettingsRuntime.ts')
const {
  disposePolicyHelper,
  runPolicyHelperPass,
} = await import('../src/utils/settings/policyHelperRuntime.ts')
const { getPolicyHelperSnapshot } = await import(
  '../src/utils/settings/policyHelperState.ts'
)

const dirs: string[] = []
const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
const previousApiKey = process.env.ANTHROPIC_API_KEY

beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wp1c-policy-sdk-'))
  dirs.push(dir)
  process.env.CLAUDE_CONFIG_DIR = join(dir, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  remoteListeners.clear()
  policyHelperEvents.length = 0
  remoteSourceGate = undefined
  notifyRemoteSourceStarted = undefined
  sdkRefreshEnv = 'before'
  resetManagedParentScopesForTests()
  setFileManagedSettingsLoader(() => ({ settings: null, errors: [] }))
})

afterEach(async () => {
  remoteListeners.clear()
  resetManagedParentScopesForTests()
  setFileManagedSettingsLoader(() => ({ settings: null, errors: [] }))
  await disposePolicyHelper()
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
  else process.env.ANTHROPIC_API_KEY = previousApiKey
})

describe('SDK policy helper owner scope', () => {
  test('keeps different outputs in their own owners and preserves the survivor on cleanup', async () => {
    const a = {}
    const b = {}
    await runWithParentSnapshot(undefined, async () => {
      await runPolicyHelperPass({
        document: {
          source: 'file',
          settings: { policyHelper: { path: '/opt/a' } },
          verified: true,
          approved: true,
        },
        platform: os,
        runner: async () => ({
          attempts: 1,
          output: { managedSettings: { permissions: { deny: ['A'] } } },
        }),
        schedule: false,
      }, a)
      expect(composePolicySettings().settings).toEqual({
        permissions: { deny: ['A'] },
      })
    }, a)
    await runWithParentSnapshot(undefined, async () => {
      await runPolicyHelperPass({
        document: {
          source: 'file',
          settings: { policyHelper: { path: '/opt/b' } },
          verified: true,
          approved: true,
        },
        platform: os,
        runner: async () => ({
          attempts: 1,
          output: { managedSettings: { permissions: { deny: ['B'] } } },
        }),
        schedule: false,
      }, b)
      expect(composePolicySettings().settings).toEqual({
        permissions: { deny: ['B'] },
      })
    }, b)
    await runWithParentSnapshot(undefined, () => disposePolicyHelper(), a)
    await runWithParentSnapshot(undefined, async () => {
      expect(composePolicySettings().settings).toEqual({
        permissions: { deny: ['B'] },
      })
      await disposePolicyHelper()
    }, b)
    expect(getPolicyHelperSnapshot()).toBeUndefined()
  })

  test('runs the real startup source through runtime and composer for each query', async () => {
    setFileManagedSettingsLoader(() => {
      const owner = process.env.SDK_POLICY_HELPER_TEST_OWNER ?? 'missing'
      return {
        settings: {
          policyHelpers: {
            default: { permissions: { deny: [owner] } },
          },
        } as SettingsJson,
        errors: [],
      }
    })
    const first = createSdkQuery({
      prompt: (async function* () {})(),
      options: {
        tools: [],
        env: { SDK_POLICY_HELPER_TEST_OWNER: 'A' },
      },
    })
    const second = createSdkQuery({
      prompt: (async function* () {})(),
      options: {
        tools: [],
        env: { SDK_POLICY_HELPER_TEST_OWNER: 'B' },
      },
    })
    try {
      expect((await first.getSettings()).effective.permissions?.deny).toEqual(['A'])
      expect((await second.getSettings()).effective.permissions?.deny).toEqual(['B'])
      await first.return(undefined)
      expect((await second.getSettings()).effective.permissions?.deny).toEqual(['B'])
      expect(getPolicyHelperSnapshot()).toBeUndefined()
    } finally {
      await first.return(undefined).catch(() => {})
      await second.return(undefined).catch(() => {})
    }
  })

  test('updates an idle owner while a different parent owner is running', async () => {
    setFileManagedSettingsLoader(() => ({
      settings: {
        policyHelpers: {
          default: { permissions: { deny: ['Local'] } },
        },
      } as SettingsJson,
      errors: [],
    }))
    const query = createSdkQuery({
      prompt: (async function* () {})(),
      options: {
        tools: [],
        managedSettings: { permissions: { deny: ['ParentA'] } },
      },
    })
    const competing = acquireManagedParentScope({
      permissions: { deny: ['ParentB'] },
    })
    try {
      await query.getSettings()
      const listener = [...remoteListeners][0]!
      competing.markRunning()
      await listener({
        settings: {
          policyHelpers: {
            default: { permissions: { deny: ['Remote'] } },
          },
        },
        verified: true,
        approved: true,
      })
      competing.release()
      expect((await query.getSettings()).effective.permissions?.deny).toEqual([
        'Remote',
      ])
    } finally {
      competing.release()
      await query.return(undefined).catch(() => {})
    }
  })

  test('binds remote decisions to the subscribing owner and ignores late callbacks after cleanup', async () => {
    setFileManagedSettingsLoader(() => ({
      settings: {
        policyHelpers: {
          default: { permissions: { deny: ['Local'] } },
        },
      } as SettingsJson,
      errors: [],
    }))
    const query = createSdkQuery({
      prompt: (async function* () {})(),
      options: { tools: [] },
    })
    try {
      await query.getSettings()
      expect(remoteListeners.size).toBe(1)
      const listener = [...remoteListeners][0]!
      await listener({
        settings: {
          policyHelpers: {
            default: { permissions: { deny: ['Remote'] } },
          },
        },
        verified: true,
        approved: true,
      })
      expect((await query.getSettings()).effective.permissions?.deny).toEqual([
        'Remote',
      ])
      await query.return(undefined)
      expect(remoteListeners.size).toBe(0)
      await listener({
        settings: {
          policyHelpers: {
            default: { permissions: { deny: ['LateHost'] } },
          },
        },
        verified: true,
        approved: true,
      })
      expect(getPolicyHelperSnapshot()).toBeUndefined()
    } finally {
      await query.return(undefined).catch(() => {})
    }
  })

  test('applies refresh env only while its owner is active, without mutating an idle owner or another query', async () => {
    const key = 'WP1C_SDK_REFRESH_ENV'
    const previous = process.env[key]
    process.env[key] = 'host'
    const originalSetInterval = globalThis.setInterval
    let refreshTick: (() => void | Promise<void>) | undefined
    let releaseControl!: () => void
    const controlGate = new Promise<void>(resolve => {
      releaseControl = resolve
    })
    let markControlStarted!: () => void
    const controlStarted = new Promise<void>(resolve => {
      markControlStarted = resolve
    })
    globalThis.setInterval = ((callback: () => void | Promise<void>, ms: number, ...args: unknown[]) => {
      if (ms === 60000) {
        refreshTick = AsyncResource.bind(callback)
        return { unref: () => {} } as ReturnType<typeof setInterval>
      }
      return originalSetInterval(callback, ms, ...args)
    }) as typeof setInterval
    const query = createSdkQuery({
      prompt: (async function* () {})(),
      options: { tools: [] },
      organizationUUID: 'offline-org',
      remoteControlFactory: async () => {
        markControlStarted()
        await controlGate
        return null
      },
    })
    let enabling: Promise<unknown> | undefined
    try {
      await query.getSettings()
      const listener = [...remoteListeners][0]!
      await listener({
        settings: {
          policyHelpers: {
            [os]: { path: '/opt/sdk-refresh', refreshIntervalMs: 60000 },
          },
        },
        verified: true,
        approved: true,
      })
      expect(refreshTick).toBeDefined()

      sdkRefreshEnv = 'idle-refresh'
      await refreshTick!()
      expect(process.env[key]).toBe('host')

      sdkRefreshEnv = 'active-refresh'
      enabling = query.enableRemoteControl(true)
      await controlStarted
      await refreshTick!()
      expect(policyHelperEvents.filter(event => event === 'runner:/opt/sdk-refresh')).toHaveLength(3)
      expect(process.env[key]).toBe('active-refresh')

      releaseControl()
      await expect(enabling).rejects.toThrow('Remote control initialization failed')
      enabling = undefined
    } finally {
      releaseControl()
      if (enabling) await enabling.catch(() => {})
      globalThis.setInterval = originalSetInterval
      await query.return(undefined).catch(() => {})
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    }
  })

  test('waits for a gated remote continuation and disposes last without late local execution', async () => {
    const query = createSdkQuery({
      prompt: (async function* () {})(),
      options: { tools: [] },
    })
    let releaseSource!: () => void
    try {
      await query.getSettings()
      setFileManagedSettingsLoader(() => ({
        settings: {
          policyHelper: { path: '/opt/late-local', refreshIntervalMs: 60000 },
        },
        errors: [],
      }))
      remoteSourceGate = new Promise<void>(resolve => {
        releaseSource = resolve
      })
      const sourceStarted = new Promise<void>(resolve => {
        notifyRemoteSourceStarted = resolve
      })
      const listener = [...remoteListeners][0]!
      const decision = listener({ settings: {}, verified: true, approved: true })
      await sourceStarted
      const cleanup = query.return(undefined)
      const deadline = Date.now() + 2000
      while (!policyHelperEvents.includes('dispose') && Date.now() < deadline) {
        await Bun.sleep(1)
      }
      expect(policyHelperEvents).toEqual(['source', 'dispose'])
      releaseSource()
      await decision
      await cleanup
      expect(policyHelperEvents).toEqual(['source', 'dispose', 'dispose'])
      expect(remoteListeners.size).toBe(0)
      expect(getPolicyHelperSnapshot()).toBeUndefined()
    } finally {
      releaseSource()
      remoteSourceGate = undefined
      notifyRemoteSourceStarted = undefined
      await query.return(undefined).catch(() => {})
    }
  })
})
