# WP2-C PreModelSwitch、PostModelSwitch 与 Cache/Token 契约 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在真实模型切换入口、SDK 控制请求和下一模型请求上对齐上游 2.1.311 的 PreModelSwitch、PostModelSwitch、cache/token 与只读 modelPricing 推导；独立终审和用户批准后只转换 2 个 ignored 条目。

**Architecture:** 复用 WP2-A/B 的 owner context、ALS、hook executor、错误边界与 cleanup。`modelSwitchPricing.ts` 纯推导 fields 与 managed 价格，`modelSwitch.ts` 统一 Pre 决策、状态重验、latestPick 和真实 apply，`postModelSwitchQueue.ts` 以 owner-local landedOn/generation/inFlight/pending 在每个用户 query turn 的第一次主线程 `callModel` 前交付当前 generation 的 latest-only 输出；SDK、print bridge、REPL bridge 与 callout 共用同一 wrapper。

**Tech Stack:** Bun、TypeScript、Zod、Node.js AsyncLocalStorage、React/Ink、真实 shell writer/marker、离线 MockAnthropic、dist SDK/CLI/PTY harness。

## Global Constraints

- 工作目录固定为 `/Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0`，基线 HEAD 为 `e67ffe45`；唯一需求来源是 `docs/superpowers/specs/2026-12-20-upstream-model-switch-hooks-design.md`，上游基线为 `2.1.311`，二进制证据 SHA-256 为 `85d8c08707fcfd1e78ffa0204eefbc6ec9e4fe22f375fb2767ef85d957ed3161`。
- 复用现有模型 canonicalization、模型写入、settings、QueryEngine、Query、SDK controls 和 mock/dist 设施；不得新建第二套 hook 协议、executor 或全局模型 runtime，不得读取 WP3 全局累计 `modelUsage/cost` 代替最后主线程响应。
- Pre 默认 30s 总等待上限且 deny > ask > allow；exit 2/block、timeout、控制流关闭、managed hook 不可用 fail-closed，其他非 0/2 为非阻塞错误。ask 只允许交互 `/model` 弹窗；auto/resume 跳过 Pre。
- Post 默认执行上限 30s，到时 abort+detach 并禁止迟到输出；下一真实模型请求最多等当前 generation 的 inFlight 5s，只有该 drain 超时顺延到后续主请求；latest-only、去重、close 禁止迟到交付。单 turn fallback chain 不执行 Post，重复同值 setModel 不执行 Pre/Post。
- context_tokens 为最后主线程响应 input+cacheRead+cacheWrite+output，首响应前 0；warm/TTL 属切换前会话；estimated_cache_write_usd 按 to_model/cache_ttl 估算且最多四位小数。pricing 只可能 configured/catalog/default。
- `setting:modelPricing`、`setting:modelPricing.multiplier`、`setting:modelPricing.overrides` 始终不转 aligned；只读 managed 配置，remote 未确认保持 catalog，非法 managed 必须显式失败，prototype 键不得读写原型。
- 只创建 spec 指定的五个测试文件；可改现有 integration support，但不得以 callback 被调用或 mock 自证代替真实切换、下一请求、writer/marker。真实 provider、账号、远程 managed 服务和 live-required 验证未执行不得写通过。
- 不改四个未跟踪 `fixtures/token-count-0ec853c8c1b3.json`、`fixtures/token-count-54c3c22572a9.json`、`fixtures/token-count-6454eacc7a56.json`、`fixtures/token-count-b235897e0689.json`，不得提交它们。
- 每任务先观察真实 RED，再最小 GREEN、相关回归、独立 spec/code review、提交。`bun run test` 以逐文件顺序执行的退出码和无 `Failed test files` 为准；dist 测试前必须重新 build。
- Tasks 1–4 不改矩阵；Task 5 独立 whole-branch review 达 0 Critical/0 Important 且用户明确批准后，才转换精确 `hook:PreModelSwitch`、`hook:PostModelSwitch`，达到 119 aligned / 594 ignored / 8 blocked / 10 excluded，原始 620 IDs 不变。
- 所有提交信息以 `Co-Authored-By: Kimi <noreply@anthropic.com>` 结尾；本工作包不 push。

---

## WP2-C 独立审查整改映射

| Finding | 本计划的强制修复与真实行为证据 |
|---|---|
| P01 | Task 2 以 `applyOnUnchanged` 分离“模型不变”和“其他 flag 不变”；Task 5 分别用 SDK 与 print `apply_flag_settings` 验证同模型仍应用其他 flag、Pre/Post/model breadcrumb 均为零。 |
| P02 | Task 4 同时修改 `fast.tsx` 与 `PromptInput.tsx` 的 `FastModePicker`；Task 5 的 meta+o 热键 PTY 用第一响应后的真实 messages 断言 Pre cache 字段。 |
| P03 | Task 2 的 Pre 专用 match/managed catch 产出 `blockingError`；测试直接驱动真实 `executePreModelSwitchHooks`，不注入 throw，并以真实普通非 0 hook 验证非阻塞。 |
| P04 | Task 2 在重验时发现 canonical `observed===target` 立即 `unchanged`；Task 4 在 wrapper 与 queue 两层同值防御，断言 Pre 一次、apply/Post 零次。 |
| P05 | Task 3 每次 schedule 单调递增 generation，Pending/Flight/addPending/drain 全带 generation；A→B→A 与旧 flight 迟到 settle 不得复活。 |
| P06 | Task 3 以 30s race/deadline detach inFlight，观察原执行 Promise 的迟到 settle/rejection；addPending 同查 closed/aborted/generation，5s 仅用于 drain。 |
| P07 | Task 3 仅 `sdk`/`repl_main_thread*` observe/drain；真实 query 负例覆盖 compact、subagent 不同模型、model validation，主 pending 留到下一主请求。 |
| P08 | Task 3 的 turn-local once guard 只在第一次主请求观察；Task 5 的 529 fallback 返回 tool_use 并继续下一 API 请求，仍断言 Post 为零。 |
| P09 | Task 1 同时 gate managed-by-host truthy 与有效 managed policy 无 own `modelPricing`；覆盖 admin 其他 key、admin pricing 优先、remote 未确认/确认。 |
| P10 | Task 4 接 `useReplBridge`、print bridge、bridge awaitable verdict 与 REPL callout，surface 分别 sdk/picker；本地 mock transport 验证 deny reason 与 allow，callout 验证 Pre/Post。 |
| M01 | Task 1 四种 managed rate 均限定 0..10000，覆盖 0、10000、10001、负数、Infinity、NaN。 |
| M02 | Task 1 exact 保留大小写、`/` 与 custom ID，仅拒绝空键/原型污染键；canonical builtin 使用独立 map。 |
| M03 | 按用户本次明确决定，不改既有选择：所有计划提交及本次修复提交继续使用 `Co-Authored-By: Kimi <noreply@anthropic.com>`，不改成 Claude。 |
| R01 | Task 5 基线 RED 同时复制修改后的 `tests/integration/config-acceptance/form/launcher.ts`，保证第五个 `input` 参数与 stdin 写入/关闭在基线可用；print RED 必须落到 `settings-same` 的 P01 消费者断言，不接受支架超时/EOF。 |
| R02 | Tasks 4–5 的 hook 测试按 `hook_event_name` 收窄到 `PreModelSwitchHookInput`/`PostModelSwitchHookInput` 后保存或读取模型字段；command matcher 补齐 `pluginRoot/pluginName/pluginId`，以 TypeScript 诊断而非转译结果验收。 |

所有新增边界均先取得行为 RED：单元测试先对旧行为/缺失接口失败，真实 executor 与 query 测试不得仅靠模块缺失充当最终 RED；Task 5 在 `e67ffe45` dist 上重跑同一消费者测试并记录各项失败，再在当前分支取得 GREEN。

### Task 1: modelSwitchPricing 的最后响应、TTL 与 managed 价格推导

**Files:**
- Create: `src/utils/model/modelSwitchPricing.ts`
- Modify: `src/services/remoteManagedSettings/syncCacheState.ts:34-49,70-96`
- Modify: `src/services/remoteManagedSettings/index.ts:535-635`
- Test: `tests/wp2ModelSwitchPricing.test.ts`

**Interfaces:**
- Consumes: `tokenCountFromLastAPIResponse(messages)`、`getTokenUsage(message)`、`MODEL_COSTS`、`canonicalizeModelForMatch(model)`、`getSettingsForSource('policySettings')`、`getPolicySettingsOrigin()`、`getParentManagedSettings()`。
- Produces: `ModelSwitchSource = 'command'|'picker'|'sdk'|'auto'|'resume'`；`CacheTTL = '5m'|'1h'`；`ModelSwitchFields`；`getLastResponseModel(messages): string|undefined`；`getModelSwitchCacheTTL(messages): CacheTTL`；`compileManagedModelPricing(value): CompiledModelPricing|undefined`；`readManagedModelPricing(): CompiledModelPricing|undefined`；`estimateCacheWriteUsd(toModel, contextTokens, cacheTTL, managed?): { estimated_cache_write_usd:number; pricing:'configured'|'catalog'|'default' }`；`buildModelSwitchFields(options): ModelSwitchFields`。

- [ ] **Step 1: 写 cache、configured/catalog/default、remote/host 与原型键失败测试**

创建 `tests/wp2ModelSwitchPricing.test.ts`：

```ts
import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import type { Message } from '../src/types/message.ts'

let pricing: typeof import('../src/utils/model/modelSwitchPricing.ts')
let remote: typeof import('../src/services/remoteManagedSettings/syncCacheState.ts')
let resetRemote: typeof import('../src/services/remoteManagedSettings/syncCache.ts').resetSyncCache
let managed: typeof import('../src/utils/settings/managedSettingsRuntime.ts')
let resetSettings: typeof import('../src/utils/settings/settingsCache.ts').resetSettingsCache

beforeAll(async () => {
  Object.assign(globalThis, { MACRO: {
    VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
    VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
  } })
  pricing = await import('../src/utils/model/modelSwitchPricing.ts')
  remote = await import('../src/services/remoteManagedSettings/syncCacheState.ts')
  ;({ resetSyncCache: resetRemote } = await import('../src/services/remoteManagedSettings/syncCache.ts'))
  managed = await import('../src/utils/settings/managedSettingsRuntime.ts')
  ;({ resetSettingsCache: resetSettings } = await import('../src/utils/settings/settingsCache.ts'))
})

afterEach(() => {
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
```

- [ ] **Step 2: 运行测试并确认 RED**

Run: `bun test tests/wp2ModelSwitchPricing.test.ts`

Expected: exit 1，动态导入找不到 `modelSwitchPricing.ts`；不得用跳过测试取得 GREEN。

- [ ] **Step 3: 实现 remote 确认标记与完整 pricing 模块**

将 `syncCacheState.ts` 的 cache 状态与写入函数精确替换为：

```ts
let sessionCache: SettingsJson | null = null
let eligible: boolean | undefined
let remoteConfirmed = false

export function setSessionCache(
  value: SettingsJson | null,
  confirmed = false,
): void {
  sessionCache = value
  remoteConfirmed = confirmed
}

export function resetSyncCache(): void {
  sessionCache = null
  eligible = undefined
  remoteConfirmed = false
}

export function setEligibility(v: boolean): boolean {
  eligible = v
  return v
}

export function isRemoteManagedSettingsConfirmed(): boolean {
  return sessionCache !== null && remoteConfirmed
}
```

在 `getRemoteManagedSettingsSyncFromCache()` 的 `const cachedSettings = loadSettings()` 后精确加入：

```ts
    remoteConfirmed = false
```

在 `remoteManagedSettings/index.ts` 中保持 stale failure 的 `setSessionCache(cachedSettings)` 为未确认；将 304、已接受的新设置、已确认空设置三处分别精确替换为：

```ts
    setSessionCache(cachedSettings, true)
```

```ts
    setSessionCache(newSettings, true)
```

```ts
    setSessionCache(newSettings, true)
```

创建 `src/utils/model/modelSwitchPricing.ts`：

```ts
import type { BetaUsage as Usage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { getPromptCache1hEligible } from '../../bootstrap/state.js'
import { isRemoteManagedSettingsConfirmed } from '../../services/remoteManagedSettings/syncCacheState.js'
import type { Message } from '../../types/message.js'
import { getParentManagedSettings } from '../settings/managedSettingsRuntime.js'
import { isEnvTruthy } from '../envUtils.js'
import {
  getPolicySettingsOrigin,
  getSettingsForSource,
} from '../settings/settings.js'
import {
  getTokenUsage,
  tokenCountFromLastAPIResponse,
} from '../tokens.js'
import {
  COST_TIER_5_25,
  MODEL_COSTS,
  type ModelCosts,
} from '../modelCost.js'
import { canonicalizeModelForMatch } from './model.js'

export type ModelSwitchSource = 'command' | 'picker' | 'sdk' | 'auto' | 'resume'
export type CacheTTL = '5m' | '1h'
export type PricingSource = 'configured' | 'catalog' | 'default'

export type ModelSwitchFields = {
  from_model: string
  to_model: string
  requested_model: string | null
  context_tokens: number
  prompt_cache_warm: boolean
  cache_ttl: CacheTTL
  estimated_cache_write_usd: number
  pricing: PricingSource
  source: ModelSwitchSource
}

export type ManagedPricingRate = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export type CompiledModelPricing = {
  multiplier: number
  exact: Map<string, ModelCosts>
  builtin: Map<string, ModelCosts>
}

const MISSING = Symbol('missing-model-pricing')
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function own(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function finiteNonnegative(value: unknown, path: string): number {
  if (
    typeof value !== 'number' || !Number.isFinite(value) ||
    value < 0 || value > 10_000
  ) {
    throw new Error(`Invalid managed modelPricing.${path}`)
  }
  return value
}

function lastResponse(messages: readonly Message[]): {
  usage: Usage
  timestamp: string
  model: string
} | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    const usage = getTokenUsage(message)
    if (usage && message.type === 'assistant') {
      return { usage, timestamp: message.timestamp, model: message.message.model }
    }
  }
  return undefined
}

export function getLastResponseModel(messages: readonly Message[]): string | undefined {
  return lastResponse(messages)?.model
}

export function getModelSwitchCacheTTL(messages: readonly Message[]): CacheTTL {
  const creation = lastResponse(messages)?.usage.cache_creation
  if ((creation?.ephemeral_1h_input_tokens ?? 0) > 0) return '1h'
  if ((creation?.ephemeral_5m_input_tokens ?? 0) > 0) return '5m'
  return getPromptCache1hEligible() ? '1h' : '5m'
}

export function compileManagedModelPricing(
  value: unknown,
): CompiledModelPricing | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new Error('Invalid managed modelPricing')
  const multiplier = value.multiplier === undefined ? 1 : value.multiplier
  if (typeof multiplier !== 'number' || !Number.isFinite(multiplier) || multiplier <= 0 || multiplier > 10) {
    throw new Error('Invalid managed modelPricing.multiplier')
  }
  if (value.overrides !== undefined && !isRecord(value.overrides)) {
    throw new Error('Invalid managed modelPricing.overrides')
  }
  const exact = new Map<string, ModelCosts>()
  const builtin = new Map<string, ModelCosts>()
  for (const [model, row] of Object.entries(value.overrides ?? {})) {
    if (model.length === 0 || FORBIDDEN_KEYS.has(model) || !isRecord(row)) {
      throw new Error(`Invalid managed modelPricing.overrides.${model}`)
    }
    const costs: ModelCosts = {
      inputTokens: finiteNonnegative(row.input, `${model}.input`),
      outputTokens: finiteNonnegative(row.output, `${model}.output`),
      promptCacheReadTokens: finiteNonnegative(row.cacheRead, `${model}.cacheRead`),
      promptCacheWriteTokens: finiteNonnegative(row.cacheWrite, `${model}.cacheWrite`),
      webSearchRequests: COST_TIER_5_25.webSearchRequests,
    }
    if (!exact.has(model)) exact.set(model, costs)
    const canonical = canonicalizeModelForMatch(model).toLowerCase()
    if (!builtin.has(canonical)) builtin.set(canonical, costs)
  }
  return { multiplier, exact, builtin }
}

export function readManagedModelPricing(): CompiledModelPricing | undefined {
  const policy = getSettingsForSource('policySettings') as Record<string, unknown> | null
  const origin = getPolicySettingsOrigin()
  const parent = getParentManagedSettings() as Record<string, unknown> | undefined
  const parentHasPricing = parent !== undefined && own(parent, 'modelPricing')
  const policyValue = policy && own(policy, 'modelPricing')
    ? policy.modelPricing
    : MISSING
  // With no admin origin, the composed policy may be only the parent fallback.
  // Never consume that parent-provided value unless managed-by-host is truthy.
  if (policyValue !== MISSING && (origin !== null || !parentHasPricing)) {
    if (origin === 'remote' && !isRemoteManagedSettingsConfirmed()) return undefined
    return compileManagedModelPricing(policyValue)
  }
  if (
    isEnvTruthy(process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST) &&
    parentHasPricing
  ) {
    return compileManagedModelPricing(parent.modelPricing)
  }
  return undefined
}

function catalogFor(model: string): { costs: ModelCosts; known: boolean } {
  const canonical = canonicalizeModelForMatch(model) as keyof typeof MODEL_COSTS
  if (Object.prototype.hasOwnProperty.call(MODEL_COSTS, canonical)) {
    return { costs: MODEL_COSTS[canonical]!, known: true }
  }
  return { costs: COST_TIER_5_25, known: false }
}

export function estimateCacheWriteUsd(
  toModel: string,
  contextTokens: number,
  cacheTTL: CacheTTL,
  managed = readManagedModelPricing(),
): { estimated_cache_write_usd: number; pricing: PricingSource } {
  const exact = managed?.exact.get(toModel)
  const override = exact ?? managed?.builtin.get(
    canonicalizeModelForMatch(toModel).toLowerCase(),
  )
  const catalog = catalogFor(toModel)
  const multiplier = managed?.multiplier ?? 1
  const rate = override?.promptCacheWriteTokens ??
    catalog.costs.promptCacheWriteTokens * (cacheTTL === '1h' && !override ? 2 : 1)
  const usd = Math.round((contextTokens * rate * multiplier / 1_000_000) * 10_000) / 10_000
  return {
    estimated_cache_write_usd: usd,
    pricing: override ? 'configured' : catalog.known
      ? multiplier !== 1 ? 'configured' : 'catalog'
      : 'default',
  }
}

export function buildModelSwitchFields(options: {
  fromModel: string
  toModel: string
  requestedModel: string | null
  source: ModelSwitchSource
  getMessages: () => readonly Message[]
  now?: () => number
}): ModelSwitchFields {
  const messages = options.getMessages()
  const cacheTTL = getModelSwitchCacheTTL(messages)
  const response = lastResponse(messages)
  const now = (options.now ?? Date.now)()
  const elapsed = response ? now - Date.parse(response.timestamp) : Number.NaN
  const ttlMs = cacheTTL === '1h' ? 3_600_000 : 300_000
  const contextTokens = tokenCountFromLastAPIResponse([...messages])
  return {
    from_model: options.fromModel,
    to_model: canonicalizeModelForMatch(options.toModel),
    requested_model: options.requestedModel,
    context_tokens: contextTokens,
    prompt_cache_warm: Number.isFinite(elapsed) && elapsed >= 0 && elapsed < ttlMs,
    cache_ttl: cacheTTL,
    ...estimateCacheWriteUsd(options.toModel, contextTokens, cacheTTL),
    source: options.source,
  }
}
```

