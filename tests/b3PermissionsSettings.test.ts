import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import {
  initialPermissionModeFromCLI,
  shouldSetAutoModeFlagCli,
} from '../src/utils/permissions/permissionSetup.ts'
import {
  _resetForTesting,
  getAutoModeFlagCli,
  setAutoModeFlagCli,
} from '../src/utils/permissions/autoModeState.ts'
import type { PermissionMode } from '../src/utils/permissions/PermissionMode.ts'
import {
  SETTING_SOURCES,
  type SettingSource,
} from '../src/utils/settings/constants.ts'
import * as settingsConstants from '../src/utils/settings/constants.ts'
import * as settingsModule from '../src/utils/settings/settings.ts'
import {
  resetSettingsCache,
  setSessionSettingsCache,
} from '../src/utils/settings/settingsCache.ts'
import { PermissionsSchema } from '../src/utils/settings/types.ts'

const spies: Array<{ mockRestore: () => void }> = []

function mockDefaultModeSources(
  modes: Partial<Record<SettingSource, PermissionMode>>,
  {
    disableBypass = false,
    enabledSources,
  }: { disableBypass?: boolean; enabledSources?: SettingSource[] } = {},
): void {
  const mergedMode = [...SETTING_SOURCES]
    .reverse()
    .map(source => modes[source])
    .find(mode => mode !== undefined)
  setSessionSettingsCache({
    settings: {
      permissions: {
        ...(mergedMode ? { defaultMode: mergedMode } : {}),
        ...(disableBypass
          ? { disableBypassPermissionsMode: 'disable' }
          : {}),
      },
    } as never,
    errors: [],
  })
  spies.push(
    spyOn(settingsModule, 'getSettingsForSource').mockImplementation(source => {
      const mode = modes[source]
      return (mode
        ? { permissions: { defaultMode: mode } }
        : null) as never
    }),
  )
  if (enabledSources) {
    spies.push(
      spyOn(settingsConstants, 'getEnabledSettingSources').mockReturnValue(
        enabledSources,
      ),
    )
  }
}

function resolveDefaultMode(options?: {
  permissionModeCli?: string
  dangerouslySkipPermissions?: boolean
}) {
  return initialPermissionModeFromCLI({
    permissionModeCli: options?.permissionModeCli,
    dangerouslySkipPermissions: options?.dangerouslySkipPermissions ?? false,
  })
}

function resolveAutoModeIntentFromDefaultMode(): boolean {
  setAutoModeFlagCli(
    shouldSetAutoModeFlagCli({
      enableAutoMode: false,
      permissionModeCli: undefined,
      permissionMode: 'default',
    }),
  )
  return getAutoModeFlagCli()
}

// Upstream 2.1.311 permissions.* schema alignment (Any file scope). Runtime
// fail-closed semantics (deny-first, remote defaultMode restriction,
// disableBypassPermissionsMode) live in permissionSetup.ts; these tests pin the
// schema/type layer for each sub-field.
describe('permissions schema', () => {
  it('accepts allow/deny/ask rule-string arrays', () => {
    const parsed = PermissionsSchema().parse({
      allow: ['Bash(ls)'],
      deny: ['Read(/etc/passwd)'],
      ask: ['Bash(rm)'],
    })
    expect(parsed.allow).toEqual(['Bash(ls)'])
    expect(parsed.deny).toEqual(['Read(/etc/passwd)'])
    expect(parsed.ask).toEqual(['Bash(rm)'])
  })

  it('rejects a non-array allow', () => {
    expect(() => PermissionsSchema().parse({ allow: 'Bash(ls)' })).toThrow()
  })

  it('accepts a valid defaultMode and rejects an invalid one', () => {
    const parsed = PermissionsSchema().parse({ defaultMode: 'plan' })
    expect(parsed.defaultMode).toBe('plan')
    expect(() => PermissionsSchema().parse({ defaultMode: 'bogus' })).toThrow()
  })

  it('accepts disableBypassPermissionsMode "disable" and rejects others', () => {
    const parsed = PermissionsSchema().parse({
      disableBypassPermissionsMode: 'disable',
    })
    expect(parsed.disableBypassPermissionsMode).toBe('disable')
    expect(() =>
      PermissionsSchema().parse({ disableBypassPermissionsMode: 'yes' }),
    ).toThrow()
  })

  it('accepts additionalDirectories as a string array and rejects non-strings', () => {
    const parsed = PermissionsSchema().parse({
      additionalDirectories: ['/tmp', '/var'],
    })
    expect(parsed.additionalDirectories).toEqual(['/tmp', '/var'])
    expect(() =>
      PermissionsSchema().parse({ additionalDirectories: [42] }),
    ).toThrow()
  })
})

