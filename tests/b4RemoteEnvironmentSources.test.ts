import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import React from 'react'
import { PassThrough } from 'stream'
import axios from 'axios'
import { RemoteEnvironmentDialog } from '../src/components/RemoteEnvironmentDialog.tsx'
import { KeybindingSetup } from '../src/keybindings/KeybindingProviderSetup.tsx'
import { render } from '../src/ink.ts'
import * as authModule from '../src/utils/auth.ts'
import * as repositoryModule from '../src/utils/detectRepository.ts'
import * as gitModule from '../src/utils/git.ts'
import { AppStateProvider } from '../src/state/AppState.tsx'
import * as oauthClient from '../src/services/oauth/client.ts'
import * as settingsModule from '../src/utils/settings/settings.ts'
import type { SettingSource } from '../src/utils/settings/constants.ts'
import type { SettingsJson } from '../src/utils/settings/types.ts'
import * as environmentSelectionModule from '../src/utils/teleport/environmentSelection.ts'
import { getEnvironmentSelectionInfo } from '../src/utils/teleport/environmentSelection.ts'
import * as environmentsModule from '../src/utils/teleport/environments.ts'
import { teleportToRemote } from '../src/utils/teleport.tsx'

const environments = [
  { environment_id: 'env_cloud', name: 'Cloud', kind: 'anthropic_cloud' },
  { environment_id: 'env_project', name: 'Project cloud', kind: 'anthropic_cloud' },
  { environment_id: 'ccpool_project', name: 'Project pool', kind: 'byoc' },
  { environment_id: 'ccpool_local', name: 'Local pool', kind: 'byoc' },
  { environment_id: 'ccpool_user', name: 'User pool', kind: 'byoc' },
  { environment_id: 'ccpool_flag', name: 'Flag pool', kind: 'byoc' },
  { environment_id: 'ccpool_managed', name: 'Managed pool', kind: 'byoc' },
]

function remoteSettings(defaultEnvironmentId: string): SettingsJson {
  return { remote: { defaultEnvironmentId } }
}

function mockSettings(
  merged: SettingsJson,
  sources: Partial<Record<SettingSource, SettingsJson>>,
) {
  spyOn(settingsModule, 'getSettings_DEPRECATED').mockReturnValue(merged)
  spyOn(settingsModule, 'getSettingsForSource').mockImplementation(
    source => sources[source] ?? null,
  )
}

function mockEnvironmentList() {
  spyOn(environmentsModule, 'fetchEnvironments').mockResolvedValue(
    environments as never,
  )
}

async function createSessionAndReadEnvironment() {
  spyOn(authModule, 'checkAndRefreshOAuthTokenIfNeeded').mockResolvedValue(
    undefined,
  )
  spyOn(authModule, 'getClaudeAIOAuthTokens').mockReturnValue({
    accessToken: 'oauth-token',
  } as never)
  spyOn(oauthClient, 'getOrganizationUUID').mockResolvedValue('org-uuid')
  spyOn(repositoryModule, 'detectCurrentRepositoryWithHost').mockResolvedValue(
    null,
  )
  spyOn(gitModule, 'findGitRoot').mockReturnValue(null)
  mockEnvironmentList()
  const post = spyOn(axios, 'post').mockResolvedValue({
    status: 200,
    data: { id: 'session-id', title: 'Test session' },
  })

  const result = await teleportToRemote({
    initialMessage: null,
    title: 'Test session',
    reuseOutcomeBranch: 'test-branch',
    signal: new AbortController().signal,
  })
  expect(result?.id).toBe('session-id')
  const body = post.mock.calls.at(-1)?.[1] as { environment_id?: string }
  return body.environment_id
}

afterEach(() => mock.restore())

