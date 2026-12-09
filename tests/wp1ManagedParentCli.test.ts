import { afterEach, describe, expect, mock, test } from 'bun:test'

await import('../src/utils/settings/settings.ts')
const actualLog = await import('../src/utils/log.ts')

const exitMock = mock((_code: number) => {
  throw new Error(`process.exit(${_code})`)
})
const stderrWrites: string[] = []
mock.module('../src/utils/log.ts', () => ({
  ...actualLog,
  logError: (error: unknown) => {
    stderrWrites.push(String(error))
  },
}))

const { parseParentManagedSettingsFlag } = await import(
  '../src/mainManagedSettings.ts'
)
const { setParentManagedSettings, getParentManagedSettings } = await import(
  '../src/utils/settings/managedSettingsRuntime.ts'
)

afterEach(() => {
  setParentManagedSettings(undefined)
  stderrWrites.length = 0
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
    expect(stderrWrites.join('\n')).toContain('managed-settings')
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
})
