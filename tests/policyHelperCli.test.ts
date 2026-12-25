import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const events: string[] = []
const runPass = mock(
  async (options: {
    document: { source: string }
    startsSession?: boolean
    onChange?: () => void
  }) => {
    events.push(`helper:${options.startsSession}`)
  },
)
const init = mock(async () => {
  events.push('init')
})
const enableConfigs = mock(() => {
  events.push('config')
})
const actualMdm = await import('../src/utils/settings/mdm/settings.ts')
const syncCacheState = await import(
  '../src/services/remoteManagedSettings/syncCacheState.ts'
)
const ensureMdmSettingsLoaded = mock(async () => {
  events.push('mdm')
})

mock.module('../src/services/remoteManagedSettings/syncCache.js', () => ({
  isRemoteManagedSettingsEligible: () => syncCacheState.setEligibility(true),
}))
const actualManagedEnv = await import('../src/utils/managedEnv.ts')
mock.module('../src/utils/managedEnv.js', () => ({
  ...actualManagedEnv,
  applyPrePolicyConfigEnvironmentVariables: () => {},
}))
mock.module('../src/entrypoints/init.js', () => ({ init }))
const actualConfig = await import('../src/utils/config.ts')
mock.module('../src/utils/config.js', () => ({
  ...actualConfig,
  enableConfigs,
}))
mock.module('../src/utils/settings/policyHelperRuntime.js', () => ({
  runPolicyHelperPass: runPass,
}))
mock.module('../src/utils/settings/mdm/settings.js', () => ({
  ...actualMdm,
  ensureMdmSettingsLoaded,
}))

const {
  runMainPreActionInitialization,
  shouldRunPolicyHelperForArgv,
} = await import('../src/mainPolicyHelper.ts')
const {
  getStartupPolicyHelperDocument,
} = await import('../src/utils/settings/policyHelperSources.ts')
const {
  getFileManagedSettingsForPolicyHelper,
  setFileManagedSettingsLoader,
} = await import('../src/utils/settings/managedSettingsRuntime.ts')
const { resetSyncCache, setEligibility, setSessionCache } = syncCacheState
const { getPlatform } = await import('../src/utils/platform.ts')

const EMPTY_MDM = { settings: {}, errors: [] }

beforeEach(() => {
  events.length = 0
  runPass.mockClear()
  runPass.mockImplementation(async options => {
    events.push(`helper:${options.startsSession}`)
  })
  init.mockClear()
  enableConfigs.mockClear()
  ensureMdmSettingsLoaded.mockClear()
  resetSyncCache()
  actualMdm.setMdmSettingsCache(EMPTY_MDM, EMPTY_MDM)
  setFileManagedSettingsLoader(() => ({
    settings: { policyHelper: { path: '/opt/helper' } },
    errors: [],
  }))
})

afterEach(() => {
  resetSyncCache()
  actualMdm.setMdmSettingsCache(EMPTY_MDM, EMPTY_MDM)
})

describe('CLI policy helper startup', () => {
  test('enables configs before provider selection and the helper, then initializes', async () => {
    await runMainPreActionInitialization()

    expect(events).toEqual(['config', 'mdm', 'helper:true', 'init'])
    expect(runPass.mock.calls[0]?.[0].onChange).toBeFunction()
    expect(runPass.mock.calls[0]?.[0].document).toMatchObject({
      source: 'file',
      settings: { policyHelper: { path: '/opt/helper' } },
      verified: true,
      approved: true,
    })
  })

  test('propagates startup refusal before init', async () => {
    runPass.mockRejectedValueOnce(
      new Error('policyHelper failed: timed out after 1000ms'),
    )

    await expect(runMainPreActionInitialization()).rejects.toThrow(
      'timed out after 1000ms',
    )
    expect(init).not.toHaveBeenCalled()
  })

  test('does not run helper for version or status-only commands', async () => {
    for (const argv of [
      ['--version'],
      ['-v'],
      ['-V'],
      ['daemon'],
      ['daemon', 'status'],
      ['daemon', 'ps'],
      ['daemon', 'logs'],
      ['daemon', 'kill'],
      ['auth', 'status'],
    ]) {
      expect(shouldRunPolicyHelperForArgv(argv)).toBe(false)
    }
    expect(shouldRunPolicyHelperForArgv(['--bg', 'echo', 'ok'])).toBe(true)
    expect(shouldRunPolicyHelperForArgv(['--worktree'])).toBe(true)
    expect(shouldRunPolicyHelperForArgv(['ssh', 'host'])).toBe(true)

    await runMainPreActionInitialization('status')
    expect(runPass).not.toHaveBeenCalled()
    expect(init).toHaveBeenCalledTimes(1)
  })

  test.each(['install', 'update', 'upgrade'])(
    'runs %s without treating remote refusal as a session refusal',
    async commandName => {
      await runMainPreActionInitialization(commandName)

      expect(runPass.mock.calls[0]?.[0].startsSession).toBe(false)
      expect(init).toHaveBeenCalledTimes(1)
    },
  )
})

describe('startup policy helper sources', () => {
  test('selects remote policy before local sources without marking it verified', async () => {
    setEligibility(true)
    setSessionCache({
      policyHelpers: {
        default: { defaultSettings: { disableAllHooks: true } },
      },
    })
    actualMdm.setMdmSettingsCache(
      { settings: { policyHelper: { path: '/opt/mdm' } }, errors: [] },
      EMPTY_MDM,
    )

    await expect(getStartupPolicyHelperDocument()).resolves.toEqual({
      source: 'remote',
      settings: {
        policyHelpers: {
          default: { defaultSettings: { disableAllHooks: true } },
        },
      },
      verified: false,
      approved: false,
    })
  })

  test('ignores behavior-only remote keys and selects admin MDM policy', async () => {
    setEligibility(true)
    setSessionCache({ managedSourcesBehavior: 'merge' })
    actualMdm.setMdmSettingsCache(
      { settings: { policyHelper: { path: '/opt/mdm' } }, errors: [] },
      EMPTY_MDM,
    )

    await expect(getStartupPolicyHelperDocument()).resolves.toEqual({
      source: getPlatform() === 'macos' ? 'plist' : 'hklm',
      settings: { policyHelper: { path: '/opt/mdm' } },
      verified: true,
      approved: true,
    })
  })

  test('adapts the registered file loader without dropping diagnostics', async () => {
    const loaded = {
      settings: null,
      errors: [{ path: 'policyHelper' as const, message: 'invalid helper' }],
    }
    setFileManagedSettingsLoader(() => loaded)

    expect(getFileManagedSettingsForPolicyHelper()).toBe(loaded)
    await expect(getStartupPolicyHelperDocument()).resolves.toBeNull()
  })

  test('does not execute HKCU policy helpers', async () => {
    setFileManagedSettingsLoader(() => ({ settings: null, errors: [] }))
    actualMdm.setMdmSettingsCache(EMPTY_MDM, {
      settings: { policyHelper: { path: 'C:/user-helper.exe' } },
      errors: [],
    })

    await expect(getStartupPolicyHelperDocument()).resolves.toBeNull()
  })
})

