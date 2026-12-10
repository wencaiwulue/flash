import { describe, expect, test } from 'bun:test'
import { SandboxSettingsSchema } from '../src/entrypoints/sandboxTypes.ts'
import type { SettingsJson } from '../src/utils/settings/types.ts'
import {
  composeManagedSettings,
  getManagedSourcesBehavior,
  removeManagedComposerKeys,
  type ManagedTier,
} from '../src/utils/settings/managedSettingsComposer.ts'

function tier(
  source: ManagedTier['source'],
  settings: SettingsJson,
): ManagedTier {
  return { source, settings }
}

function mergeTiers(settings: ManagedTier[]): SettingsJson | null {
  const highest = tier('remote', {
    managedSourcesBehavior: 'merge',
  } as SettingsJson)
  return composeManagedSettings([highest, ...settings])
}

describe('managed sources behavior selection', () => {
  test('uses first-wins by default', () => {
    expect(getManagedSourcesBehavior([])).toBe('first-wins')
  })

  test('reads merge only from the highest policy tier', () => {
    const tiers = [
      tier('remote', { model: 'remote-model' }),
      tier('mdm', { managedSourcesBehavior: 'merge' } as SettingsJson),
      tier('file', { managedSourcesBehavior: 'merge' } as SettingsJson),
    ]
    expect(getManagedSourcesBehavior(tiers)).toBe('first-wins')
  })

  test('uses the mode when carried by the highest policy tier', () => {
    const tiers = [
      tier('remote', { managedSourcesBehavior: 'merge' } as SettingsJson),
      tier('mdm', { managedSourcesBehavior: 'first-wins' } as SettingsJson),
    ]
    expect(getManagedSourcesBehavior(tiers)).toBe('merge')
  })

  test('rejects invalid mode values', () => {
    expect(() => getManagedSourcesBehavior([
      tier('remote', {
        managedSourcesBehavior: 'always-merge',
      } as unknown as SettingsJson),
    ])).toThrow('managedSourcesBehavior')
  })
})

describe('first-wins composition', () => {
  test('uses the highest policy tier as the policy body', () => {
    const result = composeManagedSettings([
      tier('remote', { model: 'remote', cleanupPeriodDays: 90 }),
      tier('mdm', { model: 'mdm', availableModels: ['mdm-model'] }),
      tier('file', { model: 'file' }),
    ])
    expect(result).toEqual({
      model: 'remote',
      cleanupPeriodDays: 90,
    })
  })

  test('merges env per variable and keeps local auth pins ahead of remote', () => {
    const result = composeManagedSettings([
      tier('remote', {
        env: { WP1_TIER: 'remote', WP1_ONLY_REMOTE: 'yes' },
        forceLoginMethod: 'claudeai',
      }),
      tier('file', {
        env: { WP1_TIER: 'file', WP1_ONLY_FILE: 'yes' },
        forceLoginOrgUUID: 'org-file',
      }),
    ])
    expect(result).toEqual({
      env: {
        WP1_TIER: 'remote',
        WP1_ONLY_REMOTE: 'yes',
        WP1_ONLY_FILE: 'yes',
      },
      forceLoginOrgUUID: 'org-file',
    })
  })

  test('selects the mode from a mode-only tier but the policy body from a policy-key tier', () => {
    const result = composeManagedSettings([
      tier('remote', { managedSourcesBehavior: 'first-wins' } as SettingsJson),
      tier('mdm', { model: 'mdm', cleanupPeriodDays: 30 }),
      tier('file', { model: 'file' }),
    ])
    expect(result).toEqual({ model: 'mdm', cleanupPeriodDays: 30 })
  })

  test('returns null when no tier carries a policy key', () => {
    expect(composeManagedSettings([
      tier('remote', { managedSourcesBehavior: 'merge' } as SettingsJson),
    ])).toBeNull()
  })

  test('falls back to HKCU settings only through the caller-provided fallback', () => {
    expect(composeManagedSettings([])).toBeNull()
  })
})

