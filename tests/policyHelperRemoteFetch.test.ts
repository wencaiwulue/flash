import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { settingsChangeDetector } from '../src/utils/settings/changeDetector.ts'
import {
  getRemoteManagedSettingsSyncFromCache,
  getSettingsPath,
} from '../src/services/remoteManagedSettings/syncCacheState.ts'
import type { SettingsJson } from '../src/utils/settings/types.ts'
import type { RemotePolicyDecision } from '../src/utils/settings/policyHelperRemote.ts'

type AxiosResponse = {
  status: number
  data?: unknown
}

let apiProvider = 'firstParty'
let axiosGet = async (): Promise<AxiosResponse> => ({
  status: 200,
  data: {
    uuid: 'offline-settings',
    checksum: 'offline-checksum',
    settings: { policyHelpers: { default: { cleanupPeriodDays: 90 } } },
  },
})

mock.module('axios', () => ({
  default: {
    get: async () => axiosGet(),
  },
}))
mock.module('../src/utils/auth.js', () => ({
  checkAndRefreshOAuthTokenIfNeeded: async () => {},
  getAnthropicApiKeyWithSource: () => ({ key: 'offline-placeholder' }),
  getClaudeAIOAuthTokens: () => null,
}))
mock.module('../src/utils/model/providers.js', () => ({
  getAPIProvider: () => apiProvider,
  isFirstPartyAnthropicBaseUrl: () => true,
}))
mock.module('../src/bootstrap/state.js', () => ({ getIsInteractive: () => false }))

const mdmSettingsActual = await import('../src/utils/settings/mdm/settings.ts?actual')
mock.module('../src/utils/settings/mdm/settings.js', () => ({
  ...mdmSettingsActual,
  getMdmSettings: () => ({ settings: {}, errors: [] }),
  getHkcuSettings: () => ({ settings: {}, errors: [] }),
}))
const managedEnvActual = await import('../src/utils/managedEnv.ts?actual')
mock.module('../src/utils/managedEnv.js', () => ({
  ...managedEnvActual,
  applyPrePolicyConfigEnvironmentVariables: () => {},
}))
mock.module('../src/bridge/trustedDevice.js', () => ({
  clearTrustedDeviceTokenCache: () => {},
}))
mock.module('../src/services/analytics/growthbook.js', () => ({
  refreshGrowthBookAfterAuthChange: () => {},
}))
mock.module('../src/services/api/grove.js', () => ({
  getGroveNoticeConfig: () => {},
  getGroveSettings: () => {},
}))
mock.module('../src/services/policyLimits/index.js', () => ({
  clearPolicyLimitsCache: async () => {},
}))
mock.module('../src/utils/betas.js', () => ({ clearBetasCaches: () => {} }))
mock.module('../src/utils/toolSchemaCache.js', () => ({
  clearToolSchemaCache: () => {},
}))
mock.module('../src/utils/user.js', () => ({ resetUserCache: () => {} }))

const dirs: string[] = []
const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
let releaseArmedRemoteHelper: (() => void) | undefined

beforeEach(async () => {
  apiProvider = 'firstParty'
  releaseArmedRemoteHelper = undefined
  const dir = await mkdtemp(join(tmpdir(), 'wp1c-remote-'))
  dirs.push(dir)
  process.env.CLAUDE_CONFIG_DIR = join(dir, '.claude')
  await mkdir(process.env.CLAUDE_CONFIG_DIR, { recursive: true })
  const { setFileManagedSettingsLoader } = await import(
    '../src/utils/settings/managedSettingsRuntime.ts'
  )
  setFileManagedSettingsLoader(() => ({ settings: null, errors: [] }))
  axiosGet = async () => ({
    status: 200,
    data: {
      uuid: 'offline-settings',
      checksum: 'offline-checksum',
      settings: { policyHelpers: { default: { cleanupPeriodDays: 90 } } },
    },
  })
})

afterEach(async () => {
  releaseArmedRemoteHelper?.()
  releaseArmedRemoteHelper = undefined
  const { disposePolicyHelper } = await import(
    '../src/utils/settings/policyHelperRuntime.ts'
  )
  await disposePolicyHelper()
  const {
    clearRemoteManagedSettingsCache,
    stopBackgroundPolling,
  } = await import('../src/services/remoteManagedSettings/index.ts')
  stopBackgroundPolling()
  await clearRemoteManagedSettingsCache()
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
})

