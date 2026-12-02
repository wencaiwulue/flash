import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test'
import { randomUUID } from 'crypto'
import { mkdir, mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  getSessionId,
  resetStateForTests,
  switchSession,
} from '../src/bootstrap/state.ts'
import { StructuredIO } from '../src/cli/structuredIO.ts'
import { ContextCollapseSession } from '../src/services/contextCollapse/index.ts'
import { getDefaultAppState } from '../src/state/AppStateStore.ts'
import type { SessionId } from '../src/types/ids.ts'
import type { ContextCollapseCommitEntry } from '../src/types/logs.ts'
import { createUserMessage } from '../src/utils/messages.ts'
import { createFileStateCacheWithSizeLimit } from '../src/utils/fileStateCache.ts'

const actualRecovery = await import('../src/utils/conversationRecovery.ts')
const actualQueryEngine = await import('../src/QueryEngine.ts')
const actualSessionStorage = await import('../src/utils/sessionStorage.ts')
const actualGracefulShutdown = await import('../src/utils/gracefulShutdown.ts')
const actualCoordinatorMode = await import('../src/coordinator/coordinatorMode.ts')
const actualContextCommand = await import(
  '../src/commands/context/context-noninteractive.ts'
)
const collectContextDataCalls: any[] = []
const loadConversationForResume = mock(async () => undefined as any)
const askCalls: any[] = []
const askSessions: ContextCollapseSession[] = []

mock.module('../src/commands/context/context-noninteractive.js', () => ({
  ...actualContextCommand,
  collectContextData: mock(async (input: any) => {
    collectContextDataCalls.push(input)
    return {}
  }),
}))

mock.module('../src/utils/conversationRecovery.ts', () => ({
  ...actualRecovery,
  loadConversationForResume,
}))
mock.module('../src/utils/gracefulShutdown.ts', () => ({
  ...actualGracefulShutdown,
  gracefulShutdown: mock(async () => {}),
  gracefulShutdownSync: mock((code: number) => {
    throw new Error(`Unexpected graceful shutdown: ${code}`)
  }),
}))
mock.module('../src/coordinator/coordinatorMode.ts', () => ({
  ...actualCoordinatorMode,
  matchSessionMode: mock(() => undefined),
  isCoordinatorMode: mock(() => false),
}))
mock.module('../src/utils/sessionStorage.ts', () => ({
  ...actualSessionStorage,
  resetSessionFilePointer: mock(async () => {}),
  restoreSessionMetadata: mock(() => {}),
  saveMode: mock(() => {}),
}))
mock.module('../src/QueryEngine.ts', () => ({
  ...actualQueryEngine,
  async *ask(options: any) {
    askCalls.push(options)
    const session =
      options.contextCollapseSession ?? new ContextCollapseSession()
    if (!options.contextCollapseSession && options.contextCollapseRestore) {
      session.restoreFromEntries(
        options.contextCollapseRestore.commits,
        options.contextCollapseRestore.snapshot,
        { sessionId: options.contextCollapseRestore.sessionId },
      )
    }
    askSessions.push(session)
    if (askCalls.length === 1) {
      session.state.nextId = 9
      session.state.armed = true
    }
    options.setContextCollapseSession?.(session)
    options.setReadFileCache(options.getReadFileCache())
    yield {
      type: 'result',
      subtype: 'success',
      is_error: false,
      duration_ms: 0,
      duration_api_ms: 0,
      num_turns: 1,
      result: 'offline result',
      session_id: getSessionId(),
      total_cost_usd: 0,
      usage: {},
      modelUsage: {},
      permission_denials: [],
      uuid: randomUUID(),
    }
  },
}))

let printApi: any
let tempDir: string
let projectDir: string
let freshSessionId: SessionId

function commit(sessionId: string): ContextCollapseCommitEntry {
  return {
    type: 'marble-origami-commit',
    sessionId,
    collapseId: '0000000000000006',
    summaryUuid: randomUUID(),
    summaryContent: '<collapsed id="0000000000000006">summary</collapsed>',
    summary: 'summary',
    firstArchivedUuid: randomUUID(),
    lastArchivedUuid: randomUUID(),
  }
}

