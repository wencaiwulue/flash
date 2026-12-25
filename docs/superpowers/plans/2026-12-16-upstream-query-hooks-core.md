# WP2-A Query 执行骨架与核心 Hooks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复 Query hooks 的异常隔离、owner 路由与释放，完成 8 个 ignored 核心事件及 2 个 aligned 守卫的真实消费者和真实 dist 验收，并在独立终审与用户批准后达到 111 aligned / 602 ignored。

**Architecture:** 复用 `executeHooks()`、`executeHooksOutsideREPL()`、`all()`、工具/权限消费者和 `createSdkQuery()`，只在现有骨架上增加批级取消、每个 callback 的错误边界、ALS owner context 与 owner 分区 async registry。事件输出继续由现有 schema/aggregator 进入工具副作用、下一模型请求、stop 终态和 print/SDK 消息，不建立第二套协议或执行器。

**Tech Stack:** Bun、TypeScript、Zod、Node.js `AsyncLocalStorage`、React/Ink 现有 Query/CLI、真实 Bash 临时目录副作用、离线 `MockAnthropic`、dist SDK/CLI/PTY harness。

## Global Constraints

- 工作目录固定为 `/Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0`，开始 HEAD 为 `8d555b5c`；复用 PR #17 的分支 `worktree-upstream-config-b0`，不新建 stacked PR，不合并 main。
- 主责 spec 为 `docs/superpowers/specs/2026-12-16-upstream-query-hooks-core-design.md`；行为基线是上游 `2.1.311`，冻结证据 SHA-256 为 `85d8c08707fcfd1e78ffa0204eefbc6ec9e4fe22f375fb2767ef85d957ed3161`。
- 复用 `src/utils/hooks.ts`、`src/utils/generators.ts`、`src/utils/hooks/AsyncHookRegistry.ts`、`src/utils/sdkQueryScope.ts`、现有 toolHooks/permissions/QueryEngine 和 integration harness；不得新建第二套 hook 协议、schema 或通用执行器。
- `hookOwnerContext` 只接管 `sessionId`、`promptId`、`transcriptPath`、`cwd` 四项；host 继续读现有全局 getter，SDK 从 ALS owner store 读取。不得把 cost、usage、settings、abort controller 或事件 handler 塞进这个 context。本包事件没有 usage/cost 输入，Query result 的 usage/cost 并发归因及固定 usage 双 owner 验收移交 WP3，不新增死状态。
- AsyncHookRegistry 必须按 owner 过滤、只交付/清理当前 owner；失败可重试，print 的 host finalize 不得清 SDK owner。SDK 初始化失败、正常耗尽、return、close、abort 都要 finalize 当前 owner。
- PreToolUse/PostToolUse 已有正常路径测试不得改名重写成“新功能”；新增证据聚焦异常、规则优先级、context 下一请求、MCP output、owner、错误与终态。
- Stop 防循环使用固定默认 cap `8`，不新增 `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP` 或任何其他环境变量消费者，不扩大矩阵范围。
- 所有验收使用离线 mock Anthropic、临时 HOME/project、真实本地工具副作用、临时 command hook 或 fake shell；禁止真实 API/provider/账号/企业服务和真实凭据，禁止用未执行的 live/PTY 结果冒充通过。
- 不改四个未跟踪 `fixtures/token-count-0ec853c8c1b3.json`、`fixtures/token-count-54c3c22572a9.json`、`fixtures/token-count-6454eacc7a56.json`、`fixtures/token-count-b235897e0689.json`，也不得提交它们。
- 直接调用内部 `registerHookCallbacks()` 的测试必须注册 `{ type:'callback', callback: async (_input, _id, signal) => ... }`，`timeout` 属于单个 callback hook，第三参数直接是 `AbortSignal | undefined`；真实 dist SDK 测试保持公共裸函数与 `{ signal }` 适配，不修改 `registerSdkHooks()`。
- 不用 `test.skip`、空断言、静态源码存在性或矩阵状态代替行为验收；每个生产行为变更先观察对应 RED，再写最小 GREEN。
- `bun run test` 以逐文件顺序执行的退出码和无 `Failed test files` 为准，不只看最后一个文件的 pass 数；dist 测试前必须重新 build。
- Tasks 1–5 的 spec/coverage/manifest/INDEX 保持 draft；Task 6 独立 whole-branch review 达到 0 Critical/Important 且用户明确批准后，才可将指定 8 个 ignored 条目转 aligned 并将主责文档转 approved。
- 最终只转换 `PreToolUse`、`PostToolUse`、`PostToolUseFailure`、`PermissionRequest`、`PermissionDenied`、`UserPromptSubmit`、`Stop`、`StopFailure`；`PostToolBatch`、`UserPromptExpansion` 始终 aligned 且不重复计数。终态必须是 111 aligned / 602 ignored / 8 blocked / 10 excluded，原始 620 IDs 不变。
- 所有提交信息以 `Co-Authored-By: Kimi <noreply@anthropic.com>` 结尾；Tasks 1–5 不 push，Task 6 全部门禁通过后才推送 PR #17，保持 OPEN 不合并。

---

### Task 1: 共用 generator/callback 异常隔离、批级取消与有界诊断

**Files:**
- Modify: `src/utils/generators.ts:32-72`
- Modify: `src/utils/hooks.ts:2026-2094,2223-2244,2275-2284,2697-2725,2779-2826,3139-3197,5318-5374`
- Test: `tests/wp2HookExecutionIsolation.test.ts`

**Interfaces:**
- Consumes: 现有 `HookResult`、`AggregatedHookResult`、`createCombinedAbortSignal()`、`executeUserPromptSubmitHooks()`、`executeHooksOutsideREPL()`。
- Produces: `all<A>(generators: AsyncGenerator<A, void>[], concurrencyCap?: number, batchAbortController?: AbortController): AsyncGenerator<A, void>`；callback 失败只产生 `non_blocking_error`；`HookResult.plainTextOutput?: string` 与 `AggregatedHookResult.plainTextOutput?: string` 供 Task 4 使用。

- [ ] **Step 1: 写 scheduler、bad callback、命令回收和未知事件失败测试**

创建 `tests/wp2HookExecutionIsolation.test.ts`，完整内容如下：

```ts
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolUseContext } from '../src/Tool.ts'
import type { HookInput } from '../src/entrypoints/agentSdkTypes.ts'
import { all, toArray } from '../src/utils/generators.ts'
import {
  clearHookEventState,
  registerHookEventHandler,
  setAllHookEventsEnabled,
  type HookExecutionEvent,
} from '../src/utils/hooks/hookEvents.ts'

const home = mkdtempSync(join(tmpdir(), 'wp2-hook-isolation-'))
const originalHome = process.env.HOME
const originalConfigDir = process.env.CLAUDE_CONFIG_DIR
process.env.HOME = home
process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')

let executeUserPromptSubmitHooks: typeof import('../src/utils/hooks.ts').executeUserPromptSubmitHooks
let executeHooksOutsideREPL: typeof import('../src/utils/hooks.ts').executeHooksOutsideREPL
let getMatchingHooks: typeof import('../src/utils/hooks.ts').getMatchingHooks
let registerHookCallbacks: typeof import('../src/bootstrap/state.ts').registerHookCallbacks
let clearRegisteredHooks: typeof import('../src/bootstrap/state.ts').clearRegisteredHooks
let setIsInteractive: typeof import('../src/bootstrap/state.ts').setIsInteractive
let getDefaultAppState: typeof import('../src/state/AppStateStore.ts').getDefaultAppState
let release: (() => void) | undefined
let hookEvents: HookExecutionEvent[] = []

beforeAll(async () => {
  Object.assign(globalThis, {
    MACRO: {
      VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
      VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
    },
  })
  ;({
    executeUserPromptSubmitHooks,
    executeHooksOutsideREPL,
    getMatchingHooks,
  } = await import('../src/utils/hooks.ts'))
  ;({ registerHookCallbacks, clearRegisteredHooks, setIsInteractive } = await import('../src/bootstrap/state.ts'))
  ;({ getDefaultAppState } = await import('../src/state/AppStateStore.ts'))
  setIsInteractive(false)
})

beforeEach(() => {
  clearRegisteredHooks()
  clearHookEventState()
  hookEvents = []
  setAllHookEventsEnabled(true)
  registerHookEventHandler(event => hookEvents.push(event))
  release = undefined
})

afterAll(() => {
  release?.()
  clearRegisteredHooks()
  clearHookEventState()
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  rmSync(home, { recursive: true, force: true })
})

function context(abortController = new AbortController()): ToolUseContext {
  const appState = getDefaultAppState()
  return {
    abortController,
    getAppState: () => appState,
    setAppState: updater => Object.assign(appState, updater(appState)),
  } as unknown as ToolUseContext
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${path}`)
    await Bun.sleep(10)
  }
}

async function waitForCondition(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await Bun.sleep(5)
  }
}

describe('WP2-A execution isolation', () => {
  test('all closes every iterator and aborts the batch after rejection', async () => {
    const batch = new AbortController()
    let siblingClosed = false
    async function* failing(): AsyncGenerator<string, void> {
      yield 'first'
      throw new Error('scheduler failure')
    }
    async function* sibling(): AsyncGenerator<string, void> {
      try {
        yield 'sibling'
        yield 'sibling-must-not-complete'
      } finally {
        siblingClosed = true
      }
    }
    const iterator = all([failing(), sibling()], Infinity, batch)
    expect(await iterator.next()).toEqual({ done: false, value: 'first' })
    await expect(toArray(iterator)).rejects.toThrow('scheduler failure')
    expect(batch.signal.aborted).toBe(true)
    expect(siblingClosed).toBe(true)
  })

  test('all closes a yielded sibling on early return', async () => {
    let closed = false
    async function* one(): AsyncGenerator<string, void> {
      yield 'one'
    }
    async function* two(): AsyncGenerator<string, void> {
      try {
        yield 'two'
        yield 'two-again'
      } finally {
        closed = true
      }
    }
    const iterator = all([one(), two()], 2)
    await iterator.next()
    await iterator.return(undefined)
    expect(closed).toBe(true)
  })

  test('throwing and wrong-event callbacks are isolated without leaking secrets', async () => {
    const toolUseContext = context()
    release = registerHookCallbacks({
      UserPromptSubmit: [{
        hooks: [
          { type: 'callback', callback: async () => {
            throw new Error('SECRET_CALLBACK_MESSAGE')
          } },
          { type: 'callback', callback: async () => ({
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'allow',
            },
          }) },
          { type: 'callback', callback: async () => ({
            hookSpecificOutput: {
              hookEventName: 'UserPromptSubmit',
              additionalContext: 'GOOD_CALLBACK_CONTEXT',
            },
          }) },
        ],
      }],
    })

    const results = await toArray(executeUserPromptSubmitHooks(
      'prompt', 'default', toolUseContext,
    ))
    const serialized = JSON.stringify(results)
    expect(serialized).toContain('GOOD_CALLBACK_CONTEXT')
    expect(serialized).toContain('hook_error_during_execution')
    expect(serialized).not.toContain('SECRET_CALLBACK_MESSAGE')
    expect(results.some(result => result.additionalContexts?.includes('GOOD_CALLBACK_CONTEXT'))).toBe(true)
  })

  test('OutsideREPL callback diagnostics are bounded and secret-free', async () => {
    release = registerHookCallbacks({ UserPromptSubmit: [{ hooks: [{
      type: 'callback', callback: async () => {
        throw new Error('OUTSIDE_SECRET_' + 'x'.repeat(2_000))
      },
    }] }] })
    const results = await executeHooksOutsideREPL({
      hookInput: {
        session_id: 's', transcript_path: '/tmp/s.jsonl', cwd: '/tmp',
        hook_event_name: 'UserPromptSubmit', prompt: 'p',
        secret: 'INPUT_SECRET',
      } as unknown as HookInput,
      timeoutMs: 100,
      toolUseContext: context(),
    })
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ succeeded: false, blocked: false })
    expect(results[0]?.output).toBe('Callback failed for UserPromptSubmit')
    expect(results[0]!.output.length).toBeLessThan(160)
    expect(JSON.stringify(results)).not.toContain('OUTSIDE_SECRET')
    expect(JSON.stringify(results)).not.toContain('INPUT_SECRET')
    const response = hookEvents.find(event => event.type === 'response')
    expect(response).toMatchObject({
      outcome: 'error', output: 'Callback failed for UserPromptSubmit',
    })
    expect(response).not.toHaveProperty('exitCode')
    expect(JSON.stringify(response)).not.toContain('OUTSIDE_SECRET')
  })

  test('OutsideREPL success response preserves actual output without an exit code', async () => {
    release = registerHookCallbacks({ UserPromptSubmit: [{ hooks: [{
      type: 'callback', callback: async () => ({
        systemMessage: 'OUTSIDE_SUCCESS_OUTPUT',
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit', additionalContext: 'OUTSIDE_HSO',
        },
      }),
    }] }] })
    const results = await executeHooksOutsideREPL({
      hookInput: {
        session_id: 's', transcript_path: '/tmp/s.jsonl', cwd: '/tmp',
        hook_event_name: 'UserPromptSubmit', prompt: 'p',
      },
      timeoutMs: 100,
      toolUseContext: context(),
    })
    expect(results).toEqual([{
      command: 'callback', succeeded: true,
      output: 'OUTSIDE_SUCCESS_OUTPUT', blocked: false,
    }])
    expect(hookEvents.map(event => event.type)).toEqual(['started', 'response'])
    expect(hookEvents[1]).toMatchObject({
      type: 'response', output: 'OUTSIDE_SUCCESS_OUTPUT', outcome: 'success',
    })
    expect(hookEvents[1]).not.toHaveProperty('exitCode')
  })

  test.each(['parent-abort', 'timeout'] as const)(
    'OutsideREPL %s discards a normally returned late result',
    async mode => {
      const parent = new AbortController()
      let callbackSignal: AbortSignal | undefined
      release = registerHookCallbacks({ UserPromptSubmit: [{
        hooks: [{
          type: 'callback', timeout: mode === 'timeout' ? 0.02 : undefined,
          callback: async (_input, _id, signal) => {
            callbackSignal = signal
            if (!signal) throw new Error('Expected OutsideREPL callback signal')
            await new Promise<void>(resolve => {
              const timer = setTimeout(resolve, 5_000)
              signal.addEventListener('abort', () => {
                clearTimeout(timer)
                resolve()
              }, { once: true })
            })
            return {
              systemMessage: 'LATE_SYSTEM_MESSAGE',
              hookSpecificOutput: {
                hookEventName: 'UserPromptSubmit', additionalContext: 'LATE_HSO',
              },
            }
          },
        }],
      }] })
      const pending = executeHooksOutsideREPL({
        hookInput: {
          session_id: 's', transcript_path: '/tmp/s.jsonl', cwd: '/tmp',
          hook_event_name: 'UserPromptSubmit', prompt: 'p',
        },
        timeoutMs: 1_000,
        signal: parent.signal,
        toolUseContext: context(parent),
      })
      await waitForCondition(() => callbackSignal !== undefined)
      if (mode === 'parent-abort') parent.abort('outside-parent-abort')
      const results = await pending
      expect(callbackSignal?.aborted).toBe(true)
      expect(results).toEqual([{
        command: 'callback', succeeded: false,
        output: 'Hook cancelled', blocked: false,
      }])
      expect(JSON.stringify(results)).not.toContain('LATE_SYSTEM_MESSAGE')
      expect(JSON.stringify(results)).not.toContain('LATE_HSO')
      const response = hookEvents.find(event => event.type === 'response')
      expect(response).toMatchObject({ outcome: 'cancelled', output: 'Hook cancelled' })
      expect(JSON.stringify(response)).not.toContain('LATE_HSO')
      expect(response).not.toHaveProperty('exitCode')
    },
  )

  test('a bad callback cannot reject the batch and parent abort reaps a real command', async () => {
    const abortController = new AbortController()
    const toolUseContext = context(abortController)
    const started = join(home, 'command-started')
    const stopped = join(home, 'command-stopped')
    const command = `printf started > '${started}'; trap "printf stopped > '${stopped}'; exit 0" TERM INT; sleep 30 & wait $!`
    release = registerHookCallbacks({
      UserPromptSubmit: [{
        pluginRoot: '/tmp/wp2-isolation',
        pluginName: 'wp2-isolation',
        pluginId: 'wp2-isolation@local',
        hooks: [
          { type: 'callback', callback: async () => { throw new Error('bad callback') } },
          { type: 'command', command },
        ],
      }],
    })

    const iterator = executeUserPromptSubmitHooks('prompt', 'default', toolUseContext)
    let observedCallbackFailure = false
    try {
      while (!observedCallbackFailure) {
        const next = await iterator.next()
        expect(next.done).toBe(false)
        if (JSON.stringify(next.value).includes('hook_error_during_execution')) {
          observedCallbackFailure = true
        }
      }
      await waitForFile(started)
      abortController.abort()
      const remaining: import('../src/utils/hooks.ts').AggregatedHookResult[] = []
      while (true) {
        const next = await iterator.next()
        if (next.done) break
        remaining.push(next.value)
      }
      expect(JSON.stringify(remaining)).not.toContain('bad callback')
      await waitForFile(stopped)
      expect(readFileSync(stopped, 'utf8')).toBe('stopped')
    } finally {
      abortController.abort()
      await iterator.return(undefined)
    }
  })

  test('unknown events do not execute and matching errors are not silent no-ops', async () => {
    const secretInput = {
      session_id: 's', transcript_path: '/tmp/t', cwd: '/tmp',
      hook_event_name: 'UnknownHook', secret: 'DO_NOT_LEAK',
    } as unknown as HookInput
    const results = await executeHooksOutsideREPL({
      hookInput: secretInput,
      timeoutMs: 100,
      toolUseContext: context(),
    })
    expect(results).toEqual([{
      command: 'UnknownHook',
      succeeded: false,
      output: 'Unsupported hook event: UnknownHook',
      blocked: false,
    }])
    expect(JSON.stringify(results)).not.toContain('DO_NOT_LEAK')
    await expect(getMatchingHooks(
      undefined, 's', 'PreToolUse', null as unknown as HookInput,
    )).rejects.toThrow('Failed to match hooks for PreToolUse')
  })
})
```

- [ ] **Step 2: 观察 RED**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2HookExecutionIsolation.test.ts`
Expected: exit 1。`all` 不接受第三参数、bad callback rejection、未知事件返回 `[]`、matching error 被吞掉必须形成真实失败；parent-abort/timeout 的正常 return 当前被误报 success，且 success response 缺失或丢弃实际 output。若命令测试先于实现超时，finally 中的 abort 必须仍能回收子进程。

- [ ] **Step 3: 实现 scheduler 的关闭语义**

将 `src/utils/generators.ts` 中 `all()` 完整替换为：

```ts
// Run all generators concurrently up to a concurrency cap, yielding values as they come in
export async function* all<A>(
  generators: AsyncGenerator<A, void>[],
  concurrencyCap = Infinity,
  batchAbortController?: AbortController,
): AsyncGenerator<A, void> {
  const next = (generator: AsyncGenerator<A, void>) => {
    const promise: Promise<QueuedGenerator<A>> = generator
      .next()
      .then(({ done, value }) => ({
        done,
        value,
        generator,
        promise,
      }))
    return promise
  }
  const waiting = [...generators]
  const promises = new Set<Promise<QueuedGenerator<A>>>()

  try {
    while (promises.size < concurrencyCap && waiting.length > 0) {
      const generator = waiting.shift()!
      promises.add(next(generator))
    }

    while (promises.size > 0) {
      const { done, value, generator, promise } = await Promise.race(promises)
      promises.delete(promise)
      if (!done) {
        promises.add(next(generator))
        if (value !== undefined) yield value
      } else if (waiting.length > 0) {
        const nextGenerator = waiting.shift()!
        promises.add(next(nextGenerator))
      }
    }
  } finally {
    batchAbortController?.abort()
    await Promise.allSettled(generators.map(generator => generator.return(undefined)))
  }
}
```

- [ ] **Step 4: 实现事件校验、callback 错误边界和批级取消**

在 `src/utils/hooks.ts` 增加导入和两个结果字段：

```ts
import { HOOK_EVENTS } from 'src/entrypoints/sdk/coreTypes.js'
```

```ts
export interface HookResult {
  message?: HookResultMessage
  systemMessage?: string
  blockingError?: HookBlockingError
  outcome: 'success' | 'blocking' | 'non_blocking_error' | 'cancelled'
  preventContinuation?: boolean
  stopReason?: string
  permissionBehavior?: 'ask' | 'deny' | 'allow' | 'passthrough'
  hookPermissionDecisionReason?: string
  additionalContext?: string
  plainTextOutput?: string
  suppressOriginalPrompt?: boolean
  displayContent?: string
  initialUserMessage?: string
  updatedInput?: Record<string, unknown>
  updatedMCPToolOutput?: unknown
  permissionRequestResult?: PermissionRequestResult
  elicitationResponse?: ElicitationResponse
  watchPaths?: string[]
  elicitationResultResponse?: ElicitationResponse
  retry?: boolean
  hook: HookCommand | HookCallback | FunctionHook
}

export type AggregatedHookResult = {
  message?: HookResultMessage
  blockingError?: HookBlockingError
  preventContinuation?: boolean
  stopReason?: string
  hookPermissionDecisionReason?: string
  hookSource?: string
  permissionBehavior?: PermissionResult['behavior']
  additionalContexts?: string[]
  plainTextOutput?: string
  suppressOriginalPrompt?: boolean
  displayContent?: string
  initialUserMessage?: string
  updatedInput?: Record<string, unknown>
  updatedMCPToolOutput?: unknown
  permissionRequestResult?: PermissionRequestResult
  watchPaths?: string[]
  elicitationResponse?: ElicitationResponse
  elicitationResultResponse?: ElicitationResponse
  retry?: boolean
}
```

增加下列辅助函数：

```ts
function isKnownHookEvent(value: string): value is HookEvent {
  return (HOOK_EVENTS as readonly string[]).includes(value)
}

function unsupportedHookResult(hookEvent: string): HookOutsideReplResult {
  return {
    command: hookEvent,
    succeeded: false,
    output: `Unsupported hook event: ${hookEvent}`,
    blocked: false,
  }
}

function callbackFailure(
  hook: HookCallback,
  hookEvent: HookEvent,
  toolUseID: string,
  _error: unknown,
): HookResult {
  return {
    message: createAttachmentMessage({
      type: 'hook_error_during_execution',
      hookName: `${hookEvent}:Callback`,
      toolUseID,
      hookEvent,
      content: `Callback failed for ${hookEvent}`,
    }),
    outcome: 'non_blocking_error',
    hook,
  }
}
```

在 `executeHooks()` 的 `const hookEvent = hookInput.hook_event_name` 后立即加入：

```ts
  if (!isKnownHookEvent(hookEvent)) {
    yield {
      message: createAttachmentMessage({
        type: 'hook_error_during_execution',
        hookName: hookEvent,
        toolUseID,
        hookEvent,
        content: `Unsupported hook event: ${hookEvent}`,
      }),
      outcome: 'non_blocking_error',
      hook: { type: 'callback', callback: async () => ({}) },
    }
    return
  }
```

将 `executeHooks()` 的 matching 查询完整替换为：

```ts
  let matchingHooks: MatchedHook[]
  try {
    matchingHooks = (
      await getMatchingHooks(
        appState,
        sessionId,
        hookEvent,
        hookInput,
        toolUseContext?.options?.tools,
      )
    ).filter(
      ({ hook }) =>
        !skipModelHooks || (hook.type !== 'prompt' && hook.type !== 'agent'),
    )
  } catch {
    yield {
      message: createAttachmentMessage({
        type: 'hook_error_during_execution',
        hookName,
        toolUseID,
        hookEvent,
        content: `Failed to match hooks for ${hookEvent}`,
      }),
      outcome: 'non_blocking_error',
      hook: { type: 'callback', callback: async () => ({}) },
    }
    return
  }
```

将 callback generator 分支完整替换为：

```ts
    if (hook.type === 'callback') {
      const callbackTimeoutMs = hook.timeout ? hook.timeout * 1000 : timeoutMs
      const batchSignal = hookBatchAbortController.signal
      const { signal: abortSignal, cleanup } = createCombinedAbortSignal(signal, {
        signalB: batchSignal,
        timeoutMs: callbackTimeoutMs,
      })
      try {
        yield await executeHookCallback({
          toolUseID,
          hook,
          hookEvent,
          hookInput,
          signal: abortSignal,
          hookIndex,
          toolUseContext,
        })
      } catch (error) {
        yield abortSignal.aborted
          ? { outcome: 'cancelled', hook }
          : callbackFailure(hook, hookEvent, toolUseID, error)
      } finally {
        cleanup()
      }
      return
    }
```

在 `const hookPromises = matchingHooks.map(...)` 之前创建批 controller：

```ts
  const hookBatchAbortController = new AbortController()
```

command/prompt/agent/http 分支的 signal 创建改为：

```ts
    const { signal: abortSignal, cleanup } = createCombinedAbortSignal(signal, {
      signalB: hookBatchAbortController.signal,
      timeoutMs: commandTimeoutMs,
    })
```

在该分支现有 `try/catch` 后增加 `finally`，使每个 hook 的 timer/listener 都清理；整批 abort 只由 `all()` 的 finally 触发，避免先完成的 hook 误杀同批其他 hook：

```ts
    } finally {
      cleanup()
    }
  })
```

注意：这个 finally 结束的是每个 hook 的 generator，不是整个 `executeHooks()`；不得提前移动 `return` 或删除现有 catch 的结果映射。

将 `for await (const result of all(hookPromises))` 改为：

```ts
  for await (const result of all(hookPromises, Infinity, hookBatchAbortController)) {
```

在 non-JSON exit 0 的 yield 对象中增加 `plainTextOutput`，并在 aggregator 中向下游转发：

