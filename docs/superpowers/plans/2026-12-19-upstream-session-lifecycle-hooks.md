# WP2-B Session 生命周期、Compact、Notification 与 Display Hooks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在真实 CLI、print、classic SDK、compact 与 notifier 消费者上对齐上游 2.1.311 的 SessionStart、SessionEnd、Setup、PreCompact、PostCompact、Notification，并补齐 MessageDisplay 的交互与非交互显示副本链；独立终审和用户批准后只转换 6 个 ignored 条目。

**Architecture:** 复用 WP2-A 的 query scope、ALS、executor、async registry、cleanup 与现有 trigger。SessionStart 通过 owner scoped store 交付 initial/title/watch/reload，SessionEnd 通过 armed once lease 共享终态 Promise；PreCompact 用 `blockedBy` 阻止三类 compact；terminalSequence 在 executor 内统一校验并写注入 writer；MessageDisplay 只转换消费者副本，绝不回写 transcript 或下一模型请求。

**Tech Stack:** Bun、TypeScript、Zod、Node.js AsyncLocalStorage、chokidar、React/Ink、真实 shell marker、离线 MockAnthropic、dist SDK/CLI/PTY harness。

## Global Constraints

- 工作目录固定为 `/Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0`，基线 HEAD 为 `1feb3d1d`；唯一需求来源是 `docs/superpowers/specs/2026-12-19-upstream-session-lifecycle-hooks-design.md`，上游基线为 `2.1.311`，二进制证据 SHA-256 为 `85d8c08707fcfd1e78ffa0204eefbc6ec9e4fe22f375fb2767ef85d957ed3161`。
- 复用 `src/utils/hooks.ts`、`src/utils/sdkQueryScope.ts`、`src/utils/hooks/AsyncHookRegistry.ts`、现有 session storage、compact、notifier、print/REPL 和 commands；不得新建第二套 hook 协议、executor 或中央 runtime。
- `processSessionStartHooks()` 必须保留 `Promise<HookResultMessage[]>`；initial/title/watch/reload 及 watcher/dynamic paths 全部 owner scoped。只验 watch 注册，不实现、不宣称 FileChanged 事件 aligned。
- SessionStart 的 cache 四项只从 resumed transcript、最后响应 usage/timestamp、model 与 cache TTL 纯推导；不得使用 WP3 全局 usage/cost。无最后响应或无法计算时省略。
- SessionEnd reason 只允许 `clear/resume/logout/prompt_input_exit/other`；删除 `bypass_permissions_disabled`。SDK 在 SessionStart 阶段完成后才 arm；normal/return/close/abort/cleanup retry 共享 Promise，interrupt 不触发，独立 cleanup signal 与总预算不被 turn abort 取消。
- Setup additionalContext 按 2.1.311 二进制保留；PreCompact blocked stdout 不进 instructions，成功 stdout 按 hook 顺序合并且单 hook 10,000 字符截断；PostCompact 不改 summary。
- Notification 不 block、不修改通知、不注入 additionalContext/systemMessage/continue；`notifications_disabled` 仍执行 hook。terminalSequence 仅允许 OSC 0/1/2/9/99/777 与 BEL，数字开头的 OSC 9 body 仅允许 9;4 progress；诊断不得含原序列。
- MessageDisplay 始终 `displayContent !== undefined` 判定，空字符串合法；REPL 每消息完整行/100ms/3 in-flight/final once/abandoned；print/SDK `index=0/final=true`，新 message UUID，首 text block replacement、后续 text block 置空、非 text block 保留。verbose 也替换；transcript 与下一请求保留原文。
- 只创建 spec 指定的六个测试文件；可改现有 integration support helper，但不得以 mock 自证代替真实模型请求、transcript、writer、marker、工具副作用。真实 provider、账号、桌面通知和 live-required 验证未执行不得写通过。
- 不改四个未跟踪 `fixtures/token-count-0ec853c8c1b3.json`、`fixtures/token-count-54c3c22572a9.json`、`fixtures/token-count-6454eacc7a56.json`、`fixtures/token-count-b235897e0689.json`，不得提交它们。
- 每任务先观察真实 RED，再最小 GREEN、相关回归、独立 spec/code review、提交。`bun run test` 以逐文件顺序执行的退出码和无 `Failed test files` 为准；dist 测试前必须重新 build。
- Tasks 1–5 不改 spec、矩阵或状态；Task 6 独立 whole-branch review 达 0 Critical/0 Important 且用户明确批准后，才转换精确 6 IDs，达到 117 aligned / 596 ignored / 8 blocked / 10 excluded，原始 620 IDs 不变。MessageDisplay 不重复计数。
- 所有提交信息以 `Co-Authored-By: Kimi <noreply@anthropic.com>` 结尾；本工作包不 push。

---

### Task 1: SessionStart schema、聚合与 owner scoped state/watcher

**Files:**
- Modify: `src/entrypoints/sdk/coreSchemas.ts:507-516,929-936`
- Modify: `src/types/hooks.ts:83-91,282-312`
- Modify: `src/utils/hooks.ts:382-426,680-689,3055-3083,4667-4692`
- Modify: `src/utils/sdkQueryScope.ts:122-145`
- Modify: `src/utils/sessionStorage.ts:2640-2648,2771-2773`
- Modify: `src/utils/sessionStart.ts`
- Modify: `src/utils/hooks/fileChangedWatcher.ts`
- Modify: `src/utils/hooks/AsyncHookRegistry.ts:193-224`
- Test: `tests/wp2SessionStartHooks.test.ts`

**Interfaces:**
- Consumes: `getScopedStore()`、`runWithParentSnapshot()`、`executeSessionStartHooks()`、`checkForAsyncHookResponses()`、`cacheSessionTitle()`。
- Produces: `SessionStartSource = 'startup'|'resume'|'clear'|'compact'|'fork'`；`processSessionStartHooks(source, options): Promise<HookResultMessage[]>`；`deriveResumeCacheFields(messages, model, nowMs?)`；`takeInitialUserMessage(): string|undefined`；`takeLateInitialUserMessage(): string|undefined`；`takeSessionStartReloadSkills(): boolean`；`captureLateSessionStartResponse(response: SyncHookJSONOutput, pluginId?: string): string | undefined`；`LateSessionStartPollResult = { messages: HookResultMessage[]; initialUserMessage?: string }`；`pollLateSessionStartResponses(): Promise<LateSessionStartPollResult>`；`initializeFileChangedWatcher(cwd)`、`updateWatchPaths(paths)`、`getWatchedPathsForTesting()`。

- [ ] **Step 1: 写 schema、cache 纯推导、initial once/late 与 watcher A/B 失败测试**

创建 `tests/wp2SessionStartHooks.test.ts`：

```ts
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Message } from '../src/types/message.ts'
Object.assign(globalThis, { MACRO: {
  VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
  VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
} })
const {
  SessionStartHookInputSchema,
  SessionStartHookSpecificOutputSchema,
} = await import('../src/entrypoints/sdk/coreSchemas.ts')
const {
  deriveResumeCacheFields,
  takeInitialUserMessage,
  takeLateInitialUserMessage,
  captureLateSessionStartResponse,
  pollLateSessionStartResponses,
  takeSessionStartReloadSkills,
} = await import('../src/utils/sessionStart.ts')
const {
  getWatchedPathsForTesting,
  initializeFileChangedWatcher,
  resetFileChangedWatcherForTesting,
  updateWatchPaths,
} = await import('../src/utils/hooks/fileChangedWatcher.ts')
const {
  finalizeQueryScope,
  runWithParentSnapshot,
} = await import('../src/utils/sdkQueryScope.ts')
const { processSessionStartHooks } = await import('../src/utils/sessionStart.ts')
const { getCurrentSessionTitle } = await import('../src/utils/sessionStorage.ts')
const { clearRegisteredHooks, registerHookCallbacks } = await import('../src/bootstrap/state.ts')

const home = mkdtempSync(join(tmpdir(), 'wp2-session-start-'))
const originalHome = process.env.HOME
const originalConfig = process.env.CLAUDE_CONFIG_DIR
const ownerA = {}
const ownerB = {}
process.env.HOME = home
process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')

beforeAll(() => {
  Object.assign(globalThis, { MACRO: {
    VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
    VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
  } })
})
beforeEach(() => {
  resetFileChangedWatcherForTesting()
})
afterAll(async () => {
  await runWithParentSnapshot(undefined, () => resetFileChangedWatcherForTesting(), ownerA)
  await runWithParentSnapshot(undefined, () => resetFileChangedWatcherForTesting(), ownerB)
  resetFileChangedWatcherForTesting()
  finalizeQueryScope(ownerA)
  finalizeQueryScope(ownerB)
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfig
  rmSync(home, { recursive: true, force: true })
})

function resumed(hourCache: boolean): Message[] {
  return [{
    type: 'assistant', uuid: randomUUID(), timestamp: '2026-12-19T00:00:00.000Z',
    message: {
      id: 'msg_resume', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: 'ORIGINAL' }], stop_reason: 'end_turn', stop_sequence: null,
      usage: {
        input_tokens: 80, output_tokens: 20,
        cache_creation_input_tokens: 10, cache_read_input_tokens: 10,
        cache_creation: hourCache
          ? { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 10 }
          : { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 0 },
      },
    },
  } as unknown as Message]
}

describe('WP2-B SessionStart baseline', () => {
  test('schema accepts five sources, title/cache inputs and title/reload outputs', () => {
    for (const source of ['startup', 'resume', 'clear', 'compact', 'fork'] as const) {
      expect(SessionStartHookInputSchema().safeParse({
        session_id: 's', transcript_path: '/tmp/s.jsonl', cwd: '/tmp',
        hook_event_name: 'SessionStart', source, session_title: 'TITLE',
        seconds_since_last_response: 3, context_tokens: 120,
        prompt_cache_likely_expired: false, estimated_cache_write_usd: 0.00045,
      }).success).toBe(true)
    }
    expect(SessionStartHookSpecificOutputSchema().parse({
      hookEventName: 'SessionStart', initialUserMessage: 'INITIAL', title: 'TITLE',
      sessionTitle: 'TITLE', reloadSkills: true, watchPaths: ['/tmp/a'],
    })).toMatchObject({ title: 'TITLE', sessionTitle: 'TITLE', reloadSkills: true })
  })

  test('resume/fork cache fields are pure transcript/model/TTL derivation', () => {
    const now = Date.parse('2026-12-19T00:06:00.000Z')
    expect(deriveResumeCacheFields(resumed(false), 'claude-sonnet-4-5', now)).toEqual({
      seconds_since_last_response: 360,
      context_tokens: 120,
      prompt_cache_likely_expired: true,
      estimated_cache_write_usd: 0.00045,
    })
    expect(deriveResumeCacheFields(resumed(true), 'claude-sonnet-4-5', now))
      .toMatchObject({ prompt_cache_likely_expired: false })
    expect(deriveResumeCacheFields([], 'claude-sonnet-4-5', now)).toEqual({})
    expect(deriveResumeCacheFields(resumed(false), 'claude-sonnet-4-5', now))
      .toEqual(deriveResumeCacheFields(resumed(false), 'claude-sonnet-4-5', now))
  })

  test('initial is consumed once and late plugin initial/title is ignored', async () => {
    await runWithParentSnapshot(undefined, async () => {
      expect(captureLateSessionStartResponse({
        hookSpecificOutput: {
          hookEventName: 'SessionStart', initialUserMessage: 'PLUGIN_LATE',
          sessionTitle: 'PLUGIN_TITLE', reloadSkills: true,
        },
      }, 'plugin@local')).toBeUndefined()
      expect(takeLateInitialUserMessage()).toBeUndefined()
      expect(takeSessionStartReloadSkills()).toBe(true)
      expect(takeSessionStartReloadSkills()).toBe(false)
      expect(captureLateSessionStartResponse({
        hookSpecificOutput: {
          hookEventName: 'SessionStart', initialUserMessage: 'LOCAL_LATE',
          sessionTitle: 'LATE_TITLE_MUST_NOT_APPLY',
        },
      })).toBe('LOCAL_LATE')
      expect(takeLateInitialUserMessage()).toBe('LOCAL_LATE')
      expect(takeLateInitialUserMessage()).toBeUndefined()
      expect(takeInitialUserMessage()).toBeUndefined()
      await expect(pollLateSessionStartResponses()).resolves.toEqual({
        messages: [], initialUserMessage: undefined,
      })
    }, ownerA)
  })

  test.each(['startup', 'resume', 'clear', 'compact', 'fork'] as const)('process aggregates %s source, plain stdout, title, initial and reload', async source => {
    clearRegisteredHooks()
    const inputs: Record<string, unknown>[] = []
    const owner = {}
    await runWithParentSnapshot(undefined, async () => {
      initializeFileChangedWatcher(home)
      registerHookCallbacks({ SessionStart: [{ hooks: [
        { type: 'callback', callback: async input => {
          inputs.push(input as unknown as Record<string, unknown>)
          return { hookSpecificOutput: {
            hookEventName: 'SessionStart', additionalContext: `CONTEXT_${source}`,
            initialUserMessage: `INITIAL_${source}`, sessionTitle: `TITLE_${source}`,
            reloadSkills: true, watchPaths: [home],
          } }
        } },
        { type: 'command', command: `printf PLAIN_${source}` },
      ] }] })
      const messages = await processSessionStartHooks(source, {
        sessionId: `session-${source}`, model: 'claude-sonnet-4-5',
        resumedMessages: resumed(false),
      })
      expect(JSON.stringify(messages)).toContain(`CONTEXT_${source}`)
      expect(JSON.stringify(messages)).toContain(`PLAIN_${source}`)
      expect(takeInitialUserMessage()).toBe(`INITIAL_${source}`)
      expect(takeInitialUserMessage()).toBeUndefined()
      expect(takeSessionStartReloadSkills()).toBe(true)
      expect(getWatchedPathsForTesting()).toEqual([home])
      const allowsTitle = source === 'startup' || source === 'resume' || source === 'fork'
      expect(getCurrentSessionTitle(`session-${source}`)).toBe(allowsTitle ? `TITLE_${source}` : undefined)
      expect(inputs[0]!.source).toBe(source)
      if (source === 'resume' || source === 'fork') {
        expect(inputs[0]).toMatchObject({
          seconds_since_last_response: expect.any(Number), context_tokens: 120,
          prompt_cache_likely_expired: expect.any(Boolean), estimated_cache_write_usd: expect.any(Number),
        })
      }
      resetFileChangedWatcherForTesting()
    }, owner)
    finalizeQueryScope(owner)
  })

  test('watchPaths are absolute and the complete watcher state is owner scoped', async () => {
    const pathA = join(home, 'a.env')
    const pathB = join(home, 'b.env')
    await runWithParentSnapshot(undefined, async () => {
      initializeFileChangedWatcher(home)
      updateWatchPaths([pathA, 'relative-must-not-register'])
      expect(getWatchedPathsForTesting()).toEqual([pathA])
    }, ownerA)
    await runWithParentSnapshot(undefined, async () => {
      initializeFileChangedWatcher(home)
      updateWatchPaths([pathB])
      expect(getWatchedPathsForTesting()).toEqual([pathB])
    }, ownerB)
    await runWithParentSnapshot(undefined, async () => {
      expect(getWatchedPathsForTesting()).toEqual([pathA])
      resetFileChangedWatcherForTesting()
    }, ownerA)
    await runWithParentSnapshot(undefined, async () => {
      expect(getWatchedPathsForTesting()).toEqual([pathB])
    }, ownerB)
  })
})
```

- [ ] **Step 2: 运行 RED**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2SessionStartHooks.test.ts`

Expected: exit 1；`fork/session_title/cache/sessionTitle/title/reloadSkills` schema 不存在，cache/late helper 不存在，watcher 跨 owner。

- [ ] **Step 3: 补齐公共 schema 与聚合字段**

将 `SessionStartHookInputSchema` 的 object 精确替换为：

```ts
z.object({
  hook_event_name: z.literal('SessionStart'),
  source: z.enum(['startup', 'resume', 'clear', 'compact', 'fork']),
  agent_type: z.string().optional(),
  model: z.string().optional(),
  session_title: z.string().optional(),
  seconds_since_last_response: z.number().nonnegative().optional(),
  context_tokens: z.number().int().nonnegative().optional(),
  prompt_cache_likely_expired: z.boolean().optional(),
  estimated_cache_write_usd: z.number().nonnegative().optional(),
}),
```

将 `SessionStartHookSpecificOutputSchema` 的 object 精确替换为：

```ts
z.object({
  hookEventName: z.literal('SessionStart'),
  additionalContext: z.string().optional(),
  initialUserMessage: z.string().optional(),
  watchPaths: z.array(z.string()).optional(),
  sessionTitle: z.string().optional(),
  title: z.string().optional(),
  reloadSkills: z.boolean().optional(),
}),
```

在 `src/types/hooks.ts` 的 SessionStart 分支加入同一组 `sessionTitle/title/reloadSkills` 字段，保持 schema/type assertion 一致。executor 实际消费的是 `src/utils/hooks.ts:382-426` 的同名接口，因此必须同时在该文件的 `HookResult` 与 `AggregatedHookResult` 中加入下列字段；只改 `src/types/hooks.ts` 不算完成：

```ts
sessionTitle?: string
title?: string
reloadSkills?: boolean
```

在 `processHookJSONOutput()` 的 `case 'SessionStart'` 末尾加入：

```ts
result.sessionTitle = json.hookSpecificOutput.sessionTitle
result.title = json.hookSpecificOutput.title
result.reloadSkills = json.hookSpecificOutput.reloadSkills
```

在 `executeHooks()` 聚合循环中将 `if (result.displayContent)` 改为 `if (result.displayContent !== undefined)`，并加入：

```ts
if (result.sessionTitle !== undefined) yield { sessionTitle: result.sessionTitle }
if (result.title !== undefined) yield { title: result.title }
if (result.reloadSkills !== undefined) yield { reloadSkills: result.reloadSkills }
```

将 `executeSessionStartHooks()` 精确替换为：

```ts
export type SessionStartSource = 'startup' | 'resume' | 'clear' | 'compact' | 'fork'
export type SessionStartFields = Omit<
  SessionStartHookInput,
  BaseHookFields | 'hook_event_name' | 'source' | 'agent_type' | 'model'
