import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

Object.assign(globalThis, {
  MACRO: {
    VERSION: '1.0.0',
    BUILD_TIME: '',
    PACKAGE_URL: '',
    NATIVE_PACKAGE_URL: '',
    VERSION_CHANGELOG: '',
    FEEDBACK_CHANNEL: '',
    ISSUES_EXPLAINER: '',
  },
})

const {
  clearMemoryFileCaches,
  explicitlyReloadDirectoryClaudeMd,
  getMemoryFiles,
} = await import('../src/utils/claudemd.ts')
const { clearUserContextCache, getUserContext } = await import(
  '../src/context.ts'
)
const {
  setAdditionalDirectoriesForClaudeMd,
  setCwdState,
  setOriginalCwd,
} = await import('../src/bootstrap/state.ts')
const { finalizeQueryScope, runWithParentSnapshot } = await import(
  '../src/utils/sdkQueryScope.ts'
)

const ownerA = {}
const ownerB = {}
let root: string
let previousConfigDir: string | undefined
let previousHome: string | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'sdk-query-memory-scope-'))
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  previousHome = process.env.HOME
  process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
  process.env.HOME = join(root, 'home')
  setOriginalCwd(root)
  setCwdState(root)
  setAdditionalDirectoriesForClaudeMd([])
  clearMemoryFileCaches()
  clearUserContextCache()
})

afterEach(async () => {
  finalizeQueryScope(ownerA)
  finalizeQueryScope(ownerB)
  setAdditionalDirectoriesForClaudeMd([])
  clearMemoryFileCaches()
  clearUserContextCache()
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  await rm(root, { recursive: true, force: true })
})

async function writeMemory(name: string, marker: string): Promise<string> {
  const directory = join(root, name)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'CLAUDE.md'), marker)
  return directory
}

async function loadScopedMemory(
  owner: object,
  directory: string | undefined,
): Promise<{
  files: Awaited<ReturnType<typeof getMemoryFiles>>
  context: Awaited<ReturnType<typeof getUserContext>>
}> {
  return runWithParentSnapshot(undefined, async () => {
    setAdditionalDirectoriesForClaudeMd(directory ? [directory] : [])
    if (directory) explicitlyReloadDirectoryClaudeMd(directory)
    const [files, context] = await Promise.all([
      getMemoryFiles(),
      getUserContext(),
    ])
    return { files, context }
  }, owner)
}

function memoryText(files: Awaited<ReturnType<typeof getMemoryFiles>>): string {
  return files.map(file => file.content).join('\n')
}

test('finalizing A evicts its real memory and user context before B reads', async () => {
  const directoryA = await writeMemory('repo-a', 'WP2_QUERY_A_MEMORY')
  const a = await loadScopedMemory(ownerA, directoryA)
  expect(memoryText(a.files)).toContain('WP2_QUERY_A_MEMORY')
  expect(a.context.claudeMd).toContain('WP2_QUERY_A_MEMORY')

  finalizeQueryScope(ownerA)
  const b = await loadScopedMemory(ownerB, undefined)
  expect(memoryText(b.files)).not.toContain('WP2_QUERY_A_MEMORY')
  expect(b.context.claudeMd ?? '').not.toContain('WP2_QUERY_A_MEMORY')
})

test('concurrent A and B memory caches stay partitioned by query scope', async () => {
  const directoryA = await writeMemory('repo-a', 'WP2_QUERY_A_MEMORY')
  const directoryB = await writeMemory('repo-b', 'WP2_QUERY_B_MEMORY')

  const [a, b] = await Promise.all([
    loadScopedMemory(ownerA, directoryA),
    loadScopedMemory(ownerB, directoryB),
  ])

  expect(memoryText(a.files)).toContain('WP2_QUERY_A_MEMORY')
  expect(memoryText(a.files)).not.toContain('WP2_QUERY_B_MEMORY')
  expect(a.context.claudeMd).toContain('WP2_QUERY_A_MEMORY')
  expect(a.context.claudeMd).not.toContain('WP2_QUERY_B_MEMORY')
  expect(memoryText(b.files)).toContain('WP2_QUERY_B_MEMORY')
  expect(memoryText(b.files)).not.toContain('WP2_QUERY_A_MEMORY')
  expect(b.context.claudeMd).toContain('WP2_QUERY_B_MEMORY')
  expect(b.context.claudeMd).not.toContain('WP2_QUERY_A_MEMORY')
})
