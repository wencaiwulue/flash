import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test'
import { authLogin } from '../src/cli/handlers/auth.ts'
import { OAuthService } from '../src/services/oauth/index.ts'
import * as profileModule from '../src/services/oauth/getOauthProfile.ts'
import {
  clearOAuthTokenCache,
  validateForceLoginOrg,
} from '../src/utils/auth.ts'
import * as authModule from '../src/utils/auth.ts'
import * as settingsModule from '../src/utils/settings/settings.ts'
import { resetSettingsCache } from '../src/utils/settings/settingsCache.ts'
import * as remoteManagedSettings from '../src/services/remoteManagedSettings/syncCacheState.ts'
import * as mdmSettings from '../src/utils/settings/mdm/settings.ts'
import type { SettingsJson } from '../src/utils/settings/types.ts'

const originalEnv = {
  oauthToken: process.env.CLAUDE_CODE_OAUTH_TOKEN,
  authToken: process.env.ANTHROPIC_AUTH_TOKEN,
  unixSocket: process.env.ANTHROPIC_UNIX_SOCKET,
  apiKey: process.env.ANTHROPIC_API_KEY,
}

function mockPolicy(forceLoginOrgUUID?: unknown) {
  spyOn(settingsModule, 'getSettings_DEPRECATED').mockReturnValue({})
  spyOn(settingsModule, 'getSettingsForSource').mockImplementation(source =>
    source === 'policySettings'
      ? forceLoginOrgUUID === undefined
        ? null
        : ({ forceLoginOrgUUID } as SettingsJson)
      : null,
  )
}

