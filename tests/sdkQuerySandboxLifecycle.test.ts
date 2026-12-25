import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { SandboxManager as BaseSandboxManager } from '@anthropic-ai/sandbox-runtime'
import axios from 'axios'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SettingsJson } from '../src/utils/settings/types.ts'
import { createMockAnthropic } from './integration/support/mock-anthropic.ts'

Object.assign(globalThis, {
  MACRO: {
    VERSION: '1.0.0',
    BUILD_TIME: '',
    PACKAGE_URL: '',
    NATIVE_PACKAGE_URL: '',
    VERSION_CHANGELOG: '',
    FEEDBACK_CHANNEL: '',
    ISSUES_EXPLAINER: '',
  },
})

const spies: Array<{ mockRestore: () => void }> = []
spies.push(
  spyOn(BaseSandboxManager, 'checkDependencies').mockReturnValue({
    errors: [],
    warnings: [],
  }),
  spyOn(BaseSandboxManager, 'isSupportedPlatform').mockReturnValue(true),
)

const coordinatorStub = {
  isCoordinatorMode: () => false,
  getCoordinatorUserContext: () => ({}),
  matchSessionMode: () => undefined,
}
mock.module('../src/coordinator/coordinatorMode.ts', () => coordinatorStub)
mock.module('../src/coordinator/coordinatorMode.js', () => coordinatorStub)

const settings = await import('../src/utils/settings/settings.ts')
const { createSdkQuery } = await import('../src/utils/sdkQuery.ts')
const { execHttpHook } = await import('../src/utils/hooks/execHttpHook.ts')
const { SandboxManager } = await import(
  '../src/utils/sandbox/sandbox-adapter.ts'
)
const { runWithParentSnapshot } = await import('../src/utils/sdkQueryScope.ts')
const { getParentManagedSettings } = await import(
  '../src/utils/settings/managedSettingsRuntime.ts'
)
const { getCwdState } = await import('../src/bootstrap/state.ts')
const { registerCleanup } = await import('../src/utils/cleanupRegistry.ts')

type Owner = 'a' | 'b' | 'c'
type WrapObservation = {
  allowedDomains: string[]
  allowWrite: string[]
  allowUnixSockets: string[] | undefined
  allowLocalBinding: boolean | undefined
  enableWeakerNestedSandbox: boolean | undefined
}

let root: string
let previousConfigDir: string | undefined
let previousHome: string | undefined
let previousApiKey: string | undefined
let currentSettings: SettingsJson = { sandbox: { enabled: false } }
let settingsResolver: () => SettingsJson = () => currentSettings

function sandboxSettings(owner: Owner): SettingsJson {
  return {
    sandbox: {
      enabled: true,
      network: {
        allowedDomains: [`${owner}.example`],
        allowUnixSockets: [`/tmp/${owner}.sock`],
        allowLocalBinding: owner === 'b',
      },
      filesystem: { allowWrite: [`/tmp/wp2-${owner}`] },
      enableWeakerNestedSandbox: owner === 'b',
    },
  }
}

beforeEach(async () => {
  currentSettings = { sandbox: { enabled: false } }
  settingsResolver = () => currentSettings
  spies.push(
    spyOn(settings, 'getSettings_DEPRECATED').mockImplementation(
      () => settingsResolver(),
    ),
    spyOn(settings, 'getInitialSettings').mockImplementation(
      () => settingsResolver(),
    ),
    spyOn(settings, 'getSettingsForSource').mockImplementation(source =>
      source === 'flagSettings' ? currentSettings : null,
    ),
  )
  root = await mkdtemp(join(tmpdir(), 'sdk-query-sandbox-lifecycle-'))
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  previousHome = process.env.HOME
  previousApiKey = process.env.ANTHROPIC_API_KEY
  process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
  process.env.HOME = join(root, 'home')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
})

afterEach(async () => {
  await SandboxManager.reset()
  while (spies.length > 2) spies.pop()?.mockRestore()
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
  else process.env.ANTHROPIC_API_KEY = previousApiKey
  await rm(root, { recursive: true, force: true })
})

