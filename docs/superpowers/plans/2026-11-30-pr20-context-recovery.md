# Context/Microcompact 状态所有权恢复 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复 `B1-context-compaction-04/05/06`：恢复和重置命中实际 QueryEngine owner，API cache edits 使用同一 MicrocompactSession，model 与 enabled gate 每次动态读取。

**Architecture:** `sessionRestore` 继续支持 legacy REPL，同时把恢复数据传入 `QueryEngineConfig`。Context/Microcompact legacy API 委托默认 session，不再复制算法。`query.ts` 通过 API 内部 `Options` 传递当前 MicrocompactSession；请求构造、pinning 和 sent-marker 都接收同一实例。

**Tech Stack:** Bun test、TypeScript、QueryEngine、ContextCollapseSession、MicrocompactSession、Node fetch `Response`/SSE、现有 mock/module。

## Global Constraints

- 先完成主计划 Task 0；本任务处理三个 context-compaction Finding。
- 不更改公开 Agent SDK 配置；`QueryEngineConfig` 和 API `Options` 的增量仅用于内部接线。
- 不删除 legacy REPL 路径；legacy 导出委托默认 session，QueryEngine 使用自己的 session。
- 不调用真实模型；API 测试用 `fetchOverride` 捕获请求并返回本地 SSE。
- 新测试唯一登记到 `context-compaction` coverage；所有 spec 保持 `draft`。
- 提交以 `Co-Authored-By: Claude <noreply@anthropic.com>` 结尾。

---

### Task 1: Context collapse 恢复与重置命中 owner

**Files:**
- Modify: `src/QueryEngine.ts:138-220`、`src/QueryEngine.ts:1203-1302`
- Modify: `src/utils/sessionRestore.ts:64-150`、`465-503`
- Modify: `src/cli/print.ts` 的恢复变量、两个 `restoreSessionStateFromLog` 调用和 `ask(...)` 调用
- Modify: `src/services/contextCollapse/index.ts:353-581`
- Modify: `src/services/compact/postCompactCleanup.ts:31-77`
- Modify: `src/services/compact/autoCompact.ts` 两个 cleanup 调用
- Modify: `src/services/compact/reactiveCompact.ts:40-46,118-123`
- Modify: `src/commands/compact/compact.ts` 三个 cleanup 调用
- Test: `tests/compactionSessionIsolation.test.ts`
- Test: `tests/contextCollapse.test.ts`

**Interfaces:**
- Consumes: `restoreStateFromEntries(state, commits, snapshot, options)`、`ToolUseContext.contextCollapseSession`。
- Produces: `QueryEngineConfig.contextCollapseRestore?: { commits: ContextCollapseCommitEntry[]; snapshot?: ContextCollapseSnapshotEntry; sessionId?: string }`；`ContextCollapseSession.restoreFromEntries(...)`；`restoreLegacyContextCollapseFromEntries(...)`；`runPostCompactCleanup(querySource?, toolUseContext?)`。

- [ ] **Step 1: 添加恢复/reset 的 RED 测试**

在 `tests/compactionSessionIsolation.test.ts` 添加：