describe('local login pins', () => {
  test('keeps local org and method pins from different local tiers in merge mode', () => {
    const result = mergeTiers([
      tier('mdm', { forceLoginMethod: 'console' }),
      tier('file', { forceLoginOrgUUID: 'org-file' }),
    ])
    expect(result?.forceLoginMethod).toBe('console')
    expect(result?.forceLoginOrgUUID).toBe('org-file')
  })

  test('takes each local pin from the highest local tier that defines it', () => {
    const result = mergeTiers([
      tier('mdm', { forceLoginOrgUUID: 'org-mdm' }),
      tier('file', { forceLoginOrgUUID: 'org-file' }),
    ])
    expect(result?.forceLoginOrgUUID).toBe('org-mdm')
  })

  test('preserves split local pins ahead of remote in first-wins mode', () => {
    const result = composeManagedSettings([
      tier('remote', { model: 'remote', forceLoginMethod: 'claudeai' }),
      tier('mdm', { forceLoginOrgUUID: 'org-mdm' }),
      tier('file', { forceLoginMethod: 'console' }),
    ])
    expect(result).toMatchObject({
      model: 'remote',
      forceLoginOrgUUID: 'org-mdm',
      forceLoginMethod: 'console',
    })
  })
})

describe('merge composition', () => {
  test('merges scalars by highest definition and arrays by append+dedupe', () => {
    const result = mergeTiers([
      tier('mdm', {
        cleanupPeriodDays: 45,
        allowedHttpHookUrls: ['https://mdm.example/*'],
        permissions: { deny: ['Read(.claude/**)'] },
      }),
      tier('file', {
        cleanupPeriodDays: 30,
        allowedHttpHookUrls: [
          'https://file.example/*',
          'https://mdm.example/*',
        ],
        permissions: { deny: ['Read(.env)'] },
      }),
    ])
    expect(result).toEqual({
      cleanupPeriodDays: 45,
      allowedHttpHookUrls: [
        'https://file.example/*',
        'https://mdm.example/*',
      ],
      permissions: { deny: ['Read(.env)', 'Read(.claude/**)'] },
    })
  })

  test('takes the fallback model chain whole from the highest defining source', () => {
    const result = mergeTiers([
      tier('mdm', { fallbackModel: ['remote-a', 'remote-b'] }),
      tier('file', { fallbackModel: ['file-a'] }),
    ])
    expect(result?.fallbackModel).toEqual(['remote-a', 'remote-b'])
  })

  test('preserves highest-tier permission fields and strict lower-tier locks', () => {
    const result = mergeTiers([
      tier('mdm', {
        permissions: {
          blockReadsOutsideWorkingDirectories: true,
          denyInsteadOfPrompting: true,
          defaultMode: 'acceptEdits',
          deny: ['Read(.env)'],
        },
      } as unknown as SettingsJson),
      tier('file', {
        permissions: {
          deny: ['Bash'],
          blockReadsOutsideWorkingDirectories: false,
        },
      } as unknown as SettingsJson),
    ])
    expect(result?.permissions).toEqual({
      blockReadsOutsideWorkingDirectories: true,
      denyInsteadOfPrompting: true,
      defaultMode: 'acceptEdits',
      deny: ['Bash', 'Read(.env)'],
    })
  })

  test('applies a lower-tier block-read restriction even when the highest tier omits it', () => {
    const result = mergeTiers([
      tier('mdm', { permissions: { deny: ['Read(.env)'] } }),
      tier('file', {
        permissions: { blockReadsOutsideWorkingDirectories: true },
      } as unknown as SettingsJson),
    ])
    expect(result?.permissions).toMatchObject({
      blockReadsOutsideWorkingDirectories: true,
      deny: ['Read(.env)'],
    })
  })

  test('keeps whole restriction allowlists and value-whole objects from the highest source', () => {
    const result = mergeTiers([
      tier('mdm', {
        availableModels: ['mdm-model'],
        allowedProviders: ['anthropic'],
        sandbox: {
          credentials: {
            awsPairs: [{ accessKeyIdVar: 'A', secretAccessKeyVar: 'B' }],
          },
          ripgrep: { command: '/opt/mdm/bin/rg', args: ['--hidden'] },
        },
      }),
      tier('file', {
        availableModels: ['file-model'],
        allowedProviders: ['bedrock'],
        sandbox: {
          credentials: {
            awsPairs: [{ accessKeyIdVar: 'C', secretAccessKeyVar: 'D' }],
          },
          ripgrep: { command: '/opt/file/bin/rg', args: ['--no-ignore'] },
        },
      }),
    ])
    expect(result).toMatchObject({
      availableModels: ['mdm-model'],
      allowedProviders: ['anthropic'],
      sandbox: {
        credentials: {
          awsPairs: [{ accessKeyIdVar: 'A', secretAccessKeyVar: 'B' }],
        },
        ripgrep: { command: '/opt/mdm/bin/rg', args: ['--hidden'] },
      },
    })
    expect(SandboxSettingsSchema().safeParse(result?.sandbox).success).toBe(true)
  })

  test('takes ordinary objects whole from the highest defined source', () => {
    const result = mergeTiers([
      tier('mdm', {
        sandbox: {
          enabled: true,
          filesystem: { denyRead: ['/mdm-only'] },
          ripgrep: { command: '/opt/mdm/bin/rg' },
        },
      }),
      tier('file', {
        sandbox: {
          enabled: false,
          network: { allowUnixSockets: ['/tmp/file.sock'] },
          ripgrep: { command: '/opt/file/bin/rg', args: ['--no-ignore'] },
        },
      }),
    ])
    expect(result?.sandbox).toEqual({
      enabled: true,
      filesystem: { denyRead: ['/mdm-only'] },
      ripgrep: { command: '/opt/mdm/bin/rg' },
    })
    expect(SandboxSettingsSchema().safeParse(result?.sandbox).success).toBe(true)
  })

  test('merges env with the higher tier winning per variable', () => {
    const result = mergeTiers([
      tier('mdm', { env: { WP1_TIER: 'mdm', WP1_ONLY_MDM: 'yes' } }),
      tier('file', {
        env: { WP1_TIER: 'file', WP1_ONLY_FILE: 'yes' },
      }),
    ])
    expect(result?.env).toEqual({
      WP1_TIER: 'mdm',
      WP1_ONLY_MDM: 'yes',
      WP1_ONLY_FILE: 'yes',
    })
  })

  test('suppresses highest-source-only keys when the highest policy source omits them', () => {
    const result = mergeTiers([
      tier('mdm', { model: 'mdm' }),
      tier('file', {
        apiKeyHelper: '/file/helper.sh',
        awsAuthRefresh: 'file-refresh',
        modelPicker: 'file-picker',
        permissions: { defaultMode: 'acceptEdits' },
      } as unknown as SettingsJson),
    ])
    expect(result?.apiKeyHelper).toBeUndefined()
    expect(result?.awsAuthRefresh).toBeUndefined()
    expect(result?.modelPicker).toBeUndefined()
    expect(result?.permissions?.defaultMode).toBeUndefined()
  })

  test('applies the strictest locks and highest-source-only helpers', () => {
    const result = mergeTiers([
      tier('mdm', {
        allowManagedHooksOnly: false,
        disableAllHooks: false,
        allowManagedPermissionRulesOnly: true,
        apiKeyHelper: '/admin/helper.sh',
        parentSettingsBehavior: 'merge',
      } as SettingsJson),
      tier('file', {
        allowManagedHooksOnly: true,
        disableAllHooks: true,
        allowManagedPermissionRulesOnly: false,
        apiKeyHelper: '/file/helper.sh',
        parentSettingsBehavior: 'first-wins',
      } as SettingsJson),
    ])
    expect(result).toMatchObject({
      allowManagedHooksOnly: true,
      disableAllHooks: true,
      allowManagedPermissionRulesOnly: true,
      apiKeyHelper: '/admin/helper.sh',
      parentSettingsBehavior: 'merge',
    })
    expect(result?.managedSourcesBehavior).toBeUndefined()
  })

  test('applies strict plugin-only customization and disableAutoMode across tiers', () => {
    const result = mergeTiers([
      tier('mdm', {
        strictPluginOnlyCustomization: ['skills'],
        permissions: { disableBypassPermissionsMode: 'disable' },
      }),
      tier('file', {
        strictPluginOnlyCustomization: true,
        permissions: {
          deny: ['Read(.env)'],
          disableAutoMode: 'disable',
        },
      } as unknown as SettingsJson),
    ])
    expect(result?.strictPluginOnlyCustomization).toBe(true)
    expect(result?.permissions).toMatchObject({
      disableBypassPermissionsMode: 'disable',
      disableAutoMode: 'disable',
      deny: ['Read(.env)'],
    })
  })

  test('takes the looser strict plugin-only lock from the highest defining source', () => {
    const result = mergeTiers([
      tier('mdm', { strictPluginOnlyCustomization: ['skills'] }),
      tier('file', { strictPluginOnlyCustomization: ['agents'] }),
    ])
    expect(result?.strictPluginOnlyCustomization).toEqual(['skills'])
  })

  test('unions managed MCP server names and keeps the higher whole entry', () => {
    const result = mergeTiers([
      tier('mdm', {
        managedMcpServers: {
          shared: { type: 'http', url: 'https://mdm.example/mcp' },
          mdmOnly: { type: 'http', url: 'https://mdm.example/only' },
        },
      }),
      tier('file', {
        managedMcpServers: {
          shared: { type: 'http', url: 'https://file.example/mcp' },
          fileOnly: { type: 'http', url: 'https://file.example/only' },
        },
      }),
    ])
    expect(result).toMatchObject({
      managedMcpServers: {
        shared: { url: 'https://mdm.example/mcp' },
        mdmOnly: { url: 'https://mdm.example/only' },
        fileOnly: { url: 'https://file.example/only' },
      },
    })
  })

  test('drops model overrides when a higher source sets availableModels without overrides', () => {
    const result = mergeTiers([
      tier('mdm', { availableModels: ['mdm-model'] }),
      tier('file', {
        modelOverrides: { 'claude-opus-4-8': 'custom-opus' },
      }),
    ])
    expect(result?.modelOverrides).toBeUndefined()
    expect(result?.availableModels).toEqual(['mdm-model'])
  })
})