>

export async function* executeSessionStartHooks(
  source: SessionStartSource,
  sessionId?: string,
  agentType?: string,
  model?: string,
  signal?: AbortSignal,
  timeoutMs: number = TOOL_HOOK_EXECUTION_TIMEOUT_MS,
  forceSyncExecution?: boolean,
  fields: SessionStartFields = {},
): AsyncGenerator<AggregatedHookResult> {
  const hookInput: SessionStartHookInput = {
    ...createBaseHookInput(undefined, sessionId),
    hook_event_name: 'SessionStart',
    source,
    agent_type: agentType,
    model,
    ...fields,
  }
  yield* executeHooks({
    hookInput,
    toolUseID: randomUUID(),
    matchQuery: source,
    signal,
    timeoutMs,
    forceSyncExecution,
  })
}
```

- [ ] **Step 4: 增加 owner scope 运行入口与 scoped title**

在 `sdkQueryScope.ts` 增加：

```ts
export async function runWithQueryScope<T>(
  scope: SdkQueryScope,
  read: () => T | Promise<T>,
): Promise<T> {
  return scopeStorage.run(scope, read)
}
```

在 `sessionStorage.ts` 增加模块级 scoped title store，并替换两个函数；host scope 继续原项目缓存，SDK 不写其他 owner 的全局 title：

```ts
import { getQueryScopeCacheKey, getScopedStore } from './sdkQueryScope.js'
const sessionTitleStoreKey = Symbol('session-title')
type SessionTitleStore = { title?: string }

export function getCurrentSessionTitle(sessionId: SessionId | string): string | undefined {
  if (getQueryScopeCacheKey() !== 0) {
    return getScopedStore<SessionTitleStore>(sessionTitleStoreKey, () => ({})).title
  }
  if (sessionId === getSessionId()) return getProject().currentSessionTitle
  return undefined
}

export function cacheSessionTitle(customTitle: string): void {
  if (getQueryScopeCacheKey() !== 0) {
    getScopedStore<SessionTitleStore>(sessionTitleStoreKey, () => ({})).title = customTitle
    return
  }
  getProject().currentSessionTitle = customTitle
}
```

保留原文件中其他 title metadata 路径不变；本改动只阻止 SessionStart 新 title 跨 query 污染。

- [ ] **Step 5: 实现 SessionStart scoped store、cache 与 late poll**

将 `src/utils/sessionStart.ts` 的 SessionStart 部分替换为以下实现，并在同一文件末尾加入下一代码块给出的完整 `processSetupHooks()`：

```ts
import { getMainThreadAgentType } from '../bootstrap/state.js'
import type { HookResultMessage, Message } from '../types/message.js'
import { createAttachmentMessage } from './attachments.js'
import { logForDebugging } from './debug.js'
import { withDiagnosticsTiming } from './diagLogs.js'
import { isBareMode } from './envUtils.js'
import { updateWatchPaths } from './hooks/fileChangedWatcher.js'
import { shouldAllowManagedHooksOnly } from './hooks/hooksConfigSnapshot.js'
import {
  checkForAsyncHookResponses,
} from './hooks/AsyncHookRegistry.js'
import {
  executeSessionStartHooks,
  executeSetupHooks,
  type SessionStartSource,
} from './hooks.js'
import { logError } from './log.js'
import { loadPluginHooks } from './plugins/loadPluginHooks.js'
import { getScopedStore } from './sdkQueryScope.js'
import { cacheSessionTitle } from './sessionStorage.js'
import { getTokenCountFromUsage, getTokenUsage } from './tokens.js'
import { getModelCosts } from './modelCost.js'
import { isAbsolute } from 'node:path'
import type { SyncHookJSONOutput } from '../entrypoints/agentSdkTypes.js'

export type { SessionStartSource } from './hooks.js'
export type SessionStartHooksOptions = {
  sessionId?: string
  agentType?: string
  model?: string
  sessionTitle?: string
  resumedMessages?: readonly Message[]
  forceSyncExecution?: boolean
}
export type ResumeCacheFields = {
  seconds_since_last_response?: number
  context_tokens?: number
  prompt_cache_likely_expired?: boolean
  estimated_cache_write_usd?: number
}

type SessionStartState = {
  pendingInitial?: string
  lateInitial?: string
  initialAssigned: boolean
  reloadSkills: boolean
}
const stateKey = Symbol('session-start-state')
function state(): SessionStartState {
  return getScopedStore(stateKey, () => ({ initialAssigned: false, reloadSkills: false }))
}

export function deriveResumeCacheFields(
  messages: readonly Message[],
  model: string | undefined,
  nowMs = Date.now(),
): ResumeCacheFields {
  const last = messages.findLast(message => getTokenUsage(message) !== undefined)
  const usage = last ? getTokenUsage(last) : undefined
  const timestamp = last ? Date.parse(last.timestamp) : NaN
  if (!last || !usage || !model || !Number.isFinite(timestamp)) return {}
  const creation = (usage as unknown as {
    cache_creation?: { ephemeral_1h_input_tokens?: number }
  }).cache_creation
  const ttlMs = (creation?.ephemeral_1h_input_tokens ?? 0) > 0 ? 3_600_000 : 300_000
  const elapsedMs = Math.max(0, nowMs - timestamp)
  const contextTokens = getTokenCountFromUsage(usage)
  return {
    seconds_since_last_response: Math.floor(elapsedMs / 1000),
    context_tokens: contextTokens,
    prompt_cache_likely_expired: elapsedMs > ttlMs,
    estimated_cache_write_usd:
      contextTokens * getModelCosts(model, usage).promptCacheWriteTokens / 1_000_000,
  }
}

export function takeInitialUserMessage(): string | undefined {
  const current = state()
  const value = current.pendingInitial
  current.pendingInitial = undefined
  return value
}

export function takeLateInitialUserMessage(): string | undefined {
  const current = state()
  const value = current.lateInitial
  current.lateInitial = undefined
  return value
}

export function takeSessionStartReloadSkills(): boolean {
  const current = state()
  const value = current.reloadSkills
  current.reloadSkills = false
  return value
}

export function captureLateSessionStartResponse(
  response: SyncHookJSONOutput,
  pluginId?: string,
): string | undefined {
  const output = response.hookSpecificOutput
  if (output?.hookEventName !== 'SessionStart') return undefined
  const current = state()
  if (!pluginId && !current.initialAssigned && output.initialUserMessage) {
    current.initialAssigned = true
    current.lateInitial = output.initialUserMessage
  }
  if (output.reloadSkills === true) current.reloadSkills = true
  if (output.watchPaths) updateWatchPaths(output.watchPaths.filter(isAbsolute))
  return current.lateInitial
}

export type LateSessionStartPollResult = {
  messages: HookResultMessage[]
  initialUserMessage?: string
}

export async function pollLateSessionStartResponses(): Promise<LateSessionStartPollResult> {
  const responses = await checkForAsyncHookResponses({ hookEvent: 'SessionStart' })
  const messages: HookResultMessage[] = []
  let initialUserMessage: string | undefined
  for (const item of responses) {
    initialUserMessage = captureLateSessionStartResponse(item.response, item.pluginId) ?? initialUserMessage
    messages.push(createAttachmentMessage({
      type: 'async_hook_response', processId: item.processId,
      hookName: item.hookName, hookEvent: item.hookEvent,
      toolName: item.toolName, response: item.response,
      stdout: item.stdout, stderr: item.stderr, exitCode: item.exitCode,
    }))
  }
  return { messages, initialUserMessage: takeLateInitialUserMessage() ?? initialUserMessage }
}

export function clearSessionStartStateForTesting(): void {
  const current = state()
  current.pendingInitial = undefined
  current.lateInitial = undefined
  current.initialAssigned = false
  current.reloadSkills = false
}

export async function processSessionStartHooks(
  source: SessionStartSource,
  options: SessionStartHooksOptions = {},
): Promise<HookResultMessage[]> {
  if (isBareMode()) return []
  const current = state()
  current.pendingInitial = undefined
  current.lateInitial = undefined
  current.initialAssigned = false
  current.reloadSkills = false
  const hookMessages: HookResultMessage[] = []
  const additionalContexts: string[] = []
  const watchPaths: string[] = []
  try {
    if (shouldAllowManagedHooksOnly()) {
      logForDebugging('Skipping plugin hooks - allowManagedHooksOnly is enabled')
    } else {
      try {
        await withDiagnosticsTiming('load_plugin_hooks', () => loadPluginHooks())
      } catch (error) {
        logError(error instanceof Error ? error : new Error(String(error)))
        logForDebugging('Failed to load plugin hooks; continuing without them', { level: 'warn' })
      }
    }
    const cache = source === 'resume' || source === 'fork'
      ? deriveResumeCacheFields(options.resumedMessages ?? [], options.model)
      : {}
    const fields = {
      ...(options.sessionTitle === undefined ? {} : { session_title: options.sessionTitle }),
      ...cache,
    }
    for await (const result of executeSessionStartHooks(
      source, options.sessionId, options.agentType ?? getMainThreadAgentType(),
      options.model, undefined, undefined, options.forceSyncExecution, fields,
    )) {
      if (result.message) hookMessages.push(result.message)
      if (result.additionalContexts) additionalContexts.push(...result.additionalContexts)
      if (result.plainTextOutput) additionalContexts.push(result.plainTextOutput)
      if (!current.initialAssigned && result.initialUserMessage) {
        current.initialAssigned = true
        current.pendingInitial = result.initialUserMessage
      }
      if (result.watchPaths) watchPaths.push(...result.watchPaths.filter(isAbsolute))
      if ((source === 'startup' || source === 'resume' || source === 'fork')) {
        const title = result.sessionTitle ?? result.title
        if (title !== undefined) cacheSessionTitle(title)
      }
      if (result.reloadSkills === true) current.reloadSkills = true
    }
    if (watchPaths.length > 0) updateWatchPaths([...new Set(watchPaths)])
    if (additionalContexts.length > 0) {
      hookMessages.push(createAttachmentMessage({
        type: 'hook_additional_context', content: additionalContexts,
        hookName: 'SessionStart', toolUseID: 'SessionStart', hookEvent: 'SessionStart',
      }))
    }
    return hookMessages
  } catch (error) {
    clearSessionStartStateForTesting()
    updateWatchPaths([])
    throw error
  }
}
```

在同一文件末尾加入完整的 `processSetupHooks()`，不得改变其现有 trigger 与聚合行为：

```ts
export async function processSetupHooks(
  trigger: 'init' | 'maintenance',
  { forceSyncExecution }: { forceSyncExecution?: boolean } = {},
): Promise<HookResultMessage[]> {
  if (isBareMode()) return []
  const hookMessages: HookResultMessage[] = []
  const additionalContexts: string[] = []
  if (shouldAllowManagedHooksOnly()) {
    logForDebugging('Skipping plugin hooks - allowManagedHooksOnly is enabled')
  } else {
    try {
      await loadPluginHooks()
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      logForDebugging(
        `Warning: Failed to load plugin hooks. Setup hooks from plugins will not execute. Error: ${errorMessage}`,
        { level: 'warn' },
      )
    }
  }
  for await (const hookResult of executeSetupHooks(
    trigger, undefined, undefined, forceSyncExecution,
  )) {
    if (hookResult.message) hookMessages.push(hookResult.message)
    if (hookResult.additionalContexts && hookResult.additionalContexts.length > 0) {
      additionalContexts.push(...hookResult.additionalContexts)
    }
  }
  if (additionalContexts.length > 0) {
    hookMessages.push(createAttachmentMessage({
      type: 'hook_additional_context',
      content: additionalContexts,
      hookName: 'Setup',
      toolUseID: 'Setup',
      hookEvent: 'Setup',
    }))
  }
  return hookMessages
}
```

- [ ] **Step 6: 将 watcher 全状态改为 owner scoped**

将 `fileChangedWatcher.ts` 完整替换为：

```ts
import chokidar, { type FSWatcher } from 'chokidar'
import { isAbsolute, join } from 'node:path'
import { registerCleanup } from '../cleanupRegistry.js'
import { logForDebugging } from '../debug.js'
import { errorMessage } from '../errors.js'
import {
  executeCwdChangedHooks,
  executeFileChangedHooks,
  type HookOutsideReplResult,
} from '../hooks.js'
import { clearCwdEnvFiles } from '../sessionEnvironment.js'
import {
  getQueryScope,
  runWithQueryScope,
  type SdkQueryScope,
} from '../sdkQueryScope.js'
import { getHooksConfigFromSnapshot } from './hooksConfigSnapshot.js'

