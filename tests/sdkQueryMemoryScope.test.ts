import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FsOperations } from '../src/utils/fsOperations.ts'
import type { ToolUseContext } from '../src/Tool.ts'
import type { Message } from '../src/types/message.ts'
import type { CacheSafeParams } from '../src/utils/forkedAgent.ts'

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
const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
const { createUserMessage } = await import('../src/utils/messages.ts')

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

function compactResult() {
  return {
    boundaryMarker: { type: 'system', subtype: 'compact_boundary' },
    summaryMessages: [],
    attachments: [],
    hookResults: [],
  }
}

function compactContext(messages: Message[]): ToolUseContext {
  const appState = getDefaultAppState()
  return {
    abortController: new AbortController(),
    getAppState: () => appState,
    setAppState: (updater: (previous: typeof appState) => typeof appState) =>
      Object.assign(appState, updater(appState)),
    messages,
    options: {
      mainLoopModel: 'claude-sonnet-4-5',
      tools: [],
      mcpClients: [],
      agentDefinitions: { activeAgents: [] },
    },
  } as unknown as ToolUseContext
}

function gateTwoMemoryReads(memoryPath: string) {
  let reads = 0
  let releaseFirst!: () => void
  let releaseSecond!: () => void
  const first = new Promise<void>(resolve => { releaseFirst = resolve })
  const second = new Promise<void>(resolve => { releaseSecond = resolve })
  setFsImplementation({
    ...originalFs,
    readFile: async (path, options) => {
      if (path === memoryPath) {
        reads++
        if (reads === 1) {
          await first
          return 'P1_MEMORY'
        }
        if (reads === 2) {
          await second
          return 'P2_MEMORY'
        }
      }
      return originalFs.readFile(path, options)
    },
  })
  return {
    reads: () => reads,
    releaseFirst: () => releaseFirst(),
    releaseSecond: () => releaseSecond(),
  }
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

test('real traditional manual compact keeps only the latest same-owner load', async () => {
  const directory = await writeMemory('repo-a', 'INITIAL_MEMORY')
  const memoryPath = join(directory, 'CLAUDE.md')
  const events: string[] = []
  await registerInstructionsObserver(ownerA, events, 'A')
  await loadScopedMemory(ownerA, directory)
  events.length = 0

  const sessionMemory = await import('../src/services/compact/sessionMemoryCompact.ts')
  const compact = await import('../src/services/compact/compact.ts')
  mock.module('../src/services/compact/sessionMemoryCompact.ts', () => ({
    ...sessionMemory,
    trySessionMemoryCompaction: async () => null,
  }))
  mock.module('../src/services/compact/compact.ts', () => ({
    ...compact,
    compactConversation: async () => compactResult(),
  }))
  const clear = spyOn(getUserContext.cache, 'clear')
  const reads = gateTwoMemoryReads(memoryPath)
  try {
    const { call } = await import('../src/commands/compact/compact.ts?latest-manual-load')
    const first = runWithParentSnapshot(
      undefined,
      () => call('', compactContext([createUserMessage({ content: 'first compact' })])),
      ownerA,
    )
    expect(await eventually(() => reads.reads() === 1)).toBe(true)
    await first
    const second = compactScopedMemory(ownerA, directory)
    expect(await eventually(() => reads.reads() >= 2)).toBe(true)

    reads.releaseSecond()
    await second
    await readScopedUserContext(ownerA)
    reads.releaseFirst()
    await first
    await readScopedUserContext(ownerA)
    expect(await eventually(() => events.filter(event => event === 'A:compact').length >= 1)).toBe(true)

    expect(getCachedClaudeMdContent()).toContain('P2_MEMORY')
    expect(getCachedClaudeMdContent()).not.toContain('P1_MEMORY')
    expect(events.filter(event => event === 'A:compact')).toHaveLength(1)
    expect(clear).not.toHaveBeenCalled()
  } finally {
    reads.releaseFirst()
    reads.releaseSecond()
    clear.mockRestore()
    mock.module('../src/services/compact/sessionMemoryCompact.ts', () => sessionMemory)
    mock.module('../src/services/compact/compact.ts', () => compact)
  }
})

test('real session-memory and reactive manual compacts do not globally clear context', async () => {
  const directory = await writeMemory('repo-a', 'CURRENT_MEMORY')
  await loadScopedMemory(ownerA, directory)
  const sessionMemory = await import('../src/services/compact/sessionMemoryCompact.ts')
  const reactive = await import('../src/services/compact/reactiveCompact.ts')
  mock.module('../src/services/compact/sessionMemoryCompact.ts', () => ({
    ...sessionMemory,
    trySessionMemoryCompaction: async () => compactResult(),
  }))
  mock.module('../src/services/compact/reactiveCompact.ts', () => ({
    ...reactive,
    isReactiveOnlyMode: () => true,
    reactiveCompactOnPromptTooLong: async () => ({ ok: true, result: compactResult() }),
  }))
  const clear = spyOn(getUserContext.cache, 'clear')
  try {
    const { call } = await import('../src/commands/compact/compact.ts?manual-cache-clear')
    await runWithParentSnapshot(
      undefined,
      () => call('', compactContext([createUserMessage({ content: 'session memory' })])),
      ownerA,
    )
    await runWithParentSnapshot(
      undefined,
      () => call('', compactContext([createUserMessage({ content: 'reactive compact' })])),
      ownerA,
    )
    expect(clear).not.toHaveBeenCalled()
  } finally {
    clear.mockRestore()
    mock.module('../src/services/compact/sessionMemoryCompact.ts', () => sessionMemory)
    mock.module('../src/services/compact/reactiveCompact.ts', () => reactive)
  }
})

test('real auto compact keeps only the latest same-owner load', async () => {
  const directory = await writeMemory('repo-a', 'INITIAL_MEMORY')
  const memoryPath = join(directory, 'CLAUDE.md')
  const events: string[] = []
  await registerInstructionsObserver(ownerA, events, 'A')
  await loadScopedMemory(ownerA, directory)
  events.length = 0
  const sessionMemory = await import('../src/services/compact/sessionMemoryCompact.ts')
  mock.module('../src/services/compact/sessionMemoryCompact.ts', () => ({
    ...sessionMemory,
    trySessionMemoryCompaction: async () => compactResult(),
  }))
  const previousPercent = process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
  const previousCollapse = process.env.CLAUDE_CONTEXT_COLLAPSE
  process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = '0.000001'
  process.env.CLAUDE_CONTEXT_COLLAPSE = '0'
  const reads = gateTwoMemoryReads(memoryPath)
  try {
    const { autoCompactIfNeeded } = await import('../src/services/compact/autoCompact.ts?latest-auto-load')
    const start = (content: string) => {
      const messages = [createUserMessage({ content })]
      const context = compactContext(messages)
      const cache = { toolUseContext: context, forkContextMessages: messages } as unknown as CacheSafeParams
      return runWithParentSnapshot(
        undefined,
        () => autoCompactIfNeeded(messages, context, cache),
        ownerA,
      )
    }
    const first = start('first auto compact')
    expect(await eventually(() => reads.reads() === 1)).toBe(true)
    expect((await first).wasCompacted).toBe(true)
    const second = compactScopedMemory(ownerA, directory)
    expect(await eventually(() => reads.reads() >= 2)).toBe(true)

    reads.releaseSecond()
    await second
    await readScopedUserContext(ownerA)
    reads.releaseFirst()
    await first
    await readScopedUserContext(ownerA)
    expect(await eventually(() => events.filter(event => event === 'A:compact').length >= 1)).toBe(true)

    expect(getCachedClaudeMdContent()).toContain('P2_MEMORY')
    expect(getCachedClaudeMdContent()).not.toContain('P1_MEMORY')
    expect(events.filter(event => event === 'A:compact')).toHaveLength(1)
  } finally {
    reads.releaseFirst()
    reads.releaseSecond()
    if (previousPercent === undefined) delete process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
    else process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = previousPercent
    if (previousCollapse === undefined) delete process.env.CLAUDE_CONTEXT_COLLAPSE
    else process.env.CLAUDE_CONTEXT_COLLAPSE = previousCollapse
    mock.module('../src/services/compact/sessionMemoryCompact.ts', () => sessionMemory)
  }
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
