import { execa } from 'execa'
import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { performance } from 'node:perf_hooks'
import { logForDebugging } from '../debug.js'
import { getPlatform } from '../platform.js'
import {
  POLICY_HELPER_DEFAULT_TIMEOUT_MS,
  POLICY_HELPER_MAX_OUTPUT_BYTES,
  parsePolicyHelperEnvelope,
  validatePolicyHelperPath,
  type HelperConfig,
  type HelperOutput,
  type HelperRunErrorCode,
  type PolicyHelperOsKey,
} from './policyHelperConfig.js'

export type PolicyHelperRunResult = {
  output?: HelperOutput
  attempts: number
  error?: { code: HelperRunErrorCode; message: string }
}
export type PolicyHelperRunnerOptions = {
  fromPerOs: boolean
  remote?: boolean
  signal?: AbortSignal
  isCurrent?: () => boolean
  sleep?: (ms: number) => Promise<void>
  env?: NodeJS.ProcessEnv
}

export function policyHelperRetryDelay(
  attempt: number,
  random = Math.random(),
): number {
  const exponential = Math.min(4000, 500 * 2 ** attempt)
  return Math.max(250, Math.floor(exponential * (0.5 + random)))
}

function retryable(code: HelperRunErrorCode): boolean {
  return (
    code === 'exit_nonzero' ||
    code === 'timed_out' ||
    code === 'not_a_file' ||
    code === 'interpreter_unavailable'
  )
}

function abortError(): { code: HelperRunErrorCode; message: string } {
  return { code: 'aborted', message: 'policy helper execution was cancelled' }
}

export async function runPolicyHelper(
  config: HelperConfig,
  options: PolicyHelperRunnerOptions,
): Promise<PolicyHelperRunResult> {
  const retries = Math.min(config.retries ?? 0, 5)
  const sleep =
    options.sleep ??
    (ms => new Promise<void>(resolve => setTimeout(resolve, ms)))
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    if (options.signal?.aborted || options.isCurrent?.() === false) {
      return { attempts: attempt, error: abortError() }
    }
    const result = await runAttempt(config, options)
    if (!result.error) return { ...result, attempts: attempt }
    if (
      attempt > retries ||
      !retryable(result.error.code) ||
      options.isCurrent?.() === false
    ) {
      return { ...result, attempts: attempt }
    }
    await sleep(policyHelperRetryDelay(attempt - 1))
  }
  throw new Error('unreachable')
}