type WatchState = {
  watcher: FSWatcher | null
  cwd: string
  dynamicPaths: string[]
  initialized: boolean
  generation: number
  notifier: ((text: string, isError: boolean) => void) | null
}
const states = new Map<SdkQueryScope, WatchState>()
function state(scope: SdkQueryScope, cwd = process.cwd()): WatchState {
  let value = states.get(scope)
  if (!value) {
    value = {
      watcher: null, cwd, dynamicPaths: [], initialized: false,
      generation: 0, notifier: null,
    }
    states.set(scope, value)
  }
  return value
}
function resolvePaths(scope: SdkQueryScope): string[] {
  const current = state(scope)
  const config = getHooksConfigFromSnapshot()
  const staticPaths = (config?.FileChanged ?? []).flatMap(matcher =>
    (matcher.matcher ?? '').split('|').map(v => v.trim()).filter(Boolean)
      .map(name => isAbsolute(name) ? name : join(current.cwd, name)),
  )
  return [...new Set([...staticPaths, ...current.dynamicPaths])].sort()
}
function closeWatcher(current: WatchState): void {
  current.generation++
  if (current.watcher) void current.watcher.close()
  current.watcher = null
}
function startWatching(scope: SdkQueryScope): void {
  const current = state(scope)
  closeWatcher(current)
  const paths = resolvePaths(scope)
  if (!current.initialized || paths.length === 0) return
  const generation = current.generation
  current.watcher = chokidar.watch(paths, {
    persistent: true, ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 200 },
    ignorePermissionErrors: true,
  })
  const onEvent = (path: string, event: 'change'|'add'|'unlink') => {
    if (states.get(scope) !== current || current.generation !== generation) return
    void runWithQueryScope(scope, () => executeFileChangedHooks(path, event))
      .then(({ results, watchPaths, systemMessages }) => {
        if (states.get(scope) !== current || current.generation !== generation) return
        updateWatchPaths(watchPaths, scope)
        for (const text of systemMessages) current.notifier?.(text, false)
        for (const result of results) {
          if (!result.succeeded && result.output) current.notifier?.(result.output, true)
        }
      })
      .catch(error => {
        const text = errorMessage(error)
        logForDebugging(`FileChanged hook failed: ${text}`, { level: 'error' })
        current.notifier?.(text, true)
      })
  }
  current.watcher.on('change', path => onEvent(path, 'change'))
  current.watcher.on('add', path => onEvent(path, 'add'))
  current.watcher.on('unlink', path => onEvent(path, 'unlink'))
}
export function setEnvHookNotifier(cb: ((text: string, isError: boolean) => void) | null): void {
  state(getQueryScope()).notifier = cb
}
export function initializeFileChangedWatcher(cwd: string): void {
  const scope = getQueryScope()
  const current = state(scope, cwd)
  if (current.initialized) return
  current.cwd = cwd
  current.initialized = true
  registerCleanup(async () => disposeFileChangedWatcher(scope))
  startWatching(scope)
}
export function updateWatchPaths(paths: string[], scope = getQueryScope()): void {
  const current = state(scope)
  if (!current.initialized) return
  const next = [...new Set(paths.filter(isAbsolute))].sort()
  if (JSON.stringify(next) === JSON.stringify(current.dynamicPaths)) return
  current.dynamicPaths = next
  startWatching(scope)
}
export async function onCwdChangedForHooks(oldCwd: string, newCwd: string): Promise<void> {
  if (oldCwd === newCwd) return
  const scope = getQueryScope()
  const current = state(scope)
  current.cwd = newCwd
  await clearCwdEnvFiles()
  const fallback = { results: [] as HookOutsideReplResult[], watchPaths: [] as string[], systemMessages: [] as string[] }
  const result = await executeCwdChangedHooks(oldCwd, newCwd).catch(error => {
    current.notifier?.(errorMessage(error), true)
    return fallback
  })
  updateWatchPaths(result.watchPaths, scope)
  for (const text of result.systemMessages) current.notifier?.(text, false)
  for (const item of result.results) {
    if (!item.succeeded && item.output) current.notifier?.(item.output, true)
  }
  startWatching(scope)
}
export async function disposeFileChangedWatcher(scope = getQueryScope()): Promise<void> {
  const current = states.get(scope)
  if (!current) return
  const watcher = current.watcher
  closeWatcher(current)
  await watcher?.close()
  states.delete(scope)
}
export function resetFileChangedWatcherForTesting(): void {
  const current = state(getQueryScope())
  closeWatcher(current)
  current.dynamicPaths = []
  current.initialized = false
  current.notifier = null
}
export function getWatchedPathsForTesting(scope = getQueryScope()): string[] {
  return resolvePaths(scope)
}
```

`disposeFileChangedWatcher()` 保存旧 watcher 引用后再递增 generation 并 await close，旧事件回调不能落到其他 owner。

- [ ] **Step 7: 让 async registry 支持只轮询 SessionStart**

将 `checkForAsyncHookResponses()` 签名与 hook snapshot 改为：

```ts
export async function checkForAsyncHookResponses(
  filter: { hookEvent?: 'SessionStart' } = {},
): Promise<Array<{
  processId: string
  response: SyncHookJSONOutput
  hookName: string
  hookEvent: HookEvent | 'StatusLine' | 'FileSuggestion'
  toolName?: string
  pluginId?: string
  stdout: string
  stderr: string
  exitCode?: number
}>> {
  const responses: Array<{
    processId: string
    response: SyncHookJSONOutput
    hookName: string
    hookEvent: HookEvent | 'StatusLine' | 'FileSuggestion'
    toolName?: string
    pluginId?: string
    stdout: string
    stderr: string
    exitCode?: number
  }> = []
  const ownerHooks = currentOwnerHooks()
  const hooks = Array.from(ownerHooks.values()).filter(
    hook => filter.hookEvent === undefined || hook.hookEvent === filter.hookEvent,
  )
```

保留函数剩余实现不变；无 filter 的既有 `attachments.ts` 行为不变。

- [ ] **Step 8: GREEN、回归与提交**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2SessionStartHooks.test.ts tests/wp2HookOwnerScope.test.ts tests/b1HookEvents.test.ts tests/b1HookTriggers.test.ts && bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 run typecheck`

Expected: exit 0。独立 review 必须确认 watcher 的 watcher、cwd、dynamicPaths、notifier、generation 均按 owner 分区，且没有把 FileChanged 标为 aligned。

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 add src/entrypoints/sdk/coreSchemas.ts src/types/hooks.ts src/utils/hooks.ts src/utils/sdkQueryScope.ts src/utils/sessionStorage.ts src/utils/sessionStart.ts src/utils/hooks/fileChangedWatcher.ts src/utils/hooks/AsyncHookRegistry.ts tests/wp2SessionStartHooks.test.ts
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 commit -m "Scope SessionStart lifecycle state" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

---

### Task 2: classic SDK/print SessionStart 与 armed-once SessionEnd

**Files:**
- Modify: `src/entrypoints/sdk/coreSchemas.ts:847-865`
- Modify: `src/utils/sessionStart.ts`
- Modify: `src/utils/hooks/AsyncHookRegistry.ts:390-427`
- Modify: `src/utils/hooks.ts:179-195,4897-4941`
- Modify: `src/utils/gracefulShutdown.ts:469-480`
- Modify: `src/utils/sdkQuery.ts:476-530,758-1830`
- Modify: `src/cli/structuredIO.ts:156-282`
- Modify: `src/cli/print.ts:701-997,2250-2252,2710,4210,4939-5244`
- Modify: `src/utils/conversationRecovery.ts:456-568`
- Test: `tests/wp2SessionEndHooks.test.ts`
- Test: `tests/integration/sdk/wp2-session-lifecycle.test.ts`

**Interfaces:**
- Consumes: Task 1 的 initial/reload helpers、owner scope，以及 `pollLateSessionStartResponses(): Promise<LateSessionStartPollResult>`；`LateSessionStartPollResult.messages` 追加到显示副本，`initialUserMessage` 只形成一次 late user turn。
- Produces: `UserMessageChannel.prependInternal(message)`、`pushInternal(message)`；`armSessionEndHooks(newLifecycle)`、`runSessionEndHooksOnce(reason, options)`；`reloadSkillsAfterSessionStart(cwd): Promise<Command[]|undefined>`。不并发 `next()`，不复制 prompt。

- [ ] **Step 1: 写 once、独立 signal、retry 和 FIFO 失败测试**

创建 `tests/wp2SessionEndHooks.test.ts`：

```ts
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import type { SDKUserMessage } from '../src/entrypoints/sdk/coreTypes.ts'
Object.assign(globalThis, { MACRO: {
  VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
  VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
} })
const { armSessionEndHooks, runSessionEndHooksOnce } = await import('../src/utils/sessionStart.ts')
const { UserMessageChannel } = await import('../src/utils/sdkQuery.ts')
const { clearRegisteredHooks, registerHookCallbacks } = await import('../src/bootstrap/state.ts')

beforeEach(() => clearRegisteredHooks())
afterEach(() => {
  clearRegisteredHooks()
  delete process.env.CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS
})
function user(text: string): SDKUserMessage {
  return {
    type: 'user', message: { role: 'user', content: text },
    parent_tool_use_id: null, session_id: '', uuid: randomUUID(),
  }
}

describe('WP2-B SessionEnd lease and channel', () => {
  test('unarmed does not fire; armed and retry share one Promise', async () => {
    let calls = 0
    registerHookCallbacks({ SessionEnd: [{ hooks: [{
      type: 'callback', callback: async () => { calls++; return {} },
    }] }] })
    await runSessionEndHooksOnce('other')
    expect(calls).toBe(0)
    armSessionEndHooks(true)
    const first = runSessionEndHooksOnce('other')
    const retry = runSessionEndHooksOnce('other')
    expect(first).toBe(retry)
    await Promise.all([first, retry])
    expect(calls).toBe(1)
  })

  test('aborted turn signal is not cleanup signal and total budget is bounded', async () => {
    process.env.CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS = '40'
    const turn = new AbortController()
    turn.abort('turn-aborted')
    let cleanupSignal: AbortSignal | undefined
    registerHookCallbacks({ SessionEnd: [{ hooks: [{
      type: 'callback', callback: async (_input, _id, signal) => {
        cleanupSignal = signal
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 5_000)
          signal?.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
        })
        return {}
      },
    }] }] })
    armSessionEndHooks(true)
    const started = Date.now()
    await runSessionEndHooksOnce('other', { signal: turn.signal })
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(cleanupSignal).toBeDefined()
    expect(cleanupSignal).not.toBe(turn.signal)
  })

  test('initial precedes explicit, late is independent and explicit object is not copied', async () => {
    const channel = new UserMessageChannel()
    const explicit = user('EXPLICIT')
    channel.push(explicit)
    channel.close()
    channel.prependInternal(user('INITIAL'))
    const iterator = channel.iterate()
    expect((await iterator.next()).value.message.content).toBe('INITIAL')
    expect((await iterator.next()).value).toBe(explicit)
    channel.retainInternal()
    const pendingLate = iterator.next()
    const late = user('LATE')
    channel.pushInternal(late)
    expect((await pendingLate).value).toBe(late)
    channel.sealInternal()
    expect((await iterator.next()).done).toBe(true)
    expect(explicit.message.content).toBe('EXPLICIT')
  })
})
```

- [ ] **Step 2: 运行 RED**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2SessionEndHooks.test.ts`

Expected: exit 1；arm、独立 cleanup signal 和内部 queue 尚不存在。

- [ ] **Step 3: 实现 reason、budget 与 once lease**

将 `EXIT_REASONS` 替换为：

```ts
export const EXIT_REASONS = ['clear', 'resume', 'logout', 'prompt_input_exit', 'other'] as const
```

将 `getSessionEndHookTimeoutMs()` 替换为：

```ts
const SESSION_END_HOOK_TIMEOUT_MS_DEFAULT = 1500
const SESSION_END_HOOK_TIMEOUT_MS_MAX = 60_000
export function getSessionEndHookTimeoutMs(
  extraHookTimeoutsSeconds: readonly (number | undefined)[] = [],
): number {
  const configured = (getHooksConfigFromSnapshot()?.SessionEnd ?? [])
    .flatMap(matcher => matcher.hooks.map(hook => hook.timeout))
  const raised = Math.max(
    SESSION_END_HOOK_TIMEOUT_MS_DEFAULT,
    ...[...configured, ...extraHookTimeoutsSeconds]
      .filter((value): value is number => typeof value === 'number' && value > 0)
      .map(seconds => seconds * 1000),
  )
  const raw = process.env.CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS
  const override = raw ? Number.parseInt(raw, 10) : NaN
  return Math.min(SESSION_END_HOOK_TIMEOUT_MS_MAX,
    Number.isFinite(override) && override > 0 ? override : raised)
}
```

在 `sessionStart.ts` 增加以下导出，并在 `processSessionStartHooks()` 成功 return 前调用 `armSessionEndHooks(source !== 'compact')`：

```ts
import type { AppState } from '../state/AppState.js'
import type { ExitReason } from '../entrypoints/agentSdkTypes.js'
import { executeSessionEndHooks, getSessionEndHookTimeoutMs } from './hooks.js'

type SessionEndLease = { armed: boolean; completed: boolean; promise?: Promise<void> }
const endLeaseKey = Symbol('session-end-lease')
function endLease(): SessionEndLease {
  return getScopedStore(endLeaseKey, () => ({ armed: false, completed: false }))
}
export function armSessionEndHooks(newLifecycle: boolean): void {
  const lease = endLease()
  if (newLifecycle && lease.completed) {
    lease.promise = undefined
    lease.completed = false
  }
  lease.armed = true
}
export function runSessionEndHooksOnce(
  reason: ExitReason,
  options: {
    getAppState?: () => AppState
    setAppState?: (updater: (prev: AppState) => AppState) => void
    signal?: AbortSignal
    extraHookTimeoutsSeconds?: readonly (number | undefined)[]
  } = {},
): Promise<void> {
  const lease = endLease()
  if (lease.promise) return lease.promise
  if (!lease.armed) return Promise.resolve()
  lease.armed = false
  lease.promise = (async () => {
    const controller = new AbortController()
    const budgetMs = getSessionEndHookTimeoutMs(options.extraHookTimeoutsSeconds ?? [])
    const timer = setTimeout(() => controller.abort('session-end-budget'), budgetMs)
    try {
      await executeSessionEndHooks(reason, {
        getAppState: options.getAppState,
        setAppState: options.setAppState,
        signal: controller.signal,
        timeoutMs: budgetMs,
      })
    } catch (error) {
      logForDebugging(`SessionEnd cleanup failed: ${String(error).slice(0, 160)}`, { level: 'error' })
    } finally {
      clearTimeout(timer)
      lease.completed = true
    }
  })()
  return lease.promise
}
```

`options.signal` 仅用于说明调用方 turn 已 abort，故意不传给 executor。将 graceful shutdown 的 SessionEnd 块替换为：

```ts
try {
  const { runSessionEndHooksOnce } = await import('./sessionStart.js')
  await runSessionEndHooksOnce(reason, options)
} catch {
  // Preserve the primary shutdown result.
}
```

- [ ] **Step 4: 实现真实 channel prepend/queue**

将 `UserMessageChannel` 完整替换为：

```ts
export class UserMessageChannel {
  private queue: SDKUserMessage[] = []
  private closed = false
  private started = false
  private internalOpen = false
  private error: unknown
  private waiters: Array<{ resolve(): void; reject(error: unknown): void }> = []

  push(message: SDKUserMessage): void {
    if (this.closed) throw new Error('Cannot stream input after the query closes')
    this.queue.push(message)
    this.notify()
  }
  prependInternal(message: SDKUserMessage): void {
    if (this.started) this.queue.push(message)
    else this.queue.unshift(message)
    this.notify()
  }
  pushInternal(message: SDKUserMessage): void {
    this.queue.push(message)
    this.notify()
  }
  retainInternal(): void { this.internalOpen = true }
  sealInternal(): void { this.internalOpen = false; this.notify() }
  close(): void { this.closed = true; this.notify() }
  fail(error: unknown): void { this.error = error; this.closed = true; this.sealInternal() }
  isClosedAndDrained(): boolean { return this.closed && !this.internalOpen && this.queue.length === 0 }
  private notify(): void {
    for (const waiter of this.waiters.splice(0)) {
      if (this.error !== undefined) waiter.reject(this.error)
      else waiter.resolve()
    }
  }
  async *iterate(): AsyncGenerator<SDKUserMessage, void> {
    while (true) {
      const message = this.queue.shift()
      if (message) {
        this.started = true
        yield message
        continue
      }
      if (this.closed && !this.internalOpen) {
        if (this.error !== undefined) throw this.error
        return
      }
      await new Promise<void>((resolve, reject) => this.waiters.push({ resolve, reject }))
    }
  }
}
```

- [ ] **Step 5: SDK 在 commands/tools 前启动并接 late/reload**

在 `sessionStart.ts` 增加：

```ts
import type { Command } from '../types/command.js'
export async function reloadSkillsAfterSessionStart(cwd: string): Promise<Command[] | undefined> {
  if (!takeSessionStartReloadSkills()) return undefined
  const { clearCommandsCache, getCommands } = await import('../commands.js')
  clearCommandsCache()
  return getCommands(cwd)
}
```

在 `sdkQuery.ts` 增加精确 imports；`getCurrentSessionTitle` 加入现有 `sessionStorage.js` 的命名 import 列表，不另建重复 import：

```ts
import { hasPendingSessionStartHooks } from './hooks/AsyncHookRegistry.js'
import { initializeFileChangedWatcher } from './hooks/fileChangedWatcher.js'
import {
  pollLateSessionStartResponses,
  processSessionStartHooks,
  reloadSkillsAfterSessionStart,
  runSessionEndHooksOnce,
  takeInitialUserMessage,
} from './sessionStart.js'
```

在 `sdkQuery.ts` permissions 完成后、`toScopedConfigs()` 前插入：

```ts
const resumedMessages = (await resolvedInitialMessages) ?? []
const sessionStartSource = options.continue || options.resume
  ? (options.forkSession ? 'fork' : 'resume')
  : 'startup'
initializeFileChangedWatcher(cwd)
const sessionStartMessages = await processSessionStartHooks(sessionStartSource, {
  sessionId: ownerSessionId,
  agentType: options.agent,
  model: options.model ?? getMainLoopModel(),
  sessionTitle: getCurrentSessionTitle(ownerSessionId),
  resumedMessages,
})
const initial = takeInitialUserMessage()
if (initial) {
  channel.prependInternal({
    type: 'user', message: { role: 'user', content: initial },
    parent_tool_use_id: null, session_id: ownerSessionId, uuid: randomUUID(),
  })
}
const reloadedCommands = await reloadSkillsAfterSessionStart(cwd)
const mutableMessages = [...resumedMessages, ...sessionStartMessages]
```

将 commands 构造改为 `const commands = [...(reloadedCommands ?? await getCommands(cwd)), ...appState.mcp.commands]`，setup return 的 `mutableMessages` 改为上述变量。`resolveThinkingConfig()` 保持在 SessionStart 后。

将 turn 末尾调用改为 `await finalizePendingAsyncHooks({ excludeHookEvent: 'SessionStart' })`，query 最终 cleanup 仍无参数全量 finalize。将 registry finalize 签名与 hooks snapshot/owner 删除逻辑改为：

```ts
export async function finalizePendingAsyncHooks(
  filter: { excludeHookEvent?: 'SessionStart' } = {},
): Promise<void> {
  const ownerId = getQueryScopeCacheKey()
  const ownerHooks = currentOwnerHooks()
  const hooks = Array.from(ownerHooks.values()).filter(
    hook => hook.hookEvent !== filter.excludeHookEvent,
  )
  const settled = await Promise.allSettled(
    hooks.map(async hook => {
      if (hook.shellCommand?.status === 'completed') {
        const finalization = hook.finalization
        const result = await withFinalizeIoGrace(hook.shellCommand.result)
        const exitCode = result === FINALIZE_IO_TIMEOUT ? 1 : result.code
        if (finalization) await finalization
        else await finalizeHook(hook, exitCode, exitCode === 0 ? 'success' : 'error')
      } else {
        if (hook.shellCommand && hook.shellCommand.status !== 'killed') hook.shellCommand.kill()
        await finalizeHook(hook, 1, 'cancelled')
      }
      if (ownerHooks.get(hook.processId) === hook) ownerHooks.delete(hook.processId)
    }),
  )
  if (ownerHooks.size === 0) pendingHooks.delete(ownerId)
  const errors = settled.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
  if (errors.length > 0) throw new AggregateError(errors, 'Failed to finalize async hooks')
}
```

这样 SessionStart async 在显式 turn 结束后仍可于自身 asyncTimeout 前交付 late initial；其他事件保留 WP2-A 的 turn 边界。新增：

```ts
export function hasPendingSessionStartHooks(): boolean {
  return getPendingAsyncHooks().some(hook => hook.hookEvent === 'SessionStart')
}
```

在 `run()` 得到 setup 后安装唯一 late poll：

```ts
channel.retainInternal()
let latePollInFlight: Promise<void> | undefined
const pollLate = () => {
  if (latePollInFlight || cleanupRequested) return
  latePollInFlight = parentScope!.withParentForCleanup(async () => {
    const late = await pollLateSessionStartResponses()
    setup.mutableMessages?.push(...late.messages)
    if (late.initialUserMessage) {
      channel.pushInternal({
        type: 'user', message: { role: 'user', content: late.initialUserMessage },
        parent_tool_use_id: null, session_id: sdkSessionId ?? '', uuid: randomUUID(),
      })
    }
    if (!hasPendingSessionStartHooks()) channel.sealInternal()
  }).catch(error => debug(`late-session-start:${String(error)}`))
    .finally(() => { latePollInFlight = undefined })
}
const latePollTimer = setInterval(pollLate, 50)
```

在 `run()` finally 首行依次执行 `clearInterval(latePollTimer)`、`channel.sealInternal()`、`await latePollInFlight`；`cleanupOwnedSnapshot()` 首行也调用 `channel.sealInternal()`，保证 close/abort 不等待迟到的 async。在 `cleanupOwnedSnapshot()` 的 `waitForControls()` 后、其他 cleanup 前插入：

```ts
await runSessionEndHooksOnce('other', {
  getAppState: () => (setup?.appState ?? setupAppState)!,
  setAppState: updater => {
    const target = setup?.appState ?? setupAppState
    if (target) Object.assign(target, updater(target))
  },
  extraHookTimeoutsSeconds: (options.hooks?.SessionEnd ?? []).map(matcher => matcher.timeout),
})
```

- [ ] **Step 6: print Setup/initial/late、result barrier 与 resume/fork**

将 `src/cli/print.ts:701-703` 的 Setup 调用精确替换为以下保存语句；不得再丢弃 `processSetupHooks()` 返回值：

```ts
const setupMessages = options.setupTrigger
  ? await processSetupHooks(options.setupTrigger)
  : []
```

将 initial 消费和无输入守卫改为：

```ts
const hookInitialUserMessage = takeInitialUserMessage()
if (hookInitialUserMessage !== undefined) structuredIO.prependUserMessage(hookInitialUserMessage)
const hasSessionStartInitial = hookInitialUserMessage !== undefined
```

```ts
if (!inputPrompt && !hasSessionStartInitial && !hasValidResumeSessionId && !isUsingSdkUrl) {
  process.stderr.write('Error: Input must be provided either through stdin or as a prompt argument when using --print\n')
  gracefulShutdownSync(1)
  return
}
```

在 `runHeadless()` 前增加独立 wrapper，再按下方精确代码替换 for-await 的 iterable 与首行；循环体不属于本编辑块：

```ts
async function* withLatePrintInitial(
  source: AsyncIterable<StdoutMessage>,
  structuredIO: StructuredIO,
  messages: Message[],
): AsyncGenerator<StdoutMessage, void> {
  let inFlight: Promise<void> | undefined
  const poll = () => {
    if (inFlight) return
    inFlight = pollLateSessionStartResponses().then(late => {
      messages.push(...late.messages)
      if (late.initialUserMessage) structuredIO.prependUserMessage(late.initialUserMessage)
      if (!hasPendingSessionStartHooks()) structuredIO.releaseSessionStart()
    }).catch(() => {}).finally(() => { inFlight = undefined })
  }
  const timer = setInterval(poll, 50)
  try { yield* source } finally {
    clearInterval(timer)
    structuredIO.releaseSessionStart()
    await inFlight
  }
}
```

将 `src/cli/print.ts:2250-2252` 每个 terminal result 前的 async barrier 精确改为排除 SessionStart，避免首轮 result 杀掉尚未交付的 late initial：

```ts
if (message.type === 'result') {
  // SessionStart survives the turn barrier; all other async hooks retain it.
  await finalizePendingAsyncHooks({ excludeHookEvent: 'SessionStart' })
```

仅 `src/cli/print.ts:2710` 与 `:4210` 的最终关闭路径继续调用无参数 `finalizePendingAsyncHooks()`，全量 finalize 所有剩余 async hooks；不得把这两个最终关闭调用也加上 exclude。

在 `StructuredIO` 增加 SessionStart hold，使 raw input 已 closed 时仍等待 async initial：

```ts
private sessionStartOpen = false
private sessionStartWaiters: Array<() => void> = []
retainSessionStart(): void { this.sessionStartOpen = true }
releaseSessionStart(): void {
  this.sessionStartOpen = false
  for (const resolve of this.sessionStartWaiters.splice(0)) resolve()
}
```

`prependUserMessage()` 末尾同时 resolve 全部 `sessionStartWaiters`。将 `read()` 末尾 `this.inputClosed = true` 前插入：

```ts
while (this.sessionStartOpen) {
  await new Promise<void>(resolve => this.sessionStartWaiters.push(resolve))
  yield* splitAndProcess()
}
```

`runHeadless()` 完成 initial consume 后无条件调用 `structuredIO.retainSessionStart()`，wrapper 的 poll 在 `hasPendingSessionStartHooks()` 为 false 时调用 `structuredIO.releaseSessionStart()`，wrapper finally 也 release。print import 同一 registry helper。

在 `runHeadlessStreaming()` 调用前创建且只创建一个 `displayMessages` 数组，把 Setup 消息放在 resume/startup 初始消息之前；同一个数组实参必须同时传给 `runHeadlessStreaming()` 和 late wrapper，使 late attachment 也进入真实显示副本。for-await 开头精确写成：

```ts
const displayMessages = [...setupMessages, ...initialMessages]
for await (const message of withLatePrintInitial(
  runHeadlessStreaming(
    structuredIO, appState.mcp.clients, [...commands, ...appState.mcp.commands],
    filteredTools, displayMessages, canUseTool, sdkMcpConfigs,
    getAppState, setAppState, agents, options, turnInterruptionState,
  ),
  structuredIO,
  displayMessages,
)) {
```

在 `src/utils/conversationRecovery.ts` 增加现有模型模块的 import：

```ts
import { getMainLoopModel } from './model/model.js'
```

将 `loadConversationForResume()` 第三参数改为 `options: { forkSession?: boolean } = {}`，其 SessionStart 调用改为：

```ts
const hookMessages = await processSessionStartHooks(
  options.forkSession ? 'fork' : 'resume',
  { sessionId, model: getMainLoopModel(), resumedMessages: messages },
)
```

print 两个调用传 `{ forkSession: options.forkSession === true }`；main 的 resume/fork 调用传 `{ forkSession: !!options.forkSession }`，其余 interactive 调用传 `{}`。SDK 与 print 的 resume/fork 因此始终向纯函数提供有效 model，Task 2 与 Task 6 对四个 cache 字段的存在性断言不得放宽。

- [ ] **Step 7: 写真实 dist SDK 消费者测试**

创建 `tests/integration/sdk/wp2-session-lifecycle.test.ts`：

```ts
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Options } from '../../../src/entrypoints/sdk/runtimeTypes.ts'
import type { SDKMessage, SDKResultSuccess } from '../../../src/entrypoints/sdk/coreTypes.ts'
import { createSdkHarness, type SdkHarness } from '../support/sdk.ts'
import { createResponseGate } from '../support/mock-anthropic.ts'

let harness: SdkHarness | undefined
afterEach(async () => { await harness?.cleanup(); harness = undefined })
function base(h: SdkHarness): Options {
  return {
    ...h.baseOptions, env: { ...h.baseOptions.env, CLAUDE_CODE_MAX_RETRIES: '0' },
    tools: [], includeHookEvents: true,
  }
}
function requests(h: SdkHarness) {
  return h.mock.requests.filter(request => request.path === '/v1/messages')
}
function lastUser(request: { body: Record<string, unknown> | null }): string {
  const messages = request.body?.messages as Array<{ content: unknown }>
  return JSON.stringify(messages.at(-1)?.content)
}
function success(messages: SDKMessage[]): SDKResultSuccess {
  const result = messages.findLast(message => message.type === 'result')
  if (!result || result.type !== 'result' || result.subtype !== 'success') throw new Error('No success result')
  return result
}

describe('WP2-B dist SDK lifecycle', () => {
  test('initial→explicit two turns and A/B owner values stay isolated', async () => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.setRouter(request => {
      const body = JSON.stringify(request.body)
      const label = body.includes('EXPLICIT_A') || body.includes('INITIAL_A') ? 'A' : 'B'
      const initial = body.includes(`INITIAL_${label}`) && !body.includes(`EXPLICIT_${label}`)
      return { type: 'text', text: `${label}_${initial ? 'INITIAL' : 'EXPLICIT'}_RESPONSE` }
    })
    const inputs: Record<string, unknown>[] = []
    const make = (label: 'A'|'B') => h.track(h.sdk.query({
      prompt: `EXPLICIT_${label}`,
      options: {
        ...base(h), persistSession: false,
        hooks: { SessionStart: [{ hooks: [async input => {
          inputs.push(input as unknown as Record<string, unknown>)
          return { hookSpecificOutput: {
            hookEventName: 'SessionStart', initialUserMessage: `INITIAL_${label}`,
            additionalContext: `CONTEXT_${label}`, sessionTitle: `TITLE_${label}`,
            reloadSkills: true, watchPaths: [h.sandbox.project, 'relative-is-invalid'],
          } },
        }] }] },
      },
    }))
    const [a, b] = await Promise.all([h.collect(make('A')), h.collect(make('B'))])
    expect(a.error).toBeUndefined()
    expect(b.error).toBeUndefined()
    expect(success(a.messages).result).toBe('A_EXPLICIT_RESPONSE')
    expect(success(b.messages).result).toBe('B_EXPLICIT_RESPONSE')
    expect(requests(h)).toHaveLength(4)
    const aRequests = requests(h).filter(request => JSON.stringify(request.body).includes('_A'))
    const bRequests = requests(h).filter(request => JSON.stringify(request.body).includes('_B'))
    expect(aRequests.map(lastUser)).toEqual([
      expect.stringContaining('INITIAL_A'), expect.stringContaining('EXPLICIT_A'),
    ])
    expect(bRequests.map(lastUser)).toEqual([
      expect.stringContaining('INITIAL_B'), expect.stringContaining('EXPLICIT_B'),
    ])
    expect(JSON.stringify(aRequests[0]!.body)).toContain('CONTEXT_A')
    expect(JSON.stringify(aRequests[0]!.body)).not.toContain('CONTEXT_B')
    expect(JSON.stringify(inputs)).toContain('"source":"startup"')
  }, 30_000)

  test('reloadSkills is consumed before supportedCommands and tools are built', async () => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.enqueue({ type: 'text', text: 'RELOAD_DONE' })
    const query = h.track(h.sdk.query({
      prompt: 'RELOAD', options: {
        ...base(h), persistSession: false,
        hooks: { SessionStart: [{ hooks: [async () => {
          const directory = join(h.sandbox.project, '.claude', 'skills', 'reloaded-skill')
          await mkdir(directory, { recursive: true })
          await writeFile(join(directory, 'SKILL.md'), '---\nname: reloaded-skill\ndescription: Reload evidence\n---\nReload body\n')
          return { hookSpecificOutput: {
            hookEventName: 'SessionStart', reloadSkills: true,
            sessionTitle: 'RELOAD_TITLE', watchPaths: [h.sandbox.project],
          } }
        }] }] },
      },
    }))
    await query.next()
    const commands = await query.supportedCommands()
    expect(commands.map(command => command.name)).toContain('reloaded-skill')
    await query.return(undefined)
  }, 30_000)

  test('late initial is a later independent turn and never duplicates explicit', async () => {
    harness = await createSdkHarness({ projectSettings: { hooks: { SessionStart: [{ hooks: [{
      type: 'command',
      command: `cat >/dev/null; printf '{"async":true,"asyncTimeout":10000}\\n'; while [ ! -f late-release ]; do sleep 0.02; done; printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","initialUserMessage":"LATE_INITIAL"}}\\n'`,
    }] }] } })
    const h = harness
    const gate = createResponseGate()
    h.mock.setRouter(request => lastUser(request).includes('LATE_INITIAL')
      ? { type: 'text', text: 'LATE_RESPONSE' }
      : { type: 'text', text: 'EXPLICIT_RESPONSE', gate })
    const query = h.track(h.sdk.query({ prompt: 'EXPLICIT_ONLY_ONCE', options: { ...base(h), persistSession: false } }))
    const pending = h.collect(query, 20_000)
    await h.waitFor(() => requests(h).length === 1, 5_000)
    gate.release()
    await Bun.sleep(100)
    await writeFile(join(h.sandbox.project, 'late-release'), 'release')
    await h.waitFor(() => requests(h).length === 2, 8_000)
    const result = await pending
    expect(result.error).toBeUndefined()
    expect(requests(h).map(lastUser)).toEqual([
      expect.stringContaining('EXPLICIT_ONLY_ONCE'), expect.stringContaining('LATE_INITIAL'),
    ])
    expect(success(result.messages).result).toBe('LATE_RESPONSE')
  }, 30_000)

  test.each(['normal', 'return', 'close', 'abort'] as const)('SessionEnd %s fires once across cleanup retry', async mode => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.enqueue({ type: 'text', text: `DONE_${mode}` })
    let starts = 0
    let ends = 0
    const abortController = new AbortController()
    const query = h.track(h.sdk.query({
      prompt: `PROMPT_${mode}`,
      options: {
        ...base(h), abortController, persistSession: false,
        hooks: {
          SessionStart: [{ hooks: [async () => { starts++; return {} }] }],
          SessionEnd: [{ hooks: [async () => { ends++; return {} }] }],
        },
      },
    }))
    if (mode === 'normal') await h.collect(query)
    else if (mode === 'return') { await query.next(); await query.return(undefined) }
    else if (mode === 'close') { await query.next(); await query.close('test-close') }
    else { await query.next(); abortController.abort('test-abort'); await query.return(undefined).catch(() => {}) }
    await query.return(undefined).catch(() => {})
    expect(starts).toBe(1)
    expect(ends).toBe(1)
  }, 30_000)

  test('closing A runs only A SessionEnd while B remains armed', async () => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.enqueue(
      { type: 'text', text: 'OWNER_A' },
      { type: 'text', text: 'OWNER_B' },
    )
    const ends = { A: 0, B: 0 }
    const make = (label: 'A'|'B') => h.track(h.sdk.query({
      prompt: `OWNER_${label}`, options: {
        ...base(h), persistSession: false,
        hooks: {
          SessionStart: [{ hooks: [async () => ({ hookSpecificOutput: {
            hookEventName: 'SessionStart', initialUserMessage: `INITIAL_${label}`,
          } })] }],
          SessionEnd: [{ hooks: [async () => { ends[label]++; return {} }] }],
        },
      },
    }))
    const a = make('A')
    const b = make('B')
    await Promise.all([a.next(), b.next()])
    await a.close('close-A')
    expect(ends).toEqual({ A: 1, B: 0 })
    await b.close('close-B')
    expect(ends).toEqual({ A: 1, B: 1 })
  }, 30_000)

  test('initialization before/after start and interrupt have distinct end semantics', async () => {
    harness = await createSdkHarness()
    const h = harness
    let ends = 0
    const hooks = { SessionEnd: [{ hooks: [async () => { ends++; return {} }] }] } as Options['hooks']
    const before = h.sdk.query({
      prompt: 'NO_START', options: { ...base(h), resume: randomUUID(), hooks, persistSession: false },
    })
    expect((await h.collect(before)).error).toBeInstanceOf(Error)
    expect(ends).toBe(0)
    const after = h.track(h.sdk.query({
      prompt: 'AFTER_START', options: {
        ...base(h), hooks, persistSession: false,
        thinkingConfig: { type: 'enabled' } as Options['thinkingConfig'],
      },
    }))
    expect((await h.collect(after)).error).toBeInstanceOf(Error)
    expect(ends).toBe(1)
    const gate = createResponseGate()
    h.mock.enqueue({ type: 'text', text: 'INTERRUPTED', gate })
    const interrupted = h.track(h.sdk.query({ prompt: 'INTERRUPT', options: { ...base(h), hooks, persistSession: false } }))
    const pending = h.collect(interrupted)
    await h.waitFor(() => requests(h).length === 1)
    await interrupted.interrupt()
    expect(ends).toBe(1)
    gate.release()
    await pending
    await interrupted.close('finish')
    expect(ends).toBe(2)
  }, 30_000)

  test('resume and fork derive source and all four cache fields from transcript', async () => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.enqueue(
      { type: 'text', text: 'SEED_ORIGINAL' },
      { type: 'text', text: 'RESUME_DONE' },
      { type: 'text', text: 'FORK_DONE' },
    )
    const seed = h.track(h.sdk.query({ prompt: 'SEED', options: { ...base(h), persistSession: true } }))
    const seeded = await h.collect(seed)
    expect(seeded.error).toBeUndefined()
    const sessionId = success(seeded.messages).session_id
    const inputs: Record<string, unknown>[] = []
    const hooks: Options['hooks'] = { SessionStart: [{ hooks: [async input => {
      inputs.push(input as unknown as Record<string, unknown>)
      return {}
    }] }] }
    const resumed = h.track(h.sdk.query({
      prompt: 'RESUME', options: { ...base(h), persistSession: true, resume: sessionId, hooks },
    }))
    expect((await h.collect(resumed)).error).toBeUndefined()
    const forked = h.track(h.sdk.query({
      prompt: 'FORK', options: { ...base(h), persistSession: true, resume: sessionId, forkSession: true, hooks },
    }))
    expect((await h.collect(forked)).error).toBeUndefined()
    expect(inputs.map(input => input.source)).toEqual(['resume', 'fork'])
    for (const input of inputs) {
      expect(input.seconds_since_last_response).toEqual(expect.any(Number))
      expect(input.context_tokens).toEqual(expect.any(Number))
      expect(input.prompt_cache_likely_expired).toEqual(expect.any(Boolean))
      expect(input.estimated_cache_write_usd).toEqual(expect.any(Number))
    }
  }, 30_000)
})
```

- [ ] **Step 8: 运行真实 RED→GREEN 和回归**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 run build && bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2SessionEndHooks.test.ts tests/integration/sdk/wp2-session-lifecycle.test.ts tests/wp2SessionStartHooks.test.ts tests/integration/sdk/query-lifecycle.test.ts tests/integration/sdk/wp2-hooks-core.test.ts tests/wp2SdkAsyncInitializationFailure.test.ts && bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 run typecheck`

