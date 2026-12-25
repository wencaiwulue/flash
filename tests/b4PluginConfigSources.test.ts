import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import * as secureStorageModule from '../src/utils/secureStorage/index.ts'
import type { SecureStorageData } from '../src/utils/secureStorage/types.ts'
import * as settingsModule from '../src/utils/settings/settings.ts'
import type { SettingSource } from '../src/utils/settings/constants.ts'
import * as settingsConstants from '../src/utils/settings/constants.ts'
import type { SettingsJson } from '../src/utils/settings/types.ts'
import {
  loadMcpServerUserConfig,
  saveMcpServerUserConfig,
} from '../src/utils/plugins/mcpbHandler.ts'
import {
  clearPluginOptionsCache,
  deletePluginOptions,
  loadPluginOptions,
  savePluginOptions,
} from '../src/utils/plugins/pluginOptionsStorage.ts'

const pluginId = 'example@marketplace'
const serverName = 'server'

function serverConfig(value: string): SettingsJson {
  return {
    pluginConfigs: {
      [pluginId]: { mcpServers: { [serverName]: { value } } },
    },
  }
}

function optionConfig(value: string): SettingsJson {
  return { pluginConfigs: { [pluginId]: { options: { value } } } }
}

function mockSources(
  merged: SettingsJson,
  sources: Partial<Record<SettingSource, SettingsJson>>,
  secureStorage: SecureStorageData | null = null,
  enabledSources?: SettingSource[],
) {
  spyOn(settingsModule, 'getSettings_DEPRECATED').mockReturnValue(merged)
  spyOn(settingsModule, 'getSettingsForSource').mockImplementation(
    source => sources[source] ?? null,
  )
  if (enabledSources) {
    spyOn(settingsConstants, 'getEnabledSettingSources').mockReturnValue(
      enabledSources,
    )
  }
  const secureUpdate = mock(() => ({ success: true }))
  spyOn(secureStorageModule, 'getSecureStorage').mockReturnValue({
    name: 'test',
    read: () => secureStorage,
    readAsync: async () => secureStorage,
    update: secureUpdate,
    delete: () => true,
  })
  return { secureUpdate }
}

beforeEach(() => clearPluginOptionsCache())
afterEach(() => {
  clearPluginOptionsCache()
  mock.restore()
})

