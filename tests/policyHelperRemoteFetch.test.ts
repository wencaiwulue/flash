import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import * as fsPromises from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { settingsChangeDetector } from '../src/utils/settings/changeDetector.ts'
import * as debug from '../src/utils/debug.ts'
import {
  getRemoteManagedSettingsSyncFromCache,
  getSettingsPath,
  isRemoteManagedSettingsConfirmed,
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
const actualOpen = fsPromises.open
const actualUnlink = fsPromises.unlink
let openImplementation: typeof fsPromises.open | undefined
let unlinkImplementation: typeof fsPromises.unlink | undefined
mock.module('fs/promises', () => ({
  ...fsPromises,
  open: (...args: Parameters<typeof fsPromises.open>) =>
    openImplementation?.(...args) ?? actualOpen(...args),
  unlink: (...args: Parameters<typeof fsPromises.unlink>) =>
    unlinkImplementation?.(...args) ?? actualUnlink(...args),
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
  openImplementation = undefined
  unlinkImplementation = undefined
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

describe('remote managed settings persistence', () => {
  test('clear waits for an in-flight save and a later save survives', async () => {
    const staleSettings = {
      policyHelpers: { default: { cleanupPeriodDays: 30 } },
    } as SettingsJson
    axiosGet = async () => ({
      status: 200,
      data: {
        uuid: 'stale-save',
        checksum: 'stale-save',
        settings: staleSettings,
      },
    })
    let releaseOpen!: () => void
    const openGate = new Promise<void>(resolve => {
      releaseOpen = resolve
    })
    let markOpenStarted!: () => void
    const openStarted = new Promise<void>(resolve => {
      markOpenStarted = resolve
    })
    let openReleased = false
    const releaseOpenGate = () => {
      openReleased = true
      releaseOpen()
    }
    openImplementation = async (...args) => {
      markOpenStarted()
      await openGate
      return actualOpen(...args)
    }
    unlinkImplementation = async (...args) => {
      if (openReleased) return actualUnlink(...args)
    }
    const {
      clearRemoteManagedSettingsCache,
      loadRemoteManagedSettings,
    } = await import('../src/services/remoteManagedSettings/index.ts')
    let staleLoad: Promise<void> | undefined
    let clearing: Promise<void> | undefined
    try {
      staleLoad = loadRemoteManagedSettings()
      await openStarted
      let clearSettled = false
      clearing = clearRemoteManagedSettingsCache().then(() => {
        clearSettled = true
      })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(clearSettled).toBe(false)
      releaseOpenGate()
      await clearing
      await staleLoad
      await expect(readFile(getSettingsPath(), 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      })

      openImplementation = undefined
      unlinkImplementation = undefined
      const freshSettings = {
        policyHelpers: { default: { cleanupPeriodDays: 90 } },
      } as SettingsJson
      axiosGet = async () => ({
        status: 200,
        data: {
          uuid: 'fresh-save',
          checksum: 'fresh-save',
          settings: freshSettings,
        },
      })
      await loadRemoteManagedSettings()
      expect(JSON.parse(await readFile(getSettingsPath(), 'utf8'))).toEqual(
        freshSettings,
      )
    } finally {
      releaseOpenGate()
      openImplementation = undefined
      unlinkImplementation = undefined
      await Promise.allSettled([staleLoad, clearing])
    }
  })

  test.each([204, 404])('empty %i response deletes an older gated save through the persistence queue', async status => {
    const staleSettings = {
      policyHelpers: { default: { cleanupPeriodDays: 30 } },
    } as SettingsJson
    const responses: AxiosResponse[] = [
      {
        status: 200,
        data: { uuid: 'old-save', checksum: 'old-save', settings: staleSettings },
      },
      { status },
    ]
    axiosGet = async () => responses.shift()!
    let releaseOpen!: () => void
    const openGate = new Promise<void>(resolve => {
      releaseOpen = resolve
    })
    let markOpenStarted!: () => void
    const openStarted = new Promise<void>(resolve => {
      markOpenStarted = resolve
    })
    openImplementation = async (...args) => {
      markOpenStarted()
      await openGate
      return actualOpen(...args)
    }
    const {
      clearRemoteManagedSettingsCache,
      loadRemoteManagedSettings,
    } = await import('../src/services/remoteManagedSettings/index.ts')
    let staleLoad: Promise<void> | undefined
    let emptyLoad: Promise<void> | undefined
    try {
      staleLoad = loadRemoteManagedSettings()
      await openStarted
      emptyLoad = loadRemoteManagedSettings()
      releaseOpen()
      await Promise.all([staleLoad, emptyLoad])

      await expect(readFile(getSettingsPath(), 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      })

      openImplementation = undefined
      const freshSettings = {
        policyHelpers: { default: { cleanupPeriodDays: 90 } },
      } as SettingsJson
      axiosGet = async () => ({
        status: 200,
        data: { uuid: 'fresh', checksum: 'fresh', settings: freshSettings },
      })
      await loadRemoteManagedSettings()
      expect(JSON.parse(await readFile(getSettingsPath(), 'utf8'))).toEqual(
        freshSettings,
      )
      await clearRemoteManagedSettingsCache()
      await expect(readFile(getSettingsPath(), 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      })
    } finally {
      releaseOpen()
      openImplementation = undefined
      await Promise.allSettled([staleLoad, emptyLoad])
    }
  })

  test.each([204, 404, 200])('an older gated publication cannot overwrite a newer %i response', async status => {
    const staleSettings = {
      policyHelpers: { default: { cleanupPeriodDays: 30 } },
    } as SettingsJson
    const freshSettings = {
      policyHelpers: { default: { cleanupPeriodDays: 90 } },
    } as SettingsJson
    const responses: AxiosResponse[] = [
      {
        status: 200,
        data: { uuid: 'old-publication', checksum: 'old-publication', settings: staleSettings },
      },
      status === 200
        ? {
            status,
            data: { uuid: 'new-save', checksum: 'new-save', settings: freshSettings },
          }
        : { status },
    ]
    axiosGet = async () => responses.shift()!
    let releaseOldPublication!: () => void
    const oldPublicationGate = new Promise<void>(resolve => {
      releaseOldPublication = resolve
    })
    let markOldPublicationStarted!: () => void
    const oldPublicationStarted = new Promise<void>(resolve => {
      markOldPublicationStarted = resolve
    })
    const {
      loadRemoteManagedSettings,
      subscribeRemotePolicyDecisions,
    } = await import('../src/services/remoteManagedSettings/index.ts')
    const unsubscribe = subscribeRemotePolicyDecisions(async decision => {
      if (
        decision.verified &&
        decision.settings?.policyHelpers?.default?.cleanupPeriodDays === 30
      ) {
        markOldPublicationStarted()
        await oldPublicationGate
      }
    })
    let staleLoad: Promise<void> | undefined
    let newerLoad: Promise<void> | undefined
    try {
      staleLoad = loadRemoteManagedSettings()
      await oldPublicationStarted
      newerLoad = loadRemoteManagedSettings()
      await newerLoad
      releaseOldPublication()
      await staleLoad

      const expected = status === 200 ? freshSettings : {}
      expect(getRemoteManagedSettingsSyncFromCache()).toEqual(expected)
      if (status === 200) {
        expect(JSON.parse(await readFile(getSettingsPath(), 'utf8'))).toEqual(expected)
      } else {
        await expect(readFile(getSettingsPath(), 'utf8')).rejects.toMatchObject({
          code: 'ENOENT',
        })
      }
    } finally {
      releaseOldPublication()
      unsubscribe()
      await Promise.allSettled([staleLoad, newerLoad])
    }
  })

  test('a failed save does not block a following clear or save', async () => {
    axiosGet = async () => ({
      status: 200,
      data: {
        uuid: 'failed-save',
        checksum: 'failed-save',
        settings: { policyHelpers: { default: { cleanupPeriodDays: 30 } } },
      },
    })
    let releaseOpen!: () => void
    const openGate = new Promise<void>(resolve => {
      releaseOpen = resolve
    })
    let markOpenStarted!: () => void
    const openStarted = new Promise<void>(resolve => {
      markOpenStarted = resolve
    })
    let openReleased = false
    const releaseOpenGate = () => {
      openReleased = true
      releaseOpen()
    }
    openImplementation = async (...args) => {
      markOpenStarted()
      await openGate
      throw new Error('injected open failure')
    }
    unlinkImplementation = async (...args) => {
      if (openReleased) return actualUnlink(...args)
    }
    const {
      clearRemoteManagedSettingsCache,
      loadRemoteManagedSettings,
    } = await import('../src/services/remoteManagedSettings/index.ts')
    let staleLoad: Promise<void> | undefined
    let clearing: Promise<void> | undefined
    try {
      staleLoad = loadRemoteManagedSettings()
      await openStarted
      let clearSettled = false
      clearing = clearRemoteManagedSettingsCache().then(() => {
        clearSettled = true
      })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(clearSettled).toBe(false)
      releaseOpenGate()
      await Promise.all([staleLoad, clearing])

      openImplementation = undefined
      unlinkImplementation = undefined
      const freshSettings = {
        policyHelpers: { default: { cleanupPeriodDays: 120 } },
      } as SettingsJson
      axiosGet = async () => ({
        status: 200,
        data: {
          uuid: 'fresh-after-failure',
          checksum: 'fresh-after-failure',
          settings: freshSettings,
        },
      })
      await loadRemoteManagedSettings()
      expect(JSON.parse(await readFile(getSettingsPath(), 'utf8'))).toEqual(
        freshSettings,
      )
      await clearRemoteManagedSettingsCache()
      await expect(readFile(getSettingsPath(), 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      })
    } finally {
      releaseOpenGate()
      openImplementation = undefined
      unlinkImplementation = undefined
      await Promise.allSettled([staleLoad, clearing])
    }
  })
})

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
      expect(isRemoteManagedSettingsConfirmed()).toBe(true)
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
      expect(isRemoteManagedSettingsConfirmed()).toBe(false)
    } finally {
      finish()
    }
  })

  test('keeps confirmation when a background poll fails after a confirmed load', async () => {
    const intervals = spyOn(globalThis, 'setInterval')
    let unsubscribe: (() => void) | undefined
    try {
      const settings = {
        modelPricing: { multiplier: 2 },
      } as SettingsJson
      axiosGet = async () => ({
        status: 200,
        data: {
          uuid: 'confirmed-pricing',
          checksum: 'confirmed-pricing',
          settings,
        },
      })
      const {
        loadRemoteManagedSettings,
        subscribeRemotePolicyDecisions,
      } = await import('../src/services/remoteManagedSettings/index.ts')
      await loadRemoteManagedSettings()
      expect(getRemoteManagedSettingsSyncFromCache()).toEqual(settings)
      expect(isRemoteManagedSettingsConfirmed()).toBe(true)
      const poll = intervals.mock.calls.find(call => call[1] === 3600000)?.[0] as
        | (() => void)
        | undefined
      expect(poll).toBeDefined()

      let markStalePublished!: () => void
      const stalePublished = new Promise<void>(resolve => {
        markStalePublished = resolve
      })
      unsubscribe = subscribeRemotePolicyDecisions(decision => {
        if (!decision.verified) markStalePublished()
      })
      axiosGet = async () => {
        throw {
          isAxiosError: true,
          response: { status: 401 },
          message: 'offline stale poll refusal',
        }
      }
      poll!()
      await stalePublished
      await new Promise(resolve => setImmediate(resolve))

      expect(getRemoteManagedSettingsSyncFromCache()).toEqual(settings)
      expect(isRemoteManagedSettingsConfirmed()).toBe(true)
    } finally {
      unsubscribe?.()
      intervals.mockRestore()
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
      expect(isRemoteManagedSettingsConfirmed()).toBe(true)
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

  test('clear prevents an in-flight publication from reaching later subscribers', async () => {
    const events: string[] = []
    const runnerPaths: string[] = []
    const os = (await import('../src/utils/platform.ts')).getPlatform()
    axiosGet = async () => ({
      status: 200,
      data: {
        uuid: 'stale-publication',
        checksum: 'stale-publication',
        settings: {
          policyHelpers: {
            [os]: { path: '/opt/stale-publication', refreshIntervalMs: 60000 },
          },
        },
      },
    })
    const runner: typeof import('../src/utils/settings/policyHelperRunner.ts').runPolicyHelper =
      async config => {
        runnerPaths.push(config.path ?? 'script')
        return {
          attempts: 1,
          output: {
            managedSettings: { permissions: { deny: [config.path ?? 'script'] } },
          },
        }
      }
    const { handleRemotePolicyDecision } = await import(
      '../src/utils/settings/policyHelperRemote.ts'
    )
    const {
      clearRemoteManagedSettingsCache,
      loadRemoteManagedSettings,
      subscribeRemotePolicyDecisions,
    } = await import('../src/services/remoteManagedSettings/index.ts')
    let releaseFirstOld!: () => void
    const firstOldGate = new Promise<void>(resolve => {
      releaseFirstOld = resolve
    })
    let markFirstOldStarted!: () => void
    const firstOldStarted = new Promise<void>(resolve => {
      markFirstOldStarted = resolve
    })
    const unsubscribeFirst = subscribeRemotePolicyDecisions(async decision => {
      if (Object.keys(decision.settings).length > 0) {
        events.push('first-old-start')
        markFirstOldStarted()
        await firstOldGate
        events.push('first-old-end')
        return
      }
      events.push('first-empty')
      await handleRemotePolicyDecision(decision, { runner, schedule: true })
    })
    const unsubscribeSecond = subscribeRemotePolicyDecisions(async decision => {
      events.push(Object.keys(decision.settings).length > 0 ? 'second-old' : 'second-empty')
      await handleRemotePolicyDecision(decision, { runner, schedule: true })
    })
    const notify = spyOn(settingsChangeDetector, 'notifyChange').mockImplementation(
      () => {},
    )
    let staleLoad: Promise<void> | undefined
    try {
      staleLoad = loadRemoteManagedSettings()
      await firstOldStarted
      await clearRemoteManagedSettingsCache()
      releaseFirstOld()
      await staleLoad

      expect(events).toEqual([
        'first-old-start',
        'first-empty',
        'second-empty',
        'first-old-end',
      ])
      expect(runnerPaths).toEqual([])
      expect(notify).not.toHaveBeenCalled()
      const { getPolicyHelperSnapshot, getPolicyHelperState } = await import(
        '../src/utils/settings/policyHelperState.ts'
      )
      const { composePolicySettings } = await import(
        '../src/utils/settings/managedSettingsRuntime.ts'
      )
      expect(getPolicyHelperSnapshot()).toBeUndefined()
      expect(getPolicyHelperState().refreshTimer).toBeUndefined()
      expect(composePolicySettings().settings?.permissions).toBeUndefined()
    } finally {
      releaseFirstOld()
      await staleLoad
      unsubscribeFirst()
      unsubscribeSecond()
      notify.mockRestore()
    }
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

  test.each(
    [200, 204, 404].flatMap(status =>
      [0, 1].map(failingIndex => ({ status, failingIndex })),
    ),
  )('background poll persists $status when listener $failingIndex throws, then logs and notifies consistently', async ({ status, failingIndex }) => {
    const intervals = spyOn(globalThis, 'setInterval')
    const notify = spyOn(settingsChangeDetector, 'notifyChange').mockImplementation(() => {})
    const debugSpy = spyOn(debug, 'logForDebugging').mockImplementation(() => {})
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    const releases: Array<() => void> = []
    try {
      axiosGet = async () => ({
        status: 200,
        data: {
          uuid: 'background-initial',
          checksum: 'background-initial',
          settings: { cleanupPeriodDays: 30 },
        },
      })
      const {
        loadRemoteManagedSettings,
        subscribeRemotePolicyDecisions,
      } = await import('../src/services/remoteManagedSettings/index.ts')
      await loadRemoteManagedSettings()
      const poll = intervals.mock.calls.find(call => call[1] === 3600000)?.[0] as
        | (() => void)
        | undefined
      expect(poll).toBeDefined()
      const notifyBeforePoll = notify.mock.calls.length

      axiosGet = async () => status === 200
        ? {
            status,
            data: {
              uuid: 'background-change',
              checksum: 'background-change',
              settings: { cleanupPeriodDays: 60 },
            },
          }
        : { status }
      const calls: number[] = []
      for (let index = 0; index < 3; index++) {
        releases.push(subscribeRemotePolicyDecisions(decision => {
          const isPolledDecision = status === 200
            ? decision.settings?.cleanupPeriodDays === 60
            : decision.verified && Object.keys(decision.settings ?? {}).length === 0
          if (!isPolledDecision) return
          calls.push(index)
          if (index === failingIndex) {
            throw new Error(`background-listener-${failingIndex}-failed`)
          }
        }))
      }
      poll!()
      const deadline = Date.now() + 1000
      while (
        (calls.length < 3 || notify.mock.calls.length < notifyBeforePoll + 1) &&
        Date.now() < deadline
      ) {
        await new Promise(resolve => setImmediate(resolve))
      }

      const expected = status === 200 ? { cleanupPeriodDays: 60 } : {}
      expect(calls).toEqual([0, 1, 2])
      expect(getRemoteManagedSettingsSyncFromCache()).toEqual(expected)
      if (status === 200) {
        expect(JSON.parse(await readFile(getSettingsPath(), 'utf8'))).toEqual(expected)
      } else {
        await expect(readFile(getSettingsPath(), 'utf8')).rejects.toMatchObject({
          code: 'ENOENT',
        })
      }
      expect(notify).toHaveBeenCalledTimes(notifyBeforePoll + 1)
      expect(unhandled).toEqual([])
      expect(debugSpy.mock.calls.some(call =>
        String(call[0]).includes(`background-listener-${failingIndex}-failed`),
      )).toBe(true)
    } finally {
      for (const release of releases) release()
      process.off('unhandledRejection', onUnhandled)
      debugSpy.mockRestore()
      notify.mockRestore()
      intervals.mockRestore()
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
