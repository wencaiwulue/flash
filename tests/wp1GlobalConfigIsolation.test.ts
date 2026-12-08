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

const original = {
  config: process.env.CLAUDE_CONFIG_DIR,
  home: process.env.HOME,
  userProfile: process.env.USERPROFILE,
  nodeEnv: process.env.NODE_ENV,
}

afterEach(() => {
  for (const [key, value] of Object.entries({
    CLAUDE_CONFIG_DIR: original.config,
    HOME: original.home,
    USERPROFILE: original.userProfile,
    NODE_ENV: original.nodeEnv,
  })) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  _setGlobalConfigCacheForTesting(null)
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