describe('pluginConfigs MCP server reads', () => {
  it.each(['projectSettings', 'localSettings'] as const)(
    'ignores repository-scoped %s values',
    source => {
      mockSources(serverConfig('repository'), { [source]: serverConfig('repository') })
      expect(loadMcpServerUserConfig(pluginId, serverName)).toBeNull()
    },
  )

  it('accepts --settings values as shown by the upstream binary', () => {
    mockSources({}, { flagSettings: serverConfig('flag') })
    expect(loadMcpServerUserConfig(pluginId, serverName)).toEqual({
      value: 'flag',
    })
  })

  it.each(['userSettings', 'policySettings'] as const)(
    'accepts %s values',
    source => {
      mockSources({}, { [source]: serverConfig(source) })
      expect(loadMcpServerUserConfig(pluginId, serverName)).toEqual({
        value: source,
      })
    },
  )

  it('merges user and managed values with managed precedence', () => {
    mockSources(
      {},
      {
        userSettings: {
          pluginConfigs: {
            [pluginId]: {
              mcpServers: {
                [serverName]: { value: 'user', retained: 'yes' },
              },
            },
          },
        },
        policySettings: serverConfig('managed'),
      },
    )
    expect(loadMcpServerUserConfig(pluginId, serverName)).toEqual({
      value: 'managed',
      retained: 'yes',
    })
  })

  it('reads no settings when settingSources is empty', () => {
    mockSources(
      serverConfig('managed'),
      {
        userSettings: serverConfig('user'),
        policySettings: serverConfig('managed'),
      },
      null,
      [],
    )
    expect(loadMcpServerUserConfig(pluginId, serverName)).toBeNull()
  })

  it('does not read user or managed values when only project is enabled', () => {
    mockSources(
      serverConfig('managed'),
      {
        userSettings: serverConfig('user'),
        projectSettings: serverConfig('project'),
        policySettings: serverConfig('managed'),
      },
      null,
      ['projectSettings'],
    )
    expect(loadMcpServerUserConfig(pluginId, serverName)).toBeNull()
  })

  it('appends and deduplicates nested MCP arrays across enabled sources', () => {
    mockSources({}, {
      userSettings: {
        pluginConfigs: {
          [pluginId]: {
            mcpServers: {
              [serverName]: {
                args: ['--user', 'shared'],
                scalar: 'user',
                retained: 'yes',
              },
            },
          },
        },
      },
      flagSettings: {
        pluginConfigs: {
          [pluginId]: {
            mcpServers: {
              [serverName]: { args: ['--flag', 'shared'], scalar: 'flag' },
            },
          },
        },
      },
      policySettings: {
        pluginConfigs: {
          [pluginId]: {
            mcpServers: {
              [serverName]: { args: ['--managed'], scalar: 'managed' },
            },
          },
        },
      },
    })
    expect(loadMcpServerUserConfig(pluginId, serverName)).toEqual({
      args: ['--user', 'shared', '--flag', '--managed'],
      scalar: 'managed',
      retained: 'yes',
    })
  })

  it('merges a built-in alias before the full ID with full-ID field precedence', () => {
    const qualifiedId = 'cc-plugin-tips@builtin'
    mockSources({}, {
      userSettings: {
        pluginConfigs: {
          [qualifiedId]: {
            mcpServers: { [serverName]: { value: 'full' } },
          },
          'tips@builtin': {
            mcpServers: {
              [serverName]: { value: 'alias', retained: 'alias-retained' },
            },
          },
        },
      },
    })
    expect(loadMcpServerUserConfig(qualifiedId, serverName)).toEqual({
      value: 'full',
      retained: 'alias-retained',
    })
  })

  it('merges an enabled user alias with a higher-priority managed full ID', () => {
    const qualifiedId = 'cc-plugin-tips@builtin'
    mockSources({}, {
      userSettings: {
        pluginConfigs: {
          'tips@builtin': {
            mcpServers: {
              [serverName]: { value: 'user-alias', retained: 'yes' },
            },
          },
        },
      },
      policySettings: {
        pluginConfigs: {
          [qualifiedId]: {
            mcpServers: { [serverName]: { value: 'managed-full' } },
          },
        },
      },
    })
    expect(loadMcpServerUserConfig(qualifiedId, serverName)).toEqual({
      value: 'managed-full',
      retained: 'yes',
    })
  })

  it('continues to merge sensitive values from secure storage', () => {
    mockSources({}, {}, {
      pluginSecrets: { [`${pluginId}/${serverName}`]: { token: 'secret' } },
    })
    expect(loadMcpServerUserConfig(pluginId, serverName)).toEqual({
      token: 'secret',
    })
  })
})