function settle(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 25))
}

async function within<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), 10_000)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

test('enabled B waits for A cleanup and HTTP hooks and async wraps keep their own runtime config', async () => {
  const events: string[] = []
  const wraps = new Map<Owner, WrapObservation>()
  const httpDomains = new Map<Owner, string[]>()
  let releaseAOperations!: () => void
  const aOperationsGate = new Promise<void>(resolve => {
    releaseAOperations = resolve
  })
  let aOperations: Promise<void> | undefined
  let bOperations: Promise<void> | undefined

  spies.push(
    spyOn(BaseSandboxManager, 'initialize').mockImplementation(async config => {
      BaseSandboxManager.updateConfig(config)
    }),
    spyOn(BaseSandboxManager, 'waitForNetworkInitialization').mockResolvedValue(true),
    spyOn(BaseSandboxManager, 'getProxyPort').mockReturnValue(31234),
    spyOn(BaseSandboxManager, 'wrapWithSandbox').mockImplementation(
      async (command, _binShell, customConfig) => {
        const owner = command as Owner
        if (owner === 'a') await aOperationsGate
        wraps.set(owner, {
          allowedDomains: [
            ...(BaseSandboxManager.getNetworkRestrictionConfig().allowedHosts ?? []),
          ],
          allowWrite: [...(customConfig?.filesystem?.allowWrite ?? [])],
          allowUnixSockets: BaseSandboxManager.getAllowUnixSockets(),
          allowLocalBinding: BaseSandboxManager.getAllowLocalBinding(),
          enableWeakerNestedSandbox:
            BaseSandboxManager.getEnableWeakerNestedSandbox(),
        })
        return command
      },
    ),
    spyOn(axios, 'post').mockImplementation(async url => {
      const owner = String(url).includes('a.example') ? 'a' : 'b'
      if (owner === 'a') await aOperationsGate
      httpDomains.set(owner, [
        ...(BaseSandboxManager.getNetworkRestrictionConfig().allowedHosts ?? []),
      ])
      return { status: 200, data: 'ok' } as never
    }),
  )

  // Model a runtime left by earlier work. Classic queries must replace it with
  // their own config instead of reusing its proxy policy.
  currentSettings = sandboxSettings('a')
  await runWithParentSnapshot(
    currentSettings,
    () => SandboxManager.initialize(),
    {},
  )

  const startOperations = (owner: Owner): (() => Promise<{}>) => {
    return async () => {
      events.push(`start:${owner}`)
      SandboxManager.refreshConfig()
      const operations = Promise.all([
        SandboxManager.wrapWithSandbox(owner),
        execHttpHook(
          { type: 'http', url: `http://${owner}.example/hook` },
          'SessionStart',
          '{}',
        ).then(result => {
          expect(result.ok).toBe(true)
        }),
      ]).then(() => {
        events.push(`done:${owner}`)
      })
      if (owner === 'a') aOperations = operations
      else bOperations = operations
      return {}
    }
  }

  const createOwnerQuery = (owner: Owner) =>
    createSdkQuery({
      prompt: (async function* () {})(),
      options: {
        tools: [],
        sandbox: sandboxSettings(owner).sandbox,
        hooks: { SessionStart: [{ hooks: [startOperations(owner)] }] },
      },
    })

  const a = createOwnerQuery('a')
  const b = createOwnerQuery('b')
  let bSetup: ReturnType<typeof b.getSettings> | undefined
  try {
    await a.getSettings()
    currentSettings = sandboxSettings('b')
    bSetup = b.getSettings()
    expect(aOperations).toBeDefined()
    await settle()
    expect(events).not.toContain('start:b')

    releaseAOperations()
    await aOperations
    expect(events).not.toContain('start:b')
    expect(wraps.get('a')).toEqual({
      allowedDomains: ['a.example'],
      allowWrite: expect.arrayContaining(['/tmp/wp2-a']),
      allowUnixSockets: ['/tmp/a.sock'],
      allowLocalBinding: false,
      enableWeakerNestedSandbox: false,
    })
    expect(wraps.get('a')?.allowWrite).not.toContain('/tmp/wp2-b')
    expect(httpDomains.get('a')).toEqual(['a.example'])

    await a.return(undefined)
    await bSetup!
    await bOperations
    expect(events).toContain('start:b')
    expect(wraps.get('b')).toEqual({
      allowedDomains: ['b.example'],
      allowWrite: expect.arrayContaining(['/tmp/wp2-b']),
      allowUnixSockets: ['/tmp/b.sock'],
      allowLocalBinding: true,
      enableWeakerNestedSandbox: true,
    })
    expect(wraps.get('b')?.allowWrite).not.toContain('/tmp/wp2-a')
    expect(httpDomains.get('b')).toEqual(['b.example'])
  } finally {
    releaseAOperations()
    await Promise.allSettled([aOperations ?? Promise.resolve()])
    await a.return(undefined).catch(() => {})
    await bSetup?.catch(() => {})
    await Promise.allSettled([bOperations ?? Promise.resolve()])
    await b.return(undefined).catch(() => {})
  }
})

