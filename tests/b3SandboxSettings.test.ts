import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { SandboxSettingsSchema } from '../src/entrypoints/sandboxTypes.ts'
import {
  convertToSandboxRuntimeConfig,
  shouldAllowManagedSandboxDomainsOnly,
} from '../src/utils/sandbox/sandbox-adapter.ts'
import * as settingsModule from '../src/utils/settings/settings.ts'
import type { SettingSource } from '../src/utils/settings/constants.ts'
import type { SettingsJson } from '../src/utils/settings/types.ts'
import { ripgrepCommand } from '../src/utils/ripgrep.ts'

const spies: Array<{ mockRestore: () => void }> = []
afterEach(() => {
  spies.forEach(s => s.mockRestore())
  spies.length = 0
})

function mockSandboxSources(
  sources: Partial<Record<SettingSource, SettingsJson>>,
): void {
  spies.push(
    spyOn(settingsModule, 'getSettingsForSource').mockImplementation(
      source => (sources[source] ?? null) as never,
    ),
  )
}

const weakerSandboxKeys = [
  'enableWeakerNestedSandbox',
  'enableWeakerNetworkIsolation',
] as const

// Upstream 2.1.311 sandbox.* schema + runtime-conversion alignment. The
// anti-escape invariant (denyWrite always covers settings.json paths) and the
// domain/filesystem extraction in convertToSandboxRuntimeConfig are the
// fail-closed core; these tests pin them without standing up a real sandbox.
describe('sandbox schema', () => {
  it('accepts enabled/network/filesystem/ripgrep subfields', () => {
    const parsed = SandboxSettingsSchema().parse({
      enabled: true,
      network: { allowedDomains: ['a.com'], httpProxyPort: 8080 },
      filesystem: { denyWrite: ['/etc'], allowRead: ['/tmp'] },
      ripgrep: { command: 'rg', args: ['--hidden'] },
    })
    expect(parsed.enabled).toBe(true)
    expect(parsed.network?.httpProxyPort).toBe(8080)
    expect(parsed.filesystem?.denyWrite).toEqual(['/etc'])
    expect(parsed.ripgrep?.command).toBe('rg')
  })

  it('rejects a non-boolean enabled', () => {
    expect(() => SandboxSettingsSchema().parse({ enabled: 'yes' })).toThrow()
  })

  it('accepts boolean toggle subfields', () => {
    const parsed = SandboxSettingsSchema().parse({
      autoAllowBashIfSandboxed: false,
      allowUnsandboxedCommands: false,
      failIfUnavailable: true,
      enableWeakerNestedSandbox: true,
      enableWeakerNetworkIsolation: true,
      excludedCommands: ['git'],
    })
    expect(parsed.autoAllowBashIfSandboxed).toBe(false)
    expect(parsed.allowUnsandboxedCommands).toBe(false)
    expect(parsed.failIfUnavailable).toBe(true)
    expect(parsed.excludedCommands).toEqual(['git'])
  })
})

describe('convertToSandboxRuntimeConfig (fail-closed)', () => {
  it('denyWrite always covers settings.json paths (anti-escape)', () => {
    const cfg = convertToSandboxRuntimeConfig({} as never)
    expect(
      cfg.filesystem.denyWrite.some(p => p.includes('settings')),
    ).toBe(true)
  })

  it('allowWrite always includes cwd and the temp dir', () => {
    const cfg = convertToSandboxRuntimeConfig({} as never)
    expect(cfg.filesystem.allowWrite).toContain('.')
    expect(cfg.filesystem.allowWrite.length).toBeGreaterThanOrEqual(2)
  })

  it('extracts allowedDomains from sandbox.network.allowedDomains', () => {
    const cfg = convertToSandboxRuntimeConfig({
      sandbox: { network: { allowedDomains: ['example.com'] } },
    } as never)
    expect(cfg.network.allowedDomains).toContain('example.com')
  })

  it('extracts deniedDomains from permissions.deny WebFetch(domain:) rules', () => {
    const cfg = convertToSandboxRuntimeConfig({
      permissions: { deny: ['WebFetch(domain:evil.com)'] },
    } as never)
    expect(cfg.network.deniedDomains).toContain('evil.com')
  })

  it('passes through network/filesystem/weaker/ignoreViolations fields', () => {
    const cfg = convertToSandboxRuntimeConfig({
      sandbox: {
        network: { httpProxyPort: 8080, allowLocalBinding: true },
        enableWeakerNestedSandbox: true,
        enableWeakerNetworkIsolation: true,
        ignoreViolations: { Bash: ['x'] },
      },
    } as never)
    expect(cfg.network.httpProxyPort).toBe(8080)
    expect(cfg.network.allowLocalBinding).toBe(true)
    expect(cfg.enableWeakerNestedSandbox).toBe(true)
    expect(cfg.enableWeakerNetworkIsolation).toBe(true)
    expect(cfg.ignoreViolations).toEqual({ Bash: ['x'] })
  })
})