async function writeCache(settings: SettingsJson): Promise<void> {
  await writeFile(getSettingsPath(), JSON.stringify(settings), { mode: 0o600 })
}

async function collectDecisions(
  onDecision?: (decision: RemotePolicyDecision) => void,
): Promise<{
  decisions: RemotePolicyDecision[]
  finish: () => void
}> {
  const { subscribeRemotePolicyDecisions } = await import(
    '../src/services/remoteManagedSettings/index.ts'
  )
  const decisions: RemotePolicyDecision[] = []
  const unsubscribe = subscribeRemotePolicyDecisions(decision => {
    decisions.push(decision)
    onDecision?.(decision)
  })
  return { decisions, finish: unsubscribe }
}

async function armRemoteHelper(): Promise<RemotePolicyDecision[]> {
  const { getPlatform } = await import('../src/utils/platform.ts')
  const os = getPlatform()
  axiosGet = async () => ({
    status: 200,
    data: {
      uuid: 'offline-helper',
      checksum: 'offline-helper',
      settings: {
        policyHelpers: {
          [os]: { path: '/opt/remote', refreshIntervalMs: 60000 },
        },
      },
    },
  })
  const decisions: RemotePolicyDecision[] = []
  const { handleRemotePolicyDecision } = await import(
    '../src/utils/settings/policyHelperRemote.ts'
  )
  const runner: typeof import('../src/utils/settings/policyHelperRunner.ts').runPolicyHelper =
    async config => ({
      attempts: 1,
      output: {
        managedSettings: { permissions: { deny: [config.path ?? 'script'] } },
      },
    })
  releaseArmedRemoteHelper = (await import(
    '../src/services/remoteManagedSettings/index.ts'
  )).subscribeRemotePolicyDecisions(async decision => {
    decisions.push(decision)
    await handleRemotePolicyDecision(decision, { runner, schedule: true })
  })
  const { loadRemoteManagedSettings } = await import(
    '../src/services/remoteManagedSettings/index.ts'
  )
  await loadRemoteManagedSettings()
  const { getPolicyHelperSnapshot, getPolicyHelperState } = await import(
    '../src/utils/settings/policyHelperState.ts'
  )
  expect(getPolicyHelperSnapshot()?.source).toBe('remote')
  expect(getPolicyHelperState().refreshTimer).toBeDefined()
  return decisions
}

async function expectRemoteHelperRevoked(
  decisions: RemotePolicyDecision[],
): Promise<void> {
  const { getPolicyHelperSnapshot, getPolicyHelperState } = await import(
    '../src/utils/settings/policyHelperState.ts'
  )
  const { composePolicySettings } = await import(
    '../src/utils/settings/managedSettingsRuntime.ts'
  )
  expect(decisions.at(-1)).toEqual({
    settings: {},
    verified: true,
    approved: true,
  })
  expect(getPolicyHelperSnapshot()).toBeUndefined()
  expect(getPolicyHelperState().refreshTimer).toBeUndefined()
  expect(composePolicySettings().settings?.permissions).toBeUndefined()
}

