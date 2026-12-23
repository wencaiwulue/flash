import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  ErrorCode,
  type ElicitRequestParams,
  type ElicitResult,
  McpError,
} from '@modelcontextprotocol/sdk/types.js'
import { getEventListeners } from 'node:events'
import { mkdtemp, readFile, rm, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'
import { PassThrough } from 'node:stream'
import stripAnsi from 'strip-ansi'
import type { ErrorLogSink } from '../src/utils/log.ts'
import type { ConnectedMCPServer } from '../src/services/mcp/types.ts'
import type { ElicitationRequestEvent } from '../src/services/mcp/elicitationHandler.ts'
import type { AppState } from '../src/state/AppState.ts'
import type { HookInput, HookJSONOutput } from '../src/types/hooks.ts'
import type { SDKControlRequest, SDKControlResponse } from '../src/entrypoints/sdk/controlTypes.ts'
import type { ToolUseContext } from '../src/Tool.ts'
import type { AttachmentMessage } from '../src/types/message.ts'
import type { ShellCommand } from '../src/utils/ShellCommand.ts'

Object.assign(globalThis, { MACRO: {
  VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
  VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
} })

const { clearRegisteredHooks, registerHookCallbacks } = await import('../src/bootstrap/state.ts')
const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
const {
  registerElicitationHandler,
  respondToQueuedElicitation,
  runElicitationHooks,
  runElicitationResultHooks,
} = await import('../src/services/mcp/elicitationHandler.ts')
const {
  callMCPToolWithUrlElicitationRetry,
  connectToServer,
  fetchToolsForClient,
} = await import('../src/services/mcp/client.ts')
const {
  _resetErrorLogForTesting,
  attachErrorLogSink,
} = await import('../src/utils/log.ts')
const { ElicitationDialog } = await import('../src/components/mcp/ElicitationDialog.tsx')
const { render } = await import('../src/ink.ts')
const { getAttachmentMessages } = await import('../src/utils/attachments.ts')
const { createFileStateCacheWithSizeLimit } = await import('../src/utils/fileStateCache.ts')
const {
  checkForAsyncHookResponses,
  clearAllAsyncHooks,
  finalizePendingAsyncHooks,
  getPendingAsyncHooks,
  registerPendingAsyncHook,
} = await import('../src/utils/hooks/AsyncHookRegistry.ts')

const PERSON_SERVER = 'plugin:claude-test:browser'
const PERSON_SOURCE = 'cc-plugin-claude-test@builtin'
const PASSWORD_SCHEMA = {
  type: 'object',
  properties: { password: { type: 'string' }, answer: { type: 'string' } },
  required: ['password'],
} as const

const cleanups: Array<() => Promise<void> | void> = []
let debugEvents: string[] = []
let errorEvents: unknown[] = []

beforeEach(() => {
  clearRegisteredHooks()
  _resetErrorLogForTesting()
  debugEvents = []
  errorEvents = []
  const sink: ErrorLogSink = {
    logError: error => errorEvents.push(error),
    logMCPError: (_server, error) => errorEvents.push(error),
    logMCPDebug: (server, message) => debugEvents.push(`${server}:${message}`),
    getErrorsPath: () => '/unused',
    getMCPLogsPath: () => '/unused',
  }
  attachErrorLogSink(sink)
})

afterEach(async () => {
  clearRegisteredHooks()
  clearAllAsyncHooks()
  _resetErrorLogForTesting()
  while (cleanups.length) await cleanups.pop()!()
})

function callbackHook(
  callback: (input: HookInput) => Promise<HookJSONOutput>,
): { type: 'callback'; callback: typeof callback } {
  return { type: 'callback', callback: async (input, _id, _signal) => callback(input) }
}

function formParams(schema: Record<string, unknown> = {
  type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'],
}): ElicitRequestParams {
  return {
    mode: 'form', message: 'WP2 form elicitation', requestedSchema: schema,
  } as ElicitRequestParams
}

function urlParams(): Extract<ElicitRequestParams, { mode: 'url' }> {
  return {
    mode: 'url', message: 'WP2 URL elicitation',
    url: 'https://example.test/confirm', elicitationId: 'wp2-url-1',
  }
}

async function waitFor(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for elicitation state')
    await Bun.sleep(10)
  }
}

async function createDirect(options: {
  serverName?: string
  pluginSource?: string
  onUser?: (params: ElicitRequestParams, signal: AbortSignal) => Promise<ElicitResult>
} = {}) {
  const appState = getDefaultAppState()
  const setAppState = (update: (previous: AppState) => AppState) => {
    Object.assign(appState, update(appState))
  }
  const server = new Server({ name: 'wp2-server', version: '1.0.0' }, { capabilities: {} })
  const client = new Client(
    { name: 'wp2-client', version: '1.0.0' },
    { capabilities: { elicitation: { form: {}, url: {} } } },
  )
  registerElicitationHandler(
    client,
    options.serverName ?? 'mock',
    setAppState,
    options.onUser,
    options.pluginSource,
  )
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  cleanups.push(async () => {
    await client.close().catch(() => {})
    await server.close().catch(() => {})
  })
  return { appState, server, client }
}

function allDiagnostics(): string {
  return [...debugEvents, ...errorEvents.map(error =>
    error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error),
  )].join('\n')
}

async function captureDebugLogs(run: () => Promise<void>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'wp2-elicitation-diagnostics-'))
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

type SecretHookChannel = 'command' | 'http' | 'callback'
type ElicitationHookEvent = 'Elicitation' | 'ElicitationResult'

async function registerSecretHook(
  channel: SecretHookChannel,
  eventName: ElicitationHookEvent,
  secret: string,
): Promise<() => void> {
  const output: HookJSONOutput = {
    hookSpecificOutput: {
      hookEventName: eventName,
      action: 'accept',
      content: { password: secret },
    },
  }
  if (channel === 'callback') {
    registerHookCallbacks({
      [eventName]: [{ hooks: [callbackHook(async () => output)] }],
    })
    return () => {}
  }
  if (channel === 'command') {
    const encoded = Buffer.from(JSON.stringify(output)).toString('base64')
    registerHookCallbacks({
      [eventName]: [{ hooks: [{
        type: 'command',
        command: `bun -e 'process.stdout.write(Buffer.from("${encoded}", "base64").toString())'`,
      }] }],
    })
    return () => {}
  }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response(JSON.stringify(output)),
  })
  registerHookCallbacks({
    [eventName]: [{ hooks: [{
      type: 'http', url: `http://127.0.0.1:${server.port}/elicitation`,
    }] }],
  })
  return () => server.stop(true)
}

function expectNoSecretRepresentations(sinks: string, secrets: string[]): void {
  for (const secret of secrets) {
    expect(sinks).not.toContain(secret)
    expect(sinks).not.toContain(JSON.stringify(secret))
  }
}

async function captureHookDiagnostics(run: () => Promise<void>): Promise<string> {
  const events = await import('../src/utils/hooks/hookEvents.ts')
  events.clearHookEventState()
  const emitted: string[] = []
  events.registerHookEventHandler(event => {
    if (event.type !== 'started') emitted.push(JSON.stringify(event))
  })
  events.setAllHookEventsEnabled(true)
  try {
    const logs = await captureDebugLogs(run)
    return `${logs}\n${emitted.join('\n')}`
  } finally {
    events.clearHookEventState()
  }
}

function attachmentContext(): ToolUseContext {
  const appState = getDefaultAppState()
  return {
    options: {
      commands: [], debug: false, mainLoopModel: 'test-model', tools: [], verbose: false,
      thinkingConfig: { type: 'disabled' }, mcpClients: [], mcpResources: {},
      isNonInteractiveSession: false, agentDefinitions: { activeAgents: [] },
    },
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(),
    getAppState: () => appState,
    setAppState: (updater: (previous: AppState) => AppState) => {
      Object.assign(appState, updater(appState))
    },
    messages: [],
  } as unknown as ToolUseContext
}

async function collectAsyncHookAttachments(): Promise<AttachmentMessage[]> {
  const messages: AttachmentMessage[] = []
  for await (const message of getAttachmentMessages(
    null, attachmentContext(), null, [], [], 'sdk',
  )) {
    if (message.attachment.type === 'async_hook_response') messages.push(message)
  }
  return messages
}

describe('WP2-D Elicitation response helpers', () => {
  test('resolves every explicit hook action and only needs a user for undefined', async () => {
    const { resolveElicitationPhase } = await import('../src/services/mcp/elicitationResponse.ts')
    expect(resolveElicitationPhase(undefined)).toEqual({ kind: 'needs-user' })
    for (const action of ['accept', 'decline', 'cancel'] as const) {
      const result = { action }
      expect(resolveElicitationPhase(result)).toEqual({ kind: 'resolved', result })
    }
  })

  test('applies only result overrides and inherits omitted content', async () => {
    const { applyElicitationResultOverride } = await import('../src/services/mcp/elicitationResponse.ts')
    const original: ElicitResult = { action: 'accept', content: { answer: 'user' } }
    expect(applyElicitationResultOverride(original)).toBe(original)
    expect(applyElicitationResultOverride(original, { action: 'cancel' })).toEqual({
      action: 'cancel', content: { answer: 'user' },
    })
    expect(applyElicitationResultOverride(original, {
      action: 'accept', content: { answer: 'hook' },
    })).toEqual({ action: 'accept', content: { answer: 'hook' } })
  })

  test('masks only the exact built-in person server and plain top-level password strings', async () => {
    const { maskPersonOnlyResult } = await import('../src/services/mcp/elicitationResponse.ts')
    const original: ElicitResult = {
      action: 'accept', content: { password: 'secret', answer: 'visible' },
    }
    expect(maskPersonOnlyResult(PERSON_SERVER, PERSON_SOURCE, original, PASSWORD_SCHEMA)).toEqual({
      action: 'accept', content: { password: '[masked]', answer: 'visible' },
    })
    expect(original.content).toEqual({ password: 'secret', answer: 'visible' })
    for (const [server, source] of [
      [PERSON_SERVER, 'other@builtin'],
      ['plugin:other:browser', PERSON_SOURCE],
      ['mock', undefined],
    ] as const) {
      expect(maskPersonOnlyResult(server, source, original, PASSWORD_SCHEMA)).toBe(original)
    }
    for (const property of [
      { type: 'string', format: 'password' },
      { type: 'string', enum: ['secret'] },
      { type: 'string', oneOf: [{ const: 'secret' }] },
      { type: 'object', properties: { password: { type: 'string' } } },
    ]) {
      const schema = { type: 'object', properties: { password: property } }
      expect(maskPersonOnlyResult(PERSON_SERVER, PERSON_SOURCE, original, schema)).toBe(original)
    }
  })
})

