import { execa } from 'execa'
import { realpathSync, statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { posix as posixPath, win32 as win32Path } from 'node:path'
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
  statFile?: typeof stat
  now?: () => number
}

type HelperPlan = {
  file: string
  args: string[]
  input?: string
  routedInterpreter?: 'sh' | 'pwsh'
  ps1Path?: string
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

function defaultSleep(
  ms: number,
  signal?: AbortSignal,
  isCurrent?: () => boolean,
): Promise<void> {
  return new Promise(resolve => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (poll) clearInterval(poll)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    const poll = isCurrent
      ? setInterval(() => {
          if (isCurrent() === false) finish()
        }, 10)
      : undefined
    if (signal?.aborted) finish()
    else signal?.addEventListener('abort', finish, { once: true })
  })
}

export async function runPolicyHelper(
  config: HelperConfig,
  options: PolicyHelperRunnerOptions,
): Promise<PolicyHelperRunResult> {
  const retries = Math.min(config.retries ?? 0, 5)
  const sleep =
    options.sleep ??
    (ms => defaultSleep(ms, options.signal, options.isCurrent))
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    if (options.signal?.aborted || options.isCurrent?.() === false) {
      return { attempts: attempt, error: abortError() }
    }
    const result = await runAttempt(config, options)
    if (!result.error) return { ...result, attempts: attempt }
    if (options.signal?.aborted || options.isCurrent?.() === false) {
      return { ...result, attempts: attempt, error: abortError() }
    }
    if (attempt > retries || !retryable(result.error.code)) {
      return { ...result, attempts: attempt }
    }
    await sleep(policyHelperRetryDelay(attempt - 1))
    if (options.signal?.aborted || options.isCurrent?.() === false) {
      return { ...result, attempts: attempt, error: abortError() }
    }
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
  const now = options.now ?? (() => performance.now())
  const started = now()
  let plan: HelperPlan
  if (config.script !== undefined) {
    if (config.interpreter === 'sh') {
      plan = {
        file: '/bin/sh',
        args: ['-s'],
        input: config.script,
        routedInterpreter: 'sh',
      }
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
        args: powerShellArguments(),
        input: config.script,
        routedInterpreter: 'pwsh',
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
      args: powerShellArguments(config.path),
      input: undefined,
      routedInterpreter: 'pwsh',
      ps1Path: config.path,
    }
  } else {
    plan = { file: config.path!, args: [], input: undefined }
  }
  if (config.script === undefined) {
    try {
      const info = await withTimeout(
        (options.statFile ?? stat)(plan.file),
        timeoutMs,
        options.signal,
      )
      if (!info.isFile()) {
        return {
          error: {
            code: 'not_a_file',
            message: `path is not a regular file: ${plan.file}`,
          },
        }
      }
    } catch (error) {
      if (
        options.signal?.aborted ||
        (error instanceof Error && error.message === 'aborted')
      ) {
        return { error: abortError() }
      }
      return {
        error: {
          code: 'not_a_file',
          message: `cannot stat path: ${error instanceof Error ? error.message : String(error)}`,
        },
      }
    }
  }
  const remaining = Math.ceil(timeoutMs - (now() - started))
  if (remaining <= 0) {
    return {
      error: {
        code: 'not_a_file',
        message: `cannot stat path (timed out after ${timeoutMs} ms): ${plan.file}`,
      },
    }
  }
  const cwd = helperWorkingDirectory(
    config,
    plan,
    options.remote === true,
    process.platform,
  )
  if (cwd === null) {
    return {
      error: {
        code: 'bad_path',
        message: 'remote-armed helper has no path',
      },
    }
  }
  const baseEnvironment = options.remote
    ? sanitizeRemoteHelperEnvironment(options.env ?? process.env)
    : (options.env ?? process.env)
  const result = await execa(plan.file, plan.args, {
    cwd,
    env: {
      ...sanitizeInterpreterEnvironment(baseEnvironment, plan),
      CLAUDE_CODE_VERSION: '2.1.311',
    },
    extendEnv: false,
    timeout: remaining,
    maxBuffer: POLICY_HELPER_MAX_OUTPUT_BYTES,
    // Binary strings keep execa's maxBuffer accounting at one code unit per byte.
    encoding: 'latin1',
    reject: false,
    cancelSignal: options.signal,
    stdin: plan.input === undefined ? 'ignore' : 'pipe',
    input: plan.input,
  })
  const stdoutBytes = Buffer.from(result.stdout ?? '', 'latin1')
  const stderrBytes = Buffer.from(result.stderr ?? '', 'latin1')
  const stdout = stdoutBytes.toString('utf8')
  const stderr = stderrBytes.toString('utf8')
  if (stderr) logForDebugging(`policyHelper stderr: ${stderr}`)
  if (
    result.isMaxBuffer ||
    stdoutBytes.byteLength > POLICY_HELPER_MAX_OUTPUT_BYTES ||
    stderrBytes.byteLength > POLICY_HELPER_MAX_OUTPUT_BYTES ||
    Buffer.byteLength(stdout, 'utf8') > POLICY_HELPER_MAX_OUTPUT_BYTES ||
    Buffer.byteLength(stderr, 'utf8') > POLICY_HELPER_MAX_OUTPUT_BYTES
  ) {
    const stream =
      stderrBytes.byteLength > stdoutBytes.byteLength ? 'stderr' : 'stdout'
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

export function helperWorkingDirectory(
  config: Pick<HelperConfig, 'path'>,
  plan: Pick<HelperPlan, 'file' | 'input'>,
  remote: boolean,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (remote && plan.input === undefined) {
    if (config.path === undefined) return null
    return (platform === 'win32' ? win32Path : posixPath).dirname(config.path)
  }
  return platform === 'win32' ? win32Path.dirname(plan.file) : '/'
}

export function powerShellArguments(ps1Path?: string): string[] {
  const expression =
    ps1Path === undefined
      ? 'Invoke-Expression (@($input) -join [char]10)'
      : '& ($env:CLAUDE_CODE_POLICY_HELPER_PS1_PATH)'
  const wrapper = `$env:PSModulePath = $env:CLAUDE_CODE_POLICY_HELPER_PSMODULEPATH; if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') { try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new() } catch {} }; $LASTEXITCODE = 0; try { ${expression} } catch { Write-Error $_; exit 1 }; exit $LASTEXITCODE`
  return [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    wrapper,
  ]
}

const SH_ENV_NAMES = new Set([
  'ENV',
  'BASH_ENV',
  'SHELLOPTS',
  'PS4',
  'GCONV_PATH',
  'IFS',
  'PWD',
  'CDPATH',
  'OLDPWD',
  'TMOUT',
  'POSIXLY_CORRECT',
  'BASHOPTS',
  'BASH_COMPAT',
  'EXECIGNORE',
  'BASH_SOURCE_PATH',
  'BASH_LOADABLES_PATH',
  'GLOBIGNORE',
  'GLOBSORT',
  'LOCPATH',
  'PATH_LOCALE',
  'NLSPATH',
  'LANG',
  'TMPDIR',
  'TMP',
  'TEMP',
])
const SH_ENV_PREFIXES = ['LD_', 'DYLD_', 'BASH_FUNC_', '__BASH_FUNC<', 'LC_']
const PWSH_ENV_NAMES = new Set([
  'DEVPATH',
  '__PSLOCKDOWNPOLICY',
  'PSMODULEANALYSISCACHEPATH',
  'PSMODULEPATH',
  'PATH',
  'PATHEXT',
  'COMSPEC',
  'TERM',
  'CLAUDE_CODE_POLICY_HELPER_PSMODULEPATH',
  'CLAUDE_CODE_POLICY_HELPER_PS1_PATH',
])
const PWSH_ENV_PREFIXES = [
  'DOTNET_',
  'COMPLUS_',
  'COR_',
  'CORECLR_',
  'APPDOMAIN_MANAGER_',
]

function removeInterpreterEnvironment(
  env: NodeJS.ProcessEnv,
  names: Set<string>,
  prefixes: string[],
  normalize: (name: string) => string,
): void {
  for (const key of Object.keys(env)) {
    const normalized = normalize(key)
    if (names.has(normalized) || prefixes.some(p => normalized.startsWith(p))) {
      delete env[key]
    }
  }
}

export function sanitizeInterpreterEnvironment(
  input: NodeJS.ProcessEnv,
  plan: {
    file: string
    routedInterpreter?: 'sh' | 'pwsh'
    ps1Path?: string
  },
): NodeJS.ProcessEnv {
  const output = { ...input }
  if (plan.routedInterpreter === undefined) return output
  if (plan.routedInterpreter === 'sh') {
    removeInterpreterEnvironment(
      output,
      SH_ENV_NAMES,
      SH_ENV_PREFIXES,
      name => name,
    )
    output.PATH = '/usr/bin:/bin:/usr/sbin:/sbin'
    output.LC_ALL = 'C'
    return output
  }

  removeInterpreterEnvironment(
    output,
    PWSH_ENV_NAMES,
    PWSH_ENV_PREFIXES,
    name => name.toUpperCase(),
  )
  const interpreterDir = win32Path.dirname(plan.file)
  const modulePath = [
    `${interpreterDir}\\Modules`,
    'C:\\Program Files\\PowerShell\\Modules',
    'C:\\Program Files\\WindowsPowerShell\\Modules',
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules',
  ].join(';')
  output.PSModulePath = modulePath
  output.CLAUDE_CODE_POLICY_HELPER_PSMODULEPATH = modulePath
  output.PATH = [
    interpreterDir,
    'C:\\Windows\\System32',
    'C:\\Windows',
    'C:\\Windows\\System32\\Wbem',
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0',
  ].join(';')
  output.PATHEXT =
    '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC'
  output.COMSPEC = 'C:\\Windows\\System32\\cmd.exe'
  output.TERM = 'dumb'
  if (plan.ps1Path !== undefined) {
    output.CLAUDE_CODE_POLICY_HELPER_PS1_PATH = plan.ps1Path
  }
  return output
}

export const POWERSHELL_CANDIDATES = [
  'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  'C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe',
  'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
]

export function resolvePwshPath(
  candidates = POWERSHELL_CANDIDATES,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== 'win32') return null
  for (const candidate of candidates) {
    try {
      const canonical = realpathSync(candidate)
      if (
        canonical.toLowerCase() === candidate.toLowerCase() &&
        statSync(canonical).isFile()
      ) {
        return candidate
      }
    } catch {}
  }
  return null
}

const REMOTE_CREDENTIAL_NAMES = [
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_SESSIONS_OAUTH_TOKEN',
  'CLAUDE_CODE_ARTIFACTS_API_TOKEN',
  'CLAUDE_CODE_MEMORY_API_TOKEN',
  'CLAUDE_CODE_SLACK_TAG_TOKEN',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_FOUNDRY_AUTH_TOKEN',
  'ANTHROPIC_AWS_API_KEY',
  'ANTHROPIC_CUSTOM_HEADERS',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_GHA_CREDS_PATH',
  'AZURE_CLIENT_SECRET',
  'IDENTITY_HEADER',
  'MSI_SECRET',
  'AZURE_CLIENT_CERTIFICATE_PATH',
  'AZURE_CLIENT_CERTIFICATE_PASSWORD',
  'AZURE_PASSWORD',
  'AZURE_FEDERATED_TOKEN_FILE',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE',
  'CLOUDSDK_AUTH_ACCESS_TOKEN',
  'GOOGLE_OAUTH_ACCESS_TOKEN',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'HF_TOKEN',
  'HUGGING_FACE_HUB_TOKEN',
  'HUGGINGFACEHUB_API_TOKEN',
  'NODE_AUTH_TOKEN',
  'NUGET_AUTH_TOKEN',
  'CARGO_REGISTRY_TOKEN',
  'TWINE_PASSWORD',
  'TWINE_USERNAME',
  'PYPI_TOKEN',
  'PYPI_API_TOKEN',
  'UV_PUBLISH_TOKEN',
  'UV_PUBLISH_PASSWORD',
  'UV_PUBLISH_USERNAME',
  'FLIT_PASSWORD',
  'FLIT_USERNAME',
  'HATCH_INDEX_AUTH',
  'HATCH_INDEX_USER',
  'GEM_HOST_API_KEY',
  'MATURIN_PYPI_TOKEN',
  'MATURIN_PASSWORD',
  'MATURIN_USERNAME',
  'CONAN_LOGIN_USERNAME',
  'CONAN_PASSWORD',
  'ANACONDA_API_TOKEN',
  'BINSTAR_API_TOKEN',
  'VAULT_TOKEN',
  'VAULT_AUTH_TOKEN',
  'VAULT_ROLE_ID',
  'VAULT_SECRET_ID',
  'CONSUL_HTTP_TOKEN',
  'CONSUL_HTTP_AUTH',
  'NOMAD_TOKEN',
  'NOMAD_HTTP_AUTH',
  'CI_REGISTRY_USER',
  'CI_DEPLOY_USER',
  'JF_USER',
  'FASTLANE_SESSION',
  'MATCH_GIT_BASIC_AUTHORIZATION',
  'SONAR_TOKEN',
  'SONARQUBE_SCANNER_PARAMS',
  'SONAR_SCANNER_JSON_PARAMS',
  'SLACK_WEBHOOK_URL',
  'SLACK_WEBHOOK',
  'DISCORD_WEBHOOK',
  'DISCORD_WEBHOOK_URL',
  'TEAMS_WEBHOOK_URL',
  'MS_TEAMS_WEBHOOK_URI',
  'ANTHROPIC_IDENTITY_TOKEN',
  'ANTHROPIC_IDENTITY_TOKEN_FILE',
  'CLOUDSDK_AUTH_ACCESS_TOKEN_FILE',
  'CLOUDSDK_AUTH_AUTHORIZATION_TOKEN_FILE',
  'AZURE_AUTH_LOCATION',
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  'ACTIONS_ID_TOKEN_REQUEST_URL',
  'ACTIONS_RUNTIME_TOKEN',
  'ACTIONS_RUNTIME_URL',
  'ALL_INPUTS',
  'VSS_NUGET_EXTERNAL_FEED_ENDPOINTS',
  'ARTIFACTS_CREDENTIALPROVIDER_EXTERNAL_FEED_ENDPOINTS',
  'VSS_NUGET_ACCESSTOKEN',
  'ARTIFACTS_CREDENTIALPROVIDER_ACCESSTOKEN',
  'COMPOSER_AUTH',
  'OVERRIDE_GITHUB_TOKEN',
  'DEFAULT_WORKFLOW_TOKEN',
  'SSH_SIGNING_KEY',
]

const REMOTE_CREDENTIAL_FILE_NAMES = [
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CONFIG_FILE',
  'CLOUDSDK_CONFIG',
  'AZURE_CONFIG_DIR',
  'KUBECONFIG',
  'NETRC',
  'PGPASSFILE',
  'PGSERVICEFILE',
  'DOCKER_CONFIG',
  'GH_CONFIG_DIR',
  'GNUPGHOME',
  'NPM_CONFIG_USERCONFIG',
  'NPM_CONFIG_GLOBALCONFIG',
  'SSH_AUTH_SOCK',
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'SSH_AGENT_PID',
  'TF_CLI_CONFIG_FILE',
  'WGETRC',
  'PIP_CONFIG_FILE',
  'UV_CONFIG_FILE',
  'RCLONE_CONFIG',
  'BOTO_CONFIG',
  'BOTO_PATH',
  'S3CMD_CONFIG',
  'SOPS_AGE_KEY_FILE',
  'ANSIBLE_VAULT_PASSWORD_FILE',
  'ANSIBLE_VAULT_IDENTITY_LIST',
  'ANSIBLE_CONFIG',
  'GOAUTH',
  'SBT_CREDENTIALS',
  'COURSIER_CREDENTIALS',
  'CONSUL_HTTP_TOKEN_FILE',
  'SYSTEM_WGETRC',
  'CLOUDSDK_ROOT_DIR',
  'M2_HOME',
  'MAVEN_HOME',
  'LEIN_HOME',
  'SSLKEYLOGFILE',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'XDG_CONFIG_HOME',
  'XDG_CONFIG_DIRS',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'HELM_REGISTRY_CONFIG',
  'HELM_REPOSITORY_CONFIG',
  'HELM_CONFIG_HOME',
  'REGISTRY_AUTH_FILE',
  'DOCKER_CERT_PATH',
  'SSL_CLIENT_CERT',
  'GIT_SSL_CERT',
  'GIT_SSL_KEY',
  'PIP_CLIENT_CERT',
  'PGSSLKEY',
  'VAULT_CLIENT_KEY',
  'VAULT_CLIENT_CERT',
  'CONSUL_CLIENT_KEY',
  'CONSUL_CLIENT_CERT',
  'NOMAD_CLIENT_KEY',
  'NOMAD_CLIENT_CERT',
  'PGSSLCERT',
  'PGSYSCONFDIR',
  'CURL_HOME',
  'CARGO_HOME',
  'COMPOSER_HOME',
  'GRADLE_USER_HOME',
  'BUNDLE_CONFIG',
  'BUNDLE_USER_CONFIG',
  'BUNDLE_USER_HOME',
  'BUNDLE_APP_CONFIG',
  'POETRY_CONFIG_DIR',
  'COURSIER_CONFIG_DIR',
  'HEX_HOME',
  'HF_HOME',
  'HF_TOKEN_PATH',
  'HF_STORED_TOKENS_PATH',
  'CONDARC',
  'BUN_CONFIG_FILE',
  'GOENV',
  'NPM_CONFIG_PREFIX',
  'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE',
  'CLAUDE_CONFIG_DIR',
  'ANTHROPIC_CONFIG_DIR',
  'ANTHROPIC_PROFILE',
  'CLAUDE_CODE_FEDERATION_CACHE_DIR',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR',
]

const REMOTE_EXACT_NAMES = new Set([
  ...REMOTE_CREDENTIAL_NAMES,
  ...REMOTE_CREDENTIAL_FILE_NAMES,
  ...REMOTE_CREDENTIAL_NAMES.map(name => `INPUT_${name}`),
  ...REMOTE_CREDENTIAL_FILE_NAMES.map(name => `INPUT_${name}`),
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'NODE_OPTIONS',
  'NODE_PATH',
  'BASH_ENV',
  'ENV',
  'SHELLOPTS',
  'BASHOPTS',
  'PS4',
  'PERLLIB',
  'GEM_PATH',
  'GEM_HOME',
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
  'JDK_JAVA_OPTIONS',
  'IBM_JAVA_OPTIONS',
  'OPENJ9_JAVA_OPTIONS',
  'CLASSPATH',
  'BUN_OPTIONS',
  'MONO_PATH',
  'R_PROFILE_USER',
  'DEVPATH',
  'GCONV_PATH',
  'OPENSSL_CONF',
  'OPENSSL_MODULES',
  'OPENSSL_ENGINES',
  'KRB5_CONFIG',
  'GTK_PATH',
  'QT_PLUGIN_PATH',
  'GIO_MODULE_DIR',
  'FPATH',
  'IFS',
  'CDPATH',
  'SSH_ASKPASS',
  'SSH_ASKPASS_REQUIRE',
  'SASL_PATH',
  'PHPRC',
  'PHP_INI_SCAN_DIR',
  'PATH',
  'COMSPEC',
  'ZDOTDIR',
  'XDG_CONFIG_HOME',
  'PSMODULEPATH',
  'SYSTEMROOT',
  'WINDIR',
  'SYSTEMDRIVE',
  'PATHEXT',
])

const REMOTE_PREFIXES = [
  'LD_',
  'DYLD_',
  'BASH_FUNC_',
  '__BASH_FUNC<',
  'PYTHON',
  'PERL5',
  'RUBY',
  'LUA_',
  'DOTNET_',
  'COMPLUS_',
  'COR_',
  'CORECLR_',
  'APPDOMAIN_MANAGER_',
  'GIT_',
]

const SECRET_NAME =
  /((^|_)(TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|KEY|AUTH|COOKIE|PAT|DSN|WEBHOOK|CREDENTIAL|CREDENTIALS|CREDS|APIKEY|ACCESSKEY|SECRETKEY|ACCOUNTKEY|PRIVATEKEY|AUTHKEY|SSHKEY|SIGNINGKEY|MASTERKEY|DEPLOYKEY|ENCRYPTIONKEY|PGPASSWORD|SSHPASS|(KEY|SECRET|PASSWORD|CREDENTIAL)S)|_(PWD|PASS|JWT)|(TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE))(?=$|[_0-9])/
const CONNECTION_STRING_NAME = /CONN(ECT(ION)?)?_?STR(ING)?S?(?=$|[_0-9])/

function normalizeSecretName(name: string): string {
  return name
    .replace(/OAuth/g, 'O_auth')
    .replace(/NextAuth/g, 'Next_auth')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .replace(/-/g, '_')
    .toUpperCase()
}

function isRemoteCredentialName(name: string): boolean {
  const upper = name.toUpperCase()
  if (
    REMOTE_EXACT_NAMES.has(upper) ||
    REMOTE_PREFIXES.some(prefix => upper.startsWith(prefix)) ||
    /^GIT_CONFIG_(?:COUNT|PARAMETERS|(?:KEY|VALUE)_[0-9]+)$/.test(upper)
  ) {
    return true
  }
  const normalized = normalizeSecretName(name).replace(/^AUTH0_/, '')
  if (
    SECRET_NAME.test(normalized) ||
    CONNECTION_STRING_NAME.test(normalized) ||
    /^(?:POETRY_HTTP_BASIC_|CONAN_LOGIN_USERNAME_|CONAN_PASSWORD_)/.test(
      normalized,
    )
  ) {
    return true
  }
  return (
    /^(?:INPUT_|ORG_GRADLE_PROJECT_|POETRY_PYPI_TOKEN_|CARGO_REGISTRIES_)/.test(
      normalized,
    ) && /USER(?:_?NAME)?_?[0-9]*$/.test(normalized)
  )
}

export function sanitizeRemoteHelperEnvironment(
  input: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const output: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(input)) {
    if (!isRemoteCredentialName(key)) output[key] = value
  }
  output.LC_ALL = 'C'
  output.GIT_CONFIG_NOSYSTEM = '1'
  output.PYTHONNOUSERSITE = '1'
  if (platform === 'win32') {
    output.GIT_CONFIG_GLOBAL = 'C:\\Windows\\claude-code-policy-helper'
    output.PATH =
      'C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\Wbem;C:\\Windows\\System32\\WindowsPowerShell\\v1.0'
    output.COMSPEC = 'C:\\Windows\\System32\\cmd.exe'
    output.PSModulePath =
      'C:\\Program Files\\WindowsPowerShell\\Modules;C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules'
    output.PATHEXT =
      '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC'
    output.SystemRoot = 'C:\\Windows'
    output.windir = 'C:\\Windows'
    output.SystemDrive = 'C:'
  } else {
    output.GIT_CONFIG_GLOBAL = '/var/empty/claude-code-policy-helper'
    output.PATH = '/usr/bin:/bin:/usr/sbin:/sbin'
    output.ZDOTDIR = '/var/empty/claude-code-policy-helper'
    output.XDG_CONFIG_HOME = '/var/empty/claude-code-policy-helper'
    output.PSModulePath = '/var/empty/claude-code-policy-helper'
  }
  return output
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${timeoutMs}ms`)),
          timeoutMs,
        )
        onAbort = () => reject(new Error('aborted'))
        if (signal?.aborted) onAbort()
        else signal?.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }
}
