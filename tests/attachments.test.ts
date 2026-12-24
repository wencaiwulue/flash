import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm, symlink, writeFile } from 'fs/promises'
import { realpathSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  canonicalMemoryPathKey,
  createAttachmentMessage,
  extractAtMentionedFiles,
  extractMcpResourceMentions,
  filterDuplicateMemoryAttachments,
  getAttachments,
  getDateChangeAttachments,
  memoryFilesToAttachments,
  startRelevantMemoryPrefetch,
  tryGetPDFReference,
  type Attachment,
} from '../src/utils/attachments.ts'
import type { ToolUseContext } from '../src/Tool.ts'
import { createFileStateCacheWithSizeLimit } from '../src/utils/fileStateCache.ts'
import { getEmptyToolPermissionContext } from '../src/Tool.ts'
import { randomUUID } from 'crypto'
import { expandPath } from '../src/utils/path.ts'
import * as findRelevantMemoriesModule from '../src/memdir/findRelevantMemories.ts'
import * as growthbook from '../src/services/analytics/growthbook.ts'
import * as memoryPaths from '../src/memdir/paths.ts'

let tempDir: string

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'flash-attachments-'))
})

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true })
})

function context(overrides: Record<string, unknown> = {}): ToolUseContext {
  const state = {
    toolPermissionContext: getEmptyToolPermissionContext(),
    sessionHooks: new Map(),
  }
  return {
    options: {
      commands: [],
      debug: false,
      mainLoopModel: 'offline-test-model',
      tools: [],
      verbose: false,
      thinkingConfig: { type: 'disabled' },
      mcpClients: [],
      mcpResources: {},
      isNonInteractiveSession: true,
      agentDefinitions: { activeAgents: [], allAgents: [] },
    },
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(),
    getAppState: () => state,
    setAppState: () => {},
    messages: [],
    ...overrides,
  } as unknown as ToolUseContext
}

function queued() {
  return [{ value: 'queued-safe-result', mode: 'prompt', uuid: randomUUID() }] as any
}

