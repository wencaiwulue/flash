import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import type { PolicyHelperRunResult } from '../src/utils/settings/policyHelperRunner.ts'
import {
  selectPolicyHelper,
  type PolicyHelperBaseDocument,
  type PolicyHelperSource,
} from '../src/utils/settings/policyHelperSelection.ts'
import type { SettingsJson } from '../src/utils/settings/types.ts'
import { runWithParentSnapshot } from '../src/utils/sdkQueryScope.ts'
import { settingsChangeDetector } from '../src/utils/settings/changeDetector.ts'
import * as debug from '../src/utils/debug.ts'

let remoteSettings: Record<string, unknown> | null = null
let mdmReads = 0
let fileReads = 0

const remoteManagedSettingsActual = await import(
  '../src/services/remoteManagedSettings/syncCacheState.ts?actual'
)
const mdmSettingsActual = await import(
  '../src/utils/settings/mdm/settings.ts?actual'
)

mock.module('../src/services/remoteManagedSettings/syncCacheState.ts', () => ({
  ...remoteManagedSettingsActual,
  getRemoteManagedSettingsSyncFromCache: () => remoteSettings,
}))
mock.module('../src/utils/settings/mdm/settings.ts', () => ({
  ...mdmSettingsActual,
  getMdmSettings: () => {
    mdmReads++
    return { settings: {}, errors: [] }
  },
  getHkcuSettings: () => ({ settings: {}, errors: [] }),
}))

const {
  PolicyHelperRefusalError,
  disposePolicyHelper,
  getPolicyHelperDiagnostics,
  getPolicyHelperSnapshot,
  refreshPolicyHelper,
  retirePolicyHelper,
  runPolicyHelperPass,
} = await import('../src/utils/settings/policyHelperRuntime.ts')
const { composePolicySettings, setFileManagedSettingsLoader } = await import(
  '../src/utils/settings/managedSettingsRuntime.ts'
)
const {
  applyConfigEnvironmentVariables,
  resetSettingsEnvironmentForTests,
} = await import('../src/utils/managedEnv.ts')

const originalSetInterval = globalThis.setInterval
const originalClearInterval = globalThis.clearInterval

beforeEach(() => {
  remoteSettings = null
  mdmReads = 0
  fileReads = 0
  setFileManagedSettingsLoader(() => {
    fileReads++
    return { settings: null, errors: [] }
  })
})

afterEach(async () => {
  await disposePolicyHelper()
  globalThis.setInterval = originalSetInterval
  globalThis.clearInterval = originalClearInterval
})

function document(
  source: PolicyHelperSource,
  settings: SettingsJson,
  overrides: Partial<Pick<PolicyHelperBaseDocument, 'verified' | 'approved'>> = {},
): PolicyHelperBaseDocument {
  return {
    source,
    settings,
    verified: true,
    approved: true,
    ...overrides,
  }
}

function fakeRunner(
  run: () => PolicyHelperRunResult | Promise<PolicyHelperRunResult>,
): NonNullable<Parameters<typeof runPolicyHelperPass>[0]['runner']> {
  return async () => run()
}

async function withOwner<T>(
  owner: object,
  parent: SettingsJson | undefined,
  read: () => T | Promise<T>,
): Promise<T> {
  return runWithParentSnapshot(parent, async () => {
    try {
      return await read()
    } finally {
      await disposePolicyHelper()
    }
  }, owner)
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
} {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => {
    resolve = res
  })
  return { promise, resolve }
}

function manualRefreshTick(): () => void | Promise<void> {
  let tick: (() => void | Promise<void>) | undefined
  const timer = { unref: mock(() => {}) } as unknown as ReturnType<typeof setInterval>
  globalThis.setInterval = ((callback: () => void | Promise<void>) => {
    tick = callback
    return timer
  }) as unknown as typeof setInterval
  return () => tick!()
}

async function flushUnhandledRejections(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
  await new Promise(resolve => setTimeout(resolve, 0))
}

