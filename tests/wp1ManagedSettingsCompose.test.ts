import { describe, expect, test } from 'bun:test'
import type { SettingsJson } from '../src/utils/settings/types.ts'
import {
  composeManagedSettings,
  getManagedSourcesBehavior,
  type ManagedTier,
} from '../src/utils/settings/managedSettingsComposer.ts'

function tier(
  source: ManagedTier['source'],
  settings: SettingsJson,
): ManagedTier {
  return { source, settings }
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

  test('falls back to HKCU settings only through the caller-provided fallback', () => {
    expect(composeManagedSettings([])).toBeNull()
  })
})

describe('merge composition', () => {
  const mergeTiers = (settings: ManagedTier[]): SettingsJson | null => {
    const highest = tier('remote', {
      managedSourcesBehavior: 'merge',
    } as SettingsJson)
    return composeManagedSettings([highest, ...settings])
  }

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

  test('keeps whole restriction allowlists and value-whole objects from the highest source', () => {
    const result = mergeTiers([
      tier('mdm', {
        availableModels: ['mdm-model'],
        allowedProviders: ['anthropic'],
        sandbox: {
          credentials: {
            awsPairs: [{ accessKeyIdVar: 'A', secretAccessKeyVar: 'B' }],
          },
          ripgrep: 'mdm-rg',
        },
      }),
      tier('file', {
        availableModels: ['file-model'],
        allowedProviders: ['bedrock'],
        sandbox: {
          credentials: {
            awsPairs: [{ accessKeyIdVar: 'C', secretAccessKeyVar: 'D' }],
          },
          ripgrep: 'file-rg',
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
        ripgrep: 'mdm-rg',
      },
    })
  })

  test('applies the strictest locks and highest-source-only helpers', () => {
    const result = mergeTiers([
      tier('mdm', {
        allowManagedHooksOnly: false,
        allowManagedPermissionRulesOnly: true,
        apiKeyHelper: '/admin/helper.sh',
        parentSettingsBehavior: 'merge',
      } as SettingsJson),
      tier('file', {
        allowManagedHooksOnly: true,
        allowManagedPermissionRulesOnly: false,
        apiKeyHelper: '/file/helper.sh',
        parentSettingsBehavior: 'first-wins',
      } as SettingsJson),
    ])
    expect(result).toMatchObject({
      allowManagedHooksOnly: true,
      allowManagedPermissionRulesOnly: true,
      apiKeyHelper: '/admin/helper.sh',
      parentSettingsBehavior: 'merge',
    })
    expect(result?.managedSourcesBehavior).toBeUndefined()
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
