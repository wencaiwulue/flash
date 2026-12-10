import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ValidationError } from '../src/utils/settings/validation.ts'

type SourceSettings = Record<string, unknown> | null
let remoteSettings: SourceSettings
let mdmSettings: SourceSettings
let hkcuSettings: SourceSettings
let parentSettings: SourceSettings
let mdmErrors: ValidationError[]
let hkcuErrors: ValidationError[]

const remoteManagedSettingsActual = await import(
  '../src/services/remoteManagedSettings/syncCacheState.ts?actual'
)
const mdmSettingsActual = await import(
  '../src/utils/settings/mdm/settings.ts?actual'
)

mock.module('../src/services/remoteManagedSettings/syncCacheState.ts', () => ({
  ...remoteManagedSettingsActual,
  getRemoteManagedSettingsSyncFromCache: () => remoteSettings,
}))
mock.module('../src/utils/settings/mdm/settings.ts', () => ({
  ...mdmSettingsActual,
  getMdmSettings: () => ({ settings: mdmSettings ?? {}, errors: mdmErrors }),
  getHkcuSettings: () => ({ settings: hkcuSettings ?? {}, errors: hkcuErrors }),
}))

const settingsModule = await import('../src/utils/settings/settings.ts')
const managedSettingsRuntime = await import(
  '../src/utils/settings/managedSettingsRuntime.ts'
)
const hooksConfigSnapshot = await import(
  '../src/utils/hooks/hooksConfigSnapshot.ts'
)
const { SettingsSchema } = await import('../src/utils/settings/types.ts')
const { resetSettingsCache } = await import(
  '../src/utils/settings/settingsCache.ts'
)
const {
  getManagedFilePath,
  getManagedSettingsDropInDir,
} = await import('../src/utils/settings/managedPath.ts')

const originalEnv = {
  managedPath: process.env.CLAUDE_CODE_MANAGED_SETTINGS_PATH,
  userType: process.env.USER_TYPE,
}

let root: string | undefined

beforeEach(() => {
  remoteSettings = null
  mdmSettings = null
  hkcuSettings = null
  parentSettings = null
  mdmErrors = []
  hkcuErrors = []
  settingsModule.setParentManagedSettings(undefined)
  useManagedRoot()
  resetSettingsCache()
})

afterEach(() => {
  settingsModule.setParentManagedSettings(undefined)
  resetSettingsCache()
  if (root) rmSync(root, { recursive: true, force: true })
  root = undefined
  if (originalEnv.managedPath === undefined) {
    delete process.env.CLAUDE_CODE_MANAGED_SETTINGS_PATH
  } else {
    process.env.CLAUDE_CODE_MANAGED_SETTINGS_PATH = originalEnv.managedPath
  }
  if (originalEnv.userType === undefined) {
    delete process.env.USER_TYPE
  } else {
    process.env.USER_TYPE = originalEnv.userType
  }
  getManagedFilePath.cache.clear()
  getManagedSettingsDropInDir.cache.clear()
})

function useManagedRoot(): string {
  if (root) return root
  root = mkdtempSync(join(tmpdir(), 'wp1-managed-'))
  process.env.USER_TYPE = 'ant'
  process.env.CLAUDE_CODE_MANAGED_SETTINGS_PATH = root
  getManagedFilePath.cache.clear()
  getManagedSettingsDropInDir.cache.clear()
  mkdirSync(root, { recursive: true })
  return root
}

describe('managed settings schema', () => {
  test('accepts both behavior enums', () => {
    expect(SettingsSchema().safeParse({
      managedSourcesBehavior: 'merge',
      parentSettingsBehavior: 'first-wins',
    }).success).toBe(true)
  })

  test.each(['highest', '', 1, true])('rejects invalid behavior %s', value => {
    expect(SettingsSchema().safeParse({
      managedSourcesBehavior: value,
    }).success).toBe(false)
  })
})