describe('policy helper synchronous snapshots', () => {
  test.each([
    { name: 'unverified remote', mode: 'unverified' },
    { name: 'onFailure continue', mode: 'continue' },
    { name: 'successful output without managedSettings', mode: 'no-managed-output' },
  ])('strips recursive helper keys from ordinary policy for $name without mutating the source document', async ({ mode }) => {
    const settings = {
      policyHelpers: {
        linux: { path: '/opt/helper', onFailure: 'continue' },
      },
      policyHelper: { path: '/opt/singular' },
      cleanupPeriodDays: 30,
    } as SettingsJson
    await withOwner({}, undefined, async () => {
      if (mode === 'unverified') remoteSettings = settings
      else {
        setFileManagedSettingsLoader(() => ({ settings, errors: [] }))
      }
      await runPolicyHelperPass({
        document: document(
          mode === 'unverified' ? 'remote' : 'file',
          settings,
          mode === 'unverified' ? { verified: false, approved: false } : {},
        ),
        platform: 'linux',
        runner: fakeRunner(() => mode === 'continue'
          ? { attempts: 1, error: { code: 'exit_nonzero', message: 'failed' } }
          : { attempts: 1, output: {} }),
        schedule: false,
      })

      expect(composePolicySettings().settings).toEqual({ cleanupPeriodDays: 30 })
      expect(settings.policyHelpers).toBeDefined()
      expect(settings.policyHelper).toBeDefined()
    })
    expect(selectPolicyHelper(document('file', settings), 'linux')?.kind).toBe('helper')
  })

  test('publishes replace output without parent merge or remote org pinning', async () => {
    remoteSettings = { forceLoginOrgUUID: 'remote-org', model: 42 }
    await withOwner({}, { permissions: { deny: ['Parent'] } }, async () => {
      await runPolicyHelperPass({
        document: document('file', {
          policyHelper: { path: '/opt/helper' },
        } as SettingsJson),
        platform: 'linux',
        runner: fakeRunner(() => ({
          attempts: 1,
          output: { managedSettings: { permissions: { deny: ['Helper'] } } },
        })),
        schedule: false,
      })

      expect(getPolicyHelperSnapshot()?.output.managedSettings).toEqual({
        permissions: { deny: ['Helper'] },
      })
      expect(composePolicySettings()).toEqual({
        settings: { permissions: { deny: ['Helper'] } },
        errors: [],
      })
      expect(mdmReads).toBe(0)
      expect(fileReads).toBe(0)
    })
  })

  test('uses the pure merge path without merging parent settings', async () => {
    await withOwner({}, { permissions: { deny: ['Parent'] } }, async () => {
      await runPolicyHelperPass({
        document: document('file', {
          policyHelpers: {
            linux: { path: '/opt/helper', outputBehavior: 'merge' },
          },
          permissions: { deny: ['Base'] },
          env: { SHARED: 'base', BASE_ONLY: 'yes' },
        } as SettingsJson),
        platform: 'linux',
        runner: fakeRunner(() => ({
          attempts: 1,
          output: {
            managedSettings: {
              permissions: { deny: ['Helper'] },
              env: { SHARED: 'helper' },
            },
          },
        })),
        schedule: false,
      })

      expect(composePolicySettings().settings).toEqual({
        permissions: { deny: ['Helper', 'Base'] },
        env: { SHARED: 'helper', BASE_ONLY: 'yes' },
      })
    })
  })

  test('serves a static default and surfaces remote status-only diagnostics', async () => {
    await withOwner({}, undefined, async () => {
      await runPolicyHelperPass({
        document: document('remote', {
          policyHelpers: {
            linux: 42,
            default: { cleanupPeriodDays: 10 },
          },
        } as unknown as SettingsJson),
        platform: 'linux',
        runner: fakeRunner(() => {
          throw new Error('static default must not execute a helper')
        }),
        schedule: false,
      })

      expect(getPolicyHelperSnapshot()?.serving).toBe('default')
      const composed = composePolicySettings()
      expect(composed.settings).toEqual({ cleanupPeriodDays: 10 })
      expect(composed.errors).toContainEqual({
        path: 'policyHelpers.linux',
        message: 'expected an OS entry object',
        severity: 'warning',
        statusOnly: true,
      })
    })
  })

  test('shares the remote static approval guard with later remote decisions', async () => {
    const settings = {
      policyHelpers: {
        default: {
          hooks: {
            PreToolUse: [{
              matcher: 'Bash',
              hooks: [{ type: 'command', command: 'printf approved-only' }],
            }],
          },
        },
      },
    } as SettingsJson
    await withOwner({}, undefined, async () => {
      const pass = (approved: boolean) => runPolicyHelperPass({
        document: document('remote', settings, { verified: true, approved }),
        platform: 'linux',
        runner: fakeRunner(() => {
          throw new Error('static default must not execute a helper')
        }),
        schedule: false,
      })

      await pass(false)
      expect(getPolicyHelperSnapshot()).toBeUndefined()
      expect(composePolicySettings().settings?.hooks).toBeUndefined()

      await pass(true)
      expect(getPolicyHelperSnapshot()?.serving).toBe('default')
      expect(composePolicySettings().settings?.hooks).toEqual(
        settings.policyHelpers?.default?.hooks,
      )
    })
  })

  test('retires a published snapshot synchronously', async () => {
    await withOwner({}, undefined, async () => {
      await runPolicyHelperPass({
        document: document('file', {
          policyHelpers: { default: { cleanupPeriodDays: 10 } },
        } as SettingsJson),
        platform: 'linux',
        schedule: false,
      })
      expect(getPolicyHelperSnapshot()).toBeDefined()

      retirePolicyHelper('configuration removed')

      expect(getPolicyHelperSnapshot()).toBeUndefined()
      expect(getPolicyHelperDiagnostics()).toEqual({
        state: 'none',
        applied: 'none',
        warnings: [],
      })
    })
  })
})