function sourceResult(sourceSessionId: string) {
  return {
    messages: [createUserMessage({ content: 'source message' })],
    sessionId: sourceSessionId,
    fullPath: join(tempDir, `${sourceSessionId}.jsonl`),
    contextCollapseCommits: [commit(sourceSessionId)],
    contextCollapseSnapshot: {
      type: 'marble-origami-snapshot',
      sessionId: sourceSessionId,
      staged: [
        {
          startUuid: randomUUID(),
          endUuid: randomUUID(),
          summary: 'staged source summary',
          risk: 0.8,
          stagedAt: 1,
        },
      ],
      armed: true,
      lastSpawnTokens: 1234,
    },
    turnInterruptionState: { kind: 'none' },
    mode: 'normal',
  }
}

function loadOptions(kind: 'continue' | 'resume', sourceSessionId: string) {
  return {
    continue: kind === 'continue' ? true : undefined,
    resume: kind === 'resume' ? sourceSessionId : undefined,
    teleport: undefined,
    resumeSessionAt: undefined,
    forkSession: true,
    outputFormat: 'stream-json',
    sessionStartHooksPromise: undefined,
    restoredWorkerState: Promise.resolve(null),
  }
}

async function assertForkInheritedSource(kind: 'continue' | 'resume') {
  const sourceSessionId = randomUUID()
  loadConversationForResume.mockImplementation(async () =>
    sourceResult(sourceSessionId),
  )
  const loaded = await printApi.loadInitialMessages(
    () => {},
    loadOptions(kind, sourceSessionId),
  )

  expect(getSessionId()).toBe(freshSessionId)
  const engine = new actualQueryEngine.QueryEngine({
    cwd: projectDir,
    userSpecifiedModel: 'offline-test-model',
    tools: [],
    commands: [],
    mcpClients: [],
    agents: [],
    canUseTool: async () => ({ behavior: 'allow' }),
    getAppState: () => getDefaultAppState(),
    setAppState: () => {},
    initialMessages: loaded.messages,
    readFileCache: createFileStateCacheWithSizeLimit(),
    contextCollapseRestore: loaded.contextCollapseRestore,
  } as any)
  const owner = engine.getContextCollapseSession()
  expect(owner.state.committed.map(entry => entry.collapseId)).toEqual([
    '0000000000000006',
  ])
  expect(owner.state.nextId).toBe(7)
  expect(owner.state.staged.map(stage => stage.summary)).toEqual([
    'staged source summary',
  ])
  expect(owner.state.armed).toBe(true)
  expect(owner.state.lastSpawnTokens).toBe(1234)
  expect(getSessionId()).toBe(freshSessionId)
  expect(loaded.contextCollapseRestore?.sessionId).toBeNull()
}

beforeAll(async () => {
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
  tempDir = await mkdtemp(join(tmpdir(), 'flash-context-print-restore-'))
  projectDir = join(tempDir, 'project')
  await mkdir(projectDir, { recursive: true })
  printApi = await import('../src/cli/print.ts')
})

beforeEach(() => {
  resetStateForTests()
  freshSessionId = randomUUID() as SessionId
  switchSession(freshSessionId, projectDir)
  loadConversationForResume.mockReset()
  askCalls.length = 0
  askSessions.length = 0
  collectContextDataCalls.length = 0
})

afterAll(async () => {
  resetStateForTests()
  await rm(tempDir, { recursive: true, force: true })
})

describe('print context-collapse fork restore', () => {
  test('continue --fork-session inherits the source transcript unfiltered', async () => {
    expect(printApi.loadInitialMessages).toBeFunction()
    await assertForkInheritedSource('continue')
  })

  test('resume --fork-session inherits the source transcript unfiltered', async () => {
    expect(printApi.loadInitialMessages).toBeFunction()
    await assertForkInheritedSource('resume')
  })
})

