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
        allow: ['Read(/project/**)'],
      },
    })
  })

  test('preserves allow independently of deny or ask rules', () => {
    for (const permissions of [
      { deny: ['Read(.env)'] },
      { ask: ['Write(/tmp/**)'] },
    ]) {
      const result = filterParentManagedSettings({
        permissions: {
          ...permissions,
          allow: ['Read(/project/**)'],
        },
      }, null)

      expect(result.permissions?.allow).toEqual(['Read(/project/**)'])
    }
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
        network: {
          deniedDomains: ['danger.example'],
          allowedDomains: ['api.example'],
        },
        filesystem: { denyRead: ['/secret'], denyWrite: ['/system'] },
        credentials: {
          envVars: [{ name: 'AWS_SECRET_ACCESS_KEY', mode: 'deny' }],
          files: [{ path: '/creds.json', mode: 'deny' }],
          sigv4: { streaming: 'deny' },
        },
      },
    })
    expect(result.sandbox?.network?.allowedDomains).toEqual(['api.example'])
    expect(result.sandbox?.filesystem?.allowRead).toBeUndefined()
  })

  test('suppresses filesystem allowRead only under the filesystem lock', () => {
    const result = filterParentManagedSettings({
      sandbox: {
        network: { allowedDomains: ['api.example'] },
        filesystem: { allowRead: ['/project'] },
      },
    }, { sandbox: { network: { allowManagedDomainsOnly: true } } })

    expect(result.sandbox?.network?.allowedDomains).toBeUndefined()
    expect(result.sandbox?.filesystem?.allowRead).toEqual(['/project'])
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
      disableAllHooks: true,
      disableAutoMode: 'disable',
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

  test('handles malformed rule entries without unsafe string assertions', () => {
    const parent = {
      permissions: {
        deny: [42, '!Read(.env)', 'Read(.env)'],
      },
    } as unknown as SettingsJson

    expect(filterParentManagedSettings(parent, null)).toEqual({
      permissions: { deny: [42, 'Read(.env)'] },
    })
  })

  test('clones retained collections instead of exposing parent arrays', () => {
    const parent = {
      deniedModels: ['bad-model'],
      deniedMcpServers: [{ name: 'bad-server' }],
      blockedMarketplaces: ['bad-market'],
      availableModels: ['safe-model'],
      strictPluginOnlyCustomization: ['hooks'],
      permissions: {
        deny: ['Read(.env)'],
        allow: ['Read(/project/**)'],
        additionalDirectories: ['/trusted'],
      },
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
      },
    } as unknown as SettingsJson

    const result = filterParentManagedSettings(parent, null)

    expect(result.deniedModels).not.toBe(parent.deniedModels)
    expect(result.deniedMcpServers).not.toBe(parent.deniedMcpServers)
    expect(result.blockedMarketplaces).not.toBe(parent.blockedMarketplaces)
    expect(result.availableModels).not.toBe(parent.availableModels)
    expect(result.strictPluginOnlyCustomization).not.toBe(
      parent.strictPluginOnlyCustomization,
    )
    expect(result.permissions?.deny).not.toBe(parent.permissions?.deny)
    expect(result.permissions?.allow).not.toBe(parent.permissions?.allow)
    expect(result.permissions?.additionalDirectories).not.toBe(
      parent.permissions?.additionalDirectories,
    )
    expect(result.sandbox?.network?.allowedDomains).not.toBe(
      parent.sandbox?.network?.allowedDomains,
    )
    expect(result.sandbox?.filesystem?.denyRead).not.toBe(
      parent.sandbox?.filesystem?.denyRead,
    )
    expect(result.sandbox?.filesystem?.denyWrite).not.toBe(
      parent.sandbox?.filesystem?.denyWrite,
    )
    expect(result.sandbox?.filesystem?.allowRead).not.toBe(
      parent.sandbox?.filesystem?.allowRead,
    )
  })

  test('preserves explicitly empty restrictive allowlists', () => {
    const result = filterParentManagedSettings({
      availableModels: [],
      allowedMcpServers: [],
      allowedProviders: [],
    }, null)
    expect(result).toEqual({
      availableModels: [],
      allowedMcpServers: [],
      allowedProviders: [],
    })
  })

  test('forces parent file masks to sentinel-only and severs credential entry aliases', () => {
    const parent = {
      sandbox: {
        credentials: {
          files: [{
            path: '/creds.json',
            mode: 'mask',
            injectHosts: ['must-not-inject.example'],
            extract: '(secret)',
          }],
          envVars: [{ name: 'SECRET', mode: 'deny' }],
        },
      },
    } as unknown as SettingsJson
    const result = filterParentManagedSettings(parent, null)
    expect(result).toEqual({
      sandbox: {
        credentials: {
          files: [{ path: '/creds.json', mode: 'mask', injectHosts: [] }],
          envVars: [{ name: 'SECRET', mode: 'deny' }],
        },
      },
    })
    const resultFile = result.sandbox?.credentials?.files?.[0] as Record<string, unknown>
    const resultEnv = result.sandbox?.credentials?.envVars?.[0] as Record<string, unknown>
    expect(resultFile).not.toBe(parent.sandbox?.credentials?.files?.[0])
    expect(resultEnv).not.toBe(parent.sandbox?.credentials?.envVars?.[0])
  })

  test('retains only deny credential envVars entries', () => {
    const result = filterParentManagedSettings({
      sandbox: {
        credentials: {
          envVars: [
            { name: 'PUBLIC_TOKEN', mode: 'allow' },
            { name: 'AWS_SECRET_ACCESS_KEY', mode: 'deny' },
          ],
        },
      },
    } as unknown as SettingsJson, null)

    expect(result.sandbox?.credentials?.envVars).toEqual([
      { name: 'AWS_SECRET_ACCESS_KEY', mode: 'deny' },
    ])
  })
})
