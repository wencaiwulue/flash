import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import React from 'react'
import { PassThrough } from 'stream'
import { ConsoleOAuthFlow } from '../src/components/ConsoleOAuthFlow.tsx'
import { render } from '../src/ink.ts'
import { KeybindingSetup } from '../src/keybindings/KeybindingProviderSetup.tsx'
import { AppStateProvider } from '../src/state/AppState.tsx'
import {
  installSDKOAuthTokens,
  startSDKOAuthFlow,
} from '../src/entrypoints/sdk/auth.ts'
import { OAuthService } from '../src/services/oauth/index.ts'
import type { OAuthTokens } from '../src/services/oauth/types.ts'
import * as authHandler from '../src/cli/handlers/auth.ts'
import * as profileModule from '../src/services/oauth/getOauthProfile.ts'
import * as authModule from '../src/utils/auth.ts'
import * as settingsModule from '../src/utils/settings/settings.ts'
import type { SettingsJson } from '../src/utils/settings/types.ts'

afterEach(() => mock.restore())

describe('SDK claude_authenticate organization preselection', () => {
  async function captureOAuthOptions(
    forceLoginOrgUUID: SettingsJson['forceLoginOrgUUID'],
  ) {
    spyOn(settingsModule, 'getSettings_DEPRECATED').mockReturnValue({
      forceLoginOrgUUID,
    })
    let captured: Parameters<OAuthService['startOAuthFlow']>[1] | undefined
    spyOn(OAuthService.prototype, 'startOAuthFlow').mockImplementation(
      async (_handler, options) => {
        captured = options
        throw new Error('stop after capturing SDK OAuth options')
      },
    )

    await expect(
      startSDKOAuthFlow(new OAuthService(), true, async () => {}),
    ).rejects.toThrow('stop after capturing SDK OAuth options')
    return captured
  }

  it('preselects a single non-managed UUID in the real SDK starter', async () => {
    const options = await captureOAuthOptions('user-org')
    expect(options?.orgUUID).toBe('user-org')
    expect(options?.skipBrowserOpen).toBe(true)
  })

  it('does not preselect a UUID array', async () => {
    const options = await captureOAuthOptions(['org-a', 'org-b'])
    expect(options?.orgUUID).toBeUndefined()
  })

  it('omits preselection when unset', async () => {
    const options = await captureOAuthOptions(undefined)
    expect(options?.orgUUID).toBeUndefined()
  })
})