test.each(['managedSettings', 'launchCwd'] as const)(
  '%s initial sandbox acquires the FIFO lease after effective query settings are readable',
  async kind => {
    const initialized: Owner[] = []
    const wrapped: Owner[] = []
    spies.push(
      spyOn(BaseSandboxManager, 'initialize').mockImplementation(async config => {
        const domain = config.network?.allowedDomains?.[0]
        initialized.push(domain?.startsWith('b.') ? 'b' : 'a')
        BaseSandboxManager.updateConfig(config)
      }),
      spyOn(BaseSandboxManager, 'wrapWithSandbox').mockImplementation(
        async command => {
          wrapped.push(command as Owner)
          return command
        },
      ),
    )
    const launchProject = join(root, 'launch-project')
    await mkdir(launchProject)
    const managed = sandboxSettings('b')
    settingsResolver = () => {
      const explicit = settings.getSdkFlagSettingsInline() as SettingsJson | null
      if (explicit?.sandbox?.enabled !== undefined) {
        return { ...currentSettings, ...explicit }
      }
      if (kind === 'managedSettings' && getParentManagedSettings()?.sandbox?.enabled) {
        return managed
      }
      if (kind === 'launchCwd' && getCwdState() === launchProject) {
        return sandboxSettings('b')
      }
      return currentSettings
    }
    const a = createSdkQuery({
      prompt: (async function* () {})(),
      options: {
        tools: [],
        sandbox: sandboxSettings('a').sandbox,
        ...(kind === 'managedSettings' ? { managedSettings: managed } : {}),
      },
    })
    const b = createSdkQuery({
      prompt: (async function* () {})(),
      options: {
        tools: [],
        ...(kind === 'managedSettings'
          ? { managedSettings: managed }
          : { cwd: launchProject }),
        hooks: { SessionStart: [{ hooks: [async () => {
          await SandboxManager.wrapWithSandbox('b')
          return {}
        }] }] },
      },
    })
    let bSetup: ReturnType<typeof b.getSettings> | undefined
    try {
      await a.getSettings()
      bSetup = b.getSettings()
      const initialOutcome = await Promise.race([
        bSetup.then(() => 'resolved' as const, error => error as unknown),
        settle().then(() => 'pending' as const),
      ])
      expect(initialOutcome).toBe('pending')
      expect(initialized).toEqual(['a'])

      await a.return(undefined)
      await bSetup
      expect(initialized).toEqual(['a', 'b'])
      expect(wrapped).toEqual(['b'])
      expect(BaseSandboxManager.getNetworkRestrictionConfig().allowedHosts).toEqual([
        'b.example',
      ])
    } finally {
      await a.return(undefined).catch(() => {})
      await Promise.allSettled([bSetup ?? Promise.resolve()])
      await b.return(undefined).catch(() => {})
    }
  },
)