```ts
test('restores commits, staged snapshot and nextId into the engine owner', () => {
  const sessionId = randomUUID()
  const otherSessionId = randomUUID()
  const summaryUuid = randomUUID()
  const commits = [
    {
      type: 'marble-origami-commit' as const,
      sessionId,
      collapseId: '0000000000000006',
      summaryUuid,
      summaryContent: '<collapsed id="0000000000000006">summary</collapsed>',
      summary: 'summary',
      firstArchivedUuid: randomUUID(),
      lastArchivedUuid: randomUUID(),
    },
    {
      type: 'marble-origami-commit' as const,
      sessionId: otherSessionId,
      collapseId: '0000000000000009',
      summaryUuid: randomUUID(),
      summaryContent: '<collapsed id="0000000000000009">other</collapsed>',
      summary: 'other',
      firstArchivedUuid: randomUUID(),
      lastArchivedUuid: randomUUID(),
    },
  ]
  const snapshot = {
    type: 'marble-origami-snapshot' as const,
    sessionId,
    staged: [{
      startUuid: randomUUID(),
      endUuid: randomUUID(),
      summary: 'staged summary',
      risk: 0.8,
      stagedAt: Date.now(),
    }],
    armed: true,
    lastSpawnTokens: 1234,
  }

  const engine = new QueryEngine(createMinimalQueryEngineConfig({
    contextCollapseRestore: { commits, snapshot, sessionId },
  } as any))
  const session = (engine as any).contextCollapseSession as ContextCollapseSession

  expect(session.state.committed.map(commit => commit.collapseId)).toEqual([
    '0000000000000006',
  ])
  expect(session.state.staged).toHaveLength(1)
  expect(session.state.nextId).toBe(7)
  expect(session.state.armed).toBe(true)
  expect(session.state.lastSpawnTokens).toBe(1234)
})

test('post-compact cleanup resets the supplied engine owner', () => {
  const engine = new QueryEngine(createMinimalQueryEngineConfig())
  const session = (engine as any).contextCollapseSession as ContextCollapseSession
  session.state.nextId = 9
  session.state.armed = true
  ;(session as any).activeSpawn = Promise.resolve()

  const { runPostCompactCleanup } = require(
    '../src/services/compact/postCompactCleanup.ts'
  )
  runPostCompactCleanup('sdk', {
    contextCollapseSession: session,
  })

  expect(session.state.nextId).toBe(1)
  expect(session.state.armed).toBe(false)
  expect((session as any).activeSpawn).toBeUndefined()
})
```

在 `tests/contextCollapse.test.ts` 添加 legacy 恢复后读取同一 session 的测试：调用 `initContextCollapse()`、`restoreLegacyContextCollapseFromEntries([commit], undefined)`，断言 `getStats().collapsedSpans===1`；commit fixture 使用上一个测试的同一字段形状。

- [ ] **Step 2: 确认 RED**

```bash
bun test tests/compactionSessionIsolation.test.ts tests/contextCollapse.test.ts --timeout 15000
```

Expected: QueryEngine 构造后 owner 仍为空，cleanup 后 owner 未重置；legacy 恢复与 `getStats` 分属不同状态。不得仅接受 TypeScript property 不存在作为 RED，配置用 `as any` 保持运行时执行。

- [ ] **Step 3: 注入 QueryEngine 恢复数据**

在 `QueryEngine.ts` 导入 entry types，并添加配置：

```ts
contextCollapseRestore?: {
  commits: ContextCollapseCommitEntry[]
  snapshot?: ContextCollapseSnapshotEntry
  sessionId?: string
}
```

构造器在创建 session 后立即恢复：

```ts
this.contextCollapseSession = new ContextCollapseSession()
if (config.contextCollapseRestore) {
  this.contextCollapseSession.restoreFromEntries(
    config.contextCollapseRestore.commits,
    config.contextCollapseRestore.snapshot,
    { sessionId: config.contextCollapseRestore.sessionId ?? getSessionId() },
  )
}
this.microcompactSession = new MicrocompactSession()
```

`ask(...)` 增加同名可选参数并原样传给 `new QueryEngine(...)`。`sessionRestore.restoreSessionStateFromLog` 在现有 legacy 恢复后返回：

```ts
return {
  commits: result.contextCollapseCommits ?? [],
  snapshot: result.contextCollapseSnapshot,
  sessionId: getSessionId(),
}
```

`print.ts` 从 `QueryEngine.ts` 增加 `import type { QueryEngineConfig }`，在恢复前声明 `let contextCollapseRestore: QueryEngineConfig['contextCollapseRestore']`，两个恢复调用改为赋值，并在 `ask({...})` 中传入 `contextCollapseRestore`。`cli/up.ts` 的非 resume 构造不需要传值。

- [ ] **Step 4: 统一 legacy 与 cleanup owner**

在 `index.ts` 从 `persist.ts` 导入 `restoreStateFromEntries`，并从 `types/logs.ts` 导入 `ContextCollapseCommitEntry`/`ContextCollapseSnapshotEntry` 类型。在 `ContextCollapseSession` 添加：

