import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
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
const {
  armSessionEndHooks,
  processSetupHooks,
  runSessionEndHooksOnce,
} = await import('../src/utils/sessionStart.ts')
const { autoCompactIfNeeded, shouldAutoCompact } = await import('../src/services/compact/autoCompact.ts')
const { compactConversation, partialCompactConversation } = await import('../src/services/compact/compact.ts')
const { initReactiveCompact, tryReactiveCompact } = await import('../src/services/compact/reactiveCompact.ts')
const { createAssistantMessage, createUserMessage } = await import('../src/utils/messages.ts')
const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
const {
  emitTerminalSequence,
  sanitizeTerminalSequence,
  setTerminalSequenceWriter,
} = await import('../src/utils/hooks/terminalSequence.ts')
const {
  executeMessageDisplayHooks,
  executeNotificationHooks,
} = await import('../src/utils/hooks.ts')
const { sendNotification } = await import('../src/services/notifier.ts')
const { runElicitationResultHooks } = await import('../src/services/mcp/elicitationHandler.ts')
const { setSessionSettingsCache } = await import('../src/utils/settings/settingsCache.ts')
import type { TerminalNotification } from '../src/ink/useTerminalNotification.ts'

async function waitFor(condition: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for Notification hook')
    await Bun.sleep(10)
  }
}

async function captureDebugLogs(run: () => Promise<void>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'wp2-terminal-diagnostics-'))
  const logPath = join(directory, 'debug.log')
  const previousNodeEnv = process.env.NODE_ENV
  const previousLogPath = process.env.CLAUDE_CODE_DEBUG_LOGS_DIR
  const previousLogLevel = process.env.CLAUDE_CODE_DEBUG_LOG_LEVEL
  const debug = await import('../src/utils/debug.ts')
  process.env.NODE_ENV = 'development'
  process.env.CLAUDE_CODE_DEBUG_LOGS_DIR = logPath
  process.env.CLAUDE_CODE_DEBUG_LOG_LEVEL = 'verbose'
  debug.enableDebugLogging()
  debug.getMinDebugLogLevel.cache.clear?.()
  try {
    await run()
    await debug.flushDebugLogs()
    return await readFile(logPath, 'utf8')
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previousNodeEnv
    if (previousLogPath === undefined) delete process.env.CLAUDE_CODE_DEBUG_LOGS_DIR
    else process.env.CLAUDE_CODE_DEBUG_LOGS_DIR = previousLogPath
    if (previousLogLevel === undefined) delete process.env.CLAUDE_CODE_DEBUG_LOG_LEVEL
    else process.env.CLAUDE_CODE_DEBUG_LOG_LEVEL = previousLogLevel
    debug.getMinDebugLogLevel.cache.clear?.()
    await rm(directory, { recursive: true, force: true })
  }
}

function expectNoTerminalSequenceLeak(logs: string, sequences: string[], secrets: string[]): void {
  for (const sequence of sequences) {
    expect(logs).not.toContain(sequence)
    expect(logs).not.toContain(JSON.stringify(sequence))
  }
  for (const secret of secrets) expect(logs).not.toContain(secret)
}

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
      expect(reactiveModeChecks).toBe(0)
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

