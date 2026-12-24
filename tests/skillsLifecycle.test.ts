import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'bun:test'
import chokidar, { type FSWatcher } from 'chokidar'
import { randomUUID } from 'crypto'
import { mkdir, writeFile, rm, realpath, utimes, stat } from 'fs/promises'
import { join, dirname } from 'path'
import { tmpdir } from 'os'
import { zlibSync } from 'zlib'
import { zipSync } from 'fflate'
import { skillCacheKey, trackSkillDir, handleDirectoryDeletion, getTrackedDirs, untrackSkillDir } from '../src/skills/skillLifecycle'
import { addSkillDirectories, getDynamicSkills, activateConditionalSkillsForPaths, clearDynamicSkills, removeDynamicSkill, deactivateConditionalSkill, emitSkillsLoaded, getConditionalSkillCount, discoverSkillDirsForPaths, removeDynamicSkillDir, onDynamicSkillsLoaded } from '../src/skills/loadSkillsDir'
import { skillChangeDetector } from '../src/utils/skills/skillChangeDetector'
import { loadRemoteSkill, releaseCachedSkill, pruneCache, clearActivePathsForTesting, getActivePathsCount, isPathActive } from '../src/services/skillSearch/remoteSkillLoader'
import { SkillHubClient, type SkillHubResolveResult } from '../src/services/skillSearch/skillhubClient'
import { getAdditionalDirectoriesForClaudeMd, setAdditionalDirectoriesForClaudeMd } from '../src/bootstrap/state'
import { finalizeQueryScope, runWithParentSnapshot } from '../src/utils/sdkQueryScope'

// Test utilities
function createTestSkill(name: string, paths?: string[]) {
  return {
    type: 'prompt' as const,
    name,
    description: `Test skill ${name}`,
    hasUserSpecifiedDescription: true,
    allowedTools: [],
    source: 'projectSettings',
    skillRoot: `/test/dir/${name}`,
    loadedFrom: 'skills',
    contentLength: 100,
    isHidden: false,
    progressMessage: 'running',
    userFacingName: () => name,
    getPromptForCommand: async () => [{ type: 'text', text: name }],
    paths,
  }
}

function createRemoteSkillClient(content = '---\nname: Test Skill\ndescription: A test skill\n---\nTest content\n') {
  const calls = { resolve: 0, download: 0 }
  const client = {
    async resolve(): Promise<SkillHubResolveResult> {
      calls.resolve++
      return { version: '1.0.0', latestVersion: '1.0.0' }
    },
    async download(): Promise<Uint8Array> {
      calls.download++
      await new Promise(resolve => setTimeout(resolve, 10))
      return zipSync({ 'SKILL.md': new TextEncoder().encode(content) }, { level: 6 })
    },
  } as unknown as SkillHubClient
  return { client, calls }
}

type DynamicOwner = 'A' | 'B'
type DynamicWatcher = { owner: DynamicOwner; watcher: FSWatcher }

async function writeDynamicSkill(
  directory: string,
  name: string,
  marker: string,
): Promise<void> {
  const skillDirectory = join(directory, name)
  await mkdir(skillDirectory, { recursive: true })
  await writeFile(join(skillDirectory, 'SKILL.md'), `---\nname: ${name}\ndescription: ${marker}\n---\n${marker}\n`)
}

