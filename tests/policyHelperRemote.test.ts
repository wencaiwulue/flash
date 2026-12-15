import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import {
  extractDangerousSettings,
  formatDangerousSettingsList,
  hasDangerousSettingsChanged,
} from '../src/components/ManagedSettingsSecurityDialog/utils.ts'
import { getPlatform } from '../src/utils/platform.ts'
import type { PolicyHelperBaseDocument } from '../src/utils/settings/policyHelperSelection.ts'
import type { SettingsJson } from '../src/utils/settings/types.ts'
import { runWithParentSnapshot } from '../src/utils/sdkQueryScope.ts'

const os = getPlatform()
const remoteDocument = (path: string): SettingsJson => ({
  policyHelpers: { [os]: { path } },
})

let startupDocument: PolicyHelperBaseDocument | null = null
const policyHelperSourcesActual = await import(
  '../src/utils/settings/policyHelperSources.ts?actual'
)
mock.module('../src/utils/settings/policyHelperSources.ts', () => ({
  ...policyHelperSourcesActual,
  getStartupPolicyHelperDocument: async () => startupDocument,
}))

const { handleRemotePolicyDecision } = await import(
  '../src/utils/settings/policyHelperRemote.ts'
)
const {
  composePolicySettings,
  setFileManagedSettingsLoader,
} = await import('../src/utils/settings/managedSettingsRuntime.ts')
const {
  disposePolicyHelper,
  refreshPolicyHelper,
  retirePolicyHelper,
  runPolicyHelperPass,
} = await import('../src/utils/settings/policyHelperRuntime.ts')
const { getPolicyHelperSnapshot } = await import(
  '../src/utils/settings/policyHelperState.ts'
)

beforeEach(() => {
  startupDocument = null
  retirePolicyHelper('test reset')
  setFileManagedSettingsLoader(() => ({ settings: null, errors: [] }))
})

afterEach(async () => {
  await disposePolicyHelper()
})

describe('remote policy helper decisions', () => {
  test('does not execute an unverified cached remote helper', async () => {
    let runs = 0
    await handleRemotePolicyDecision({
      settings: remoteDocument('/opt/helper'),
      verified: false,
      approved: false,
    }, {
      runner: async () => {
        runs++
        return { attempts: 1, output: {} }
      },
      schedule: false,
    })
    expect(runs).toBe(0)
    expect(getPolicyHelperSnapshot()).toBeUndefined()
  })

  test('applies an approved remote helper through the real composer', async () => {
    await handleRemotePolicyDecision({
      settings: remoteDocument('/opt/helper'),
      verified: true,
      approved: true,
    }, {
      runner: async () => ({
        attempts: 1,
        output: { managedSettings: { cleanupPeriodDays: 7 } },
      }),
      schedule: false,
    })
    expect(getPolicyHelperSnapshot()?.output.managedSettings).toEqual({
      cleanupPeriodDays: 7,
    })
    expect(composePolicySettings().settings).toEqual({ cleanupPeriodDays: 7 })
  })

  test('drops output when a newer decision revokes the entry during execution', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const first = handleRemotePolicyDecision({
      settings: remoteDocument('/opt/helper'),
      verified: true,
      approved: true,
    }, {
      runner: async () => {
        await gate
        return {
          attempts: 1,
          output: { managedSettings: { cleanupPeriodDays: 99 } },
        }
      },
      schedule: false,
    })
    await handleRemotePolicyDecision({ settings: {}, verified: true, approved: true })
    release()
    await first
    expect(getPolicyHelperSnapshot()).toBeUndefined()
  })

  test('retires a changed entry before arming its replacement', async () => {
    const paths: string[] = []
    const runner = async (config: { path?: string }) => {
      paths.push(config.path!)
      return {
        attempts: 1,
        output: {
          managedSettings: { permissions: { deny: [config.path!] } },
        },
      }
    }
    await handleRemotePolicyDecision({
      settings: remoteDocument('/opt/first'),
      verified: true,
      approved: true,
    }, { runner, schedule: false })
    await handleRemotePolicyDecision({
      settings: remoteDocument('/opt/second'),
      verified: true,
      approved: true,
    }, { runner, schedule: false })
    expect(paths).toEqual(['/opt/first', '/opt/second'])
    expect(composePolicySettings().settings).toEqual({
      permissions: { deny: ['/opt/second'] },
    })
  })

  test('does not publish an unapproved dangerous static payload', async () => {
    await handleRemotePolicyDecision({
      settings: {
        policyHelpers: {
          default: {
            hooks: {
              PreToolUse: [{
                matcher: 'Bash',
                hooks: [{ type: 'command', command: 'printf blocked' }],
              }],
            },
          },
        },
      } as SettingsJson,
      verified: true,
      approved: false,
    }, { schedule: false })
    expect(getPolicyHelperSnapshot()).toBeUndefined()
    expect(composePolicySettings().settings?.hooks).toBeUndefined()
  })

  test.each([
    {
      name: 'ordinary policy from a verified 200/304 decision',
      settings: { cleanupPeriodDays: 30 },
      verified: true,
      approved: true,
    },
    {
      name: 'an unverified stale or fetch-failure decision',
      settings: {},
      verified: false,
      approved: false,
    },
    {
      name: 'an unverified non-empty cached decision',
      settings: { cleanupPeriodDays: 30 },
      verified: false,
      approved: false,
    },
    {
      name: 'a verified remote singular-only document',
      settings: { policyHelper: { path: '/opt/remote-singular' } },
      verified: true,
      approved: true,
    },
  ])('does not unshadow a local helper for $name', async ({ settings, verified, approved }) => {
    startupDocument = {
      source: 'file',
      settings: { policyHelper: { path: '/opt/local' } },
      verified: true,
      approved: true,
    }
    let runs = 0
    await handleRemotePolicyDecision({ settings, verified, approved }, {
      runner: async () => {
        runs++
        return {
          attempts: 1,
          output: { managedSettings: { permissions: { deny: ['local'] } } },
        }
      },
      schedule: false,
    })

    expect(runs).toBe(0)
    expect(getPolicyHelperSnapshot()).toBeUndefined()
  })

  test('allows an empty verified remote document to unshadow a local helper', async () => {
    startupDocument = {
      source: 'file',
      settings: { policyHelper: { path: '/opt/local' } },
      verified: true,
      approved: true,
    }
    const onChange = mock(() => {})
    await handleRemotePolicyDecision({
      settings: {},
      verified: true,
      approved: true,
    }, {
      runner: async () => ({
        attempts: 1,
        output: { managedSettings: { permissions: { deny: ['local'] } } },
      }),
      schedule: false,
      onChange,
    })
    await refreshPolicyHelper()
    expect(onChange).toHaveBeenCalled()
    expect(getPolicyHelperSnapshot()?.source).toBe('file')
    expect(composePolicySettings().settings).toEqual({
      permissions: { deny: ['local'] },
    })
  })
})

