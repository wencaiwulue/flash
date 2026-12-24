import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FsOperations } from '../src/utils/fsOperations.ts'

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
  clearRegisteredHooks,
  getCachedClaudeMdContent,
  registerHookCallbacks,
  setAdditionalDirectoriesForClaudeMd,
  setCachedClaudeMdContent,
  setCwdState,
  setOriginalCwd,
} = await import('../src/bootstrap/state.ts')
const { finalizeQueryScope, runWithParentSnapshot } = await import(
  '../src/utils/sdkQueryScope.ts'
)
const { runPostCompactCleanup } = await import(
  '../src/services/compact/postCompactCleanup.ts'
)
const { getFsImplementation, setFsImplementation } = await import(
  '../src/utils/fsOperations.ts'
)
const { clearAllAsyncHooks } = await import(
  '../src/utils/hooks/AsyncHookRegistry.ts'
)

const ownerA = {}
const ownerB = {}
let root: string
let previousConfigDir: string | undefined
let previousHome: string | undefined
let originalFs: FsOperations

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'sdk-query-memory-scope-'))
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  previousHome = process.env.HOME
  process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
  process.env.HOME = join(root, 'home')
  setOriginalCwd(root)
  setCwdState(root)
  setAdditionalDirectoriesForClaudeMd([])
  setCachedClaudeMdContent(null)
  clearRegisteredHooks()
  clearAllAsyncHooks()
  clearMemoryFileCaches()
  clearUserContextCache()
  originalFs = getFsImplementation()
})

afterEach(async () => {
  setFsImplementation(originalFs)
  for (const owner of [ownerA, ownerB]) {
    await runWithParentSnapshot(undefined, () => {
      clearRegisteredHooks()
      clearAllAsyncHooks()
    }, owner)
  }
  clearRegisteredHooks()
  clearAllAsyncHooks()
  finalizeQueryScope(ownerA)
  finalizeQueryScope(ownerB)
  setAdditionalDirectoriesForClaudeMd([])
  setCachedClaudeMdContent(null)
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

async function eventually(
  condition: () => boolean,
  timeoutMs = 3000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() >= deadline) return false
    await Bun.sleep(20)
  }
  return true
}

function registerInstructionsObserver(
  owner: object,
  events: string[],
  label: string,
): Promise<void> {
  return runWithParentSnapshot(undefined, () => {
    registerHookCallbacks({
      InstructionsLoaded: [{
        hooks: [async input => {
          events.push(`${label}:${String(input.load_reason)}`)
          return {}
        }],
      }],
    })
  }, owner)
}

function compactScopedMemory(
  owner: object,
  directory: string,
): ReturnType<typeof getUserContext> {
  return runWithParentSnapshot(undefined, async () => {
    setAdditionalDirectoriesForClaudeMd([directory])
    explicitlyReloadDirectoryClaudeMd(directory)
    runPostCompactCleanup('sdk', undefined, { reloadMemory: true })
    return getUserContext()
  }, owner)
}

function readScopedUserContext(
  owner: object,
): ReturnType<typeof getUserContext> {
  return runWithParentSnapshot(undefined, () => getUserContext(), owner)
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

test('overlapping owner compacts share each owner load and each fire one compact hook', async () => {
  const directoryA = await writeMemory('repo-a', 'WP2_COMPACT_A_MEMORY')
  const directoryB = await writeMemory('repo-b', 'WP2_COMPACT_B_MEMORY')
  const memoryA = join(directoryA, 'CLAUDE.md')
  const memoryB = join(directoryB, 'CLAUDE.md')
  const eventsA: string[] = []
  const eventsB: string[] = []
  await registerInstructionsObserver(ownerA, eventsA, 'A')
  await registerInstructionsObserver(ownerB, eventsB, 'B')
  await loadScopedMemory(ownerA, directoryA)
  await loadScopedMemory(ownerB, directoryB)
  eventsA.length = 0
  eventsB.length = 0

  let readsA = 0
  let readsB = 0
  let gated = false
  let releaseA!: () => void
  let releaseB!: () => void
  const gateA = new Promise<void>(resolve => { releaseA = resolve })
  const gateB = new Promise<void>(resolve => { releaseB = resolve })
  setFsImplementation({
    ...originalFs,
    readFile: async (path, options) => {
      if (gated && path === memoryA) {
        readsA++
        await gateA
      }
      if (gated && path === memoryB) {
        readsB++
        await gateB
      }
      return originalFs.readFile(path, options)
    },
  })
  gated = true

  const compactA = compactScopedMemory(ownerA, directoryA)
  expect(await eventually(() => readsA === 1)).toBe(true)
  const compactB = compactScopedMemory(ownerB, directoryB)
  expect(await eventually(() => readsB === 1)).toBe(true)
  const repeatedA = readScopedUserContext(ownerA)
  await Bun.sleep(20)
  releaseA()
  releaseB()
  await Promise.all([compactA, compactB, repeatedA])
  expect(await eventually(() => eventsA.includes('A:compact') && eventsB.includes('B:compact'))).toBe(true)

  expect(readsA).toBe(1)
  expect(readsB).toBe(1)
  expect(eventsA).toEqual(['A:compact'])
  expect(eventsB).toEqual(['B:compact'])
})

test('a compact load finishing after owner close cannot write global memory or fire hooks', async () => {
  const directoryA = await writeMemory('repo-a', 'WP2_LATE_A_MEMORY')
  const directoryB = await writeMemory('repo-b', 'WP2_CURRENT_B_MEMORY')
  const memoryA = join(directoryA, 'CLAUDE.md')
  const eventsA: string[] = []
  const eventsB: string[] = []
  await registerInstructionsObserver(ownerA, eventsA, 'A')
  await registerInstructionsObserver(ownerB, eventsB, 'B')
  await loadScopedMemory(ownerA, directoryA)
  await loadScopedMemory(ownerB, directoryB)
  eventsA.length = 0
  eventsB.length = 0

  let releaseA!: () => void
  const gateA = new Promise<void>(resolve => { releaseA = resolve })
  let gated = false
  setFsImplementation({
    ...originalFs,
    readFile: async (path, options) => {
      if (gated && path === memoryA) await gateA
      return originalFs.readFile(path, options)
    },
  })
  gated = true

  const lateA = compactScopedMemory(ownerA, directoryA)
  await Bun.sleep(20)
  finalizeQueryScope(ownerA)
  await compactScopedMemory(ownerB, directoryB)
  expect(getCachedClaudeMdContent()).toContain('WP2_CURRENT_B_MEMORY')
  releaseA()
  await lateA
  await Bun.sleep(50)

  expect(getCachedClaudeMdContent()).toContain('WP2_CURRENT_B_MEMORY')
  expect(getCachedClaudeMdContent()).not.toContain('WP2_LATE_A_MEMORY')
  expect(eventsA).toEqual([])
  expect(eventsB).toEqual(['B:compact'])
})
