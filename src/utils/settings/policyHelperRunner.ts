import { execa } from 'execa'
import { realpathSync, statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { posix as posixPath, win32 as win32Path } from 'node:path'
import { performance } from 'node:perf_hooks'
import { logForDebugging } from '../debug.js'
import { getPlatform } from '../platform.js'
import { truncateToWidthNoEllipsis } from '../truncate.js'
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

const BOUNDED_POLICY_HELPER_FAILURE_SUFFIX =
  /… \(\+\d+ chars not shown; the full output is in the debug log\)$/

export function boundPolicyHelperFailureDiagnostic(
  error: NonNullable<PolicyHelperRunResult['error']>,
): NonNullable<PolicyHelperRunResult['error']> {
  const limit = 2048
  if (
    error.message.length <= limit ||
    BOUNDED_POLICY_HELPER_FAILURE_SUFFIX.test(error.message)
  ) {
    return error
  }
  const shown = truncateToWidthNoEllipsis(error.message, limit)
  return {
    ...error,
    message: `${shown}… (+${error.message.length - shown.length} chars not shown; the full output is in the debug log)`,
  }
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
    const attemptResult = await runAttempt(config, options)
    const result = attemptResult.error
      ? { ...attemptResult, error: boundPolicyHelperFailureDiagnostic(attemptResult.error) }
      : attemptResult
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
  if (stdout && result.exitCode !== 0) {
    logForDebugging(`policyHelper stdout: ${stdout}`)
  }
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

const REMOTE_REGISTRY_ENDPOINT_NAMES = new Set([
  'PIP_INDEX_URL',
  'PIP_EXTRA_INDEX_URL',
  'PIP_FIND_LINKS',
  'UV_INDEX_URL',
  'UV_EXTRA_INDEX_URL',
  'UV_DEFAULT_INDEX',
  'UV_INDEX',
  'UV_FIND_LINKS',
  'UV_PUBLISH_URL',
  'TWINE_REPOSITORY_URL',
  'FLIT_INDEX_URL',
  'HATCH_INDEX_REPO',
  'NPM_CONFIG_REGISTRY',
  'YARN_REGISTRY',
  'YARN_NPM_REGISTRY_SERVER',
  'YARN_NPM_PUBLISH_REGISTRY',
  'COREPACK_NPM_REGISTRY',
  'BUN_CONFIG_REGISTRY',
  'GOPROXY',
])
const REMOTE_REGISTRY_ENDPOINT_PATTERN =
  /^(?:CARGO_REGISTRIES_[A-Z0-9_]+_INDEX|POETRY_REPOSITORIES_[A-Z0-9_]+_URL|NPM_CONFIG_@[^:]+:REGISTRY)$/i
const REMOTE_REGISTRY_ALIASES: Record<string, string> = {
  PIP_EXTRA_INDEX_URL: 'PIP_INDEX_URL',
  PIP_FIND_LINKS: 'PIP_INDEX_URL',
  UV_EXTRA_INDEX_URL: 'UV_DEFAULT_INDEX',
  UV_INDEX: 'UV_DEFAULT_INDEX',
  UV_FIND_LINKS: 'UV_DEFAULT_INDEX',
}
const REMOTE_REGISTRY_ALIAS_TARGETS: Record<string, string[]> = {
  UV_DEFAULT_INDEX: ['UV_INDEX_URL'],
}
const SAFE_REGISTRY_URL = 'http://index.invalid/'
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i

function normalizeRemoteRegistryName(name: string): string {
  return name.toUpperCase().replace(/-/g, '_').replace(/^INPUT_/, '')
}

function isRemoteRegistryEndpoint(name: string): boolean {
  const normalized = normalizeRemoteRegistryName(name)
  return (
    REMOTE_REGISTRY_ENDPOINT_NAMES.has(normalized) ||
    REMOTE_REGISTRY_ENDPOINT_PATTERN.test(normalized)
  )
}

function remoteRegistryAlias(name: string): string | undefined {
  return REMOTE_REGISTRY_ALIASES[normalizeRemoteRegistryName(name)]
}

function decodeUrlComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function stripRegistryUrlCredentials(value: string): {
  text: string
  cut: boolean
  stripped: boolean
} {
  const protocolRelative = value.startsWith('//')
  let url: URL
  try {
    url = new URL(protocolRelative ? `https:${value}` : value)
  } catch {
    const stripped = value.replace(
      /^([a-z][a-z0-9+.-]*:)?\/\/[^/?#]*@/i,
      '$1//',
    )
    return containsCredentialValue(stripped)
      ? { text: SAFE_REGISTRY_URL, cut: true, stripped: false }
      : { text: stripped, cut: false, stripped: stripped !== value }
  }
  const stripped =
    url.password !== '' ||
    (url.username !== '' && /(^|\+)https?:$/i.test(url.protocol))
  if (stripped) {
    url.username = ''
    url.password = ''
  }
  let cut = false
  if (containsCredentialValue(decodeUrlComponent(url.search))) {
    url.search = ''
    url.hash = ''
    cut = true
  }
  const href = url.href
  return {
    text: protocolRelative ? href.replace(/^https:/, '') : href,
    cut,
    stripped,
  }
}

function sanitizeRegistryValue(
  name: string,
  value: string,
): { value: string; cut: boolean; stripped: boolean } {
  if (value.trim() === '') return { value, cut: false, stripped: false }
  const goProxy = /^(?:INPUT_)?GOPROXY$/i.test(name)
  const alias = !/^INPUT_/i.test(name) && remoteRegistryAlias(name) !== undefined
  let cut = false
  let stripped = false
  let stopped = false
  const separator = goProxy
    ? /(\s*[,|]\s*|\s+)/
    : alias
      ? /(\s+)/
      : null
  let rewritten = (separator === null ? [value] : value.split(separator))
    .flatMap(part => {
      if (stopped) return []
      const prefix = /^([A-Za-z0-9_.-]+=)(?=[a-z][a-z0-9+.-]*:\/\/|\/\/)/i.exec(
        part,
      )
      const key = prefix?.[1] ?? ''
      const endpoint = part.slice(key.length)
      if (!endpoint.startsWith('//') && !URL_SCHEME.test(endpoint)) {
        if (part.trim() !== '' && containsCredentialValue(part)) {
          cut = true
          stripped = true
          return [goProxy ? 'off' : SAFE_REGISTRY_URL]
        }
        return [part]
      }
      const result = stripRegistryUrlCredentials(endpoint)
      stripped ||= result.cut || result.stripped
      if (result.cut || result.stripped) {
        cut = true
        if (goProxy) {
          stopped = true
          return ['off']
        }
      }
      return [key + result.text]
    })
    .join('')
  if (goProxy) rewritten = rewritten.replace(/[,|\s]+$/, '')
  if (rewritten !== '' && containsCredentialValue(rewritten)) {
    return {
      value: goProxy ? 'off' : SAFE_REGISTRY_URL,
      cut: true,
      stripped: true,
    }
  }
  return {
    value: rewritten === '' ? SAFE_REGISTRY_URL : rewritten,
    cut,
    stripped,
  }
}

function hasRegistryAliasTarget(
  input: NodeJS.ProcessEnv,
  name: string,
): boolean {
  return [name, ...(REMOTE_REGISTRY_ALIAS_TARGETS[name] ?? [])].some(
    key => (input[key] ?? '') !== '',
  )
}

function registryAliasFallback(
  name: string,
  value: string,
): { name: string; value: string } | undefined {
  const alias = /^INPUT_/i.test(name) ? undefined : remoteRegistryAlias(name)
  if (alias === undefined) return undefined
  const endpoint = value
    .split(/\s+|,|\|/)
    .map(part =>
      part.replace(
        /^[A-Za-z0-9_.-]+=(?=[a-z][a-z0-9+.-]*:\/\/|\/\/)/i,
        '',
      ),
    )
    .find(part => part.startsWith('//') || /^https?:\/\//i.test(part))
  let fallback = SAFE_REGISTRY_URL
  if (endpoint !== undefined) {
    try {
      const origin = new URL(
        endpoint.startsWith('//') ? `https:${endpoint}` : endpoint,
      ).origin
      fallback = origin === 'null' ? SAFE_REGISTRY_URL : `${origin}/`
    } catch {
      fallback = SAFE_REGISTRY_URL
    }
  }
  return { name: alias, value: fallback }
}

function sanitizeRegistryEndpoints(
  input: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const rewritten: NodeJS.ProcessEnv = {}
  for (const [name, original] of Object.entries(input)) {
    if (original === undefined || !isRemoteRegistryEndpoint(name)) continue
    const result = sanitizeRegistryValue(name, String(original))
    if (result.value !== original) rewritten[name] = result.value
    if (result.cut) {
      const fallback = registryAliasFallback(name, result.value)
      if (
        fallback !== undefined &&
        !hasRegistryAliasTarget(input, fallback.name) &&
        rewritten[fallback.name] === undefined
      ) {
        rewritten[fallback.name] = fallback.value
      }
    }
  }
  return rewritten
}

const PROXY_ENVIRONMENT_NAME =
  /^(?:(?:https?|ftp|all|no)_proxy|npm_config_(?:https?_)?proxy|npm_config_noproxy|yarn_proxy|(?:yarn|global_agent|docker|claude_code)_(?:https?|no)_proxy|cloudsdk_proxy_[a-z]+|electron_get_use_proxy)$/i
const SPECIAL_COMMAND_VALUE_NAMES = new Set([
  'GOFLAGS',
  'JAVA_TOOL_OPTIONS',
  'JDK_JAVA_OPTIONS',
  '_JAVA_OPTIONS',
  'IBM_JAVA_OPTIONS',
  'OPENJ9_JAVA_OPTIONS',
  'MAVEN_OPTS',
  'GRADLE_OPTS',
  'MAVEN_ARGS',
  'MAVEN_CONFIG',
  'ANT_OPTS',
  'ANT_ARGS',
  'JAVA_OPTS',
  'SBT_OPTS',
  'JVM_OPTS',
  'LEIN_JVM_OPTS',
  'ES_JAVA_OPTS',
  'SONAR_SCANNER_OPTS',
  'SONAR_SCANNER_JAVA_OPTS',
])
const SPECIAL_COMMAND_VALUE_LIMIT = 8192
const SAFE_COMMAND_ARGUMENT = /^[A-Za-z0-9_.,:=\/@+~*?-]+$/
const PIPE_SAFE_COMMAND_ARGUMENT = /^[A-Za-z0-9_.,:=\/@+~|*?-]+$/
const PIPE_SAFE_COMMAND_NAMES = new Set([
  'JAVA_TOOL_OPTIONS',
  'JDK_JAVA_OPTIONS',
  '_JAVA_OPTIONS',
  'IBM_JAVA_OPTIONS',
  'OPENJ9_JAVA_OPTIONS',
])
const COMMAND_AUTH_VALUE =
  /(?:\b(?:Bearer|Basic|token)|authorization\s*[:=]\s*["']?(?:[a-z][a-z0-9_-]*)?|-token\s*[:=])\s*["']?$/i
const ENCRYPT_PASSWORD_OPTION =
  /^(?:-emp|--encrypt-master-password|-ep|--encrypt-password)$/
const ENCRYPT_PASSWORD_WITH_VALUE =
  /^(?:-emp|--encrypt-master-password|-ep|--encrypt-password)=./s
const COMMAND_VALUE_OPTION =
  /^(?:-D|--define|-f|--file|-pl|--projects|-rf|--resume-from|-l|--log-file|-t|--toolchains|-gt|--global-toolchains|-itr|--install-toolchains|-P|--activate-profiles|-b|--builder|-T|--threads|-emp|--encrypt-master-password|-ep|--encrypt-password)$/
const JAVA_OPTION =
  /^-(?:X(?:mx|ms|ss|mn|rs|int|comp|mixed|batch|diag|debug|future|prof|noclassgc|internalversion|check:jni|share:(?:on|off|auto|dump)|verify(?::[a-z]+)?|log(?::.*)?|loggc:.+|bootclasspath(?:\/[ap])?:.+|runjdwp:.+|dock:.+|startOnFirstThread|showSettings(?::[a-z]+)?)[0-9kKmMgGtT]*$|XX:[+-]?[A-Za-z]\w*(?:=.*)?$|(?:javaagent|agentlib|agentpath):.|verbose(?::[a-z]+)?$|[ed](?:s?a)(?::[a-z][\w$]*(?:\.[\w$]+)*(?:\.\.\.)?)?$|(?:server|client|d64|showversion)$|-(?:add-opens|add-exports|add-reads|add-modules|limit-modules|patch-module|module-path|upgrade-module-path|class-path|enable-native-access|illegal-access|enable-preview|source|release)(?:=.*)?$|(?:cp|classpath|p)$)/s
const JAVA_PATH_OPTION =
  /^-(?:-(?:add-opens|add-exports|add-reads|add-modules|limit-modules|patch-module|module-path|upgrade-module-path|class-path|enable-native-access|source|release)|cp|classpath|p)$/
const SAFE_JAVA_OPTION =
  /^-(?:X|XX:|javaagent:|agentlib:|agentpath:|verbose|ea\b|da\b|esa$|dsa$|server$|client$|d64$|showversion$|-(?:add-opens|add-exports|add-reads|add-modules|limit-modules|patch-module|module-path|upgrade-module-path|class-path|enable-native-access|illegal-access|enable-preview|source|release)\b|(?:cp|classpath|p)$)/
const RESIDUAL_COMMAND_PROPERTY =
  /^-D(?:(?:(?:https?|ftp)\.proxy(?:User|Password)|socksProxy(?:User|Password)|java\.net\.socks\.(?:username|password))=\S*$|[\w.-]*trust-?store-?password=changeit$)/i
const SETTINGS_PATH_PROPERTY =
  /^(?:maven\.(?:user\.settings|global\.settings|installation\.settings|project\.settings|settings\.security|repo\.local|home)|settings\.security|gradle\.user\.home|sbt\.(?:boot\.credentials|repository\.config|global\.base|ivy\.home|boot\.directory)|user\.home)$/i
const SAFE_PATH_PROPERTY =
  /^(?:javax\.net\.ssl\.trustStore|java\.io\.tmpdir|java\.security\.egd|java\.library\.path|jna\.library\.path|java\.class\.path|(?:https?|ftp)\.nonProxyHosts|socksNonProxyHosts|jna\.tmpdir|java\.util\.logging\.config\.file|log4j2?\.configurationFile|logback\.configurationFile|logging\.config|user\.dir|file\.encoding|maven\.multiModuleProjectDirectory|library\.jansi\.path|jansi\.tmpdir)$/i
const PASSWORD_ID_PROPERTY = /(?:PASSWORD|PASSWD|SECRET)S?[._-]ID$/i
const SONAR_CREDENTIAL_PROPERTIES = new Set([
  'sonar.login',
  'sonar.token',
  'sonar.password',
])
const SONAR_PROJECT_PROPERTY =
  /^(?:projectKey|moduleKey|componentKey|ruleKey|resourceKey)$/
const SONAR_PULL_REQUEST_PROPERTIES = new Set(['sonar.pullrequest.key'])
const CREDENTIAL_PROPERTY_QUALIFIER =
  /^(?:PASSWORDS?|PASSWD|PASSPHRASE|SECRETS?|TOKENS?|KEYS?|APIKEY|CREDENTIALS?)$/
const NON_CREDENTIAL_PROPERTY_SUFFIX =
  /^(?:USER(?:NAME)?|ID|IDS|STORE|FILE|FILES|PATH|PATHS|DIR|DIRECTORY|LOCATION|URL|URI|HOST|PORT|ALIAS|TYPE|PREFERENCE|SCHEMES?|ENABLED?|DISABLED?|MODE|CLASS|PROVIDER|ALGORITHM|FORMAT|LENGTH|SIZE|BITS|TIMEOUT|TTL|HEADER|NAME|NAMES|PREFIX|SUFFIX|VERSION|ENCODING|POLICY|COUNT|CACHE|SERVICE|ENDPOINT|REGION|SCOPE|SCOPES|AUDIENCE|ISSUER|EXPIRY|EXPIRATION|ROTATION|REQUIRED|OPTIONAL|SECONDS?|SECS?|MS|MILLIS(?:ECONDS)?|MINUTES?|MINS?|HOURS?|DAYS?|AGE|CAPACITY|RATE|INTERVAL|DELAY|PERIOD|DURATION|VALIDITY|LIFETIME|WINDOW|MAX|MIN|LIMIT|THRESHOLD|BUDGET|RETRY|RETRIES|ATTEMPTS)$/
const BUNDLE_NON_CREDENTIAL_OPTIONS = [
  'BUILD',
  'LOCAL',
  'MIRROR',
  'PATH',
  'WITH',
  'WITHOUT',
  'CACHE',
  'DISABLE',
  'IGNORE',
  'ONLY',
]
const BUNDLE_ENVIRONMENT_NAME =
  '(?:[A-Za-z0-9]+(?:___[A-Za-z0-9]+)*__)+[A-Za-z]{2,}'
const BUNDLE_CREDENTIAL_PROPERTY = new RegExp(
  `^(?:INPUT_)?BUNDLE_(?!(?:${BUNDLE_NON_CREDENTIAL_OPTIONS.join('|')})__(?!${BUNDLE_ENVIRONMENT_NAME}$))\\w*__`,
  'i',
)
const GIT_CONFIG_KEY_EXCEPTION = /^GIT_CONFIG_KEY_[0-9][A-Za-z0-9_]*$/

function normalizeCommandValueName(name: string): string {
  return name.toUpperCase().replace(/^INPUT_/, '').replace(/-/g, '_')
}

function isNormalizedSecretProperty(name: string): boolean {
  const normalized = name.replace(/^AUTH0_/i, '').replace(/-/g, '_')
  const upper = normalized.toUpperCase()
  const camelNormalized = normalizeSecretName(normalized)
  return (
    (SECRET_NAME.test(upper) ||
      SECRET_NAME.test(camelNormalized) ||
      CONNECTION_STRING_NAME.test(upper) ||
      CONNECTION_STRING_NAME.test(camelNormalized) ||
      BUNDLE_CREDENTIAL_PROPERTY.test(normalized)) &&
    !GIT_CONFIG_KEY_EXCEPTION.test(name)
  )
}

function hasCredentialPropertyQualifier(name: string): boolean {
  const parts = normalizeSecretName(name).split(/[._-]+/).filter(Boolean)
  const last = parts.at(-1) ?? ''
  const previous = parts.at(-2) ?? ''
  return (
    parts.slice(0, -1).some(part => CREDENTIAL_PROPERTY_QUALIFIER.test(part)) &&
    (!NON_CREDENTIAL_PROPERTY_SUFFIX.test(last) ||
      (/^IDS?$/.test(last) &&
        /^(?:PASSWORDS?|PASSWD|SECRETS?)$/.test(previous)))
  )
}

function isCredentialPropertyName(name: string): boolean {
  if (SONAR_CREDENTIAL_PROPERTIES.has(name.toLowerCase())) return true
  const last = name.split('.').at(-1) ?? ''
  const parts = normalizeSecretName(last)
    .split(/[_-]+/)
    .filter(Boolean)
    .map(part => part.replace(/\d+$/, ''))
    .filter(Boolean)
  const final = parts.at(-1)
  if (!final) return false
  if (/^sonar\./i.test(name)) {
    if (final === 'SECURED') return true
    if (
      (SONAR_PROJECT_PROPERTY.test(last) ||
        SONAR_PULL_REQUEST_PROPERTIES.has(name.toLowerCase())) &&
      !hasCredentialPropertyQualifier(name)
    ) {
      return false
    }
  }
  if (
    isNormalizedSecretProperty(last.replace(/-/g, '_')) ||
    hasCredentialPropertyQualifier(name) ||
    CONNECTION_STRING_NAME.test(
      normalizeSecretName(name).replace(/[.-]/g, '_'),
    )
  ) {
    return true
  }
  return final === 'USERNAME' || (final === 'USER' && parts.length > 1)
}

function hasNonCredentialPropertyValue(name: string, value: string): boolean {
  const last = name.split('.').at(-1) ?? ''
  return (
    /^(?:\d+[a-z]{0,2}|true|false)$/i.test(value) &&
    !isNormalizedSecretProperty(last.replace(/-/g, '_')) &&
    !hasCredentialPropertyQualifier(name)
  )
}

function isCredentialProperty(name: string, value: string): boolean {
  const last = name.split('.').at(-1) ?? ''
  return (
    isCredentialPropertyName(name) &&
    (PASSWORD_ID_PROPERTY.test(normalizeSecretName(name)) ||
      !/(?:user(?:name)?|id|store|file|path|dir|location|url|host|port|alias|type)$/i.test(
        last,
      )) &&
    !hasNonCredentialPropertyValue(name, value)
  )
}

function isInlineCredentialProperty(name: string, value: string): boolean {
  return (
    isCredentialProperty(name, value) &&
    !/^(?:[\\/~]|[a-z]:[\\/]|file:)/i.test(value)
  )
}

let scrubCommandPaths: boolean | undefined

function environmentFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase()
  return (
    normalized === '1' ||
    normalized === 'true' ||
    normalized === 'yes' ||
    normalized === 'on'
  )
}

function commandPathScrubbingEnabled(): boolean {
  const override = process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB
  scrubCommandPaths ??=
    environmentFlag(override) ||
    (environmentFlag(process.env.GITHUB_ACTIONS) &&
      !/^(?:0|false|no|off)$/i.test(String(override ?? '').trim()))
  return scrubCommandPaths
}

function tokenizeCommandArguments(value: string): string[] | null {
  const tokens: string[] = []
  let current = ''
  let started = false
  let index = 0
  while (index < value.length) {
    const char = value[index]
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      if (started) {
        tokens.push(current)
        current = ''
        started = false
      }
      index++
      continue
    }
    if (char === "'" || char === '"') {
      const end = value.indexOf(char, index + 1)
      if (end === -1) return null
      current += value.slice(index + 1, end)
      started = true
      index = end + 1
      continue
    }
    current += char
    started = true
    index++
  }
  if (started) tokens.push(current)
  return tokens
}

function normalizeCommandToken(token: string): string {
  return token.replace(/^-J(?=-)/, '')
}

function normalizeDefineToken(token: string): string {
  return token.replace(/^--define=/, '-D')
}

function isCommandOption(word: string): boolean {
  return (
    /^-D[A-Za-z_][\w.-]*=.+$/s.test(word) ||
    /^-D[A-Za-z_]\w*(?:\.\w+)+=$/.test(word) ||
    /^-D[A-Za-z_][A-Za-z_.]*$/.test(word) ||
    (word.startsWith('-J-') && isCommandOption(word.slice(2))) ||
    /^--[a-z][a-z0-9-]*(?:=.*)?$/s.test(word) ||
    JAVA_OPTION.test(word) ||
    /^(?:@|-[A-Za-z]{1,4}\d{0,2}$)/.test(word)
  )
}

function nestedCommandWords(word: string): string[] | null {
  const match = /^-D[^=]+=\s*(-.*)$/s.exec(word)
  if (match === null) return null
  return (tokenizeCommandArguments(match[1]!) ?? [])
    .map(normalizeCommandToken)
    .filter(token => !RESIDUAL_COMMAND_PROPERTY.test(token))
}

function containsCommandCredential(words: string[]): boolean {
  return containsCredentialValue(
    words
      .map(word =>
        isCommandOption(word)
          ? `; ${word.includes('=') ? word.replace(/^[^=]*=/, '') : ''}`
          : word,
      )
      .join(' '),
  )
}

function commandOptionTakesValue(word: string): boolean {
  return (
    mavenSettingsPath(word) === '' ||
    sbtPath(word) === '' ||
    COMMAND_VALUE_OPTION.test(word) ||
    JAVA_PATH_OPTION.test(word)
  )
}

function mavenSettingsPath(word: string): string | null {
  if (/^-(?:show-version|strict-checksums)$/.test(word)) return null
  const match =
    /^(?:--?settings|--?global-settings|--?install-settings|--?project-settings|-gs|-is|-ps|-s)(?:=(.+))?$/.exec(
      word,
    ) ?? /^-g?s=?(.+)$/.exec(word)
  return match === null ? null : (match[1] ?? '')
}

function sbtPath(word: string): string | null {
  const match = /^-{1,2}(?:ivy|sbt-dir|sbt-boot)(?:=(.+))?$/.exec(word)
  return match === null ? null : (match[1] ?? '')
}

function hasPathValue(value: string): boolean {
  return /[\\/]|^[@~]/.test(value)
}

function shouldRemoveCommandWord(
  word: string,
  previous: string | null,
): boolean {
  if (ENCRYPT_PASSWORD_WITH_VALUE.test(word)) return true
  const property = /^-D([^=]+)=(.+)$/s.exec(word)
  if (property !== null) {
    const [, name, value] = property
    if (
      isInlineCredentialProperty(name!, value!) ||
      containsCredentialValue(value!)
    ) {
      return true
    }
    if (commandPathScrubbingEnabled()) {
      return (
        SETTINGS_PATH_PROPERTY.test(name!) ||
        word.includes('\\') ||
        (!SAFE_PATH_PROPERTY.test(name!) &&
          !(
            /^sonar\./i.test(name!) &&
            !isCredentialPropertyName(name!) &&
            !/key.?store|cert|pkcs|p12|pfx|\.pem$/i.test(name!)
          ) &&
          hasPathValue(value!))
      )
    }
    return false
  }
  if (containsCredentialValue(word)) return true
  if (commandPathScrubbingEnabled()) {
    return (
      !SAFE_JAVA_OPTION.test(word) &&
      !(previous !== null && JAVA_PATH_OPTION.test(previous)) &&
      hasPathValue(word)
    )
  }
  return false
}

type CommandArgument = {
  raw: string
  word: string
  residual: boolean
  remove: boolean
}

function shouldRemoveCommandArgument(
  argument: CommandArgument,
  previous: string | null,
): boolean {
  const nested = nestedCommandWords(argument.word)
  if (nested === null) return shouldRemoveCommandWord(argument.word, previous)
  const name = /^-D([^=]+)=/.exec(argument.word)![1]!
  return (
    (tokenizeCommandArguments(
      /^-D[^=]+=\s*(-.*)$/s.exec(argument.word)![1]!,
    ) === null &&
      /^-D[^=]+=\s*(-.*)$/s.test(argument.word)) ||
    isInlineCredentialProperty(
      name,
      argument.word.slice(name.length + 3),
    ) ||
    containsCommandCredential(nested) ||
    nested.some(
      (word, index) =>
        shouldRemoveCommandWord(word, index > 0 ? nested[index - 1]! : null) ||
        (index + 1 < nested.length &&
          !isCommandOption(nested[index + 1]!) &&
          COMMAND_AUTH_VALUE.test(word) &&
          containsCredentialValue(`${word} ${nested[index + 1]}`)),
    )
  )
}

function sanitizeJvmCommandValue(name: string, value: string): string {
  const tokens =
    value.length > SPECIAL_COMMAND_VALUE_LIMIT
      ? null
      : tokenizeCommandArguments(value)
  if (tokens === null) return ''
  commandPathScrubbingEnabled()
  const args: CommandArgument[] = tokens.map((raw, index) => {
    const word =
      index > 0 && /^(?:-D|--define)$/.test(normalizeCommandToken(tokens[index - 1]!))
        ? `-D${raw}`
        : normalizeDefineToken(normalizeCommandToken(raw))
    return {
      raw,
      word,
      residual: RESIDUAL_COMMAND_PROPERTY.test(word),
      remove: false,
    }
  })
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!
    if (argument.residual) continue
    const previous = index > 0 ? args[index - 1]!.word : null
    const next = args[index + 1]
    argument.remove =
      argument.remove ||
      shouldRemoveCommandArgument(argument, previous) ||
      (next !== undefined &&
        !next.residual &&
        !isCommandOption(next.word) &&
        COMMAND_AUTH_VALUE.test(argument.word) &&
        containsCredentialValue(`${argument.word} ${next.word}`))
    if (
      argument.remove &&
      next !== undefined &&
      !isCommandOption(next.word) &&
      COMMAND_AUTH_VALUE.test(argument.word)
    ) {
      next.remove = true
    }
  }
  for (let index = 1; index < args.length; index++) {
    if (ENCRYPT_PASSWORD_OPTION.test(args[index - 1]!.word)) {
      args[index]!.remove = true
    }
    if (
      args[index]!.remove &&
      !normalizeCommandToken(args[index]!.raw).startsWith('-') &&
      commandOptionTakesValue(args[index - 1]!.word)
    ) {
      args[index - 1]!.remove = true
    }
  }
  let remaining = args.filter(argument => !argument.remove)
  outer: while (
    containsCommandCredential(
      remaining
        .filter(argument => !argument.residual)
        .flatMap(argument => nestedCommandWords(argument.word) ?? [argument.word]),
    )
  ) {
    const candidates = remaining.filter(argument => !argument.residual)
    for (let length = 2; length <= 4; length++) {
      for (let start = 0; start + length <= candidates.length; start++) {
        const group = candidates.slice(start, start + length)
        if (
          containsCommandCredential(
            group.flatMap(
              argument => nestedCommandWords(argument.word) ?? [argument.word],
            ),
          )
        ) {
          for (const argument of group) argument.remove = true
          remaining = remaining.filter(argument => !argument.remove)
          continue outer
        }
      }
    }
    for (const argument of candidates) argument.remove = true
    remaining = remaining.filter(argument => !argument.remove)
  }
  if (remaining.length === args.length) return value
  const safe = PIPE_SAFE_COMMAND_NAMES.has(normalizeCommandValueName(name))
    ? PIPE_SAFE_COMMAND_ARGUMENT
    : SAFE_COMMAND_ARGUMENT
  return remaining.every(argument => safe.test(argument.raw))
    ? remaining.map(argument => argument.raw).join(' ')
    : ''
}

type GoArgument = {
  bare: string
  contribution: string
  remove: boolean
}

function sanitizeGoFlags(value: string): string {
  const tokens = value.split(/\s+/).filter(Boolean)
  let followsX = false
  const args: GoArgument[] = tokens.map(token => {
    const bare = token.replace(/["']/g, '')
    const contribution = bare.replace(/^--?[\w-]+=/, '')
    const linker = /(?:^|[=\s])--?X[= ]?([^\s=]+)=(.*)$/.exec(bare)
    const assignment =
      linker ??
      (followsX ? /^()([^\s=-][^\s=]*)=(.*)$/.exec(bare) : null)
    followsX = /(?:^|=)--?X$/.test(bare)
    if (assignment === null) {
      return {
        bare,
        contribution,
        remove:
          (/(?:^|[=\s])--?X\b/.test(bare) &&
            !/(?:^|=)--?X$/.test(bare)) ||
          containsCredentialValue(contribution),
      }
    }
    const target = assignment.at(-2) ?? ''
    const property = target.split('/').at(-1) ?? ''
    const assigned = assignment.at(-1) ?? ''
    const prefix = linker === null ? '' : bare.slice(0, linker.index)
    return {
      bare,
      contribution,
      remove:
        isCredentialProperty(property, assigned) ||
        containsCredentialValue(assigned) ||
        containsCredentialValue(target) ||
        (prefix !== '' && containsCredentialValue(prefix)),
    }
  })
  for (let start = 0; start < args.length; start++) {
    for (
      let length = 2;
      length <= 4 && start + length <= args.length;
      length++
    ) {
      const group = args.slice(start, start + length)
      if (
        group.some(argument => argument.remove) ||
        group.slice(1).some(argument => argument.bare.startsWith('-'))
      ) {
        break
      }
      if (
        containsCredentialValue(
          group.map(argument => argument.contribution).join(' '),
        )
      ) {
        for (const argument of group) argument.remove = true
        break
      }
    }
  }
  args.forEach((argument, index) => {
    if (!/(?:^|=)--?X$/.test(argument.bare)) return
    const next = args[index + 1]
    argument.remove =
      next === undefined || next.remove || argument.remove
    if (next !== undefined) next.remove = argument.remove
  })
  const quoteGroups = tokens.map(() => -1)
  let openQuote = -1
  let quote = ''
  tokens.forEach((token, index) => {
    if (openQuote === -1) {
      const first = token[0]
      if (
        (first === '"' || first === "'") &&
        !(token.length > 1 && token.endsWith(first))
      ) {
        openQuote = index
        quote = first
        quoteGroups[index] = openQuote
      }
      return
    }
    quoteGroups[index] = openQuote
    if (token.endsWith(quote)) openQuote = -1
  })
  if (openQuote !== -1) {
    args.forEach((argument, index) => {
      if (quoteGroups[index] === openQuote) argument.remove = true
    })
  }
  args.forEach((argument, index) => {
    if (argument.remove && quoteGroups[index] !== -1) {
      args.forEach((candidate, candidateIndex) => {
        if (quoteGroups[candidateIndex] === quoteGroups[index]) {
          candidate.remove = true
        }
      })
    }
  })
  if (args.every(argument => !argument.remove)) return value
  return tokens
    .filter(
      (token, index) =>
        !args[index]!.remove &&
        (quoteGroups[index] !== -1 || SAFE_COMMAND_ARGUMENT.test(token)),
    )
    .join(' ')
}

function sanitizeSpecialCommandValue(
  name: string,
  value: string,
): string | undefined {
  const normalized = normalizeCommandValueName(name)
  if (normalized === 'GOFLAGS') {
    return value.length > SPECIAL_COMMAND_VALUE_LIMIT
      ? ''
      : sanitizeGoFlags(value)
  }
  if (!SPECIAL_COMMAND_VALUE_NAMES.has(normalized)) return undefined
  return sanitizeJvmCommandValue(name, value)
}

function sanitizeSpecialCommandValues(
  input: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const rewritten: NodeJS.ProcessEnv = {}
  for (const [name, original] of Object.entries(input)) {
    if (original === undefined) continue
    const value = String(original)
    const sanitized = sanitizeSpecialCommandValue(name, value)
    if (sanitized !== undefined && sanitized !== value) {
      rewritten[name] = sanitized
    }
  }
  return rewritten
}

const PRIVATE_KEY_VALUE = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/
const WEBHOOK_VALUE =
  /https:\/\/(?:hooks\.slack\.com\/(?:services|workflows|triggers)\/|(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/|[\w.-]+\.webhook\.office\.com\/webhookb2\/)[\w\/@.~-]{16,}/i
const INLINE_CREDENTIAL_VALUE =
  /(?:(?:^|[;&?#,{]|\/:)\s*|\s)["']?(?!-*jobserver-auth\s*[=:])(?:[a-z0-9_.-]{0,64}(?:password|passwd|pwd|secret|token|(?:account|access|api|private|subscription)[-_]?key|signature|sig|credential)|[a-z0-9_.-]{0,63}[_.-]auth)["']?\s*[=:]\s*["']?(?!(?:true|false|none|null|yes|no|on|off|enabled|disabled|required|optional)(?:$|[;&,\s"']))[^;&,\s"']+/i
const NON_CREDENTIAL_AT_VALUE =
  /^(?:[\w.-]+(?::[\w.-]+)?@sha(?:256|384|512):[0-9a-f]{32,}|npm:(?:@[\w.-]+\/)?[\w.-]+@[\w.^~<>=*|+-]*|[a-z_][\w.-]*:[\w.-]+:v?\d[\w.+\[\](),-]*@(?:jar|war|ear|aar|apk|aab|pom|zip|tar|tgz|module|klib|exe|dll|so|dylib)?)$/i
const URL_AUTHORITY =
  /^(?:localhost|[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.(?=[a-z0-9-]*[a-z])[a-z0-9-]+|[a-z0-9_.-]+(?=:\d+(?:[/?#]|$))|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:.]+\])(?::\d+)?(?:[/?#]|$)/i
const URL_HOST =
  /^(?:(?=[a-z0-9._-]*[a-z])[a-z0-9._-]+|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:.]+\])(?::\d+)?(?:[/?#]|$)/i

function hasKnownTokenPrefix(value: string): boolean {
  return (
    /^(?:gh[opusr]_|github_pat_|glpat-|xox[abpr]-|sk-|pk-|AKIA|eyJ|ya29\.|npm_)/.test(
      value,
    ) ||
    (value.length >= 20 && /[0-9]/.test(value) && /[a-z]/i.test(value))
  )
}

function isNonCredentialAt(before: string, after: string): boolean {
  const match = /^([a-z0-9_-]+(?:\.[a-z0-9_-]+)*):\d+([/?#].*)$/is.exec(
    before,
  )
  if (!match) return false
  if (/[?#&]/.test(match[2]!)) return true
  if (URL_AUTHORITY.test(after)) return false
  if (before.endsWith('/')) return true
  if (/^(?:v?\d|sha\d*:)/i.test(after)) return true
  return !URL_HOST.test(after)
}

function hasUrlCredential(value: string): boolean {
  const whitespace = value.search(/\s/)
  const authority = whitespace === -1 ? value : value.slice(0, whitespace)
  const at = authority.lastIndexOf('@')
  if (at === -1) return false
  const before = authority.slice(0, at)
  if (isNonCredentialAt(before, authority.slice(at + 1))) return false
  return (
    before.includes(':') ||
    (!/[/?#]/.test(before) && hasKnownTokenPrefix(before))
  )
}

function hasScpLikeCredential(value: string): boolean {
  if (!/^[^\s/@:]+:(?!\/\/)(?![\\/])[^\s@]*@[^\s/@]+/.test(value)) {
    return false
  }
  if (/^[a-z]:[\\/]/i.test(value) || NON_CREDENTIAL_AT_VALUE.test(value)) {
    return false
  }
  const end = value.search(/\s|$/)
  const at = value.lastIndexOf('@', end)
  return (
    !isNonCredentialAt(value.slice(0, at), value.slice(at + 1)) &&
    !/^(?:mailto|sips?|xmpp|im|acct):/i.test(value)
  )
}

function containsCredentialValue(value: string): boolean {
  const sample = value.length > 8192 ? value.slice(0, 8192) : value
  let scheme = sample.indexOf('://')
  while (scheme !== -1) {
    if (scheme > 0 && /[a-z0-9+.-]/i.test(sample[scheme - 1] ?? '')) {
      if (hasUrlCredential(sample.slice(scheme + 3))) return true
    }
    scheme = sample.indexOf('://', scheme + 3)
  }
  if (sample.startsWith('//') && hasUrlCredential(sample.slice(2))) return true
  return (
    hasScpLikeCredential(sample) ||
    INLINE_CREDENTIAL_VALUE.test(sample) ||
    WEBHOOK_VALUE.test(sample) ||
    /["']?sonar\.login["']?\s*[:=]\s*["']?[^\s"',}]{8,}/.test(sample) ||
    PRIVATE_KEY_VALUE.test(sample) ||
    /\bauthorization\s*[:=]\s*["']?[a-z][a-z0-9_-]*\s+[A-Za-z0-9._~+\/=-]{8,}/i.test(
      sample,
    ) ||
    /\b(?:[Tt]oken|TOKEN)\s+(?=[A-Za-z0-9_~+=-]*[0-9])(?=[A-Za-z0-9_~+=-]*[A-Z])(?=([A-Za-z0-9_~+=-]{20,}))\1(?![\/.])/.test(
      sample,
    ) ||
    /\b(?:Bearer|Basic)\s+(?=[A-Za-z._~+\/=-]*[0-9]|(?:[A-Za-z0-9._~+\/=-]*?[a-z][A-Z](?![a-z])){2}|[A-Za-z0-9.-]*[_~+\/=])[A-Za-z0-9._~+\/=-]{8,}/.test(
      sample,
    )
  )
}

export function sanitizeRemoteHelperEnvironment(
  input: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const output: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(input)) {
    if (isRemoteCredentialName(key)) continue
    const commandValueName = normalizeCommandValueName(key)
    if (
      value !== undefined &&
      !/^GIT_CONFIG_(?:COUNT|PARAMETERS|(?:KEY|VALUE)_[0-9]+)$/.test(key) &&
      !PROXY_ENVIRONMENT_NAME.test(key) &&
      !isRemoteRegistryEndpoint(key) &&
      !SPECIAL_COMMAND_VALUE_NAMES.has(commandValueName) &&
      containsCredentialValue(String(value))
    ) {
      continue
    }
    output[key] = value
  }
  Object.assign(output, sanitizeRegistryEndpoints(output))
  Object.assign(output, sanitizeSpecialCommandValues(output))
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