// Fail-closed resolution in initialPermissionModeFromCLI. Statsig gates default
// to false in tests, so the settings-driven fail-closed paths are exercised.
describe('permissions fail-closed resolution', () => {
  afterEach(() => {
    delete process.env.CLAUDE_CODE_REMOTE
    spies.forEach(spy => spy.mockRestore())
    spies.length = 0
    resetSettingsCache()
    _resetForTesting()
  })

  it('honors an allowed user defaultMode', () => {
    mockDefaultModeSources({ userSettings: 'acceptEdits' })
    expect(resolveDefaultMode().mode).toBe('acceptEdits')
  })

  it.each(['projectSettings', 'localSettings'] as const)(
    'ignores bypassPermissions from %s',
    source => {
      mockDefaultModeSources({ [source]: 'bypassPermissions' })
      expect(resolveDefaultMode().mode).toBe('default')
    },
  )

  it.each(['projectSettings', 'localSettings'] as const)(
    'ignores auto from %s',
    source => {
      mockDefaultModeSources({ [source]: 'auto' })
      expect(resolveDefaultMode().mode).toBe('default')
    },
  )

  it.each(['auto', 'bypassPermissions'] as const)(
    'honors %s from userSettings',
    mode => {
      mockDefaultModeSources({ userSettings: mode })
      expect(resolveDefaultMode().mode).toBe(mode)
    },
  )

  it.each(['flagSettings', 'policySettings'] as const)(
    'honors auto from %s',
    source => {
      mockDefaultModeSources({ [source]: 'auto' })
      expect(resolveDefaultMode().mode).toBe('auto')
    },
  )

  it.each(['flagSettings', 'policySettings'] as const)(
    'honors bypassPermissions from %s',
    source => {
      mockDefaultModeSources({ [source]: 'bypassPermissions' })
      expect(resolveDefaultMode().mode).toBe('bypassPermissions')
    },
  )

  it.each([
    { source: 'projectSettings', mode: 'acceptEdits' },
    { source: 'projectSettings', mode: 'plan' },
    { source: 'localSettings', mode: 'acceptEdits' },
    { source: 'localSettings', mode: 'plan' },
  ] as const)('preserves safe $mode from $source', ({ source, mode }) => {
    mockDefaultModeSources({ [source]: mode })
    expect(resolveDefaultMode().mode).toBe(mode)
  })

  it.each([
    {
      source: 'projectSettings',
      unsafeMode: 'bypassPermissions',
      userMode: 'auto',
    },
    {
      source: 'localSettings',
      unsafeMode: 'auto',
      userMode: 'bypassPermissions',
    },
  ] as const)(
    'falls back from unsafe $unsafeMode in $source to $userMode in userSettings',
    ({ source, unsafeMode, userMode }) => {
      mockDefaultModeSources({
        userSettings: userMode,
        [source]: unsafeMode,
      })
      expect(resolveDefaultMode().mode).toBe(userMode)
    },
  )

  it('gives a managed unsafe-capable mode priority over every lower source', () => {
    mockDefaultModeSources({
      userSettings: 'acceptEdits',
      projectSettings: 'plan',
      localSettings: 'bypassPermissions',
      flagSettings: 'bypassPermissions',
      policySettings: 'auto',
    })
    expect(resolveDefaultMode().mode).toBe('auto')
  })

  it('selects managed over flag regardless of enabled-source input order', () => {
    mockDefaultModeSources(
      {
        userSettings: 'acceptEdits',
        localSettings: 'plan',
        flagSettings: 'bypassPermissions',
        policySettings: 'auto',
      },
      {
        enabledSources: [
          'policySettings',
          'localSettings',
          'userSettings',
          'flagSettings',
        ],
      },
    )
    expect(resolveDefaultMode().mode).toBe('auto')
  })

  it.each([
    {
      modes: {
        userSettings: 'auto',
        projectSettings: 'plan',
        localSettings: 'acceptEdits',
      },
      enabledSources: [
        'localSettings',
        'userSettings',
        'projectSettings',
      ],
      expected: 'acceptEdits',
    },
    {
      modes: { userSettings: 'auto', projectSettings: 'plan' },
      enabledSources: ['projectSettings', 'userSettings'],
      expected: 'plan',
    },
  ] as const)(
    'selects $expected using canonical local > project > user order',
    ({ modes, enabledSources, expected }) => {
      mockDefaultModeSources(modes, {
        enabledSources: [...enabledSources],
      })
      expect(resolveDefaultMode().mode).toBe(expected)
    },
  )

  it('lets a user auto default produce downstream autoModeFlagCli intent', () => {
    mockDefaultModeSources({ userSettings: 'auto' })
    expect(resolveAutoModeIntentFromDefaultMode()).toBe(true)
  })

  it.each(['projectSettings', 'localSettings'] as const)(
    'does not let %s auto produce downstream autoModeFlagCli intent',
    source => {
      mockDefaultModeSources({ [source]: 'auto' })
      expect(resolveDefaultMode().mode).toBe('default')
      expect(resolveAutoModeIntentFromDefaultMode()).toBe(false)
    },
  )

  it.each(['flagSettings', 'policySettings'] as const)(
    'lets %s auto produce downstream autoModeFlagCli intent',
    source => {
      mockDefaultModeSources({ [source]: 'auto' })
      expect(resolveAutoModeIntentFromDefaultMode()).toBe(true)
    },
  )

  it('preserves --permission-mode priority over settings', () => {
    mockDefaultModeSources({ projectSettings: 'bypassPermissions' })
    expect(resolveDefaultMode({ permissionModeCli: 'plan' }).mode).toBe('plan')
  })

  it('preserves --dangerously-skip-permissions priority over settings', () => {
    mockDefaultModeSources({ localSettings: 'plan' })
    expect(
      resolveDefaultMode({ dangerouslySkipPermissions: true }).mode,
    ).toBe('bypassPermissions')
  })

  it('fail-closed: bypassPermissions is skipped when disabled by settings', () => {
    mockDefaultModeSources(
      { userSettings: 'bypassPermissions' },
      { disableBypass: true },
    )
    const result = resolveDefaultMode()
    expect(result.mode).not.toBe('bypassPermissions')
    expect(result.notification).toMatch(/disabled/i)
  })

  it('fail-closed: remote ignores a bypassPermissions defaultMode', () => {
    process.env.CLAUDE_CODE_REMOTE = '1'
    mockDefaultModeSources({ userSettings: 'bypassPermissions' })
    expect(resolveDefaultMode().mode).not.toBe('bypassPermissions')
  })
})
