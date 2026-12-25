import { afterEach, expect, mock, test } from 'bun:test'
import * as actualFs from 'node:fs'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let watcherCallback: ((current: actualFs.Stats) => void) | undefined
mock.module('fs', () => ({
  ...actualFs,
  watchFile: (
    _file: string,
    _options: unknown,
    callback: (current: actualFs.Stats) => void,
  ) => {
    watcherCallback = callback
  },
  unwatchFile: () => {},
}))

const {
  _getGlobalConfigCachePathForTests,
  _setGlobalConfigCacheForTesting,
  _stopGlobalConfigFreshnessWatcherForTests,
  enableConfigs,
  getGlobalConfig,
} = await import('../src/utils/config.ts')
const { getGlobalClaudeFile } = await import('../src/utils/env.ts')
const { unpinClaudeConfigHome } = await import('../src/utils/envUtils.ts')
const { getFsImplementation, setFsImplementation } = await import(
  '../src/utils/fsOperations.ts'
)
const originalFs = getFsImplementation()
const originalConfigDir = process.env.CLAUDE_CONFIG_DIR
const originalNodeEnv = process.env.NODE_ENV

afterEach(() => {
  setFsImplementation(originalFs)
  _stopGlobalConfigFreshnessWatcherForTests()
  unpinClaudeConfigHome()
  getGlobalClaudeFile.cache.clear?.()
  if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = originalNodeEnv
})

test('drops a stale watcher read after another config home is selected', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wp1-watcher-race-'))
  const homeA = join(root, 'a')
  const homeB = join(root, 'b')
  let releaseRead!: () => void
  try {
    mkdirSync(homeA, { recursive: true })
    mkdirSync(homeB, { recursive: true })
    writeFileSync(join(homeA, '.claude.json'), JSON.stringify({
      env: { WP1_GLOBAL_CONFIG: 'from-a' },
    }))
    writeFileSync(join(homeB, '.claude.json'), JSON.stringify({
      env: { WP1_GLOBAL_CONFIG: 'from-b' },
    }))
    process.env.NODE_ENV = 'production'
    process.env.CLAUDE_CONFIG_DIR = homeA
    _setGlobalConfigCacheForTesting(null)
    enableConfigs()
    getGlobalConfig()
    expect(watcherCallback).toBeDefined()

    const pendingRead = new Promise<void>(resolve => {
      releaseRead = resolve
    })
    setFsImplementation({
      ...originalFs,
      readFile: (async (path: string, options: unknown) => {
        if (path === join(homeA, '.claude.json')) await pendingRead
        return originalFs.readFile(path, options as never)
      }) as typeof originalFs.readFile,
    })
    watcherCallback!({
      mtimeMs: Date.now() + 5_000,
      size: 128,
    } as actualFs.Stats)

    process.env.CLAUDE_CONFIG_DIR = homeB
    expect(getGlobalConfig().env?.WP1_GLOBAL_CONFIG).toBe('from-b')
    releaseRead()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(_getGlobalConfigCachePathForTests()).toBe(join(homeB, '.claude.json'))
  } finally {
    if (releaseRead) releaseRead()
    rmSync(root, { recursive: true, force: true })
  }
})
