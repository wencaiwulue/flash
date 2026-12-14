import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmod,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  runPolicyHelper,
  sanitizeRemoteHelperEnvironment,
} from '../src/utils/settings/policyHelperRunner.ts'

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

  test('distinguishes timeout, nonzero exit, oversize, and invalid schema', async () => {
    const slow = await helper('sleep 2')
    expect(
      (
        await runPolicyHelper(
          { path: slow, timeoutMs: 1000 },
          { fromPerOs: false },
        )
      ).error?.code,
    ).toBe('timed_out')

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
      attempts: 2,
      error: { code: 'aborted' },
    })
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
    expect(result.PSModulePath).toBeUndefined()
    expect(result.GIT_CONFIG_NOSYSTEM).toBe('1')
    expect(result.PYTHONNOUSERSITE).toBe('1')
    expect(result.PATH).toBe(
      process.platform === 'win32'
        ? 'C:\\Windows\\System32;C:\\Windows\\System32\\WindowsPowerShell\\v1.0'
        : '/usr/local/bin:/usr/bin:/bin',
    )
  })
})
