import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { SandboxManager as BaseSandboxManager } from '@anthropic-ai/sandbox-runtime'
import axios from 'axios'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SettingsJson } from '../src/utils/settings/types.ts'
import * as settings from '../src/utils/settings/settings.ts'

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

const { createSdkQuery } = await import('../src/utils/sdkQuery.ts')
const { execHttpHook } = await import('../src/utils/hooks/execHttpHook.ts')
const { SandboxManager } = await import(
  '../src/utils/sandbox/sandbox-adapter.ts'
)
const { runWithParentSnapshot } = await import('../src/utils/sdkQueryScope.ts')

type Owner = 'a' | 'b'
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
  spies.push(
    spyOn(settings, 'getSettings_DEPRECATED').mockImplementation(
      () => currentSettings,
    ),
    spyOn(settings, 'getInitialSettings').mockImplementation(
      () => currentSettings,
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
