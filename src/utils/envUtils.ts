import memoize from 'lodash-es/memoize.js'
import { homedir } from 'os'
import { isAbsolute, join } from 'path'
import { checkProtectedNamespace } from './protectedNamespace.js'

export type ClaudeConfigHomeSettings = {
  user?: string
  managed?: string
}

export type ClaudeConfigHomeResolution = {
  path: string
  source: 'launch' | 'managed' | 'user' | 'default'
}

let pinnedConfigHome: string | undefined
let pinnedConfigHomeSource: ClaudeConfigHomeResolution['source'] | undefined
let launchConfigHome: string | undefined

export function getCurrentHomeDir(): string {
  // Bun caches os.homedir() at process startup. SDK query options can
  // deliberately replace HOME/USERPROFILE later, so honor the scoped value.
  return process.platform === 'win32'
    ? process.env.USERPROFILE || homedir()
    : process.env.HOME || homedir()
}

function getDefaultConfigHome(): string {
  return join(getCurrentHomeDir(), '.claude')
}

export function resolveClaudeConfigHome(
  settings: ClaudeConfigHomeSettings = {},
): ClaudeConfigHomeResolution {
  const launch = process.env.CLAUDE_CONFIG_DIR
  const source = launch !== undefined
    ? 'launch'
    : settings.managed !== undefined
      ? 'managed'
      : settings.user !== undefined
        ? 'user'
        : 'default'
  const candidate = source === 'launch'
    ? launch
    : source === 'managed'
      ? settings.managed
      : source === 'user'
        ? settings.user
        : getDefaultConfigHome()
  if (!candidate?.trim() || !isAbsolute(candidate)) {
    throw new Error('CLAUDE_CONFIG_DIR must be a non-empty absolute path')
  }
  return { path: candidate.normalize('NFC'), source }
}

// Memoized: 150+ callers, many on hot paths. Before startup pinning, tests and
// SDK query scopes key off the env var; afterwards the pinned path is the key.
export const getClaudeConfigHomeDir = memoize(
  (): string => {
    if (pinnedConfigHome !== undefined) return pinnedConfigHome
    return (process.env.CLAUDE_CONFIG_DIR ?? getDefaultConfigHome()).normalize('NFC')
  },
  () => pinnedConfigHome ?? process.env.CLAUDE_CONFIG_DIR ?? `<default:${getDefaultConfigHome()}>`,
)

export function pinClaudeConfigHome(
  settingsOrResolution: ClaudeConfigHomeSettings | ClaudeConfigHomeResolution = {},
): void {
  const resolved = 'path' in settingsOrResolution
    ? settingsOrResolution
    : resolveClaudeConfigHome(settingsOrResolution)
  if (pinnedConfigHome !== undefined) {
    if (pinnedConfigHome !== resolved.path) {
      throw new Error('CLAUDE_CONFIG_DIR changed after startup; restart flash')
    }
    return
  }
  pinnedConfigHome = resolved.path
  pinnedConfigHomeSource = resolved.source
  launchConfigHome = process.env.CLAUDE_CONFIG_DIR
  getClaudeConfigHomeDir.cache?.clear?.()
}

export function isClaudeConfigHomePinned(): boolean {
  return pinnedConfigHome !== undefined
}

export function hasExplicitClaudeConfigHome(): boolean {
  return pinnedConfigHomeSource !== undefined
    ? pinnedConfigHomeSource !== 'default'
    : process.env.CLAUDE_CONFIG_DIR !== undefined
}

export function getClaudeConfigHomeRestartWarning(
  settings: ClaudeConfigHomeSettings = {},
): string | undefined {
  if (pinnedConfigHome === undefined) return undefined
  const resolved = resolveClaudeConfigHome(settings)
  const explicitChange =
    process.env.CLAUDE_CONFIG_DIR !== launchConfigHome ||
    settings.managed !== undefined ||
    settings.user !== undefined
  if (explicitChange && resolved.path !== pinnedConfigHome) {
    return 'CLAUDE_CONFIG_DIR changed after startup; restart flash to use the new location'
  }
  return undefined
}

export function unpinClaudeConfigHome(): void {
  pinnedConfigHome = undefined
  pinnedConfigHomeSource = undefined
  launchConfigHome = undefined
  getClaudeConfigHomeDir.cache?.clear?.()
}

export function resetClaudeConfigHomeForTests(): void {
  unpinClaudeConfigHome()
}

export function getTeamsDir(): string {
  return join(getClaudeConfigHomeDir(), 'teams')
}

/**
 * Check if NODE_OPTIONS contains a specific flag.
 * Splits on whitespace and checks for exact match to avoid false positives.
 */
export function hasNodeOption(flag: string): boolean {
  const nodeOptions = process.env.NODE_OPTIONS
  if (!nodeOptions) {
    return false
  }
  return nodeOptions.split(/\s+/).includes(flag)
}

export function isEnvTruthy(envVar: string | boolean | undefined): boolean {
  if (!envVar) return false
  if (typeof envVar === 'boolean') return envVar
  const normalizedValue = envVar.toLowerCase().trim()
  return ['1', 'true', 'yes', 'on'].includes(normalizedValue)
}