describe('WP2-B Notification terminalSequence', () => {
  test('allowlist accepts concatenated legal sequences and rejects every injection without raw diagnostics', () => {
    const legal = '\x1b]0;TITLE\x07\x1b]1;ICON\x1b\\\x1b]2;WINDOW\x07' +
      '\x1b]9;hello\x07\x1b]9;4;1;50\x07\x1b]99;BODY\x07\x1b]777;BODY\x07\x07'
    expect(sanitizeTerminalSequence(legal)).toBe(legal)
    for (const illegal of [
      '\x1b]8;;https://example.invalid\x07', '\x1b]9;4;1;101\x07',
      '\x1b]9;9;NOT_PROGRESS\x07', '\x1b]0;UNTERMINATED',
      `${legal}\x1b]8;;SECRET\x07`, '\x1b]0;X\x1b\\TRAILING',
    ]) expect(sanitizeTerminalSequence(illegal)).toBeUndefined()
    const writes: string[] = []
    const restore = setTerminalSequenceWriter({ write: value => writes.push(value) })
    emitTerminalSequence('\x1b]8;;DO_NOT_WRITE\x07')
    expect(writes).toEqual([])
    restore()
  })

  test('C1 controls and nested OSC never reach the real writer', () => {
    const legal = '\x1b]0;SAFE\x07'
    const illegal = [
      ...Array.from({ length: 0x20 }, (_, index) =>
        `\x1b]0;C1${String.fromCharCode(0x80 + index)}\x07`),
      `${legal}\x9d8;;TRAILING_C1_OSC\x07`,
      '\x1b]0;TITLE\x9b31m\x07',
      '\x1b]0;TITLE\x9c\x07',
      '\x1b]0;SAFE\x9d8;;https://example.invalid\x07',
    ]
    const writes: string[] = []
    const restore = setTerminalSequenceWriter({ write: value => writes.push(value) })
    try {
      emitTerminalSequence(legal)
      for (const sequence of illegal) {
        expect(sanitizeTerminalSequence(sequence)).toBeUndefined()
        emitTerminalSequence(sequence)
      }
      expect(writes).toEqual([legal])
    } finally { restore() }
  })

  test('generator and OutsideREPL callback/command/HTTP all use the same writer', async () => {
    const writes: string[] = []
    const restore = setTerminalSequenceWriter({ write: value => writes.push(value) })
    try {
      clearRegisteredHooks()
      registerHookCallbacks({ MessageDisplay: [{ hooks: [{
        type: 'callback', callback: async () => ({
          terminalSequence: '\x1b]0;GENERATOR\x07',
          hookSpecificOutput: { hookEventName: 'MessageDisplay', displayContent: 'DISPLAY' },
        }),
      }] }] })
      for await (const _ of executeMessageDisplayHooks({
        turn_id: 't', message_id: 'm', index: 0, final: true, delta: 'raw',
      })) void _
      clearRegisteredHooks()
      registerHookCallbacks({ Notification: [{ hooks: [
        { type: 'callback', callback: async () => ({ terminalSequence: '\x1b]0;CALLBACK\x07' }) },
        { type: 'command', command: `printf '{"terminalSequence":"\\u001b]0;COMMAND\\u0007"}'` },
      ] }] })
      await executeNotificationHooks({ message: 'm', notificationType: 'elicitation_response' })
      expect(writes).toEqual([
        '\x1b]0;GENERATOR\x07', '\x1b]0;CALLBACK\x07', '\x1b]0;COMMAND\x07',
      ])
      const server = Bun.serve({ port: 0, fetch: () => new Response(JSON.stringify({
        terminalSequence: '\x1b]0;HTTP\x07',
      })) })
      try {
        clearRegisteredHooks()
        registerHookCallbacks({ Notification: [{ hooks: [{ type: 'http', url: `http://127.0.0.1:${server.port}` }] }] })
        await executeNotificationHooks({ message: 'm', notificationType: 'elicitation_response' })
        expect(writes.at(-1)).toBe('\x1b]0;HTTP\x07')
      } finally { server.stop(true) }
    } finally { restore() }
  })

  test('notifications_disabled still runs matcher and never changes channel or injects model context', async () => {
    setSessionSettingsCache({ settings: { preferredNotifChannel: 'notifications_disabled' }, errors: [] })
    const calls: string[] = []
    const writes: string[] = []
    const restore = setTerminalSequenceWriter({ write: value => writes.push(value) })
    try {
      registerHookCallbacks({ Notification: [
        { matcher: 'worker_permission_prompt', hooks: [{ type: 'callback', callback: async () => {
          calls.push('permission')
          return {
            continue: false, decision: 'block', systemMessage: 'NO_MODEL',
            hookSpecificOutput: { hookEventName: 'Notification', additionalContext: 'NO_MODEL_CONTEXT' },
            terminalSequence: '\x1b]0;PERMISSION\x07',
          }
        } }] },
        { matcher: 'other', hooks: [{ type: 'callback', callback: async () => { calls.push('wrong'); return {} } }] },
      ] })
      let channels = 0
      const terminal = new Proxy({}, { get: () => () => { channels++ } }) as TerminalNotification
      await sendNotification({ message: 'permission', notificationType: 'worker_permission_prompt' }, terminal)
      expect(calls).toEqual(['permission'])
      expect(channels).toBe(0)
      expect(writes).toEqual(['\x1b]0;PERMISSION\x07'])
    } finally { restore() }
  })

  test('local elicitation result fires Notification without altering the elicitation result', async () => {
    const types: string[] = []
    registerHookCallbacks({ Notification: [{ matcher: 'elicitation_response', hooks: [{
      type: 'callback', callback: async input => {
        types.push((input as { notification_type: string }).notification_type)
        return { decision: 'block', hookSpecificOutput: { hookEventName: 'Notification', additionalContext: 'NO_INJECT' } }
      },
    }] }] })
    const result = await runElicitationResultHooks('local-double', { action: 'accept' }, new AbortController().signal)
    await waitFor(() => types.length === 1)
    expect(result).toEqual({ action: 'accept' })
    expect(types).toEqual(['elicitation_response'])
  })

  test('command debug logs redact invalid and schema-invalid terminalSequence values', async () => {
    const sequence = '\x1b]8;;COMMAND_SEQUENCE_SECRET\x07'
    const schemaSequence = '\x1b]8;;COMMAND_SCHEMA_SECRET\x07'
    const commandFor = (label: string, invalidSchema = false) =>
      `bun -e 'process.stdout.write(JSON.stringify({${invalidSchema ? 'continue:"invalid",' : ''}terminalSequence:"\\x1b]8;;"+"${label}_"+"SECRET"+"\\x07"}))'`
    const logs = await captureDebugLogs(async () => {
      registerHookCallbacks({ Notification: [{ hooks: [{
        type: 'command', command: commandFor('COMMAND_SEQUENCE'),
      }] }] })
      await executeNotificationHooks({ message: 'm', notificationType: 'idle_prompt' })
      clearRegisteredHooks()
      registerHookCallbacks({ Notification: [{ hooks: [{
        type: 'command', command: commandFor('COMMAND_SCHEMA', true),
      }] }] })
      await executeNotificationHooks({ message: 'm', notificationType: 'idle_prompt' })
    })
    expect(logs).toContain('Parsed JSON output from hook:')
    expect(logs).toContain('Hook JSON output validation failed:')
    expect(logs).toContain('Invalid hook output: expected JSON matching the hook output schema')
    expect(logs.match(/Rejected invalid terminalSequence from hook output/g)).toHaveLength(1)
    expectNoTerminalSequenceLeak(
      logs,
      [sequence, schemaSequence],
      ['COMMAND_SEQUENCE_SECRET', 'COMMAND_SCHEMA_SECRET'],
    )
  })

  test('HTTP debug logs redact invalid and schema-invalid terminalSequence values', async () => {
    const sequence = '\x1b]8;;HTTP_SEQUENCE_SECRET\x07'
    const schemaSequence = '\x1b]8;;HTTP_SCHEMA_SECRET\x07'
    const server = Bun.serve({ port: 0, fetch: request => {
      const schema = new URL(request.url).pathname === '/schema'
      return new Response(JSON.stringify({
        ...(schema ? { continue: 'invalid' } : {}),
        terminalSequence: schema ? schemaSequence : sequence,
      }))
    } })
    try {
      const logs = await captureDebugLogs(async () => {
        for (const path of ['sequence', 'schema']) {
          clearRegisteredHooks()
          registerHookCallbacks({ Notification: [{ hooks: [{
            type: 'http', url: `http://127.0.0.1:${server.port}/${path}`,
          }] }] })
          await executeNotificationHooks({ message: 'm', notificationType: 'idle_prompt' })
        }
      })
      expect(logs).toContain('Parsed JSON output from HTTP hook:')
      expect(logs).toContain('Hook JSON output validation failed:')
      expect(logs).toContain('Invalid hook output: expected JSON matching the hook output schema')
      expect(logs.match(/Rejected invalid terminalSequence from hook output/g)).toHaveLength(1)
      expectNoTerminalSequenceLeak(
        logs,
        [sequence, schemaSequence],
        ['HTTP_SEQUENCE_SECRET', 'HTTP_SCHEMA_SECRET'],
      )
    } finally { server.stop(true) }
  })

  test('generator debug logs redact invalid terminalSequence and event-name errors', async () => {
    const sequence = '\x1b]8;;GENERATOR_SEQUENCE_SECRET\x07'
    const eventSequence = '\x1b]8;;GENERATOR_EVENT_SECRET\x07'
    const commandFor = (label: string, eventName: string) =>
      `bun -e 'process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"${eventName}"},terminalSequence:"\\x1b]8;;"+"${label}_"+"SECRET"+"\\x07"}))'`
    const logs = await captureDebugLogs(async () => {
      for (const [label, eventName] of [
        ['GENERATOR_SEQUENCE', 'MessageDisplay'],
        ['GENERATOR_EVENT', 'Notification'],
      ]) {
        clearRegisteredHooks()
        registerHookCallbacks({ MessageDisplay: [{ hooks: [{
          type: 'command', command: commandFor(label, eventName),
        }] }] })
        for await (const _ of executeMessageDisplayHooks({
          turn_id: 't', message_id: 'm', index: 0, final: true, delta: 'raw',
        })) void _
      }
    })
    expect(logs).toContain('Hooks: Parsed initial response:')
    expect(logs).toContain('Hook returned incorrect event name:')
    expect(logs.match(/Rejected invalid terminalSequence from hook output/g)).toHaveLength(2)
    expectNoTerminalSequenceLeak(
      logs,
      [sequence, eventSequence],
      ['GENERATOR_SEQUENCE_SECRET', 'GENERATOR_EVENT_SECRET'],
    )
  })

  test('writer failure does not change notification or query result', async () => {
    const restore = setTerminalSequenceWriter({ write: () => { throw new Error('WRITER_SECRET') } })
    try {
      registerHookCallbacks({
        Notification: [{ hooks: [{
          type: 'callback', callback: async () => ({ terminalSequence: '\x1b]0;VALID\x07' }),
        }] }],
        SessionEnd: [{ hooks: [{
          type: 'callback', callback: async () => ({ terminalSequence: '\x1b]0;VALID\x07' }),
        }] }],
      })
      await expect(executeNotificationHooks({ message: 'unchanged', notificationType: 'idle_prompt' })).resolves.toBeUndefined()
      armSessionEndHooks(true)
      await expect(runSessionEndHooksOnce('other')).resolves.toBeUndefined()
    } finally { restore() }
  })
})
