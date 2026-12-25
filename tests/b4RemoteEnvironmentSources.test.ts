import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import React from 'react'
import { PassThrough } from 'stream'
import stripAnsi from 'strip-ansi'
import axios from 'axios'
import { RemoteEnvironmentDialog } from '../src/components/RemoteEnvironmentDialog.tsx'
import { KeybindingSetup } from '../src/keybindings/KeybindingProviderSetup.tsx'
import { render } from '../src/ink.ts'
import * as authModule from '../src/utils/auth.ts'
import * as repositoryModule from '../src/utils/detectRepository.ts'
import * as gitModule from '../src/utils/git.ts'
import * as logModule from '../src/utils/log.ts'
import { AppStateProvider } from '../src/state/AppState.tsx'
import * as oauthClient from '../src/services/oauth/client.ts'
import * as settingsModule from '../src/utils/settings/settings.ts'
import type { SettingSource } from '../src/utils/settings/constants.ts'
import * as settingsConstants from '../src/utils/settings/constants.ts'
import type { SettingsJson } from '../src/utils/settings/types.ts'
import { resetSettingsCache } from '../src/utils/settings/settingsCache.ts'
import * as remoteManagedSettings from '../src/services/remoteManagedSettings/syncCacheState.ts'
import * as mdmSettings from '../src/utils/settings/mdm/settings.ts'
import * as environmentSelectionModule from '../src/utils/teleport/environmentSelection.ts'
import {
  getEnvironmentSelectionInfo,
  resolveDefaultEnvironment,
} from '../src/utils/teleport/environmentSelection.ts'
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
}

function mockEnvironmentList(items = environments) {
  spyOn(environmentsModule, 'fetchEnvironments').mockResolvedValue(
    items as never,
  )
}