```ts
restoreFromEntries(
  commits: ContextCollapseCommitEntry[],
  snapshot: ContextCollapseSnapshotEntry | undefined,
  options?: { sessionId?: string },
): void {
  restoreStateFromEntries(this.state, commits, snapshot, options)
}
```

在 `index.ts` 添加 `restoreLegacyContextCollapseFromEntries`，调用 `getLegacySession().restoreFromEntries(...)`。三个 legacy 恢复调用点（sessionRestore 两处、ResumeConversation 一处）改调该函数。

删除 legacy `generation`、`activeSpawn` 和重复的 snapshot/commit/startSpawn/apply/recover 算法，导出改为：

```ts
export function resetContextCollapse(): void {
  getLegacySession().reset()
}
export function getStats(): ContextCollapseStats {
  return getLegacySession().stats
}
export function subscribe(listener: () => void): () => void {
  return getLegacySession().subscribe(listener)
}
export function applyCollapsesIfNeeded(
  messages: Message[],
  toolUseContext: ToolUseContext,
  querySource: QuerySource,
): Promise<{ messages: Message[] }> {
  return getLegacySession().applyCollapsesIfNeeded(messages, toolUseContext, querySource)
}
export function isWithheldPromptTooLong(
  message: AssistantMessage | SystemAPIErrorMessage | StreamEvent,
  isPromptTooLongMessage: (message: AssistantMessage) => boolean,
  querySource: QuerySource,
): boolean {
  return getLegacySession().isWithheldPromptTooLong(
    message, isPromptTooLongMessage, querySource,
  )
}
export function recoverFromOverflow(
  messages: Message[],
  querySource: QuerySource,
): { messages: Message[]; committed: number } {
  return getLegacySession().recoverFromOverflow(messages, querySource)
}
```

`initContextCollapse` 仍用 overrides 创建新的默认 session。`isContextCollapseEnabled` 不变。

`runPostCompactCleanup` 第二参数为 `toolUseContext?: ToolUseContext`：

```ts
if (toolUseContext?.microcompactSession) {
  toolUseContext.microcompactSession.reset()
} else {
  resetMicrocompactState()
}
if (feature('CONTEXT_COLLAPSE') && isMainThreadCompact) {
  if (toolUseContext?.contextCollapseSession) {
    toolUseContext.contextCollapseSession.reset()
  } else {
    require('../contextCollapse/index.js').resetContextCollapse()
  }
}
```

autoCompact 两处传 `toolUseContext`；compact 命令三处传 `context`；reactive `onSuccess` 增加 `toolUseContext` 参数并在调用处传 `attempt.cacheSafeParams.toolUseContext`；clear 命令保持 legacy 调用。

- [ ] **Step 5: 验证 GREEN 并提交**

```bash
bun test tests/compactionSessionIsolation.test.ts tests/contextCollapse.test.ts tests/contextCompaction.test.ts --timeout 25000
bun test tests/sessionPersistenceRecovery.test.ts --timeout 20000
```

Expected: 恢复、过滤、nextId、legacy stats 和 cleanup owner 全部 PASS；相邻 recovery 测试通过。

```bash
git add src/QueryEngine.ts src/utils/sessionRestore.ts src/cli/print.ts src/screens/ResumeConversation.tsx src/services/contextCollapse/index.ts src/services/compact/postCompactCleanup.ts src/services/compact/autoCompact.ts src/services/compact/reactiveCompact.ts src/commands/compact/compact.ts tests/compactionSessionIsolation.test.ts tests/contextCollapse.test.ts
git commit -m "Restore and reset context collapse on its owning session (B1-context-compaction-04)" -m "Co-Authored-By: Claude <noreply@anthropic.com>"
```

---

### Task 2: Microcompact API owner 与动态 model/gate