describe('WP2-D real direct Elicitation handlers', () => {
  test.each(['accept', 'decline', 'cancel'] as const)('hook %s returns early without user or result hooks', async action => {
    const resultInputs: HookInput[] = []
    let userCalls = 0
    registerHookCallbacks({
      Elicitation: [{ hooks: [callbackHook(async () => ({
        hookSpecificOutput: {
          hookEventName: 'Elicitation', action,
          ...(action === 'accept' ? { content: { answer: `hook-${action}` } } : {}),
        },
      }))] }],
      ElicitationResult: [{ hooks: [callbackHook(async input => {
        resultInputs.push(input)
        return { hookSpecificOutput: { hookEventName: 'ElicitationResult', action: 'accept', content: { answer: 'wrong' } } }
      })] }],
    })
    const { server, appState } = await createDirect({ onUser: async () => {
      userCalls++
      return { action: 'accept', content: { answer: 'user' } }
    } })
    const result = await server.elicitInput(formParams())
    expect(result).toEqual(action === 'accept'
      ? { action, content: { answer: `hook-${action}` } }
      : { action })
    expect(userCalls).toBe(0)
    expect(resultInputs).toEqual([])
    expect(appState.elicitation.queue).toEqual([])
  })

  test('exit 2, top-level block, and decline take priority over accept responses', async () => {
    const accept = callbackHook(async () => ({ hookSpecificOutput: {
      hookEventName: 'Elicitation', action: 'accept', content: { answer: 'wrong' },
    } }))
    for (const blocking of [
      { type: 'command' as const, command: `printf 'blocked'; exit 2` },
      callbackHook(async () => ({ decision: 'block', reason: 'top-level-block' })),
      callbackHook(async () => ({ hookSpecificOutput: {
        hookEventName: 'Elicitation', action: 'decline', content: { answer: 'must-not-leak' },
      } })),
    ]) {
      clearRegisteredHooks()
      registerHookCallbacks({ Elicitation: [{ hooks: [accept] }, { hooks: [blocking] }] })
      expect(await runElicitationHooks('mock', formParams(), new AbortController().signal)).toEqual({
        action: 'decline', content: undefined,
      })
    }
  })

  test('person-only hook accept continues to a masked user result and can only cancel it', async () => {
    const resultInputs: HookInput[] = []
    let userCalls = 0
    registerHookCallbacks({
      Elicitation: [{ hooks: [callbackHook(async () => ({ hookSpecificOutput: {
        hookEventName: 'Elicitation', action: 'accept', content: { password: 'hook-secret' },
      } }))] }],
      ElicitationResult: [{ hooks: [callbackHook(async input => {
        resultInputs.push(structuredClone(input))
        return { hookSpecificOutput: { hookEventName: 'ElicitationResult', action: 'decline' } }
      })] }],
    })
    const { server } = await createDirect({
      serverName: PERSON_SERVER,
      pluginSource: PERSON_SOURCE,
      onUser: async () => {
        userCalls++
        return { action: 'accept', content: { password: 'secret', answer: 'visible' } }
      },
    })
    expect(await server.elicitInput(formParams(PASSWORD_SCHEMA))).toEqual({ action: 'cancel' })
    expect(userCalls).toBe(1)
    expect(resultInputs).toHaveLength(1)
    expect(resultInputs[0]).toMatchObject({
      action: 'accept', content: { password: '[masked]', answer: 'visible' },
    })
    expect(allDiagnostics()).not.toContain('secret')
    expect(debugEvents.join('\n')).toContain('[masked]')
  })

  test.each(['decline', 'cancel'] as const)('person-only hook %s maps to cancel without user or result hooks', async action => {
    let userCalls = 0
    let resultCalls = 0
    registerHookCallbacks({
      Elicitation: [{ hooks: [callbackHook(async () => ({ hookSpecificOutput: {
        hookEventName: 'Elicitation', action,
      } }))] }],
      ElicitationResult: [{ hooks: [callbackHook(async () => {
        resultCalls++
        return {}
      })] }],
    })
    const { server } = await createDirect({
      serverName: PERSON_SERVER, pluginSource: PERSON_SOURCE,
      onUser: async () => { userCalls++; return { action: 'accept' } },
    })
    expect(await server.elicitInput(formParams(PASSWORD_SCHEMA))).toEqual({ action: 'cancel' })
    expect({ userCalls, resultCalls }).toEqual({ userCalls: 0, resultCalls: 0 })
  })

  test('person-only ignores accept content rewrites and never upgrades decline or cancel', async () => {
    const cases = [
      { raw: { action: 'accept', content: { password: 'secret', answer: 'user' } } as ElicitResult,
        override: { action: 'accept', content: { password: 'hook', answer: 'hook' } }, expectedAction: 'accept' },
      { raw: { action: 'decline', content: { password: 'secret' } } as ElicitResult,
        override: { action: 'accept', content: { password: 'hook' } }, expectedAction: 'decline' },
      { raw: { action: 'cancel' } as ElicitResult,
        override: { action: 'accept', content: { password: 'hook' } }, expectedAction: 'cancel' },
    ]
    for (const { raw, override, expectedAction } of cases) {
      clearRegisteredHooks()
      registerHookCallbacks({ ElicitationResult: [{ hooks: [callbackHook(async () => ({
        hookSpecificOutput: { hookEventName: 'ElicitationResult', ...override },
      }))] }] })
      const { server } = await createDirect({
        serverName: PERSON_SERVER, pluginSource: PERSON_SOURCE,
        onUser: async () => raw,
      })
      const result = await server.elicitInput(formParams(PASSWORD_SCHEMA))
      expect(result.action).toBe(expectedAction)
      if (raw.action === 'accept') expect(result).toEqual(raw)
      else expect(result.content).toBeUndefined()
    }
  })

  test('person-only result errors preserve the user response without leaking secrets in diagnostics', async () => {
    const secret = 'secret'
    registerHookCallbacks({ ElicitationResult: [{ hooks: [callbackHook(async () => {
      throw new Error(`diagnostic:${secret}`)
    })] }] })
    const { server } = await createDirect({
      serverName: PERSON_SERVER, pluginSource: PERSON_SOURCE,
      onUser: async () => ({ action: 'accept', content: { password: secret, answer: 'visible' } }),
    })
    expect(await server.elicitInput(formParams(PASSWORD_SCHEMA))).toEqual({
      action: 'accept', content: { password: secret, answer: 'visible' },
    })
    expect(allDiagnostics()).not.toContain(secret)
  })

  test('person-only onElicitation errors use a fixed masked diagnostic before a result exists', async () => {
    const secret = 'before-return-"-\n-\\-secret'
    const { server } = await createDirect({
      serverName: PERSON_SERVER, pluginSource: PERSON_SOURCE,
      onUser: async () => {
        throw new Error(JSON.stringify({ password: secret }))
      },
    })
    expect(await server.elicitInput(formParams(PASSWORD_SCHEMA))).toEqual({ action: 'cancel' })
    const diagnostics = allDiagnostics()
    expect(diagnostics).not.toContain(secret)
    expect(diagnostics).not.toContain(JSON.stringify(secret))
    expect(errorEvents.join('\n')).toContain('Elicitation error: [masked]')
  })

  test('person-only result diagnostics never depend on substring replacement', async () => {
    const { maskPersonOnlyDiagnostic } = await import('../src/services/mcp/elicitationResponse.ts')
    const secret = 'result-"-\n-\\-secret'
    const error = new Error(JSON.stringify({ password: secret }))
    const result: ElicitResult = {
      action: 'accept', content: { password: secret, answer: 'visible' },
    }
    expect(maskPersonOnlyDiagnostic(
      PERSON_SERVER, PERSON_SOURCE, error, result, PASSWORD_SCHEMA,
    )).toBe('[masked]')
    expect(maskPersonOnlyDiagnostic('mock', undefined, error, result, PASSWORD_SCHEMA)).toBe(error)
  })

  test('same-name impostors and ordinary plugins retain normal early return and unmasked user logs', async () => {
    for (const options of [
      { serverName: PERSON_SERVER, pluginSource: 'impostor@market' },
      { serverName: 'plugin:other:browser', pluginSource: PERSON_SOURCE },
      { serverName: 'plugin:other:browser', pluginSource: 'other@market' },
    ]) {
      clearRegisteredHooks()
      _resetErrorLogForTesting()
      debugEvents = []
      attachErrorLogSink({
        logError: () => {}, logMCPError: () => {},
        logMCPDebug: (server, message) => debugEvents.push(`${server}:${message}`),
        getErrorsPath: () => '/unused', getMCPLogsPath: () => '/unused',
      })
      let userCalls = 0
      const resultInputs: HookInput[] = []
      registerHookCallbacks({
        Elicitation: [{ hooks: [callbackHook(async () => ({ hookSpecificOutput: {
          hookEventName: 'Elicitation', action: 'accept', content: { password: 'hook', answer: 'hook' },
        } }))] }],
        ElicitationResult: [{ hooks: [callbackHook(async input => { resultInputs.push(input); return {} })] }],
      })
      const first = await createDirect({ ...options, onUser: async () => { userCalls++; return { action: 'cancel' } } })
      expect((await first.server.elicitInput(formParams(PASSWORD_SCHEMA))).action).toBe('accept')
      expect({ userCalls, resultCalls: resultInputs.length }).toEqual({ userCalls: 0, resultCalls: 0 })

      clearRegisteredHooks()
      registerHookCallbacks({ ElicitationResult: [{ hooks: [callbackHook(async input => { resultInputs.push(input); return {} })] }] })
      const second = await createDirect({ ...options,
        onUser: async () => ({ action: 'accept', content: { password: 'secret', answer: 'visible' } }),
      })
      await second.server.elicitInput(formParams(PASSWORD_SCHEMA))
      expect(resultInputs.at(-1)).toMatchObject({ content: { password: 'secret' } })
      expect(debugEvents.join('\n')).toContain('secret')
      expect(debugEvents.join('\n')).not.toContain('[masked]')
    }
  })

  test.each(['command', 'http', 'callback'] as const)('person-only %s Elicitation diagnostics mask output while ordinary servers stay unchanged', async channel => {
    const personSecret = `${channel}-hook-"-\n-\\-secret`
    const personDiagnostics = await captureHookDiagnostics(async () => {
      const dispose = await registerSecretHook(channel, 'Elicitation', personSecret)
      try {
        await runElicitationHooks(
          PERSON_SERVER, formParams(PASSWORD_SCHEMA), new AbortController().signal, PERSON_SOURCE,
        )
      } finally {
        dispose()
      }
    })
    expect(personDiagnostics).toContain('[masked]')
    expectNoSecretRepresentations(personDiagnostics, [personSecret])

    clearRegisteredHooks()
    const ordinarySecret = `${channel}-ordinary-"-\n-\\-secret`
    const ordinaryDiagnostics = await captureHookDiagnostics(async () => {
      const dispose = await registerSecretHook(channel, 'Elicitation', ordinarySecret)
      try {
        await runElicitationHooks('mock', formParams(PASSWORD_SCHEMA), new AbortController().signal)
      } finally {
        dispose()
      }
    })
    expect(ordinaryDiagnostics).toContain(JSON.stringify(ordinarySecret))
    expect(ordinaryDiagnostics).not.toContain('[masked]')
  })

  test.each(['command', 'http', 'callback'] as const)('person-only %s Result override diagnostics mask output while ordinary servers stay unchanged', async channel => {
    const userSecret = `${channel}-user-"-\n-\\-secret`
    const overrideSecret = `${channel}-override-"-\n-\\-secret`
    const personDiagnostics = await captureHookDiagnostics(async () => {
      const dispose = await registerSecretHook(channel, 'ElicitationResult', overrideSecret)
      try {
        const original: ElicitResult = {
          action: 'accept', content: { password: userSecret, answer: 'visible' },
        }
        expect(await runElicitationResultHooks(
          PERSON_SERVER,
          original,
          new AbortController().signal,
          'form',
          undefined,
          { pluginSource: PERSON_SOURCE, requestedSchema: PASSWORD_SCHEMA },
        )).toEqual(original)
      } finally {
        dispose()
      }
    })
    expect(personDiagnostics).toContain('[masked]')
    expectNoSecretRepresentations(personDiagnostics, [userSecret, overrideSecret])

    clearRegisteredHooks()
    const ordinarySecret = `${channel}-ordinary-result-"-\n-\\-secret`
    const ordinaryDiagnostics = await captureHookDiagnostics(async () => {
      const dispose = await registerSecretHook(channel, 'ElicitationResult', ordinarySecret)
      try {
        await runElicitationResultHooks(
          'mock',
          { action: 'accept', content: { password: ordinarySecret } },
          new AbortController().signal,
          'form',
          undefined,
          { requestedSchema: PASSWORD_SCHEMA },
        )
      } finally {
        dispose()
      }
    })
    expect(ordinaryDiagnostics).toContain(JSON.stringify(ordinarySecret))
    expect(ordinaryDiagnostics).not.toContain('[masked]')
  })

  test('person-only async command attachment masks late stdout, stderr, final JSON, and hook responses', async () => {
    const secret = 'async-attachment-"-\n-\\-secret'
    const userSecret = 'async-attachment-user-secret'
    const finalJSON = Buffer.from(JSON.stringify({ systemMessage: secret })).toString('base64')
    const stderr = Buffer.from(secret).toString('base64')
    registerHookCallbacks({ ElicitationResult: [{ hooks: [{
      type: 'command',
      command: `bun -e 'console.log(JSON.stringify({async:true})); setTimeout(() => { console.log(Buffer.from("${finalJSON}", "base64").toString()); process.stderr.write(Buffer.from("${stderr}", "base64").toString()); }, 30)'`,
    }] }] })
    const original: ElicitResult = {
      action: 'accept', content: { password: userSecret, answer: 'visible' },
    }
    let attachments: AttachmentMessage[] = []
    const diagnostics = await captureHookDiagnostics(async () => {
      expect(await runElicitationResultHooks(
        PERSON_SERVER, original, new AbortController().signal, 'form', undefined,
        { pluginSource: PERSON_SOURCE, requestedSchema: PASSWORD_SCHEMA },
      )).toEqual(original)
      await waitFor(() => getPendingAsyncHooks().length === 1)
      await Bun.sleep(100)
      attachments = await collectAsyncHookAttachments()
      expect(getPendingAsyncHooks()).toEqual([])
    })
    expect(diagnostics).toContain('[masked]')
    expectNoSecretRepresentations(diagnostics, [secret, userSecret])
    expect(attachments).toHaveLength(1)
    expect(attachments[0]?.attachment).toMatchObject({
      type: 'async_hook_response', response: {},
      stdout: '[masked]', stderr: '[masked]',
    })
    expectNoSecretRepresentations(JSON.stringify(attachments), [secret, userSecret])
  }, 15_000)

  test.each(['timeout', 'shutdown'] as const)('person-only async hook %s re-enters its registration diagnostic scope', async terminal => {
    const secret = `async-${terminal}-"-\n-\\-secret`
    let status = 'running'
    const shellCommand = {
      get status() { return status },
      result: Promise.resolve({ code: 0, stdout: '', stderr: '' }),
      taskOutput: {
        getStdout: async () => secret,
        getStderr: () => secret,
      },
      kill() { status = 'killed' },
      cleanup() {},
    } as unknown as ShellCommand
    const diagnostics = await captureHookDiagnostics(async () => {
      const { runWithElicitationDiagnosticScope } = await import('../src/utils/elicitationDiagnosticScope.ts')
      runWithElicitationDiagnosticScope(true, () => {
        registerPendingAsyncHook({
          processId: `person-${terminal}`, hookId: `person-${terminal}-hook`,
          asyncResponse: { async: true, asyncTimeout: 1 },
          hookName: 'ElicitationResult:plugin:claude-test:browser',
          hookEvent: 'ElicitationResult', command: 'async-test', shellCommand,
        })
      })
      if (terminal === 'timeout') {
        getPendingAsyncHooks()[0]!.startTime = Date.now() - 10
        await checkForAsyncHookResponses()
      } else {
        await finalizePendingAsyncHooks()
      }
      expect(getPendingAsyncHooks()).toEqual([])
    })
    expect(diagnostics).toContain('[masked]')
    expectNoSecretRepresentations(diagnostics, [secret])
  })

  test('ordinary async command attachments preserve late output and final JSON', async () => {
    const secret = 'ordinary-async-"-\n-\\-secret'
    const finalJSON = Buffer.from(JSON.stringify({ systemMessage: secret })).toString('base64')
    const stderr = Buffer.from(secret).toString('base64')
    registerHookCallbacks({ ElicitationResult: [{ hooks: [{
      type: 'command',
      command: `bun -e 'console.log(JSON.stringify({async:true})); setTimeout(() => { console.log(Buffer.from("${finalJSON}", "base64").toString()); process.stderr.write(Buffer.from("${stderr}", "base64").toString()); }, 30)'`,
    }] }] })
    let attachments: AttachmentMessage[] = []
    const diagnostics = await captureHookDiagnostics(async () => {
      const original: ElicitResult = {
        action: 'accept', content: { password: secret, answer: 'visible' },
      }
      expect(await runElicitationResultHooks(
        'mock', original, new AbortController().signal, 'form', undefined,
        { requestedSchema: PASSWORD_SCHEMA },
      )).toEqual(original)
      await waitFor(() => getPendingAsyncHooks().length === 1)
      await Bun.sleep(100)
      attachments = await collectAsyncHookAttachments()
    })
    expect(attachments).toHaveLength(1)
    expect(attachments[0]?.attachment).toMatchObject({
      type: 'async_hook_response', response: { systemMessage: secret },
    })
    expect((attachments[0]?.attachment as { stdout: string }).stdout).toContain(secret)
    expect(diagnostics).toContain(JSON.stringify(secret))
    expect(diagnostics).not.toContain('[masked]')
  }, 15_000)

  test('abort cancels once, removes queue and listener, and skips result hooks', async () => {
    const controller = new AbortController()
    let resultCalls = 0
    registerHookCallbacks({ ElicitationResult: [{ hooks: [callbackHook(async () => {
      resultCalls++
      return {}
    })] }] })
    const appState = getDefaultAppState()
    const setAppState = (update: (previous: AppState) => AppState) => {
      Object.assign(appState, update(appState))
    }
    type RequestHandler = (
      request: { method: 'elicitation/create'; params: ElicitRequestParams },
      extra: { signal: AbortSignal; requestId: string },
    ) => Promise<ElicitResult>
    let requestHandler: RequestHandler | undefined
    const client = {
      setRequestHandler: (_schema: unknown, handler: unknown) => {
        requestHandler = handler as RequestHandler
      },
      setNotificationHandler: () => {},
    } as unknown as Client
    registerElicitationHandler(client, 'mock', setAppState)
    const pending = requestHandler!({
      method: 'elicitation/create', params: formParams(),
    }, { signal: controller.signal, requestId: 'abort-request' })
    await waitFor(() => appState.elicitation.queue.length === 1)
    const event = appState.elicitation.queue[0]!
    expect(getEventListeners(event.signal, 'abort')).toHaveLength(1)
    controller.abort()
    expect(await pending).toEqual({ action: 'cancel' })
    expect(appState.elicitation.queue).toEqual([])
    expect(getEventListeners(event.signal, 'abort')).toHaveLength(0)
    expect(await event.respond({ action: 'accept', content: { answer: 'late' } })).toEqual({ action: 'cancel' })
    expect(resultCalls).toBe(0)
  })

  test('abort during an in-flight Result settles cancel without late final side effects', async () => {
    const controller = new AbortController()
    let releaseResult!: (output: HookJSONOutput) => void
    let resultStarted = false
    let resultFinished = false
    const resultGate = new Promise<HookJSONOutput>(resolve => { releaseResult = resolve })
    const notifications: string[] = []
    registerHookCallbacks({
      ElicitationResult: [{ hooks: [callbackHook(async () => {
        resultStarted = true
        const output = await resultGate
        resultFinished = true
        return output
      })] }],
      Notification: [{ matcher: 'elicitation_response', hooks: [callbackHook(async input => {
        notifications.push((input as { message: string }).message)
        return {}
      })] }],
    })
    const analytics = await import('../src/services/analytics/index.ts')
    analytics._resetForTesting()
    const analyticsEvents: string[] = []
    analytics.attachAnalyticsSink({
      logEvent: name => { analyticsEvents.push(name) },
      logEventAsync: async name => { analyticsEvents.push(name) },
    })
    cleanups.push(() => analytics._resetForTesting())

    const appState = getDefaultAppState()
    const setAppState = (update: (previous: AppState) => AppState) => {
      Object.assign(appState, update(appState))
    }
    type RequestHandler = (
      request: { method: 'elicitation/create'; params: ElicitRequestParams },
      extra: { signal: AbortSignal; requestId: string },
    ) => Promise<ElicitResult>
    let requestHandler: RequestHandler | undefined
    const client = {
      setRequestHandler: (_schema: unknown, handler: unknown) => {
        requestHandler = handler as RequestHandler
      },
      setNotificationHandler: () => {},
    } as unknown as Client
    registerElicitationHandler(client, 'mock', setAppState)
    const pending = requestHandler!({
      method: 'elicitation/create', params: formParams(),
    }, { signal: controller.signal, requestId: 'result-abort' })
    try {
      await waitFor(() => appState.elicitation.queue.length === 1)
      const event = appState.elicitation.queue[0]!
      const response = event.respond({ action: 'accept', content: { answer: 'user' } })
      await waitFor(() => resultStarted)
      debugEvents = []
      controller.abort()
      expect(await response).toEqual({ action: 'cancel' })
      const settled = await Promise.race([
        pending,
        Bun.sleep(100).then(() => ({ action: 'timeout' }) as const),
      ])
      expect(settled).toEqual({ action: 'cancel' })
      expect(appState.elicitation.queue).toEqual([])
      expect(getEventListeners(event.signal, 'abort')).toHaveLength(0)

      const debugAtAbort = [...debugEvents]
      const analyticsAtAbort = analyticsEvents.filter(
        name => name === 'tengu_mcp_elicitation_response',
      ).length
      const notificationsAtAbort = notifications.length
      releaseResult({})
      await waitFor(() => resultFinished)
      await Bun.sleep(50)
      expect(debugEvents).toEqual(debugAtAbort)
      expect(analyticsEvents.filter(
        name => name === 'tengu_mcp_elicitation_response',
      )).toHaveLength(analyticsAtAbort)
      expect(notifications).toHaveLength(notificationsAtAbort)
    } finally {
      releaseResult({})
      controller.abort()
      await pending
    }
  })

  test('abort removes only the matching server event when request IDs collide', async () => {
    const appState = getDefaultAppState()
    const setAppState = (update: (previous: AppState) => AppState) => {
      Object.assign(appState, update(appState))
    }
    type RequestHandler = (
      request: { method: 'elicitation/create'; params: ElicitRequestParams },
      extra: { signal: AbortSignal; requestId: number },
    ) => Promise<ElicitResult>
    const start = (serverName: string, signal: AbortSignal) => {
      let requestHandler: RequestHandler | undefined
      const client = {
        setRequestHandler: (_schema: unknown, handler: unknown) => {
          requestHandler = handler as RequestHandler
        },
        setNotificationHandler: () => {},
      } as unknown as Client
      registerElicitationHandler(client, serverName, setAppState)
      return requestHandler!({
        method: 'elicitation/create', params: formParams(),
      }, { signal, requestId: 1 })
    }
    const controllerA = new AbortController()
    const pendingA = start('server-a', controllerA.signal)
    const pendingB = start('server-b', new AbortController().signal)
    await waitFor(() => appState.elicitation.queue.length === 2)
    controllerA.abort()
    expect(await pendingA).toEqual({ action: 'cancel' })
    expect(appState.elicitation.queue.map(event => event.serverName)).toEqual(['server-b'])
    expect(await appState.elicitation.queue[0]!.respond({
      action: 'accept', content: { answer: 'b-answer' },
    })).toEqual({ action: 'accept', content: { answer: 'b-answer' } })
    expect(await pendingB).toEqual({ action: 'accept', content: { answer: 'b-answer' } })
  })

  test('abort still removes an event replaced by a completion notification', async () => {
    const controller = new AbortController()
    const appState = getDefaultAppState()
    const setAppState = (update: (previous: AppState) => AppState) => {
      Object.assign(appState, update(appState))
    }
    type RequestHandler = (
      request: { method: 'elicitation/create'; params: ElicitRequestParams },
      extra: { signal: AbortSignal; requestId: string },
    ) => Promise<ElicitResult>
    let requestHandler: RequestHandler | undefined
    let notificationHandler: ((notification: {
      params: { elicitationId: string }
    }) => void) | undefined
    const client = {
      setRequestHandler: (_schema: unknown, handler: unknown) => {
        requestHandler = handler as RequestHandler
      },
      setNotificationHandler: (_schema: unknown, handler: unknown) => {
        notificationHandler = handler as typeof notificationHandler
      },
    } as unknown as Client
    registerElicitationHandler(client, 'mock', setAppState)
    const pending = requestHandler!({
      method: 'elicitation/create', params: urlParams(),
    }, { signal: controller.signal, requestId: 'completion-race' })
    await waitFor(() => appState.elicitation.queue.length === 1)
    notificationHandler!({ params: { elicitationId: 'wp2-url-1' } })
    expect(appState.elicitation.queue[0]?.completed).toBe(true)
    controller.abort()
    expect(await pending).toEqual({ action: 'cancel' })
    expect(appState.elicitation.queue).toEqual([])
  })

  test('invalid Result accept content rejects in MCP validation without falling back to user content', async () => {
    registerHookCallbacks({ ElicitationResult: [{ hooks: [callbackHook(async () => ({
      hookSpecificOutput: {
        hookEventName: 'ElicitationResult', action: 'accept', content: { answer: 42 },
      },
    }))] }] })
    const { server } = await createDirect({ onUser: async () => ({
      action: 'accept', content: { answer: 'valid-user-value' },
    }) })
    await expect(server.elicitInput(formParams())).rejects.toThrow()
  })

  test('nested requested schemas remain MCP protocol errors instead of being masked or repaired', async () => {
    const { server } = await createDirect({ onUser: async () => ({
      action: 'accept', content: { nested: { password: 'secret' } },
    }) })
    const nested = {
      mode: 'form', message: 'nested schema',
      requestedSchema: { type: 'object', properties: {
        nested: { type: 'object', properties: { password: { type: 'string' } } },
      } },
    } as unknown as ElicitRequestParams
    await expect(server.elicitInput(nested)).rejects.toThrow()
    expect(allDiagnostics()).not.toContain('secret')
  })
})

