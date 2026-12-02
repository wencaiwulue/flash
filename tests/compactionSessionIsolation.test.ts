import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { randomUUID } from 'crypto'
import { QueryEngine } from '../src/QueryEngine.ts'
import { ContextCollapseSession } from '../src/services/contextCollapse/index.ts'
import { MicrocompactSession } from '../src/services/compact/microCompact.ts'
import type { Tools } from '../src/Tool.ts'
import type { AppState } from '../src/state/AppState.ts'
import { getEmptyToolPermissionContext } from '../src/Tool.ts'
import { createAbortController } from '../src/utils/abortController.ts'
import { createUserMessage } from '../src/utils/messages.ts'

const actualMicrocompact = await import(
  '../src/services/compact/microCompact.ts'
)
const legacyMicrocompactMessages = mock(
  actualMicrocompact.microcompactMessages,
)
mock.module('../src/services/compact/microCompact.js', () => ({
  ...actualMicrocompact,
  microcompactMessages: legacyMicrocompactMessages,
}))
const actualAnalyzeContext = await import('../src/utils/analyzeContext.ts')
mock.module('../src/utils/analyzeContext.js', () => ({
  ...actualAnalyzeContext,
  analyzeContextUsage: mock(async () => ({})),
}))

const noop = () => {}

function createEmptyAppState(): AppState {
  return {
    toolPermissionContext: getEmptyToolPermissionContext(),
    fileHistory: { snapshots: [], currentId: 0 },
    attribution: { commits: [], currentId: 0 },
    fastMode: false,
    mcp: { clients: [], tools: [] },
    effortValue: undefined,
    advisorModel: undefined,
  }
}

function createMinimalQueryEngineConfig(
  overrides: Partial<ConstructorParameters<typeof QueryEngine>[0]> = {},
): ConstructorParameters<typeof QueryEngine>[0] {
  return {
    cwd: process.cwd(),
    userSpecifiedModel: 'test-model',
    tools: [] as Tools,
    commands: [],
    mcpClients: [],
    agents: [],
    canUseTool: async () => ({ behavior: 'allow' }),
    getAppState: () => createEmptyAppState(),
    setAppState: noop,
    initialMessages: [],
    readFileState: { entries: [], lru: [] },
    ...overrides,
  }
}

