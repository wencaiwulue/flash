import path from 'node:path'
import { z } from 'zod/v4'
import { getPlatform } from '../platform.js'
import type { SettingsJson } from './types.js'
import { SettingsSchema } from './types.js'
import type { ValidationError } from './validation.js'

export const POLICY_HELPER_MAX_OUTPUT_BYTES = 1_048_576
export const POLICY_HELPER_DEFAULT_TIMEOUT_MS = 10_000
export const POLICY_HELPER_OS_KEYS = [
  'macos',
  'linux',
  'windows',
  'wsl',
] as const
export type PolicyHelperOsKey = (typeof POLICY_HELPER_OS_KEYS)[number]
export type HelperRunErrorCode =
  | 'bad_path'
  | 'not_a_file'
  | 'interpreter_unavailable'
  | 'exit_nonzero'
  | 'timed_out'
  | 'oversize'
  | 'parse_failed'
  | 'envelope_invalid'
  | 'schema_rejected'
  | 'aborted'
export type HelperDiagnostic = ValidationError & {
  startupFatal?: boolean
  statusOnly?: boolean
}
export type HelperConfig = {
  path?: string
  script?: string
  interpreter?: 'sh' | 'pwsh'
  timeoutMs?: number
  refreshIntervalMs?: number
  retries?: number
  outputBehavior?: 'replace' | 'merge'
  onFailure?: 'continue' | 'refuse'
}
export type HelperOutput = {
  managedSettings?: SettingsJson
  claudeMd?: string
  appendSystemPrompt?: string
}
export type StaticPolicyPayload = {
  sourceField: string
  settings: SettingsJson
  mergesOutput: boolean
  warnings: HelperDiagnostic[]
}
export type HelperEntry = HelperConfig & {
  defaultSettings?: StaticPolicyPayload
}
export type PolicyHelpersDocument = {
  entries: Partial<Record<PolicyHelperOsKey, HelperEntry>>
  defaultPayload?: StaticPolicyPayload
  diagnostics: HelperDiagnostic[]
}
export type HelperParseFailure = {
  error: { code: HelperRunErrorCode; message: string }
  output?: never
}
export type HelperParseSuccess = { output: HelperOutput; error?: never }

export function validatePolicyHelperPath(
  value: string,
  platform: PolicyHelperOsKey,
  fromPerOs = false,
  remote = false,
): string | null {
  const windows = platform === 'windows'
  if (
    value.length === 0 ||
    value.length > 1024 ||
    /[\p{Cc}\p{Cf}  ]/u.test(value)
  ) {
    return 'path must not contain control, separator, or invisible characters'
  }
  const api = windows ? path.win32 : path.posix
  if (!api.isAbsolute(value)) return 'path must be absolute'
  if (!windows && value.length > 1 && value.endsWith('/')) {
    return 'path must be in normalized form'
  }
  if (api.normalize(value) !== value) return 'path must be in normalized form'
  if (windows) {
    if (
      value.startsWith('\\\\?\\') ||
      /^[A-Za-z]:[^\\/]/.test(value) ||
      /^[\\/][^\\/]/.test(value)
    ) {
      return 'path must be drive-qualified and normalized'
    }
    const suffix = fromPerOs ? /\.(exe|ps1)$/i : /\.exe$/i
    if (!suffix.test(value)) {
      return `path must end in ${fromPerOs ? '.exe or .ps1' : '.exe'}`
    }
    if (value.slice(2).split(/[\\/]/).some(part => /[.:]$|[ ]$/.test(part))) {
      return 'path contains an invalid Windows component'
    }
    if (remote && value.startsWith('\\\\')) {
      return 'remote helper path must not be UNC'
    }
  } else {
    if (
      /^\/(proc|dev\/fd|net|Network\/Servers|\.vol|\.file|\.nofollow|\.resolve)(\/|$)/.test(
        value,
      )
    ) {
      return remote
        ? 'remote helper path must not use a network or kernel magic-link root'
        : 'path must not use a network automount or kernel magic-link root'
    }
  }
  return null
}

const singularSchema = z
  .object({
    path: z.string(),
    timeoutMs: z.number().int().min(1000).optional(),
    refreshIntervalMs: z
      .union([z.literal(0), z.number().int().min(60000)])
      .optional(),
  })
  .strip()

export function parseSingularPolicyHelper(input: unknown): {
  config: HelperConfig | null
  diagnostics: HelperDiagnostic[]
} {
  const ignoredDiagnostics: HelperDiagnostic[] = []
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    for (const key of [
      'script',
      'outputBehavior',
      'onFailure',
      'retries',
      'defaultSettings',
    ]) {
      if (key in input) {
        ignoredDiagnostics.push({
          path: `policyHelper.${key}`,
          message: `${key} is not supported on policyHelper; ignoring it`,
          severity: 'warning',
        })
      }
    }
  }
  const parsed = singularSchema.safeParse(input)
  if (!parsed.success) {
    return {
      config: null,
      diagnostics: [
        ...ignoredDiagnostics,
        {
          path: 'policyHelper',
          message: parsed.error.issues[0]?.message ?? 'invalid policyHelper',
        },
      ],
    }
  }
  const pathError = validatePolicyHelperPath(
    parsed.data.path,
    getPlatform() as PolicyHelperOsKey,
  )
  if (pathError) {
    return {
      config: null,
      diagnostics: [
        ...ignoredDiagnostics,
        { path: 'policyHelper.path', message: pathError },
      ],
    }
  }
  return { config: { ...parsed.data }, diagnostics: ignoredDiagnostics }
}

