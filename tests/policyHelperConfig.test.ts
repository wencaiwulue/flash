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

  test('selects platform-specific path rules', () => {
    expect(validatePolicyHelperPath('/opt/policy', 'linux', false)).toBeNull()
    expect(validatePolicyHelperPath('/proc/self/fd/1', 'linux', false)).toContain('kernel')
    expect(validatePolicyHelperPath('C:\\Policy\\run.exe', 'windows', false)).toBeNull()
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