**Files:**
- Modify: `src/services/compact/microCompact.ts:103-272`、`449-632`
- Modify: `src/services/api/claude.ts:673-704`、`1525-1529`、`2830-2833`、`3068-3160`
- Modify: `src/query.ts:685-734`
- Create: `tests/microcompactRecovery.test.ts`
- Modify: `docs/architecture/coverage/context-compaction.yaml`
- Modify: `tests/sessionMemory.test.ts` 中构造器使用（仅在类型检查要求时）

**Interfaces:**
- Consumes: Task 1 的 QueryEngine session 和 `ToolUseContext.microcompactSession`。
- Produces: `Options.microcompactSession?: MicrocompactSession`；`addCacheBreakpoints(..., skipCacheWrite, cacheOwner?)`；MicrocompactSession 构造器保留可选旧参数但不再保存 model。

- [ ] **Step 1: 创建动态 gate/model 与实际请求 RED 测试**

创建 `tests/microcompactRecovery.test.ts`：

```ts
import { beforeEach, expect, mock, test } from 'bun:test'
import { randomUUID } from 'crypto'

let enabled = true
let supportedModel = 'model-a'
const getToolResultsToDelete = mock(() => [] as string[])
const markToolsSentToAPI = mock((_state: unknown) => {})

mock.module('bun:bundle', () => ({
  feature: (name: string) => name === 'CACHED_MICROCOMPACT',
}))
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

beforeEach(() => {
  enabled = true
  supportedModel = 'model-a'
  getToolResultsToDelete.mockClear()
  markToolsSentToAPI.mockClear()
  delete process.env.ANTHROPIC_BASE_URL
  delete process.env.ANTHROPIC_AUTH_TOKEN
  process.env.ANTHROPIC_API_KEY = 'offline-test-key'
})

test('reads current model and runtime gate on every session call', async () => {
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

  await session.microcompactMessages([], context('model-b'))
  expect(getToolResultsToDelete).not.toHaveBeenCalled()

  await session.microcompactMessages([], context('model-a'))
  expect(getToolResultsToDelete).toHaveBeenCalledTimes(1)

  enabled = false
  await session.microcompactMessages([], context('model-a'))
  expect(getToolResultsToDelete).toHaveBeenCalledTimes(1)
})

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function streamingResponse(): Response {
  const text = { type: 'text', text: 'ok' }
  return new Response([
    sse('message_start', {
      type: 'message_start',
      message: {
        id: 'msg_offline', type: 'message', role: 'assistant', model: 'model-a',
        content: [], stop_reason: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }),
    sse('content_block_start', {
      type: 'content_block_start', index: 0, content_block: text,
    }),
    sse('content_block_delta', {
      type: 'content_block_delta', index: 0,
      delta: { type: 'text_delta', text: 'ok' },
    }),
    sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
    sse('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    }),
    sse('message_stop', { type: 'message_stop' }),
  ].join(''), { headers: { 'content-type': 'text/event-stream' } })
}

test('API consumes, pins and marks sent on the injected session', async () => {
  const { MicrocompactSession } = await import(
    '../src/services/compact/microCompact.ts'
  )
  const { queryModelWithStreaming } = await import('../src/services/api/claude.ts')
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
  const messages = [{
    type: 'user' as const,
    uuid: randomUUID(),
    parentUuid: null,
    timestamp: new Date().toISOString(),
    message: {
      role: 'user' as const,
      content: [{
        type: 'tool_result' as const,
        tool_use_id: 'tool-1',
        content: 'old result',
      }],
    },
  }]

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
})
```

将新文件唯一登记到 `context-compaction` coverage。

- [ ] **Step 2: 确认两个 RED**

```bash
bun test tests/microcompactRecovery.test.ts --timeout 20000
```

Expected: 第一例在 `model-b` 时仍使用构造时 `model-a`，且 runtime gate 未被读取；第二例请求没有 cache_edits，session pending/pinned 和 sent-marker 未按 owner 更新。若 fake SSE 未完整消费，先修 fixture，不能把网络错误记为 RED。

- [ ] **Step 3: 合并 Microcompact pipeline 并动态读取 model/gate**

构造器改为保留兼容参数但不存储：