Expected: 修改前 SDK 无 SessionStart/End、initial-only 失败、late 不形成 turn；实现后全部 exit 0。独立 review 额外核对 init-only 顺序、print result 后 end marker、late 不插队、interrupt/cleanup retry。

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 add src/entrypoints/sdk/coreSchemas.ts src/utils/sessionStart.ts src/utils/hooks.ts src/utils/hooks/AsyncHookRegistry.ts src/utils/gracefulShutdown.ts src/utils/sdkQuery.ts src/cli/structuredIO.ts src/cli/print.ts src/utils/conversationRecovery.ts src/main.tsx tests/wp2SessionEndHooks.test.ts tests/integration/sdk/wp2-session-lifecycle.test.ts
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 commit -m "Wire SDK and print session lifecycle hooks" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 3: Setup 与 PreCompact/PostCompact 真实消费

**Files:**
- Modify: `src/utils/hooks.ts:3249-3259,3514-3522,3701-3732,3828-3868,4761-4825`
- Modify: `src/services/compact/compact.ts:387-431,779-841`
- Modify: `src/services/compact/autoCompact.ts:311-349`
- Modify: `src/services/compact/reactiveCompact.ts:102-132`
- Modify: `src/commands/compact/compact.ts:139-180`
- Test: `tests/wp2CompactNotificationHooks.test.ts`

**Interfaces:**
- Consumes: `executeHooksOutsideREPL()` 的 `blocked` 与新增 `blockingReason?: string`。
- Produces: `PreCompactHookResult = {newCustomInstructions?:string; userDisplayMessage?:string; blockedBy?:string}`；`PreCompactBlockedError.blockedBy`。manual 抛错显示原因，proactive 返回 `wasCompacted:false` 且原消息不变，reactive 返回 null 让原 context-limit 错误继续。

- [ ] **Step 1: 写 Setup、blockedBy、10k 和 Post summary 失败测试**

创建 `tests/wp2CompactNotificationHooks.test.ts`：