async function waitFor(
  condition: () => boolean,
  description: string,
  output: () => string,
): Promise<void> {
  const deadline = Date.now() + 2000
  while (!condition()) {
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for ${description}:\n${stripAnsi(output())}`,
      )
    }
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  // Output can flush before the newly mounted input hook's passive effect.
  // Yield one event-loop turn after the condition, rather than sleeping a
  // guessed number of milliseconds before sending the keypress.
  await new Promise<void>(resolve => setImmediate(resolve))
}

function hasFocusedEnvironment(output: string, environmentId: string): boolean {
  return stripAnsi(output)
    .split('\n')
    .some(
      line => line.includes('❯') && line.includes(`(${environmentId})`),
    )
}

async function createSessionAndReadEnvironment(items = environments) {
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
  mockEnvironmentList(items)
  const post = spyOn(axios, 'post').mockResolvedValue({
    status: 200,
    data: { id: 'session-id', title: 'Test session' },
  })
  const loggedErrors: string[] = []
  spyOn(logModule, 'logError').mockImplementation(error => {
    const message = error instanceof Error ? error.message : String(error)
    loggedErrors.push(message.replaceAll('oauth-token', '[redacted]'))
  })

  const result = await teleportToRemote({
    initialMessage: null,
    title: 'Test session',
    model: 'test-model',
    reuseOutcomeBranch: 'test-branch',
    signal: new AbortController().signal,
  })
  expect(
    result?.id,
    `teleportToRemote returned null; axios POST calls: ${post.mock.calls.length}; logged errors: ${loggedErrors.join(' | ') || 'none'}`,
  ).toBe('session-id')
  const body = post.mock.calls.at(-1)?.[1] as { environment_id?: string }
  return body.environment_id
}

async function selectSecondEnvironment(options: {
  items: Array<{ environment_id: string; name: string; kind: string }>
  sources: Partial<Record<SettingSource, SettingsJson>>
  updateImplementation: typeof settingsModule.updateSettingsForSource
  enabledSources?: SettingSource[]
}) {
  const { items, sources, updateImplementation, enabledSources } = options
  spyOn(settingsModule, 'getSettings_DEPRECATED').mockReturnValue(
    sources.localSettings ?? sources.projectSettings ?? sources.userSettings ?? {},
  )
  spyOn(settingsModule, 'getSettingsForSource').mockImplementation(
    source => sources[source] ?? null,
  )
  if (enabledSources) {
    spyOn(settingsConstants, 'getEnabledSettingSources').mockReturnValue(
      enabledSources,
    )
  }
  const update = spyOn(
    settingsModule,
    'updateSettingsForSource',
  ).mockImplementation(updateImplementation)
  mockEnvironmentList(items)
  const stdout = new PassThrough()
  let output = ''
  stdout.on('data', chunk => {
    output += chunk.toString()
  })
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
  const done = mock()
  const instance = await render(
    React.createElement(
      AppStateProvider,
      null,
      React.createElement(
        KeybindingSetup,
        null,
        React.createElement(RemoteEnvironmentDialog, { onDone: done }),
      ),
    ),
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  await waitFor(
    () => hasFocusedEnvironment(output, items[0]!.environment_id),
    'the environment list',
    () => output,
  )
  stdin.write('\x1b[B')
  await waitFor(
    () => hasFocusedEnvironment(output, items[1]!.environment_id),
    'ArrowDown to be processed',
    () => output,
  )
  stdin.write('\r')
  await waitFor(
    () => done.mock.calls.length > 0 || stripAnsi(output).includes('Error:'),
    'Enter to be processed',
    () => output,
  )
  instance.unmount()
  return { update, done, output }
}

afterEach(() => {
  mock.restore()
  resetSettingsCache()
})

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

  it('does not resolve any file-based value when settingSources is empty', async () => {
    mockSettings(
      remoteSettings('ccpool_managed'),
      {
        userSettings: remoteSettings('env_project'),
        projectSettings: remoteSettings('ccpool_project'),
        policySettings: remoteSettings('ccpool_managed'),
      },
      [],
    )
    expect(await createSessionAndReadEnvironment()).toBe('env_cloud')
  })

  it('uses only project settings when it is the sole enabled file source', async () => {
    mockSettings(
      remoteSettings('ccpool_managed'),
      {
        userSettings: remoteSettings('ccpool_user'),
        projectSettings: remoteSettings('env_project'),
        policySettings: remoteSettings('ccpool_managed'),
      },
      ['projectSettings'],
    )
    expect(await createSessionAndReadEnvironment()).toBe('env_project')
  })

  it('does not let disabled local or managed values block an enabled user pool', async () => {
    mockSettings(
      remoteSettings('env_project'),
      {
        userSettings: remoteSettings('ccpool_user'),
        localSettings: remoteSettings('ccpool_local'),
        policySettings: remoteSettings('env_project'),
      },
      ['userSettings'],
    )
    expect(await createSessionAndReadEnvironment()).toBe('ccpool_user')
  })

  it('uses the same anthropic_cloud fallback for display and teleport', async () => {
    const ordered = [
      { environment_id: 'ccpool_byoc', name: 'BYOC', kind: 'byoc' },
      { environment_id: 'env_ordered_cloud', name: 'Cloud', kind: 'anthropic_cloud' },
      { environment_id: 'env_bridge', name: 'Bridge', kind: 'bridge' },
    ]
    mockSettings({}, {})
    expect(await createSessionAndReadEnvironment(ordered)).toBe(
      'env_ordered_cloud',
    )
    const info = await getEnvironmentSelectionInfo()
    expect(info.selectedEnvironment?.environment_id).toBe('env_ordered_cloud')
  })

  it('ignores a malformed policy value and falls back to a valid user value', async () => {
    mockSettings(
      {},
      {
        userSettings: remoteSettings('ccpool_user'),
        policySettings: {
          remote: { defaultEnvironmentId: 42 },
        } as unknown as SettingsJson,
      },
      ['userSettings', 'policySettings'],
    )
    expect(await createSessionAndReadEnvironment()).toBe('ccpool_user')
  })

  it('rejects malformed remote policy and falls back to valid MDM settings', async () => {
    spyOn(settingsConstants, 'getEnabledSettingSources').mockReturnValue([
      'policySettings',
    ])
    spyOn(
      remoteManagedSettings,
      'getRemoteManagedSettingsSyncFromCache',
    ).mockReturnValue({ remote: { defaultEnvironmentId: 42 } })
    spyOn(mdmSettings, 'getMdmSettings').mockReturnValue({
      settings: remoteSettings('ccpool_managed'),
      errors: [],
    })
    mockEnvironmentList()
    resetSettingsCache()

    const result = await getEnvironmentSelectionInfo()
    expect(result.selectedEnvironment?.environment_id).toBe('ccpool_managed')
    expect(result.selectedEnvironmentSource).toBe('policySettings')
  })

  it('continues to HKCU fallback for an invalid remote environment ID', async () => {
    spyOn(settingsConstants, 'getEnabledSettingSources').mockReturnValue([
      'policySettings',
    ])
    spyOn(
      remoteManagedSettings,
      'getRemoteManagedSettingsSyncFromCache',
    ).mockReturnValue({ remote: { defaultEnvironmentId: 42 } })
    spyOn(mdmSettings, 'getMdmSettings').mockReturnValue({
      settings: {},
      errors: [],
    })
    spyOn(mdmSettings, 'getHkcuSettings').mockReturnValue({
      settings: remoteSettings('ccpool_managed'),
      errors: [],
    })
    mockEnvironmentList()
    resetSettingsCache()

    const result = await getEnvironmentSelectionInfo()
    expect(result.selectedEnvironment?.environment_id).toBe('ccpool_managed')
    expect(result.selectedEnvironmentSource).toBe('policySettings')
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
    let output = ''
    stdout.on('data', chunk => {
      output += chunk.toString()
    })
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
    await waitFor(
      () => hasFocusedEnvironment(output, 'env_cloud'),
      'the environment list',
      () => output,
    )
    stdin.write('\x1b[B')
    await waitFor(
      () => hasFocusedEnvironment(output, 'env_project'),
      'the first ArrowDown to be processed',
      () => output,
    )
    stdin.write('\x1b[B')
    await waitFor(
      () => hasFocusedEnvironment(output, 'ccpool_project'),
      'the second ArrowDown to be processed',
      () => output,
    )
    stdin.write('\r')
    await waitFor(
      () => update.mock.calls.length > 0,
      'Enter to be processed',
      () => output,
    )
    instance.unmount()

    expect(update).toHaveBeenCalledWith('userSettings', {
      remote: { defaultEnvironmentId: 'ccpool_project' },
    })
  })

  it('makes an explicit pool selection win over stale project and local env_ defaults', async () => {
    const ordered = [
      { environment_id: 'env_old', name: 'Old cloud', kind: 'anthropic_cloud' },
      { environment_id: 'ccpool_new', name: 'New pool', kind: 'byoc' },
    ]
    const sources: Partial<Record<SettingSource, SettingsJson>> = {
      userSettings: {},
      projectSettings: remoteSettings('env_old'),
      localSettings: remoteSettings('env_old'),
    }
    spyOn(settingsModule, 'getSettings_DEPRECATED').mockReturnValue(
      remoteSettings('env_old'),
    )
    spyOn(settingsModule, 'getSettingsForSource').mockImplementation(
      source => sources[source] ?? null,
    )
    const update = spyOn(
      settingsModule,
      'updateSettingsForSource',
    ).mockImplementation((source, settings) => {
      const existing = sources[source] ?? {}
      sources[source] = {
        ...existing,
        ...settings,
        remote: { ...existing.remote, ...settings.remote },
      }
      return { error: null }
    })
    mockEnvironmentList(ordered)
    const stdout = new PassThrough()
    let output = ''
    stdout.on('data', chunk => {
      output += chunk.toString()
    })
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
    const done = mock()
    const instance = await render(
      React.createElement(
        AppStateProvider,
        null,
        React.createElement(
          KeybindingSetup,
          null,
          React.createElement(RemoteEnvironmentDialog, { onDone: done }),
        ),
      ),
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        patchConsole: false,
      },
    )
    await waitFor(
      () => hasFocusedEnvironment(output, 'env_old'),
      'the environment list',
      () => output,
    )
    stdin.write('\x1b[B')
    await waitFor(
      () => hasFocusedEnvironment(output, 'ccpool_new'),
      'ArrowDown to be processed',
      () => output,
    )
    stdin.write('\r')
    await waitFor(
      () => done.mock.calls.length > 0 || stripAnsi(output).includes('Error:'),
      'Enter to be processed',
      () => output,
    )
    instance.unmount()

    expect(update).toHaveBeenCalledWith('userSettings', {
      remote: { defaultEnvironmentId: 'ccpool_new' },
    })
    expect(update).toHaveBeenCalledWith('projectSettings', {
      remote: { defaultEnvironmentId: undefined },
    })
    expect(update).toHaveBeenCalledWith('localSettings', {
      remote: { defaultEnvironmentId: undefined },
    })
    expect(done).toHaveBeenCalled()
    expect(await createSessionAndReadEnvironment(ordered)).toBe('ccpool_new')
  })

  it.each([
    'Invalid JSON syntax in settings file at /tmp/settings.json',
    'EACCES: permission denied',
  ])('reports a user-settings write failure without changing the selection: %s', async message => {
    const items = [
      { environment_id: 'env_old', name: 'Old cloud', kind: 'anthropic_cloud' },
      { environment_id: 'ccpool_new', name: 'New pool', kind: 'byoc' },
    ]
    const sources: Partial<Record<SettingSource, SettingsJson>> = {
      userSettings: {},
      projectSettings: remoteSettings('env_old'),
      localSettings: remoteSettings('env_old'),
    }
    const { update, done, output } = await selectSecondEnvironment({
      items,
      sources,
      updateImplementation: source =>
        source === 'userSettings'
          ? { error: new Error(message) }
          : { error: null },
    })

    expect(done).not.toHaveBeenCalled()
    expect(output.replace(/\s+/g, ' ')).toContain(message)
    expect(update).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledWith('userSettings', {
      remote: { defaultEnvironmentId: 'ccpool_new' },
    })
    expect(resolveDefaultEnvironment().id).toBe('env_old')
  })

  it('rolls back earlier writes when clearing a repository override fails', async () => {
    const items = [
      { environment_id: 'env_old', name: 'Old cloud', kind: 'anthropic_cloud' },
      { environment_id: 'ccpool_new', name: 'New pool', kind: 'byoc' },
    ]
    const sources: Partial<Record<SettingSource, SettingsJson>> = {
      userSettings: remoteSettings('env_user_previous'),
      projectSettings: remoteSettings('env_old'),
      localSettings: remoteSettings('env_old'),
    }
    const { done, output } = await selectSecondEnvironment({
      items,
      sources,
      updateImplementation: (source, settings) => {
        if (source === 'localSettings') {
          return { error: new Error('EACCES: local settings are read-only') }
        }
        const existing = sources[source] ?? {}
        sources[source] = {
          ...existing,
          ...settings,
          remote: { ...existing.remote, ...settings.remote },
        }
        return { error: null }
      },
    })

    expect(done).not.toHaveBeenCalled()
    expect(output.replace(/\s+/g, ' ')).toContain(
      'EACCES: local settings are read-only',
    )
    expect(sources.userSettings?.remote?.defaultEnvironmentId).toBe(
      'env_user_previous',
    )
    expect(sources.projectSettings?.remote?.defaultEnvironmentId).toBe('env_old')
    expect(resolveDefaultEnvironment().id).toBe('env_old')
  })

  it('rejects selection without writes when user settings are disabled', async () => {
    const { update, done, output } = await selectSecondEnvironment({
      items: [
        { environment_id: 'env_old', name: 'Old cloud', kind: 'anthropic_cloud' },
        { environment_id: 'ccpool_new', name: 'New pool', kind: 'byoc' },
      ],
      sources: { projectSettings: remoteSettings('env_old') },
      enabledSources: ['projectSettings'],
      updateImplementation: () => ({ error: null }),
    })

    expect(update).not.toHaveBeenCalled()
    expect(done).not.toHaveBeenCalled()
    expect(output.replace(/\s+/g, ' ')).toContain('user settings are disabled')
  })

  it('does not clear a disabled local settings source during selection', async () => {
    const { update, done } = await selectSecondEnvironment({
      items: [
        { environment_id: 'env_old', name: 'Old cloud', kind: 'anthropic_cloud' },
        { environment_id: 'ccpool_new', name: 'New pool', kind: 'byoc' },
      ],
      sources: {
        userSettings: {},
        localSettings: remoteSettings('env_old'),
      },
      enabledSources: ['userSettings', 'projectSettings'],
      updateImplementation: () => ({ error: null }),
    })

    expect(update).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledWith('userSettings', {
      remote: { defaultEnvironmentId: 'ccpool_new' },
    })
    expect(update).not.toHaveBeenCalledWith('localSettings', expect.anything())
    expect(done).toHaveBeenCalled()
  })

  it.each(['flagSettings', 'policySettings'] as const)(
    'reports a higher-priority %s environment pin after selection',
    async source => {
      const { done } = await selectSecondEnvironment({
        items: [
          { environment_id: 'env_old', name: 'Old cloud', kind: 'anthropic_cloud' },
          { environment_id: 'ccpool_new', name: 'New pool', kind: 'byoc' },
        ],
        sources: {
          userSettings: {},
          [source]: remoteSettings('env_old'),
        },
        updateImplementation: () => ({ error: null }),
      })

      const message = done.mock.calls[0]?.[0] as string
      expect(message).toContain('Set default remote environment')
      expect(message).toContain('env_old')
      expect(message).toContain('takes precedence')
    },
  )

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
    await waitFor(
      () => stripAnsi(output).includes('Ignoring self-hosted pool default'),
      'the ignored environment warning',
      () => output,
    )
    instance.unmount()

    expect(output).toContain('Ignoring self-hosted pool default')
    expect(output).toContain('ccpool_project')
  })
})
