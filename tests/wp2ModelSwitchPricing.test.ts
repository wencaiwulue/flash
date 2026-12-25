import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import type { Message } from '../src/types/message.ts'

let pricing: typeof import('../src/utils/model/modelSwitchPricing.ts')
let settings: typeof import('../src/utils/settings/settings.ts')
let remote: typeof import('../src/services/remoteManagedSettings/syncCacheState.ts')
let resetRemote: typeof import('../src/services/remoteManagedSettings/syncCache.ts').resetSyncCache
let managed: typeof import('../src/utils/settings/managedSettingsRuntime.ts')
let helperState: typeof import('../src/utils/settings/policyHelperState.ts')
let mdm: typeof import('../src/utils/settings/mdm/settings.ts')
let resetSettings: typeof import('../src/utils/settings/settingsCache.ts').resetSettingsCache

beforeAll(async () => {
  Object.assign(globalThis, { MACRO: {
    VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
    VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
  } })
  pricing = await import('../src/utils/model/modelSwitchPricing.ts')
  settings = await import('../src/utils/settings/settings.ts')
  remote = await import('../src/services/remoteManagedSettings/syncCacheState.ts')
  ;({ resetSyncCache: resetRemote } = await import('../src/services/remoteManagedSettings/syncCache.ts'))
  managed = await import('../src/utils/settings/managedSettingsRuntime.ts')
  helperState = await import('../src/utils/settings/policyHelperState.ts')
  mdm = await import('../src/utils/settings/mdm/settings.ts')
  ;({ resetSettingsCache: resetSettings } = await import('../src/utils/settings/settingsCache.ts'))
})

afterEach(() => {
  helperState.getPolicyHelperState().snapshot = undefined
  mdm.setMdmSettingsCache(
    { settings: {}, errors: [] },
    { settings: {}, errors: [] },
  )
  managed.setParentManagedSettings(undefined)
  resetRemote()
  resetSettings()
  delete process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST
})

function assistant(
  model: string,
  usage: Record<string, unknown>,
  timestamp: string,
): Message {
  return {
    type: 'assistant', uuid: `${model}-${timestamp}`, timestamp,
    message: {
      id: `msg-${timestamp}`, type: 'message', role: 'assistant', model,
      content: [{ type: 'text', text: 'real response' }],
      stop_reason: 'end_turn', stop_sequence: null, usage,
    },
  } as unknown as Message
}

const usage = {
  input_tokens: 10, output_tokens: 40,
  cache_read_input_tokens: 20, cache_creation_input_tokens: 30,
  cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 0 },
}

const override = {
  input: 1, output: 2, cacheRead: 3, cacheWrite: 10,
}