```ts
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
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
  processSetupHooks,
  armSessionEndHooks,
  runSessionEndHooksOnce,
} = await import('../src/utils/sessionStart.ts')
const { autoCompactIfNeeded } = await import('../src/services/compact/autoCompact.ts')
const { compactConversation } = await import('../src/services/compact/compact.ts')
const { initReactiveCompact, tryReactiveCompact } = await import('../src/services/compact/reactiveCompact.ts')
const { createUserMessage } = await import('../src/utils/messages.ts')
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
      PreCompact: [{ hooks: [{ type: 'callback', callback: async () => ({ decision: 'block', reason: 'STOP_COMPACT' }) }] },
      PostCompact: [{ hooks: [{ type: 'callback', callback: async () => { postCalls++; return {} } }] },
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
    await expect(compactConversation(messages, context, cache, false, undefined, false))
      .rejects.toBeInstanceOf(PreCompactBlockedError)
    process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = '0.01'
    try {
      const proactive = await autoCompactIfNeeded(messages, context, cache, undefined, {
        compacted: false, turnCounter: 0, turnId: 'turn', consecutiveFailures: 0,
      })
      expect(proactive.wasCompacted).toBe(false)
      expect(proactive.compactionResult).toBeUndefined()
    } finally { delete process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE }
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
  })
})
```

此 helper 测试只证明 Setup 聚合；真实 print 消费由 Task 2 Step 6 的 `setupMessages` 与共享 `displayMessages` 接线，Task 6 的 init/maintenance 真实 `/v1/messages` 请求必须继续断言 `SETUP_CONTEXT`，普通 print 不执行 Setup 的负例也保留。

- [ ] **Step 2: 运行 RED**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2CompactNotificationHooks.test.ts`

Expected: exit 1；`blockedBy` 缺失，blocked stdout 被误并入 instructions，10k cap 不存在。

- [ ] **Step 3: 传播 blockingReason 并实现 PreCompact 聚合**

在 `HookOutsideReplResult` 增加：

```ts
blockingReason?: string
```

callback 在 `const blocked = ...` 后加入并放入返回对象：

```ts
const blockingReason = blocked && isSyncHookJSONOutput(json)
  ? json.reason || json.systemMessage || 'Blocked by hook'
  : undefined
```

```ts
return { command: 'callback', succeeded: true, output, blocked, blockingReason }
```

HTTP 与 command 分支分别在计算 `blocked` 后加入：

```ts
const blockingReason = blocked
  ? (httpJson && isSyncHookJSONOutput(httpJson) ? httpJson.reason : undefined) || output || 'Blocked by hook'
  : undefined
```

command 分支使用 `json` 而非 `httpJson`，并把 exit 2 的 output 改为 stdout 优先：

```ts
const blockingReason = blocked
  ? (json && isSyncHookJSONOutput(json) ? json.reason : undefined) || result.stdout || result.stderr || 'Blocked by hook'
  : undefined
const output = result.status === 0 || result.status === 2
  ? result.stdout || result.stderr || ''
  : result.stderr || ''
```

两个返回对象均带 `blockingReason`。将 `executePreCompactHooks()` 完整替换为：

```ts
const PRE_COMPACT_STDOUT_LIMIT = 10_000
const PRE_COMPACT_TRUNCATED = '\n[truncated to 10000 characters]'
function preCompactOutput(output: string): string {
  return output.length <= PRE_COMPACT_STDOUT_LIMIT
    ? output
    : output.slice(0, PRE_COMPACT_STDOUT_LIMIT) + PRE_COMPACT_TRUNCATED
}
export type PreCompactHookResult = {
  newCustomInstructions?: string
  userDisplayMessage?: string
  blockedBy?: string
}
export class PreCompactBlockedError extends Error {
  constructor(readonly blockedBy: string, readonly userDisplayMessage?: string) {
    super(`Compaction blocked by PreCompact hook: ${blockedBy}`)
    this.name = 'PreCompactBlockedError'
  }
}
export async function executePreCompactHooks(
  compactData: { trigger: 'manual'|'auto'; customInstructions: string|null },
  signal?: AbortSignal,
  timeoutMs: number = TOOL_HOOK_EXECUTION_TIMEOUT_MS,
): Promise<PreCompactHookResult> {
  const hookInput: PreCompactHookInput = {
    ...createBaseHookInput(undefined),
    hook_event_name: 'PreCompact',
    trigger: compactData.trigger,
    custom_instructions: compactData.customInstructions,
  }
  const results = await executeHooksOutsideREPL({
    hookInput, matchQuery: compactData.trigger, signal, timeoutMs,
  })
  const successfulOutputs = results
    .filter(result => result.succeeded && !result.blocked && result.output.trim())
    .map(result => preCompactOutput(result.output.trim()))
  const displayMessages = results.map(result => {
    const output = result.output.trim()
    if (result.blocked) return `PreCompact [${result.command}] blocked: ${result.blockingReason ?? output}`
    if (!result.succeeded) return `PreCompact [${result.command}] failed${output ? `: ${output}` : ''}`
    return `PreCompact [${result.command}] completed successfully${output ? `: ${output}` : ''}`
  })
  const blockedBy = results.find(result => result.blocked)?.blockingReason
    ?? results.find(result => result.blocked)?.output
  return {
    ...(successfulOutputs.length ? { newCustomInstructions: successfulOutputs.join('\n\n') } : {}),
    ...(displayMessages.length ? { userDisplayMessage: displayMessages.join('\n') } : {}),
    ...(blockedBy ? { blockedBy } : {}),
  }
}
```

- [ ] **Step 4: 所有 compact 调用点处理 blockedBy**

在 `services/compact/compact.ts`、`autoCompact.ts`、`reactiveCompact.ts` 与 `commands/compact/compact.ts` 的 `utils/hooks.js` import 中统一加入：

```ts
PreCompactBlockedError,
```

在 `compactConversation()` 的 `skipPreCompactHooks` 字面量增加 `blockedBy: undefined`，并在 `mergeHookInstructions()` 之前插入：

```ts
if (hookResult.blockedBy) {
  throw new PreCompactBlockedError(hookResult.blockedBy, hookResult.userDisplayMessage)
}
```

在 `partialCompactConversation()` 的 PreCompact await 后、instructions 合并前插入同一判断。

在 `autoCompactIfNeeded()` catch 首行插入：

```ts
if (error instanceof PreCompactBlockedError) {
  logForDebugging('autocompact: skipped because PreCompact blocked compaction')
  return { wasCompacted: false, consecutiveFailures: tracking?.consecutiveFailures ?? 0 }
}
```

在 `tryReactiveCompact()` 的 PreCompact await 后立即插入：

```ts
if (hookResult.blockedBy) return null
```

在 `compactViaReactive()` 的 `Promise.all()` 后、`mergeHookInstructions()` 前插入：

```ts
if (hookResult.blockedBy) {
  throw new PreCompactBlockedError(hookResult.blockedBy, hookResult.userDisplayMessage)
}
```

这些分支覆盖 manual full/partial/reactive-only、proactive auto、reactive auto；blocked 路径在 summary request、SessionStart:compact、PostCompact 之前返回。

- [ ] **Step 5: GREEN、真实 compact 回归与提交**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2CompactNotificationHooks.test.ts tests/reactiveCompact.test.ts tests/b2CompactEditorSettings.test.ts && bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 run typecheck`

Expected: exit 0。独立 spec/code review 必须核对 manual full/partial、proactive、reactive 四类调用点以及 blocked stdout 不进入 instructions、PostCompact summary 不变。

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 add src/utils/hooks.ts src/services/compact/compact.ts src/services/compact/autoCompact.ts src/services/compact/reactiveCompact.ts src/commands/compact/compact.ts tests/wp2CompactNotificationHooks.test.ts
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 commit -m "Enforce PreCompact blocking semantics" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 4: Notification 与统一 terminalSequence writer

**Files:**
- Create: `src/utils/hooks/terminalSequence.ts`
- Modify: `src/entrypoints/sdk/coreSchemas.ts:1054-1087`
- Modify: `src/types/hooks.ts:50-71`
- Modify: `src/utils/hooks.ts:542-645,3358-3899`
- Modify: `src/utils/sdkQuery.ts`
- Modify: `src/main.tsx`
- Test: `tests/wp2CompactNotificationHooks.test.ts`

**Interfaces:**
- Consumes: 现有 generator `processHookJSONOutput()`、OutsideREPL callback/command/HTTP、`sendNotification()`、worker permission 与 elicitation trigger。
- Produces: `sanitizeTerminalSequence(value:unknown):string|undefined`；`setTerminalSequenceWriter(writer):()=>void`；`emitTerminalSequence(value:unknown):void`。writer 同步、owner scoped，失败只记录固定诊断。

- [ ] **Step 1: 向既有测试文件追加 sanitizer、generator/OutsideREPL、matcher/channel/elicitation 测试**

在 `tests/wp2CompactNotificationHooks.test.ts` 顶部追加 imports：

```ts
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
```

在文件末尾追加：

```ts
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
```

- [ ] **Step 2: 运行 RED**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2CompactNotificationHooks.test.ts`

Expected: exit 1；schema 无 terminalSequence，writer 不存在，四条 executor 路径不发射。

- [ ] **Step 3: 实现完整 sanitizer 与 owner writer**

创建 `src/utils/hooks/terminalSequence.ts`：

```ts
import { getScopedStore } from '../sdkQueryScope.js'
import { logForDebugging } from '../debug.js'

export type TerminalSequenceWriter = { write(sequence: string): void }
const writerKey = Symbol('terminal-sequence-writer')
const defaultWriter: TerminalSequenceWriter = {
  write(sequence) { process.stderr.write(sequence) },
}
type WriterHolder = { current: TerminalSequenceWriter }
function holder(): WriterHolder {
  return getScopedStore(writerKey, () => ({ current: defaultWriter }))
}
function writer(): TerminalSequenceWriter { return holder().current }
export function setTerminalSequenceWriter(value: TerminalSequenceWriter): () => void {
  const current = holder()
  const previous = current.current
  current.current = value
  return () => { current.current = previous }
}

function osc(value: string, start: number): { sequence: string; end: number } | undefined {
  if (!value.startsWith('\x1b]', start)) return undefined
  const semicolon = value.indexOf(';', start + 2)
  if (semicolon === -1) return undefined
  const command = value.slice(start + 2, semicolon)
  if (!['0', '1', '2', '9', '99', '777'].includes(command)) return undefined
  let index = semicolon + 1
  let body = ''
  while (index < value.length) {
    const code = value.charCodeAt(index)
    if (code === 7) {
      return finish(command, body, value.slice(start, index + 1), index + 1)
    }
    if (code === 27 && value[index + 1] === '\\') {
      return finish(command, body, value.slice(start, index + 2), index + 2)
    }
    if (code < 0x20 || code === 0x7f) return undefined
    body += value[index]
    index++
  }
  return undefined
}
function finish(command: string, body: string, sequence: string, end: number) {
  if (command === '9' && /^\d/.test(body) && !/^4;[0-3](?:;(?:\d{1,2}|100))?$/.test(body)) {
    return undefined
  }
  return { sequence, end }
}

export function sanitizeTerminalSequence(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  let index = 0
  while (index < value.length) {
    if (value.charCodeAt(index) === 7) { index++; continue }
    const parsed = osc(value, index)
    if (!parsed) return undefined
    index = parsed.end
  }
  return value
}
export function emitTerminalSequence(value: unknown): void {
  const sequence = sanitizeTerminalSequence(value)
  if (sequence === undefined) {
    if (value !== undefined) logForDebugging('Rejected invalid terminalSequence from hook output', { level: 'warn' })
    return
  }
  try { writer().write(sequence) } catch {
    logForDebugging('terminalSequence writer failed', { level: 'warn' })
  }
}
```


- [ ] **Step 4: schema 与 generator/OutsideREPL 四路统一发射**

在 `SyncHookJSONOutputSchema` 和 `syncHookResponseSchema` 的共有字段中加入：

```ts
terminalSequence: z.string().optional(),
```

在 `processHookJSONOutput()` 的 `const syncJson = json` 后加入：

```ts
emitTerminalSequence(syncJson.terminalSequence)
```

OutsideREPL 三处直接解析路径分别加入：

```ts
// callback：确认 !isAsyncHookJSONOutput(json) 后
emitTerminalSequence(json.terminalSequence)
// HTTP：确认 httpJson 且 !isAsyncHookJSONOutput(httpJson) 后
emitTerminalSequence(httpJson.terminalSequence)
// command：确认 json 且 !isAsyncHookJSONOutput(json) 后
emitTerminalSequence(json.terminalSequence)
```

这三处与 generator 共用同一个 `emitTerminalSequence()`，notifier 不解析 hook JSON。`executeNotificationHooks()` 保持 `Promise<void>`，不返回 additionalContext，也不把普通结果写回消息。elicitation 生产路径继续 `void executeNotificationHooks(...)` fire-and-forget；只有测试用上述有界 `waitFor` 等待 Notification callback，不得把生产主流程改成 await。

- [ ] **Step 5: host/SDK 注入当前 owner writer**

在两个文件增加：

```ts
import { setTerminalSequenceWriter } from './utils/hooks/terminalSequence.js'
```

`sdkQuery.ts` 已位于 `src/utils`，其实际 import 改为：

```ts
import { setTerminalSequenceWriter } from './hooks/terminalSequence.js'
```

在 main 和 SDK initialize 的 hook snapshot 就绪后分别执行：

```ts
const restoreTerminalSequenceWriter = setTerminalSequenceWriter({
  write: sequence => { process.stderr.write(sequence) },
})
```

host 紧接注入执行 `registerCleanup(async () => restoreTerminalSequenceWriter())`。SDK 在其他 cleanup flags 旁声明：

```ts
let terminalWriterCleanupDone = false
let restoreTerminalSequenceWriter: (() => void) | undefined
```

SDK 注入赋值给上述变量，并在 releaseHooks 前加入：

```ts
await attempt(
  () => terminalWriterCleanupDone,
  () => { terminalWriterCleanupDone = true },
  () => restoreTerminalSequenceWriter?.(),
)
```

generator 与 OutsideREPL 因而共享 host 或当前 SDK owner 的 writer，而不是仅 command 或仅 HTTP 有输出。

- [ ] **Step 6: GREEN、review 与提交**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2CompactNotificationHooks.test.ts tests/b2ThemeNotifSettings.test.ts tests/wp2HookExecutionIsolation.test.ts && bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 run typecheck`

Expected: exit 0；诊断不含原始序列、writer secret 或通知 additionalContext。

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 add src/utils/hooks/terminalSequence.ts src/entrypoints/sdk/coreSchemas.ts src/types/hooks.ts src/utils/hooks.ts src/utils/sdkQuery.ts src/main.tsx tests/wp2CompactNotificationHooks.test.ts
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 commit -m "Validate and emit hook terminal sequences" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 5: MessageDisplay 交互状态机与 completed-message transform

**Files:**
- Create: `src/utils/hooks/messageDisplay.ts`
- Modify: `src/screens/REPL.tsx:1947-1951,2111-2131,2838-2849,3441-3577`
- Modify: `src/cli/print.ts:872-997`
- Modify: `src/utils/sdkQuery.ts:1071-1273`
- Modify: `tests/integration/support/mock-anthropic.ts:22-32,146-158`
- Test: `tests/wp2MessageDisplayHooks.test.ts`
- Test: `tests/integration/sdk/wp2-session-lifecycle.test.ts`

**Interfaces:**
- Consumes: `executeMessageDisplayHooks(fields, signal?, 10_000)` 与 Task 2 SDK emission。
- Produces: `InteractiveMessageDisplay.push(delta)`、`finish()`、`abandon()`；`CompletedMessageDisplay.transform<T extends SDKMessage>(message:T):Promise<T>`。原始对象和 content block 不变异。

- [ ] **Step 1: 写真实 callback 的批处理、并发、final、abandoned、空 replacement 与 block 保留失败测试**

创建 `tests/wp2MessageDisplayHooks.test.ts`：