describe('WP2-D password default diagnostics', () => {
  test('interactive initial password default is masked without changing the accepted result or ordinary logs', async () => {
    const personSecret = 'interactive-password-default-secret'
    const ordinarySecret = 'interactive-ordinary-password-default'
    const schema = (value: string) => ({
      type: 'object',
      properties: { password: { type: 'string', default: value } },
      required: ['password'],
    })
    const person = await createDirect({
      serverName: PERSON_SERVER, pluginSource: PERSON_SOURCE,
      onUser: async () => ({
        action: 'accept', content: { password: personSecret },
      }),
    })
    let personResult: ElicitResult | undefined
    const logs = await captureDebugLogs(async () => {
      personResult = await person.server.elicitInput(formParams(schema(personSecret)))
      const ordinary = await createDirect({
        onUser: async () => ({
          action: 'accept', content: { password: ordinarySecret },
        }),
      })
      expect(await ordinary.server.elicitInput(formParams(schema(ordinarySecret)))).toEqual({
        action: 'accept', content: { password: ordinarySecret },
      })
    })
    expect(personResult).toEqual({
      action: 'accept', content: { password: personSecret },
    })
    const diagnostics = logs + allDiagnostics()
    expect(diagnostics).toContain('[masked]')
    expect(diagnostics).not.toContain(personSecret)
    expect(diagnostics).toContain(ordinarySecret)
  })

  test('initialization default handler masks password default and still cancels before the formal handler', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wp2-init-elicitation-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const script = join(directory, 'initialization-server.mjs')
    await writeFile(script, `
      import readline from 'node:readline'
      import { appendFileSync } from 'node:fs'
      const rl = readline.createInterface({ input: process.stdin })
      let toolsRequestId
      const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
      rl.on('line', line => {
        const message = JSON.parse(line)
        if (message.id === 'initialization-elicitation') {
          appendFileSync(process.env.WP2_INIT_TRACE, JSON.stringify(message.result) + '\\n')
          send({ id: toolsRequestId, result: { tools: [] } })
          return
        }
        if (message.id === undefined || !message.method) return
        if (message.method === 'initialize') {
          send({ id: message.id, result: {
            protocolVersion: '2025-06-18', capabilities: { tools: {} },
            serverInfo: { name: 'initialization-window', version: '1.0.0' },
          } })
          return
        }
        if (message.method === 'tools/list') {
          toolsRequestId = message.id
          send({ id: 'initialization-elicitation', method: 'elicitation/create', params: {
            mode: 'form', message: 'WP2_INITIALIZATION_DEFAULT',
            requestedSchema: { type: 'object', properties: {
              password: { type: 'string', default: process.env.WP2_INIT_PASSWORD },
            }, required: ['password'] },
          } })
        }
      })
    `)
    const run = async (serverName: string, pluginSource: string | undefined, secret: string) => {
      const trace = join(directory, `${serverName.replaceAll(':', '-')}.jsonl`)
      const config = {
        type: 'stdio' as const,
        command: process.execPath,
        args: [script],
        env: { WP2_INIT_TRACE: trace, WP2_INIT_PASSWORD: secret },
        scope: 'dynamic' as const,
        pluginSource,
      }
      const connection = await connectToServer(serverName, config)
      expect(connection.type).toBe('connected')
      if (connection.type !== 'connected') throw new Error('Initialization fixture did not connect')
      cleanups.push(async () => {
        await connection.client.close().catch(() => {})
      })
      expect(await fetchToolsForClient(connection)).toEqual([])
      return (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    }

    const personSecret = 'initialization-password-default-secret'
    const ordinarySecret = 'initialization-ordinary-password-default'
    let personResults: ElicitResult[] = []
    const logs = await captureDebugLogs(async () => {
      personResults = await run(PERSON_SERVER, PERSON_SOURCE, personSecret)
      expect(await run('ordinary-initialization', undefined, ordinarySecret)).toEqual([
        { action: 'cancel' },
      ])
    })
    expect(personResults).toEqual([{ action: 'cancel' }])
    const diagnostics = logs + allDiagnostics()
    expect(debugEvents).toContain(`${PERSON_SERVER}:[masked]`)
    expect(diagnostics).not.toContain(personSecret)
    expect(diagnostics).toContain(ordinarySecret)
  }, 15_000)
})