const repoRoot = join(import.meta.dir, '..')

type CliDoubleChild = {
  pid: number
  killed: boolean
  exitCode: number | null
  kill: () => void
  exited: Promise<number>
}

type CliDoubleOptions = {
  feature: string
  args: string[]
  setup: string
  completionEvent?: string
  timeoutMs?: number
  signal?: AbortSignal
  onSpawn?: (child: CliDoubleChild) => void
}

async function runCliWithPolicyHelperDouble({
  feature,
  args,
  setup,
  completionEvent,
  timeoutMs = 4_500,
  signal,
  onSpawn,
}: CliDoubleOptions): Promise<{ events: string[]; stdout: string }> {
  const root = await mkdtemp(join(tmpdir(), 'policy-helper-cli-double-'))
  const script = `
import { mock } from 'bun:test'
const root = ${JSON.stringify(repoRoot)}
const events = []
const actualMdm = await import(root + '/src/utils/settings/mdm/settings.ts')
mock.module(root + '/src/utils/settings/mdm/settings.js', () => ({
  ...actualMdm,
  ensureMdmSettingsLoaded: async () => { events.push('mdm') },
}))
mock.module(root + '/src/utils/settings/mdm/rawRead.js', () => ({
  startMdmRawRead: () => {},
}))
mock.module(root + '/src/utils/secureStorage/keychainPrefetch.js', () => ({
  startKeychainPrefetch: () => {},
  ensureKeychainPrefetchCompleted: async () => { events.push('keychain') },
}))
mock.module(root + '/src/entrypoints/init.js', () => ({
  init: async () => { events.push('init') },
  initializeTelemetryAfterTrust: () => {},
}))
mock.module(root + '/src/utils/settings/policyHelperRuntime.js', () => ({
  runPolicyHelperPass: async options => {
    events.push('helper:' + options.startsSession)
  },
}))
mock.module(root + '/src/utils/settings/policyHelperSources.js', () => ({
  getStartupPolicyHelperDocument: async () => ({
    source: 'file',
    settings: { policyHelper: { path: '/opt/helper' } },
    verified: true,
    approved: true,
  }),
}))
const actualConfig = await import(root + '/src/utils/config.ts')
const enableActualConfigs = actualConfig.enableConfigs
mock.module(root + '/src/utils/config.js', () => ({
  ...actualConfig,
  enableConfigs: () => {
    enableActualConfigs()
    events.push('config')
  },
}))
process.argv = [process.execPath, root + '/src/entrypoints/cli.tsx', ...process.argv.slice(1)]
${setup}
await import(root + '/src/entrypoints/cli.tsx')
const completionEvent = ${JSON.stringify(completionEvent ?? null)}
if (completionEvent !== null) {
  const deadline = Date.now() + 5000
  while (!events.includes(completionEvent) && Date.now() < deadline) {
    await Bun.sleep(5)
  }
  if (!events.includes(completionEvent)) {
    throw new Error('Timed out waiting for ' + completionEvent + ': ' + JSON.stringify(events))
  }
}
console.log('__POLICY_EVENTS__' + JSON.stringify(events))
`
  try {
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    if (signal?.aborted) controller.abort()
    else signal?.addEventListener('abort', onAbort, { once: true })
    const child = Bun.spawn({
      cmd: [process.execPath, `--feature=${feature}`, '-e', script, '--', ...args],
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: root,
        CLAUDE_CONFIG_DIR: join(root, '.claude'),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        ANTHROPIC_API_KEY: 'offline-test-placeholder',
        NODE_ENV: 'test',
      },
      stdout: 'pipe',
      stderr: 'pipe',
      signal: controller.signal,
    })
    onSpawn?.(child)
    const timer = setTimeout(onAbort, timeoutMs)
    const stdoutPromise = new Response(child.stdout).text()
    const stderrPromise = new Response(child.stderr).text()
    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        stdoutPromise,
        stderrPromise,
        child.exited,
      ])
      if (exitCode !== 0) {
        throw new Error(
          `CLI double exited ${exitCode}\nstdout: ${stdout}\nstderr: ${stderr}`,
        )
      }
      const marker = stdout
        .split('\n')
        .find(line => line.startsWith('__POLICY_EVENTS__'))
      if (!marker) throw new Error(`Missing event marker in stdout: ${stdout}`)
      return { events: JSON.parse(marker.slice('__POLICY_EVENTS__'.length)), stdout }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (child.exitCode === null) controller.abort()
      await Promise.allSettled([stdoutPromise, stderrPromise, child.exited])
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function runCliDoublePair(
  first: CliDoubleOptions,
  second: CliDoubleOptions,
): Promise<[{ events: string[]; stdout: string }, { events: string[]; stdout: string }]> {
  const controller = new AbortController()
  const running = [
    runCliWithPolicyHelperDouble({ ...first, signal: controller.signal }),
    runCliWithPolicyHelperDouble({ ...second, signal: controller.signal }),
  ].map(promise => promise.catch(error => {
    controller.abort()
    throw error
  }))
  try {
    return await Promise.all(running)
  } finally {
    controller.abort()
    await Promise.allSettled(running)
  }
}

async function waitForCliCondition(predicate: () => boolean, timeoutMs = 1000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline) await Bun.sleep(10)
  return predicate()
}