const entrySchema = z
  .object({
    path: z.string().optional(),
    script: z.string().min(1).max(65536).optional(),
    interpreter: z.enum(['sh', 'pwsh']).optional(),
    timeoutMs: z.number().int().min(1000).optional(),
    refreshIntervalMs: z
      .union([z.literal(0), z.number().int().min(60000)])
      .optional(),
    retries: z
      .number()
      .int()
      .min(0)
      .transform(value => Math.min(value, 5))
      .optional(),
    outputBehavior: z.enum(['replace', 'merge']).optional(),
    onFailure: z.enum(['continue', 'refuse']).optional(),
    defaultSettings: z.unknown().optional(),
  })
  .strip()
  .superRefine((entry, context) => {
    if (entry.path !== undefined && entry.script !== undefined) {
      context.addIssue({
        code: 'custom',
        message: 'exactly one of path/script must be configured',
      })
    }
    if ((entry.script === undefined) !== (entry.interpreter === undefined)) {
      context.addIssue({
        code: 'custom',
        message: 'script and interpreter must be configured together',
      })
    }
    if (
      entry.path === undefined &&
      entry.script === undefined &&
      entry.defaultSettings === undefined
    ) {
      context.addIssue({
        code: 'custom',
        message: 'entry must carry a helper and/or defaultSettings',
      })
    }
    if (entry.script !== undefined) {
      if (
        entry.script.includes('\0') ||
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]/.test(
          entry.script,
        )
      ) {
        context.addIssue({
          code: 'custom',
          message: 'script must be valid UTF-8 without NUL or lone surrogates',
        })
      }
    }
  })

function parseStaticPayload(
  input: unknown,
  sourceField: string,
  mergesOutput: boolean,
): StaticPolicyPayload | { error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: `${sourceField} must be a managed-settings object` }
  }
  const clone = structuredClone(input) as Record<string, unknown>
  for (const key of ['policyHelper', 'policyHelpers']) {
    delete clone[key]
  }
  for (const key of [
    'path',
    'managedSettings',
    'claudeMd',
    'appendSystemPrompt',
    'script',
    'interpreter',
    'outputBehavior',
    'onFailure',
    'retries',
    'timeoutMs',
    'refreshIntervalMs',
    'defaultSettings',
    'macos',
    'linux',
    'windows',
    'wsl',
    'default',
  ]) {
    if (key in clone) return { error: `${sourceField} must not contain ${key}` }
  }
  const parsed = SettingsSchema().safeParse(clone)
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'invalid static payload' }
  }
  return { sourceField, settings: parsed.data, mergesOutput, warnings: [] }
}

