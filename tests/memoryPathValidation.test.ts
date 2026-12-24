import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  isTeamMemPath,
  PathTraversalError,
  validateTeamMemKey,
  validateTeamMemReadPath,
  validateTeamMemWritePath,
} from '../src/memdir/teamMemPaths.ts'
import { validateRealPathContainmentSync } from '../src/memdir/realPathContainment.ts'
import {
  getAutoMemPath,
  isAutoMemPath,
  validateAutoMemReadPath,
} from '../src/memdir/paths.ts'
import { readLocalTeamMemory } from '../src/services/teamMemorySync/index.ts'
import {
  MemoryPathValidator,
  PathTraversalError as SessionPathTraversalError,
} from '../src/services/SessionMemory/sessionMemoryUtils.ts'
import { scanMemoryFiles } from '../src/memdir/memoryScan.ts'
import { expandPath } from '../src/utils/path.ts'

let testDir: string
let autoDir: string
let teamDir: string
let previousOverride: string | undefined

beforeEach(async () => {
  previousOverride = process.env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE
  testDir = await mkdtemp(join(tmpdir(), 'flash-memory-paths-'))
  autoDir = join(testDir, 'memory')
  teamDir = join(autoDir, 'team')
  await mkdir(teamDir, { recursive: true })
  process.env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE = autoDir
  getAutoMemPath.cache.clear()
})

afterEach(async () => {
  if (previousOverride === undefined) {
    delete process.env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE
  } else {
    process.env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE = previousOverride
  }
  getAutoMemPath.cache.clear()
  await rm(testDir, { recursive: true, force: true })
})