describe('admin tier composition through settings consumers', () => {
  test('uses the highest policy tier under first-wins', () => {
    remoteSettings = { model: 'remote', cleanupPeriodDays: 90 }
    mdmSettings = { model: 'mdm' }
    expect(settingsModule.getSettingsForSource('policySettings')).toMatchObject({
      model: 'remote',
      cleanupPeriodDays: 90,
    })
  })

  test('merges all admin tiers when the highest source requests merge', () => {
    remoteSettings = {
      managedSourcesBehavior: 'merge',
      cleanupPeriodDays: 90,
    }
    mdmSettings = {
      cleanupPeriodDays: 30,
      allowedHttpHookUrls: ['https://mdm.example/*'],
    }
    expect(settingsModule.getSettingsForSource('policySettings')).toMatchObject({
      cleanupPeriodDays: 90,
      allowedHttpHookUrls: ['https://mdm.example/*'],
    })
  })

  test('lets a lower source carry behavior without changing the mode', () => {
    mdmSettings = { managedSourcesBehavior: 'merge', model: 'mdm' }
    remoteSettings = { model: 'remote' }
    expect(settingsModule.getSettingsForSource('policySettings')).toMatchObject({
      model: 'remote',
    })
    expect(
      settingsModule.getSettingsForSource('policySettings')?.managedSourcesBehavior,
    ).toBeUndefined()
  })

  test('uses managed file drop-ins after the base file', () => {
    const managedRoot = useManagedRoot()
    writeFileSync(join(managedRoot, 'managed-settings.json'), JSON.stringify({
      cleanupPeriodDays: 30,
      allowedHttpHookUrls: ['https://base.example/*'],
      managedSourcesBehavior: 'merge',
    }))
    const dropInDir = join(managedRoot, 'managed-settings.d')
    mkdirSync(dropInDir)
    writeFileSync(join(dropInDir, '10-security.json'), JSON.stringify({
      allowManagedHooksOnly: true,
    }))
    writeFileSync(join(dropInDir, '05-urls.json'), JSON.stringify({
      allowedHttpHookUrls: ['https://dropin.example/*'],
    }))
    resetSettingsCache()
    expect(settingsModule.getSettingsForSource('policySettings')).toMatchObject({
      cleanupPeriodDays: 30,
      allowManagedHooksOnly: true,
      allowedHttpHookUrls: [
        'https://base.example/*',
        'https://dropin.example/*',
      ],
    })
  })

  test('falls back to HKCU when no admin tier exists', () => {
    hkcuSettings = { model: 'hkcu', cleanupPeriodDays: 15 }
    expect(settingsModule.getSettingsForSource('policySettings')).toMatchObject({
      model: 'hkcu',
      cleanupPeriodDays: 15,
    })
  })
})