- [ ] **Step 4: 运行 GREEN、相关 remote 回归与 typecheck**

```bash
bun test tests/wp2ModelSwitchPricing.test.ts tests/wp1ManagedParentSdkLease.test.ts tests/wp2SessionStartHooks.test.ts
bun run typecheck
```

Expected: 全部 exit 0；remote cache 未确认与已确认断言均保留，未访问真实远程服务。独立 spec/code review 核对最后响应而非累计 usage、1h catalog 倍率、managed override 不乘 1h 倍率、rate 0..10000 全边界、exact custom ID 原样保留、独立 builtin map，以及 host 必须 managed-by-host truthy 且有效 managed policy 无 own `modelPricing`；admin 其他 key 不阻塞，admin pricing 优先，非法输入显式异常。

- [ ] **Step 5: 提交 Task 1**

```bash
git add src/utils/model/modelSwitchPricing.ts src/services/remoteManagedSettings/syncCacheState.ts src/services/remoteManagedSettings/index.ts tests/wp2ModelSwitchPricing.test.ts docs/superpowers/plans/2026-12-20-upstream-model-switch-hooks.md
git commit -m "Derive model switch cache and pricing fields" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 2: PreModelSwitch 协调器、latestPick 与 SDK 原子控制

**Files:**
- Create: `src/utils/model/modelSwitch.ts`
- Modify: `src/utils/sdkQuery.ts:120-130,1677-1682,1848-1858`
- Modify: `src/cli/print.ts` 的 `set_model`、`apply_flag_settings` 控制分支
- Modify: `src/utils/hooks.ts:2225-2251` 的 PreModelSwitch 专用 match/managed 失败边界
- Test: `tests/wp2PreModelSwitchHooks.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `buildModelSwitchFields()`、`ModelSwitchFields`；现有 `executePreModelSwitchHooks()`、`getScopedStore()`、SDK `withQueryControl()`、print `mutableMessages`。
- Produces: `PreModelSwitchSource = 'command'|'picker'|'sdk'`；`ModelSwitchResult = { status:'applied'|'unchanged'; fields:ModelSwitchFields } | { status:'denied'; reason:string; fields?:ModelSwitchFields }`；`coordinateModelSwitch(options): Promise<ModelSwitchResult>`；`CoordinateModelSwitchOptions` 的 `getMessages/getCurrentModel/apply/applyOnUnchanged/confirmAsk/executePre/signal/timeoutMs`。`applyOnUnchanged` 只用于原子应用同模型 flags 中的其他设置，禁止写 model/breadcrumb 或发 Pre/Post。

- [ ] **Step 1: 写决策、超时、stale、latestPick、canonical 与真实 apply 失败测试**

创建 `tests/wp2PreModelSwitchHooks.test.ts`：

```ts
import { beforeAll, describe, expect, test } from 'bun:test'
import type { Message } from '../src/types/message.ts'
import type { PreModelSwitchHookInput } from '../src/entrypoints/sdk/coreTypes.generated.ts'
import type { AggregatedHookResult } from '../src/utils/hooks.ts'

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
    managedRuntime.setFileManagedSettingsLoader(() => {
      throw new Error('managed hooks unavailable')
    })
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
})
```

- [ ] **Step 2: 运行测试并确认 RED**

Run: `bun test tests/wp2PreModelSwitchHooks.test.ts`

Expected: exit 1；初次脚手架 RED 是找不到 `modelSwitch.ts`，但最终行为 RED 必须另外满足：在基线直接运行真实 `executePreModelSwitchHooks` 的 managed loader 故障只产生 `non_blocking_error` 而无 `blockingError`，普通非 0 用例用于排除“所有错误都阻断”的伪修复；同模型其他 flag、重验到目标两个状态机断言分别在旧实现上失败。Task 5 的基线 dist SDK/print 同一消费者断言是最终 RED 证据，不能只记录模块缺失。

- [ ] **Step 3: 实现协调器并接 SDK/print 控制请求**

创建 `src/utils/model/modelSwitch.ts`：

```ts
import type { Message } from '../../types/message.js'
import {
  executePreModelSwitchHooks,
  type AggregatedHookResult,
} from '../hooks.js'
import { getScopedStore } from '../sdkQueryScope.js'
import {
  buildModelSwitchFields,
  type ModelSwitchFields,
} from './modelSwitchPricing.js'
import { canonicalizeModelForMatch } from './model.js'

export type PreModelSwitchSource = 'command' | 'picker' | 'sdk'
export type ModelSwitchResult =
  | { status: 'applied' | 'unchanged'; fields: ModelSwitchFields }
  | { status: 'denied'; reason: string; fields?: ModelSwitchFields }

export type PreModelSwitchExecutor = (
  fields: ModelSwitchFields & { source: PreModelSwitchSource },
  signal?: AbortSignal,
  timeoutMs?: number,
) => AsyncGenerator<AggregatedHookResult>

export type CoordinateModelSwitchOptions = {
  fromModel: string
  toModel: string
  requestedModel: string | null
  source: PreModelSwitchSource
  getMessages: () => readonly Message[]
  getCurrentModel: () => string
  apply: () => void | Promise<void>
  applyOnUnchanged?: () => void | Promise<void>
  confirmAsk?: (reason: string) => Promise<boolean>
  signal?: AbortSignal
  timeoutMs?: number
  executePre?: PreModelSwitchExecutor
}

type PickStore = { latest: number }
const pickStoreKey = Symbol('wp2-model-switch-latest-pick')
const STALE_REASON = 'Model changed during PreModelSwitch; switch aborted'
const SUPERSEDED_REASON = 'Model switch superseded by a newer request'

function beginPick(): { ticket: number; store: PickStore } {
  const store = getScopedStore(pickStoreKey, (): PickStore => ({ latest: 0 }))
  store.latest++
  return { ticket: store.latest, store }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function decide(
  fields: ModelSwitchFields & { source: PreModelSwitchSource },
  options: CoordinateModelSwitchOptions,
): Promise<string | undefined> {
  if (options.signal?.aborted) return 'PreModelSwitch aborted'
  const controller = new AbortController()
  const abort = () => controller.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', abort, { once: true })
  const timeoutMs = options.timeoutMs ?? 30_000
  let timer: ReturnType<typeof setTimeout> | undefined
  const execute = options.executePre ?? executePreModelSwitchHooks
  const pending = (async (): Promise<AggregatedHookResult[]> => {
    try {
      const output: AggregatedHookResult[] = []
      for await (const result of execute(fields, controller.signal, timeoutMs)) {
        output.push(result)
      }
      return output
    } catch (error) {
      return [{ blockingError: { blockingError: errorMessage(error), command: 'PreModelSwitch' } }]
    }
  })()
  try {
    const outcome = await Promise.race([
      pending,
      new Promise<'timeout' | 'abort'>(resolve => {
        timer = setTimeout(() => {
          controller.abort()
          resolve('timeout')
        }, timeoutMs)
        if (options.signal) {
          options.signal.addEventListener('abort', () => resolve('abort'), { once: true })
        }
      }),
    ])
    if (outcome === 'timeout') return `PreModelSwitch timed out after ${timeoutMs}ms`
    if (outcome === 'abort') return 'PreModelSwitch aborted'
    const deny = outcome.find(result => result.blockingError)?.blockingError?.blockingError ??
      outcome.find(result => result.permissionBehavior === 'deny')?.hookPermissionDecisionReason ??
      (outcome.some(result => result.permissionBehavior === 'deny')
        ? 'PreModelSwitch hook denied model switch'
        : undefined)
    if (deny !== undefined) return deny
    const ask = outcome.find(result => result.permissionBehavior === 'ask')
    if (!ask) return undefined
    const reason = ask.hookPermissionDecisionReason ?? 'PreModelSwitch hook requested confirmation'
    if (!options.confirmAsk || !(await options.confirmAsk(reason))) return reason
    return undefined
  } finally {
    if (timer) clearTimeout(timer)
    options.signal?.removeEventListener('abort', abort)
    void pending.catch(() => {})
  }
}

export async function coordinateModelSwitch(
  options: CoordinateModelSwitchOptions,
): Promise<ModelSwitchResult> {
  const pick = beginPick()
  const isCurrent = () => pick.store.latest === pick.ticket
  let fields: ModelSwitchFields & { source: PreModelSwitchSource }
  try {
    if (canonicalizeModelForMatch(options.getCurrentModel()) === canonicalizeModelForMatch(options.toModel)) {
      const unchangedFields = buildModelSwitchFields({
        fromModel: options.fromModel, toModel: options.toModel,
        requestedModel: options.requestedModel, source: options.source,
        getMessages: options.getMessages,
      })
      await options.applyOnUnchanged?.()
      return { status: 'unchanged', fields: unchangedFields }
    }
    fields = buildModelSwitchFields({
      fromModel: options.fromModel, toModel: options.toModel,
      requestedModel: options.requestedModel, source: options.source,
      getMessages: options.getMessages,
    }) as ModelSwitchFields & { source: PreModelSwitchSource }
  } catch (error) {
    return { status: 'denied', reason: errorMessage(error) }
  }

  let reason = await decide(fields, options)
  if (reason !== undefined) return { status: 'denied', reason, fields }
  const observed = options.getCurrentModel()
  if (canonicalizeModelForMatch(observed) === canonicalizeModelForMatch(options.toModel)) {
    return { status: 'unchanged', fields }
  }
  if (observed !== options.fromModel) {
    try {
      fields = buildModelSwitchFields({
        fromModel: observed, toModel: options.toModel,
        requestedModel: options.requestedModel, source: options.source,
        getMessages: options.getMessages,
      }) as ModelSwitchFields & { source: PreModelSwitchSource }
    } catch (error) {
      return { status: 'denied', reason: errorMessage(error), fields }
    }
    reason = await decide(fields, options)
    if (reason !== undefined) return { status: 'denied', reason, fields }
    if (options.getCurrentModel() !== observed) {
      return { status: 'denied', reason: STALE_REASON, fields }
    }
  }
  if (!isCurrent()) return { status: 'denied', reason: SUPERSEDED_REASON, fields }
  await options.apply()
  return { status: 'applied', fields }
}
```

将 `executeHooks()` 的 match/managed catch 整个 `yield` 替换为以下结果。只有 PreModelSwitch 把基础设施不可用提升为可识别 `blockingError`；其他事件及普通 hook 非 0/2 执行结果仍走原非阻塞路径：

```ts
    yield {
      message: createAttachmentMessage({
        type: 'hook_error_during_execution',
        hookName,
        toolUseID,
        hookEvent,
        content: `Failed to match hooks for ${hookEvent}`,
      }),
      ...(hookEvent === 'PreModelSwitch' ? {
        blockingError: {
          blockingError: `Failed to match hooks for ${hookEvent}`,
          command: 'PreModelSwitch',
        },
      } : {}),
      outcome: hookEvent === 'PreModelSwitch' ? 'blocking' : 'non_blocking_error',
      hook: { type: 'callback', callback: async () => ({}) },
    } as AggregatedHookResult
```

在 `sdkQuery.ts` 增加：

```ts
import { coordinateModelSwitch } from './model/modelSwitch.js'
import {
  getDefaultMainLoopModel,
  parseUserSpecifiedModel,
} from './model/model.js'
```

若文件已有 `getMainLoopModel` 的导入，将 `getDefaultMainLoopModel`、`parseUserSpecifiedModel` 合并进同一 import，禁止重复声明。将 `setModel` 精确替换为：

```ts
    setModel: async (model?: string) => {
      return withQueryControl(async setup => {
        const readModel = () => setup.userSpecifiedModel
          ? parseUserSpecifiedModel(setup.userSpecifiedModel)
          : getMainLoopModel()
        const result = await coordinateModelSwitch({
          fromModel: readModel(),
          toModel: model ? parseUserSpecifiedModel(model) : getDefaultMainLoopModel(),
          requestedModel: model ?? null,
          source: 'sdk',
          getMessages: () => setup.mutableMessages ?? [],
          getCurrentModel: readModel,
          apply: () => {
            setup.userSpecifiedModel = model
            Object.assign(setup.appState, { mainLoopModel: model ?? null })
          },
        })
        if (result.status === 'denied') throw new Error(result.reason)
      })
    },
```

将 `applyFlagSettings` 精确替换为：

```ts
    applyFlagSettings: async (settings: Record<string, unknown>) => {
      return withQueryControl(async setup => {
        const apply = (includeModel: boolean) => {
          const incoming = { ...settings }
          if (!includeModel) delete incoming.model
          applySdkFlagSettings(incoming)
          if (includeModel && 'model' in settings) {
            setup.userSpecifiedModel = settings.model == null
              ? undefined
              : String(settings.model)
            Object.assign(setup.appState, {
              mainLoopModel: setup.userSpecifiedModel ?? null,
            })
          }
        }
        if (!('model' in settings)) {
          apply(false)
          return
        }
        const readModel = () => setup.userSpecifiedModel
          ? parseUserSpecifiedModel(setup.userSpecifiedModel)
          : getMainLoopModel()
        const result = await coordinateModelSwitch({
          fromModel: readModel(),
          toModel: settings.model == null
            ? getDefaultMainLoopModel()
            : parseUserSpecifiedModel(String(settings.model)),
          requestedModel: settings.model == null ? null : String(settings.model),
          source: 'sdk',
          getMessages: () => setup.mutableMessages ?? [],
          getCurrentModel: readModel,
          apply: () => apply(true),
          applyOnUnchanged: () => apply(false),
        })
        if (result.status === 'denied') throw new Error(result.reason)
      })
    },
```

