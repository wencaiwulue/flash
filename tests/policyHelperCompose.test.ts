import { describe, expect, test } from 'bun:test'
import {
  mergeHelperManagedSettings,
  selectPolicyHelper,
  type PolicyHelperBaseDocument,
  type PolicyHelperSource,
} from '../src/utils/settings/policyHelperSelection.ts'
import type { SettingsJson } from '../src/utils/settings/types.ts'

function document(
  source: PolicyHelperSource,
  settings: SettingsJson,
): PolicyHelperBaseDocument {
  return { source, settings, verified: true, approved: true }
}

describe('policy helper selection', () => {
  test('uses OS entry, then static default, then singular', () => {
    const base = document('file', {
      policyHelpers: {
        linux: {
          path: '/opt/linux',
          defaultSettings: { cleanupPeriodDays: 10 },
        },
        macos: { path: '/opt/macos' },
      },
      policyHelper: { path: '/opt/singular' },
    } as SettingsJson)

    expect(selectPolicyHelper(base, 'linux')).toMatchObject({
      kind: 'helper',
      entryKey: 'linux',
      fromPerOs: true,
      config: { path: '/opt/linux' },
      fallback: {
        sourceField: 'policyHelpers.linux.defaultSettings',
        settings: { cleanupPeriodDays: 10 },
      },
    })
    expect(selectPolicyHelper(base, 'wsl')).toMatchObject({
      kind: 'helper',
      entryKey: 'linux',
      fromPerOs: true,
    })
    expect(selectPolicyHelper(base, 'windows')).toMatchObject({
      kind: 'helper',
      entryKey: 'policyHelper',
      fromPerOs: false,
    })
  })

  test('prefers the current WSL entry over the linux fallback', () => {
    const result = selectPolicyHelper(document('file', {
      policyHelpers: {
        wsl: { path: '/opt/wsl' },
        linux: { path: '/opt/linux' },
      },
    } as SettingsJson), 'wsl')

    expect(result).toMatchObject({
      kind: 'helper',
      entryKey: 'wsl',
      config: { path: '/opt/wsl' },
    })
  })

  test('uses an entry defaultSettings payload before the map default and singular', () => {
    const result = selectPolicyHelper(document('file', {
      policyHelpers: {
        linux: { defaultSettings: { cleanupPeriodDays: 10 } },
        default: { cleanupPeriodDays: 30 },
      },
      policyHelper: { path: '/opt/singular' },
    } as SettingsJson), 'linux')

    expect(result).toMatchObject({
      kind: 'default',
      serving: 'default',
      entryKey: 'linux',
      fallback: {
        sourceField: 'policyHelpers.linux.defaultSettings',
        settings: { cleanupPeriodDays: 10 },
      },
    })
  })

  test('uses a static payload before singular when no OS helper exists', () => {
    const result = selectPolicyHelper(document('file', {
      policyHelpers: { default: { permissions: { deny: ['Bash'] } } },
      policyHelper: { path: '/opt/singular' },
    } as SettingsJson), 'linux')

    expect(result).toMatchObject({
      kind: 'default',
      serving: 'default',
      entryKey: 'default',
      fallback: {
        sourceField: 'policyHelpers.default',
        settings: { permissions: { deny: ['Bash'] } },
      },
    })
  })

  test('falls back to the singular helper for local admin sources', () => {
    for (const source of ['plist', 'hklm', 'file'] as const) {
      expect(selectPolicyHelper(document(source, {
        policyHelper: { path: '/opt/singular' },
      } as SettingsJson), 'linux')).toMatchObject({
        kind: 'helper',
        serving: 'helper',
        entryKey: 'policyHelper',
        fromPerOs: false,
        config: { path: '/opt/singular' },
      })
    }
  })

  test('never executes the singular helper from remote settings', () => {
    expect(selectPolicyHelper(document('remote', {
      policyHelper: { path: '/opt/no' },
    } as SettingsJson), 'linux')).toBeNull()
  })

  test('ignores all helper configuration from HKCU and parent settings', () => {
    for (const source of ['hkcu', 'parent'] as const) {
      expect(selectPolicyHelper(document(source, {
        policyHelpers: {
          linux: { path: '/opt/no' },
          default: { cleanupPeriodDays: 10 },
        },
        policyHelper: { path: '/opt/no' },
      } as SettingsJson), 'linux')).toBeNull()
    }
  })

  test('preserves valid static payloads despite structural diagnostics', () => {
    const result = selectPolicyHelper(document('file', {
      policyHelpers: {
        linux: 42,
        default: { cleanupPeriodDays: 10 },
      },
    } as unknown as SettingsJson), 'linux')

    expect(result).toMatchObject({
      kind: 'default',
      entryKey: 'default',
      fallback: { settings: { cleanupPeriodDays: 10 } },
      diagnostics: [
        {
          path: 'policyHelpers.linux',
          message: 'expected an OS entry object',
          startupFatal: true,
        },
      ],
    })
  })
})