```ts
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { SDKAssistantMessage, SDKMessage } from '../src/entrypoints/sdk/coreTypes.ts'
Object.assign(globalThis, { MACRO: {
  VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
  VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
} })
const { clearRegisteredHooks, registerHookCallbacks } = await import('../src/bootstrap/state.ts')
const {
  CompletedMessageDisplay,
  InteractiveMessageDisplay,
} = await import('../src/utils/hooks/messageDisplay.ts')

beforeEach(() => clearRegisteredHooks())
afterEach(() => clearRegisteredHooks())
function deferred() {
  let release!: () => void
  return { promise: new Promise<void>(resolve => { release = resolve }), release: () => release() }
}
function assistant(content: unknown[]): SDKAssistantMessage {
  return {
    type: 'assistant', parent_tool_use_id: null, session_id: 's', uuid: crypto.randomUUID(),
    message: {
      id: 'msg_api_id_must_not_be_hook_message_id', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
      content, stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  } as SDKAssistantMessage
}

describe('WP2-B MessageDisplay', () => {
  test('interactive emits complete lines, 100ms partial, final empty delta and stable IDs', async () => {
    const inputs: Record<string, unknown>[] = []
    const displayed: string[] = []
    registerHookCallbacks({ MessageDisplay: [{ hooks: [{
      type: 'callback', callback: async input => {
        inputs.push(input as unknown as Record<string, unknown>)
        return { hookSpecificOutput: { hookEventName: 'MessageDisplay', displayContent: String((input as { delta: string }).delta).toUpperCase() } }
      },
    }] }] })
    const state = new InteractiveMessageDisplay({ turnId: 'turn-1', onDelta: value => displayed.push(value) })
    await state.push('first\nsecond\n')
    await state.push('partial')
    await Bun.sleep(140)
    await state.finish()
    expect(displayed).toEqual(['FIRST\n', 'SECOND\n', 'PARTIAL', ''])
    expect(inputs.map(input => input.index)).toEqual([0, 1, 2, 3])
    expect(inputs.map(input => input.final)).toEqual([false, false, false, true])
    expect(new Set(inputs.map(input => input.turn_id))).toEqual(new Set(['turn-1']))
    expect(inputs[0]!.message_id).toBe(inputs[3]!.message_id)
    expect(inputs[0]!.message_id).not.toBe('msg_api_id_must_not_be_hook_message_id')
  })

  test('at most three hooks are in flight and failed batch alone falls back to raw text', async () => {
    const gates = Array.from({ length: 5 }, deferred)
    let active = 0
    let maxActive = 0
    const displayed: string[] = []
    registerHookCallbacks({ MessageDisplay: [{ hooks: [{
      type: 'callback', async callback(input) {
        const index = (input as { index: number }).index
        active++
        maxActive = Math.max(maxActive, active)
        await gates[index]!.promise
        active--
        if (index === 1) throw new Error('batch failure')
        return { hookSpecificOutput: { hookEventName: 'MessageDisplay', displayContent: `R${index}` } }
      },
    }] }] })
    const state = new InteractiveMessageDisplay({ turnId: 'turn', onDelta: value => displayed.push(value) })
    for (let index = 0; index < 5; index++) await state.push(`raw${index}\n`)
    await Bun.sleep(30)
    expect(maxActive).toBe(3)
    gates.forEach(gate => gate.release())
    await state.finish()
    expect(displayed.slice(0, 5)).toEqual(['R0', 'raw1\n', 'R2', 'R3', 'R4'])
  })

  test('final waits for earlier in-flight hooks', async () => {
    const gate = deferred()
    const inputs: Array<{ final: boolean }> = []
    registerHookCallbacks({ MessageDisplay: [{ hooks: [{
      type: 'callback', async callback(input) {
        const fields = input as unknown as { final: boolean; delta: string }
        inputs.push({ final: fields.final })
        if (!fields.final) await gate.promise
        return { hookSpecificOutput: { hookEventName: 'MessageDisplay', displayContent: fields.delta } }
      },
    }] }] })
    const state = new InteractiveMessageDisplay({ turnId: 'turn', onDelta: () => {} })
    await state.push('raw\n')
    const finishing = state.finish()
    await Bun.sleep(30)
    expect(inputs).toEqual([{ final: false }])
    gate.release()
    await finishing
    expect(inputs).toEqual([{ final: false }, { final: true }])
  })

  test('abandoned suppresses every late emission', async () => {
    const gate = deferred()
    const displayed: string[] = []
    registerHookCallbacks({ MessageDisplay: [{ hooks: [{
      type: 'callback', async callback() {
        await gate.promise
        return { hookSpecificOutput: { hookEventName: 'MessageDisplay', displayContent: 'LATE' } }
      },
    }] }] })
    const state = new InteractiveMessageDisplay({ turnId: 'turn', onDelta: value => displayed.push(value) })
    await state.push('raw\n')
    state.abandon()
    gate.release()
    await state.finish()
    expect(displayed).toEqual([])
  })

  test('completed transform accepts empty replacement, clears later text blocks and preserves non-text', async () => {
    const inputs: Record<string, unknown>[] = []
    registerHookCallbacks({ MessageDisplay: [{ hooks: [{
      type: 'callback', async callback(input) {
        inputs.push(input as unknown as Record<string, unknown>)
        return { hookSpecificOutput: { hookEventName: 'MessageDisplay', displayContent: '' } }
      },
    }] }] })
    const original = assistant([
      { type: 'text', text: 'ONE' },
      { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/tmp/a' } },
      { type: 'text', text: 'TWO' },
    ])
    const display = new CompletedMessageDisplay()
    const transformed = await display.transform(original)
    if (transformed.type !== 'assistant') throw new Error('wrong type')
    expect(transformed.message.content).toEqual([
      { type: 'text', text: '' },
      { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/tmp/a' } },
      { type: 'text', text: '' },
    ])
    expect(original.message.content[0]).toEqual({ type: 'text', text: 'ONE' })
    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toMatchObject({ index: 0, final: true, delta: 'ONETWO' })
    expect(inputs[0]!.message_id).not.toBe('msg_api_id_must_not_be_hook_message_id')
    const result = {
      type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1,
      num_turns: 1, result: 'ONETWO', stop_reason: 'end_turn', session_id: 's', total_cost_usd: 0,
      usage: {}, modelUsage: {}, permission_denials: [], uuid: crypto.randomUUID(),
    } as SDKMessage
    expect(await display.transform(result)).toMatchObject({ result: '' })
  })

  test('per-hook timeout falls back to the original assistant', async () => {
    registerHookCallbacks({ MessageDisplay: [{ hooks: [{
      type: 'callback', timeout: 0.02, callback: async (_input, _id, signal) => {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 5_000)
          signal?.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
        })
        return { hookSpecificOutput: { hookEventName: 'MessageDisplay', displayContent: 'LATE_REPLACEMENT' } }
      },
    }] }] })
    const original = assistant([{ type: 'text', text: 'TIMEOUT_ORIGINAL' }])
    const transformed = await new CompletedMessageDisplay().transform(original)
    expect(transformed).toMatchObject({ message: { content: [{ type: 'text', text: 'TIMEOUT_ORIGINAL' }] } })
  })

  test('tool-only and failed/timeout hooks preserve original and result uses replacement only', async () => {
    let calls = 0
    registerHookCallbacks({ MessageDisplay: [{ hooks: [{
      type: 'callback', async callback() { calls++; throw new Error('failure') },
    }] }] })
    const display = new CompletedMessageDisplay()
    const toolOnly = assistant([{ type: 'tool_use', id: 't', name: 'Read', input: {} }])
    expect(await display.transform(toolOnly)).toBe(toolOnly)
    expect(calls).toBe(0)
    const original = assistant([{ type: 'text', text: 'ORIGINAL' }])
    const fallback = await display.transform(original)
    expect(fallback).toMatchObject({ message: { content: [{ type: 'text', text: 'ORIGINAL' }] } })
    expect(fallback).not.toBe(original)
    const result = {
      type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1,
      num_turns: 1, result: 'ORIGINAL', stop_reason: 'end_turn', session_id: 's', total_cost_usd: 0,
      usage: {}, modelUsage: {}, permission_denials: [], uuid: crypto.randomUUID(),
    } as SDKMessage
    expect(await display.transform(result)).toMatchObject({ result: 'ORIGINAL' })
  })
})
```

- [ ] **Step 2: 运行 RED**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2MessageDisplayHooks.test.ts`

Expected: exit 1；新 adapter 不存在，现有每 delta final=false 且无 completed transform。

- [ ] **Step 3: 实现 messageDisplay.ts**

创建完整文件：

```ts
import { randomUUID } from 'node:crypto'
import type { SDKAssistantMessage, SDKMessage } from '../../entrypoints/agentSdkTypes.js'
import { executeMessageDisplayHooks } from '../hooks.js'

type Batch = { delta: string; index: number; final: boolean }
async function displayDelta(turnId: string, messageId: string, batch: Batch): Promise<string> {
  let replacement: string | undefined
  try {
    for await (const result of executeMessageDisplayHooks({
      turn_id: turnId, message_id: messageId,
      index: batch.index, final: batch.final, delta: batch.delta,
    })) {
      if (result.displayContent !== undefined) replacement = result.displayContent
    }
  } catch {
    return batch.delta
  }
  return replacement === undefined ? batch.delta : replacement
}

export class InteractiveMessageDisplay {
  private readonly messageId = randomUUID()
  private raw = ''
  private index = 0
  private sawText = false
  private abandoned = false
  private finished = false
  private queue: Batch[] = []
  private inFlight = new Set<Promise<void>>()
  private appendChain: Promise<void> = Promise.resolve()
  private timer?: ReturnType<typeof setTimeout>

  constructor(private readonly options: {
    turnId: string
    onDelta: (delta: string) => void
  }) {}

  async push(delta: string): Promise<void> {
    if (this.abandoned || this.finished || !delta) return
    this.sawText = true
    this.raw += delta
    let newline = this.raw.indexOf('\n')
    while (newline !== -1) {
      this.enqueue(this.raw.slice(0, newline + 1), false)
      this.raw = this.raw.slice(newline + 1)
      newline = this.raw.indexOf('\n')
    }
    if (this.raw) {
      if (this.timer) clearTimeout(this.timer)
      this.timer = setTimeout(() => {
        if (this.abandoned || this.finished || !this.raw) return
        this.enqueue(this.raw, false)
        this.raw = ''
      }, 100)
    }
    await this.drain()
  }

  async finish(): Promise<void> {
    if (this.finished) {
      await this.appendChain
      return
    }
    this.finished = true
    if (this.timer) clearTimeout(this.timer)
    if (this.sawText) {
      if (this.raw) {
        this.enqueue(this.raw, true)
        this.raw = ''
      } else this.enqueue('', true)
    }
    await this.drain()
    await this.appendChain
  }

  abandon(): void {
    this.abandoned = true
    this.finished = true
    if (this.timer) clearTimeout(this.timer)
    this.queue = []
    this.raw = ''
  }

  private enqueue(delta: string, final: boolean): void {
    if (this.abandoned) return
    this.queue.push({ delta, final, index: this.index++ })
    void this.pump()
  }

  private async pump(): Promise<void> {
    while (
      this.queue.length > 0 &&
      this.inFlight.size < 3 &&
      !(this.queue[0]!.final && this.inFlight.size > 0)
    ) {
      const batch = this.queue.shift()!
      const operation = displayDelta(this.options.turnId, this.messageId, batch)
      const appended = this.appendChain.then(async () => {
        const value = await operation
        if (!this.abandoned) this.options.onDelta(value)
      }).catch(() => {
        if (!this.abandoned) this.options.onDelta(batch.delta)
      })
      this.appendChain = appended
      this.inFlight.add(appended)
      void appended.finally(() => {
        this.inFlight.delete(appended)
        void this.pump()
      })
    }
  }

  private async drain(): Promise<void> {
    await this.pump()
    if (!this.finished) return
    while (this.queue.length > 0 || this.inFlight.size > 0) {
      await Promise.all([...this.inFlight])
      await this.pump()
    }
  }
}

function originalText(message: SDKAssistantMessage): string | undefined {
  const text = message.message.content.filter(block => block.type === 'text')
  if (text.length === 0) return undefined
  return text.map(block => block.text).join('')
}

export class CompletedMessageDisplay {
  private turnId = randomUUID()
  private replacement: string | undefined

  async transform<T extends SDKMessage>(message: T): Promise<T> {
    if (message.type === 'user' && !message.isSynthetic && !('isReplay' in message && message.isReplay)) {
      this.turnId = message.uuid ?? this.turnId
      this.replacement = undefined
      return message
    }
    if (message.type === 'assistant') {
      const original = originalText(message)
      if (original === undefined) return message
      const messageId = randomUUID()
      const replacement = await displayDelta(this.turnId, messageId, {
        delta: original, index: 0, final: true,
      })
      this.replacement = replacement
      let replaced = false
      return {
        ...message,
        message: {
          ...message.message,
          content: message.message.content.map(block => {
            if (block.type !== 'text') return block
            if (!replaced) {
              replaced = true
              return { ...block, text: replacement }
            }
            return { ...block, text: '' }
          }),
        },
      } as T
    }
    if (message.type === 'result' && message.subtype === 'success' && this.replacement !== undefined) {
      const transformed = { ...message, result: this.replacement } as T
      this.replacement = undefined
      return transformed
    }
    return message
  }
}
```

`push()` 只调度，不等待 hook；`finish()` 循环等待 queue 与 in-flight 全部排空，因此第三批 backpressure 不会阻塞调用方释放 gate，appendChain 仍保证显示顺序。`pump()` 在队首为 final 且已有 in-flight 时停止派发，final 必须等前批全部完成；Task 5 Step 1 的 `final waits for earlier in-flight hooks` 单测对此有独立断言。

- [ ] **Step 4: REPL 使用 per-message adapter**

将三个旧 refs 替换为：

```ts
const messageDisplayTurnRef = useRef(randomUUID())
const messageDisplayRef = useRef<InteractiveMessageDisplay | undefined>(undefined)
useEffect(() => () => messageDisplayRef.current?.abandon(), [])
```

在 `src/screens/REPL.tsx:2111-2131` 的 `resetLoadingState()` 开头、任何 streaming 状态清理之前插入 abandon+clear；Escape/onCancel 已调用该函数，因此取消当前 turn 也会立即切断迟到 display：

```ts
messageDisplayRef.current?.abandon()
messageDisplayRef.current = undefined
```

不能只依赖 unmount 或下一条 `user/message_start` 的 abandon。Task 6 Step 2 的真实 PTY 用例必须在取消后释放 gated MessageDisplay hook，并断言无迟到 replacement、无 final 发射；Task 5 Step 1 的 adapter abandoned 单测继续保留。

在 REPL 的 hook imports 中加入：

```ts
import { InteractiveMessageDisplay } from '../utils/hooks/messageDisplay.js'
```

在 `onQueryEvent` 开头用以下完整分支替换旧 MessageDisplay 分支；原 `handleMessageFromStream(event, ...)` 对其余事件无需修改：

```ts
if (event.type === 'user' && !event.isMeta) {
  messageDisplayTurnRef.current = randomUUID()
  messageDisplayRef.current?.abandon()
  messageDisplayRef.current = undefined
}
if (event.type === 'stream_event') {
  if (event.event.type === 'message_start') {
    messageDisplayRef.current?.abandon()
    messageDisplayRef.current = new InteractiveMessageDisplay({
      turnId: messageDisplayTurnRef.current,
      onDelta: delta => {
        setResponseLength(length => length + delta.length)
        onStreamingText?.(current => (current ?? '') + delta)
      },
    })
  } else if (event.event.type === 'content_block_delta' && event.event.delta.type === 'text_delta') {
    await messageDisplayRef.current?.push(event.event.delta.text)
    return
  } else if (event.event.type === 'message_stop') {
    await messageDisplayRef.current?.finish()
    messageDisplayRef.current = undefined
  }
}
```

这样 replacement 只进入 `onStreamingText` 和显示长度，原始 stream event 不进入 UI，原始 completed assistant 仍按既有路径写 transcript。

- [ ] **Step 5: print 与 classic SDK 在所有输出形式前 transform**

在 print 创建 `const messageDisplay = new CompletedMessageDisplay()`，将 for-await 首行改为：

```ts
const displayedMessage = await messageDisplay.transform(message)
```

输出分支做四个精确替换：`transformToStreamlined(displayedMessage)`、`structuredIO.write(displayedMessage)`、`messages.push(displayedMessage)`、`lastMessage = displayedMessage`。删除 text success 分支中旧的 `executeMessageDisplayHooks()`，改为：

```ts
writeToStdout(lastMessage.result.endsWith('\n') ? lastMessage.result : lastMessage.result + '\n')
```

在 SDK `run()` 每个 turn 外创建 `const messageDisplay = new CompletedMessageDisplay()`。first output 精确改为：

```ts
const firstAskOutput = await askIterator.next()
if (!firstAskOutput.done) {
  yield await messageDisplay.transform(ownMessage(firstAskOutput.value))
}
```

merge 中 result/assistant 段精确改为：

```ts
const ownedOutput = ownMessage(output)
const displayedOutput = await messageDisplay.transform(ownedOutput)
debug(`message:${displayedOutput.type}`)
if (displayedOutput.type === 'result') {
  if (displayedOutput.subtype !== 'success' || displayedOutput.is_error) {
    terminalErrorResult = displayedOutput
  }
  deferredResult = displayedOutput
  continue
}
yield displayedOutput
```

`deferredResult` 已 transform，finally 不再次 transform。QueryEngine 内部 `response`/AssistantMessage→SDK assistant 的转换先发生，显示 adapter 位于 SDK consumer emission 之后；不会修改 `mutableMessages`。

- [ ] **Step 6: mock 支持真实多 delta，并增加 dist SDK 原文/替换证据**

将 `ScriptedResponse` 的 text variant 改为：

```ts
| ({ type: 'text'; text: string; stopReason?: 'end_turn' | 'max_tokens'; textChunks?: string[] } & Gated)
```

将整个 `content.forEach` 替换为：

```ts
content.forEach((block, index) => {
  chunks.push(sse('content_block_start', { type: 'content_block_start', index, content_block: block }))
  if (block.type === 'text' && scripted.type === 'text' && scripted.textChunks) {
    for (const text of scripted.textChunks) {
      chunks.push(sse('content_block_delta', {
        type: 'content_block_delta', index, delta: { type: 'text_delta', text },
      }))
    }
  } else {
    chunks.push(sse('content_block_delta', block.type === 'text'
      ? { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } }
      : { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } },
    ))
  }
  chunks.push(sse('content_block_stop', { type: 'content_block_stop', index }))
})
```

在 SDK integration 文件追加：

```ts
test('assistant/result are replaced while transcript and next model request retain original', async () => {
  harness = await createSdkHarness()
  const h = harness
  h.mock.enqueue(
    { type: 'text', text: 'ORIGINAL_FIRST', textChunks: ['ORIGINAL_', 'FIRST'] },
    { type: 'text', text: 'ORIGINAL_SECOND' },
  )
  let stops = 0
  const query = h.track(h.sdk.query({
    prompt: 'DISPLAY_BOUNDARY',
    options: {
      ...base(h), persistSession: true,
      hooks: {
        MessageDisplay: [{ hooks: [async () => ({
          hookSpecificOutput: { hookEventName: 'MessageDisplay', displayContent: 'DISPLAY_REPLACED' },
        })] }],
        Stop: [{ hooks: [async () => {
          stops++
          return stops === 1 ? { decision: 'block', reason: 'NEXT_TURN' } : {}
        }] }],
      },
    },
  }))
  const result = await h.collect(query)
  expect(result.error).toBeUndefined()
  const assistants = result.messages.filter(message => message.type === 'assistant')
  expect(JSON.stringify(assistants)).toContain('DISPLAY_REPLACED')
  expect(JSON.stringify(assistants)).not.toContain('ORIGINAL_FIRST')
  expect(success(result.messages).result).toBe('DISPLAY_REPLACED')
  expect(requests(h)).toHaveLength(2)
  expect(JSON.stringify(requests(h)[1]!.body)).toContain('ORIGINAL_FIRST')
  expect(JSON.stringify(requests(h)[1]!.body)).not.toContain('DISPLAY_REPLACED')
  const transcripts = new Bun.Glob('**/*.jsonl').scan({ cwd: h.sandbox.home, onlyFiles: true })
  let transcript = ''
  for await (const path of transcripts) transcript += await Bun.file(join(h.sandbox.home, path)).text()
  expect(transcript).toContain('ORIGINAL_FIRST')
  expect(transcript).not.toContain('DISPLAY_REPLACED')
}, 30_000)
```

- [ ] **Step 7: GREEN、review 与提交**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 run build && bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2MessageDisplayHooks.test.ts tests/integration/sdk/wp2-session-lifecycle.test.ts tests/b1HookTriggers.test.ts && bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 run typecheck`