在 `print.ts` 增加以下精确 import，并把 `getDefaultMainLoopModel` 合并到现有 `src/utils/model/model.js` 命名导入。将 `set_model` 分支精确替换为：

```ts
import { coordinateModelSwitch } from '../utils/model/modelSwitch.js'
```

```ts
        } else if (message.request.subtype === 'set_model') {
          const requested = message.request.model ?? 'default'
          const target = requested === 'default'
            ? getDefaultMainLoopModel()
            : requested
          const result = await coordinateModelSwitch({
            fromModel: getMainLoopModel(),
            toModel: target,
            requestedModel: requested === 'default' ? null : requested,
            source: 'sdk',
            getMessages: () => mutableMessages,
            getCurrentModel: () => getMainLoopModel(),
            apply: () => {
              activeUserSpecifiedModel = target
              setMainLoopModelOverride(target)
              notifySessionMetadataChanged({ model: target })
              injectModelSwitchBreadcrumbs(requested, target)
            },
          })
          if (result.status === 'denied') {
            sendControlResponseError(message, result.reason)
          } else {
            sendControlResponseSuccess(message)
          }
```

将 `apply_flag_settings` 整个分支替换为以下实现；关键顺序是先 Pre、后 merge/notify/model/breadcrumbs，非 model 设置走原路径：

```ts
        } else if (message.request.subtype === 'apply_flag_settings') {
          const incoming = message.request.settings
          const apply = (includeModel: boolean) => {
            const prevModel = getMainLoopModel()
            const existing = getFlagSettingsInline() ?? {}
            const effectiveIncoming = { ...incoming }
            if (!includeModel) delete effectiveIncoming.model
            const merged = { ...existing, ...effectiveIncoming }
            for (const key of Object.keys(merged)) {
              if (merged[key as keyof typeof merged] === null) {
                delete merged[key as keyof typeof merged]
              }
            }
            setFlagSettingsInline(merged)
            settingsChangeDetector.notifyChange('flagSettings')
            if (includeModel && 'model' in incoming) {
              setMainLoopModelOverride(
                incoming.model == null ? undefined : String(incoming.model),
              )
            }
            const newModel = getMainLoopModel()
            if (includeModel && newModel !== prevModel) {
              activeUserSpecifiedModel = newModel
              const modelArg = incoming.model ? String(incoming.model) : 'default'
              notifySessionMetadataChanged({ model: newModel })
              injectModelSwitchBreadcrumbs(modelArg, newModel)
            }
          }
          if (!('model' in incoming)) {
            apply(false)
            sendControlResponseSuccess(message)
            continue
          }
          const target = incoming.model == null
            ? getDefaultMainLoopModel()
            : String(incoming.model)
          const result = await coordinateModelSwitch({
            fromModel: getMainLoopModel(),
            toModel: target,
            requestedModel: incoming.model == null ? null : String(incoming.model),
            source: 'sdk',
            getMessages: () => mutableMessages,
            getCurrentModel: () => getMainLoopModel(),
            apply: () => apply(true),
            applyOnUnchanged: () => apply(false),
          })
          if (result.status === 'denied') {
            sendControlResponseError(message, result.reason)
          } else {
            sendControlResponseSuccess(message)
          }
```

- [ ] **Step 4: 运行 GREEN、SDK 回归与 typecheck**

```bash
bun test tests/wp2PreModelSwitchHooks.test.ts tests/wp2ModelSwitchPricing.test.ts tests/integration/sdk/query-lifecycle.test.ts tests/sdkRemoteControl.test.ts
bun run typecheck
```

Expected: 全部 exit 0。独立 spec/code review 必须逐项检查 deny>ask>allow、30s 包括非协作 callback、迟到 settle 被观察、真实 managed/matcher 基础设施错误只在 Pre 产生 `blockingError` 而普通非 0/2 非阻塞、重验到目标立即 unchanged 且不二次 Pre/apply、latestPick、deny reason 未改写，以及含 model 的 flags 在 allow 前没有任何 merge/notify/model 写入；同模型时 `applyOnUnchanged` 只应用其他 flag，不重写 model/breadcrumb、不发 Pre/Post。

- [ ] **Step 5: 提交 Task 2**

```bash
git add src/utils/model/modelSwitch.ts src/utils/sdkQuery.ts src/cli/print.ts src/utils/hooks.ts tests/wp2PreModelSwitchHooks.test.ts
git commit -m "Coordinate pre model switch controls" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 3: owner-local PostModelSwitch 队列与真实下一请求 drain

**Files:**
- Create: `src/utils/model/postModelSwitchQueue.ts`
- Modify: `src/utils/hooks.ts:4176-4196`
- Modify: `src/query.ts:58-65,666-675`
- Modify: `src/utils/sdkQuery.ts:75-80,1395-1410`
- Test: `tests/wp2PostModelSwitchHooks.test.ts`

**Interfaces:**
- Consumes: Task 1 的 fields/builder；现有 `executePostModelSwitchHooks()`、`getScopedStore()`、`createAttachmentMessage()`、SDK owner cleanup。
- Produces: `POST_MODEL_SWITCH_EXECUTION_TIMEOUT_MS = 30_000`；`POST_MODEL_SWITCH_DRAIN_WAIT_MS = 5_000`；`schedulePostModelSwitch(fields, options?): void`；`drainPostModelSwitch(toModel, options?): Promise<string[]>`；`observeModelForRequest(options): void`；`closePostModelSwitchQueue(): void`；`resetPostModelSwitchQueueForTesting(): void`。每次 schedule 的 `generation` 单调递增并写入 Pending/Flight；Query 的 `querySource` gate 与 turn-local once guard 保证仅 `sdk`/`repl_main_thread*` 的第一次主请求 observe/drain。

- [ ] **Step 1: 写 30s/5s、顺延、latest-only、去重、A/B 与 close 失败测试**

创建 `tests/wp2PostModelSwitchHooks.test.ts`：

```ts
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
})
```

- [ ] **Step 2: 运行测试并确认 RED**

Run: `bun test tests/wp2PostModelSwitchHooks.test.ts`

Expected: exit 1；初次脚手架 RED 是找不到 `postModelSwitchQueue.ts`，现有 Post executor 默认 5s 且结果在入口被 drain 丢弃。最终 RED 必须来自行为：旧模型名过滤在 A→B→A 错交 `OLD_A`，仅 abort 的 30s 在迟到 yield 后错交 `LATE_AFTER_DEADLINE`/`ABORTED_YIELD`，每个 outer iteration 观察会偷走主 pending 并把 fallback tool 续轮当 auto；Task 5 的真实 dist 对应用例也必须在基线失败。

- [ ] **Step 3: 实现队列、Query attachment 与 owner cleanup**

创建 `src/utils/model/postModelSwitchQueue.ts`：

```ts
import type { Message } from '../../types/message.js'
import {
  executePostModelSwitchHooks,
  type AggregatedHookResult,
} from '../hooks.js'
import { logError } from '../log.js'
import { getScopedStore } from '../sdkQueryScope.js'
import {
  buildModelSwitchFields,
  type ModelSwitchFields,
} from './modelSwitchPricing.js'
import { canonicalizeModelForMatch } from './model.js'

export const POST_MODEL_SWITCH_EXECUTION_TIMEOUT_MS = 30_000
export const POST_MODEL_SWITCH_DRAIN_WAIT_MS = 5_000

export type PostModelSwitchExecutor = (
  fields: ModelSwitchFields,
  signal?: AbortSignal,
  timeoutMs?: number,
) => AsyncGenerator<AggregatedHookResult>

type Pending = { generation: number; toModel: string; text: string }
type Flight = {
  generation: number
  toModel: string
  controller: AbortController
  promise: Promise<void>
}
type QueueState = {
  generation: number
  landedOn: string | undefined
  lastObserved: string | undefined
  pending: Pending[]
  inFlight: Set<Flight>
  closed: boolean
}
type QueueHolder = { value: QueueState | undefined }

const queueKey = Symbol('wp2-post-model-switch-queue')
const queueHolder = () => getScopedStore(queueKey, (): QueueHolder => ({ value: undefined }))
const fresh = (): QueueState => ({
  generation: 0, landedOn: undefined, lastObserved: undefined,
  pending: [], inFlight: new Set(), closed: false,
})
function state(): QueueState {
  const holder = queueHolder()
  holder.value ??= fresh()
  return holder.value
}
function addPending(
  current: QueueState,
  generation: number,
  target: string,
  signal: AbortSignal,
  values: Array<string | undefined>,
): void {
  if (current.closed || signal.aborted || current.generation !== generation) return
  for (const value of values) {
    if (value !== undefined && value.length > 0) {
      current.pending.push({ generation, toModel: target, text: value })
    }
  }
}

export function schedulePostModelSwitch(
  fields: ModelSwitchFields,
  options: { execute?: PostModelSwitchExecutor; timeoutMs?: number } = {},
): void {
  const current = state()
  if (current.closed) return
  if (
    canonicalizeModelForMatch(fields.from_model) ===
    canonicalizeModelForMatch(fields.to_model)
  ) return
  const generation = ++current.generation
  const toModel = canonicalizeModelForMatch(fields.to_model)
  current.landedOn = toModel
  current.lastObserved = toModel
  current.pending = current.pending.filter(entry => entry.generation >= generation)
  const controller = new AbortController()
  const timeoutMs = options.timeoutMs ?? POST_MODEL_SWITCH_EXECUTION_TIMEOUT_MS
  const execute = options.execute ?? executePostModelSwitchHooks
  const flight = { generation, toModel, controller } as Flight
  const execution = (async (): Promise<void> => {
    for await (const result of execute(fields, controller.signal, timeoutMs)) {
      addPending(current, generation, toModel, controller.signal, [
        ...(result.additionalContexts ?? []),
        result.plainTextOutput,
      ])
    }
  })()
  // Keep observing the original promise after the deadline so late rejection is
  // handled, while the raced flight can settle and detach at exactly 30s.
  const observedExecution = execution.catch(error => {
    logError(error)
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      controller.abort()
      current.inFlight.delete(flight)
      resolve()
    }, timeoutMs)
  })
  flight.promise = Promise.race([observedExecution, deadline]).finally(() => {
    if (timer) clearTimeout(timer)
    current.inFlight.delete(flight)
  })
  current.inFlight.add(flight)
  void flight.promise
}

export async function drainPostModelSwitch(
  toModel: string,
  options: { waitMs?: number } = {},
): Promise<string[]> {
  const current = state()
  const target = canonicalizeModelForMatch(toModel)
  const generation = current.generation
  if (current.closed || current.landedOn !== target) return []
  const waiting = [...current.inFlight].filter(
    flight => flight.generation === generation && flight.toModel === target,
  )
  if (waiting.length > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.allSettled(waiting.map(flight => flight.promise)),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, options.waitMs ?? POST_MODEL_SWITCH_DRAIN_WAIT_MS)
      }),
    ])
    if (timer) clearTimeout(timer)
  }
  if (
    current.closed || current.generation !== generation ||
    current.landedOn !== target
  ) return []
  if ([...current.inFlight].some(
    flight => flight.generation === generation && flight.toModel === target,
  )) return []
  const latest = current.pending.filter(
    entry => entry.generation === generation && entry.toModel === target,
  )
  current.pending = current.pending.filter(entry => entry.generation > generation)
  const seen = new Set<string>()
  const output: string[] = []
  for (const entry of latest) {
    if (seen.has(entry.text)) continue
    seen.add(entry.text)
    output.push(entry.text)
  }
  return output
}

export function observeModelForRequest(options: {
  toModel: string
  getMessages: () => readonly Message[]
  execute?: PostModelSwitchExecutor
}): void {
  const current = state()
  if (current.closed) return
  const toModel = canonicalizeModelForMatch(options.toModel)
  const previous = current.lastObserved
  current.lastObserved = toModel
  if (previous === undefined || previous === toModel) return
  try {
    schedulePostModelSwitch(buildModelSwitchFields({
      fromModel: previous,
      toModel,
      requestedModel: null,
      source: 'auto',
      getMessages: options.getMessages,
    }), { execute: options.execute })
  } catch (error) {
    logError(error)
  }
}

export function closePostModelSwitchQueue(): void {
  const current = state()
  current.closed = true
  current.generation++
  current.landedOn = undefined
  current.lastObserved = undefined
  current.pending = []
  for (const flight of current.inFlight) flight.controller.abort()
  current.inFlight.clear()
}

export function resetPostModelSwitchQueueForTesting(): void {
  queueHolder().value = undefined
}
```

将 `executePostModelSwitchHooks` 的第三个参数精确替换为：

```ts
  timeoutMs: number = 30_000,
```

在 `query.ts` 增加：

```ts
import {
  drainPostModelSwitch,
  observeModelForRequest,
} from './utils/model/postModelSwitchQueue.js'
```

在 `queryLoop()` 的 `const config = buildQueryConfig()` 后精确加入 turn-local guard；它属于一次用户 query turn，不随工具续轮重置：

```ts
  let postModelSwitchRequestObserved = false
```

将 `let attemptWithFallback = true` 前的位置精确替换为以下完整块。它在第一次真实主请求前运行一次；compact、subagent、model validation 等辅助 source 完全不触碰 owner 队列，retry 与 fallback/tool_use 后续 outer iteration 不重观察：

```ts
    const isPostModelSwitchMainThread =
      querySource === 'sdk' || querySource.startsWith('repl_main_thread')
    if (isPostModelSwitchMainThread && !postModelSwitchRequestObserved) {
      postModelSwitchRequestObserved = true
      observeModelForRequest({
        toModel: currentModel,
        getMessages: () => state.messages,
      })
      const postModelSwitchContexts = await drainPostModelSwitch(currentModel)
      if (postModelSwitchContexts.length > 0) {
        const contextMessage = createAttachmentMessage({
          type: 'hook_additional_context',
          content: postModelSwitchContexts,
          hookName: 'PostModelSwitch',
          toolUseID: `post-model-switch-${currentModel}`,
          hookEvent: 'PostModelSwitch',
        })
        yield contextMessage
        messagesForQuery = [...messagesForQuery, contextMessage]
      }
    }

    let attemptWithFallback = true
```

在 `sdkQuery.ts` 增加：

```ts
import { closePostModelSwitchQueue } from './model/postModelSwitchQueue.js'
```

在 `cleanupOwnedSnapshot()` 的 `cleanupRequested = true` 后精确加入：

```ts
    closePostModelSwitchQueue()
```

该调用仍在 owner 的 parent ALS 内，必须在 SessionEnd、registry cleanup 和迟到 hook drain 前执行，主业务错误优先级不变。

- [ ] **Step 4: 运行 GREEN、Query/SDK 回归与 typecheck**

```bash
bun test tests/wp2PostModelSwitchHooks.test.ts tests/wp2PreModelSwitchHooks.test.ts tests/integration/sdk/query-lifecycle.test.ts tests/wp1ManagedParentSdkLease.test.ts
bun run typecheck
```

Expected: 全部 exit 0。独立 spec/code review 核对 30s race/detach 与 5s drain 不混用、原执行 Promise 的迟到 settle/rejection 被观察、addPending 同查 closed/aborted/generation、5s 超时不取消/清当前 pending、A→B→A 只交付当前 generation、旧 flight 不复活、去重、A/B ALS、close abort+清空；真实 query 只对 `sdk`/`repl_main_thread*` 的第一次主请求 observe/drain，compact/subagent/model validation 不偷输出，drain 位于 fallback retry 外的真实 `callModel` 前。

- [ ] **Step 5: 提交 Task 3**

```bash
git add src/utils/model/postModelSwitchQueue.ts src/utils/hooks.ts src/query.ts src/utils/sdkQuery.ts tests/wp2PostModelSwitchHooks.test.ts
git commit -m "Deliver post model switch context" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 4: 全入口 Pre/Post、resume/auto/plan 与 fallback 负例