test('nested controls share one initialization and repeated return releases the query', async () => {
  let initializeCalls = 0
  spies.push(
    spyOn(BaseSandboxManager, 'initialize').mockImplementation(async config => {
      initializeCalls++
      BaseSandboxManager.updateConfig(config)
    }),
  )
  currentSettings = sandboxSettings('a')
  const createQuery = () =>
    createSdkQuery({
      prompt: (async function* () {})(),
      options: {
        tools: [],
        sandbox: sandboxSettings('a').sandbox,
      },
    })
  const first = createQuery()
  const second = createQuery()
  try {
    await Promise.all([
      first.getSettings(),
      first.supportedCommands(),
      first.getSettings(),
    ])
    expect(initializeCalls).toBe(1)
    await first.return(undefined)
    await first.return(undefined)
    await second.getSettings()
    expect(initializeCalls).toBe(2)
  } finally {
    await first.return(undefined).catch(() => {})
    await second.return(undefined).catch(() => {})
  }
})

test('setup failure releases the lease before the next query initializes', async () => {
  spies.push(
    spyOn(BaseSandboxManager, 'initialize').mockImplementation(async config => {
      BaseSandboxManager.updateConfig(config)
    }),
  )
  let releaseA!: () => void
  const gateA = new Promise<void>(resolve => {
    releaseA = resolve
  })
  const events: string[] = []
  const settings = sandboxSettings('a')
  currentSettings = settings
  const a = createSdkQuery({
    prompt: (async function* () {})(),
    session: { id: 'a-setup-failure', projectDir: root },
    initialMessages: gateA.then(() => {
      throw new Error('A setup failed')
    }),
    options: {
      tools: [],
      sandbox: settings.sandbox,
    },
  })
  const b = createSdkQuery({
    prompt: (async function* () {})(),
    options: {
      tools: [],
      sandbox: settings.sandbox,
      hooks: {
        SessionStart: [{
          hooks: [async () => {
            events.push('start:b')
            return {}
          }],
        }],
      },
    },
  })
  const aSetup = a.getSettings()
  let bSetup: ReturnType<typeof b.getSettings> | undefined
  try {
    await settle()
    bSetup = b.getSettings()
    await settle()
    expect(events).not.toContain('start:b')
    releaseA()
    await expect(aSetup).rejects.toThrow('A setup failed')
    await bSetup
    expect(events).toContain('start:b')
  } finally {
    releaseA()
    await Promise.allSettled([aSetup, bSetup ?? Promise.resolve()])
    await a.return(undefined).catch(() => {})
    await b.return(undefined).catch(() => {})
  }
})

test('cleanup keeps the lease until a non-cooperative DirectoryAdded task settles', async () => {
  spies.push(
    spyOn(BaseSandboxManager, 'initialize').mockImplementation(async config => {
      BaseSandboxManager.updateConfig(config)
    }),
  )
  const events: string[] = []
  let hookStarted!: () => void
  const started = new Promise<void>(resolve => { hookStarted = resolve })
  let finishHook!: () => void
  const hookGate = new Promise<void>(resolve => { finishHook = resolve })
  await mkdir(join(root, 'detached'))
  currentSettings = sandboxSettings('a')
  const a = createSdkQuery({
    prompt: (async function* () {})(),
    options: {
      cwd: root,
      tools: [],
      sandbox: sandboxSettings('a').sandbox,
      hooks: { DirectoryAdded: [{ hooks: [async () => {
        hookStarted()
        // Deliberately ignore the abort signal: Promise settlement, not abort
        // delivery, is the ownership barrier for the shared runtime.
        await hookGate
        events.push('detached:settled')
        return {}
      }] }] },
    },
  })
  const b = createSdkQuery({
    prompt: (async function* () {})(),
    options: {
      tools: [],
      sandbox: sandboxSettings('b').sandbox,
      hooks: { SessionStart: [{ hooks: [async () => {
        events.push('start:b')
        return {}
      }] }] },
    },
  })
  let bSetup: ReturnType<typeof b.getSettings> | undefined
  let firstReturn: Promise<unknown> | undefined
  try {
    await a.getSettings()
    await a.registerRepoRoot('detached')
    await started
    currentSettings = sandboxSettings('b')
    bSetup = b.getSettings()
    firstReturn = a.return(undefined)
    await expect(firstReturn).rejects.toThrow('DirectoryAdded')
    expect(events).not.toContain('start:b')
    expect(events).not.toContain('detached:settled')

    finishHook()
    await a.return(undefined)
    await bSetup
    expect(events).toContain('detached:settled')
    expect(events.indexOf('detached:settled')).toBeLessThan(events.indexOf('start:b'))
  } finally {
    finishHook()
    await firstReturn?.catch(() => {})
    await a.return(undefined).catch(() => {})
    await bSetup?.catch(() => {})
    await b.return(undefined).catch(() => {})
  }
})