```ts
constructor(_model?: string) {
  this.cachedState = new CachedMicrocompactState()
}
```

`microcompactMessages` 的 cached 分支改为：

```ts
if (feature('CACHED_MICROCOMPACT') && isMainThreadSource(querySource)) {
  const mod = await this.getCachedModule()
  const model = toolUseContext?.options.mainLoopModel ?? getMainLoopModel()
  if (
    !mod.isCachedMicrocompactEnabled() ||
    !mod.isModelSupportedForCacheEditing(model)
  ) {
    return { messages }
  }
  return this.cachedMicrocompactPath(messages, querySource)
}
```

删除 `cachedMicrocompactPath` 内旧的 `this.model` 检查。删除 legacy `cachedMCModule/cachedMCState/pendingCacheEdits` 和重复算法，兼容导出全部委托：

```ts
let legacySession: MicrocompactSession | undefined
function getLegacySession(): MicrocompactSession {
  legacySession ??= new MicrocompactSession()
  return legacySession
}

export function consumePendingCacheEdits(): CacheEditsBlock | null {
  return getLegacySession().consumePendingCacheEdits()
}
export function getPinnedCacheEdits(): PinnedCacheEdits[] {
  return getLegacySession().pinnedCacheEdits
}
export function pinCacheEdits(index: number, block: CacheEditsBlock): void {
  getLegacySession().pinCacheEdits(index, block)
}
export function markToolsSentToAPIState(): void {
  getLegacySession().markToolsSentToAPI()
}
export function resetMicrocompactState(): void {
  getLegacySession().reset()
}
export function microcompactMessages(
  messages: Message[],
  toolUseContext?: ToolUseContext,
  querySource?: QuerySource,
): Promise<MicrocompactResult> {
  return getLegacySession().microcompactMessages(messages, toolUseContext, querySource)
}
```

- [ ] **Step 4: 让 API 使用同一 owner**

`claude.ts` 在现有 microCompact import 中加入 `type MicrocompactSession`，`Options` 添加：

```ts
microcompactSession?: MicrocompactSession
```

`query.ts` 的 `deps.callModel.options` 添加：

```ts
microcompactSession: toolUseContext.microcompactSession,
```

`claude.ts` 消费必须显式分支，不能用 `??` 在 null/[] 时回退：

```ts
const owner = options.microcompactSession
const consumedCacheEdits = cachedMCEnabled
  ? owner ? owner.consumePendingCacheEdits() : consumePendingCacheEdits()
  : null
const consumedPinnedEdits = cachedMCEnabled
  ? owner ? owner.pinnedCacheEdits : getPinnedCacheEdits()
  : []
```

成功标记改为：

```ts
if (feature('CACHED_MICROCOMPACT') && cachedMCEnabled) {
  if (options.microcompactSession) {
    options.microcompactSession.markToolsSentToAPI()
  } else {
    markToolsSentToAPIState()
  }
}
```

`addCacheBreakpoints` 最后增加 `cacheOwner?: MicrocompactSession`，调用处传入 `options.microcompactSession`；pinning 改为：

```ts
if (cacheOwner) cacheOwner.pinCacheEdits(i, newCacheEdits)
else pinCacheEdits(i, newCacheEdits)
```

- [ ] **Step 5: 验证 GREEN 并提交**

```bash
bun test tests/microcompactRecovery.test.ts tests/sessionMemory.test.ts tests/compactionSessionIsolation.test.ts --timeout 25000
bun run typecheck
```

Expected: 动态 model/gate、实际请求 cache_edits、pending consume、pinning 和 sent-marker 全部 PASS；类型检查退出 0。

```bash
git add src/services/compact/microCompact.ts src/services/api/claude.ts src/query.ts tests/microcompactRecovery.test.ts tests/sessionMemory.test.ts docs/architecture/coverage/context-compaction.yaml
git commit -m "Use one owner for cached microcompact state (B1-context-compaction-05, B1-context-compaction-06)" -m "Co-Authored-By: Claude <noreply@anthropic.com>"
```
