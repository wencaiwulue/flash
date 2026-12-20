import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import type { ToolUseContext } from '../src/Tool.ts'
import type { Message } from '../src/types/message.ts'
import type { CacheSafeParams } from '../src/utils/forkedAgent.ts'

Object.assign(globalThis, { MACRO: {
  VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
  VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
} })
const { clearRegisteredHooks, registerHookCallbacks } = await import('../src/bootstrap/state.ts')
const { PreCompactBlockedError } = await import('../src/utils/hooks.ts')
const { createAssistantMessage, createUserMessage } = await import('../src/utils/messages.ts')
const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')

const originalApiKey = process.env.ANTHROPIC_API_KEY
const originalOauthToken = process.env.CLAUDE_CODE_OAUTH_TOKEN
beforeEach(() => {
  clearRegisteredHooks()
  process.env.ANTHROPIC_API_KEY = 'mock-key'
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN
})
afterEach(() => {
  clearRegisteredHooks()
  if (originalApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
  else process.env.ANTHROPIC_API_KEY = originalApiKey
  if (originalOauthToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN
  else process.env.CLAUDE_CODE_OAUTH_TOKEN = originalOauthToken
})

function compactResult() {
  return {
    boundaryMarker: { type: 'system', subtype: 'compact_boundary' },
    summaryMessages: [], attachments: [], hookResults: [],
  }
}

function manualContext(messages: Message[]) {
  const appState = getDefaultAppState()
  return {
    abortController: new AbortController(),
    getAppState: () => appState,
    setAppState: (updater: (previous: typeof appState) => typeof appState) => Object.assign(appState, updater(appState)),
    messages,
    options: { mainLoopModel: 'claude-sonnet-4-5', tools: [], mcpClients: [] },
  } as unknown as ToolUseContext & { messages: Message[] }
}

describe('manual compact PreCompact orchestration', () => {
  test('session-memory runs after PreCompact and merges its display', async () => {
    const events: string[] = []
    registerHookCallbacks({ PreCompact: [{ hooks: [
      { type: 'callback', callback: async () => { events.push('pre'); return {} } },
      { type: 'command', command: `printf PRE_DISPLAY >&2; exit 1` },
    ] }] })
    const sessionMemory = await import('../src/services/compact/sessionMemoryCompact.ts')
    mock.module('../src/services/compact/sessionMemoryCompact.ts', () => ({
      ...sessionMemory,
      trySessionMemoryCompaction: async () => {
        events.push('session-memory')
        return compactResult()
      },
    }))
    try {
      const { call } = await import('../src/commands/compact/compact.ts?session-memory-order')
      const messages = [createUserMessage({ content: 'session memory context' })]
      const result = await call('', manualContext(messages))
      if (result.type !== 'compact') throw new Error('expected compact result')
      expect(events).toEqual(['pre', 'session-memory'])
      expect(result.compactionResult.userDisplayMessage).toContain('PRE_DISPLAY')
      expect(result.displayText).toContain('PRE_DISPLAY')
    } finally {
      mock.module('../src/services/compact/sessionMemoryCompact.ts', () => sessionMemory)
    }
  })

  test('blocked PreCompact prevents session-memory and subsequent compact hooks', async () => {
    let sessionMemoryCalls = 0
    let sessionStartCalls = 0
    let postCalls = 0
    registerHookCallbacks({
      PreCompact: [{ hooks: [{ type: 'callback', callback: async () => ({ decision: 'block', reason: 'STOP_SESSION_MEMORY' }) }] }],
      SessionStart: [{ matcher: 'compact', hooks: [{ type: 'callback', callback: async () => { sessionStartCalls++; return {} } }] }],
      PostCompact: [{ hooks: [{ type: 'callback', callback: async () => { postCalls++; return {} } }] }],
    })
    const sessionMemory = await import('../src/services/compact/sessionMemoryCompact.ts')
    mock.module('../src/services/compact/sessionMemoryCompact.ts', () => ({
      ...sessionMemory,
      trySessionMemoryCompaction: async () => {
        sessionMemoryCalls++
        return compactResult()
      },
    }))
    try {
      const { call } = await import('../src/commands/compact/compact.ts?session-memory-blocked')
      const messages = [createUserMessage({ content: 'blocked session memory context' })]
      await expect(call('', manualContext(messages))).rejects.toBeInstanceOf(PreCompactBlockedError)
      expect(sessionMemoryCalls).toBe(0)
      expect(sessionStartCalls).toBe(0)
      expect(postCalls).toBe(0)
    } finally {
      mock.module('../src/services/compact/sessionMemoryCompact.ts', () => sessionMemory)
    }
  })

  test('instructions bypass session-memory and traditional receives one precomputed result', async () => {
    let preCalls = 0
    let sessionMemoryCalls = 0
    let compactArgs: unknown[] | undefined
    registerHookCallbacks({ PreCompact: [{ hooks: [{ type: 'callback', callback: async () => {
      preCalls++
      return { systemMessage: 'PRE_INSTRUCTIONS' }
    } }] }] })
    const sessionMemory = await import('../src/services/compact/sessionMemoryCompact.ts')
    const compact = await import('../src/services/compact/compact.ts')
    mock.module('../src/services/compact/sessionMemoryCompact.ts', () => ({
      ...sessionMemory,
      trySessionMemoryCompaction: async () => { sessionMemoryCalls++; return null },
    }))
    mock.module('../src/services/compact/compact.ts', () => ({
      ...compact,
      compactConversation: async (...args: unknown[]) => {
        compactArgs = args
        return compactResult()
      },
    }))
    try {
      const { call } = await import('../src/commands/compact/compact.ts?traditional-precomputed')
      const messages = [createUserMessage({ content: 'traditional compact context' })]
      await call('', manualContext(messages))
      expect(preCalls).toBe(1)
      expect(sessionMemoryCalls).toBe(0)
      expect(compactArgs?.[4]).toBe('')
      expect(compactArgs?.[7]).toEqual({
        newCustomInstructions: 'PRE_INSTRUCTIONS',
        userDisplayMessage: expect.stringContaining('PRE_INSTRUCTIONS'),
      })
    } finally {
      mock.module('../src/services/compact/sessionMemoryCompact.ts', () => sessionMemory)
      mock.module('../src/services/compact/compact.ts', () => compact)
    }
  })
})

describe('shared and proactive compact PreCompact reuse', () => {
  test('compactConversation reuses precomputed instructions and display without rerunning PreCompact', async () => {
    let preCalls = 0
    let summaryPrompt = ''
    registerHookCallbacks({
      PreCompact: [{ hooks: [{ type: 'callback', callback: async () => { preCalls++; return {} } }] }],
      PostCompact: [{ hooks: [{ type: 'callback', callback: async () => ({ systemMessage: 'POST_DISPLAY' }) }] }],
    })
    const forkedAgent = await import('../src/utils/forkedAgent.ts')
    mock.module('../src/utils/forkedAgent.ts', () => ({
      ...forkedAgent,
      runForkedAgent: async (args: { promptMessages: Message[] }) => {
        summaryPrompt = JSON.stringify(args.promptMessages)
        return {
          messages: [createAssistantMessage({ content: 'ORIGINAL_SUMMARY' })],
          totalUsage: { output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        }
      },
    }))
    try {
      const { compactConversation } = await import('../src/services/compact/compact.ts?precomputed-result')
      const appState = getDefaultAppState()
      const context = {
        abortController: new AbortController(),
        getAppState: () => appState,
        setAppState: (updater: (previous: typeof appState) => typeof appState) => Object.assign(appState, updater(appState)),
        readFileState: new Map(),
        loadedNestedMemoryPaths: new Set(),
        options: {
          mainLoopModel: 'claude-sonnet-4-5', tools: [], mcpClients: [],
          agentDefinitions: { activeAgents: [] },
        },
      } as unknown as ToolUseContext
      const messages = [createUserMessage({ content: 'context to summarize locally' })]
      const cache = { toolUseContext: context, forkContextMessages: messages } as unknown as CacheSafeParams
      const result = await compactConversation(
        messages, context, cache, false, 'USER', false, undefined,
        { newCustomInstructions: 'HOOK', userDisplayMessage: 'PRE_DISPLAY' },
      )
      expect(preCalls).toBe(0)
      expect(summaryPrompt).toContain('USER')
      expect(summaryPrompt).toContain('HOOK')
      expect(summaryPrompt.split('HOOK')).toHaveLength(2)
      expect(result.userDisplayMessage).toContain('PRE_DISPLAY')
      expect(result.userDisplayMessage).toContain('POST_DISPLAY')
    } finally {
      mock.module('../src/utils/forkedAgent.ts', () => forkedAgent)
    }
  })

  test('proactive PreCompact block prevents session-memory compaction', async () => {
    let sessionMemoryCalls = 0
    registerHookCallbacks({
      PreCompact: [{ hooks: [{ type: 'callback', callback: async () => ({ decision: 'block', reason: 'STOP_AUTO_SESSION_MEMORY' }) }] }],
    })
    const sessionMemory = await import('../src/services/compact/sessionMemoryCompact.ts')
    mock.module('../src/services/compact/sessionMemoryCompact.ts', () => ({
      ...sessionMemory,
      trySessionMemoryCompaction: async () => { sessionMemoryCalls++; return compactResult() },
    }))
    const previousPercent = process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
    const previousCollapse = process.env.CLAUDE_CONTEXT_COLLAPSE
    process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = '0.000001'
    process.env.CLAUDE_CONTEXT_COLLAPSE = '0'
    try {
      const { autoCompactIfNeeded, shouldAutoCompact } = await import('../src/services/compact/autoCompact.ts?session-memory-blocked')
      const messages = [createUserMessage({ content: 'proactive session memory context' })]
      const context = manualContext(messages)
      const cache = { toolUseContext: context, forkContextMessages: messages } as unknown as CacheSafeParams
      expect(await shouldAutoCompact(messages, context.options.mainLoopModel)).toBe(true)
      const result = await autoCompactIfNeeded(messages, context, cache)
      expect(result.wasCompacted).toBe(false)
      expect(sessionMemoryCalls).toBe(0)
    } finally {
      if (previousPercent === undefined) delete process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
      else process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = previousPercent
      if (previousCollapse === undefined) delete process.env.CLAUDE_CONTEXT_COLLAPSE
      else process.env.CLAUDE_CONTEXT_COLLAPSE = previousCollapse
      mock.module('../src/services/compact/sessionMemoryCompact.ts', () => sessionMemory)
    }
  })
})
