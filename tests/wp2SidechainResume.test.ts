import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import type { UUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as fsPromises from 'node:fs/promises'
import type { ToolUseContext } from '../src/Tool.ts'
import type { Message } from '../src/types/message.ts'

const temporaryDirectories = new Set<string>()
let restoreEnvironment: (() => void) | undefined
let queryHandler: (params: { messages: Message[] }) => AsyncGenerator<Message, void>
let appendFailureMarker: string | undefined
let appendFailureCount = 0
let appendObservationAgentId: string | undefined
let appendWriteCount = 0
let transcriptReadCount = 0
let branchGate: { entered: Gate; release: Gate } | undefined
const actualAppendFile = fsPromises.appendFile
const actualReadFile = fsPromises.readFile
const actualGit = await import('../src/utils/git.ts')

type Gate = ReturnType<typeof createGate>
function createGate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

mock.module('fs/promises', () => ({
  ...fsPromises,
  appendFile: async (...args: Parameters<typeof fsPromises.appendFile>) => {
    const [path, data] = args
    if (appendObservationAgentId && String(path).includes(appendObservationAgentId)) {
      appendWriteCount++
    }
    if (
      appendFailureMarker &&
      String(path).includes('/subagents/') &&
      String(data).includes(appendFailureMarker)
    ) {
      appendFailureCount++
      throw Object.assign(new Error(`ENOSPC: forced failure for ${appendFailureMarker}`), { code: 'ENOSPC' })
    }
    return actualAppendFile(...args)
  },
  readFile: async (...args: Parameters<typeof fsPromises.readFile>) => {
    if (String(args[0]).includes('/subagents/') && String(args[0]).endsWith('.jsonl')) {
      transcriptReadCount++
    }
    return actualReadFile(...args)
  },
}))

mock.module('../src/utils/git.ts', () => ({
  ...actualGit,
  getBranch: async () => {
    const gate = branchGate
    if (gate) {
      branchGate = undefined
      gate.entered.release()
      await gate.release.promise
    }
    return actualGit.getBranch()
  },
}))

mock.module('../src/query.ts', () => ({
  query: (params: { messages: Message[] }) => queryHandler(params),
}))

beforeAll(() => {
  Object.assign(globalThis, {
    MACRO: {
      VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
      VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
    },
  })
})

beforeEach(async () => {
  appendFailureMarker = undefined
  appendFailureCount = 0
  appendObservationAgentId = undefined
  appendWriteCount = 0
  transcriptReadCount = 0
  branchGate = undefined
  const home = await mkdtemp(join(tmpdir(), 'wp2-sidechain-resume-'))
  temporaryDirectories.add(home)
  const previous = {
    HOME: process.env.HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    TEST_ENABLE_SESSION_PERSISTENCE: process.env.TEST_ENABLE_SESSION_PERSISTENCE,
  }
  process.env.HOME = home
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
  const { resetStateForTests, setOriginalCwd, setProjectRoot } = await import('../src/bootstrap/state.ts')
  resetStateForTests()
  setOriginalCwd(home)
  setProjectRoot(home)
  const { resetProjectForTesting } = await import('../src/utils/sessionStorage.ts')
  resetProjectForTesting()
  restoreEnvironment = () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

afterEach(async () => {
  appendFailureMarker = undefined
  branchGate?.release.release()
  branchGate = undefined
  const { flushSessionStorage } = await import('../src/utils/sessionStorage.ts')
  await flushSessionStorage().catch(() => {})
  restoreEnvironment?.()
  restoreEnvironment = undefined
  const { resetStateForTests } = await import('../src/bootstrap/state.ts')
  resetStateForTests()
  const { resetProjectForTesting } = await import('../src/utils/sessionStorage.ts')
  resetProjectForTesting()
  for (const directory of temporaryDirectories) await rm(directory, { recursive: true, force: true })
  temporaryDirectories.clear()
})

async function createContext() {
  const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
  const { createFileStateCacheWithSizeLimit } = await import('../src/utils/fileStateCache.ts')
  let appState = getDefaultAppState()
  const setAppState = (updater: (previous: typeof appState) => typeof appState) => {
    appState = updater(appState)
  }
  const context = {
    abortController: new AbortController(),
    getAppState: () => appState,
    setAppState,
    setAppStateForTasks: setAppState,
    readFileState: createFileStateCacheWithSizeLimit(100),
    messages: [],
    options: {
      tools: [], commands: [], debug: false, verbose: false,
      mainLoopModel: 'claude-sonnet-4-6', isNonInteractiveSession: true,
      thinkingConfig: { type: 'disabled' }, mcpClients: [], mcpResources: {},
      agentDefinitions: { activeAgents: [], allAgents: [] },
    },
  } as unknown as ToolUseContext
  return { context, getAppState: () => appState }
}

async function readRawEntries(agentId: string, explicitPath?: string) {
  const { getAgentTranscriptPath } = await import('../src/utils/sessionStorage.ts')
  const { asAgentId } = await import('../src/types/ids.ts')
  const path = explicitPath ?? getAgentTranscriptPath(asAgentId(agentId))
  return (await readFile(path, 'utf8')).split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as {
      uuid: string
      parentUuid?: string | null
      type: string
      message?: { content?: unknown }
    })
}

async function waitForResume(getAppState: () => ReturnType<typeof import('../src/state/AppStateStore.ts').getDefaultAppState>, agentId: string) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const task = getAppState().tasks[agentId]
    if (task?.type === 'local_agent' && ['completed', 'failed', 'killed'].includes(task.status)) {
      expect(task.status).toBe('completed')
      return
    }
    await Bun.sleep(10)
  }
  throw new Error('Timed out waiting for resumed agent')
}

