import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import type { ToolUseContext } from '../src/Tool.ts'
import type { CacheSafeParams } from '../src/utils/forkedAgent.ts'
Object.assign(globalThis, { MACRO: {
  VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
  VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
} })
const { clearRegisteredHooks, registerHookCallbacks } = await import('../src/bootstrap/state.ts')
const {
  executePostCompactHooks,
  executePreCompactHooks,
  PreCompactBlockedError,
} = await import('../src/utils/hooks.ts')
const { processSetupHooks } = await import('../src/utils/sessionStart.ts')
const { autoCompactIfNeeded, shouldAutoCompact } = await import('../src/services/compact/autoCompact.ts')
const { compactConversation, partialCompactConversation } = await import('../src/services/compact/compact.ts')
const { initReactiveCompact, tryReactiveCompact } = await import('../src/services/compact/reactiveCompact.ts')
const { createAssistantMessage, createUserMessage } = await import('../src/utils/messages.ts')
const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')

beforeEach(() => clearRegisteredHooks())
afterEach(() => clearRegisteredHooks())
function commands(event: 'PreCompact'|'PostCompact'|'Setup', bodies: string[]): void {
  registerHookCallbacks({ [event]: [{ hooks: bodies.map(command => ({ type: 'command' as const, command })) }] })
}