**Files:**
- Modify: `src/utils/model/modelSwitch.ts`
- Modify: `src/commands/model/model.tsx`
- Modify: `src/commands/fast/fast.tsx`
- Modify: `src/components/Settings/Config.tsx:311-336,436-459`
- Modify: `src/components/PromptInput/PromptInput.tsx:2608-2708`（含热键 `FastModePicker`）
- Modify: `src/utils/sdkQuery.ts` 的 Task 2 控制调用与 resume 初始化
- Modify: `src/cli/print.ts` 的 Task 2 控制调用、print bridge `onSetModel` 与两处 resume restore
- Modify: `src/utils/sessionRestore.ts:99-150`
- Modify: `src/bridge/bridgeMessaging.ts` 的 awaitable `set_model` verdict 与响应
- Modify: `src/bridge/initReplBridge.ts`、`src/bridge/replBridge.ts`、`src/bridge/remoteBridgeCore.ts` 的 callback 类型和调用点
- Modify: `src/hooks/useReplBridge.tsx` 的真实 REPL bridge `set_model`
- Modify: `src/screens/REPL.tsx:6762-6774` 的真实模型 callout
- Test: `tests/wp2PreModelSwitchHooks.test.ts`
- Test: `tests/wp2PostModelSwitchHooks.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3 全部接口；React/Ink `Dialog`、`Select`、现有 AppState store、command `context.messages`。
- Produces: `scheduleModelSwitchPost(options): ModelSwitchFields|undefined`；`switchModelWithHooks(options): Promise<ModelSwitchResult>`；`createModelCalloutHandler(options)`；`BridgeSetModelResult = {ok:true}|{ok:false;error:string}` 与可 await 的 `onSetModel`；所有真实入口统一 Pre/apply/Post，bridge 使用 `source:'sdk'`、callout 使用 `source:'picker'`；resume `source:'resume'`、自动/plan `source:'auto'`、fallback 无 Post。

- [ ] **Step 1: 追加统一 wrapper、resume、同值无 Post 与真实 command hook 失败测试**

在 `tests/wp2PreModelSwitchHooks.test.ts` 末尾追加：

```ts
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
```

在 `tests/wp2PostModelSwitchHooks.test.ts` 末尾追加：

```ts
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
```

Run: `bun test tests/wp2PreModelSwitchHooks.test.ts tests/wp2PostModelSwitchHooks.test.ts`

Expected: exit 1，`switchModelWithHooks`、`scheduleModelSwitchPost`、`createModelCalloutHandler` 尚不存在且 bridge 仍同步无条件 success；重验到目标会暴露二次 Pre/apply/假 Post 风险。不得删除真实 command hook、mock transport deny reason 或 callout/bridge source 断言。

- [ ] **Step 2: 实现统一 Post wrapper 和 `/model` 两条交互路径**

在 `modelSwitch.ts` 增加 imports 与完整导出：

```ts
import { schedulePostModelSwitch } from './postModelSwitchQueue.js'
import type { ModelSwitchSource } from './modelSwitchPricing.js'

export function scheduleModelSwitchPost(options: {
  fromModel: string
  toModel: string
  requestedModel: string | null
  source: ModelSwitchSource
  getMessages: () => readonly Message[]
}): ModelSwitchFields | undefined {
  if (canonicalizeModelForMatch(options.fromModel) === canonicalizeModelForMatch(options.toModel)) return undefined
  const fields = buildModelSwitchFields(options)
  schedulePostModelSwitch(fields)
  return fields
}

export async function switchModelWithHooks(
  options: CoordinateModelSwitchOptions,
): Promise<ModelSwitchResult> {
  const result = await coordinateModelSwitch(options)
  if (
    result.status === 'applied' &&
    canonicalizeModelForMatch(result.fields.from_model) !==
      canonicalizeModelForMatch(result.fields.to_model)
  ) schedulePostModelSwitch(result.fields)
  return result
}

