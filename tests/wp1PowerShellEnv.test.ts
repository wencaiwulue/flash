import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getSessionEnvironmentVariables,
  invalidateSessionEnvCache,
  parseSessionEnvironmentScript,
} from '../src/utils/sessionEnvironment.ts'
import {
  clearSessionEnvVars,
  setSessionEnvVar,
} from '../src/utils/sessionEnvVars.ts'
import { createPowerShellProvider } from '../src/utils/shell/powershellProvider.ts'

const original = {
  envFile: process.env.CLAUDE_ENV_FILE,
  config: process.env.CLAUDE_CONFIG_DIR,
}
let root: string | undefined

function useTempRoot(): string {
  root = mkdtempSync(join(tmpdir(), 'wp1-pwsh-'))
  process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
  delete process.env.CLAUDE_ENV_FILE
  clearSessionEnvVars()
  invalidateSessionEnvCache()
  return root
}

afterEach(() => {
  clearSessionEnvVars()
  invalidateSessionEnvCache()
  if (original.envFile === undefined) delete process.env.CLAUDE_ENV_FILE
  else process.env.CLAUDE_ENV_FILE = original.envFile
  if (original.config === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = original.config
  if (root) rmSync(root, { recursive: true, force: true })
  root = undefined
})

describe('PowerShell persisted environment', () => {
  test('parses plain, empty, and quoted export values', () => {
    expect(parseSessionEnvironmentScript(`
export PLAIN=value
export EMPTY=
export SINGLE='two words'
export DOUBLE="three words"
`)).toEqual({
      PLAIN: 'value',
      EMPTY: '',
      SINGLE: 'two words',
      DOUBLE: 'three words',
    })
  })

  test('preserves an escaped dollar as a literal PowerShell value', () => {
    expect(parseSessionEnvironmentScript(
      String.raw`export PATH="\$PATH:./node_modules/.bin"`,
    )).toEqual({ PATH: '$PATH:./node_modules/.bin' })
  })

  test.each([
    'export BAD=$(printf hacked)',
    'export BAD=`printf hacked`',
    'export BAD="value $(printf hacked)"',
    'export PATH="$PATH:./node_modules/.bin"',
    'export HOME="$HOME/.claude"',
    'export BAD=touch /tmp/nope',
    'export BAD=value; touch /tmp/nope',
    'export BAD=value > /tmp/nope',
    'function f { touch /tmp/nope }',
    'export BAD="unterminated',
  ])('rejects unsafe or unsupported line %s', line => {
    expect(parseSessionEnvironmentScript(line)).toEqual({})
  })

  test('applies persisted vars before /env vars and sandbox protection', async () => {
    const base = useTempRoot()
    const envFile = join(base, 'persisted.sh')
    writeFileSync(envFile, [
      'export WP1_ORDER=persisted',
      "export WP1_PERSISTED='from file'",
      'export TMPDIR=persisted',
      'export CLAUDE_CODE_TMPDIR=persisted',
      '',
    ].join('\n'))
    process.env.CLAUDE_ENV_FILE = envFile
    setSessionEnvVar('WP1_ORDER', 'explicit')
    setSessionEnvVar('TMPDIR', 'explicit')

    const provider = createPowerShellProvider('pwsh')
    const sandboxTmp = join(base, 'sandbox')
    await provider.buildExecCommand('Write-Output ok', {
      id: 'wp1',
      sandboxTmpDir: sandboxTmp,
      useSandbox: true,
    })
    expect(await provider.getEnvironmentOverrides('')).toEqual({
      WP1_ORDER: 'explicit',
      WP1_PERSISTED: 'from file',
      TMPDIR: sandboxTmp,
      CLAUDE_CODE_TMPDIR: sandboxTmp,
    })
  })

  test('maps safe values without executing arbitrary Bash lines', async () => {
    const base = useTempRoot()
    const marker = join(base, 'must-not-exist')
    const envFile = join(base, 'persisted.sh')
    writeFileSync(envFile, [
      'export WP1_SAFE=safe',
      `export WP1_BAD=$(touch ${marker})`,
      `touch ${marker}`,
      '',
    ].join('\n'))
    process.env.CLAUDE_ENV_FILE = envFile

    const provider = createPowerShellProvider('pwsh')
    expect(await provider.getEnvironmentOverrides('')).toEqual({
      WP1_SAFE: 'safe',
    })
    expect(existsSync(marker)).toBe(false)
    expect(await getSessionEnvironmentVariables()).toEqual({ WP1_SAFE: 'safe' })
  })
})
