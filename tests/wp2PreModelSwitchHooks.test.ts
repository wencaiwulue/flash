import { beforeAll, describe, expect, test } from 'bun:test'
import { getEventListeners } from 'node:events'
import type { Message } from '../src/types/message.ts'
import type { AggregatedHookResult } from '../src/utils/hooks.ts'
import type { PreModelSwitchHookInput } from '../src/entrypoints/agentSdkTypes.ts'

let coordinator: typeof import('../src/utils/model/modelSwitch.ts')

beforeAll(async () => {
  Object.assign(globalThis, { MACRO: {
    VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
    VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
  } })
  coordinator = await import('../src/utils/model/modelSwitch.ts')
})

function response(): Message {
  return {
    type: 'assistant', uuid: 'last', timestamp: '2026-12-20T00:00:00.000Z',
    message: {
      id: 'msg-last', type: 'message', role: 'assistant', model: 'model-a',
      content: [{ type: 'text', text: 'last' }], stop_reason: 'end_turn', stop_sequence: null,
      usage: {
        input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3,
        cache_creation_input_tokens: 4,
        cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 0 },
      },
    },
  } as unknown as Message
}

function options(overrides: Partial<import('../src/utils/model/modelSwitch.ts').CoordinateModelSwitchOptions> = {}): import('../src/utils/model/modelSwitch.ts').CoordinateModelSwitchOptions {
  return {
    fromModel: 'model-a', toModel: 'model-b', requestedModel: 'model-b', source: 'sdk',
    getMessages: () => [response()], getCurrentModel: () => 'model-a',
    apply: () => {}, ...overrides,
  }
}

async function* results(...values: AggregatedHookResult[]): AsyncGenerator<AggregatedHookResult> {
  yield* values
}

