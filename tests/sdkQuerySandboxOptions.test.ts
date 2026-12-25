import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { SandboxManager as BaseSandboxManager } from '@anthropic-ai/sandbox-runtime'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getFlagSettingsInline,
  setFlagSettingsInline,
} from '../src/bootstrap/state.ts'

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
const { SandboxManager } = await import('../src/utils/sandbox/sandbox-adapter.ts')
const { shouldUseSandbox } = await import('../src/tools/BashTool/shouldUseSandbox.ts')
const { getSettings_DEPRECATED } = await import('../src/utils/settings/settings.ts')
const { resetSettingsCache } = await import('../src/utils/settings/settingsCache.ts')

let root: string
let previousConfigDir: string | undefined
let previousHome: string | undefined
let previousApiKey: string | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'sdk-query-sandbox-options-'))
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  previousHome = process.env.HOME
  previousApiKey = process.env.ANTHROPIC_API_KEY
  process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
  process.env.HOME = join(root, 'home')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  setFlagSettingsInline(null)
  resetSettingsCache()
  spies.push(
    spyOn(BaseSandboxManager, 'initialize').mockImplementation(async config => {
      BaseSandboxManager.updateConfig(config)
    }),
    spyOn(BaseSandboxManager, 'wrapWithSandbox').mockImplementation(
      async command => command,
    ),
  )
})

afterEach(async () => {
  await SandboxManager.reset()
  while (spies.length > 2) spies.pop()?.mockRestore()
  setFlagSettingsInline(null)
  resetSettingsCache()
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
  else process.env.ANTHROPIC_API_KEY = previousApiKey
  await rm(root, { recursive: true, force: true })
})

test('options-only sandbox settings drive effective settings and command wrapping', async () => {
  const hostFlags = {
    sandbox: {
      enabled: false,
      network: { allowedDomains: ['host.example'] },
    },
  }
  setFlagSettingsInline(hostFlags)
  resetSettingsCache()
  const optionsSandbox = {
    enabled: true,
    network: { allowedDomains: ['options.example'] },
    filesystem: { allowWrite: ['/tmp/options-only'] },
  }
  let enabledInHook: boolean | undefined
  let shouldSandboxInHook: boolean | undefined
  let wrapped: string | undefined
  const query = createSdkQuery({
    prompt: (async function* () {})(),
    options: {
      tools: [],
      settingSources: [],
      sandbox: optionsSandbox,
      hooks: { SessionStart: [{ hooks: [async () => {
        enabledInHook = SandboxManager.isSandboxEnabledInSettings()
        shouldSandboxInHook = shouldUseSandbox({ command: 'printf options-only' })
        wrapped = await SandboxManager.wrapWithSandbox('printf options-only')
        return {}
      }] }] },
    },
  })
  try {
    const effective = await query.getSettings()
    expect(effective.effective.sandbox).toMatchObject(optionsSandbox)
    expect(enabledInHook).toBe(true)
    expect(shouldSandboxInHook).toBe(true)
    expect(wrapped).toBe('printf options-only')
    expect(BaseSandboxManager.getNetworkRestrictionConfig().allowedHosts).toEqual([
      'options.example',
    ])
    expect(BaseSandboxManager.getFsWriteConfig().allowOnly).toContain(
      '/tmp/options-only',
    )
  } finally {
    await query.return(undefined).catch(() => {})
  }

  expect(getFlagSettingsInline()).toEqual(hostFlags)
  expect(getSettings_DEPRECATED().sandbox).toMatchObject(hostFlags.sandbox)
  expect(shouldUseSandbox({ command: 'printf host' })).toBe(false)
})

test('options.sandbox false overrides enabled host settings without initializing', async () => {
  setFlagSettingsInline({
    sandbox: { enabled: true, network: { allowedDomains: ['host.example'] } },
  })
  resetSettingsCache()
  let enabledInHook: boolean | undefined
  let shouldSandboxInHook: boolean | undefined
  const query = createSdkQuery({
    prompt: (async function* () {})(),
    options: {
      tools: [],
      settingSources: [],
      sandbox: { enabled: false },
      hooks: { SessionStart: [{ hooks: [async () => {
        enabledInHook = SandboxManager.isSandboxEnabledInSettings()
        shouldSandboxInHook = shouldUseSandbox({ command: 'printf disabled' })
        return {}
      }] }] },
    },
  })
  try {
    const effective = await query.getSettings()
    expect(effective.effective.sandbox?.enabled).toBe(false)
    expect(enabledInHook).toBe(false)
    expect(shouldSandboxInHook).toBe(false)
    expect(BaseSandboxManager.initialize).not.toHaveBeenCalled()
  } finally {
    await query.return(undefined).catch(() => {})
  }
})