test('runtime enable waits for the active owner and disabled updates stay concurrent', async () => {
  const initialized: Owner[] = []
  spies.push(
    spyOn(BaseSandboxManager, 'initialize').mockImplementation(async config => {
      initialized.push(config.network?.allowedDomains?.[0]?.startsWith('b.') ? 'b' : 'a')
      BaseSandboxManager.updateConfig(config)
    }),
  )
  currentSettings = sandboxSettings('a')
  const a = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [], sandbox: sandboxSettings('a').sandbox },
  })
  const b = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [], sandbox: { enabled: false } },
  })
  let enabling: Promise<unknown> | undefined
  try {
    await a.getSettings()
    currentSettings = { sandbox: { enabled: false } }
    await b.getSettings()
    expect(initialized).toEqual(['a'])

    currentSettings = { sandbox: { enabled: false }, verbose: true }
    await b.applyFlagSettings({ sandbox: { enabled: false }, verbose: true })
    expect(BaseSandboxManager.getNetworkRestrictionConfig().allowedHosts).toEqual(['a.example'])

    currentSettings = sandboxSettings('b')
    enabling = b.applyFlagSettings({ sandbox: sandboxSettings('b').sandbox })
    await settle()
    expect(initialized).toEqual(['a'])
    expect(BaseSandboxManager.getNetworkRestrictionConfig().allowedHosts).toEqual(['a.example'])

    await a.return(undefined)
    await enabling
    expect(initialized).toEqual(['a', 'b'])
    expect(BaseSandboxManager.getNetworkRestrictionConfig().allowedHosts).toEqual(['b.example'])
  } finally {
    await a.return(undefined).catch(() => {})
    await enabling?.catch(() => {})
    await b.return(undefined).catch(() => {})
  }
})

test('cleanup retry retains ownership until every failed stage succeeds', async () => {
  spies.push(
    spyOn(BaseSandboxManager, 'initialize').mockImplementation(async config => {
      BaseSandboxManager.updateConfig(config)
    }),
  )
  const events: string[] = []
  let failCleanup = true
  currentSettings = sandboxSettings('a')
  const a = createSdkQuery({
    prompt: (async function* () {})(),
    options: {
      tools: [],
      sandbox: sandboxSettings('a').sandbox,
      hooks: { SessionStart: [{ hooks: [async () => {
        registerCleanup(async () => {
          events.push('cleanup:a')
          if (failCleanup) throw new Error('A cleanup failed')
        })
        return {}
      }] }] },
    },
  })
  const b = createSdkQuery({
    prompt: (async function* () {})(),
    options: {
      tools: [],
      sandbox: sandboxSettings('b').sandbox,
      hooks: { SessionStart: [{ hooks: [async () => {
        events.push('start:b')
        return {}
      }] }] },
    },
  })
  let bSetup: ReturnType<typeof b.getSettings> | undefined
  try {
    await a.getSettings()
    currentSettings = sandboxSettings('b')
    bSetup = b.getSettings()
    await expect(a.return(undefined)).rejects.toThrow('A cleanup failed')
    await settle()
    expect(events).not.toContain('start:b')

    failCleanup = false
    const retry = a.return(undefined)
    await retry
    expect(events.filter(event => event === 'cleanup:a')).toHaveLength(2)
    await bSetup
    expect(events.at(-1)).toBe('start:b')
  } finally {
    failCleanup = false
    await a.return(undefined).catch(() => {})
    await bSetup?.catch(() => {})
    await b.return(undefined).catch(() => {})
  }
})