describe('parent managed settings through the policy pipeline', () => {
  test('applies restrictive parent as the sole tier when no admin exists', () => {
    parentSettings = {
      permissions: { deny: ['Read(.env)'], allow: ['Read(/project/**)'] },
      env: { WP1_PARENT: 'secret' },
    }
    settingsModule.setParentManagedSettings(parentSettings as never)
    const result = settingsModule.getSettingsForSource('policySettings')
    expect(result).toEqual({
      permissions: { deny: ['Read(.env)'], allow: ['Read(/project/**)'] },
    })
  })

  test('uses restrictive parent as the sole policy tier instead of HKCU fallback', () => {
    hkcuSettings = { permissions: { deny: ['Read(hkcu)'] } }
    settingsModule.setParentManagedSettings({
      permissions: { deny: ['Read(parent)'] },
    } as never)
    expect(settingsModule.getSettingsForSource('policySettings')).toEqual({
      permissions: { deny: ['Read(parent)'] },
    })
  })

  test('drops parent settings under admin first-wins', () => {
    remoteSettings = { model: 'remote' }
    settingsModule.setParentManagedSettings({
      permissions: { deny: ['Read(.env)'] },
    } as never)
    expect(settingsModule.getSettingsForSource('policySettings')).toEqual({
      model: 'remote',
    })
  })

  test('drops parent by default even when admin sources merge with each other', () => {
    remoteSettings = {
      managedSourcesBehavior: 'merge',
      permissions: { allow: ['Bash'] },
    }
    settingsModule.setParentManagedSettings({
      permissions: { deny: ['Bash'] },
    } as never)
    expect(settingsModule.getSettingsForSource('policySettings')).toEqual({
      permissions: { allow: ['Bash'] },
    })
  })

  test('merges restrictive parent below explicit admin parent merge without admin lock bypass', () => {
    remoteSettings = {
      managedSourcesBehavior: 'merge',
      parentSettingsBehavior: 'merge',
      allowManagedPermissionRulesOnly: true,
    }
    settingsModule.setParentManagedSettings({
      permissions: {
        deny: ['Read(.parent)'],
        allow: ['Read(/parent/**)'],
        additionalDirectories: ['/parent'],
      },
    } as never)
    expect(settingsModule.getSettingsForSource('policySettings')).toEqual({
      allowManagedPermissionRulesOnly: true,
      parentSettingsBehavior: 'merge',
      permissions: { deny: ['Read(.parent)'] },
    })
  })

  test('deep merges same-key parent and admin objects with admin scalar precedence', () => {
    remoteSettings = {
      managedSourcesBehavior: 'merge',
      parentSettingsBehavior: 'merge',
      allowManagedHooksOnly: false,
      permissions: {
        deny: ['Read(.admin)', 'Read(.shared)'],
        ask: ['Bash(admin:*)'],
        defaultMode: 'acceptEdits',
        disableBypassPermissionsMode: 'disable',
      },
      sandbox: {
        enabled: true,
        network: {
          allowedDomains: ['admin.example', 'shared.example'],
        },
        filesystem: {
          allowRead: ['/admin-read'],
          denyRead: ['/admin-read-denied'],
          denyWrite: ['/admin-write-denied'],
        },
      },
    }
    settingsModule.setParentManagedSettings({
      allowManagedHooksOnly: true,
      permissions: {
        allow: ['Read(/parent/**)'],
        deny: ['Read(.parent)', 'Read(.shared)'],
        ask: ['Bash(parent:*)'],
        additionalDirectories: ['/parent'],
      },
      sandbox: {
        network: {
          allowedDomains: ['parent.example', 'shared.example'],
        },
        filesystem: {
          allowRead: ['/parent-read'],
          denyRead: ['/parent-read-denied'],
          denyWrite: ['/parent-write-denied'],
        },
      },
    } as never)

    expect(settingsModule.getSettingsForSource('policySettings')).toEqual({
      allowManagedHooksOnly: false,
      parentSettingsBehavior: 'merge',
      permissions: {
        allow: ['Read(/parent/**)'],
        deny: ['Read(.parent)', 'Read(.shared)', 'Read(.admin)'],
        ask: ['Bash(parent:*)', 'Bash(admin:*)'],
        additionalDirectories: ['/parent'],
        defaultMode: 'acceptEdits',
        disableBypassPermissionsMode: 'disable',
      },
      sandbox: {
        enabled: true,
        network: {
          allowedDomains: ['parent.example', 'shared.example', 'admin.example'],
        },
        filesystem: {
          allowRead: ['/parent-read', '/admin-read'],
          denyRead: ['/parent-read-denied', '/admin-read-denied'],
          denyWrite: ['/parent-write-denied', '/admin-write-denied'],
        },
      },
    })
  })

  test('setting parent settings invalidates warm per-source and merged caches', () => {
    expect(settingsModule.getSettingsForSource('policySettings')).toBeNull()
    expect(settingsModule.getInitialSettings().permissions?.deny ?? []).not.toContain(
      'Read(.warm-parent)',
    )

    settingsModule.setParentManagedSettings({
      permissions: { deny: ['Read(.warm-parent)'] },
    })

    expect(settingsModule.getSettingsForSource('policySettings')).toEqual({
      permissions: { deny: ['Read(.warm-parent)'] },
    })
    expect(settingsModule.getInitialSettings().permissions?.deny).toContain(
      'Read(.warm-parent)',
    )
  })

  test('clearing parent settings invalidates warm per-source and merged caches', () => {
    settingsModule.setParentManagedSettings({
      permissions: { deny: ['Read(.cleared-parent)'] },
    })
    expect(settingsModule.getSettingsForSource('policySettings')).toEqual({
      permissions: { deny: ['Read(.cleared-parent)'] },
    })
    expect(settingsModule.getInitialSettings().permissions?.deny).toContain(
      'Read(.cleared-parent)',
    )

    settingsModule.setParentManagedSettings(undefined)

    expect(settingsModule.getSettingsForSource('policySettings')).toBeNull()
    expect(settingsModule.getInitialSettings().permissions?.deny ?? []).not.toContain(
      'Read(.cleared-parent)',
    )
  })

  test('keeps parent hook and auto-mode restrictions through real policy consumers', () => {
    settingsModule.setParentManagedSettings({
      disableAllHooks: true,
      disableAutoMode: 'disable',
    } as never)
    expect(settingsModule.getSettingsForSource('policySettings')).toEqual({
      disableAllHooks: true,
      disableAutoMode: 'disable',
    })
    hooksConfigSnapshot.resetHooksConfigSnapshot()
    expect(hooksConfigSnapshot.shouldDisableAllHooksIncludingManaged()).toBe(true)
    expect(hooksConfigSnapshot.getHooksConfigFromSnapshot()).toEqual({})
  })

  test('preserves denied domains and forces parent credential masks to sentinel-only', () => {
    settingsModule.setParentManagedSettings({
      sandbox: {
        network: { deniedDomains: ['danger.example'] },
        credentials: {
          files: [{
            path: '/creds.json',
            mode: 'mask',
            injectHosts: ['must-not-inject.example'],
            extract: '(secret)',
          }],
        },
      },
    } as never)
    expect(settingsModule.getSettingsForSource('policySettings')).toEqual({
      sandbox: {
        network: { deniedDomains: ['danger.example'] },
        credentials: {
          files: [{ path: '/creds.json', mode: 'mask', injectHosts: [] }],
        },
      },
    })
  })
})

