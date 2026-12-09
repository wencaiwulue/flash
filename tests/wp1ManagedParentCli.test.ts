import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test'

await import('../src/utils/settings/settings.ts')
const actualLog = await import('../src/utils/log.ts')
const actualManagedSettingsRuntime = await import(
  '../src/utils/settings/managedSettingsRuntime.ts'
)

const exitMock = mock((_code: number) => {
  throw new Error(`process.exit(${_code})`)
})
const setParentManagedSettingsActual =
  actualManagedSettingsRuntime.setParentManagedSettings
const loggedErrors: unknown[] = []
let unexpectedSettingsError: unknown
mock.module('../src/utils/log.ts', () => ({
  ...actualLog,
  logError: (error: unknown) => {
    loggedErrors.push(error)
  },
}))
mock.module('../src/utils/settings/managedSettingsRuntime.ts', () => ({
  ...actualManagedSettingsRuntime,
  setParentManagedSettings: (
    settings: Parameters<
      typeof actualManagedSettingsRuntime.setParentManagedSettings
    >[0],
  ) => {
    if (unexpectedSettingsError) throw unexpectedSettingsError
    setParentManagedSettingsActual(settings)
  },
}))

const mainManagedSettings = await import('../src/mainManagedSettings.ts')
const { parseParentManagedSettingsFlag } = mainManagedSettings
const { eagerParseCliFlag } = await import('../src/utils/cliArgs.ts')
const { setParentManagedSettings, getParentManagedSettings } = await import(
  '../src/utils/settings/managedSettingsRuntime.ts'
)

afterEach(() => {
  unexpectedSettingsError = undefined
  setParentManagedSettings(undefined)
  loggedErrors.length = 0
  exitMock.mockClear()
})