async function runAgentTurn({
  agentId,
  promptMessages,
  forkContextMessages,
  recordMessages,
  recordedParentUuid,
  recordSeedMessages,
  onRecordingStateChange,
}: {
  agentId: string
  promptMessages: Message[]
  forkContextMessages?: Message[]
  recordMessages?: Message[]
  recordedParentUuid?: UUID | null
  recordSeedMessages?: Message[]
  onRecordingStateChange?: (state: {
    parentUuid: UUID | null | undefined
    pendingMessages: Message[]
  }) => void
}) {
  const { context } = await createContext()
  const { GENERAL_PURPOSE_AGENT } = await import('../src/tools/AgentTool/built-in/generalPurposeAgent.ts')
  const { runAgent } = await import('../src/tools/AgentTool/runAgent.ts')
  const { asAgentId } = await import('../src/types/ids.ts')
  for await (const _message of runAgent({
    agentDefinition: GENERAL_PURPOSE_AGENT,
    promptMessages,
    toolUseContext: context,
    canUseTool: (async () => ({ behavior: 'allow' })) as never,
    isAsync: true,
    querySource: 'agent:custom',
    override: { agentId: asAgentId(agentId), abortController: context.abortController },
    availableTools: [],
    forkContextMessages,
    recordMessages,
    recordedParentUuid,
    recordSeedMessages,
    onRecordingStateChange,
  })) {
    // Consume the real initial/streaming persistence lifecycle.
  }
}