describe('remote managed settings decision publication', () => {
  test('publishes verified approved only after a real fetch and security check, before notify', async () => {
    const events: string[] = []
    const notify = spyOn(settingsChangeDetector, 'notifyChange').mockImplementation(
      () => {
        events.push('notify')
      },
    )
    const { loadRemoteManagedSettings } = await import(
      '../src/services/remoteManagedSettings/index.ts'
    )
    const { decisions, finish } = await collectDecisions(decision => {
      events.push('publish')
      expect(getRemoteManagedSettingsSyncFromCache()).toBe(decision.settings)
    })
    try {
      await loadRemoteManagedSettings()
      expect(decisions.at(-1)).toEqual({
        settings: { policyHelpers: { default: { cleanupPeriodDays: 90 } } },
        verified: true,
        approved: true,
      })
      expect(events).toEqual(['publish', 'notify'])
    } finally {
      finish()
      notify.mockRestore()
    }
  })

  test('publishes cached settings as unverified before a 304 arms them', async () => {
    const cached = {
      policyHelpers: { default: { cleanupPeriodDays: 30 } },
    } as SettingsJson
    await writeCache(cached)
    axiosGet = async () => ({ status: 304 })
    const { loadRemoteManagedSettings } = await import(
      '../src/services/remoteManagedSettings/index.ts'
    )
    const { decisions, finish } = await collectDecisions()
    try {
      await loadRemoteManagedSettings()
      expect(decisions.map(decision => ({
        settings: decision.settings,
        verified: decision.verified,
        approved: decision.approved,
      }))).toEqual([
        { settings: cached, verified: false, approved: false },
        { settings: cached, verified: true, approved: true },
      ])
    } finally {
      finish()
    }
  })

  test('keeps a stale cache unverified when the fetch fails', async () => {
    const cached = {
      policyHelpers: { default: { cleanupPeriodDays: 30 } },
    } as SettingsJson
    await writeCache(cached)
    axiosGet = async () => {
      throw {
        isAxiosError: true,
        response: { status: 401 },
        message: 'offline auth refusal',
      }
    }
    const { loadRemoteManagedSettings } = await import(
      '../src/services/remoteManagedSettings/index.ts'
    )
    const { decisions, finish } = await collectDecisions()
    try {
      await loadRemoteManagedSettings()
      expect(decisions).toEqual([
        { settings: cached, verified: false, approved: false },
        { settings: cached, verified: false, approved: false },
      ])
    } finally {
      finish()
    }
  })

  test('publishes an empty remote document as verified and approved', async () => {
    const cached = {
      policyHelpers: { default: { cleanupPeriodDays: 30 } },
    } as SettingsJson
    await writeCache(cached)
    axiosGet = async () => ({ status: 204 })
    const { loadRemoteManagedSettings } = await import(
      '../src/services/remoteManagedSettings/index.ts'
    )
    const { decisions, finish } = await collectDecisions()
    try {
      await loadRemoteManagedSettings()
      expect(decisions.at(-1)).toEqual({
        settings: {},
        verified: true,
        approved: true,
      })
    } finally {
      finish()
    }
  })

  test.each([
    { name: '200', status: 200, cached: false },
    { name: '304', status: 304, cached: true },
    { name: 'empty', status: 204, cached: true },
  ])('propagates a verified $name listener exception without notifying success', async ({
    name,
    status,
    cached,
  }) => {
    const cachedSettings = {
      policyHelpers: { default: { cleanupPeriodDays: 30 } },
    } as SettingsJson
    if (cached) await writeCache(cachedSettings)
    axiosGet = async () => status === 200
      ? {
          status: 200,
          data: {
            uuid: 'offline-settings',
            checksum: 'offline-checksum',
            settings: { policyHelpers: { default: { cleanupPeriodDays: 90 } } },
          },
        }
      : { status }
    const notify = spyOn(settingsChangeDetector, 'notifyChange').mockImplementation(
      () => {},
    )
    const { loadRemoteManagedSettings } = await import(
      '../src/services/remoteManagedSettings/index.ts'
    )
    const { decisions, finish } = await collectDecisions(decision => {
      if (decision.verified) throw new Error(`${name} listener failed`)
    })
    try {
      await expect(loadRemoteManagedSettings()).rejects.toThrow(
        `${name} listener failed`,
      )
      expect(decisions.at(-1)?.verified).toBe(true)
      expect(notify).not.toHaveBeenCalled()
    } finally {
      finish()
      notify.mockRestore()
    }
  })

  test('keeps no-cache network failure fail-open without a decision', async () => {
    axiosGet = async () => {
      throw {
        isAxiosError: true,
        response: { status: 401 },
        message: 'offline auth refusal',
      }
    }
    const { loadRemoteManagedSettings } = await import(
      '../src/services/remoteManagedSettings/index.ts'
    )
    const { decisions, finish } = await collectDecisions()
    try {
      await expect(loadRemoteManagedSettings()).resolves.toBeUndefined()
      expect(decisions).toEqual([])
    } finally {
      finish()
    }
  })

  test('clear revokes an armed remote snapshot, timer, and composed policy', async () => {
    const decisions = await armRemoteHelper()
    const { clearRemoteManagedSettingsCache } = await import(
      '../src/services/remoteManagedSettings/index.ts'
    )
    await clearRemoteManagedSettingsCache()
    await expectRemoteHelperRevoked(decisions)
  })

  test('logout cache clearing revokes an armed remote helper', async () => {
    const decisions = await armRemoteHelper()
    const { clearAuthRelatedCaches } = await import(
      '../src/commands/logout/logout.tsx'
    )
    await clearAuthRelatedCaches()
    await expectRemoteHelperRevoked(decisions)
  })

  test('refresh revokes an armed helper when eligibility is lost', async () => {
    const decisions = await armRemoteHelper()
    apiProvider = 'bedrock'
    const { refreshRemoteManagedSettings } = await import(
      '../src/services/remoteManagedSettings/index.ts'
    )
    await refreshRemoteManagedSettings()
    await expectRemoteHelperRevoked(decisions)
  })

  test('refresh does not retain an armed helper when the post-clear fetch fails', async () => {
    const decisions = await armRemoteHelper()
    axiosGet = async () => {
      throw {
        isAxiosError: true,
        response: { status: 401 },
        message: 'offline auth refusal',
      }
    }
    const { refreshRemoteManagedSettings } = await import(
      '../src/services/remoteManagedSettings/index.ts'
    )
    await refreshRemoteManagedSettings()
    await expectRemoteHelperRevoked(decisions)
  })

  test('clear unshadows a local helper through the real runtime and composer', async () => {
    const decisions = await armRemoteHelper()
    const { setFileManagedSettingsLoader, composePolicySettings } = await import(
      '../src/utils/settings/managedSettingsRuntime.ts'
    )
    setFileManagedSettingsLoader(() => ({
      settings: {
        policyHelper: { path: '/opt/local', refreshIntervalMs: 60000 },
      },
      errors: [],
    }))
    const { clearRemoteManagedSettingsCache } = await import(
      '../src/services/remoteManagedSettings/index.ts'
    )
    await clearRemoteManagedSettingsCache()
    const { getPolicyHelperSnapshot, getPolicyHelperState } = await import(
      '../src/utils/settings/policyHelperState.ts'
    )
    expect(decisions.at(-1)).toEqual({
      settings: {},
      verified: true,
      approved: true,
    })
    expect(getPolicyHelperSnapshot()?.source).toBe('file')
    expect(getPolicyHelperSnapshot()?.config?.path).toBe('/opt/local')
    expect(getPolicyHelperState().refreshTimer).toBeDefined()
    expect(composePolicySettings().settings).toEqual({
      permissions: { deny: ['/opt/local'] },
    })
  })

  test.each([
    { name: '200-after-clear', status: 200, invalidation: 'clear' },
    { name: '200-after-logout', status: 200, invalidation: 'logout' },
    { name: '200-after-ineligible', status: 200, invalidation: 'ineligible' },
    { name: '304-after-clear', status: 304, invalidation: 'clear' },
    { name: 'empty-after-clear', status: 204, invalidation: 'clear' },
  ])('a stale $name load cannot rearm after invalidation, but a fresh fetch can', async ({
    name,
    status,
    invalidation,
  }) => {
    const decisions = await armRemoteHelper()
    const os = (await import('../src/utils/platform.ts')).getPlatform()
    let releaseFetch!: (response: AxiosResponse) => void
    let markFetchStarted!: () => void
    const fetchStarted = new Promise<void>(resolve => {
      markFetchStarted = resolve
    })
    axiosGet = () => {
      markFetchStarted()
      return new Promise<AxiosResponse>(resolve => {
        releaseFetch = resolve
      })
    }
    const notify = spyOn(settingsChangeDetector, 'notifyChange').mockImplementation(
      () => {},
    )
    const intervals = spyOn(globalThis, 'setInterval')
    const { loadRemoteManagedSettings } = await import(
      '../src/services/remoteManagedSettings/index.ts'
    )
    try {
      const staleLoad = loadRemoteManagedSettings()
      await fetchStarted
      if (invalidation === 'logout') {
        const { clearAuthRelatedCaches } = await import(
          '../src/commands/logout/logout.tsx'
        )
        await clearAuthRelatedCaches()
      } else if (invalidation === 'ineligible') {
        apiProvider = 'bedrock'
        const { refreshRemoteManagedSettings } = await import(
          '../src/services/remoteManagedSettings/index.ts'
        )
        await refreshRemoteManagedSettings()
      } else {
        const { clearRemoteManagedSettingsCache } = await import(
          '../src/services/remoteManagedSettings/index.ts'
        )
        await clearRemoteManagedSettingsCache()
      }
      const decisionCount = decisions.length
      const notifyCount = notify.mock.calls.length
      const pollingTimerCount = intervals.mock.calls.filter(
        call => call[1] === 3600000,
      ).length
      releaseFetch(status === 200
        ? {
            status,
            data: {
              uuid: 'stale',
              checksum: 'stale',
              settings: {
                policyHelpers: {
                  [os]: { path: '/opt/stale', refreshIntervalMs: 60000 },
                },
              },
            },
          }
        : { status })
      await staleLoad

      expect(decisions).toHaveLength(decisionCount)
      expect(notify).toHaveBeenCalledTimes(notifyCount)
      expect(intervals.mock.calls.filter(call => call[1] === 3600000)).toHaveLength(
        pollingTimerCount,
      )
      expect(getRemoteManagedSettingsSyncFromCache()).toBeNull()
      await expectRemoteHelperRevoked(decisions)

      if (invalidation === 'ineligible') {
        apiProvider = 'firstParty'
        const { resetSyncCache } = await import(
          '../src/services/remoteManagedSettings/syncCache.ts'
        )
        resetSyncCache()
      }
      const freshSettings = {
        policyHelpers: {
          [os]: { path: `/opt/fresh-${name}`, refreshIntervalMs: 60000 },
        },
      } as SettingsJson
      axiosGet = async () => ({
        status: 200,
        data: { uuid: 'fresh', checksum: 'fresh', settings: freshSettings },
      })
      await loadRemoteManagedSettings()
      const { getPolicyHelperSnapshot, getPolicyHelperState } = await import(
        '../src/utils/settings/policyHelperState.ts'
      )
      const { composePolicySettings } = await import(
        '../src/utils/settings/managedSettingsRuntime.ts'
      )
      expect(decisions.at(-1)).toEqual({
        settings: freshSettings,
        verified: true,
        approved: true,
      })
      expect(getPolicyHelperSnapshot()?.config?.path).toBe(`/opt/fresh-${name}`)
      expect(getPolicyHelperState().refreshTimer).toBeDefined()
      expect(composePolicySettings().settings).toEqual({
        permissions: { deny: [`/opt/fresh-${name}`] },
      })
      expect(intervals.mock.calls.filter(call => call[1] === 3600000)).toHaveLength(
        pollingTimerCount + 1,
      )
    } finally {
      intervals.mockRestore()
      notify.mockRestore()
    }
  })

  test('a stale background poll cannot publish or notify after clear', async () => {
    const intervals = spyOn(globalThis, 'setInterval')
    const decisions = await armRemoteHelper()
    const poll = intervals.mock.calls.find(call => call[1] === 3600000)?.[0] as
      | (() => void)
      | undefined
    expect(poll).toBeDefined()
    let releaseFetch!: (response: AxiosResponse) => void
    let markFetchStarted!: () => void
    const fetchStarted = new Promise<void>(resolve => {
      markFetchStarted = resolve
    })
    const os = (await import('../src/utils/platform.ts')).getPlatform()
    axiosGet = () => {
      markFetchStarted()
      return new Promise<AxiosResponse>(resolve => {
        releaseFetch = resolve
      })
    }
    const notify = spyOn(settingsChangeDetector, 'notifyChange').mockImplementation(
      () => {},
    )
    try {
      poll!()
      await fetchStarted
      const { clearRemoteManagedSettingsCache } = await import(
        '../src/services/remoteManagedSettings/index.ts'
      )
      await clearRemoteManagedSettingsCache()
      const decisionCount = decisions.length
      const notifyCount = notify.mock.calls.length
      releaseFetch({
        status: 200,
        data: {
          uuid: 'stale-poll',
          checksum: 'stale-poll',
          settings: {
            policyHelpers: {
              [os]: { path: '/opt/stale-poll', refreshIntervalMs: 60000 },
            },
          },
        },
      })
      await new Promise(resolve => setImmediate(resolve))
      await new Promise(resolve => setImmediate(resolve))

      expect(decisions).toHaveLength(decisionCount)
      expect(notify).toHaveBeenCalledTimes(notifyCount)
      expect(getRemoteManagedSettingsSyncFromCache()).toBeNull()
      await expectRemoteHelperRevoked(decisions)
    } finally {
      notify.mockRestore()
      intervals.mockRestore()
    }
  })
})