describe('SDK claude_authenticate managed organization validation', () => {
  const originalEnv = {
    oauthToken: process.env.CLAUDE_CODE_OAUTH_TOKEN,
    authToken: process.env.ANTHROPIC_AUTH_TOKEN,
    unixSocket: process.env.ANTHROPIC_UNIX_SOCKET,
  }
  const tokens: OAuthTokens = {
    accessToken: 'sdk-secret-access-token',
    refreshToken: 'sdk-secret-refresh-token',
    expiresAt: null,
    scopes: ['user:profile'],
    subscriptionType: null,
    rateLimitTier: null,
  }

  beforeEach(() => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'stale-environment-token'
    delete process.env.ANTHROPIC_AUTH_TOKEN
    delete process.env.ANTHROPIC_UNIX_SOCKET
    spyOn(authModule, 'getClaudeAIOAuthTokens').mockImplementation(() => {
      throw new Error('SDK validation must use the newly returned token')
    })
  })

  afterEach(() => {
    for (const [key, value] of Object.entries({
      CLAUDE_CODE_OAUTH_TOKEN: originalEnv.oauthToken,
      ANTHROPIC_AUTH_TOKEN: originalEnv.authToken,
      ANTHROPIC_UNIX_SOCKET: originalEnv.unixSocket,
    })) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  function mockManagedOrg(forceLoginOrgUUID: SettingsJson['forceLoginOrgUUID']) {
    spyOn(settingsModule, 'getSettings_DEPRECATED').mockReturnValue({})
    spyOn(settingsModule, 'getSettingsForSource').mockImplementation(source =>
      source === 'policySettings' ? { forceLoginOrgUUID } : null,
    )
  }

  it('rejects a wrong managed organization before persisting or leaking tokens', async () => {
    mockManagedOrg(['org-a'])
    spyOn(
      profileModule,
      'getOauthProfileFromOauthToken',
    ).mockResolvedValue({ organization: { uuid: 'org-b' } } as never)
    const install = spyOn(authHandler, 'installOAuthTokens').mockResolvedValue()

    let caught: unknown
    await installSDKOAuthTokens(tokens).catch(error => {
      caught = error
    })
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toContain('requires organization org-a')
    expect((caught as Error).message).not.toContain(tokens.accessToken)
    expect((caught as Error).message).not.toContain(tokens.refreshToken!)
    expect(install).not.toHaveBeenCalled()
  })

  it('fails closed before persistence when the new token profile is unavailable', async () => {
    mockManagedOrg('org-a')
    spyOn(
      profileModule,
      'getOauthProfileFromOauthToken',
    ).mockResolvedValue(null as never)
    const install = spyOn(authHandler, 'installOAuthTokens').mockResolvedValue()

    await expect(installSDKOAuthTokens(tokens)).rejects.toThrow(
      'could not be fetched',
    )
    expect(install).not.toHaveBeenCalled()
  })

  it('does not let an ambient API token bypass validation of a newly returned OAuth token', async () => {
    process.env.ANTHROPIC_AUTH_TOKEN = 'ambient-api-token'
    mockManagedOrg('org-a')
    spyOn(
      profileModule,
      'getOauthProfileFromOauthToken',
    ).mockResolvedValue({ organization: { uuid: 'org-b' } } as never)
    const install = spyOn(authHandler, 'installOAuthTokens').mockResolvedValue()

    await expect(installSDKOAuthTokens(tokens)).rejects.toThrow(
      'requires organization org-a',
    )
    expect(install).not.toHaveBeenCalled()
  })

  it('validates the returned token before installing a permitted organization', async () => {
    mockManagedOrg(['org-a', 'org-b'])
    const events: string[] = []
    const profile = spyOn(
      profileModule,
      'getOauthProfileFromOauthToken',
    ).mockImplementation(async token => {
      events.push(`validate:${token}`)
      return { organization: { uuid: 'org-b' } } as never
    })
    const install = spyOn(authHandler, 'installOAuthTokens').mockImplementation(
      async installed => {
        events.push(`install:${installed.accessToken}`)
      },
    )

    await installSDKOAuthTokens(tokens)
    expect(profile).toHaveBeenCalledWith(tokens.accessToken)
    expect(install).toHaveBeenCalledWith(tokens)
    expect(events).toEqual([
      `validate:${tokens.accessToken}`,
      `install:${tokens.accessToken}`,
    ])
  })
})


describe('shared interactive OAuth organization preselection', () => {
  async function captureInteractiveOptions(
    forceLoginOrgUUID: SettingsJson['forceLoginOrgUUID'],
  ) {
    spyOn(settingsModule, 'getSettings_DEPRECATED').mockReturnValue({
      forceLoginOrgUUID,
    })
    let captured: Parameters<OAuthService['startOAuthFlow']>[1] | undefined
    spyOn(OAuthService.prototype, 'startOAuthFlow').mockImplementation(
      async (_handler, options) => {
        captured = options
        throw new Error('stop after capturing interactive OAuth options')
      },
    )
    const stdout = new PassThrough()
    const stdin = new PassThrough() as PassThrough & {
      isTTY: boolean
      setRawMode: (value: boolean) => void
      ref: () => void
      unref: () => void
    }
    stdin.isTTY = true
    stdin.setRawMode = () => {}
    stdin.ref = () => {}
    stdin.unref = () => {}
    const instance = await render(
      React.createElement(
        AppStateProvider,
        null,
        React.createElement(
          KeybindingSetup,
          null,
          React.createElement(ConsoleOAuthFlow, {
            onDone: () => {},
            forceLoginMethod: 'claudeai',
          }),
        ),
      ),
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        patchConsole: false,
      },
    )
    await new Promise(resolve => setTimeout(resolve, 30))
    instance.unmount()
    return captured
  }

  it('passes a single non-managed UUID through the real Ink flow', async () => {
    expect(await captureInteractiveOptions('user-org')).toMatchObject({
      orgUUID: 'user-org',
    })
  })

  it('does not turn a non-managed UUID array into preselection', async () => {
    expect(
      await captureInteractiveOptions(['org-a', 'org-b']),
    ).toMatchObject({ orgUUID: undefined })
  })
})