```ts
        yield {
          message: createAttachmentMessage({
            type: 'hook_success',
            hookName,
            toolUseID,
            hookEvent,
            content: result.stdout.trim(),
            stdout: result.stdout,
            stderr: result.stderr,
            exitCode: result.status,
            command: hookCommand,
            durationMs,
          }),
          plainTextOutput: result.stdout.trim() || undefined,
          outcome: 'success' as const,
          hook,
        }
```

```ts
    if (result.plainTextOutput) {
      yield { plainTextOutput: result.plainTextOutput }
    }
```

`executeHookCallback()` 在 `await hook.callback(...)` 后首先检查取消，再处理 JSON：

```ts
  if (signal.aborted) {
    return { outcome: 'cancelled', hook }
  }
```

将该函数末尾的返回改为基于实际 processed 结果的 outcome，错误事件名/非法输出不能伪装成 success：

```ts
  const failedMessage = processed.message?.type === 'attachment' && (
    processed.message.attachment.type === 'hook_error_during_execution' ||
    processed.message.attachment.type === 'hook_non_blocking_error'
  )
  return {
    ...processed,
    outcome: processed.blockingError
      ? 'blocking'
      : failedMessage ? 'non_blocking_error' : 'success',
    hook,
  }
```

将 `executeHooksOutsideREPL()` 的整个 callback 分支替换为以下代码。关键顺序是 callback await → 统一 abort 检查 → async/HSO/systemMessage 解析；取消响应不得携带迟到输出，catch 不读取原始 error message/name：

```ts
      if (hook.type === 'callback') {
        const callbackTimeoutMs = hook.timeout ? hook.timeout * 1000 : timeoutMs
        const callbackHookId = randomUUID()
        const { signal: abortSignal, cleanup } = createCombinedAbortSignal(
          signal,
          { timeoutMs: callbackTimeoutMs },
        )
        emitHookStarted(callbackHookId, hookName, hookEvent)

        try {
          const toolUseID = randomUUID()
          const json = await hook.callback(
            hookInput,
            toolUseID,
            abortSignal,
            hookIndex,
          )

          if (abortSignal.aborted) {
            emitHookResponse({
              hookId: callbackHookId, hookName, hookEvent,
              output: 'Hook cancelled', stdout: '', stderr: '',
              outcome: 'cancelled',
            })
            return {
              command: 'callback', succeeded: false,
              output: 'Hook cancelled', blocked: false,
            }
          }

          if (isAsyncHookJSONOutput(json)) {
            logForDebugging(
              `${hookName} [callback] returned async response, returning empty output`,
            )
            emitHookResponse({
              hookId: callbackHookId, hookName, hookEvent,
              output: '', stdout: '', stderr: '', outcome: 'success',
            })
            return {
              command: 'callback', succeeded: true, output: '', blocked: false,
            }
          }

          const output =
            hookEvent === 'WorktreeCreate' &&
            isSyncHookJSONOutput(json) &&
            json.hookSpecificOutput?.hookEventName === 'WorktreeCreate'
              ? json.hookSpecificOutput.worktreePath
              : hookEvent === 'Elicitation' || hookEvent === 'ElicitationResult'
                ? jsonStringify(json)
                : json.systemMessage || ''
          const blocked =
            isSyncHookJSONOutput(json) && json.decision === 'block'

          logForDebugging(`${hookName} [callback] completed successfully`)
          emitHookResponse({
            hookId: callbackHookId, hookName, hookEvent,
            output, stdout: '', stderr: '', outcome: 'success',
          })
          return { command: 'callback', succeeded: true, output, blocked }
        } catch {
          const cancelled = abortSignal.aborted
          const diagnostic = cancelled
            ? 'Hook cancelled'
            : `Callback failed for ${hookEvent}`
          logForDebugging(diagnostic, { level: 'error' })
          emitHookResponse({
            hookId: callbackHookId, hookName, hookEvent,
            output: diagnostic, stdout: '', stderr: '',
            outcome: cancelled ? 'cancelled' : 'error',
          })
          return {
            command: 'callback', succeeded: false,
            output: diagnostic, blocked: false,
          }
        } finally {
          cleanup()
        }
      }
```

该分支不得给 callback 填 `exitCode`。success response 的 `output` 必须使用刚计算的 `output`，不能固定为空串。

将 `getMatchingHooks()` 末尾的静默 catch 替换为：

```ts
  } catch {
    throw new Error(`Failed to match hooks for ${hookEvent}`)
  }
```

在 `executeHooksOutsideREPL()` 的 `const hookEvent = ...` 后及 matching 查询处分别使用：

```ts
  if (!isKnownHookEvent(hookEvent)) {
    return [unsupportedHookResult(hookEvent)]
  }
```

```ts
  let matchingHooks: MatchedHook[]
  try {
    matchingHooks = (
      await getMatchingHooks(appState, sessionId, hookEvent, hookInput)
    ).filter(
      ({ hook }) =>
        !modelStopHooksOnly || hook.type === 'prompt' || hook.type === 'agent',
    )
  } catch {
    return [{
      command: hookName,
      succeeded: false,
      output: `Failed to match hooks for ${hookEvent}`,
      blocked: false,
    }]
  }
```

- [ ] **Step 5: 运行定向测试与类型检查**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2HookExecutionIsolation.test.ts tests/headlessHooks.test.ts tests/b1HookTriggers.test.ts && bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 run typecheck`
Expected: 两个命令均 exit 0；无未处理 rejection，command-stopped 文件证明子进程已回收。

- [ ] **Step 6: 提交**

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 add src/utils/generators.ts src/utils/hooks.ts tests/wp2HookExecutionIsolation.test.ts
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 commit -m "Isolate WP2 hook execution failures" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

---

### Task 2: hookOwnerContext、owner 分区 AsyncHookRegistry 与 SDK/print finalize

**Files:**
- Create: `src/utils/hooks/hookOwnerContext.ts`
- Modify: `src/utils/hooks.ts:309-341`
- Modify: `src/utils/hooks/AsyncHookRegistry.ts`
- Modify: `src/utils/sdkQuery.ts:7-115,722-970,1209-1374`
- Modify: `src/utils/processUserInput/processTextPrompt.ts:19-34`
- Modify: `src/utils/processUserInput/processSlashCommand.tsx:470-478`
- Modify: `src/entrypoints/sdk/coreSchemas.ts:400-424`
- Modify: `src/entrypoints/sdk/coreTypes.generated.ts`（由生成器更新）
- Test: `tests/wp2HookOwnerScope.test.ts`

**Interfaces:**
- Consumes: `runWithParentSnapshot()`、`getQueryScope()`、`getScopedStore()`、`finalizeQueryScope()`、现有 `parentScope.withParentForCleanup()` 和 print host scope。
- Produces: `HookOwnerContext`、`setHookOwnerContext()`、`setHookOwnerPromptId()`、`getHookOwnerContext()`；registry API 保持原名并默认只操作 `getQueryScopeCacheKey()` 当前 owner。

- [ ] **Step 1: 写 owner payload、schema、registry 分区与重试测试**

创建 `tests/wp2HookOwnerScope.test.ts`：

```ts
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ShellCommand } from '../src/utils/ShellCommand.ts'
import {
  checkForAsyncHookResponses,
  clearAllAsyncHooks,
  finalizePendingAsyncHooks,
  getPendingAsyncHooks,
  registerPendingAsyncHook,
} from '../src/utils/hooks/AsyncHookRegistry.ts'
import {
  getHookOwnerContext,
  setHookOwnerContext,
  setHookOwnerPromptId,
} from '../src/utils/hooks/hookOwnerContext.ts'
import { createBaseHookInput } from '../src/utils/hooks.ts'
import { getPromptId, setPromptId } from '../src/bootstrap/state.ts'
import { finalizeQueryScope, runWithParentSnapshot } from '../src/utils/sdkQueryScope.ts'
import { HookInputSchema } from '../src/entrypoints/sdk/coreSchemas.ts'

const temp = mkdtempSync(join(tmpdir(), 'wp2-owner-'))
const owners = new Set<object>()

afterEach(() => {
  clearAllAsyncHooks()
  for (const owner of owners) finalizeQueryScope(owner)
  owners.clear()
})
afterEach(() => rmSync(temp, { recursive: true, force: true }))

function owner(): object {
  const value = {}
  owners.add(value)
  return value
}

function fakeShell(input: {
  status?: 'running' | 'completed' | 'killed'
  stdout?: string
  failFirstRead?: boolean
} = {}): ShellCommand {
  let status = input.status ?? 'running'
  let kills = 0
  let cleanups = 0
  let reads = 0
  const shell = {
    get status() { return status },
    result: Promise.resolve({ code: 0, stdout: '', stderr: '' }),
    taskOutput: {
      async getStdout() {
        reads++
        if (input.failFirstRead && reads === 1) throw new Error('transient stdout failure')
        return input.stdout ?? ''
      },
      getStderr() { return '' },
    },
    kill() { kills++; status = 'killed' },
    cleanup() { cleanups++ },
  }
  Object.assign(shell, {
    get kills() { return kills },
    get cleanups() { return cleanups },
  })
  return shell as unknown as ShellCommand
}

function register(shell: ShellCommand, processId: string): void {
  registerPendingAsyncHook({
    processId,
    hookId: `hook-${processId}`,
    asyncResponse: { async: true },
    hookName: 'UserPromptSubmit:Callback',
    hookEvent: 'UserPromptSubmit',
    command: 'fake-shell',
    shellCommand: shell,
  })
}

describe('WP2-A hook owner scope', () => {
  test('SDK ALS values never fall back to another owner and host has no SDK override', async () => {
    const a = owner()
    const b = owner()
    await runWithParentSnapshot(undefined, async () => {
      setHookOwnerContext({
        sessionId: 'session-a', promptId: 'prompt-a',
        transcriptPath: '/virtual/a.jsonl', cwd: '/virtual/a',
      })
      setHookOwnerPromptId('prompt-a-2')
      expect(createBaseHookInput()).toMatchObject({
        session_id: 'session-a', prompt_id: 'prompt-a-2',
        transcript_path: '/virtual/a.jsonl', cwd: '/virtual/a',
      })
      expect(getHookOwnerContext()?.sessionId).toBe('session-a')
      await Bun.sleep(1)
    }, a)
    await runWithParentSnapshot(undefined, async () => {
      expect(getHookOwnerContext()).toBeUndefined()
      setHookOwnerContext({
        sessionId: 'session-b', promptId: 'prompt-b',
        transcriptPath: '/virtual/b.jsonl', cwd: '/virtual/b',
      })
      expect(createBaseHookInput()).toMatchObject({
        session_id: 'session-b', prompt_id: 'prompt-b',
        transcript_path: '/virtual/b.jsonl', cwd: '/virtual/b',
      })
    }, b)
    expect(getHookOwnerContext()).toBeUndefined()
  })

  test('an existing owner with no promptId never falls back to a concurrent owner global', async () => {
    const a = owner()
    const b = owner()
    const previousPromptId = getPromptId()
    let markAReady!: () => void
    let markBDone!: () => void
    const aReady = new Promise<void>(resolve => { markAReady = resolve })
    const bDone = new Promise<void>(resolve => { markBDone = resolve })
    try {
      const queryA = runWithParentSnapshot(undefined, async () => {
        setHookOwnerContext({
          sessionId: 'session-a', promptId: undefined,
          transcriptPath: '/virtual/a.jsonl', cwd: '/virtual/a',
        })
        setPromptId('global-prompt-from-a')
        setHookOwnerPromptId('prompt-a')
        markAReady()
        await bDone
        expect(createBaseHookInput().prompt_id).toBe('prompt-a')
      }, a)
      await aReady
      const queryB = runWithParentSnapshot(undefined, async () => {
        setHookOwnerContext({
          sessionId: 'session-b', promptId: undefined,
          transcriptPath: '/virtual/b.jsonl', cwd: '/virtual/b',
        })
        expect(getPromptId()).toBe('global-prompt-from-a')
        expect(createBaseHookInput()).toMatchObject({
          session_id: 'session-b', transcript_path: '/virtual/b.jsonl', cwd: '/virtual/b',
        })
        expect(createBaseHookInput().prompt_id).toBeUndefined()
        expect(createBaseHookInput()).not.toHaveProperty('prompt_id')
      }, b)
      try {
        await queryB
      } finally {
        markBDone()
        await queryA
      }
    } finally {
      markBDone()
      setPromptId(previousPromptId)
    }
  })

  test('base hook schema accepts the runtime prompt_id', () => {
    const parsed = HookInputSchema().parse({
      session_id: 's', transcript_path: '/tmp/s.jsonl', cwd: '/tmp',
      prompt_id: 'p', hook_event_name: 'UserPromptSubmit', prompt: 'hello',
    })
    expect(parsed).toMatchObject({ prompt_id: 'p', prompt: 'hello' })
  })

  test('same process id is partitioned and finalizing A neither reads nor kills B', async () => {
    const a = owner()
    const b = owner()
    const shellA = fakeShell()
    const shellB = fakeShell()
    let intervalStopsA = 0
    let intervalStopsB = 0
    await runWithParentSnapshot(undefined, () => {
      register(shellA, 'shared')
      const pending = getPendingAsyncHooks()[0]!
      const stop = pending.stopProgressInterval
      pending.stopProgressInterval = () => { intervalStopsA++; stop() }
    }, a)
    await runWithParentSnapshot(undefined, async () => {
      register(shellB, 'shared')
      const pending = getPendingAsyncHooks()[0]!
      const stop = pending.stopProgressInterval
      pending.stopProgressInterval = () => { intervalStopsB++; stop() }
      expect(getPendingAsyncHooks()).toHaveLength(1)
      expect(getPendingAsyncHooks()[0]?.shellCommand).toBe(shellB)
    }, b)
    await runWithParentSnapshot(undefined, async () => {
      expect(getPendingAsyncHooks()).toHaveLength(1)
      expect(getPendingAsyncHooks()[0]?.shellCommand).toBe(shellA)
      await finalizePendingAsyncHooks()
      expect(getPendingAsyncHooks()).toEqual([])
      expect((shellA as unknown as { kills: number }).kills).toBe(1)
      expect(intervalStopsA).toBe(1)
      expect(intervalStopsB).toBe(0)
    }, a)
    await runWithParentSnapshot(undefined, async () => {
      expect(getPendingAsyncHooks()).toHaveLength(1)
      expect((shellB as unknown as { kills: number }).kills).toBe(0)
      expect(intervalStopsB).toBe(0)
      await finalizePendingAsyncHooks()
      expect(intervalStopsB).toBe(1)
    }, b)
  })

  test('host print finalize leaves every SDK owner pending', async () => {
    const sdkOwner = owner()
    const sdkShell = fakeShell()
    const hostShell = fakeShell()
    await runWithParentSnapshot(undefined, () => register(sdkShell, 'sdk'), sdkOwner)
    register(hostShell, 'host')
    await finalizePendingAsyncHooks()
    expect(getPendingAsyncHooks()).toEqual([])
    await runWithParentSnapshot(undefined, async () => {
      expect(getPendingAsyncHooks()).toHaveLength(1)
      expect((sdkShell as unknown as { kills: number }).kills).toBe(0)
    }, sdkOwner)
  })

  test('response polling is owner-local and respects per-owner deadline', async () => {
    const a = owner()
    const b = owner()
    await runWithParentSnapshot(undefined, () => register(fakeShell({
      status: 'completed', stdout: '{"systemMessage":"A_DONE"}\n',
    }), 'a'), a)
    await runWithParentSnapshot(undefined, async () => {
      register(fakeShell({ status: 'completed', stdout: '{"systemMessage":"B_DONE"}\n' }), 'b')
      expect(await checkForAsyncHookResponses()).toHaveLength(1)
      expect(getPendingAsyncHooks()).toEqual([])
    }, b)
    await runWithParentSnapshot(undefined, async () => {
      const responses = await checkForAsyncHookResponses()
      expect(responses).toHaveLength(1)
      expect(responses[0]?.response.systemMessage).toBe('A_DONE')
      expect(getPendingAsyncHooks()).toEqual([])
    }, a)
  })

  test('failed finalize remains retryable and successful peer cleanup is not repeated', async () => {
    const a = owner()
    const flaky = fakeShell({ status: 'completed', stdout: 'ok', failFirstRead: true })
    const healthy = fakeShell({ status: 'completed', stdout: 'ok' })
    await runWithParentSnapshot(undefined, async () => {
      register(flaky, 'flaky')
      register(healthy, 'healthy')
      await expect(finalizePendingAsyncHooks()).rejects.toThrow('Failed to finalize async hooks')
      expect(getPendingAsyncHooks().map(hook => hook.processId)).toEqual(['flaky'])
      expect((healthy as unknown as { cleanups: number }).cleanups).toBe(1)
      await finalizePendingAsyncHooks()
      expect(getPendingAsyncHooks()).toEqual([])
      expect((healthy as unknown as { cleanups: number }).cleanups).toBe(1)
      expect((flaky as unknown as { cleanups: number }).cleanups).toBe(1)
    }, a)
  })
})
```

- [ ] **Step 2: 观察 RED**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2HookOwnerScope.test.ts`
Expected: exit 1；`hookOwnerContext` 不存在、owner B 在 gate 重叠期间读取 A 的全局 promptId、`prompt_id` 被 schema 拒绝、同 processId 互相覆盖、host 清 SDK、失败 finalize 不能按 hook 重试且 interval 清理断言失败。

- [ ] **Step 3: 实现四项 owner context 并接入 payload/prompt 边界**

创建 `src/utils/hooks/hookOwnerContext.ts`：

```ts
import { getQueryScope, getScopedStore } from '../sdkQueryScope.js'

export type HookOwnerContext = Readonly<{
  sessionId: string
  promptId: string | undefined
  transcriptPath: string
  cwd: string
}>

type OwnerStore = { value: HookOwnerContext | undefined }
const ownerStoreKey = Symbol('wp2-hook-owner-context')

function store(): OwnerStore {
  return getScopedStore(ownerStoreKey, (): OwnerStore => ({ value: undefined }))
}

export function getHookOwnerContext(): HookOwnerContext | undefined {
  if (getQueryScope().id === 0) return undefined
  return store().value
}

export function setHookOwnerContext(context: HookOwnerContext): void {
  store().value = Object.freeze({ ...context })
}

export function setHookOwnerPromptId(promptId: string): void {
  const current = getHookOwnerContext()
  if (!current) return
  store().value = Object.freeze({ ...current, promptId })
}
```

在 `src/utils/hooks.ts` 导入 getter，并完整替换 `createBaseHookInput()`：

```ts
import { getHookOwnerContext } from './hooks/hookOwnerContext.js'
```

```ts
export function createBaseHookInput(
  permissionMode?: string,
  sessionId?: string,
  agentInfo?: { agentId?: string; agentType?: string },
): {
  session_id: string
  transcript_path: string
  cwd: string
  permission_mode?: string
  agent_id?: string
  agent_type?: string
  prompt_id?: string
} {
  const owner = getHookOwnerContext()
  const resolvedSessionId = sessionId ?? owner?.sessionId ?? getSessionId()
  const ownerMatchesSession = owner && resolvedSessionId === owner.sessionId
  const resolvedAgentType = agentInfo?.agentType ?? getMainThreadAgentType()
  const resolvedPromptId = owner ? owner.promptId : getPromptId() ?? undefined
  return {
    session_id: resolvedSessionId,
    transcript_path: ownerMatchesSession
      ? owner.transcriptPath
      : getTranscriptPathForSession(resolvedSessionId),
    cwd: owner?.cwd ?? getCwd(),
    permission_mode: permissionMode,
    agent_id: agentInfo?.agentId,
    agent_type: resolvedAgentType,
    ...(resolvedPromptId === undefined ? {} : { prompt_id: resolvedPromptId }),
  }
}
```

`resolvedPromptId` 的三元分支不可改回 `owner?.promptId ?? getPromptId()`：owner 对象存在即为 SDK 边界，哪怕其 `promptId` 是 `undefined` 也禁止读全局值；只有 host 无 owner 才走 getter。缺省使用条件展开，避免对象上保留 `prompt_id: undefined`。

在两个 prompt 边界保留原 `setPromptId(promptId)`，紧随其后加入：

```ts
setHookOwnerPromptId(promptId)
```

并分别在 `processTextPrompt.ts`、`processSlashCommand.tsx` 增加：

```ts
import { setHookOwnerPromptId } from '../hooks/hookOwnerContext.js'
```

在 `BaseHookInputSchema` 的 `cwd` 后增加并运行生成器：

```ts
    prompt_id: z.string().optional(),
```

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 scripts/generate-sdk-types.ts`

- [ ] **Step 4: 将 AsyncHookRegistry 改为 owner Map 与可重试 finalize**

将 `src/utils/hooks/AsyncHookRegistry.ts` 的全局 Map 替换为：

```ts
import { getQueryScopeCacheKey } from '../sdkQueryScope.js'

const pendingHooks = new Map<number, Map<string, PendingAsyncHook>>()

function hooksForOwner(ownerId: number, create = true): Map<string, PendingAsyncHook> {
  let hooks = pendingHooks.get(ownerId)
  if (!hooks && create) {
    hooks = new Map<string, PendingAsyncHook>()
    pendingHooks.set(ownerId, hooks)
  }
  return hooks ?? new Map<string, PendingAsyncHook>()
}

function currentOwnerHooks(): Map<string, PendingAsyncHook> {
  return hooksForOwner(getQueryScopeCacheKey())
}
```

在 `registerPendingAsyncHook()` 开头捕获 `ownerId`，progress getter 和写入都使用该 owner：

```ts
  const ownerId = getQueryScopeCacheKey()
  const ownerHooks = hooksForOwner(ownerId)
```

```ts
      const taskOutput = ownerHooks.get(processId)?.shellCommand?.taskOutput
```

```ts
  ownerHooks.set(processId, {
    processId,
    hookId,
    hookName,
    hookEvent,
    toolName,
    pluginId,
    command,
    startTime: Date.now(),
    timeout,
    responseAttachmentSent: false,
    shellCommand,
    stopProgressInterval,
  })
```

将读取 API 完整替换为：

```ts
export function getPendingAsyncHooks(
  ownerId = getQueryScopeCacheKey(),
): PendingAsyncHook[] {
  return Array.from(hooksForOwner(ownerId, false).values()).filter(
    hook => !hook.responseAttachmentSent,
  )
}
```

`checkForAsyncHookResponses()` 开头固定 owner 快照，之后 `pendingHooks.size/values/delete` 全部改用 `ownerHooks`：

```ts
  const ownerHooks = currentOwnerHooks()
  const pendingCount = ownerHooks.size
  logForDebugging(`Hooks: Found ${pendingCount} total hooks in registry`)
  const hooks = Array.from(ownerHooks.values())
```

在 `status !== 'completed'` 的 skip 之前加入 deadline：

```ts
      if (Date.now() - hook.startTime >= hook.timeout) {
        if (hook.shellCommand.status !== 'killed') hook.shellCommand.kill()
        await finalizeHook(hook, 1, 'cancelled')
        return { type: 'remove' as const, processId: hook.processId }
      }
```

 settled 结果处理使用：

```ts
    if (r.type === 'remove') {
      ownerHooks.delete(r.processId)
    } else if (r.type === 'response') {
      responses.push(r.payload)
      ownerHooks.delete(r.processId)
      if (r.isSessionStart) sessionStartCompleted = true
    }
```

`removeDeliveredAsyncHooks()` 只操作当前 owner：

```ts
export function removeDeliveredAsyncHooks(processIds: string[]): void {
  const ownerHooks = currentOwnerHooks()
  for (const processId of processIds) {
    const hook = ownerHooks.get(processId)
    if (hook?.responseAttachmentSent) {
      hook.stopProgressInterval()
      ownerHooks.delete(processId)
    }
  }
}
```

将 finalize/clear 完整替换为：

```ts
export async function finalizePendingAsyncHooks(): Promise<void> {
  const ownerId = getQueryScopeCacheKey()
  const ownerHooks = currentOwnerHooks()
  const hooks = Array.from(ownerHooks.values())
  const settled = await Promise.allSettled(hooks.map(async hook => {
    if (hook.shellCommand?.status === 'completed') {
      const result = await hook.shellCommand.result
      await finalizeHook(
        hook,
        result.code,
        result.code === 0 ? 'success' : 'error',
      )
    } else {
      if (hook.shellCommand && hook.shellCommand.status !== 'killed') {
        hook.shellCommand.kill()
      }
      await finalizeHook(hook, 1, 'cancelled')
    }
    if (ownerHooks.get(hook.processId) === hook) {
      ownerHooks.delete(hook.processId)
    }
  }))
  if (ownerHooks.size === 0) pendingHooks.delete(ownerId)
  const errors = settled.flatMap(result =>
    result.status === 'rejected' ? [result.reason] : [],
  )
  if (errors.length > 0) {
    throw new AggregateError(errors, 'Failed to finalize async hooks')
  }
}

export function clearAllAsyncHooks(): void {
  for (const ownerHooks of pendingHooks.values()) {
    for (const hook of ownerHooks.values()) {
      hook.stopProgressInterval()
      if (hook.shellCommand && hook.shellCommand.status !== 'killed') {
        hook.shellCommand.kill()
      }
      hook.shellCommand?.cleanup()
    }
  }
  pendingHooks.clear()
}
```

- [ ] **Step 5: 在 SDK 初始化与 cleanup 中绑定 owner**

在 `src/utils/sdkQuery.ts` 增加：

```ts
import {
  getHookOwnerContext,
  setHookOwnerContext,
} from './hooks/hookOwnerContext.js'
import { finalizePendingAsyncHooks } from './hooks/AsyncHookRegistry.js'
import { getSessionId } from '../bootstrap/state.js'
```

`getSessionId` 应并入现有 `../bootstrap/state.js` 导入列表，不建立重复 import。

在 session resolve/switch 之后、`enableConfigs()` 之前加入：

```ts
      const ownerSessionId = resolvedSession?.id ?? getSessionId()
      setHookOwnerContext({
        sessionId: ownerSessionId,
        promptId: undefined,
        transcriptPath: getTranscriptPathForSession(ownerSessionId),
        cwd,
      })
