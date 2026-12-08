import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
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
  resetProjectForTesting,
} from '../src/utils/sessionStorage.ts'
import { getProjectDir as getPortableProjectDir } from '../src/utils/sessionStoragePortable.ts'
import { getAutoMemPath } from '../src/memdir/paths.ts'

const original = {
  config: process.env.CLAUDE_CONFIG_DIR,
  project: process.env.CLAUDE_CODE_PROJECT_DIR_NAME,
  home: process.env.HOME,
  userProfile: process.env.USERPROFILE,
}

afterEach(() => {
  for (const [key, value] of Object.entries({
    CLAUDE_CONFIG_DIR: original.config,
    CLAUDE_CODE_PROJECT_DIR_NAME: original.project,
    HOME: original.home,
    USERPROFILE: original.userProfile,
  })) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetProjectDirectoryNameForTests()
  resetClaudeConfigHomeForTests()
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
})
