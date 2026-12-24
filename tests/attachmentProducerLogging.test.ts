import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { randomUUID } from 'crypto'
import type { ToolUseContext } from '../src/Tool.ts'
import * as actualLog from '../src/utils/log.ts'
import * as actualDebug from '../src/utils/debug.ts'

const logForDebugging = mock(
  (_message: string, _options?: { level?: string }) => {},
)
const logError = mock((_error: unknown) => {})

mock.module('../src/utils/log.ts', () => ({ ...actualLog, logError }))
mock.module('../src/utils/debug.ts', () => ({
  ...actualDebug,
  logForDebugging,
}))

const [{ getAttachments }, { getEmptyToolPermissionContext }, { createFileStateCacheWithSizeLimit }] =
  await Promise.all([
    import('../src/utils/attachments.ts'),
    import('../src/Tool.ts'),
    import('../src/utils/fileStateCache.ts'),
  ])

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

beforeEach(() => {
  logForDebugging.mockClear()
  logError.mockClear()
})

afterAll(() => {
  mock.restore()
})

describe('attachment producer rejection logging', () => {
  test('logs a stalled producer without payload and preserves queued commands', async () => {
    const sensitivePayload = 'SENSITIVE_ATTACHMENT_PAYLOAD_DO_NOT_LOG'
    const never = new Promise(() => {})
    const client = {
      name: 'slow-server',
      type: 'connected',
      client: { readResource: () => never },
    }
    const stalledContext = context({
      options: {
        commands: [],
        debug: false,
        mainLoopModel: 'offline-test-model',
        tools: [],
        verbose: false,
        thinkingConfig: { type: 'disabled' },
        mcpClients: [client],
        mcpResources: {
          'slow-server': [
            {
              uri: 'slow://resource',
              name: sensitivePayload,
            },
          ],
        },
        isNonInteractiveSession: true,
        agentDefinitions: { activeAgents: [], allAgents: [] },
      },
    })
    const queuedPrompt = 'queued-safe-result'

    const result = await getAttachments(
      '@slow-server:slow://resource',
      stalledContext,
      null,
      [{ value: queuedPrompt, mode: 'prompt', uuid: randomUUID() }] as any,
    )

    expect(result).toContainEqual(
      expect.objectContaining({
        type: 'queued_command',
        prompt: queuedPrompt,
      }),
    )

    const warnings = logForDebugging.mock.calls.filter(
      ([, options]) => options?.level === 'warn',
    )
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.[0]).toContain('producer 1')
    expect(warnings[0]?.[0]).toContain('Attachment producer timed out')
    expect(logError).toHaveBeenCalledTimes(1)
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Attachment producer timed out' }),
    )

    const loggedText = [
      ...logForDebugging.mock.calls.map(([message]) => message),
      ...logError.mock.calls.map(([error]) =>
        error instanceof Error
          ? `${error.name}: ${error.message}\n${error.stack ?? ''}`
          : String(error),
      ),
    ].join('\n')
    expect(loggedText).not.toContain(sensitivePayload)
    expect(loggedText).not.toContain(queuedPrompt)
  })
})