describe('policy helper onFailure continue', () => {
  test.each([
    { source: 'file' as const, outputBehavior: undefined, name: 'local replace' },
    { source: 'remote' as const, outputBehavior: undefined, name: 'remote replace' },
    { source: 'file' as const, outputBehavior: 'merge' as const, name: 'local merge' },
    { source: 'remote' as const, outputBehavior: 'merge' as const, name: 'remote merge' },
  ])('serves only the delivery document for $name, notices status, and refreshes or retires normally', async ({ source, outputBehavior }) => {
    const settings = {
      policyHelpers: {
        linux: { path: '/opt/helper', onFailure: 'continue', outputBehavior },
      },
      cleanupPeriodDays: 30,
      parentSettingsBehavior: 'merge',
      permissions: { deny: ['Base'] },
    } as SettingsJson
    await withOwner({}, { permissions: { deny: ['Parent'] } }, async () => {
      if (source === 'remote') remoteSettings = settings
      else setFileManagedSettingsLoader(() => ({ settings, errors: [] }))
      let fail = true
      await runPolicyHelperPass({
        document: document(source, settings),
        platform: 'linux',
        runner: fakeRunner(() => fail
          ? { attempts: 1, error: { code: 'exit_nonzero', message: 'failed' } }
          : {
              attempts: 1,
              output: { managedSettings: { permissions: { deny: ['Helper'] } } },
            }),
        schedule: false,
      })

      const expectedBase = {
        cleanupPeriodDays: 30,
        parentSettingsBehavior: 'merge',
        permissions: { deny: ['Base'] },
      }
      expect(composePolicySettings().settings).toEqual(expectedBase)
      expect(getPolicyHelperSnapshot()?.serving).toBe('base')
      expect(getPolicyHelperDiagnostics()).toMatchObject({
        state: 'exit_nonzero',
        applied: 'base',
        entry: { key: 'linux', path: '/opt/helper' },
      })
      expect(getPolicyHelperDiagnostics().warnings).toContainEqual(
        expect.objectContaining({
          message: expect.stringContaining('onFailure "continue"'),
          statusOnly: true,
        }),
      )

      fail = false
      await refreshPolicyHelper()
      expect(getPolicyHelperSnapshot()?.serving).toBe('helper')
      expect(composePolicySettings().settings).toEqual(
        outputBehavior === 'merge'
          ? { ...expectedBase, permissions: { deny: ['Helper', 'Base'] } }
          : { permissions: { deny: ['Helper'] } },
      )

      retirePolicyHelper('test retire')
      expect(getPolicyHelperSnapshot()).toBeUndefined()
      expect(getPolicyHelperDiagnostics().applied).toBe('none')
    })
  })
})