```

并从 `./sessionStorage.js` 的现有导入中增加 `getTranscriptPathForSession`。

在 cleanup flags 中增加 `let asyncHooksCleanupDone = false`，并在 `hooksReleaseDone` 的 attempt 之前加入独立阶段：

```ts
      await attempt(
        () => asyncHooksCleanupDone,
        () => {
          asyncHooksCleanupDone = true
        },
        () => finalizePendingAsyncHooks(),
      )
```

该位置保证 cleanup 已在 `parentScope.withParentForCleanup()` 的 ALS 中运行；print 两个现有 `finalizePendingAsyncHooks()` 调用不改代码，host scope 自然只清 owner 0。

- [ ] **Step 6: 运行 owner、现有生命周期回归和类型检查**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2HookOwnerScope.test.ts tests/sdkQueryScopeMemoize.test.ts tests/sdkQueryLifecycle.test.ts tests/sdkQueryCleanupOwnership.test.ts tests/sdkQueryPrimaryError.test.ts && bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 run typecheck`
Expected: 全部 exit 0；已有 cleanup 重试与首业务错误优先语义不变。

- [ ] **Step 7: 提交**

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 add src/utils/hooks/hookOwnerContext.ts src/utils/hooks.ts src/utils/hooks/AsyncHookRegistry.ts src/utils/sdkQuery.ts src/utils/processUserInput/processTextPrompt.ts src/utils/processUserInput/processSlashCommand.tsx src/entrypoints/sdk/coreSchemas.ts src/entrypoints/sdk/coreTypes.generated.ts tests/wp2HookOwnerScope.test.ts
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 commit -m "Partition WP2 hook state by query owner" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

---

### Task 3: 工具与权限真实消费者验收及 PermissionDenied verdict 守卫

**Files:**
- Modify: `src/types/permissions.ts:305-309`
- Modify: `src/utils/permissions/permissions.ts:903-911`
- Modify: `src/services/tools/toolExecution.ts:1073-1101`
- Modify: `scripts/externalFeatureProfile.ts`
- Modify: `tests/externalFeatures.test.ts`
- Test: `tests/wp2ToolPermissionHooks.test.ts`

**Interfaces:**
- Consumes: Task 1 的 callback 隔离、Task 2 的 owner registry、真实 `createSdkHarness`、in-process MCP helper。
- Produces: classifier decision reason 可选 `verdict?: 'deny'`；`runPermissionDeniedHooksForDecision(...): Promise<boolean>` 只对有明确 verdict 的 auto-mode denial 执行 hooks 并返回 retry。

- [ ] **Step 1: 写规则 deny、下一请求 context、真实 failure/MCP 与权限测试**

创建 `tests/wp2ToolPermissionHooks.test.ts`：

```ts
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Tool, ToolUseContext } from '../src/Tool.ts'
import type { AssistantMessage } from '../src/types/message.ts'
import type { PermissionDecision } from '../src/types/permissions.ts'
import type { Options } from '../src/entrypoints/sdk/runtimeTypes.ts'
import { registerHookCallbacks, clearRegisteredHooks, setIsInteractive } from '../src/bootstrap/state.ts'
import { getDefaultAppState } from '../src/state/AppStateStore.ts'
import { hasPermissionsToUseTool } from '../src/utils/permissions/permissions.ts'
import { runPermissionDeniedHooksForDecision } from '../src/services/tools/toolExecution.ts'
import { createSdkHarness, type SdkHarness } from './integration/support/sdk.ts'
import { createFormElicitationEchoServer } from './integration/support/mcp.ts'

const TIMEOUT = 25_000
let harness: SdkHarness | undefined
let release: (() => void) | undefined

beforeEach(() => setIsInteractive(false))
afterEach(async () => {
  release?.()
  release = undefined
  clearRegisteredHooks()
  await harness?.cleanup()
  harness = undefined
})

async function missing(path: string): Promise<void> {
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
}

function requests(h: SdkHarness) {
  return h.mock.requests.filter(request => request.path === '/v1/messages')
}

function permissionContext(): {
  context: ToolUseContext
  appState: ReturnType<typeof getDefaultAppState>
} {
  const appState = getDefaultAppState()
  Object.assign(appState.toolPermissionContext, {
    mode: 'default',
    shouldAvoidPermissionPrompts: true,
  })
  const context = {
    abortController: new AbortController(),
    getAppState: () => appState,
    setAppState: (updater: (previous: typeof appState) => typeof appState) => {
      Object.assign(appState, updater(appState))
    },
  } as unknown as ToolUseContext
  return { context, appState }
}

const askTool = {
  name: 'Bash',
  async checkPermissions() {
    return { behavior: 'ask' as const, message: 'offline permission required' }
  },
} as unknown as Tool

describe('WP2-A real tool and permission consumers', () => {
  test('settings deny wins over PreToolUse allow and no file is written', async () => {
    harness = await createSdkHarness({
      projectSettings: { permissions: { deny: ['Bash(*)'] } },
    })
    const h = harness
    const output = join(h.sandbox.project, 'rule-denied.txt')
    h.mock.enqueue(
      { type: 'tool_use', id: 'wp2-rule-deny', name: 'Bash', input: {
        command: `printf bad > '${output}'`, description: 'rule denial',
      } },
      { type: 'text', text: 'RULE_DENY_DONE' },
    )
    const query = h.track(h.sdk.query({
      prompt: 'attempt the denied command',
      options: {
        ...h.baseOptions, tools: ['Bash'], persistSession: false,
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [async () => ({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse', permissionDecision: 'allow',
            permissionDecisionReason: 'hook must not override rule deny',
          },
        })] }] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    await missing(output)
    expect(requests(h)).toHaveLength(2)
    const second = JSON.stringify(requests(h)[1]?.body)
    expect(second).toContain('wp2-rule-deny')
    expect(second).toContain('"is_error":true')
  }, TIMEOUT)

  test('PostToolUse context and updated MCP output reach the next real request', async () => {
    harness = await createSdkHarness()
    const h = harness
    const server = createFormElicitationEchoServer(h.sdk, 'ORIGINAL_MCP_OUTPUT', [])
    h.mock.enqueue(
      { type: 'tool_use', id: 'wp2-post-mcp', name: 'mcp__mock__echo', input: { text: 'input' } },
      { type: 'text', text: 'POST_MCP_DONE' },
    )
    const query = h.track(h.sdk.query({
      prompt: 'call MCP',
      options: {
        ...h.baseOptions, tools: [], allowedTools: ['mcp__mock__echo'],
        mcpServers: { mock: server }, persistSession: false,
        hooks: { PostToolUse: [{ matcher: 'mcp__mock__echo', hooks: [async () => ({
          hookSpecificOutput: {
            hookEventName: 'PostToolUse',
            additionalContext: 'POST_CONTEXT_NEXT_REQUEST',
            updatedMCPToolOutput: {
              content: [{ type: 'text', text: 'UPDATED_MCP_OUTPUT' }],
            },
          },
        })] }] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    expect(requests(h)).toHaveLength(2)
    const second = JSON.stringify(requests(h)[1]?.body)
    expect(second).toContain('POST_CONTEXT_NEXT_REQUEST')
    expect(second).toContain('UPDATED_MCP_OUTPUT')
    expect(second).not.toContain('ORIGINAL_MCP_OUTPUT')
  }, TIMEOUT)

  test('PostToolUse timeout and abort discard late output at the real consumer', async () => {
    for (const mode of ['timeout', 'abort'] as const) {
      await harness?.cleanup()
      harness = await createSdkHarness()
      const h = harness
      const parent = new AbortController()
      let postSignal: AbortSignal | undefined
      h.mock.enqueue(
        { type: 'tool_use', id: `post-${mode}`, name: 'Bash', input: {
          command: 'printf ORIGINAL_POST_OUTPUT', description: 'post cancel guard',
        } },
        ...(mode === 'timeout' ? [{ type: 'text' as const, text: 'POST_TIMEOUT_DONE' }] : []),
      )
      const query = h.track(h.sdk.query({
        prompt: `post ${mode}`,
        options: {
          ...h.baseOptions, tools: ['Bash'], allowedTools: ['Bash'],
          persistSession: false, abortController: parent,
          hooks: { PostToolUse: [{
            matcher: 'Bash', timeout: mode === 'timeout' ? 0.02 : undefined,
            hooks: [async (_input, _id, { signal }) => {
              postSignal = signal
              await new Promise<void>(resolve => {
                const timer = setTimeout(resolve, 5_000)
                signal.addEventListener('abort', () => {
                  clearTimeout(timer)
                  resolve()
                }, { once: true })
              })
              return { hookSpecificOutput: {
                hookEventName: 'PostToolUse', additionalContext: 'LATE_POST_CONTEXT',
              } }
            }],
          }] },
        },
      }))
      const pending = h.collect(query)
      await h.waitFor(() => postSignal !== undefined)
      if (mode === 'abort') parent.abort('post-parent-abort')
      const result = await pending
      expect(postSignal?.aborted).toBe(true)
      expect(JSON.stringify(result.messages)).not.toContain('LATE_POST_CONTEXT')
      if (mode === 'timeout') {
        expect(result.error).toBeUndefined()
        expect(requests(h)).toHaveLength(2)
        const second = JSON.stringify(requests(h)[1]?.body)
        expect(second).toContain('ORIGINAL_POST_OUTPUT')
        expect(second).not.toContain('LATE_POST_CONTEXT')
      } else {
        expect(requests(h)).toHaveLength(1)
        expect(JSON.stringify(requests(h))).not.toContain('LATE_POST_CONTEXT')
      }
    }
  }, TIMEOUT)

  test('PostToolUseFailure preserves the shell error and injects context', async () => {
    harness = await createSdkHarness()
    const h = harness
    let observed: Record<string, unknown> | undefined
    h.mock.enqueue(
      { type: 'tool_use', id: 'wp2-failure', name: 'Bash', input: {
        command: "printf 'ORIGINAL_SHELL_FAILURE' >&2; exit 7", description: 'fail offline',
      } },
      { type: 'text', text: 'FAILURE_CONTEXT_DONE' },
    )
    const query = h.track(h.sdk.query({
      prompt: 'run failing shell',
      options: {
        ...h.baseOptions, tools: ['Bash'], allowedTools: ['Bash'], persistSession: false,
        hooks: { PostToolUseFailure: [{ matcher: 'Bash', hooks: [async input => {
          observed = input as unknown as Record<string, unknown>
          return { hookSpecificOutput: {
            hookEventName: 'PostToolUseFailure',
            additionalContext: 'FAILURE_CONTEXT_NEXT_REQUEST',
          } }
        }] }] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    expect(observed).toMatchObject({ tool_use_id: 'wp2-failure', is_interrupt: false })
    expect(String(observed?.error)).toContain('ORIGINAL_SHELL_FAILURE')
    const second = JSON.stringify(requests(h)[1]?.body)
    expect(second).toContain('ORIGINAL_SHELL_FAILURE')
    expect(second).toContain('FAILURE_CONTEXT_NEXT_REQUEST')
    expect(second).toContain('"is_error":true')
  }, TIMEOUT)

  test('PostToolUseFailure block reaches the next request without replacing the tool error', async () => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.enqueue(
      { type: 'tool_use', id: 'failure-block', name: 'Bash', input: {
        command: "printf 'FAILURE_BLOCK_ORIGINAL' >&2; exit 9", description: 'failure block',
      } },
      { type: 'text', text: 'FAILURE_BLOCK_DONE' },
    )
    const query = h.track(h.sdk.query({
      prompt: 'failure block',
      options: {
        ...h.baseOptions, tools: ['Bash'], allowedTools: ['Bash'], persistSession: false,
        hooks: { PostToolUseFailure: [{ matcher: 'Bash', hooks: [async () => ({
          decision: 'block', reason: 'FAILURE_BLOCK_REASON',
          hookSpecificOutput: { hookEventName: 'PostToolUseFailure' },
        })] }] },
      },
    }))
    expect((await h.collect(query)).error).toBeUndefined()
    expect(requests(h)).toHaveLength(2)
    const second = JSON.stringify(requests(h)[1]?.body)
    expect(second).toContain('FAILURE_BLOCK_ORIGINAL')
    expect(second).toContain('FAILURE_BLOCK_REASON')
    expect(second).toContain('"is_error":true')
  }, TIMEOUT)

  test('PostToolUseFailure timeout and cancel preserve the original error and drop late context', async () => {
    for (const mode of ['timeout', 'cancel'] as const) {
      await harness?.cleanup()
      harness = await createSdkHarness()
      const h = harness
      const parent = new AbortController()
      let failureSignal: AbortSignal | undefined
      h.mock.enqueue(
        { type: 'tool_use', id: `failure-${mode}`, name: 'Bash', input: {
          command: "printf 'FAILURE_CANCEL_ORIGINAL' >&2; exit 6", description: 'failure cancel',
        } },
        ...(mode === 'timeout' ? [{ type: 'text' as const, text: 'FAILURE_TIMEOUT_DONE' }] : []),
      )
      const query = h.track(h.sdk.query({
        prompt: `failure ${mode}`,
        options: {
          ...h.baseOptions, tools: ['Bash'], allowedTools: ['Bash'],
          persistSession: false, abortController: parent,
          hooks: { PostToolUseFailure: [{
            matcher: 'Bash', timeout: mode === 'timeout' ? 0.02 : undefined,
            hooks: [async (_input, _id, { signal }) => {
              failureSignal = signal
              await new Promise<void>(resolve => {
                const timer = setTimeout(resolve, 5_000)
                signal.addEventListener('abort', () => {
                  clearTimeout(timer)
                  resolve()
                }, { once: true })
              })
              return { hookSpecificOutput: {
                hookEventName: 'PostToolUseFailure', additionalContext: 'LATE_FAILURE_CONTEXT',
              } }
            }],
          }] },
        },
      }))
      const pending = h.collect(query)
      await h.waitFor(() => failureSignal !== undefined)
      if (mode === 'cancel') parent.abort('failure-parent-abort')
      const result = await pending
      expect(failureSignal?.aborted).toBe(true)
      expect(JSON.stringify(result.messages)).toContain('FAILURE_CANCEL_ORIGINAL')
      expect(JSON.stringify(result.messages)).not.toContain('LATE_FAILURE_CONTEXT')
      if (mode === 'timeout') {
        expect(result.error).toBeUndefined()
        expect(requests(h)).toHaveLength(2)
        const second = JSON.stringify(requests(h)[1]?.body)
        expect(second).toContain('FAILURE_CANCEL_ORIGINAL')
        expect(second).not.toContain('LATE_FAILURE_CONTEXT')
      } else {
        expect(requests(h)).toHaveLength(1)
      }
    }
  }, TIMEOUT)

  test('PermissionRequest applies updatedInput, session updates and interrupt denial', async () => {
    const first = permissionContext()
    release = registerHookCallbacks({ PermissionRequest: [{ matcher: 'Bash', hooks: [{
      type: 'callback', callback: async () => ({
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: {
            behavior: 'allow',
            updatedInput: { command: 'printf updated' },
            updatedPermissions: [{
              type: 'addRules', behavior: 'allow', destination: 'session',
              rules: [{ toolName: 'Bash', ruleContent: 'printf *' }],
            }],
          },
        },
      }),
    }] }] })
    const allowed = await hasPermissionsToUseTool(
      askTool, { command: 'printf original' }, first.context,
      {} as AssistantMessage, 'permission-allow',
    )
    expect(allowed).toMatchObject({ behavior: 'allow', updatedInput: { command: 'printf updated' } })
    expect(JSON.stringify(first.appState.toolPermissionContext)).toContain('printf *')
    release()
    clearRegisteredHooks()

    const second = permissionContext()
    release = registerHookCallbacks({ PermissionRequest: [{ matcher: 'Bash', hooks: [{
      type: 'callback', callback: async () => ({
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: {
            behavior: 'deny', message: 'INTERRUPT_FROM_PERMISSION', interrupt: true,
          },
        },
      }),
    }] }] })
    const denied = await hasPermissionsToUseTool(
      askTool, { command: 'printf denied' }, second.context,
      {} as AssistantMessage, 'permission-deny',
    )
    expect(denied).toMatchObject({ behavior: 'deny', message: 'INTERRUPT_FROM_PERMISSION' })
    expect(second.context.abortController.signal.aborted).toBe(true)
  })

  test.each([
    { verdict: true, expectedCalls: 1, expectRetry: true },
    { verdict: false, expectedCalls: 0, expectRetry: false },
  ])('real dist auto-mode denial with verdict=$verdict drives the correct retry consumer', async ({
    verdict, expectedCalls, expectRetry,
  }) => {
    harness = await createSdkHarness()
    const h = harness
    const retryMessage =
      'The PermissionDenied hook indicated this command is now approved. You may retry it if you would like.'
    const output = join(h.sandbox.project, `auto-denied-${verdict}.txt`)
    let hookCalls = 0
    let mainRequests = 0
    h.mock.setRouter(request => {
      const classifier = (request.body?.tool_choice as { name?: string } | undefined)?.name === 'classify_result'
      if (classifier) {
        return verdict
          ? { type: 'tool_use', id: 'classifier-deny', name: 'classify_result', input: {
              thinking: 'unsafe offline action', shouldBlock: true, reason: 'DIST_AUTO_CLASSIFIER_DENY',
            } }
          : { type: 'error', status: 500, body: {
              type: 'error', error: { type: 'api_error', message: 'DIST_CLASSIFIER_UNAVAILABLE' },
            } }
      }
      mainRequests++
      if (mainRequests === 1) {
        return { type: 'tool_use', id: `auto-denial-${verdict}`, name: 'Bash', input: {
          command: `printf denied > '${output}'`, description: 'auto classifier denial',
        } }
      }
      return { type: 'text', text: `AUTO_DENIAL_DONE_${verdict}` }
    })
    const query = h.track(h.sdk.query({
      prompt: 'exercise real auto-mode denial',
      options: {
        ...h.baseOptions,
        env: { ...h.baseOptions.env, CLAUDE_CODE_MAX_RETRIES: '0' },
        // auto is an internal permission mode: the public Zod schema intentionally
        // remains unchanged; this cast reaches the real dist runToolUse consumer.
        permissionMode: 'auto' as unknown as Options['permissionMode'],
        tools: ['Bash'], persistSession: false,
        hooks: { PermissionDenied: [{ matcher: 'Bash', hooks: [async () => {
          hookCalls++
          return { hookSpecificOutput: { hookEventName: 'PermissionDenied', retry: true } }
        }] }] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    expect(hookCalls).toBe(expectedCalls)
    await missing(output)
    const main = requests(h).filter(request =>
      (request.body?.tool_choice as { name?: string } | undefined)?.name !== 'classify_result',
    )
    expect(main).toHaveLength(2)
    const second = JSON.stringify(main[1]?.body)
    expect(second).toContain(`auto-denial-${verdict}`)
    expect(second).toContain('"is_error":true')
    if (expectRetry) expect(second).toContain(retryMessage)
    else expect(second).not.toContain(retryMessage)
  }, TIMEOUT)

  test('PermissionDenied retry runs only for an explicit auto-mode verdict', async () => {
    const { context } = permissionContext()
    let calls = 0
    release = registerHookCallbacks({ PermissionDenied: [{ matcher: 'Bash', hooks: [{
      type: 'callback', callback: async () => {
        calls++
        return { hookSpecificOutput: { hookEventName: 'PermissionDenied', retry: true } }
      },
    }] }] })
    const withoutVerdict: PermissionDecision = {
      behavior: 'deny', message: 'classifier unavailable',
      decisionReason: {
        type: 'classifier', classifier: 'auto-mode', reason: 'Classifier unavailable',
      },
    }
    expect(await runPermissionDeniedHooksForDecision(
      askTool, 'denied-no-verdict', { command: 'false' }, withoutVerdict, context, 'auto',
    )).toBe(false)
    expect(calls).toBe(0)

    const withVerdict: PermissionDecision = {
      behavior: 'deny', message: 'classifier denied',
      decisionReason: {
        type: 'classifier', classifier: 'auto-mode', reason: 'unsafe', verdict: 'deny',
      },
    }
    expect(await runPermissionDeniedHooksForDecision(
      askTool, 'denied-verdict', { command: 'false' }, withVerdict, context, 'auto',
    )).toBe(true)
    expect(calls).toBe(1)
  })
})
```

在同一文件的 `describe` 末尾、最后一个 `})` 之前继续加入以下测试，覆盖 ask、continue、timeout/cancel 和 `is_interrupt`：

```ts
  test('PreToolUse ask uses updated input and continue:false prevents execution', async () => {
    harness = await createSdkHarness()
    const h = harness
    const output = join(h.sandbox.project, 'pre-ask.txt')
    let permissionInput: Record<string, unknown> | undefined
    h.mock.enqueue(
      { type: 'tool_use', id: 'pre-ask', name: 'Bash', input: {
        command: `printf original > '${output}'`, description: 'ask path',
      } },
      { type: 'text', text: 'PRE_ASK_DONE' },
    )
    const asked = h.track(h.sdk.query({
      prompt: 'exercise ask',
      options: {
        ...h.baseOptions, tools: ['Bash'], persistSession: false,
        canUseTool: async (_name, input) => {
          permissionInput = input
          return { behavior: 'deny', message: 'PRE_ASK_PERMISSION_DENY' }
        },
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [async input => ({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse', permissionDecision: 'ask',
            updatedInput: {
              ...(input as { tool_input: Record<string, unknown> }).tool_input,
              command: `printf updated > '${output}'`,
            },
            additionalContext: 'PRE_ASK_CONTEXT',
          },
        })] }] },
      },
    }))
    expect((await h.collect(asked)).error).toBeUndefined()
    expect(permissionInput).toMatchObject({ command: `printf updated > '${output}'` })
    await missing(output)
    const second = JSON.stringify(requests(h)[1]?.body)
    expect(second).toContain('PRE_ASK_CONTEXT')
    expect(second).toContain('PRE_ASK_PERMISSION_DENY')

    await h.cleanup()
    harness = await createSdkHarness()
    const stoppedHarness = harness
    let permissionCalls = 0
    stoppedHarness.mock.enqueue({
      type: 'tool_use', id: 'pre-stop', name: 'Bash', input: {
        command: `printf stopped > '${output}'`, description: 'continue false',
      },
    })
    const stopped = stoppedHarness.track(stoppedHarness.sdk.query({
      prompt: 'stop in pre hook',
      options: {
        ...stoppedHarness.baseOptions, tools: ['Bash'], persistSession: false,
        canUseTool: async () => {
          permissionCalls++
          return { behavior: 'allow', updatedInput: {} }
        },
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [async () => ({
          continue: false, stopReason: 'PRE_CONTINUE_FALSE',
        })] }] },
      },
    }))
    expect((await stoppedHarness.collect(stopped)).error).toBeUndefined()
    expect(permissionCalls).toBe(0)
    expect(requests(stoppedHarness)).toHaveLength(1)
    await missing(output)
  }, TIMEOUT)

  test('PreToolUse and PermissionRequest timeouts cannot apply late decisions', async () => {
    harness = await createSdkHarness()
    const h = harness
    const output = join(h.sandbox.project, 'pre-timeout.txt')
    let preSignal: AbortSignal | undefined
    h.mock.enqueue(
      { type: 'tool_use', id: 'pre-timeout', name: 'Bash', input: {
        command: `printf allowed > '${output}'`, description: 'timeout path',
      } },
      { type: 'text', text: 'PRE_TIMEOUT_DONE' },
    )
    const query = h.track(h.sdk.query({
      prompt: 'timeout pre hook',
      options: {
        ...h.baseOptions, tools: ['Bash'], allowedTools: ['Bash'], persistSession: false,
        hooks: { PreToolUse: [{ matcher: 'Bash', timeout: 0.02, hooks: [async (_input, _id, { signal }) => {
          preSignal = signal
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 5_000)
            signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
          })
          return { hookSpecificOutput: {
            hookEventName: 'PreToolUse', permissionDecision: 'deny',
            permissionDecisionReason: 'LATE_PRE_DENY',
          } }
        }] }] },
      },
    }))
    expect((await h.collect(query)).error).toBeUndefined()
    expect(preSignal?.aborted).toBe(true)
    expect(await Bun.file(output).text()).toBe('allowed')
    expect(JSON.stringify(requests(h)[1]?.body)).not.toContain('LATE_PRE_DENY')

    const { context } = permissionContext()
    let permissionSignal: AbortSignal | undefined
    release = registerHookCallbacks({ PermissionRequest: [{
      matcher: 'Bash',
      hooks: [{
        type: 'callback', timeout: 0.02,
        callback: async (_input, _id, signal) => {
          permissionSignal = signal
          if (!signal) throw new Error('Expected PermissionRequest callback signal')
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 5_000)
            signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
          })
          return { hookSpecificOutput: {
            hookEventName: 'PermissionRequest', decision: { behavior: 'allow' },
          } }
        },
      }],
    }] })
    const decision = await hasPermissionsToUseTool(
      askTool, { command: 'false' }, context, {} as AssistantMessage, 'permission-timeout',
    )
    expect(decision.behavior).toBe('deny')
    expect(permissionSignal?.aborted).toBe(true)
  }, TIMEOUT)

  test('PostToolUseFailure forwards an explicit interrupt payload', async () => {
    const { context } = permissionContext()
    let interrupted: boolean | undefined
    release = registerHookCallbacks({ PostToolUseFailure: [{ matcher: 'Bash', hooks: [{
      type: 'callback', callback: async input => {
        if (input.hook_event_name === 'PostToolUseFailure') interrupted = input.is_interrupt
        return { hookSpecificOutput: {
          hookEventName: 'PostToolUseFailure', additionalContext: 'INTERRUPT_CONTEXT',
        } }
      },
    }] }] })
    const { executePostToolUseFailureHooks } = await import('../src/utils/hooks.ts')
    const results: import('../src/utils/hooks.ts').AggregatedHookResult[] = []
    for await (const result of executePostToolUseFailureHooks(
      'Bash', 'interrupted-tool', { command: 'sleep 30' }, 'interrupted by user',
      context, true, 'default', context.abortController.signal,
    )) results.push(result)
    expect(interrupted).toBe(true)
    expect(results.some(result => result.additionalContexts?.includes('INTERRUPT_CONTEXT'))).toBe(true)
  })
```