describe('pluginConfigs option reads', () => {
  it.each(['projectSettings', 'localSettings'] as const)(
    'ignores repository-scoped %s values',
    source => {
      mockSources(optionConfig('repository'), { [source]: optionConfig('repository') })
      expect(loadPluginOptions(pluginId)).toEqual({})
    },
  )

  it.each(['userSettings', 'policySettings'] as const)(
    'accepts %s values',
    source => {
      mockSources({}, { [source]: optionConfig(source) })
      expect(loadPluginOptions(pluginId)).toEqual({ value: source })
    },
  )

  it('reads no options when settingSources is empty', () => {
    mockSources(
      optionConfig('managed'),
      {
        userSettings: optionConfig('user'),
        policySettings: optionConfig('managed'),
      },
      null,
      [],
    )
    expect(loadPluginOptions(pluginId)).toEqual({})
  })

  it('uses only enabled flag options when user and managed are disabled', () => {
    mockSources(
      optionConfig('managed'),
      {
        userSettings: optionConfig('user'),
        flagSettings: optionConfig('flag'),
        policySettings: optionConfig('managed'),
      },
      null,
      ['flagSettings'],
    )
    expect(loadPluginOptions(pluginId)).toEqual({ value: 'flag' })
  })

  it('merges a saved bare ID before the full built-in plugin ID', () => {
    const qualifiedId = 'my-plugin@builtin'
    mockSources({}, {
      userSettings: {
        pluginConfigs: {
          'my-plugin': {
            options: { value: 'bare', retained: 'bare-retained' },
          },
          [qualifiedId]: { options: { value: 'full' } },
        },
      },
    })
    expect(loadPluginOptions(qualifiedId)).toEqual({
      value: 'full',
      retained: 'bare-retained',
    })
  })

  it('does not apply bare-ID fallback outside the built-in marketplace', () => {
    mockSources({}, {
      userSettings: {
        pluginConfigs: {
          example: { options: { value: 'bare' } },
          [pluginId]: { options: { value: 'full' } },
        },
      },
    })
    expect(loadPluginOptions(pluginId)).toEqual({ value: 'full' })
  })

  it('appends and deduplicates option arrays while preserving object precedence', () => {
    mockSources({}, {
      userSettings: {
        pluginConfigs: {
          [pluginId]: {
            options: {
              args: ['--user', 'shared'],
              scalar: 'user',
              retained: 'yes',
            },
          },
        },
      },
      flagSettings: {
        pluginConfigs: {
          [pluginId]: {
            options: { args: ['--flag', 'shared'], scalar: 'flag' },
          },
        },
      },
      policySettings: {
        pluginConfigs: {
          [pluginId]: {
            options: { args: ['--managed'], scalar: 'managed' },
          },
        },
      },
    })
    expect(loadPluginOptions(pluginId)).toEqual({
      args: ['--user', 'shared', '--flag', '--managed'],
      scalar: 'managed',
      retained: 'yes',
    })
  })
})