async function runColdRemoteSourceChain(
  settings: Record<string, unknown>,
  options: {
    settingsEnv?: Record<string, string>
    localHelper?: boolean
  } = {},
): Promise<{
  selected: { source: string; verified: boolean; approved: boolean } | null
  serving: string | null
  runnerCalls: number
  composed: Record<string, unknown> | null
  providerDiagnostics?: {
    launchValue: string | null
    valueAfterSelection: string | null
    eligibleAfterSelection: boolean
    eligibleAfterSafeEnv: boolean
    sourceAfterRepeatedSafeEnv: string | null
  }
  policyDiagnostics: {
    launchValue: string | null
    valueAfterPass: string | null
    valueAfterFirstSafeEnv: string | null
    valueAfterSecondSafeEnv: string | null
  }
}> {
  const root = await mkdtemp(join(tmpdir(), 'policy-helper-cold-remote-'))
  const configDir = join(root, '.claude')
  await mkdir(configDir, { recursive: true })
  await writeFile(
    join(configDir, 'remote-settings.json'),
    JSON.stringify(settings),
  )
  if (options.settingsEnv) {
    await writeFile(
      join(configDir, 'settings.json'),
      JSON.stringify({ env: options.settingsEnv }),
    )
  }
  const script = `
import { mock } from 'bun:test'
const root = ${JSON.stringify(repoRoot)}
const actualAuth = await import(root + '/src/utils/auth.ts')
mock.module(root + '/src/utils/auth.js', () => ({
  ...actualAuth,
  getClaudeAIOAuthTokens: () => ({
    accessToken: 'offline-test-token',
    subscriptionType: null,
  }),
  getAnthropicApiKeyWithSource: () => { throw new Error('OAuth double should win') },
}))
const mdm = await import(root + '/src/utils/settings/mdm/settings.ts')
const emptyMdm = { settings: {}, errors: [] }
mdm.setMdmSettingsCache(emptyMdm, emptyMdm)
const managed = await import(root + '/src/utils/settings/managedSettingsRuntime.ts')
managed.setFileManagedSettingsLoader(() => ({
  settings: ${options.localHelper === false ? 'null' : `{ policyHelper: { path: '/opt/local-helper-must-not-run' } }`},
  errors: [],
}))
const actualRuntime = await import(root + '/src/utils/settings/policyHelperRuntime.ts')
const runActualPolicyHelperPass = actualRuntime.runPolicyHelperPass
let document = null
let runnerCalls = 0
mock.module(root + '/src/utils/settings/policyHelperRuntime.js', () => ({
  ...actualRuntime,
  runPolicyHelperPass: async options => {
    document = options.document
    await runActualPolicyHelperPass({
      ...options,
      schedule: false,
      runner: async () => {
        runnerCalls++
        return {
          attempts: 1,
          output: {
            managedSettings: {
              cleanupPeriodDays: 99,
              env: { POLICY_HELPER_STARTUP_TEST: 'policy-only' },
            },
          },
        }
      },
    })
  },
}))
const { runStartupPolicyHelperPass } = await import(root + '/src/mainPolicyHelper.ts')
const { getStartupPolicyHelperDocument } = await import(root + '/src/utils/settings/policyHelperSources.ts')
const settingsEnv = ${JSON.stringify(options.settingsEnv ?? null)}
const providerKey = settingsEnv ? Object.keys(settingsEnv)[0] : null
const launchValue = providerKey ? process.env[providerKey] ?? null : null
const policyLaunchValue = process.env.POLICY_HELPER_STARTUP_TEST ?? null
await runStartupPolicyHelperPass()
const policyValueAfterPass = process.env.POLICY_HELPER_STARTUP_TEST ?? null
const chain = {
  selected: document ? {
    source: document.source,
    verified: document.verified,
    approved: document.approved,
  } : null,
  serving: actualRuntime.getPolicyHelperSnapshot()?.serving ?? null,
  runnerCalls,
  composed: managed.composePolicySettings().settings,
}
const { isRemoteManagedSettingsEligible } = await import(root + '/src/services/remoteManagedSettings/syncCache.ts')
const valueAfterSelection = providerKey ? process.env[providerKey] ?? null : null
const eligibleAfterSelection = isRemoteManagedSettingsEligible()
const { applySafeConfigEnvironmentVariables } = await import(root + '/src/utils/managedEnv.ts')
applySafeConfigEnvironmentVariables()
const policyValueAfterFirstSafeEnv = process.env.POLICY_HELPER_STARTUP_TEST ?? null
const eligibleAfterSafeEnv = isRemoteManagedSettingsEligible()
applySafeConfigEnvironmentVariables()
const repeatedDocument = await getStartupPolicyHelperDocument()
chain.policyDiagnostics = {
  launchValue: policyLaunchValue,
  valueAfterPass: policyValueAfterPass,
  valueAfterFirstSafeEnv: policyValueAfterFirstSafeEnv,
  valueAfterSecondSafeEnv: process.env.POLICY_HELPER_STARTUP_TEST ?? null,
}
if (settingsEnv && providerKey) {
  chain.providerDiagnostics = {
    launchValue,
    valueAfterSelection,
    eligibleAfterSelection,
    eligibleAfterSafeEnv,
    sourceAfterRepeatedSafeEnv: repeatedDocument?.source ?? null,
  }
}
console.log('__POLICY_CHAIN__' + JSON.stringify(chain))
`
  try {
    const result = Bun.spawnSync({
      cmd: [process.execPath, '-e', script],
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: root,
        CLAUDE_CONFIG_DIR: configDir,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        NODE_ENV: 'production',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const stdout = result.stdout.toString()
    if (result.exitCode !== 0) {
      throw new Error(
        `Cold remote chain exited ${result.exitCode}\nstdout: ${stdout}\nstderr: ${result.stderr.toString()}`,
      )
    }
    const marker = stdout
      .split('\n')
      .find(line => line.startsWith('__POLICY_CHAIN__'))
    if (!marker) throw new Error(`Missing chain marker in stdout: ${stdout}`)
    return JSON.parse(marker.slice('__POLICY_CHAIN__'.length))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const bgDouble = `
mock.module(root + '/src/cli/bg.js', () => ({
  psHandler: async () => { events.push('ps') },
  logsHandler: async () => { events.push('logs') },
  attachHandler: async () => { events.push('attach') },
  killHandler: async () => { events.push('kill') },
  handleBgFlag: async () => { events.push('bg') },
}))
`

const templateDouble = `
mock.module(root + '/src/cli/handlers/templateJobs.js', () => ({
  templateJobSupervisorMain: async () => { events.push('template-supervisor') },
  templatesMain: async args => { events.push('template:' + args[0]) },
}))
const actualExit = process.exit.bind(process)
process.exit = code => {
  events.push('exit:' + code)
  console.log('__POLICY_EVENTS__' + JSON.stringify(events))
  actualExit(code)
}
`

const mainAsyncDoubles = `
const actualRemoteSettings = await import(root + '/src/services/remoteManagedSettings/index.ts')
mock.module(root + '/src/services/remoteManagedSettings/index.js', () => ({
  ...actualRemoteSettings,
  loadRemoteManagedSettings: async () => {},
  refreshRemoteManagedSettings: async () => {},
}))
const actualPolicyLimits = await import(root + '/src/services/policyLimits/index.ts')
mock.module(root + '/src/services/policyLimits/index.js', () => ({
  ...actualPolicyLimits,
  loadPolicyLimits: async () => {},
  refreshPolicyLimits: async () => {},
}))
`

describe('CLI session-creation fast paths', () => {
  test('runs before creating a background session but not for ps', async () => {
    const [bg, ps] = await runCliDoublePair(
      {
        feature: 'BG_SESSIONS',
        args: ['--bg', 'echo', 'ok'],
        setup: bgDouble,
        completionEvent: 'bg',
      },
      {
        feature: 'BG_SESSIONS',
        args: ['ps'],
        setup: bgDouble,
        completionEvent: 'ps',
      },
    )
    expect(bg.events).toEqual(['config', 'mdm', 'helper:true', 'bg'])
    expect(ps.events).toEqual(['config', 'ps'])
  })

  test('runs before tmux worktree side effects', async () => {
    const result = await runCliWithPolicyHelperDouble({
      feature: 'BG_SESSIONS',
      args: ['--worktree', '--tmux'],
      completionEvent: 'worktree',
      setup: `
mock.module(root + '/src/utils/worktree.js', () => ({
  execIntoTmuxWorktree: async () => {
    events.push('worktree')
    return { handled: true }
  },
}))
`,
    })
    expect(result.events).toEqual([
      'config',
      'mdm',
      'helper:true',
      'worktree',
    ])
  })

  test('runs before a daemon worker starts its server', async () => {
    const result = await runCliWithPolicyHelperDouble({
      feature: 'DAEMON',
      args: ['--daemon-worker', 'remote-control'],
      completionEvent: 'worker:remote-control',
      setup: `
mock.module(root + '/src/daemon/workerRegistry.js', () => ({
  runDaemonWorker: async kind => { events.push('worker:' + kind) },
}))
`,
    })
    expect(result.events).toEqual([
      'config',
      'mdm',
      'helper:true',
      'worker:remote-control',
    ])
  })

  test('runs before daemon run but not daemon status', async () => {
    const setup = `
mock.module(root + '/src/utils/sinks.js', () => ({
  initSinks: () => { events.push('sinks') },
}))
mock.module(root + '/src/daemon/main.js', () => ({
  daemonMain: async args => { events.push('daemon:' + args.join(',')) },
}))
`
    const [run, status] = await runCliDoublePair(
      {
        feature: 'DAEMON',
        args: ['daemon', 'run', 'remote-control'],
        completionEvent: 'daemon:run,remote-control',
        setup,
      },
      {
        feature: 'DAEMON',
        args: ['daemon', 'status'],
        completionEvent: 'daemon:status',
        setup,
      },
    )
    expect(run.events).toEqual([
      'config',
      'mdm',
      'helper:true',
      'sinks',
      'daemon:run,remote-control',
    ])
    expect(status.events).toEqual(['config', 'sinks', 'daemon:status'])
  })

  test('runs before the real remote-control bridge without re-enabling configs', async () => {
    const result = await runCliWithPolicyHelperDouble({
      feature: 'BRIDGE_MODE',
      args: ['remote-control'],
      completionEvent: 'bridge',
      setup: `
mock.module(root + '/src/bridge/bridgeEnabled.js', () => ({
  getBridgeDisabledReason: async () => null,
  checkBridgeMinVersion: () => null,
}))
mock.module(root + '/src/bridge/types.js', () => ({
  BRIDGE_LOGIN_ERROR: 'offline login required',
}))
mock.module(root + '/src/utils/sinks.js', () => ({
  initSinks: () => { events.push('bridge') },
}))
const actualGrowthbook = await import(root + '/src/services/analytics/growthbook.ts')
mock.module(root + '/src/services/analytics/growthbook.js', () => ({
  ...actualGrowthbook,
  checkGate_CACHED_OR_BLOCKING: () => new Promise(() => {}),
}))
mock.module(root + '/src/utils/auth.js', () => ({
  getClaudeAIOAuthTokens: () => ({ accessToken: 'offline-test-token' }),
}))
mock.module(root + '/src/services/policyLimits/index.js', () => ({
  waitForPolicyLimitsToLoad: async () => {},
  isPolicyAllowed: () => true,
}))
const actualProcess = await import(root + '/src/utils/process.ts')
mock.module(root + '/src/utils/process.js', () => ({
  ...actualProcess,
  exitWithError: message => { throw new Error(message) },
}))
`,
    })
    expect(result.events).toEqual(['config', 'mdm', 'helper:true', 'bridge'])
  })

  test.each([
    {
      args: ['template-job-supervisor', '/tmp/job'],
      completionEvent: 'template-supervisor',
      expected: ['config', 'mdm', 'helper:true', 'template-supervisor'],
    },
    {
      args: ['new', 'bug-fix', 'fix', 'it'],
      completionEvent: 'exit:0',
      expected: ['config', 'mdm', 'helper:true', 'template:new', 'exit:0'],
    },
    {
      args: ['reply', 'job-1', 'continue'],
      completionEvent: 'exit:0',
      expected: ['config', 'mdm', 'helper:true', 'template:reply', 'exit:0'],
    },
    {
      args: ['list'],
      completionEvent: 'exit:0',
      expected: ['template:list', 'exit:0'],
    },
  ])(
    'runs the helper only for session-creating template path $args.0',
    async ({ args, completionEvent, expected }) => {
      const result = await runCliWithPolicyHelperDouble({
        feature: 'TEMPLATES',
        args,
        setup: templateDouble,
        completionEvent,
      })
      expect(result.events).toEqual(expected)
    },
  )

  test.each([
    {
      args: ['open-runner', 'run'],
      completionEvent: 'open-runner:run',
      expected: ['config', 'mdm', 'helper:true', 'open-runner:run'],
    },
    {
      args: ['open-runner', 'status', 'work-1'],
      completionEvent: 'open-runner:status',
      expected: ['open-runner:status'],
    },
    {
      args: ['open-runner', 'events', 'work-1'],
      completionEvent: 'open-runner:events',
      expected: ['open-runner:events'],
    },
    {
      args: ['open-runner', 'cancel', 'work-1'],
      completionEvent: 'open-runner:cancel',
      expected: ['open-runner:cancel'],
    },
  ])(
    'runs the helper only for open-runner worker path $args.1',
    async ({ args, completionEvent, expected }) => {
      const result = await runCliWithPolicyHelperDouble({
        feature: 'OPEN_RUNNER',
        args,
        completionEvent,
        setup: `
mock.module(root + '/src/open-runner/main.js', () => ({
  openRunnerMain: async args => { events.push('open-runner:' + args[0]) },
  openRunnerServerMain: async () => { events.push('open-runner-server') },
}))
`,
      })
      expect(result.events).toEqual(expected)
    },
  )

  test.each([
    ['environment-runner', 'environmentRunnerMain'],
    ['self-hosted-runner', 'selfHostedRunnerMain'],
  ])('runs the helper before the %s worker starts', async (command, handler) => {
    const result = await runCliWithPolicyHelperDouble({
      feature: 'OPEN_RUNNER',
      args: [command],
      completionEvent: `worker:${command}`,
      setup: `
mock.module(root + '/src/${command}/main.js', () => ({
  ${handler}: async () => { events.push('worker:${command}') },
}))
`,
    })
    expect(result.events).toEqual([
      'config',
      'mdm',
      'helper:true',
      `worker:${command}`,
    ])
  })

  test('uses the Commander action command for install and status helper policy', async () => {
    const [install, status] = await runCliDoublePair(
      {
        feature: 'BG_SESSIONS',
        args: ['install'],
        completionEvent: 'install',
        setup: mainAsyncDoubles + `
mock.module(root + '/src/cli/handlers/util.js', () => ({
  installHandler: async () => { events.push('install') },
}))
`,
      },
      {
        feature: 'BG_SESSIONS',
        args: ['--managed-settings', '{}', 'auth', 'status'],
        completionEvent: 'auth-status',
        setup: mainAsyncDoubles + `
mock.module(root + '/src/cli/handlers/auth.js', () => ({
  authStatus: () => { events.push('auth-status') },
}))
`,
      },
    )
    expect(install.events).toEqual([
      'mdm',
      'keychain',
      'config',
      'mdm',
      'helper:false',
      'init',
      'install',
    ])
    expect(status.events).toEqual([
      'mdm',
      'keychain',
      'init',
      'auth-status',
    ])
  })

  test('times out a hung CLI double and reaps its process and streams', async () => {
    const children: CliDoubleChild[] = []
    const closed = new Set<number>()
    const onSpawn = (child: CliDoubleChild) => {
      children.push(child)
      void child.exited.then(() => { closed.add(child.pid) })
    }
    const running = runCliWithPolicyHelperDouble({
      feature: 'BG_SESSIONS', args: ['ps'], completionEvent: 'ps', timeoutMs: 50, onSpawn,
      setup: `mock.module(root + '/src/cli/bg.js', () => ({
        psHandler: async () => { events.push('ps'); await new Promise(() => {}) },
      }))`,
    })
    void running.catch(() => {})
    try {
      expect(await waitForCliCondition(() => closed.size === 1)).toBe(true)
      await expect(running).rejects.toThrow()
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill()
      await Promise.all(children.map(child => child.exited))
      await running.catch(() => {})
    }
  })

  test('aborts and settles both CLI doubles when either parallel call fails', async () => {
    const children: CliDoubleChild[] = []
    const closed = new Set<number>()
    const onSpawn = (child: CliDoubleChild) => {
      children.push(child)
      void child.exited.then(() => { closed.add(child.pid) })
    }
    const running = runCliDoublePair(
      {
        feature: 'BG_SESSIONS', args: ['ps'], completionEvent: 'ps', onSpawn,
        setup: `mock.module(root + '/src/cli/bg.js', () => ({
          psHandler: async () => { throw new Error('injected CLI pair failure') },
        }))`,
      },
      {
        feature: 'BG_SESSIONS', args: ['ps'], completionEvent: 'ps', onSpawn,
        setup: `mock.module(root + '/src/cli/bg.js', () => ({
          psHandler: async () => { events.push('ps'); await new Promise(() => {}) },
        }))`,
      },
    )
    void running.catch(() => {})
    try {
      await expect(running).rejects.toThrow('injected CLI pair failure')
      expect(closed.size).toBe(2)
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill()
      await Promise.all(children.map(child => child.exited))
      await running.catch(() => {})
    }
  })

  test('keeps version import-free of the policy helper', async () => {
    const result = await runCliWithPolicyHelperDouble({
      feature: 'BG_SESSIONS',
      args: ['--version'],
      setup: '',
    })
    expect(result.events).toEqual([])
    expect(result.stdout).toMatch(/\(flash\)/)
  })
})

test('production cold startup allows an empty first-party configuration', async () => {
  const result = await runColdRemoteSourceChain({}, { localHelper: false })

  expect(result.selected).toBeNull()
  expect(result.serving).toBeNull()
  expect(result.runnerCalls).toBe(0)
  expect(result.policyDiagnostics).toEqual({
    launchValue: null,
    valueAfterPass: null,
    valueAfterFirstSafeEnv: null,
    valueAfterSecondSafeEnv: null,
  })
})

test('cold remote cache establishes eligibility before source selection and never runs the local helper', async () => {
  const result = await runColdRemoteSourceChain({
    policyHelpers: { default: { cleanupPeriodDays: 7 } },
  })

  expect(result).toEqual({
    selected: { source: 'remote', verified: false, approved: false },
    serving: 'default',
    runnerCalls: 0,
    composed: { cleanupPeriodDays: 7 },
    policyDiagnostics: {
      launchValue: null,
      valueAfterPass: null,
      valueAfterFirstSafeEnv: null,
      valueAfterSecondSafeEnv: null,
    },
  })
})

test.each([
  {
    name: 'Bedrock',
    settingsEnv: { CLAUDE_CODE_USE_BEDROCK: '1' },
    expectedValue: '1',
  },
  {
    name: 'custom ANTHROPIC_BASE_URL',
    settingsEnv: { ANTHROPIC_BASE_URL: 'https://settings-provider.invalid' },
    expectedValue: 'https://settings-provider.invalid',
  },
])(
  'production cold startup settings.json $name excludes remote and keeps later safe-env idempotent',
  async ({ settingsEnv, expectedValue }) => {
    const result = await runColdRemoteSourceChain(
      { policyHelpers: { default: { disableAllHooks: true } } },
      { settingsEnv },
    )

    expect(result.providerDiagnostics).toEqual({
      launchValue: null,
      valueAfterSelection: expectedValue,
      eligibleAfterSelection: false,
      eligibleAfterSafeEnv: false,
      sourceAfterRepeatedSafeEnv: 'file',
    })
    expect(result.selected).toEqual({
      source: 'file',
      verified: true,
      approved: true,
    })
    expect(result.serving).toBe('helper')
    expect(result.runnerCalls).toBe(1)
    expect(result.policyDiagnostics).toEqual({
      launchValue: null,
      valueAfterPass: null,
      valueAfterFirstSafeEnv: 'policy-only',
      valueAfterSecondSafeEnv: 'policy-only',
    })
  },
)

test.each([
  {
    name: 'hooks',
    payload: {
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'printf no' }] },
        ],
      },
    },
    dangerousKey: 'hooks',
  },
  {
    name: 'dangerous environment',
    payload: { env: { UNAPPROVED_REMOTE_SECRET: 'do-not-publish' } },
    dangerousKey: 'env',
  },
])(
  'does not publish unapproved remote static $name through the real source/runtime/composer chain',
  async ({ payload, dangerousKey }) => {
    const result = await runColdRemoteSourceChain({
      policyHelpers: { default: payload },
    })

    expect(result.selected).toEqual({
      source: 'remote',
      verified: false,
      approved: false,
    })
    expect(result.serving).toBeNull()
    expect(result.runnerCalls).toBe(0)
    expect(result.composed?.[dangerousKey]).toBeUndefined()
  },
)

