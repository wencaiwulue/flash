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
  getAPIProvider: () => 'firstParty',
  isFirstPartyAnthropicBaseUrl: () => true,
}))
mock.module('../src/bootstrap/state.js', () => ({ getIsInteractive: () => false }))

const dirs: string[] = []
const previousConfigDir = process.env.CLAUDE_CONFIG_DIR

beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wp1c-remote-'))
  dirs.push(dir)
  process.env.CLAUDE_CONFIG_DIR = join(dir, '.claude')
  await mkdir(process.env.CLAUDE_CONFIG_DIR, { recursive: true })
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
})
