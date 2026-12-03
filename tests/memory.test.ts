import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join, resolve } from 'path'
import type { ToolUseContext } from '../src/Tool.ts'
import { getEmptyToolPermissionContext } from '../src/Tool.ts'
import {
  getSessionId,
  getSessionProjectDir,
  switchSession,
} from '../src/bootstrap/state.ts'
import { createFileStateCacheWithSizeLimit } from '../src/utils/fileStateCache.ts'
import { getSessionMemoryPath } from '../src/utils/permissions/filesystem.ts'
import {
  MemoryPathValidator,
  PathTraversalError,
  SessionMemoryCursorManager,
  checkAndInvalidateDeletedFiles,
  getLastSummarizedMessageId,
  markExtractionCompleted,
  markExtractionStarted,
  resetSessionMemoryState,
  setLastSummarizedMessageId,
  waitForSessionMemoryExtraction,
} from '../src/services/SessionMemory/sessionMemoryUtils.ts'

describe('memory - cursor persistence and deletion recovery', () => {
  let testDir: string
  let manager: SessionMemoryCursorManager

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), 'flash-memory-cursor-'))
    manager = new SessionMemoryCursorManager(testDir)
  })

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true })
  })

  test('restores cursor, session and tracked files after a manager restart', async () => {
    manager.setCursor({
      lastSummarizedMessageId: 'message-42',
      trackedFiles: ['notes.md', 'ideas.md'],
      sessionId: 'session-a',
    })

    const restarted = new SessionMemoryCursorManager(testDir)
    const restored = restarted.getCursor()

    expect(restored).toMatchObject({
      lastSummarizedMessageId: 'message-42',
      trackedFiles: ['notes.md', 'ideas.md'],
      sessionId: 'session-a',
    })
    expect(restored!.timestamp).toBeGreaterThan(0)
    expect(restarted.getLastSummarizedMessageId()).toBe('message-42')
  })

  test('atomically replaces the sidecar without leaving a temporary file', async () => {
    const cursorPath = join(testDir, '.session-memory-cursor.json')
    manager.setLastSummarizedMessageId('message-old', 'session-a')
    manager.setLastSummarizedMessageId('message-new', 'session-a')

    const persisted = JSON.parse(await readFile(cursorPath, 'utf8'))
    expect(persisted.lastSummarizedMessageId).toBe('message-new')
    expect(persisted.sessionId).toBe('session-a')
    expect((await stat(cursorPath)).mode & 0o777).toBe(0o600)
    await expect(access(`${cursorPath}.tmp`)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(new SessionMemoryCursorManager(testDir).getLastSummarizedMessageId()).toBe('message-new')
  })

  test('deduplicates tracked files while preserving insertion order', () => {
    manager.setLastSummarizedMessageId('message-1', 'session-a')
    manager.addTrackedFile('one.md')
    manager.addTrackedFile('two.md')
    manager.addTrackedFile('one.md')

    expect(manager.getCursor()?.trackedFiles).toEqual(['one.md', 'two.md'])
  })

  test('invalidates the persisted cursor when any tracked memory file is deleted', async () => {
    await writeFile(join(testDir, 'one.md'), 'one')
    await writeFile(join(testDir, 'two.md'), 'two')
    manager.setCursor({
      lastSummarizedMessageId: 'message-1',
      trackedFiles: ['one.md', 'two.md'],
      sessionId: 'session-a',
    })
    await rm(join(testDir, 'one.md'))

    expect(manager.checkAndInvalidateDeletedFiles()).toBe(true)
    expect(manager.getCursor()).toBeUndefined()
    expect(new SessionMemoryCursorManager(testDir).getCursor()).toBeUndefined()
  })

  test('keeps a valid cursor when every tracked file still exists', async () => {
    await writeFile(join(testDir, 'one.md'), 'one')
    manager.setCursor({
      lastSummarizedMessageId: 'message-1',
      trackedFiles: ['one.md'],
      sessionId: 'session-a',
    })

    expect(manager.checkAndInvalidateDeletedFiles()).toBe(false)
    expect(manager.getLastSummarizedMessageId()).toBe('message-1')
  })

  test('defaults omitted trackedFiles to an empty array', async () => {
    await writeFile(
      join(testDir, '.session-memory-cursor.json'),
      JSON.stringify({
        timestamp: Date.now(),
        lastSummarizedMessageId: 'message-1',
        sessionId: 'session-a',
      }),
    )

    expect(manager.getCursor()).toMatchObject({ trackedFiles: [] })
    expect(manager.checkAndInvalidateDeletedFiles()).toBe(false)
  })

  test.each([
    ['non-array trackedFiles', { trackedFiles: 'summary.md' }],
    ['non-string tracked file', { trackedFiles: ['summary.md', 42] }],
    ['non-string message ID', { lastSummarizedMessageId: 42 }],
    ['non-string session ID', { sessionId: 42 }],
    ['non-number timestamp', { timestamp: '2026-12-02' }],
  ])('rejects a malformed cursor with %s without crashing', async (_name, shape) => {
    await writeFile(
      join(testDir, '.session-memory-cursor.json'),
      JSON.stringify({
        timestamp: Date.now(),
        lastSummarizedMessageId: 'message-1',
        trackedFiles: ['summary.md'],
        sessionId: 'session-a',
        ...shape,
      }),
    )

    expect(manager.getCursor()).toBeUndefined()
    expect(() => manager.checkAndInvalidateDeletedFiles()).not.toThrow()
  })

  test('two real Bun workers write without rename races or temporary files', async () => {
    const workerPath = resolve(
      import.meta.dir,
      'fixtures',
      'session-memory-cursor-worker.ts',
    )
    const projectRoot = resolve(import.meta.dir, '..')
    const writesPerWorker = 500

    const runWorker = (label: string) => {
      const child = Bun.spawn({
        cmd: [process.execPath, workerPath, testDir, label, String(writesPerWorker)],
        cwd: projectRoot,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      return Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]).then(([exitCode, stdout, stderr]) => ({ exitCode, stdout, stderr }))
    }

    const results = await Promise.all([runWorker('worker-a'), runWorker('worker-b')])
    expect(results).toEqual([
      {
        exitCode: 0,
        stdout: JSON.stringify({ label: 'worker-a', count: writesPerWorker, errors: {} }),
        stderr: '',
      },
      {
        exitCode: 0,
        stdout: JSON.stringify({ label: 'worker-b', count: writesPerWorker, errors: {} }),
        stderr: '',
      },
    ])

    const persisted = JSON.parse(
      await readFile(join(testDir, '.session-memory-cursor.json'), 'utf8'),
    )
    expect(typeof persisted.timestamp).toBe('number')
    expect(persisted.trackedFiles).toEqual([])
    expect(['worker-a', 'worker-b']).toContain(persisted.sessionId)
    expect(persisted.lastSummarizedMessageId).toBe(
      `${persisted.sessionId}-${writesPerWorker - 1}`,
    )
    expect(
      (await readdir(testDir)).filter(name =>
        name.startsWith('.session-memory-cursor.json.tmp'),
      ),
    ).toEqual([])
  }, 30000)
})