describe('policy helper refresh', () => {
  test('reapplies, removes, and restores policy env through the host change callback across helper/static transitions', async () => {
    const sharedKey = 'WP1C_REFRESH_ENV_SHARED'
    const removedKey = 'WP1C_REFRESH_ENV_REMOVED'
    const previousShared = process.env[sharedKey]
    const previousRemoved = process.env[removedKey]
    process.env[sharedKey] = 'launch-shared'
    process.env[removedKey] = 'launch-removed'
    try {
      await withOwner({}, undefined, async () => {
        let phase = 'helper'
        const options = {
          document: document('file', {
            policyHelpers: {
              linux: {
                path: '/opt/helper',
                defaultSettings: {
                  env: { [sharedKey]: 'static', [removedKey]: 'static-only' },
                },
              },
            },
          } as SettingsJson),
          platform: 'linux' as const,
          runner: fakeRunner(() => phase === 'helper'
            ? {
                attempts: 1,
                output: {
                  managedSettings: {
                    env: { [sharedKey]: 'before', [removedKey]: 'helper-only' },
                  },
                },
              }
            : phase === 'fallback'
              ? { attempts: 1, error: { code: 'exit_nonzero', message: 'failed' } }
              : {
                  attempts: 1,
                  output: { managedSettings: { env: { [sharedKey]: 'after' } } },
                }),
          schedule: false,
          onChange: applyConfigEnvironmentVariables,
        }
        await runPolicyHelperPass(options)
        applyConfigEnvironmentVariables()
        expect(process.env[sharedKey]).toBe('before')
        expect(process.env[removedKey]).toBe('helper-only')

        phase = 'fallback'
        await refreshPolicyHelper()
        expect(process.env[sharedKey]).toBe('static')
        expect(process.env[removedKey]).toBe('static-only')

        phase = 'recovered'
        await refreshPolicyHelper()
        expect(process.env[sharedKey]).toBe('after')
        expect(process.env[removedKey]).toBe('launch-removed')
      })
    } finally {
      resetSettingsEnvironmentForTests()
      if (previousShared === undefined) delete process.env[sharedKey]
      else process.env[sharedKey] = previousShared
      if (previousRemoved === undefined) delete process.env[removedKey]
      else process.env[removedKey] = previousRemoved
    }
  })

  test('keeps the last good output on failure and replaces it on recovery', async () => {
    await withOwner({}, undefined, async () => {
      let fail = false
      let cleanupPeriodDays = 7
      const options = {
        document: document('file', {
          policyHelper: {
            path: '/opt/helper',
            refreshIntervalMs: 60000,
          },
        } as SettingsJson),
        platform: 'linux' as const,
        runner: fakeRunner(() =>
          fail
            ? {
                attempts: 1,
                error: { code: 'exit_nonzero' as const, message: 'failed' },
              }
            : {
                attempts: 1,
                output: { managedSettings: { cleanupPeriodDays } },
              },
        ),
        schedule: false,
      }
      await runPolicyHelperPass(options)

      fail = true
      await refreshPolicyHelper()
      expect(getPolicyHelperSnapshot()?.output.managedSettings).toEqual({
        cleanupPeriodDays: 7,
      })
      expect(getPolicyHelperSnapshot()?.lastFailure).toEqual({
        code: 'exit_nonzero',
        message: 'failed',
      })
      expect(getPolicyHelperDiagnostics().state).toBe('exit_nonzero')

      fail = false
      cleanupPeriodDays = 9
      await refreshPolicyHelper()
      expect(getPolicyHelperSnapshot()?.output.managedSettings).toEqual({
        cleanupPeriodDays: 9,
      })
      expect(getPolicyHelperSnapshot()?.lastFailure).toBeUndefined()
      expect(getPolicyHelperDiagnostics().state).toBe('ok')
    })
  })

  test('switches to static fallback on refresh failure and recovers to helper output', async () => {
    await withOwner({}, undefined, async () => {
      let fail = false
      const options = {
        document: document('file', {
          policyHelpers: {
            linux: {
              path: '/opt/helper',
              refreshIntervalMs: 60000,
              defaultSettings: { cleanupPeriodDays: 30 },
            },
          },
        } as SettingsJson),
        platform: 'linux' as const,
        runner: fakeRunner(() =>
          fail
            ? {
                attempts: 1,
                error: { code: 'timed_out' as const, message: 'timeout' },
              }
            : {
                attempts: 1,
                output: { managedSettings: { cleanupPeriodDays: 7 } },
              },
        ),
        schedule: false,
      }
      await runPolicyHelperPass(options)

      fail = true
      await refreshPolicyHelper()
      expect(getPolicyHelperSnapshot()).toMatchObject({
        serving: 'default',
        output: { managedSettings: { cleanupPeriodDays: 30 } },
        lastFailure: { code: 'timed_out', message: 'timeout' },
      })

      await refreshPolicyHelper()
      expect(getPolicyHelperSnapshot()).toMatchObject({
        serving: 'default',
        output: { managedSettings: { cleanupPeriodDays: 30 } },
        lastFailure: { code: 'timed_out' },
      })

      fail = false
      await refreshPolicyHelper()
      expect(getPolicyHelperSnapshot()).toMatchObject({
        serving: 'helper',
        output: { managedSettings: { cleanupPeriodDays: 7 } },
      })
      expect(getPolicyHelperSnapshot()?.lastFailure).toBeUndefined()
    })
  })

  test('uses a static fallback for an initial plural helper failure', async () => {
    await withOwner({}, undefined, async () => {
      await runPolicyHelperPass({
        document: document('file', {
          policyHelpers: {
            linux: {
              path: '/opt/helper',
              defaultSettings: { cleanupPeriodDays: 30 },
            },
          },
        } as SettingsJson),
        platform: 'linux',
        runner: fakeRunner(() => ({
          attempts: 1,
          error: { code: 'exit_nonzero', message: 'failed' },
        })),
        schedule: false,
      })

      expect(getPolicyHelperSnapshot()).toMatchObject({
        serving: 'default',
        output: { managedSettings: { cleanupPeriodDays: 30 } },
        lastFailure: { code: 'exit_nonzero', message: 'failed' },
      })
      expect(getPolicyHelperDiagnostics()).toMatchObject({
        state: 'exit_nonzero',
        applied: 'fallback',
      })
    })
  })

  test('single-flights overlapping refreshes', async () => {
    await withOwner({}, undefined, async () => {
      const pending = deferred<PolicyHelperRunResult>()
      let calls = 0
      await runPolicyHelperPass({
        document: document('file', {
          policyHelper: { path: '/opt/helper' },
        } as SettingsJson),
        platform: 'linux',
        runner: fakeRunner(() => {
          calls++
          if (calls === 1) {
            return {
              attempts: 1,
              output: { managedSettings: { cleanupPeriodDays: 7 } },
            }
          }
          return pending.promise
        }),
        schedule: false,
      })

      const first = refreshPolicyHelper()
      const second = refreshPolicyHelper()
      await second
      expect(calls).toBe(2)

      pending.resolve({
        attempts: 1,
        output: { managedSettings: { cleanupPeriodDays: 9 } },
      })
      await first
      expect(getPolicyHelperSnapshot()?.output.managedSettings).toEqual({
        cleanupPeriodDays: 9,
      })
    })
  })
})