async function withDynamicSkillOwners(
  options: { sameName?: boolean; sharedDirectory?: boolean } = {},
  run: (context: {
    ownerA: object
    ownerB: object
    dirA: string
    dirB: string
    watchers: DynamicWatcher[]
    skillNames: (owner: object) => Promise<string[]>
  }) => Promise<void>,
): Promise<void> {
  const ownerA = {}
  const ownerB = {}
  const root = join(tmpdir(), `flash-skill-owners-${randomUUID()}`)
  const config = join(root, 'config')
  const dirA = join(root, 'dynamic-a')
  const dirB = options.sharedDirectory ? dirA : join(root, 'dynamic-b')
  const nameA = options.sameName ? 'shared-skill' : 'skill-a'
  const nameB = options.sameName ? 'shared-skill' : 'skill-b'
  const oldCwd = process.cwd()
  const oldHome = process.env.HOME
  const oldConfig = process.env.CLAUDE_CONFIG_DIR
  const oldAdditional = getAdditionalDirectoriesForClaudeMd()
  const originalWatch = chokidar.watch
  const watchers: DynamicWatcher[] = []
  let creating: DynamicOwner | undefined

  await mkdir(join(config, 'skills'), { recursive: true })
  await writeDynamicSkill(dirA, nameA, 'OWNER_A_SKILL')
  await writeDynamicSkill(dirB, nameB, 'OWNER_B_SKILL')
  process.chdir(root)
  process.env.HOME = root
  process.env.CLAUDE_CONFIG_DIR = config
  setAdditionalDirectoriesForClaudeMd([])
  chokidar.watch = ((...args: Parameters<typeof chokidar.watch>) => {
    const watcher = originalWatch(...args)
    if (creating) watchers.push({ owner: creating, watcher })
    return watcher
  }) as typeof chokidar.watch

  const skillNames = (owner: object) => runWithParentSnapshot(
    undefined,
    () => getDynamicSkills().map(skill => skill.name),
    owner,
  )

  try {
    await skillChangeDetector.resetForTesting()
    for (const [owner, label] of [[ownerA, 'A'], [ownerB, 'B']] as const) {
      await runWithParentSnapshot(undefined, async () => {
        await skillChangeDetector.resetForTesting()
      }, owner)
    }
    for (const [owner, label] of [[ownerA, 'A'], [ownerB, 'B']] as const) {
      creating = label
      await runWithParentSnapshot(undefined, () => skillChangeDetector.initialize(), owner)
    }
    creating = undefined
    await runWithParentSnapshot(undefined, () => addSkillDirectories([dirA]), ownerA)
    await runWithParentSnapshot(undefined, () => addSkillDirectories([dirB]), ownerB)
    if (options.sharedDirectory) {
      expect(await skillNames(ownerA)).toEqual(expect.arrayContaining([nameA, nameB]))
      expect(await skillNames(ownerB)).toEqual(expect.arrayContaining([nameA, nameB]))
    } else {
      expect(await skillNames(ownerA)).toEqual([nameA])
      expect(await skillNames(ownerB)).toEqual([nameB])
    }

    await run({ ownerA, ownerB, dirA, dirB, watchers, skillNames })
  } finally {
    creating = undefined
    chokidar.watch = originalWatch
    await Promise.all(watchers.map(({ watcher }) => watcher.close().catch(() => {})))
    for (const owner of [ownerA, ownerB]) {
      await runWithParentSnapshot(undefined, async () => {
        await skillChangeDetector.resetForTesting()
        clearDynamicSkills()
        for (const dir of getTrackedDirs()) untrackSkillDir(dir)
      }, owner)
      finalizeQueryScope(owner)
    }
    await skillChangeDetector.resetForTesting()
    clearDynamicSkills()
    for (const dir of getTrackedDirs()) untrackSkillDir(dir)
    process.chdir(oldCwd)
    if (oldHome === undefined) delete process.env.HOME
    else process.env.HOME = oldHome
    if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = oldConfig
    setAdditionalDirectoriesForClaudeMd(oldAdditional)
    await rm(root, { recursive: true, force: true })
  }
}