describe('compaction session isolation', () => {
  beforeEach(() => {
    // Clean up any global singleton state
    const { initContextCollapse, resetContextCollapse } =
      require('../src/services/contextCollapse/index.ts')
    initContextCollapse()
    resetContextCollapse()
    legacyMicrocompactMessages.mockClear()
  })

  test('each QueryEngine has its own ContextCollapseSession instance', async () => {
    const summarize1 = mock(async () => 'engine-1 summary')
    const summarize2 = mock(async () => 'engine-2 summary')

    const config1 = createMinimalQueryEngineConfig()
    const config2 = createMinimalQueryEngineConfig()

    const engine1 = new QueryEngine(config1)
    const engine2 = new QueryEngine(config2)

    // Access the private contextCollapseSession fields (using bracket notation)
    const session1 = (engine1 as any).contextCollapseSession as ContextCollapseSession
    const session2 = (engine2 as any).contextCollapseSession as ContextCollapseSession

    // Verify they are different instances
    expect(session1).not.toBe(session2)
    expect(session1).toBeInstanceOf(ContextCollapseSession)
    expect(session2).toBeInstanceOf(ContextCollapseSession)
  })

  test('each QueryEngine has its own MicrocompactSession instance', async () => {
    const config1 = createMinimalQueryEngineConfig({
      userSpecifiedModel: 'model-1',
    })
    const config2 = createMinimalQueryEngineConfig({
      userSpecifiedModel: 'model-2',
    })

    const engine1 = new QueryEngine(config1)
    const engine2 = new QueryEngine(config2)

    // Access the private microcompactSession fields (using bracket notation)
    const session1 = (engine1 as any).microcompactSession as MicrocompactSession
    const session2 = (engine2 as any).microcompactSession as MicrocompactSession

    // Verify they are different instances
    expect(session1).not.toBe(session2)
    expect(session1).toBeInstanceOf(MicrocompactSession)
    expect(session2).toBeInstanceOf(MicrocompactSession)
  })

  test('context collapse state does not leak between engines', async () => {
    const summarize = mock(async () => 'summary')
    const recordCommit1 = mock(async () => {})
    const recordCommit2 = mock(async () => {})

    // Create two engines
    const config1 = createMinimalQueryEngineConfig()
    const config2 = createMinimalQueryEngineConfig()

    const engine1 = new QueryEngine(config1)
    const engine2 = new QueryEngine(config2)

    // Get their sessions
    const session1 = (engine1 as any).contextCollapseSession as ContextCollapseSession
    const session2 = (engine2 as any).contextCollapseSession as ContextCollapseSession

    // Manually add a collapse to session 1
    // Use the private methods to simulate a collapse
    ;(session1 as any).state.committed.push({
      collapseId: '0000000000000001',
      summaryUuid: randomUUID(),
      summaryContent: '<collapsed id="0000000000000001">test summary</collapsed>',
      summary: 'test summary',
      firstArchivedUuid: randomUUID(),
      lastArchivedUuid: randomUUID(),
      summaryMessage: { type: 'user', message: { role: 'user', content: 'test' } },
      archived: [],
    })

    // Verify stats are isolated
    expect(session1.stats.collapsedSpans).toBe(1)
    expect(session2.stats.collapsedSpans).toBe(0)
  })

  test('microcompact state does not leak between engines', async () => {
    const config1 = createMinimalQueryEngineConfig()
    const config2 = createMinimalQueryEngineConfig()

    const engine1 = new QueryEngine(config1)
    const engine2 = new QueryEngine(config2)

    const session1 = (engine1 as any).microcompactSession as MicrocompactSession
    const session2 = (engine2 as any).microcompactSession as MicrocompactSession

    // Modify session 1's cached state
    session1.cachedState.registeredTools.add('tool-1')
    session1.cachedState.toolOrder.push('tool-1')
    session1.cachedState.deletedRefs.add('ref-1')

    // Verify state is isolated
    expect(session1.cachedState.registeredTools.size).toBe(1)
    expect(session2.cachedState.registeredTools.size).toBe(0)
    expect(session1.cachedState.toolOrder).toEqual(['tool-1'])
    expect(session2.cachedState.toolOrder).toEqual([])
  })

  test('restores commits, staged snapshot and nextId into the engine owner', () => {
    const sessionId = randomUUID()
    const otherSessionId = randomUUID()
    const summaryUuid = randomUUID()
    const commits = [
      {
        type: 'marble-origami-commit' as const,
        sessionId,
        collapseId: '0000000000000006',
        summaryUuid,
        summaryContent: '<collapsed id="0000000000000006">summary</collapsed>',
        summary: 'summary',
        firstArchivedUuid: randomUUID(),
        lastArchivedUuid: randomUUID(),
      },
      {
        type: 'marble-origami-commit' as const,
        sessionId: otherSessionId,
        collapseId: '0000000000000009',
        summaryUuid: randomUUID(),
        summaryContent: '<collapsed id="0000000000000009">other</collapsed>',
        summary: 'other',
        firstArchivedUuid: randomUUID(),
        lastArchivedUuid: randomUUID(),
      },
    ]
    const snapshot = {
      type: 'marble-origami-snapshot' as const,
      sessionId,
      staged: [
        {
          startUuid: randomUUID(),
          endUuid: randomUUID(),
          summary: 'staged summary',
          risk: 0.8,
          stagedAt: Date.now(),
        },
      ],
      armed: true,
      lastSpawnTokens: 1234,
    }

    const engine = new QueryEngine(
      createMinimalQueryEngineConfig({
        contextCollapseRestore: { commits, snapshot, sessionId },
      } as any),
    )
    const session = (engine as any)
      .contextCollapseSession as ContextCollapseSession

    expect(session.state.committed.map(commit => commit.collapseId)).toEqual([
      '0000000000000006',
    ])
    expect(session.state.staged).toHaveLength(1)
    expect(session.state.nextId).toBe(7)
    expect(session.state.armed).toBe(true)
    expect(session.state.lastSpawnTokens).toBe(1234)
  })

  test('reuses a supplied owner without replaying the restore snapshot', () => {
    const sessionId = randomUUID()
    const owner = new ContextCollapseSession()
    owner.state.nextId = 9
    owner.state.armed = true

    const engine = new QueryEngine(
      createMinimalQueryEngineConfig({
        contextCollapseSession: owner,
        contextCollapseRestore: {
          sessionId,
          commits: [
            {
              type: 'marble-origami-commit' as const,
              sessionId,
              collapseId: '0000000000000006',
              summaryUuid: randomUUID(),
              summaryContent:
                '<collapsed id="0000000000000006">restored</collapsed>',
              summary: 'restored',
              firstArchivedUuid: randomUUID(),
              lastArchivedUuid: randomUUID(),
            },
          ],
        },
      } as any),
    )

    expect((engine as any).contextCollapseSession).toBe(owner)
    expect(owner.state.nextId).toBe(9)
    expect(owner.state.armed).toBe(true)
    expect(owner.state.committed).toHaveLength(0)
  })

  test('post-compact cleanup resets the supplied engine owner', () => {
    const engine = new QueryEngine(createMinimalQueryEngineConfig())
    const session = (engine as any)
      .contextCollapseSession as ContextCollapseSession
    session.state.nextId = 9
    session.state.armed = true
    ;(session as any).activeSpawn = Promise.resolve()

    const { runPostCompactCleanup } = require(
      '../src/services/compact/postCompactCleanup.ts'
    )
    runPostCompactCleanup('sdk', {
      contextCollapseSession: session,
    })

    expect(session.state.nextId).toBe(1)
    expect(session.state.armed).toBe(false)
    expect((session as any).activeSpawn).toBeUndefined()
  })

  test('context data projects through the injected collapse owner', async () => {
    const { collectContextData } = await import(
      '../src/commands/context/context-noninteractive.ts'
    )
    const { restoreLegacyContextCollapseFromEntries } = await import(
      '../src/services/contextCollapse/index.ts'
    )
    const messages = [
      createUserMessage({ content: 'archived one' }),
      createUserMessage({ content: 'archived two' }),
      createUserMessage({ content: 'latest' }),
    ]
    const owner = new ContextCollapseSession()
    owner.restoreFromEntries(
      [
        {
          type: 'marble-origami-commit',
          sessionId: randomUUID(),
          collapseId: '0000000000000001',
          summaryUuid: randomUUID(),
          summaryContent: 'injected summary',
          summary: 'injected summary',
          firstArchivedUuid: messages[0]!.uuid,
          lastArchivedUuid: messages[1]!.uuid,
        },
      ],
      undefined,
    )
    restoreLegacyContextCollapseFromEntries(
      [
        {
          type: 'marble-origami-commit',
          sessionId: randomUUID(),
          collapseId: '0000000000000001',
          summaryUuid: randomUUID(),
          summaryContent: 'legacy summary',
          summary: 'legacy summary',
          firstArchivedUuid: messages[0]!.uuid,
          lastArchivedUuid: messages[1]!.uuid,
        },
      ],
      undefined,
    )
    let projected: any[] = []
    const microcompactSession = {
      microcompactMessages: mock(async (view: any[]) => {
        projected = view
        return { messages: view }
      }),
    }

    await collectContextData({
      messages,
      getAppState: createEmptyAppState,
      contextCollapseSession: owner,
      microcompactSession: microcompactSession as any,
      options: {
        mainLoopModel: 'test-model',
        tools: [],
        agentDefinitions: { activeAgents: [], allAgents: [] },
      },
    })

    expect(projected.map(message => message.message.content)).toEqual([
      'injected summary',
      'latest',
    ])
  })

  test('context data uses an injected microcompact owner even for an empty result', async () => {
    const { collectContextData } = await import(
      '../src/commands/context/context-noninteractive.ts'
    )
    const messages = [createUserMessage({ content: 'latest' })]
    const microcompactSession = {
      microcompactMessages: mock(async () => ({ messages: [] })),
    }

    await collectContextData({
      messages,
      getAppState: createEmptyAppState,
      microcompactSession: microcompactSession as any,
      options: {
        mainLoopModel: 'test-model',
        tools: [],
        agentDefinitions: { activeAgents: [], allAgents: [] },
      },
    })

    expect(microcompactSession.microcompactMessages).toHaveBeenCalledTimes(1)
    expect(legacyMicrocompactMessages).not.toHaveBeenCalled()
  })

  test('context data retains legacy delegates without injected owners', async () => {
    const { collectContextData } = await import(
      '../src/commands/context/context-noninteractive.ts'
    )
    const messages = [createUserMessage({ content: 'latest' })]

    await collectContextData({
      messages,
      getAppState: createEmptyAppState,
      options: {
        mainLoopModel: 'test-model',
        tools: [],
        agentDefinitions: { activeAgents: [], allAgents: [] },
      },
    })

    expect(legacyMicrocompactMessages).toHaveBeenCalledTimes(1)
  })
})
