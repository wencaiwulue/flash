import { isRemoteManagedSettingsEligible } from '../services/remoteManagedSettings/syncCache.js'
import { clearCACertsCache } from './caCerts.js'
import { getStartupConfigHomeSettings } from './configHomeSettings.js'
import { getGlobalConfig } from './config.js'
import { logForDebugging } from './debug.js'
import {
  getClaudeConfigHomeRestartWarning,
  isEnvDefinedFalsy,
  isEnvTruthy,
} from './envUtils.js'
import {
  isProviderManagedEnvVar,
  isSettingsEnvVarIgnored,
  isValidSettingsEnvVarName,
} from './managedEnvConstants.js'
import { clearMTLSCache } from './mtls.js'
import {
  clearProxyCache,
  configureGlobalAgents,
  restoreEnvironmentNetworkState,
  type EnvironmentNetworkState,
} from './proxy.js'
import { getPlatform } from './platform.js'
import {
  isSettingSourceEnabled,
  type SettingSource,
} from './settings/constants.js'
import { getSettingsForSource } from './settings/settings.js'

/**
 * `claude ssh` remote: ANTHROPIC_UNIX_SOCKET routes auth through a -R forwarded
 * socket to a local proxy, and the launcher sets a handful of placeholder auth
 * env vars that the remote's ~/.claude settings.env MUST NOT clobber (see
 * isAnthropicAuthEnabled). Strip them from any settings-sourced env object.
 */
export function withoutSSHTunnelVars(
  env: Record<string, string> | undefined,
): Record<string, string> {
  if (!env || !process.env.ANTHROPIC_UNIX_SOCKET) return env || {}
  const {
    ANTHROPIC_UNIX_SOCKET: _1,
    ANTHROPIC_BASE_URL: _2,
    ANTHROPIC_API_KEY: _3,
    ANTHROPIC_AUTH_TOKEN: _4,
    CLAUDE_CODE_OAUTH_TOKEN: _5,
    ...rest
  } = env
  return rest
}

/**
 * When the host owns inference routing (sets
 * CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST in spawn env), strip
 * provider-selection / model-default vars from settings-sourced env so a
 * user's ~/.claude/settings.json can't redirect requests away from the
 * host-configured provider.
 */
function withoutHostManagedProviderVars(
  env: Record<string, string> | undefined,
): Record<string, string> {
  if (!env) return {}
  if (!isEnvTruthy(process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST)) {
    return env
  }
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (!isProviderManagedEnvVar(key)) {
      out[key] = value
    }
  }
  return out
}

/**
 * Snapshot of env keys present before any settings.env is applied — for CCD,
 * these are the keys the desktop host set to orchestrate the subprocess.
 * Settings must not override them (OTEL_LOGS_EXPORTER=console would corrupt
 * the stdio JSON-RPC transport). Keys added LATER by user/project settings
 * are not in this set, so mid-session settings.json changes still apply.
 * Lazy-captured on first applySafeConfigEnvironmentVariables() call.
 */
function settingsEnvKey(key: string): string {
  return getPlatform() === 'windows' ? key.toUpperCase() : key
}

function isLaunchEnvironmentProtected(key: string): boolean {
  return settingsEnvLaunchProtected.has(settingsEnvKey(key))
}

function withoutCcdSpawnEnvKeys(
  env: Record<string, string> | undefined,
): Record<string, string> {
  if (!env) return {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (!isLaunchEnvironmentProtected(key)) out[key] = value
  }
  return out
}

/**
 * Compose the strip filters applied to every settings-sourced env object.
 */
function filterSettingsEnv(
  env: Record<string, string> | undefined,
  source: string,
): Record<string, string> {
  const valid: Record<string, string> = {}
  for (const [key, value] of Object.entries(env ?? {})) {
    if (!isValidSettingsEnvVarName(key) || typeof value !== 'string') {
      logForDebugging(`Ignoring invalid settings env key: ${key}`)
      continue
    }
    if (isSettingsEnvVarIgnored(key, value, source)) {
      logForDebugging(`Ignoring settings env key: ${key}`)
      continue
    }
    valid[key] = value
  }
  return withoutCcdSpawnEnvKeys(
    withoutHostManagedProviderVars(withoutSSHTunnelVars(valid)),
  )
}

const settingsEnvBaseline = new Map<string, string | undefined>()
const settingsEnvLastApplied = new Map<string, string>()
const settingsEnvLaunchProtected = new Set<string>()
let preSettingsLaunchEnv: Readonly<Record<string, string | undefined>> | undefined
let lastPolicyEnvironment: Record<string, string> = {}

export function protectLaunchEnvironmentKeys(keys: Iterable<string>): void {
  for (const key of keys) settingsEnvLaunchProtected.add(settingsEnvKey(key))
}

export function applyEffectiveSettingsEnvironment(
  values: Record<string, string>,
): void {
  const valueKeys = new Set(Object.keys(values).map(settingsEnvKey))
  for (const [key, applied] of settingsEnvLastApplied) {
    if (valueKeys.has(key) || isLaunchEnvironmentProtected(key)) {
      continue
    }
    if (process.env[key] !== applied) continue
    const original = settingsEnvBaseline.get(key)
    if (original === undefined) delete process.env[key]
    else process.env[key] = original
  }

  const ownedIdentities = new Set(settingsEnvLastApplied.keys())
  for (const [key, value] of Object.entries(values)) {
    const identity = settingsEnvKey(key)
    if (isLaunchEnvironmentProtected(key)) continue
    if (!ownedIdentities.has(identity)) {
      settingsEnvBaseline.set(identity, process.env[key])
      ownedIdentities.add(identity)
    }
    process.env[key] = value
  }

  settingsEnvLastApplied.clear()
  for (const [key, value] of Object.entries(values)) {
    if (!isLaunchEnvironmentProtected(key)) {
      settingsEnvLastApplied.set(settingsEnvKey(key), value)
    }
  }
}

