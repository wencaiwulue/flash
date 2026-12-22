import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as fsPromises from 'node:fs/promises'
import type { ToolUseContext } from '../src/Tool.ts'
import type { Message } from '../src/types/message.ts'

const temporaryDirectories = new Set<string>()
let restoreEnvironment: (() => void) | undefined
let queryHandler: (params: { messages: Message[] }) => AsyncGenerator<Message, void>
let appendFailureMarker: string | undefined
let appendFailureCount = 0
const actualAppendFile = fsPromises.appendFile

mock.module('fs/promises', () => ({
  ...fsPromises,
  appendFile: async (...args: Parameters<typeof fsPromises.appendFile>) => {
    const [path, data] = args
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

async function readRawEntries(agentId: string) {
  const { getAgentTranscriptPath } = await import('../src/utils/sessionStorage.ts')
  const { asAgentId } = await import('../src/types/ids.ts')
  const path = getAgentTranscriptPath(asAgentId(agentId))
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

  test('M-2: a durable write failure leaves the failed UUID retryable and the tail recoverable', async () => {
    const agentId = 'wp2-durable-write-failure'
    const { createAssistantMessage, createUserMessage } = await import('../src/utils/messages.ts')
    const { flushSessionStorage, recordSidechainTranscript } = await import('../src/utils/sessionStorage.ts')
    const seed = createUserMessage({ content: 'WP2_DURABLE_SEED' })
    const failed = createAssistantMessage({ content: 'WP2_FAIL_ONCE' })
    const next = createAssistantMessage({ content: 'WP2_AFTER_WRITE_FAILURE' })
    await recordSidechainTranscript([seed], agentId)
    await flushSessionStorage()

    appendFailureMarker = 'WP2_FAIL_ONCE'
    let writeError: unknown
    try {
      await recordSidechainTranscript([failed], agentId)
    } catch (error) {
      writeError = error
    }
    await flushSessionStorage().catch(() => {})
    appendFailureMarker = undefined
    expect(writeError).toMatchObject({ code: 'ENOSPC' })
    expect(appendFailureCount).toBeGreaterThan(0)

    await recordSidechainTranscript([seed, failed, next], agentId)
    await flushSessionStorage()
    const entries = await readRawEntries(agentId)
    const uuids = new Set(entries.map(entry => entry.uuid))
    expect(uuids.size).toBe(entries.length)
    expect(entries.filter(entry => entry.uuid === failed.uuid)).toHaveLength(1)
    expect(entries.find(entry => entry.uuid === next.uuid)?.parentUuid).toBe(failed.uuid)
    for (const entry of entries) {
      if (entry.parentUuid) expect(uuids.has(entry.parentUuid)).toBe(true)
    }
  }, 15_000)

  test('M-3: an initial recording failure keeps the old durable parent for the next assistant', async () => {
    const agentId = 'wp2-initial-record-failure'
    const { createAssistantMessage, createUserMessage } = await import('../src/utils/messages.ts')
    const { flushSessionStorage, recordSidechainTranscript } = await import('../src/utils/sessionStorage.ts')
    const seed = createAssistantMessage({ content: 'WP2_INITIAL_OLD_TAIL' })
    const prompt = createUserMessage({ content: 'WP2_INITIAL_FAILS' })
    const response = createAssistantMessage({ content: 'WP2_INITIAL_RECOVERED_RESPONSE' })
    await recordSidechainTranscript([seed], agentId)
    await flushSessionStorage()

    queryHandler = async function* () {
      yield response
    }
    appendFailureMarker = 'WP2_INITIAL_FAILS'
    const { context } = await createContext()
    const { GENERAL_PURPOSE_AGENT } = await import('../src/tools/AgentTool/built-in/generalPurposeAgent.ts')
    const { runAgent } = await import('../src/tools/AgentTool/runAgent.ts')
    const { asAgentId } = await import('../src/types/ids.ts')
    for await (const _message of runAgent({
      agentDefinition: GENERAL_PURPOSE_AGENT,
      promptMessages: [seed, prompt],
      toolUseContext: context,
      canUseTool: (async () => ({ behavior: 'allow' })) as never,
      isAsync: true,
      querySource: 'agent:custom',
      override: { agentId: asAgentId(agentId), abortController: context.abortController },
      availableTools: [],
    })) {
      // Consume the real runAgent write/query lifecycle.
    }
    appendFailureMarker = undefined
    await flushSessionStorage().catch(() => {})

    let entries = await readRawEntries(agentId)
    expect(entries.find(entry => entry.uuid === response.uuid)?.parentUuid).toBe(seed.uuid)
    expect(entries.some(entry => entry.uuid === prompt.uuid)).toBe(false)

    await recordSidechainTranscript([seed, prompt, response], agentId)
    await flushSessionStorage()
    entries = await readRawEntries(agentId)
    const uuids = new Set(entries.map(entry => entry.uuid))
    expect(uuids.size).toBe(entries.length)
    expect(entries.filter(entry => entry.uuid === prompt.uuid)).toHaveLength(1)
    for (const entry of entries) {
      if (entry.parentUuid) expect(uuids.has(entry.parentUuid)).toBe(true)
    }
  }, 15_000)

  test('M-4: known/new interleaving records an older unknown message without duplicating known UUIDs', async () => {
    const agentId = 'wp2-interleaved-known-new'
    const { createAssistantMessage, createUserMessage } = await import('../src/utils/messages.ts')
    const storage = await import('../src/utils/sessionStorage.ts')
    const known = createAssistantMessage({ content: 'WP2_INTERLEAVED_KNOWN' })
    const olderUnknown = createUserMessage({ content: 'WP2_INTERLEAVED_OLDER_UNKNOWN' })
    const newerUnknown = createAssistantMessage({ content: 'WP2_INTERLEAVED_NEWER_UNKNOWN' })
    await storage.recordSidechainTranscript([known], agentId)
    await storage.flushSessionStorage()

    const legacy = storage as unknown as {
      createSidechainTranscriptState?: (messages: Message[]) => { knownUuids: Set<string>; tailUuid: string | null }
    }
    const legacyState = legacy.createSidechainTranscriptState?.([known])
    const record = storage.recordSidechainTranscript as unknown as (
      messages: Message[], agent: string, parent: null,
      state?: { knownUuids: Set<string>; tailUuid: string | null },
    ) => Promise<string | null>
    await record([olderUnknown, known, newerUnknown], agentId, null, legacyState)
    await storage.flushSessionStorage()

    const entries = await readRawEntries(agentId)
    const uuids = new Set(entries.map(entry => entry.uuid))
    expect(entries.some(entry => entry.uuid === olderUnknown.uuid)).toBe(true)
    expect(entries.some(entry => entry.uuid === newerUnknown.uuid)).toBe(true)
    expect(uuids.size).toBe(entries.length)
    for (const entry of entries) {
      if (entry.parentUuid) expect(uuids.has(entry.parentUuid)).toBe(true)
    }
  }, 15_000)

  test('M-5: compaction retains only the post-compact durable UUID index', async () => {
    const agentId = 'wp2-compact-index-pruning'
    const {
      createAssistantMessage,
      createCompactBoundaryMessage,
      createUserMessage,
    } = await import('../src/utils/messages.ts')
    const storage = await import('../src/utils/sessionStorage.ts')
    const legacy = storage as unknown as {
      createSidechainTranscriptState?: (messages?: Message[]) => { knownUuids: Set<string>; tailUuid: string | null }
      getSidechainTranscriptCacheSizeForTesting?: (agent: string) => number | undefined
    }
    const legacyState = legacy.createSidechainTranscriptState?.()
    const record = storage.recordSidechainTranscript as unknown as (
      messages: Message[], agent: string, parent: null,
      state?: { knownUuids: Set<string>; tailUuid: string | null },
    ) => Promise<string | null>
    await record([
      createUserMessage({ content: 'WP2_PRUNE_OLD_PROMPT' }),
      createAssistantMessage({ content: 'WP2_PRUNE_OLD_RESPONSE' }),
    ], agentId, null, legacyState)
    const boundary = createCompactBoundaryMessage('auto', 2)
    const summary = createUserMessage({ content: 'WP2_PRUNE_COMPACT_SUMMARY' })
    await record([boundary, summary], agentId, null, legacyState)
    await record([
      boundary,
      summary,
      createUserMessage({ content: 'WP2_PRUNE_NEW_PROMPT' }),
    ], agentId, null, legacyState)
    await storage.flushSessionStorage()

    const retainedSize = legacyState
      ? legacyState.knownUuids.size
      : legacy.getSidechainTranscriptCacheSizeForTesting?.(agentId)
    expect(retainedSize).toBe(3)
    const entries = await readRawEntries(agentId)
    expect(new Set(entries.map(entry => entry.uuid)).size).toBe(entries.length)
  }, 15_000)
})