Expected: exit 0；review 核对 response→assistant 顺序、result replacement、空 replacement、非 text block、失败原文、verbose 无例外，以及 `resetLoadingState()` 开头 abandon+clear 覆盖 Escape/onCancel。

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 add src/utils/hooks/messageDisplay.ts src/screens/REPL.tsx src/cli/print.ts src/utils/sdkQuery.ts tests/integration/support/mock-anthropic.ts tests/wp2MessageDisplayHooks.test.ts tests/integration/sdk/wp2-session-lifecycle.test.ts
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 commit -m "Align interactive and headless message display" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 6: 真实 dist 全形式验收、独立终审、批准后矩阵与全量门禁

**Files:**
- Test: `tests/integration/config-acceptance/wp2-session-lifecycle.test.ts`
- Review: `1feb3d1d..HEAD` 全部分支变更
- Modify（仅用户批准后）: `fixtures/upstream-config/2.1.311/compatibility.yaml`
- Modify（仅用户批准后）: `fixtures/upstream-config/2.1.311/implementation-roadmap.yaml`
- Modify（计划整改已完成结构修正；保持 `status: draft`，仅用户批准后可改状态）: `docs/superpowers/specs/2026-12-19-upstream-session-lifecycle-hooks-design.md:6,181`
- Modify（仅用户批准后）: `docs/architecture/coverage/upstream-session-lifecycle-hooks.yaml:4`
- Modify（仅用户批准后）: `docs/architecture/coverage/manifest.yaml` 的 `upstream-session-lifecycle-hooks`
- Modify（仅用户批准后）: `docs/architecture/INDEX.md` 的 `upstream-session-lifecycle-hooks`

**Interfaces:**
- Consumes: Tasks 1–5 的生产接口与真实 dist 测试。
- Produces: print text/json/json-verbose/stream-json/init/init-only/maintenance/compact/PTY 证据，含 Setup 真实请求、late 两请求、PTY 取消后释放无迟到 display/final；精确 6 aligned、117/596/8/10、原始 620 IDs 不变；不 push。

- [ ] **Step 1: 写真实 dist print/init/maintenance/compact/PTY 验收**

创建 `tests/integration/config-acceptance/wp2-session-lifecycle.test.ts`：

```ts
import { afterEach, describe, expect, test } from 'bun:test'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createMockAnthropic, createResponseGate, type MockAnthropic } from '../support/mock-anthropic.ts'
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
      messageIdleNotifThresholdMs: 0,
    },
  })
  sandbox.env.CLAUDE_CODE_MAX_RETRIES = '0'
}
function traceCommand(event: string, trace: string): { type: 'command'; command: string } {
  return {
    type: 'command',
    command: `input=$(cat); printf '${event}:%s\\n' "$input" >> '${trace}'`,
  }
}
function lines(out: string): Array<Record<string, unknown>> {
  return out.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
}
async function transcript(h: Sandbox): Promise<string> {
  let result = ''
  for await (const path of new Bun.Glob('**/*.jsonl').scan({ cwd: h.home, onlyFiles: true })) {
    result += await Bun.file(join(h.home, path)).text()
  }
  return result
}

describe('WP2-B real dist acceptance', () => {
  test('init-only has no conversation result and init/maintenance Setup context reaches a real request', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const trace = join(h.project, 'setup-trace')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      Setup: [{ hooks: [traceCommand('Setup', trace), {
        type: 'command', command: `printf '{"hookSpecificOutput":{"hookEventName":"Setup","additionalContext":"SETUP_CONTEXT"}}'`,
      }, {
        type: 'command', command: `printf 'SETUP_STDERR' >&2; exit 1`,
      }] }],
      SessionStart: [{ hooks: [traceCommand('SessionStart', trace)] }],
      SessionEnd: [{ hooks: [traceCommand('SessionEnd', trace)] }],
    } }))
    const initOnly = await createFormLauncher('dist').runPrint([
      '--init-only', '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], h, m.url)
    expect(initOnly.code).toBe(0)
    expect(lines(initOnly.out).some(message => message.type === 'result')).toBe(false)
    const setupResponses = lines(initOnly.out).filter(message => message.subtype === 'hook_response' && message.hook_event === 'Setup')
    expect(setupResponses.some(message => JSON.stringify(message).includes('SETUP_CONTEXT') && message.exit_code === 0)).toBe(true)
    expect(setupResponses.some(message => JSON.stringify(message).includes('SETUP_STDERR') && message.exit_code === 1)).toBe(true)
    const initTrace = (await readFile(trace, 'utf8')).trim().split('\n').map(line => line.split(':', 1)[0])
    expect(initTrace).toEqual(['Setup', 'SessionStart', 'SessionEnd'])
    await rm(trace)
    m.enqueue({ type: 'text', text: 'INIT_DONE' })
    const init = await createFormLauncher('dist').runPrint([
      '-p', '--init', 'INIT_PROMPT', '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], h, m.url)
    expect(init.code).toBe(0)
    expect(JSON.stringify(m.requests.at(-1)?.body)).toContain('SETUP_CONTEXT')
    m.enqueue({ type: 'text', text: 'MAINTENANCE_DONE' })
    const maintenance = await createFormLauncher('dist').runPrint([
      '-p', '--maintenance', 'MAINTENANCE_PROMPT', '--output-format', 'json',
    ], h, m.url)
    expect(maintenance.code).toBe(0)
    expect(JSON.stringify(m.requests.at(-1)?.body)).toContain('SETUP_CONTEXT')
    const events = (await readFile(trace, 'utf8')).split('\n').filter(Boolean)
    expect(events.at(-1)).toContain('"reason":"other"')
    expect(events.some(event => event.includes('"trigger":"maintenance"'))).toBe(true)
    await rm(trace)
    m.enqueue({ type: 'text', text: 'ORDINARY_DONE' })
    const ordinary = await createFormLauncher('dist').runPrint(['-p', 'ORDINARY'], h, m.url)
    expect(ordinary.code).toBe(0)
    const ordinaryTrace = (await readFile(trace, 'utf8')).split('\n').filter(Boolean)
    expect(ordinaryTrace.some(event => event.startsWith('Setup:'))).toBe(false)
  }, 45_000)

  test.each(['text', 'json', 'json-verbose', 'stream-json'] as const)('%s assistant/result replacement and transcript original', async format => {
    await setup({ hooks: { MessageDisplay: [{ hooks: [{
      type: 'command',
      command: `bun -e 'let s="";for await(const c of Bun.stdin)s+=c;const i=JSON.parse(s);console.log(JSON.stringify({hookSpecificOutput:{hookEventName:"MessageDisplay",displayContent:"DISPLAY_REPLACED"}}))'`,
    }] }] })
    const h = sandbox!
    const m = mock!
    m.enqueue({ type: 'text', text: 'ORIGINAL_DISPLAY' })
    const args = ['-p', 'DISPLAY', '--output-format', format === 'json-verbose' ? 'json' : format]
    if (format === 'json-verbose' || format === 'stream-json') args.push('--verbose')
    const result = await createFormLauncher('dist').runPrint(args, h, m.url)
    expect(result.code).toBe(0)
    if (format === 'text') expect(result.out).toBe('DISPLAY_REPLACED\n')
    else {
      const output = lines(result.out)
      const serialized = JSON.stringify(output)
      expect(serialized).toContain('DISPLAY_REPLACED')
      expect(serialized).not.toContain('ORIGINAL_DISPLAY')
      if (format !== 'json') expect(output.some(message => message.type === 'assistant')).toBe(true)
      expect(output.findLast(message => message.type === 'result')).toMatchObject({ result: 'DISPLAY_REPLACED' })
    }
    expect(await transcript(h)).toContain('ORIGINAL_DISPLAY')
    expect(await transcript(h)).not.toContain('DISPLAY_REPLACED')
  }, 45_000)

  test('print initial-only starts one turn and synchronous initial precedes explicit', async () => {
    await setup({ hooks: { SessionStart: [{ hooks: [{
      type: 'command', command: `printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","initialUserMessage":"PRINT_SYNC_INITIAL"}}'`,
    }] }] })
    const h = sandbox!
    const m = mock!
    m.enqueue({ type: 'text', text: 'INITIAL_ONLY_RESPONSE' })
    const initialOnly = await createFormLauncher('dist').runPrint(['-p', '--output-format', 'json'], h, m.url)
    expect(initialOnly.code).toBe(0)
    let requests = m.requests.filter(request => request.path === '/v1/messages')
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0]!.body)).toContain('PRINT_SYNC_INITIAL')
    m.enqueue(
      { type: 'text', text: 'SYNC_INITIAL_RESPONSE' },
      { type: 'text', text: 'SYNC_EXPLICIT_RESPONSE' },
    )
    const explicit = await createFormLauncher('dist').runPrint(['-p', 'PRINT_SYNC_EXPLICIT', '--output-format', 'json'], h, m.url)
    expect(explicit.code).toBe(0)
    requests = m.requests.filter(request => request.path === '/v1/messages')
    expect(requests).toHaveLength(3)
    const lastUsers = requests.slice(1).map(request => {
      const messages = request.body?.messages as Array<{ content: unknown }>
      return JSON.stringify(messages.at(-1)?.content)
    })
    expect(lastUsers[0]).toContain('PRINT_SYNC_INITIAL')
    expect(lastUsers[1]).toContain('PRINT_SYNC_EXPLICIT')
  }, 45_000)

  test('print resume/fork sends source and all four transcript-derived cache fields', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    m.enqueue(
      { type: 'text', text: 'PRINT_SEED' },
      { type: 'text', text: 'PRINT_RESUME_DONE' },
      { type: 'text', text: 'PRINT_FORK_DONE' },
    )
    const seed = await createFormLauncher('dist').runPrint(['-p', 'PRINT_SEED', '--output-format', 'json'], h, m.url)
    expect(seed.code).toBe(0)
    const sessionId = lines(seed.out)[0]!.session_id as string
    const trace = join(h.project, 'resume-cache-trace')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      SessionStart: [{ hooks: [traceCommand('SessionStart', trace)] }],
    } }))
    const resumed = await createFormLauncher('dist').runPrint([
      '-p', 'PRINT_RESUME', '--resume', sessionId, '--output-format', 'json',
    ], h, m.url)
    expect(resumed.code).toBe(0)
    const forked = await createFormLauncher('dist').runPrint([
      '-p', 'PRINT_FORK', '--resume', sessionId, '--fork-session', '--output-format', 'json',
    ], h, m.url)
    expect(forked.code).toBe(0)
    const inputs = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line.slice(line.indexOf(':') + 1)) as Record<string, unknown>)
    expect(inputs.map(input => input.source)).toEqual(['resume', 'fork'])
    for (const input of inputs) {
      expect(input.seconds_since_last_response).toEqual(expect.any(Number))
      expect(input.context_tokens).toEqual(expect.any(Number))
      expect(input.prompt_cache_likely_expired).toEqual(expect.any(Boolean))
      expect(input.estimated_cache_write_usd).toEqual(expect.any(Number))
    }
  }, 45_000)

  test('print SessionEnd marker follows result and late initial is a separate request', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const trace = join(h.project, 'lifecycle-trace')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      SessionStart: [{ hooks: [{
        type: 'command',
        command: `cat >/dev/null; printf '{"async":true,"asyncTimeout":10000}\\n'; printf started >> '${trace}'; while [ ! -f late-release ]; do sleep 0.02; done; printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","initialUserMessage":"PRINT_LATE_INITIAL"}}\\n'`,
      }] }],
      SessionEnd: [{ hooks: [traceCommand('SessionEnd', trace)] }],
    } }))
    const firstResponse = createResponseGate()
    m.enqueue(
      { type: 'text', text: 'EXPLICIT_RESPONSE', gate: firstResponse },
      { type: 'text', text: 'LATE_RESPONSE' },
    )
    const running = createFormLauncher('dist').runPrint([
      '-p', 'PRINT_EXPLICIT', '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], h, m.url)
    const deadline = Date.now() + 5_000
    while (m.requests.filter(request => request.path === '/v1/messages').length < 1 && Date.now() < deadline) await Bun.sleep(10)
    firstResponse.release()
    await Bun.sleep(100)
    await writeFile(join(h.project, 'late-release'), 'release')
    while (m.requests.filter(request => request.path === '/v1/messages').length < 2 && Date.now() < deadline) await Bun.sleep(10)
    const result = await running
    expect(result.code).toBe(0)
    const requests = m.requests.filter(request => request.path === '/v1/messages')
    expect(requests).toHaveLength(2)
    const lastUsers = requests.map(request => {
      const messages = request.body?.messages as Array<{ content: unknown }>
      return JSON.stringify(messages.at(-1)?.content)
    })
    expect(lastUsers[0]).toContain('PRINT_EXPLICIT')
    expect(lastUsers[1]).toContain('PRINT_LATE_INITIAL')
    expect(lastUsers.filter(content => content.includes('PRINT_EXPLICIT'))).toHaveLength(1)
    const messages = lines(result.out)
    const resultIndex = messages.findIndex(message => message.type === 'result')
    const endIndex = messages.findIndex(message => message.subtype === 'hook_response' && message.hook_event === 'SessionEnd')
    expect(endIndex).toBeGreaterThan(resultIndex)
  }, 45_000)

  test('manual compact success order/instructions/summary and blocked no-summary path', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const trace = join(h.project, 'compact-trace')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      PreCompact: [{ hooks: [
        { type: 'command', command: `printf PRE_INSTRUCTIONS` },
        traceCommand('PreCompact', trace),
      ] }],
      SessionStart: [{ matcher: 'compact', hooks: [traceCommand('SessionStartCompact', trace)] }],
      PostCompact: [{ hooks: [traceCommand('PostCompact', trace)] }],
    } }))
    m.setRouter(request => {
      const body = JSON.stringify(request.body)
      if (body.includes('PRE_INSTRUCTIONS')) return { type: 'text', text: 'ORIGINAL_COMPACT_SUMMARY' }
      return { type: 'text', text: 'SEED_RESPONSE' }
    })
    const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url })
    try {
      await pty.waitFor('/effort', 30_000)
      pty.write('seed conversation\r')
      await pty.waitFor('SEED_RESPONSE', 30_000)
      pty.write('/compact\r')
      await pty.waitFor('Compacted', 30_000)
      const events = (await readFile(trace, 'utf8')).trim().split('\n')
      expect(events.map(event => event.split(':', 1)[0])).toEqual(['PreCompact', 'SessionStartCompact', 'PostCompact'])
      expect(events[2]).toContain('ORIGINAL_COMPACT_SUMMARY')
      expect(m.requests.some(request => JSON.stringify(request.body).includes('PRE_INSTRUCTIONS'))).toBe(true)
      pty.write('/exit\r')
      await pty.exited()
    } finally { await pty.kill().catch(() => {}) }
  }, 60_000)

  test('PTY interactive batches/final and notifications_disabled terminal writer are observable', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const displayTrace = join(h.project, 'display-trace')
    const notificationTrace = join(h.project, 'notification-trace')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({
      preferredNotifChannel: 'notifications_disabled',
      hooks: {
        MessageDisplay: [{ hooks: [{
          type: 'command',
          command: `input=$(cat); printf '%s\\n' "$input" >> '${displayTrace}'; WP2_INPUT="$input" bun -e 'const i=JSON.parse(process.env.WP2_INPUT);console.log(JSON.stringify({hookSpecificOutput:{hookEventName:"MessageDisplay",displayContent:i.delta.toUpperCase()}}))'`,
        }] }],
        Notification: [{ hooks: [{
          type: 'command',
          command: `printf idle >> '${notificationTrace}'; printf '{"terminalSequence":"\\u001b]0;WP2_WRITER\\u0007"}'`,
        }] }],
      },
    }))
    m.enqueue({ type: 'text', text: 'line one\nline two\n', textChunks: ['line one\n', 'line two\n'] })
    const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url })
    try {
      await pty.waitFor('/effort', 30_000)
      pty.write('display batches\r')
      await pty.waitFor('LINE TWO', 30_000)
      await pty.waitFor('WP2_WRITER', 30_000)
      const display = (await readFile(displayTrace, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      expect(display.at(-1)).toMatchObject({ final: true, delta: '' })
      expect(display.filter(event => event.final)).toHaveLength(1)
      expect(display.map(event => event.index)).toEqual(display.map((_, index) => index))
      expect(pty.rawOutput()).toContain('\x1b]0;WP2_WRITER\x07')
      expect(await readFile(notificationTrace, 'utf8')).toBe('idle')
      pty.write('/exit\r')
      await pty.exited()
    } finally { await pty.kill().catch(() => {}) }
  }, 60_000)
})
```

- [ ] **Step 2: 运行 dist RED→GREEN 并加入完整 manual blocked 负例**

先在基线独立 worktree 跑同一文件取得真实 RED，再在当前分支跑 GREEN；不得把任务完成后的当前分支测试结果倒写成 RED：

```bash
RED_PARENT=$(mktemp -d /tmp/wp2b-red.XXXXXX)
RED_ROOT="$RED_PARENT/checkout"
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 worktree add "$RED_ROOT" 1feb3d1d
cp /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0/tests/integration/config-acceptance/wp2-session-lifecycle.test.ts "$RED_ROOT/tests/integration/config-acceptance/wp2-session-lifecycle.test.ts"
bun --cwd "$RED_ROOT" install --frozen-lockfile
bun --cwd "$RED_ROOT" test tests/integration/config-acceptance/wp2-session-lifecycle.test.ts
```

Expected baseline: exit 1，SessionStart/End、compact、非 text display、terminal writer 等断言失败。随后移除临时 worktree 并运行当前 GREEN：

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 worktree remove --force "$RED_ROOT"
bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 run build && bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/integration/config-acceptance/wp2-session-lifecycle.test.ts
```

