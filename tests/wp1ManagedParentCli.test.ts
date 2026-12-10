import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
const setParentManagedSettingsMock = mock(
  (
    settings: Parameters<
      typeof actualManagedSettingsRuntime.setParentManagedSettings
    >[0],
  ) => {
    if (unexpectedSettingsError) throw unexpectedSettingsError
    setParentManagedSettingsActual(settings)
  },
)
mock.module('../src/utils/log.ts', () => ({
  ...actualLog,
  logError: (error: unknown) => {
    loggedErrors.push(error)
  },
}))
mock.module('../src/utils/settings/managedSettingsRuntime.ts', () => ({
  ...actualManagedSettingsRuntime,
  setParentManagedSettings: setParentManagedSettingsMock,
}))

const mainManagedSettings = await import('../src/mainManagedSettings.ts')
const { parseParentManagedSettingsFlag } = mainManagedSettings
const { eagerParseCliFlag, eagerParseCliFlagValues } = await import(
  '../src/utils/cliArgs.ts'
)
const { setParentManagedSettings, getParentManagedSettings } = await import(
  '../src/utils/settings/managedSettingsRuntime.ts'
)

afterEach(() => {
  unexpectedSettingsError = undefined
  setParentManagedSettings(undefined)
  setParentManagedSettingsMock.mockClear()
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

  test('preserves denied domains and credential injectHosts through real CLI validation', () => {
    parseParentManagedSettingsFlag(JSON.stringify({
      sandbox: {
        network: { deniedDomains: ['danger.example'] },
        credentials: {
          files: [{
            path: '/creds.json',
            mode: 'mask',
            injectHosts: ['parent-input.example'],
          }],
        },
      },
    }), exitMock as never)
    expect(getParentManagedSettings()).toMatchObject({
      sandbox: {
        network: { deniedDomains: ['danger.example'] },
        credentials: {
          files: [{ injectHosts: ['parent-input.example'] }],
        },
      },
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

  test('validates every repeated occurrence but installs only the last value', () => {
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
    expect(setParentManagedSettingsMock).toHaveBeenCalledTimes(1)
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

  test('eager parsing preserves first-value settings semantics and managed last-value inputs', () => {
    expect(
      eagerParseCliFlag('--settings', [
        'bun',
        'cli',
        '--settings',
        '/tmp/valid-settings.json',
        '--settings=',
      ]),
    ).toBe('/tmp/valid-settings.json')
    expect(
      eagerParseCliFlag('--setting-sources', [
        'bun',
        'cli',
        '--setting-sources=project,local',
        '--setting-sources=',
      ]),
    ).toBe('project,local')
    expect(
      eagerParseCliFlagValues('--managed-settings', [
        'bun',
        'cli',
        '--managed-settings',
        'first',
        '--managed-settings=last',
      ]),
    ).toEqual(['first', 'last'])
  })

  test('eager parsing respects only a standalone end-of-options delimiter', () => {
    expect(
      eagerParseCliFlagValues('--managed-settings', [
        'bun',
        'cli',
        '--',
        '--managed-settings=not-json',
      ]),
    ).toEqual([])
    expect(
      eagerParseCliFlagValues('--managed-settings', [
        'bun',
        'cli',
        '--model',
        '--',
        '--managed-settings',
        '{"disableAllHooks":true}',
      ]),
    ).toEqual(['{"disableAllHooks":true}'])
  })

  test('eager parsing does not reinterpret required option values as flags', () => {
    expect(
      eagerParseCliFlagValues('--managed-settings', [
        'bun',
        'cli',
        '--model',
        '--managed-settings=not-json',
        '--managed-settings',
        '{"disableAllHooks":true}',
      ]),
    ).toEqual(['{"disableAllHooks":true}'])
    expect(
      eagerParseCliFlagValues('--managed-settings', [
        'bun',
        'cli',
        '--managed-settings',
        '--managed-settings={"disableAllHooks":true}',
      ]),
    ).toEqual(['--managed-settings={"disableAllHooks":true}'])
    expect(
      eagerParseCliFlagValues('--setting-sources', [
        'bun',
        'cli',
        '--settings',
        '--setting-sources',
        'project,local',
      ]),
    ).toEqual([])
  })

  test('linearly extracts only the effective SSH managed-settings value', () => {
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
    const spliceSpy = spyOn(args, 'splice')
    try {
      expect(mainManagedSettings.extractParentManagedSettingsFlags(args)).toEqual([
        '--managed-settings',
        '{"deniedModels":["model"]}',
      ])
      expect(args).toEqual(['ssh', 'host', '--', '--managed-settings', 'literal'])
      expect(spliceSpy).not.toHaveBeenCalled()
    } finally {
      spliceSpy.mockRestore()
    }
  })

  test.each([
    ['ps', ['ps', '--json']],
    ['logs', ['logs', '11111111-1111-4111-8111-111111111111']],
    ['attach', ['attach', '11111111-1111-4111-8111-111111111111']],
    ['kill', ['kill', '11111111-1111-4111-8111-111111111111']],
    ['--bg', ['--bg']],
  ])(
    'rejects malformed managed settings before BG_SESSIONS %s dispatch',
    async (_label, commandArgs) => {
      const root = await mkdtemp(join(tmpdir(), 'wp1-bg-managed-'))
      const marker = join(root, 'tmux-invoked')
      const fakeTmux = join(root, 'tmux')
      await writeFile(
        fakeTmux,
        `#!/bin/sh\nprintf invoked >> "${marker}"\nexit 1\n`,
        { mode: 0o755 },
      )
      try {
        const result = Bun.spawnSync({
          cmd: [
            process.execPath,
            '--feature=BG_SESSIONS',
            'src/entrypoints/cli.tsx',
            ...commandArgs,
            '--managed-settings',
            'not-json',
          ],
          cwd: `${import.meta.dir}/..`,
          env: {
            ...process.env,
            PATH: `${root}:${process.env.PATH ?? ''}`,
          },
          stdout: 'pipe',
          stderr: 'pipe',
        })
        expect(result.exitCode).toBe(1)
        expect(result.stderr.toString()).toContain(
          'Error: --managed-settings ignored: invalid JSON object',
        )
        expect(result.stderr.toString()).not.toMatch(
          /INVALID_ARGUMENT|SESSION_NOT_FOUND|ATTACH_REQUIRES_TTY|TMUX_UNAVAILABLE/,
        )
        expect(result.stdout.toString()).toBe('')
        expect(existsSync(marker)).toBe(false)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  test('rejects malformed managed settings before daemon status dispatch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wp1-daemon-managed-'))
    try {
      const result = Bun.spawnSync({
        cmd: [
          process.execPath,
          '--feature=DAEMON',
          'src/entrypoints/cli.tsx',
          'daemon',
          'status',
          '--managed-settings',
          'not-json',
        ],
        cwd: `${import.meta.dir}/..`,
        env: {
          ...process.env,
          HOME: root,
          CLAUDE_CONFIG_DIR: join(root, '.claude'),
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          ANTHROPIC_API_KEY: 'offline-test-placeholder',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      expect(result.exitCode).toBe(1)
      expect(result.stdout.toString()).toBe('')
      expect(result.stderr.toString()).toContain(
        'Error: --managed-settings ignored: invalid JSON object',
      )
      expect(result.stdout.toString()).not.toContain('"running"')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('keeps the exact version fast path unchanged', () => {
    const result = Bun.spawnSync({
      cmd: [process.execPath, 'src/entrypoints/cli.tsx', '--version'],
      cwd: `${import.meta.dir}/..`,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(result.exitCode).toBe(0)
    expect(result.stderr.toString()).toBe('')
    expect(result.stdout.toString()).toMatch(/\(flash\)/)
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

  test('awaits MDM composition before the tmux worktree fast path can run hooks', async () => {
    const originalArgv = process.argv
    const actualConfig = await import('../src/utils/config.ts')
    const actualMdm = await import('../src/utils/settings/mdm/settings.ts')
    const { composePolicySettings } = await import(
      '../src/utils/settings/managedSettingsRuntime.ts'
    )
    let parentAtFastPath: unknown
    let policyAtFastPath: unknown
    let ensureStarted = false
    let fastPathStarted = false
    let releaseMdm!: () => void
    const mdmGate = new Promise<void>(resolve => {
      releaseMdm = resolve
    })
    let notifyFastPath!: () => void
    const fastPathRan = new Promise<void>(resolve => {
      notifyFastPath = resolve
    })
    mock.module('../src/utils/config.ts', () => ({
      ...actualConfig,
      enableConfigs: () => {},
    }))
    mock.module('../src/utils/settings/mdm/settings.ts', () => ({
      ...actualMdm,
      ensureMdmSettingsLoaded: async () => {
        ensureStarted = true
        await mdmGate
        actualMdm.setMdmSettingsCache(
          {
            settings: {
              parentSettingsBehavior: 'merge',
              permissions: { deny: ['Bash(admin)'] },
            },
            errors: [],
          },
          { settings: {}, errors: [] },
        )
      },
    }))
    mock.module('../src/utils/worktree.ts', () => ({
      execIntoTmuxWorktree: async () => {
        fastPathStarted = true
        parentAtFastPath = getParentManagedSettings()
        policyAtFastPath = composePolicySettings().settings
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
      '{"permissions":{"deny":["Read(parent)"]}}',
    ]
    let entrypoint: Promise<unknown> | undefined
    try {
      entrypoint = import('../src/entrypoints/cli.tsx')
      const deadline = Date.now() + 2_000
      while (!ensureStarted && !fastPathStarted && Date.now() < deadline) {
        await Bun.sleep(1)
      }
      expect(ensureStarted).toBe(true)
      expect(fastPathStarted).toBe(false)
      releaseMdm()
      await entrypoint
      await fastPathRan
      expect(parentAtFastPath).toEqual({
        permissions: { deny: ['Read(parent)'] },
      })
      expect(policyAtFastPath).toMatchObject({
        parentSettingsBehavior: 'merge',
        permissions: { deny: ['Read(parent)', 'Bash(admin)'] },
      })
    } finally {
      releaseMdm()
      await entrypoint
      process.argv = originalArgv
      actualMdm.clearMdmSettingsCache()
    }
  })
})
