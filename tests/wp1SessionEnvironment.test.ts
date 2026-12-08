import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearCwdEnvFiles,
  getHookEnvFilePath,
  getSessionEnvironmentScript,
  invalidateSessionEnvCache,
} from '../src/utils/sessionEnvironment.ts'

const original = {
  envFile: process.env.CLAUDE_ENV_FILE,
  config: process.env.CLAUDE_CONFIG_DIR,
}
let root: string | undefined

function useTempRoot(): string {
  root = mkdtempSync(join(tmpdir(), 'wp1-env-'))
  process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
  delete process.env.CLAUDE_ENV_FILE
  invalidateSessionEnvCache()
  return root
}

afterEach(() => {
  invalidateSessionEnvCache()
  if (original.envFile === undefined) delete process.env.CLAUDE_ENV_FILE
  else process.env.CLAUDE_ENV_FILE = original.envFile
  if (original.config === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = original.config
  if (root) rmSync(root, { recursive: true, force: true })
  root = undefined
})

describe('session environment cache', () => {
  test('orders the parent file and hook files deterministically', async () => {
    const base = useTempRoot()
    const parent = join(base, 'parent.sh')
    writeFileSync(parent, 'export PARENT=parent\n')
    process.env.CLAUDE_ENV_FILE = parent
    const setup10 = await getHookEnvFilePath('Setup', 10)
    const setup2 = await getHookEnvFilePath('Setup', 2)
    const session1 = await getHookEnvFilePath('SessionStart', 1)
    writeFileSync(setup10, 'export ORDER=setup10\n')
    writeFileSync(setup2, 'export ORDER=setup2\n')
    writeFileSync(session1, 'export ORDER=session1\n')
    expect(await getSessionEnvironmentScript()).toBe([
      'export PARENT=parent',
      'export ORDER=setup2',
      'export ORDER=setup10',
      'export ORDER=session1',
    ].join('\n'))
  })

  test('reloads same-size content when mtime changes', async () => {
    const base = useTempRoot()
    const file = join(base, 'env.sh')
    writeFileSync(file, 'export WP1_VALUE=one\n')
    process.env.CLAUDE_ENV_FILE = file
    expect(await getSessionEnvironmentScript()).toContain('one')
    writeFileSync(file, 'export WP1_VALUE=two\n')
    utimesSync(file, new Date(), new Date(Date.now() + 5_000))
    expect(await getSessionEnvironmentScript()).toContain('two')
  })

  test('does not reuse old values after clear or delete', async () => {
    const base = useTempRoot()
    const file = join(base, 'env.sh')
    writeFileSync(file, 'export WP1_VALUE=old\n')
    process.env.CLAUDE_ENV_FILE = file
    expect(await getSessionEnvironmentScript()).toContain('old')
    writeFileSync(file, '')
    expect(await getSessionEnvironmentScript()).toBeNull()
    writeFileSync(file, 'export WP1_VALUE=new\n')
    expect(await getSessionEnvironmentScript()).toContain('new')
    unlinkSync(file)
    expect(await getSessionEnvironmentScript()).toBeNull()
  })

  test('replaces a previously readable file with an empty snapshot on read failure', async () => {
    const base = useTempRoot()
    const file = join(base, 'env.sh')
    writeFileSync(file, 'export WP1_VALUE=old\n')
    process.env.CLAUDE_ENV_FILE = file
    expect(await getSessionEnvironmentScript()).toContain('old')
    unlinkSync(file)
    mkdirSync(file)
    expect(await getSessionEnvironmentScript()).toBeNull()
  })

  test('drops stale values on permission-only failure and recovers after readability returns', async () => {
    const base = useTempRoot()
    const file = join(base, 'env.sh')
    writeFileSync(file, 'export WP1_VALUE=old\n')
    process.env.CLAUDE_ENV_FILE = file
    expect(await getSessionEnvironmentScript()).toContain('old')

    chmodSync(file, 0)
    expect(await getSessionEnvironmentScript()).toBeNull()
    chmodSync(file, 0o600)
    expect(await getSessionEnvironmentScript()).toContain('old')

    chmodSync(file, 0)
    invalidateSessionEnvCache()
    expect(await getSessionEnvironmentScript()).toBeNull()
    chmodSync(file, 0o600)
    expect(await getSessionEnvironmentScript()).toContain('old')
  })

  test('explicit invalidation reloads even when metadata is restored', async () => {
    useTempRoot()
    const file = await getHookEnvFilePath('Setup', 1)
    writeFileSync(file, 'export WP1_VALUE=one\n')
    expect(await getSessionEnvironmentScript()).toContain('one')
    const before = statSync(file)
    writeFileSync(file, 'export WP1_VALUE=two\n')
    utimesSync(file, before.atime, before.mtime)
    invalidateSessionEnvCache()
    expect(await getSessionEnvironmentScript()).toContain('two')
  })

  test('clearing cwd files invalidates their old values', async () => {
    useTempRoot()
    const file = await getHookEnvFilePath('CwdChanged', 1)
    writeFileSync(file, 'export WP1_VALUE=old\n')
    expect(await getSessionEnvironmentScript()).toContain('old')
    await clearCwdEnvFiles()
    expect(await getSessionEnvironmentScript()).toBeNull()
  })
})