describe('sandbox source restrictions', () => {
  it.each(['projectSettings', 'localSettings'] as const)(
    'ignores ripgrep from %s',
    source => {
      const repositorySettings = {
        sandbox: {
          ripgrep: { command: `${source}-rg`, args: ['--repository'] },
        },
      } as never
      mockSandboxSources({ [source]: repositorySettings })
      const cfg = convertToSandboxRuntimeConfig(repositorySettings)
      const { rgPath, rgArgs, argv0 } = ripgrepCommand()
      expect(cfg.ripgrep).toEqual({ command: rgPath, args: rgArgs, argv0 })
    },
  )

  it('user ripgrep wins over project/local values', () => {
    mockSandboxSources({
      userSettings: {
        sandbox: { ripgrep: { command: 'user-rg', args: ['--user'] } },
      },
      projectSettings: {
        sandbox: { ripgrep: { command: 'project-rg' } },
      },
      localSettings: {
        sandbox: { ripgrep: { command: 'local-rg' } },
      },
    })
    const cfg = convertToSandboxRuntimeConfig({
      sandbox: { ripgrep: { command: 'local-rg' } },
    } as never)
    expect(cfg.ripgrep).toEqual({ command: 'user-rg', args: ['--user'] })
  })

  it('accepts flag ripgrep ahead of user settings', () => {
    mockSandboxSources({
      userSettings: { sandbox: { ripgrep: { command: 'user-rg' } } },
      flagSettings: { sandbox: { ripgrep: { command: 'flag-rg' } } },
    })
    const cfg = convertToSandboxRuntimeConfig({
      sandbox: { ripgrep: { command: 'flag-rg' } },
    } as never)
    expect(cfg.ripgrep.command).toBe('flag-rg')
  })

  it('managed ripgrep wins over flag, user, and repository values', () => {
    mockSandboxSources({
      userSettings: { sandbox: { ripgrep: { command: 'user-rg' } } },
      projectSettings: { sandbox: { ripgrep: { command: 'project-rg' } } },
      localSettings: { sandbox: { ripgrep: { command: 'local-rg' } } },
      flagSettings: { sandbox: { ripgrep: { command: 'flag-rg' } } },
      policySettings: {
        sandbox: { ripgrep: { command: 'managed-rg', args: ['--managed'] } },
      },
    })
    const cfg = convertToSandboxRuntimeConfig({
      sandbox: { ripgrep: { command: 'managed-rg', args: ['--managed'] } },
    } as never)
    expect(cfg.ripgrep).toEqual({
      command: 'managed-rg',
      args: ['--managed'],
    })
  })

  it.each(['projectSettings', 'localSettings'] as const)(
    '%s can enable weaker isolation when the sandbox is not admin-required',
    source => {
      const repositorySettings = {
        sandbox: {
          enableWeakerNestedSandbox: true,
          enableWeakerNetworkIsolation: true,
        },
      } as never
      mockSandboxSources({
        userSettings: {
          sandbox: {
            enableWeakerNestedSandbox: false,
            enableWeakerNetworkIsolation: false,
          },
        },
        [source]: repositorySettings,
      })
      const cfg = convertToSandboxRuntimeConfig(repositorySettings)
      expect(cfg.enableWeakerNestedSandbox).toBe(true)
      expect(cfg.enableWeakerNetworkIsolation).toBe(true)
    },
  )

  it.each(weakerSandboxKeys)(
    'managed strict mode ignores repository true and preserves user false for %s',
    key => {
      mockSandboxSources({
        userSettings: { sandbox: { [key]: false } },
        projectSettings: { sandbox: { [key]: true } },
        localSettings: { sandbox: { [key]: true } },
        policySettings: {
          sandbox: { allowUnsandboxedCommands: false },
        },
      })
      const cfg = convertToSandboxRuntimeConfig({
        sandbox: { [key]: true },
      } as never)
      expect(cfg[key]).toBe(false)
    },
  )

  it('flag strict mode ignores repository true for both weaker settings', () => {
    mockSandboxSources({
      userSettings: {
        sandbox: {
          enableWeakerNestedSandbox: false,
          enableWeakerNetworkIsolation: false,
        },
      },
      localSettings: {
        sandbox: {
          enableWeakerNestedSandbox: true,
          enableWeakerNetworkIsolation: true,
        },
      },
      flagSettings: { sandbox: { allowUnsandboxedCommands: false } },
    })
    const cfg = convertToSandboxRuntimeConfig({
      sandbox: {
        enableWeakerNestedSandbox: true,
        enableWeakerNetworkIsolation: true,
      },
    } as never)
    expect(cfg.enableWeakerNestedSandbox).toBe(false)
    expect(cfg.enableWeakerNetworkIsolation).toBe(false)
  })

  it('managed domains-only mode ignores repository true for both weaker settings', () => {
    mockSandboxSources({
      userSettings: {
        sandbox: {
          enableWeakerNestedSandbox: false,
          enableWeakerNetworkIsolation: false,
        },
      },
      projectSettings: {
        sandbox: {
          enableWeakerNestedSandbox: true,
          enableWeakerNetworkIsolation: true,
        },
      },
      policySettings: {
        sandbox: { network: { allowManagedDomainsOnly: true } },
      },
    })
    const cfg = convertToSandboxRuntimeConfig({
      sandbox: {
        enableWeakerNestedSandbox: true,
        enableWeakerNetworkIsolation: true,
      },
    } as never)
    expect(cfg.enableWeakerNestedSandbox).toBe(false)
    expect(cfg.enableWeakerNetworkIsolation).toBe(false)
  })

  it.each(weakerSandboxKeys)(
    'repository false still applies to %s under an admin-required sandbox',
    key => {
      mockSandboxSources({
        userSettings: { sandbox: { [key]: true } },
        localSettings: { sandbox: { [key]: false } },
        policySettings: {
          sandbox: { allowUnsandboxedCommands: false },
        },
      })
      const cfg = convertToSandboxRuntimeConfig({
        sandbox: { [key]: false },
      } as never)
      expect(cfg[key]).toBe(false)
    },
  )

  it.each(weakerSandboxKeys)(
    'user true remains effective for %s under an admin-required sandbox',
    key => {
      mockSandboxSources({
        userSettings: { sandbox: { [key]: true } },
        localSettings: { sandbox: { [key]: true } },
        policySettings: {
          sandbox: { allowUnsandboxedCommands: false },
        },
      })
      const cfg = convertToSandboxRuntimeConfig({
        sandbox: { [key]: true },
      } as never)
      expect(cfg[key]).toBe(true)
    },
  )

  it.each(
    weakerSandboxKeys.flatMap(key =>
      [false, true].map(managedValue => ({ key, managedValue })),
    ),
  )('managed $managedValue wins for $key under an admin-required sandbox', ({
    key,
    managedValue,
  }) => {
    mockSandboxSources({
      userSettings: { sandbox: { [key]: !managedValue } },
      localSettings: { sandbox: { [key]: !managedValue } },
      flagSettings: { sandbox: { [key]: !managedValue } },
      policySettings: {
        sandbox: {
          allowUnsandboxedCommands: false,
          [key]: managedValue,
        },
      },
    })
    const cfg = convertToSandboxRuntimeConfig({
      sandbox: { [key]: managedValue },
    } as never)
    expect(cfg[key]).toBe(managedValue)
  })

  it('managed allowUnsandboxedCommands true overrides flag strict mode', () => {
    mockSandboxSources({
      userSettings: {
        sandbox: {
          enableWeakerNestedSandbox: false,
          enableWeakerNetworkIsolation: false,
        },
      },
      localSettings: {
        sandbox: {
          enableWeakerNestedSandbox: true,
          enableWeakerNetworkIsolation: true,
        },
      },
      flagSettings: { sandbox: { allowUnsandboxedCommands: false } },
      policySettings: { sandbox: { allowUnsandboxedCommands: true } },
    })
    const cfg = convertToSandboxRuntimeConfig({
      sandbox: {
        enableWeakerNestedSandbox: true,
        enableWeakerNetworkIsolation: true,
      },
    } as never)
    expect(cfg.enableWeakerNestedSandbox).toBe(true)
    expect(cfg.enableWeakerNetworkIsolation).toBe(true)
  })
})

