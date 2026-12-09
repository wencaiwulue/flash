import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type SourceSettings = Record<string, unknown> | null
let remoteSettings: SourceSettings
let mdmSettings: SourceSettings
let hkcuSettings: SourceSettings
let parentSettings: SourceSettings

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
  getMdmSettings: () => ({ settings: mdmSettings ?? {}, errors: [] }),
  getHkcuSettings: () => ({ settings: hkcuSettings ?? {}, errors: [] }),
}))

const settingsModule = await import('../src/utils/settings/settings.ts')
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

  test('drops parent settings under admin first-wins', () => {
    remoteSettings = { model: 'remote' }
    settingsModule.setParentManagedSettings({
      permissions: { deny: ['Read(.env)'] },
    } as never)
    expect(settingsModule.getSettingsForSource('policySettings')).toEqual({
      model: 'remote',
    })
  })

  test('merges restrictive parent below admin merge without admin lock bypass', () => {
    remoteSettings = {
      managedSourcesBehavior: 'merge',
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
      permissions: { deny: ['Read(.parent)'] },
    })
  })
})