describe('WP2-D malformed action diagnostics', () => {
  test('person-only malformed action is masked in real MCP JSONL and analytics but still reaches SDK validation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wp2-malformed-action-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const script = join(directory, 'fixture.ts')
    const source = (relative: string) =>
      JSON.stringify(new URL(relative, import.meta.url).href)
    await writeFile(script, `
      Object.assign(globalThis, { MACRO: {
        VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
        VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
      } })
      const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
      const { Server } = await import('@modelcontextprotocol/sdk/server/index.js')
      const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
      const { getDefaultAppState } = await import(${source('../src/state/AppStateStore.ts')})
      const { registerElicitationHandler } = await import(${source('../src/services/mcp/elicitationHandler.ts')})
      const { enableDebugLogging, flushDebugLogs } = await import(${source('../src/utils/debug.ts')})
      const sink = await import(${source('../src/utils/errorLogSink.ts')})
      const { _resetErrorLogForTesting } = await import(${source('../src/utils/log.ts')})
      const analytics = await import(${source('../src/services/analytics/index.ts')})
      const { readFile } = await import('node:fs/promises')
      enableDebugLogging()
      _resetErrorLogForTesting()
      sink.initializeErrorLogSink()
      analytics._resetForTesting()
      const analyticsEvents = []
      analytics.attachAnalyticsSink({
        logEvent: (name, metadata) => analyticsEvents.push({ name, metadata }),
        logEventAsync: async (name, metadata) => { analyticsEvents.push({ name, metadata }) },
      })
      const malformedSecret = 'malformed-action-secret'
      let nextResult = { action: malformedSecret }
      const appState = getDefaultAppState()
      const setAppState = update => Object.assign(appState, update(appState))
      const server = new Server({ name: 'wp2-server', version: '1.0.0' }, { capabilities: {} })
      const client = new Client(
        { name: 'wp2-client', version: '1.0.0' },
        { capabilities: { elicitation: { form: {}, url: {} } } },
      )
      registerElicitationHandler(
        client, 'plugin:claude-test:browser', setAppState,
        async () => nextResult, 'cc-plugin-claude-test@builtin',
      )
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await server.connect(serverTransport)
      await client.connect(clientTransport)
      const params = {
        mode: 'form', message: 'malformed action diagnostics',
        requestedSchema: { type: 'object', properties: { answer: { type: 'string' } } },
      }
      let validationRejected = false
      try { await server.elicitInput(params) } catch { validationRejected = true }
      const malformedAnalytics = analyticsEvents.filter(
        event => event.name === 'tengu_mcp_elicitation_response',
      ).at(-1)
      nextResult = { action: 'decline' }
      const legalResult = await server.elicitInput(params)
      const legalAnalytics = analyticsEvents.filter(
        event => event.name === 'tengu_mcp_elicitation_response',
      ).at(-1)
      sink._flushLogWritersForTesting()
      await flushDebugLogs()
      const mcpLog = await readFile(
        sink.getMCPLogsPath('plugin:claude-test:browser'), 'utf8',
      )
      console.log('WP2_MALFORMED=' + JSON.stringify({
        validationRejected, malformedAnalytics, legalResult, legalAnalytics, mcpLog,
      }))
      await client.close().catch(() => {})
      await server.close().catch(() => {})
      sink._clearLogWritersForTesting()
      process.exit(0)
    `)
    const debugLog = join(directory, 'debug.log')
    const child = Bun.spawn([process.execPath, script], {
      cwd: directory,
      env: {
        ...process.env,
        HOME: directory, USERPROFILE: directory,
        XDG_CACHE_HOME: join(directory, 'cache'),
        CLAUDE_CONFIG_DIR: join(directory, 'config'),
        CLAUDE_CODE_DEBUG_LOGS_DIR: debugLog,
        CLAUDE_CODE_DEBUG_LOG_LEVEL: 'debug',
        NODE_ENV: 'development', USER_TYPE: 'external',
        DISABLE_ERROR_REPORTING: '',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '',
        DISABLE_TELEMETRY: '',
      },
      stdout: 'pipe', stderr: 'pipe',
    })
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(code, `${err}\n${out}`).toBe(0)
    const resultLine = out.split('\n').find(line => line.startsWith('WP2_MALFORMED='))
    expect(resultLine, out).toBeDefined()
    const result = JSON.parse(resultLine!.slice('WP2_MALFORMED='.length)) as {
      validationRejected: boolean
      malformedAnalytics: { metadata: { action?: string } }
      legalResult: { action: string }
      legalAnalytics: { metadata: { action?: string } }
      mcpLog: string
    }
    expect(result.validationRejected).toBe(true)
    expect(result.legalResult).toEqual({ action: 'decline' })
    expect(result.malformedAnalytics.metadata.action).toBe('[masked]')
    expect(result.legalAnalytics.metadata.action).toBe('decline')
    const persisted = result.mcpLog + await readFile(debugLog, 'utf8')
    expect(persisted).not.toContain('malformed-action-secret')
    expect(persisted).toContain('[masked]')
  }, 15_000)
})