describe('print resumed streaming owner', () => {
  test('two prompts preserve turn-one commits and nextId', async () => {
    expect(printApi.runHeadlessStreaming).toBeFunction()
    const sourceSessionId = randomUUID()
    const restore = {
      commits: [commit(sourceSessionId)],
      snapshot: undefined,
      sessionId: sourceSessionId,
    }
    async function* input() {
      for (const content of ['first prompt', 'second prompt']) {
        yield JSON.stringify({
          type: 'user',
          session_id: '',
          message: { role: 'user', content },
          parent_tool_use_id: null,
          uuid: randomUUID(),
        }) + '\n'
      }
    }
    const structuredIO = new StructuredIO(input(), false)
    let appState = getDefaultAppState()
    const options = {
      verbose: false,
      jsonSchema: undefined,
      permissionPromptToolName: undefined,
      allowedTools: undefined,
      thinkingConfig: undefined,
      maxTurns: 1,
      maxBudgetUsd: undefined,
      taskBudget: undefined,
      systemPrompt: undefined,
      appendSystemPrompt: undefined,
      userSpecifiedModel: 'offline-test-model',
      fallbackModel: undefined,
      replayUserMessages: false,
      includePartialMessages: false,
      enableAuthStatus: false,
      agent: undefined,
      setSDKStatus: undefined,
      promptSuggestions: false,
      workload: undefined,
    }

    const output = printApi.runHeadlessStreaming(
      structuredIO,
      [],
      [],
      [],
      [],
      async () => ({ behavior: 'allow' }),
      {},
      () => appState,
      (update: (previous: typeof appState) => typeof appState) => {
        appState = update(appState)
      },
      [],
      options,
      { kind: 'none' },
      restore,
    )
    for await (const _message of output) {
      // Drain both prompts and their result messages.
    }

    expect(askCalls).toHaveLength(2)
    expect(askSessions[1]).toBe(askSessions[0])
    expect(askSessions[1].state.nextId).toBe(9)
    expect(askSessions[1].state.armed).toBe(true)
  })

  test('get_context_usage uses the retained collapse owner', async () => {
    async function* input() {
      yield JSON.stringify({
        type: 'user',
        session_id: '',
        message: { role: 'user', content: 'first prompt' },
        parent_tool_use_id: null,
        uuid: randomUUID(),
      }) + '\n'
      while (askSessions.length === 0) {
        await new Promise(resolve => setTimeout(resolve, 0))
      }
      yield JSON.stringify({
        type: 'control_request',
        request_id: 'context-1',
        request: { subtype: 'get_context_usage' },
      }) + '\n'
    }
    const structuredIO = new StructuredIO(input(), false)
    let appState = getDefaultAppState()
    const options = {
      verbose: false,
      jsonSchema: undefined,
      permissionPromptToolName: undefined,
      allowedTools: undefined,
      thinkingConfig: undefined,
      maxTurns: 1,
      maxBudgetUsd: undefined,
      taskBudget: undefined,
      systemPrompt: undefined,
      appendSystemPrompt: undefined,
      userSpecifiedModel: 'offline-test-model',
      fallbackModel: undefined,
      replayUserMessages: false,
      includePartialMessages: false,
      enableAuthStatus: false,
      agent: undefined,
      setSDKStatus: undefined,
      promptSuggestions: false,
      workload: undefined,
    }

    const output = printApi.runHeadlessStreaming(
      structuredIO,
      [],
      [],
      [],
      [],
      async () => ({ behavior: 'allow' }),
      {},
      () => appState,
      (update: (previous: typeof appState) => typeof appState) => {
        appState = update(appState)
      },
      [],
      options,
      { kind: 'none' },
      undefined,
    )
    for await (const _message of output) {
      // Drain the prompt result and control response.
    }

    expect(askSessions).toHaveLength(1)
    expect(collectContextDataCalls).toHaveLength(1)
    expect(collectContextDataCalls[0].contextCollapseSession).toBe(
      askSessions[0],
    )
  })
})
