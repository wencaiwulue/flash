import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'

type Source =
  | 'userSettings'
  | 'projectSettings'
  | 'localSettings'
  | 'flagSettings'
  | 'policySettings'

type SourceSettings = { env?: Record<string, string> }
let sources: Partial<Record<Source, SourceSettings>>
let enabled: Set<Source>
let globalEnv: Record<string, string>
let configureError: Error | undefined
let restoreCalls = 0

mock.module('../src/utils/settings/settings.ts', () => ({
  getSettingsForSource: (source: Source) => sources[source] ?? null,
  getSettings_DEPRECATED: () => ({
    env: Object.assign(
      {},
      ...([
        'userSettings', 'projectSettings', 'localSettings',
        'flagSettings', 'policySettings',
      ] as const)
        .filter(source => enabled.has(source))
        .map(source => sources[source]?.env ?? {}),
    ),
  }),
}))
mock.module('../src/utils/settings/constants.ts', () => ({
  isSettingSourceEnabled: (source: Source) => enabled.has(source),
}))
mock.module('../src/utils/config.ts', () => ({
  getGlobalConfig: () => ({ env: globalEnv }),
}))
mock.module('../src/utils/platform.ts', () => ({
  getPlatform: () => 'windows',
}))
mock.module('../src/services/remoteManagedSettings/syncCache.ts', () => ({
  isRemoteManagedSettingsEligible: () => false,
}))
mock.module('../src/utils/caCerts.ts', () => ({ clearCACertsCache: () => {} }))
mock.module('../src/utils/mtls.ts', () => ({ clearMTLSCache: () => {} }))
mock.module('../src/utils/proxy.ts', () => ({
  clearProxyCache: () => {},
  configureGlobalAgents: () => {
    if (configureError) throw configureError
  },
  restoreEnvironmentNetworkState: () => {
    restoreCalls++
  },
}))

const {
  applyConfigEnvironmentVariables,
  applyEffectiveSettingsEnvironment,
  applySafeConfigEnvironmentVariables,
  protectLaunchEnvironmentKeys,
  releaseSettingsEnvironment,
  resetSettingsEnvironmentForTests,
} = await import('../src/utils/managedEnv.ts')

const keys = [
  'WP1_EXISTING', 'WP1_DELETE', 'WP1_NEW', 'WP1_UNTOUCHED',
  'wp1_existing',
  'WP1_SOURCE', 'WP1_PROJECT', 'WP1_UNTRUSTED', 'WP1_EMPTY',
  'WP1_NONSTRING', 'BAD-NAME', 'OTEL_LOGS_EXPORTER',
  'OTEL_METRICS_EXPORTER', 'OTEL_TRACES_EXPORTER',
  'OTEL_LOG_USER_PROMPTS', 'OTEL_LOG_TOOL_CONTENT',
  'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_PROJECT_DIR_NAME',
  'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
  'CLAUDE_CODE_ENVIRONMENT_KIND',
  'ANTHROPIC_UNIX_SOCKET', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_REMOTE',
  'CLAUDE_CODE_IS_COWORK', 'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_TRANSCRIPT_LOCAL_GC',
] as const
const original = new Map(keys.map(key => [key, process.env[key]]))

beforeEach(() => {
  resetSettingsEnvironmentForTests()
  for (const key of keys) delete process.env[key]
  sources = {}
  enabled = new Set([
    'userSettings', 'projectSettings', 'localSettings',
    'flagSettings', 'policySettings',
  ])
  globalEnv = {}
  configureError = undefined
  restoreCalls = 0
})