describe('managed policy validation diagnostics', () => {
  test('getSettingsWithErrors preserves corrupt managed-file diagnostics', () => {
    const managedRoot = useManagedRoot()
    const file = join(managedRoot, 'managed-settings.json')
    writeFileSync(file, '{"model":')

    const result = settingsModule.getSettingsWithErrors()
    expect(result.errors).toContainEqual(expect.objectContaining({
      file,
      path: '',
      message: 'Invalid or malformed JSON',
      severity: 'error',
    }))
  })

  test('composition and merged settings preserve every structured source diagnostic', () => {
    remoteSettings = { model: 42 }
    mdmErrors = [{
      file: 'Registry: HKLM',
      path: 'permissions.deny',
      message: 'MDM diagnostic',
      suggestion: 'Fix the HKLM policy',
      severity: 'warning',
    }]
    hkcuSettings = { model: 'hkcu' }
    hkcuErrors = [{
      file: 'Registry: HKCU',
      path: 'cleanupPeriodDays',
      message: 'HKCU diagnostic',
      severity: 'error',
    }]

    const managedRoot = useManagedRoot()
    const baseFile = join(managedRoot, 'managed-settings.json')
    writeFileSync(baseFile, JSON.stringify({ model: 42 }))
    const dropInDir = join(managedRoot, 'managed-settings.d')
    mkdirSync(dropInDir)
    const dropInFile = join(dropInDir, '10-invalid.json')
    writeFileSync(dropInFile, JSON.stringify({ cleanupPeriodDays: -1 }))

    const composed = managedSettingsRuntime.composePolicySettings()
    expect(composed.settings).toEqual({ model: 'hkcu' })
    expect(composed.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        file: 'remote managed settings',
        path: 'model',
        message: 'Expected string, but received number',
        severity: 'error',
      }),
      ...mdmErrors,
      expect.objectContaining({
        file: baseFile,
        path: 'model',
        message: 'Expected string, but received number',
        severity: 'error',
      }),
      expect.objectContaining({
        file: dropInFile,
        path: 'cleanupPeriodDays',
        message: 'Number must be greater than or equal to 0',
        severity: 'error',
      }),
      ...hkcuErrors,
    ]))
    expect(settingsModule.getSettingsForSource('policySettings')).toEqual({
      model: 'hkcu',
    })

    const merged = settingsModule.getSettingsWithErrors()
    for (const error of composed.errors) {
      expect(merged.errors).toContainEqual(error)
    }
  })
})