export function createModelCalloutHandler(options: {
  getCurrentModel: () => string
  getMessages: () => readonly Message[]
  apply: (model: string) => void | Promise<void>
  onDenied: (reason: string) => void
}): (selection: string, modelAlias?: string) => Promise<void> {
  return async (selection, modelAlias) => {
    if (selection !== 'switch' || !modelAlias) return
    const result = await switchModelWithHooks({
      fromModel: options.getCurrentModel(),
      toModel: modelAlias,
      requestedModel: modelAlias,
      source: 'picker',
      getMessages: options.getMessages,
      getCurrentModel: options.getCurrentModel,
      apply: () => options.apply(modelAlias),
    })
    if (result.status === 'denied') options.onDenied(result.reason)
  }
}
```

将 `model.tsx` 的 hooks/bootstrap imports 替换为：

```ts
import type { Message } from '../../types/message.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import { Select } from '../../components/CustomSelect/index.js'
import { useAppStateStore } from '../../state/AppState.js'
import { switchModelWithHooks } from '../../utils/model/modelSwitch.js'
```

保留既有 `useAppState/useSetAppState` import，删除重复 AppState import。加入以下完整 hook；`askDialog` 为 null 时不渲染：

```tsx
function useModelSwitchAsk(): {
  confirmAsk: (reason: string) => Promise<boolean>
  askDialog: React.ReactNode
} {
  const [reason, setReason] = React.useState<string | null>(null)
  const resolver = React.useRef<((accepted: boolean) => void) | null>(null)
  const confirmAsk = React.useCallback((nextReason: string) => {
    setReason(nextReason)
    return new Promise<boolean>(resolve => {
      resolver.current = resolve
    })
  }, [])
  const settle = React.useCallback((accepted: boolean) => {
    resolver.current?.(accepted)
    resolver.current = null
    setReason(null)
  }, [])
  React.useEffect(() => () => resolver.current?.(false), [])
  const askDialog = reason === null ? null : (
    <Dialog title="Confirm model switch" subtitle={reason} onCancel={() => settle(false)}>
      <Select
        options={[
          { label: 'Switch model', value: 'yes' },
          { label: 'Keep current model', value: 'no' },
        ]}
        onChange={value => settle(value === 'yes')}
      />
    </Dialog>
  )
  return { confirmAsk, askDialog }
}
```

用以下完整函数替换现有 `ModelPickerWrapper`（终点为 `function SetModelAndClose` 前）：

```tsx
function ModelPickerWrapper({
  onDone,
  getMessages,
}: {
  onDone: (
    result?: string,
    options?: { display?: CommandResultDisplay },
  ) => void
  getMessages: () => readonly Message[]
}): React.ReactNode {
  const mainLoopModel = useAppState(s => s.mainLoopModel)
  const mainLoopModelForSession = useAppState(s => s.mainLoopModelForSession)
  const isFastMode = useAppState(s => s.fastMode)
  const setAppState = useSetAppState()
  const store = useAppStateStore()
  const { confirmAsk, askDialog } = useModelSwitchAsk()

  function handleCancel(): void {
    logEvent('tengu_model_command_menu', {
      action: 'cancel' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    onDone(`Kept model as ${chalk.bold(renderModelLabel(mainLoopModel))}`, {
      display: 'system',
    })
  }

  function handleSelect(model: string | null, effort: EffortLevel | undefined): void {
    void handleSelectAsync(model, effort)
  }

  async function handleSelectAsync(
    model: string | null,
    effort: EffortLevel | undefined,
  ): Promise<void> {
    logEvent('tengu_model_command_menu', {
      action: model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      from_model: mainLoopModel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      to_model: model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    const readModel = () => store.getState().mainLoopModel ?? getDefaultMainLoopModelSetting()
    const result = await switchModelWithHooks({
      fromModel: mainLoopModel ?? getDefaultMainLoopModelSetting(),
      toModel: model ?? getDefaultMainLoopModelSetting(),
      requestedModel: model,
      source: 'picker',
      getMessages,
      getCurrentModel: readModel,
      confirmAsk,
      apply: () => setAppState(prev => ({
        ...prev, mainLoopModel: model, mainLoopModelForSession: null,
      })),
    })
    if (result.status === 'denied') {
      onDone(result.reason, { display: 'system' })
      return
    }

    let message = `Set model to ${chalk.bold(renderModelLabel(model))}`
    if (effort !== undefined) message += ` with ${chalk.bold(effort)} effort`
    let wasFastModeToggledOn = undefined
    if (isFastModeEnabled()) {
      clearFastModeCooldown()
      if (!isFastModeSupportedByModel(model) && isFastMode) {
        setAppState(prev => ({ ...prev, fastMode: false }))
        wasFastModeToggledOn = false
      } else if (isFastModeSupportedByModel(model) && isFastModeAvailable() && isFastMode) {
        message += ` · Fast mode ON`
        wasFastModeToggledOn = true
      }
    }
    if (isBilledAsExtraUsage(model, wasFastModeToggledOn === true, isOpus1mMergeEnabled())) {
      message += ` · Billed as extra usage`
    }
    if (wasFastModeToggledOn === false) message += ` · Fast mode OFF`
    onDone(message)
  }

  return askDialog ?? (
    <ModelPicker
      initial={mainLoopModel}
      sessionModel={mainLoopModelForSession}
      onSelect={handleSelect}
      onCancel={handleCancel}
      isStandaloneCommand
      showFastModeNotice={
        isFastModeEnabled() && isFastMode &&
        isFastModeSupportedByModel(mainLoopModel) && isFastModeAvailable()
      }
    />
  )
}
```

用以下完整函数替换现有 `SetModelAndClose`（终点为 `function isKnownAlias` 前）：

```tsx
function SetModelAndClose({
  args,
  onDone,
  getMessages,
}: {
  args: string
  onDone: (
    result?: string,
    options?: { display?: CommandResultDisplay },
  ) => void
  getMessages: () => readonly Message[]
}): React.ReactNode {
  const isFastMode = useAppState(s => s.fastMode)
  const setAppState = useSetAppState()
  const currentModel = useAppState(s => s.mainLoopModel)
  const store = useAppStateStore()
  const { confirmAsk, askDialog } = useModelSwitchAsk()
  const model = args === 'default' ? null : args

  React.useEffect(() => {
    async function handleModelChange(): Promise<void> {
      if (model && !isModelAllowed(model)) {
        onDone(`Model '${model}' is not available. Your organization restricts model selection.`, { display: 'system' })
        return
      }
      if (model && isOpus1mUnavailable(model)) {
        onDone(`Opus 4.6 with 1M context is not available for your account. Learn more: https://code.claude.com/docs/en/model-config#extended-context-with-1m`, { display: 'system' })
        return
      }
      if (model && isSonnet1mUnavailable(model)) {
        onDone(`Sonnet 4.6 with 1M context is not available for your account. Learn more: https://code.claude.com/docs/en/model-config#extended-context-with-1m`, { display: 'system' })
        return
      }
      if (!model || isKnownAlias(model)) {
        await setModel(model)
        return
      }
      try {
        const { valid, error } = await validateModel(model)
        if (valid) await setModel(model)
        else onDone(error || `Model '${model}' not found`, { display: 'system' })
      } catch (error) {
        onDone(`Failed to validate model: ${(error as Error).message}`, { display: 'system' })
      }
    }

    async function setModel(modelValue: string | null): Promise<void> {
      const readModel = () => store.getState().mainLoopModel ?? getDefaultMainLoopModelSetting()
      const result = await switchModelWithHooks({
        fromModel: currentModel ?? getDefaultMainLoopModelSetting(),
        toModel: modelValue ?? getDefaultMainLoopModelSetting(),
        requestedModel: args || null,
        source: 'command',
        getMessages,
        getCurrentModel: readModel,
        confirmAsk,
        apply: () => setAppState(prev => ({
          ...prev, mainLoopModel: modelValue, mainLoopModelForSession: null,
        })),
      })
      if (result.status === 'denied') {
        onDone(result.reason, { display: 'system' })
        return
      }

      let message = `Set model to ${chalk.bold(renderModelLabel(modelValue))}`
      let wasFastModeToggledOn = undefined
      if (isFastModeEnabled()) {
        clearFastModeCooldown()
        if (!isFastModeSupportedByModel(modelValue) && isFastMode) {
          setAppState(prev => ({ ...prev, fastMode: false }))
          wasFastModeToggledOn = false
        } else if (isFastModeSupportedByModel(modelValue) && isFastMode) {
          message += ` · Fast mode ON`
          wasFastModeToggledOn = true
        }
      }
      if (isBilledAsExtraUsage(modelValue, wasFastModeToggledOn === true, isOpus1mMergeEnabled())) {
        message += ` · Billed as extra usage`
      }
      if (wasFastModeToggledOn === false) message += ` · Fast mode OFF`
      onDone(message)
    }

    void handleModelChange()
  }, [model, onDone, setAppState])

  return askDialog
}
```

将文件底部 `call` 的 `_context` 改为 `context`，两个组件调用分别精确替换为：

```tsx
    return <SetModelAndClose args={args} onDone={onDone} getMessages={() => context.messages} />
```

```tsx
  return <ModelPickerWrapper onDone={onDone} getMessages={() => context.messages} />
```

- [ ] **Step 3: 接 fast、Config、热键 picker、SDK Post 与 resume/auto**

将 `fast.tsx` 的 `applyFastMode` 整个函数替换为以下导出；返回值为 deny reason，undefined 表示已提交：

```tsx
export async function applyFastMode(
  enable: boolean,
  getAppState: () => AppState,
  setAppState: (f: (prev: AppState) => AppState) => void,
  getMessages: () => readonly import('../../types/message.js').Message[],
  source: 'command' | 'picker',
): Promise<string | undefined> {
  const previous = getAppState().mainLoopModel
  const needsModelSwitch = enable && !isFastModeSupportedByModel(previous)
  const target = getFastModeModel()
  const commit = (switchModel: boolean) => {
    clearFastModeCooldown()
    updateSettingsForSource('userSettings', {
      fastMode: enable ? true : undefined,
    })
    setAppState(prev => ({
      ...prev,
      ...(switchModel
        ? { mainLoopModel: target, mainLoopModelForSession: null }
        : {}),
      fastMode: enable,
    }))
  }
  if (!needsModelSwitch) {
    commit(false)
    return undefined
  }
  const result = await switchModelWithHooks({
    fromModel: previous ?? getDefaultMainLoopModelSetting(),
    toModel: target,
    requestedModel: target,
    source,
    getMessages,
    getCurrentModel: () => getAppState().mainLoopModel ?? getDefaultMainLoopModelSetting(),
    apply: () => commit(true),
  })
  return result.status === 'denied' ? result.reason : undefined
}
```

在 `fast.tsx` 增加以下精确 imports，并将既有 AppState import 合并为同一声明：

```ts
import type { Message } from '../../types/message.js'
import { getDefaultMainLoopModelSetting } from '../../utils/model/model.js'
import { switchModelWithHooks } from '../../utils/model/modelSwitch.js'
import {
  type AppState,
  useAppState,
  useAppStateStore,
  useSetAppState,
} from '../../state/AppState.js'
```

将 `FastModePicker` props 增加 `getMessages: () => readonly Message[]`；将 `handleConfirm` 完整替换为：

```tsx
  function handleConfirm(): void {
    if (isUnavailable) return
    void (async () => {
      const denied = await applyFastMode(
        enableFastMode,
        () => store.getState(),
        setAppState,
        getMessages,
        'picker',
      )
      if (denied) {
        onDone(denied, { display: 'system' })
        return
      }
      logEvent('tengu_fast_mode_toggled', {
        enabled: enableFastMode,
        source: 'picker' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      if (enableFastMode) {
        const fastIcon = getFastIconString(enableFastMode)
        const modelUpdated = !isFastModeSupportedByModel(model)
          ? ` · model set to ${FAST_MODE_MODEL_DISPLAY}`
          : ''
        onDone(`${fastIcon} Fast mode ON${modelUpdated} · ${pricing}`)
      } else {
        onDone(`Fast mode OFF`)
      }
    })()
  }
```

在该组件内增加 `const store = useAppStateStore()` 及对应 import，删除 `handleConfirm` 内重复的 disable setAppState。`handleCancel` 的强制关闭改为：

```tsx
        void applyFastMode(false, () => store.getState(), setAppState, getMessages, 'picker')
```

将 `handleFastModeShortcut` 整个函数替换为以下完整签名与实现：

```tsx
async function handleFastModeShortcut(
  enable: boolean,
  getAppState: () => AppState,
  setAppState: (f: (prev: AppState) => AppState) => void,
  contextMessages: readonly Message[],
): Promise<string> {
  const unavailableReason = getFastModeUnavailableReason()
  if (unavailableReason) return `Fast mode unavailable: ${unavailableReason}`
  const { mainLoopModel } = getAppState()
  const denied = await applyFastMode(
    enable,
    getAppState,
    setAppState,
    () => contextMessages,
    'command',
  )
  if (denied) return denied
  logEvent('tengu_fast_mode_toggled', {
    enabled: enable,
    source: 'shortcut' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  if (enable) {
    const fastIcon = getFastIconString(true)
    const modelUpdated = !isFastModeSupportedByModel(mainLoopModel)
      ? ` · model set to ${FAST_MODE_MODEL_DISPLAY}`
      : ''
    const pricing = formatModelPricing(getOpus46CostTier(true))
    return `${fastIcon} Fast mode ON${modelUpdated} · ${pricing}`
  }
  return `Fast mode OFF`
}
```

将 `call` 中该函数调用精确替换为：

```tsx
    const result = await handleFastModeShortcut(
      arg === 'on',
      context.getAppState,
      context.setAppState,
      context.messages,
    )
```

将 `FastModePicker` 的返回元素精确替换为：

```tsx
  return (
    <FastModePicker
      onDone={onDone}
      unavailableReason={unavailableReason}
      getMessages={() => context.messages}
    />
  )
```

`call` 原有 `context` 已包含真实 messages，不得改传空数组。

在 `Config.tsx` 增加：

```ts
import { getDefaultMainLoopModelSetting } from '../../utils/model/model.js'
import { switchModelWithHooks } from '../../utils/model/modelSwitch.js'
import { applyFastMode } from '../../commands/fast/fast.js'
```

将 `onChangeMainModelConfig` 整个函数替换为：

```tsx
  function onChangeMainModelConfig(value: string | null): void {
    const previousModel = mainLoopModel
    logEvent('tengu_config_model_changed', {
      from_model: previousModel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      to_model: value as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    void (async () => {
      const result = await switchModelWithHooks({
        fromModel: previousModel ?? getDefaultMainLoopModelSetting(),
        toModel: value ?? getDefaultMainLoopModelSetting(),
        requestedModel: value,
        source: 'picker',
        getMessages: () => context.messages,
        getCurrentModel: () => store.getState().mainLoopModel ?? getDefaultMainLoopModelSetting(),
        apply: () => setAppState(prev => ({
          ...prev, mainLoopModel: value, mainLoopModelForSession: null,
        })),
      })
      if (result.status === 'denied') {
        context.addNotification({
          key: 'model-switch-denied',
          jsx: <Text>{result.reason}</Text>,
          priority: 'immediate',
          timeoutMs: 3000,
        })
        return
      }
      setChanges(prev => {
        const valStr = modelDisplayString(value) +
          (isBilledAsExtraUsage(value, false, isOpus1mMergeEnabled())
            ? ' · Billed as extra usage'
            : '')
        if ('model' in prev) {
          const { model, ...rest } = prev
          return { ...rest, model: valStr }
        }
        return { ...prev, model: valStr }
      })
    })()
  }
```

将 Config fastMode 的 `onChange(enabled)` 整个函数替换为：

```tsx
            onChange(enabled: boolean) {
              void (async () => {
                const denied = await applyFastMode(
                  enabled,
                  () => store.getState(),
                  setAppState,
                  () => context.messages,
                  'picker',
                )
                if (denied) {
                  context.addNotification({
                    key: 'fast-model-switch-denied',
                    jsx: <Text>{denied}</Text>,
                    priority: 'immediate',
                    timeoutMs: 3000,
                  })
                  return
                }
                setChanges(prev => enabled
                  ? { ...prev, model: getFastModeModel(), 'Fast mode': 'ON' }
                  : { ...prev, 'Fast mode': 'OFF' })
              })()
            },
```

在 `PromptInput.tsx` 的 model import 增加 `getDefaultMainLoopModelSetting`，并加入以下精确 import；将 `handleModelSelect` 整个 `useCallback` 替换为：

```ts
import { switchModelWithHooks } from '../../utils/model/modelSwitch.js'
```

```tsx
  const handleModelSelect = useCallback(
    (model: string | null, _effort: EffortLevel | undefined) => {
      void (async () => {
        const previous = store.getState().mainLoopModel
        const wasFastModeDisabled = isFastModeEnabled() &&
          !isFastModeSupportedByModel(model) && !!store.getState().fastMode
        const result = await switchModelWithHooks({
          fromModel: previous ?? getDefaultMainLoopModelSetting(),
          toModel: model ?? getDefaultMainLoopModelSetting(),
          requestedModel: model,
          source: 'picker',
          getMessages: () => messages,
          getCurrentModel: () => store.getState().mainLoopModel ?? getDefaultMainLoopModelSetting(),
          apply: () => setAppState(prev => ({
            ...prev,
            mainLoopModel: model,
            mainLoopModelForSession: null,
            ...(wasFastModeDisabled && { fastMode: false }),
          })),
        })
        if (result.status === 'denied') {
          addNotification({
            key: 'model-switched-denied',
            jsx: <Text>{result.reason}</Text>,
            priority: 'immediate',
            timeoutMs: 3000,
          })
          return
        }
        setShowModelPicker(false)
        const effectiveFastMode = (isFastMode ?? false) && !wasFastModeDisabled
        let message = `Model set to ${modelDisplayString(model)}`
        if (isBilledAsExtraUsage(model, effectiveFastMode, isOpus1mMergeEnabled())) {
          message += ' · Billed as extra usage'
        }
        if (wasFastModeDisabled) message += ' · Fast mode OFF'
        addNotification({
          key: 'model-switched',
          jsx: <Text>{message}</Text>,
          priority: 'immediate',
          timeoutMs: 3000,
        })
        logEvent('tengu_model_picker_hotkey', {
          model: model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
      })()
    },
    [setAppState, addNotification, isFastMode, messages, store],
  )
```

将 `PromptInput.tsx` 的热键 `fastModePickerElement` 整个 `useMemo` 替换为以下实现。这里也必须传真实 `messages`，不能只修改 `fast.tsx`；`store` 已由组件现有状态提供，`messages` 必须进入依赖数组：

```tsx
  const fastModePickerElement = useMemo(() => {
    if (!showFastModePicker) return null
    return (
      <Box flexDirection="column" marginTop={1}>
        <FastModePicker
          onDone={handleFastModeSelect}
          unavailableReason={getFastModeUnavailableReason()}
          getMessages={() => messages}
        />
      </Box>
    )
  }, [showFastModePicker, handleFastModeSelect, messages])
```

在 `sdkQuery.ts` 与 `print.ts` 将 Task 2 的四个控制调用统一精确替换为 `const result = await switchModelWithHooks({`，不得保留 `coordinateModelSwitch` 控制调用；纯协调器单测仍直接测试它。两个文件的 imports 分别精确为：

```ts
// sdkQuery.ts
import {
  scheduleModelSwitchPost,
  switchModelWithHooks,
} from './model/modelSwitch.js'
import { getLastResponseModel } from './model/modelSwitchPricing.js'
```

```ts
// print.ts
import { switchModelWithHooks } from '../utils/model/modelSwitch.js'
```

将 `sdkQuery.ts` 的 `const resumedMessages` 到 `sessionStartSource` 的块替换为：

```ts
      const resumedMessages = (await resolvedInitialMessages) ?? []
      let userSpecifiedModel = options.model
      const isResume = resumedMessages.length > 0 && (
        options.continue || options.resume || session !== undefined || initialMessages !== undefined
      )
      if (isResume) {
        const restoredModel = getLastResponseModel(resumedMessages)
        const fromModel = userSpecifiedModel
          ? parseUserSpecifiedModel(userSpecifiedModel)
          : getMainLoopModel()
        if (!userSpecifiedModel && restoredModel) {
          userSpecifiedModel = restoredModel
          Object.assign(appState, {
            mainLoopModel: restoredModel,
            mainLoopModelForSession: null,
          })
        }
        const toModel = userSpecifiedModel
          ? parseUserSpecifiedModel(userSpecifiedModel)
          : getMainLoopModel()
        scheduleModelSwitchPost({
          fromModel,
          toModel,
          requestedModel: restoredModel ?? toModel,
          source: 'resume',
          getMessages: () => resumedMessages,
        })
      }
      const sessionStartSource = options.continue || options.resume ||
        session !== undefined || initialMessages !== undefined
        ? (options.forkSession ? 'fork' : 'resume')
        : 'startup'
```

将 SessionStart options 的 `model` 改为 `userSpecifiedModel ?? getMainLoopModel()`，将 setup return 的 `userSpecifiedModel: options.model` 改为 `userSpecifiedModel`。

在 `sessionRestore.ts` 增加：

```ts
import { getMainLoopModel } from './model/model.js'
import { getLastResponseModel } from './model/modelSwitchPricing.js'
import { scheduleModelSwitchPost } from './model/modelSwitch.js'
```

将 `restoreSessionStateFromLog` 签名与函数开头精确替换为：

```ts
export function restoreSessionStateFromLog(
  result: ResumeResult,
  setAppState: (f: (prev: AppState) => AppState) => void,
  options: { preserveModel?: boolean } = {},
): void {
  const restoredModel = getLastResponseModel(result.messages)
  if (restoredModel) {
    const fromModel = getMainLoopModel()
    if (!options.preserveModel) {
      setMainLoopModelOverride(restoredModel)
      setAppState(prev => ({
        ...prev,
        mainLoopModel: restoredModel,
        mainLoopModelForSession: null,
      }))
    }
    scheduleModelSwitchPost({
      fromModel,
      toModel: options.preserveModel ? fromModel : restoredModel,
      requestedModel: restoredModel,
      source: 'resume',
      getMessages: () => result.messages,
    })
  }
```

将 `print.ts` 两处 `restoreSessionStateFromLog(result, setAppState)` 精确替换为：

```ts
        restoreSessionStateFromLog(result, setAppState, {
          preserveModel: options.model !== undefined,
        })
```

REPL 调用保持无第三参数，从而恢复所选会话模型。Task 3 的 `observeModelForRequest()` 只在每个用户 query turn 的第一次 `sdk`/`repl_main_thread*` 主请求前处理 auto/plan；retry、工具续轮及单 turn fallback 的后续 outer iteration 均不重观察，因此 fallback 无 Post。

- [ ] **Step 4: 接 awaitable bridge `set_model`、print/REPL bridge 与 REPL callout**

在 `bridgeMessaging.ts` 增加以下导出，并将 `ServerControlRequestHandlers.onSetModel` 与 `handleServerControlRequest` 改为可 await 的决策链：

```ts
export type BridgeSetModelResult =
  | { ok: true }
  | { ok: false; error: string }

// ServerControlRequestHandlers 中：
onSetModel?: (
  model: string | undefined,
) => BridgeSetModelResult | Promise<BridgeSetModelResult>

export async function handleServerControlRequest(
  request: SDKControlRequest,
  handlers: ServerControlRequestHandlers,
): Promise<void> {
```

保留函数原有解构、outbound-only 和其他 subtype 分支，将 `case 'set_model'` 完整替换为：

```ts
    case 'set_model': {
      let verdict: BridgeSetModelResult
      try {
        verdict = onSetModel
          ? await onSetModel(request.request.model)
          : { ok: false, error: 'set_model is not supported in this context' }
      } catch (error) {
        verdict = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
      response = verdict.ok ? {
        type: 'control_response',
        response: { subtype: 'success', request_id: request.request_id },
      } : {
        type: 'control_response',
        response: {
          subtype: 'error', request_id: request.request_id, error: verdict.error,
        },
      }
      break
    }
```

将函数末尾及 outbound-only 早返的 `void transport.write(event)` 均改为 `await transport.write(event)`，因此 `await handleServerControlRequest()` 返回时决策与响应均已完成；deny 的 `error` 原样使用 `result.reason`，禁止无条件 success。

在 `initReplBridge.ts`、`replBridge.ts`、`remoteBridgeCore.ts` 分别加入：

```ts
import type { BridgeSetModelResult } from './bridgeMessaging.js'
```

并把三处 `onSetModel` 类型统一替换为：

```ts
  onSetModel?: (
    model: string | undefined,
  ) => BridgeSetModelResult | Promise<BridgeSetModelResult>
```

`replBridge.ts` 的 `onServerControlRequest` 与 `remoteBridgeCore.ts` 的分发调用分别改为以下形式，保持原 transport/session/outboundOnly 参数不变并显式观察 Promise：

```ts
      const onServerControlRequest = (request: SDKControlRequest): void => {
        void handleServerControlRequest(request, {
          transport,
          sessionId: currentSessionId,
          onInterrupt,
          onSetModel,
          onSetMaxThinkingTokens,
          onSetPermissionMode,
        }).catch(error => {
          logForDebugging(`[bridge:repl] Control response failed: ${String(error)}`)
        })
      }
```

```ts
        req => {
          if (onControlRequest?.(req)) return
          void handleServerControlRequest(req, {
            transport,
            sessionId,
            onInterrupt,
            onSetModel,
            onSetMaxThinkingTokens,
            onSetPermissionMode,
            outboundOnly,
          }).catch(error => {
            logForDebugging(`[bridge:repl] Control response failed: ${String(error)}`)
          })
        },
```

在 `useReplBridge.tsx` 增加 `getDefaultMainLoopModelSetting` 与 `switchModelWithHooks` imports，并在现有 `commandsRef` 后加入实时模型/messages refs：

```tsx
  const modelSwitchMessagesRef = useRef(messages)
  modelSwitchMessagesRef.current = messages
  const mainLoopModelRef = useRef(mainLoopModel)
  mainLoopModelRef.current = mainLoopModel
```

将 `initReplBridge({ onSetModel })` 的整个回调替换为：

```tsx
            async onSetModel(model) {
              const resolved = model === 'default' ? null : (model ?? null)
              const readModel = () => store.getState().mainLoopModelForSession ??
                mainLoopModelRef.current ?? getDefaultMainLoopModelSetting()
              const result = await switchModelWithHooks({
                fromModel: readModel(),
                toModel: resolved ?? getDefaultMainLoopModelSetting(),
                requestedModel: model ?? null,
                source: 'sdk',
                getMessages: () => modelSwitchMessagesRef.current,
                getCurrentModel: readModel,
                apply: () => {
                  setMainLoopModelOverride(resolved)
                  setAppState(prev => ({
                    ...prev,
                    mainLoopModelForSession: resolved,
                  }))
                },
              })
              return result.status === 'denied'
                ? { ok: false as const, error: result.reason }
                : { ok: true as const }
            },
```

将 `print.ts` 的 `initReplBridge({ onSetModel })` 整个回调替换为以下真实 print bridge 入口；它复用 `mutableMessages`，并使用与 print `set_model` 相同的 notify/breadcrumb 副作用：

```ts
                  async onSetModel(model) {
                    const resolved =
                      model === 'default' ? getDefaultMainLoopModel() : model
                    const target = resolved ?? getDefaultMainLoopModel()
                    const result = await switchModelWithHooks({
                      fromModel: getMainLoopModel(),
                      toModel: target,
                      requestedModel: model === 'default' ? null : (model ?? null),
                      source: 'sdk',
                      getMessages: () => mutableMessages,
                      getCurrentModel: () => getMainLoopModel(),
                      apply: () => {
                        activeUserSpecifiedModel = resolved
                        setMainLoopModelOverride(resolved)
                        notifySessionMetadataChanged({ model: target })
                        injectModelSwitchBreadcrumbs(model ?? 'default', target)
                      },
                    })
                    return result.status === 'denied'
                      ? { ok: false as const, error: result.reason }
                      : { ok: true as const }
                  },
```

在 `REPL.tsx` 增加 `createModelCalloutHandler` 与 `getDefaultMainLoopModelSetting` imports，并在组件现有 hooks 区加入：

```tsx
  const handleModelSwitchCallout = useMemo(
    () => createModelCalloutHandler({
      getCurrentModel: () => store.getState().mainLoopModel ??
        getDefaultMainLoopModelSetting(),
      getMessages: () => messagesRef.current,
      apply: model => setAppState(prev => ({
        ...prev,
        mainLoopModel: model,
        mainLoopModelForSession: null,
      })),
      onDenied: reason => addNotification({
        key: 'model-callout-denied',
        jsx: <Text>{reason}</Text>,
        priority: 'immediate',
        timeoutMs: 3000,
      }),
    }),
    [store, setAppState, addNotification],
  )
```

将 `AntModelSwitchCallout.onDone` 精确替换为以下入口，surface 是 picker，不得误标 auto/sdk：

```tsx
                      onDone={(selection: string, modelAlias?: string) => {
                        setShowModelSwitchCallout(false)
                        void handleModelSwitchCallout(selection, modelAlias)
                      }}
```

- [ ] **Step 5: 运行全入口单元回归和 typecheck**

```bash
bun test tests/wp2PreModelSwitchHooks.test.ts tests/wp2PostModelSwitchHooks.test.ts tests/wp2ModelSwitchPricing.test.ts tests/b1HookTriggers.test.ts tests/b1CanonicalModelMatch.test.ts tests/integration/sdk/query-lifecycle.test.ts
bun run typecheck
```

Expected: 全部 exit 0。独立 spec/code review 必须逐入口查看真实 diff：`/model` 两条路径、热键 picker、Config Model、Config/fast 两种 fast、`fast.tsx` 与 `PromptInput.tsx` 两个 `FastModePicker` 的真实 messages、SDK 两个 controls、print/REPL bridge 的 awaitable sdk `set_model`、REPL picker callout、resume、auto/plan；auto/resume 无 Pre，fallback 无 Post，同值及重验到目标无二次 Pre/apply/Post，bridge deny 返回原 reason 而非 success，不能只审 SDK。

- [ ] **Step 6: 提交 Task 4**

```bash
git add src/utils/model/modelSwitch.ts src/commands/model/model.tsx src/commands/fast/fast.tsx src/components/Settings/Config.tsx src/components/PromptInput/PromptInput.tsx src/utils/sdkQuery.ts src/cli/print.ts src/utils/sessionRestore.ts src/bridge/bridgeMessaging.ts src/bridge/initReplBridge.ts src/bridge/replBridge.ts src/bridge/remoteBridgeCore.ts src/hooks/useReplBridge.tsx src/screens/REPL.tsx tests/wp2PreModelSwitchHooks.test.ts tests/wp2PostModelSwitchHooks.test.ts
git commit -m "Wire model switch hooks across entrances" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 5: 真实 dist、whole-branch 终审、全量门禁与批准后矩阵

**Files:**
- Test: `tests/integration/sdk/wp2-model-switch.test.ts`
- Test: `tests/integration/config-acceptance/wp2-model-switch.test.ts`
- Modify: `tests/integration/config-acceptance/form/launcher.ts`（仅增加可选 print stream-json stdin 支持）
- Review: `e67ffe45..HEAD` 全部分支变更
- Modify（仅用户批准后）: `fixtures/upstream-config/2.1.311/compatibility.yaml`
- Modify（仅用户批准后）: `fixtures/upstream-config/2.1.311/implementation-roadmap.yaml`

**Interfaces:**
- Consumes: Tasks 1–4 的生产接口与五个测试文件；现有 `createSdkHarness`、`createUserInput`、`createFormLauncher`、MockAnthropic writer/marker。
- Produces: 真实 dist setModel/apply_flag_settings（SDK 与 print 同模型其他 flag）、下一请求、30s Post detach、A→B→A generation、fallback tool_use 续轮、CLI `/model`、picker/config/fast/热键 fast-picker/resume/plan PTY 证据；独立 whole-branch 0 Critical/0 Important；获批后精确 2 aligned、119/594/8/10、原始 620 IDs 不变；不 push。

- [ ] **Step 1: 创建真实 dist SDK 控制、generation、30s/5s、A/B、close 与 fallback tool_use 验收**

创建 `tests/integration/sdk/wp2-model-switch.test.ts`：

```ts
import { afterEach, describe, expect, test } from 'bun:test'
import type { Options } from '../../../src/entrypoints/sdk/runtimeTypes.ts'
import type { PostModelSwitchHookInput } from '../../../src/entrypoints/sdk/coreTypes.generated.ts'
import {
  createSdkHarness,
  createUserInput,
  pauseAtResult,
  userMessage,
  type SdkHarness,
} from '../support/sdk.ts'

let harness: SdkHarness | undefined
const TIMEOUT = 45_000

afterEach(async () => {
  await harness?.cleanup()
  harness = undefined
})

function base(h: SdkHarness): Options {
  return {
    ...h.baseOptions,
    env: { ...h.baseOptions.env, CLAUDE_CODE_MAX_RETRIES: '0' },
    tools: [], persistSession: false, includeHookEvents: true,
  }
}

function modelRequests(h: SdkHarness) {
  return h.mock.requests.filter(request => request.path === '/v1/messages')
}

function occurrence(text: string, token: string): number {
  return text.split(token).length - 1
}

function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

describe('WP2-C real dist SDK model switch', () => {
  test('setModel allow/deny/ask and applyFlagSettings are atomic with exact reasons', async () => {
    harness = await createSdkHarness()
    const h = harness
    let decision: 'allow' | 'deny' | 'ask' = 'deny'
    let preCalls = 0
    let postCalls = 0
    const input = createUserInput()
    const query = h.track(h.sdk.query({
      prompt: input.input,
      options: {
        ...base(h), model: 'model-a',
        hooks: {
          PreModelSwitch: [{ hooks: [async () => {
            preCalls++
            return {
              hookSpecificOutput: {
                hookEventName: 'PreModelSwitch', permissionDecision: decision,
                permissionDecisionReason: `REASON_${decision}`,
              },
            }
          }] }],
          PostModelSwitch: [{ hooks: [async () => {
            postCalls++
            return {}
          }] }],
        },
      },
    }))
    await expect(query.applyFlagSettings({ model: 'model-b', verbose: true }))
      .rejects.toThrow('REASON_deny')
    let settings = await query.getSettings()
    expect(settings.applied.model).toBe('model-a')
    expect(JSON.stringify(settings.sources)).not.toContain('"verbose":true')

    decision = 'ask'
    await expect(query.setModel('model-c')).rejects.toThrow('REASON_ask')
    expect((await query.getSettings()).applied.model).toBe('model-a')

    decision = 'allow'
    await query.applyFlagSettings({ model: 'model-b', verbose: true })
    settings = await query.getSettings()
    expect(settings.applied.model).toBe('model-b')
    expect(JSON.stringify(settings.sources)).toContain('"verbose":true')
    await h.waitFor(() => postCalls === 1, 1_000)
    const callsBeforeSameValue = preCalls
    const postsBeforeSameValue = postCalls
    await query.setModel('model-b')
    expect(preCalls).toBe(callsBeforeSameValue)
    await query.applyFlagSettings({ model: 'model-b', verbose: false })
    settings = await query.getSettings()
    expect(settings.applied.model).toBe('model-b')
    expect(JSON.stringify(settings.sources)).toContain('"verbose":false')
    expect(preCalls).toBe(callsBeforeSameValue)
    expect(postCalls).toBe(postsBeforeSameValue)
    h.mock.enqueue({ type: 'text', text: 'FLAGS_ALLOWED' })
    input.push(userMessage('verify flags'))
    input.close()
    expect((await h.collect(query)).error).toBeUndefined()
    expect(modelRequests(h).at(-1)?.body?.model).toBe('model-b')
  }, TIMEOUT)

  test('non-cooperative callback is capped at 30s and late settle does not apply', async () => {
    harness = await createSdkHarness()
    const h = harness
    let settled = false
    const input = createUserInput()
    const query = h.track(h.sdk.query({
      prompt: input.input,
      options: {
        ...base(h), model: 'model-a',
        hooks: { PreModelSwitch: [{ hooks: [async () => {
          await Bun.sleep(30_500)
          settled = true
          return {}
        }] }] },
      },
    }))
    const started = Date.now()
    await expect(query.setModel('model-b')).rejects.toThrow('30000ms')
    expect(Date.now() - started).toBeLessThan(32_000)
    expect((await query.getSettings()).applied.model).toBe('model-a')
    await h.waitFor(() => settled, 2_000)
    expect((await query.getSettings()).applied.model).toBe('model-a')
    input.close()
    await query.return(undefined)
  }, 40_000)

  test('Post context/plain stdout reaches only the latest next request with dedup and A/B isolation', async () => {
    harness = await createSdkHarness({
      projectSettings: { hooks: { PostModelSwitch: [{ hooks: [{
        type: 'command', command: `cat >/dev/null; printf SHARED`,
      }] }] } },
    })
    const h = harness
    const late = gate()
    const makeOptions = (label: 'A' | 'B'): Options => ({
      ...base(h), model: 'model-a',
      hooks: { PostModelSwitch: [{ hooks: [async input => {
        if (input.hook_event_name !== 'PostModelSwitch') return {}
        if (input.to_model === 'model-late') await late.promise
        return { hookSpecificOutput: {
          hookEventName: 'PostModelSwitch',
          additionalContext: `${label}_${input.to_model}`,
        } }
      }, async () => ({ hookSpecificOutput: {
        hookEventName: 'PostModelSwitch', additionalContext: 'SHARED',
      } }), async () => ({ hookSpecificOutput: {
        hookEventName: 'PostModelSwitch', additionalContext: 'SHARED',
      } })] }] },
    })
    const inputA = createUserInput()
    const inputB = createUserInput()
    h.mock.enqueue(
      { type: 'text', text: 'A1' }, { type: 'text', text: 'B1' },
      { type: 'text', text: 'A2' }, { type: 'text', text: 'B2' },
      { type: 'text', text: 'B3' },
    )
    const a = h.track(h.sdk.query({ prompt: inputA.input, options: makeOptions('A') }))
    const b = h.track(h.sdk.query({ prompt: inputB.input, options: makeOptions('B') }))
    inputA.push(userMessage('A first'))
    inputB.push(userMessage('B first'))
    await pauseAtResult(a)
    await pauseAtResult(b)
    await a.setModel('model-b')
    await b.setModel('model-b')
    await a.setModel('model-c')
    await b.setModel('model-c')
    inputA.push(userMessage('A second'))
    inputB.push(userMessage('B second'))
    await pauseAtResult(a)
    await pauseAtResult(b)
    const requests = modelRequests(h)
    const secondA = requests.find(request => JSON.stringify(request.body).includes('A second'))
    const secondB = requests.find(request => JSON.stringify(request.body).includes('B second'))
    expect(secondA?.body?.model).toBe('model-c')
    expect(secondB?.body?.model).toBe('model-c')
    expect(JSON.stringify(secondA?.body)).toContain('A_model-c')
    expect(JSON.stringify(secondA?.body)).not.toContain('A_model-b')
    expect(JSON.stringify(secondA?.body)).not.toContain('B_model-c')
    expect(JSON.stringify(secondB?.body)).toContain('B_model-c')
    expect(JSON.stringify(secondB?.body)).not.toContain('A_model-c')
    expect(occurrence(JSON.stringify(secondA?.body), 'SHARED')).toBe(1)
    expect(occurrence(JSON.stringify(secondB?.body), 'SHARED')).toBe(1)

    await a.setModel('model-late')
    const closing = a.return(undefined)
    late.release()
    await closing
    await Bun.sleep(50)
    inputB.push(userMessage('B third'))
    await pauseAtResult(b)
    expect(JSON.stringify(modelRequests(h).at(-1)?.body)).not.toContain('model-late')
    inputA.close()
    inputB.close()
  }, TIMEOUT)

  test('A to B to A never delivers or revives an older A generation', async () => {
    harness = await createSdkHarness()
    const h = harness
    const oldA = gate()
    const input = createUserInput()
    const query = h.track(h.sdk.query({
      prompt: input.input,
      options: {
        ...base(h), model: 'model-initial',
        hooks: { PostModelSwitch: [{ hooks: [async input => {
          if (input.hook_event_name !== 'PostModelSwitch') return {}
          const isOldA = input.from_model === 'model-initial' && input.to_model === 'model-a'
          if (isOldA) await oldA.promise
          return { hookSpecificOutput: {
            hookEventName: 'PostModelSwitch',
            additionalContext: isOldA ? 'OLD_A' : input.to_model === 'model-a' ? 'NEW_A' : 'OLD_B',
          } }
        }] }] },
      },
    }))
    h.mock.enqueue(
      { type: 'text', text: 'GENERATION_FIRST' },
      { type: 'text', text: 'GENERATION_SECOND' },
      { type: 'text', text: 'GENERATION_THIRD' },
    )
    input.push(userMessage('generation first'))
    await pauseAtResult(query)
    await query.setModel('model-a')
    await query.setModel('model-b')
    await query.setModel('model-a')
    input.push(userMessage('generation second'))
    await pauseAtResult(query)
    const second = modelRequests(h).at(-1)
    expect(second?.body?.model).toBe('model-a')
    expect(JSON.stringify(second?.body)).toContain('NEW_A')
    expect(JSON.stringify(second?.body)).not.toContain('OLD_A')
    expect(JSON.stringify(second?.body)).not.toContain('OLD_B')
    oldA.release()
    input.push(userMessage('generation third'))
    await pauseAtResult(query)
    expect(JSON.stringify(modelRequests(h).at(-1)?.body)).not.toContain('OLD_A')
    input.close()
  }, TIMEOUT)

  test('a Post longer than 5s is deferred to the following real request', async () => {
    harness = await createSdkHarness()
    const h = harness
    const input = createUserInput()
    const query = h.track(h.sdk.query({
      prompt: input.input,
      options: {
        ...base(h), model: 'model-a',
        hooks: { PostModelSwitch: [{ hooks: [async () => {
          await Bun.sleep(5_200)
          return { hookSpecificOutput: {
            hookEventName: 'PostModelSwitch', additionalContext: 'DEFERRED_POST',
          } }
        }] }] },
      },
    }))
    h.mock.enqueue(
      { type: 'text', text: 'ONE' }, { type: 'text', text: 'TWO' },
      { type: 'text', text: 'THREE' },
    )
    input.push(userMessage('first'))
    await pauseAtResult(query)
    await query.setModel('model-b')
    input.push(userMessage('second'))
    await pauseAtResult(query)
    expect(JSON.stringify(modelRequests(h).at(-1)?.body)).not.toContain('DEFERRED_POST')
    input.push(userMessage('third'))
    await pauseAtResult(query)
    expect(JSON.stringify(modelRequests(h).at(-1)?.body)).toContain('DEFERRED_POST')
    input.close()
  }, TIMEOUT)

  test('non-cooperative Post is detached at 30s and late settlement never delivers', async () => {
    harness = await createSdkHarness()
    const h = harness
    let settled = false
    const input = createUserInput()
    const query = h.track(h.sdk.query({
      prompt: input.input,
      options: {
        ...base(h), model: 'model-a',
        hooks: { PostModelSwitch: [{ hooks: [async () => {
          await Bun.sleep(30_500)
          settled = true
          return { hookSpecificOutput: {
            hookEventName: 'PostModelSwitch', additionalContext: 'LATE_AFTER_30S',
          } }
        }] }] },
      },
    }))
    h.mock.enqueue(
      { type: 'text', text: 'POST_FIRST' }, { type: 'text', text: 'POST_SECOND' },
      { type: 'text', text: 'POST_THIRD' },
    )
    input.push(userMessage('post first'))
    await pauseAtResult(query)
    await query.setModel('model-b')
    await Bun.sleep(30_200)
    input.push(userMessage('post second'))
    await pauseAtResult(query)
    expect(JSON.stringify(modelRequests(h).at(-1)?.body)).not.toContain('LATE_AFTER_30S')
    await h.waitFor(() => settled, 2_000)
    input.push(userMessage('post third'))
    await pauseAtResult(query)
    expect(JSON.stringify(modelRequests(h).at(-1)?.body)).not.toContain('LATE_AFTER_30S')
    input.close()
  }, 45_000)

  test('single-turn 529 fallback does not emit PostModelSwitch', async () => {
    harness = await createSdkHarness()
    const h = harness
    const posts: PostModelSwitchHookInput[] = []
    h.mock.enqueue(
      { type: 'error', status: 529, body: { type: 'error', error: { type: 'overloaded_error', message: 'busy' } } },
      { type: 'error', status: 529, body: { type: 'error', error: { type: 'overloaded_error', message: 'busy' } } },
      { type: 'error', status: 529, body: { type: 'error', error: { type: 'overloaded_error', message: 'busy' } } },
      {
        type: 'tool_use', id: 'fallback-tool-use', name: 'Bash',
        input: { command: `printf FALLBACK_TOOL_RAN`, description: 'Prove the tool continuation stays in this turn' },
      },
      { type: 'text', text: 'FALLBACK_DONE' },
    )
    const query = h.track(h.sdk.query({
      prompt: 'fallback negative',
      options: {
        ...base(h), model: 'claude-opus-4-6', fallbackModel: 'model-fallback',
        tools: ['Bash'],
        canUseTool: async (_name, input) => ({ behavior: 'allow', updatedInput: input }),
        env: {
          ...base(h).env,
          CLAUDE_CODE_MAX_RETRIES: '2',
          FALLBACK_FOR_ALL_PRIMARY_MODELS: '1',
        },
        hooks: { PostModelSwitch: [{ hooks: [async input => {
          if (input.hook_event_name !== 'PostModelSwitch') return {}
          posts.push(input)
          return {}
        }] }] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    expect(JSON.stringify(result.messages)).toContain('FALLBACK_TOOL_RAN')
    expect(JSON.stringify(result.messages)).toContain('FALLBACK_DONE')
    expect(modelRequests(h)).toHaveLength(5)
    expect(modelRequests(h).at(-2)?.body?.model).toBe('model-fallback')
    expect(modelRequests(h).at(-1)?.body?.model).toBe('model-fallback')
    expect(modelRequests(h).at(-1)?.body?.messages?.some(
      (message: { content?: unknown }) => JSON.stringify(message.content).includes('fallback-tool-use'),
    )).toBe(true)
    expect(posts).toEqual([])
  }, TIMEOUT)
})
```

- [ ] **Step 2: 创建真实 dist print、CLI `/model`、picker/config/fast/热键 fast-picker/resume/plan 验收**

先给 `tests/integration/config-acceptance/form/launcher.ts` 的 `runPrint` 增加最后一个可选参数 `input?: string`，接口与实现签名同步为：

```ts
  runPrint(
    args: string[],
    sandbox: Sandbox,
    mockUrl: string,
    onStdout?: (chunk: string) => void | Promise<void>,
    input?: string,
  ): Promise<PrintResult>
```

实现中设置 `stdin: 'pipe'`，并在读取 stdout/stderr 前精确写入和关闭；既有调用不传 input 时只是收到 EOF，行为不变：

```ts
      if (input !== undefined) await proc.stdin.write(input)
      await proc.stdin.end()
```

创建 `tests/integration/config-acceptance/wp2-model-switch.test.ts`：

```ts
import { afterEach, describe, expect, test } from 'bun:test'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createMockAnthropic, type MockAnthropic } from '../support/mock-anthropic.ts'
import { createSandbox, type Sandbox } from '../support/sandbox.ts'
import { createFormLauncher } from './form/launcher.ts'

let sandbox: Sandbox | undefined
let mock: MockAnthropic | undefined

afterEach(async () => {
  await sandbox?.cleanup()
  await mock?.stop()
  sandbox = undefined
  mock = undefined
})

async function setup(settings: Record<string, unknown>): Promise<void> {
  mock = await createMockAnthropic()
  sandbox = await createSandbox({
    projectSettings: settings,
    globalConfig: {
      customApiKeyResponses: { approved: ['mock-key'] },
      penguinModeOrgEnabled: true,
    },
  })
  sandbox.env.CLAUDE_CODE_MAX_RETRIES = '0'
  sandbox.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
}

function traceHook(event: 'PreModelSwitch' | 'PostModelSwitch', trace: string) {
  return {
    type: 'command' as const,
    command: `input=$(cat); printf '%s\\n' "$input" >> '${trace}'; if [ '${event}' = 'PostModelSwitch' ]; then printf '{"hookSpecificOutput":{"hookEventName":"PostModelSwitch","additionalContext":"CLI_POST"}}'; fi`,
  }
}

async function inputs(trace: string): Promise<Array<Record<string, unknown>>> {
  return (await readFile(trace, 'utf8').catch(() => '')).trim().split('\n')
    .filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
}

async function waitForInputCount(trace: string, count: number): Promise<void> {
  const deadline = Date.now() + 10_000
  while ((await inputs(trace)).length < count) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${count} inputs in ${trace}`)
    await Bun.sleep(20)
  }
}

function jsonLines(out: string): Array<Record<string, unknown>> {
  return out.trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

function occurrence(text: string, token: string): number {
  return text.split(token).length - 1
}

describe('WP2-C real dist CLI and PTY', () => {
  test('print same-model apply_flag_settings applies other flags without Pre/Post/model rewrite', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const pre = join(h.project, 'print-flags-pre.jsonl')
    const post = join(h.project, 'print-flags-post.jsonl')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      PreModelSwitch: [{ hooks: [traceHook('PreModelSwitch', pre)] }],
      PostModelSwitch: [{ hooks: [traceHook('PostModelSwitch', post)] }],
    } }))
    m.enqueue({ type: 'text', text: 'PRINT_FLAGS_DONE' })
    const messages = [
      { type: 'control_request', request_id: 'flags-allow', request: {
        subtype: 'apply_flag_settings', settings: { model: 'claude-opus-4-6', verbose: true },
      } },
      { type: 'control_request', request_id: 'settings-allow', request: { subtype: 'get_settings' } },
      { type: 'control_request', request_id: 'flags-same', request: {
        subtype: 'apply_flag_settings', settings: { model: 'claude-opus-4-6', verbose: false },
      } },
      { type: 'control_request', request_id: 'settings-same', request: { subtype: 'get_settings' } },
      { type: 'user', session_id: '', parent_tool_use_id: null, message: {
        role: 'user', content: 'verify print flags',
      } },
    ]
    const result = await createFormLauncher('dist').runPrint([
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    ], h, m.url, undefined, `${messages.map(message => JSON.stringify(message)).join('\n')}\n`)
    expect(result.code).toBe(0)
    const output = jsonLines(result.out)
    for (const id of ['flags-allow', 'flags-same']) {
      expect(output.find(message => message.type === 'control_response' &&
        (message.response as { request_id?: string })?.request_id === id)).toMatchObject({
        response: { subtype: 'success', request_id: id },
      })
    }
    const settings = output.find(message => message.type === 'control_response' &&
      (message.response as { request_id?: string })?.request_id === 'settings-same')
    expect(JSON.stringify(settings)).toContain('"verbose":false')
    expect(JSON.stringify(settings)).toContain('"model":"claude-opus-4-6"')
    expect(await inputs(pre)).toHaveLength(1)
    expect(await inputs(post)).toHaveLength(1)
    expect(m.requests.at(-1)?.body?.model).toBe('claude-opus-4-6')
    expect(occurrence(JSON.stringify(m.requests.at(-1)?.body), 'Set model to')).toBe(1)
  }, 60_000)

  test('/model ask accept/cancel, same-value no-op, cache fields and Post next request', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const pre = join(h.project, 'pre.jsonl')
    const post = join(h.project, 'post.jsonl')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      PreModelSwitch: [{ hooks: [traceHook('PreModelSwitch', pre), {
        type: 'command',
        command: `input=$(cat); case "$input" in *'"to_model":"claude-opus-4-6"'*) printf '{"hookSpecificOutput":{"hookEventName":"PreModelSwitch","permissionDecision":"ask","permissionDecisionReason":"CLI_ASK"}}' ;; *) printf '{"hookSpecificOutput":{"hookEventName":"PreModelSwitch","permissionDecision":"allow"}}' ;; esac`,
      }] }],
      PostModelSwitch: [{ hooks: [traceHook('PostModelSwitch', post)] }],
    } }))
    m.enqueue(
      { type: 'text', text: 'CLI_FIRST' }, { type: 'text', text: 'CLI_SECOND' },
      { type: 'text', text: 'CLI_THIRD' },
    )
    const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url, cols: 140, rows: 40 })
    try {
      await pty.waitFor('/effort', 30_000)
      pty.write('/model opus\r')
      await pty.waitFor('CLI_ASK', 30_000)
      pty.write('\x1b[B\r')
      await Bun.sleep(200)
      expect((await inputs(post)).length).toBe(0)

      pty.write('/model opus\r')
      await waitForInputCount(pre, 2)
      await Bun.sleep(50)
      pty.write('\r')
      await pty.waitFor('Set model', 30_000)
      pty.write('/model opus\r')
      await Bun.sleep(200)
      pty.write('first real request\r')
      await pty.waitFor('CLI_FIRST', 30_000)
      expect(JSON.stringify(m.requests.at(-1)?.body)).toContain('CLI_POST')

      pty.write('second real request\r')
      await pty.waitFor('CLI_SECOND', 30_000)
      pty.write('/model haiku\r')
      await pty.waitFor('Set model', 30_000)
      pty.write('third real request\r')
      await pty.waitFor('CLI_THIRD', 30_000)
      const preInputs = await inputs(pre)
      expect(preInputs.length).toBe(3)
      expect(preInputs[0]).toMatchObject({
        source: 'command', to_model: 'claude-opus-4-6', context_tokens: 0,
        prompt_cache_warm: false, cache_ttl: '5m',
      })
      expect(preInputs[2]).toMatchObject({
        to_model: 'claude-haiku-4-5', prompt_cache_warm: true,
      })
      expect(Number(preInputs[2]?.context_tokens)).toBeGreaterThan(0)
      expect(Number(preInputs[2]?.estimated_cache_write_usd)).toBeGreaterThan(0)
      expect((await inputs(post)).map(input => input.source)).toEqual(['command', 'command'])
      pty.write('/exit\r')
      await pty.exited()
    } finally { await pty.kill().catch(() => {}) }
  }, 60_000)

  test.each([
    { name: 'picker', source: 'picker' },
    { name: 'config', source: 'picker' },
    { name: 'fast', source: 'command' },
  ])('$name entrance runs Pre and Post at the real next request', async ({ name, source }) => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const pre = join(h.project, `${name}-pre.jsonl`)
    const post = join(h.project, `${name}-post.jsonl`)
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      PreModelSwitch: [{ hooks: [traceHook('PreModelSwitch', pre)] }],
      PostModelSwitch: [{ hooks: [traceHook('PostModelSwitch', post)] }],
    } }))
    m.enqueue({ type: 'text', text: `${name}_MODEL_DONE` })
    const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url, cols: 140, rows: 40 })
    try {
      await pty.waitFor('/effort', 30_000)
      if (name === 'picker') {
        pty.write('/model\r')
        await pty.waitFor('Select model', 30_000)
        pty.write('\x1b[B\r')
      } else if (name === 'config') {
        pty.write('/config\r')
        await pty.waitFor('Search settings', 30_000)
        pty.write('model')
        await Bun.sleep(200)
        pty.write('\r')
        await pty.waitFor('Select model', 30_000)
        pty.write('\x1b[B\r')
        await Bun.sleep(200)
        pty.write('\x1b')
        await Bun.sleep(100)
        pty.write('\x1b')
      } else {
        pty.write('/fast on\r')
        await pty.waitFor('Fast mode ON', 30_000)
      }
      const deadline = Date.now() + 10_000
      while ((await inputs(pre)).length === 0 && Date.now() < deadline) await Bun.sleep(20)
      expect((await inputs(pre)).at(-1)).toMatchObject({ source })
      pty.write(`${name} next request\r`)
      await pty.waitFor(`${name}_MODEL_DONE`, 30_000)
      expect(JSON.stringify(m.requests.at(-1)?.body)).toContain('CLI_POST')
      expect((await inputs(post)).at(-1)).toMatchObject({ source })
      pty.write('/exit\r')
      await pty.exited()
    } finally { await pty.kill().catch(() => {}) }
  }, 60_000)

  test('meta+o fast picker passes real warm-cache messages to picker Pre', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const pre = join(h.project, 'fast-picker-pre.jsonl')
    const post = join(h.project, 'fast-picker-post.jsonl')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      PreModelSwitch: [{ hooks: [traceHook('PreModelSwitch', pre)] }],
      PostModelSwitch: [{ hooks: [traceHook('PostModelSwitch', post)] }],
    } }))
    m.enqueue(
      { type: 'text', text: 'FAST_PICKER_WARM' },
      { type: 'text', text: 'FAST_PICKER_DONE' },
    )
    const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url, cols: 140, rows: 40 })
    try {
      await pty.waitFor('/effort', 30_000)
      pty.write('warm the real transcript\r')
      await pty.waitFor('FAST_PICKER_WARM', 30_000)
      pty.write('\x1bo')
      await pty.waitFor('Fast mode (research preview)', 30_000)
      pty.write('\t\r')
      await pty.waitFor('Fast mode ON', 30_000)
      expect((await inputs(pre)).at(-1)).toMatchObject({
        source: 'picker', cache_ttl: '5m', prompt_cache_warm: true,
      })
      expect(Number((await inputs(pre)).at(-1)?.context_tokens)).toBeGreaterThan(0)
      pty.write('fast picker next request\r')
      await pty.waitFor('FAST_PICKER_DONE', 30_000)
      expect(JSON.stringify(m.requests.at(-1)?.body)).toContain('CLI_POST')
      expect((await inputs(post)).at(-1)).toMatchObject({ source: 'picker' })
      pty.write('/exit\r')
      await pty.exited()
    } finally { await pty.kill().catch(() => {}) }
  }, 60_000)

  test('resume restores the transcript model, skips Pre and emits resume Post', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    m.enqueue(
      { type: 'text', text: 'RESUME_SEED' }, { type: 'text', text: 'RESUME_DONE' },
    )
    const seed = await createFormLauncher('dist').runPrint([
      '-p', 'seed resume', '--model', 'opus', '--output-format', 'json',
    ], h, m.url)
    expect(seed.code).toBe(0)
    const sessionId = jsonLines(seed.out)[0]?.session_id as string
    const pre = join(h.project, 'resume-pre.jsonl')
    const post = join(h.project, 'resume-post.jsonl')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      PreModelSwitch: [{ hooks: [traceHook('PreModelSwitch', pre)] }],
      PostModelSwitch: [{ hooks: [traceHook('PostModelSwitch', post)] }],
    } }))
    const pty = await createFormLauncher('dist').spawnRepl({
      sandbox: h,
      mockUrl: m.url,
      cols: 140,
      rows: 40,
      extraArgs: ['--resume', sessionId],
    })
    try {
      await pty.waitFor('/effort', 30_000)
      pty.write('resume now\r')
      await pty.waitFor('RESUME_DONE', 30_000)
      expect(await Bun.file(pre).exists()).toBe(false)
      expect((await inputs(post)).at(-1)).toMatchObject({
        source: 'resume', requested_model: 'claude-opus-4-6', to_model: 'claude-opus-4-6',
      })
      expect(m.requests.at(-1)?.body?.model).toBe('claude-opus-4-6')
      expect(JSON.stringify(m.requests.at(-1)?.body)).toContain('CLI_POST')
      pty.write('/exit\r')
      await pty.exited()
    } finally { await pty.kill().catch(() => {}) }
  }, 60_000)

  test('plan runtime transition emits auto Post without Pre', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const pre = join(h.project, 'plan-pre.jsonl')
    const post = join(h.project, 'plan-post.jsonl')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      PreModelSwitch: [{ hooks: [traceHook('PreModelSwitch', pre)] }],
      PostModelSwitch: [{ hooks: [traceHook('PostModelSwitch', post)] }],
    } }))
    m.setRouter(request => {
      const model = request.body?.model
      if (typeof model === 'string' && model.includes('haiku')) {
        return { type: 'text', text: 'PLAN_HAIKU_DONE' }
      }
      return { type: 'text', text: 'PLAN_AUTO_DONE' }
    })
    const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url, cols: 140, rows: 40 })
    try {
      await pty.waitFor('/effort', 30_000)
      pty.write('/model haiku\r')
      await pty.waitFor('Set model', 30_000)
      pty.write('before plan\r')
      await pty.waitFor('PLAN_HAIKU_DONE', 30_000)
      pty.write('\x1b[Z')
      await pty.waitFor('plan mode', 30_000)
      pty.write('inside plan\r')
      await pty.waitFor('PLAN_AUTO_DONE', 30_000)
      const postInputs = await inputs(post)
      expect(postInputs.at(-1)).toMatchObject({
        source: 'auto', requested_model: null, to_model: 'claude-sonnet-4-6',
      })
      expect((await inputs(pre)).every(input => input.source !== 'auto')).toBe(true)
      pty.write('/exit\r')
      await pty.exited()
    } finally { await pty.kill().catch(() => {}) }
  }, 60_000)
})
```

- [ ] **Step 3: 在基线取得 dist RED，再在当前分支取得 GREEN**

先把两个新测试与修改后的 `tests/integration/config-acceptance/form/launcher.ts` 一起复制到基线独立 worktree，确保基线 `runPrint` 同样接收第五个 `input` 参数并写入/关闭 stdin；四个 token fixture 不复制、不修改：

```bash
RED_PARENT=$(mktemp -d /tmp/wp2c-red.XXXXXX)
RED_ROOT="$RED_PARENT/checkout"
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 worktree add "$RED_ROOT" e67ffe45
cp /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0/tests/integration/sdk/wp2-model-switch.test.ts "$RED_ROOT/tests/integration/sdk/wp2-model-switch.test.ts"
cp /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0/tests/integration/config-acceptance/wp2-model-switch.test.ts "$RED_ROOT/tests/integration/config-acceptance/wp2-model-switch.test.ts"
cp /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0/tests/integration/config-acceptance/form/launcher.ts "$RED_ROOT/tests/integration/config-acceptance/form/launcher.ts"
bun --cwd "$RED_ROOT" install --frozen-lockfile
bun --cwd "$RED_ROOT" run build
bun --cwd "$RED_ROOT" test tests/integration/sdk/wp2-model-switch.test.ts tests/integration/config-acceptance/wp2-model-switch.test.ts
```

Expected baseline: exit 1，setModel/print flags 无 Pre、Post 不到下一请求、SDK 同模型其他 flag 不能证明原子契约、CLI fields 硬编码、resume/plan/generation/30s 正向消费者断言失败；不得把当前分支 GREEN 结果倒写成 RED。P01 的真实 print RED 必须观察到四条 control request 与 user 消息已通过修改后的 launcher 写入基线 CLI，并落到 `settings-same` 响应不含 `"verbose":false` 的消费者断言失败（同时记录该断言与基线 HEAD）；若失败是第五个实参被忽略、stdin 未写入/关闭导致的超时、EOF 或其他支架不兼容，则证据无效，必须修正支架后重跑，不能记为 P01 行为 RED。纯负例（fallback 无 Post、辅助 source 不偷输出）在远古基线可能因功能全缺而“假绿”，因此 P04–P08 的 RED 还必须分别在 Tasks 2–4 的修复前中间实现上运行并记录具体失败断言与 HEAD，不能用基线负例通过冒充回归 RED。随后：

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 worktree remove --force "$RED_ROOT"
bun run build
bun test tests/integration/sdk/wp2-model-switch.test.ts
bun test tests/integration/config-acceptance/wp2-model-switch.test.ts
```