async function runCliRemotePolicyChain(
  mode:
    | 'lifecycle'
    | 'interactive-refusal'
    | 'noninteractive-refusal'
    | 'gated-cleanup'
    | 'host-304-env'
    | 'sdk-304-env',
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const root = await mkdtemp(join(tmpdir(), 'policy-helper-cli-remote-'))
  const os = getPlatform()
  const remoteSettings = (path: string) => ({
    policyHelpers: {
      [os]: { path, onFailure: 'refuse', refreshIntervalMs: 60000 },
    },
  })
  const script = `
import assert from 'node:assert/strict'
import { mock } from 'bun:test'
const root = ${JSON.stringify(repoRoot)}
const mode = ${JSON.stringify(mode)}
let interactive = mode === 'interactive-refusal'
const firstSettings = ${JSON.stringify(remoteSettings('/opt/first'))}
const secondSettings = ${JSON.stringify(remoteSettings('/opt/second'))}
const refusalSettings = ${JSON.stringify(remoteSettings('/opt/refuse'))}
const responses = mode === 'lifecycle'
  ? [firstSettings, secondSettings, null, secondSettings, firstSettings]
  : mode === 'gated-cleanup'
    ? [secondSettings, firstSettings]
    : mode === 'host-304-env' || mode === 'sdk-304-env'
      ? ['not-modified', 'not-modified', 'not-modified', 'not-modified']
      : [refusalSettings, secondSettings]
if (mode === 'host-304-env' || mode === 'sdk-304-env') {
  process.env.WP1C_304_ENV = 'launch-shared'
  process.env.WP1C_304_REMOVED = 'launch-removed'
}
if (interactive || mode === 'host-304-env' || mode === 'sdk-304-env') {
  const { mkdir, writeFile } = await import('node:fs/promises')
  const configDir = process.env.CLAUDE_CONFIG_DIR
  await mkdir(configDir, { recursive: true })
  await writeFile(
    configDir + '/remote-settings.json',
    JSON.stringify(interactive ? refusalSettings : firstSettings),
  )
}
const actualAxios = (await import('axios')).default
mock.module('axios', () => ({
  default: {
    ...actualAxios,
    defaults: actualAxios.defaults,
    interceptors: actualAxios.interceptors,
    get: async () => {
      const settings = responses.shift()
      if (settings === undefined) throw new Error('unexpected offline fetch')
      if (settings === 'not-modified') return { status: 304 }
      if (settings === null) return { status: 204 }
      return {
        status: 200,
        data: { uuid: 'offline', checksum: 'offline', settings },
      }
    },
  },
}))
const actualAuth = await import(root + '/src/utils/auth.ts')
mock.module(root + '/src/utils/auth.js', () => ({
  ...actualAuth,
  checkAndRefreshOAuthTokenIfNeeded: async () => {},
  getAnthropicApiKeyWithSource: () => ({ key: 'offline-placeholder' }),
  getClaudeAIOAuthTokens: () => null,
}))
const actualProviders = await import(root + '/src/utils/model/providers.ts')
mock.module(root + '/src/utils/model/providers.js', () => ({
  ...actualProviders,
  getAPIProvider: () => 'firstParty',
  isFirstPartyAnthropicBaseUrl: () => true,
}))
const actualBootstrap = await import(root + '/src/bootstrap/state.ts')
mock.module(root + '/src/bootstrap/state.js', () => ({
  ...actualBootstrap,
  getIsInteractive: () => interactive,
}))
const actualMdm = await import(root + '/src/utils/settings/mdm/settings.ts')
mock.module(root + '/src/utils/settings/mdm/settings.js', () => ({
  ...actualMdm,
  ensureMdmSettingsLoaded: async () => {},
  getMdmSettings: () => ({ settings: {}, errors: [] }),
  getHkcuSettings: () => ({ settings: {}, errors: [] }),
}))
const runs = []
let helperEnv = 'before'
let helperRemovedEnv = 'helper-only'
mock.module(root + '/src/utils/settings/policyHelperRunner.js', () => ({
  runPolicyHelper: async config => {
    runs.push(config.path)
    if (config.path === '/opt/refuse') {
      return {
        attempts: 1,
        error: { code: 'exit_nonzero', message: 'late remote refusal' },
      }
    }
    const managedSettings = { permissions: { deny: [config.path] } }
    if (mode === 'host-304-env' || mode === 'sdk-304-env') {
      managedSettings.env = { WP1C_304_ENV: helperEnv }
      if (helperRemovedEnv !== undefined) {
        managedSettings.env.WP1C_304_REMOVED = helperRemovedEnv
      }
    }
    return {
      attempts: 1,
      output: { managedSettings },
    }
  },
}))
const hostEvents = []
let localSourceGate
let notifyLocalSourceStarted
const actualSources = await import(root + '/src/utils/settings/policyHelperSources.ts?actual')
mock.module(root + '/src/utils/settings/policyHelperSources.js', () => ({
  ...actualSources,
  getStartupPolicyHelperDocument: async () => {
    if (localSourceGate) {
      hostEvents.push('source')
      notifyLocalSourceStarted?.()
      await localSourceGate
    }
    return actualSources.getStartupPolicyHelperDocument()
  },
}))
const actualRuntime = await import(root + '/src/utils/settings/policyHelperRuntime.ts?actual')
const actualDispose = actualRuntime.disposePolicyHelper
mock.module(root + '/src/utils/settings/policyHelperRuntime.js', () => ({
  ...actualRuntime,
  disposePolicyHelper: async () => {
    hostEvents.push('dispose')
    return actualDispose()
  },
}))
const nativeSetInterval = globalThis.setInterval
let poll
globalThis.setInterval = (callback, milliseconds, ...args) => {
  const timer = nativeSetInterval(callback, milliseconds, ...args)
  if (milliseconds === 3600000) poll = callback
  return timer
}
const managed = await import(root + '/src/utils/settings/managedSettingsRuntime.ts')
managed.setFileManagedSettingsLoader(() => ({ settings: null, errors: [] }))
const { runStartupPolicyHelperPass } = await import(root + '/src/mainPolicyHelper.ts')
const runtime = await import(root + '/src/utils/settings/policyHelperRuntime.ts')
const state = await import(root + '/src/utils/settings/policyHelperState.ts')
const remote = await import(root + '/src/services/remoteManagedSettings/index.ts')
const { runCleanupFunctions } = await import(root + '/src/utils/cleanupRegistry.ts')
if (mode !== 'sdk-304-env') await runStartupPolicyHelperPass()
if (mode === 'host-304-env') {
  await remote.loadRemoteManagedSettings()
  const managedEnv = await import(root + '/src/utils/managedEnv.ts')
  managedEnv.applyConfigEnvironmentVariables()
  assert.equal(process.env.WP1C_304_ENV, 'before')
  assert.equal(process.env.WP1C_304_REMOVED, 'helper-only')
  const waitForEnvSnapshot = async expected => {
    const deadline = Date.now() + 5000
    while (
      state.getPolicyHelperSnapshot()?.output.managedSettings?.env?.WP1C_304_ENV !== expected &&
      Date.now() < deadline
    ) {
      await Bun.sleep(5)
    }
    assert.equal(
      state.getPolicyHelperSnapshot()?.output.managedSettings?.env?.WP1C_304_ENV,
      expected,
    )
  }

  helperEnv = 'after'
  helperRemovedEnv = undefined
  poll()
  await waitForEnvSnapshot('after')
  assert.equal(process.env.WP1C_304_ENV, 'after')
  assert.equal(process.env.WP1C_304_REMOVED, 'launch-removed')

  helperEnv = 'recovered'
  helperRemovedEnv = 'helper-restored'
  poll()
  await waitForEnvSnapshot('recovered')
  assert.equal(process.env.WP1C_304_ENV, 'recovered')
  assert.equal(process.env.WP1C_304_REMOVED, 'helper-restored')
  await runCleanupFunctions()
} else if (mode === 'sdk-304-env') {
  let requestControlPoll
  let controlActive = true
  const releaseControl = () => {
    controlActive = false
    requestControlPoll?.()
  }
  let markControlStarted
  const controlStarted = new Promise(resolve => { markControlStarted = resolve })
  const { createSdkQuery } = await import(root + '/src/utils/sdkQuery.ts')
  const query = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [] },
    organizationUUID: 'offline-org',
    remoteControlFactory: async () => {
      markControlStarted()
      while (controlActive) {
        await new Promise(resolve => { requestControlPoll = resolve })
        if (controlActive) poll()
      }
      return null
    },
  })
  let enabling
  let verifiedDecisions = 0
  const unsubscribeObserver = remote.subscribeRemotePolicyDecisions(decision => {
    if (decision.verified) verifiedDecisions++
  })
  const waitForDecision = async expected => {
    const deadline = Date.now() + 5000
    while (verifiedDecisions < expected && Date.now() < deadline) await Bun.sleep(5)
    assert.equal(verifiedDecisions, expected)
  }
  try {
    await query.getSettings()
    await remote.loadRemoteManagedSettings()
    await waitForDecision(1)
    assert.equal(process.env.WP1C_304_ENV, 'launch-shared')
    assert.equal(process.env.WP1C_304_REMOVED, 'launch-removed')

    helperEnv = 'after'
    helperRemovedEnv = undefined
    enabling = query.enableRemoteControl(true)
    await controlStarted
    requestControlPoll()
    await waitForDecision(2)
    assert.equal(process.env.WP1C_304_ENV, 'after')
    assert.equal(process.env.WP1C_304_REMOVED, 'launch-removed')

    helperEnv = 'recovered'
    helperRemovedEnv = 'helper-restored'
    requestControlPoll()
    await waitForDecision(3)
    assert.equal(process.env.WP1C_304_ENV, 'recovered')
    assert.equal(process.env.WP1C_304_REMOVED, 'helper-restored')

    releaseControl()
    await assert.rejects(enabling, /Remote control initialization failed/)
    enabling = undefined
    helperEnv = 'idle-final'
    helperRemovedEnv = undefined
    poll()
    await waitForDecision(4)
    assert.equal(process.env.WP1C_304_ENV, 'recovered')
    assert.equal(process.env.WP1C_304_REMOVED, 'helper-restored')
    assert.equal(
      (await query.getSettings()).effective.env?.WP1C_304_ENV,
      'idle-final',
    )
  } finally {
    unsubscribeObserver()
    releaseControl()
    if (enabling) await enabling.catch(() => {})
    await query.return(undefined).catch(() => {})
    remote.stopBackgroundPolling()
  }
} else if (mode === 'lifecycle') {
  await runStartupPolicyHelperPass()
  await remote.loadRemoteManagedSettings()
  assert.equal(state.getPolicyHelperSnapshot()?.source, 'remote')
  assert.equal(state.getPolicyHelperSnapshot()?.config?.path, '/opt/first')
  assert.ok(state.getPolicyHelperState().refreshTimer)
  assert.deepEqual(managed.composePolicySettings().settings, {
    permissions: { deny: ['/opt/first'] },
  })
  assert.deepEqual(runs, ['/opt/first'])

  await remote.loadRemoteManagedSettings()
  assert.equal(state.getPolicyHelperSnapshot()?.config?.path, '/opt/second')
  assert.deepEqual(runs, ['/opt/first', '/opt/second'])
  assert.deepEqual(managed.composePolicySettings().settings, {
    permissions: { deny: ['/opt/second'] },
  })

  assert.equal(typeof poll, 'function')
  poll()
  const deadline = Date.now() + 5000
  while (state.getPolicyHelperSnapshot() && Date.now() < deadline) {
    await Bun.sleep(5)
  }
  assert.equal(state.getPolicyHelperSnapshot(), undefined)
  assert.equal(state.getPolicyHelperState().refreshTimer, undefined)
  assert.equal(managed.composePolicySettings().settings?.permissions, undefined)

  await remote.loadRemoteManagedSettings()
  assert.equal(state.getPolicyHelperSnapshot()?.config?.path, '/opt/second')
  await runCleanupFunctions()
  assert.equal(state.getPolicyHelperSnapshot(), undefined)
  assert.equal(state.getPolicyHelperState().refreshTimer, undefined)
  await remote.loadRemoteManagedSettings()
  assert.deepEqual(runs, ['/opt/first', '/opt/second', '/opt/second'])
  assert.equal(state.getPolicyHelperSnapshot(), undefined)
  await runCleanupFunctions()
} else if (mode === 'gated-cleanup') {
  managed.setFileManagedSettingsLoader(() => ({
    settings: { policyHelper: { path: '/opt/late-local', refreshIntervalMs: 60000 } },
    errors: [],
  }))
  let releaseSource
  localSourceGate = new Promise(resolve => { releaseSource = resolve })
  const sourceStarted = new Promise(resolve => {
    notifyLocalSourceStarted = resolve
  })
  const clearing = remote.clearRemoteManagedSettingsCache()
  await sourceStarted
  let cleanupDone = false
  const cleanup = runCleanupFunctions().then(() => { cleanupDone = true })
  const deadline = Date.now() + 2000
  while (!hostEvents.includes('dispose') && Date.now() < deadline) {
    await Bun.sleep(1)
  }
  assert.deepEqual(hostEvents, ['source', 'dispose'])
  assert.equal(cleanupDone, false)
  releaseSource()
  await clearing
  await cleanup
  assert.deepEqual(hostEvents, ['source', 'dispose', 'dispose'])
  assert.deepEqual(runs, [])
  assert.equal(state.getPolicyHelperSnapshot(), undefined)
  assert.equal(state.getPolicyHelperState().refreshTimer, undefined)
  assert.equal(managed.composePolicySettings().settings?.permissions, undefined)

  await remote.loadRemoteManagedSettings()
  assert.deepEqual(runs, [])
  assert.equal(state.getPolicyHelperSnapshot(), undefined)
  assert.equal(state.getPolicyHelperState().refreshTimer, undefined)

  localSourceGate = undefined
  managed.setFileManagedSettingsLoader(() => ({ settings: null, errors: [] }))
  await runStartupPolicyHelperPass()
  await runStartupPolicyHelperPass()
  await remote.loadRemoteManagedSettings()
  assert.deepEqual(runs, ['/opt/first'])
  assert.equal(state.getPolicyHelperSnapshot()?.config?.path, '/opt/first')
  assert.ok(state.getPolicyHelperState().refreshTimer)
  await runCleanupFunctions()
  await runCleanupFunctions()
  assert.deepEqual(hostEvents, ['source', 'dispose', 'dispose', 'dispose', 'dispose'])
  assert.equal(state.getPolicyHelperSnapshot(), undefined)
  assert.equal(state.getPolicyHelperState().refreshTimer, undefined)
} else {
  await remote.loadRemoteManagedSettings()
  if (mode === 'interactive-refusal') {
    let localRuns = 0
    const pass = {
      document: {
        source: 'file',
        settings: { policyHelper: { path: '/opt/local' } },
        verified: true,
        approved: true,
      },
      platform: ${JSON.stringify(os)},
      runner: async () => {
        localRuns++
        return { attempts: 1, output: { managedSettings: { cleanupPeriodDays: 1 } } }
      },
      schedule: false,
    }
    await assert.rejects(runtime.runPolicyHelperPass(pass), /late remote refusal/)
    assert.equal(localRuns, 0)
    await runtime.runPolicyHelperPass(pass)
    assert.equal(localRuns, 1)

    responses.unshift(refusalSettings)
    await remote.loadRemoteManagedSettings()
    interactive = false
    await remote.loadRemoteManagedSettings()
    assert.equal(state.getPolicyHelperSnapshot()?.config?.path, '/opt/second')
    await runtime.runPolicyHelperPass(pass)
    assert.equal(localRuns, 2)
    await runCleanupFunctions()
  }
}
console.log('__CLI_REMOTE__' + JSON.stringify({ runs }))
process.exit(0)
`
  try {
    const child = Bun.spawn({
      cmd: [process.execPath, '-e', script],
      cwd: repoRoot,
      timeout: 4000,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: root,
        CLAUDE_CONFIG_DIR: join(root, '.claude'),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        ANTHROPIC_API_KEY: 'offline-test-placeholder',
        NODE_ENV: 'test',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const exitCode = await child.exited
    return {
      stdout: await child.stdout.text(),
      stderr: await child.stderr.text(),
      exitCode,
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('real CLI host arms, replaces, poll-retires, and cleans up remote helpers without a local helper', async () => {
  const result = await runCliRemotePolicyChain('lifecycle')
  expect(result.stderr).toBe('')
  expect(result.exitCode).toBe(0)
})

test('real host background 304 passes apply, remove, and restore changed helper env', async () => {
  const result = await runCliRemotePolicyChain('host-304-env')
  expect(result.stderr).toBe('')
  expect(result.exitCode).toBe(0)
})

test('real SDK background 304 passes apply changed env only for the active owner', async () => {
  const result = await runCliRemotePolicyChain('sdk-304-env')
  expect(result.stderr).toBe('')
  expect(result.exitCode).toBe(0)
})

test('real CLI host awaits a gated local unshadow, disposes last, and can initialize again', async () => {
  const result = await runCliRemotePolicyChain('gated-cleanup')
  expect(result.stderr).toBe('')
  expect(result.exitCode).toBe(0)
})

test('interactive CLI preserves one pending late refusal and lets a new remote decision supersede it', async () => {
  const result = await runCliRemotePolicyChain('interactive-refusal')
  expect(result.stderr).toBe('')
  expect(result.exitCode).toBe(0)
})

test('noninteractive CLI uses the existing exit path for a late remote refusal', async () => {
  const result = await runCliRemotePolicyChain('noninteractive-refusal')
  expect(result.exitCode).toBe(1)
  expect(result.stderr).toContain('late remote refusal')
})

test('real file-source helper finishes and publishes policy before BG dispatch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'policy-helper-cli-real-'))
  const marker = join(root, 'helper-ran')
  const helper = join(root, 'helper.sh')
  await writeFile(
    helper,
    `#!/bin/sh\nprintf ran > ${JSON.stringify(marker)}\nprintf '%s' '{"managedSettings":{"disableAllHooks":true}}'\n`,
    { mode: 0o755 },
  )

  const script = `
import { mock } from 'bun:test'
const root = ${JSON.stringify(repoRoot)}
const events = []
const actualMdm = await import(root + '/src/utils/settings/mdm/settings.ts')
mock.module(root + '/src/services/remoteManagedSettings/syncCache.js', () => ({
  isRemoteManagedSettingsEligible: () => false,
}))
mock.module(root + '/src/utils/settings/mdm/settings.js', () => ({
  ...actualMdm,
  ensureMdmSettingsLoaded: async () => {},
}))
const actualConfig = await import(root + '/src/utils/config.ts')
mock.module(root + '/src/utils/config.js', () => ({
  ...actualConfig,
  enableConfigs: () => {},
}))
mock.module(root + '/src/cli/bg.js', () => ({
  handleBgFlag: async () => {
    const { composePolicySettings } = await import(root + '/src/utils/settings/managedSettingsRuntime.ts')
    events.push('bg:' + composePolicySettings().settings?.disableAllHooks)
  },
}))
await import(root + '/src/mainManagedSettings.ts')
const managedSettingsRuntime = await import(root + '/src/utils/settings/managedSettingsRuntime.ts')
managedSettingsRuntime.setFileManagedSettingsLoader(() => ({
  settings: { policyHelper: { path: ${JSON.stringify(helper)}, timeoutMs: 2000 } },
  errors: [],
}))
process.argv = [process.execPath, root + '/src/entrypoints/cli.tsx', '--bg']
await import(root + '/src/entrypoints/cli.tsx')
const deadline = Date.now() + 5000
while (events.length === 0 && Date.now() < deadline) await Bun.sleep(5)
console.log('__POLICY_EVENTS__' + JSON.stringify(events))
`
  try {
    const result = Bun.spawnSync({
      cmd: [process.execPath, '--feature=BG_SESSIONS', '-e', script],
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: root,
        CLAUDE_CONFIG_DIR: join(root, '.claude'),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        ANTHROPIC_API_KEY: 'offline-test-placeholder',
        NODE_ENV: 'test',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(result.stderr.toString()).toBe('')
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toString()).toContain('__POLICY_EVENTS__["bg:true"]')
    expect(await readFile(marker, 'utf8')).toBe('ran')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
