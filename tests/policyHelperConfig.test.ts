import { describe, expect, test } from 'bun:test'
import {
  parsePolicyHelperEnvelope,
  parsePolicyHelpers,
  parseSingularPolicyHelper,
  validatePolicyHelperPath,
} from '../src/utils/settings/policyHelperConfig.ts'

describe('policyHelper config', () => {
  test('accepts singular defaults and rejects invalid values without throwing', () => {
    expect(parseSingularPolicyHelper({ path: '/opt/policy' })).toMatchObject({
      config: { path: '/opt/policy' },
      diagnostics: [],
    })
    for (const value of [
      '/opt/policy',
      { path: 'relative/policy' },
      { path: '/opt/./policy' },
      { path: '/opt/policy', timeoutMs: 999 },
      { path: '/opt/policy', refreshIntervalMs: 1 },
    ]) {
      const result = parseSingularPolicyHelper(value)
      expect(result.config).toBeNull()
      expect(result.diagnostics.length).toBeGreaterThan(0)
    }
  })

  test('ignores and diagnoses plural-only fields on singular helpers', () => {
    const result = parseSingularPolicyHelper({
      path: '/opt/policy',
      script: 'echo ignored',
      outputBehavior: 'merge',
      onFailure: 'continue',
      retries: 3,
      defaultSettings: { cleanupPeriodDays: 7 },
    })
    expect(result.config).toEqual({ path: '/opt/policy' })
    expect(result.diagnostics.map(diagnostic => diagnostic.path)).toEqual([
      'policyHelper.script',
      'policyHelper.outputBehavior',
      'policyHelper.onFailure',
      'policyHelper.retries',
      'policyHelper.defaultSettings',
    ])
  })

  test('selects platform-specific path rules', () => {
    expect(validatePolicyHelperPath('/opt/policy', 'linux', false)).toBeNull()
    expect(validatePolicyHelperPath('/opt/policy/', 'linux', false)).toContain(
      'normalized',
    )
    expect(validatePolicyHelperPath('/', 'linux', false)).toBeNull()
    expect(validatePolicyHelperPath('/proc/self/fd/1', 'linux', false)).toContain('kernel')
    expect(validatePolicyHelperPath('C:\\Policy\\run.exe', 'windows', false)).toBeNull()
    expect(validatePolicyHelperPath('\\Policy\\run.exe', 'windows', false)).toContain(
      'drive-qualified',
    )
    expect(
      validatePolicyHelperPath('\\\\server\\share\\run.exe', 'windows', false, false),
    ).toBeNull()
    expect(validatePolicyHelperPath('C:\\Policy\\run.ps1', 'windows', false)).toContain('.exe')
    expect(validatePolicyHelperPath('C:\\Policy\\run.ps1', 'windows', true, true)).toBeNull()
    expect(validatePolicyHelperPath('\\\\server\\share\\run.exe', 'windows', true, true)).toContain('remote')
  })

  test('parses per-OS entries and salvages valid static payloads', () => {
    const result = parsePolicyHelpers({
      linux: {
        path: '/opt/policy',
        retries: 99,
        onFailure: 'invalid-value',
        outputBehavior: 'merge',
        defaultSettings: { permissions: { deny: ['Read(.env)'] } },
      },
      windows: { script: 'Write-Output 1' },
      default: { cleanupPeriodDays: 7 },
    })
    expect(result.entries.linux).toMatchObject({
      path: '/opt/policy',
      retries: 5,
      onFailure: 'refuse',
      outputBehavior: 'merge',
    })
    expect(result.entries.windows).toBeUndefined()
    expect(result.defaultPayload?.settings).toEqual({ cleanupPeriodDays: 7 })
    expect(result.diagnostics.some(d => d.path === 'policyHelpers.windows')).toBe(true)
  })

  test('enforces OS interpreters and salvages static settings on mismatch', () => {
    for (const [os, interpreter] of [
      ['windows', 'sh'],
      ['macos', 'pwsh'],
      ['linux', 'pwsh'],
      ['wsl', 'pwsh'],
    ] as const) {
      const result = parsePolicyHelpers({
        [os]: {
          script: 'echo ok',
          interpreter,
          defaultSettings: { permissions: { deny: ['Bash'] } },
        },
      })
      expect(result.entries[os]).toEqual({
        defaultSettings: expect.objectContaining({
          settings: { permissions: { deny: ['Bash'] } },
        }),
      })
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({
          path: `policyHelpers.${os}.interpreter`,
          startupFatal: true,
        }),
      )
    }
    for (const [os, interpreter] of [
      ['windows', 'pwsh'],
      ['macos', 'sh'],
      ['linux', 'sh'],
      ['wsl', 'sh'],
    ] as const) {
      expect(
        parsePolicyHelpers({ [os]: { script: 'echo ok', interpreter } }),
      ).toMatchObject({ entries: { [os]: { interpreter } }, diagnostics: [] })
    }
  })

  test('salvages static settings when a Windows script is not ASCII', () => {
    const result = parsePolicyHelpers({
      windows: {
        script: 'Write-Output 你好',
        interpreter: 'pwsh',
        defaultSettings: { permissions: { deny: ['Bash'] } },
      },
    })
    expect(result.entries.windows).toMatchObject({
      defaultSettings: {
        settings: { permissions: { deny: ['Bash'] } },
      },
    })
    expect(result.entries.windows?.script).toBeUndefined()
    expect(result.entries.windows?.interpreter).toBeUndefined()
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        path: 'policyHelpers.windows.script',
        startupFatal: true,
      }),
    )
  })

  test('diagnoses non-null OS entries with invalid structures', () => {
    for (const value of [[], 'bad', 42, true]) {
      const result = parsePolicyHelpers({ linux: value })
      expect(result.entries.linux).toBeUndefined()
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({
          path: 'policyHelpers.linux',
          startupFatal: true,
        }),
      )
    }
    expect(parsePolicyHelpers({ linux: null }).diagnostics).toEqual([])
    expect(parsePolicyHelpers({ linux: undefined }).diagnostics).toEqual([])
  })

  test('rejects envelope fields in static payloads instead of stripping them', () => {
    const result = parsePolicyHelpers({
      default: {
        cleanupPeriodDays: 7,
        managedSettings: { permissions: { deny: ['Bash'] } },
        claudeMd: 'nested',
        appendSystemPrompt: 'nested',
      },
    })
    expect(result.defaultPayload).toBeUndefined()
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        path: 'policyHelpers.default',
        startupFatal: true,
      }),
    )
  })

  test('refresh evidence names the real scheduler and preserves disabled-timer semantics', async () => {
    const evidence = await Bun.file(
      new URL('../fixtures/upstream-config/env-consumers.json', import.meta.url),
    ).json() as {
      consumers: Record<string, Array<{ file: string; purpose: string }>>
    }
    const runtime = evidence.consumers['policyHelper.refreshIntervalMs']?.find(
      consumer => consumer.file === 'src/utils/settings/policyHelperRuntime.ts',
    )
    expect(runtime?.purpose).toContain('scheduleRefresh()')
    expect(runtime?.purpose).not.toContain('startRefreshTimer()')
    expect(runtime?.purpose).toContain('0 or omission disables the timer')
  })

  test('rejects recursive payloads and validates the complete envelope', () => {
    expect(parsePolicyHelperEnvelope('{"permissions":{"deny":["Bash"]}}')).toMatchObject({
      output: {},
    })
    expect(parsePolicyHelperEnvelope('[]').error?.code).toBe('parse_failed')
    expect(parsePolicyHelperEnvelope('{"managedSettings":[]}').error?.code).toBe('schema_rejected')
    expect(parsePolicyHelperEnvelope(JSON.stringify({
      managedSettings: {
        policyHelper: { path: '/opt/recursive' },
        permissions: { deny: ['Bash'] },
      },
      claudeMd: 'managed instructions',
      appendSystemPrompt: 'extra',
    }))).toMatchObject({
      output: {
        managedSettings: { permissions: { deny: ['Bash'] } },
        claudeMd: 'managed instructions',
        appendSystemPrompt: 'extra',
      },
    })
  })
})