afterEach(() => {
  resetSettingsEnvironmentForTests()
  for (const key of keys) {
    const value = original.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('settings-owned environment lifecycle', () => {
  test('applies new and changed values', () => {
    process.env.WP1_EXISTING = 'shell-old'
    applyEffectiveSettingsEnvironment({
      WP1_EXISTING: 'settings-new',
      WP1_NEW: 'created',
    })
    expect(process.env.WP1_EXISTING).toBe('settings-new')
    expect(process.env.WP1_NEW).toBe('created')
  })

  test('restores shell original and deletes newly introduced keys on removal', () => {
    process.env.WP1_EXISTING = 'shell-old'
    applyEffectiveSettingsEnvironment({
      WP1_EXISTING: 'settings-new',
      WP1_NEW: 'created',
    })
    applyEffectiveSettingsEnvironment({})
    expect(process.env.WP1_EXISTING).toBe('shell-old')
    expect(process.env.WP1_NEW).toBeUndefined()
  })

  test('does not restore over a later external write', () => {
    applyEffectiveSettingsEnvironment({ WP1_UNTOUCHED: 'from-settings' })
    process.env.WP1_UNTOUCHED = 'external-after'
    applyEffectiveSettingsEnvironment({})
    expect(process.env.WP1_UNTOUCHED).toBe('external-after')
  })

  test('keeps explicitly launch-protected keys unchanged', () => {
    process.env.WP1_EXISTING = 'launch-value'
    protectLaunchEnvironmentKeys(['WP1_EXISTING'])
    applyEffectiveSettingsEnvironment({ WP1_EXISTING: 'settings-value' })
    expect(process.env.WP1_EXISTING).toBe('launch-value')
  })

  test('releases settings-only keys before an SDK query scope exits', () => {
    applyEffectiveSettingsEnvironment({ WP1_NEW: 'created' })
    releaseSettingsEnvironment()
    expect(process.env.WP1_NEW).toBeUndefined()
  })

  test('restores the host network snapshot even when rebuilding throws', () => {
    configureError = new Error('invalid proxy')
    try {
      expect(() => releaseSettingsEnvironment({
        proxy: undefined,
        httpAgent: undefined,
        httpsAgent: undefined,
        dispatcher: {} as never,
      })).toThrow('invalid proxy')
      expect(restoreCalls).toBe(1)
    } finally {
      configureError = undefined
    }
  })

  test('tracks deletion through the real settings consumer', () => {
    process.env.WP1_EXISTING = 'shell-old'
    sources.userSettings = { env: { WP1_EXISTING: 'settings-new' } }
    applySafeConfigEnvironmentVariables()
    expect(process.env.WP1_EXISTING).toBe('settings-new')
    sources.userSettings = { env: {} }
    applyConfigEnvironmentVariables()
    expect(process.env.WP1_EXISTING).toBe('shell-old')
  })
})

describe('settings source rules', () => {
  test('applies trusted precedence and only pre-trust OTEL off exceptions', () => {
    sources.userSettings = { env: {
      WP1_SOURCE: 'user',
      WP1_PROJECT: 'user',
      WP1_UNTRUSTED: 'user',
      OTEL_LOGS_EXPORTER: 'otlp',
      OTEL_LOG_USER_PROMPTS: '1',
      OTEL_METRICS_EXPORTER: 'user',
    } }
    sources.projectSettings = { env: {
      WP1_PROJECT: 'project',
      WP1_UNTRUSTED: 'project',
      OTEL_LOGS_EXPORTER: 'none',
      OTEL_LOG_USER_PROMPTS: '0',
      OTEL_LOG_TOOL_CONTENT: '1',
      OTEL_METRICS_EXPORTER: 'none',
    } }
    sources.flagSettings = { env: { OTEL_METRICS_EXPORTER: 'otlp' } }
    sources.policySettings = { env: { WP1_SOURCE: 'managed' } }

    applySafeConfigEnvironmentVariables()
    expect(process.env.WP1_SOURCE).toBe('managed')
    expect(process.env.WP1_PROJECT).toBe('user')
    expect(process.env.WP1_UNTRUSTED).toBe('user')
    expect(process.env.OTEL_LOGS_EXPORTER).toBe('none')
    expect(process.env.OTEL_LOG_USER_PROMPTS).toBe('0')
    expect(process.env.OTEL_LOG_TOOL_CONTENT).toBeUndefined()
    expect(process.env.OTEL_METRICS_EXPORTER).toBe('otlp')

    applyConfigEnvironmentVariables()
    expect(process.env.WP1_PROJECT).toBe('project')
    expect(process.env.WP1_UNTRUSTED).toBe('project')
    expect(process.env.OTEL_LOG_TOOL_CONTENT).toBe('1')
  })

  test('does not let a project OTEL off exception override the launch environment', () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp'
    sources.projectSettings = { env: { OTEL_LOGS_EXPORTER: 'none' } }
    applySafeConfigEnvironmentVariables()
    expect(process.env.OTEL_LOGS_EXPORTER).toBe('otlp')
    applyConfigEnvironmentVariables()
    expect(process.env.OTEL_LOGS_EXPORTER).toBe('otlp')
  })

  test('honors canonical project < local < flag < managed order after trust', () => {
    sources.userSettings = { env: { WP1_SOURCE: 'user' } }
    sources.projectSettings = { env: { WP1_SOURCE: 'project' } }
    sources.localSettings = { env: { WP1_SOURCE: 'local' } }
    sources.flagSettings = { env: { WP1_SOURCE: 'flag' } }
    applyConfigEnvironmentVariables()
    expect(process.env.WP1_SOURCE).toBe('flag')
    sources.policySettings = { env: { WP1_SOURCE: 'managed' } }
    applyConfigEnvironmentVariables()
    expect(process.env.WP1_SOURCE).toBe('managed')
  })

  test('does not read a disabled user source', () => {
    enabled.delete('userSettings')
    sources.userSettings = { env: { WP1_SOURCE: 'user' } }
    applyConfigEnvironmentVariables()
    expect(process.env.WP1_SOURCE).toBeUndefined()
  })

  test('captures Desktop spawn keys as launch-protected', () => {
    process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop'
    process.env.WP1_EXISTING = 'desktop'
    sources.userSettings = { env: { WP1_EXISTING: 'settings' } }
    applySafeConfigEnvironmentVariables()
    expect(process.env.WP1_EXISTING).toBe('desktop')
  })

  test('captures self-hosted runner spawn keys as launch-protected', () => {
    process.env.CLAUDE_CODE_ENVIRONMENT_KIND = 'byoc'
    process.env.WP1_EXISTING = 'runner'
    sources.userSettings = { env: { WP1_EXISTING: 'settings' } }
    applySafeConfigEnvironmentVariables()
    expect(process.env.WP1_EXISTING).toBe('runner')
  })

  test('protects launch keys from case variants on Windows', () => {
    process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop'
    process.env.WP1_EXISTING = 'desktop'
    sources.userSettings = { env: { wp1_existing: 'settings' } }
    applySafeConfigEnvironmentVariables()
    expect(process.env.WP1_EXISTING).toBe('desktop')
    expect(process.env.wp1_existing).toBeUndefined()
  })

  test('records only the original baseline for two case variants in one application', () => {
    process.env.WP1_EXISTING = 'host-original'
    applyEffectiveSettingsEnvironment({
      WP1_EXISTING: 'from-user',
      wp1_existing: 'from-project',
    })
    // Model Windows' single case-insensitive environment slot for restoration.
    delete process.env.wp1_existing
    process.env.WP1_EXISTING = 'from-project'
    applyEffectiveSettingsEnvironment({})
    expect(process.env.WP1_EXISTING).toBe('host-original')
  })

  test('filters ignored or invalid entries while preserving user routing and empty strings', () => {
    sources.userSettings = { env: {
      CLAUDE_CONFIG_DIR: '/tmp/must-not-move',
      CLAUDE_CODE_PROJECT_DIR_NAME: 'must-not-apply',
      CLAUDE_CODE_REMOTE: '1',
      CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/must-not-apply',
      CLAUDE_CODE_TRANSCRIPT_LOCAL_GC: '0',
      ANTHROPIC_BASE_URL: 'http://localhost.invalid',
      WP1_EMPTY: '',
      'BAD-NAME': 'bad',
      WP1_NONSTRING: 42 as unknown as string,
    } }
    sources.policySettings = { env: { CLAUDE_CODE_TRANSCRIPT_LOCAL_GC: '1' } }
    applySafeConfigEnvironmentVariables()
    expect(process.env.CLAUDE_CONFIG_DIR).toBeUndefined()
    expect(process.env.CLAUDE_CODE_PROJECT_DIR_NAME).toBeUndefined()
    expect(process.env.CLAUDE_CODE_REMOTE).toBeUndefined()
    expect(process.env.CLAUDE_CODE_MESSAGING_SOCKET).toBeUndefined()
    expect(process.env.CLAUDE_CODE_TRANSCRIPT_LOCAL_GC).toBe('1')
    expect(process.env.ANTHROPIC_BASE_URL).toBe('http://localhost.invalid')
    expect(process.env.WP1_EMPTY).toBe('')
    expect(process.env['BAD-NAME']).toBeUndefined()
    expect(process.env.WP1_NONSTRING).toBeUndefined()

    sources.policySettings = { env: { CLAUDE_CODE_TRANSCRIPT_LOCAL_GC: '0' } }
    applySafeConfigEnvironmentVariables()
    expect(process.env.CLAUDE_CODE_TRANSCRIPT_LOCAL_GC).toBeUndefined()
  })
})