describe('remote.defaultEnvironmentId session creation', () => {
  it.each(['projectSettings', 'localSettings'] as const)(
    'ignores a repository-scoped ccpool_ value from %s',
    async source => {
      const id = source === 'localSettings' ? 'ccpool_local' : 'ccpool_project'
      mockSettings(remoteSettings(id), { [source]: remoteSettings(id) })
      expect(await createSessionAndReadEnvironment()).toBe('env_cloud')
    },
  )

  it('falls back to a trusted user ccpool_ below an ignored local value', async () => {
    mockSettings(remoteSettings('ccpool_local'), {
      localSettings: remoteSettings('ccpool_local'),
      userSettings: remoteSettings('ccpool_user'),
    })
    expect(await createSessionAndReadEnvironment()).toBe('ccpool_user')
  })

  it.each(['flagSettings', 'policySettings'] as const)(
    'honors a trusted ccpool_ value from %s',
    async source => {
      const id = source === 'flagSettings' ? 'ccpool_flag' : 'ccpool_managed'
      mockSettings(remoteSettings(id), { [source]: remoteSettings(id) })
      expect(await createSessionAndReadEnvironment()).toBe(id)
    },
  )

  it('keeps normal project precedence for an Anthropic-hosted env_ ID', async () => {
    mockSettings(remoteSettings('env_project'), {
      userSettings: remoteSettings('env_cloud'),
      projectSettings: remoteSettings('env_project'),
    })
    expect(await createSessionAndReadEnvironment()).toBe('env_project')
  })

  it('keeps CLI --environment precedence over settings', async () => {
    spyOn(authModule, 'checkAndRefreshOAuthTokenIfNeeded').mockResolvedValue(
      undefined,
    )
    spyOn(authModule, 'getClaudeAIOAuthTokens').mockReturnValue({
      accessToken: 'oauth-token',
    } as never)
    spyOn(oauthClient, 'getOrganizationUUID').mockResolvedValue('org-uuid')
    spyOn(repositoryModule, 'detectCurrentRepositoryWithHost').mockResolvedValue(
      null,
    )
    mockSettings(remoteSettings('ccpool_project'), {
      projectSettings: remoteSettings('ccpool_project'),
    })
    const fetch = spyOn(environmentsModule, 'fetchEnvironments')
    const post = spyOn(axios, 'post').mockResolvedValue({
      status: 200,
      data: { id: 'session-id', title: 'Test session' },
    })

    await teleportToRemote({
      initialMessage: null,
      title: 'Test session',
      reuseOutcomeBranch: 'test-branch',
      environmentId: 'ccpool_cli',
      signal: new AbortController().signal,
    })

    expect(post.mock.calls.at(-1)?.[1]).toMatchObject({
      environment_id: 'ccpool_cli',
    })
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('/remote-env source-aware selection', () => {
  it('reports an ignored project ccpool_ and selects the normal fallback', async () => {
    mockEnvironmentList()
    mockSettings(remoteSettings('ccpool_project'), {
      projectSettings: remoteSettings('ccpool_project'),
    })

    const result = await getEnvironmentSelectionInfo()
    expect(result.selectedEnvironment?.environment_id).toBe('env_cloud')
    expect(result.selectedEnvironmentSource).toBeNull()
    expect(result.ignoredEnvironment).toEqual({
      id: 'ccpool_project',
      source: 'projectSettings',
    })
  })

  it('shows an ignored local value while applying a trusted user value', async () => {
    mockEnvironmentList()
    mockSettings(remoteSettings('ccpool_local'), {
      localSettings: remoteSettings('ccpool_local'),
      userSettings: remoteSettings('ccpool_user'),
    })

    const result = await getEnvironmentSelectionInfo()
    expect(result.selectedEnvironment?.environment_id).toBe('ccpool_user')
    expect(result.selectedEnvironmentSource).toBe('userSettings')
    expect(result.ignoredEnvironment).toEqual({
      id: 'ccpool_local',
      source: 'localSettings',
    })
  })

  it('writes a selected self-hosted pool to user settings, not local settings', async () => {
    spyOn(
      environmentSelectionModule,
      'getEnvironmentSelectionInfo',
    ).mockResolvedValue({
      availableEnvironments: environments as never,
      selectedEnvironment: environments[0] as never,
      selectedEnvironmentSource: null,
      ignoredEnvironment: null,
    })
    const update = spyOn(
      settingsModule,
      'updateSettingsForSource',
    ).mockReturnValue({ error: null })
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
          React.createElement(RemoteEnvironmentDialog, { onDone: () => {} }),
        ),
      ),
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        patchConsole: false,
      },
    )
    await new Promise(resolve => setTimeout(resolve, 20))
    stdin.write('\x1b[B')
    await new Promise(resolve => setTimeout(resolve, 10))
    stdin.write('\x1b[B')
    await new Promise(resolve => setTimeout(resolve, 10))
    stdin.write('\r')
    await new Promise(resolve => setTimeout(resolve, 20))
    instance.unmount()

    expect(update).toHaveBeenCalledWith('userSettings', {
      remote: { defaultEnvironmentId: 'ccpool_project' },
    })
  })

  it('renders the ignored pool warning in the dialog', async () => {
    spyOn(
      environmentSelectionModule,
      'getEnvironmentSelectionInfo',
    ).mockResolvedValue({
      availableEnvironments: environments as never,
      selectedEnvironment: environments[0] as never,
      selectedEnvironmentSource: null,
      ignoredEnvironment: {
        id: 'ccpool_project',
        source: 'projectSettings',
      },
    })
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
    let output = ''
    stdout.on('data', chunk => {
      output += chunk.toString()
    })

    const instance = await render(
      React.createElement(
        AppStateProvider,
        null,
        React.createElement(
          KeybindingSetup,
          null,
          React.createElement(RemoteEnvironmentDialog, { onDone: () => {} }),
        ),
      ),
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        patchConsole: false,
      },
    )
    await new Promise(resolve => setTimeout(resolve, 20))
    instance.unmount()

    expect(output).toContain('Ignoring self-hosted pool default')
    expect(output).toContain('ccpool_project')
  })
})