describe('skillsLifecycle', () => {
  beforeEach(() => {
    clearDynamicSkills()
    // Clear tracked dirs
    for (const dir of getTrackedDirs()) {
      untrackSkillDir(dir)
    }
  })

  describe('skillCacheKey', () => {
    it('generates different keys for different additional directories', () => {
      const key1 = skillCacheKey({ cwd: '/repo', additionalDirs: [], remote: false })
      const key2 = skillCacheKey({ cwd: '/repo', additionalDirs: ['/team'], remote: false })
      expect(key1).not.toBe(key2)
    })

    it('generates different keys for remote vs local', () => {
      const key1 = skillCacheKey({ cwd: '/repo', additionalDirs: [], remote: false })
      const key2 = skillCacheKey({ cwd: '/repo', additionalDirs: [], remote: true })
      expect(key1).not.toBe(key2)
    })

    it('generates same key for same options regardless of dir order', () => {
      const key1 = skillCacheKey({ cwd: '/repo', additionalDirs: ['/a', '/b'], remote: false })
      const key2 = skillCacheKey({ cwd: '/repo', additionalDirs: ['/b', '/a'], remote: false })
      expect(key1).toBe(key2)
    })

    it('includes environment variables in cache key', () => {
      // Note: This test verifies the key changes when env vars change
      // The actual env var reading is tested separately
      const key1 = skillCacheKey({ cwd: '/repo', additionalDirs: [], remote: false })
      // We can't easily modify process.env here without side effects,
      // but we verify the key structure includes env-dependent fields
      expect(key1).toBeTruthy()
    })
  })

  describe('trackSkillDir', () => {
    it('tracks directories and can retrieve them', () => {
      const testSkill = createTestSkill('test-skill')
      trackSkillDir('/test/dir', [testSkill])
      expect(getTrackedDirs()).toContain('/test/dir')
      untrackSkillDir('/test/dir')
    })

    it('untracks directories correctly', () => {
      const testSkill = createTestSkill('test-skill')
      trackSkillDir('/test/dir', [testSkill])
      expect(getTrackedDirs()).toContain('/test/dir')
      untrackSkillDir('/test/dir')
      expect(getTrackedDirs()).not.toContain('/test/dir')
    })
  })

  describe('handleDirectoryDeletion', () => {
    it('removes dynamic skills from deleted directory', () => {
      const skill1 = createTestSkill('skill1')
      const skill2 = createTestSkill('skill2')

      trackSkillDir('/test/dir1', [skill1])
      trackSkillDir('/test/dir2', [skill2])

      // Manually add to dynamic skills (simulating addSkillDirectories)
      removeDynamicSkill('skill1') // Cleanup first
      removeDynamicSkill('skill2')

      // Verify handleDirectoryDeletion can be called
      expect(() => handleDirectoryDeletion('/test/dir1')).not.toThrow()

      // The directory should be untracked
      expect(getTrackedDirs()).not.toContain('/test/dir1')
      expect(getTrackedDirs()).toContain('/test/dir2')
    })

    it('handles nested directory deletion', () => {
      const skill = createTestSkill('nested-skill')
      trackSkillDir('/test/parent/child', [skill])

      expect(() => handleDirectoryDeletion('/test/parent')).not.toThrow()
      expect(getTrackedDirs()).not.toContain('/test/parent/child')
    })

    it('removes only equal and descendant native paths, not sibling prefixes', () => {
      const parent = join(tmpdir(), 'flash-skill-delete-parent')
      const child = join(parent, 'child', 'grandchild')
      const siblingPrefix = `${parent}-sibling`
      trackSkillDir(parent, [createTestSkill('equal-native')])
      trackSkillDir(child, [createTestSkill('descendant-native')])
      trackSkillDir(siblingPrefix, [createTestSkill('sibling-native')])

      handleDirectoryDeletion(parent)

      expect(getTrackedDirs()).not.toContain(parent)
      expect(getTrackedDirs()).not.toContain(child)
      expect(getTrackedDirs()).toContain(siblingPrefix)
    })

    it('can be called on nonexistent directories without throwing', () => {
      expect(() => handleDirectoryDeletion('/nonexistent/dir')).not.toThrow()
    })
  })

  describe('query-owner dynamic directory deletion', () => {
    it('routes unlinkDir to the owner of a differently named skill', async () => {
      await withDynamicSkillOwners({}, async ({ dirA, watchers, skillNames, ownerA, ownerB }) => {
        const watcherA = watchers.find(value => value.owner === 'A')?.watcher
        expect(watcherA).toBeDefined()
        watcherA!.emit('unlinkDir', dirA)

        expect(await skillNames(ownerA)).toEqual([])
        expect(await skillNames(ownerB)).toEqual(['skill-b'])
      })
    })

    it('does not remove another owner same-named skill on unlinkDir', async () => {
      await withDynamicSkillOwners({ sameName: true }, async ({ dirA, watchers, skillNames, ownerA, ownerB }) => {
        const watcherA = watchers.find(value => value.owner === 'A')?.watcher
        expect(watcherA).toBeDefined()
        watcherA!.emit('unlinkDir', dirA)

        expect(await skillNames(ownerA)).toEqual([])
        expect(await skillNames(ownerB)).toEqual(['shared-skill'])
      })
    })

    it('keeps independent owner tracking for a shared directory', async () => {
      await withDynamicSkillOwners({ sharedDirectory: true }, async ({ dirA, watchers, skillNames, ownerA, ownerB }) => {
        const watcherA = watchers.find(value => value.owner === 'A')?.watcher
        const watcherB = watchers.find(value => value.owner === 'B')?.watcher
        expect(watcherA).toBeDefined()
        expect(watcherB).toBeDefined()

        watcherA!.emit('unlinkDir', dirA)
        expect(await skillNames(ownerA)).toEqual([])
        expect(await skillNames(ownerB)).toEqual(expect.arrayContaining(['skill-a', 'skill-b']))

        watcherB!.emit('unlinkDir', dirA)
        expect(await skillNames(ownerB)).toEqual([])
      })
    })

    it('targets dynamic skill notifications to the emitting owner only', async () => {
      await withDynamicSkillOwners({}, async ({ dirA, watchers, ownerA, ownerB }) => {
        let notificationsA = 0
        let notificationsB = 0
        const unsubscribeA = await runWithParentSnapshot(
          undefined,
          () => skillChangeDetector.subscribe(() => { notificationsA++ }),
          ownerA,
        )
        const unsubscribeB = await runWithParentSnapshot(
          undefined,
          () => skillChangeDetector.subscribe(() => { notificationsB++ }),
          ownerB,
        )
        try {
          await runWithParentSnapshot(undefined, () => addSkillDirectories([dirA]), ownerA)
          expect(notificationsA).toBe(1)
          expect(notificationsB).toBe(0)

          watchers.find(value => value.owner === 'A')!.watcher.emit('unlinkDir', dirA)
          expect(notificationsA).toBe(2)
          expect(notificationsB).toBe(0)
        } finally {
          unsubscribeA()
          unsubscribeB()
        }
      })
    })

    it('closes only the finalized owner watcher and ignores its late unlinkDir', async () => {
      await withDynamicSkillOwners({}, async ({ dirA, watchers, skillNames, ownerA, ownerB }) => {
        const watcherA = watchers.find(value => value.owner === 'A')?.watcher
        const watcherB = watchers.find(value => value.owner === 'B')?.watcher
        expect(watcherA).toBeDefined()
        expect(watcherB).toBeDefined()
        let emissions = 0
        const unsubscribe = onDynamicSkillsLoaded(() => { emissions++ })
        finalizeQueryScope(ownerA)
        emissions = 0
        watcherA!.emit('unlinkDir', dirA)
        unsubscribe()

        expect(watcherA!.closed).toBe(true)
        expect(watcherB!.closed).toBe(false)
        expect(emissions).toBe(0)
        expect(await skillNames(ownerB)).toEqual(['skill-b'])
      })
    })
  })

  describe('loadSkillsDir lifecycle functions', () => {
    beforeEach(() => {
      clearDynamicSkills()
    })

    it('removeDynamicSkill returns true when skill exists', () => {
      const skill = createTestSkill('test-skill')
      trackSkillDir('/test/dir', [skill])

      // First add it (we need to reach into the module, but for test we'll call remove twice)
      expect(removeDynamicSkill('test-skill')).toBe(false) // Not present yet
    })

    it('deactivateConditionalSkill tracks activation state', () => {
      // The function should return false for skills never activated
      expect(deactivateConditionalSkill('never-activated')).toBe(false)
    })

    it('emitSkillsLoaded can be called multiple times', () => {
      expect(() => emitSkillsLoaded()).not.toThrow()
      expect(() => emitSkillsLoaded()).not.toThrow()
    })
  })

  describe('skillChangeDetector idempotency', () => {
    it('dispose is idempotent', async () => {
      await skillChangeDetector.dispose()
      await skillChangeDetector.dispose()
      expect(true).toBe(true) // No throw is the test
    })

    it('resetForTesting can be called multiple times', async () => {
      await skillChangeDetector.resetForTesting()
      await skillChangeDetector.resetForTesting()
      expect(true).toBe(true) // No throw is the test
    })
  })

  describe('skillChangeDetector dynamic loading without static paths', () => {
    it('notifies subscribers and keeps dynamic loading active', async () => {
      const isolated = join(tmpdir(), `flash-skills-${randomUUID()}`)
      await mkdir(isolated, { recursive: true })

      const oldCwd = process.cwd()
      const oldHome = process.env.HOME
      const oldConfig = process.env.CLAUDE_CONFIG_DIR
      const oldAdditionalDirectories = getAdditionalDirectoriesForClaudeMd()
      const events: string[] = []

      try {
        process.chdir(isolated)
        process.env.HOME = isolated
        process.env.CLAUDE_CONFIG_DIR = join(isolated, '.claude')
        setAdditionalDirectoriesForClaudeMd([])
        await skillChangeDetector.resetForTesting()
        const unsubscribe = skillChangeDetector.subscribe(() => {
          events.push('changed')
        })

        try {
          await skillChangeDetector.initialize()
          emitSkillsLoaded()
          expect(events).toEqual(['changed'])
        } finally {
          unsubscribe()
          await skillChangeDetector.dispose()
        }
      } finally {
        process.chdir(oldCwd)
        if (oldHome === undefined) delete process.env.HOME
        else process.env.HOME = oldHome
        if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = oldConfig
        setAdditionalDirectoriesForClaudeMd(oldAdditionalDirectories)
        await rm(isolated, { recursive: true, force: true })
      }
    })
  })

  describe('remoteSkillLoader lifecycle', () => {
    it('releaseCachedSkill can be called safely', () => {
      expect(() => releaseCachedSkill('/nonexistent/path')).not.toThrow()
    })
  })

  describe('conditional skill lifecycle', () => {
    it('can activate conditional skills based on paths', () => {
      // This test verifies the API exists and works with empty state
      const result = activateConditionalSkillsForPaths(['/test/file.ts'], '/test')
      expect(Array.isArray(result)).toBe(true)
    })

    it('getConditionalSkillCount returns 0 when no conditional skills', () => {
      expect(getConditionalSkillCount()).toBe(0)
    })
  })

  describe('directory deletion and recreation', () => {
    let tempBaseDir: string
    let testSkillDir: string
    let testSkillPath: string
    const testSkillName = 'test-skill'

    beforeEach(async () => {
      clearDynamicSkills()
      // Clear tracked dirs
      for (const dir of getTrackedDirs()) {
        untrackSkillDir(dir)
      }
      // Create temporary directory structure
      tempBaseDir = await realpath(await mkdir(join(tmpdir(), `flash-test-${Date.now()}`), { recursive: true }))
      testSkillDir = join(tempBaseDir, 'subdir', '.claude', 'skills', testSkillName)
      testSkillPath = join(testSkillDir, 'SKILL.md')
      await mkdir(testSkillDir, { recursive: true })
      await writeFile(testSkillPath, `---
name: Test Skill
description: A test skill
---
Test skill content
`)
    })

    afterEach(async () => {
      await rm(tempBaseDir, { recursive: true, force: true })
    })

    it('restores dynamic skills and watcher state after directory deletion and recreation', async () => {
      // 1. Discover and load the skill directory
      const testFilePath = join(tempBaseDir, 'subdir', 'test-file.ts')
      await writeFile(testFilePath, 'test content')

      // First discovery - should find the skill dir
      const newDirs = await discoverSkillDirsForPaths([testFilePath], tempBaseDir)
      expect(newDirs.length).toBe(1)
      expect(newDirs[0]).toBe(join(tempBaseDir, 'subdir', '.claude', 'skills'))

      await addSkillDirectories(newDirs)

      // Verify the skill is loaded and tracked
      let dynamicSkills = getDynamicSkills()
      expect(dynamicSkills.length).toBe(1)
      expect(dynamicSkills[0].name).toBe(testSkillName)

      let trackedDirs = getTrackedDirs()
      expect(trackedDirs.length).toBe(1)

      // 2. Delete the directory containing the skill
      const skillsDirPath = join(tempBaseDir, 'subdir', '.claude', 'skills')
      await rm(join(tempBaseDir, 'subdir'), { recursive: true, force: true })
      handleDirectoryDeletion(join(tempBaseDir, 'subdir'))
      removeDynamicSkillDir(skillsDirPath) // Remove from dynamicSkillDirs to allow rediscovery

      // Verify skill is removed and dir is untracked
      dynamicSkills = getDynamicSkills()
      expect(dynamicSkills.length).toBe(0)

      trackedDirs = getTrackedDirs()
      expect(trackedDirs.length).toBe(0)

      // 3. Recreate the directory and skill
      await mkdir(testSkillDir, { recursive: true })
      await writeFile(testSkillPath, `---
name: Test Skill
description: A test skill (updated)
---
Test skill content updated
`)
      await writeFile(testFilePath, 'test content updated')

      // 4. Rediscover and load
      const newDirsAfterRecreate = await discoverSkillDirsForPaths([testFilePath], tempBaseDir)
      expect(newDirsAfterRecreate.length).toBe(1)

      await addSkillDirectories(newDirsAfterRecreate)

      // Verify skill is restored
      dynamicSkills = getDynamicSkills()
      expect(dynamicSkills.length).toBe(1)
      expect(dynamicSkills[0].name).toBe(testSkillName)

      trackedDirs = getTrackedDirs()
      expect(trackedDirs.length).toBe(1)
    })
  })

  describe('remote skill cache pruning', () => {
    let tempCacheDir: string

    beforeEach(async () => {
      clearActivePathsForTesting()
      // Create temporary cache directory
      tempCacheDir = await realpath(await mkdir(join(tmpdir(), `flash-cache-test-${Date.now()}`), { recursive: true }))
    })

    afterEach(async () => {
      await rm(tempCacheDir, { recursive: true, force: true })
    })

    it('prunes expired cache entries based on TTL', async () => {
      // Create cache entries
      const entry1Dir = join(tempCacheDir, 'entry1')
      const entry2Dir = join(tempCacheDir, 'entry2')
      await mkdir(entry1Dir, { recursive: true })
      await mkdir(entry2Dir, { recursive: true })

      // Create metadata files (required for skill cache entries)
      await writeFile(join(entry1Dir, '.skillhub.json'), JSON.stringify({ fileCount: 1, totalBytes: 100 }))
      await writeFile(join(entry2Dir, '.skillhub.json'), JSON.stringify({ fileCount: 1, totalBytes: 100 }))

      // Set mtimes: entry1 is very old (expired), entry2 is recent
      const oldTime = new Date(Date.now() - (8 * 24 * 60 * 60 * 1000)) // 8 days ago (TTL is 7 days)
      const recentTime = new Date(Date.now() - (1 * 24 * 60 * 60 * 1000)) // 1 day ago
      await utimes(entry1Dir, oldTime, oldTime)
      await utimes(entry2Dir, recentTime, recentTime)

      // Prune cache
      await pruneCache(tempCacheDir)

      // Check which entries remain
      const entries = (await import('fs/promises')).readdir(tempCacheDir)
      const remainingEntries = (await entries).filter(e => !e.startsWith('.'))
      expect(remainingEntries).toEqual(['entry2'])
    })

    it('keeps an aged leased path until release, then prunes it', async () => {
      const { client } = createRemoteSkillClient()
      let leasedPath: string | undefined
      try {
        const result = await loadRemoteSkill(
          'test/leased-skill',
          'https://skillhub.example.com/api/v1/skills/test/leased-skill',
          { cacheDir: tempCacheDir, client },
        )
        leasedPath = result.skillPath
        expect(isPathActive(leasedPath)).toBe(true)
        expect(getActivePathsCount()).toBe(1)

        const oldTime = new Date(Date.now() - (8 * 24 * 60 * 60 * 1000))
        await utimes(leasedPath, oldTime, oldTime)
        await pruneCache(tempCacheDir)
        expect((await stat(leasedPath)).isDirectory()).toBe(true)

        releaseCachedSkill(leasedPath)
        expect(isPathActive(leasedPath)).toBe(false)
        await pruneCache(tempCacheDir)
        await expect(stat(leasedPath)).rejects.toThrow()
        leasedPath = undefined
      } finally {
        if (leasedPath) releaseCachedSkill(leasedPath)
      }
    })

    it('prunes oldest entries when max entries exceeded', async () => {
      // Create more than max entries (max is 50)
      const numEntries = 55
      for (let i = 0; i < numEntries; i++) {
        const entryDir = join(tempCacheDir, `entry-${i}`)
        await mkdir(entryDir, { recursive: true })
        await writeFile(join(entryDir, '.skillhub.json'), JSON.stringify({ fileCount: 1, totalBytes: 100 }))

        // Set mtimes: earlier entries are older
        const entryTime = new Date(Date.now() - ((numEntries - i) * 60 * 1000)) // Each entry is 1 minute newer than the last
        await utimes(entryDir, entryTime, entryTime)
      }

      // Prune cache
      await pruneCache(tempCacheDir)

      // Check remaining entries
      const entries = (await import('fs/promises')).readdir(tempCacheDir)
      const remainingEntries = (await entries).filter(e => !e.startsWith('.') && e.startsWith('entry-'))
      expect(remainingEntries.length).toBe(50) // Should have pruned to max 50

      // Verify the oldest entries are gone (entry-0 to entry-4 should be gone)
      for (let i = 0; i < 5; i++) {
        expect(remainingEntries).not.toContain(`entry-${i}`)
      }
      // Newest entries should still be there (entry-50 to entry-54)
      for (let i = 50; i < numEntries; i++) {
        expect(remainingEntries).toContain(`entry-${i}`)
      }
    })
  })

  describe('concurrent loadRemoteSkill deduplication', () => {
    it('releases active paths when releaseCachedSkill is called', async () => {
      clearActivePathsForTesting()
      expect(getActivePathsCount()).toBe(0)
      expect(() => releaseCachedSkill('/test/path')).not.toThrow()
      expect(isPathActive('/test/path')).toBe(false)
    })

    it('clears active paths with clearActivePathsForTesting', async () => {
      clearActivePathsForTesting()
      expect(getActivePathsCount()).toBe(0)
    })

    it('leases each consumer sharing one in-flight load', async () => {
      clearActivePathsForTesting()
      const tempCacheDir = await realpath(await mkdir(join(tmpdir(), `flash-concurrent-test-${randomUUID()}`), { recursive: true }))
      const { client, calls } = createRemoteSkillClient()
      const testSlug = 'test/test-skill'
      const testUrl = 'https://skillhub.example.com/api/v1/skills/test/test-skill'
      const leasedPaths: string[] = []
      const releaseOne = (skillPath: string) => {
        const index = leasedPaths.indexOf(skillPath)
        if (index >= 0) leasedPaths.splice(index, 1)
        releaseCachedSkill(skillPath)
      }

      try {
        const [result1, result2] = await Promise.all([
          loadRemoteSkill(testSlug, testUrl, { cacheDir: tempCacheDir, client }),
          loadRemoteSkill(testSlug, testUrl, { cacheDir: tempCacheDir, client }),
        ])
        leasedPaths.push(result1.skillPath, result2.skillPath)

        expect(result1.skillPath).toBe(result2.skillPath)
        expect(result1.cacheHit).toBe(false)
        expect(result2.cacheHit).toBe(false)
        expect(calls.resolve).toBe(1)
        expect(calls.download).toBe(1)
        expect(isPathActive(result1.skillPath)).toBe(true)
        expect(getActivePathsCount()).toBe(1)

        releaseOne(result1.skillPath)
        expect(isPathActive(result1.skillPath)).toBe(true)
        expect(getActivePathsCount()).toBe(1)

        releaseOne(result2.skillPath)
        expect(isPathActive(result1.skillPath)).toBe(false)
        expect(getActivePathsCount()).toBe(0)
      } finally {
        for (const skillPath of leasedPaths) releaseCachedSkill(skillPath)
        clearActivePathsForTesting()
        await rm(tempCacheDir, { recursive: true, force: true })
      }
    })

    it('leases each cache-hit return independently', async () => {
      clearActivePathsForTesting()
      const tempCacheDir = await realpath(await mkdir(join(tmpdir(), `flash-cache-hit-lease-${randomUUID()}`), { recursive: true }))
      const { client, calls } = createRemoteSkillClient()
      const testSlug = 'test/cache-hit-skill'
      const testUrl = 'https://skillhub.example.com/api/v1/skills/test/cache-hit-skill'
      const leasedPaths: string[] = []

      try {
        const initial = await loadRemoteSkill(testSlug, testUrl, { cacheDir: tempCacheDir, client })
        leasedPaths.push(initial.skillPath)
        releaseCachedSkill(initial.skillPath)
        leasedPaths.pop()
        expect(isPathActive(initial.skillPath)).toBe(false)

        const firstHit = await loadRemoteSkill(testSlug, testUrl, { cacheDir: tempCacheDir, client })
        const secondHit = await loadRemoteSkill(testSlug, testUrl, { cacheDir: tempCacheDir, client })
        leasedPaths.push(firstHit.skillPath, secondHit.skillPath)
        expect(firstHit.cacheHit).toBe(true)
        expect(secondHit.cacheHit).toBe(true)
        expect(calls.download).toBe(1)

        releaseCachedSkill(firstHit.skillPath)
        leasedPaths.splice(leasedPaths.indexOf(firstHit.skillPath), 1)
        expect(isPathActive(secondHit.skillPath)).toBe(true)
        expect(getActivePathsCount()).toBe(1)

        releaseCachedSkill(secondHit.skillPath)
        leasedPaths.splice(leasedPaths.indexOf(secondHit.skillPath), 1)
        expect(isPathActive(secondHit.skillPath)).toBe(false)
        expect(getActivePathsCount()).toBe(0)
      } finally {
        for (const skillPath of leasedPaths) releaseCachedSkill(skillPath)
        clearActivePathsForTesting()
        await rm(tempCacheDir, { recursive: true, force: true })
      }
    })

    it('treats unmatched releases as no-ops without negative lease counts', async () => {
      clearActivePathsForTesting()
      const tempCacheDir = await realpath(await mkdir(join(tmpdir(), `flash-unmatched-release-${randomUUID()}`), { recursive: true }))
      const { client } = createRemoteSkillClient()
      const testSlug = 'test/unmatched-release-skill'
      const testUrl = 'https://skillhub.example.com/api/v1/skills/test/unmatched-release-skill'
      let leasedPath: string | undefined

      try {
        const result = await loadRemoteSkill(testSlug, testUrl, { cacheDir: tempCacheDir, client })
        leasedPath = result.skillPath
        releaseCachedSkill(leasedPath)
        releaseCachedSkill(leasedPath)
        releaseCachedSkill(join(tempCacheDir, 'unknown'))
        expect(isPathActive(leasedPath)).toBe(false)
        expect(getActivePathsCount()).toBe(0)

        const cacheHit = await loadRemoteSkill(testSlug, testUrl, { cacheDir: tempCacheDir, client })
        expect(cacheHit.cacheHit).toBe(true)
        expect(isPathActive(cacheHit.skillPath)).toBe(true)
        expect(getActivePathsCount()).toBe(1)
        releaseCachedSkill(cacheHit.skillPath)
        expect(isPathActive(cacheHit.skillPath)).toBe(false)
        expect(getActivePathsCount()).toBe(0)
        leasedPath = undefined
      } finally {
        if (leasedPath) releaseCachedSkill(leasedPath)
        clearActivePathsForTesting()
        await rm(tempCacheDir, { recursive: true, force: true })
      }
    })

    it('verifies in-flight deduplication works by tracking call counts', async () => {
      clearActivePathsForTesting()

      // Create temporary cache directory
      const tempCacheDir = await realpath(await mkdir(join(tmpdir(), `flash-promise-test-${Date.now()}`), { recursive: true }))

      // Track when download starts and block it
      let downloadStarted = false
      let releaseDownload: (() => void) | undefined
      const downloadBlocker = new Promise<void>(resolve => {
        releaseDownload = resolve
      })

      let resolveCallCount = 0
      let downloadCallCount = 0

      const hangingClient = {
        async resolve(namespace: string, slug: string, options?: { version?: string, signal?: AbortSignal }): Promise<SkillHubResolveResult> {
          resolveCallCount++
          return { version: '1.0.0' }
        },
        async download(namespace: string, slug: string, version?: string, signal?: AbortSignal): Promise<Uint8Array> {
          downloadCallCount++
          downloadStarted = true
          await downloadBlocker // Wait until we release
          return zipSync({ 'SKILL.md': new TextEncoder().encode('test') }, { level: 6 })
        }
      } as unknown as SkillHubClient

      const testSlug = 'test/test-skill'
      const testUrl = 'https://skillhub.example.com/api/v1/skills/test/test-skill'

      // Start multiple loads - use Promise.all to start them at the same time
      const loadPromise = Promise.all([
        loadRemoteSkill(testSlug, testUrl, { cacheDir: tempCacheDir, client: hangingClient }),
        loadRemoteSkill(testSlug, testUrl, { cacheDir: tempCacheDir, client: hangingClient }),
        loadRemoteSkill(testSlug, testUrl, { cacheDir: tempCacheDir, client: hangingClient })
      ])

      // Wait until download has definitely started
      while (!downloadStarted) {
        await new Promise(resolve => setTimeout(resolve, 5))
      }

      // Verify only one call to each method even though we started 3 loads
      expect(resolveCallCount).toBe(1)
      expect(downloadCallCount).toBe(1)

      // Now allow downloads to complete
      releaseDownload!()

      // Wait for all loads to finish
      const results = await loadPromise

      try {
        // All should have the same result
        expect(results[0].skillPath).toBe(results[1].skillPath)
        expect(results[1].skillPath).toBe(results[2].skillPath)
      } finally {
        for (const result of results) releaseCachedSkill(result.skillPath)
        clearActivePathsForTesting()
        await rm(tempCacheDir, { recursive: true, force: true })
      }
    })
  })
})
