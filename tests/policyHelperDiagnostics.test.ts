import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from 'bun:test'
import { getPlatform } from '../src/utils/platform.ts'
import { getDefaultAppState } from '../src/state/AppStateStore.ts'
import { boundPolicyHelperFailureDiagnostic } from '../src/utils/settings/policyHelperRunner.ts'
import type { SettingsJson } from '../src/utils/settings/types.ts'
import * as debug from '../src/utils/debug.ts'

let remoteSettings: SettingsJson | null = null
const originalApiKey = process.env.ANTHROPIC_API_KEY
const remoteActual = await import('../src/services/remoteManagedSettings/syncCacheState.ts?actual')
mock.module('../src/services/remoteManagedSettings/syncCacheState.ts', () => ({
  ...remoteActual,
  getRemoteManagedSettingsSyncFromCache: () => remoteSettings,
}))
const mdmActual = await import('../src/utils/settings/mdm/settings.ts?actual')
mock.module('../src/utils/settings/mdm/settings.ts', () => ({
  ...mdmActual,
  getMdmSettings: () => ({ settings: {}, errors: [] }),
  getHkcuSettings: () => ({ settings: {}, errors: [] }),
}))

const {
  disposePolicyHelper,
  refreshPolicyHelper,
  runPolicyHelperPass,
} = await import('../src/utils/settings/policyHelperRuntime.ts')
const { setFileManagedSettingsLoader } = await import(
  '../src/utils/settings/managedSettingsRuntime.ts'
)
const { buildSettingSourcesProperties } = await import('../src/utils/status.tsx')
const { getSdkSettings } = await import('../src/utils/sdkControl.ts')

const os = getPlatform()
const longRefreshOutput = `refresh-output-${'🔐'.repeat(1500)}`
const boundedRefreshFailure = boundPolicyHelperFailureDiagnostic({
  code: 'exit_nonzero',
  message: longRefreshOutput,
})