test.each(['throw', 'abort'] as const)('%s before next releases a control-only query lease', async mode => {
  const initialized: Owner[] = []
  spies.push(
    spyOn(BaseSandboxManager, 'initialize').mockImplementation(async config => {
      initialized.push(config.network?.allowedDomains?.[0]?.startsWith('b.') ? 'b' : 'a')
      BaseSandboxManager.updateConfig(config)
    }),
  )
  const abortController = new AbortController()
  currentSettings = sandboxSettings('a')
  const a = createSdkQuery({
    prompt: (async function* () {})(),
    options: {
      tools: [],
      sandbox: sandboxSettings('a').sandbox,
      abortController,
    },
  })
  const b = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [], sandbox: sandboxSettings('b').sandbox },
  })
  let bSetup: ReturnType<typeof b.getSettings> | undefined
  try {
    await a.getSettings()
    currentSettings = sandboxSettings('b')
    bSetup = b.getSettings()
    await settle()
    expect(initialized).toEqual(['a'])

    if (mode === 'throw') {
      const error = new Error('stop before next')
      await expect(a.throw(error)).rejects.toBe(error)
    } else {
      abortController.abort(new Error('external abort before next'))
    }
    await settle()
    expect(initialized).toEqual(['a', 'b'])
    await bSetup
  } finally {
    abortController.abort('test-cleanup')
    await a.return(undefined).catch(() => {})
    await bSetup?.catch(() => {})
    await b.return(undefined).catch(() => {})
  }
})

test('abort cancels a queued acquire without releasing its successor past the active owner', async () => {
  const initialized: Owner[] = []
  spies.push(
    spyOn(BaseSandboxManager, 'initialize').mockImplementation(async config => {
      const domain = config.network?.allowedDomains?.[0]
      initialized.push(domain?.startsWith('c.') ? 'c' : domain?.startsWith('b.') ? 'b' : 'a')
      BaseSandboxManager.updateConfig(config)
    }),
  )
  currentSettings = sandboxSettings('a')
  const a = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [], sandbox: sandboxSettings('a').sandbox },
  })
  const abortController = new AbortController()
  const b = createSdkQuery({
    prompt: (async function* () {})(),
    options: {
      tools: [],
      sandbox: sandboxSettings('b').sandbox,
      abortController,
    },
  })
  const c = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [], sandbox: sandboxSettings('c').sandbox },
  })
  let bSetup: ReturnType<typeof b.getSettings> | undefined
  let cSetup: ReturnType<typeof c.getSettings> | undefined
  try {
    await a.getSettings()
    currentSettings = sandboxSettings('b')
    bSetup = b.getSettings()
    currentSettings = sandboxSettings('c')
    cSetup = c.getSettings()
    await settle()
    const reason = new Error('cancel queued query')
    abortController.abort(reason)
    const outcome = await Promise.race([
      bSetup.then(() => 'resolved', error => error as unknown),
      settle().then(() => 'pending' as const),
    ])
    expect(outcome).toBe(reason)
    await settle()
    expect(initialized).toEqual(['a'])

    await a.return(undefined)
    await cSetup
    expect(initialized).toEqual(['a', 'c'])
  } finally {
    abortController.abort('test-cleanup')
    await a.return(undefined).catch(() => {})
    await Promise.allSettled([bSetup ?? Promise.resolve()])
    await b.return(undefined).catch(() => {})
    await cSetup?.catch(() => {})
    await c.return(undefined).catch(() => {})
  }
})