describe('mergeHelperManagedSettings', () => {
  test('uses helper scalar/object values and unions ordinary arrays', () => {
    expect(mergeHelperManagedSettings(
      {
        permissions: { deny: ['Read', 'Bash'], allow: ['Bash'] },
        cleanupPeriodDays: 30,
        env: { SHARED: 'base', BASE_ONLY: 'yes' },
      },
      {
        permissions: { deny: ['Bash', 'Write'] },
        cleanupPeriodDays: 7,
        env: { SHARED: 'helper' },
      },
    )).toEqual({
      permissions: {
        deny: ['Read', 'Bash', 'Write'],
        allow: ['Bash'],
      },
      cleanupPeriodDays: 7,
      env: { SHARED: 'helper', BASE_ONLY: 'yes' },
    })
  })

  test('keeps helper whole values for restrictions and strips recursive keys', () => {
    const result = mergeHelperManagedSettings(
      {
        availableModels: ['a', 'b'],
        fallbackModel: ['base'],
        policyHelpers: { linux: { path: '/bad' } },
      } as SettingsJson,
      {
        availableModels: ['c'],
        fallbackModel: ['helper'],
        policyHelper: { path: '/bad' },
      } as SettingsJson,
    )

    expect(result).toEqual({
      availableModels: ['c'],
      fallbackModel: ['helper'],
    })
  })

  test('keeps nested restriction and value-whole settings from the helper', () => {
    const base = {
      gatewayInternalNetworks: ['192.0.2.0/24'],
      sandbox: {
        filesystem: {
          allowRead: ['/base'],
          denyRead: ['/keep-base'],
        },
        credentials: {
          awsPairs: [{ accessKeyIdVar: 'BASE_ID', secretAccessKeyVar: 'BASE_SECRET' }],
        },
        ripgrep: { command: '/base/rg', args: ['--base'] },
      },
    } as SettingsJson
    const helper = {
      gatewayInternalNetworks: ['198.51.100.0/24'],
      sandbox: {
        filesystem: { allowRead: ['/helper'] },
        credentials: {
          awsPairs: [{ accessKeyIdVar: 'HELPER_ID', secretAccessKeyVar: 'HELPER_SECRET' }],
        },
        ripgrep: { command: '/helper/rg' },
      },
    } as SettingsJson

    expect(mergeHelperManagedSettings(base, helper)).toEqual({
      gatewayInternalNetworks: ['198.51.100.0/24'],
      sandbox: {
        filesystem: {
          allowRead: ['/helper'],
          denyRead: ['/keep-base'],
        },
        credentials: {
          awsPairs: [{ accessKeyIdVar: 'HELPER_ID', secretAccessKeyVar: 'HELPER_SECRET' }],
        },
        ripgrep: { command: '/helper/rg' },
      },
    })
  })

  test('clone-on-write keeps inputs unchanged and does not alias output', () => {
    const base = {
      permissions: { deny: ['Read'] },
      env: { BASE_ONLY: 'yes' },
    } as SettingsJson
    const helper = {
      permissions: { allow: ['Bash'] },
      sandbox: { ripgrep: { command: '/helper/rg' } },
    } as SettingsJson
    const baseSnapshot = structuredClone(base)
    const helperSnapshot = structuredClone(helper)

    const result = mergeHelperManagedSettings(base, helper)
    ;(result.permissions as { deny: string[] }).deny.push('Write')
    ;(result.env as Record<string, string>).BASE_ONLY = 'changed'
    ;(result.sandbox as { ripgrep: { command: string } }).ripgrep.command = '/changed/rg'

    expect(base).toEqual(baseSnapshot)
    expect(helper).toEqual(helperSnapshot)
  })
})