describe('gateway auth keys', () => {
  test('ignores remote gateway values and uses the highest local admin policy tier', () => {
    const result = composeManagedSettings([
      tier('remote', {
        model: 'remote',
        forceLoginMethod: 'gateway',
        forceLoginGatewayUrl: 'https://remote.example',
        gatewayInternalNetworks: ['203.0.113.0/24'],
      } as unknown as SettingsJson),
      tier('mdm', {
        forceLoginMethod: 'gateway',
        forceLoginGatewayUrl: 'https://mdm.example',
        gatewayInternalNetworks: ['198.51.100.0/24'],
      } as unknown as SettingsJson),
      tier('file', {
        forceLoginGatewayUrl: 'https://file.example',
      } as unknown as SettingsJson),
    ])
    expect(result?.forceLoginGatewayUrl).toBe('https://mdm.example')
    expect(result?.gatewayInternalNetworks).toEqual(['198.51.100.0/24'])
    expect(result?.forceLoginMethod).toBe('gateway')
  })

  test('drops remote gateway values when no local admin tier supplies them', () => {
    const result = composeManagedSettings([
      tier('remote', {
        model: 'remote',
        forceLoginMethod: 'gateway',
        forceLoginGatewayUrl: 'https://remote.example',
        gatewayInternalNetworks: ['203.0.113.0/24'],
      } as unknown as SettingsJson),
    ])
    expect(result?.forceLoginGatewayUrl).toBeUndefined()
    expect(result?.gatewayInternalNetworks).toBeUndefined()
    expect(result?.forceLoginMethod).toBeUndefined()
  })

  test('takes gateway keys only from the highest local policy tier in merge mode', () => {
    const result = mergeTiers([
      tier('mdm', { model: 'mdm' }),
      tier('file', {
        forceLoginGatewayUrl: 'https://file.example',
        gatewayInternalNetworks: ['198.51.100.0/24'],
      } as unknown as SettingsJson),
    ])
    expect(result?.forceLoginGatewayUrl).toBeUndefined()
    expect(result?.gatewayInternalNetworks).toBeUndefined()
  })

  test('lets a local gateway method replace a remote claude.ai method', () => {
    const result = composeManagedSettings([
      tier('remote', { model: 'remote', forceLoginMethod: 'claudeai' }),
      tier('mdm', {
        forceLoginMethod: 'gateway',
        forceLoginGatewayUrl: 'https://mdm.example',
      } as unknown as SettingsJson),
    ])
    expect(result?.forceLoginMethod).toBe('gateway')
    expect(result?.forceLoginGatewayUrl).toBe('https://mdm.example')
  })
})

describe('clone-on-write', () => {
  test('composed output does not alias tier settings', () => {
    const remoteSettings = {
      sandbox: { enabled: true, ripgrep: { command: '/opt/rg' } },
      env: { WP1_TIER: 'remote' },
    } as SettingsJson
    const snapshot = JSON.parse(JSON.stringify(remoteSettings))
    const result = composeManagedSettings([tier('remote', remoteSettings)])
    expect(result).not.toBeNull()
    ;(result!.sandbox as Record<string, unknown>).enabled = false
    expect(remoteSettings).toEqual(snapshot)
  })

  test('removeManagedComposerKeys deep-clones before stripping behavior keys', () => {
    const input = {
      managedSourcesBehavior: 'merge',
      parentSettingsBehavior: 'merge',
      permissions: { deny: ['Read(.env)'] },
    } as unknown as SettingsJson
    const result = removeManagedComposerKeys(input)
    expect(result.managedSourcesBehavior).toBeUndefined()
    expect(result.parentSettingsBehavior).toBeUndefined()
    ;(result.permissions as unknown as { deny: string[] }).deny.push('Read(/tmp)')
    expect(
      (input.permissions as unknown as { deny: string[] }).deny,
    ).toEqual(['Read(.env)'])
  })
})