describe('WP2-C PreModelSwitch coordinator', () => {
  test('builds real fields, canonicalizes target and applies once', async () => {
    let applied = 0
    let input: import('../src/utils/model/modelSwitchPricing.ts').ModelSwitchFields | undefined
    const result = await coordinator.coordinateModelSwitch(options({
      toModel: 'claude-opus-4-6-20251001', requestedModel: 'opus',
      apply: () => { applied++ },
      executePre: async function* (fields) { input = fields },
    }))
    expect(result.status).toBe('applied')
    expect(applied).toBe(1)
    expect(input).toMatchObject({
      to_model: 'claude-opus-4-6', requested_model: 'opus', source: 'sdk',
      context_tokens: 10, cache_ttl: '5m', prompt_cache_warm: false,
    })
  })

  test('deny outranks ask and allow and preserves the exact reason', async () => {
    let applied = false
    const result = await coordinator.coordinateModelSwitch(options({
      apply: () => { applied = true },
      executePre: () => results(
        { permissionBehavior: 'allow' },
        { permissionBehavior: 'ask', hookPermissionDecisionReason: 'ASK' },
        { blockingError: { blockingError: 'DENY exact', command: 'hook' } },
      ),
    }))
    expect(result).toMatchObject({ status: 'denied', reason: 'DENY exact' })
    expect(applied).toBe(false)
  })

  test('ask is denied outside interactive model command and can be accepted or cancelled there', async () => {
    const ask = () => results({ permissionBehavior: 'ask', hookPermissionDecisionReason: 'ASK exact' })
    expect(await coordinator.coordinateModelSwitch(options({ executePre: ask }))).toMatchObject({
      status: 'denied', reason: 'ASK exact',
    })
    expect(await coordinator.coordinateModelSwitch(options({
      source: 'command', executePre: ask, confirmAsk: async () => true,
    }))).toMatchObject({ status: 'applied' })
    expect(await coordinator.coordinateModelSwitch(options({
      source: 'command', executePre: ask, confirmAsk: async () => false,
    }))).toMatchObject({ status: 'denied', reason: 'ASK exact' })
  })

  test('non-cooperative executor has a total deadline and late settlement cannot apply', async () => {
    let applied = false
    const started = Date.now()
    const result = await coordinator.coordinateModelSwitch(options({
      timeoutMs: 20,
      apply: () => { applied = true },
      executePre: async function* () { await new Promise<void>(() => {}) },
    }))
    expect(result.status).toBe('denied')
    expect(result.status === 'denied' && result.reason).toContain('20ms')
    expect(Date.now() - started).toBeLessThan(500)
    expect(applied).toBe(false)
  })

  test('real managed match failure yields blocking Pre output without executor injection', async () => {
    const hooks = await import('../src/utils/hooks.ts')
    const managedRuntime = await import('../src/utils/settings/managedSettingsRuntime.ts')
    const settings = await import('../src/utils/settings/settings.ts')
    const bootstrap = await import('../src/bootstrap/state.ts')
    bootstrap.setIsInteractive(false)
    managedRuntime.setFileManagedSettingsLoader(() => {
      throw new Error('managed hooks unavailable')
    })
    const settingsCache = await import('../src/utils/settings/settingsCache.ts')
    settingsCache.resetSettingsCache()
    try {
      const actual: AggregatedHookResult[] = []
      for await (const result of hooks.executePreModelSwitchHooks({
        from_model: 'model-a', to_model: 'model-b', requested_model: 'model-b',
        context_tokens: 0, prompt_cache_warm: false, cache_ttl: '5m',
        estimated_cache_write_usd: 0, pricing: 'default', source: 'sdk',
      })) actual.push(result)
      expect(actual).toHaveLength(1)
      expect(actual[0]?.blockingError).toEqual({
        blockingError: 'Failed to match hooks for PreModelSwitch',
        command: 'PreModelSwitch',
      })
    } finally {
      managedRuntime.setFileManagedSettingsLoader(settings.loadManagedFileSettings)
    }
  })

  test('real ordinary non-zero Pre hook remains non-blocking', async () => {
    const bootstrap = await import('../src/bootstrap/state.ts')
    bootstrap.clearRegisteredHooks()
    bootstrap.setIsInteractive(false)
    const release = bootstrap.registerHookCallbacks({ PreModelSwitch: [{
      hooks: [{ type: 'command', command: 'exit 1' }],
      pluginRoot: process.cwd(), pluginName: 'wp2c-nonzero', pluginId: 'wp2c-nonzero@local',
    }] })
    try {
      let applied = 0
      const result = await coordinator.coordinateModelSwitch(options({
        apply: () => { applied++ },
      }))
      expect(result.status).toBe('applied')
      expect(applied).toBe(1)
    } finally {
      release()
      bootstrap.clearRegisteredHooks()
    }
  })

  test.each(['command', 'callback'] as const)(
    'real %s Pre hook inner timeout is fail-closed without applying',
    async kind => {
      const bootstrap = await import('../src/bootstrap/state.ts')
      bootstrap.clearRegisteredHooks()
      bootstrap.setIsInteractive(false)
      const release = bootstrap.registerHookCallbacks({ PreModelSwitch: [{
        hooks: [kind === 'command'
          ? { type: 'command', command: 'sleep 1', timeout: 0.02 }
          : {
              type: 'callback', timeout: 0.02,
              callback: async (_input, _id, signal) => {
                await new Promise<void>(resolve => {
                  const timer = setTimeout(resolve, 5_000)
                  signal?.addEventListener('abort', () => {
                    clearTimeout(timer)
                    resolve()
                  }, { once: true })
                })
                return {}
              },
            }],
        pluginRoot: process.cwd(), pluginName: `wp2c-${kind}-timeout`,
        pluginId: `wp2c-${kind}-timeout@local`,
      }] })
      try {
        let applied = 0
        const result = await coordinator.coordinateModelSwitch(options({
          timeoutMs: 200,
          apply: () => { applied++ },
        }))
        expect(result.status).toBe('denied')
        expect(applied).toBe(0)
      } finally {
        release()
        bootstrap.clearRegisteredHooks()
      }
    },
  )

  test('revalidates one changed model and rejects a second change', async () => {
    let current = 'model-a'
    let calls = 0
    let applied = false
    const accepted = await coordinator.coordinateModelSwitch(options({
      getCurrentModel: () => current,
      apply: () => { applied = true },
      executePre: async function* () {
        calls++
        if (calls === 1) current = 'model-external'
      },
    }))
    expect(accepted.status).toBe('applied')
    expect(calls).toBe(2)
    expect(applied).toBe(true)

    current = 'model-a'
    calls = 0
    applied = false
    const rejected = await coordinator.coordinateModelSwitch(options({
      getCurrentModel: () => current,
      apply: () => { applied = true },
      executePre: async function* () {
        calls++
        if (calls === 1) current = 'model-external'
        if (calls === 2) current = 'model-second-change'
      },
    }))
    expect(rejected.status).toBe('denied')
    expect(calls).toBe(2)
    expect(applied).toBe(false)
  })

  test('revalidation that reaches the target is unchanged without a second Pre or apply', async () => {
    let current = 'model-a'
    let hooks = 0
    let applies = 0
    let unchangedApplies = 0
    const result = await coordinator.coordinateModelSwitch(options({
      getCurrentModel: () => current,
      apply: () => { applies++ },
      applyOnUnchanged: () => { unchangedApplies++ },
      executePre: async function* () {
        hooks++
        current = 'model-b'
      },
    }))
    expect(result.status).toBe('unchanged')
    expect(hooks).toBe(1)
    expect(applies).toBe(0)
    expect(unchangedApplies).toBe(0)
  })

  test('latestPick prevents an older async decision from overwriting a newer selection', async () => {
    let current = 'model-a'
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let firstCalls = 0
    const first = coordinator.coordinateModelSwitch(options({
      toModel: 'model-b', getCurrentModel: () => current,
      apply: () => { current = 'model-b' },
      executePre: async function* () {
        firstCalls++
        if (firstCalls === 1) await gate
      },
    }))
    const second = await coordinator.coordinateModelSwitch(options({
      toModel: 'model-c', getCurrentModel: () => current,
      apply: () => { current = 'model-c' },
    }))
    expect(second.status).toBe('applied')
    release()
    expect((await first).status).toBe('denied')
    expect(current).toBe('model-c')
  })

  test('same-target newer request supersedes an older unchanged result without applying its flags', async () => {
    let current = 'model-a'
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let olderApplies = 0
    let olderFlagApplies = 0
    let olderHooks = 0
    const older = coordinator.coordinateModelSwitch(options({
      getCurrentModel: () => current,
      apply: () => { olderApplies++ },
      applyOnUnchanged: () => { olderFlagApplies++ },
      executePre: async function* () {
        olderHooks++
        await gate
      },
    }))
    const newer = await coordinator.coordinateModelSwitch(options({
      getCurrentModel: () => current,
      apply: () => { current = 'model-b' },
      executePre: async function* () {},
    }))
    expect(newer.status).toBe('applied')
    release()
    expect(await older).toMatchObject({
      status: 'denied', reason: 'Model switch superseded by a newer request',
    })
    expect(olderHooks).toBe(1)
    expect(olderApplies).toBe(0)
    expect(olderFlagApplies).toBe(0)
    expect(current).toBe('model-b')
  })

  test('normal, revalidated and aborted decisions remove all shared abort listeners', async () => {
    const parent = new AbortController()
    const baseline = getEventListeners(parent.signal, 'abort').length
    let current = 'model-a'
    const normal = await coordinator.coordinateModelSwitch(options({
      signal: parent.signal,
      getCurrentModel: () => current,
      apply: () => { current = 'model-b' },
      executePre: async function* () {},
    }))
    expect(normal.status).toBe('applied')
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(baseline)

    current = 'model-a'
    let calls = 0
    const revalidated = await coordinator.coordinateModelSwitch(options({
      signal: parent.signal,
      getCurrentModel: () => current,
      apply: () => { current = 'model-b' },
      executePre: async function* () {
        calls++
        if (calls === 1) current = 'model-external'
      },
    }))
    expect(revalidated.status).toBe('applied')
    expect(calls).toBe(2)
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(baseline)

    current = 'model-a'
    const aborted = coordinator.coordinateModelSwitch(options({
      signal: parent.signal,
      getCurrentModel: () => current,
      executePre: async function* (_fields, signal) {
        await new Promise<void>(resolve => {
          signal?.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    }))
    parent.abort()
    expect(await aborted).toMatchObject({ status: 'denied', reason: 'PreModelSwitch aborted' })
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(baseline)
  })

  test('same-value model skips Pre/model write but atomically applies other flags', async () => {
    let hooks = 0
    let modelApplies = 0
    let otherFlagApplies = 0
    const result = await coordinator.coordinateModelSwitch(options({
      toModel: 'model-a', requestedModel: 'model-a',
      executePre: async function* () { hooks++ },
      apply: () => { modelApplies++ },
      applyOnUnchanged: () => { otherFlagApplies++ },
    }))
    expect(result.status).toBe('unchanged')
    expect(hooks).toBe(0)
    expect(modelApplies).toBe(0)
    expect(otherFlagApplies).toBe(1)

    const plainSetModel = await coordinator.coordinateModelSwitch(options({
      toModel: 'model-a', requestedModel: 'model-a',
      executePre: async function* () { hooks++ },
      apply: () => { modelApplies++ },
    }))
    expect(plainSetModel.status).toBe('unchanged')
    expect(hooks).toBe(0)
    expect(modelApplies).toBe(0)
    expect(otherFlagApplies).toBe(1)
  })

  test('switchModelWithHooks schedules real Post only after a real change', async () => {
    const bootstrap = await import('../src/bootstrap/state.ts')
    const queue = await import('../src/utils/model/postModelSwitchQueue.ts')
    bootstrap.clearRegisteredHooks()
    queue.resetPostModelSwitchQueueForTesting()
    bootstrap.registerHookCallbacks({ PostModelSwitch: [{
      hooks: [{
        type: 'command',
        command: `printf '{"hookSpecificOutput":{"hookEventName":"PostModelSwitch","additionalContext":"WRAPPER_POST"}}'`,
      }],
      pluginRoot: process.cwd(), pluginName: 'wp2c', pluginId: 'wp2c@local',
    }] })
    let current = 'model-a'
    const applied = await coordinator.switchModelWithHooks(options({
      getCurrentModel: () => current,
      apply: () => { current = 'model-b' },
    }))
    expect(applied.status).toBe('applied')
    expect(await queue.drainPostModelSwitch('model-b')).toEqual(['WRAPPER_POST'])
    const unchanged = await coordinator.switchModelWithHooks(options({
      fromModel: 'model-b', toModel: 'model-b', getCurrentModel: () => current,
      executePre: async function* () { throw new Error('same value must skip Pre') },
    }))
    expect(unchanged.status).toBe('unchanged')
    expect(await queue.drainPostModelSwitch('model-b')).toEqual([])
    queue.closePostModelSwitchQueue()
    bootstrap.clearRegisteredHooks()
  })

  test('wrapper revalidation to target does not emit a from-equals-to Post', async () => {
    const queue = await import('../src/utils/model/postModelSwitchQueue.ts')
    queue.resetPostModelSwitchQueueForTesting()
    let current = 'model-a'
    let hooks = 0
    let applies = 0
    const result = await coordinator.switchModelWithHooks(options({
      getCurrentModel: () => current,
      apply: () => { applies++; current = 'model-b' },
      executePre: async function* () {
        hooks++
        current = 'model-b'
      },
    }))
    expect(result.status).toBe('unchanged')
    expect(hooks).toBe(1)
    expect(applies).toBe(0)
    expect(await queue.drainPostModelSwitch('model-b')).toEqual([])
    queue.closePostModelSwitchQueue()
  })

  test('REPL callout handler runs picker Pre/Post and preserves deny reason', async () => {
    const bootstrap = await import('../src/bootstrap/state.ts')
    const queue = await import('../src/utils/model/postModelSwitchQueue.ts')
    queue.resetPostModelSwitchQueueForTesting()
    bootstrap.clearRegisteredHooks()
    const preInputs: PreModelSwitchHookInput[] = []
    let decision: 'allow' | 'deny' = 'allow'
    bootstrap.registerHookCallbacks({
      PreModelSwitch: [{ hooks: [{
        type: 'callback',
        callback: async input => {
          if (input.hook_event_name !== 'PreModelSwitch') return {}
          preInputs.push(input)
          return { hookSpecificOutput: {
            hookEventName: 'PreModelSwitch', permissionDecision: decision,
            permissionDecisionReason: 'CALLOUT_DENY_EXACT',
          } }
        },
      }] }],
      PostModelSwitch: [{ hooks: [{
        type: 'command',
        command: `printf '{"hookSpecificOutput":{"hookEventName":"PostModelSwitch","additionalContext":"CALLOUT_POST"}}'`,
      }], pluginRoot: process.cwd(), pluginName: 'wp2c-callout', pluginId: 'wp2c-callout@local' }],
    })
    let current = 'model-a'
    const denied: string[] = []
    const handler = coordinator.createModelCalloutHandler({
      getCurrentModel: () => current,
      getMessages: () => [response()],
      apply: model => { current = model },
      onDenied: reason => { denied.push(reason) },
    })
    try {
      await handler('switch', 'model-b')
      expect(current).toBe('model-b')
      expect(preInputs.at(-1)).toMatchObject({ source: 'picker', to_model: 'model-b' })
      expect(await queue.drainPostModelSwitch('model-b')).toEqual(['CALLOUT_POST'])
      decision = 'deny'
      await handler('switch', 'model-c')
      expect(current).toBe('model-b')
      expect(denied).toEqual(['CALLOUT_DENY_EXACT'])
    } finally {
      queue.closePostModelSwitchQueue()
      bootstrap.clearRegisteredHooks()
    }
  })

  test('bridge set_model awaits deny/allow verdict and never reports unconditional success', async () => {
    const { handleServerControlRequest } = await import('../src/bridge/bridgeMessaging.ts')
    const bootstrap = await import('../src/bootstrap/state.ts')
    const queue = await import('../src/utils/model/postModelSwitchQueue.ts')
    queue.resetPostModelSwitchQueueForTesting()
    bootstrap.clearRegisteredHooks()
    let decision: 'allow' | 'deny' = 'deny'
    const preInputs: PreModelSwitchHookInput[] = []
    bootstrap.registerHookCallbacks({
      PreModelSwitch: [{ hooks: [{
        type: 'callback',
        callback: async input => {
          if (input.hook_event_name !== 'PreModelSwitch') return {}
          preInputs.push(input)
          return { hookSpecificOutput: {
            hookEventName: 'PreModelSwitch', permissionDecision: decision,
            permissionDecisionReason: 'BRIDGE_DENY_EXACT',
          } }
        },
      }] }],
      PostModelSwitch: [{ hooks: [{
        type: 'command',
        command: `printf '{"hookSpecificOutput":{"hookEventName":"PostModelSwitch","additionalContext":"BRIDGE_POST"}}'`,
      }], pluginRoot: process.cwd(), pluginName: 'wp2c-bridge', pluginId: 'wp2c-bridge@local' }],
    })
    const writes: Array<Record<string, unknown>> = []
    const transport = { write: async (event: Record<string, unknown>) => { writes.push(event) } }
    let current = 'model-a'
    const onSetModel = async (model: string | undefined) => {
      const result = await coordinator.switchModelWithHooks(options({
        toModel: model ?? 'model-default', requestedModel: model ?? null,
        getCurrentModel: () => current,
        apply: () => { current = model ?? 'model-default' },
      }))
      return result.status === 'denied'
        ? { ok: false as const, error: result.reason }
        : { ok: true as const }
    }
    const request = {
      type: 'control_request', request_id: 'bridge-model-1',
      request: { subtype: 'set_model', model: 'model-b' },
    }
    try {
      await handleServerControlRequest(request as never, {
        transport: transport as never, sessionId: 'session-local', onSetModel,
      })
      expect(current).toBe('model-a')
      expect(writes.at(-1)).toMatchObject({ response: {
        subtype: 'error', request_id: 'bridge-model-1', error: 'BRIDGE_DENY_EXACT',
      } })
      expect(await queue.drainPostModelSwitch('model-b')).toEqual([])

      decision = 'allow'
      await handleServerControlRequest(request as never, {
        transport: transport as never, sessionId: 'session-local', onSetModel,
      })
      expect(current).toBe('model-b')
      expect(preInputs.at(-1)).toMatchObject({ source: 'sdk' })
      expect(writes.at(-1)).toMatchObject({ response: {
        subtype: 'success', request_id: 'bridge-model-1',
      } })
      expect(await queue.drainPostModelSwitch('model-b')).toEqual(['BRIDGE_POST'])
    } finally {
      queue.closePostModelSwitchQueue()
      bootstrap.clearRegisteredHooks()
    }
  })
})