同时在 `tests/externalFeatures.test.ts` 的精确 feature 数组中、 `'BASH_CLASSIFIER'` 后加入下列一行，先让 profile 测试形成独立 RED：

```ts
    'TRANSCRIPT_CLASSIFIER',
```

不得修改公共 `PermissionModeSchema`：dist 测试只通过内部 mode cast 验证真实 auto-mode 消费链，不把内部模式扩成新的公共 API 契约。

- [ ] **Step 2: build 后观察 RED**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 run build && bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/externalFeatures.test.ts tests/wp2ToolPermissionHooks.test.ts`
Expected: exit 1；精确 feature 数组 RED，且 verdict 类型/函数不存在、真实 dist auto-mode 因当前 `TRANSCRIPT_CLASSIFIER` 未编译而不执行 PermissionDenied/不投递 retry。Pre/Post 已有路径即使通过也只能作为回归证据，不能替代该 RED。

- [ ] **Step 3: 实现 verdict 元数据和真实 retry consumer**

在 `scripts/externalFeatureProfile.ts` 的 `'BASH_CLASSIFIER'` 后加入同一个精确 flag，使 `scripts/build.ts`、`scripts/test.ts` 和 `scripts/test-integration.ts` 共用该 profile：

```ts
  'TRANSCRIPT_CLASSIFIER',
```

在 `src/types/permissions.ts` 的 classifier decision reason 中增加：

```ts
    verdict?: 'deny'
```

在 `src/utils/permissions/permissions.ts` 的 `classifierResult.shouldBlock` 最终 denial（`buildYoloRejectionMessage` 分支）增加：

```ts
            verdict: 'deny',
```

不得给 classifier unavailable、denial-limit fallback 或无 classifier 结果的 denial 自动补 verdict。

在 `src/services/tools/toolExecution.ts` 增加以下导出函数，放在 `runToolUse()` 之前：

```ts
export function hasAutoModeClassifierVerdict(
  decision: PermissionResult,
): boolean {
  return (
    decision.behavior === 'deny' &&
    decision.decisionReason?.type === 'classifier' &&
    decision.decisionReason.classifier === 'auto-mode' &&
    decision.decisionReason.verdict === 'deny'
  )
}

export async function runPermissionDeniedHooksForDecision(
  tool: Tool,
  toolUseID: string,
  processedInput: Record<string, unknown>,
  permissionDecision: PermissionResult,
  toolUseContext: ToolUseContext,
  permissionMode: string,
): Promise<boolean> {
  if (!hasAutoModeClassifierVerdict(permissionDecision)) return false
  let retry = false
  const reason = permissionDecision.decisionReason
  for await (const result of executePermissionDeniedHooks(
    tool.name,
    toolUseID,
    processedInput,
    reason?.type === 'classifier' ? reason.reason : 'Permission denied',
    toolUseContext,
    permissionMode,
    toolUseContext.abortController.signal,
  )) {
    if (result.retry) retry = true
  }
  return retry
}
```

将原 inline guard 与循环完整替换为：

```ts
    if (feature('TRANSCRIPT_CLASSIFIER')) {
      const hookSaysRetry = await runPermissionDeniedHooksForDecision(
        tool,
        toolUseID,
        processedInput,
        permissionDecision,
        toolUseContext,
        permissionMode,
      )
      if (hookSaysRetry) {
        resultingMessages.push({
          message: createUserMessage({
            content:
              'The PermissionDenied hook indicated this command is now approved. You may retry it if you would like.',
            isMeta: true,
          }),
        })
      }
    }
```

- [ ] **Step 4: 运行工具/权限与现有 hooks 回归**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 run build && bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/externalFeatures.test.ts tests/wp2ToolPermissionHooks.test.ts tests/integration/sdk/hooks.test.ts tests/integration/cli-e2e/permissions.test.ts && bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 run typecheck`
Expected: 全部 exit 0；真实 dist SDK 的 verdict/unavailable 对照证明 runToolUse 与下一请求，既有 CLI 权限回归共同覆盖本次消费者改动。

- [ ] **Step 5: 提交**

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 add src/types/permissions.ts src/utils/permissions/permissions.ts src/services/tools/toolExecution.ts scripts/externalFeatureProfile.ts tests/externalFeatures.test.ts tests/wp2ToolPermissionHooks.test.ts
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 commit -m "Verify WP2 tool and permission hook consumers" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

---

### Task 4: Prompt/Stop/StopFailure 与两个 aligned 守卫

**Files:**
- Modify: `src/query.ts:205-320,1192-1201,1273-1324,1828-1839`
- Modify: `src/query/transitions.ts:10-24`
- Modify: `src/query/stopHooks.ts:60-65`
- Modify: `src/utils/hooks.ts:3964-3997`
- Modify: `src/utils/processUserInput/processSlashCommand.tsx:1171-1214`
- Modify: `tests/integration/support/mock-anthropic.ts:22-27,108-124`
- Test: `tests/wp2PromptStopHooks.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `plainTextOutput` 和取消语义、Task 2 的 owner payload、Task 3 的真实 SDK harness。
- Produces: `STOP_HOOK_BLOCK_CAP = 8`；`executeStopFailureHooks(): Promise<HookOutsideReplResult[]>`；expansion plain stdout/continue:false/空扩展消费者；mock `tool_batch` 响应类型。

- [ ] **Step 1: 写 prompt、Stop cap、StopFailure、Batch 和 Expansion 测试**

创建 `tests/wp2PromptStopHooks.test.ts`：

```ts
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { UserPromptExpansionHookInput } from '../src/entrypoints/agentSdkTypes.ts'
import { createSdkHarness, type SdkHarness } from './integration/support/sdk.ts'
import { createResponseGate } from './integration/support/mock-anthropic.ts'

const TIMEOUT = 25_000
let harness: SdkHarness | undefined

afterEach(async () => {
  await harness?.cleanup()
  harness = undefined
})

function requests(h: SdkHarness) {
  return h.mock.requests.filter(request => request.path === '/v1/messages')
}

async function commandFile(h: SdkHarness, name: string, text: string): Promise<void> {
  const dir = join(h.sandbox.project, '.claude', 'commands')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, `${name}.md`), `---\ndescription: ${name}\n---\n${text}`)
}