describe('policy helper diagnostics', () => {
  test('refuses a singular helper when plural startup-fatal config has no static fallback', async () => {
    await withOwner({}, undefined, async () => {
      let runs = 0
      const execution = runPolicyHelperPass({
        document: document('file', {
          policyHelpers: { linux: 42 },
          policyHelper: { path: '/opt/singular' },
        } as unknown as SettingsJson),
        platform: 'linux',
        runner: fakeRunner(() => {
          runs++
          return {
            attempts: 1,
            output: { managedSettings: { cleanupPeriodDays: 99 } },
          }
        }),
        schedule: false,
      })

      await expect(execution).rejects.toEqual(expect.objectContaining({
        name: 'PolicyHelperRefusalError',
        code: 'startup_fatal',
        message: 'expected an OS entry object',
      }))
      expect(runs).toBe(0)
      expect(getPolicyHelperSnapshot()).toBeUndefined()
      expect(composePolicySettings().settings).toBeNull()
      expect(getPolicyHelperDiagnostics()).toEqual({
        state: 'refuse_pending',
        applied: 'none',
        source: 'file',
        entry: {
          key: 'policyHelper',
          path: '/opt/singular',
          script: undefined,
        },
        warnings: [{
          path: 'policyHelpers.linux',
          message: 'expected an OS entry object',
          startupFatal: true,
        }],
      })
    })
  })

  test('preserves the static fallback exception for startup-fatal helper selections', async () => {
    await withOwner({}, undefined, async () => {
      await runPolicyHelperPass({
        document: document('file', {
          policyHelpers: {
            macos: 42,
            linux: {
              path: '/opt/helper',
              defaultSettings: { cleanupPeriodDays: 30 },
            },
          },
        } as unknown as SettingsJson),
        platform: 'linux',
        runner: fakeRunner(() => ({
          attempts: 1,
          error: { code: 'exit_nonzero', message: 'failed' },
        })),
        schedule: false,
      })

      expect(getPolicyHelperSnapshot()).toMatchObject({
        serving: 'default',
        output: { managedSettings: { cleanupPeriodDays: 30 } },
        lastFailure: { code: 'exit_nonzero', message: 'failed' },
      })
    })
  })

  test('rejects local startup-fatal invalid selection and clears diagnostics on null selection', async () => {
    await withOwner({}, undefined, async () => {
      let runs = 0
      const invalid = runPolicyHelperPass({
        document: document('file', {
          policyHelpers: { linux: 42 },
        } as unknown as SettingsJson),
        platform: 'linux',
        runner: fakeRunner(() => {
          runs++
          return { attempts: 1, output: {} }
        }),
        schedule: false,
      })

      await expect(invalid).rejects.toEqual(expect.objectContaining({
        name: 'PolicyHelperRefusalError',
        code: 'startup_fatal',
      }))
      expect(runs).toBe(0)
      expect(getPolicyHelperDiagnostics()).toEqual({
        state: 'refuse_pending',
        applied: 'none',
        source: 'file',
        warnings: [{
          path: 'policyHelpers.linux',
          message: 'expected an OS entry object',
          startupFatal: true,
        }],
      })

      await runPolicyHelperPass({
        document: document('file', {}),
        platform: 'linux',
        schedule: false,
      })
      expect(getPolicyHelperDiagnostics()).toEqual({
        state: 'none',
        applied: 'none',
        warnings: [],
      })
    })
  })

  test('does not execute an unverified remote helper and records both warnings', async () => {
    await withOwner({}, undefined, async () => {
      let runs = 0
      await runPolicyHelperPass({
        document: document('remote', {
          policyHelpers: { linux: { path: '/opt/helper' } },
        } as SettingsJson, { verified: false, approved: false }),
        platform: 'linux',
        runner: fakeRunner(() => {
          runs++
          return { attempts: 1, output: {} }
        }),
        schedule: false,
      })

      expect(runs).toBe(0)
      expect(getPolicyHelperSnapshot()).toBeUndefined()
      expect(getPolicyHelperDiagnostics()).toEqual({
        state: 'unverified',
        applied: 'none',
        source: 'remote',
        entry: { key: 'linux', path: '/opt/helper', script: undefined },
        warnings: [
          expect.objectContaining({ message: expect.stringContaining('unverified') }),
          expect.objectContaining({ message: expect.stringContaining('consent_missing') }),
        ],
      })
    })
  })

  test('always refuses singular helper failures', async () => {
    await withOwner({}, undefined, async () => {
      const execution = runPolicyHelperPass({
        document: document('file', {
          policyHelper: { path: '/opt/helper' },
        } as SettingsJson),
        platform: 'linux',
        runner: fakeRunner(() => ({
          attempts: 1,
          error: { code: 'parse_failed', message: 'bad output' },
        })),
        schedule: false,
      })

      await expect(execution).rejects.toEqual(expect.objectContaining({
        name: 'PolicyHelperRefusalError',
        code: 'parse_failed',
      }))
      expect(getPolicyHelperDiagnostics()).toMatchObject({
        state: 'parse_failed',
        applied: 'none',
      })
    })
  })
})