beforeEach(() => {
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  remoteSettings = null
  setFileManagedSettingsLoader(() => ({ settings: null, errors: [] }))
})
afterEach(async () => {
  await disposePolicyHelper()
  if (originalApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
  else process.env.ANTHROPIC_API_KEY = originalApiKey
})

function policySourceDiagnostics() {
  const settings = getSdkSettings(getDefaultAppState()) as ReturnType<typeof getSdkSettings> & {
    sources: Array<{ source: string; policyHelper?: Record<string, unknown> }>
  }
  return settings.sources.find(source => source.source === 'policySettings')?.policyHelper
}

function statusText(): string {
  return JSON.stringify(buildSettingSourcesProperties())
}

describe('policy helper public diagnostics', () => {
  test('connects helper/static entry, applied state, refresh failure, unverified consent, and dropped singular warnings to /status and SDK sources without secrets or full output', async () => {
    let fail = false
    await runPolicyHelperPass({
      document: {
        source: 'file',
        settings: {
          policyHelpers: {
            [os]: {
              script: 'SECRET_SCRIPT_BODY_MUST_NOT_APPEAR',
              interpreter: 'sh',
              defaultSettings: { cleanupPeriodDays: 30 },
            },
          },
        } as SettingsJson,
        verified: true,
        approved: true,
      },
      platform: os,
      runner: async () => fail
        ? { attempts: 1, error: boundedRefreshFailure }
        : { attempts: 1, output: { managedSettings: { cleanupPeriodDays: 7 } } },
      schedule: false,
    })

    expect(policySourceDiagnostics()).toMatchObject({
      source: 'file',
      serving: 'helper',
      applied: 'output',
      state: 'ok',
      entry: { key: os },
    })
    expect(statusText()).toContain('Policy helper')
    expect(statusText()).toContain('helper')
    expect(statusText()).not.toContain('SECRET_SCRIPT_BODY_MUST_NOT_APPEAR')
    expect(JSON.stringify(policySourceDiagnostics())).not.toContain('SECRET_SCRIPT_BODY_MUST_NOT_APPEAR')

    fail = true
    await refreshPolicyHelper()
    expect(policySourceDiagnostics()).toMatchObject({
      source: 'file',
      serving: 'default',
      applied: 'fallback',
      state: 'exit_nonzero',
      failure: { code: 'exit_nonzero' },
    })
    expect(statusText()).toContain('fallback')
    expect(statusText()).toContain('exit_nonzero')
    expect(policySourceDiagnostics()?.failure).toEqual(boundedRefreshFailure)
    expect(statusText()).toContain(boundedRefreshFailure.message)
    expect(JSON.stringify(policySourceDiagnostics())).toContain(
      boundedRefreshFailure.message,
    )
    expect(boundedRefreshFailure.message).not.toMatch(/[\uD800-\uDBFF]…/u)
    expect(statusText()).not.toContain(longRefreshOutput)
    expect(JSON.stringify(policySourceDiagnostics())).not.toContain(longRefreshOutput)

    await runPolicyHelperPass({
      document: {
        source: 'remote',
        settings: { policyHelpers: { [os]: { path: '/opt/unverified' } } } as SettingsJson,
        verified: false,
        approved: false,
      },
      platform: os,
      schedule: false,
    })
    expect(policySourceDiagnostics()).toMatchObject({
      source: 'remote',
      applied: 'none',
      state: 'unverified',
    })
    expect(JSON.stringify(policySourceDiagnostics())).toContain('consent_missing')
    expect(statusText()).toContain('unverified')
    expect(statusText()).toContain('consent_missing')

    await runPolicyHelperPass({
      document: {
        source: 'file',
        settings: { policyHelper: { path: 'relative/not-absolute' } } as SettingsJson,
        verified: true,
        approved: true,
      },
      platform: os,
      schedule: false,
    })
    expect(JSON.stringify(policySourceDiagnostics())).toContain('policyHelper.path')
    expect(statusText()).toContain('policyHelper.path')
  })

  test('bounds suffix-like raw stderr before exposing it through /status and SDK sources', async () => {
    const rawStderr = `${'x'.repeat(3000)}… (+1 chars not shown; the full output is in the debug log)`
    const full = `exited with code 7: ${rawStderr}`
    const shown = full.slice(0, 2048)
    const expected = `${shown}… (+${full.length - shown.length} chars not shown; the full output is in the debug log)`
    const debugSpy = spyOn(debug, 'logForDebugging')
    try {
      await runPolicyHelperPass({
        document: {
          source: 'file',
          settings: {
            policyHelpers: {
              [os]: {
                script: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`process.stderr.write(${JSON.stringify(rawStderr)});process.exit(7)`)}`,
                interpreter: 'sh',
                defaultSettings: { cleanupPeriodDays: 30 },
              },
            },
          } as SettingsJson,
          verified: true,
          approved: true,
        },
        platform: os,
        schedule: false,
      })

      const firstFailure = policySourceDiagnostics()?.failure as
        | { code: string; message: string }
        | undefined
      const firstStatus = statusText()
      const firstSources = JSON.stringify(policySourceDiagnostics())
      expect(firstFailure?.message).toBe(expected)
      expect(firstFailure?.message).not.toBe(full)
      expect(firstStatus).toContain(expected)
      expect(firstStatus).not.toContain(full)
      expect(firstSources).toContain(expected)
      expect(firstSources).not.toContain(full)

      const secondFailure = policySourceDiagnostics()?.failure as
        | { code: string; message: string }
        | undefined
      expect(secondFailure?.message).toBe(firstFailure?.message)
      expect(statusText()).toBe(firstStatus)
      expect(JSON.stringify(policySourceDiagnostics())).toBe(firstSources)
      expect(debugSpy.mock.calls.some(call => String(call[0]).includes(rawStderr))).toBe(true)
    } finally {
      debugSpy.mockRestore()
    }
  })
})