describe('WP2-A prompt, stop and aligned guards', () => {
  test('UserPromptSubmit block prevents a request and context reaches the next request', async () => {
    harness = await createSdkHarness()
    const h = harness
    const blocked = h.track(h.sdk.query({
      prompt: 'blocked prompt',
      options: {
        ...h.baseOptions, tools: [], persistSession: false,
        hooks: { UserPromptSubmit: [{ hooks: [async () => ({
          decision: 'block', reason: 'PROMPT_BLOCK_REASON',
        })] }] },
      },
    }))
    const blockedResult = await h.collect(blocked)
    expect(blockedResult.error).toBeUndefined()
    expect(JSON.stringify(blockedResult.messages)).toContain('PROMPT_BLOCK_REASON')
    expect(requests(h)).toHaveLength(0)

    h.mock.enqueue({ type: 'text', text: 'PROMPT_CONTEXT_DONE' })
    const allowed = h.track(h.sdk.query({
      prompt: 'allowed prompt',
      options: {
        ...h.baseOptions, tools: [], persistSession: false,
        hooks: { UserPromptSubmit: [{ hooks: [async () => ({
          hookSpecificOutput: {
            hookEventName: 'UserPromptSubmit', additionalContext: 'PROMPT_CONTEXT_MARKER',
          },
        })] }] },
      },
    }))
    expect((await h.collect(allowed)).error).toBeUndefined()
    expect(JSON.stringify(requests(h)[0]?.body)).toContain('PROMPT_CONTEXT_MARKER')
  }, TIMEOUT)

  test('UserPromptSubmit continue:false prevents a request', async () => {
    harness = await createSdkHarness()
    const h = harness
    const query = h.track(h.sdk.query({
      prompt: 'stop before model',
      options: {
        ...h.baseOptions, tools: [], persistSession: false,
        hooks: { UserPromptSubmit: [{ hooks: [async () => ({
          continue: false, stopReason: 'PROMPT_CONTINUE_FALSE',
        })] }] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    expect(JSON.stringify(result.messages)).toContain('PROMPT_CONTINUE_FALSE')
    expect(requests(h)).toHaveLength(0)
  }, TIMEOUT)

  test('Stop continue:false terminates and block is capped at eight continuations', async () => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.enqueue({ type: 'text', text: 'STOP_CONTINUE_FALSE' })
    let stopCalls = 0
    const stopped = h.track(h.sdk.query({
      prompt: 'stop normally',
      options: {
        ...h.baseOptions, tools: [], persistSession: false,
        hooks: { Stop: [{ hooks: [async input => {
          stopCalls++
          expect(input).toMatchObject({ stop_hook_active: false, last_assistant_message: 'STOP_CONTINUE_FALSE' })
          return { continue: false, stopReason: 'STOP_CONTINUE_FALSE_REASON' }
        }] }] },
      },
    }))
    expect((await h.collect(stopped)).error).toBeUndefined()
    expect(stopCalls).toBe(1)
    expect(requests(h)).toHaveLength(1)

    h.mock.enqueue(...Array.from({ length: 9 }, (_, index) => ({
      type: 'text' as const, text: `STOP_CAP_RESPONSE_${index}`,
    })))
    const active: boolean[] = []
    const capped = h.track(h.sdk.query({
      prompt: 'loop until cap',
      options: {
        ...h.baseOptions, tools: [], persistSession: false,
        hooks: { Stop: [{ hooks: [async input => {
          active.push(input.hook_event_name === 'Stop' && 'stop_hook_active' in input
            ? input.stop_hook_active : false)
          return { decision: 'block', reason: 'STOP_CAP_FEEDBACK' }
        }] }] },
      },
    }))
    const result = await h.collect(capped)
    expect(result.error).toBeUndefined()
    expect(active).toEqual([false, true, true, true, true, true, true, true, true])
    expect(requests(h)).toHaveLength(10)
    expect(JSON.stringify(result.messages)).toContain('STOP_CAP_RESPONSE_8')
  }, TIMEOUT)

  test('Stop cap survives max-output continuation', async () => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.enqueue(
      { type: 'text', text: 'MAX_CAP_INITIAL' },
      { type: 'text', text: 'MAX_CAP_TRUNCATED', stopReason: 'max_tokens' },
      ...Array.from({ length: 8 }, (_, index) => ({
        type: 'text' as const, text: `MAX_CAP_AFTER_RECOVERY_${index}`,
      })),
    )
    const active: boolean[] = []
    const query = h.track(h.sdk.query({
      prompt: 'stop cap across max output',
      options: {
        ...h.baseOptions, tools: [], persistSession: false,
        hooks: { Stop: [{ hooks: [async input => {
          active.push(input.hook_event_name === 'Stop' && 'stop_hook_active' in input
            ? input.stop_hook_active : false)
          return { decision: 'block', reason: 'MAX_CAP_FEEDBACK' }
        }] }] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    expect(active).toEqual([false, true, true, true, true, true, true, true, true])
    expect(requests(h)).toHaveLength(10)
    expect(JSON.stringify(result.messages)).toContain('MAX_CAP_AFTER_RECOVERY_7')
    expect(JSON.stringify(requests(h)[1]?.body)).toContain('MAX_CAP_FEEDBACK')
    expect(JSON.stringify(requests(h)[2]?.body)).toContain('Output token limit hit')
  }, TIMEOUT)

  test('Stop cap survives reactive compact continuation', async () => {
    harness = await createSdkHarness()
    const h = harness
    let mainRequestCount = 0
    h.mock.setRouter(request => {
      const body = JSON.stringify(request.body)
      if (body.includes('Your task is to create a detailed summary of the conversation')) {
        return { type: 'text', text: 'REACTIVE_COMPACT_SUMMARY' }
      }
      mainRequestCount++
      if (mainRequestCount === 3) {
        // Direct API 400 + this text reaches errors.ts prompt-too-long recovery;
        // status 413 instead becomes "Request too large" and cannot drive it.
        return {
          type: 'error', status: 400,
          body: { type: 'error', error: {
            type: 'invalid_request_error', message: 'Prompt is too long: offline reactive compact fixture',
          } },
        }
      }
      return { type: 'text', text: `COMPACT_CAP_RESPONSE_${mainRequestCount}` }
    })
    const active: boolean[] = []
    const query = h.track(h.sdk.query({
      prompt: 'stop cap across compact',
      options: {
        ...h.baseOptions,
        env: { ...h.baseOptions.env, CLAUDE_CODE_MAX_RETRIES: '0' },
        tools: [], persistSession: false,
        hooks: { Stop: [{ hooks: [async input => {
          active.push(input.hook_event_name === 'Stop' && 'stop_hook_active' in input
            ? input.stop_hook_active : false)
          return { decision: 'block', reason: 'COMPACT_CAP_FEEDBACK' }
        }] }] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    expect(active).toEqual([false, true, true, true, true, true, true, true, true])
    expect(mainRequestCount).toBe(10)
    expect(requests(h)).toHaveLength(11)
    expect(JSON.stringify(result.messages)).toContain('COMPACT_CAP_RESPONSE_10')
    expect(JSON.stringify(requests(h))).toContain('REACTIVE_COMPACT_SUMMARY')
  }, TIMEOUT)

  test('StopFailure awaits the callback, preserves API error and passes parent signal', async () => {
    harness = await createSdkHarness()
    const h = harness
    const trace: string[] = []
    let signal: AbortSignal | undefined
    h.mock.enqueue({
      type: 'error', status: 400,
      body: { type: 'error', error: { type: 'invalid_request_error', message: 'STOP_FAILURE_ORIGINAL' } },
    })
    const query = h.track(h.sdk.query({
      prompt: 'trigger API failure',
      options: {
        ...h.baseOptions,
        env: { ...h.baseOptions.env, CLAUDE_CODE_MAX_RETRIES: '0' },
        tools: [], persistSession: false,
        hooks: { StopFailure: [{ matcher: '*', hooks: [async (input, _id, options) => {
          trace.push('stop-failure-start')
          signal = options.signal
          expect(input.hook_event_name).toBe('StopFailure')
          expect(JSON.stringify(input)).toContain('STOP_FAILURE_ORIGINAL')
          await Bun.sleep(30)
          trace.push('stop-failure-end')
          return {}
        }] }] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeInstanceOf(Error)
    expect((result.error as Error).message).toContain('STOP_FAILURE_ORIGINAL')
    expect(trace).toEqual(['stop-failure-start', 'stop-failure-end'])
    expect(signal).toBeInstanceOf(AbortSignal)
    expect(result.messages.map(message => message.type).at(-1)).toBe('result')
  }, TIMEOUT)

  test('StopFailure error matcher has matching and non-matching branches', async () => {
    harness = await createSdkHarness()
    const h = harness
    let matchingCalls = 0
    let nonMatchingCalls = 0
    let observedError: string | undefined
    h.mock.enqueue({
      type: 'error', status: 400,
      body: { type: 'error', error: {
        type: 'invalid_request_error', message: 'STOP_FAILURE_MATCHER_ORIGINAL',
      } },
    })
    const query = h.track(h.sdk.query({
      prompt: 'stop failure matcher',
      options: {
        ...h.baseOptions,
        env: { ...h.baseOptions.env, CLAUDE_CODE_MAX_RETRIES: '0' },
        tools: [], persistSession: false,
        hooks: { StopFailure: [
          { matcher: 'invalid_request', hooks: [async input => {
            matchingCalls++
            if (input.hook_event_name === 'StopFailure') observedError = input.error
            return {}
          }] },
          { matcher: 'rate_limit', hooks: [async () => {
            nonMatchingCalls++
            return {}
          }] },
        ] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeInstanceOf(Error)
    expect(matchingCalls).toBe(1)
    expect(nonMatchingCalls).toBe(0)
    expect(observedError).toBe('invalid_request')
    expect((result.error as Error).message).toContain('STOP_FAILURE_MATCHER_ORIGINAL')
  }, TIMEOUT)

  test('PostToolBatch serializes success/failure and timeout cannot inject context', async () => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.enqueue(
      { type: 'tool_batch', calls: [
        { id: 'batch-ok', name: 'Bash', input: { command: "printf BATCH_OK", description: 'ok' } },
        { id: 'batch-fail', name: 'Bash', input: { command: "printf BATCH_FAIL >&2; exit 4", description: 'fail' } },
      ] },
      { type: 'text', text: 'BATCH_DONE' },
    )
    let batchInput: Record<string, unknown> | undefined
    const query = h.track(h.sdk.query({
      prompt: 'run two tools',
      options: {
        ...h.baseOptions, tools: ['Bash'], allowedTools: ['Bash'], persistSession: false,
        hooks: { PostToolBatch: [{ hooks: [async input => {
          batchInput = input as unknown as Record<string, unknown>
          return { hookSpecificOutput: {
            hookEventName: 'PostToolBatch', additionalContext: 'BATCH_CONTEXT_NEXT_REQUEST',
          } }
        }] }] },
      },
    }))
    expect((await h.collect(query)).error).toBeUndefined()
    expect(JSON.stringify(batchInput)).toContain('BATCH_OK')
    expect(JSON.stringify(batchInput)).toContain('BATCH_FAIL')
    expect(batchInput?.tool_calls).toHaveLength(2)
    const second = JSON.stringify(requests(h)[1]?.body)
    expect(second).toContain('BATCH_CONTEXT_NEXT_REQUEST')
    expect(second).toContain('BATCH_FAIL')

    const timeoutHarness = await createSdkHarness()
    try {
      timeoutHarness.mock.enqueue(
        { type: 'tool_batch', calls: [{ id: 'batch-timeout', name: 'Bash', input: { command: 'true', description: 'timeout' } }] },
        { type: 'text', text: 'BATCH_TIMEOUT_DONE' },
      )
      const timed = timeoutHarness.track(timeoutHarness.sdk.query({
        prompt: 'timeout batch',
        options: {
          ...timeoutHarness.baseOptions, tools: ['Bash'], allowedTools: ['Bash'], persistSession: false,
          hooks: { PostToolBatch: [{ timeout: 0.02, hooks: [async (_input, _id, { signal }) => {
            await new Promise<void>(resolve => {
              const timer = setTimeout(resolve, 5_000)
              signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
            })
            return { hookSpecificOutput: {
              hookEventName: 'PostToolBatch', additionalContext: 'TIMEOUT_MUST_NOT_APPEAR',
            } }
          }] }] },
        },
      }))
      expect((await timeoutHarness.collect(timed)).error).toBeUndefined()
      expect(JSON.stringify(requests(timeoutHarness)[1]?.body)).not.toContain('TIMEOUT_MUST_NOT_APPEAR')
    } finally {
      await timeoutHarness.cleanup()
    }
  }, TIMEOUT)

  test.each([
    { kind: 'blockingError', output: { decision: 'block' as const, reason: 'BATCH_BLOCK_STOP' } },
    { kind: 'preventContinuation', output: { continue: false as const, stopReason: 'BATCH_CONTINUE_STOP' } },
  ])('PostToolBatch $kind emits stop result and prevents the next request', async ({ output }) => {
    harness = await createSdkHarness()
    const h = harness
    const sideEffect = join(h.sandbox.project, 'batch-stop-ran.txt')
    h.mock.enqueue({ type: 'tool_batch', calls: [
      { id: 'batch-stop-ok', name: 'Bash', input: {
        command: `printf 'run\\n' >> '${sideEffect}'`, description: 'batch stop success',
      } },
      { id: 'batch-stop-fail', name: 'Bash', input: {
        command: "printf 'BATCH_STOP_ORIGINAL_FAILURE' >&2; exit 4", description: 'batch stop failure',
      } },
    ] })
    let hookCalls = 0
    const query = h.track(h.sdk.query({
      prompt: 'stop after tool batch',
      options: {
        ...h.baseOptions, tools: ['Bash'], allowedTools: ['Bash'], persistSession: false,
        hooks: { PostToolBatch: [{ hooks: [async () => { hookCalls++; return output }] }] },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    expect(hookCalls).toBe(1)
    expect(requests(h)).toHaveLength(1)
    expect(await Bun.file(sideEffect).text()).toBe('run\n')
    const resultIndex = result.messages.findIndex(message => message.type === 'result')
    expect(resultIndex).toBeGreaterThan(0)
    expect(result.messages[resultIndex]).toMatchObject({ type: 'result', subtype: 'success' })
    expect(result.messages.at(-1)).toBe(result.messages[resultIndex])
    expect(JSON.stringify(result.messages)).toContain('BATCH_STOP_ORIGINAL_FAILURE')
    expect(JSON.stringify(result.messages)).not.toContain('response queue is empty')
  }, TIMEOUT)

  test('UserPromptExpansion plain stdout, continue:false and empty suppression reach the consumer', async () => {
    harness = await createSdkHarness({
      projectSettings: { hooks: { UserPromptExpansion: [{ matcher: 'plain', hooks: [{
        type: 'command', command: "printf 'PLAIN_EXPANSION_CONTEXT'",
      }] }] } },
    })
    const h = harness
    await commandFile(h, 'plain', 'ORIGINAL_EXPANDED_PROMPT')
    h.mock.enqueue({ type: 'text', text: 'EXPANSION_DONE' })
    const plain = h.track(h.sdk.query({
      prompt: '/plain argument',
      options: { ...h.baseOptions, tools: [], persistSession: false },
    }))
    expect((await h.collect(plain)).error).toBeUndefined()
    const body = JSON.stringify(requests(h)[0]?.body)
    expect(body).toContain('ORIGINAL_EXPANDED_PROMPT')
    expect(body).toContain('PLAIN_EXPANSION_CONTEXT')

    await h.cleanup()
    harness = await createSdkHarness({
      projectSettings: { hooks: { UserPromptExpansion: [{ matcher: 'stop', hooks: [{
        type: 'command', command: "printf '%s' '{\"continue\":false,\"stopReason\":\"EXPANSION_CONTINUE_FALSE\"}'",
      }] }] } },
    })
    const stoppedHarness = harness
    await commandFile(stoppedHarness, 'stop', 'MUST_NOT_QUERY')
    const stopped = stoppedHarness.track(stoppedHarness.sdk.query({
      prompt: '/stop', options: { ...stoppedHarness.baseOptions, tools: [], persistSession: false },
    }))
    expect((await stoppedHarness.collect(stopped)).error).toBeUndefined()
    expect(requests(stoppedHarness)).toHaveLength(0)

    await stoppedHarness.cleanup()
    harness = await createSdkHarness({
      projectSettings: { hooks: { UserPromptExpansion: [{ matcher: 'empty', hooks: [{
        type: 'command', command: "printf '%s' '{\"hookSpecificOutput\":{\"hookEventName\":\"UserPromptExpansion\",\"suppressOriginalPrompt\":true}}'",
      }] }] } },
    })
    const emptyHarness = harness
    await commandFile(emptyHarness, 'empty', '')
    const empty = emptyHarness.track(emptyHarness.sdk.query({
      prompt: '/empty', options: { ...emptyHarness.baseOptions, tools: [], persistSession: false },
    }))
    expect((await emptyHarness.collect(empty)).error).toBeUndefined()
    expect(requests(emptyHarness)).toHaveLength(0)
  }, TIMEOUT)

  test('MCP expansion payload keeps source and raw prompt', async () => {
    let observed: UserPromptExpansionHookInput | undefined
    const { executeUserPromptExpansionHooks } = await import('../src/utils/hooks.ts')
    const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
    const { registerHookCallbacks, setIsInteractive } = await import('../src/bootstrap/state.ts')
    setIsInteractive(false)
    const appState = getDefaultAppState()
    const context = {
      abortController: new AbortController(), getAppState: () => appState,
    } as unknown as import('../src/Tool.ts').ToolUseContext
    const release = registerHookCallbacks({ UserPromptExpansion: [{ matcher: 'mcp-command', hooks: [{
      type: 'callback', callback: async input => {
        observed = input as UserPromptExpansionHookInput
        return { hookSpecificOutput: {
          hookEventName: 'UserPromptExpansion', additionalContext: 'MCP_SOURCE_CONTEXT',
        } }
      },
    }] }] })
    try {
      const results: import('../src/utils/hooks.ts').AggregatedHookResult[] = []
      for await (const result of executeUserPromptExpansionHooks(
        'mcp_prompt', 'mcp-command', 'a b', 'mcp:server', '/mcp-command a b', context,
      )) results.push(result)
      expect(results.some(result => result.additionalContexts?.includes('MCP_SOURCE_CONTEXT'))).toBe(true)
    } finally {
      release()
    }
    expect(observed).toMatchObject({
      expansion_type: 'mcp_prompt', command_name: 'mcp-command',
      command_args: 'a b', command_source: 'mcp:server', prompt: '/mcp-command a b',
    })
  }, TIMEOUT)

  test('one gated mock turn preserves the complete cross-event consumer trace', async () => {
    harness = await createSdkHarness()
    const h = harness
    const gate = createResponseGate()
    const sideEffect = join(h.sandbox.project, 'full-turn-success.txt')
    const trace: string[] = []
    h.mock.enqueue(
      { type: 'tool_batch', gate, calls: [
        { id: 'batch-ok', name: 'Bash', input: {
          command: `printf FULL_TURN_SIDE_EFFECT > '${sideEffect}'`, description: 'full turn success',
        } },
        { id: 'batch-fail', name: 'Bash', input: {
          command: "sleep 0.05; printf 'FULL_TURN_ORIGINAL_FAILURE' >&2; exit 7",
          description: 'full turn failure',
        } },
      ] },
      { type: 'text', text: 'FULL_TURN_DONE' },
    )
    const query = h.track(h.sdk.query({
      prompt: 'complete turn trace',
      options: {
        ...h.baseOptions, tools: ['Bash'], persistSession: false,
        hooks: {
          UserPromptSubmit: [{ hooks: [async () => { trace.push('prompt'); return {} }] }],
          PreToolUse: [{ matcher: 'Bash', hooks: [async input => {
            if (input.hook_event_name === 'PreToolUse') trace.push(`pre:${input.tool_use_id}`)
            return { hookSpecificOutput: {
              hookEventName: 'PreToolUse', permissionDecision: 'ask',
            } }
          }] }],
          PermissionRequest: [{ matcher: 'Bash', hooks: [async input => {
            if (input.hook_event_name === 'PermissionRequest') {
              trace.push(`permission:${input.tool_use_id}`)
              return { hookSpecificOutput: {
                hookEventName: 'PermissionRequest',
                decision: { behavior: 'allow', updatedInput: input.tool_input },
              } }
            }
            return {}
          }] }],
          PostToolUse: [{ matcher: 'Bash', hooks: [async input => {
            if (input.hook_event_name === 'PostToolUse') trace.push(`post:${input.tool_use_id}`)
            return { hookSpecificOutput: {
              hookEventName: 'PostToolUse', additionalContext: 'FULL_TURN_POST_CONTEXT',
            } }
          }] }],
          PostToolUseFailure: [{ matcher: 'Bash', hooks: [async input => {
            if (input.hook_event_name === 'PostToolUseFailure') {
              trace.push(`failure:${input.tool_use_id}`)
              expect(input.error).toContain('FULL_TURN_ORIGINAL_FAILURE')
            }
            return { hookSpecificOutput: {
              hookEventName: 'PostToolUseFailure', additionalContext: 'FULL_TURN_FAILURE_CONTEXT',
            } }
          }] }],
          PostToolBatch: [{ hooks: [async input => {
            expect(JSON.stringify(input)).toContain('FULL_TURN_SIDE_EFFECT')
            expect(JSON.stringify(input)).toContain('FULL_TURN_ORIGINAL_FAILURE')
            trace.push('batch')
            return { hookSpecificOutput: {
              hookEventName: 'PostToolBatch', additionalContext: 'FULL_TURN_BATCH_CONTEXT',
            } }
          }] }],
          Stop: [{ hooks: [async () => { trace.push('stop'); return {} }] }],
        },
      },
    }))
    const pending = h.collect(query)
    try {
      await h.waitFor(() => requests(h).length === 1)
      gate.release()
      const result = await pending
      expect(result.error).toBeUndefined()
      expect(trace).toEqual([
        'prompt',
        'pre:batch-ok', 'permission:batch-ok',
        'pre:batch-fail', 'permission:batch-fail',
        'post:batch-ok', 'failure:batch-fail', 'batch', 'stop',
      ])
      expect(await Bun.file(sideEffect).text()).toBe('FULL_TURN_SIDE_EFFECT')
      expect(requests(h)).toHaveLength(2)
      const second = JSON.stringify(requests(h)[1]?.body)
      expect(second).toContain('FULL_TURN_POST_CONTEXT')
      expect(second).toContain('FULL_TURN_FAILURE_CONTEXT')
      expect(second).toContain('FULL_TURN_BATCH_CONTEXT')
      expect(second).toContain('FULL_TURN_ORIGINAL_FAILURE')
    } finally {
      gate.release()
    }
  }, TIMEOUT)
})
```

在同一文件的 `describe` 末尾继续加入以下取消/超时测试：

```ts
  test('UserPromptSubmit and PostToolBatch abort stop late output and further requests', async () => {
    harness = await createSdkHarness()
    const h = harness
    const promptAbort = new AbortController()
    let promptSignal: AbortSignal | undefined
    const promptQuery = h.track(h.sdk.query({
      prompt: 'abort prompt hook',
      options: {
        ...h.baseOptions, tools: [], persistSession: false, abortController: promptAbort,
        hooks: { UserPromptSubmit: [{ hooks: [async (_input, _id, { signal }) => {
          promptSignal = signal
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 5_000)
            signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
          })
          return { hookSpecificOutput: {
            hookEventName: 'UserPromptSubmit', additionalContext: 'ABORTED_PROMPT_CONTEXT',
          } }
        }] }] },
      },
    }))
    const promptPending = h.collect(promptQuery)
    await h.waitFor(() => promptSignal !== undefined)
    promptAbort.abort('prompt-hook-abort')
    await promptPending
    expect(promptSignal?.aborted).toBe(true)
    expect(requests(h)).toHaveLength(0)

    await h.cleanup()
    harness = await createSdkHarness()
    const batchHarness = harness
    const batchAbort = new AbortController()
    let batchSignal: AbortSignal | undefined
    batchHarness.mock.enqueue({
      type: 'tool_batch', calls: [{
        id: 'batch-abort', name: 'Bash', input: { command: 'true', description: 'abort batch' },
      }],
    })
    const batchQuery = batchHarness.track(batchHarness.sdk.query({
      prompt: 'abort batch hook',
      options: {
        ...batchHarness.baseOptions, tools: ['Bash'], allowedTools: ['Bash'],
        persistSession: false, abortController: batchAbort,
        hooks: { PostToolBatch: [{ hooks: [async (_input, _id, { signal }) => {
          batchSignal = signal
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 5_000)
            signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
          })
          return { hookSpecificOutput: {
            hookEventName: 'PostToolBatch', additionalContext: 'ABORTED_BATCH_CONTEXT',
          } }
        }] }] },
      },
    }))
    const batchPending = batchHarness.collect(batchQuery)
    await batchHarness.waitFor(() => batchSignal !== undefined)
    batchAbort.abort('batch-hook-abort')
    await batchPending
    expect(batchSignal?.aborted).toBe(true)
    expect(requests(batchHarness)).toHaveLength(1)
    expect(JSON.stringify(requests(batchHarness))).not.toContain('ABORTED_BATCH_CONTEXT')
  }, TIMEOUT)

  test('UserPromptExpansion command timeout preserves original and abort prevents query', async () => {
    harness = await createSdkHarness({
      projectSettings: { hooks: { UserPromptExpansion: [{ matcher: 'slow', hooks: [{
        type: 'command', command: "sleep 5; printf 'LATE_EXPANSION_CONTEXT'", timeout: 0.02,
      }] }] } },
    })
    const h = harness
    await commandFile(h, 'slow', 'ORIGINAL_AFTER_TIMEOUT')
    h.mock.enqueue({ type: 'text', text: 'EXPANSION_TIMEOUT_DONE' })
    const timed = h.track(h.sdk.query({
      prompt: '/slow', options: { ...h.baseOptions, tools: [], persistSession: false },
    }))
    expect((await h.collect(timed)).error).toBeUndefined()
    const body = JSON.stringify(requests(h)[0]?.body)
    expect(body).toContain('ORIGINAL_AFTER_TIMEOUT')
    expect(body).not.toContain('LATE_EXPANSION_CONTEXT')

    await h.cleanup()
    harness = await createSdkHarness({
      projectSettings: { hooks: { UserPromptExpansion: [{ matcher: 'abort', hooks: [{
        type: 'command', command: 'sleep 30',
      }] }] } },
    })
    const abortedHarness = harness
    await commandFile(abortedHarness, 'abort', 'MUST_NOT_QUERY')
    const abort = new AbortController()
    const aborted = abortedHarness.track(abortedHarness.sdk.query({
      prompt: '/abort',
      options: { ...abortedHarness.baseOptions, tools: [], persistSession: false, abortController: abort },
    }))
    const pending = abortedHarness.collect(aborted)
    setTimeout(() => abort.abort('expansion-abort'), 50)
    await pending
    expect(abort.signal.aborted).toBe(true)
    expect(requests(abortedHarness)).toHaveLength(0)
  }, TIMEOUT)
```

在同一 `describe` 内再加入 StopFailure 父级取消测试：

```ts
  test('StopFailure propagates parent abort without an unhandled rejection', async () => {
    const { executeStopFailureHooks } = await import('../src/utils/hooks.ts')
    const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
    const { registerHookCallbacks, setIsInteractive } = await import('../src/bootstrap/state.ts')
    setIsInteractive(false)
    const appState = getDefaultAppState()
    const abortController = new AbortController()
    const context = {
      abortController, getAppState: () => appState,
    } as unknown as import('../src/Tool.ts').ToolUseContext
    let callbackSignal: AbortSignal | undefined
    const release = registerHookCallbacks({ StopFailure: [{ hooks: [{
      type: 'callback', callback: async (_input, _id, signal) => {
        callbackSignal = signal
        if (!signal) throw new Error('Expected StopFailure callback signal')
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 5_000)
          signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
        })
        return {}
      },
    }] }] })
    const lastMessage = {
      message: { content: [{ type: 'text', text: 'partial assistant' }] },
      error: 'rate_limit', errorDetails: 'OFFLINE_ABORT_DETAILS',
    } as unknown as import('../src/types/message.ts').AssistantMessage
    try {
      const pending = executeStopFailureHooks(lastMessage, context, 1_000)
      const deadline = Date.now() + 2_000
      while (!callbackSignal) {
        if (Date.now() > deadline) throw new Error('StopFailure callback did not start')
        await Bun.sleep(5)
      }
      abortController.abort('stop-failure-parent-abort')
      const results = await pending
      expect(callbackSignal.aborted).toBe(true)
      expect(results).toHaveLength(1)
      expect(results[0]).toMatchObject({ succeeded: false, blocked: false })
    } finally {
      release()
    }
  }, TIMEOUT)
```

- [ ] **Step 2: 扩展离线 mock 并观察 RED**

在 `tests/integration/support/mock-anthropic.ts` 增加响应类型，并给 text response 增加可驱动真实 max-output recovery 的 stop reason：

```ts
  | ({ type: 'text'; text: string; stopReason?: 'end_turn' | 'max_tokens' } & Gated)
  | ({ type: 'tool_use'; id: string; name: string; input: Record<string, unknown> } & Gated)
  | ({ type: 'tool_batch'; calls: Array<{
      id: string
      name: string
      input: Record<string, unknown>
    }> } & Gated)
  | ({ type: 'error'; status: number; body: Record<string, unknown> } & Gated)
```

将 `content` 构造完整替换为：

```ts
    const content: ContentBlock[] = scripted.type === 'tool_use'
      ? [{ type: 'tool_use', id: scripted.id, name: scripted.name, input: scripted.input }]
      : scripted.type === 'tool_batch'
        ? scripted.calls.map(call => ({
            type: 'tool_use' as const,
            id: call.id,
            name: call.name,
            input: call.input,
          }))
        : [{ type: 'text', text: scripted.text }]
```

将非 stream 和 SSE 两处的 `stop_reason` 分别替换为以下表达式，确保两条响应路径一致：

```ts
        stop_reason: scripted.type === 'text'
          ? scripted.stopReason ?? 'end_turn'
          : 'end_turn',
```

```ts
      delta: {
        stop_reason: scripted.type === 'text'
          ? scripted.stopReason ?? 'end_turn'
          : 'end_turn',
        stop_sequence: null,
      },
```

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 run build && bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2PromptStopHooks.test.ts`
Expected: exit 1；Stop cap 在 max-output/reactive-compact 后继续消耗 mock fallback 并超过 9 次 Stop，Expansion plain/continue:false 不进入消费者，StopFailure trace 在 error 后未完成，Batch stop 仍发下一请求，完整 turn trace 暴露缺失的消费者顺序。mock 新类型只负责驱动场景，不得被当作 GREEN 证据。

- [ ] **Step 3: 实现 Stop 固定 cap 与 StopFailure 原错误/取消顺序**

在 `src/query/stopHooks.ts` 增加：

```ts
export const STOP_HOOK_BLOCK_CAP = 8
```

在 `src/query.ts` 导入该常量，`State` 增加必需字段 `stopHookBlockCount: number`（不要改成可选字段），循环顶部与 `stopHookActive` 一起解构。以下 **8 个真实构造点全部显式赋值**，不得依赖 spread 或缺省值隐式重置：

| 构造点 | 精确赋值 | 决策 |
|---|---|---|
| 初始 `let state: State` | `stopHookBlockCount: 0` | 新 query 从零开始 |
| `collapse_drain_retry` | `stopHookBlockCount` | 内部 continuation 保留 cap |
| `reactive_compact_retry` | `stopHookBlockCount` | compact 不得绕过 cap |
| `max_output_tokens_escalate` | `stopHookBlockCount` | 内部恢复保留 cap |
| `max_output_tokens_recovery` | `stopHookBlockCount` | 内部恢复保留 cap |
| `stop_hook_blocking` | `stopHookBlockCount: nextStopHookBlockCount` | 每次 block 显式递增 |
| `token_budget_continuation` | `stopHookBlockCount` | 内部 continuation 保留 cap |
| 普通 `next_turn` | `stopHookBlockCount: 0` | 按既定普通 next_turn 语义显式重置，不是漏填字段 |

在 blockingErrors 分支构造 next state 之前加入；计数是已允许的 continuation 数，因此第 8 个 block 仍可继续，第 9 个 block 必须终止：

```ts
        const nextStopHookBlockCount = stopHookBlockCount + 1
        if (nextStopHookBlockCount > STOP_HOOK_BLOCK_CAP) {
          return { reason: 'stop_hook_cap' }
        }
```

stop continuation state 增加：

```ts
          stopHookBlockCount: nextStopHookBlockCount,
```

完成上述 8 处后必须运行 typecheck；不得通过把字段改 optional 来掩盖遗漏。Task 4 的 reactive-compact 与 max-output 两个 dist 回归分别证明跨恢复路径仍累计到同一个 cap。

`src/query/transitions.ts` 的 Terminal reason union 增加 `'stop_hook_cap'`。

将 `executeStopFailureHooks()` 完整替换为：

```ts
export async function executeStopFailureHooks(
  lastMessage: AssistantMessage,
  toolUseContext?: ToolUseContext,
  timeoutMs: number = TOOL_HOOK_EXECUTION_TIMEOUT_MS,
): Promise<HookOutsideReplResult[]> {
  const appState = toolUseContext?.getAppState()
  const sessionId = getSessionId()
  if (!hasHookForEvent('StopFailure', appState, sessionId)) return []

  const lastAssistantText =
    extractTextContent(lastMessage.message.content, '\n').trim() || undefined
  const error = lastMessage.error ?? 'unknown'
  const hookInput: StopFailureHookInput = {
    ...createBaseHookInput(undefined, undefined, toolUseContext),
    hook_event_name: 'StopFailure',
    error,
    error_details: lastMessage.errorDetails,
    last_assistant_message: lastAssistantText,
  }
  return executeHooksOutsideREPL({
    getAppState: toolUseContext?.getAppState,
    hookInput,
    timeoutMs,
    matchQuery: error,
    signal: toolUseContext?.abortController.signal,
  })
}
```

将三个 `void executeStopFailureHooks(lastMessage, toolUseContext)` 全部改为：

```ts
        await executeStopFailureHooks(lastMessage, toolUseContext)
```

不得 catch 并替换原 API error；hook 自身的 OutsideREPL 错误结果留在观察链中。

- [ ] **Step 4: 实现 Expansion 的真实 stdout/continue/空扩展消费**

在 `processSlashCommand.tsx` 的 expansion 循环完整替换为：

```ts
  let expansionBlocking: string | undefined
  const expansionContexts: string[] = []
  let suppressOriginalPrompt = false
  for await (const r of executeUserPromptExpansionHooks(
    command.source === 'mcp' ? 'mcp_prompt' : 'slash_command',
    command.name,
    args,
    command.source,
    rawPrompt,
    context,
    context.getAppState().toolPermissionContext.mode,
    context.abortController.signal,
  )) {
    if (r.blockingError) expansionBlocking = r.blockingError.blockingError
    if (r.preventContinuation) {
      expansionBlocking = r.stopReason || 'UserPromptExpansion hook stopped continuation'
    }
    if (r.additionalContexts) expansionContexts.push(...r.additionalContexts)
    if (r.plainTextOutput) expansionContexts.push(r.plainTextOutput)
    if (r.suppressOriginalPrompt !== undefined) {
      suppressOriginalPrompt = r.suppressOriginalPrompt
    }
  }
```

在 `expandedResult` 之后、`mainMessageContent` 之前加入空扩展短路：

```ts
  const hasExpandedContent = expandedResult.some(block =>
    block.type !== 'text' || block.text.trim().length > 0,
  )
  if (!hasExpandedContent) {
    return {
      messages: [createUserMessage({
        content: 'UserPromptExpansion produced no prompt content',
        isMeta: true,
      })],
      shouldQuery: false,
      command,
    }
  }
```

保留已有 `expansionBlocking` 的 `shouldQuery:false` 返回，continue:false 复用同一路径，不能额外发模型请求。

- [ ] **Step 5: 运行 prompt/stop、既有 headless/B1 与类型检查**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 run build && bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2PromptStopHooks.test.ts tests/headlessHooks.test.ts tests/b1HookEvents.test.ts tests/b1HookTriggers.test.ts && bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 run typecheck`
Expected: 全部 exit 0；基础 Stop cap 总请求数恰好包含第一次 Stop continue 测试 1 次和 cap 测试 9 次；max-output 用 10 次主请求、reactive-compact 用 10 次主请求加 1 次 summary 请求且两者 Stop 均恰好 9 次；8 个 State 构造点通过 typecheck，无新增环境变量读取。

- [ ] **Step 6: 提交**

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 add src/query.ts src/query/transitions.ts src/query/stopHooks.ts src/utils/hooks.ts src/utils/processUserInput/processSlashCommand.tsx tests/integration/support/mock-anthropic.ts tests/wp2PromptStopHooks.test.ts
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 commit -m "Complete WP2 prompt and stop hook consumers" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

---

### Task 5: 真实 dist SDK/CLI/print 事件顺序、终态释放与 draft coverage

**Files:**
- Modify: `src/utils/hooks/hookEvents.ts`
- Modify: `src/utils/hooks.ts`（generator/OutsideREPL callback started/response）
- Modify: `src/utils/sdkQuery.ts`（owner-local hook message queue）
- Create: `src/utils/sdkHookMessageChannel.ts`
- Create: `tests/wp2SdkHookMessageQueue.test.ts`
- Modify: `src/entrypoints/sdk/runtimeTypes.ts:375-385`
- Create: `tests/integration/sdk/wp2-hooks-core.test.ts`
- Create: `tests/integration/config-acceptance/wp2-hooks-core.test.ts`
- Modify: `tests/integration/config-acceptance/form/launcher.ts`（仅给测试 launcher 增加可选 stdout 流观察回调）
- Create: `tests/wp2SdkAsyncInitializationFailure.test.ts`
- Modify: `docs/architecture/coverage/upstream-query-hooks-core.yaml`

**Interfaces:**
- Consumes: Tasks 1–4 全部接口、`SDKHookStartedMessage`/`SDKHookProgressMessage`/`SDKHookResponseMessage` 已有 schema、print 的 `StdoutMessage` 映射、`createFormLauncher()` 与 PTY driver。
- Produces: 公共 `Options.includeHookEvents?: boolean`；SDK owner-local hook started/progress/response 消息；`registerHookEventHandler()` 在 SDK ALS 中只路由当前 owner，host print 行为不变。

- [ ] **Step 1: 写真实 dist SDK 事件和生命周期测试**

创建 `tests/integration/sdk/wp2-hooks-core.test.ts`：

```ts
import { afterEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import type { Options } from '../../../src/entrypoints/sdk/runtimeTypes.ts'
import type { SDKMessage } from '../../../src/entrypoints/sdk/coreTypes.ts'
import { createSdkHarness, type SdkHarness } from '../support/sdk.ts'
import { createResponseGate } from '../support/mock-anthropic.ts'

const TIMEOUT = 25_000
let harness: SdkHarness | undefined

afterEach(async () => {
  await harness?.cleanup()
  harness = undefined
})

function eventOrder(messages: unknown[]): string[] {
  return messages.map(message => {
    const value = message as { type: string; subtype?: string }
    return value.type === 'system' ? `${value.type}:${value.subtype}` : value.type
  })
}

function requestsCount(h: SdkHarness): number {
  return h.mock.requests.filter(request => request.path === '/v1/messages').length
}

function base(h: SdkHarness): Options {
  return {
    ...h.baseOptions,
    env: { ...h.baseOptions.env, CLAUDE_CODE_MAX_RETRIES: '0' },
    tools: [], persistSession: false, includeHookEvents: true,
  }
}

async function waitFile(path: string): Promise<void> {
  const deadline = Date.now() + 3_000
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${path}`)
    await Bun.sleep(10)
  }
}

describe('WP2-A dist SDK observations and terminal states', () => {
  test('normal exhaustion emits owner-local started/response before result', async () => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.enqueue({ type: 'text', text: 'DIST_HOOK_ORDER_DONE' })
    const query = h.track(h.sdk.query({
      prompt: 'observe callbacks',
      options: {
        ...base(h),
        hooks: {
          UserPromptSubmit: [{ hooks: [async () => ({
            systemMessage: 'SDK_CALLBACK_SUCCESS_OUTPUT',
          })] }],
          Stop: [{ hooks: [async () => {
            throw new Error('SDK_CALLBACK_SECRET_' + 'x'.repeat(2_000))
          }] }],
        },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    const order = eventOrder(result.messages)
    const resultIndex = order.indexOf('result')
    expect(order[0]).toBe('system:init')
    const responses = result.messages.filter(message =>
      message.type === 'system' && 'subtype' in message && message.subtype === 'hook_response',
    )
    const promptResponse = responses.find(message => JSON.stringify(message).includes('UserPromptSubmit'))!
    const stopResponse = responses.find(message => JSON.stringify(message).includes('Stop'))!
    expect(promptResponse).toMatchObject({
      outcome: 'success', output: 'SDK_CALLBACK_SUCCESS_OUTPUT',
    })
    expect(stopResponse).toMatchObject({
      outcome: 'error', output: 'Callback failed for Stop',
    })
    expect(JSON.stringify(stopResponse)).not.toContain('SDK_CALLBACK_SECRET')
    expect(JSON.stringify(stopResponse).length).toBeLessThan(500)
    for (const response of [promptResponse, stopResponse]) {
      const serialized = JSON.stringify(response)
      const hookEvent = response === promptResponse ? 'UserPromptSubmit' : 'Stop'
      const startedIndex = result.messages.findIndex(message =>
        JSON.stringify(message).includes('hook_started') && JSON.stringify(message).includes(hookEvent),
      )
      const responseIndex = result.messages.findIndex(message => message === response)
      expect(startedIndex).toBeGreaterThan(0)
      expect(responseIndex).toBeGreaterThan(startedIndex)
      expect(responseIndex).toBeLessThan(resultIndex)
      expect(serialized).toContain((result.messages[0] as { session_id: string }).session_id)
      expect(response).not.toHaveProperty('exit_code')
      expect(response).not.toHaveProperty('exitCode')
    }
    expect(JSON.stringify(result.messages)).not.toContain('SDK_CALLBACK_SECRET')
  }, TIMEOUT)

  test('async command emits owner-local started, progress, response, then result', async () => {
    const doneName = 'sdk-async-done'
    const releaseName = 'sdk-async-release'
    harness = await createSdkHarness({
      projectSettings: { hooks: {
        UserPromptSubmit: [{ hooks: [{
          type: 'command',
          command: `printf '{"async":true,"asyncTimeout":15000}\\n'; printf 'SDK_PROGRESS_ONE\\n'; sleep 1.2; printf 'SDK_PROGRESS_TWO\\n'; while [ ! -f '${releaseName}' ]; do sleep 0.05; done; printf '{"systemMessage":"SDK_ASYNC_DONE"}\\n'; printf done > '${doneName}'`,
        }] }],
      } },
    })
    const h = harness
    const done = join(h.sandbox.project, doneName)
    h.mock.enqueue(
      { type: 'text', text: 'SDK_ASYNC_FIRST_MODEL' },
      { type: 'text', text: 'SDK_ASYNC_FINAL_MODEL' },
    )
    let stopCalls = 0
    const query = h.track(h.sdk.query({
      prompt: 'observe async progress',
      options: {
        ...base(h),
        hooks: { Stop: [{ hooks: [async () => {
          stopCalls++
          if (stopCalls === 1) {
            while (!existsSync(done)) await Bun.sleep(10)
            await Bun.sleep(50)
            return { decision: 'block', reason: 'SDK_ASYNC_DELIVER_BEFORE_RESULT' }
          }
          return {}
        }] }] },
      },
    }))
    const messages: SDKMessage[] = []
    let error: unknown
    const pending = (async () => {
      try {
        while (true) {
          const next = await query.next()
          if (next.done) break
          messages.push(next.value)
        }
      } catch (caught) {
        error = caught
      }
    })()
    const release = join(h.sandbox.project, releaseName)
    try {
      await h.waitFor(() => messages.some(message => {
        const serialized = JSON.stringify(message)
        return serialized.includes('hook_progress') && serialized.includes('SDK_PROGRESS_TWO')
      }), 5_000)
    } finally {
      await writeFile(release, 'release')
    }
    await pending
    expect(error).toBeUndefined()
    const hookMessages = messages.filter(message => {
      const serialized = JSON.stringify(message)
      return serialized.includes('UserPromptSubmit') && serialized.includes('hook_')
    })
    const subtypes = hookMessages.map(message => JSON.stringify(message).match(/"subtype":"([^"]+)"/)?.[1])
    const started = subtypes.indexOf('hook_started')
    const progressOne = hookMessages.findIndex(message =>
      message.type === 'system' && 'subtype' in message && message.subtype === 'hook_progress' &&
      JSON.stringify(message).includes('SDK_PROGRESS_ONE'),
    )
    const progressTwo = hookMessages.findIndex(message =>
      message.type === 'system' && 'subtype' in message && message.subtype === 'hook_progress' &&
      JSON.stringify(message).includes('SDK_PROGRESS_TWO'),
    )
    const response = subtypes.indexOf('hook_response')
    const resultIndex = messages.findIndex(message => message.type === 'result')
    expect(started).toBeGreaterThanOrEqual(0)
    expect(progressOne).toBeGreaterThan(started)
    expect(progressTwo).toBeGreaterThan(progressOne)
    expect(response).toBeGreaterThan(progressTwo)
    expect(resultIndex).toBeGreaterThan(-1)
    expect(messages.findIndex(message => message === hookMessages[response])).toBeLessThan(resultIndex)
    const sessionId = (messages[0] as { session_id: string }).session_id
    const hookId = JSON.stringify(hookMessages[started]).match(/"hook_id":"([^"]+)"/)?.[1]
    expect(hookId).toBeTruthy()
    for (const message of hookMessages) {
      expect(JSON.stringify(message)).toContain(sessionId)
      expect(JSON.stringify(message)).toContain(hookId!)
    }
    expect(JSON.stringify(hookMessages[progressOne])).toContain('SDK_PROGRESS_ONE')
    expect(JSON.stringify(hookMessages[progressTwo])).toContain('SDK_PROGRESS_TWO')
    expect(hookMessages[response]).toMatchObject({ outcome: 'success', exit_code: 0 })
    expect(JSON.stringify(hookMessages[response])).toContain('SDK_ASYNC_DONE')
    expect(messages.at(-1)?.type).toBe('result')
  }, TIMEOUT)

  test('two active owners do not exchange payloads or hook messages', async () => {
    harness = await createSdkHarness({
      projectSettings: { hooks: { UserPromptSubmit: [{ hooks: [{
        type: 'command',
        command: `input=$(cat); if [[ "$input" == *OWNER_A_PROMPT* ]]; then label=A; else label=B; fi; printf '%s' "$input" > "$label-input"; printf '{"async":true,"asyncTimeout":15000}\\n'; printf '%s_HOOK_MARKER_PROGRESS\\n' "$label"; printf started > "$label-started"; trap 'printf stopped > "$label-stopped"; exit 0' TERM INT; while [ ! -f "$label-release" ]; do sleep 0.05; done; printf '{"systemMessage":"%s_HOOK_MARKER_DONE"}\\n' "$label"; printf finished > "$label-finished"`,
      }] }] } },
    })
    const h = harness
    const gateA = createResponseGate()
    const gateB = createResponseGate()
    h.mock.setRouter(request => {
      const body = JSON.stringify(request.body)
      return body.includes('OWNER_A_PROMPT')
        ? { type: 'text', text: 'OWNER_A_RESPONSE', gate: gateA }
        : { type: 'text', text: 'OWNER_B_RESPONSE', gate: gateB }
    })
    const stopCalls = { A: 0, B: 0 }
    const makeOptions = (label: 'A' | 'B'): Options => ({
      ...base(h),
      hooks: { Stop: [{ hooks: [async () => {
        stopCalls[label]++
        if (stopCalls[label] === 1) {
          while (!existsSync(join(h.sandbox.project, `${label}-finished`))) await Bun.sleep(10)
          await Bun.sleep(50)
          return { decision: 'block', reason: `${label}_ASYNC_DELIVER` }
        }
        return {}
      }] }] },
    })
    const a = h.track(h.sdk.query({ prompt: 'OWNER_A_PROMPT', options: makeOptions('A') }))
    const b = h.track(h.sdk.query({ prompt: 'OWNER_B_PROMPT', options: makeOptions('B') }))
    const messagesA: SDKMessage[] = []
    const messagesB: SDKMessage[] = []
    const collectLive = async (
      query: Parameters<SdkHarness['collect']>[0],
      messages: SDKMessage[],
    ): Promise<unknown> => {
      try {
        while (true) {
          const next = await query.next()
          if (next.done) break
          messages.push(next.value)
        }
        return undefined
      } catch (error) {
        return error
      }
    }
    const pendingA = collectLive(a, messagesA)
    const pendingB = collectLive(b, messagesB)
    const inputsA: string[] = []
    const inputsB: string[] = []
    let errorA: unknown
    let errorB: unknown
    try {
      await waitFile(join(h.sandbox.project, 'A-input'))
      await waitFile(join(h.sandbox.project, 'B-input'))
      inputsA.push(await Bun.file(join(h.sandbox.project, 'A-input')).text())
      inputsB.push(await Bun.file(join(h.sandbox.project, 'B-input')).text())
      await h.waitFor(() => requestsCount(h) === 2)
      await h.waitFor(() =>
        messagesA.some(message => JSON.stringify(message).includes('hook_progress') && JSON.stringify(message).includes('A_HOOK_MARKER_PROGRESS')) &&
        messagesB.some(message => JSON.stringify(message).includes('hook_progress') && JSON.stringify(message).includes('B_HOOK_MARKER_PROGRESS')),
      5_000)
      await writeFile(join(h.sandbox.project, 'A-release'), 'release')
      await writeFile(join(h.sandbox.project, 'B-release'), 'release')
      gateA.release()
      gateB.release()
      ;[errorA, errorB] = await Promise.all([pendingA, pendingB])
    } finally {
      gateA.release()
      gateB.release()
      await writeFile(join(h.sandbox.project, 'A-release'), 'release').catch(() => {})
      await writeFile(join(h.sandbox.project, 'B-release'), 'release').catch(() => {})
    }
    expect(errorA).toBeUndefined()
    expect(errorB).toBeUndefined()
    expect(stopCalls).toEqual({ A: 2, B: 2 })
    expect(inputsA).toHaveLength(1)
    expect(inputsB).toHaveLength(1)
    expect(inputsA[0]).toContain('OWNER_A_PROMPT')
    expect(inputsA[0]).not.toContain('OWNER_B_PROMPT')
    expect(inputsB[0]).toContain('OWNER_B_PROMPT')
    expect(inputsB[0]).not.toContain('OWNER_A_PROMPT')
    const sessionA = inputsA[0]!.match(/"session_id":"([^"]+)"/)?.[1]
    const sessionB = inputsB[0]!.match(/"session_id":"([^"]+)"/)?.[1]
    expect(sessionA).toBeTruthy()
    expect(sessionB).toBeTruthy()
    expect(sessionA).not.toBe(sessionB)
    expect(inputsA[0]).toContain(`${sessionA}.jsonl`)
    expect(inputsB[0]).toContain(`${sessionB}.jsonl`)
    const promptA = inputsA[0]!.match(/"prompt_id":"([^"]+)"/)?.[1]
    const promptB = inputsB[0]!.match(/"prompt_id":"([^"]+)"/)?.[1]
    expect(promptA).toBeTruthy()
    expect(promptB).toBeTruthy()
    expect(promptA).not.toBe(promptB)
    const ownerEvidence = (messages: SDKMessage[], marker: 'A_HOOK_MARKER' | 'B_HOOK_MARKER') => {
      const hookMessages = messages.filter(message => {
        const serialized = JSON.stringify(message)
        return serialized.includes('UserPromptSubmit') && serialized.includes('hook_')
      })
      const subtypes = hookMessages.map(message => JSON.stringify(message).match(/"subtype":"([^"]+)"/)?.[1])
      const started = subtypes.indexOf('hook_started')
      const progress = hookMessages.findIndex(message =>
        JSON.stringify(message).includes('hook_progress') && JSON.stringify(message).includes(`${marker}_PROGRESS`),
      )
      const response = hookMessages.findIndex(message =>
        JSON.stringify(message).includes('hook_response') && JSON.stringify(message).includes(`${marker}_DONE`),
      )
      const result = messages.findIndex(message => message.type === 'result')
      expect(started).toBeGreaterThanOrEqual(0)
      expect(progress).toBeGreaterThan(started)
      expect(response).toBeGreaterThan(progress)
      expect(result).toBeGreaterThan(-1)
      expect(messages.findIndex(message => message === hookMessages[response])).toBeLessThan(result)
      const hookId = JSON.stringify(hookMessages[started]).match(/"hook_id":"([^"]+)"/)?.[1]
      expect(hookId).toBeTruthy()
      return { hookMessages, started, progress, response, hookId: hookId! }
    }
    const evidenceA = ownerEvidence(messagesA, 'A_HOOK_MARKER')
    const evidenceB = ownerEvidence(messagesB, 'B_HOOK_MARKER')
    for (const [messages, evidence, session] of [
      [messagesA, evidenceA, sessionA],
      [messagesB, evidenceB, sessionB],
    ] as const) {
      for (const index of [evidence.started, evidence.progress, evidence.response]) {
        expect(messages.find(message => message === evidence.hookMessages[index])).toMatchObject({
          session_id: session, hook_id: evidence.hookId,
        })
      }
    }
    const serializedA = JSON.stringify(messagesA)
    const serializedB = JSON.stringify(messagesB)
    expect(serializedA).toContain('OWNER_A_RESPONSE')
    expect(serializedA).not.toContain('OWNER_B_RESPONSE')
    expect(serializedB).toContain('OWNER_B_RESPONSE')
    expect(serializedB).not.toContain('OWNER_A_RESPONSE')
    expect(serializedA).not.toContain(sessionB!)
    expect(serializedA).not.toContain(evidenceB.hookId)
    expect(serializedA).not.toContain('B_HOOK_MARKER')
    expect(serializedB).not.toContain(sessionA!)
    expect(serializedB).not.toContain(evidenceA.hookId)
    expect(serializedB).not.toContain('A_HOOK_MARKER')
  }, TIMEOUT)

  test('initialization failure preserves a pending async owner and later delivery', async () => {
    harness = await createSdkHarness({
      projectSettings: { hooks: { UserPromptSubmit: [{ hooks: [{
        type: 'command',
        command: `cat >/dev/null; printf '{"async":true,"asyncTimeout":30000}\\n'; printf 'INIT_B_PROGRESS\\n'; printf started > init-b-started; trap 'printf stopped > init-b-stopped; exit 0' TERM INT; while [ ! -f init-b-release ]; do sleep 0.05; done; printf '{"systemMessage":"INIT_B_ASYNC_DONE"}\\n'; printf finished > init-b-finished`,
      }] }] } },
    })
    const h = harness
    const gateB = createResponseGate()
    let modelCalls = 0
    h.mock.setRouter(() => {
      modelCalls++
      return {
        type: 'text', text: `INIT_B_MODEL_${modelCalls}`,
        ...(modelCalls === 1 ? { gate: gateB } : {}),
      }
    })
    let otherCalls = 0
    let stopCalls = 0
    const other = h.track(h.sdk.query({
      prompt: 'OTHER_OWNER_SURVIVES',
      options: {
        ...base(h),
        hooks: {
          UserPromptSubmit: [{ hooks: [async () => { otherCalls++; return {} }] }],
          Stop: [{ hooks: [async () => {
            stopCalls++
            return stopCalls === 1 ? { decision: 'block', reason: 'INIT_B_DELIVER' } : {}
          }] }],
        },
      },
    }))
    const messages: SDKMessage[] = []
    const pending = (async (): Promise<unknown> => {
      try {
        while (true) {
          const next = await other.next()
          if (next.done) break
          messages.push(next.value)
        }
        return undefined
      } catch (error) {
        return error
      }
    })()
    try {
      await waitFile(join(h.sandbox.project, 'init-b-started'))
      await h.waitFor(() => messages.some(message => {
        const serialized = JSON.stringify(message)
        return serialized.includes('hook_progress') && serialized.includes('INIT_B_PROGRESS')
      }), 5_000)
      const failed = h.sdk.query({
        prompt: 'must not run',
        options: {
          ...base(h), thinkingConfig: { type: 'enabled' } as Options['thinkingConfig'],
        },
      })
      expect((await h.collect(failed)).error).toBeInstanceOf(Error)
      await failed.return(undefined).catch(() => {})
      await failed.return(undefined).catch(() => {})
      expect(existsSync(join(h.sandbox.project, 'init-b-stopped'))).toBe(false)
      expect(existsSync(join(h.sandbox.project, 'init-b-finished'))).toBe(false)

      await writeFile(join(h.sandbox.project, 'init-b-release'), 'release')
      await waitFile(join(h.sandbox.project, 'init-b-finished'))
      gateB.release()
      expect(await pending).toBeUndefined()
      expect(otherCalls).toBe(1)
      expect(stopCalls).toBe(2)
      expect(modelCalls).toBe(2)
      expect(JSON.stringify(h.mock.requests.at(-1)?.body)).toContain('INIT_B_ASYNC_DONE')
      expect(JSON.stringify(messages)).toContain('INIT_B_ASYNC_DONE')
      expect(existsSync(join(h.sandbox.project, 'init-b-stopped'))).toBe(false)
    } finally {
      gateB.release()
      await writeFile(join(h.sandbox.project, 'init-b-release'), 'release').catch(() => {})
      await other.close('init-failure-final-B').catch(() => {})
    }
  }, TIMEOUT)

  test.each(['exhaust', 'return', 'close', 'abort'] as const)('%s finalizes A while B stays pending and deliverable', async mode => {
    harness = await createSdkHarness({
      projectSettings: { hooks: { UserPromptSubmit: [{ hooks: [{
        type: 'command',
        command: `input=$(cat); if [[ "$input" == *OWNER_A* ]]; then label=a; else label=b; fi; printf '{"async":true,"asyncTimeout":30000}\\n'; printf '%s_PROGRESS\\n' "$label"; printf started > "$label-started"; trap 'printf stopped > "$label-stopped"; exit 0' TERM INT; while [ ! -f "$label-release" ]; do sleep 0.05; done; printf '{"systemMessage":"ASYNC_DONE_%s"}\\n' "$label"; printf finished > "$label-finished"`,
      }] }] } },
    })
    const h = harness
    const gateA = createResponseGate()
    const gateB = createResponseGate()
    const abortA = new AbortController()
    let modelB = 0
    h.mock.setRouter(request => {
      const body = JSON.stringify(request.body)
      if (body.includes('OWNER_A')) return { type: 'text', text: 'OWNER_A_MODEL', gate: gateA }
      modelB++
      return {
        type: 'text', text: `OWNER_B_MODEL_${modelB}`,
        ...(modelB === 1 ? { gate: gateB } : {}),
      }
    })
    let stopB = 0
    const a = h.track(h.sdk.query({
      prompt: 'OWNER_A start async',
      options: { ...base(h), abortController: abortA },
    }))
    const b = h.track(h.sdk.query({
      prompt: 'OWNER_B start async',
      options: {
        ...base(h),
        hooks: { Stop: [{ hooks: [async () => {
          stopB++
          if (stopB === 1) return { decision: 'block', reason: 'DELIVER_B_ASYNC' }
          return {}
        }] }] },
      },
    }))
    const collectLive = async (
      query: Parameters<SdkHarness['collect']>[0],
      messages: SDKMessage[],
    ): Promise<unknown> => {
      try {
        while (true) {
          const next = await query.next()
          if (next.done) break
          messages.push(next.value)
        }
        return undefined
      } catch (error) {
        return error
      }
    }
    const messagesA: SDKMessage[] = []
    const messagesB: SDKMessage[] = []
    let bDone = false
    const pendingA = collectLive(a, messagesA)
    const pendingB = collectLive(b, messagesB).finally(() => { bDone = true })
    try {
      await waitFile(join(h.sandbox.project, 'a-started'))
      await waitFile(join(h.sandbox.project, 'b-started'))
      await h.waitFor(() => requestsCount(h) === 2)
      await h.waitFor(() =>
        messagesA.some(message => {
          const serialized = JSON.stringify(message)
          return serialized.includes('hook_progress') && serialized.includes('a_PROGRESS')
        }) && messagesB.some(message => {
          const serialized = JSON.stringify(message)
          return serialized.includes('hook_progress') && serialized.includes('b_PROGRESS')
        }),
      5_000)

      gateA.release()
      if (mode === 'return') await a.return(undefined)
      if (mode === 'close') await a.close('wp2-close-A')
      if (mode === 'abort') {
        abortA.abort('wp2-abort-A')
        await a.return(undefined).catch(() => {})
      }
      await pendingA
      if (mode === 'exhaust') expect(await pendingA).toBeUndefined()
      await waitFile(join(h.sandbox.project, 'a-stopped'))
      expect(existsSync(join(h.sandbox.project, 'b-stopped'))).toBe(false)
      expect(existsSync(join(h.sandbox.project, 'b-finished'))).toBe(false)
      expect(bDone).toBe(false)

      await writeFile(join(h.sandbox.project, 'b-release'), 'release')
      await waitFile(join(h.sandbox.project, 'b-finished'))
      gateB.release()
      expect(await pendingB).toBeUndefined()
      expect(stopB).toBe(2)
      const requestsB = h.mock.requests.filter(request =>
        request.path === '/v1/messages' && JSON.stringify(request.body).includes('OWNER_B'),
      )
      expect(requestsB).toHaveLength(2)
      expect(JSON.stringify(requestsB[1]?.body)).toContain('ASYNC_DONE_b')
      expect(JSON.stringify(requestsB[1]?.body)).not.toContain('ASYNC_DONE_a')
      const responsesB = messagesB.filter(message =>
        JSON.stringify(message).includes('hook_response') && JSON.stringify(message).includes('UserPromptSubmit'),
      )
      expect(responsesB.some(message => JSON.stringify(message).includes('ASYNC_DONE_b'))).toBe(true)
      const terminalEvidence = (
        messages: SDKMessage[], progressMarker: 'a_PROGRESS' | 'b_PROGRESS', responseMarker?: 'ASYNC_DONE_b',
      ) => {
        const hookMessages = messages.filter(message => {
          const serialized = JSON.stringify(message)
          return serialized.includes('UserPromptSubmit') && serialized.includes('hook_')
        })
        const started = hookMessages.findIndex(message => JSON.stringify(message).includes('hook_started'))
        const progress = hookMessages.findIndex(message =>
          JSON.stringify(message).includes('hook_progress') && JSON.stringify(message).includes(progressMarker),
        )
        const response = responseMarker
          ? hookMessages.findIndex(message =>
              JSON.stringify(message).includes('hook_response') && JSON.stringify(message).includes(responseMarker),
            )
          : -1
        expect(started).toBeGreaterThanOrEqual(0)
        expect(progress).toBeGreaterThan(started)
        if (responseMarker) expect(response).toBeGreaterThan(progress)
        const sessionId = (messages[0] as { session_id: string }).session_id
        const hookId = JSON.stringify(hookMessages[started]).match(/"hook_id":"([^"]+)"/)?.[1]
        expect(sessionId).toBeTruthy()
        expect(hookId).toBeTruthy()
        for (const index of [started, progress, ...(response >= 0 ? [response] : [])]) {
          expect(hookMessages[index]).toMatchObject({ session_id: sessionId, hook_id: hookId })
        }
        for (const message of hookMessages.filter(message => JSON.stringify(message).includes('hook_response'))) {
          expect(message).toMatchObject({ session_id: sessionId, hook_id: hookId })
        }
        return { sessionId, hookId: hookId! }
      }
      const evidenceA = terminalEvidence(messagesA, 'a_PROGRESS')
      const evidenceB = terminalEvidence(messagesB, 'b_PROGRESS', 'ASYNC_DONE_b')
      const serializedA = JSON.stringify(messagesA)
      const serializedB = JSON.stringify(messagesB)
      expect(serializedA).toContain('a_PROGRESS')
      expect(serializedA).not.toContain('b_PROGRESS')
      expect(serializedA).not.toContain('ASYNC_DONE_b')
      expect(serializedA).not.toContain(evidenceB.sessionId)
      expect(serializedA).not.toContain(evidenceB.hookId)
      expect(serializedB).toContain('b_PROGRESS')
      expect(serializedB).toContain('ASYNC_DONE_b')
      expect(serializedB).not.toContain('a_PROGRESS')
      expect(serializedB).not.toContain('ASYNC_DONE_a')
      expect(serializedB).not.toContain(evidenceA.sessionId)
      expect(serializedB).not.toContain(evidenceA.hookId)
      const finalResponse = messagesB.findLastIndex(message =>
        JSON.stringify(message).includes('hook_response') && JSON.stringify(message).includes('UserPromptSubmit'),
      )
      expect(messagesB.slice(finalResponse + 1).filter(message =>
        JSON.stringify(message).includes('hook_progress'),
      )).toEqual([])
      expect(serializedA).not.toContain('OWNER_B_MODEL')
      expect(serializedB).not.toContain('OWNER_A_MODEL')
      expect(existsSync(join(h.sandbox.project, 'b-stopped'))).toBe(false)
      await b.close('wp2-close-B')
    } finally {
      gateA.release()
      gateB.release()
      await writeFile(join(h.sandbox.project, 'a-release'), 'release').catch(() => {})
      await writeFile(join(h.sandbox.project, 'b-release'), 'release').catch(() => {})
      await a.close('wp2-final-A').catch(() => {})
      await b.close('wp2-final-B').catch(() => {})
    }
  }, TIMEOUT)

  test('StopFailure hook response precedes the preserved terminal error result', async () => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.enqueue({
      type: 'error', status: 400,
      body: { type: 'error', error: { type: 'invalid_request_error', message: 'DIST_STOP_FAILURE_ERROR' } },
    })
    const query = h.track(h.sdk.query({
      prompt: 'failure ordering',
      options: { ...base(h), hooks: { StopFailure: [{ hooks: [async () => ({})] }] } },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeInstanceOf(Error)
    expect((result.error as Error).message).toContain('DIST_STOP_FAILURE_ERROR')
    const serialized = result.messages.map(message => JSON.stringify(message))
    const hookIndex = serialized.findIndex(message => message.includes('hook_response') && message.includes('StopFailure'))
    const resultIndex = result.messages.findIndex(message => message.type === 'result')
    expect(hookIndex).toBeGreaterThanOrEqual(0)
    expect(resultIndex).toBeGreaterThan(hookIndex)
  }, TIMEOUT)
})
```

继续创建 `tests/wp2SdkAsyncInitializationFailure.test.ts`，用真实 `createSdkQuery()` cleanup 和受控 `getCommands` 故障注入验证 owner-local pending/interval；这不是用 registry 单测替代 dist 终态，而是补足 dist 无法在 initialize 阶段公开注入 pending 的资源证据：

```ts
import { afterEach, expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { ShellCommand } from '../src/utils/ShellCommand.ts'
import {
  clearAllAsyncHooks,
  finalizePendingAsyncHooks,
  getPendingAsyncHooks,
  registerPendingAsyncHook,
} from '../src/utils/hooks/AsyncHookRegistry.ts'
import {
  finalizeQueryScope,
  getQueryScopeCacheKey,
  runWithParentSnapshot,
} from '../src/utils/sdkQueryScope.ts'

await import('../src/utils/sdkQuery.ts')
const commandsActual = await import('../src/commands.ts?actual')

function fakeShell(): {
  shell: ShellCommand
  state: { kills: number; cleanups: number }
} {
  let status: 'running' | 'completed' | 'killed' = 'running'
  const state = { kills: 0, cleanups: 0 }
  const shell = {
    get status() { return status },
    result: Promise.resolve({ code: 0, stdout: '', stderr: '' }),
    taskOutput: {
      async getStdout() { return '' },
      getStderr() { return '' },
    },
    kill() { state.kills++; status = 'killed' },
    cleanup() { state.cleanups++ },
  }
  return { shell: shell as unknown as ShellCommand, state }
}

function registerShared(shell: ShellCommand): void {
  registerPendingAsyncHook({
    processId: 'shared-init-process',
    hookId: 'shared-init-hook',
    asyncResponse: { async: true },
    hookName: 'UserPromptSubmit:Callback',
    hookEvent: 'UserPromptSubmit',
    command: 'controlled-init-failure',
    shellCommand: shell,
  })
}

afterEach(() => {
  clearAllAsyncHooks()
  mock.module('../src/commands.ts', () => commandsActual)
})

test('initialization failure clears only its own pending process and interval', async () => {
  const setupBoom = new Error('WP2_CONTROLLED_INIT_FAILURE')
  const a = fakeShell()
  const b = fakeShell()
  const ownerB = {}
  let ownerAId = -1
  let ownerBId = -1
  let pendingAtFailure: string[] = []
  let intervalStopsA = 0
  let intervalStopsB = 0

  await runWithParentSnapshot(undefined, () => {
    ownerBId = getQueryScopeCacheKey()
    registerShared(b.shell)
    const pending = getPendingAsyncHooks()[0]!
    const stop = pending.stopProgressInterval
    pending.stopProgressInterval = () => { intervalStopsB++; stop() }
  }, ownerB)

  mock.module('../src/commands.ts', () => ({
    ...commandsActual,
    getCommands: async () => {
      ownerAId = getQueryScopeCacheKey()
      registerShared(a.shell)
      const pending = getPendingAsyncHooks()[0]!
      const stop = pending.stopProgressInterval
      pending.stopProgressInterval = () => { intervalStopsA++; stop() }
      pendingAtFailure = getPendingAsyncHooks().map(hook => hook.processId)
      throw setupBoom
    },
  }))
  const { createSdkQuery } = await import('../src/utils/sdkQuery.ts?wp2-async-init-failure')
  const home = await mkdtemp(join('/tmp', 'wp2-async-init-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  const query = createSdkQuery({
    prompt: 'fail after async registration',
    options: { tools: [], persistSession: false },
  })
  try {
    await expect(query.next()).rejects.toBe(setupBoom)
    expect(pendingAtFailure).toEqual(['shared-init-process'])
    expect(ownerAId).toBeGreaterThan(0)
    expect(ownerBId).toBeGreaterThan(0)
    expect(ownerAId).not.toBe(ownerBId)
    expect(getPendingAsyncHooks(ownerAId)).toEqual([])
    expect(a.state).toEqual({ kills: 1, cleanups: 1 })
    expect(intervalStopsA).toBe(1)

    await runWithParentSnapshot(undefined, async () => {
      expect(getPendingAsyncHooks().map(hook => hook.processId)).toEqual(['shared-init-process'])
      expect(b.state).toEqual({ kills: 0, cleanups: 0 })
      expect(intervalStopsB).toBe(0)
      await finalizePendingAsyncHooks()
      expect(getPendingAsyncHooks()).toEqual([])
    }, ownerB)
    expect(b.state).toEqual({ kills: 1, cleanups: 1 })
    expect(intervalStopsB).toBe(1)
    expect(intervalStopsA).toBe(1)
    await expect(query.return(undefined)).rejects.toBe(setupBoom)
  } finally {
    await query.return(undefined).catch(() => {})
    finalizeQueryScope(ownerB)
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    await rm(home, { recursive: true, force: true })
  }
})
```

- [ ] **Step 2: 写真实 dist print NDJSON 与 interactive trace 测试**

先给 `tests/integration/config-acceptance/form/launcher.ts` 的测试专用 `runPrint()` 增加可选 stdout 观察回调；回调按实际到达的 chunk  await，测试只有在 NDJSON 中观察到目标 progress 后才释放 command gate。生产 launcher/CLI 不变，现有三参数调用保持兼容：

```ts
export interface Launcher {
  form: Form
  runPrint(
    args: string[],
    sandbox: Sandbox,
    mockUrl: string,
    onStdout?: (chunk: string) => void | Promise<void>,
  ): Promise<PrintResult>
  spawnRepl(opts: { sandbox: Sandbox; mockUrl: string; cols?: number; rows?: number }): Promise<PtySession>
  managedEnv(sandbox: Sandbox): Record<string, string> | null
}
```

将 `createFormLauncher()` 中的 `runPrint` 实现完整替换为：

```ts
    async runPrint(args, sandbox, mockUrl, onStdout) {
      const entry = form === 'dist' ? await distMainPath() : await sourceCliPath()
      const proc = Bun.spawn([process.execPath, entry, ...args], {
        cwd: sandbox.project,
        env: baseChildEnv(sandbox, mockUrl, form),
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const stdout = (async () => {
        let out = ''
        const decoder = new TextDecoder()
        const reader = proc.stdout.getReader()
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          const chunk = decoder.decode(value, { stream: true })
          out += chunk
          await onStdout?.(chunk)
        }
        return out + decoder.decode()
      })()
      const [out, err, code] = await Promise.all([
        stdout, new Response(proc.stderr).text(), proc.exited,
      ])
      return { out: stripAnsi(out), err: stripAnsi(err), code }
    },
```

创建 `tests/integration/config-acceptance/wp2-hooks-core.test.ts`：

```ts
import { afterEach, describe, expect, test } from 'bun:test'
import { readFile, rm, writeFile } from 'node:fs/promises'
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
    globalConfig: { customApiKeyResponses: { approved: ['mock-key'] } },
  })
  sandbox.env.CLAUDE_CODE_MAX_RETRIES = '0'
}

describe('WP2-A dist CLI and print evidence', () => {
  test('stream-json emits async started, progress, response, then result with owner output', async () => {
    await setup({ hooks: {
      UserPromptSubmit: [{ hooks: [{
        type: 'command',
        command: `cat >/dev/null; printf '{"async":true,"asyncTimeout":15000}\\n'; printf 'PRINT_PROGRESS_ONE\\n'; sleep 1.2; printf 'PRINT_PROGRESS_TWO\\n'; while [ ! -f print-async-release ]; do sleep 0.05; done; printf '{"systemMessage":"PRINT_ASYNC_DONE"}\\n'; printf done > print-async-done`,
      }] }],
      Stop: [{ hooks: [{
        type: 'command',
        command: `cat >/dev/null; if [ ! -f print-stop-once ]; then printf once > print-stop-once; while [ ! -f print-async-done ]; do sleep 0.05; done; sleep 0.05; printf '{"decision":"block","reason":"PRINT_ASYNC_DELIVER"}'; fi`,
      }] }],
    } })
    const h = sandbox!
    const m = mock!
    m.enqueue(
      { type: 'text', text: 'PRINT_ASYNC_FIRST_MODEL' },
      { type: 'text', text: 'PRINT_ASYNC_FINAL_MODEL' },
    )
    let stdoutBuffer = ''
    let released = false
    const result = await createFormLauncher('dist').runPrint([
      '-p', 'observe print async hooks', '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], h, m.url, async chunk => {
      stdoutBuffer += chunk
      const lines = stdoutBuffer.split('\n')
      stdoutBuffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line) continue
        const message = JSON.parse(line) as { subtype?: string; output?: string }
        if (
          !released && message.subtype === 'hook_progress' &&
          message.output?.includes('PRINT_PROGRESS_TWO')
        ) {
          released = true
          await writeFile(join(h.project, 'print-async-release'), 'release')
        }
      }
    })
    expect(result.code).toBe(0)
    const messages = result.out.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as {
      type: string; subtype?: string; hook_event?: string; hook_id?: string
      session_id?: string; output?: string; outcome?: string; exit_code?: number
    })
    const promptHooks = messages.filter(message => message.hook_event === 'UserPromptSubmit')
    const subtypes = promptHooks.map(message => message.subtype)
    expect(released).toBe(true)
    const started = subtypes.indexOf('hook_started')
    const progressOne = promptHooks.findIndex(message =>
      message.subtype === 'hook_progress' && message.output?.includes('PRINT_PROGRESS_ONE'),
    )
    const progressTwo = promptHooks.findIndex(message =>
      message.subtype === 'hook_progress' && message.output?.includes('PRINT_PROGRESS_TWO'),
    )
    const response = subtypes.indexOf('hook_response')
    const resultIndex = messages.findIndex(message => message.type === 'result')
    expect(started).toBeGreaterThanOrEqual(0)
    expect(progressOne).toBeGreaterThan(started)
    expect(progressTwo).toBeGreaterThan(progressOne)
    expect(response).toBeGreaterThan(progressTwo)
    expect(messages.findIndex(message => message === promptHooks[response])).toBeLessThan(resultIndex)
    expect(promptHooks[progressOne]?.output).toContain('PRINT_PROGRESS_ONE')
    expect(promptHooks[progressTwo]?.output).toContain('PRINT_PROGRESS_TWO')
    expect(promptHooks[response]).toMatchObject({ outcome: 'success', exit_code: 0 })
    expect(promptHooks[response]?.output).toContain('PRINT_ASYNC_DONE')
    expect(new Set(promptHooks.map(message => message.hook_id)).size).toBe(1)
    const owner = (messages[resultIndex] as { session_id?: string }).session_id
    expect(owner).toBeTruthy()
    for (const message of promptHooks) expect(message.session_id).toBe(owner)
    expect(messages.at(-1)).toMatchObject({ type: 'result', subtype: 'success' })
    expect(JSON.stringify(m.requests.at(-1)?.body)).toContain('PRINT_ASYNC_DONE')
  }, 30_000)

  test('stream-json emits started and command-error response before result', async () => {
    await setup({ hooks: {
      UserPromptSubmit: [{ hooks: [{
        type: 'command', command: "cat >/dev/null; printf 'PRINT_COMMAND_ERROR' >&2; exit 1",
      }] }],
    } })
    const h = sandbox!
    const m = mock!
    m.enqueue({ type: 'text', text: 'PRINT_COMMAND_ERROR_DONE' })
    const result = await createFormLauncher('dist').runPrint([
      '-p', 'observe print command error', '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], h, m.url)
    expect(result.code).toBe(0)
    const messages = result.out.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as {
      type: string; subtype?: string; hook_event?: string
      session_id?: string; output?: string; outcome?: string; exit_code?: number
    })
    const started = messages.findIndex(message => message.subtype === 'hook_started')
    const response = messages.findIndex(message => message.subtype === 'hook_response')
    const resultIndex = messages.findIndex(message => message.type === 'result')
    expect(started).toBeGreaterThanOrEqual(0)
    expect(response).toBeGreaterThan(started)
    expect(resultIndex).toBeGreaterThan(response)
    expect(messages[response]).toMatchObject({ outcome: 'error', exit_code: 1 })
    expect(messages[response]?.output).toContain('PRINT_COMMAND_ERROR')
    expect(messages[response]?.session_id).toBe((messages[resultIndex] as { session_id?: string }).session_id)
  }, 30_000)

  test('StopFailure response precedes error result without rewriting API error', async () => {
    await setup({ hooks: {
      StopFailure: [{ matcher: '*', hooks: [{ type: 'command', command: 'cat >/dev/null' }] }],
    } })
    const h = sandbox!
    const m = mock!
    m.enqueue({
      type: 'error', status: 400,
      body: { type: 'error', error: { type: 'invalid_request_error', message: 'PRINT_STOP_FAILURE_ORIGINAL' } },
    })
    const result = await createFormLauncher('dist').runPrint([
      '-p', 'trigger failure', '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], h, m.url)
    expect(result.code).not.toBe(0)
    const messages = result.out.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as {
      type: string; subtype?: string; hook_event?: string; errors?: string[]
    })
    const hookIndex = messages.findIndex(message =>
      message.subtype === 'hook_response' && message.hook_event === 'StopFailure',
    )
    const resultIndex = messages.findIndex(message => message.type === 'result')
    expect(hookIndex).toBeGreaterThanOrEqual(0)
    expect(resultIndex).toBeGreaterThan(hookIndex)
    expect(JSON.stringify(messages[resultIndex])).toContain('PRINT_STOP_FAILURE_ORIGINAL')
  }, 30_000)

  test('interactive PTY records prompt then Stop with real dist', async () => {
    const trace = join(process.env.TMPDIR ?? '/tmp', `wp2-interactive-${Date.now()}.log`)
    await setup({ hooks: {
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: `printf 'UserPromptSubmit\n' >> '${trace}'` }] }],
      Stop: [{ hooks: [{ type: 'command', command: `printf 'Stop\n' >> '${trace}'` }] }],
    } })
    const h = sandbox!
    const m = mock!
    m.enqueue({ type: 'text', text: 'INTERACTIVE_WP2_DONE' })
    const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url })
    try {
      await pty.waitFor('/effort', 30_000)
      pty.write('run interactive hook trace\r')
      await pty.waitFor('INTERACTIVE_WP2_DONE', 30_000)
      pty.write('/exit\r')
      await pty.exited()
      const events = (await readFile(trace, 'utf8')).trim().split('\n')
      expect(events).toEqual(['UserPromptSubmit', 'Stop'])
    } finally {
      await pty.kill().catch(() => {})
      await rm(trace, { force: true })
    }
  }, 45_000)
})
```

- [ ] **Step 3: build 后观察 RED**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 run build && bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2SdkAsyncInitializationFailure.test.ts tests/integration/sdk/wp2-hooks-core.test.ts tests/integration/config-acceptance/wp2-hooks-core.test.ts`
Expected: exit 1；`includeHookEvents` 不在 Options、classic SDK 没有 owner-local started/progress/response、A 终态误杀 B 或 B 无法交付、初始化失败 pending/interval 未按 owner 清理。print 的既有 NDJSON 只能作为对照，不能代替 classic SDK RED；progress 不得用 sleep 后仅检查 response 的假 RED 代替。

- [ ] **Step 4: 实现 ALS 分区 hook event 路由**

将 `src/utils/hooks/hookEvents.ts` 完整替换为：

```ts
/**
 * Hook execution observations. Print uses the host handler; classic SDK uses
 * the current SdkQueryScope store so overlapping owners never share handlers.
 */
import { HOOK_EVENTS } from 'src/entrypoints/sdk/coreTypes.js'
import { logForDebugging } from '../debug.js'
import { getQueryScope, getScopedStore } from '../sdkQueryScope.js'

const ALWAYS_EMITTED_HOOK_EVENTS = ['SessionStart', 'Setup'] as const
const MAX_PENDING_EVENTS = 100

export type HookStartedEvent = {
  type: 'started'; hookId: string; hookName: string; hookEvent: string
}
export type HookProgressEvent = {
  type: 'progress'; hookId: string; hookName: string; hookEvent: string
  stdout: string; stderr: string; output: string
}
export type HookResponseEvent = {
  type: 'response'; hookId: string; hookName: string; hookEvent: string
  output: string; stdout: string; stderr: string
  exitCode?: number; outcome: 'success' | 'error' | 'cancelled'
}
export type HookExecutionEvent = HookStartedEvent | HookProgressEvent | HookResponseEvent
export type HookEventHandler = (event: HookExecutionEvent) => void

type ScopedEvents = {
  handler: HookEventHandler | null
  enabled: boolean
  pending: HookExecutionEvent[]
}
const scopedKey = Symbol('wp2-scoped-hook-events')
const pendingEvents: HookExecutionEvent[] = []
let eventHandler: HookEventHandler | null = null
let allHookEventsEnabled = false

function scoped(create = true): ScopedEvents | undefined {
  if (getQueryScope().id === 0) return undefined
  if (!create) return undefined
  return getScopedStore(scopedKey, (): ScopedEvents => ({
    handler: null, enabled: false, pending: [],
  }))
}

function appendPending(events: HookExecutionEvent[], event: HookExecutionEvent): void {
  events.push(event)
  if (events.length > MAX_PENDING_EVENTS) events.shift()
}

export function registerHookEventHandler(handler: HookEventHandler | null): void {
  const owner = scoped()
  if (owner) {
    owner.handler = handler
    if (handler && owner.pending.length > 0) {
      for (const event of owner.pending.splice(0)) handler(event)
    }
    return
  }
  eventHandler = handler
  if (handler && pendingEvents.length > 0) {
    for (const event of pendingEvents.splice(0)) handler(event)
  }
}

function emit(event: HookExecutionEvent): void {
  const owner = scoped()
  if (owner) {
    if (owner.handler) owner.handler(event)
    else appendPending(owner.pending, event)
    return
  }
  if (eventHandler) eventHandler(event)
  else appendPending(pendingEvents, event)
}

function shouldEmit(hookEvent: string): boolean {
  if ((ALWAYS_EMITTED_HOOK_EVENTS as readonly string[]).includes(hookEvent)) return true
  const enabled = scoped()?.enabled ?? allHookEventsEnabled
  return enabled && (HOOK_EVENTS as readonly string[]).includes(hookEvent)
}

export function emitHookStarted(hookId: string, hookName: string, hookEvent: string): void {
  if (shouldEmit(hookEvent)) emit({ type: 'started', hookId, hookName, hookEvent })
}

export function emitHookProgress(data: {
  hookId: string; hookName: string; hookEvent: string
  stdout: string; stderr: string; output: string
}): void {
  if (shouldEmit(data.hookEvent)) emit({ type: 'progress', ...data })
}

export function startHookProgressInterval(params: {
  hookId: string; hookName: string; hookEvent: string
  getOutput: () => Promise<{ stdout: string; stderr: string; output: string }>
  intervalMs?: number
}): () => void {
  if (!shouldEmit(params.hookEvent)) return () => {}
  let lastEmittedOutput = ''
  const interval = setInterval(() => {
    void params.getOutput().then(({ stdout, stderr, output }) => {
      if (output === lastEmittedOutput) return
      lastEmittedOutput = output
      emitHookProgress({
        hookId: params.hookId, hookName: params.hookName,
        hookEvent: params.hookEvent, stdout, stderr, output,
      })
    })
  }, params.intervalMs ?? 1000)
  interval.unref()
  return () => clearInterval(interval)
}

export function emitHookResponse(data: {
  hookId: string; hookName: string; hookEvent: string
  output: string; stdout: string; stderr: string
  exitCode?: number; outcome: 'success' | 'error' | 'cancelled'
}): void {
  const outputToLog = data.stdout || data.stderr || data.output
  if (outputToLog) {
    logForDebugging(`Hook ${data.hookName} (${data.hookEvent}) ${data.outcome}:\n${outputToLog}`)
  }
  if (shouldEmit(data.hookEvent)) emit({ type: 'response', ...data })
}

export function setAllHookEventsEnabled(enabled: boolean): void {
  const owner = scoped()
  if (owner) owner.enabled = enabled
  else allHookEventsEnabled = enabled
}

export function clearHookEventState(): void {
  eventHandler = null
  pendingEvents.length = 0
  allHookEventsEnabled = false
}
```

- [ ] **Step 5: 为 generator callback 添加 started/response 并保留实际 output**

在 generator callback 分支创建 `const callbackHookId = randomUUID()`，调用前 `emitHookStarted(...)`，成功/失败都 response。把 Task 1 的 callback 分支调整为：

```ts
    if (hook.type === 'callback') {
      const callbackTimeoutMs = hook.timeout ? hook.timeout * 1000 : timeoutMs
      const callbackHookId = randomUUID()
      const callbackHookName = `${hookEvent}:Callback`
      const { signal: abortSignal, cleanup } = createCombinedAbortSignal(signal, {
        signalB: hookBatchAbortController.signal,
        timeoutMs: callbackTimeoutMs,
      })
      emitHookStarted(callbackHookId, callbackHookName, hookEvent)
      try {
        const result = await executeHookCallback({
          toolUseID, hook, hookEvent, hookInput,
          signal: abortSignal, hookIndex, toolUseContext,
        })
        emitHookResponse({
          hookId: callbackHookId, hookName: callbackHookName, hookEvent,
          output: result.systemMessage ?? result.additionalContext ?? '',
          stdout: '', stderr: '',
          outcome: result.outcome === 'cancelled'
            ? 'cancelled'
            : result.outcome === 'success' ? 'success' : 'error',
        })
        yield result
      } catch (error) {
        const failure = abortSignal.aborted
          ? { outcome: 'cancelled' as const, hook }
          : callbackFailure(hook, hookEvent, toolUseID, error)
        emitHookResponse({
          hookId: callbackHookId, hookName: callbackHookName, hookEvent,
          output: failure.outcome === 'cancelled' ? '' : `Callback failed for ${hookEvent}`,
          stdout: '', stderr: '',
          outcome: failure.outcome === 'cancelled' ? 'cancelled' : 'error',
        })
        yield failure
      } finally {
        cleanup()
      }
      return
    }
```

OutsideREPL 的 started/response、post-await cancel 与实际 `output` 已在 Task 1 完整实现，本 Task 不重复改写该分支。generator 成功 response 同样必须保留 `result.systemMessage ?? result.additionalContext ?? ''`，错误只使用固定有界诊断，两个路径都不得虚构 `exitCode`。

- [ ] **Step 6: 实现 owner-local 可等待通道与公平的 ask/hook 合并**

`pendingHookMessages.splice()` 只能在 `ask()` 产出后运行，会在模型 gate 或 Stop callback 等待时死锁。新建 `src/utils/sdkHookMessageChannel.ts`，完整实现如下：

```ts
import type { SDKMessage } from '../entrypoints/sdk/coreTypes.js'

type Waiter = {
  resolve(result: IteratorResult<SDKMessage, void>): void
  reject(error: unknown): void
  signal?: AbortSignal
  onAbort?: () => void
}

export class SdkHookMessageChannel {
  private values: SDKMessage[] = []
  private waiter: Waiter | undefined
  private closed = false
  private failed = false
  private failure: unknown

  get bufferedCount(): number { return this.values.length }
  get hasWaiter(): boolean { return this.waiter !== undefined }
  get isClosed(): boolean { return this.closed }

  push(message: SDKMessage): void {
    if (this.closed) return
    if (this.waiter) {
      const waiter = this.takeWaiter()
      waiter.resolve({ done: false, value: message })
      return
    }
    this.values.push(message)
  }

  next(waitSignal?: AbortSignal): Promise<IteratorResult<SDKMessage, void>> {
    if (this.values.length > 0) {
      return Promise.resolve({ done: false, value: this.values.shift()! })
    }
    if (this.failed) return Promise.reject(this.failure)
    if (this.closed || waitSignal?.aborted) {
      return Promise.resolve({ done: true, value: undefined })
    }
    if (this.waiter) throw new Error('Only one pending SDK hook read is allowed')
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { resolve, reject }
      if (waitSignal) {
        waiter.signal = waitSignal
        waiter.onAbort = () => {
          if (this.waiter === waiter) this.takeWaiter()
          resolve({ done: true, value: undefined })
        }
        waitSignal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      this.waiter = waiter
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.waiter) this.takeWaiter().resolve({ done: true, value: undefined })
  }

  fail(error: unknown): void {
    if (this.closed || this.failed) return
    this.closed = true
    this.failed = true
    this.failure = error
    if (this.waiter) this.takeWaiter().reject(error)
  }

  drain(): SDKMessage[] { return this.values.splice(0) }

  private takeWaiter(): Waiter {
    const waiter = this.waiter!
    this.waiter = undefined
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort)
    }
    return waiter
  }
}

type MergeWinner =
  | { source: 'ask'; result: IteratorResult<SDKMessage, void> }
  | { source: 'hook'; result: IteratorResult<SDKMessage, void> }

export async function* mergeSdkAskWithHooks(
  askIterator: AsyncGenerator<SDKMessage, void>,
  hookMessages: SdkHookMessageChannel,
  cancelAsk: () => void,
): AsyncGenerator<SDKMessage, void> {
  let askDone = false
  let hookDone = false
  let preferHook = true
  let pendingAsk: Promise<MergeWinner> | undefined
  let pendingHook: Promise<MergeWinner> | undefined
  const hookWait = new AbortController()
  let primaryError: unknown

  try {
    while (!askDone) {
      pendingAsk ??= askIterator.next().then(result => ({ source: 'ask' as const, result }))
      if (!hookDone) {
        pendingHook ??= hookMessages.next(hookWait.signal).then(result => ({ source: 'hook' as const, result }))
      }
      const candidates: Promise<MergeWinner>[] = hookDone
        ? [pendingAsk]
        : preferHook
          ? [pendingHook!, pendingAsk]
          : [pendingAsk, pendingHook!]
      const winner = await Promise.race(candidates)
      if (winner.source === 'hook') {
        pendingHook = undefined
        if (winner.result.done) {
          hookDone = true
          continue
        }
        preferHook = false
        yield winner.result.value
        continue
      }
      pendingAsk = undefined
      preferHook = true
      if (winner.result.done) {
        askDone = true
        break
      }
      if (winner.result.value.type === 'result') {
        // A result is a terminal-order barrier: every already-ready hook value
        // is delivered first, but a still-waiting hook is never awaited here.
        if (pendingHook && !hookMessages.hasWaiter) {
          const readyHook = await pendingHook
          pendingHook = undefined
          if (readyHook.source === 'hook' && !readyHook.result.done) {
            yield readyHook.result.value
          }
        }
        for (const message of hookMessages.drain()) yield message
      }
      yield winner.result.value
    }
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    hookWait.abort()
    let hookError: unknown
    if (pendingHook) {
      try {
        const result = await pendingHook
        if (result.source === 'hook' && !result.result.done) {
          yield result.result.value
        }
      } catch (error) { hookError = error }
    }
    for (const message of hookMessages.drain()) yield message
    if (!askDone) {
      try {
        cancelAsk()
        if (pendingAsk) await pendingAsk.catch(() => {})
        await askIterator.return(undefined)
      } catch (error) {
        if (primaryError === undefined) throw error
      }
    }
    if (primaryError === undefined && hookError !== undefined) throw hookError
  }
}
```

`pendingAsk` 在同一 ask 未完成前始终复用，绝不并发调用 `next()`。`preferHook` 在两个已就绪来源间交替，避免持续 hook 输出饿死模型结果。`waitSignal` 只取消当前等待，不关闭通道；close/fail 会移除 abort listener。通道关闭后的 late push 是明确终态丢弃，不影响正常 backpressure。

在 `runtimeTypes.ts` 的 `includePartialMessages` 后实际增加：

```ts
/** Emit hook_started, hook_progress and hook_response messages for this query. */
includeHookEvents?: boolean;
```

在 `sdkQuery.ts` 增加生产导入：

```ts
import {
  SdkHookMessageChannel,
  mergeSdkAskWithHooks,
} from './sdkHookMessageChannel.js'
import {
  registerHookEventHandler,
  setAllHookEventsEnabled,
  type HookExecutionEvent,
} from './hooks/hookEvents.js'
import { getHookOwnerContext } from './hooks/hookOwnerContext.js'
```

增加完整事件映射函数：

```ts
function sdkHookMessage(event: HookExecutionEvent, sessionId: string): SDKMessage {
  const base = {
    hook_id: event.hookId,
    hook_name: event.hookName,
    hook_event: event.hookEvent,
    uuid: randomUUID(),
    session_id: sessionId,
  }
  switch (event.type) {
    case 'started':
      return { type: 'system', subtype: 'hook_started', ...base }
    case 'progress':
      return {
        type: 'system', subtype: 'hook_progress', ...base,
        stdout: event.stdout, stderr: event.stderr, output: event.output,
      }
    case 'response':
      return {
        type: 'system', subtype: 'hook_response', ...base,
        output: event.output, stdout: event.stdout, stderr: event.stderr,
        ...(event.exitCode === undefined ? {} : { exit_code: event.exitCode }),
        outcome: event.outcome,
      }
  }
}
```

在 `createSdkQuery()` closure 中创建 `const hookMessages = new SdkHookMessageChannel()`。在 `registerSdkHooks(options.hooks)` 之前、当前 owner ALS 内实际注册：

```ts
setAllHookEventsEnabled(options.includeHookEvents === true)
registerHookEventHandler(event => {
  const sessionId = getHookOwnerContext()?.sessionId ?? getSessionId()
  hookMessages.push(sdkHookMessage(event, sessionId))
})
```

cleanup 中对称调用 `registerHookEventHandler(null)` 与 `setAllHookEventsEnabled(false)`；只在当前 owner 的 scope 执行，不影响 host print。将原 `for await (const output of ask({ ... }))` 改为对同一个 `askIterator` 调用 `mergeSdkAskWithHooks(askIterator, hookMessages, () => turnAbortController.abort('return'))`；保留现有 ask 参数和 terminalErrorResult 处理，不复制 ask 实现。

`run()` 的 finally 先执行现有 cleanup（包括 finalize async hooks 和注销 event handler），再 `for (const message of hookMessages.drain()) yield message`，最后 `hookMessages.close()`。`run()` 还必须把 ask 的 result 暂存在 `deferredResult`，在 finally drain 完成后才 yield；terminalErrorResult 的既有错误记录不变。这样 cleanup 产生的 response 不落在 result 之后或 generator done 之后，primaryError 仍不被覆盖。初始化失败但没有进入 merge 的路径也必须在异常出口 close，不留下 waiter。

新增 `tests/wp2SdkHookMessageQueue.test.ts`，完整测试 waiter 与公平合并：

```ts
import { describe, expect, test } from 'bun:test'
import type { SDKMessage } from '../src/entrypoints/sdk/coreTypes.ts'
import {
  SdkHookMessageChannel,
  mergeSdkAskWithHooks,
} from '../src/utils/sdkHookMessageChannel.ts'

function message(marker: string): SDKMessage {
  return { type: 'system', subtype: 'hook_progress', marker } as SDKMessage
}

describe('SdkHookMessageChannel', () => {
  test('closes and cancels a single waiter without leaking its listener', async () => {
    const channel = new SdkHookMessageChannel()
    const controller = new AbortController()
    const waiting = channel.next(controller.signal)
    controller.abort()
    expect((await waiting).done).toBe(true)
    expect(channel.hasWaiter).toBe(false)
    channel.push(message('after-cancel'))
    expect((await channel.next()).value).toMatchObject({ marker: 'after-cancel' })
    const closed = channel.next()
    channel.close()
    expect((await closed).done).toBe(true)
    expect(channel.hasWaiter).toBe(false)
  })

  test('drains buffered values before surfacing failure and rejects a waiting reader', async () => {
    const channel = new SdkHookMessageChannel()
    const boom = new Error('hook channel failed')
    channel.push(message('buffered'))
    channel.fail(boom)
    expect((await channel.next()).value).toMatchObject({ marker: 'buffered' })
    await expect(channel.next()).rejects.toBe(boom)
    const other = new SdkHookMessageChannel()
    const waiting = other.next()
    other.fail(boom)
    await expect(waiting).rejects.toBe(boom)
    expect(other.hasWaiter).toBe(false)
  })
})

describe('mergeSdkAskWithHooks', () => {
  test('delivers progress while the model is gated without concurrent ask.next', async () => {
    let resolveModel!: (value: SDKMessage) => void
    const modelGate = new Promise<SDKMessage>(resolve => { resolveModel = resolve })
    let lastAskNext: Promise<IteratorResult<SDKMessage, void>> | undefined
    let nextCalls = 0
    let closed = false
    async function* ask(): AsyncGenerator<SDKMessage, void> {
      try {
        nextCalls++
        yield await modelGate
      } finally {
        closed = true
      }
    }
    const iterator = ask()
    const tracked: AsyncGenerator<SDKMessage, void> = {
      next() {
        const next = iterator.next()
        lastAskNext = next
        return next
      },
      return: value => iterator.return(value),
      throw: error => iterator.throw(error),
      [Symbol.asyncIterator]() { return this },
    }
    const channel = new SdkHookMessageChannel()
    const merged = mergeSdkAskWithHooks(tracked, channel, () => {})
    const first = merged.next()
    channel.push(message('ONE'))
    expect((await first).value).toMatchObject({ marker: 'ONE' })
    const second = merged.next()
    channel.push(message('TWO'))
    expect((await second).value).toMatchObject({ marker: 'TWO' })
    expect(nextCalls).toBe(1)
    resolveModel(message('model'))
    await lastAskNext
    channel.push(message('queued'))
    const third = merged.next()
    expect((await third).value).toMatchObject({ marker: 'model' })
    expect((await merged.next()).value).toMatchObject({ marker: 'queued' })
    expect((await merged.next()).done).toBe(true)
    expect(closed).toBe(true)
    expect(channel.hasWaiter).toBe(false)
  })

  test('delivers an already-ready hook response before the result', async () => {
    let resolveResult!: (value: SDKMessage) => void
    const resultGate = new Promise<SDKMessage>(resolve => { resolveResult = resolve })
    async function* ask(): AsyncGenerator<SDKMessage, void> {
      yield await resultGate
    }
    const channel = new SdkHookMessageChannel()
    const merged = mergeSdkAskWithHooks(ask(), channel, () => {})
    const first = merged.next()
    channel.push(message('started'))
    expect((await first).value).toMatchObject({ marker: 'started' })
    channel.push(message('response'))
    resolveResult({ type: 'result', subtype: 'success' } as SDKMessage)
    const second = merged.next()
    expect((await second).value).toMatchObject({ marker: 'response' })
    expect((await merged.next()).value).toMatchObject({ type: 'result' })
    expect((await merged.next()).done).toBe(true)
  })

  test('drains a queued hook before preserving the primary ask error', async () => {
    const boom = new Error('model failed')
    let rejectModel!: (error: Error) => void
    const gate = new Promise<SDKMessage>((_, reject) => { rejectModel = reject })
    async function* ask(): AsyncGenerator<SDKMessage, void> {
      await gate
      yield message('unreachable')
    }
    const channel = new SdkHookMessageChannel()
    const merged = mergeSdkAskWithHooks(ask(), channel, () => {})
    const first = merged.next()
    channel.push(message('first'))
    expect((await first).value).toMatchObject({ marker: 'first' })
    const terminal = merged.next()
    rejectModel(boom)
    queueMicrotask(() => channel.push(message('drained')))
    expect((await terminal).value).toMatchObject({ marker: 'drained' })
    await expect(merged.next()).rejects.toBe(boom)
    expect(channel.hasWaiter).toBe(false)
  })
})
```

在创建生产模块前先运行：

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2SdkHookMessageQueue.test.ts`
Expected: exit 1，明确因 `src/utils/sdkHookMessageChannel.ts` 不存在而失败。

实现后再次运行同一命令，Expected: 全部 PASS。随后运行 Task 5 的真实 dist TWO、A/B 和 exhaust/return/close/abort 测试。不得通过提前释放 gate、延长 sleep 或仅检查最终 response 代替实时 progress。

- [ ] **Step 7: 运行真实 dist、已有 SDK/print 回归与类型检查**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 run build && bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2SdkHookMessageQueue.test.ts tests/wp2SdkAsyncInitializationFailure.test.ts tests/integration/sdk/wp2-hooks-core.test.ts tests/integration/config-acceptance/wp2-hooks-core.test.ts tests/integration/sdk/hooks.test.ts tests/integration/sdk/query-lifecycle.test.ts tests/integration/config-acceptance/hooks-matrix.test.ts && bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 run typecheck`
Expected: 全部 exit 0；SDK/print/PTY 都是当前 build 的真实 dist；SDK 与 print 均有 started→progress→response→result、owner、stdout/output 和终态，return/close/abort/初始化失败的 B owner 仍 pending 且可交付；没有 skip，没有真实 provider 请求。

- [ ] **Step 8: 登记 draft coverage**

将 `docs/architecture/coverage/upstream-query-hooks-core.yaml` 完整替换为：

```yaml
schema_version: 1
spec_id: upstream-query-hooks-core
spec: ../../superpowers/specs/2026-12-16-upstream-query-hooks-core-design.md
status: draft
groups:
  - id: wp2-hook-owner-context
    kind: source
    section: 4
    summary: SDK ALS 的 session/prompt/transcript/cwd 边界；既有 hooks、QueryEngine、sdkQuery、permissions 仍由原 spec 主责
    files:
      - src/utils/hooks/hookOwnerContext.ts
      - src/utils/sdkHookMessageChannel.ts
  - id: wp2-hook-core-tests
    kind: test
    section: 7
    summary: 共用隔离、owner、工具权限、prompt/stop、真实 dist SDK/CLI/print/PTY 离线验收
    files:
      - tests/wp2HookExecutionIsolation.test.ts
      - tests/wp2HookOwnerScope.test.ts
      - tests/wp2SdkHookMessageQueue.test.ts
      - tests/wp2SdkAsyncInitializationFailure.test.ts
      - tests/wp2ToolPermissionHooks.test.ts
      - tests/wp2PromptStopHooks.test.ts
      - tests/integration/sdk/wp2-hooks-core.test.ts
      - tests/integration/config-acceptance/wp2-hooks-core.test.ts
```

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 scripts/check-design-docs.ts && git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 diff --check`
Expected: 均 exit 0；spec、manifest、INDEX 仍为 draft。

- [ ] **Step 9: 提交**

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 status --short
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 add src/utils/hooks/hookEvents.ts src/utils/hooks.ts src/utils/sdkQuery.ts src/utils/sdkHookMessageChannel.ts src/entrypoints/sdk/runtimeTypes.ts tests/wp2SdkHookMessageQueue.test.ts tests/wp2SdkAsyncInitializationFailure.test.ts tests/integration/sdk/wp2-hooks-core.test.ts tests/integration/config-acceptance/wp2-hooks-core.test.ts tests/integration/config-acceptance/form/launcher.ts docs/architecture/coverage/upstream-query-hooks-core.yaml
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 commit -m "Add WP2 dist hook lifecycle evidence" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

---

### Task 6: 独立 whole-branch 终审、批准后矩阵转换、全量门禁与 PR #17

**Files:**
- Review: `8d555b5c..HEAD` 的全部生产/测试/文档变更
- Modify: `fixtures/upstream-config/2.1.311/compatibility.yaml`（仅指定 8 个 ID）
- Modify: `fixtures/upstream-config/2.1.311/implementation-roadmap.yaml`（由 roadmap writer 生成）
- Modify: `docs/superpowers/specs/2026-12-16-upstream-query-hooks-core-design.md:6`
- Modify: `docs/architecture/coverage/upstream-query-hooks-core.yaml:4`
- Modify: `docs/architecture/coverage/manifest.yaml:392-396`
- Modify: `docs/architecture/INDEX.md:45`

**Interfaces:**
- Consumes: Tasks 1–5 的真实测试与 dist 证据、独立 reviewer 的 Finding ID/严重级别/文件行号、用户明确批准。
- Produces: 8 个 aligned；111/602；8 blocked / 10 excluded / 620 origin IDs 不变；PR #17 新 head 与 CI 证据，PR 不合并。

- [ ] **Step 1: 冻结待审 diff 并执行独立 whole-branch review**

先运行：

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 status --short
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 diff --stat 8d555b5c..HEAD
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 diff --check 8d555b5c..HEAD
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 diff --name-only 8d555b5c..HEAD
```

Expected: 只有本工作包文件；四个 token-count fixture 仍是未跟踪且未修改；无 whitespace error。

使用 `superpowers:requesting-code-review` 交给未参与 Tasks 1–5 的独立 reviewer，审查 `8d555b5c..HEAD` 全分支而非末提交。审查输入必须包含 spec、只读审计和以下固定 checklist：

```text
1. 所有 callback 异常/错事件/非法输出是否隔离且不泄 secret；OutsideREPL 是否在正常 return/throw 后统一检查 cancel，成功 output 是否保留，all 是否关闭 iterator。
2. owner 是否只含 session/prompt/transcript/cwd；B 未设 promptId 时是否绝不读 A 全局值；usage/cost 是否仅移交 WP3 而无死状态；相同 processId 是否分区。
3. 规则 deny 是否压过 hook allow；真实 dist auto-mode verdict/unavailable 是否经 runToolUse 控制 hook 次数和下一请求；工具/API 原错误是否保留。
4. 8 个 State 构造点是否全部显式赋值，compact/max-output 是否保 cap；PostToolUse/Failure/Batch 的 timeout/cancel/block/stop 与完整 mock turn 是否齐全。
5. classic SDK 与 print 是否分别证明 started→progress→response→result、owner、输出和 callback/command error；每种终态是否有 A/B async owner，A 后 B pending 可交付，初始化失败是否清 interval。
6. 是否误改 WP2-B/C/D、四个 token-count fixture、两个 aligned 条目状态或矩阵计数。
```

Expected: reviewer 报告 0 Critical、0 Important。任何发现都登记 Finding ID、主责 spec、文件/行号、复现与修复 commit；修复必须回到对应 Task 的 RED→GREEN，再重新审查整个分支，不能仅口头关闭。

- [ ] **Step 2: 在矩阵变更前取得用户明确批准**

向用户提交：当前 HEAD、独立 review 0 Critical/Important 证据、Tasks 1–5 测试命令与结果、interactive/print/SDK 三类 trace、待转换的精确 8 IDs、目标 111/602，以及“未执行真实 provider/live”的边界。

Expected: 用户明确批准“转换矩阵并推送 PR #17”。未获批准时停止，保持矩阵 ignored、文档 draft、分支不 push；不得把计划批准或 spec 批准当作本次终态批准。

- [ ] **Step 3: 仅转换批准的 8 个条目并回填真实证据**

运行以下完整脚本；它会拒绝任何额外 ID、非 ignored 起点或缺失测试文件：

```bash
bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 -e '
import { readFile, writeFile, access } from "node:fs/promises"
import { parse, stringify } from "yaml"

const ids = [
  "hook:PreToolUse",
  "hook:PostToolUse",
  "hook:PostToolUseFailure",
  "hook:PermissionRequest",
  "hook:PermissionDenied",
  "hook:UserPromptSubmit",
  "hook:Stop",
  "hook:StopFailure",
]
const runtime = {
  "hook:PreToolUse": "规则 deny 优先于 hook allow；updatedInput 进入真实 Bash；deny 无文件副作用；bad callback 隔离",
  "hook:PostToolUse": "additionalContext 与 updatedMCPToolOutput 进入下一份真实 mock 请求；timeout/abort 不消费迟到 output",
  "hook:PostToolUseFailure": "真实 Bash 原错误与 block/context 进入下一请求；timeout/cancel 不消费迟到输出",
  "hook:PermissionRequest": "allow updatedInput/session updatedPermissions 与 deny interrupt 进入实际 PermissionDecision",
  "hook:PermissionDenied": "真实 dist auto-mode verdict=deny 经 runToolUse 执行一次 hook 且 retry 进入下一请求；unavailable 无 verdict 对照不执行不 retry",
  "hook:UserPromptSubmit": "block/continue:false 阻止模型请求；additionalContext 进入下一请求",
  "hook:Stop": "continue:false 终止；固定 cap 8 防无限循环且 compact/max-output 不重置；stop_hook_active 正确",
  "hook:StopFailure": "await hook 后保留原 API error；matcher 正反例、parent cancel 与 print/SDK response→result 可观察",
}
const implementation = {
  "hook:PreToolUse": ["src/utils/hooks.ts", "src/services/tools/toolHooks.ts", "src/services/tools/toolExecution.ts"],
  "hook:PostToolUse": ["src/utils/hooks.ts", "src/services/tools/toolHooks.ts", "src/services/tools/toolExecution.ts"],
  "hook:PostToolUseFailure": ["src/utils/hooks.ts", "src/services/tools/toolHooks.ts", "src/services/tools/toolExecution.ts"],
  "hook:PermissionRequest": ["src/utils/hooks.ts", "src/utils/permissions/permissions.ts"],
  "hook:PermissionDenied": ["src/utils/hooks.ts", "src/services/tools/toolExecution.ts", "src/utils/permissions/permissions.ts", "src/types/permissions.ts"],
  "hook:UserPromptSubmit": ["src/utils/hooks.ts", "src/utils/processUserInput/processUserInput.ts"],
  "hook:Stop": ["src/utils/hooks.ts", "src/query.ts", "src/query/stopHooks.ts", "src/query/transitions.ts"],
  "hook:StopFailure": ["src/utils/hooks.ts", "src/query.ts"],
}
const eventTests = {
  "hook:PreToolUse": ["tests/wp2ToolPermissionHooks.test.ts", "tests/integration/sdk/hooks.test.ts"],
  "hook:PostToolUse": ["tests/wp2ToolPermissionHooks.test.ts", "tests/integration/sdk/hooks.test.ts"],
  "hook:PostToolUseFailure": ["tests/wp2ToolPermissionHooks.test.ts"],
  "hook:PermissionRequest": ["tests/wp2ToolPermissionHooks.test.ts"],
  "hook:PermissionDenied": ["tests/wp2ToolPermissionHooks.test.ts", "tests/externalFeatures.test.ts"],
  "hook:UserPromptSubmit": ["tests/wp2PromptStopHooks.test.ts", "tests/integration/sdk/hooks.test.ts"],
  "hook:Stop": ["tests/wp2PromptStopHooks.test.ts", "tests/headlessHooks.test.ts"],
  "hook:StopFailure": ["tests/wp2PromptStopHooks.test.ts", "tests/integration/config-acceptance/wp2-hooks-core.test.ts"],
}
const sharedTests = [
  "tests/wp2HookExecutionIsolation.test.ts",
  "tests/wp2HookOwnerScope.test.ts",
  "tests/wp2SdkAsyncInitializationFailure.test.ts",
  "tests/integration/sdk/wp2-hooks-core.test.ts",
]
const path = "fixtures/upstream-config/2.1.311/compatibility.yaml"
const document = parse(await readFile(path, "utf8"))
const entries = document.entries as Array<Record<string, unknown>>
const selected = entries.filter(entry => ids.includes(entry.id as string))
if (selected.length !== 8) throw new Error("WP2-A requires exactly eight matrix entries")
for (const id of ids) {
  const entry = selected.find(candidate => candidate.id === id)
  if (!entry || entry.status !== "ignored-by-design") throw new Error(`${id} is not an approved ignored starting entry`)
  for (const test of [...eventTests[id as keyof typeof eventTests], ...sharedTests]) await access(test)
  const name = id.slice("hook:".length)
  entry.status = "aligned"
  entry.verifiedVersion = "2.1.311"
  entry.currentReview = { by: "kimi", at: "2026-12-16", baseline: "2.1.311" }
  entry.spec = "upstream-query-hooks-core"
  entry.implementation = implementation[id as keyof typeof implementation]
  entry.tests = [...eventTests[id as keyof typeof eventTests], ...sharedTests]
  entry.evidence = [
    "docs/superpowers/specs/2026-12-16-upstream-query-hooks-core-design.md",
    "fixtures/upstream-config/2.1.311/inventory.json",
    ...entry.tests,
  ]
  entry.dimensions = {
    path: { status: "aligned", evidence: `${name} 保留 HOOK_EVENTS、公共 Zod input 与既有真实 trigger` },
    type: { status: "aligned", evidence: `${name} 使用现有 schema；owner session/prompt/transcript/cwd 不跨 query` },
    default: { status: "aligned", evidence: "保留 600s command 默认与事件既定默认值；callback 无虚构 exit code；timeout/abort 可观察" },
    source: { status: "aligned", evidence: "settings/SDK callback/plugin/session 来源复用 getHooksConfig 与 occurrence 释放" },
    precedence: { status: "aligned", evidence: "沿用事件 matcher 与 deny>ask>allow/主错误优先规则；PostToolBatch/UserPromptExpansion 守卫不重复计数" },
    runtime: { status: "aligned", evidence: runtime[id as keyof typeof runtime] },
  }
  entry.notes = "WP2-A 离线 mock、真实工具/fake shell 与真实 dist 验收；未执行 live provider"
  entry.exclusion = null
  entry.ownerBatch = 2
}
await writeFile(path, stringify(document))
const after = parse(await readFile(path, "utf8")) as { entries: Array<{ id: string; status: string }> }
const changed = after.entries.filter(entry => entry.status === "aligned" && ids.includes(entry.id))
if (changed.length !== 8) throw new Error("WP2-A aligned conversion count mismatch")
'
```

Expected: exit 0，精确 8 项变化；`ids`、起点状态和 aligned 计数校验共同限制范围，不得再手工改其他 ID。

- [ ] **Step 4: 将主责文档转 approved 并验证计数/origin**

将以下五处 `draft` 改为 `approved`，不改其他内容：

```yaml
# docs/superpowers/specs/2026-12-16-upstream-query-hooks-core-design.md frontmatter
status: approved
```

```yaml
# docs/architecture/coverage/upstream-query-hooks-core.yaml
status: approved
```

```yaml
# docs/architecture/coverage/manifest.yaml 中 upstream-query-hooks-core
status: approved
```

```markdown
<!-- docs/architecture/INDEX.md 的 upstream-query-hooks-core 行 -->
| `upstream-query-hooks-core` | 2 | approved | [WP2-A：Query 执行骨架与核心 Hooks](../superpowers/specs/2026-12-16-upstream-query-hooks-core-design.md) | [coverage](coverage/upstream-query-hooks-core.yaml) |
```

运行 roadmap writer 和独立计数断言：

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
const expected = { aligned: 111, "ignored-by-design": 602, blocked: 8, excluded: 10 }
for (const [status, count] of Object.entries(expected)) {
  if (counts[status] !== count) throw new Error(`${status}: ${counts[status]} != ${count}`)
}
const origin = JSON.parse(await readFile("fixtures/upstream-config/2.1.311/implementation-roadmap.origin.json", "utf8"))
const ids = origin.originalGapIds
if (!Array.isArray(ids) || ids.length !== 620 || new Set(ids).size !== 620) {
  throw new Error("Original 620-ID set changed")
}
console.log(JSON.stringify({ counts, originIds: ids.length }))
'
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 diff --exit-code 8d555b5c -- fixtures/upstream-config/2.1.311/implementation-roadmap.origin.json fixtures/upstream-config/env-consumers.json
```

Expected: 输出 111/602/8/10 和 `originIds: 620`；origin/env consumers diff 为空，`originalGapIds` 必须保持 620 个唯一 ID。

- [ ] **Step 5: 运行全量门禁**

在 worktree 根目录依次运行，任何一步失败都停止后续推送：

```bash
bun run test
bun run build
bun run typecheck
bun run test:integration
bun scripts/check-design-docs.ts
bun scripts/checkUpstreamConfigCompatibility.ts --mode final
bun scripts/checkUpstreamConfigImplementationRoadmap.ts
git diff --check
```

Expected: 每条命令 exit 0；`bun run test` 无 `Failed test files`；integration 无新增 skip；final/roadmap/design 均 0 diagnostics。`tests/openBackends.test.ts` 仅在已确认沙箱进程组 `EPERM` 时可记为环境性失败，但仍不得把全量门禁写成通过，必须在用户批准的环境重跑至 exit 0。

- [ ] **Step 6: 最终复审矩阵增量并提交**

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 diff --check
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 status --short
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 diff 8d555b5c -- fixtures/upstream-config/2.1.311/compatibility.yaml
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 add fixtures/upstream-config/2.1.311/compatibility.yaml fixtures/upstream-config/2.1.311/implementation-roadmap.yaml docs/superpowers/specs/2026-12-16-upstream-query-hooks-core-design.md docs/superpowers/plans/2026-12-16-upstream-query-hooks-core.md docs/architecture/coverage/upstream-query-hooks-core.yaml docs/architecture/coverage/manifest.yaml docs/architecture/INDEX.md
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 commit -m "Align WP2 core query hooks" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

Expected: staged 内容不含四个 token-count fixture，不含 WP2-B/C/D 矩阵变更，不含真实凭据/HOME/上游二进制。

- [ ] **Step 7: 推送 PR #17、记录 CI 且保持不合并**

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 push origin worktree-upstream-config-b0
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 rev-parse HEAD
gh pr view 17 --json number,state,headRefOid,url,statusCheckRollup
```

Expected: PR #17 `state=OPEN`，`headRefOid` 等于刚推送 HEAD。保留原 PR body，追加 WP2-A 8 IDs、111/602、独立 review、用户批准、实际 dist/PTY 命令、全量门禁与 CI 链接，并明确“真实 provider/live 未执行”。等待该 head 的实际 CI，只有 SUCCESS 才可记录双 CI 绿；不得合并 PR。

## Self-Review

- Spec §1/§3 的 10 个对象由 Tasks 3–4 覆盖，两个 aligned 守卫没有状态转换；Tasks 1–2 覆盖共用执行与 owner，Task 5 覆盖三种可观察形式和 A/B 终态，Task 6 覆盖终审、批准与计数。
- Spec §4 的 OutsideREPL post-await cancel、实际 success output、有界 secret-free 错误、8 个 State 构造点、owner prompt gate、相同 processId、pending/interval 生命周期均有精确实现与 RED→GREEN。
- Spec §5 的 PostToolUse timeout/abort、PostToolUseFailure block/timeout/cancel、PostToolBatch 两类 stop、StopFailure matcher、真实 dist auto-mode denial/retry、完整 gated turn 均有真实消费者断言，不把 helper 或分散 executor 输出当作端到端证据。
- Spec §6 的正常耗尽、初始化失败、return、close、abort 都有 A/B async owner；SDK/print 均由实际观察到 TWO 的消息释放 command gate，并验 started→progress(ONE)→progress(TWO)→response→result、owner、输出与错误。active 与四种终态对照分别校验双方 session_id/hook_id/marker，且反向排除对方事件，interactive PTY 保留独立 trace；usage/cost 只移交 WP3，不在 WP2-A 增加死状态。
- 跨任务接口一致：`plainTextOutput` 在 Task 1 产生、Task 4 消费；`HookOwnerContext` 在 Task 2 产生、Task 5 用于 SDK `session_id`；`includeHookEvents` 在 Task 5 同时用于 Options 与 scoped event state；`STOP_HOOK_BLOCK_CAP` 固定为 8；`TRANSCRIPT_CLASSIFIER` 在 Task 3 由同一 external feature profile 编译。
- 所有新增测试文件（含 `tests/wp2SdkAsyncInitializationFailure.test.ts`）与 coverage 一一对应；没有修改四个 token-count fixture，没有扩大 WP2-B/C/D 范围，没有引入新的环境变量消费者。