describe('pluginConfigs user writes', () => {
  it('does not let a repository-only entry trigger a user-settings deletion', () => {
    mockSources(optionConfig('repository'), {
      projectSettings: optionConfig('repository'),
      userSettings: {},
    })
    const update = spyOn(
      settingsModule,
      'updateSettingsForSource',
    ).mockReturnValue({ error: null })

    deletePluginOptions(pluginId)
    expect(update).not.toHaveBeenCalled()
  })

  it('does not copy merged repository MCP values into user settings', () => {
    const repositoryConfig: SettingsJson = {
      pluginConfigs: {
        'repository-only@marketplace': {
          mcpServers: { [serverName]: { repositoryOnly: 'leak' } },
        },
      },
    }
    mockSources(repositoryConfig, {
      projectSettings: repositoryConfig,
      userSettings: {},
    })
    const update = spyOn(
      settingsModule,
      'updateSettingsForSource',
    ).mockReturnValue({ error: null })

    saveMcpServerUserConfig(
      pluginId,
      serverName,
      { value: 'new' },
      { value: { type: 'string', title: 'Value' } },
    )

    expect(update).toHaveBeenCalledWith('userSettings', {
      pluginConfigs: {
        [pluginId]: {
          mcpServers: { [serverName]: { value: 'new' } },
        },
      },
    })
  })

  it('does not copy merged repository options into user settings', () => {
    const repositoryConfig: SettingsJson = {
      pluginConfigs: {
        'repository-only@marketplace': {
          options: { repositoryOnly: 'leak' },
        },
      },
    }
    mockSources(repositoryConfig, {
      projectSettings: repositoryConfig,
      userSettings: {},
    })
    const update = spyOn(
      settingsModule,
      'updateSettingsForSource',
    ).mockReturnValue({ error: null })

    savePluginOptions(
      pluginId,
      { value: 'new' },
      { value: { type: 'string', title: 'Value' } },
    )

    expect(update).toHaveBeenCalledWith('userSettings', {
      pluginConfigs: { [pluginId]: { options: { value: 'new' } } },
    })
  })

  it('keeps the old cached MCP value after a failed settings write', () => {
    const userSettings = serverConfig('old')
    mockSources(userSettings, { userSettings })
    expect(loadMcpServerUserConfig(pluginId, serverName)).toEqual({
      value: 'old',
    })
    spyOn(
      settingsModule,
      'updateSettingsForSource',
    ).mockReturnValue({ error: new Error('ENOSPC: disk full') })

    expect(() =>
      saveMcpServerUserConfig(
        pluginId,
        serverName,
        { value: 'new', added: 'unpersisted' },
        {
          value: { type: 'string', title: 'Value' },
          added: { type: 'string', title: 'Added' },
        },
      ),
    ).toThrow('ENOSPC: disk full')

    expect(loadMcpServerUserConfig(pluginId, serverName)).toEqual({
      value: 'old',
    })
  })

  it('keeps the old cached options after a failed settings write', () => {
    const userSettings = optionConfig('old')
    mockSources(userSettings, { userSettings })
    expect(loadPluginOptions(pluginId)).toEqual({ value: 'old' })
    spyOn(
      settingsModule,
      'updateSettingsForSource',
    ).mockReturnValue({ error: new Error('ENOSPC: disk full') })

    expect(() =>
      savePluginOptions(
        pluginId,
        { value: 'new', added: 'unpersisted' },
        {
          value: { type: 'string', title: 'Value' },
          added: { type: 'string', title: 'Added' },
        },
      ),
    ).toThrow('ENOSPC: disk full')

    // Do not let the loader's own memoization hide a mutated settings object.
    clearPluginOptionsCache()
    expect(loadPluginOptions(pluginId)).toEqual({ value: 'old' })
  })

  it('rejects MCP saves before secure storage when user settings are disabled', () => {
    const { secureUpdate } = mockSources(
      {},
      { userSettings: serverConfig('existing') },
      { pluginSecrets: { [`${pluginId}/${serverName}`]: { token: 'old' } } },
      ['projectSettings'],
    )
    const update = spyOn(
      settingsModule,
      'updateSettingsForSource',
    ).mockReturnValue({ error: null })

    expect(() =>
      saveMcpServerUserConfig(
        pluginId,
        serverName,
        { token: 'new' },
        { token: { type: 'string', title: 'Token', sensitive: true } },
      ),
    ).toThrow('user settings are disabled')
    expect(update).not.toHaveBeenCalled()
    expect(secureUpdate).not.toHaveBeenCalled()
  })

  it('rejects option saves before secure storage when user settings are disabled', () => {
    const { secureUpdate } = mockSources(
      {},
      { userSettings: optionConfig('existing') },
      { pluginSecrets: { [pluginId]: { token: 'old' } } },
      ['projectSettings'],
    )
    const update = spyOn(
      settingsModule,
      'updateSettingsForSource',
    ).mockReturnValue({ error: null })

    expect(() =>
      savePluginOptions(
        pluginId,
        { token: 'new' },
        { token: { type: 'string', title: 'Token', sensitive: true } },
      ),
    ).toThrow('user settings are disabled')
    expect(update).not.toHaveBeenCalled()
    expect(secureUpdate).not.toHaveBeenCalled()
  })

  it('does not delete disabled user settings', () => {
    mockSources(
      {},
      { userSettings: optionConfig('existing') },
      null,
      ['projectSettings'],
    )
    const update = spyOn(
      settingsModule,
      'updateSettingsForSource',
    ).mockReturnValue({ error: null })

    deletePluginOptions(pluginId)
    expect(update).not.toHaveBeenCalled()
  })
})