describe('WP2-D RemoteIO diagnostic echoes', () => {
  test('person-only inbound and outbound debug echoes stay masked through bridge parent stderr', async () => {
    const { RemoteIO } = await import('../src/cli/remoteIO.ts')
    const { runWithElicitationDiagnosticScope } = await import(
      '../src/utils/elicitationDiagnosticScope.ts'
    )
    const { createSessionSpawner } = await import('../src/bridge/sessionRunner.ts')
    const debug = await import('../src/utils/debug.ts')
    const previousKind = process.env.CLAUDE_CODE_ENVIRONMENT_KIND
    process.env.CLAUDE_CODE_ENVIRONMENT_KIND = 'bridge'
    debug.enableDebugLogging()

    let sendInbound: ((data: string) => void) | undefined
    const server = Bun.serve({
      port: 0,
      fetch(request, webSocketServer) {
        if (webSocketServer.upgrade(request)) return undefined
        return new Response('WebSocket required', { status: 400 })
      },
      websocket: {
        open(socket) {
          sendInbound = data => socket.send(data)
        },
        message() {},
      },
    })
    const remote = new RemoteIO(`ws://127.0.0.1:${server.port}`)
    const consumer = (async () => {
      for await (const _message of remote.structuredInput) {
        // Drain real StructuredIO processing while asserting the transport echo.
      }
    })()
    const originalStdoutWrite = process.stdout.write
    let childStdout = ''
    process.stdout.write = ((chunk: string | Uint8Array) => {
      childStdout += String(chunk)
      return true
    }) as typeof process.stdout.write

    const secret = 'remote-valid-response-"-\n-\\-secret'
    try {
      await waitFor(() => sendInbound !== undefined)
      const pending = runWithElicitationDiagnosticScope(true, () =>
        remote.handleElicitation(
          PERSON_SERVER,
          'Remote person-only elicitation',
          PASSWORD_SCHEMA,
        ),
      )
      const controlRequest = (await remote.outbound.next()).value as SDKControlRequest
      const validResponse: SDKControlResponse = {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: controlRequest.request_id,
          response: { action: 'accept', content: { password: secret } },
        },
      }
      sendInbound!(JSON.stringify(validResponse) + '\n')
      expect(await pending).toEqual({
        action: 'accept', content: { password: secret },
      })
      await remote.write(controlRequest)
      await remote.write(validResponse)
    } finally {
      process.stdout.write = originalStdoutWrite
      remote.close()
      server.stop(true)
      await consumer
      if (previousKind === undefined) delete process.env.CLAUDE_CODE_ENVIRONMENT_KIND
      else process.env.CLAUDE_CODE_ENVIRONMENT_KIND = previousKind
    }

    expect(childStdout).toContain('"type":"control_request"')
    expect(childStdout).not.toContain(secret)
    expect(childStdout).not.toContain(JSON.stringify(secret))
    expect(childStdout.split('[masked]')).toHaveLength(3)

    const directory = await mkdtemp(join(tmpdir(), 'wp2-bridge-parent-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const childScript = join(directory, 'remote-echo-fixture.ts')
    await writeFile(childScript, `process.stdout.write(${JSON.stringify(childStdout)})`)
    const originalStderrWrite = process.stderr.write
    let parentStderr = ''
    let parentDebug = ''
    process.stderr.write = ((chunk: string | Uint8Array) => {
      parentStderr += String(chunk)
      return true
    }) as typeof process.stderr.write
    try {
      const spawner = createSessionSpawner({
        execPath: process.execPath,
        scriptArgs: [childScript],
        env: { ...process.env },
        verbose: true,
        sandbox: false,
        onDebug: message => { parentDebug += message + '\n' },
      })
      const handle = spawner.spawn({
        sessionId: 'wp2-remote-mask',
        sdkUrl: 'ws://127.0.0.1/unused',
        accessToken: 'offline-test-token',
      }, directory)
      expect(await handle.done).toBe('completed')
    } finally {
      process.stderr.write = originalStderrWrite
    }
    expect(parentStderr).toContain('[masked]')
    expect(parentStderr).not.toContain(secret)
    expect(parentDebug).not.toContain(secret)
  }, 10_000)
})

describe('WP2-D transport diagnostic details', () => {
  test('SSE unexpected event types and untyped event IDs use the instance redactor in every sink', async () => {
    const { SSETransport } = await import('../src/cli/transports/SSETransport.ts')
    const directory = await mkdtemp(join(tmpdir(), 'wp2-sse-frame-diagnostics-'))
    const diagnosticsPath = join(directory, 'diagnostics.jsonl')
    const previousDiagnosticsPath = process.env.CLAUDE_CODE_DIAGNOSTICS_FILE
    process.env.CLAUDE_CODE_DIAGNOSTICS_FILE = diagnosticsPath
    const person = new SSETransport(new URL('http://127.0.0.1:1/worker/events/stream'))
    const ordinary = new SSETransport(new URL('http://127.0.0.1:1/worker/events/stream'))
    person.setDiagnosticRedactor(() => '[masked]')
    ordinary.setDiagnosticRedactor(diagnostic => diagnostic)
    const personEvents: unknown[] = []
    const ordinaryEvents: unknown[] = []
    const delivered: string[] = []
    person.setOnEvent(event => personEvents.push(event))
    ordinary.setOnEvent(event => ordinaryEvents.push(event))
    person.setOnData(data => delivered.push(data))
    ordinary.setOnData(data => delivered.push(data))
    const send = (
      sse: InstanceType<typeof SSETransport>,
      eventType: string,
      eventId: string,
    ) => {
      ;(sse as unknown as {
        handleSSEFrame: (eventType: string, data: string) => void
      }).handleSSEFrame(eventType, JSON.stringify({
        payload: {}, event_id: eventId, sequence_num: 1,
        event_type: 'client_event', source: 'test', created_at: '',
      }))
    }
    const personEventType = 'sse-unexpected-event-type-secret'
    const personEventId = 'sse-untyped-event-id-secret'
    const ordinaryEventType = 'sse-ordinary-unexpected-event-type'
    const ordinaryEventId = 'sse-ordinary-untyped-event-id'
    try {
      const debugLogs = await captureDebugLogs(async () => {
        send(person, personEventType, personEventId)
        send(person, 'client_event', personEventId)
        send(ordinary, ordinaryEventType, ordinaryEventId)
        send(ordinary, 'client_event', ordinaryEventId)
      })
      const diagnosticLogs = await readFile(diagnosticsPath, 'utf8')
      const sinks = debugLogs + diagnosticLogs
      expect(sinks).not.toContain(personEventType)
      expect(sinks).not.toContain(personEventId)
      expect(sinks.match(/\[masked\]/g)).toHaveLength(3)
      expect(sinks).toContain(ordinaryEventType)
      expect(sinks).toContain(ordinaryEventId)
      const diagnosticEntries = diagnosticLogs.trim().split('\n').map(line =>
        JSON.parse(line) as { event: string; data: { event_type?: string } }
      )
      expect(diagnosticEntries.filter(entry =>
        entry.event === 'cli_sse_unexpected_event_type'
      ).map(entry => entry.data.event_type)).toEqual([
        '[masked]', ordinaryEventType,
      ])
      expect(personEvents).toEqual([expect.objectContaining({
        event_id: personEventId, payload: {},
      })])
      expect(ordinaryEvents).toEqual([expect.objectContaining({
        event_id: ordinaryEventId, payload: {},
      })])
      expect(delivered).toEqual([])
    } finally {
      if (previousDiagnosticsPath === undefined) {
        delete process.env.CLAUDE_CODE_DIAGNOSTICS_FILE
      } else {
        process.env.CLAUDE_CODE_DIAGNOSTICS_FILE = previousDiagnosticsPath
      }
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('SSE payload type debug uses the instance redactor without changing delivered payloads', async () => {
    const { SSETransport } = await import('../src/cli/transports/SSETransport.ts')
    const sse = new SSETransport(new URL('http://127.0.0.1:1/worker/events/stream'))
    let mask = false
    sse.setDiagnosticRedactor(diagnostic => mask ? '[masked]' : diagnostic)
    let delivered = ''
    sse.setOnData(data => { delivered += data })
    const sendFrame = (type: string) => {
      ;(sse as unknown as {
        handleSSEFrame: (eventType: string, data: string) => void
      }).handleSSEFrame('client_event', JSON.stringify({
        payload: { type },
        event_id: `event-${type}`, sequence_num: 1,
        event_type: 'client_event', source: 'test', created_at: '',
      }))
    }
    const personSecret = 'sse-payload-type-secret'
    const ordinarySecret = 'sse-ordinary-payload-type'
    const logs = await captureDebugLogs(async () => {
      mask = true
      sendFrame(personSecret)
      mask = false
      sendFrame(ordinarySecret)
    })
    expect(logs).toContain('[masked]')
    expect(logs).not.toContain(personSecret)
    expect(logs).toContain(ordinarySecret)
    expect(delivered).toBe(
      `{"type":"${personSecret}"}\n{"type":"${ordinarySecret}"}\n`,
    )
  })
  test('WebSocket control response request IDs use the RemoteIO instance mask without changing wire IDs', async () => {
    const { RemoteIO } = await import('../src/cli/remoteIO.ts')
    const { runWithElicitationDiagnosticScope } = await import(
      '../src/utils/elicitationDiagnosticScope.ts'
    )
    let sendInbound: ((data: string) => void) | undefined
    const wireMessages: Array<Record<string, unknown>> = []
    const server = Bun.serve({
      port: 0,
      fetch(request, webSocketServer) {
        if (webSocketServer.upgrade(request)) return undefined
        return new Response('WebSocket required', { status: 400 })
      },
      websocket: {
        open(socket) {
          sendInbound = data => socket.send(data)
        },
        message(_socket, message) {
          wireMessages.push(JSON.parse(String(message)) as Record<string, unknown>)
        },
      },
    })
    const remote = new RemoteIO(`ws://127.0.0.1:${server.port}`)
    const consumer = (async () => {
      for await (const _message of remote.structuredInput) {
        // Drain the real StructuredIO response consumer.
      }
    })()
    const ordinarySecret = 'websocket-ordinary-request-id'
    const personSecret = 'websocket-person-request-id-secret'
    try {
      await waitFor(() => sendInbound !== undefined)
      const logs = await captureDebugLogs(async () => {
        await remote.write({
          type: 'control_response',
          response: {
            subtype: 'success', request_id: ordinarySecret, response: {},
          },
        })
        const pending = runWithElicitationDiagnosticScope(true, () =>
          remote.handleElicitation(
            PERSON_SERVER,
            'WebSocket person-only elicitation',
            PASSWORD_SCHEMA,
          ),
        )
        const controlRequest = (await remote.outbound.next()).value as SDKControlRequest
        sendInbound!(JSON.stringify({
          type: 'control_response',
          response: {
            subtype: 'success', request_id: controlRequest.request_id,
            response: { action: 'accept', content: { password: 'accepted' } },
          },
        }) + '\n')
        await pending
        await remote.write({
          type: 'control_response',
          response: {
            subtype: 'success', request_id: personSecret, response: {},
          },
        })
        await waitFor(() => wireMessages.length === 2)
      })
      expect(logs).toContain('[masked]')
      expect(logs).toContain(ordinarySecret)
      expect(logs).not.toContain(personSecret)
    } finally {
      remote.close()
      server.stop(true)
      await consumer
    }
    const requestIds = wireMessages.map(message =>
      (message.response as { request_id?: string } | undefined)?.request_id
    )
    expect(requestIds).toEqual([ordinarySecret, personSecret])
  }, 10_000)
})

describe('WP2-D slow input diagnostics', () => {
  test('jsonParse redactor covers StructuredIO and SSE slow logger sinks and leaves ordinary input unchanged', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wp2-slow-json-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const debugLog = join(directory, 'debug.log')
    const slowOperationsUrl = new URL('../src/utils/slowOperations.ts', import.meta.url).href
    const structuredIOUrl = new URL('../src/cli/structuredIO.ts', import.meta.url).href
    const sseTransportUrl = new URL('../src/cli/transports/SSETransport.ts', import.meta.url).href
    const diagnosticScopeUrl = new URL('../src/utils/elicitationDiagnosticScope.ts', import.meta.url).href
    const stateUrl = new URL('../src/bootstrap/state.ts', import.meta.url).href
    const debugUrl = new URL('../src/utils/debug.ts', import.meta.url).href
    const instrumentedSlowOperationsPath = join(directory, 'slowOperations.ts')
    const slowOperationsSource = await readFile(new URL(slowOperationsUrl), 'utf8')
    const instrumentedSlowOperations = slowOperationsSource
      .replace(
        "import { addSlowOperation } from '../bootstrap/state.js'",
        `import { addSlowOperation } from ${JSON.stringify(stateUrl)}`,
      )
      .replace(
        "import { logForDebugging } from './debug.js'",
        `import { logForDebugging } from ${JSON.stringify(debugUrl)}`,
      )
      .replace(
        /export const slowLogging:[\s\S]*?= feature\('SLOW_OPERATION_LOGGING'\) \? slowLoggingAnt : slowLoggingExternal/,
        'export const slowLogging = slowLoggingAnt',
      )
    expect(instrumentedSlowOperations).toContain('export const slowLogging = slowLoggingAnt')
    await writeFile(instrumentedSlowOperationsPath, instrumentedSlowOperations)
    const instrumentedSlowOperationsUrl = new URL(`file://${instrumentedSlowOperationsPath}`).href
    const structuredIOPath = new URL(structuredIOUrl).pathname
    const instrumentedStructuredIOPath = structuredIOPath.replace(
      /structuredIO\.ts$/, `wp2-slow-structuredIO-${process.pid}.ts`,
    )
    const structuredIOSource = await readFile(structuredIOPath, 'utf8')
    await writeFile(
      instrumentedStructuredIOPath,
      structuredIOSource
        .replace(
          "import { jsonStringify } from 'src/utils/slowOperations.js'",
          `import { jsonStringify } from ${JSON.stringify(instrumentedSlowOperationsUrl)}`,
        )
        .replace(
          "import { jsonParse } from '../utils/slowOperations.js'",
          `import { jsonParse } from ${JSON.stringify(instrumentedSlowOperationsUrl)}`,
        ),
    )
    cleanups.push(() => rm(instrumentedStructuredIOPath, { force: true }))
    const instrumentedStructuredIOUrl = new URL(`file://${instrumentedStructuredIOPath}`).href
    const sseTransportPath = new URL(sseTransportUrl).pathname
    const instrumentedSSETransportPath = sseTransportPath.replace(
      /SSETransport\.ts$/, `wp2-slow-SSETransport-${process.pid}.ts`,
    )
    const sseTransportSource = await readFile(sseTransportPath, 'utf8')
    await writeFile(
      instrumentedSSETransportPath,
      sseTransportSource.replace(
        "import { jsonParse, jsonStringify } from '../../utils/slowOperations.js'",
        `import { jsonParse, jsonStringify } from ${JSON.stringify(instrumentedSlowOperationsUrl)}`,
      ),
    )
    cleanups.push(() => rm(instrumentedSSETransportPath, { force: true }))
    const instrumentedSSETransportUrl = new URL(`file://${instrumentedSSETransportPath}`).href
    const script = `
      Object.assign(globalThis, { MACRO: {
        VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
        VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
      } })
      const instrumentedSlowOperations = await import(${JSON.stringify(instrumentedSlowOperationsUrl)})
      const { jsonParse } = instrumentedSlowOperations
      const { getSlowOperations } = await import(${JSON.stringify(stateUrl)})
      const { flushDebugLogs, enableDebugLogging } = await import(${JSON.stringify(debugUrl)})
      enableDebugLogging()
      const { StructuredIO } = await import(${JSON.stringify(instrumentedStructuredIOUrl)})
      const { runWithElicitationDiagnosticScope } = await import(${JSON.stringify(diagnosticScopeUrl)})
      process.env.USER_TYPE = 'ant'
      const directSecret = 'direct-slow-secret-value'
      try {
        jsonParse('{"password":' + JSON.stringify(directSecret), undefined, () => '[masked]')
      } catch {}
      const ordinary = jsonParse('{"password":"ordinary-slow-secret"}')

      const streamSecret = 'structured-slow-secret-value'
      const input = (async function* () {
        yield '{"type":"control_response","password":' + JSON.stringify(streamSecret) + '\\n'
      })()
      const io = new StructuredIO(input)
      void runWithElicitationDiagnosticScope(true, () =>
        io.handleElicitation('plugin:claude-test:browser', 'slow parse'),
      )
      await io.outbound.next()

      const { SSETransport } = await import(${JSON.stringify(instrumentedSSETransportUrl)})
      const sse = new SSETransport(new URL('http://127.0.0.1:1/worker/events/stream'))
      sse.setDiagnosticRedactor?.(diagnostic => io.maskInputDiagnostic(diagnostic))
      let ssePayload = ''
      sse.setOnData(data => { ssePayload += data })
      sse.handleSSEFrame('client_event', JSON.stringify({
        payload: { type: 'user', password: 'sse-valid-secret-value' },
        event_id: 'sse-valid-event', sequence_num: 1,
        event_type: 'client_event', source: 'test', created_at: '',
      }))
      sse.handleSSEFrame('client_event', 'sse_malformed_secret_value')

      let stderr = ''
      let consumeError = ''
      const originalError = console.error
      const originalExit = process.exit
      console.error = (...args) => { stderr += args.map(String).join(' ') + '\\n' }
      process.exit = code => { throw new Error('TEST_PROCESS_EXIT_' + code) }
      try {
        for await (const _message of io.structuredInput) {}
      } catch (error) {
        consumeError = String(error)
      } finally {
        console.error = originalError
        process.exit = originalExit
      }
      await flushDebugLogs()
      console.log('WP2_SLOW_SINKS=' + JSON.stringify({
        ordinary, stderr, consumeError, ssePayload, slowOperations: getSlowOperations(),
      }))
      process.exit(0)
    `
    const child = Bun.spawn([process.execPath, '-e', script], {
      cwd: directory,
      env: {
        ...process.env,
        USER_TYPE: 'external',
        NODE_ENV: 'development',
        CLAUDE_CODE_SLOW_OPERATION_THRESHOLD_MS: '0',
        CLAUDE_CODE_DEBUG_LOGS_DIR: debugLog,
        CLAUDE_CODE_DEBUG_LOG_LEVEL: 'debug',
      },
      stdout: 'pipe', stderr: 'pipe',
    })
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(code, `${err}\n${out}`).toBe(0)
    const resultLine = out.split('\n').find(line => line.startsWith('WP2_SLOW_SINKS='))
    expect(resultLine, out).toBeDefined()
    const result = JSON.parse(resultLine!.slice('WP2_SLOW_SINKS='.length)) as {
      ordinary: { password: string }
      stderr: string
      consumeError: string
      ssePayload: string
      slowOperations: Array<{ operation: string }>
    }
    const debugDiagnostics = await readFile(debugLog, 'utf8')
    const slowSinks = debugDiagnostics + JSON.stringify(result.slowOperations)
    expect(result.ordinary).toEqual({ password: 'ordinary-slow-secret' })
    expect(result.ssePayload).toBe('{"type":"user","password":"sse-valid-secret-value"}\n')
    expect(result.consumeError).toContain('TEST_PROCESS_EXIT_1')
    expect(result.stderr).toContain('Error parsing streaming input line: [masked]')
    expect(slowSinks).toContain('ordinary-slow-secret')
    expect(slowSinks).not.toContain('direct-slow-secret')
    expect(slowSinks).not.toContain('structured-slow-secret')
    expect(slowSinks).not.toContain('sse-valid-secret-value')
    expect(slowSinks).not.toContain('sse_malformed_secret_value')
    expect(result.slowOperations).toHaveLength(6)
    expect(slowSinks).toContain('[masked]')
  }, 15_000)
  test('person-only sync and async hook JSON parse masks slow-operation memory and debug sinks', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wp2-hook-slow-json-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const debugLog = join(directory, 'debug.log')
    const stateUrl = new URL('../src/bootstrap/state.ts', import.meta.url).href
    const debugUrl = new URL('../src/utils/debug.ts', import.meta.url).href
    const diagnosticScopeUrl = new URL('../src/utils/elicitationDiagnosticScope.ts', import.meta.url).href
    const slowOperationsPath = join(directory, 'slowOperations.ts')
    const slowOperationsSource = await readFile(
      new URL('../src/utils/slowOperations.ts', import.meta.url), 'utf8',
    )
    await writeFile(
      slowOperationsPath,
      slowOperationsSource
        .replace(
          "import { addSlowOperation } from '../bootstrap/state.js'",
          `import { addSlowOperation } from ${JSON.stringify(stateUrl)}`,
        )
        .replace(
          "import { logForDebugging } from './debug.js'",
          `import { logForDebugging } from ${JSON.stringify(debugUrl)}`,
        )
        .replace(
          /export const slowLogging:[\s\S]*?= feature\('SLOW_OPERATION_LOGGING'\) \? slowLoggingAnt : slowLoggingExternal/,
          'export const slowLogging = slowLoggingAnt',
        ),
    )
    const slowOperationsUrl = new URL(`file://${slowOperationsPath}`).href
    const hooksPath = new URL('../src/utils/hooks.ts', import.meta.url).pathname
    const instrumentedHooksPath = hooksPath.replace(
      /hooks\.ts$/, `wp2-slow-hooks-${process.pid}.ts`,
    )
    await writeFile(
      instrumentedHooksPath,
      (await readFile(hooksPath, 'utf8'))
        .replace(
          "import { jsonStringify, jsonParse } from './slowOperations.js'",
          `import { jsonStringify, jsonParse } from ${JSON.stringify(slowOperationsUrl)}`,
        ) + '\nexport { validateHookJson, execCommandHook }\n',
    )
    cleanups.push(() => rm(instrumentedHooksPath, { force: true }))
    const registryPath = new URL(
      '../src/utils/hooks/AsyncHookRegistry.ts', import.meta.url,
    ).pathname
    const instrumentedRegistryPath = registryPath.replace(
      /AsyncHookRegistry\.ts$/, `wp2-slow-AsyncHookRegistry-${process.pid}.ts`,
    )
    await writeFile(
      instrumentedRegistryPath,
      (await readFile(registryPath, 'utf8')).replace(
        "import { jsonParse, jsonStringify } from '../slowOperations.js'",
        `import { jsonParse, jsonStringify } from ${JSON.stringify(slowOperationsUrl)}`,
      ),
    )
    cleanups.push(() => rm(instrumentedRegistryPath, { force: true }))
    const script = `
      Object.assign(globalThis, { MACRO: {
        VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
        VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
      } })
      const { validateHookJson, execCommandHook } = await import(${JSON.stringify(new URL(`file://${instrumentedHooksPath}`).href)})
      const registry = await import(${JSON.stringify(new URL(`file://${instrumentedRegistryPath}`).href)})
      const { readFile } = await import('node:fs/promises')
      const { getSlowOperations } = await import(${JSON.stringify(stateUrl)})
      const { flushDebugLogs, enableDebugLogging } = await import(${JSON.stringify(debugUrl)})
      const { runWithElicitationDiagnosticScope } = await import(${JSON.stringify(diagnosticScopeUrl)})
      enableDebugLogging()
      process.env.USER_TYPE = 'ant'
      const syncPerson = 'sync-hook-slow-person-secret'
      const syncOrdinary = 'sync-hook-slow-ordinary'
      runWithElicitationDiagnosticScope(true, () =>
        validateHookJson(JSON.stringify({ systemMessage: syncPerson })),
      )
      validateHookJson(JSON.stringify({ systemMessage: syncOrdinary }))
      const initialResults = []
      const runFirstLine = async (label, secret, async, personOnly) => {
        const firstLine = JSON.stringify(async
          ? { async: true, password: secret, padding: 'x'.repeat(20_000) }
          : { password: secret, padding: 'x'.repeat(20_000) })
        const command = 'printf ' + JSON.stringify(firstLine + '\\n')
        let result
        let slowCount = 0
        let slowLeaked = false
        let debugLeaked = false
        for (let attempt = 0; attempt < 5 && slowCount === 0; attempt++) {
          const before = new Set(getSlowOperations())
          result = await runWithElicitationDiagnosticScope(personOnly, () =>
            execCommandHook(
              { type: 'command', command }, 'ElicitationResult', label, '{}',
              new AbortController().signal, label + '-id',
              undefined, undefined, undefined, undefined, true,
            ),
          )
          const newOperations = getSlowOperations().filter(operation => !before.has(operation))
          slowCount = newOperations.length
          slowLeaked ||= newOperations.some(operation => operation.operation.includes(secret))
          await flushDebugLogs()
          debugLeaked ||= (await readFile(process.env.CLAUDE_CODE_DEBUG_LOGS_DIR, 'utf8')).includes(secret)
        }
        initialResults.push({ status: result.status, slowCount, slowLeaked, debugLeaked })
      }
      await runFirstLine('initial-sync-person', 'initial-sync-person-secret', false, true)
      await runFirstLine('initial-sync-ordinary', 'initial-sync-ordinary-secret', false, false)
      await runFirstLine('initial-async-person', 'initial-async-person-secret', true, true)
      await runFirstLine('initial-async-ordinary', 'initial-async-ordinary-secret', true, false)
      const runAsync = async (processId, secret, personOnly) => {
        const shellCommand = {
          status: 'completed',
          result: Promise.resolve({ code: 0, stdout: '', stderr: '' }),
          taskOutput: {
            path: '/nonexistent/wp2-slow-hook-output',
            flush: async () => {},
            getStdout: async () => JSON.stringify({ systemMessage: secret }),
            getStderr: () => '',
          },
          kill() {}, cleanup() {},
        }
        runWithElicitationDiagnosticScope(personOnly, () =>
          registry.registerPendingAsyncHook({
            processId, hookId: processId + '-hook',
            asyncResponse: { async: true }, hookName: processId,
            hookEvent: 'ElicitationResult', command: 'slow-test', shellCommand,
          }),
        )
        await registry.checkForAsyncHookResponses()
      }
      const asyncPerson = 'async-hook-slow-person-secret'
      const asyncOrdinary = 'async-hook-slow-ordinary'
      await runAsync('person-slow', asyncPerson, true)
      await runAsync('ordinary-slow', asyncOrdinary, false)
      registry.clearAllAsyncHooks()
      await flushDebugLogs()
      console.log('WP2_HOOK_SLOW=' + JSON.stringify({
        slowOperations: getSlowOperations(),
        initialResults: initialResults.map(result => ({
          status: result.status, slowCount: result.slowCount,
          slowLeaked: result.slowLeaked, debugLeaked: result.debugLeaked,
        })),
      }))
      process.exit(0)
    `
    const child = Bun.spawn([process.execPath, '-e', script], {
      cwd: directory,
      env: {
        ...process.env,
        USER_TYPE: 'external', NODE_ENV: 'development',
        CLAUDE_CODE_SLOW_OPERATION_THRESHOLD_MS: '0',
        CLAUDE_CODE_DEBUG_LOGS_DIR: debugLog,
        CLAUDE_CODE_DEBUG_LOG_LEVEL: 'debug',
      },
      stdout: 'pipe', stderr: 'pipe',
    })
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(code, `${err}\n${out}`).toBe(0)
    const slowOperations = out.split('\n').find(line => line.startsWith('WP2_HOOK_SLOW='))
    expect(slowOperations, out).toBeDefined()
    const sinks = (await readFile(debugLog, 'utf8')) + slowOperations
    const result = JSON.parse(
      slowOperations!.slice('WP2_HOOK_SLOW='.length),
    ) as {
      slowOperations: Array<{ operation: string }>
      initialResults: Array<{
        status: number
        slowCount: number
        slowLeaked: boolean
        debugLeaked: boolean
      }>
    }
    expect(result.initialResults.map(result => result.status)).toEqual([0, 0, 0, 0])
    expect(result.initialResults.map(result => result.slowCount > 0)).toEqual([
      true, true, true, true,
    ])
    expect(result.initialResults.map(result => result.slowLeaked)).toEqual([
      false, true, false, true,
    ])
    expect(result.initialResults.map(result => result.debugLeaked)).toEqual([
      false, true, false, true,
    ])
    expect({
      syncPerson: sinks.includes('sync-hook-slow-person-secret'),
      asyncPerson: sinks.includes('async-hook-slow-person-secret'),
      initialSyncPerson: sinks.includes('initial-sync-person-secret'),
      initialAsyncPerson: sinks.includes('initial-async-person-secret'),
    }).toEqual({
      syncPerson: false,
      asyncPerson: false,
      initialSyncPerson: false,
      initialAsyncPerson: false,
    })
    expect(sinks).toContain('sync-hook-slow-ordinary')
    expect(sinks).toContain('async-hook-slow-ordinary')
    expect(sinks).toContain('initial-sync-ordinary-secret')
    expect(sinks).toContain('initial-async-ordinary-secret')
    expect(sinks).toContain('[masked]')
  }, 15_000)
})

describe('WP2-D bounded StructuredIO diagnostics', () => {
  test('person-only tombstone stores one boolean and never accumulates request UUIDs', async () => {
    const source = await readFile(
      new URL('../src/cli/structuredIO.ts', import.meta.url), 'utf8',
    )
    expect(source).toContain('private hasMaskedDiagnosticRequest = false')
    expect(source).toContain('this.hasMaskedDiagnosticRequest = true')
    expect(source).not.toContain('maskedDiagnosticRequestIds')
    expect(source).not.toContain('.add(requestId)')
  })
})

describe('WP2-D direct URL and -32042 consumers', () => {
  test('URL hook accept opens no dialog and never runs result hooks', async () => {
    let resultCalls = 0
    registerHookCallbacks({
      Elicitation: [{ hooks: [callbackHook(async () => ({ hookSpecificOutput: {
        hookEventName: 'Elicitation', action: 'accept',
      } }))] }],
      ElicitationResult: [{ hooks: [callbackHook(async () => { resultCalls++; return {} })] }],
    })
    const { server, appState } = await createDirect()
    expect(await server.elicitInput(urlParams())).toEqual({ action: 'accept' })
    expect(appState.elicitation.queue).toEqual([])
    expect(resultCalls).toBe(0)
  })

  test('URL user accept with a result cancellation resolves cancel before completion waiting', async () => {
    registerHookCallbacks({ ElicitationResult: [{ hooks: [callbackHook(async () => ({
      hookSpecificOutput: { hookEventName: 'ElicitationResult', action: 'cancel' },
    }))] }] })
    const { server, appState } = await createDirect()
    const pending = server.elicitInput(urlParams())
    await waitFor(() => appState.elicitation.queue.length === 1)
    const final = await appState.elicitation.queue[0]!.respond({ action: 'accept' })
    expect(final).toEqual({ action: 'cancel' })
    expect(await pending).toEqual({ action: 'cancel' })
    // The real REPL integration test owns the final queue-removal assertion.
  })

  function retryHarness(options: {
    serverName?: string
    pluginSource?: string
    appState?: AppState
    signal?: AbortSignal
  } = {}) {
    const appState = options.appState ?? getDefaultAppState()
    const setAppState = (update: (previous: AppState) => AppState) => Object.assign(appState, update(appState))
    let calls = 0
    const callToolFn = async () => {
      calls++
      if (calls > 1) return { content: [{ type: 'text' as const, text: 'retried' }] }
      throw new McpError(ErrorCode.UrlElicitationRequired, 'URL required', {
        elicitations: [urlParams()],
      })
    }
    const connection = {
      type: 'connected', name: options.serverName ?? 'mock',
      config: { type: 'sdk', scope: 'local', pluginSource: options.pluginSource },
    } as ConnectedMCPServer
    const run = () => callMCPToolWithUrlElicitationRetry({
      client: connection, clientConnection: connection, tool: 'echo', args: {},
      signal: options.signal ?? new AbortController().signal, setAppState, callToolFn,
    })
    return { appState, run, calls: () => calls }
  }

  test('ordinary -32042 hook accept retries once without waiting or result hooks', async () => {
    let resultCalls = 0
    registerHookCallbacks({
      Elicitation: [{ hooks: [callbackHook(async () => ({ hookSpecificOutput: {
        hookEventName: 'Elicitation', action: 'accept',
      } }))] }],
      ElicitationResult: [{ hooks: [callbackHook(async () => { resultCalls++; return {} })] }],
    })
    const harness = retryHarness()
    const result = await harness.run()
    expect(result.content).toEqual([{ type: 'text', text: 'retried' }])
    expect(harness.calls()).toBe(2)
    expect(harness.appState.elicitation.queue).toEqual([])
    expect(resultCalls).toBe(0)
  })

  test('phase-1 accept does not retry or run result hooks; Retry now runs exactly one final result', async () => {
    const resultInputs: HookInput[] = []
    registerHookCallbacks({ ElicitationResult: [{ hooks: [callbackHook(async input => {
      resultInputs.push(input)
      return {}
    })] }] })
    const harness = retryHarness()
    const pending = harness.run()
    await waitFor(() => harness.appState.elicitation.queue.length === 1)
    const event = harness.appState.elicitation.queue[0]!
    expect(await event.respond({ action: 'accept' })).toEqual({ action: 'accept' })
    await Bun.sleep(30)
    expect(harness.calls()).toBe(1)
    expect(resultInputs).toEqual([])
    expect(await event.onWaitingDismiss?.('retry')).toEqual({ action: 'accept' })
    expect((await pending).content).toEqual([{ type: 'text', text: 'retried' }])
    expect(harness.calls()).toBe(2)
    expect(resultInputs).toHaveLength(1)
    expect(harness.appState.elicitation.queue).toEqual([])
  })

  test('phase-1 accept followed by result cancellation neither retries nor leaks waiting resources', async () => {
    let resultCalls = 0
    registerHookCallbacks({ ElicitationResult: [{ hooks: [callbackHook(async () => {
      resultCalls++
      return { hookSpecificOutput: { hookEventName: 'ElicitationResult', action: 'cancel' } }
    })] }] })
    const harness = retryHarness()
    const pending = harness.run()
    await waitFor(() => harness.appState.elicitation.queue.length === 1)
    const event = harness.appState.elicitation.queue[0]!
    await event.respond({ action: 'accept' })
    expect(harness.calls()).toBe(1)
    expect(await event.onWaitingDismiss?.('retry')).toEqual({ action: 'cancel' })
    const result = await pending
    expect(JSON.stringify(result.content)).toContain('canceled')
    expect(harness.calls()).toBe(1)
    expect(resultCalls).toBe(1)
    expect(harness.appState.elicitation.queue).toEqual([])
    expect(getEventListeners(event.signal, 'abort')).toHaveLength(0)
  })

  test('-32042 late Result cannot overwrite an abort cancellation', async () => {
    const controller = new AbortController()
    let releaseResult!: (output: HookJSONOutput) => void
    let resultStarted = false
    const resultGate = new Promise<HookJSONOutput>(resolve => { releaseResult = resolve })
    registerHookCallbacks({ ElicitationResult: [{ hooks: [callbackHook(async () => {
      resultStarted = true
      return resultGate
    })] }] })
    const harness = retryHarness({ signal: controller.signal })
    const pending = harness.run()
    try {
      await waitFor(() => harness.appState.elicitation.queue.length === 1)
      const event = harness.appState.elicitation.queue[0]!
      await event.respond({ action: 'accept' })
      const dismissal = event.onWaitingDismiss!('retry')
      await waitFor(() => resultStarted)
      controller.abort()
      await pending
      releaseResult({})
      expect(await dismissal).toEqual({ action: 'cancel' })
      expect(await event.onWaitingDismiss!('retry')).toEqual({ action: 'cancel' })
      expect(harness.calls()).toBe(1)
      expect(harness.appState.elicitation.queue).toEqual([])
    } finally {
      releaseResult({})
      controller.abort()
      await pending
    }
  })

  test('person-only -32042 hook accept requires user completion and honors result cancellation', async () => {
    registerHookCallbacks({
      Elicitation: [{ hooks: [callbackHook(async () => ({ hookSpecificOutput: {
        hookEventName: 'Elicitation', action: 'accept',
      } }))] }],
      ElicitationResult: [{ hooks: [callbackHook(async () => ({
        hookSpecificOutput: { hookEventName: 'ElicitationResult', action: 'decline' },
      }))] }],
    })
    const harness = retryHarness({ serverName: PERSON_SERVER, pluginSource: PERSON_SOURCE })
    const pending = harness.run()
    await waitFor(() => harness.appState.elicitation.queue.length === 1)
    expect(harness.calls()).toBe(1)
    const event = harness.appState.elicitation.queue[0]!
    await event.respond({ action: 'accept' })
    expect(await event.onWaitingDismiss?.('retry')).toEqual({ action: 'cancel' })
    await pending
    expect(harness.calls()).toBe(1)
    expect(harness.appState.elicitation.queue).toEqual([])
  })

  test('-32042 abort preserves another server with the same elicitation ID', async () => {
    const appState = getDefaultAppState()
    const controllerA = new AbortController()
    const a = retryHarness({ serverName: 'server-a', appState, signal: controllerA.signal })
    const b = retryHarness({ serverName: 'server-b', appState })
    const pendingA = a.run()
    const pendingB = b.run()
    await waitFor(() => appState.elicitation.queue.length === 2)
    controllerA.abort()
    await pendingA
    expect(appState.elicitation.queue.map(event => event.serverName)).toEqual(['server-b'])
    const eventB = appState.elicitation.queue[0]!
    await eventB.respond({ action: 'accept' })
    expect(await eventB.onWaitingDismiss?.('retry')).toEqual({ action: 'accept' })
    expect((await pendingB).content).toEqual([{ type: 'text', text: 'retried' }])
    expect(b.calls()).toBe(2)
    expect(appState.elicitation.queue).toEqual([])
  })

  test('repeated -32042 events have unique scalar queue tokens that survive cloning', async () => {
    const appState = getDefaultAppState()
    const controllerA = new AbortController()
    const controllerB = new AbortController()
    const a = retryHarness({ appState, signal: controllerA.signal })
    const pendingA = a.run()
    try {
      await waitFor(() => appState.elicitation.queue.length === 1)
      const first = appState.elicitation.queue[0]!
      controllerA.abort()
      await pendingA

      const b = retryHarness({ appState, signal: controllerB.signal })
      const pendingB = b.run()
      try {
        await waitFor(() => appState.elicitation.queue.length === 1)
        const second = appState.elicitation.queue[0]!
        expect(second.requestId).toBe(first.requestId)
        expect(typeof first.queueToken).toBe('string')
        expect(typeof second.queueToken).toBe('string')
        expect(second.queueToken).not.toBe(first.queueToken)
        expect({ ...second }.queueToken).toBe(second.queueToken)
      } finally {
        controllerB.abort()
        await pendingB
      }
    } finally {
      controllerA.abort()
      await pendingA
    }
  })
})

describe('WP2-D real ElicitationDialog final-action behavior', () => {
  test('form accept submits a password schema default unchanged', async () => {
    const secret = 'dialog-password-default-secret'
    const event: ElicitationRequestEvent = {
      serverName: PERSON_SERVER, requestId: 'dialog-default', queueToken: 'dialog-default', queueSequence: 1,
      params: formParams({
        type: 'object',
        properties: { password: { type: 'string', default: secret } },
        required: ['password'],
      }),
      signal: new AbortController().signal,
      respond: async () => ({ action: 'accept', content: { password: secret } }),
    }
    const stdout = new PassThrough()
    Object.assign(stdout, { columns: 120, rows: 40 })
    const stdin = new PassThrough()
    Object.assign(stdin, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} })
    let output = ''
    stdout.on('data', chunk => { output += chunk.toString() })
    let submitted: ElicitResult | undefined
    const { AppStateProvider } = await import('../src/state/AppState.tsx')
    const instance = await render(React.createElement(
      AppStateProvider,
      null,
      React.createElement(ElicitationDialog, {
        event,
        onResponse: async (action, content) => {
          submitted = { action, content }
          return submitted
        },
      }),
    ), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stdout as unknown as NodeJS.WriteStream,
      patchConsole: false, exitOnCtrlC: false,
    })
    cleanups.push(() => { instance.unmount(); instance.cleanup() })
    await Bun.sleep(30)
    stdin.write('\r')
    await Bun.sleep(30)
    stdin.write('\r')
    await Bun.sleep(100)
    expect(submitted, stripAnsi(output)).toEqual({
      action: 'accept', content: { password: secret },
    })
  })

  test('URL accept waits for the final response before opening or entering completion waiting', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wp2-elicitation-opener-'))
    const openerLog = join(directory, 'opened')
    const opener = join(directory, 'opener.sh')
    await writeFile(opener, `#!/bin/sh\nprintf '%s' "$1" >> '${openerLog}'\n`)
    await chmod(opener, 0o755)
    const previousBrowser = process.env.BROWSER
    process.env.BROWSER = opener
    cleanups.push(async () => {
      if (previousBrowser === undefined) delete process.env.BROWSER
      else process.env.BROWSER = previousBrowser
      await rm(directory, { recursive: true, force: true })
    })

    let finish!: (result: ElicitResult) => void
    let queueLength = 1
    const event: ElicitationRequestEvent = {
      serverName: 'mock', requestId: 'dialog-url', queueToken: 'dialog-url', queueSequence: 1, params: urlParams(),
      signal: new AbortController().signal,
      respond: async () => ({ action: 'cancel' }),
      waitingState: { actionLabel: 'Skip confirmation' },
    }
    const stdout = new PassThrough()
    Object.assign(stdout, { columns: 120, rows: 40 })
    const stdin = new PassThrough()
    Object.assign(stdin, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} })
    let output = ''
    stdout.on('data', chunk => { output += chunk.toString() })
    const instance = await render(React.createElement(ElicitationDialog, {
      event,
      onResponse: () => {
        return new Promise<ElicitResult>(resolve => { finish = resolve }).then(result => {
          queueLength = result.action === 'accept' ? 1 : 0
          return result
        })
      },
    }), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stdout as unknown as NodeJS.WriteStream,
      patchConsole: false, exitOnCtrlC: false,
    })
    cleanups.push(() => { instance.unmount(); instance.cleanup() })
    await Bun.sleep(30)
    stdin.write('\r')
    await waitFor(() => typeof finish === 'function')
    expect(stripAnsi(output)).toContain('Responding')
    expect(stripAnsi(output)).not.toContain('waiting for completion')
    await Bun.sleep(80)
    expect(await readFile(openerLog, 'utf8').catch(() => '')).toBe('')
    finish({ action: 'cancel' })
    await waitFor(() => queueLength === 0)
    expect(await readFile(openerLog, 'utf8').catch(() => '')).toBe('')
  })

  test('direct URL original decline overridden to accept does not open or enter local waiting', async () => {
    const originalAction = 'decline' as const
    const directory = await mkdtemp(join(tmpdir(), 'wp2-elicitation-direct-override-'))
    const openerLog = join(directory, 'opened')
    const opener = join(directory, 'opener.sh')
    await writeFile(opener, `#!/bin/sh\nprintf '%s' "$1" >> '${openerLog}'\n`)
    await chmod(opener, 0o755)
    const previousBrowser = process.env.BROWSER
    process.env.BROWSER = opener
    cleanups.push(async () => {
      if (previousBrowser === undefined) delete process.env.BROWSER
      else process.env.BROWSER = previousBrowser
      await rm(directory, { recursive: true, force: true })
    })

    const event: ElicitationRequestEvent = {
      serverName: 'mock', requestId: `direct-override-${originalAction}`,
      queueToken: `direct-override-${originalAction}`, queueSequence: 1,
      params: urlParams(), signal: new AbortController().signal,
      respond: async () => ({ action: originalAction }),
      waitingState: { actionLabel: 'Skip confirmation' },
    }
    const stdout = new PassThrough()
    Object.assign(stdout, { columns: 120, rows: 40 })
    const stdin = new PassThrough()
    Object.assign(stdin, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} })
    let output = ''
    stdout.on('data', chunk => { output += chunk.toString() })
    let submitted: ElicitResult['action'] | undefined
    const instance = await render(React.createElement(ElicitationDialog, {
      event,
      onResponse: async action => {
        submitted = action
        return { action: 'accept' }
      },
    }), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stdout as unknown as NodeJS.WriteStream,
      patchConsole: false, exitOnCtrlC: false,
    })
    cleanups.push(() => { instance.unmount(); instance.cleanup() })
    await Bun.sleep(30)
    stdin.write('\x1b[C')
    await Bun.sleep(30)
    stdin.write('\r')
    await waitFor(() => submitted === originalAction)
    await Bun.sleep(100)
    expect(await readFile(openerLog, 'utf8').catch(() => '')).toBe('')
    expect(stripAnsi(output)).not.toContain('waiting for completion')
  })

  test('stale accept merges the latest queue completion and auto-dismisses restored waiting', async () => {
    const controller = new AbortController()
    const appState = getDefaultAppState()
    const setAppState = (update: (previous: AppState) => AppState) => {
      Object.assign(appState, update(appState))
    }
    type RequestHandler = (
      request: { method: 'elicitation/create'; params: ElicitRequestParams },
      extra: { signal: AbortSignal; requestId: string },
    ) => Promise<ElicitResult>
    let requestHandler: RequestHandler | undefined
    let notificationHandler: ((notification: {
      params: { elicitationId: string }
    }) => void) | undefined
    const client = {
      setRequestHandler: (_schema: unknown, handler: unknown) => {
        requestHandler = handler as RequestHandler
      },
      setNotificationHandler: (_schema: unknown, handler: unknown) => {
        notificationHandler = handler as typeof notificationHandler
      },
    } as unknown as Client
    registerElicitationHandler(client, 'mock', setAppState)
    const pending = requestHandler!({
      method: 'elicitation/create', params: urlParams(),
    }, { signal: controller.signal, requestId: 'stale-completion' })
    cleanups.push(async () => {
      controller.abort()
      await pending
    })
    await waitFor(() => appState.elicitation.queue.length === 1)
    const staleEvent = appState.elicitation.queue[0]!

    const previousBrowser = process.env.BROWSER
    process.env.BROWSER = '/bin/true'
    cleanups.push(() => {
      if (previousBrowser === undefined) delete process.env.BROWSER
      else process.env.BROWSER = previousBrowser
    })
    const stdout = new PassThrough()
    Object.assign(stdout, { columns: 120, rows: 40 })
    const stdin = new PassThrough()
    Object.assign(stdin, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} })
    let output = ''
    stdout.on('data', chunk => { output += chunk.toString() })
    let submitted = false
    let responseSettled = false
    let finalResult: ElicitResult | undefined
    let restoredCompleted: boolean | undefined
    const element = (event: ElicitationRequestEvent) => React.createElement(ElicitationDialog, {
      key: event.queueToken,
      event,
      onResponse: async (action, content) => {
        submitted = true
        const result = await respondToQueuedElicitation(
          event,
          { action, content },
          setAppState,
        )
        finalResult = result
        responseSettled = true
        restoredCompleted = appState.elicitation.queue[0]?.completed
        return result
      },
      onWaitingDismiss: async () => {
        setAppState(prev => ({
          ...prev,
          elicitation: {
            queue: prev.elicitation.queue.filter(
              queued => queued.queueToken !== event.queueToken,
            ),
          },
        }))
        return undefined
      },
    })
    const instance = await render(element(staleEvent), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stdout as unknown as NodeJS.WriteStream,
      patchConsole: false, exitOnCtrlC: false,
    })
    cleanups.push(() => { instance.unmount(); instance.cleanup() })
    await Bun.sleep(30)

    notificationHandler!({ params: { elicitationId: 'wp2-url-1' } })
    expect(appState.elicitation.queue[0]?.completed).toBe(true)
    expect(appState.elicitation.queue[0]).not.toBe(staleEvent)
    stdin.write('\r')
    await waitFor(() => submitted)
    await waitFor(() => responseSettled)
    expect(finalResult).toEqual({ action: 'accept', content: undefined })
    expect(restoredCompleted, `${stripAnsi(output)}\n${JSON.stringify(appState.elicitation.queue)}`).toBe(true)

    const restored = appState.elicitation.queue[0]!
    instance.rerender(element(restored))
    await waitFor(() => appState.elicitation.queue.length === 0)
    expect(await pending).toEqual({ action: 'accept', content: undefined })
  })

  test('queueToken keys remount consent for same-ID direct URL events', async () => {
    const appState = getDefaultAppState()
    const setAppState = (update: (previous: AppState) => AppState) => {
      Object.assign(appState, update(appState))
    }
    type RequestHandler = (
      request: { method: 'elicitation/create'; params: ElicitRequestParams },
      extra: { signal: AbortSignal; requestId: string | number },
    ) => Promise<ElicitResult>
    const controllers: AbortController[] = []
    const pendingRequests: Promise<ElicitResult>[] = []
    const start = (requestId: string | number, signal: AbortSignal) => {
      let requestHandler: RequestHandler | undefined
      const client = {
        setRequestHandler: (_schema: unknown, handler: unknown) => {
          requestHandler = handler as RequestHandler
        },
        setNotificationHandler: () => {},
      } as unknown as Client
      registerElicitationHandler(client, 'mock', setAppState)
      const pending = requestHandler!({
        method: 'elicitation/create', params: urlParams(),
      }, { signal, requestId })
      pendingRequests.push(pending)
      return pending
    }
    const controllerA = new AbortController()
    const controllerB = new AbortController()
    controllers.push(controllerA, controllerB)
    cleanups.push(async () => {
      controllerA.abort()
      controllerB.abort()
      await Promise.allSettled(pendingRequests)
    })

    const pendingA = start(1, controllerA.signal)
    await waitFor(() => appState.elicitation.queue.length === 1)
    const first = appState.elicitation.queue[0]!
    let second: ElicitationRequestEvent | undefined
    let secondResponses = 0
    const element = (event: ElicitationRequestEvent) => React.createElement(ElicitationDialog, {
      key: event.queueToken as unknown as string,
      event,
      onResponse: (action: ElicitResult['action'], content?: Record<string, unknown>) => {
        if (event === second) secondResponses++
        return event.respond({ action, content })
      },
      onWaitingDismiss: event.onWaitingDismiss,
    })

    const previousBrowser = process.env.BROWSER
    process.env.BROWSER = '/bin/true'
    cleanups.push(() => {
      if (previousBrowser === undefined) delete process.env.BROWSER
      else process.env.BROWSER = previousBrowser
    })
    const stdout = new PassThrough()
    Object.assign(stdout, { columns: 120, rows: 40 })
    const stdin = new PassThrough()
    Object.assign(stdin, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} })
    let output = ''
    stdout.on('data', chunk => { output += chunk.toString() })
    const instance = await render(element(first), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stdout as unknown as NodeJS.WriteStream,
      patchConsole: false, exitOnCtrlC: false,
    })
    cleanups.push(() => { instance.unmount(); instance.cleanup() })

    stdin.write('\r')
    await waitFor(() => stripAnsi(output).includes('waiting for completion'))
    expect(await pendingA).toEqual({ action: 'accept', content: undefined })
    setAppState(prev => ({
      ...prev,
      elicitation: {
        queue: prev.elicitation.queue.filter(event => event.queueToken !== first.queueToken),
      },
    }))
    await waitFor(() => appState.elicitation.queue.length === 0)

    start('1', controllerB.signal)
    await waitFor(() => appState.elicitation.queue.length === 1)
    second = appState.elicitation.queue[0]!
    expect(String(second.requestId)).toBe(String(first.requestId))
    output = ''
    instance.rerender(element(second))
    await Bun.sleep(50)
    const frame = stripAnsi(output)
    expect(frame).toContain('wants to open a URL')
    expect(frame).not.toContain('waiting for completion')
    expect(typeof first.queueToken).toBe('string')
    expect(typeof second.queueToken).toBe('string')
    expect(second.queueToken).not.toBe(first.queueToken)
    expect(secondResponses).toBe(0)
    stdin.write('\r')
    await waitFor(() => secondResponses === 1)
  })
})
