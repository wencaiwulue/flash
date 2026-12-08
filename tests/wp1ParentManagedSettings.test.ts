import { describe, expect, test } from 'bun:test'
import type { SettingsJson } from '../src/utils/settings/types.ts'
import { filterParentManagedSettings } from '../src/utils/settings/parentManagedSettingsFilter.ts'

describe('restrictive-only parent settings', () => {
  test('keeps deny and ask rules but drops exclamation removal rules', () => {
    const result = filterParentManagedSettings({
      permissions: {
        deny: ['Read(.env)', '!Read(.env.private)'],
        ask: ['Write(/tmp/**)'],
        allow: ['Read(/project/**)'],
      },
    }, null)
    expect(result).toEqual({
      permissions: {
        deny: ['Read(.env)'],
        ask: ['Write(/tmp/**)'],
      },
    })
  })

  test('keeps allow rules only when the admin has no corresponding lock', () => {
    const result = filterParentManagedSettings({
      permissions: {
        allow: ['Read(/project/**)'],
        additionalDirectories: ['/trusted'],
        disableBypassPermissionsMode: 'disable',
      },
    }, null)
    expect(result).toEqual({
      permissions: {
        allow: ['Read(/project/**)'],
        additionalDirectories: ['/trusted'],
        disableBypassPermissionsMode: 'disable',
      },
    })

    const locked = filterParentManagedSettings({
      permissions: {
        allow: ['Read(/project/**)'],
        additionalDirectories: ['/trusted'],
      },
    }, { allowManagedPermissionRulesOnly: true })
    expect(locked.permissions).toBeUndefined()
  })

  test('keeps restrictive sandbox state and drops permissive values under admin locks', () => {
    const result = filterParentManagedSettings({
      sandbox: {
        network: {
          deniedDomains: ['danger.example'],
          allowedDomains: ['api.example'],
        },
        filesystem: {
          denyRead: ['/secret'],
          denyWrite: ['/system'],
          allowRead: ['/project'],
        },
        credentials: {
          envVars: [{ name: 'AWS_SECRET_ACCESS_KEY', mode: 'deny' }],
          files: [{ path: '/creds.json', mode: 'deny' }],
          sigv4: { streaming: 'deny' },
        },
      },
    }, { sandbox: { filesystem: { allowManagedReadPathsOnly: true } } })
    expect(result).toMatchObject({
      sandbox: {
        network: { deniedDomains: ['danger.example'] },
        filesystem: { denyRead: ['/secret'], denyWrite: ['/system'] },
        credentials: {
          envVars: [{ name: 'AWS_SECRET_ACCESS_KEY', mode: 'deny' }],
          files: [{ path: '/creds.json', mode: 'deny' }],
          sigv4: { streaming: 'deny' },
        },
      },
    })
    expect(result.sandbox?.network?.allowedDomains).toBeUndefined()
    expect(result.sandbox?.filesystem?.allowRead).toBeUndefined()
  })

  test('keeps denial lists and restrictive allowlists only when admin does not define them', () => {
    const parent = {
      deniedModels: ['bad-model'],
      deniedMcpServers: [{ name: 'bad-server' }],
      blockedMarketplaces: ['bad-market'],
      availableModels: ['safe-model'],
      allowedMcpServers: [{ name: 'safe-server' }],
    } as unknown as SettingsJson
    expect(filterParentManagedSettings(parent, null)).toEqual(parent)

    const adminDefined = filterParentManagedSettings(parent, {
      availableModels: ['admin-model'],
      allowedMcpServers: [{ name: 'admin-server' }],
    })
    expect(adminDefined.availableModels).toBeUndefined()
    expect(adminDefined.allowedMcpServers).toBeUndefined()
    expect(adminDefined.deniedModels).toEqual(['bad-model'])
  })

  test('drops ordinary env, model settings, and parent behavior keys', () => {
    const result = filterParentManagedSettings({
      env: { WP1_PARENT: 'must-not-leak' },
      model: 'parent-model',
      fallbackModel: 'parent-fallback',
      managedSourcesBehavior: 'merge',
      parentSettingsBehavior: 'merge',
    } as SettingsJson, null)
    expect(result).toEqual({})
  })

  test('keeps restrictive switches and login pin only when admin is absent', () => {
    const parent = {
      allowManagedHooksOnly: true,
      allowManagedPermissionRulesOnly: true,
      allowManagedMcpServersOnly: true,
      disableSkillShellExecution: true,
      strictPluginOnlyCustomization: ['hooks'],
      forceLoginOrgUUID: 'org-parent',
    } as SettingsJson
    expect(filterParentManagedSettings(parent, null)).toEqual(parent)

    const adminOwnsLogin = filterParentManagedSettings(parent, {
      forceLoginOrgUUID: 'org-admin',
    })
    expect(adminOwnsLogin.forceLoginOrgUUID).toBeUndefined()
  })
})