test('external abort retains the lease until an active PreToolUse callback settles', async () => {
  const initialized: Owner[] = []
  spies.push(
    spyOn(BaseSandboxManager, 'initialize').mockImplementation(async config => {
      initialized.push(config.network?.allowedDomains?.[0]?.startsWith('b.') ? 'b' : 'a')
      BaseSandboxManager.updateConfig(config)
    }),
  )
  const provider = await createMockAnthropic()
  provider.enqueue(
    { type: 'tool_use', id: 'active-pre-tool', name: 'Bash', input: {
      command: 'printf should-not-run', description: 'active abort barrier',
    } },
    { type: 'text', text: 'DONE' },
  )
  const events: string[] = []
  let markHookStarted!: () => void
  const hookStarted = new Promise<void>(resolve => { markHookStarted = resolve })
  let finishHook!: () => void
  const hookGate = new Promise<void>(resolve => { finishHook = resolve })
  const abortController = new AbortController()
  currentSettings = sandboxSettings('a')
  const a = createSdkQuery({
    prompt: 'run the active hook',
    options: {
      cwd: root,
      tools: ['Bash'],
      allowedTools: ['Bash'],
      persistSession: false,
      sandbox: sandboxSettings('a').sandbox,
      abortController,
      env: {
        ANTHROPIC_API_KEY: 'offline-test-placeholder',
        ANTHROPIC_BASE_URL: provider.url,
        NODE_ENV: 'production',
      },
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [async () => {
        events.push('pre:start')
        markHookStarted()
        // A normal SDK callback can ignore or settle later than its abort signal.
        await hookGate
        events.push('pre:settled')
        return {}
      }] }] },
    },
  })
  const b = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [], sandbox: sandboxSettings('b').sandbox },
  })
  let bSetup: ReturnType<typeof b.getSettings> | undefined
  let consumptionError: unknown
  const consuming = (async () => {
    for await (const _message of a) {
      // Drive the real model → tool execution → PreToolUse callback chain.
    }
  })().catch(error => { consumptionError = error })
  try {
    await within(Promise.race([
      hookStarted,
      consuming.then(() => {
        throw new Error(`Query ended before PreToolUse: ${String(consumptionError)}`)
      }),
    ]), 'PreToolUse callback start')
    currentSettings = sandboxSettings('b')
    bSetup = b.getSettings()
    await settle()
    expect(initialized).toEqual(['a'])

    abortController.abort(new Error('abort active PreToolUse callback'))
    await new Promise(resolve => setTimeout(resolve, 1100))
    expect(events).toEqual(['pre:start'])
    expect(initialized).toEqual(['a'])

    finishHook()
    await within(consuming, 'aborted query consumption')
    expect(consumptionError).toBeUndefined()
    await a.return(undefined)
    await bSetup
    expect(initialized).toEqual(['a', 'b'])
    expect(events).toEqual(['pre:start', 'pre:settled'])
  } finally {
    finishHook()
    abortController.abort('test-cleanup')
    await consuming
    await a.return(undefined).catch(() => {})
    await bSetup?.catch(() => {})
    await b.return(undefined).catch(() => {})
    await provider.stop()
  }
}, 30_000)

test('sandbox-disabled queries do not serialize initialization', async () => {
  let releaseA!: () => void
  const gateA = new Promise<void>(resolve => {
    releaseA = resolve
  })
  const events: string[] = []
  const createQuery = (owner: Owner) =>
    createSdkQuery({
      prompt: (async function* () {})(),
      options: {
        tools: [],
        sandbox: { enabled: false },
        hooks: {
          SessionStart: [{
            hooks: [async () => {
              events.push(`start:${owner}`)
              if (owner === 'a') await gateA
              return {}
            }],
          }],
        },
      },
    })
  const a = createQuery('a')
  const b = createQuery('b')
  const aSetup = a.getSettings()
  const bSetup = b.getSettings()
  try {
    await settle()
    expect(events).toContain('start:b')
    releaseA()
    await Promise.all([aSetup, bSetup])
  } finally {
    releaseA()
    await Promise.allSettled([aSetup, bSetup])
    await a.return(undefined).catch(() => {})
    await b.return(undefined).catch(() => {})
  }
})
