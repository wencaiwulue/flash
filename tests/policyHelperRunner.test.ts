import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  stat,
  rm,
  writeFile,
} from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { getEventListeners } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  boundPolicyHelperFailureDiagnostic,
  runPolicyHelper,
  sanitizeRemoteHelperEnvironment,
} from '../src/utils/settings/policyHelperRunner.ts'
import * as debug from '../src/utils/debug.ts'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })),
  )
})

async function helper(body: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'policy-helper-'))
  dirs.push(dir)
  const file = join(dir, 'helper')
  await writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o700 })
  await chmod(file, 0o700)
  return file
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'policy-helper-'))
  dirs.push(dir)
  return dir
}

describe('policyHelper runner', () => {
  test('runs with no args, version env, POSIX root cwd, and parses envelope', async () => {
    const file = await helper(`
      [ "$#" -eq 0 ] || exit 61
      [ "$CLAUDE_CODE_VERSION" = "2.1.311" ] || exit 62
      [ "$PWD" = "/" ] || exit 63
      printf '{"managedSettings":{"cleanupPeriodDays":7},"appendSystemPrompt":"extra"}'
    `)
    const result = await runPolicyHelper(
      { path: file },
      { fromPerOs: false },
    )
    expect(result).toMatchObject({
      output: {
        managedSettings: { cleanupPeriodDays: 7 },
        appendSystemPrompt: 'extra',
      },
      attempts: 1,
    })
  })

  test('runs remote path helpers from their configured directory', async () => {
    const file = await helper(`
      [ -f sibling.json ] || exit 81
      printf '{}'
    `)
    await writeFile(join(file, '..', 'sibling.json'), '{}')
    const result = await runPolicyHelper(
      { path: file },
      { fromPerOs: true, remote: true, env: {} },
    )
    expect(result).toMatchObject({ output: {}, attempts: 1 })
  })

  test('derives remote ps1 cwd from config.path instead of pwsh', async () => {
    const { helperWorkingDirectory } = await import(
      '../src/utils/settings/policyHelperRunner.ts'
    )
    const config = { path: 'D:\\policy\\helper.ps1' }
    const plan = { file: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' }
    expect(helperWorkingDirectory(config, plan, true, 'win32')).toBe(
      'D:\\policy',
    )
    expect(helperWorkingDirectory(config, plan, false, 'win32')).toBe(
      'C:\\Program Files\\PowerShell\\7',
    )
    expect(
      helperWorkingDirectory(
        {},
        { file: plan.file, input: "Write-Output '{}'" },
        true,
        'win32',
      ),
    ).toBe('C:\\Program Files\\PowerShell\\7')
  })

  test('rejects a path that is not a regular file', async () => {
    const dir = await tempDir()
    const result = await runPolicyHelper(
      { path: dir },
      { fromPerOs: false },
    )
    expect(result).toMatchObject({
      attempts: 1,
      error: { code: 'not_a_file' },
    })
  })

  test('does not spawn after stat exhausts the shared budget', async () => {
    const file = await helper(
      'printf executed > "$0.executed"; printf \'{}\'',
    )
    let clock = 0
    const result = await runPolicyHelper(
      { path: file, timeoutMs: 1000 },
      {
        fromPerOs: false,
        now: () => clock,
        statFile: async path => {
          clock = 1000
          return stat(path)
        },
      },
    )
    expect(result).toMatchObject({
      attempts: 1,
      error: { code: 'not_a_file' },
    })
    expect(await readFile(`${file}.executed`, 'utf8').catch(() => null)).toBe(
      null,
    )
  })

  test('distinguishes timeout, nonzero exit, oversize, and invalid schema', async () => {
    const slow = await helper('printf timeout-output-must-not-leak; sleep 2')
    const timeout = await runPolicyHelper(
      { path: slow, timeoutMs: 1000 },
      { fromPerOs: false },
    )
    expect(timeout.error?.code).toBe('timed_out')
    expect(timeout.error?.message).toBe('timed out after 1000ms')
    expect(timeout.error?.message).not.toContain('timeout-output-must-not-leak')

    const failing = await helper('printf failure >&2; exit 3')
    expect(
      (
        await runPolicyHelper(
          { path: failing },
          { fromPerOs: false },
        )
      ).error,
    ).toMatchObject({ code: 'exit_nonzero' })

    const large = await helper('head -c 1048577 /dev/zero')
    expect(
      (
        await runPolicyHelper(
          { path: large },
          { fromPerOs: false },
        )
      ).error?.code,
    ).toBe('oversize')

    const invalid = await helper('printf \'{"managedSettings":[]}\'')
    expect(
      (
        await runPolicyHelper(
          { path: invalid },
          { fromPerOs: false },
        )
      ).error?.code,
    ).toBe('schema_rejected')
  })

  test('bounds nonzero stderr diagnostics at the upstream 2048-character boundary and keeps full output in debug', async () => {
    const output = `stderr-secret-${'x'.repeat(3000)}`
    const file = await helper(
      `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`process.stderr.write(${JSON.stringify(output)});process.stdout.write('stdout-must-not-be-used');process.exit(7)`)}`,
    )
    const debugSpy = spyOn(debug, 'logForDebugging')
    try {
      const result = await runPolicyHelper({ path: file }, { fromPerOs: false })
      const full = `exited with code 7: ${output}`
      const shown = full.slice(0, 2048)
      expect(result.error?.code).toBe('exit_nonzero')
      expect(result.error?.message).toBe(
        `${shown}… (+${full.length - shown.length} chars not shown; the full output is in the debug log)`,
      )
      expect(result.error?.message).not.toContain('stdout-must-not-be-used')
      expect(result.error?.message).not.toContain(output)
      expect(debugSpy.mock.calls.some(call => String(call[0]).includes(output))).toBe(true)
    } finally {
      debugSpy.mockRestore()
    }
  })

  test('falls back to bounded stdout when stderr is empty and logs its full value only to debug', async () => {
    const output = `stdout-secret-${'y'.repeat(3000)}`
    const file = await helper(
      `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`process.stdout.write(${JSON.stringify(output)});process.exit(9)`)}`,
    )
    const debugSpy = spyOn(debug, 'logForDebugging')
    try {
      const result = await runPolicyHelper({ path: file }, { fromPerOs: false })
      const full = `exited with code 9: ${output}`
      const shown = full.slice(0, 2048)
      expect(result.error?.message).toBe(
        `${shown}… (+${full.length - shown.length} chars not shown; the full output is in the debug log)`,
      )
      expect(result.error?.message).not.toContain(output)
      expect(debugSpy.mock.calls.some(call => String(call[0]).includes(output))).toBe(true)
    } finally {
      debugSpy.mockRestore()
    }
  })

  test('truncates multibyte nonzero diagnostics without splitting a grapheme or surrogate pair', async () => {
    const output = '🔐'.repeat(1500)
    const file = await helper(
      `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`process.stderr.write(${JSON.stringify(output)});process.exit(4)`)}`,
    )
    const result = await runPolicyHelper({ path: file }, { fromPerOs: false })
    const full = `exited with code 4: ${output}`
    expect(result.error?.message).toContain('… (+')
    expect(result.error?.message).toContain('chars not shown; the full output is in the debug log')
    expect(result.error?.message).not.toContain(output)
    expect(result.error?.message).not.toMatch(/[\uD800-\uDBFF]…/u)
    expect(full.length).toBeGreaterThan(2048)
  })

  test('keeps bounded diagnostics idempotent without splitting graphemes', () => {
    const raw = {
      code: 'exit_nonzero' as const,
      message: `exited with code 4: ${'🔐'.repeat(1500)}`,
    }
    const once = boundPolicyHelperFailureDiagnostic(raw)
    expect(once.message).toContain('… (+')
    expect(once.message).not.toMatch(/[\uD800-\uDBFF]…/u)
    expect(boundPolicyHelperFailureDiagnostic(once)).toBe(once)
  })

  test('accepts stdout at exactly 1 MiB', async () => {
    const file = await helper(
      "printf '{}'; head -c 1048574 /dev/zero | tr '\\000' ' '",
    )
    const result = await runPolicyHelper(
      { path: file },
      { fromPerOs: false },
    )
    expect(result).toMatchObject({ output: {}, attempts: 1 })
  })

  test('counts multibyte stdout toward the byte limit', async () => {
    expect(Buffer.byteLength('€'.repeat(400_000))).toBe(1_200_000)
    const file = await helper(
      `${JSON.stringify(process.execPath)} -e 'process.stdout.write(JSON.stringify({appendSystemPrompt:"€".repeat(400000)}))'`,
    )
    const result = await runPolicyHelper(
      { path: file },
      { fromPerOs: false },
    )
    expect(result).toMatchObject({
      attempts: 1,
      error: { code: 'oversize', message: expect.stringContaining('stdout') },
    })
  })

  test('counts multibyte stderr toward the byte limit', async () => {
    const file = await helper(
      `${JSON.stringify(process.execPath)} -e 'process.stderr.write("€".repeat(400000));process.stdout.write("{}")'`,
    )
    const result = await runPolicyHelper(
      { path: file },
      { fromPerOs: false },
    )
    expect(result).toMatchObject({
      attempts: 1,
      error: { code: 'oversize', message: expect.stringContaining('stderr') },
    })
  })

  test('rejects stderr over 1 MiB', async () => {
    const file = await helper('head -c 1048577 /dev/zero >&2')
    const result = await runPolicyHelper(
      { path: file },
      { fromPerOs: false },
    )
    expect(result).toMatchObject({
      attempts: 1,
      error: { code: 'oversize', message: expect.stringContaining('stderr') },
    })
  })

  test('distinguishes malformed JSON and an invalid envelope', async () => {
    const malformed = await helper("printf 'not-json'")
    expect(
      (
        await runPolicyHelper(
          { path: malformed },
          { fromPerOs: false },
        )
      ).error?.code,
    ).toBe('parse_failed')

    const invalid = await helper("printf '{\"appendSystemPrompt\":1}'")
    expect(
      (
        await runPolicyHelper(
          { path: invalid },
          { fromPerOs: false },
        )
      ).error?.code,
    ).toBe('envelope_invalid')
  })

  test('retries only execution failures and preserves attempts', async () => {
    const file = await helper(
      'if [ ! -f "$0.count" ]; then : > "$0.count"; exit 1; fi; printf \'{}\'',
    )
    const result = await runPolicyHelper(
      { path: file, retries: 1 },
      { fromPerOs: true, sleep: async () => {} },
    )
    expect(result).toMatchObject({ output: {}, attempts: 2 })
  })

  test('does not retry non-execution failures', async () => {
    const file = await helper("printf 'not-json'")
    let sleeps = 0
    const result = await runPolicyHelper(
      { path: file, retries: 5 },
      {
        fromPerOs: true,
        sleep: async () => {
          sleeps++
        },
      },
    )
    expect(result).toMatchObject({
      attempts: 1,
      error: { code: 'parse_failed' },
    })
    expect(sleeps).toBe(0)
  })

  test('honors cancellation that arrives while the helper is running', async () => {
    const file = await helper('sleep 2; printf \'{}\'')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 50)
    try {
      const result = await runPolicyHelper(
        { path: file, retries: 3 },
        { fromPerOs: true, signal: controller.signal },
      )
      expect(result).toMatchObject({
        attempts: 1,
        error: { code: 'aborted' },
      })
    } finally {
      clearTimeout(timer)
    }
  })

  test('honors cancellation that arrives after an execution failure', async () => {
    const file = await helper('exit 1')
    const controller = new AbortController()
    const result = await runPolicyHelper(
      { path: file, retries: 3 },
      {
        fromPerOs: true,
        signal: controller.signal,
        sleep: async () => {
          controller.abort()
        },
      },
    )
    expect(result).toMatchObject({
      attempts: 1,
      error: { code: 'aborted' },
    })
  })

  test('cancels the default retry backoff on abort', async () => {
    const file = await helper('exit 1')
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let started = 0
    const random = spyOn(Math, 'random').mockImplementation(() => {
      started = performance.now()
      timer = setTimeout(() => controller.abort(), 50)
      return 0
    })
    try {
      const result = await runPolicyHelper(
        { path: file, retries: 3 },
        { fromPerOs: true, signal: controller.signal },
      )
      expect(performance.now() - started).toBeLessThan(200)
      expect(result).toMatchObject({
        attempts: 1,
        error: { code: 'aborted' },
      })
    } finally {
      clearTimeout(timer)
      random.mockRestore()
    }
  })

  test('cancels the default retry backoff when generation changes', async () => {
    const file = await helper('exit 1')
    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let started = 0
    const random = spyOn(Math, 'random').mockImplementation(() => {
      started = performance.now()
      timer = setTimeout(() => {
        current = false
      }, 50)
      return 0
    })
    try {
      const result = await runPolicyHelper(
        { path: file, retries: 3 },
        { fromPerOs: true, isCurrent: () => current },
      )
      expect(performance.now() - started).toBeLessThan(200)
      expect(result).toMatchObject({
        attempts: 1,
        error: { code: 'aborted' },
      })
    } finally {
      clearTimeout(timer)
      random.mockRestore()
    }
  })

  test('returns aborted rather than retrying an aborted stat', async () => {
    const controller = new AbortController()
    let sleeps = 0
    const timer = setTimeout(() => controller.abort(), 20)
    try {
      const result = await runPolicyHelper(
        { path: '/tmp/policy-helper-aborted-stat', retries: 3 },
        {
          fromPerOs: false,
          signal: controller.signal,
          statFile: () => new Promise(() => {}),
          sleep: async () => {
            sleeps++
          },
        },
      )
      expect(result).toMatchObject({
        attempts: 1,
        error: { code: 'aborted' },
      })
      expect(sleeps).toBe(0)
    } finally {
      clearTimeout(timer)
    }
  })

  test('does not retain stat abort listeners after success or failure', async () => {
    const controller = new AbortController()
    const signal = controller.signal
    const baseline = getEventListeners(signal, 'abort').length
    const file = await helper("printf '{}'")
    for (let run = 0; run < 12; run++) {
      expect(
        await runPolicyHelper(
          { path: file },
          { fromPerOs: false, signal },
        ),
      ).toMatchObject({ output: {}, attempts: 1 })
    }
    expect(getEventListeners(signal, 'abort')).toHaveLength(baseline)

    const dir = await tempDir()
    const missing = join(dir, 'missing')
    for (let run = 0; run < 12; run++) {
      expect(
        await runPolicyHelper(
          { path: missing },
          { fromPerOs: false, signal },
        ),
      ).toMatchObject({ attempts: 1, error: { code: 'not_a_file' } })
    }
    expect(getEventListeners(signal, 'abort')).toHaveLength(baseline)
  })

  test('sanitizes local inline sh interpreter state', async () => {
    const result = await runPolicyHelper(
      {
        script: `
          [ "$PATH" = "/usr/bin:/bin:/usr/sbin:/sbin" ] || exit 71
          [ "$LC_ALL" = "C" ] || exit 72
          [ -z "\${ENV+x}" ] || exit 73
          [ -z "\${BASH_ENV+x}" ] || exit 74
          [ -z "\${LD_PRELOAD+x}" ] || exit 75
          [ -z "\${DYLD_INSERT_LIBRARIES+x}" ] || exit 76
          [ -z "\${TMPDIR+x}" ] || exit 77
          printf '{}'
        `,
        interpreter: 'sh',
      },
      {
        fromPerOs: true,
        env: {
          PATH: '/tmp/untrusted',
          LC_ALL: 'C.UTF-8',
          ENV: 'placeholder',
          BASH_ENV: 'placeholder',
          LD_PRELOAD: 'placeholder',
          DYLD_INSERT_LIBRARIES: 'placeholder',
          TMPDIR: '/tmp/untrusted',
        },
      },
    )
    expect(result).toMatchObject({ output: {}, attempts: 1 })
  })

  test('sanitizes local pwsh and ps1 interpreter state', async () => {
    const { sanitizeInterpreterEnvironment } = await import(
      '../src/utils/settings/policyHelperRunner.ts'
    )
    const interpreter = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
    const input = {
      PATH: 'placeholder',
      Path: 'placeholder',
      PSMODULEPATH: 'placeholder',
      DOTNET_STARTUP_HOOKS: 'placeholder',
      COMPLUS_PROFILER: 'placeholder',
      COR_ENABLE_PROFILING: 'placeholder',
      CORECLR_ENABLE_PROFILING: 'placeholder',
      APPDOMAIN_MANAGER_ASM: 'placeholder',
      DEVPATH: 'placeholder',
      __PSLOCKDOWNPOLICY: 'placeholder',
      HOME: 'placeholder',
    }
    const modulePath =
      'C:\\Program Files\\PowerShell\\7\\Modules;C:\\Program Files\\PowerShell\\Modules;C:\\Program Files\\WindowsPowerShell\\Modules;C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules'
    const inline = sanitizeInterpreterEnvironment(input, {
      file: interpreter,
      routedInterpreter: 'pwsh',
    })
    expect(inline.HOME).toBe('placeholder')
    expect(inline.Path).toBeUndefined()
    expect(inline.PSMODULEPATH).toBeUndefined()
    expect(inline.DOTNET_STARTUP_HOOKS).toBeUndefined()
    expect(inline.COMPLUS_PROFILER).toBeUndefined()
    expect(inline.COR_ENABLE_PROFILING).toBeUndefined()
    expect(inline.CORECLR_ENABLE_PROFILING).toBeUndefined()
    expect(inline.APPDOMAIN_MANAGER_ASM).toBeUndefined()
    expect(inline.DEVPATH).toBeUndefined()
    expect(inline.__PSLOCKDOWNPOLICY).toBeUndefined()
    expect(inline.PSModulePath).toBe(modulePath)
    expect(inline.CLAUDE_CODE_POLICY_HELPER_PSMODULEPATH).toBe(modulePath)
    expect(inline.PATH).toBe(
      'C:\\Program Files\\PowerShell\\7;C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\Wbem;C:\\Windows\\System32\\WindowsPowerShell\\v1.0',
    )
    expect(inline.PATHEXT).toBe(
      '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC',
    )
    expect(inline.COMSPEC).toBe('C:\\Windows\\System32\\cmd.exe')
    expect(inline.TERM).toBe('dumb')
    expect(inline.CLAUDE_CODE_POLICY_HELPER_PS1_PATH).toBeUndefined()

    const ps1 = sanitizeInterpreterEnvironment(input, {
      file: interpreter,
      routedInterpreter: 'pwsh',
      ps1Path: 'D:\\policy\\helper.ps1',
    })
    expect(ps1.CLAUDE_CODE_POLICY_HELPER_PS1_PATH).toBe(
      'D:\\policy\\helper.ps1',
    )
  })

  test('inline sh reads stdin without writing a script file', async () => {
    const dir = await tempDir()
    const result = await runPolicyHelper(
      {
        script: 'printf \'{"appendSystemPrompt":"inline"}\'',
        interpreter: 'sh',
      },
      { fromPerOs: true, env: { TMPDIR: dir } },
    )
    expect(result).toMatchObject({
      output: { appendSystemPrompt: 'inline' },
      attempts: 1,
    })
    expect(await readdir(dir)).toEqual([])
  })

  test('uses exactly the stock PowerShell candidates', async () => {
    const { POWERSHELL_CANDIDATES } = await import(
      '../src/utils/settings/policyHelperRunner.ts'
    )
    expect(POWERSHELL_CANDIDATES).toEqual([
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      'C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe',
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ])
  })

  test('selects only a canonical regular-file PowerShell candidate', async () => {
    const { resolvePwshPath } = await import(
      '../src/utils/settings/policyHelperRunner.ts'
    )
    const dir = await tempDir()
    const file = join(dir, 'pwsh.exe')
    await writeFile(file, 'placeholder')
    const canonical = realpathSync(file)
    expect(resolvePwshPath([dir, canonical], 'win32')).toBe(canonical)
    expect(resolvePwshPath([dir], 'win32')).toBeNull()
    expect(resolvePwshPath([canonical], 'darwin')).toBeNull()
  })

  test('uses the upstream PowerShell wrappers for inline and ps1 helpers', async () => {
    const { powerShellArguments } = await import(
      '../src/utils/settings/policyHelperRunner.ts'
    )
    const prefix = [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
    ]
    const inline = powerShellArguments()
    expect(inline.slice(0, 5)).toEqual(prefix)
    expect(inline).toHaveLength(6)
    expect(inline[5]).toContain(
      '$env:PSModulePath = $env:CLAUDE_CODE_POLICY_HELPER_PSMODULEPATH;',
    )
    expect(inline[5]).toContain(
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()',
    )
    expect(inline[5]).toContain(
      '$LASTEXITCODE = 0; try { Invoke-Expression (@($input) -join [char]10) }',
    )
    expect(inline[5]).toContain(
      'catch { Write-Error $_; exit 1 }; exit $LASTEXITCODE',
    )

    const ps1 = powerShellArguments('D:\\policy\\helper.ps1')
    expect(ps1.slice(0, 5)).toEqual(prefix)
    expect(ps1).toHaveLength(6)
    expect(ps1[5]).toContain(
      'try { & ($env:CLAUDE_CODE_POLICY_HELPER_PS1_PATH) }',
    )
    expect(ps1[5]).toContain(
      'catch { Write-Error $_; exit 1 }; exit $LASTEXITCODE',
    )
    expect(ps1).not.toContain('-File')
    expect(ps1).not.toContain('D:\\policy\\helper.ps1')
  })

  test.skipIf(process.platform === 'win32')(
    'does not resolve pwsh from PATH',
    async () => {
      const dir = await tempDir()
      const fakePwsh = join(dir, 'pwsh')
      await writeFile(fakePwsh, '#!/bin/sh\nprintf \'{}\'\n', { mode: 0o700 })
      const result = await runPolicyHelper(
        { script: 'ignored', interpreter: 'pwsh' },
        { fromPerOs: true, env: { PATH: dir } },
      )
      expect(result).toMatchObject({
        attempts: 1,
        error: { code: 'interpreter_unavailable' },
      })
    },
  )

  test('sanitizes secret and interpreter state for remote helpers', () => {
    const result = sanitizeRemoteHelperEnvironment({
      ANTHROPIC_API_KEY: 'placeholder',
      AWS_SECRET_ACCESS_KEY: 'placeholder',
      LC_ALL: 'C.UTF-8',
      HOME: '/tmp',
      PATH: '/untrusted',
      PSModulePath: '/untrusted',
    })
    expect(result.ANTHROPIC_API_KEY).toBeUndefined()
    expect(result.AWS_SECRET_ACCESS_KEY).toBeUndefined()
    expect(result.HOME).toBe('/tmp')
    expect(result.LC_ALL).toBe('C')
    expect(result.PSModulePath).toBe('/var/empty/claude-code-policy-helper')
    expect(result.GIT_CONFIG_NOSYSTEM).toBe('1')
    expect(result.PYTHONNOUSERSITE).toBe('1')
    expect(result.PATH).toBe('/usr/bin:/bin:/usr/sbin:/sbin')
  })

  test('removes the complete credential boundary with normalized names', () => {
    const names = [
      'SLACK_WEBHOOK_URL',
      'DISCORD_WEBHOOK_URL',
      'ANTHROPIC_CUSTOM_HEADERS',
      'GIT_CONFIG_GLOBAL',
      'NPM_CONFIG_USERCONFIG',
      'KUBECONFIG',
      'AZURE_CLIENT_CERTIFICATE_PATH',
      'AWS_SHARED_CREDENTIALS_FILE',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'INPUT_SLACK_WEBHOOK_URL',
      'npm_config_userconfig',
      'Path',
      'PSMODULEPATH',
      'LD_PRELOAD',
      'DYLD_INSERT_LIBRARIES',
      'PYTHONPATH',
      'GIT_CONFIG_COUNT',
      'GIT_CONFIG_KEY_0',
      'GIT_CONFIG_VALUE_0',
      'POETRY_HTTP_BASIC_EXAMPLE_PASSWORD',
      'ORG_GRADLE_PROJECT_exampleToken',
      'GITHUB_TOKEN',
      'GH_TOKEN',
    ]
    const result = sanitizeRemoteHelperEnvironment(
      Object.fromEntries([
        ...names.map(name => [name, 'placeholder']),
        ['HOME', '/tmp'],
      ]),
    )
    for (const name of names) {
      if (name !== 'GIT_CONFIG_GLOBAL') expect(result[name]).toBeUndefined()
    }
    expect(result.HOME).toBe('/tmp')
    expect(result.GIT_CONFIG_GLOBAL).toBe(
      '/var/empty/claude-code-policy-helper',
    )
    expect(result.PSModulePath).toBe('/var/empty/claude-code-policy-helper')
    expect(result.ZDOTDIR).toBe('/var/empty/claude-code-policy-helper')
    expect(result.XDG_CONFIG_HOME).toBe('/var/empty/claude-code-policy-helper')
  })

  test.each([
    [
      'SERVICE_URL',
      'https://user:placeholder@example.invalid/',
      undefined,
    ],
    [
      'PIP_INDEX_URL',
      'https://user:placeholder@example.invalid/simple',
      'https://example.invalid/simple',
    ],
    [
      'INPUT_PIP_INDEX_URL',
      'https://user:placeholder@example.invalid/simple',
      'https://example.invalid/simple',
    ],
    [
      'NPM_CONFIG_REGISTRY',
      'https://user:placeholder@example.invalid/',
      'https://example.invalid/',
    ],
    ['GOPROXY', 'https://user:placeholder@example.invalid/', 'off'],
  ])('removes remote credentials from %s values', (name, value, expected) => {
    const result = sanitizeRemoteHelperEnvironment({ [name]: value })
    expect(result[name]).toBe(expected)
  })

  test.each([
    [
      'CARGO_REGISTRIES_EXAMPLE_INDEX',
      'https://user:placeholder@example.invalid/index',
      'https://example.invalid/index',
    ],
    [
      'POETRY_REPOSITORIES_EXAMPLE_URL',
      'https://user:placeholder@example.invalid/simple',
      'https://example.invalid/simple',
    ],
    [
      'NPM_CONFIG_@EXAMPLE:REGISTRY',
      'https://user:placeholder@example.invalid/',
      'https://example.invalid/',
    ],
  ])('sanitizes dynamic registry endpoint %s', (name, value, expected) => {
    const result = sanitizeRemoteHelperEnvironment({ [name]: value })
    expect(result[name]).toBe(expected)
  })

  test('preserves ordinary and registry URLs without credentials', () => {
    const input = {
      SERVICE_URL: 'https://example.invalid/path',
      PIP_INDEX_URL: 'https://example.invalid/simple',
      GOPROXY: 'https://example.invalid/,direct',
      'NPM_CONFIG_@EXAMPLE:REGISTRY': 'https://example.invalid/',
    }
    expect(sanitizeRemoteHelperEnvironment(input)).toMatchObject(input)
  })

  test.each([
    ['MAVEN_OPTS', '-Dservice.password=placeholder', ''],
    ['GOFLAGS', '-X=main.token=placeholder', ''],
    [
      'JAVA_OPTS',
      '-Xmx512m -Dfile.encoding=UTF-8 -Dservice.apiKey=placeholder',
      '-Xmx512m -Dfile.encoding=UTF-8',
    ],
    [
      'MAVEN_OPTS',
      '-Dapp.mode=prod -Dservice.password=placeholder -Dworker.count=2',
      '-Dapp.mode=prod -Dworker.count=2',
    ],
    [
      'GRADLE_OPTS',
      '  -Dorg.gradle.daemon=false   -Dorg.gradle.project.authToken=placeholder\t-Dapp.mode=prod  ',
      '-Dorg.gradle.daemon=false -Dapp.mode=prod',
    ],
    [
      'SBT_OPTS',
      '-Dsbt.log.noformat=true -Dsbt.boot.credentials=placeholder -Xmx1g',
      '-Dsbt.log.noformat=true -Xmx1g',
    ],
    [
      'SONAR_SCANNER_OPTS',
      '-Dsonar.host.url=https://sonar.example.invalid -Dsonar.token=placeholder -Dsonar.projectKey=example',
      '-Dsonar.host.url=https://sonar.example.invalid -Dsonar.projectKey=example',
    ],
    [
      'MAVEN_ARGS',
      '-D service.password=placeholder -D app.mode=prod --batch-mode',
      '-D app.mode=prod --batch-mode',
    ],
    [
      'MAVEN_ARGS',
      '--define=service.password=placeholder --define=app.mode=prod --batch-mode',
      '--define=app.mode=prod --batch-mode',
    ],
    [
      'input_maven_opts',
      '-DSERVICE.PASSWORD=placeholder -Dapp.mode=prod',
      '-Dapp.mode=prod',
    ],
    [
      'maven-opts',
      '-Dservice.password=placeholder -Dapp.mode=prod',
      '-Dapp.mode=prod',
    ],
    [
      'MAVEN_OPTS',
      '"-Dservice.password=placeholder" -Dapp.mode=prod',
      '-Dapp.mode=prod',
    ],
    [
      'MAVEN_OPTS',
      '-Dapp.greeting="hello world" -Dservice.password=placeholder',
      '',
    ],
    [
      'GOFLAGS',
      '-X=main.version=1.2.3 -X=main.token=placeholder -mod=readonly',
      '-X=main.version=1.2.3 -mod=readonly',
    ],
    [
      'GOFLAGS',
      '"-X=main.token=place holder" -mod=readonly',
      '-mod=readonly',
    ],
  ])('sanitizes special command arguments in %s', (name, value, expected) => {
    expect(sanitizeRemoteHelperEnvironment({ [name]: value })[name]).toBe(
      expected,
    )
  })

  test('preserves special command arguments without credentials verbatim', () => {
    const input = {
      JAVA_OPTS: '-Xmx512m -Dfile.encoding=UTF-8',
      MAVEN_OPTS: '  -Dapp.greeting="hello world"\t-Xmx512m  ',
      GRADLE_OPTS: '-Dorg.gradle.daemon=false',
      SBT_OPTS: '-Dsbt.log.noformat=true',
      SONAR_SCANNER_OPTS:
        '-Dsonar.host.url=https://sonar.example.invalid -Dsonar.projectKey=example',
      GOFLAGS: '  -X=main.version=1.2.3\t-mod=readonly  ',
    }
    expect(sanitizeRemoteHelperEnvironment(input)).toMatchObject(input)
  })

  test('uses the upstream safe Windows replacement environment', () => {
    const result = sanitizeRemoteHelperEnvironment(
      { Path: 'placeholder', PSMODULEPATH: 'placeholder' },
      'win32',
    )
    expect(result.Path).toBeUndefined()
    expect(result.PATH).toBe(
      'C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\Wbem;C:\\Windows\\System32\\WindowsPowerShell\\v1.0',
    )
    expect(result.PSModulePath).toBe(
      'C:\\Program Files\\WindowsPowerShell\\Modules;C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules',
    )
    expect(result.GIT_CONFIG_GLOBAL).toBe(
      'C:\\Windows\\claude-code-policy-helper',
    )
    expect(result.COMSPEC).toBe('C:\\Windows\\System32\\cmd.exe')
    expect(result.PATHEXT).toBe(
      '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC',
    )
    expect(result.SystemRoot).toBe('C:\\Windows')
    expect(result.windir).toBe('C:\\Windows')
    expect(result.SystemDrive).toBe('C:')
  })
})