Expected current: 两个命令均 exit 0；Pre/Post 30s 用例真实等待且有界，Post 迟到 marker 永不进入后续请求；5s 用例第二请求无 marker、第三请求有 marker；A→B→A 只有 `NEW_A`，fallback tool_use 后共 5 个真实请求且 Post 仍为零，SDK/print 同模型其他 flag 生效而 Pre/Post 不增加。测试只使用本地 mock、隔离 HOME/config 与临时命令，真实 provider/账号/远程 managed/live 未执行。

- [ ] **Step 4: 冻结 diff 并独立 whole-branch review**

```bash
git status --short
git diff --stat e67ffe45..HEAD
git diff --check e67ffe45..HEAD
git diff --name-only e67ffe45..HEAD
```

Expected: 只有 WP2-C spec 允许的既有文件、三个新辅助模块、五个测试文件与本计划；四个 token fixture 保持未跟踪，无 whitespace error。用 `superpowers:requesting-code-review` 交给未参与实施的独立 reviewer，输入 spec、全部 diff 与 checklist：

```text
1. context 是最后主线程响应，warm/TTL 属旧会话，to_model 估算、四位小数、configured/catalog/default、remote 未确认/确认、rate 0..10000、exact custom ID 大小写/斜杠、独立 builtin map、原型键均有真实断言；host 必须 managed-by-host truthy 且有效 managed policy 无 own modelPricing，admin 其他 key 不阻塞、admin pricing 优先。
2. Pre deny>ask>allow、非协作 30s、真实 executor managed/matcher fail-closed 且普通非 0/2 非阻塞、canonical、重验到目标不二次 Pre/apply、latestPick、真实 apply、SDK/print 原 reason；同模型 flags 原子应用其他设置但不重写 model、不发 Pre/Post。
3. Post owner-local landedOn/generation/inFlight/pending、30s race/detach+观察迟到 settle/rejection、5s 仅 drain、addPending closed/aborted/generation 三重检查、A→B→A 不复活、去重、A/B、close 后无迟到；真实 callModel attachment 顺序不被破坏。
4. 仅 sdk/repl_main_thread* 的每用户 turn 第一次主请求 observe/drain；compact/subagent/model validation 不偷输出；fallback tool_use 续轮不重观察。
5. /model 与 picker、Config、两个 FastModePicker 调用点、fast、auto、fallback、resume/plan、useReplBridge/print bridge/REPL callout 全入口；bridge 可 await deny reason 且 sdk/picker surface 正确，auto/resume 无 Pre、同值无 Pre/Post；不能只覆盖 SDK。
6. dist SDK/print/CLI/PTY 的真实模型写入、其他 flag、下一请求、writer/marker 证据；无 skip、假断言、真实 provider/账号/远程 managed/live 通过声明；setting:modelPricing* 未转 aligned，四 token fixture 未改。
```