describe('--managed-settings JSON parsing', () => {
  test('accepts a JSON object and stores it as parent state', () => {
    parseParentManagedSettingsFlag(
      '{"permissions":{"deny":["Read(.env)"]}}',
      exitMock as never,
    )
    expect(getParentManagedSettings()).toEqual({
      permissions: { deny: ['Read(.env)'] },
    })
  })

  test.each([
    'not-json',
    '[]',
    'null',
    '42',
    '{"managedSourcesBehavior":"highest"}',
  ])('rejects invalid input %s', input => {
    expect(() => parseParentManagedSettingsFlag(input, exitMock as never))
      .toThrow('process.exit(1)')
    expect(getParentManagedSettings()).toBeUndefined()
    expect(loggedErrors.map(String).join('\n')).toContain('managed-settings')
  })

  test('emits one contextual diagnostic without a raw JSON parser diagnostic', () => {
    const input = '{"permissions":{"deny":["sensitive-managed-value"]},'
    expect(() => parseParentManagedSettingsFlag(input, exitMock as never))
      .toThrow('process.exit(1)')
    expect(loggedErrors).toHaveLength(1)
    expect(String(loggedErrors[0])).toContain('--managed-settings')
    expect(String(loggedErrors[0])).not.toContain('sensitive-managed-value')
  })

  test('logs the original unexpected error and retains contextual stderr', () => {
    const original = new Error('settings runtime unavailable')
    unexpectedSettingsError = original
    const stderr: string[] = []
    const writeSpy = spyOn(process.stderr, 'write').mockImplementation(chunk => {
      stderr.push(String(chunk))
      return true
    })
    try {
      expect(() => parseParentManagedSettingsFlag('{}', exitMock as never))
        .toThrow('process.exit(1)')
      expect(loggedErrors).toEqual([original])
      expect(stderr.join('')).toContain(
        'Error processing --managed-settings: settings runtime unavailable',
      )
    } finally {
      writeSpy.mockRestore()
    }
  })

  test('installs every repeated occurrence with the last value effective', () => {
    mainManagedSettings.installParentManagedSettingsFromArgv(
      [
        'bun',
        'cli',
        '--managed-settings',
        '{"permissions":{"deny":["Read(first)"]}}',
        '--managed-settings={"permissions":{"deny":["Read(last)"]}}',
      ],
      exitMock as never,
    )
    expect(getParentManagedSettings()).toEqual({
      permissions: { deny: ['Read(last)'] },
    })
  })

  test.each([
    [
      'before a valid occurrence',
      [
        '--managed-settings',
        'not-json',
        '--managed-settings',
        '{"disableAllHooks":true}',
      ],
    ],
    [
      'after a valid occurrence',
      [
        '--managed-settings',
        '{"disableAllHooks":true}',
        '--managed-settings=not-json',
      ],
    ],
    ['with a missing value', ['--managed-settings']],
  ])('rejects malformed repeated input %s', (_label, args) => {
    expect(() =>
      mainManagedSettings.installParentManagedSettingsFromArgv(
        ['bun', 'cli', ...args],
        exitMock as never,
      ),
    ).toThrow('process.exit(1)')
    expect(loggedErrors.map(String).join('\n')).toContain('managed-settings')
  })

  test('ignores literal managed-settings tokens after end-of-options', () => {
    mainManagedSettings.installParentManagedSettingsFromArgv(
      ['bun', 'cli', '--', '--managed-settings', 'not-json'],
      exitMock as never,
    )
    expect(getParentManagedSettings()).toBeUndefined()
    expect(exitMock).not.toHaveBeenCalled()
  })

  test('eager parsing respects repeated flags and the end-of-options delimiter', () => {
    expect(
      eagerParseCliFlag('--managed-settings', [
        'bun',
        'cli',
        '--managed-settings',
        'first',
        '--managed-settings=last',
      ]),
    ).toBe('last')
    expect(
      eagerParseCliFlag('--managed-settings', [
        'bun',
        'cli',
        '--',
        '--managed-settings=not-json',
      ]),
    ).toBeUndefined()
  })

  test('extracts every SSH managed-settings argument without reading literals after --', () => {
    const args = [
      '--managed-settings',
      '{"permissions":{"deny":["Read(.env)"]}}',
      'ssh',
      '--managed-settings',
      '{"disableAllHooks":true}',
      'host',
      '--managed-settings={"deniedModels":["model"]}',
      '--',
      '--managed-settings',
      'literal',
    ]
    expect(mainManagedSettings.extractParentManagedSettingsFlags(args)).toEqual([
      '--managed-settings',
      '{"permissions":{"deny":["Read(.env)"]}}',
      '--managed-settings',
      '{"disableAllHooks":true}',
      '--managed-settings',
      '{"deniedModels":["model"]}',
    ])
    expect(args).toEqual(['ssh', 'host', '--', '--managed-settings', 'literal'])
  })

  test('registers --managed-settings with Commander', () => {
    const result = Bun.spawnSync({
      cmd: [
        process.execPath,
        'src/entrypoints/cli.tsx',
        '--managed-settings',
        '{}',
        '--help',
      ],
      cwd: `${import.meta.dir}/..`,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(result.stderr.toString()).toBe('')
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toString()).toContain('--managed-settings <json>')
  })

  test('rewrites ssh after a global managed-settings option through the real CLI', () => {
    const result = Bun.spawnSync({
      cmd: [
        process.execPath,
        '--feature=SSH_REMOTE',
        'src/entrypoints/cli.tsx',
        '--managed-settings',
        '{"disableAllHooks":true}',
        'ssh',
        'host',
        '--print',
        '--output-format',
        'not-a-format',
      ],
      cwd: `${import.meta.dir}/..`,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain(
      'headless (-p/--print) mode is not supported with claude ssh',
    )
    expect(result.stderr.toString()).not.toContain(
      "unknown option '--managed-settings'",
    )
  })

  test('installs managed settings before the tmux worktree fast path can run hooks', async () => {
    const originalArgv = process.argv
    const actualConfig = await import('../src/utils/config.ts')
    let parentAtFastPath: unknown
    let notifyFastPath!: () => void
    const fastPathRan = new Promise<void>(resolve => {
      notifyFastPath = resolve
    })
    mock.module('../src/utils/config.ts', () => ({
      ...actualConfig,
      enableConfigs: () => {},
    }))
    mock.module('../src/utils/worktree.ts', () => ({
      execIntoTmuxWorktree: async () => {
        parentAtFastPath = getParentManagedSettings()
        notifyFastPath()
        return { handled: true }
      },
    }))
    process.argv = [
      process.execPath,
      'src/entrypoints/cli.tsx',
      '--worktree',
      '--tmux',
      '--managed-settings',
      '{"disableAllHooks":true}',
    ]
    try {
      await import('../src/entrypoints/cli.tsx')
      await fastPathRan
      expect(parentAtFastPath).toEqual({ disableAllHooks: true })
    } finally {
      process.argv = originalArgv
    }
  })
})