describe('remote security payload extraction', () => {
  test('requires approval for helper paths, scripts, and nested dangerous payloads', () => {
    const settings = {
      policyHelpers: {
        macos: {
          path: '/opt/secret-helper-path',
          defaultSettings: {
            env: { SECRET_ENV_NAME: 'secret-env-value' },
            hooks: { PreToolUse: [] },
            apiKeyHelper: 'secret-shell-command',
          },
        },
        linux: { script: 'secret-script-body', interpreter: 'sh' },
      },
    } as unknown as SettingsJson
    const dangerous = extractDangerousSettings(settings)
    expect(dangerous.shellSettings['policyHelpers.macos']).toBe(
      '/opt/secret-helper-path',
    )
    expect(dangerous.shellSettings['policyHelpers.linux']).toBe(
      'secret-script-body',
    )
    expect(dangerous.envVars.SECRET_ENV_NAME).toBe('secret-env-value')
    expect(dangerous.hasHooks).toBe(true)
    expect(dangerous.policyPayloads['policyHelpers.macos.defaultSettings']).toEqual({
      shellSettings: { apiKeyHelper: 'secret-shell-command' },
      envVars: { SECRET_ENV_NAME: 'secret-env-value' },
      hasHooks: true,
      hooks: { PreToolUse: [] },
    })
    const displayed = formatDangerousSettingsList(dangerous)
    expect(displayed).toContain('policyHelpers.macos')
    expect(displayed).toContain('policyHelpers.linux')
    expect(displayed).toContain('SECRET_ENV_NAME')
    expect(displayed.join('\n')).not.toContain('secret-env-value')
    expect(displayed.join('\n')).not.toContain('secret-script-body')
    expect(displayed.join('\n')).not.toContain('secret-shell-command')
    expect(hasDangerousSettingsChanged({}, settings)).toBe(true)
  })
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
      expect(getPolicyHelperSnapshot()?.output.managedSettings).toEqual({
        permissions: { deny: ['A'] },
      })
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
      expect(getPolicyHelperSnapshot()?.output.managedSettings).toEqual({
        permissions: { deny: ['B'] },
      })
      expect(composePolicySettings().settings).toEqual({
        permissions: { deny: ['B'] },
      })
    }, b)
    await runWithParentSnapshot(undefined, () => disposePolicyHelper(), a)
    await runWithParentSnapshot(undefined, async () => {
      expect(getPolicyHelperSnapshot()?.output.managedSettings).toEqual({
        permissions: { deny: ['B'] },
      })
      expect(composePolicySettings().settings).toEqual({
        permissions: { deny: ['B'] },
      })
      await disposePolicyHelper()
    }, b)
    expect(getPolicyHelperSnapshot()).toBeUndefined()
  })
})
