import { beforeEach, expect, mock, test } from 'bun:test'
import { feature } from 'bun:bundle'
import { randomUUID } from 'crypto'
import '../src/tools/FileReadTool/constants.ts'

let enabled = true
let supportedModel = 'model-a'
const getToolResultsToDelete = mock(() => [] as string[])
const markToolsSentToAPI = mock((_state: unknown) => {})

mock.module('../src/services/compact/cachedMicrocompact.js', () => ({
  isCachedMicrocompactEnabled: () => enabled,
  isModelSupportedForCacheEditing: (model: string) => model === supportedModel,
  getCachedMCConfig: () => ({
    triggerThreshold: 0,
    keepRecent: 1,
    supportedModels: [supportedModel],
  }),
  getToolResultsToDelete,
  markToolsSentToAPI,
}))
mock.module('../src/services/vcr.js', () => ({
  withStreamingVCR: async function* (
    _messages: unknown,
    f: () => AsyncGenerator<any>,
  ) {
    yield* f()
  },
  withVCR: async (_messages: unknown, f: () => Promise<any>) => f(),
  withTokenCountVCR: async (
    _messages: unknown,
    _tools: unknown,
    f: () => Promise<any>,
  ) => f(),
}))

const cachedMicrocompactCompiled = feature('CACHED_MICROCOMPACT') ? true : false

function testCachedMicrocompact(
  name: string,
  fn: () => void | Promise<void>,
): void {
  if (cachedMicrocompactCompiled) {
    test(name, fn)
  } else {
    test.skip(`${name} [requires --feature=CACHED_MICROCOMPACT]`, fn)
  }
}

beforeEach(() => {
  enabled = true
  supportedModel = 'model-a'
  getToolResultsToDelete.mockClear()
  markToolsSentToAPI.mockClear()
  delete process.env.ANTHROPIC_BASE_URL
  delete process.env.ANTHROPIC_AUTH_TOKEN
  process.env.ANTHROPIC_API_KEY = 'offline-test-key'
})

testCachedMicrocompact(
  'reads current model and runtime gate on every session call',
  async () => {
    const { MicrocompactSession } = await import(
      '../src/services/compact/microCompact.ts'
    )
    const session = new MicrocompactSession('model-a')
    ;(session as any).cachedModule = await import(
      '../src/services/compact/cachedMicrocompact.js'
    )
    const context = (model: string) => ({
      options: { mainLoopModel: model },
    }) as any

    enabled = false
    await session.microcompactMessages([], context('model-a'))
    expect(getToolResultsToDelete).not.toHaveBeenCalled()

    enabled = true
    await session.microcompactMessages([], context('model-b'))
    expect(getToolResultsToDelete).not.toHaveBeenCalled()

    await session.microcompactMessages([], context('model-a'))
    expect(getToolResultsToDelete).toHaveBeenCalledTimes(1)
  },
)

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function streamingResponse(): Response {
  const text = { type: 'text', text: 'ok' }
  return new Response(
    [
      sse('message_start', {
        type: 'message_start',
        message: {
          id: 'msg_offline',
          type: 'message',
          role: 'assistant',
          model: 'model-a',
          content: [],
          stop_reason: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      }),
      sse('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: text,
      }),
      sse('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'ok' },
      }),
      sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
      sse('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 1 },
      }),
      sse('message_stop', { type: 'message_stop' }),
    ].join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

async function runCachedMicrocompactRequest(
  session: any,
  querySource: string,
  fetchOverride: any,
): Promise<void> {
  const { queryModelWithStreaming } = await import(
    '../src/services/api/claude.ts'
  )
  const { getEmptyToolPermissionContext } = await import('../src/Tool.ts')
  const { asSystemPrompt } = await import('../src/utils/systemPromptType.ts')
  const messages = [
    {
      type: 'user' as const,
      uuid: randomUUID(),
      parentUuid: null,
      timestamp: new Date().toISOString(),
      message: {
        role: 'user' as const,
        content: [
          {
            type: 'tool_result' as const,
            tool_use_id: 'tool-1',
            content: 'old result',
          },
        ],
      },
    },
  ]

  for await (const _message of queryModelWithStreaming({
    messages,
    systemPrompt: asSystemPrompt([]),
    thinkingConfig: { type: 'disabled' },
    tools: [],
    signal: new AbortController().signal,
    options: {
      getToolPermissionContext: async () => getEmptyToolPermissionContext(),
      model: 'model-a',
      isNonInteractiveSession: false,
      querySource,
      agents: [],
      hasAppendSystemPrompt: false,
      fetchOverride,
      enablePromptCaching: true,
      mcpTools: [],
      microcompactSession: session,
    } as any,
  })) {
    // consume the local SSE response to reach sent-marker bookkeeping
  }
}