describe('policy helper immutable snapshots', () => {
  test('clones source settings, helper output, and static fallback at publication', async () => {
    const settings = {
      policyHelpers: {
        linux: {
          path: '/opt/helper',
          outputBehavior: 'merge',
          defaultSettings: { cleanupPeriodDays: 30 },
        },
      },
      permissions: { deny: ['Base'] },
    }
    const sourceDocument = document('file', settings as SettingsJson)
    const output = {
      managedSettings: { permissions: { deny: ['Helper'] } },
    }
    await withOwner({}, undefined, async () => {
      await runPolicyHelperPass({
        document: sourceDocument,
        platform: 'linux',
        runner: fakeRunner(() => ({ attempts: 1, output })),
        schedule: false,
      })

      settings.policyHelpers.linux.path = '/opt/tampered'
      settings.policyHelpers.linux.defaultSettings.cleanupPeriodDays = 99
      settings.permissions.deny.push('LateBase')
      output.managedSettings.permissions.deny.push('LateHelper')

      expect(composePolicySettings().settings).toEqual({
        permissions: { deny: ['Helper', 'Base'] },
      })
      expect(getPolicyHelperSnapshot()).toMatchObject({
        config: { path: '/opt/helper' },
        baseSettings: { permissions: { deny: ['Base'] } },
        output: { managedSettings: { permissions: { deny: ['Helper'] } } },
        fallback: { settings: { cleanupPeriodDays: 30 } },
      })
    })
  })

  test('deep-freezes published config, settings, output, fallback, and warnings', async () => {
    await withOwner({}, undefined, async () => {
      await runPolicyHelperPass({
        document: document('file', {
          policyHelpers: {
            macos: 42,
            linux: {
              path: '/opt/helper',
              outputBehavior: 'merge',
              defaultSettings: { cleanupPeriodDays: 30 },
            },
          },
          permissions: { deny: ['Base'] },
        } as unknown as SettingsJson),
        platform: 'linux',
        runner: fakeRunner(() => ({
          attempts: 1,
          output: { managedSettings: { permissions: { deny: ['Helper'] } } },
        })),
        schedule: false,
      })

      const snapshot = getPolicyHelperSnapshot()!
      expect(Object.isFrozen(snapshot)).toBe(true)
      expect(Object.isFrozen(snapshot.config)).toBe(true)
      expect(Object.isFrozen(snapshot.baseSettings.permissions)).toBe(true)
      expect(Object.isFrozen(snapshot.output.managedSettings)).toBe(true)
      expect(Object.isFrozen(snapshot.fallback)).toBe(true)
      expect(Object.isFrozen(snapshot.warnings)).toBe(true)
      expect(Object.isFrozen(snapshot.warnings[0])).toBe(true)

      expect(() => {
        snapshot.config!.path = '/opt/tampered'
      }).toThrow(TypeError)
      expect(() => {
        ;(snapshot.baseSettings.permissions as { deny: string[] }).deny.push('LateBase')
      }).toThrow(TypeError)
      expect(() => {
        ;(snapshot.output.managedSettings!.permissions as { deny: string[] }).deny.push('LateHelper')
      }).toThrow(TypeError)
      expect(() => {
        snapshot.fallback!.settings.cleanupPeriodDays = 99
      }).toThrow(TypeError)
      expect(() => {
        snapshot.warnings[0]!.message = 'tampered warning'
      }).toThrow(TypeError)

      expect(composePolicySettings()).toEqual({
        settings: { permissions: { deny: ['Helper', 'Base'] } },
        errors: [{
          path: 'policyHelpers.macos',
          message: 'expected an OS entry object',
          startupFatal: true,
        }],
      })
    })
  })

  test('refresh uses the frozen publication config and base settings', async () => {
    const settings = {
      policyHelpers: {
        linux: { path: '/opt/helper', outputBehavior: 'merge' },
      },
      permissions: { deny: ['Base'] },
    }
    const sourceDocument = document('file', settings as SettingsJson)
    const configs: unknown[] = []
    await withOwner({}, undefined, async () => {
      let calls = 0
      await runPolicyHelperPass({
        document: sourceDocument,
        platform: 'linux',
        runner: async config => {
          configs.push(config)
          calls++
          return {
            attempts: 1,
            output: {
              managedSettings: {
                permissions: { deny: [calls === 1 ? 'Initial' : 'Refresh'] },
              },
            },
          }
        },
        schedule: false,
      })
      const publishedConfig = getPolicyHelperSnapshot()!.config

      settings.policyHelpers.linux.path = '/opt/tampered'
      settings.permissions.deny.push('LateBase')
      await refreshPolicyHelper()

      expect(configs).toHaveLength(2)
      expect(configs[1]).toBe(publishedConfig)
      expect(Object.isFrozen(configs[1])).toBe(true)
      expect(configs[1]).toMatchObject({ path: '/opt/helper' })
      expect(composePolicySettings().settings).toEqual({
        permissions: { deny: ['Refresh', 'Base'] },
      })
    })
  })

  test('isolates owners that share a mutable source document', async () => {
    const a = {}
    const b = {}
    const settings = {
      policyHelpers: {
        linux: { path: '/opt/helper', outputBehavior: 'merge' },
      },
      permissions: { deny: ['Base'] },
    }
    const sharedDocument = document('file', settings as SettingsJson)
    const options = (deny: string) => ({
      document: sharedDocument,
      platform: 'linux' as const,
      runner: fakeRunner(() => ({
        attempts: 1,
        output: { managedSettings: { permissions: { deny: [deny] } } },
      })),
      schedule: false,
    })
    await runWithParentSnapshot(undefined, () => runPolicyHelperPass(options('A'), a), a)
    await runWithParentSnapshot(undefined, () => runPolicyHelperPass(options('B'), b), b)

    settings.policyHelpers.linux.path = '/opt/tampered'
    settings.permissions.deny.push('LateBase')

    await runWithParentSnapshot(undefined, async () => {
      expect(composePolicySettings().settings).toEqual({
        permissions: { deny: ['A', 'Base'] },
      })
      expect(getPolicyHelperSnapshot()?.config?.path).toBe('/opt/helper')
      await disposePolicyHelper()
    }, a)
    await runWithParentSnapshot(undefined, async () => {
      expect(composePolicySettings().settings).toEqual({
        permissions: { deny: ['B', 'Base'] },
      })
      expect(getPolicyHelperSnapshot()?.config?.path).toBe('/opt/helper')
      await disposePolicyHelper()
    }, b)
  })
})