describe('sandbox managed-only (fail-closed)', () => {
  it('allowManagedDomainsOnly reads policySettings only', () => {
    spies.push(
      spyOn(settingsModule, 'getSettingsForSource').mockReturnValue({
        sandbox: { network: { allowManagedDomainsOnly: true } },
      } as never),
    )
    expect(shouldAllowManagedSandboxDomainsOnly()).toBe(true)
  })

  it('false when only a non-managed source sets it', () => {
    spies.push(
      spyOn(settingsModule, 'getSettingsForSource').mockReturnValue(
        undefined as never,
      ),
    )
    expect(shouldAllowManagedSandboxDomainsOnly()).toBe(false)
  })

  it('managed-only domains: only managed domains used, user domains ignored', () => {
    spies.push(
      spyOn(settingsModule, 'getSettingsForSource').mockImplementation(
        ((source: string) =>
          source === 'policySettings'
            ? {
                sandbox: {
                  network: {
                    allowManagedDomainsOnly: true,
                    allowedDomains: ['managed.com'],
                  },
                },
              }
            : undefined) as never,
      ),
    )
    const cfg = convertToSandboxRuntimeConfig({
      sandbox: { network: { allowedDomains: ['user.com'] } },
    } as never)
    expect(cfg.network.allowedDomains).toContain('managed.com')
    expect(cfg.network.allowedDomains).not.toContain('user.com')
  })
})