Expected current: exit 0。

在同一 `describe` 内加入以下完整测试：

```ts
test('manual PreCompact block shows the reason and never requests a summary', async () => {
  await setup({})
  const h = sandbox!
  const trace = join(h.project, 'blocked-compact-trace')
  await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
    PreCompact: [{ hooks: [{
      type: 'command', command: `printf 'MANUAL_BLOCKED' >&2; exit 2`,
    }] }],
    SessionStart: [{ matcher: 'compact', hooks: [traceCommand('SessionStartCompact', trace)] }],
    PostCompact: [{ hooks: [traceCommand('PostCompact', trace)] }],
  } }))
  const m = mock!
  m.enqueue({ type: 'text', text: 'SEED_RESPONSE' })
  const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url })
  try {
    await pty.waitFor('/effort', 30_000)
    pty.write('seed conversation\r')
    await pty.waitFor('SEED_RESPONSE', 30_000)
    pty.write('/compact\r')
    await pty.waitFor('Compaction blocked by PreCompact hook', 30_000)
    expect(pty.output()).toContain('MANUAL_BLOCKED')
    expect(m.requests.filter(request => request.path === '/v1/messages')).toHaveLength(1)
    expect(await Bun.file(trace).exists()).toBe(false)
    pty.write('/exit\r')
    await pty.exited()
  } finally { await pty.kill().catch(() => {}) }
}, 60_000)

test('PTY cancel abandons a gated MessageDisplay before late release', async () => {
  await setup({})
  const h = sandbox!
  const m = mock!
  const displayTrace = join(h.project, 'cancel-display-trace')
  const started = join(h.project, 'cancel-display-started')
  const release = join(h.project, 'cancel-display-release')
  const finished = join(h.project, 'cancel-display-finished')
  await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
    MessageDisplay: [{ hooks: [{
      type: 'command',
      command: `input=$(cat); printf '%s\\n' "$input" >> '${displayTrace}'; printf started >> '${started}'; while [ ! -f '${release}' ]; do sleep 0.02; done; WP2_INPUT="$input" bun -e 'const i=JSON.parse(process.env.WP2_INPUT);console.log(JSON.stringify({hookSpecificOutput:{hookEventName:"MessageDisplay",displayContent:"LATE_AFTER_CANCEL"}}))'; printf 'finished\\n' >> '${finished}'`,
    }] }],
  } }))
  m.enqueue({ type: 'text', text: 'ORIGINAL_BEFORE_CANCEL\n', textChunks: ['ORIGINAL_BEFORE_CANCEL\n'] })
  const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url })
  try {
    await pty.waitFor('/effort', 30_000)
    pty.write('cancel display\r')
    const startDeadline = Date.now() + 5_000
    while (!await Bun.file(started).exists() && Date.now() < startDeadline) await Bun.sleep(10)
    expect(await Bun.file(started).exists()).toBe(true)
    pty.write('\x1b')
    await pty.waitFor('Request interrupted by user', 5_000)
    await writeFile(release, 'release')
    const finishDeadline = Date.now() + 5_000
    while (!await Bun.file(finished).exists() && Date.now() < finishDeadline) await Bun.sleep(10)
    expect(await Bun.file(finished).exists()).toBe(true)
    await Bun.sleep(200)
    expect(pty.rawOutput()).not.toContain('LATE_AFTER_CANCEL')
    const display = (await readFile(displayTrace, 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { final: boolean; delta: string })
    expect(display).toHaveLength(1)
    expect(display[0]).toMatchObject({ final: false, delta: 'ORIGINAL_BEFORE_CANCEL\n' })
    expect(display.some(event => event.final)).toBe(false)
    pty.write('/exit\r')
    await pty.exited()
  } finally {
    await writeFile(release, 'release').catch(() => {})
    await pty.kill().catch(() => {})
  }
}, 60_000)
```

该用例使用真实 dist REPL/PTY 和 force-sync gated command：带换行的首个 chunk 在 `message_stop` 前形成完整 non-final 批并被 gate，final 因前批 in-flight 而留在队列；Escape 先经过 `resetLoadingState()`，abandon 清掉排队 final，随后才释放 hook。缺少 reset 开头 abandon+clear 时，迟到 replacement 会重新进入 streaming UI，release 后还会发射 final；缺少 final 等前批的 pump 条件时，final 会在 Escape 前提前启动，两种缺陷都会被该用例捕获。

- [ ] **Step 3: 冻结 diff 并独立 whole-branch review**

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 status --short
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 diff --stat 1feb3d1d..HEAD
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 diff --check 1feb3d1d..HEAD
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 diff --name-only 1feb3d1d..HEAD
```

Expected: 只有 WP2-B 文件，四个 token fixture 未跟踪且未修改，无 whitespace error。用 `superpowers:requesting-code-review` 交给未参与实施的独立 reviewer，输入 spec、六个测试文件、全部 diff 和 checklist：

```text
1. 五种 source/cache/title/reload、SDK 默认 model 与 print resume/fork model、initial once/late、A/B、watcher 全状态 owner scoped；FileChanged 未冒充 aligned。
2. SDK/print SessionStart 时序、两 turn、初始无输入、init-only、print result barrier 排除 SessionStart 且最终全量 finalize、初始化前后失败、normal/return/close/abort/interrupt/retry、独立 signal/60s 上限。
3. Setup 仅 init/maintenance，print 保存 setupMessages 并将同一 displayMessages 用于初始调用和 late wrapper；PreCompact 三类 block、stdout 不进 instructions、10k；Post summary 和顺序。
4. sanitizer 全 allowlist/OSC9;4/拼接、无原文诊断；generator 与 OutsideREPL callback/command/HTTP 同 writer；notifications_disabled/matcher/权限/elicitation；测试有界等待但生产 Notification 仍 fire-and-forget。
5. REPL 行批/100ms/3 in-flight/final/abandoned，`resetLoadingState()` 开头 abandon+clear，真实 PTY 取消后释放无迟到 display/final；所有非交互形式 assistant/result、空 replacement、非 text block、失败原文；transcript/下一请求原文。
6. 真实 dist/marker/writer/model/transcript 证据与 live 边界；未改四 token fixture、WP2-C/D、MessageDisplay 计数。
```

Expected: 0 Critical/0 Important。发现必须登记 Finding ID、主责 spec、行号、复现、整改 commit；回到对应任务 RED→GREEN 后重审全分支。

- [ ] **Step 4: 全量测试先行并取得用户批准**

spec 第 5 章的结构修正已在本轮计划整改中完成：标题是 `## 5. 失败语义与工程取舍`，正文不变，frontmatter 继续保持 `status: draft`。执行者不得写回旧标题，也不得在用户批准前改为 `approved`。先运行全量门禁：

```bash
bun run test
bun run build
bun run typecheck
bun run test:integration
bun scripts/check-design-docs.ts
git diff --check
```

Expected: 全部 exit 0，unit runner 无 `Failed test files`，无新增 skip。

在请求矩阵批准前运行前置基线断言：

```bash
bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 -e '
import { readFile } from "node:fs/promises"
import { parse } from "yaml"
const matrix = parse(await readFile("fixtures/upstream-config/2.1.311/compatibility.yaml", "utf8"))
const counts = matrix.entries.reduce((out, entry) => { out[entry.status] = (out[entry.status] ?? 0) + 1; return out }, {})
if (counts.aligned !== 111 || counts["ignored-by-design"] !== 602 || counts.blocked !== 8 || counts.excluded !== 10) {
  throw new Error(`WP2-B prerequisite baseline is not 111/602/8/10: ${JSON.stringify(counts)}`)
}
'
```

若前置批次尚未完成其获批矩阵转换，此断言失败则 Task 6 停止，不得把其他 ID 算入 WP2-B 的 6 条变更，也不得伪造 117/596。向用户提交 HEAD、独立 review、上述真实结果、6 个待转 ID、117/596/8/10、620 IDs，以及“真实 provider/账号/桌面通知/live 未执行”。未获明确矩阵批准即停止，保持 ignored/draft。

- [ ] **Step 5: 批准后仅转换精确 6 个矩阵条目**

运行完整脚本：

```bash
bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 -e '
import { readFile, writeFile, access } from "node:fs/promises"
import { parse, stringify } from "yaml"
const ids = ["hook:SessionStart", "hook:SessionEnd", "hook:Setup", "hook:PreCompact", "hook:PostCompact", "hook:Notification"]
const tests = [
  "tests/wp2SessionStartHooks.test.ts", "tests/wp2SessionEndHooks.test.ts",
  "tests/wp2CompactNotificationHooks.test.ts", "tests/wp2MessageDisplayHooks.test.ts",
  "tests/integration/sdk/wp2-session-lifecycle.test.ts",
  "tests/integration/config-acceptance/wp2-session-lifecycle.test.ts",
]
const implementation = {
  "hook:SessionStart": ["src/utils/sessionStart.ts", "src/utils/hooks/fileChangedWatcher.ts", "src/utils/sdkQuery.ts", "src/cli/print.ts"],
  "hook:SessionEnd": ["src/utils/sessionStart.ts", "src/utils/gracefulShutdown.ts", "src/utils/sdkQuery.ts"],
  "hook:Setup": ["src/utils/sessionStart.ts", "src/main.tsx", "src/cli/print.ts"],
  "hook:PreCompact": ["src/utils/hooks.ts", "src/services/compact/compact.ts", "src/services/compact/autoCompact.ts", "src/services/compact/reactiveCompact.ts"],
  "hook:PostCompact": ["src/utils/hooks.ts", "src/services/compact/compact.ts"],
  "hook:Notification": ["src/services/notifier.ts", "src/utils/hooks.ts", "src/utils/hooks/terminalSequence.ts"],
}
const path = "fixtures/upstream-config/2.1.311/compatibility.yaml"
const document = parse(await readFile(path, "utf8"))
const selected = document.entries.filter(entry => ids.includes(entry.id))
if (selected.length !== 6) throw new Error("WP2-B requires exactly six IDs")
for (const test of tests) await access(test)
for (const entry of selected) {
  if (entry.status !== "ignored-by-design") throw new Error(`${entry.id} has unapproved starting status`)
  entry.status = "aligned"
  entry.verifiedVersion = "2.1.311"
  entry.currentReview = { by: "kimi", at: "2026-12-19", baseline: "2.1.311" }
  entry.spec = "upstream-session-lifecycle-hooks"
  entry.implementation = implementation[entry.id]
  entry.tests = tests
  entry.evidence = ["docs/superpowers/specs/2026-12-19-upstream-session-lifecycle-hooks-design.md", "fixtures/upstream-config/2.1.311/inventory.json", ...tests]
  entry.dimensions = {
    path: { status: "aligned", evidence: "公共 schema、真实 trigger 与 dist SDK/CLI/PTY 消费者一致" },
    type: { status: "aligned", evidence: "输入输出 Zod 与 owner scoped 类型一致；无平行协议" },
    default: { status: "aligned", evidence: "SessionEnd 1.5s/60s、MessageDisplay 10s、compact 10k 与既有默认均实测" },
    source: { status: "aligned", evidence: "settings/SDK callback/plugin/command/HTTP 来源按事件语义隔离" },
    precedence: { status: "aligned", evidence: "PreCompact block、Notification 不可 block、主错误优先；MessageDisplay 守卫不重复计数" },
    runtime: { status: "aligned", evidence: "真实 mock 请求、transcript、writer、marker、工具副作用与终态通过" },
  }
  entry.notes = "WP2-B 离线 mock 与真实 dist 验收；未执行真实 provider/账号/桌面通知/live"
  entry.exclusion = null
  entry.ownerBatch = 2
}
await writeFile(path, stringify(document))
const after = parse(await readFile(path, "utf8"))
if (after.entries.filter(entry => ids.includes(entry.id) && entry.status === "aligned").length !== 6) throw new Error("WP2-B conversion count mismatch")
'
```

将 spec、coverage、manifest、INDEX 的 `upstream-session-lifecycle-hooks` 状态精确改为 `approved`，然后运行：

```bash
bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 scripts/checkUpstreamConfigImplementationRoadmap.ts --write
bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 -e '
import { readFile } from "node:fs/promises"
import { parse } from "yaml"
const matrix = parse(await readFile("fixtures/upstream-config/2.1.311/compatibility.yaml", "utf8"))
const counts = matrix.entries.reduce((out, entry) => { out[entry.status] = (out[entry.status] ?? 0) + 1; return out }, {})
const expected = { aligned: 117, "ignored-by-design": 596, blocked: 8, excluded: 10 }
for (const [status, count] of Object.entries(expected)) if (counts[status] !== count) throw new Error(`${status}: ${counts[status]} != ${count}`)
const origin = JSON.parse(await readFile("fixtures/upstream-config/2.1.311/implementation-roadmap.origin.json", "utf8"))
if (!Array.isArray(origin.originalGapIds) || origin.originalGapIds.length !== 620 || new Set(origin.originalGapIds).size !== 620) throw new Error("Original 620 IDs changed")
console.log(JSON.stringify({ counts, originIds: origin.originalGapIds.length }))
'
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 diff --exit-code 1feb3d1d -- fixtures/upstream-config/2.1.311/implementation-roadmap.origin.json fixtures/upstream-config/env-consumers.json
```

- [ ] **Step 6: final/roadmap/design/diff 全门禁与最终提交**

```bash
bun run test
bun run build
bun run typecheck
bun run test:integration
bun scripts/check-design-docs.ts
bun scripts/checkUpstreamConfigCompatibility.ts --mode final
bun scripts/checkUpstreamConfigImplementationRoadmap.ts
git diff --check 1feb3d1d..HEAD
```

Expected: 所有命令 exit 0；design check 0 errors，warnings 按实际数量记录；无新增 skip、origin 不变。任何环境失败不得写成通过；修复或在可用环境重跑。

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 add fixtures/upstream-config/2.1.311/compatibility.yaml fixtures/upstream-config/2.1.311/implementation-roadmap.yaml docs/superpowers/specs/2026-12-19-upstream-session-lifecycle-hooks-design.md docs/superpowers/plans/2026-12-19-upstream-session-lifecycle-hooks.md docs/architecture/coverage/upstream-session-lifecycle-hooks.yaml docs/architecture/coverage/manifest.yaml docs/architecture/INDEX.md tests/integration/config-acceptance/wp2-session-lifecycle.test.ts
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 commit -m "Align WP2 session lifecycle hooks" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 status --short
```

Expected: 仅四个 token fixture 保持未跟踪；不 push，不合并。

## Self-Review

- C1：print 保存 `setupMessages`，`[...setupMessages, ...initialMessages]` 形成的同一 `displayMessages` 同时进入 `runHeadlessStreaming()` 与 late wrapper；Task 6 保留 Setup 真实请求断言和普通 print 负例。
- C2：SDK 使用 `options.model ?? getMainLoopModel()`，print resume/fork 在 `conversationRecovery.ts` 传 `getMainLoopModel()`；SDK 与 dist print 的四个 cache 字段存在性断言均未放宽。
- C3：SDK 与 print 的 turn result barrier 都排除 SessionStart，print 两处最终关闭仍无参数全量 finalize；SDK/print late initial 的真实两请求、顺序和显式 prompt 仅一次断言保留。
- C4：REPL `resetLoadingState()` 开头 abandon+clear；adapter 单测之外，Task 6 新增真实 dist PTY gated-hook 取消后释放证据，断言无迟到 replacement、无 final。
- I1：`runWithQueryScope<T>` 已声明为 `async`，返回 `Promise<T>` 并 adopt ALS callback 的同步或异步结果；Task 1 typecheck 门禁保留。
- I2：executor 实际的 `src/utils/hooks.ts` 中 `HookResult` 与 `AggregatedHookResult` 明确要求添加 `sessionTitle/title/reloadSkills`，`src/types/hooks.ts` schema/type assertion 同步。
- I3：interrupt 用例等待第一个模型请求，前两例失败均不产生请求；interrupt 不触发 SessionEnd、close 后总计两次的断言不变。
- I4：elicitation 测试用有界 `waitFor` 等待 Notification callback；生产 `void executeNotificationHooks(...)` fire-and-forget 语义不变。
- 命名一致性：测试 import、Task 1 Produces/实现、Task 2 Consumes/调用统一为 `captureLateSessionStartResponse(response, pluginId?): string | undefined` 与 `pollLateSessionStartResponses(): Promise<LateSessionStartPollResult>`；`LateSessionStartPollResult` 的 `messages/initialUserMessage` 字段一致。
- Spec §1/§3–§6 的 6 个转换项和 MessageDisplay 守卫分别由 Tasks 1–5 实现、Task 6 验收；owner、armed lease、blockedBy、writer、display copy 生命周期均有类型、失败路径和真实消费者证据，MessageDisplay 不重复计数，watch 注册不等于 FileChanged aligned。
- 占位符、代码 fence、命令与行号引用同步检查；六个测试文件与 coverage 一致，真实 provider/账号/桌面通知/live 均明确未执行。
- 独立审查已证明当前矩阵与 `1feb3d1d` 都是 111 aligned / 602 ignored-by-design / 8 blocked / 10 excluded，620 是 `originalGapIds` 数而非 ignored 状态数；Task 6 保持 111/602 硬前置、精确 6 IDs 转换和 117/596 目标，spec frontmatter 在用户批准前继续 draft。
- 第二轮 C-1：`pump()` 禁止 final 在已有 in-flight 时启动，Task 5 新增 final 等前批的确定性单测；真实 PTY chunk 与期望 delta 均为 `ORIGINAL_BEFORE_CANCEL\n`，保证 non-final gated → Escape abandon → release 后无 final。
- 第二轮 I-1：spec 第 5 章标题结构修正已完成且保持 draft，Task 6 Files/Step 4 不再安排或允许写回旧标题；最终门禁不再要求 0 diagnostics，而是 design check 0 errors、warnings 按实际数量记录。
- 第二轮 I-2：maintenance 退出码后立即断言最新真实请求包含 `SETUP_CONTEXT`，普通 print 不执行 Setup 的负例保留。