export function isEnvDefinedFalsy(
  envVar: string | boolean | undefined,
): boolean {
  if (envVar === undefined) return false
  if (typeof envVar === 'boolean') return !envVar
  if (!envVar) return false
  const normalizedValue = envVar.toLowerCase().trim()
  return ['0', 'false', 'no', 'off'].includes(normalizedValue)
}

/**
 * --bare / CLAUDE_CODE_SIMPLE — skip hooks, LSP, plugin sync, skill dir-walk,
 * attribution, background prefetches, and ALL keychain/credential reads.
 * Auth is strictly ANTHROPIC_API_KEY env or apiKeyHelper from --settings.
 * Explicit CLI flags (--plugin-dir, --add-dir, --mcp-config) still honored.
 * ~30 gates across the codebase.
 *
 * Checks argv directly (in addition to the env var) because several gates
 * run before main.tsx's action handler sets CLAUDE_CODE_SIMPLE=1 from --bare
 * — notably startKeychainPrefetch() at main.tsx top-level.
 */
export function isBareMode(): boolean {
  return (
    isEnvTruthy(process.env.CLAUDE_CODE_SIMPLE) ||
    process.argv.includes('--bare')
  )
}

/**
 * Parses an array of environment variable strings into a key-value object
 * @param envVars Array of strings in KEY=VALUE format
 * @returns Object with key-value pairs
 */
export function parseEnvVars(
  rawEnvArgs: string[] | undefined,
): Record<string, string> {
  const parsedEnv: Record<string, string> = {}

  // Parse individual env vars
  if (rawEnvArgs) {
    for (const envStr of rawEnvArgs) {
      const [key, ...valueParts] = envStr.split('=')
      if (!key || valueParts.length === 0) {
        throw new Error(
          `Invalid environment variable format: ${envStr}, environment variables should be added as: -e KEY1=value1 -e KEY2=value2`,
        )
      }
      parsedEnv[key] = valueParts.join('=')
    }
  }
  return parsedEnv
}

/**
 * Get the AWS region with fallback to default
 * Matches the Anthropic Bedrock SDK's region behavior
 */
export function getAWSRegion(): string {
  return process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1'
}

/**
 * Get the default Vertex AI region
 */
export function getDefaultVertexRegion(): string {
  return process.env.CLOUD_ML_REGION || 'us-east5'
}

/**
 * Check if bash commands should maintain project working directory (reset to original after each command)
 * @returns true if CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR is set to a truthy value
 */
export function shouldMaintainProjectWorkingDir(): boolean {
  return isEnvTruthy(process.env.CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR)
}

/**
 * Check if running on Homespace (ant-internal cloud environment)
 */
export function isRunningOnHomespace(): boolean {
  return (
    process.env.USER_TYPE === 'ant' &&
    isEnvTruthy(process.env.COO_RUNNING_ON_HOMESPACE)
  )
}

/**
 * Conservative check for whether flash is running inside a protected
 * (privileged or ASL3+) COO namespace or cluster.
 *
 * Conservative means: when signals are ambiguous, assume protected. We would
 * rather over-report protected usage than miss it. Unprotected environments
 * are homespace, namespaces on the open allowlist, and no k8s/COO signals
 * at all (laptop/local dev).
 *
 * Used for telemetry to measure auto-mode usage in sensitive environments.
 */
export function isInProtectedNamespace(): boolean {
  return checkProtectedNamespace()
}

// @[MODEL LAUNCH]: Add a Vertex region override env var for the new model.
/**
 * Model prefix → env var for Vertex region overrides.
 * Order matters: more specific prefixes must come before less specific ones
 * (e.g., 'claude-opus-4-1' before 'claude-opus-4').
 */
const VERTEX_REGION_OVERRIDES: ReadonlyArray<[string, string]> = [
  ['claude-haiku-4-5', 'VERTEX_REGION_CLAUDE_HAIKU_4_5'],
  ['claude-3-5-haiku', 'VERTEX_REGION_CLAUDE_3_5_HAIKU'],
  ['claude-3-5-sonnet', 'VERTEX_REGION_CLAUDE_3_5_SONNET'],
  ['claude-3-7-sonnet', 'VERTEX_REGION_CLAUDE_3_7_SONNET'],
  ['claude-opus-4-1', 'VERTEX_REGION_CLAUDE_4_1_OPUS'],
  ['claude-opus-4', 'VERTEX_REGION_CLAUDE_4_0_OPUS'],
  ['claude-sonnet-4-6', 'VERTEX_REGION_CLAUDE_4_6_SONNET'],
  ['claude-sonnet-4-5', 'VERTEX_REGION_CLAUDE_4_5_SONNET'],
  ['claude-sonnet-4', 'VERTEX_REGION_CLAUDE_4_0_SONNET'],
]

/**
 * Get the Vertex AI region for a specific model.
 * Different models may be available in different regions.
 */
export function getVertexRegionForModel(
  model: string | undefined,
): string | undefined {
  if (model) {
    const match = VERTEX_REGION_OVERRIDES.find(([prefix]) =>
      model.startsWith(prefix),
    )
    if (match) {
      return process.env[match[1]] || getDefaultVertexRegion()
    }
  }
  return getDefaultVertexRegion()
}