describe('policy helper scheduling and cleanup', () => {
  test('uses an unref manual refresh timer and clears it on dispose', async () => {
    const owner = {}
    let tick: (() => Promise<void>) | undefined
    let intervalMs: number | undefined
    let clears = 0
    const unref = mock(() => {})
    const timer = { unref } as unknown as ReturnType<typeof setInterval>
    globalThis.setInterval = ((callback: () => Promise<void>, ms: number) => {
      tick = callback
      intervalMs = ms
      return timer
    }) as unknown as typeof setInterval
    globalThis.clearInterval = ((value: ReturnType<typeof setInterval>) => {
      expect(value).toBe(timer)
      clears++
    }) as unknown as typeof clearInterval

    await runWithParentSnapshot(undefined, async () => {
      let calls = 0
      await runPolicyHelperPass({
        document: document('file', {
          policyHelper: {
            path: '/opt/helper',
            refreshIntervalMs: 60000,
          },
        } as SettingsJson),
        platform: 'linux',
        runner: fakeRunner(() => ({
          attempts: 1,
          output: { managedSettings: { cleanupPeriodDays: ++calls } },
        })),
      })

      expect(intervalMs).toBe(60000)
      expect(unref).toHaveBeenCalledTimes(1)
      await tick!()
      expect(calls).toBe(2)
      await disposePolicyHelper()
      expect(clears).toBe(1)

      await tick!()
      expect(calls).toBe(2)
    }, owner)
  })

  test('drops a late result after dispose instead of recreating the scope', async () => {
    await withOwner({}, undefined, async () => {
      const pendingResult = deferred<PolicyHelperRunResult>()
      const pending = runPolicyHelperPass({
        document: document('file', {
          policyHelper: { path: '/opt/helper' },
        } as SettingsJson),
        platform: 'linux',
        runner: fakeRunner(() => pendingResult.promise),
        schedule: false,
      })

      await disposePolicyHelper()
      pendingResult.resolve({
        attempts: 1,
        output: { managedSettings: { cleanupPeriodDays: 99 } },
      })

      await expect(pending).rejects.toEqual(expect.objectContaining({
        name: 'PolicyHelperRefusalError',
        code: 'aborted',
        message: expect.stringContaining('cancelled'),
      }))
      expect(getPolicyHelperSnapshot()).toBeUndefined()
      expect(getPolicyHelperDiagnostics().applied).toBe('none')
    })
  })

  test('aborts a late refresh result without publishing it', async () => {
    await withOwner({}, undefined, async () => {
      const pendingResult = deferred<PolicyHelperRunResult>()
      let calls = 0
      await runPolicyHelperPass({
        document: document('file', {
          policyHelper: { path: '/opt/helper' },
        } as SettingsJson),
        platform: 'linux',
        runner: fakeRunner(() => {
          calls++
          if (calls === 1) {
            return {
              attempts: 1,
              output: { managedSettings: { cleanupPeriodDays: 7 } },
            }
          }
          return pendingResult.promise
        }),
        schedule: false,
      })
      const pending = refreshPolicyHelper()

      await disposePolicyHelper()
      pendingResult.resolve({
        attempts: 1,
        output: { managedSettings: { cleanupPeriodDays: 99 } },
      })

      await expect(pending).rejects.toBeInstanceOf(PolicyHelperRefusalError)
      expect(getPolicyHelperSnapshot()).toBeUndefined()
    })
  })

  for (const invalidate of ['dispose', 'retire', 'new pass'] as const) {
    test(`consumes a scheduled refresh cancelled by ${invalidate}`, async () => {
      const tick = manualRefreshTick()
      const pendingResult = deferred<PolicyHelperRunResult>()
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => unhandled.push(reason)
      process.on('unhandledRejection', onUnhandled)
      try {
        await withOwner({}, undefined, async () => {
          let calls = 0
          await runPolicyHelperPass({
            document: document('file', {
              policyHelper: {
                path: '/opt/helper',
                refreshIntervalMs: 60000,
              },
            } as SettingsJson),
            platform: 'linux',
            runner: fakeRunner(() => {
              calls++
              if (calls === 1) {
                return {
                  attempts: 1,
                  output: { managedSettings: { cleanupPeriodDays: 7 } },
                }
              }
              return pendingResult.promise
            }),
          })

          tick()
          expect(calls).toBe(2)
          if (invalidate === 'dispose') {
            await disposePolicyHelper()
          } else if (invalidate === 'retire') {
            retirePolicyHelper('test retirement')
          } else {
            await runPolicyHelperPass({
              document: document('file', {}),
              platform: 'linux',
              schedule: false,
            })
          }
          pendingResult.resolve({
            attempts: 1,
            output: { managedSettings: { cleanupPeriodDays: 99 } },
          })
          await flushUnhandledRejections()

          expect(unhandled).toEqual([])
          expect(getPolicyHelperSnapshot()).toBeUndefined()
        })
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    })
  }

  test('turns scheduled runner exceptions into diagnostics and preserves policy', async () => {
    const tick = manualRefreshTick()
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      await withOwner({}, undefined, async () => {
        let calls = 0
        await runPolicyHelperPass({
          document: document('file', {
            policyHelper: {
              path: '/opt/helper',
              refreshIntervalMs: 60000,
            },
          } as SettingsJson),
          platform: 'linux',
          runner: fakeRunner(() => {
            calls++
            if (calls > 1) throw new Error('scheduled runner failure')
            return {
              attempts: 1,
              output: { managedSettings: { cleanupPeriodDays: 7 } },
            }
          }),
        })

        tick()
        await flushUnhandledRejections()

        expect(unhandled).toEqual([])
        expect(getPolicyHelperSnapshot()).toMatchObject({
          output: { managedSettings: { cleanupPeriodDays: 7 } },
          lastFailure: {
            code: 'exit_nonzero',
            message: 'scheduled runner failure',
          },
        })
        expect(getPolicyHelperDiagnostics().state).toBe('exit_nonzero')
      })
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  test.each(
    ['success', 'fallback', 'scheduled failure'].flatMap(mode =>
      [0, 1].map(failingIndex => ({ mode, failingIndex })),
    ),
  )('separates $mode helper diagnostics from listener $failingIndex notification failures', async ({ mode, failingIndex }) => {
    const tick = manualRefreshTick()
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    const debugSpy = spyOn(debug, 'logForDebugging').mockImplementation(() => {})
    process.on('unhandledRejection', onUnhandled)
    const releases: Array<() => void> = []
    try {
      await withOwner({}, undefined, async () => {
        let armed = false
        let notifications = 0
        const listenerCalls: number[] = []
        for (let index = 0; index < 3; index++) {
          releases.push(settingsChangeDetector.subscribe(source => {
            if (!armed || source !== 'policySettings') return
            listenerCalls.push(index)
            if (index === failingIndex) {
              throw new Error(`refresh-listener-${mode}-${failingIndex}`)
            }
          }))
        }
        let calls = 0
        await runPolicyHelperPass({
          document: document('file', {
            policyHelpers: {
              linux: {
                path: '/opt/helper',
                refreshIntervalMs: 60000,
                defaultSettings: { cleanupPeriodDays: 30 },
              },
            },
          } as SettingsJson),
          platform: 'linux',
          runner: fakeRunner(() => {
            calls++
            if (calls === 1) {
              return {
                attempts: 1,
                output: { managedSettings: { cleanupPeriodDays: 7 } },
              }
            }
            if (mode === 'success') {
              return {
                attempts: 1,
                output: { managedSettings: { cleanupPeriodDays: 9 } },
              }
            }
            if (mode === 'fallback') {
              return {
                attempts: 1,
                error: { code: 'timed_out', message: 'helper unavailable' },
              }
            }
            throw new Error('scheduled runner failure')
          }),
          onChange: () => {
            notifications++
            settingsChangeDetector.notifyChange('policySettings')
          },
        })

        armed = true
        tick()
        await flushUnhandledRejections()

        expect(unhandled).toEqual([])
        expect(notifications).toBe(1)
        expect(listenerCalls).toEqual(
          Array.from({ length: failingIndex + 1 }, (_, index) => index),
        )
        if (mode === 'success') {
          expect(getPolicyHelperSnapshot()).toMatchObject({
            output: { managedSettings: { cleanupPeriodDays: 9 } },
          })
          expect(getPolicyHelperSnapshot()?.lastFailure).toBeUndefined()
          expect(getPolicyHelperDiagnostics().state).toBe('ok')
        } else if (mode === 'fallback') {
          expect(getPolicyHelperSnapshot()).toMatchObject({
            serving: 'default',
            output: { managedSettings: { cleanupPeriodDays: 30 } },
            lastFailure: { code: 'timed_out', message: 'helper unavailable' },
          })
        } else {
          expect(getPolicyHelperSnapshot()).toMatchObject({
            output: { managedSettings: { cleanupPeriodDays: 7 } },
            lastFailure: {
              code: 'exit_nonzero',
              message: 'scheduled runner failure',
            },
          })
        }
        expect(debugSpy.mock.calls.some(call =>
          String(call[0]).includes('Policy helper change notification failed') &&
          String(call[0]).includes(`refresh-listener-${mode}-${failingIndex}`),
        )).toBe(true)
      })
    } finally {
      for (const release of releases) release()
      process.off('unhandledRejection', onUnhandled)
      debugSpy.mockRestore()
    }
  })

  test('isolates host and concurrent owner snapshots', async () => {
    const a = {}
    const b = {}
    const options = (path: string, deny: string) => ({
      document: document('file', {
        policyHelper: { path },
      } as SettingsJson),
      platform: 'linux' as const,
      runner: fakeRunner(() => ({
        attempts: 1,
        output: { managedSettings: { permissions: { deny: [deny] } } },
      })),
      schedule: false,
    })

    await runWithParentSnapshot(undefined, () => runPolicyHelperPass(options('/opt/a', 'A'), a), a)
    await runWithParentSnapshot(undefined, () => runPolicyHelperPass(options('/opt/b', 'B'), b), b)

    expect(getPolicyHelperSnapshot()).toBeUndefined()
    await runWithParentSnapshot(undefined, async () => {
      expect(getPolicyHelperSnapshot()?.output.managedSettings).toEqual({
        permissions: { deny: ['A'] },
      })
      await disposePolicyHelper()
    }, a)
    await runWithParentSnapshot(undefined, async () => {
      expect(getPolicyHelperSnapshot()?.output.managedSettings).toEqual({
        permissions: { deny: ['B'] },
      })
      await disposePolicyHelper()
    }, b)
  })
})