describe('forceLoginOrgUUID managed validation', () => {
  beforeEach(() => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'test-oauth-token'
    delete process.env.ANTHROPIC_AUTH_TOKEN
    delete process.env.ANTHROPIC_UNIX_SOCKET
    delete process.env.ANTHROPIC_API_KEY
    clearOAuthTokenCache()
  })

  afterEach(() => {
    mock.restore()
    clearOAuthTokenCache()
    resetSettingsCache()
    if (originalEnv.oauthToken === undefined) {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    } else {
      process.env.CLAUDE_CODE_OAUTH_TOKEN = originalEnv.oauthToken
    }
    if (originalEnv.authToken === undefined) {
      delete process.env.ANTHROPIC_AUTH_TOKEN
    } else {
      process.env.ANTHROPIC_AUTH_TOKEN = originalEnv.authToken
    }
    if (originalEnv.unixSocket === undefined) {
      delete process.env.ANTHROPIC_UNIX_SOCKET
    } else {
      process.env.ANTHROPIC_UNIX_SOCKET = originalEnv.unixSocket
    }
    if (originalEnv.apiKey === undefined) {
      delete process.env.ANTHROPIC_API_KEY
    } else {
      process.env.ANTHROPIC_API_KEY = originalEnv.apiKey
    }
  })

  it('keeps managed single-UUID enforcement', async () => {
    mockPolicy('org-a')
    const profile = spyOn(
      profileModule,
      'getOauthProfileFromOauthToken',
    ).mockResolvedValue({ organization: { uuid: 'org-b' } } as never)

    const result = await validateForceLoginOrg()
    expect(result.valid).toBe(false)
    expect(profile).toHaveBeenCalledWith('test-oauth-token')
  })

  it('keeps managed profile failure fail-closed', async () => {
    mockPolicy('org-a')
    spyOn(
      profileModule,
      'getOauthProfileFromOauthToken',
    ).mockResolvedValue(null as never)

    const result = await validateForceLoginOrg()
    expect(result.valid).toBe(false)
    if (!result.valid) expect(result.message).toContain('could not be fetched')
  })

  it('accepts any organization in a managed UUID array', async () => {
    mockPolicy(['org-a', 'org-b'])
    spyOn(
      profileModule,
      'getOauthProfileFromOauthToken',
    ).mockResolvedValue({ organization: { uuid: 'org-b' } } as never)

    expect(await validateForceLoginOrg()).toEqual({ valid: true })
  })

  it('rejects an organization outside a managed UUID array', async () => {
    mockPolicy(['org-a', 'org-b'])
    spyOn(
      profileModule,
      'getOauthProfileFromOauthToken',
    ).mockResolvedValue({ organization: { uuid: 'org-c' } } as never)

    const result = await validateForceLoginOrg()
    expect(result.valid).toBe(false)
    if (!result.valid) expect(result.message).toContain('org-a, org-b')
  })

  it('fails closed for an empty managed UUID array without fetching a profile', async () => {
    mockPolicy([])
    const profile = spyOn(
      profileModule,
      'getOauthProfileFromOauthToken',
    ).mockResolvedValue({ organization: { uuid: 'org-a' } } as never)

    const result = await validateForceLoginOrg()
    expect(result.valid).toBe(false)
    if (!result.valid) expect(result.message).toContain('empty array')
    expect(profile).not.toHaveBeenCalled()
  })

  it.each([{ value: '' }, { value: '   ' }, { value: ['org-a', '  '] }])(
    'fails closed without a profile fetch for blank managed UUID %j',
    async ({ value }) => {
      mockPolicy(value)
      const profile = spyOn(
        profileModule,
        'getOauthProfileFromOauthToken',
      ).mockResolvedValue({ organization: { uuid: 'org-a' } } as never)

      const result = await validateForceLoginOrg()
      expect(result.valid).toBe(false)
      if (!result.valid) {
        expect(result.message).toContain('empty or whitespace')
      }
      expect(profile).not.toHaveBeenCalled()
    },
  )

  it.each([
    { value: 42 },
    { value: null },
    { value: {} },
    { value: ['org-a', 42] },
    { value: ['org-a', null] },
    { value: ['org-a', {}] },
  ])(
    'fails closed without a profile fetch for malformed managed value %j',
    async ({ value }) => {
      mockPolicy(value)
      const profile = spyOn(
        profileModule,
        'getOauthProfileFromOauthToken',
      ).mockResolvedValue({ organization: { uuid: 'org-a' } } as never)

      const result = await validateForceLoginOrg()
      expect(result.valid).toBe(false)
      if (!result.valid) {
        expect(result.message).toContain('must be a string or an array of strings')
      }
      expect(profile).not.toHaveBeenCalled()
    },
  )

  it('does not enforce a non-managed UUID', async () => {
    spyOn(settingsModule, 'getSettings_DEPRECATED').mockReturnValue({
      forceLoginOrgUUID: 'user-org',
    })
    spyOn(settingsModule, 'getSettingsForSource').mockReturnValue(null)
    const profile = spyOn(
      profileModule,
      'getOauthProfileFromOauthToken',
    ).mockResolvedValue({ organization: { uuid: 'different-org' } } as never)

    expect(await validateForceLoginOrg()).toEqual({ valid: true })
    expect(profile).not.toHaveBeenCalled()
  })

  it('does not enforce a non-managed UUID array', async () => {
    spyOn(settingsModule, 'getSettings_DEPRECATED').mockReturnValue({
      forceLoginOrgUUID: ['org-a', 'org-b'],
    })
    spyOn(settingsModule, 'getSettingsForSource').mockReturnValue(null)
    const profile = spyOn(
      profileModule,
      'getOauthProfileFromOauthToken',
    ).mockResolvedValue({ organization: { uuid: 'different-org' } } as never)

    expect(await validateForceLoginOrg()).toEqual({ valid: true })
    expect(profile).not.toHaveBeenCalled()
  })

  it('preserves tokenless startup with a managed organization pin', async () => {
    mockPolicy('org-a')
    spyOn(
      authModule,
      'checkAndRefreshOAuthTokenIfNeeded',
    ).mockResolvedValue(undefined)
    spyOn(authModule, 'getClaudeAIOAuthTokens').mockReturnValue(null)
    const profile = spyOn(
      profileModule,
      'getOauthProfileFromOauthToken',
    ).mockResolvedValue({ organization: { uuid: 'org-a' } } as never)

    expect(await validateForceLoginOrg()).toEqual({ valid: true })
    expect(profile).not.toHaveBeenCalled()
  })

  it('allows any organization when unset', async () => {
    mockPolicy(undefined)
    const profile = spyOn(
      profileModule,
      'getOauthProfileFromOauthToken',
    ).mockResolvedValue({ organization: { uuid: 'any-org' } } as never)

    expect(await validateForceLoginOrg()).toEqual({ valid: true })
    expect(profile).not.toHaveBeenCalled()
  })

  it('uses validated MDM security fields without dropping the remote org pin', async () => {
    spyOn(
      remoteManagedSettings,
      'getRemoteManagedSettingsSyncFromCache',
    ).mockReturnValue({
      forceLoginOrgUUID: 'org-a',
      allowManagedHooksOnly: 'invalid',
    })
    spyOn(mdmSettings, 'getMdmSettings').mockReturnValue({
      settings: { allowManagedHooksOnly: true },
      errors: [],
    })
    resetSettingsCache()

    expect(settingsModule.getSettingsForSource('policySettings')).toEqual({
      forceLoginOrgUUID: 'org-a',
      allowManagedHooksOnly: true,
    })
  })

  it('keeps a malformed remote org pin fail-closed during managed fallback', async () => {
    spyOn(
      remoteManagedSettings,
      'getRemoteManagedSettingsSyncFromCache',
    ).mockReturnValue({
      forceLoginOrgUUID: 42,
      allowManagedHooksOnly: 'invalid',
    })
    spyOn(mdmSettings, 'getMdmSettings').mockReturnValue({
      settings: { allowManagedHooksOnly: true },
      errors: [],
    })
    spyOn(settingsModule, 'getSettings_DEPRECATED').mockReturnValue({})
    const profile = spyOn(
      profileModule,
      'getOauthProfileFromOauthToken',
    ).mockResolvedValue({ organization: { uuid: 'org-a' } } as never)
    resetSettingsCache()

    const result = await validateForceLoginOrg()
    expect(result.valid).toBe(false)
    if (!result.valid) expect(result.message).toContain('must be a string')
    expect(profile).not.toHaveBeenCalled()
  })

  it('keeps managed org enforcement when an unrelated remote policy field is malformed', async () => {    spyOn(
      remoteManagedSettings,
      'getRemoteManagedSettingsSyncFromCache',
    ).mockReturnValue({
      forceLoginOrgUUID: 'org-a',
      remote: { defaultEnvironmentId: 42 },
    })
    spyOn(mdmSettings, 'getMdmSettings').mockReturnValue({
      settings: { remote: { defaultEnvironmentId: 'env_mdm' } },
      errors: [],
    })
    spyOn(settingsModule, 'getSettings_DEPRECATED').mockReturnValue({})
    spyOn(
      profileModule,
      'getOauthProfileFromOauthToken',
    ).mockResolvedValue({ organization: { uuid: 'org-b' } } as never)
    resetSettingsCache()

    const result = await validateForceLoginOrg()
    expect(result.valid).toBe(false)
    if (!result.valid) expect(result.message).toContain('Required organization: org-a')
    expect(settingsModule.getSettingsForSource('policySettings')).toMatchObject({
      forceLoginOrgUUID: 'org-a',
      remote: { defaultEnvironmentId: 'env_mdm' },
    })
  })
})

