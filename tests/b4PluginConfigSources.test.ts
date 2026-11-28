import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import * as secureStorageModule from '../src/utils/secureStorage/index.ts'
import type { SecureStorageData } from '../src/utils/secureStorage/types.ts'
import * as settingsModule from '../src/utils/settings/settings.ts'
import type { SettingSource } from '../src/utils/settings/constants.ts'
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
) {
  spyOn(settingsModule, 'getSettings_DEPRECATED').mockReturnValue(merged)
  spyOn(settingsModule, 'getSettingsForSource').mockImplementation(
    source => sources[source] ?? null,
  )
  spyOn(secureStorageModule, 'getSecureStorage').mockReturnValue({
    name: 'test',
    read: () => secureStorage,
    readAsync: async () => secureStorage,
    update: () => ({ success: true }),
    delete: () => true,
  })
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
})