describe('attachments behavior', () => {
  test('deduplicates mentions and preserves line ranges', () => {
    expect(extractAtMentionedFiles('check @a.ts and @a.ts and @b.md#L2-4').sort()).toEqual([
      'a.ts',
      'b.md#L2-4',
    ])
    expect(extractMcpResourceMentions('use @server:path and @server:path')).toEqual([
      'server:path',
    ])
  })

  test('isolates producer errors and still returns queued commands', async () => {
    const broken = context({
      getAppState: () => {
        throw new Error('producer failed')
      },
    })

    const result = await getAttachments(null, broken, null, queued())

    expect(result).toContainEqual(expect.objectContaining({
      type: 'queued_command',
      prompt: 'queued-safe-result',
    }))
  }, 5000)

  test('bounds a hanging MCP resource read and preserves settled attachments', async () => {
    const never = new Promise(() => {})
    const client = {
      name: 'slow-server',
      type: 'connected',
      client: { readResource: () => never },
    }
    const contextWithSlowMcp = context({
      options: {
        commands: [],
        debug: false,
        mainLoopModel: 'offline-test-model',
        tools: [],
        verbose: false,
        thinkingConfig: { type: 'disabled' },
        mcpClients: [client],
        mcpResources: {
          'slow-server': [{ uri: 'slow://resource', name: 'Slow resource' }],
        },
        isNonInteractiveSession: true,
        agentDefinitions: { activeAgents: [], allAgents: [] },
      },
    })
    const started = Date.now()

    const result = await getAttachments(
      '@slow-server:slow://resource',
      contextWithSlowMcp,
      null,
      queued(),
    )

    expect(Date.now() - started).toBeLessThan(3000)
    expect(result).toContainEqual(expect.objectContaining({
      type: 'queued_command',
      prompt: 'queued-safe-result',
    }))
  }, 5000)

  test('preserves a fast file when an unrelated MCP producer stalls', async () => {
    const fastPath = join(tempDir, 'fast.txt')
    await writeFile(fastPath, 'fast attachment content')
    const never = new Promise(() => {})
    const client = {
      name: 'slow-server',
      type: 'connected',
      client: { readResource: () => never },
    }
    const contextWithSlowMcp = context({
      options: {
        commands: [],
        debug: false,
        mainLoopModel: 'offline-test-model',
        tools: [],
        verbose: false,
        thinkingConfig: { type: 'disabled' },
        mcpClients: [client],
        mcpResources: {
          'slow-server': [{ uri: 'slow://resource', name: 'Slow resource' }],
        },
        isNonInteractiveSession: true,
        agentDefinitions: { activeAgents: [], allAgents: [] },
      },
    })

    const result = await getAttachments(
      `@${fastPath} @slow-server:slow://resource`,
      contextWithSlowMcp,
      null,
      queued(),
    )

    expect(result).toContainEqual(expect.objectContaining({
      type: 'file',
      filename: fastPath,
    }))
    expect(result).toContainEqual(expect.objectContaining({
      type: 'queued_command',
      prompt: 'queued-safe-result',
    }))
  }, 5000)

  test('deduplicates nested memory paths across calls', () => {
    const shared = context()
    const memory = [{ path: join(tempDir, 'CLAUDE.md'), content: '# Project', type: 'Project' }]

    const first = memoryFilesToAttachments(memory as any, shared as any)
    const second = memoryFilesToAttachments(memory as any, shared as any)

    expect(first).toHaveLength(1)
    expect(second).toHaveLength(0)
  })

  test('deduplicates relevant memories using FileReadTool normalized keys', () => {
    const nativePath = join(tempDir, 'café.md')
    const attachments: Attachment[] = [{
      type: 'relevant_memories',
      memories: [{ path: nativePath, content: 'memory', mtimeMs: 1 }],
    }]
    const alreadyRead = createFileStateCacheWithSizeLimit(100)
    alreadyRead.set(expandPath(nativePath), {
      content: 'memory',
      timestamp: 1,
      offset: 1,
      limit: undefined,
    })

    expect(filterDuplicateMemoryAttachments(attachments, alreadyRead)).toEqual([])

    const survivors = createFileStateCacheWithSizeLimit(100)
    expect(filterDuplicateMemoryAttachments(attachments, survivors)).toHaveLength(1)
    expect(survivors.has(expandPath(nativePath))).toBe(true)
    expect(filterDuplicateMemoryAttachments(attachments, survivors)).toEqual([])
  })

  test('suppresses a native memory realpath already read through its lexical alias', async () => {
    const memoryPath = join(tempDir, 'memory.md')
    const aliasPath = join(tempDir, 'memory-alias.md')
    await writeFile(memoryPath, 'memory')
    await symlink(memoryPath, aliasPath)

    const nativePath = realpathSync(memoryPath)
    const alreadyRead = createFileStateCacheWithSizeLimit(100)
    alreadyRead.set(expandPath(aliasPath), {
      content: 'memory',
      timestamp: 1,
      offset: undefined,
      limit: undefined,
    })
    const attachments: Attachment[] = [{
      type: 'relevant_memories',
      memories: [{ path: nativePath, content: 'memory', mtimeMs: 1 }],
    }]

    expect(expandPath(aliasPath)).not.toBe(expandPath(nativePath))
    expect(filterDuplicateMemoryAttachments(attachments, alreadyRead)).toEqual([])
  })

  test('prefetch suppresses a native memory path read through its lexical alias', async () => {
    const memoryPath = join(tempDir, 'prefetch-memory.md')
    const aliasPath = join(tempDir, 'prefetch-memory-alias.md')
    await writeFile(memoryPath, 'memory')
    await symlink(memoryPath, aliasPath)
    const nativePath = realpathSync(memoryPath)
    const readFileState = createFileStateCacheWithSizeLimit(100)
    readFileState.set(expandPath(aliasPath), {
      content: 'memory',
      timestamp: 1,
      offset: undefined,
      limit: undefined,
    })
    const autoMemory = spyOn(memoryPaths, 'isAutoMemoryEnabled').mockReturnValue(true)
    const gate = spyOn(growthbook, 'getFeatureValue_CACHED_MAY_BE_STALE').mockReturnValue(true)
    const selector = spyOn(findRelevantMemoriesModule, 'findRelevantMemories')
      .mockResolvedValue([{ path: nativePath, mtimeMs: 1 }])
    const messages = [{
      type: 'user',
      message: { role: 'user', content: 'project context' },
    }] as any
    let handle: ReturnType<typeof startRelevantMemoryPrefetch>

    try {
      handle = startRelevantMemoryPrefetch(messages, context({ readFileState }))
      expect(handle).toBeDefined()
      await expect(handle!.promise).resolves.toEqual([])
      expect(selector).toHaveBeenCalledTimes(1)
    } finally {
      handle?.[Symbol.dispose]()
      selector.mockRestore()
      gate.mockRestore()
      autoMemory.mockRestore()
    }
  })

  test('marks survivors with native realpath keys without NFC folding', async () => {
    const nfdPath = join(tempDir, 'café.md')
    await writeFile(nfdPath, 'memory')
    const nativePath = realpathSync(nfdPath)
    const attachments: Attachment[] = [{
      type: 'relevant_memories',
      memories: [{ path: nativePath, content: 'memory', mtimeMs: 1 }],
    }]
    const readFileState = createFileStateCacheWithSizeLimit(100)

    expect(filterDuplicateMemoryAttachments(attachments, readFileState)).toHaveLength(1)
    expect([...readFileState.keys()]).toEqual([nativePath])
    expect(filterDuplicateMemoryAttachments(attachments, readFileState)).toEqual([])
  })

  test.skipIf(process.platform !== 'darwin')('suppresses NFC and NFD aliases of the same macOS file', async () => {
    const nfdPath = join(tempDir, 'café.md')
    const nfcAlias = join(tempDir, 'café.md')
    await writeFile(nfdPath, 'memory')
    const nativePath = realpathSync(nfdPath)
    const canonicalNfcAlias = realpathSync(nfcAlias)
    const alreadyRead = createFileStateCacheWithSizeLimit(100)
    alreadyRead.set(expandPath(canonicalNfcAlias), {
      content: 'memory',
      timestamp: 1,
      offset: undefined,
      limit: undefined,
    })
    const attachments: Attachment[] = [{
      type: 'relevant_memories',
      memories: [{ path: nativePath, content: 'memory', mtimeMs: 1 }],
    }]

    expect(nativePath).toBe(nativePath.normalize('NFD'))
    expect(filterDuplicateMemoryAttachments(attachments, alreadyRead)).toEqual([])
  })

  test('canonical memory keys preserve realpath identity and fall back per missing path', async () => {
    const nfdPath = join(tempDir, 'café.md')
    const otherPath = join(tempDir, 'other.md')
    await writeFile(nfdPath, 'memory')
    await writeFile(otherPath, 'other')
    const nativePath = realpathSync(nfdPath)
    const otherNativePath = realpathSync(otherPath)

    expect(canonicalMemoryPathKey(nfdPath)).toBe(nativePath)
    expect(canonicalMemoryPathKey(otherPath)).toBe(otherNativePath)
    expect(nativePath).not.toBe(otherNativePath)
    if (process.platform === 'darwin') {
      expect(nativePath).not.toBe(nativePath.normalize('NFC'))
    } else {
      const nfcPath = join(tempDir, 'café.md')
      await writeFile(nfcPath, 'distinct NFC memory')
      const nfcNativePath = realpathSync(nfcPath)
      expect(nfcNativePath).not.toBe(nativePath)
      expect(canonicalMemoryPathKey(nfcPath)).toBe(nfcNativePath)
      expect(canonicalMemoryPathKey(nfdPath)).not.toBe(canonicalMemoryPathKey(nfcPath))
    }
    const missingPath = join(tempDir, 'missing.md')
    expect(canonicalMemoryPathKey(missingPath)).toBe(expandPath(missingPath))
  })

  test('returns lightweight PDF references for large documents', async () => {
    const path = join(tempDir, 'large.pdf')
    await writeFile(path, `%PDF-1.4\n${'x'.repeat(11 * 1024 * 1024)}`)

    const result = await tryGetPDFReference(path)

    expect(result).toMatchObject({
      type: 'pdf_reference',
      filename: path,
      pageCount: 113,
    })
  })

  test('emits no duplicate date-change attachment on the same date', () => {
    const first = getDateChangeAttachments([])
    const second = getDateChangeAttachments([])

    expect(first).toEqual([])
    expect(second).toEqual([])
  })

  test('wraps an attachment without altering its payload', () => {
    const attachment = { type: 'date_change', newDate: '2024-01-01' } as const
    const message = createAttachmentMessage(attachment)
    expect(message.type).toBe('attachment')
    expect(message.attachment).toBe(attachment)
    expect(message.uuid).toBeDefined()
  })
})
