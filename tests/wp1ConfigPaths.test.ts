import { afterEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import {
  getClaudeConfigHomeDir,
  getClaudeConfigHomeRestartWarning,
  pinClaudeConfigHome,
  resetClaudeConfigHomeForTests,
} from '../src/utils/envUtils.ts'
import {
  getProjectDirectoryName,
  pinProjectDirectoryName,
  resetProjectDirectoryNameForTests,
} from '../src/utils/projectDirectoryName.ts'
import {
  getProjectDir,
  loadSameRepoMessageLogsProgressive,
  resetProjectForTesting,
} from '../src/utils/sessionStorage.ts'
import { getProjectDir as getPortableProjectDir } from '../src/utils/sessionStoragePortable.ts'
import { getAutoMemPath } from '../src/memdir/paths.ts'
import { resetSettingsCache } from '../src/utils/settings/settingsCache.ts'

const original = {
  config: process.env.CLAUDE_CONFIG_DIR,
  project: process.env.CLAUDE_CODE_PROJECT_DIR_NAME,
  home: process.env.HOME,
  userProfile: process.env.USERPROFILE,
  memoryOverride: process.env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE,
  managedPath: process.env.CLAUDE_CODE_MANAGED_SETTINGS_PATH,
}

afterEach(() => {
  for (const [key, value] of Object.entries({
    CLAUDE_CONFIG_DIR: original.config,
    CLAUDE_CODE_PROJECT_DIR_NAME: original.project,
    HOME: original.home,
    USERPROFILE: original.userProfile,
    CLAUDE_COWORK_MEMORY_PATH_OVERRIDE: original.memoryOverride,
    CLAUDE_CODE_MANAGED_SETTINGS_PATH: original.managedPath,
  })) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetProjectDirectoryNameForTests()
  resetClaudeConfigHomeForTests()
  resetSettingsCache()
  resetProjectForTesting()
  getProjectDir.cache.clear()
  getAutoMemPath.cache.clear()
})

describe('ConfigHome', () => {
  test('pins an absolute NFC config home and ignores later environment writes', () => {
    const root = mkdtempSync(join(tmpdir(), 'wp1-config-'))
    try {
      process.env.CLAUDE_CONFIG_DIR = join(root, 'é')
      pinClaudeConfigHome()
      expect(getClaudeConfigHomeDir()).toBe(join(root, 'é').normalize('NFC'))
      process.env.CLAUDE_CONFIG_DIR = join(root, 'other')
      expect(getClaudeConfigHomeDir()).toBe(join(root, 'é').normalize('NFC'))
      expect(getClaudeConfigHomeRestartWarning({})).toContain('restart flash')
      expect(() => pinClaudeConfigHome()).toThrow('restart flash')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test.each(['', 'relative/path'])('rejects invalid launch path %j', value => {
    process.env.CLAUDE_CONFIG_DIR = value
    expect(() => pinClaudeConfigHome()).toThrow('non-empty absolute path')
  })

  test('uses the current isolated HOME for the default config home', () => {
    const root = mkdtempSync(join(tmpdir(), 'wp1-home-'))
    try {
      delete process.env.CLAUDE_CONFIG_DIR
      process.env.HOME = root
      process.env.USERPROFILE = root
      resetClaudeConfigHomeForTests()
      expect(getClaudeConfigHomeDir()).toBe(join(root, '.claude'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('uses launch > managed > user without falling through an invalid high source', () => {
    const root = mkdtempSync(join(tmpdir(), 'wp1-sources-'))
    try {
      process.env.CLAUDE_CONFIG_DIR = join(root, 'launch')
      pinClaudeConfigHome({
        user: join(root, 'user'),
        managed: join(root, 'managed'),
      })
      expect(getClaudeConfigHomeDir()).toBe(join(root, 'launch'))

      resetClaudeConfigHomeForTests()
      delete process.env.CLAUDE_CONFIG_DIR
      pinClaudeConfigHome({
        user: join(root, 'user'),
        managed: join(root, 'managed'),
      })
      expect(getClaudeConfigHomeDir()).toBe(join(root, 'managed'))

      resetClaudeConfigHomeForTests()
      expect(() => pinClaudeConfigHome({
        user: join(root, 'user'),
        managed: 'relative/managed',
      })).toThrow('non-empty absolute path')
      expect(getClaudeConfigHomeDir()).not.toBe(join(root, 'user'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('project directory name', () => {
  test.each(['work', 'A_1-x', 'a'.repeat(64)])('accepts %s when config dir is explicit', value => {
    process.env.CLAUDE_CONFIG_DIR = '/tmp/wp1-explicit'
    process.env.CLAUDE_CODE_PROJECT_DIR_NAME = value
    expect(getProjectDirectoryName()).toBe(value)
  })

  test.each(['', '.', '..', 'a/b', 'a\\b', 'a b', 'con', 'COM1', 'lpt9', 'a'.repeat(65)])('rejects %s', value => {
    process.env.CLAUDE_CONFIG_DIR = '/tmp/wp1-explicit'
    process.env.CLAUDE_CODE_PROJECT_DIR_NAME = value
    expect(getProjectDirectoryName()).toBeUndefined()
  })

  test('requires an explicit config dir', () => {
    delete process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CODE_PROJECT_DIR_NAME = 'work'
    expect(getProjectDirectoryName()).toBeUndefined()
  })

  test('pins one validated project key for transcript, portable storage, and memory', () => {
    const root = mkdtempSync(join(tmpdir(), 'wp1-project-'))
    try {
      process.env.CLAUDE_CONFIG_DIR = root
      process.env.CLAUDE_CODE_PROJECT_DIR_NAME = 'work'
      pinClaudeConfigHome()
      pinProjectDirectoryName()
      process.env.CLAUDE_CODE_PROJECT_DIR_NAME = 'other'
      expect(getProjectDirectoryName()).toBe('work')
      expect(getProjectDir('/unrelated-current-directory')).toBe(
        join(root, 'projects', 'work'),
      )
      expect(getPortableProjectDir('/another-current-directory')).toBe(
        join(root, 'projects', 'work'),
      )
      expect(getAutoMemPath()).toBe(
        join(root, 'projects', 'work', 'memory') + sep,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('discovers an explicitly named project across multiple worktrees', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wp1-discovery-'))
    const sessionId = randomUUID()
    try {
      process.env.CLAUDE_CONFIG_DIR = root
      process.env.CLAUDE_CODE_PROJECT_DIR_NAME = 'work'
      pinClaudeConfigHome()
      pinProjectDirectoryName()
      mkdirSync(join(root, 'projects', 'work'), { recursive: true })
      writeFileSync(join(root, 'projects', 'work', `${sessionId}.jsonl`), '')
      const result = await loadSameRepoMessageLogsProgressive([
        join(root, 'worktree-a'),
        join(root, 'worktree-b'),
      ])
      expect(result.allStatLogs.map(log => log.sessionId)).toContain(sessionId)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('invalidates auto-memory when its full-path override changes', () => {
    const root = mkdtempSync(join(tmpdir(), 'wp1-memory-override-'))
    try {
      process.env.CLAUDE_CONFIG_DIR = root
      process.env.CLAUDE_CODE_PROJECT_DIR_NAME = 'work'
      pinClaudeConfigHome()
      pinProjectDirectoryName()
      process.env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE = join(root, 'one')
      expect(getAutoMemPath()).toBe(join(root, 'one') + sep)
      process.env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE = join(root, 'two')
      expect(getAutoMemPath()).toBe(join(root, 'two') + sep)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('expands auto-memory tilde paths from the current isolated HOME', () => {
    const root = mkdtempSync(join(tmpdir(), 'wp1-memory-home-'))
    try {
      process.env.CLAUDE_CONFIG_DIR = root
      process.env.HOME = root
      process.env.USERPROFILE = root
      process.env.CLAUDE_CODE_MANAGED_SETTINGS_PATH = join(root, 'managed.json')
      writeFileSync(join(root, 'settings.json'), JSON.stringify({
        autoMemoryDirectory: '~/memory',
      }))
      resetSettingsCache()
      expect(getAutoMemPath()).toBe(join(root, 'memory') + sep)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
