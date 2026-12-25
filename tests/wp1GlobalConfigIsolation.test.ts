import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  _setGlobalConfigCacheForTesting,
  enableConfigs,
  getGlobalConfig,
} from '../src/utils/config.ts'
import { getGlobalClaudeFile } from '../src/utils/env.ts'
import { ConfigParseError } from '../src/utils/errors.ts'
import {
  pinClaudeConfigHome,
  unpinClaudeConfigHome,
} from '../src/utils/envUtils.ts'
import {
  _getGlobalConfigFreshnessWatcherPathForTests,
  _stopGlobalConfigFreshnessWatcherForTests,
} from '../src/utils/config.ts'

const original = {
  config: process.env.CLAUDE_CONFIG_DIR,
  home: process.env.HOME,
  userProfile: process.env.USERPROFILE,
  nodeEnv: process.env.NODE_ENV,
  customOauth: process.env.CLAUDE_CODE_CUSTOM_OAUTH_URL,
}

afterEach(() => {
  for (const [key, value] of Object.entries({
    CLAUDE_CONFIG_DIR: original.config,
    HOME: original.home,
    USERPROFILE: original.userProfile,
    NODE_ENV: original.nodeEnv,
    CLAUDE_CODE_CUSTOM_OAUTH_URL: original.customOauth,
  })) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  _setGlobalConfigCacheForTesting(null)
  _stopGlobalConfigFreshnessWatcherForTests()
  unpinClaudeConfigHome()
  getGlobalClaudeFile.cache.clear?.()
})

test('reloads global config and its path when config home changes', () => {
  const root = mkdtempSync(join(tmpdir(), 'wp1-global-config-'))
  try {
    const homeA = join(root, 'a')
    const homeB = join(root, 'b')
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
    expect(getGlobalClaudeFile()).toBe(join(homeA, '.claude.json'))
    expect(getGlobalConfig().env?.WP1_GLOBAL_CONFIG).toBe('from-a')

    process.env.CLAUDE_CONFIG_DIR = homeB
    expect(getGlobalClaudeFile()).toBe(join(homeB, '.claude.json'))
    expect(getGlobalConfig().env?.WP1_GLOBAL_CONFIG).toBe('from-b')

    process.env.CLAUDE_CONFIG_DIR = homeA
    expect(getGlobalConfig().env?.WP1_GLOBAL_CONFIG).toBe('from-a')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('keeps the global file on the pinned path and preserves the default HOME base', () => {
  const root = mkdtempSync(join(tmpdir(), 'wp1-pinned-global-'))
  try {
    const homeA = join(root, 'a')
    const homeB = join(root, 'b')
    mkdirSync(homeA, { recursive: true })
    mkdirSync(homeB, { recursive: true })
    writeFileSync(join(homeA, '.claude.json'), JSON.stringify({
      env: { WP1_GLOBAL_CONFIG: 'pinned-a' },
    }))
    process.env.NODE_ENV = 'production'
    process.env.CLAUDE_CONFIG_DIR = homeA
    _setGlobalConfigCacheForTesting(null)
    pinClaudeConfigHome()
    process.env.CLAUDE_CONFIG_DIR = homeB
    expect(getGlobalClaudeFile()).toBe(join(homeA, '.claude.json'))
    expect(getGlobalConfig().env?.WP1_GLOBAL_CONFIG).toBe('pinned-a')

    unpinClaudeConfigHome()
    delete process.env.CLAUDE_CONFIG_DIR
    process.env.HOME = root
    process.env.USERPROFILE = root
    writeFileSync(join(root, '.claude.json'), JSON.stringify({
      env: { WP1_GLOBAL_CONFIG: 'default-home' },
    }))
    _setGlobalConfigCacheForTesting(null)
    pinClaudeConfigHome()
    expect(getGlobalClaudeFile()).toBe(join(root, '.claude.json'))
    expect(getGlobalConfig().env?.WP1_GLOBAL_CONFIG).toBe('default-home')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('includes the OAuth suffix in global file identity', () => {
  const root = mkdtempSync(join(tmpdir(), 'wp1-oauth-global-'))
  try {
    process.env.NODE_ENV = 'production'
    process.env.CLAUDE_CONFIG_DIR = root
    expect(getGlobalClaudeFile()).toBe(join(root, '.claude.json'))
    process.env.CLAUDE_CODE_CUSTOM_OAUTH_URL = 'http://localhost.invalid'
    expect(getGlobalClaudeFile()).toBe(join(root, '.claude-custom-oauth.json'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('rejects a malformed redirected global config instead of using defaults', () => {
  const root = mkdtempSync(join(tmpdir(), 'wp1-invalid-global-'))
  try {
    process.env.NODE_ENV = 'production'
    process.env.CLAUDE_CONFIG_DIR = root
    writeFileSync(join(root, '.claude.json'), '{invalid')
    _setGlobalConfigCacheForTesting(null)
    expect(() => getGlobalConfig()).toThrow(ConfigParseError)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('switches paths when the legacy config file is created or removed', () => {
  const root = mkdtempSync(join(tmpdir(), 'wp1-legacy-global-'))
  try {
    process.env.NODE_ENV = 'production'
    process.env.CLAUDE_CONFIG_DIR = root
    writeFileSync(join(root, '.claude.json'), JSON.stringify({
      env: { WP1_GLOBAL_CONFIG: 'standard' },
    }))
    _setGlobalConfigCacheForTesting(null)
    expect(getGlobalClaudeFile()).toBe(join(root, '.claude.json'))

    writeFileSync(join(root, '.config.json'), JSON.stringify({
      env: { WP1_GLOBAL_CONFIG: 'legacy' },
    }))
    expect(getGlobalClaudeFile()).toBe(join(root, '.config.json'))
    expect(getGlobalConfig().env?.WP1_GLOBAL_CONFIG).toBe('legacy')

    rmSync(join(root, '.config.json'))
    expect(getGlobalClaudeFile()).toBe(join(root, '.claude.json'))
    expect(getGlobalConfig().env?.WP1_GLOBAL_CONFIG).toBe('standard')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('restarts the freshness watcher on a cache hit after cleanup', () => {
  const root = mkdtempSync(join(tmpdir(), 'wp1-watcher-global-'))
  try {
    process.env.NODE_ENV = 'production'
    process.env.CLAUDE_CONFIG_DIR = root
    writeFileSync(join(root, '.claude.json'), '{}')
    _setGlobalConfigCacheForTesting(null)
    const file = getGlobalClaudeFile()
    getGlobalConfig()
    expect(_getGlobalConfigFreshnessWatcherPathForTests()).toBe(file)
    _stopGlobalConfigFreshnessWatcherForTests()
    expect(_getGlobalConfigFreshnessWatcherPathForTests()).toBeUndefined()
    getGlobalConfig()
    expect(_getGlobalConfigFreshnessWatcherPathForTests()).toBe(file)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