describe('WP2-C model switch pricing', () => {
  test('uses only the last real response for context, warmth and TTL', () => {
    const messages = [
      assistant('old', { ...usage, input_tokens: 900 }, '2026-12-20T00:00:00.000Z'),
      assistant('current', usage, '2026-12-20T00:00:00.000Z'),
    ]
    const now = Date.parse('2026-12-20T00:04:59.000Z')
    const fields = pricing.buildModelSwitchFields({
      fromModel: 'current', toModel: 'claude-sonnet-4-6', requestedModel: 'sonnet',
      source: 'command', getMessages: () => messages, now: () => now,
    })
    expect(fields).toMatchObject({
      context_tokens: 100, prompt_cache_warm: true, cache_ttl: '5m',
      estimated_cache_write_usd: 0.0004, pricing: 'catalog',
    })
    expect(pricing.buildModelSwitchFields({
      fromModel: 'current', toModel: 'claude-sonnet-4-6', requestedModel: 'sonnet',
      source: 'command', getMessages: () => messages,
      now: () => Date.parse('2026-12-20T00:05:00.000Z'),
    }).prompt_cache_warm).toBe(false)
    expect(pricing.buildModelSwitchFields({
      fromModel: 'none', toModel: 'claude-sonnet-4-6', requestedModel: null,
      source: 'sdk', getMessages: () => [],
    })).toMatchObject({ context_tokens: 0, prompt_cache_warm: false })
  })

  test('uses 1h from the previous response and prices the target at twice the 5m catalog write rate', () => {
    const messages = [assistant('current', {
      ...usage,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 30 },
    }, '2026-12-20T00:00:00.000Z')]
    expect(pricing.getModelSwitchCacheTTL(messages)).toBe('1h')
    expect(pricing.estimateCacheWriteUsd('claude-sonnet-4-6', 1000, '1h')).toEqual({
      estimated_cache_write_usd: 0.0075, pricing: 'catalog',
    })
  })

  test('configured override wins and managed cacheWrite has one rate for both TTLs', () => {
    const configured = pricing.compileManagedModelPricing({
      multiplier: 2, overrides: { 'claude-sonnet-4-6': override },
    })
    expect(pricing.estimateCacheWriteUsd('sonnet', 1000, '5m', configured)).toEqual({
      estimated_cache_write_usd: 0.02, pricing: 'configured',
    })
    expect(pricing.estimateCacheWriteUsd('sonnet', 1000, '1h', configured)).toEqual({
      estimated_cache_write_usd: 0.02, pricing: 'configured',
    })
  })

  test('managed multiplier configures catalog and unknown target remains default', () => {
    const configured = pricing.compileManagedModelPricing({ multiplier: 2 })
    expect(pricing.estimateCacheWriteUsd('claude-sonnet-4-6', 1000, '5m', configured)).toEqual({
      estimated_cache_write_usd: 0.0075, pricing: 'configured',
    })
    expect(pricing.estimateCacheWriteUsd('opaque-gateway-model', 1000, '5m', configured)).toEqual({
      estimated_cache_write_usd: 0.0063, pricing: 'default',
    })
  })

  test('unconfirmed remote cache stays catalog and confirmed remote becomes configured', () => {
    const settings = { modelPricing: { overrides: { 'claude-sonnet-4-6': override } } }
    remote.setEligibility(true)
    remote.setSessionCache(settings, false)
    resetSettings()
    expect(pricing.estimateCacheWriteUsd('claude-sonnet-4-6', 1000, '5m')).toEqual({
      estimated_cache_write_usd: 0.0038, pricing: 'catalog',
    })
    remote.setSessionCache(settings, true)
    resetSettings()
    expect(pricing.estimateCacheWriteUsd('claude-sonnet-4-6', 1000, '5m')).toEqual({
      estimated_cache_write_usd: 0.01, pricing: 'configured',
    })
  })

  test.each([
    { helperRemote: false, confirmed: false, managed: true },
    { helperRemote: false, confirmed: true, managed: true },
    { helperRemote: true, confirmed: false, managed: false },
    { helperRemote: true, confirmed: true, managed: true },
  ])('helper remote=$helperRemote with remote confirmed=$confirmed keeps policy ownership and confirmation aligned', ({
    helperRemote,
    confirmed,
    managed,
  }) => {
    helperState.getPolicyHelperState().snapshot = {
      config: null,
      fromPerOs: false,
      source: helperRemote ? 'remote' : 'file',
      entryKey: 'policyHelper',
      serving: 'helper',
      remote: helperRemote,
      mergesOutput: false,
      baseSettings: {},
      output: { managedSettings: { modelPricing: { multiplier: 2 } } },
      warnings: [],
    }
    remote.setEligibility(true)
    remote.setSessionCache({ model: 'remote-other-key' }, confirmed)
    resetSettings()

    expect(settings.getSettingsForSource('policySettings')).toEqual({
      modelPricing: { multiplier: 2 },
    })
    expect(settings.getPolicySettingsOrigin()).toBe('remote')
    expect(pricing.readManagedModelPricing()?.multiplier).toBe(managed ? 2 : undefined)
    expect(pricing.estimateCacheWriteUsd('claude-sonnet-4-6', 1000, '5m')).toEqual({
      estimated_cache_write_usd: managed ? 0.0075 : 0.0038,
      pricing: managed ? 'configured' : 'catalog',
    })
  })

  test('host pricing requires managed-by-host and no own admin modelPricing key', () => {
    managed.setParentManagedSettings({ modelPricing: {
      overrides: { 'claude-sonnet-4-6': override },
    } })
    resetSettings()
    expect(pricing.readManagedModelPricing()).toBeUndefined()

    process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1'
    remote.setEligibility(true)
    remote.setSessionCache({ model: 'admin-other-key-only' }, true)
    resetSettings()
    expect(pricing.readManagedModelPricing()?.exact.has('claude-sonnet-4-6')).toBe(true)

    remote.setSessionCache({ modelPricing: { multiplier: 2 } }, true)
    resetSettings()
    expect(pricing.estimateCacheWriteUsd('claude-sonnet-4-6', 1000, '5m')).toEqual({
      estimated_cache_write_usd: 0.0075, pricing: 'configured',
    })
  })

  test.each([
    { name: 'disabled', managedByHost: undefined },
    { name: 'enabled', managedByHost: '1' },
  ])('helper-only pricing wins over parent pricing with managed-by-host $name', ({
    managedByHost,
  }) => {
    helperState.getPolicyHelperState().snapshot = {
      config: null,
      fromPerOs: false,
      source: 'file',
      entryKey: 'policyHelper',
      serving: 'helper',
      remote: false,
      mergesOutput: false,
      baseSettings: {},
      output: { managedSettings: { modelPricing: { multiplier: 2 } } },
      warnings: [],
    }
    managed.setParentManagedSettings({ modelPricing: { multiplier: 3 } })
    if (managedByHost !== undefined) {
      process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = managedByHost
    }
    resetSettings()

    expect(pricing.readManagedModelPricing()?.multiplier).toBe(2)
    expect(pricing.estimateCacheWriteUsd('claude-sonnet-4-6', 1000, '5m')).toEqual({
      estimated_cache_write_usd: 0.0075,
      pricing: 'configured',
    })
  })

  test('helper pricing wins when HKCU also has a pricing row', () => {
    helperState.getPolicyHelperState().snapshot = {
      config: null,
      fromPerOs: false,
      source: 'file',
      entryKey: 'policyHelper',
      serving: 'helper',
      remote: false,
      mergesOutput: false,
      baseSettings: {},
      output: { managedSettings: { modelPricing: { multiplier: 2 } } },
      warnings: [],
    }
    mdm.setMdmSettingsCache(
      { settings: {}, errors: [] },
      { settings: { modelPricing: { multiplier: 3 } }, errors: [] },
    )
    resetSettings()

    expect(pricing.readManagedModelPricing()?.multiplier).toBe(2)
  })

  test('HKCU-only pricing stays catalog', () => {
    mdm.setMdmSettingsCache(
      { settings: {}, errors: [] },
      { settings: { modelPricing: { multiplier: 2 } }, errors: [] },
    )
    resetSettings()

    expect(pricing.readManagedModelPricing()).toBeUndefined()
    expect(pricing.estimateCacheWriteUsd('claude-sonnet-4-6', 1000, '5m')).toEqual({
      estimated_cache_write_usd: 0.0038,
      pricing: 'catalog',
    })
  })

  test('HKCU pricing is ignored in favor of a legitimate host fallback', () => {
    mdm.setMdmSettingsCache(
      { settings: {}, errors: [] },
      { settings: { modelPricing: { multiplier: 2 } }, errors: [] },
    )
    managed.setParentManagedSettings({ modelPricing: { multiplier: 3 } })
    process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1'
    resetSettings()

    expect(pricing.readManagedModelPricing()?.multiplier).toBe(3)
    expect(pricing.estimateCacheWriteUsd('claude-sonnet-4-6', 1000, '5m')).toEqual({
      estimated_cache_write_usd: 0.0113,
      pricing: 'configured',
    })
  })

  test('managed rates accept 0 and 10000 and reject every out-of-range boundary', () => {
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
      for (const rate of [0, 10_000]) {
        expect(() => pricing.compileManagedModelPricing({
          overrides: { custom: { ...override, [key]: rate } },
        })).not.toThrow()
      }
      for (const rate of [-1, 10_001, Number.POSITIVE_INFINITY, Number.NaN]) {
        expect(() => pricing.compileManagedModelPricing({
          overrides: { custom: { ...override, [key]: rate } },
        })).toThrow(`custom.${key}`)
      }
    }
  })

  test('exact custom IDs preserve case and slash while builtin canonical lookup stays independent', () => {
    const configured = pricing.compileManagedModelPricing({
      overrides: {
        Foo: { ...override, cacheWrite: 1 },
        foo: { ...override, cacheWrite: 2 },
        'azure/Deployment-A': { ...override, cacheWrite: 3 },
        opus: { ...override, cacheWrite: 4 },
      },
    })!
    expect([...configured.exact.keys()]).toEqual(['Foo', 'foo', 'azure/Deployment-A', 'opus'])
    expect(configured.exact.get('Foo')?.promptCacheWriteTokens).toBe(1)
    expect(configured.exact.get('foo')?.promptCacheWriteTokens).toBe(2)
    expect(pricing.estimateCacheWriteUsd('azure/Deployment-A', 1000, '5m', configured)).toEqual({
      estimated_cache_write_usd: 0.003, pricing: 'configured',
    })
    expect(pricing.estimateCacheWriteUsd('claude-opus-4-6', 1000, '5m', configured)).toEqual({
      estimated_cache_write_usd: 0.004, pricing: 'configured',
    })
  })

  test.each(['FOO', 'AZURE/deployment-a'])('unconfigured custom ID %s stays default instead of using a lowercase builtin fallback', target => {
    const configured = pricing.compileManagedModelPricing({
      overrides: {
        Foo: { ...override, cacheWrite: 1 },
        foo: { ...override, cacheWrite: 2 },
        'azure/Deployment-A': { ...override, cacheWrite: 3 },
      },
    })

    expect(pricing.estimateCacheWriteUsd(target, 1000, '5m', configured)).toEqual({
      estimated_cache_write_usd: 0.0063, pricing: 'default',
    })
  })

  test('builtin alias, date and provider overrides share their canonical catalog row', () => {
    const configured = pricing.compileManagedModelPricing({
      overrides: {
        opus: { ...override, cacheWrite: 4 },
        'claude-sonnet-4-6-20260201': { ...override, cacheWrite: 5 },
        'us.anthropic.claude-haiku-4-5-20251001-v1:0': { ...override, cacheWrite: 6 },
      },
    })!

    expect(pricing.estimateCacheWriteUsd('claude-opus-4-6-20251001', 1000, '5m', configured)).toEqual({
      estimated_cache_write_usd: 0.004, pricing: 'configured',
    })
    expect(pricing.estimateCacheWriteUsd('sonnet', 1000, '5m', configured)).toEqual({
      estimated_cache_write_usd: 0.005, pricing: 'configured',
    })
    expect(pricing.estimateCacheWriteUsd('haiku', 1000, '5m', configured)).toEqual({
      estimated_cache_write_usd: 0.006, pricing: 'configured',
    })
  })

  test('invalid managed values fail explicitly and prototype keys are rejected', () => {
    for (const value of [
      [], { multiplier: 0 }, { multiplier: 11 }, { overrides: [] },
      { overrides: { '': override } },
      { overrides: { 'claude-sonnet-4-6': { ...override, cacheWrite: -1 } } },
      JSON.parse('{"overrides":{"__proto__":{"input":1,"output":2,"cacheRead":3,"cacheWrite":4}}}'),
      { overrides: { prototype: override } },
      { overrides: { constructor: override } },
    ]) {
      expect(() => pricing.compileManagedModelPricing(value)).toThrow()
    }
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined()
    expect(pricing.estimateCacheWriteUsd('constructor', 1000, '5m').pricing).toBe('default')
  })
})