function rebuildEnvironmentNetworkClients(): void {
  clearCACertsCache()
  clearMTLSCache()
  clearProxyCache()
  configureGlobalAgents()
}

export function releaseSettingsEnvironment(
  hostNetworkState?: EnvironmentNetworkState,
): void {
  applyEffectiveSettingsEnvironment({})
  settingsEnvBaseline.clear()
  settingsEnvLastApplied.clear()
  settingsEnvLaunchProtected.clear()
  preSettingsLaunchEnv = undefined
  lastPolicyEnvironment = {}
  try {
    rebuildEnvironmentNetworkClients()
  } finally {
    if (hostNetworkState) restoreEnvironmentNetworkState(hostNetworkState)
  }
}

export function resetSettingsEnvironmentForTests(): void {
  releaseSettingsEnvironment()
}

function isProjectTelemetryOff(key: string, value: string): boolean {
  const upper = key.toUpperCase()
  if (
    upper === 'OTEL_LOGS_EXPORTER' ||
    upper === 'OTEL_METRICS_EXPORTER' ||
    upper === 'OTEL_TRACES_EXPORTER'
  ) {
    return value.toLowerCase() === 'none'
  }
  return (
    upper === 'OTEL_LOG_USER_PROMPTS' ||
    upper === 'OTEL_LOG_TOOL_CONTENT' ||
    upper === 'OTEL_LOG_TOOL_DETAILS'
  ) && isEnvDefinedFalsy(value)
}

function hasLaunchEnvironmentKey(key: string): boolean {
  const upper = key.toUpperCase()
  return Object.keys(preSettingsLaunchEnv ?? {}).some(
    launchKey => launchKey.toUpperCase() === upper,
  )
}

function collectEffectiveSettingsEnvironment(
  trusted: boolean,
): Record<string, string> {
  const values: Record<string, string> = {}
  const read = (source: SettingSource): Record<string, string> =>
    isSettingSourceEnabled(source)
      ? filterSettingsEnv(getSettingsForSource(source)?.env, source)
      : {}

  Object.assign(values, read('userSettings'))
  for (const source of ['projectSettings', 'localSettings'] as const) {
    for (const [key, value] of Object.entries(read(source))) {
      const telemetryOff = isProjectTelemetryOff(key, value)
      if (telemetryOff && hasLaunchEnvironmentKey(key)) continue
      if (trusted || telemetryOff) values[key] = value
    }
  }
  Object.assign(values, read('flagSettings'))
  return values
}

function collectPolicySettingsEnvironment(): Record<string, string> {
  return isSettingSourceEnabled('policySettings')
    ? filterSettingsEnv(getSettingsForSource('policySettings')?.env, 'policySettings')
    : {}
}

/**
 * Apply global and pre-trust settings without reading policySettings. Startup
 * policy source selection shares this phase so provider configuration is visible
 * before remote-managed eligibility is evaluated. Once a full/safe application
 * has established policy env, reapply that snapshot without reading policySettings
 * so repeated source selection cannot transiently remove it. Project/local sources
 * contribute only the documented telemetry-off exceptions.
 */
export function applyPrePolicyConfigEnvironmentVariables(): void {
  const firstApplication = preSettingsLaunchEnv === undefined
  preSettingsLaunchEnv ??= { ...process.env }
  if (
    firstApplication &&
    (process.env.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop' ||
      process.env.CLAUDE_CODE_ENVIRONMENT_KIND === 'byoc')
  ) {
    protectLaunchEnvironmentKeys(Object.keys(process.env))
  }

  applyEffectiveSettingsEnvironment({
    ...filterSettingsEnv(getGlobalConfig().env, 'globalConfig'),
    ...collectEffectiveSettingsEnvironment(false),
    ...lastPolicyEnvironment,
  })
}

/**
 * Apply pre-trust settings in two phases so user/flag provider configuration is
 * visible before remote-managed eligibility is evaluated. Project/local sources
 * contribute only the documented telemetry-off exceptions in this phase.
 */
export function applySafeConfigEnvironmentVariables(): void {
  applyPrePolicyConfigEnvironmentVariables()
  isRemoteManagedSettingsEligible()
  lastPolicyEnvironment = collectPolicySettingsEnvironment()
  applyEffectiveSettingsEnvironment({
    ...filterSettingsEnv(getGlobalConfig().env, 'globalConfig'),
    ...collectEffectiveSettingsEnvironment(false),
    ...lastPolicyEnvironment,
  })
}

/**
 * Apply all enabled sources after trust, restore removed settings-owned keys,
 * and rebuild clients whose TLS/proxy behavior depends on the new environment.
 */
export function applyConfigEnvironmentVariables(): void {
  const warning = getClaudeConfigHomeRestartWarning(
    getStartupConfigHomeSettings(),
  )
  if (warning) logForDebugging(warning, { level: 'warn' })

  lastPolicyEnvironment = collectPolicySettingsEnvironment()
  applyEffectiveSettingsEnvironment({
    ...filterSettingsEnv(getGlobalConfig().env, 'globalConfig'),
    ...collectEffectiveSettingsEnvironment(true),
    ...lastPolicyEnvironment,
  })

  rebuildEnvironmentNetworkClients()
}