Expected: 0 Critical/0 Important。发现必须登记 Finding ID、主责 spec、行号、复现和整改 commit；回到对应任务 RED→GREEN 后重审全分支。

- [ ] **Step 5: 运行全量门禁并取得用户批准**

```bash
bun run test
bun run build
bun run typecheck
bun run test:integration
bun scripts/check-design-docs.ts
bun scripts/checkUpstreamConfigCompatibility.ts --mode final
bun scripts/checkUpstreamConfigImplementationRoadmap.ts
git diff --check e67ffe45..HEAD
```

Expected: 全部 exit 0；unit runner 无 `Failed test files`，design check 0 errors，final/roadmap 0 diagnostics，无新增无原因 skip。环境性失败必须如实记录并在可用环境重跑，不能写成通过。

矩阵批准前运行硬前置：

```bash
bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 -e '
import { readFile } from "node:fs/promises"
import { parse } from "yaml"
const matrix = parse(await readFile("fixtures/upstream-config/2.1.311/compatibility.yaml", "utf8"))
const counts = matrix.entries.reduce((out, entry) => {
  out[entry.status] = (out[entry.status] ?? 0) + 1
  return out
}, {})
const expected = { aligned: 117, "ignored-by-design": 596, blocked: 8, excluded: 10 }
for (const [status, count] of Object.entries(expected)) {
  if (counts[status] !== count) throw new Error(`${status}: ${counts[status]} != ${count}`)
}
const origin = JSON.parse(await readFile("fixtures/upstream-config/2.1.311/implementation-roadmap.origin.json", "utf8"))
if (!Array.isArray(origin.originalGapIds) || origin.originalGapIds.length !== 620 || new Set(origin.originalGapIds).size !== 620) {
  throw new Error("Original 620 IDs changed")
}
console.log(JSON.stringify({ counts, originIds: origin.originalGapIds.length }))
'
```