describe('WP2-B Setup and compact aggregation', () => {
  test('Setup init/maintenance preserves additionalContext', async () => {
    for (const trigger of ['init', 'maintenance'] as const) {
      clearRegisteredHooks()
      registerHookCallbacks({ Setup: [{ matcher: trigger, hooks: [{
        type: 'callback', callback: async input => ({
          systemMessage: `SETUP_${trigger}`,
          hookSpecificOutput: { hookEventName: 'Setup', additionalContext: `CONTEXT_${trigger}` },
        }),
      }] }] })
      const messages = await processSetupHooks(trigger, { forceSyncExecution: true })
      expect(JSON.stringify(messages)).toContain(`CONTEXT_${trigger}`)
    }
  })

  test('decision block and exit 2 return blockedBy and never merge blocked stdout', async () => {
    commands('PreCompact', [
      `printf 'MUST_NOT_ENTER_INSTRUCTIONS'; exit 2`,
    ])
    const blockedExit = await executePreCompactHooks({ trigger: 'manual', customInstructions: null })
    expect(blockedExit.blockedBy).toContain('MUST_NOT_ENTER_INSTRUCTIONS')
    expect(blockedExit.newCustomInstructions).toBeUndefined()
    clearRegisteredHooks()
    commands('PreCompact', [
      `printf '{"decision":"block","reason":"POLICY_REASON"}'`,
    ])
    const blockedJson = await executePreCompactHooks({ trigger: 'auto', customInstructions: null })
    expect(blockedJson.blockedBy).toBe('POLICY_REASON')
    expect(blockedJson.newCustomInstructions).toBeUndefined()
  })

  test('successful stdout merges in hook order and each hook is capped at 10000', async () => {
    commands('PreCompact', [
      `printf FIRST`,
      `printf SECOND`,
      `bun -e 'process.stdout.write("X".repeat(10050))'`,
    ])
    const result = await executePreCompactHooks({ trigger: 'manual', customInstructions: 'USER' })
    const parts = result.newCustomInstructions!.split('\n\n')
    expect(parts[0]).toBe('FIRST')
    expect(parts[1]).toBe('SECOND')
    expect(parts[2]!.startsWith('X'.repeat(10_000))).toBe(true)
    expect(parts[2]).toContain('[truncated to 10000 characters]')
    expect(parts[2]!.length).toBeLessThan(10_050)
  })

  test('PostCompact receives the original summary and only returns display text', async () => {
    registerHookCallbacks({ PostCompact: [{ hooks: [{
      type: 'callback', callback: async input => {
        expect(input).toMatchObject({ trigger: 'auto', compact_summary: 'ORIGINAL_SUMMARY' })
        return { systemMessage: 'POST_DISPLAY', decision: 'block' }
      },
    }] }] })
    const result = await executePostCompactHooks({ trigger: 'auto', compactSummary: 'ORIGINAL_SUMMARY' })
    expect(result.userDisplayMessage).toContain('POST_DISPLAY')
    expect(result).not.toHaveProperty('compactSummary')
    expect(result).not.toHaveProperty('blockedBy')
  })

  test('manual/proactive/reactive consumers stop before summary and PostCompact', async () => {
    let postCalls = 0
    registerHookCallbacks({
      PreCompact: [{ hooks: [{ type: 'callback', callback: async () => ({ decision: 'block', reason: 'STOP_COMPACT' }) }] }],
      PostCompact: [{ hooks: [{ type: 'callback', callback: async () => { postCalls++; return {} } }] }],
    })
    const appState = getDefaultAppState()
    const context = {
      abortController: new AbortController(),
      getAppState: () => appState,
      setAppState: (updater: (previous: typeof appState) => typeof appState) => Object.assign(appState, updater(appState)),
      options: { mainLoopModel: 'claude-sonnet-4-5', tools: [], mcpClients: [] },
    } as unknown as ToolUseContext
    const cache = { toolUseContext: context, forkContextMessages: [] } as unknown as CacheSafeParams
    const messages = [createUserMessage({ content: 'context that must remain uncompacted' })]
    const originalMessages = JSON.stringify(messages)
    await expect(compactConversation(messages, context, cache, false, undefined, false))
      .rejects.toBeInstanceOf(PreCompactBlockedError)
    process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = '0.000001'
    const previousContextCollapse = process.env.CLAUDE_CONTEXT_COLLAPSE
    process.env.CLAUDE_CONTEXT_COLLAPSE = '0'
    try {
      expect(await shouldAutoCompact(messages, context.options.mainLoopModel)).toBe(true)
      const proactive = await autoCompactIfNeeded(messages, context, cache, undefined, {
        compacted: false, turnCounter: 0, turnId: 'turn', consecutiveFailures: 0,
      })
      expect(proactive.wasCompacted).toBe(false)
      expect(proactive.compactionResult).toBeUndefined()
      expect(proactive.consecutiveFailures).toBe(0)
    } finally {
      delete process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
      if (previousContextCollapse === undefined) delete process.env.CLAUDE_CONTEXT_COLLAPSE
      else process.env.CLAUDE_CONTEXT_COLLAPSE = previousContextCollapse
    }
    let compactCalls = 0
    initReactiveCompact({ compact: async () => { compactCalls++; throw new Error('summary must not run') } })
    try {
      const reactive = await tryReactiveCompact({
        hasAttempted: false, querySource: 'repl_main_thread', aborted: false,
        messages, cacheSafeParams: cache,
      })
      expect(reactive).toBeNull()
      expect(compactCalls).toBe(0)
    } finally { initReactiveCompact() }
    expect(postCalls).toBe(0)
    expect(JSON.stringify(messages)).toBe(originalMessages)
  })

  test('partial manual compaction stops before summary and PostCompact', async () => {
    let postCalls = 0
    registerHookCallbacks({
      PreCompact: [{ hooks: [{ type: 'callback', callback: async () => ({ decision: 'block', reason: 'STOP_PARTIAL' }) }] }],
      PostCompact: [{ hooks: [{ type: 'callback', callback: async () => { postCalls++; return {} } }] }],
    })
    const appState = getDefaultAppState()
    const context = {
      abortController: new AbortController(),
      getAppState: () => appState,
      setAppState: (updater: (previous: typeof appState) => typeof appState) => Object.assign(appState, updater(appState)),
      options: { mainLoopModel: 'claude-sonnet-4-5', tools: [], mcpClients: [] },
    } as unknown as ToolUseContext
    const cache = { toolUseContext: context, forkContextMessages: [] } as unknown as CacheSafeParams
    const messages = [createUserMessage({ content: 'partial context must remain uncompacted' })]
    await expect(partialCompactConversation(messages, 0, context, cache))
      .rejects.toBeInstanceOf(PreCompactBlockedError)
    expect(postCalls).toBe(0)
  })

  test('manual reactive-only compaction stops before summary and PostCompact', async () => {
    let postCalls = 0
    let reactiveModeChecks = 0
    let summaryCalls = 0
    registerHookCallbacks({
      PreCompact: [{ hooks: [{ type: 'callback', callback: async () => ({ decision: 'block', reason: 'STOP_REACTIVE_MANUAL' }) }] }],
      PostCompact: [{ hooks: [{ type: 'callback', callback: async () => { postCalls++; return {} } }] }],
    })
    const reactive = await import('../src/services/compact/reactiveCompact.ts')
    mock.module('../src/services/compact/reactiveCompact.ts', () => ({
      ...reactive,
      isReactiveOnlyMode: () => { reactiveModeChecks++; return true },
      reactiveCompactOnPromptTooLong: async () => {
        summaryCalls++
        throw new Error('summary must not run')
      },
    }))
    try {
      const { call } = await import('../src/commands/compact/compact.ts')
      const appState = getDefaultAppState()
      const messages = [createUserMessage({ content: 'manual reactive context must remain uncompacted' })]
      const context = {
        abortController: new AbortController(),
        getAppState: () => appState,
        setAppState: (updater: (previous: typeof appState) => typeof appState) => Object.assign(appState, updater(appState)),
        setMessages: () => {},
        messages,
        options: { mainLoopModel: 'claude-sonnet-4-5', tools: [], mcpClients: [] },
      } as unknown as ToolUseContext & { messages: typeof messages; setMessages: () => void }
      await expect(call('USER', context)).rejects.toThrow('STOP_REACTIVE_MANUAL')
      expect(reactiveModeChecks).toBe(1)
      expect(summaryCalls).toBe(0)
      expect(postCalls).toBe(0)
    } finally {
      mock.module('../src/services/compact/reactiveCompact.ts', () => reactive)
    }
  })

  test('full compaction runs PreCompact, summary, SessionStart compact, then PostCompact with the original summary', async () => {
    const events: string[] = []
    registerHookCallbacks({
      PreCompact: [{ hooks: [{ type: 'callback', callback: async () => {
        events.push('pre')
        return { systemMessage: 'PRE_DISPLAY' }
      } }] }],
      SessionStart: [{ matcher: 'compact', hooks: [{ type: 'callback', callback: async input => {
        expect(input).toMatchObject({ hook_event_name: 'SessionStart', source: 'compact' })
        events.push('session')
        return {}
      } }] }],
      PostCompact: [{ hooks: [{ type: 'callback', callback: async input => {
        expect(input).toMatchObject({ trigger: 'manual', compact_summary: 'ORIGINAL_SUMMARY' })
        events.push('post')
        return { systemMessage: 'POST_DISPLAY', decision: 'block' }
      } }] }],
    })
    const forkedAgent = await import('../src/utils/forkedAgent.ts')
    mock.module('../src/utils/forkedAgent.ts', () => ({
      ...forkedAgent,
      runForkedAgent: async () => {
        events.push('summary')
        return {
          messages: [createAssistantMessage({ content: 'ORIGINAL_SUMMARY' })],
          totalUsage: {
            output_tokens: 1,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        }
      },
    }))
    try {
      const compactModulePath = '../src/services/compact/compact.ts?local-summary'
      const { compactConversation: compactWithLocalSummary } = await import(compactModulePath)
      const appState = getDefaultAppState()
      const context = {
        abortController: new AbortController(),
        getAppState: () => appState,
        setAppState: (updater: (previous: typeof appState) => typeof appState) => Object.assign(appState, updater(appState)),
        readFileState: new Map(),
        loadedNestedMemoryPaths: new Set(),
        options: {
          mainLoopModel: 'claude-sonnet-4-5',
          tools: [],
          mcpClients: [],
          agentDefinitions: { activeAgents: [] },
        },
      } as unknown as ToolUseContext
      const messages = [createUserMessage({ content: 'context to summarize locally' })]
      const cache = { toolUseContext: context, forkContextMessages: messages } as unknown as CacheSafeParams
      const result = await compactWithLocalSummary(messages, context, cache, false)
      expect(events).toEqual(['pre', 'summary', 'session', 'post'])
      expect(JSON.stringify(result.summaryMessages)).toContain('ORIGINAL_SUMMARY')
      expect(result.userDisplayMessage).toContain('PRE_DISPLAY')
      expect(result.userDisplayMessage).toContain('POST_DISPLAY')
    } finally {
      mock.module('../src/utils/forkedAgent.ts', () => forkedAgent)
    }
  })
})