testCachedMicrocompact(
  'API consumes, pins and marks sent on the injected session',
  async () => {
    const { MicrocompactSession } = await import(
      '../src/services/compact/microCompact.ts'
    )
    const { queryModelWithStreaming } = await import(
      '../src/services/api/claude.ts'
    )
    const { getEmptyToolPermissionContext } = await import('../src/Tool.ts')
    const { asSystemPrompt } = await import('../src/utils/systemPromptType.ts')
    const session = new MicrocompactSession('model-a')
    ;(session as any).cachedModule = await import(
      '../src/services/compact/cachedMicrocompact.js'
    )
    const block = {
      type: 'cache_edits' as const,
      edits: [{ type: 'delete' as const, cache_reference: 'cache-ref-1' }],
    }
    session.cachedState.pendingCacheEdits = block

    let requestBody: any
    const fetchOverride = mock(async (_input: unknown, init?: any) => {
      requestBody = JSON.parse(init.body)
      return streamingResponse()
    })
    const messages = [
      {
        type: 'user' as const,
        uuid: randomUUID(),
        parentUuid: null,
        timestamp: new Date().toISOString(),
        message: {
          role: 'user' as const,
          content: [
            {
              type: 'tool_result' as const,
              tool_use_id: 'tool-1',
              content: 'old result',
            },
          ],
        },
      },
    ]

    for await (const _message of queryModelWithStreaming({
      messages,
      systemPrompt: asSystemPrompt([]),
      thinkingConfig: { type: 'disabled' },
      tools: [],
      signal: new AbortController().signal,
      options: {
        getToolPermissionContext: async () => getEmptyToolPermissionContext(),
        model: 'model-a',
        isNonInteractiveSession: false,
        querySource: 'repl_main_thread',
        agents: [],
        hasAppendSystemPrompt: false,
        fetchOverride,
        enablePromptCaching: true,
        mcpTools: [],
        microcompactSession: session,
      } as any,
    })) {
      // consume the local SSE response to reach sent-marker bookkeeping
    }

    expect(JSON.stringify(requestBody)).toContain('"type":"cache_edits"')
    expect(session.cachedState.pendingCacheEdits).toBeNull()
    expect(session.pinnedCacheEdits[0]?.block).toBe(block)
    expect(markToolsSentToAPI).toHaveBeenCalledWith(session.cachedState)
  },
)

testCachedMicrocompact(
  'preserves pending edits for ineligible sources before eligible consumption',
  async () => {
    const { MicrocompactSession } = await import(
      '../src/services/compact/microCompact.ts'
    )
    const session = new MicrocompactSession('model-a')
    ;(session as any).cachedModule = await import(
      '../src/services/compact/cachedMicrocompact.js'
    )
    const block = {
      type: 'cache_edits' as const,
      edits: [{ type: 'delete' as const, cache_reference: 'cache-ref-gated' }],
    }
    const requestBodies: any[] = []
    const fetchOverride = mock(async (_input: unknown, init?: any) => {
      requestBodies.push(JSON.parse(init.body))
      return streamingResponse()
    })

    session.cachedState.pendingCacheEdits = block
    await runCachedMicrocompactRequest(session, 'sdk', fetchOverride)
    expect(JSON.stringify(requestBodies[0])).not.toContain('"type":"cache_edits"')
    expect(session.cachedState.pendingCacheEdits).toBe(block)

    // Re-seed so the provider case independently proves it does not consume.
    session.cachedState.pendingCacheEdits = block
    process.env.CLAUDE_CODE_USE_FOUNDRY = '1'
    process.env.ANTHROPIC_FOUNDRY_API_KEY = 'offline-test-key'
    process.env.ANTHROPIC_FOUNDRY_BASE_URL = 'http://foundry.local'
    try {
      await runCachedMicrocompactRequest(
        session,
        'repl_main_thread',
        fetchOverride,
      )
    } finally {
      delete process.env.CLAUDE_CODE_USE_FOUNDRY
      delete process.env.ANTHROPIC_FOUNDRY_API_KEY
      delete process.env.ANTHROPIC_FOUNDRY_BASE_URL
    }
    expect(JSON.stringify(requestBodies[1])).not.toContain('"type":"cache_edits"')
    expect(session.cachedState.pendingCacheEdits).toBe(block)

    await runCachedMicrocompactRequest(
      session,
      'repl_main_thread',
      fetchOverride,
    )
    expect(requestBodies).toHaveLength(3)
    expect(JSON.stringify(requestBodies[2])).toContain('"type":"cache_edits"')
    expect(session.cachedState.pendingCacheEdits).toBeNull()
    expect(session.pinnedCacheEdits[0]?.block).toBe(block)
  },
)