describe('memory - default cursor session ownership', () => {
  let configDir: string
  let previousConfigDir: string | undefined
  let previousSessionId: ReturnType<typeof getSessionId>
  let previousProjectDir: ReturnType<typeof getSessionProjectDir>

  const selectSession = (sessionId: string) => {
    switchSession(sessionId as ReturnType<typeof getSessionId>)
  }

  beforeEach(async () => {
    previousConfigDir = process.env.CLAUDE_CONFIG_DIR
    previousSessionId = getSessionId()
    previousProjectDir = getSessionProjectDir()
    configDir = await mkdtemp(join(tmpdir(), 'flash-memory-session-cursor-'))
    process.env.CLAUDE_CONFIG_DIR = configDir
    selectSession('session-a')
    resetSessionMemoryState()
  })

  afterEach(async () => {
    resetSessionMemoryState()
    switchSession(previousSessionId, previousProjectDir)
    if (previousConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR
    } else {
      process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    }
    await rm(configDir, { recursive: true, force: true })
  })

  test('A to B switches never read or overwrite the other session sidecar', async () => {
    selectSession('session-a')
    setLastSummarizedMessageId('message-from-a')
    const sidecarA = join(dirname(getSessionMemoryPath()), '.session-memory-cursor.json')
    const originalA = await readFile(sidecarA, 'utf8')

    selectSession('session-b')
    const sidecarB = join(dirname(getSessionMemoryPath()), '.session-memory-cursor.json')
    expect(sidecarB).not.toBe(sidecarA)
    expect(getLastSummarizedMessageId()).toBeUndefined()

    setLastSummarizedMessageId('message-from-b')
    expect(JSON.parse(await readFile(sidecarB, 'utf8'))).toMatchObject({
      lastSummarizedMessageId: 'message-from-b',
      sessionId: 'session-b',
    })
    expect(await readFile(sidecarA, 'utf8')).toBe(originalA)

    selectSession('session-a')
    expect(getLastSummarizedMessageId()).toBe('message-from-a')
    expect(await readFile(sidecarA, 'utf8')).toBe(originalA)
    expect(JSON.parse(await readFile(sidecarB, 'utf8')).lastSummarizedMessageId).toBe(
      'message-from-b',
    )
    expect(JSON.parse(originalA).sessionId).toBe('session-a')
  })

  test('an explicitly injected directory never follows global session switches', async () => {
    const injectedDir = join(configDir, 'injected')
    const injected = new SessionMemoryCursorManager(injectedDir)
    selectSession('session-a')
    injected.setLastSummarizedMessageId('message-a', 'session-a')

    selectSession('session-b')
    expect(injected.getLastSummarizedMessageId()).toBe('message-a')
    injected.setLastSummarizedMessageId('message-b')

    expect(new SessionMemoryCursorManager(injectedDir).getCursor()).toMatchObject({
      lastSummarizedMessageId: 'message-b',
      sessionId: 'session-a',
    })
    await expect(
      access(join(dirname(getSessionMemoryPath()), '.session-memory-cursor.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  test('rejects another session sidecar without deleting it', async () => {
    const sidecar = join(dirname(getSessionMemoryPath()), '.session-memory-cursor.json')
    await mkdir(dirname(sidecar), { recursive: true })
    await writeFile(
      sidecar,
      JSON.stringify({
        timestamp: Date.now(),
        lastSummarizedMessageId: 'message-from-b',
        trackedFiles: [],
        sessionId: 'session-b',
      }),
    )

    expect(getLastSummarizedMessageId()).toBeUndefined()
    expect(JSON.parse(await readFile(sidecar, 'utf8')).sessionId).toBe('session-b')
  })

  test('setup tracks summary.md so deleting it invalidates the cursor', async () => {
    const { setupSessionMemoryFile } = await import(
      '../src/services/SessionMemory/sessionMemory.ts'
    )
    expect(setupSessionMemoryFile).toBeFunction()

    const state = {
      toolPermissionContext: getEmptyToolPermissionContext(),
      sessionHooks: new Map(),
    }
    const context = {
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
    } as unknown as ToolUseContext

    const { memoryPath } = await setupSessionMemoryFile(context)
    const sidecar = join(dirname(memoryPath), '.session-memory-cursor.json')
    expect(JSON.parse(await readFile(sidecar, 'utf8'))).toMatchObject({
      trackedFiles: ['summary.md'],
      sessionId: 'session-a',
    })

    await rm(memoryPath)
    expect(checkAndInvalidateDeletedFiles()).toBe(true)
    expect(getLastSummarizedMessageId()).toBeUndefined()
    await expect(access(sidecar)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  test('resetLastMemoryMessageUuid clears only the message cursor', async () => {
    const memoryDir = dirname(getSessionMemoryPath())
    const seeded = new SessionMemoryCursorManager(memoryDir)
    seeded.setCursor({
      lastSummarizedMessageId: 'message-a',
      trackedFiles: ['summary.md'],
      sessionId: 'session-a',
    })

    const { resetLastMemoryMessageUuid } = await import(
      '../src/services/SessionMemory/sessionMemory.ts'
    )
    resetLastMemoryMessageUuid()

    expect(getLastSummarizedMessageId()).toBeUndefined()
    expect(
      JSON.parse(
        await readFile(join(memoryDir, '.session-memory-cursor.json'), 'utf8'),
      ),
    ).toMatchObject({
      trackedFiles: ['summary.md'],
      sessionId: 'session-a',
    })
  })
})

describe('memory - execution-layer realpath containment', () => {
  let testDir: string
  let memoryDir: string
  let validator: MemoryPathValidator

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), 'flash-memory-realpath-'))
    memoryDir = join(testDir, 'memory')
    await mkdir(memoryDir)
    validator = new MemoryPathValidator(memoryDir)
  })

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true })
  })

  test('accepts an ordinary file and returns its canonical path', async () => {
    const file = join(memoryDir, 'notes.md')
    await writeFile(file, 'notes')

    expect(await validator.validateRealPathContainment(file)).toBe(await realpath(file))
  })

  test('accepts a symlink whose target remains inside memory', async () => {
    const target = join(memoryDir, 'target.md')
    const link = join(memoryDir, 'alias.md')
    await writeFile(target, 'internal')
    await symlink(target, link)

    expect(validator.isPlausiblyWithinMemoryDir(link)).toBe(true)
    expect(await validator.validateRealPathContainment(link)).toBe(await realpath(target))
  })

  test('rejects a file symlink that escapes memory', async () => {
    const outside = join(testDir, 'outside.md')
    const link = join(memoryDir, 'escape.md')
    await writeFile(outside, 'secret')
    await symlink(outside, link)

    await expect(validator.validateRealPathContainment(link)).rejects.toBeInstanceOf(PathTraversalError)
  })

  test('rejects a directory symlink escape even when the lexical path is internal', async () => {
    const outsideDir = join(testDir, 'outside')
    await mkdir(outsideDir)
    await writeFile(join(outsideDir, 'secret.md'), 'secret')
    const link = join(memoryDir, 'linked-directory')
    await symlink(outsideDir, link, 'dir')
    const candidate = join(link, 'secret.md')

    expect(validator.isPlausiblyWithinMemoryDir(candidate)).toBe(true)
    await expect(validator.validateRealPathContainment(candidate)).rejects.toBeInstanceOf(PathTraversalError)
  })

  test('rejects lexical traversal before reading the target', async () => {
    const outside = join(testDir, 'outside.md')
    await writeFile(outside, 'secret')

    await expect(
      validator.validateRealPathContainment(join(memoryDir, '..', 'outside.md')),
    ).rejects.toBeInstanceOf(PathTraversalError)
  })
})

describe('memory - extraction wait boundary', () => {
  beforeEach(() => {
    resetSessionMemoryState()
  })

  afterEach(() => {
    resetSessionMemoryState()
  })

  test('returns promptly when no extraction is active', async () => {
    const started = Date.now()
    await waitForSessionMemoryExtraction()
    expect(Date.now() - started).toBeLessThan(500)
  })

  test('keeps the caller waiting until extraction is marked complete', async () => {
    markExtractionStarted()
    let resolved = false
    const waiting = waitForSessionMemoryExtraction().then(() => {
      resolved = true
    })

    await new Promise(resolve => setTimeout(resolve, 100))
    expect(resolved).toBe(false)

    markExtractionCompleted()
    await waiting
    expect(resolved).toBe(true)
  }, 5000)
})