describe('memory realpath execution checks', () => {
  test('isTeamMemPath accepts ordinary files and internal symlinks', async () => {
    const target = join(teamDir, 'target.md')
    const link = join(teamDir, 'alias.md')
    await writeFile(target, 'team note')
    await symlink(target, link)

    expect(isTeamMemPath(target)).toBe(true)
    expect(isTeamMemPath(link)).toBe(true)
    expect(await validateTeamMemReadPath(link)).toBe(await realpath(target))
  })

  test('team read/write and shared sync validation accept the root with stable return forms', async () => {
    const canonicalTeamDir = await realpath(teamDir)

    await expect(validateTeamMemReadPath(teamDir)).resolves.toBe(canonicalTeamDir)
    await expect(validateTeamMemWritePath(teamDir)).resolves.toBe(teamDir)
    expect(validateRealPathContainmentSync(teamDir, teamDir)).toBe(canonicalTeamDir)

    await expect(validateTeamMemReadPath(join(teamDir, 'new.md')))
      .resolves.toBe(join(canonicalTeamDir, 'new.md'))
    await expect(validateTeamMemWritePath(join(teamDir, 'new.md')))
      .resolves.toBe(join(teamDir, 'new.md'))
    await expect(validateTeamMemKey('new.md')).resolves.toBe(join(teamDir, 'new.md'))
  })

  test.each(['%2e%2e', '%2E%2E', '．．'])(
    'team sanitizer rejects bare decoded or NFKC traversal %s',
    async key => {
      await expect(validateTeamMemKey(key)).rejects.toBeInstanceOf(PathTraversalError)
    },
  )

  test('isTeamMemPath rejects file and directory symlink escapes', async () => {
    const outside = join(testDir, 'outside.md')
    const outsideDir = join(testDir, 'outside')
    await writeFile(outside, 'outside secret')
    await mkdir(outsideDir)
    await writeFile(join(outsideDir, 'nested.md'), 'nested secret')
    const fileLink = join(teamDir, 'file-escape.md')
    const directoryLink = join(teamDir, 'directory-escape')
    await symlink(outside, fileLink)
    await symlink(outsideDir, directoryLink, 'dir')

    expect(isTeamMemPath(fileLink)).toBe(false)
    expect(isTeamMemPath(join(directoryLink, 'nested.md'))).toBe(false)
    await expect(validateTeamMemReadPath(fileLink)).rejects.toBeInstanceOf(PathTraversalError)
    await expect(
      validateTeamMemReadPath(join(directoryLink, 'nested.md')),
    ).rejects.toBeInstanceOf(PathTraversalError)
  })

  test('isAutoMemPath accepts internal links and rejects escapes', async () => {
    const target = join(autoDir, 'target.md')
    const internalLink = join(autoDir, 'internal.md')
    const escapingLink = join(autoDir, 'escaping.md')
    const outside = join(testDir, 'outside.md')
    await writeFile(target, 'auto note')
    await writeFile(outside, 'outside secret')
    await symlink(target, internalLink)
    await symlink(outside, escapingLink)

    expect(isAutoMemPath(internalLink)).toBe(true)
    expect(isAutoMemPath(escapingLink)).toBe(false)
    expect(isAutoMemPath(join(autoDir, '..', 'outside.md'))).toBe(false)
    expect(await validateAutoMemReadPath(internalLink)).toBe(await realpath(target))
    await expect(validateAutoMemReadPath(escapingLink)).rejects.toBeInstanceOf(PathTraversalError)
  })

  test('missing memory roots still permit first-time internal writes', async () => {
    await rm(autoDir, { recursive: true, force: true })
    expect(isAutoMemPath(join(autoDir, 'new.md'))).toBe(true)
    expect(isTeamMemPath(join(teamDir, 'new.md'))).toBe(true)
  })

  test('session memory rejects file and directory sibling-prefix escapes', async () => {
    const root = join(testDir, 'session-memory')
    const sibling = join(testDir, 'session-memory-private')
    await mkdir(root)
    await mkdir(sibling)
    await writeFile(join(sibling, 'secret.md'), `---\ntype: project\ndescription: outside\n---\nsecret`)

    const fileLink = join(root, 'file-leak.md')
    const directoryLink = join(root, 'directory-leak')
    await symlink(join(sibling, 'secret.md'), fileLink)
    await symlink(sibling, directoryLink, 'dir')

    const validator = new MemoryPathValidator(root)
    await expect(validator.validateRealPathContainment(fileLink)).rejects.toBeInstanceOf(
      SessionPathTraversalError,
    )
    await expect(
      validator.validateRealPathContainment(join(directoryLink, 'secret.md')),
    ).rejects.toBeInstanceOf(SessionPathTraversalError)

    const headers = await scanMemoryFiles(root, new AbortController().signal)
    expect(headers.map(header => header.filename)).not.toContain('file-leak.md')
    expect(headers.some(header => header.filePath.startsWith(sibling))).toBe(false)
  })

  test('session memory preserves internal links and missing-root creation', async () => {
    const root = join(testDir, 'session-memory')
    await mkdir(root)
    await writeFile(join(root, 'target.md'), 'target')
    await symlink(join(root, 'target.md'), join(root, 'internal.md'))

    const validator = new MemoryPathValidator(root)
    await expect(validator.validateRealPathContainment(join(root, 'internal.md')))
      .resolves.toBe(await realpath(join(root, 'target.md')))

    await rm(root, { recursive: true, force: true })
    const canonicalTestDir = await realpath(testDir)
    await expect(validator.validateRealPathContainment(join(root, 'new.md')))
      .resolves.toBe(join(canonicalTestDir, 'session-memory', 'new.md'))
  })

  test('session memory scanner paths match FileReadTool NFC cache keys', async () => {
    const root = join(testDir, 'session-memory')
    await mkdir(root)
    const filePath = join(root, 'café.md')
    const content = `---\ntype: project\ndescription: accented\n---\nmemory`
    await writeFile(filePath, content)

    const canonicalFilePath = await realpath(filePath)
    const readFileState = new Map([[expandPath(canonicalFilePath), 'already read']])
    const headers = await scanMemoryFiles(root, new AbortController().signal)

    expect(headers).toHaveLength(1)
    expect(headers[0]!.filePath).toBe(canonicalFilePath)
    expect(await readFile(headers[0]!.filePath, 'utf8')).toBe(content)
    expect(readFileState.has(expandPath(headers[0]!.filePath))).toBe(true)
  })

  test('session memory rejects dangling links and symlink loops', async () => {
    const root = join(testDir, 'session-memory')
    await mkdir(root)
    await symlink(join(root, 'missing.md'), join(root, 'dangling.md'))
    await symlink('loop-b.md', join(root, 'loop-a.md'))
    await symlink('loop-a.md', join(root, 'loop-b.md'))
    const validator = new MemoryPathValidator(root)

    await expect(validator.validateRealPathContainment(join(root, 'dangling.md')))
      .rejects.toBeInstanceOf(SessionPathTraversalError)
    await expect(validator.validateRealPathContainment(join(root, 'loop-a.md')))
      .rejects.toBeInstanceOf(SessionPathTraversalError)
  })
})

describe('readLocalTeamMemory', () => {
  test('returns ordinary entries but never reads symlink escapes', async () => {
    await writeFile(join(teamDir, 'ordinary.md'), 'ordinary team note')
    const outside = join(testDir, 'outside.md')
    await writeFile(outside, 'outside secret')
    await symlink(outside, join(teamDir, 'escape.md'))

    const result = await readLocalTeamMemory(null)

    expect(result.entries).toEqual({ 'ordinary.md': 'ordinary team note' })
    expect(result.skippedSecrets).toEqual([])
    expect(await readFile(join(teamDir, 'ordinary.md'), 'utf8')).toBe('ordinary team note')
  })
})