async function runAttempt(
  config: HelperConfig,
  options: PolicyHelperRunnerOptions,
): Promise<Omit<PolicyHelperRunResult, 'attempts'>> {
  const platform = getPlatform() as PolicyHelperOsKey
  if (!options.fromPerOs && config.script !== undefined) {
    return {
      error: {
        code: 'bad_path',
        message: 'inline scripts are not supported on singular policyHelper',
      },
    }
  }
  if (config.path) {
    const pathError = validatePolicyHelperPath(
      config.path,
      platform,
      options.fromPerOs,
      options.remote === true,
    )
    if (pathError) return { error: { code: 'bad_path', message: pathError } }
  }
  const timeoutMs = config.timeoutMs ?? POLICY_HELPER_DEFAULT_TIMEOUT_MS
  const started = performance.now()
  let plan: { file: string; args: string[]; input?: string }
  if (config.script !== undefined) {
    if (config.interpreter === 'sh') {
      plan = { file: '/bin/sh', args: ['-s'], input: config.script }
    } else {
      const interpreter = resolvePwshPath()
      if (!interpreter) {
        return {
          error: {
            code: 'interpreter_unavailable',
            message: 'pwsh is unavailable at its fixed install locations',
          },
        }
      }
      plan = {
        file: interpreter,
        args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '-'],
        input: config.script,
      }
    }
  } else if (
    process.platform === 'win32' &&
    config.path?.toLowerCase().endsWith('.ps1')
  ) {
    const interpreter = resolvePwshPath()
    if (!interpreter) {
      return {
        error: {
          code: 'interpreter_unavailable',
          message: 'pwsh is unavailable at its fixed install locations',
        },
      }
    }
    plan = {
      file: interpreter,
      args: [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-File',
        config.path,
      ],
      input: undefined,
    }
  } else {
    plan = { file: config.path!, args: [], input: undefined }
  }
  if (config.script === undefined) {
    try {
      const info = await withTimeout(stat(plan.file), timeoutMs, options.signal)
      if (!info.isFile()) {
        return {
          error: {
            code: 'not_a_file',
            message: `path is not a regular file: ${plan.file}`,
          },
        }
      }
    } catch (error) {
      return {
        error: {
          code: 'not_a_file',
          message: `cannot stat path: ${error instanceof Error ? error.message : String(error)}`,
        },
      }
    }
  }
  const remaining = Math.max(
    1,
    Math.ceil(timeoutMs - (performance.now() - started)),
  )
  const cwd = process.platform === 'win32' ? dirname(plan.file) : '/'
  const result = await execa(plan.file, plan.args, {
    cwd,
    env: {
      ...(options.remote
        ? sanitizeRemoteHelperEnvironment(options.env ?? process.env)
        : (options.env ?? process.env)),
      CLAUDE_CODE_VERSION: '2.1.311',
    },
    extendEnv: false,
    timeout: remaining,
    maxBuffer: POLICY_HELPER_MAX_OUTPUT_BYTES,
    reject: false,
    cancelSignal: options.signal,
    stdin: plan.input === undefined ? 'ignore' : 'pipe',
    input: plan.input,
  })
  const stdout = typeof result.stdout === 'string' ? result.stdout : ''
  const stderr = typeof result.stderr === 'string' ? result.stderr : ''
  if (stderr) logForDebugging(`policyHelper stderr: ${stderr}`)
  if (result.isMaxBuffer) {
    const stream = stderr.length > stdout.length ? 'stderr' : 'stdout'
    return {
      error: {
        code: 'oversize',
        message: `${stream} exceeded ${POLICY_HELPER_MAX_OUTPUT_BYTES} bytes`,
      },
    }
  }
  if (result.timedOut) {
    return {
      error: {
        code: 'timed_out',
        message: `timed out after ${timeoutMs}ms`,
      },
    }
  }
  if (result.isCanceled) return { error: abortError() }
  if (result.exitCode !== 0) {
    return {
      error: {
        code: 'exit_nonzero',
        message: `exited with code ${result.exitCode ?? 1}: ${stderr || stdout || result.shortMessage || ''}`,
      },
    }
  }
  const parsed = parsePolicyHelperEnvelope(stdout)
  if (parsed.error) return { error: parsed.error }
  return { output: parsed.output }
}

function resolvePwshPath(): string | null {
  const candidates = [
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'C:\\Program Files (x86)\\PowerShell\\7\\pwsh.exe',
  ]
  return candidates.find(candidate => existsSync(candidate)) ?? null
}

const REMOTE_SECRET_NAME =
  /(TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|API_KEY|SESSION_KEY|PRIVATE_KEY)/i

export function sanitizeRemoteHelperEnvironment(
  input: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const output: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(input)) {
    if (REMOTE_SECRET_NAME.test(key)) continue
    if (key === 'PATH' || key === 'PSModulePath') continue
    output[key] = value
  }
  output.PATH =
    process.platform === 'win32'
      ? 'C:\\Windows\\System32;C:\\Windows\\System32\\WindowsPowerShell\\v1.0'
      : '/usr/local/bin:/usr/bin:/bin'
  output.LC_ALL = 'C'
  output.GIT_CONFIG_NOSYSTEM = '1'
  output.PYTHONNOUSERSITE = '1'
  return output
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${timeoutMs}ms`)),
          timeoutMs,
        )
        signal?.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        })
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