describe('WP2-D Task 4 external sidechain resume', () => {
  test('I-2: external resume writes only the new prompt and response with unique raw UUIDs', async () => {
    const agentId = 'wp2-external-resume'
    const { createAssistantMessage, createUserMessage } = await import('../src/utils/messages.ts')
    const {
      flushSessionStorage,
      recordSidechainTranscript,
      writeAgentMetadata,
    } = await import('../src/utils/sessionStorage.ts')
    const { asAgentId } = await import('../src/types/ids.ts')
    const seed = [
      createUserMessage({ content: 'WP2_EXTERNAL_SEED_PROMPT' }),
      createAssistantMessage({ content: 'WP2_EXTERNAL_SEED_RESPONSE' }),
    ]
    await recordSidechainTranscript(seed, agentId)
    await writeAgentMetadata(asAgentId(agentId), { agentType: 'general-purpose' })
    await flushSessionStorage()

    const requests: Message[][] = []
    queryHandler = async function* (params) {
      requests.push([...params.messages])
      yield createAssistantMessage({ content: 'WP2_EXTERNAL_RESUMED_RESPONSE' })
    }
    const { context, getAppState } = await createContext()
    const { resumeAgentBackground } = await import('../src/tools/AgentTool/resumeAgent.ts')
    await resumeAgentBackground({
      agentId,
      prompt: 'WP2_EXTERNAL_NEW_PROMPT',
      toolUseContext: context,
      canUseTool: (async () => ({ behavior: 'allow' })) as never,
    })
    await waitForResume(getAppState, agentId)
    await flushSessionStorage()

    const entries = await readRawEntries(agentId)
    const uuids = new Set(entries.map(entry => entry.uuid))
    expect(uuids.size).toBe(entries.length)
    for (const entry of entries) {
      if (entry.parentUuid) expect(uuids.has(entry.parentUuid)).toBe(true)
    }
    expect(entries).toHaveLength(4)
    expect(JSON.stringify(requests[0])).toContain('WP2_EXTERNAL_SEED_RESPONSE')
    expect(JSON.stringify(requests[0])).toContain('WP2_EXTERNAL_NEW_PROMPT')
  }, 15_000)

  test('I-3: immediate external resume flushes the final queued sidechain write before reading', async () => {
    const agentId = 'wp2-immediate-resume'
    const { createAssistantMessage, createUserMessage } = await import('../src/utils/messages.ts')
    const {
      flushSessionStorage,
      recordSidechainTranscript,
      writeAgentMetadata,
    } = await import('../src/utils/sessionStorage.ts')
    const { asAgentId } = await import('../src/types/ids.ts')
    await writeAgentMetadata(asAgentId(agentId), { agentType: 'general-purpose' })
    await recordSidechainTranscript([
      createUserMessage({ content: 'WP2_IMMEDIATE_SEED_PROMPT' }),
      createAssistantMessage({ content: 'WP2_IMMEDIATE_FINAL_RESPONSE' }),
    ], agentId)

    const requests: Message[][] = []
    queryHandler = async function* (params) {
      requests.push([...params.messages])
      yield createAssistantMessage({ content: 'WP2_IMMEDIATE_RESUMED_RESPONSE' })
    }
    const { context, getAppState } = await createContext()
    const { resumeAgentBackground } = await import('../src/tools/AgentTool/resumeAgent.ts')
    await resumeAgentBackground({
      agentId,
      prompt: 'WP2_IMMEDIATE_NEW_PROMPT',
      toolUseContext: context,
      canUseTool: (async () => ({ behavior: 'allow' })) as never,
    })
    await waitForResume(getAppState, agentId)
    await flushSessionStorage()

    expect(JSON.stringify(requests[0])).toContain('WP2_IMMEDIATE_FINAL_RESPONSE')
    const entries = await readRawEntries(agentId)
    expect(new Set(entries.map(entry => entry.uuid)).size).toBe(entries.length)
    expect(JSON.stringify(entries)).toContain('WP2_IMMEDIATE_RESUMED_RESPONSE')
  }, 15_000)

  test('I-5: external resume uses live mixed-tool filtering and never sends an unresolved call', async () => {
    const agentId = 'wp2-mixed-tool-resume'
    const { createAssistantMessage, createUserMessage } = await import('../src/utils/messages.ts')
    const {
      flushSessionStorage,
      getAgentTranscript,
      recordSidechainTranscript,
      writeAgentMetadata,
    } = await import('../src/utils/sessionStorage.ts')
    const { asAgentId } = await import('../src/types/ids.ts')
    const mixed = createAssistantMessage({
      content: [
        { type: 'tool_use', id: 'wp2-resolved-x', name: 'Read', input: {} },
        { type: 'tool_use', id: 'wp2-unresolved-y', name: 'Bash', input: {} },
      ],
    })
    const resolvedX = createUserMessage({
      content: [{ type: 'tool_result', tool_use_id: 'wp2-resolved-x', content: 'X_DONE' }],
    })
    await recordSidechainTranscript([mixed, resolvedX], agentId)
    await writeAgentMetadata(asAgentId(agentId), { agentType: 'general-purpose' })
    await flushSessionStorage()

    const requests: Message[][] = []
    queryHandler = async function* (params) {
      requests.push([...params.messages])
      yield createAssistantMessage({ content: 'WP2_MIXED_TOOL_RESUMED_RESPONSE' })
    }
    const { context, getAppState } = await createContext()
    const { resumeAgentBackground } = await import('../src/tools/AgentTool/resumeAgent.ts')
    const { filterIncompleteToolCalls } = await import('../src/tools/AgentTool/runAgent.ts')
    await resumeAgentBackground({
      agentId,
      prompt: 'WP2_MIXED_TOOL_NEW_PROMPT',
      toolUseContext: context,
      canUseTool: (async () => ({ behavior: 'allow' })) as never,
    })
    await waitForResume(getAppState, agentId)
    await flushSessionStorage()

    const transcript = await getAgentTranscript(asAgentId(agentId))
    const liveMessages = filterIncompleteToolCalls(transcript!.messages.filter(message => message.uuid !== requests[0]!.at(-1)!.uuid))
    expect(liveMessages.some(message => message.uuid === mixed.uuid)).toBe(false)
    expect(requests[0]!.some(message => message.uuid === mixed.uuid)).toBe(false)
    expect(JSON.stringify(requests[0])).not.toContain('wp2-unresolved-y')
    const entries = await readRawEntries(agentId)
    const uuids = new Set(entries.map(entry => entry.uuid))
    expect(uuids.size).toBe(entries.length)
    for (const entry of entries) {
      if (entry.parentUuid) expect(uuids.has(entry.parentUuid)).toBe(true)
    }
  }, 15_000)

  test('M-2: a durable write failure does not advance the caller-visible tail', async () => {
    const agentId = 'wp2-durable-write-failure'
    const { createAssistantMessage, createUserMessage } = await import('../src/utils/messages.ts')
    const { flushSessionStorage, recordSidechainTranscript } = await import('../src/utils/sessionStorage.ts')
    const seed = createUserMessage({ content: 'WP2_DURABLE_SEED' })
    const failed = createAssistantMessage({ content: 'WP2_FAIL_ONCE' })
    const next = createAssistantMessage({ content: 'WP2_AFTER_WRITE_FAILURE' })
    const durableTail = await recordSidechainTranscript([seed], agentId)
    await flushSessionStorage()

    appendFailureMarker = 'WP2_FAIL_ONCE'
    let writeError: unknown
    try {
      await recordSidechainTranscript([failed], agentId, durableTail)
    } catch (error) {
      writeError = error
    }
    await flushSessionStorage().catch(() => {})
    appendFailureMarker = undefined
    expect(writeError).toMatchObject({ code: 'ENOSPC' })
    expect(appendFailureCount).toBeGreaterThan(0)

    await recordSidechainTranscript([next], agentId, durableTail)
    await flushSessionStorage()
    const entries = await readRawEntries(agentId)
    const uuids = new Set(entries.map(entry => entry.uuid))
    expect(uuids.size).toBe(entries.length)
    expect(entries.some(entry => entry.uuid === failed.uuid)).toBe(false)
    expect(entries.find(entry => entry.uuid === next.uuid)?.parentUuid).toBe(seed.uuid)
    for (const entry of entries) {
      if (entry.parentUuid) expect(uuids.has(entry.parentUuid)).toBe(true)
    }
  }, 15_000)

  test('M-3: an initial recording failure aborts before the model can create a branch', async () => {
    const agentId = 'wp2-initial-record-failure'
    const { createAssistantMessage, createUserMessage } = await import('../src/utils/messages.ts')
    const { flushSessionStorage, recordSidechainTranscript } = await import('../src/utils/sessionStorage.ts')
    const seed = createAssistantMessage({ content: 'WP2_INITIAL_OLD_TAIL' })
    const prompt = createUserMessage({ content: 'WP2_INITIAL_FAILS' })
    const response = createAssistantMessage({ content: 'WP2_INITIAL_NEVER_QUERIED' })
    await recordSidechainTranscript([seed], agentId)
    await flushSessionStorage()

    let queryCalls = 0
    queryHandler = async function* () {
      queryCalls++
      yield response
    }
    appendFailureMarker = 'WP2_INITIAL_FAILS'
    let writeError: unknown
    try {
      await runAgentTurn({ agentId, promptMessages: [seed, prompt] })
    } catch (error) {
      writeError = error
    }
    appendFailureMarker = undefined
    await flushSessionStorage().catch(() => {})

    expect(writeError).toMatchObject({ code: 'ENOSPC' })
    expect(queryCalls).toBe(0)
    const entries = await readRawEntries(agentId)
    expect(entries.some(entry => entry.uuid === prompt.uuid)).toBe(false)
    expect(entries.some(entry => entry.uuid === response.uuid)).toBe(false)
  }, 15_000)

  test('M-4: the next turn replays a failed interval in original order without losing its parent', async () => {
    const agentId = 'wp2-interleaved-known-new'
    const { createAssistantMessage, createUserMessage } = await import('../src/utils/messages.ts')
    const storage = await import('../src/utils/sessionStorage.ts')
    const seed = createUserMessage({ content: 'WP2_INTERLEAVED_SEED' })
    const olderUnknown = createAssistantMessage({
      content: [{ type: 'tool_use', id: 'wp2-replayed-tool', name: 'Read', input: {} }],
    })
    const newerUnknown = createUserMessage({
      content: [{ type: 'tool_result', tool_use_id: 'wp2-replayed-tool', content: 'WP2_REPLAYED_RESULT' }],
    })
    Object.assign(newerUnknown, { sourceToolAssistantUUID: olderUnknown.uuid })
    const newestResponse = createAssistantMessage({ content: 'WP2_INTERLEAVED_NEWEST_RESPONSE' })

    queryHandler = async function* () { yield olderUnknown }
    appendFailureMarker = 'wp2-replayed-tool'
    await runAgentTurn({ agentId, promptMessages: [seed] })
    appendFailureMarker = undefined
    await storage.flushSessionStorage().catch(() => {})
    expect((await readRawEntries(agentId)).map(entry => entry.uuid)).toEqual([seed.uuid])

    queryHandler = async function* () { yield newestResponse }
    await runAgentTurn({
      agentId,
      promptMessages: [newerUnknown],
      forkContextMessages: [seed, olderUnknown],
      recordMessages: [olderUnknown, newerUnknown],
      recordedParentUuid: seed.uuid,
    })
    await storage.flushSessionStorage()

    const entries = await readRawEntries(agentId)
    expect(entries.map(entry => entry.uuid)).toEqual([
      seed.uuid, olderUnknown.uuid, newerUnknown.uuid, newestResponse.uuid,
    ])
    expect(entries.find(entry => entry.uuid === newerUnknown.uuid)?.parentUuid).toBe(olderUnknown.uuid)
    const transcript = await storage.getAgentTranscript((await import('../src/types/ids.ts')).asAgentId(agentId))
    expect(transcript?.messages.map(message => message.uuid)).toEqual([
      seed.uuid, olderUnknown.uuid, newerUnknown.uuid, newestResponse.uuid,
    ])
  }, 15_000)

  test('M-5: compaction starts a new boundary without duplicating retained history', async () => {
    const agentId = 'wp2-compact-index-pruning'
    const {
      createAssistantMessage,
      createCompactBoundaryMessage,
      createUserMessage,
    } = await import('../src/utils/messages.ts')
    const storage = await import('../src/utils/sessionStorage.ts')
    const durableTail = await storage.recordSidechainTranscript([
      createUserMessage({ content: 'WP2_PRUNE_OLD_PROMPT' }),
      createAssistantMessage({ content: 'WP2_PRUNE_OLD_RESPONSE' }),
    ], agentId)
    const boundary = createCompactBoundaryMessage('auto', 2)
    const summary = createUserMessage({ content: 'WP2_PRUNE_COMPACT_SUMMARY' })
    const newPrompt = createUserMessage({ content: 'WP2_PRUNE_NEW_PROMPT' })
    await storage.recordSidechainTranscript([boundary, summary, newPrompt], agentId, durableTail)
    await storage.flushSessionStorage()

    const entries = await readRawEntries(agentId)
    expect(new Set(entries.map(entry => entry.uuid)).size).toBe(entries.length)
    expect(entries.find(entry => entry.uuid === boundary.uuid)?.parentUuid).toBeNull()
    expect(entries.find(entry => entry.uuid === summary.uuid)?.parentUuid).toBe(boundary.uuid)
    expect(entries.find(entry => entry.uuid === newPrompt.uuid)?.parentUuid).toBe(summary.uuid)
  }, 15_000)

  test('M-6: teammate turns use their durable tail instead of reparsing the JSONL', async () => {
    const agentId = 'wp2-teammate-no-turn-reparse'
    const { createAssistantMessage, createUserMessage } = await import('../src/utils/messages.ts')
    const seed = createUserMessage({ content: 'WP2_TURN_ONE_PROMPT' })
    const firstResponse = createAssistantMessage({ content: 'WP2_TURN_ONE_RESPONSE' })
    const secondPrompt = createUserMessage({ content: 'WP2_TURN_TWO_PROMPT' })
    const progress = {
      ...createUserMessage({ content: 'WP2_NON_DURABLE_PROGRESS' }),
      type: 'progress', data: { type: 'test_progress' },
      toolUseID: 'wp2-progress-tool', parentToolUseID: 'wp2-progress-tool',
    } as unknown as Message
    const secondResponse = createAssistantMessage({ content: 'WP2_TURN_TWO_RESPONSE' })
    queryHandler = async function* () { yield firstResponse }
    await runAgentTurn({ agentId, promptMessages: [seed] })
    queryHandler = async function* () { yield secondResponse }
    await runAgentTurn({
      agentId,
      promptMessages: [secondPrompt],
      forkContextMessages: [seed, firstResponse, progress],
      recordMessages: [secondPrompt],
      recordedParentUuid: firstResponse.uuid,
    })
    expect(transcriptReadCount).toBe(0)
    expect((await readRawEntries(agentId)).map(entry => entry.uuid)).toEqual([
      seed.uuid, firstResponse.uuid, secondPrompt.uuid, secondResponse.uuid,
    ])
  }, 15_000)

  test('M-7: a non-runAgent producer leaves no global UUID cache behind', async () => {
    const agentId = 'wp2-producer-cache-lifecycle'
    const { createUserMessage } = await import('../src/utils/messages.ts')
    const storage = await import('../src/utils/sessionStorage.ts')
    await storage.recordSidechainTranscript([
      createUserMessage({ content: 'WP2_PRODUCER_WITHOUT_CACHE' }),
    ], agentId)
    const legacy = storage as unknown as {
      getSidechainTranscriptCacheSizeForTesting?: (agent: string) => number | undefined
    }
    expect(legacy.getSidechainTranscriptCacheSizeForTesting?.(agentId)).toBeUndefined()
  }, 15_000)

  test('I-10: an unlogged streaming attachment never becomes the next durable parent', async () => {
    const agentId = 'wp2-unlogged-attachment-tail'
    const { createAttachmentMessage } = await import('../src/utils/attachments.ts')
    const { createAssistantMessage, createUserMessage } = await import('../src/utils/messages.ts')
    const seed = createUserMessage({ content: 'WP2_ATTACHMENT_SEED' })
    const firstResponse = createAssistantMessage({ content: 'WP2_ATTACHMENT_FIRST_RESPONSE' })
    const attachment = createAttachmentMessage({
      type: 'hook_stopped_continuation', message: 'WP2_UNLOGGED_STOP_ATTACHMENT',
      hookName: 'Stop', toolUseID: 'wp2-stop-attachment', hookEvent: 'Stop',
    })
    const secondPrompt = createUserMessage({ content: 'WP2_ATTACHMENT_SECOND_PROMPT' })
    const secondResponse = createAssistantMessage({ content: 'WP2_ATTACHMENT_SECOND_RESPONSE' })
    let durableParent: UUID | null | undefined
    queryHandler = async function* () {
      yield firstResponse
      yield attachment
    }
    await runAgentTurn({
      agentId, promptMessages: [seed],
      onRecordingStateChange: state => { durableParent = state.parentUuid },
    })
    expect(durableParent).toBe(firstResponse.uuid)

    queryHandler = async function* () { yield secondResponse }
    await runAgentTurn({
      agentId,
      promptMessages: [secondPrompt],
      forkContextMessages: [seed, firstResponse, attachment],
      recordMessages: [secondPrompt],
      recordedParentUuid: durableParent,
    })
    const entries = await readRawEntries(agentId)
    expect(entries.map(entry => entry.uuid)).toEqual([
      seed.uuid, firstResponse.uuid, secondPrompt.uuid, secondResponse.uuid,
    ])
    expect(entries.find(entry => entry.uuid === secondPrompt.uuid)?.parentUuid).toBe(firstResponse.uuid)
  }, 15_000)

  test('I-11: filtered and merged external resume context keeps the raw disk tail', async () => {
    const agentId = 'wp2-filtered-resume-tail'
    const { createAssistantMessage, createUserMessage } = await import('../src/utils/messages.ts')
    const storage = await import('../src/utils/sessionStorage.ts')
    const { asAgentId } = await import('../src/types/ids.ts')
    const first = createUserMessage({ content: 'WP2_FILTER_FIRST' })
    const whitespace = createAssistantMessage({ content: '   ' })
    const rawTail = createUserMessage({ content: 'WP2_FILTER_RAW_TAIL' })
    await storage.recordSidechainTranscript([first, whitespace, rawTail], agentId)
    await storage.writeAgentMetadata(asAgentId(agentId), { agentType: 'general-purpose' })
    await storage.flushSessionStorage()

    queryHandler = async function* () {
      yield createAssistantMessage({ content: 'WP2_FILTER_RESUMED_RESPONSE' })
    }
    const { context, getAppState } = await createContext()
    const { resumeAgentBackground } = await import('../src/tools/AgentTool/resumeAgent.ts')
    await resumeAgentBackground({
      agentId, prompt: 'WP2_FILTER_NEW_PROMPT', toolUseContext: context,
      canUseTool: (async () => ({ behavior: 'allow' })) as never,
    })
    await waitForResume(getAppState, agentId)
    await storage.flushSessionStorage()

    const entries = await readRawEntries(agentId)
    const newPrompt = entries.find(entry => JSON.stringify(entry).includes('WP2_FILTER_NEW_PROMPT'))
    expect(newPrompt?.parentUuid).toBe(rawTail.uuid)
    expect(entries).toHaveLength(5)
    const transcript = await storage.getAgentTranscript(asAgentId(agentId))
    expect(transcript?.messages.map(message => message.uuid)).toEqual([
      first.uuid, whitespace.uuid, rawTail.uuid, newPrompt!.uuid,
      entries.at(-1)!.uuid,
    ])
  }, 15_000)

  test('I-12: foreground-to-background handoff records only the pending event', async () => {
    const agentId = 'wp2-foreground-background-handoff'
    const { createAssistantMessage, createUserMessage } = await import('../src/utils/messages.ts')
    const prompt = createUserMessage({ content: 'WP2_HANDOFF_PROMPT' })
    const foregroundResponse = createAssistantMessage({ content: 'WP2_FOREGROUND_RESPONSE' })
    const backgroundResponse = createAssistantMessage({ content: 'WP2_BACKGROUND_RESPONSE' })
    queryHandler = async function* () { yield foregroundResponse }
    await runAgentTurn({ agentId, promptMessages: [prompt] })

    queryHandler = async function* () { yield backgroundResponse }
    await runAgentTurn({
      agentId,
      promptMessages: [prompt],
      recordMessages: [],
      recordedParentUuid: foregroundResponse.uuid,
      recordSeedMessages: [prompt, foregroundResponse],
    })
    const entries = await readRawEntries(agentId)
    expect(entries.map(entry => entry.uuid)).toEqual([
      prompt.uuid, foregroundResponse.uuid, backgroundResponse.uuid,
    ])
    expect(entries.at(-1)?.parentUuid).toBe(foregroundResponse.uuid)
  }, 15_000)

  test('I-13: background main-session reseeds retained context after clear', async () => {
    const { createAssistantMessage, createUserMessage } = await import('../src/utils/messages.ts')
    const storage = await import('../src/utils/sessionStorage.ts')
    const { asAgentId } = await import('../src/types/ids.ts')
    const { asSystemPrompt } = await import('../src/utils/systemPromptType.ts')
    const { context, getAppState } = await createContext()
    const seed = createUserMessage({ content: 'WP2_BG_CLEAR_SEED' })
    const event = createAssistantMessage({ content: 'WP2_BG_CLEAR_EVENT' })
    const queryEntered = createGate()
    const releaseQuery = createGate()
    queryHandler = async function* () {
      queryEntered.release()
      await releaseQuery.promise
      yield event
    }
    const { startBackgroundSession } = await import('../src/tasks/LocalMainSessionTask.ts')
    const taskId = startBackgroundSession({
      messages: [seed],
      queryParams: {
        systemPrompt: asSystemPrompt([]), userContext: {}, systemContext: {},
        toolUseContext: context, canUseTool: (async () => ({ behavior: 'allow' })) as never,
        querySource: 'agent:custom',
      } as never,
      description: 'WP2 background clear', setAppState: context.setAppState,
    })
    const oldPath = storage.getAgentTranscriptPath(asAgentId(taskId))
    await queryEntered.promise
    const { regenerateSessionId } = await import('../src/bootstrap/state.ts')
    regenerateSessionId({ setCurrentAsParent: true })
    await storage.resetSessionFilePointer()
    const newPath = storage.getAgentTranscriptPath(asAgentId(taskId))
    releaseQuery.release()
    await waitForResume(getAppState, taskId)
    await storage.flushSessionStorage()

    expect((await readRawEntries(taskId, oldPath)).map(entry => entry.uuid)).toEqual([seed.uuid])
    expect((await readRawEntries(taskId, newPath)).map(entry => entry.uuid)).toEqual([
      seed.uuid, event.uuid,
    ])
  }, 15_000)

  test('I-13: forkedAgent reseeds retained context after clear', async () => {
    const { createAssistantMessage, createUserMessage } = await import('../src/utils/messages.ts')
    const storage = await import('../src/utils/sessionStorage.ts')
    const { asAgentId } = await import('../src/types/ids.ts')
    const { asSystemPrompt } = await import('../src/utils/systemPromptType.ts')
    const { context } = await createContext()
    const seed = createUserMessage({ content: 'WP2_FORK_CLEAR_SEED' })
    const prompt = createUserMessage({ content: 'WP2_FORK_CLEAR_PROMPT' })
    const event = createAssistantMessage({ content: 'WP2_FORK_CLEAR_EVENT' })
    const queryEntered = createGate()
    const releaseQuery = createGate()
    queryHandler = async function* () {
      queryEntered.release()
      await releaseQuery.promise
      yield event
    }
    const { runForkedAgent } = await import('../src/utils/forkedAgent.ts')
    const running = runForkedAgent({
      promptMessages: [prompt],
      cacheSafeParams: {
        systemPrompt: asSystemPrompt([]), userContext: {}, systemContext: {},
        toolUseContext: context, forkContextMessages: [seed],
      },
      canUseTool: (async () => ({ behavior: 'allow' })) as never,
      querySource: 'session_memory', forkLabel: 'fork-clear',
    })
    await queryEntered.promise
    const { regenerateSessionId } = await import('../src/bootstrap/state.ts')
    regenerateSessionId({ setCurrentAsParent: true })
    await storage.resetSessionFilePointer()
    releaseQuery.release()
    await running
    await storage.flushSessionStorage()

    const directory = dirname(storage.getAgentTranscriptPath(asAgentId('placeholder')))
    const filename = (await readdir(directory)).find(name =>
      name.startsWith('agent-afork-clear-') && name.endsWith('.jsonl'),
    )
    expect(filename).toBeDefined()
    const entries = await readRawEntries('fork-clear', join(directory, filename!))
    expect(entries.map(entry => entry.uuid)).toEqual([seed.uuid, prompt.uuid, event.uuid])
  }, 15_000)

  test('I-14: concurrent external resumes are single-flight and share one recovered chain', async () => {
    const agentId = 'wp2-concurrent-external-resume'
    const { createAssistantMessage, createUserMessage } = await import('../src/utils/messages.ts')
    const storage = await import('../src/utils/sessionStorage.ts')
    const { asAgentId } = await import('../src/types/ids.ts')
    const seed = createUserMessage({ content: 'WP2_CONCURRENT_RESUME_SEED' })
    await storage.recordSidechainTranscript([seed], agentId)
    await storage.writeAgentMetadata(asAgentId(agentId), { agentType: 'general-purpose' })
    await storage.flushSessionStorage()

    const prompts: string[] = []
    queryHandler = async function* (params) {
      const prompt = params.messages.at(-1)
      const text = prompt?.type === 'user' ? String(prompt.message.content) : ''
      prompts.push(text)
      yield createAssistantMessage({ content: `RESPONSE_TO_${text}` })
    }
    const { context, getAppState } = await createContext()
    const { resumeAgentBackground } = await import('../src/tools/AgentTool/resumeAgent.ts')
    await Promise.all([
      resumeAgentBackground({
        agentId, prompt: 'WP2_CONCURRENT_PROMPT_ONE', toolUseContext: context,
        canUseTool: (async () => ({ behavior: 'allow' })) as never,
      }),
      resumeAgentBackground({
        agentId, prompt: 'WP2_CONCURRENT_PROMPT_TWO', toolUseContext: context,
        canUseTool: (async () => ({ behavior: 'allow' })) as never,
      }),
    ])
    await waitForResume(getAppState, agentId)
    await storage.flushSessionStorage()

    const entries = await readRawEntries(agentId)
    expect(prompts).toEqual(['WP2_CONCURRENT_PROMPT_ONE', 'WP2_CONCURRENT_PROMPT_TWO'])
    expect(entries).toHaveLength(5)
    const uuids = new Set(entries.map(entry => entry.uuid))
    for (const entry of entries) {
      if (entry.parentUuid) expect(uuids.has(entry.parentUuid)).toBe(true)
    }
    const transcript = await storage.getAgentTranscript(asAgentId(agentId))
    expect(transcript?.messages).toHaveLength(5)
    expect(JSON.stringify(transcript?.messages)).toContain('WP2_CONCURRENT_PROMPT_ONE')
    expect(JSON.stringify(transcript?.messages)).toContain('WP2_CONCURRENT_PROMPT_TWO')
  }, 15_000)

  test('M-8: flush performs a stable drain after a tracked main-session write queues more data', async () => {
    const { createUserMessage } = await import('../src/utils/messages.ts')
    const storage = await import('../src/utils/sessionStorage.ts')
    const message = createUserMessage({ content: 'WP2_FLUSH_STABLE_DRAIN' })
    const gate = { entered: createGate(), release: createGate() }
    branchGate = gate
    const writing = storage.recordTranscript([message])
    await gate.entered.promise
    const flushed = storage.flushSessionStorage()
    gate.release.release()
    await writing
    await flushed

    const content = await readFile(storage.getTranscriptPath(), 'utf8')
    expect(content).toContain(message.uuid)
    expect(content).toContain('WP2_FLUSH_STABLE_DRAIN')
  }, 15_000)

  test('I-7: a session switch during recording cannot retarget the write or its parent', async () => {
    const agentId = 'wp2-write-during-clear'
    const { createAssistantMessage, createUserMessage } = await import('../src/utils/messages.ts')
    const storage = await import('../src/utils/sessionStorage.ts')
    const { asAgentId } = await import('../src/types/ids.ts')
    const seed = createUserMessage({ content: 'WP2_CLEAR_OLD_SESSION_SEED' })
    const prompt = createAssistantMessage({ content: 'WP2_CLEAR_IN_FLIGHT_WRITE' })
    await storage.recordSidechainTranscript([seed], agentId)
    const oldPath = storage.getAgentTranscriptPath(asAgentId(agentId))

    const gate = { entered: createGate(), release: createGate() }
    branchGate = gate
    const writing = storage.recordSidechainTranscript([prompt], agentId)
    await gate.entered.promise
    const { getSessionId, regenerateSessionId } = await import('../src/bootstrap/state.ts')
    const oldSessionId = getSessionId()
    regenerateSessionId({ setCurrentAsParent: true })
    await storage.resetSessionFilePointer()
    expect(getSessionId()).not.toBe(oldSessionId)
    const newPath = storage.getAgentTranscriptPath(asAgentId(agentId))
    gate.release.release()
    await writing

    const oldEntries = await readRawEntries(agentId, oldPath)
    expect(oldEntries.map(entry => entry.uuid)).toEqual([seed.uuid, prompt.uuid])
    expect(oldEntries[1]?.parentUuid).toBe(seed.uuid)
    const newEntries = await readRawEntries(agentId, newPath).catch(() => [])
    expect(newEntries.some(entry => entry.uuid === prompt.uuid)).toBe(false)
  }, 15_000)

  test('I-8: five hundred retained messages use one immediate durable batch', async () => {
    const agentId = 'wp2-batched-initial-context'
    const { createUserMessage } = await import('../src/utils/messages.ts')
    const storage = await import('../src/utils/sessionStorage.ts')
    const messages = Array.from({ length: 500 }, (_, index) =>
      createUserMessage({ content: `WP2_BATCH_CONTEXT_${index}` }),
    )
    const { asAgentId } = await import('../src/types/ids.ts')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(dirname(storage.getAgentTranscriptPath(asAgentId(agentId))), { recursive: true })
    const originalSetTimeout = globalThis.setTimeout
    let timerSchedules = 0
    let timerFires = 0
    globalThis.setTimeout = ((handler: (...args: unknown[]) => void, timeout?: number, ...args: unknown[]) => {
      if (timeout === 100) {
        timerSchedules++
        return originalSetTimeout(() => {
          timerFires++
          handler(...args)
        }, 0)
      }
      return originalSetTimeout(handler, timeout, ...args)
    }) as typeof setTimeout
    appendObservationAgentId = agentId
    appendWriteCount = 0
    try {
      await storage.recordSidechainTranscript(messages, agentId)
      expect(appendWriteCount).toBe(1)
      expect(timerSchedules).toBeLessThanOrEqual(1)
      expect(timerFires).toBe(0)
    } finally {
      globalThis.setTimeout = originalSetTimeout
      appendObservationAgentId = undefined
    }
    expect(await readRawEntries(agentId)).toHaveLength(500)
  }, 15_000)

  test('I-9: flush covers a writer already waiting for the sidechain lock', async () => {
    const agentId = 'wp2-flush-lock-waiter'
    const { createAssistantMessage } = await import('../src/utils/messages.ts')
    const storage = await import('../src/utils/sessionStorage.ts')
    const first = createAssistantMessage({ content: 'WP2_LOCK_HOLDER' })
    const second = createAssistantMessage({ content: 'WP2_LOCK_WAITER' })
    const gate = { entered: createGate(), release: createGate() }
    branchGate = gate
    const firstWrite = storage.recordSidechainTranscript([first], agentId)
    await gate.entered.promise
    const secondWrite = storage.recordSidechainTranscript([second], agentId)
    const flushed = storage.flushSessionStorage()
    gate.release.release()
    await flushed
    try {
      const entries = await readRawEntries(agentId)
      expect(entries.map(entry => entry.uuid)).toEqual([first.uuid, second.uuid])
    } finally {
      await Promise.all([firstWrite, secondWrite])
    }
  }, 15_000)
})