向用户提交 HEAD、独立 review、全部真实结果、精确两个待转 ID、119/594/8/10、原始 620 IDs，以及“真实 provider/账号/远程 managed/live 未执行”。未获明确矩阵批准即停止，两个 hook 保持 ignored-by-design，不得改 `setting:modelPricing*`。

- [ ] **Step 6: 用户批准后仅转换精确两个矩阵条目**

```bash
bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 -e '
import { readFile, writeFile, access } from "node:fs/promises"
import { parse, stringify } from "yaml"
const ids = ["hook:PreModelSwitch", "hook:PostModelSwitch"]
const tests = [
  "tests/wp2PreModelSwitchHooks.test.ts",
  "tests/wp2PostModelSwitchHooks.test.ts",
  "tests/wp2ModelSwitchPricing.test.ts",
  "tests/integration/sdk/wp2-model-switch.test.ts",
  "tests/integration/config-acceptance/wp2-model-switch.test.ts",
]
const implementation = {
  "hook:PreModelSwitch": [
    "src/utils/model/modelSwitch.ts", "src/utils/model/modelSwitchPricing.ts", "src/utils/hooks.ts",
    "src/commands/model/model.tsx", "src/commands/fast/fast.tsx",
    "src/components/Settings/Config.tsx", "src/components/PromptInput/PromptInput.tsx",
    "src/utils/sdkQuery.ts", "src/cli/print.ts", "src/hooks/useReplBridge.tsx", "src/screens/REPL.tsx",
    "src/bridge/bridgeMessaging.ts", "src/bridge/initReplBridge.ts",
    "src/bridge/replBridge.ts", "src/bridge/remoteBridgeCore.ts",
  ],
  "hook:PostModelSwitch": [
    "src/utils/model/postModelSwitchQueue.ts", "src/utils/model/modelSwitchPricing.ts", "src/utils/hooks.ts",
    "src/query.ts", "src/utils/sessionRestore.ts", "src/utils/sdkQuery.ts", "src/cli/print.ts",
    "src/hooks/useReplBridge.tsx", "src/screens/REPL.tsx", "src/bridge/bridgeMessaging.ts",
  ],
}
const path = "fixtures/upstream-config/2.1.311/compatibility.yaml"
const document = parse(await readFile(path, "utf8"))
const selected = document.entries.filter(entry => ids.includes(entry.id))
if (selected.length !== 2) throw new Error("WP2-C requires exactly two IDs")
for (const file of tests) await access(file)
for (const entry of selected) {
  if (entry.status !== "ignored-by-design") throw new Error(`${entry.id} has unapproved starting status`)
  entry.status = "aligned"
  entry.verifiedVersion = "2.1.311"
  entry.currentReview = { by: "kimi", at: "2026-12-20", baseline: "2.1.311" }
  entry.spec = "upstream-model-switch-hooks"
  entry.implementation = implementation[entry.id]
  entry.tests = tests
  entry.evidence = [
    "docs/superpowers/specs/2026-12-20-upstream-model-switch-hooks-design.md",
    "fixtures/upstream-config/2.1.311/inventory.json",
    ...tests,
  ]
  entry.dimensions = {
    path: { status: "aligned", evidence: "公共 schema、真实全入口 trigger 与 dist SDK/CLI/PTY 消费者一致" },
    type: { status: "aligned", evidence: "Pre/Post 输入输出沿用现有 Zod 与 owner scoped 类型，无平行协议" },
    default: { status: "aligned", evidence: "Pre/Post 30s、drain 5s、latest-only、TTL 与四位估算均实测" },
    source: { status: "aligned", evidence: "command/picker/sdk/auto/resume 与 managed configured/catalog/default 按来源区分" },
    precedence: { status: "aligned", evidence: "deny>ask>allow、auto/resume 跳 Pre、fallback 负例、SDK flags 原子生效" },
    runtime: { status: "aligned", evidence: "真实模型写入、下一请求、writer/marker、A/B 与 close 证据通过" },
  }
  entry.notes = "WP2-C 离线 mock 与真实 dist 验收；未执行真实 provider/账号/远程 managed/live"
  entry.exclusion = null
  entry.ownerBatch = 2
}
await writeFile(path, stringify(document))
const after = parse(await readFile(path, "utf8"))
if (after.entries.filter(entry => ids.includes(entry.id) && entry.status === "aligned").length !== 2) {
  throw new Error("WP2-C conversion count mismatch")
}
for (const id of ["setting:modelPricing", "setting:modelPricing.multiplier", "setting:modelPricing.overrides"]) {
  const entry = after.entries.find(candidate => candidate.id === id)
  if (entry?.status !== "ignored-by-design") throw new Error(`${id} must remain ignored`)
}
'
```

随后重新生成 roadmap 并验证计数与 origin：

```bash
bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 scripts/checkUpstreamConfigImplementationRoadmap.ts --write
bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 -e '
import { readFile } from "node:fs/promises"
import { parse } from "yaml"
const matrix = parse(await readFile("fixtures/upstream-config/2.1.311/compatibility.yaml", "utf8"))
const counts = matrix.entries.reduce((out, entry) => {
  out[entry.status] = (out[entry.status] ?? 0) + 1
  return out
}, {})
const expected = { aligned: 119, "ignored-by-design": 594, blocked: 8, excluded: 10 }
for (const [status, count] of Object.entries(expected)) {
  if (counts[status] !== count) throw new Error(`${status}: ${counts[status]} != ${count}`)
}
const origin = JSON.parse(await readFile("fixtures/upstream-config/2.1.311/implementation-roadmap.origin.json", "utf8"))
if (!Array.isArray(origin.originalGapIds) || origin.originalGapIds.length !== 620 || new Set(origin.originalGapIds).size !== 620) {
  throw new Error("Original 620 IDs changed")
}
console.log(JSON.stringify({ counts, originIds: origin.originalGapIds.length }))
'
git diff --exit-code e67ffe45 -- fixtures/upstream-config/2.1.311/implementation-roadmap.origin.json fixtures/upstream-config/env-consumers.json
```

- [ ] **Step 7: 最终全门禁与提交**

```bash
bun run test
bun run build
bun run typecheck
bun run test:integration
bun scripts/check-design-docs.ts
bun scripts/checkUpstreamConfigCompatibility.ts --mode final
bun scripts/checkUpstreamConfigImplementationRoadmap.ts
git diff --check e67ffe45..HEAD
git add tests/integration/sdk/wp2-model-switch.test.ts tests/integration/config-acceptance/wp2-model-switch.test.ts tests/integration/config-acceptance/form/launcher.ts fixtures/upstream-config/2.1.311/compatibility.yaml fixtures/upstream-config/2.1.311/implementation-roadmap.yaml
git commit -m "Align WP2 model switch hooks" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
git status --short
```

Expected: 所有命令 exit 0；design 0 errors、final/roadmap 0 diagnostics；矩阵精确 119/594/8/10，origin 620 IDs 与 env consumers 不变；仅四个 token fixture 保持未跟踪；不 push、不合并。

## Self-Review

- Spec §1/§3/§4 的 Pre fields、决策、canonical、stale/latestPick、真实 apply 由 Task 2 实现；cache/TTL/pricing 由 Task 1 实现；Post owner 生命周期和下一请求由 Task 3 实现；全入口、auto/resume/plan/fallback 由 Task 4 实现；§6 的 dist、全量、独立 review 与矩阵由 Task 5 验收。
- 类型一致性：`ModelSwitchFields.source` 覆盖 command/picker/sdk/auto/resume；Pre executor 通过交集收窄为 command/picker/sdk；新增 hook 测试先按 `hook_event_name` 收窄为 `PreModelSwitchHookInput`/`PostModelSwitchHookInput` 再保存或读取 `from_model`/`to_model`，command matcher 与本文件真实 command 测试一样显式携带 `pluginRoot/pluginName/pluginId`；`switchModelWithHooks()` 与 `coordinateModelSwitch()` 共用 `CoordinateModelSwitchOptions.apply/applyOnUnchanged`；Pending/Flight/addPending/drain 共用 `generation:number`；bridge 四层 `onSetModel` 共用 `BridgeSetModelResult|Promise<BridgeSetModelResult>`；`createModelCalloutHandler` 固定 picker source；queue drain 返回 `string[]`，Query 以单个 `hook_additional_context` attachment 保持顺序。
- 失败语义：普通非 0/2 不阻断由真实 executor 验证，Pre 的 match/managed catch 显式 `blockingError` fail-closed；重验到目标 unchanged 且无二次 Pre/apply/Post；Post 30s race/detach 后仍观察迟到 settle/rejection，异常只诊断；bridge deny reason 可 await 且不 success；主业务错误优先于 cleanup 次异常。
- 证据边界：单测的 executor injection 只验证状态机，真实 executor/query/dist 测试才作为消费者证据；P01 基线 RED 同时复制新 launcher，必须真实发送 control/user stream 并落到 `settings-same` 的 `"verbose":false` 消费者断言，支架超时/EOF 不算行为 RED；P01–P10、M01–M02 均有行为 RED→GREEN，负例不以远古基线功能全缺的假绿代替修复前中间实现 RED；没有真实 provider、账号、远程 managed 或 live-required 通过声明，三个 `setting:modelPricing*` 永不转 aligned。
- 占位符、代码 fence、命令、文件清单和五任务数量已检查；M03 按用户明确选择保留 Kimi trailer；四个 token fixture 未触碰，未安排 spec 改动或 push。