export function parsePolicyHelpers(input: unknown): PolicyHelpersDocument {
  const result: PolicyHelpersDocument = { entries: {}, diagnostics: [] }
  if (input === undefined || input === null) return result
  if (typeof input !== 'object' || Array.isArray(input)) {
    result.diagnostics.push({
      path: 'policyHelpers',
      message: 'expected an OS entry map',
      startupFatal: true,
    })
    return result
  }
  const raw = input as Record<string, unknown>
  for (const key of POLICY_HELPER_OS_KEYS) {
    const value = raw[key]
    if (value === undefined || value === null) continue
    if (typeof value !== 'object' || Array.isArray(value)) {
      result.diagnostics.push({
        path: `policyHelpers.${key}`,
        message: 'expected an OS entry object',
        startupFatal: true,
      })
      continue
    }
    const rawEntry = value as Record<string, unknown>
    if (
      rawEntry.onFailure !== undefined &&
      rawEntry.onFailure !== 'continue' &&
      rawEntry.onFailure !== 'refuse'
    ) {
      result.diagnostics.push({
        path: `policyHelpers.${key}.onFailure`,
        message: 'invalid value; treating as refuse',
        severity: 'warning',
      })
    }
    const parsed = entrySchema.safeParse({
      ...rawEntry,
      onFailure:
        rawEntry.onFailure === 'continue'
          ? 'continue'
          : rawEntry.onFailure === 'refuse'
            ? 'refuse'
            : rawEntry.onFailure === undefined
              ? undefined
              : 'refuse',
    })
    const outputBehaviorValid =
      rawEntry.outputBehavior === undefined ||
      rawEntry.outputBehavior === 'replace' ||
      rawEntry.outputBehavior === 'merge'
    const staticResult =
      rawEntry.defaultSettings === undefined || !outputBehaviorValid
        ? undefined
        : parseStaticPayload(
            rawEntry.defaultSettings,
            `policyHelpers.${key}.defaultSettings`,
            rawEntry.outputBehavior === 'merge',
          )
    if (staticResult && 'error' in staticResult) {
      result.diagnostics.push({
        path: `policyHelpers.${key}.defaultSettings`,
        message: staticResult.error,
        startupFatal: true,
      })
    }
    if (!parsed.success) {
      result.diagnostics.push({
        path: `policyHelpers.${key}`,
        message: parsed.error.issues[0]?.message ?? 'invalid helper entry',
        startupFatal: true,
      })
      if (staticResult && !('error' in staticResult)) {
        result.entries[key] = { defaultSettings: staticResult }
      }
      continue
    }
    if (parsed.data.path) {
      const pathError = validatePolicyHelperPath(parsed.data.path, key, true)
      if (pathError) {
        result.diagnostics.push({
          path: `policyHelpers.${key}.path`,
          message: pathError,
          startupFatal: true,
        })
        if (staticResult && !('error' in staticResult)) {
          result.entries[key] = { defaultSettings: staticResult }
        }
        continue
      }
    }
    const expectedInterpreter = key === 'windows' ? 'pwsh' : 'sh'
    if (
      parsed.data.interpreter !== undefined &&
      parsed.data.interpreter !== expectedInterpreter
    ) {
      result.diagnostics.push({
        path: `policyHelpers.${key}.interpreter`,
        message: `interpreter must be ${expectedInterpreter} on ${key}`,
        startupFatal: true,
      })
      if (staticResult && !('error' in staticResult)) {
        result.entries[key] = { defaultSettings: staticResult }
      }
      continue
    }
    if (
      key === 'windows' &&
      parsed.data.script &&
      /[^\x00-\x7F]/.test(parsed.data.script)
    ) {
      result.diagnostics.push({
        path: `policyHelpers.${key}.script`,
        message: 'script must be ASCII-only on Windows',
        startupFatal: true,
      })
      if (staticResult && !('error' in staticResult)) {
        result.entries[key] = { defaultSettings: staticResult }
      }
      continue
    }
    const { defaultSettings: _rawPayload, ...config } = parsed.data
    result.entries[key] = {
      ...config,
      ...(staticResult && !('error' in staticResult)
        ? { defaultSettings: staticResult }
        : {}),
    }
  }
  if (raw.default !== undefined && raw.default !== null) {
    const fallback = parseStaticPayload(raw.default, 'policyHelpers.default', false)
    if ('error' in fallback) {
      result.diagnostics.push({
        path: 'policyHelpers.default',
        message: fallback.error,
        startupFatal: true,
      })
    } else {
      result.defaultPayload = fallback
    }
  }
  return result
}

export function parseHelperManagedSettings(
  input: unknown,
  sourceField: string,
): { settings: SettingsJson; warnings: HelperDiagnostic[] } | { error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: `${sourceField} must be a settings object` }
  }
  const clone = structuredClone(input) as Record<string, unknown>
  const warnings: HelperDiagnostic[] = []
  for (const key of ['policyHelper', 'policyHelpers']) {
    if (key in clone) {
      delete clone[key]
      warnings.push({
        path: sourceField,
        message: `stripped ${key} (no recursion)`,
        severity: 'warning',
      })
    }
  }
  const parsed = SettingsSchema().safeParse(clone)
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'invalid settings' }
  }
  return { settings: parsed.data, warnings }
}

export function parsePolicyHelperEnvelope(
  stdout: string,
): HelperParseSuccess | HelperParseFailure {
  let raw: unknown
  try {
    raw = JSON.parse(stdout)
  } catch {
    return {
      error: { code: 'parse_failed', message: 'stdout is not a JSON object' },
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      error: { code: 'parse_failed', message: 'stdout is not a JSON object' },
    }
  }
  const envelope = z
    .object({
      managedSettings: z.unknown().optional(),
      claudeMd: z.string().optional(),
      appendSystemPrompt: z.string().optional(),
    })
    .strip()
    .safeParse(raw)
  if (!envelope.success) {
    return { error: { code: 'envelope_invalid', message: envelope.error.message } }
  }
  const output: HelperOutput = {}
  if (envelope.data.managedSettings !== undefined) {
    const parsed = parseHelperManagedSettings(
      envelope.data.managedSettings,
      'policyHelper',
    )
    if ('error' in parsed) {
      return { error: { code: 'schema_rejected', message: parsed.error } }
    }
    output.managedSettings = parsed.settings
  }
  if (envelope.data.claudeMd !== undefined) {
    output.claudeMd = envelope.data.claudeMd
  }
  if (envelope.data.appendSystemPrompt !== undefined) {
    output.appendSystemPrompt = envelope.data.appendSystemPrompt
  }
  return { output }
}