describe('forceLoginOrgUUID OAuth preselection', () => {
  afterEach(() => mock.restore())

  async function captureOAuthOptions(
    forceLoginOrgUUID: SettingsJson['forceLoginOrgUUID'],
  ) {
    spyOn(settingsModule, 'getInitialSettings').mockReturnValue({
      forceLoginOrgUUID,
    })
    let captured:
      | Parameters<OAuthService['startOAuthFlow']>[1]
      | undefined
    spyOn(OAuthService.prototype, 'startOAuthFlow').mockImplementation(
      async (_handler, options) => {
        captured = options
        throw new Error('stop after capturing OAuth options')
      },
    )
    spyOn(process.stdout, 'write').mockImplementation(() => true)
    spyOn(process.stderr, 'write').mockImplementation(() => true)
    spyOn(process, 'exit').mockImplementation(code => {
      throw new Error(`exit ${code}`)
    })

    await expect(authLogin({ claudeai: true })).rejects.toThrow('exit 1')
    return captured
  }

  it('preselects a single non-managed UUID', async () => {
    const options = await captureOAuthOptions('user-org')
    expect(options?.orgUUID).toBe('user-org')
  })

  it('does not preselect a UUID array', async () => {
    const options = await captureOAuthOptions(['org-a', 'org-b'])
    expect(options?.orgUUID).toBeUndefined()
  })

  it('omits preselection when unset', async () => {
    const options = await captureOAuthOptions(undefined)
    expect(options?.orgUUID).toBeUndefined()
  })

  it('preserves upstream non-managed empty-string preselection without enforcement', async () => {
    const options = await captureOAuthOptions('')
    expect(options?.orgUUID).toBe('')
  })
})
