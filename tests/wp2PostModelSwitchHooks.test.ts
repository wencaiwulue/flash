import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import type { AggregatedHookResult } from '../src/utils/hooks.ts'
import type { ModelSwitchFields } from '../src/utils/model/modelSwitchPricing.ts'

let queue: typeof import('../src/utils/model/postModelSwitchQueue.ts')
let scope: typeof import('../src/utils/sdkQueryScope.ts')

beforeAll(async () => {
  Object.assign(globalThis, { MACRO: {
    VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
    VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
  } })
  queue = await import('../src/utils/model/postModelSwitchQueue.ts')
  scope = await import('../src/utils/sdkQueryScope.ts')
})

afterEach(() => {
  queue.closePostModelSwitchQueue()
  queue.resetPostModelSwitchQueueForTesting()
})

function fields(
  to: string,
  source: ModelSwitchFields['source'] = 'sdk',
  from = 'model-a',
): ModelSwitchFields {
  return {
    from_model: from, to_model: to, requested_model: to, source,
    context_tokens: 0, prompt_cache_warm: false, cache_ttl: '5m',
    estimated_cache_write_usd: 0, pricing: 'default',
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

async function* output(values: AggregatedHookResult[]): AsyncGenerator<AggregatedHookResult> {
  yield* values
}

describe('WP2-C PostModelSwitch queue', () => {
  test('uses independent 30s execution and 5s drain defaults', async () => {
    expect(queue.POST_MODEL_SWITCH_EXECUTION_TIMEOUT_MS).toBe(30_000)
    expect(queue.POST_MODEL_SWITCH_DRAIN_WAIT_MS).toBe(5_000)
    let timeout = 0
    queue.schedulePostModelSwitch(fields('model-b'), {
      execute: (_fields, _signal, timeoutMs) => {
        timeout = timeoutMs
        return output([{ additionalContexts: ['CTX'] }])
      },
    })
    expect(await queue.drainPostModelSwitch('model-b')).toEqual(['CTX'])
    expect(timeout).toBe(30_000)
  })

  test('drain timeout keeps inFlight and pending for the following request', async () => {
    const gate = deferred<void>()
    queue.schedulePostModelSwitch(fields('model-b'), {
      execute: async function* () {
        await gate.promise
        yield { additionalContexts: ['LATE_CTX'] }
      },
    })
    expect(await queue.drainPostModelSwitch('model-b', { waitMs: 20 })).toEqual([])
    gate.resolve()
    await Bun.sleep(0)
    expect(await queue.drainPostModelSwitch('model-b', { waitMs: 20 })).toEqual(['LATE_CTX'])
  })

  test('latest target wins and old target output is never relabelled', async () => {
    const old = deferred<void>()
    queue.schedulePostModelSwitch(fields('model-old'), {
      execute: async function* () {
        await old.promise
        yield { additionalContexts: ['OLD_CTX'] }
      },
    })
    queue.schedulePostModelSwitch(fields('model-new'), {
      execute: () => output([{ additionalContexts: ['NEW_CTX'] }]),
    })
    expect(await queue.drainPostModelSwitch('model-new')).toEqual(['NEW_CTX'])
    old.resolve()
    await Bun.sleep(0)
    expect(await queue.drainPostModelSwitch('model-old')).toEqual([])
    expect(await queue.drainPostModelSwitch('model-new')).toEqual([])
  })

  test('A to B to A delivers only the current generation and old flight cannot revive', async () => {
    const old = deferred<void>()
    queue.schedulePostModelSwitch(fields('model-a', 'sdk', 'model-initial'), {
      execute: async function* () {
        await old.promise
        yield { additionalContexts: ['OLD_A'] }
      },
    })
    queue.schedulePostModelSwitch(fields('model-b'), {
      execute: () => output([{ additionalContexts: ['OLD_B'] }]),
    })
    queue.schedulePostModelSwitch(fields('model-a', 'sdk', 'model-b'), {
      execute: () => output([{ additionalContexts: ['NEW_A'] }]),
    })
    expect(await queue.drainPostModelSwitch('model-a')).toEqual(['NEW_A'])
    old.resolve()
    await Bun.sleep(0)
    expect(await queue.drainPostModelSwitch('model-a')).toEqual([])
  })

  test('30s deadline detaches non-cooperative flight and rejects all late output', async () => {
    const gate = deferred<void>()
    queue.schedulePostModelSwitch(fields('model-b'), {
      timeoutMs: 20,
      execute: async function* () {
        await gate.promise
        yield { additionalContexts: ['LATE_AFTER_DEADLINE'] }
        throw new Error('observed late rejection')
      },
    })
    expect(await queue.drainPostModelSwitch('model-b', { waitMs: 100 })).toEqual([])
    gate.resolve()
    await Bun.sleep(0)
    expect(await queue.drainPostModelSwitch('model-b', { waitMs: 0 })).toEqual([])
  })

  test('custom executor cannot add pending after abort even within one generation', async () => {
    let signal: AbortSignal | undefined
    let yieldLate!: () => void
    const gate = new Promise<void>(resolve => { yieldLate = resolve })
    queue.schedulePostModelSwitch(fields('model-b'), {
      timeoutMs: 20,
      execute: async function* (_fields, nextSignal) {
        signal = nextSignal
        await gate
        yield { additionalContexts: ['ABORTED_YIELD'] }
      },
    })
    await Bun.sleep(30)
    expect(signal?.aborted).toBe(true)
    yieldLate()
    await Bun.sleep(0)
    expect(await queue.drainPostModelSwitch('model-b', { waitMs: 0 })).toEqual([])
  })

  test('queue itself rejects canonical same-value fields before starting a flight', async () => {
    let executions = 0
    queue.schedulePostModelSwitch(fields('model-a'), {
      execute: () => {
        executions++
        return output([{ additionalContexts: ['SAME_VALUE_POST'] }])
      },
    })
    expect(executions).toBe(0)
    expect(await queue.drainPostModelSwitch('model-a')).toEqual([])
  })

  test('additionalContext and plain stdout are deduplicated as one batch', async () => {
    queue.schedulePostModelSwitch(fields('model-b'), {
      execute: () => output([
        { additionalContexts: ['SAME', 'SAME'] },
        { plainTextOutput: 'SAME' },
      ]),
    })
    expect(await queue.drainPostModelSwitch('model-b')).toEqual(['SAME'])
  })

  test('two owners never exchange pending or inFlight output', async () => {
    const ownerA = {}
    const ownerB = {}
    await scope.runWithParentSnapshot(undefined, () => {
      queue.schedulePostModelSwitch(fields('model-b'), {
        execute: () => output([{ additionalContexts: ['A_ONLY'] }]),
      })
    }, ownerA)
    await scope.runWithParentSnapshot(undefined, () => {
      queue.schedulePostModelSwitch(fields('model-b'), {
        execute: () => output([{ additionalContexts: ['B_ONLY'] }]),
      })
    }, ownerB)
    expect(await scope.runWithParentSnapshot(undefined,
      () => queue.drainPostModelSwitch('model-b'), ownerA)).toEqual(['A_ONLY'])
    expect(await scope.runWithParentSnapshot(undefined,
      () => queue.drainPostModelSwitch('model-b'), ownerB)).toEqual(['B_ONLY'])
    await scope.runWithParentSnapshot(undefined, () => {
      queue.closePostModelSwitchQueue()
    }, ownerA)
    await scope.runWithParentSnapshot(undefined, () => {
      queue.closePostModelSwitchQueue()
    }, ownerB)
  })

  test('close aborts execution and forbids late delivery', async () => {
    const gate = deferred<void>()
    let aborted = false
    queue.schedulePostModelSwitch(fields('model-b'), {
      execute: async function* (_fields, signal) {
        signal?.addEventListener('abort', () => { aborted = true }, { once: true })
        await gate.promise
        yield { additionalContexts: ['FORBIDDEN_LATE'] }
      },
    })
    queue.closePostModelSwitchQueue()
    gate.resolve()
    await Bun.sleep(0)
    expect(aborted).toBe(true)
    expect(await queue.drainPostModelSwitch('model-b')).toEqual([])
  })

  test('first request is silent and a later plan/runtime change is auto Post', async () => {
    const inputs: ModelSwitchFields[] = []
    const execute = (input: ModelSwitchFields) => {
      inputs.push(input)
      return output([])
    }
    queue.observeModelForRequest({
      toModel: 'claude-haiku-4-5', getMessages: () => [], execute,
    })
    expect(inputs).toHaveLength(0)
    queue.observeModelForRequest({
      toModel: 'claude-sonnet-4-6', getMessages: () => [], execute,
    })
    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toMatchObject({
      from_model: 'claude-haiku-4-5', to_model: 'claude-sonnet-4-6',
      requested_model: null, source: 'auto',
    })
  })

  test('compact, subagent and model validation never observe or steal main pending', async () => {
    const { query } = await import('../src/query.ts')
    const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
    const { createAbortController } = await import('../src/utils/abortController.ts')
    const { enableConfigs } = await import('../src/utils/config.ts')
    const { createFileStateCacheWithSizeLimit } = await import('../src/utils/fileStateCache.ts')
    const { createAssistantMessage, createUserMessage } = await import('../src/utils/messages.ts')
    const { asSystemPrompt } = await import('../src/utils/systemPromptType.ts')
    enableConfigs()

    async function runRealQuery(source: string, model: string): Promise<string> {
      const appState = getDefaultAppState()
      const toolUseContext = {
        options: {
          commands: [], debug: false, mainLoopModel: model, tools: [], verbose: false,
          thinkingConfig: { type: 'disabled' }, mcpClients: [], mcpResources: {},
          isNonInteractiveSession: true,
          agentDefinitions: { activeAgents: [], allAgents: [] },
        },
        abortController: createAbortController(),
        readFileState: createFileStateCacheWithSizeLimit(10),
        getAppState: () => appState,
        setAppState: () => {}, messages: [], setInProgressToolUseIDs: () => {},
        setResponseLength: () => {}, updateFileHistoryState: () => {},
        updateAttributionState: () => {},
      } as unknown as import('../src/Tool.ts').ToolUseContext
      let request = ''
      const deps = {
        callModel: async function* (args: { messages: unknown }) {
          request = JSON.stringify(args.messages)
          yield createAssistantMessage({ content: 'AUX_DONE' })
        },
        microcompact: async (messages: unknown) => ({ messages }),
        autocompact: async () => ({}),
        uuid: () => crypto.randomUUID(),
      } as unknown as import('../src/query/deps.ts').QueryDeps
      for await (const _message of query({
        messages: [createUserMessage({ content: 'source gate' })],
        systemPrompt: asSystemPrompt(['base']), userContext: {}, systemContext: {},
        canUseTool: async () => { throw new Error('no tools expected') },
        toolUseContext,
        querySource: source as import('../src/query.ts').QueryParams['querySource'],
        deps,
      })) {
        // Drain the real query loop.
      }
      return request
    }

    queue.schedulePostModelSwitch(fields('model-b'), {
      execute: () => output([{ additionalContexts: ['MAIN_PENDING_ONLY'] }]),
    })
    for (const source of ['compact', 'agent:subagent', 'model_validation']) {
      const request = await runRealQuery(source, `aux-${source}`)
      expect(request).not.toContain('MAIN_PENDING_ONLY')
    }
    const mainRequest = await runRealQuery('sdk', 'model-b')
    expect(mainRequest).toContain('MAIN_PENDING_ONLY')
  })

  test('resume emits source resume without Pre and repeated observation stays silent', async () => {
    const modelSwitch = await import('../src/utils/model/modelSwitch.ts')
    const bootstrap = await import('../src/bootstrap/state.ts')
    const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'wp2c-resume-'))
    const trace = join(dir, 'input.json')
    bootstrap.clearRegisteredHooks()
    bootstrap.registerHookCallbacks({ PostModelSwitch: [{
      hooks: [{
        type: 'command',
        command: `input=$(cat); printf '%s' "$input" > '${trace}'; printf '{"hookSpecificOutput":{"hookEventName":"PostModelSwitch","additionalContext":"RESUME_CTX"}}'`,
      }],
      pluginRoot: process.cwd(), pluginName: 'wp2c-resume', pluginId: 'wp2c-resume@local',
    }] })
    try {
      modelSwitch.scheduleModelSwitchPost({
        fromModel: 'model-before', toModel: 'model-restored', requestedModel: 'model-restored',
        source: 'resume', getMessages: () => [],
      })
      expect(await queue.drainPostModelSwitch('model-restored')).toEqual(['RESUME_CTX'])
      expect(JSON.parse(readFileSync(trace, 'utf8'))).toMatchObject({
        from_model: 'model-before', to_model: 'model-restored', source: 'resume',
      })
      queue.observeModelForRequest({ toModel: 'model-restored', getMessages: () => [] })
      expect(await queue.drainPostModelSwitch('model-restored')).toEqual([])
    } finally {
      queue.closePostModelSwitchQueue()
      bootstrap.clearRegisteredHooks()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('processResumedConversation restores the selected response model and emits one resume Post', async () => {
    const modelRestore = await import('../src/utils/sessionRestore.ts')
    const bootstrap = await import('../src/bootstrap/state.ts')
    const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
    bootstrap.resetStateForTests()
    queue.resetPostModelSwitchQueueForTesting()
    bootstrap.setMainLoopModelOverride('model-before')
    const preInputs: unknown[] = []
    const postInputs: Array<import('../src/entrypoints/agentSdkTypes.ts').PostModelSwitchHookInput> = []
    bootstrap.registerHookCallbacks({
      PreModelSwitch: [{ hooks: [{
        type: 'callback',
        callback: async input => {
          preInputs.push(input)
          return {}
        },
      }] }],
      PostModelSwitch: [{ hooks: [{
        type: 'callback',
        callback: async input => {
          if (input.hook_event_name !== 'PostModelSwitch') return {}
          postInputs.push(input)
          return { hookSpecificOutput: {
            hookEventName: 'PostModelSwitch', additionalContext: 'PROCESS_RESUME_CTX',
          } }
        },
      }] }],
    })
    const resumedMessage = {
      type: 'assistant', uuid: 'resume-last', timestamp: '2026-12-20T00:00:00.000Z',
      message: {
        id: 'msg-resume', type: 'message', role: 'assistant', model: 'model-restored',
        content: [{ type: 'text', text: 'restored' }], stop_reason: 'end_turn', stop_sequence: null,
        usage: {
          input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3,
          cache_creation_input_tokens: 4,
          cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 0 },
        },
      },
    } as unknown as import('../src/types/message.ts').Message
    const initialState = {
      ...getDefaultAppState(),
      mainLoopModel: 'model-before',
    }
    try {
      const processed = await modelRestore.processResumedConversation(
        {
          messages: [resumedMessage],
          sessionId: undefined,
          agentName: undefined,
          agentColor: undefined,
          agentSetting: undefined,
        },
        { forkSession: true },
        {
          modeApi: null,
          mainThreadAgentDefinition: undefined,
          agentDefinitions: { activeAgents: [], allAgents: [] },
          currentCwd: process.cwd(),
          cliAgents: [],
          initialState,
        },
      )
      expect(processed.initialState.mainLoopModel).toBe('model-restored')
      expect(processed.initialState.mainLoopModelForSession).toBeNull()
      expect(bootstrap.getMainLoopModelOverride()).toBe('model-restored')
      expect(preInputs).toHaveLength(0)
      expect(await queue.drainPostModelSwitch('model-restored')).toEqual(['PROCESS_RESUME_CTX'])
      expect(postInputs).toHaveLength(1)
      expect(postInputs[0]).toMatchObject({
        from_model: 'model-before', to_model: 'model-restored',
        requested_model: 'model-restored', source: 'resume',
      })
      queue.observeModelForRequest({
        toModel: 'model-restored', getMessages: () => [resumedMessage],
      })
      await Bun.sleep(0)
      expect(postInputs).toHaveLength(1)
      expect(await queue.drainPostModelSwitch('model-restored')).toEqual([])
    } finally {
      queue.closePostModelSwitchQueue()
      bootstrap.clearRegisteredHooks()
      bootstrap.resetStateForTests()
    }
  })
})
