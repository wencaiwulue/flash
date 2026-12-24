---
id: context-compaction
batch: 1
title: Context Compaction 历史压缩与溢出恢复设计
date: 2026-11-12
status: draft
---

# Context Compaction 历史压缩与溢出恢复设计

本文是对当前实现的回溯性设计说明，不冒充原始历史设计记录。

## 1. 问题与约束

当对话历史增长超过模型上下文窗口的90%时，用户会遇到`prompt too long`错误，导致对话无法继续；当历史更长时，即使压缩本身也会因prompt过长而失败。同时，工具结果（尤其是shell输出、grep结果、文件内容）会占用大量token，而大部分历史对话的完整细节在后续轮次中不再需要。

### 调用方与职责边界
- **上游**: query.ts的主循环、QueryEngine.submitMessage()（见query-core spec）
- **本层**: 7种压缩机制的协调与执行
- **下游**: Claude API（用于生成摘要，见model-api spec）、sessionStorage（用于持久化，见session-persistence spec）

### Context投影层次区分
| 层次 | 描述 | 包含内容 | 拥有者 |
|------|------|----------|--------|
| **模型可见投影** | 实际发送到Claude API的messages | 已压缩历史、projected collapses、microcompact结果 | `compact.ts`/`contextCollapse/operations.ts` |
| **UI transcript** | 用户在界面看到的对话 | 完整历史（含tombstones/progress/compact boundaries） | `query.ts`/`QueryEngine` |
| **SDK输出** | 通过SDK生成器yield给消费者的内容 | 过滤tombstones，包含compact_boundary | `QueryEngine.ts` yield处理 |
| **磁盘历史** | session storage持久化的JSONL | 完整parentUuid链、compact boundaries、collapses | `sessionStorage.ts` |

### Progress消息UI桥接
Progress消息存在于mutableMessages中用于UI，但不在transcript链中持久化。恢复时通过`sessionStoragePortable.ts`中的progress bridge机制处理，避免链分叉。详见session-persistence spec。

### 约束条件
- 7种压缩机制有明确的优先级：microcompact → snip → context collapse → autocompact → reactive compact → session memory compact → manual compact
- feature gates分多个层级：build-time (`feature()`)、runtime (`getFeatureValue()`)、环境变量 (`CLAUDE_*`)、用户配置
- context collapse 使用 QueryEngine 持有的 `ContextCollapseSession`；forked/headless 会话必须复用自己的 owner，不能读写其他会话状态
- 压缩API调用本身也可能触发`prompt too long`，需要重试策略

### 会话级状态所有权（当前实现）

**QueryEngine 注入取代生产单例。** 每个 QueryEngine 会话分别创建 `ContextCollapseSession` 和 `MicrocompactSession`，并通过 `ToolUseContext.contextCollapseSession` / `microcompactSession` 传入 `query.ts`。压缩入口优先使用这些会话实例；`legacySession` 仅保留给未注入上下文的直接调用以维持兼容，不再作为 QueryEngine 主路径的状态来源。forked context 默认使用独立实例，`restoreFromEntries()` 按 `sessionId` 过滤恢复记录。

| 对象 | 所有者与生命周期 | 共享/隔离 | 重置/回滚 | 证据 |
|---|---|---|---|---|
| `ContextCollapseSession` | QueryEngine 创建，覆盖 staged/commit/generation/project/recover | 不同 QueryEngine/fork 不共享 committed、staged 或 activeSpawn | reset 仅影响当前会话；reset-during-persistence 丢弃当前 generation 的迟到结果 | `src/QueryEngine.ts`、`src/query.ts`、`tests/compactionSessionIsolation.test.ts` |
| `MicrocompactSession` | QueryEngine 创建，管理工具注册、cache edits 与 pending 状态 | 不同会话不共享 cachedMCState 或 pendingCacheEdits | reset/dispose 仅清理当前会话，旧直接调用回退 legacySession | `src/Tool.ts`、`src/query.ts`、`tests/compactionSessionIsolation.test.ts` |
| `SessionMemoryCursorManager` | 进程级默认 manager 懒跟随活动会话，每个会话目录各有一份原子 cursor sidecar；显式目录 manager 不跟随 | re-key 清缓存但保留旧目录 sidecar；不跨目录复用 cursor，写入盖章当前 sessionId | shape 非法按无 cursor；不同 sessionId 拒绝且保留文件；summary.md 删除使 cursor 失效 | `src/services/SessionMemory/sessionMemoryUtils.ts`、`tests/memory.test.ts` |
| `MemoryPathValidator` | 权限快速候选检查之后的执行层 realpath 校验 | 合法内部 symlink 允许，逃逸到 memory/team 根目录之外拒绝 | 读取、写入、setup 和扫描任一层失败都不得放行 | `src/services/SessionMemory/sessionMemoryUtils.ts`、`src/memdir/memoryScan.ts`、`tests/memoryPaths.test.ts` |

**恢复与回滚语义**：sidecar 使用 PID+UUID 的排他唯一临时文件加 rename 原子替换，跨进程仍为整份 cursor 的 last-writer-wins。默认 manager 在 A→B 切换时从 B 的当前目录读取，返回 A 时再恢复 A 的原 sidecar；带不同 sessionId 的 sidecar 被拒绝且不删除，缺少 sessionId 的旧格式仍可在所属目录恢复。缺少或损坏 sidecar 时从空 cursor 重新提取。若新会话隔离出现回归，回滚仅撤销状态注入改动，保留既有压缩阈值、staged/commit、PTL、恢复和取消语义，不改写历史发现。

**三层证据**：
- 官方文档：[Context window](https://code.claude.com/docs/en/context-window.md) 与 [Memory](https://code.claude.com/docs/en/memory.md) 用于核对上下文和记忆边界；Memory 只公开 CLAUDE.md/auto memory 跨会话语义，会话级 cursor sidecar 属于 flash 实现细节，没有对应的公开协议承诺。
- 上游二进制：`/opt/homebrew/bin/claude` 为 2.1.212；`strings` 检索 `collapseStore`、`cachedMCState`、`lastSummarizedMessageId`、`.session-memory-cursor.json` 未找到对应符号；只能发现 `tengu_time_based_microcompact`、`compact_boundary` 等通用事件，不能据此声称上游采用相同会话隔离实现。
- 本仓库源码/测试：`src/QueryEngine.ts`、`src/query.ts`、`src/Tool.ts`、`src/services/SessionMemory/sessionMemoryUtils.ts`、`tests/compactionSessionIsolation.test.ts`、`tests/sessionMemory.test.ts`、`tests/memory.test.ts`、`tests/memoryPaths.test.ts`；A→B→A 保留两份 sidecar 与双 Bun worker 原子写入均为本地离线证据。

### Feature Gates 与 Disabled 机制
- **build-time gates**: `feature('CACHED_MICROCOMPACT')`、`feature('CONTEXT_COLLAPSE')`、`feature('REACTIVE_COMPACT')`、`feature('PROMPT_CACHE_BREAK_DETECTION')`、`feature('KAIROS')`
- **runtime gates**: `tengu_compact_cache_prefix`（仅 compact-summary cache sharing，不是 cached-MC enablement）、`tengu_cobalt_raccoon`、`tengu_compact_streaming_retry`
- **cached MC 配置**: 没有生效中的 GrowthBook gate；`cachedMCConfig.ts` 固定返回 `DISABLED_CONFIG`。上游 2.1.212 的 `Qe("tengu_compact_cache_prefix",!0)` 与 `tengu_compact_cache_sharing_success` 位于 compact summary 的 cache-sharing 分支，不能据此声称 cached MC 已启用
- **环境变量**:
  - `CLAUDE_CONTEXT_COLLAPSE` (默认true)
  - `CLAUDE_REACTIVE_COMPACT` (默认true)
  - `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`
  - `CLAUDE_CODE_AUTO_COMPACT_WINDOW`
  - `CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE`
  - `DISABLE_COMPACT` (禁用所有压缩)
  - `DISABLE_AUTO_COMPACT` (仅禁用autocompact)
- **用户配置**: `autoCompactEnabled` (全局配置)

### Cache Edits API 层（flash 自造、默认禁用的实验脚手架）
Cached microcompact 的 pending cache edits 不在 query.ts 循环中应用，而是在 API 层（`claude.ts`）通过 `consumePendingCacheEdits()` 消费。只有 `cachedMCEnabled && getAPIProvider()==='firstParty' && querySource==='repl_main_thread'` 的完整 gate 成立时才消费并附加到请求；其他来源保留 pending，不得静默丢弃。

**这不是已验证的上游 API 契约。** `CACHE_EDITING_BETA_HEADER=''`，`@anthropic-ai/sdk` 0.137.0 schema 不含 `cache_edits`/`cache_reference`，external-stubs 也没有对应契约；该 wire format 是 flash 自造且默认禁用的实验脚手架，从未 live 验证。强行启用会把未知 content blocks 发给真实 API，预期结果为 400，但这只是基于未知字段的风险判断，不是实测结论。

- **证据**: `src/constants/betas.ts`、`src/services/compact/cachedMCConfig.ts`、`microCompact.ts`、`claude.ts`（见 model-api spec）；SDK 0.137.0 全包检索无 `cache_edits`/`cache_reference`
- **职责边界**: 本层仅设置 pendingCacheEdits，API 层在完整 gate 下负责恰好一次消费，query-core 负责协调时机

### Compact Boundary Yield前持久化
Compact boundary在yield到SDK前必须先持久化到session storage，确保resume时preserved segment relink能找到tailUuid。QueryEngine在yield前会flush到tailUuid的消息。

- **证据**: `QueryEngine.ts:701-715`
- **验证边界**: 若SDK subprocess在flush前重启，tailUuid指向未写入消息，`applyPreservedSegmentRelinks`失败，回退到加载完整pre-compact历史
- **相关spec**: session-persistence spec

### Forked Agent maxOutputTokens与Prompt Cache
Forked agent（如context collapse的marble_origami、extract memories等）若修改maxOutputTokens，会改变thinking配置并破坏prompt cache共享。代码中有显式警告注释。

- **证据**: `forkedAgent.ts:96-102`（见agent-swarms spec）
- **设计取舍**: 暂不支持forked agent动态调整maxOutputTokens以保持cache命中


## 2. 设计理由与备选方案

| 决策 | 实际机制 | 为什么采用 | 备选方案及不采用原因 | 代价 | 证据 |
|---|---|---|---|---|---|
| 7种压缩机制分层，而非单一方案 | microcompact清理工具结果 → context collapse后台渐变 → autocompact完整摘要 → reactive compact错误恢复 | 不同场景适用不同策略：microcompact零延迟、context collapse低干扰、autocompact最彻底 | 单一完整压缩：延迟太高，频繁打断用户；单一裁剪：丢失太多上下文 | 实现复杂度高，状态管理分散 | src/services/compact/ 下7个模块；src/services/contextCollapse/ 下4个模块 |
| context collapse使用非阻塞spawn + staging + 溢出commit | token>90%时后台spawn summarizer；完成后staged；仅当真正溢出时才commit并project | 避免在正常对话路径上插入延迟；staged状态不影响当前投影；仅在紧急时才真正变更历史 | 阻塞式summarize：用户可见延迟高；立即commit：用户可能注意到历史突然变化 | 状态机复杂：spawned/staged/committed多状态；每实例generation防过期；QueryEngine/headless 必须传递并复用 owner | src/services/contextCollapse/index.ts:228-317 (applyCollapsesIfNeeded), 187-226 (commitStaged) |
| reactive compact使用strip-images + PTL重试循环 | 先strip images/documents替换为[image]/[document]；若仍PTL，truncate最旧API-round groups | 图片/doc占用大量token，通常压缩摘要不需要；PTL重试是最后逃生门 | 直接压缩：图片可能导致压缩本身PTL | 有损：图片/doc永久丢失；压缩仍可能失败（MAX_PTL_RETRIES=3次） | src/services/compact/compact.ts:145-209 (stripImagesFromMessages), 243-291 (truncateHeadForPTLRetry), 457-498 (PTL重试循环) |
| compact boundary后数组裁剪+GC | QueryEngine收到compact boundary时，裁剪mutableMessages和局部messages数组，仅保留边界后的内容 | 避免压缩后历史仍在内存中累积，防止长期运行会话OOM | 保留完整历史：内存无限增长，长会话变慢 | 需要正确维护preserved segment的parent UUID链；重放时需从session storage重建 | src/QueryEngine.ts (compact boundary处理分支，见query-core spec) |
| autocompact circuit breaker防止死循环 | consecutiveFailures计数，达到MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES(=3)时停止尝试 | 避免在上下文 irrecoverably over limit时，每轮都尝试注定失败的压缩 | 无限制重试：浪费API调用，延迟每轮对话 | 用户可能不知道为什么autocompact停止工作；需手动触发 | src/services/compact/autoCompact.ts:260-265 (circuit breaker), 341-349 (failure计数) |
| post-compaction重建工作上下文，而非仅保留摘要 | 重新注入附件：最近读取的文件、plan、invoked skills、工具delta；清空readFileState但立即恢复关键文件；执行sessionStart hooks | 纯摘要会丢失模型执行后续任务所需的状态，造成"失忆" | 仅保留摘要：模型需要重新问问题/重新读文件，用户体验差 | post-compaction token预算仍可能紧张；需要平衡恢复多少上下文 | src/services/compact/compact.ts:526-602 (附件重建), 344-347 (postCompactCleanup) |
| microcompact 分两条路径：cached MC 实验脚手架 vs time-based MC | cached MC 尝试以 flash 自造的 cache_edits 删除工具结果；time-based MC 在长时间 gap 后直接 content-clear 旧工具结果 | “不重写前缀可能改善缓存复用”仅是未验证假设，不再声称 cached MC 性能最优；当前可依赖的清理路径是 time-based content-clear | 仅 cached MC：未知 wire block 可能被真实 API 400 拒绝；仅 time-based MC：始终修改消息，破坏缓存 | cached MC 默认禁用、无有效 beta/schema、仅完整 gate 下消费；time-based MC 直接修改消息内容 | `src/constants/betas.ts`、`cachedMCConfig.ts`、`microCompact.ts`；上游 2.1.212 `context_hint` + `keepRecent` 实际执行 content-clear |

## 3. 目标与非目标

### 目标

#### 状态与生命周期
- **会话级状态**: QueryEngine 持有 `ContextCollapseSession.state` 和 `MicrocompactSession.cachedState`；`dependencies` 可注入测试，legacy delegate 仅服务未注入的直接调用
- **持久化**: context collapse commits和staged snapshot写入session storage；恢复时用`restoreFromEntries()`重建
- **重置**: `resetContextCollapse()`、`resetMicrocompactState()`用于测试和清理

#### 接口与数据
- **主要入口**:
  - `compactConversation()` / `partialCompactConversation()`: 完整/部分压缩
  - `autoCompactIfNeeded()`: 自动触发
  - `microcompactMessages()`: 微压缩
  - `tryReactiveCompact()` / `reactiveCompactOnPromptTooLong()`: 错误恢复
  - `applyCollapsesIfNeeded()` / `recoverFromOverflow()`: context collapse
- **返回类型**: `CompactionResult` (含boundaryMarker、summaryMessages、attachments、hookResults、messagesToKeep、userDisplayMessage)

#### 执行与环境
- **调用位置**: query.ts主循环、recover withheld错误分支、/compact命令
- **forked agent使用**: compact/session_memory/marble_origami源禁用autocompact/context collapse，避免死锁和状态污染
- **注入点**: `initContextCollapse()`、`initReactiveCompact()`支持依赖注入用于测试

#### 依赖边界
- **上游依赖**: query-core（消息传递、abort controller、toolUseContext）、token统计（`tokenCountWithEstimation`）
- **下游依赖**: Claude API（生成摘要）、sessionStorage（持久化）、hooks系统（preCompact/postCompact/sessionStart）
- **不拥有**: query-core的QueryEngine/mutableMessages、SDK消息转换、通用token统计

### 非目标
- 不替代query-core的对话管理
- 不处理SDK协议细节
- 不提供通用token统计（由utils/tokens.ts处理）
- 不重新实现Claude API客户端

## 4. 架构、模块与数据流

### 4.1 入口与公共契约

```typescript
// 核心压缩
async function compactConversation(
  messages: Message[],
  toolUseContext: ToolUseContext,
  cacheSafeParams: CacheSafeParams,
  suppressFollowUpQuestions: boolean,
  customInstructions?: string,
  isAutoCompact?: boolean,
  recompactionInfo?: RecompactionInfo,
  skipPreCompactHooks?: boolean
): Promise<CompactionResult>

// 部分压缩（保留前缀或后缀）
async function partialCompactConversation(
  allMessages: Message[],
  pivotIndex: number,
  context: ToolUseContext,
  cacheSafeParams: CacheSafeParams,
  userFeedback?: string,
  direction: PartialCompactDirection = 'from' // 'from'=保留前缀, 'up_to'=保留后缀
): Promise<CompactionResult>

// 自动压缩触发
async function autoCompactIfNeeded(
  messages: Message[],
  toolUseContext: ToolUseContext,
  cacheSafeParams: CacheSafeParams,
  querySource?: QuerySource,
  tracking?: AutoCompactTrackingState,
  snipTokensFreed?: number
): Promise<{ wasCompacted: boolean; compactionResult?: CompactionResult; consecutiveFailures?: number }>

// 微压缩
async function microcompactMessages(
  messages: Message[],
  toolUseContext?: ToolUseContext,
  querySource?: QuerySource
): Promise<MicrocompactResult>

// 响应式压缩（PTL恢复）
async function tryReactiveCompact(
  attempt: ReactiveCompactAttempt
): Promise<CompactionResult | null>

async function reactiveCompactOnPromptTooLong(
  messages: Message[],
  cacheSafeParams: CacheSafeParams,
  options: { customInstructions?: string; trigger: 'manual' | 'auto' }
): Promise<ReactiveCompactOutcome>

// Context Collapse
async function applyCollapsesIfNeeded(
  messages: Message[],
  toolUseContext: ToolUseContext,
  querySource: QuerySource
): Promise<{ messages: Message[] }>

function recoverFromOverflow(
  messages: Message[],
  querySource: QuerySource
): { messages: Message[]; committed: number }

function projectView<T extends Message>(messages: T[]): T[] // 应用committed collapses
```

### 4.2 模块设计卡

#### 4.2.1 AutoCompact 模块

**真实入口签名与关键类型**
```typescript
// 公共入口
export function isAutoCompactEnabled(): boolean
export function getAutoCompactThreshold(model: string): number
export function getEffectiveContextWindowSize(model: string): number
export function calculateTokenWarningState(
  tokenUsage: number,
  model: string
): {
  percentLeft: number
  isAboveWarningThreshold: boolean
  isAboveErrorThreshold: boolean
  isAboveAutoCompactThreshold: boolean
  isAtBlockingLimit: boolean
}
export async function shouldAutoCompact(
  messages: Message[],
  model: string,
  querySource?: QuerySource,
  snipTokensFreed = 0
): Promise<boolean>
export async function autoCompactIfNeeded(
  messages: Message[],
  toolUseContext: ToolUseContext,
  cacheSafeParams: CacheSafeParams,
  querySource?: QuerySource,
  tracking?: AutoCompactTrackingState,
  snipTokensFreed?: number
): Promise<{
  wasCompacted: boolean
  compactionResult?: CompactionResult
  consecutiveFailures?: number
}>

// 关键类型
export type AutoCompactTrackingState = {
  compacted: boolean
  turnCounter: number
  turnId: string
  consecutiveFailures?: number
}

// 配置常量
const AUTOCOMPACT_BUFFER_TOKENS = 13_000
const WARNING_THRESHOLD_BUFFER_TOKENS = 20_000
const ERROR_THRESHOLD_BUFFER_TOKENS = 20_000
const MANUAL_COMPACT_BUFFER_TOKENS = 3_000
const MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3
```

**输入输出**
- 输入：完整消息列表、toolUseContext、cacheSafeParams、querySource、tracking状态、snipTokensFreed
- 输出：{wasCompacted, compactionResult?, consecutiveFailures?}
- snipTokensFreed：从token计数中减去该值，避免snip后仍触发autocompact

**状态与持久化**
- 无模块级状态（除了可注入的dependencies用于测试）
- 状态通过tracking参数由调用方（query.ts）传递
- circuit breaker状态：consecutiveFailures计数在tracking中维护

**触发/压缩/恢复流程**
1. **触发决策**：shouldAutoCompact()
   - Feature gate检查：DISABLE_COMPACT/DISABLE_AUTO_COMPACT
   - Query source过滤：禁用session_memory/compact/marble_origami
   - Reactive-only检查：tengu_cobalt_raccoon启用时跳过
   - Context collapse检查：启用时跳过（让collapse管理）
   - Token计算：tokenCountWithEstimation(messages) - snipTokensFreed
   - 阈值比较：token >= getAutoCompactThreshold(model)
2. **执行压缩**：autoCompactIfNeeded()
   - Circuit breaker检查：consecutiveFailures >= 3 → 跳过
   - 先尝试session memory compact（实验性）
   - 调用compactConversation(isAutoCompact=true)
   - 成功：reset consecutiveFailures=0，执行post-compact cleanup
   - 失败：increment consecutiveFailures，仅记录log
3. **调用方处理**：
   - 成功：buildPostCompactMessages替换历史
   - 失败：下次循环继续尝试（直到circuit breaker触发）

**取消与失败**
- 用户ESC：APIUserAbortError向上传播，不计入consecutiveFailures
- 压缩失败：consecutiveFailures递增，达到3次触发circuit breaker
- Circuit breaker：静默跳过，无用户可见提示
- Post-compact清理：总是执行，无论成功失败

**设计取舍与备选**
- 取：snipTokensFreed阈值传递 → 避免snip后立即触发压缩
- 取：circuit breaker防止死循环 → 代价是用户不知道为什么停止
- 舍：无时间衰减reset机制 → 改进建议见第9章
- 备选：单一阈值vs比例 → 当前固定13k buffer

**源码证据**
- src/services/compact/autoCompact.ts:72-91 (阈值计算)
- src/services/compact/autoCompact.ts:160-239 (shouldAutoCompact)
- src/services/compact/autoCompact.ts:241-351 (autoCompactIfNeeded)
- tests/contextCollapse.test.ts (间接验证与collapse的互斥)

---

#### 4.2.2 MicroCompact 模块

**真实入口签名与关键类型**
```typescript
// 公共入口
export async function microcompactMessages(
  messages: Message[],
  toolUseContext?: ToolUseContext,
  querySource?: QuerySource
): Promise<MicrocompactResult>
export function consumePendingCacheEdits(): import('./cachedMicrocompact.js').CacheEditsBlock | null
export function getPinnedCacheEdits(): import('./cachedMicrocompact.js').PinnedCacheEdits[]
export function pinCacheEdits(
  userMessageIndex: number,
  block: import('./cachedMicrocompact.js').CacheEditsBlock
): void
export function markToolsSentToAPIState(): void
export function resetMicrocompactState(): void
export function evaluateTimeBasedTrigger(
  messages: Message[],
  querySource: QuerySource | undefined
): { gapMinutes: number; config: TimeBasedMCConfig } | null

// 关键类型
export type MicrocompactResult = {
  messages: Message[]
  compactionInfo?: {
    pendingCacheEdits?: PendingCacheEdits
  }
}
type PendingCacheEdits = {
  trigger: 'auto'
  deletedToolIds: string[]
  baselineCacheDeletedTokens: number
}

// 可压缩工具白名单
const COMPACTABLE_TOOLS = new Set([
  FILE_READ_TOOL_NAME,
  ...SHELL_TOOL_NAMES,
  GREP_TOOL_NAME,
  GLOB_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  FILE_EDIT_TOOL_NAME,
  FILE_WRITE_TOOL_NAME,
])
```

**输入输出**
- 输入：消息列表、toolUseContext、querySource
- 输出：MicrocompactResult（可能修改后的消息 + pending cache edits）
- 两条路径优先级：time-based → cached

**状态与持久化**
- 会话级状态（QueryEngine/ToolUseContext 主路径）：
  - `MicrocompactSession.cachedState`：registeredTools/toolOrder/deletedRefs/pinnedEdits/pendingCacheEdits
  - `pendingCacheEdits`：当前 owner 的单次请求临时状态，由同一 owner 消费后清空
  - 未注入的直接调用才通过兼容导出委托 legacy session
- 状态重置：time-based触发后重置当前 `MicrocompactSession.cachedState`
- 无持久化（依赖sessionStorage存储完整历史）

**触发/压缩/恢复流程**
1. **Time-based路径（优先）**
   - evaluateTimeBasedTrigger：检查querySource、last assistant消息时间gap
   - collectCompactableToolIds：收集白名单工具
   - keepRecent N个，清空其余内容为"[Old tool result content cleared]"
   - log tengu_time_based_microcompact
   - resetMicrocompactState()（缓存已失效）
   - notifyCacheDeletion()
2. **Cached路径（fallback）**
   - 检查feature(CACHED_MICROCOMPACT)、配置enabled、模型支持、主thread
   - 在当前 MicrocompactSession.cachedState 上 collectCompactableToolIds + registerToolResult/registerToolMessage
   - getToolResultsToDelete：根据triggerThreshold和keepRecent决定；每次调用读取当前 model/runtime gate
   - createCacheEditsBlock、设置当前 owner 的 pendingCacheEdits
   - log tengu_cached_microcompact
   - suppressCompactWarning()
   - notifyCacheDeletion()
   - 返回原始消息（cache edits由API层应用）
3. **API层消费**：
   - 从注入的同一 MicrocompactSession consumePendingCacheEdits()获取并附加到请求；空/null 不 fallback legacy
   - 在同一 owner pin/markToolsSentToAPI 标记已发送

**取消与失败**
- 无取消机制（同步操作）
- cached路径失败：回退到不压缩
- time-based失败：继续尝试cached路径

**设计取舍与备选**
- 取：两条路径分离 → time-based适合长gap，cached适合短间隔
- 取：time-based直接修改消息 + reset缓存 → 代价是缓存失效
- 舍：cached仅主thread可用 → forked agent使用独立上下文且不进入主线程 cached MC；主线程状态由 MicrocompactSession 隔离
- 备选：统一cache edits路径 → 当前time-based仍用content-clear

**源码证据**
- src/services/compact/microCompact.ts:257-296 (microcompactMessages主入口)
- src/services/compact/microCompact.ts:309-403 (cachedMicrocompactPath)
- src/services/compact/microCompact.ts:426-533 (time-based路径)
- src/services/compact/cachedMicrocompact.ts (cached实现)

---

#### 4.2.3 ReactiveCompact 模块

**真实入口签名与关键类型**
```typescript
// 公共入口
export function isReactiveCompactEnabled(): boolean
export function isReactiveOnlyMode(): boolean
export function isWithheldPromptTooLong(
  message: AssistantMessage | SystemAPIErrorMessage | StreamEvent | undefined
): boolean
export function isWithheldMediaSizeError(
  message: AssistantMessage | SystemAPIErrorMessage | StreamEvent | undefined
): boolean
export async function tryReactiveCompact(
  attempt: ReactiveCompactAttempt
): Promise<CompactionResult | null>
export async function reactiveCompactOnPromptTooLong(
  messages: Message[],
  cacheSafeParams: CacheSafeParams,
  options: { customInstructions?: string; trigger: 'manual' | 'auto' }
): Promise<ReactiveCompactOutcome>

// 依赖注入（测试用）
export function initReactiveCompact(
  overrides: Partial<typeof defaultDependencies> = {}
): void

// 关键类型
export type ReactiveCompactAttempt = {
  hasAttempted: boolean
  querySource: QuerySource
  aborted: boolean
  messages: Message[]
  cacheSafeParams: CacheSafeParams
}
type ReactiveCompactOutcome =
  | { ok: true; result: CompactionResult }
  | { ok: false; reason: 'too_few_groups' | 'aborted' | 'exhausted' | 'error' | 'media_unstrippable' }
```

**输入输出**
- 输入：ReactiveCompactAttempt（消息、状态、cacheSafeParams）
- 输出：CompactionResult | null（成功返回结果，失败返回null）
- Outcome reason映射：too_few_groups/aborted/exhausted/error/media_unstrippable

**状态与持久化**
- 无模块级状态（除了可注入dependencies）
- 尝试状态由调用方（query.ts）维护在ReactiveCompactAttempt中
- hasAttempted防止重复尝试

**触发/压缩/恢复流程**
1. **错误检测**：isWithheldPromptTooLong/isWithheldMediaSizeError
   - 检查message.type === 'assistant' && isApiErrorMessage
   - 检查CLAUDE_REACTIVE_COMPACT环境变量
2. **tryReactiveCompact入口**（query.ts withheld分支调用）
   - 检查hasAttempted/aborted/querySource过滤
   - 执行preCompact hooks
   - 调用reactiveCompactOnPromptTooLong
   - 成功：dependencies.onSuccess() → setLastSummarizedMessageId、runPostCompactCleanup、suppressCompactWarning
   - 合并hook userDisplayMessage
3. **reactiveCompactOnPromptTooLong核心**
   - 检查signal.aborted → aborted
   - 检查groupMessagesByApiRound(messages).length >= 2 → too_few_groups
   - 检查media error且无strippable media → media_unstrippable
   - stripImagesFromMessages()（user消息中的image→"[image]"）
   - 调用compactConversation(skipPreCompactHooks=true)
   - 捕获PTL错误 → exhausted
   - 捕获其他错误 → error
4. **调用方处理**：
   - 成功：用压缩后的历史重试
   - 失败：继续处理原始withheld错误

**取消与失败**
- 用户ESC：检查signal.aborted → reason=aborted
- 压缩API PTL：truncateHeadForPTLRetry()在compactConversation内部处理
- 无重试机制（单次尝试）
- hasAttempted防止重复尝试

**设计取舍与备选**
- 取：先strip images再压缩 → 避免压缩本身因图片PTL
- 取：skipPreCompactHooks=true → tryReactiveCompact已执行过
- 舍：无渐进式策略（如先strip tool results）→ 改进建议见第9章
- 备选：多次重试不同策略 → 当前单次

**源码证据**
- src/services/compact/reactiveCompact.ts:68-186 (所有入口)
- src/services/compact/reactiveCompact.ts:102-132 (tryReactiveCompact)
- src/services/compact/reactiveCompact.ts:134-186 (reactiveCompactOnPromptTooLong)
- tests/reactiveCompact.test.ts:49-168 (完整测试覆盖)

---

#### 4.2.4 Context Collapse 模块

**真实入口签名与关键类型**
```typescript
// 公共入口
export function isContextCollapseEnabled(): boolean
export function initContextCollapse(
  overrides: Partial<ContextCollapseDependencies> = {}
): void
export function resetContextCollapse(): void
export function getStats(): ContextCollapseStats
export function subscribe(listener: () => void): () => void
export async function applyCollapsesIfNeeded(
  messages: Message[],
  toolUseContext: ToolUseContext,
  querySource: QuerySource
): Promise<{ messages: Message[] }>
export function isWithheldPromptTooLong(
  message: AssistantMessage | SystemAPIErrorMessage | StreamEvent,
  isPromptTooLongMessage: (message: AssistantMessage) => boolean,
  querySource: QuerySource
): boolean
export function recoverFromOverflow(
  messages: Message[],
  querySource: QuerySource
): { messages: Message[]; committed: number }

// 依赖注入（测试用）
export type ContextCollapseDependencies = {
  tokenCount(messages: Message[]): number
  contextWindow(model: string): number
  summarize(messages: Message[], context: ToolUseContext): Promise<string>
  recordCommit(commit: {...}): Promise<void>
  recordSnapshot(snapshot: {...}): Promise<void>
}

// QueryEngine/headless stream 持有的会话实例
class ContextCollapseSession {
  readonly state: ContextCollapseState
  private generation = 0
  private activeSpawn: Promise<void> | undefined
}

// 每个 ContextCollapseSession.state 独立持有
type ContextCollapseState = {
  committed: Array<{
    collapseId: string
    summaryUuid: string
    summaryContent: string
    summary: string
    firstArchivedUuid: string
    lastArchivedUuid: string
    summaryMessage: UserMessage
    archived: Message[]
  }>
  staged: Array<{
    startUuid: string
    endUuid: string
    summary: string
    risk: number
    stagedAt: number
    messages: Message[]
  }>
  nextId: number
  armed: boolean
  lastSpawnTokens: number
  health: {
    totalSpawns: number
    totalErrors: number
    totalEmptySpawns: number
    emptySpawnWarningEmitted: boolean
    lastError?: string
  }
}
```

**输入输出**
- 输入：消息列表、toolUseContext、querySource
- 输出：projectView后的消息列表
- recoverFromOverflow输出：{messages: projected, committed: number}

**状态与持久化**
- 会话级状态：每个 `ContextCollapseSession` 持有独立 `state`、`generation`、`activeSpawn`；headless 多轮复用同一实例
- 持久化到sessionStorage：
  - ContextCollapseCommitEntry（每个commit）
  - ContextCollapseSnapshotEntry（staged状态快照）
- 恢复：向实际 owner `restoreFromEntries(commits, snapshot, options)`；普通 resume 按 session 过滤，fork 用 `sessionId:null` 继承源 transcript
- 实例 generation 防止当前 owner 接收过期 spawn 结果；注入 owner 时不重放 restore snapshot

**触发/压缩/恢复流程**
1. **applyCollapsesIfNeeded主流程**（每轮query开始调用）
   - 检查enabled和querySource（禁用marble_origami/compact/session_memory）
   - projectView应用已committed collapses
   - 计算token ratio = tokens / effectiveContextWindow
   - 决策：
     - ratio < 0.9 → 返回projected
     - ratio >= 0.9但lastSpawnTokens后增长<5k → 返回
     - ratio >= 0.9且有activeSpawn：
       - ratio >= 0.95 → await activeSpawn
       - 否则直接返回
     - ratio >= 0.9无activeSpawn → selectCollapseSpan → startSpawn
       - ratio >= 0.95 → await spawn后返回
       - 否则立即返回projected
2. **startSpawn后台摘要**
   - increment generation，设置armed=true
   - 异步调用summarize()（runForkedAgent marble_origami）
   - generation检查：中间reset则丢弃结果
   - summary为空：记录health.totalEmptySpawns，不commit
   - 否则：commitStaged()
     - 生成collapseId（数字递增，pad16位）
     - 创建summary message（meta user，<collapsed id="...">...</collapsed>）
     - 存入当前 ContextCollapseSession.state.committed
     - recordCommit持久化
     - persistSnapshot持久化staged状态
   - finally：设置armed=false、lastSpawnTokens、persistSnapshot、notifyListeners
3. **recoverFromOverflow紧急恢复**（PTL时调用）
   - commit所有staged collapses（内存同步，持久化异步）
   - 返回projectView后的消息
4. **projectView投影**
   - 遍历消息，对每个committed collapse
   - 找到firstArchivedUuid和lastArchivedUuid之间的消息
   - 替换为summaryMessage

**取消与失败**
- Reset：当前 `ContextCollapseSession.reset()` → 当前实例 generation++，丢弃该 owner 的pending结果，不影响其他会话
- Empty summary：记录health.totalEmptySpawns，不commit
- Generation过期：静默丢弃spawn结果
- Persistence失败：记录health.totalErrors/lastError，内存状态仍有效
- Summarize失败：记录error，不commit

**设计取舍与备选**
- 取：QueryEngine 持有 ContextCollapseSession，headless stream 在 `ask(...)` finally 回传并复用 → 多会话隔离且多轮不倒退；代价是必须贯通 owner 注入/恢复/reset
- 取：实例 generation防过期 → 避免当前 owner reset 后旧spawn提交
- 取：staged + commit分离 → 非阻塞，用户可控何时真正应用
- 取：90% spawn / 95% await → 低干扰 + 紧急保护
- 备选：恢复使用全局 singleton → 已由 QueryEngine/legacy 明确分 owner 的设计否决，避免 restore/reset/projection 断链
- 备选：threshold可配置 → 当前硬编码

**源码证据**
- src/services/contextCollapse/index.ts:284-317 (applyCollapsesIfNeeded)
- src/services/contextCollapse/index.ts:228-282 (startSpawn)
- src/services/contextCollapse/index.ts:187-226 (commitStaged)
- src/services/contextCollapse/operations.ts:11-61 (projectView/selectCollapseSpan)
- src/services/contextCollapse/store.ts:36-90 (ContextCollapseState)
- src/services/contextCollapse/persist.ts:12-44 (restoreFromEntries)
- tests/contextCollapse.test.ts:38-194 (完整测试)

**collapse drain与reactive compact的区别**
- collapse drain：主动后台渐进，staged状态不影响当前投影，仅PTL时commit所有
- reactive compact：被动PTL后触发，执行完整压缩替换历史，更彻底但更 disruptive
- 互斥：collapse启用时autocompact禁用，两者不同时用

---

#### 4.2.5 Partial Compact & Preserved Segments 模块

**真实入口签名与关键类型**
```typescript
// 公共入口
export async function partialCompactConversation(
  allMessages: Message[],
  pivotIndex: number,
  context: ToolUseContext,
  cacheSafeParams: CacheSafeParams,
  userFeedback?: string,
  direction: PartialCompactDirection = 'from' // 'from'=保留前缀, 'up_to'=保留后缀
): Promise<CompactionResult>

// 辅助函数
export function annotateBoundaryWithPreservedSegment(
  boundary: SystemCompactBoundaryMessage,
  anchorUuid: UUID,
  messagesToKeep: readonly Message[] | undefined
): SystemCompactBoundaryMessage

// CompactionResult中的preserved segment元数据
interface CompactMetadata {
  preservedSegment?: {
    headUuid: string
    anchorUuid: string // 'from'方向=boundary uuid, 'up_to'方向=last summary uuid
    tailUuid: string
  }
  preCompactDiscoveredTools?: string[]
  // ... 其他字段
}
```

**输入输出**
- 输入：完整消息列表、pivotIndex、direction、userFeedback
- 输出：CompactionResult（boundary带preservedSegment元数据）
- direction='from'：summarize [pivotIndex..end)，keep [0..pivotIndex)
- direction='up_to'：summarize [0..pivotIndex)，keep [pivotIndex..end)

**状态与持久化**
- 无模块级状态
- Preserved segment元数据存储在compact boundary的compactMetadata中
- Session存储时，preserved消息的parentUuid保持原样
- 恢复时：loader使用anchorUuid修复消息chain

**触发/压缩/恢复流程**
1. **消息分割**
   - 'from'：messagesToSummarize = [pivotIndex..end), messagesToKeep = [0..pivotIndex)（保留progress）
   - 'up_to'：messagesToSummarize = [0..pivotIndex), messagesToKeep = [pivotIndex..end)（过滤progress/old boundaries/summaries）
2. **摘要生成**
   - getPartialCompactPrompt(customInstructions, direction)
   - streamCompactSummary（支持cache sharing，fallback到直接stream）
   - PTL时truncateHeadForPTLRetry（最多3次）
3. **附件重建**
   - createPostCompactFileAttachments：跳过messagesToKeep中已存在的Read结果
   - getDeferredToolsDeltaAttachment：diff against messagesToKeep
   - getAgentListingDeltaAttachment：diff against messagesToKeep
   - getMcpInstructionsDeltaAttachment：diff against messagesToKeep
4. **Boundary注解**
   - 'from'：anchorUuid = boundary.uuid（preserved prefix在前）
   - 'up_to'：anchorUuid = last summary uuid（preserved suffix在后）
   - annotateBoundaryWithPreservedSegment(boundary, anchorUuid, messagesToKeep)
     - headUuid = messagesToKeep[0].uuid
     - tailUuid = messagesToKeep[-1].uuid
5. **Post-compact消息构建**
   - [boundaryMarker, ...summaryMessages, ...messagesToKeep, ...attachments, ...hookResults]

**取消与失败**
- 用户ESC：APIUserAbortError向上传播
- PTL：truncateHeadForPTLRetry()，最多3次
- 无summary：抛出错误
- 完整保留：messagesToKeep原样返回

**设计取舍与备选**
- 取：preserved segment的parentUuid不变 + anchor注解 → 避免重新分配UUID
- 取：'from'保留old boundaries/summaries → backward scan仍能找到
- 取：'up_to'过滤old boundaries/summaries → stale boundary不会干扰新summary
- 舍：messagesToKeep中的Read结果跳过重建 → 节省token
- 备选：双向保留 → 当前仅单向

**源码证据**
- src/services/compact/compact.ts:779-1132 (partialCompactConversation)
- src/services/compact/compact.ts:349-366 (annotateBoundaryWithPreservedSegment)
- src/services/compact/compact.ts:1422-1471 (createPostCompactFileAttachments with preserved messages)

---

#### 4.2.6 压缩机制选择顺序

```
1. MicroCompact（每轮query前，最轻量）
   ├─ Time-based MC（长gap时清空旧工具结果）
   └─ Cached MC（cache edits API删除工具结果，保留缓存）

2. Context Collapse（每轮query开始，非阻塞渐进）
   ├─ 90% token：后台spawn summarizer，不阻塞
   ├─ 95% token：await spawn完成
   └─ PTL时：recoverFromOverflow drain all staged

3. AutoCompact（每轮query结束，proactive完整压缩）
   ├─ Token >= effectiveWindow - 13k
   ├─ 先尝试session memory compact
   └─ 调用compactConversation()

4. ReactiveCompact（PTL时，最后逃生门）
   ├─ strip images
   └─ 调用compactConversation()

5. Manual Compact（用户触发/[compact]命令）
   ├─ full compact
   └─ partial compact（prefix/suffix保留）
```

**互斥关系**
- Context Collapse启用时 → AutoCompact禁用（shouldAutoCompact返回false）
- Reactive-only模式（tengu_cobalt_raccoon）→ AutoCompact禁用
- MicroCompact与其他兼容（仅清理工具结果，不改变历史结构）

**Feature-Disabled分支**
```typescript
// Build-time gates（dead code elimination）
feature('CACHED_MICROCOMPACT')
feature('CONTEXT_COLLAPSE')
feature('REACTIVE_COMPACT')
feature('PROMPT_CACHE_BREAK_DETECTION')
feature('KAIROS')

// Runtime gates
tengu_cobalt_raccoon（reactive-only）
tengu_compact_cache_prefix（prompt cache sharing）
tengu_compact_streaming_retry（streaming retry）

// Environment variables
CLAUDE_CONTEXT_COLLAPSE（默认true）
CLAUDE_REACTIVE_COMPACT（默认true）
CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
CLAUDE_CODE_AUTO_COMPACT_WINDOW
CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE
DISABLE_COMPACT（禁用所有）
DISABLE_AUTO_COMPACT（仅禁用autocompact）

// User config
autoCompactEnabled（全局配置）
```

**Compact Boundary Flush与DAG Relink**
- **Compact boundary flush**：QueryEngine收到boundary时，裁剪mutableMessages数组，仅保留boundary后的内容
- **DAG relink**：preserved segment的parentUuid保持原样，通过boundary的preservedSegment元数据中的anchorUuid重建chain
  - 加载时：preserved[0].parentUuid → anchorUuid（boundary或summary）
  - 锚点选择：'from'方向用boundary，'up_to'方向用last summary

### 4.2 模块与状态所有权

| 模块 | 拥有的状态 | 主要操作 | 不承担的职责 | 与其他模块的接口 |
|---|---|---|---|---|
| `compact.ts` | 无（纯函数+注入依赖） | `compactConversation()`/`partialCompactConversation()`、`stripImagesFromMessages()`、`truncateHeadForPTLRetry()`、附件重建 | 触发决策、历史管理、持久化 | 输入messages，返回`CompactionResult`；调用`runForkedAgent()`或直接`queryModelWithStreaming()` |
| `autoCompact.ts` | `dependencies`（可注入）、阈值配置 | `shouldAutoCompact()`、`autoCompactIfNeeded()`、阈值计算、circuit breaker | 实际压缩执行、PTL恢复 | 调用`compactConversation()`或`trySessionMemoryCompaction()`；返回`wasCompacted`标志 |
| `microCompact.ts` | 每个 `MicrocompactSession` 的 `cachedState`（含 pendingCacheEdits）；legacy delegate 仅兼容直接调用 | `microcompactMessages()`、cached MC路径、time-based MC路径、owner consume/pin/sent/reset | 完整对话摘要、溢出恢复 | 返回`MicrocompactResult`；API request builder 显式使用同一 owner，动态读取当前 model/gate |
| `reactiveCompact.ts` | `dependencies`（可注入） | `isWithheldPromptTooLong()`、`isWithheldMediaSizeError()`、`tryReactiveCompact()`、`reactiveCompactOnPromptTooLong()` | 预防式压缩、token阈值管理 | 调用`compactConversation()`；与query.ts的withheld错误分支集成 |
| `contextCollapse/index.ts` | 每个 `ContextCollapseSession` 的 dependencies、实例 generation、实例 activeSpawn | `applyCollapsesIfNeeded()`、`recoverFromOverflow()`、`restoreFromEntries()`、reset、后台spawn、staging、commit | 完整历史压缩、工具清理、PTL恢复 | QueryEngine/headless 持有并复用 owner；legacy API 委托同一 legacy session；返回projected messages |
| `contextCollapse/store.ts` | `ContextCollapseState` 实例，由所属 ContextCollapseSession 持有 | committed/staged/nextId/armed/health、stats/reset/subscribe/notify | 跨会话状态共享、投影、span选择、持久化 | index.ts和operations.ts显式接收同一 session.state |
| `contextCollapse/operations.ts` | 无（纯函数） | `projectView()`、`selectCollapseSpan()`、`findMessageSpan()` | 状态管理、持久化、summarization | 输入messages + 目标 ContextCollapseState，返回projected messages/span |
| `contextCollapse/persist.ts` | 无 | `restoreStateFromEntries()` | summarization、投影、状态管理 | 从session storage entries重建调用方传入的 session.state；支持普通 session 过滤和 fork 不过滤恢复 |

### 4.3 主控制流

#### Proactive Auto-Compact 流
```
query.ts 主循环每轮结束
  ↓
shouldAutoCompact(messages, model, querySource, snipTokensFreed)
  ├─ 检查DISABLE_COMPACT/DISABLE_AUTO_COMPACT/用户配置
  ├─ 检查querySource过滤（session_memory/compact/marble_origami禁用）
  ├─ 检查feature gates（tengu_cobalt_raccoon/reactive-only或CONTEXT_COLLAPSE启用时禁用）
  ├─ 计算token count - snipTokensFreed
  └─ 对比阈值（effectiveContextWindow - 13,000 = AUTOCOMPACT_BUFFER_TOKENS）
  ↓ (返回true)
autoCompactIfNeeded(..., tracking, ...)
  ├─ 检查circuit breaker (consecutiveFailures >= 3)
  ├─ 先尝试trySessionMemoryCompaction()（实验性）
  │   └─ 成功→直接返回，跳过legacy compact
  └─ 调用compactConversation(..., isAutoCompact=true, ...)
      ├─ 执行preCompact hooks
      ├─ stripImagesFromMessages() / stripReinjectedAttachments()
      ├─ streamCompactSummary()
      │   ├─ 优先尝试cached prefix共享（runForkedAgent）
      │   ├─ 失败fallback到直接streaming
      │   └─ PTL时truncateHeadForPTLRetry()（最多3次）
      ├─ 清空readFileState/loadedNestedMemoryPaths
      ├─ 并行重建附件：最近文件、plan、invoked skills、工具delta、agent状态
      ├─ 执行sessionStart hooks
      ├─ 标记post-compaction（notifyCompaction/markPostCompaction）
      ├─ 写入KAIROS transcript segment（若启用）
      ├─ 执行postCompact hooks
      └─ 返回CompactionResult
  ↓
runPostCompactCleanup(querySource)
setLastSummarizedMessageId(undefined)
  ↓
query.ts: 收到CompactionResult，buildPostCompactMessages()替换历史
  ↓
QueryEngine: 收到compact boundary，裁剪mutableMessages数组
```

#### Context Collapse 流
```
每轮query开始
  ↓
applyCollapsesIfNeeded(messages, toolUseContext, querySource)
  ├─ 检查isContextCollapseEnabled()和querySource过滤
  ├─ 先projectView()应用已committed collapses
  ├─ 检查token比例：
  │   ├─ <90% → 直接返回projected messages
  │   ├─ ≥90%但<95%且有activeSpawn → 不等，返回当前projection
  │   ├─ ≥95%且有activeSpawn → await activeSpawn，返回新projection
  │   └─ ≥90%无activeSpawn → 启动新spawn
  ├─ selectCollapseSpan(messages)
  │   ├─ 需要至少6条消息
  │   └─ 避免切断tool_use→tool_result对
  ├─ startSpawn(span, context, tokens, risk=ratio)
  │   ├─ increment generation计数器
  │   ├─ set armed=true
  │   ├─ 异步调用summarize()（默认用runForkedAgent marble_origami）
  │   ├─ 若generation变化（中间有reset），丢弃结果
  │   ├─ 若summary为空，记录totalEmptySpawns，不commit
  │   ├─ 否则commitStaged()
  │   │   ├─ 生成collapseId（数字递增，pad到16位）
  │   │   ├─ 创建summary message（meta user message，内容<collapsed id="...">...</collapsed>）
  │   │   ├─ 存入当前 ContextCollapseSession.state.committed
  │   │   ├─ 从staged中移除
  │   │   ├─ 调用recordCommit()持久化
  │   │   └─ persistSnapshot()
  │   └─ finally: set armed=false, lastSpawnTokens=tokens, persistSnapshot(), notify listeners
  └─ 若≥95%，await spawn完成再返回；否则立即返回当前projection
  ↓
（后续轮次继续累积）
  ↓
若真正遇到prompt too long错误
  ↓
recoverFromOverflow(messages, querySource)
  ├─ 检查启用状态和querySource
  ├─ 对所有staged collapse执行commitStaged()（同步内存状态，异步持久化）
  └─ 返回projectView(messages) + committed计数
```

#### Reactive Compact 恢复流
```
query.ts 收到assistant message
  ↓
isWithheldPromptTooLong(message) 或 isWithheldMediaSizeError(message)
  ↓ (true)
tryReactiveCompact(attempt)
  ├─ 检查hasAttempted/aborted/querySource过滤
  ├─ 执行preCompact hooks
  └─ 调用reactiveCompactOnPromptTooLong()
      ├─ 检查aborted
      ├─ 检查至少2个API-round groups
      ├─ 检查media error时是否有strippable media
      ├─ stripImagesFromMessages()
      ├─ 调用compactConversation(..., skipPreCompactHooks=true)
      └─ 映射失败原因：too_few_groups/aborted/exhausted/error/media_unstrippable
  ↓ (成功)
dependencies.onSuccess(querySource):
  - setLastSummarizedMessageId(undefined)
  - runPostCompactCleanup(querySource)
  - suppressCompactWarning()
  ↓
合并hook userDisplayMessage，返回结果
  ↓
query.ts: 用压缩后的历史重试
```

#### Microcompact 流
```
query.ts 发送请求前
  ↓
microcompactMessages(messages, toolUseContext, querySource)
  ├─ clearCompactWarningSuppression()
  ├─ 先尝试time-based MC
  │   ├─ evaluateTimeBasedTrigger()
  │   │   ├─ 检查enabled和主thread source
  │   │   ├─ 找last assistant message
  │   │   └─ 计算gapMinutes > threshold
  │   ├─ collectCompactableToolIds()（仅特定工具：Read/shell/grep/glob/web/search/fetch/Edit/Write）
  │   ├─ 保留最近N个（keepRecent），清空其余
  │   ├─ 直接修改message content为"[Old tool result content cleared]"
  │   ├─ log tengu_time_based_microcompact
  │   ├─ resetMicrocompactState()（因缓存已无效）
  │   └─ notifyCacheDeletion()
  │   └─ 返回修改后的messages
  ├─ 若time-based未触发，尝试cached MC
  │   ├─ 检查feature('CACHED_MICROCOMPACT')、配置enabled、模型支持、主thread source
  │   ├─ collectCompactableToolIds()
  │   ├─ registerToolResult()/registerToolMessage()到当前 MicrocompactSession.cachedState
  │   ├─ getToolResultsToDelete()（根据triggerThreshold和keepRecent）
  │   ├─ 若有要删除：
  │   │   ├─ createCacheEditsBlock()
  │   │   ├─ 设置当前 owner 的 pendingCacheEdits（供同一 API owner 使用）
  │   │   ├─ log tengu_cached_microcompact
  │   │   ├─ suppressCompactWarning()
  │   │   └─ notifyCacheDeletion()
  │   └─ 返回原messages（cache edits在API层应用）
  └─ 否则返回原messages
  ↓
API层: 从注入的同一 MicrocompactSession consumePendingCacheEdits()获取cache edits并附加到请求；空/null 不 fallback legacy
```

### 4.4 数据结构与持久化

#### Context Collapse State（每个 ContextCollapseSession 独立持有）
```typescript
class ContextCollapseState {
  committed: Array<{
    collapseId: string // 16位数字字符串，如"0000000000000001"
    summaryUuid: string
    summaryContent: string // "<collapsed id=\"...\">...</collapsed>"
    summary: string
    firstArchivedUuid: string
    lastArchivedUuid: string
    summaryMessage: UserMessage
    archived: Message[] // 仅在内存中重建，不持久化
  }>
  staged: Array<{
    startUuid: string
    endUuid: string
    summary: string
    risk: number
    stagedAt: number
    messages: Message[]
  }>
  nextId: number
  armed: boolean
  lastSpawnTokens: number
  health: {
    totalSpawns: number
    totalErrors: number
    totalEmptySpawns: number
    emptySpawnWarningEmitted: boolean
    lastError?: string
  }
}

// 持久化entry类型（session storage）
type ContextCollapseCommitEntry = {
  type: 'marble-origami-commit'
  sessionId: string
  collapseId: string
  summaryUuid: string
  summaryContent: string
  summary: string
  firstArchivedUuid: string
  lastArchivedUuid: string
}

type ContextCollapseSnapshotEntry = {
  type: 'marble-origami-snapshot'
  sessionId: string
  staged: Array<{
    startUuid: string
    endUuid: string
    summary: string
    risk: number
    stagedAt: number
  }>
  armed: boolean
  lastSpawnTokens: number
}

// restoreStateFromEntries(session.state, commits, snapshot, options)重建目标 owner 状态
```

#### Cached Microcompact State（flash 自造、默认禁用的实验状态；每个 MicrocompactSession 独立持有）
```typescript
class CachedMicrocompactState {
  readonly registeredTools = new Set<string>()
  readonly toolOrder: string[] = []
  readonly deletedRefs = new Set<string>()
  readonly pinnedEdits: Array<{ userMessageIndex: number; block: CacheEditsBlock }> = []
  pendingCacheEdits: CacheEditsBlock | null = null
}

interface CacheEditsBlock {
  type: 'cache_edits'
  edits: Array<{
    type: 'delete'
    cache_reference: string
  }>
}

// pendingCacheEdits: 当前 owner 的临时状态；仅完整请求 gate 成立时由同一 owner 消费后清空
// pinnedEdits: 当前 owner 跨请求保留，用于cache hits时重发；不跨会话共享
```

上述 `CacheEditsBlock` 仅描述离线实验脚手架，不是 SDK 0.137.0 或官方文档承认的 wire schema。`CACHE_EDITING_BETA_HEADER=''`，没有 live 验证；非 first-party 或非 `repl_main_thread` 请求不得消费 pending。若未来强行启用，未知 `cache_edits` content block 预期会被真实 API 以 400 拒绝，必须先取得正式协议证据并做受控 live 验证。

#### Compaction Result
```typescript
interface CompactionResult {
  boundaryMarker: SystemMessage // compact boundary
  summaryMessages: UserMessage[] // 摘要消息
  attachments: AttachmentMessage[] // post-compact附件
  hookResults: HookResultMessage[] // sessionStart hooks结果
  messagesToKeep?: Message[] // partial compact保留的段
  userDisplayMessage?: string
  preCompactTokenCount?: number
  postCompactTokenCount?: number // compact API调用的总token
  truePostCompactTokenCount?: number // 结果上下文的估算token
  compactionUsage?: ReturnType<typeof getTokenUsage>
}
```

#### Preserved Segment Metadata
```typescript
// compact boundary上的元数据，用于恢复parent UUID链
interface CompactMetadata {
  preservedSegment?: {
    headUuid: string
    anchorUuid: string // boundary本身或最后一个summary，取决于partial方向
    tailUuid: string
  }
  preCompactDiscoveredTools?: string[]
  // ... 其他字段
}
```

### 4.5 跨子系统依赖

- **query-core spec**: 解释query.ts和QueryEngine如何调用压缩、compact boundary处理、withheld错误恢复
- **sdk-query-sessions spec**: 解释session storage持久化、恢复时UUID链重建
- **permissions spec**: 压缩时调用preCompact/postCompact hooks可能涉及权限
- **[Telemetry](2026-11-12-telemetry-design.md)**: `tengu_compact`/`tengu_cached_microcompact`/`tengu_time_based_microcompact`/`tengu_compact_ptl_retry`等事件
- **cachedMCState 与 cache_edits API**: `notifyCompaction()`/`notifyCacheDeletion()`调用

### 4.6 架构与资源边界图

```text
┌───────────────────────────────────────────────────────────────────────────────────────────────┐
│                        调用方 (query.ts)                                                      │
│  ┌─────────────────────────────────────────────────────────────────────────┐                  │
│  │  1. query() 前：microcompactMessages() (可选)                           │                  │
│  │  2. query() 中：applyCollapsesIfNeeded() (每轮开始)                     │                  │
│  │  3. query() 中：autoCompactIfNeeded() (每轮结束)                        │                  │
│  │  4. withheld 时：tryReactiveCompact() / reactiveCompactOnPromptTooLong()│                  │
│  │  5. 用户触发：compactConversation() / partialCompactConversation()      │                  │
│  └─────────────────────────────────────────────────────────────────────────┘                  │
└────────────────────────────┬──────────────────────────────────────────────────────────────────┘
                             │
         ┌───────────────────┼──────────────────────┐
          ▼                    ▼                    ▼
┌──────────────────┐ ┌──────────────────┐ ┌──────────────────┐
│ microcompact.ts  │ │ contextCollapse/ │ │  compact.ts      │
│  (工具清理)      │ │  index.ts (后台) │ │  (完整压缩)      │
└────────┬─────────┘ └────────┬─────────┘ └────────┬─────────┘
         │                   │                   │
         └───────────────────┼───────────────────┘
                             │
         ┌───────────────────┼───────────────────────┐
          ▼                    ▼                     ▼
┌──────────────────┐ ┌───────────────────┐ ┌──────────────────┐
│ autoCompact.ts   │ │ reactiveCompact.ts│ │  (其他模块)      │
└──────────────────┘ └───────────────────┘ └──────────────────┘
                             │
                             ▼
                    ┌──────────────────┐
                    │  Claude API      │
                    │  (生成摘要)      │
                    └──────────────────┘
                             │
                             ▼
                    ┌───────────────────┐
                    │  sessionStorage   │
                    │  (持久化 collapse/│
                    │   snapshot)       │
                    └───────────────────┘

────────────────────────────────────────────────────────────────────────────

会话级状态持有者与传递：
├─ QueryEngine/headless stream: ContextCollapseSession（state 包含 committed/staged/health/...，generation/activeSpawn 为实例字段）
├─ QueryEngine/ToolUseContext: MicrocompactSession.cachedState（含当前 owner 的 pendingCacheEdits）
├─ API request builder: 显式接收同一 MicrocompactSession，consume/pin/sent 不 fallback legacy
└─ autoCompact.ts: 无模块级状态（consecutiveFailures 由调用方通过 tracking 传入）

────────────────────────────────────────────────────────────────────────────

主要数据流向：
1. microcompactMessages(messages) → (修改 messages 内容) 或 (设置 pendingCacheEdits)
2. applyCollapsesIfNeeded(messages, ...) → (可能启动 spawn) → 返回 projectView(messages)
3. autoCompactIfNeeded(messages, ...) → (可能调用 compactConversation) → 返回 {wasCompacted, compactionResult}
4. tryReactiveCompact(attempt) → (调用 compactConversation) → 返回 outcome
5. compactConversation(messages, ...) → 调用 Claude API → 返回 CompactionResult
```

边界说明：
- **contextCollapse 状态由 QueryEngine/headless owner 持有**：不同会话不共享；实例 generation 防当前 owner 的过期 spawn，fork 恢复用 null sentinel 但新写入保持 fresh session
- **cached MC 是默认禁用的实验脚手架**：仅 first-party `repl_main_thread` 请求具备消费资格；producer/API 使用同一 MicrocompactSession，constructor model 不再是 active state
- **pendingCacheEdits 是当前 owner 待 eligible 请求消费的状态**：非 eligible 请求保留，eligible API 请求在同一 owner 恰好消费一次后清空，空/null 不 fallback legacy
- **压缩不修改原始消息数组的所有权**：仅修改内容或返回新数组
- **compact boundary 由 QueryEngine 处理数组裁剪**：compaction 模块仅生成 boundary marker

### 4.7 关键流程与失败路径

```text
整体压缩策略优先级：microcompact → context collapse → autocompact → reactive compact

────────────────────────────────────────────────────────────────────────────
microcompactMessages() 流程（每轮 query 前调用）
┌───────────────────────────────────────────────────────────────────────────────────────────────┐
│  检查是否已执行过 → 是则跳过 OK                                                               │
│  → clearCompactWarningSuppression()                                                           │
│  → 先尝试 time-based MC：evaluateTimeBasedTrigger()                                           │
│     ├─ gap 超过阈值 → collectCompactableToolIds() → 保留最近 N 个                             │
│     │  → 直接修改其余 message.content 为 "[Old tool result content cleared]"                  │
│     │  → log tengu_time_based_microcompact → resetMicrocompactState() (缓存失效)              │
│     │  → notifyCacheDeletion() → 返回 {messages} OK                                           │
│     └─ gap 未超过阈值 → 继续尝试 cached MC                                                    │
│  → cached MC：检查 feature(CACHED_MICROCOMPACT) && 配置 enabled && 模型支持 && 主 thread      │
│     ├─ 是 → collectCompactableToolIds() → registerToolResult/registerToolMessage              │
│     │  → getToolResultsToDelete() → 创建 pendingCacheEdits → log tengu_cached_microcompact    │
│     │  → suppressCompactWarning() → notifyCacheDeletion() → 返回 {messages, compactionInfo} OK│
│     └─ 否 → 返回 {messages} 未压缩 OK                                                         │
└───────────────────────────────────────────────────────────────────────────────────────────────┘

────────────────────────────────────────────────────────────────────────────
applyCollapsesIfNeeded() 流程（每轮 query 开始调用）
┌────────────────────────────────────────────────────────────────────────────────────────────────────┐
│  检查 isContextCollapseEnabled() && querySource 不在禁用列表（marble_origami/compact/...）         │
│  → 否 → 直接返回 {messages} OK                                                                     │
│  → 是 → projectView(messages) 应用已 committed collapses                                           │
│  → 计算 token ratio = tokens / effectiveContextWindow                                              │
│  → 决策分支：                                                                                      │
│     ├─ ratio < 0.9 → 返回 {messages} OK                                                            │
│     ├─ ratio >= 0.9 但 lastSpawnTokens 后增长 < 5k → 返回 {messages} OK                            │
│     ├─ ratio >= 0.95 且有 activeSpawn → await activeSpawn → projectView() 返回 OK                  │
│     ├─ ratio >= 0.9 且无 activeSpawn → selectCollapseSpan() → startSpawn()                         │
│     │  └─ ratio >= 0.95 → await spawn → projectView() 返回 OK                                      │
│     │  └─ ratio < 0.95 → 立即返回 projectView(messages) OK                                         │
│     └─ (其他情况) → 返回 projectView(messages) OK                                                  │
│                                                                                                    │
│  startSpawn() 内部：                                                                               │
│  ├─ increment generation → set armed=true                                                          │
│  ├─ 异步调用 summarize() (默认 runForkedAgent(marble_origami))                                     │
│  ├─ finally 中检查 currentGeneration === generation → 不同则静默丢弃结果 NG                        │
│  ├─ summary 为空 → 记录 health.totalEmptySpawns/lastError → 不 commit → 丢弃结果 NG                │
│  └─ summary 有效 → commitStaged() → recordCommit() 持久化 → persistSnapshot() → notify listeners OK│
└────────────────────────────────────────────────────────────────────────────────────────────────────┘

────────────────────────────────────────────────────────────────────────────
autoCompactIfNeeded() 流程（每轮 query 结束调用）
┌─────────────────────────────────────────────────────────────────────────────────────────────────────┐
│  shouldAutoCompact() 判断：                                                                         │
│  ├─ 检查 DISABLE_COMPACT/DISABLE_AUTO_COMPACT → 是则返回 false NG                                   │
│  ├─ 检查 querySource 过滤（session_memory/compact/marble_origami）→ 是则返回 false NG               │
│  ├─ 检查 tengu_cobalt_raccoon (reactive-only) → 是则返回 false NG                                   │
│  ├─ 检查 context collapse 启用 → 是则返回 false NG                                                  │
│  ├─ 计算 token count - snipTokensFreed                                                              │
│  └─ 对比阈值（effectiveContextWindow - AUTOCOMPACT_BUFFER_TOKENS） → 返回 boolean                   │
│                                                                                                     │
│  → shouldAutoCompact() 返回 false → 返回 {wasCompacted: false} OK                                   │
│  → 否则：                                                                                           │
│     ├─ 检查 circuit breaker（consecutiveFailures >= 3）→ 是则静默跳过，返回 {wasCompacted: false} NG│
│     ├─ 先尝试 session memory compact（实验性）→ 成功则直接返回 OK                                   │
│     ├─ 调用 compactConversation(..., isAutoCompact=true, ...)                                       │
│     ├─ 成功 → reset consecutiveFailures=0 → 执行 post-compact cleanup OK                            │
│     └─ 失败 → increment consecutiveFailures → 仅记录 log → 返回 {wasCompacted: false} NG            │
└─────────────────────────────────────────────────────────────────────────────────────────────────────┘

────────────────────────────────────────────────────────────────────────────
tryReactiveCompact() / reactiveCompactOnPromptTooLong() 流程（withheld PTL 时）
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│  tryReactiveCompact(attempt):                                                                    │
│  ├─ 检查 attempt.hasAttempted → 是则返回 null NG                                                 │
│  ├─ 检查 attempt.aborted → 是则返回 null NG                                                      │
│  ├─ 检查 querySource 过滤 → 是则返回 null NG                                                     │
│  ├─ 执行 preCompact hooks → dependencies.onSuccess() 注册 (成功后调用)                           │
│  ├─ 调用 reactiveCompactOnPromptTooLong()                                                        │
│  ├─ 成功 → dependencies.onSuccess() 调用 → setLastSummarizedMessageId()                          │
│  │    → runPostCompactCleanup() → suppressCompactWarning() OK                                    │
│  ├─ 合并 hook userDisplayMessage → 返回 outcome OK                                               │
│  └─ 失败 → 返回 outcome (reason 见下) NG                                                         │
│                                                                                                  │
│  reactiveCompactOnPromptTooLong(messages, ...):                                                  │
│  ├─ 检查 signal.aborted → 是则返回 {ok: false, reason: 'aborted'} NG                             │
│  ├─ 检查 groupMessagesByApiRound(messages).length >= 2                                           │
│  │    → 否则返回 {ok: false, reason: 'too_few_groups'} NG                                        │
│  ├─ media size error → 检查 containsStrippableMedia()                                            │
│  │    → 否则返回 {ok: false, reason: 'media_unstrippable'} NG                                    │
│  ├─ stripImagesFromMessages() (user 消息中的 image 替换为 "[image]")                             │
│  ├─ 调用 compactConversation(..., skipPreCompactHooks=true)                                      │
│  ├─ 捕获 PTL 错误 → 返回 {ok: false, reason: 'exhausted'} NG                                     │
│  ├─ 捕获其他错误 → 返回 {ok: false, reason: 'error'} NG                                          │
│  └─ 成功 → 返回 {ok: true, result} OK                                                            │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘

────────────────────────────────────────────────────────────────────────────
compactConversation() 内部核心流程
┌───────────────────────────────────────────────────────────────────────────────────────────────────────────┐
│  (非 skipPreCompactHooks 时) 执行 preCompact hooks                                                        │
│  → stripImagesFromMessages() / stripReinjectedAttachments()                                               │
│  → streamCompactSummary(): 优先尝试 cached prefix 共享 (runForkedAgent) → 失败则 fallback 到直接 streaming│
│  └─ PTL 时 truncateHeadForPTLRetry() → 最多 3 次 (MAX_PTL_RETRIES)                                        │
│  → 清空 readFileState / loadedNestedMemoryPaths                                                           │
│  → 并行重建附件：最近文件、plan、invoked skills、工具 delta、agent 状态（受预算限制）                     │
│  → 执行 sessionStart hooks                                                                                │
│  → 标记 post-compaction (notifyCompaction/markPostCompaction)                                             │
│  → 写入 KAIROS transcript segment (如果启用)                                                              │
│  → 执行 postCompact hooks                                                                                 │
│  → 返回 CompactionResult OK                                                                               │
│                                                                                                           │
│  失败路径：                                                                                               │
│  ├─ 用户 abort → 检查 signal.aborted → 抛出 APIUserAbortError NG                                          │
│  ├─ 压缩 API PTL → truncateHeadForPTLRetry() → 最多 3 次 → 超过则抛出 ERROR_MESSAGE_PROMPT_TOO_LONG NG    │
│  ├─ 压缩 API 其他错误 → 直接抛出 → 若启用 tengu_compact_streaming_retry 则最多 2 次 NG                    │
│  └─ (其他错误) → 直接抛出 NG                                                                              │
└───────────────────────────────────────────────────────────────────────────────────────────────────────────┘

────────────────────────────────────────────────────────────────────────────
recoverFromOverflow() 流程（真正 PTL 时）
┌──────────────────────────────────────────────────────────────────────────────┐
│  检查 isContextCollapseEnabled() && querySource 不在禁用列表                 │
│  → 否 → 返回 {messages, committed: 0} OK                                     │
│  → 是 → 对所有 staged collapse 执行 commitStaged() (同步内存状态，异步持久化)│
│  → 返回 {messages: projectView(messages), committed: N} OK                   │
└──────────────────────────────────────────────────────────────────────────────┘
```

禁用路径总结：
| 禁用机制 | 触发位置 | 行为 | 证据 |
|---------|---------|------|------|
| feature gates (构建时) | 各处 feature(CACHED_MICROCOMPACT)/feature(CONTEXT_COLLAPSE)/feature(REACTIVE_COMPACT) 检查 | 对应代码被 DCE，功能不可用 | 见 2.3 节 |
| runtime gates | shouldAutoCompact()/isReactiveCompactEnabled()/isContextCollapseEnabled() | 功能被禁用，静默跳过 | 见 2.3 节 |
| 环境变量 | DISABLE_COMPACT/DISABLE_AUTO_COMPACT/CLAUDE_CONTEXT_COLLAPSE/CLAUDE_REACTIVE_COMPACT | 对应功能被禁用 | 见 2.3 节 |
| 用户配置 | autoCompactEnabled (全局配置) | autocompact 被禁用 | 见 2.3 节 |
| querySource 过滤 | applyCollapsesIfNeeded()/shouldAutoCompact()/tryReactiveCompact() | 特定来源（marble_origami/compact/session_memory/...）禁用对应功能 | 见各模块设计卡 |
| circuit breaker | autoCompactIfNeeded() 检查 consecutiveFailures >= 3 | 静默跳过 autocompact，直到成功重置计数 | 见 4.2.2 模块设计卡 |
| cached MC 非主线程检查 | cachedMicrocompactPath() | 非主线程调用被禁用 | 见 4.2.2 模块设计卡 |

### 4.8 核心对象生命周期

| 对象/资源 | 所有者 | 创建与初始化 | 共享/隔离 | 持久化 | 重置/失效 | 取消与清理 |
|---|---|---|---|---|---|---|
| `ContextCollapseSession.state` | 当前 QueryEngine；headless stream 在多次 `ask(...)` 间复用同一 owner | 构造 QueryEngine 时新建或使用注入 session；restore 只在没有注入 owner 时执行 | 每个 engine/stream 隔离；无注入的 legacy API 才委托单一 `getLegacySession()` | commits/staged snapshot 持久化到 session storage；普通 resume 按 session 过滤，fork 以 `sessionId:null` 继承单一源 transcript | `session.reset()` 清 state；cleanup 重置传入 owner；注入 owner 时不得 replay restore | post-compact cleanup 通过 ToolUseContext 定位同一 owner；`ask(...)` 在 finally 回传实际 owner，后续轮次不重建、不倒退 |
| `ContextCollapseSession.generation` (实例计数器) | 当前 `ContextCollapseSession` | 实例构造时为 0 | 每 owner 隔离，不是进程全局 | 不持久化 | `session.reset()` 对当前实例 increment | `startSpawn()` 捕获实例内 currentGeneration；reset/新 spawn 后旧 generation 不得提交，防止当前 owner 接收过期结果 |
| `ContextCollapseSession.activeSpawn` (实例 Promise) | 当前 `ContextCollapseSession` | 当前实例 `startSpawn()` 设置，完成后仅当仍是同一 Promise 才清 undefined | 每 owner 隔离；>=95% 时可 await 当前 owner 的 spawn | 不持久化 | 当前实例 reset 时清 undefined | 无底层 summarize 取消保证；以 generation 和 Promise 身份忽略过期完成，不能清其他 session 的 spawn |
| `MicrocompactSession.cachedState` | 当前 QueryEngine/ToolUseContext；API request builder 显式接收同一 session | 构造 `MicrocompactSession` 时创建 `CachedMicrocompactState`：registeredTools/toolOrder/deletedRefs/pinnedEdits/pendingCacheEdits | 每 owner 隔离；无注入调用方才走 legacy delegate；动态 model/gate 每次调用读取 | 不持久化 | `session.reset()`/time-based MC 清当前 cachedState | producer、consume/pin 和 sent-marker 必须使用同一 owner；注入 owner 的空/null 结果不得 fallback 到 legacy |
| `MicrocompactSession.cachedState.pendingCacheEdits` | 当前 `MicrocompactSession` | 当前 owner 的 cached MC 路径设置 | 单 owner 保留到下一个 eligible 请求；非 eligible 请求不消费 | 不持久化；headless 支持前需另设 owner 持久化契约 | 仅完整 gate 下 API 在同一 owner `consumePendingCacheEdits()` 后清空；reset 清空 | 成功流在同一 owner pin/mark sent；禁止从注入 owner 断链到 module legacy state |
| `consecutiveFailures` (circuit breaker) | 调用方 (query.ts) tracking 参数 | 每次 autocompact 失败递增，成功重置为 0 | 单次 query 调用隔离（由调用方 tracking 持有） | 不持久化 | autocompact 成功后重置为 0；无时间衰减重置 | 无（无取消机制，circuit breaker 仅静默跳过） |
| `CompactionResult` (返回值) | compactConversation()/autoCompactIfNeeded() 等 | 压缩成功时创建 | 单次调用隔离 | 不持久化（仅返回给调用方） | 调用方处理后 GC | 无（无取消机制） |
| `staged collapse` (在途) | 当前 `ContextCollapseSession.state.staged` | 当前 owner 的 `startSpawn()` 完成后添加 | 每 owner 隔离 | 持久化到 session storage (snapshot) | 当前 owner `commitStaged()` 移到 committed；reset 清空 | generation 过期则不在该 owner commit；headless 多轮复用 owner，不重放旧 snapshot |
| `committed collapse` | 当前 `ContextCollapseSession.state.committed` | 当前 owner `commitStaged()` 创建并添加 | 每 owner 隔离；`/context` 有注入 owner 时投影该 owner，无 owner 才读取 legacy | 持久化到 session storage (commit entries) | 当前 owner reset 清空 | projection/restore/reset 不得跨 owner；fork 新写入保留 fresh session ID |
| `signal.aborted` (用户取消) | 调用方传入 | 调用方创建 AbortController，传入 signal | 单次调用隔离 | 不持久化 | 调用方 controller.abort() 设置 | 压缩函数检查 signal.aborted，抛出 APIUserAbortError；不计入 autocompact consecutiveFailures |

生命周期证据：
- `src/services/contextCollapse/index.ts`: `ContextCollapseSession` 持有 `state`、实例 `generation` 和实例 `activeSpawn`；`reset()` 只操作当前实例
- `src/QueryEngine.ts`、`src/cli/print.ts`: restore 注入实际 QueryEngine owner；headless 多轮传递/回传同一 session；fork `sessionId:null` 避免 fresh-session 过滤源 transcript
- `src/services/contextCollapse/persist.ts`: `restoreStateFromEntries(session.state, commits, snapshot, options)` 重建传入 owner
- `src/services/compact/microCompact.ts`: `MicrocompactSession` 持有 `cachedState`；每次调用读取当前 model/runtime gate，constructor `_model` 仅兼容
- `src/query.ts`、`src/services/api/claude.ts`: API consume/pin/sent 显式使用注入 owner，空/null 不 fallback legacy
- `src/services/compact/autoCompact.ts`: `consecutiveFailures` 由调用方通过 tracking 参数传入，非模块级状态
- `src/services/compact/reactiveCompact.ts`: 检查 signal.aborted，返回 reason='aborted'

## 5. 失败语义与工程取舍

| 触发条件 | 检测位置 | 消息/异常如何传播 | 是否重试及上限 | 状态与资源清理 | 调用方可见结果 |
|---|---|---|---|---|---|
| 压缩API prompt too long | compact.ts streamCompactSummary循环 | 捕获，内部truncate重试 | 最多3次 (MAX_PTL_RETRIES) | 无特殊清理，重试时用truncated messages | 3次后抛出ERROR_MESSAGE_PROMPT_TOO_LONG |
| 压缩API其他错误 | compact.ts streamCompactSummary | 直接抛出 | 若启用tengu_compact_streaming_retry，最多2次 | 无 | 抛出异常；autocompact会记录consecutiveFailure |
| 用户abort压缩 | compact.ts检查signal.aborted | 抛出APIUserAbortError | 否 | 无 | 异常向上传播；autocompact不计入consecutiveFailure |
| summarizer返回空摘要 | contextCollapse index.ts startSpawn | 内部记录health.totalEmptySpawns/lastError | 否 | 不commit，丢弃结果 | projectView()不包含该collapse，无可见变化 |
| context collapse spawn generation过期 | 当前 ContextCollapseSession 实例在 startSpawn finally 检查捕获的 currentGeneration === 实例 generation | 静默丢弃该 owner 的过期结果 | 否 | 当前实例 activeSpawn 按 Promise 身份清理，不影响其他 owner | 无可见变化 |
| reactive compact media_unstrippable | reactiveCompact.ts检查containsStrippableMedia | 返回outcome.ok=false, reason=media_unstrippable | 否 | 无 | 调用方继续处理withheld错误 |
| reactive compact too_few_groups | reactiveCompact.ts检查groupMessagesByApiRound(messages).length>=2 | 返回outcome.ok=false, reason=too_few_groups | 否 | 无 | 调用方继续处理withheld错误 |
| reactive compact exhausted | reactiveCompact.ts捕获compact的PTL错误 | 返回outcome.ok=false, reason=exhausted | 否 | 无 | 调用方继续处理withheld错误 |
| autocompact circuit breaker触发 | autoCompact.ts检查consecutiveFailures>=3 | 静默跳过 | 否（直到成功重置计数） | 无 | 返回wasCompacted=false，不尝试 |

### 工程取舍

| 取舍 | 当前选择 | 代价 | 收益 |
|---|---|---|---|---|
| context collapse状态位置 | QueryEngine 持有的 `ContextCollapseSession`；headless 多轮复用，legacy fallback 委托同一 legacy owner | 必须沿 QueryEngine/ToolUseContext/print stream 传递并在 finally 回传；fork restore 需要显式 null sentinel | restore/reset/projection 操作同一 owner，多会话隔离且不会在后续轮次重放 snapshot |
| cached MC状态位置 | `MicrocompactSession.cachedState`，API producer/consumer/sent marker 显式注入同一 owner | 需要贯通 QueryEngine/ToolUseContext/query.ts/API options；每次读取当前 model/gate | 消除 legacy 双状态，空/null 不误回退，缓存删除与 sent 标记可追踪到同一会话 |
| post-compact附件预算限制 | POST_COMPACT_MAX_FILES_TO_RESTORE=5, POST_COMPACT_TOKEN_BUDGET=50,000, POST_COMPACT_MAX_TOKENS_PER_FILE=5,000, POST_COMPACT_MAX_TOKENS_PER_SKILL=5,000, POST_COMPACT_SKILLS_TOKEN_BUDGET=25,000 | 可能丢失一些有用上下文 | 避免压缩后立即再次触发压缩 |
| autocompact阈值 | effectiveContextWindow - 13,000 (AUTOCOMPACT_BUFFER_TOKENS) | 可能过早压缩，或太接近边界 | 预留buffer给system prompt/tools/user context，避免压缩后立即溢出 |
| reactive-only模式 | tengu_cobalt_raccoon gate禁用proactive autocompact | 用户可能更早遇到PTL | 减少不必要的压缩延迟，依赖reactive恢复 |
| time-based MC gap阈值 | 可配置，默认一段时间 | 时间gap不一定表示缓存过期 | 避免长时间会话后发送大量旧工具结果 |

## 6. 现状验收标准

1. **给定**对话历史token超过effectiveContextWindow - 13,000，**当**调用autoCompactIfNeeded()，**必须**触发compactConversation()，**并且**返回的CompactionResult包含boundaryMarker和summaryMessages，**不得**在无失败时连续3次以上跳过（circuit breaker）
2. **给定**对话历史token≥90% context window，**当**调用applyCollapsesIfNeeded()，**必须**启动后台summarizer spawn，**并且**在token≥95%时await其完成，**不得**在querySource=marble_origami时执行
3. **给定**有staged collapse，**当**调用recoverFromOverflow()，**必须**commit所有staged collapses，**并且**返回projectView()后的messages
4. **给定**对话包含tool_use→tool_result对，**当**调用selectCollapseSpan()，**必须**不切断该配对，**并且**至少保留最后5条消息
5. **给定**返回了assistant error message="Prompt is too long"，**当**调用isWithheldPromptTooLong(message)，**必须**返回true，**并且**tryReactiveCompact()尝试strip images和压缩
6. **给定**上次assistant message时间gap超过阈值，**当**调用microcompactMessages()，**必须**执行time-based MC清空旧工具结果，**并且**resetMicrocompactState()
7. **给定**partialCompactConversation(direction='from')，**当**生成结果，**必须**annotateBoundaryWithPreservedSegment()，anchorUuid为boundary的uuid

## 7. 代码与测试证据

### 核心模块（27个文件）
| 设计陈述 | 源码证据 | 测试场景与不变量 | 证据边界 |
|---|---|---|---|---|
| compactConversation主流程 | src/services/compact/compact.ts:387-769 | tests/reactiveCompact.test.ts:66-131 (reactiveCompactOnPromptTooLong路径) | 不包含prompt cache sharing的fallback测试 |
| stripImagesFromMessages处理user/tool_result中的图片 | src/services/compact/compact.ts:145-209 | 无直接测试 | 无 |
| PTL重试循环truncate最旧API-round groups | src/services/compact/compact.ts:243-291, 457-498 | 无直接测试 | 仅验证truncate逻辑，未验证端到端重试 |
| post-compact附件重建 | src/services/compact/compact.ts:526-602 | 无直接测试 | 不包含skill truncation的端到端验证 |
| partialCompact支持前缀/后缀保留 | src/services/compact/compact.ts:779-1132 | 无直接测试 | 不包含preserved segment UUID链验证 |
| autocompact阈值计算与circuit breaker | src/services/compact/autoCompact.ts:72-91, 260-265 | 无直接测试 | 不包含tracking state的集成测试 |
| shouldAutoCompact多条件过滤 | src/services/compact/autoCompact.ts:160-238 | 无直接测试 | 不包含query-source=marble_origami的集成测试 |
| microcompact 两条路径选择 | src/services/compact/microCompact.ts:257-296 | tests/microcompactRecovery.test.ts 覆盖 cached MC 的动态 model/runtime gate；不覆盖 time-based 分支 | cachedMicrocompact 决策模块被 mock；无真实 API live |
| time-based MC条件与内容清空 | src/services/compact/microCompact.ts:426-533 | 无直接测试 | 不包含实际timestamp gap测试 |
| cached MC 注册、pending 保留/消费与删除决策 | src/services/compact/microCompact.ts:308-404；src/services/api/claude.ts | tests/microcompactRecovery.test.ts 覆盖 pending 在非 eligible 来源保留、eligible 请求发送 cache_edits、同 owner pin/sent | cachedMicrocompact.js 被 mock，不证明真实注册/删除决策；本地 SSE/fetchOverride，不是真实 API |
| reactiveCompact错误检测与恢复映射 | src/services/compact/reactiveCompact.ts:68-186 | tests/reactiveCompact.test.ts:49-168 (isWithheld检测、media stripping、outcome映射) | 不包含与query.ts withheld分支的集成测试 |
| applyCollapsesIfNeeded 90%/95%阈值行为 | src/services/contextCollapse/index.ts:284-317 | tests/contextCollapse.test.ts:38-91 (blocking/non-blocking行为) | 不包含真实API summarization |
| startSpawn generation防过期 | src/services/contextCollapse/index.ts:228-282 | tests/contextCollapse.test.ts:38-91 (generation计数器未直接验证) | 不包含并发reset测试 |
| commitStaged同步内存+异步持久化 | src/services/contextCollapse/index.ts:187-226 | tests/contextCollapse.test.ts:120-168 (持久化+恢复) | 不包含持久化失败的降级处理 |
| projectView应用committed collapses | src/services/contextCollapse/operations.ts:11-29 | tests/contextCollapse.test.ts:120-168 (恢复后projection) | 不包含summary message已存在时的幂等性 |
| selectCollapseSpan不切断tool-use/result | src/services/contextCollapse/operations.ts:44-61 | tests/contextCollapse.test.ts:170-185 (tool-use/result配对边界) | 不包含多对嵌套场景 |
| restoreFromEntries重建状态 | src/services/contextCollapse/persist.ts:12-44 | tests/contextCollapse.test.ts:120-168 (恢复路径) | 不包含部分entries损坏场景 |
| collapseStore状态结构 | src/services/contextCollapse/store.ts:36-90 | tests/contextCollapse.test.ts:38-91 (stats验证) | 无 |
| cachedMicrocompact 工具注册/删除 | src/services/compact/cachedMicrocompact.ts | tests/microcompactRecovery.test.ts 仅以 mock 模块驱动 owner/API 边界 | 真实工具注册与删除算法仍无直接测试；不得把 mocked recovery 当成该模块的行为证明 |
| cachedMCConfig配置获取 | src/services/compact/cachedMCConfig.ts | 无直接测试 | 不包含GrowthBook集成 |
| timeBasedMCConfig配置获取 | src/services/compact/timeBasedMCConfig.ts | 无直接测试 | 不包含GrowthBook集成 |
| sessionMemoryCompact路径 | src/services/compact/sessionMemoryCompact.ts | 无直接测试 | 不包含端到端session memory集成 |
| prompt构建 | src/services/compact/prompt.ts | 无直接测试 | 不包含摘要质量验证 |
| grouping API-round分组 | src/services/compact/grouping.ts | 无直接测试 | 不包含边界case验证 |
| compactWarningState警告抑制 | src/services/compact/compactWarningState.ts | 无直接测试 | 不包含UI集成 |
| postCompactCleanup清理 | src/services/compact/postCompactCleanup.ts | 无直接测试 | 不包含清理后的状态验证 |

### 测试场景
| 测试文件 | 测试场景 | 证明的不变量 |
|---|---|---|---|
| tests/contextCollapse.test.ts:38-91 | commit summary above blocking threshold, idempotent | collapseStore.collapsedSpans计数正确；summarize仅调用1次；recordCommit/recordSnapshot被调用 |
| tests/contextCollapse.test.ts:66-91 | non-blocking spawn at 90%, project after completion | 初始调用返回原长度；summary完成后第二次调用返回压缩后长度 |
| tests/contextCollapse.test.ts:93-105 | track empty summaries without committing placeholder | totalEmptySpawns增加；collapsedSpans不变；lastError记录"empty summary" |
| tests/contextCollapse.test.ts:107-118 | withhold prompt-too-long only outside summarizer itself | isWithheldPromptTooLong对marble_origami源返回false |
| tests/contextCollapse.test.ts:120-168 | restore commits and drain staged snapshot on overflow | restoreFromEntries正确重建状态；recoverFromOverflow commit staged；projectView正确应用 |
| tests/contextCollapse.test.ts:170-185 | not split tool-use/result at span boundary | selectCollapseSpan选择的边界不在tool-use/result之间 |
| tests/contextCollapse.test.ts:187-194 | notify subscribers and reset all state | subscribe监听到通知；reset后stats归零 |
| tests/reactiveCompact.test.ts:49-61 | detect PTL and media-size errors with runtime kill switch | isWithheldPromptTooLong/isWithheldMediaSizeError正确检测；CLAUDE_REACTIVE_COMPACT=0禁用 |
| tests/reactiveCompact.test.ts:66-87 | strip media and call shared compactor without duplicate PreCompact | reactiveCompactOnPromptTooLong正确strip media；调用compact时skipPreCompactHooks=true |
| tests/reactiveCompact.test.ts:89-108 | map too-few-groups/abort/exhausted outcomes | outcome reason正确映射 |
| tests/reactiveCompact.test.ts:133-168 | merge hook messages and perform success cleanup once | tryReactiveCompact合并hook userDisplayMessage；仅调用1次onSuccess；hasAttempted=true时不重试 |

### 证据边界
- 所有测试均使用mock依赖（summarize/recordCommit/recordSnapshot/compact等），无真实API调用
- 无长会话压力测试
- 已有 `compactionSessionIsolation.test.ts` 覆盖 per-engine owner 隔离、restore/reset 和注入 owner 不复用旧状态；`contextCollapsePrintRestore.test.ts` 覆盖多轮复用及双 fork 真实 constructor 路径。未做真实模型并发/多 agent live
- 无持久化损坏恢复测试
- 无真实模型 API 端到端测试；microcompactRecovery 只通过本地 SSE/fetchOverride 验证同一 API owner 和动态 model/gate
- **阈值硬编码**：90%/95% context collapse阈值、13,000 autocompact buffer均为硬编码，无配置选项（设计注意，非文档缺失）
- **剩余多会话边界**：生产 owner 已改为 ContextCollapseSession/MicrocompactSession；仍需保持 legacy delegate 仅在未注入时使用，不能以兼容路径重新引入跨会话共享

## 8. 文件覆盖与相关子系统

[Coverage](../../architecture/coverage/context-compaction.yaml)

### Coverage分组概览

| 分组 | 主拥有职责 | 相关测试或共享证据 | 不拥有的相邻文件 |
|---|---|---|---|
| compact-core | compactConversation/partialCompactConversation/streamCompactSummary/prompt构建/附件重建 | tests/reactiveCompact.test.ts (间接使用) | src/query.ts (由query-core拥有) |
| auto-compact | shouldAutoCompact/autoCompactIfNeeded/阈值计算/circuit breaker | 无直接测试 | src/QueryEngine.ts (由query-core拥有) |
| micro-compact | microcompactMessages/cachedMicrocompact/timeBasedMC/工具注册与删除 | 无直接测试 | src/utils/tokens.ts (通用token统计) |
| reactive-compact | reactiveCompactOnPromptTooLong/tryReactiveCompact/错误检测 | tests/reactiveCompact.test.ts | src/query.ts的withheld分支 (由query-core拥有) |
| context-collapse | applyCollapsesIfNeeded/recoverFromOverflow/project/commit/store/persist | tests/contextCollapse.test.ts | src/utils/sessionStorage.ts (通用持久化) |
| session-memory-compact | trySessionMemoryCompaction | 无直接测试 | src/services/SessionMemory/ (由其他spec拥有) |
| compact-test | 压缩相关专门测试 | tests/contextCollapse.test.ts, tests/reactiveCompact.test.ts | 其他测试文件 |

### 相关子系统
- **query-core spec**: 压缩入口调用、compact boundary处理、withheld错误恢复
- **sdk-query-sessions spec**: 持久化、恢复时UUID链重建
- **[Telemetry](2026-11-12-telemetry-design.md)**: 压缩事件记录
- **cachedMCState 与 cache_edits API**: 缓存删除通知

## 9. 改进建议

| 优先级 | 触发场景与证据 | 建议方向 | 回归风险 | 验收方式 | 工作量 | 置信度 |
|---|---|---|---|---|---|---|
| P1 | STATUS 记录正常 `startSpawn` 未先写入 `collapseStore.staged`、默认 summarizer 重复提供 archive、reset-during-persistence 缺少回归；第 4/7 章已有对应状态边界 | 关闭正常执行的 staged 生命周期，去除重复 archive 输入，并定义持久化期间 reset 的完成条件 | 高：影响 prompt-too-long 恢复、摘要内容和跨会话状态 | 覆盖同次运行 overflow、恢复后 overflow、reset 与持久化交错；每类运行必须恰好使用一份 archive，且不能提交 reset 前状态 | M | 待运行验证 |
| P1（原始建议已实施） | 原始设计使用进程全局 collapse 状态；当前已由 QueryEngine 的 ContextCollapseSession 持有，generation/activeSpawn 均为实例字段 | 保持 restore/reset/projection/headless 多轮使用同一 owner；fork 保留 `sessionId:null` sentinel，不回退 singleton | 中-高：owner 传递遗漏会重新造成状态断链 | `compactionSessionIsolation.test.ts` 与 `contextCollapsePrintRestore.test.ts` 已覆盖 owner 隔离、多轮和 fork；真实模型 live 另行验收 | M | 本地回归已执行 |
| P1（原始建议已实施；07 补充完整 gate） | 原始设计使用进程全局 cached MC 状态；当前由 MicrocompactSession.cachedState 持有，API 显式使用同一 owner | 保持 consume/pin/sent 同 owner、空/null 不 fallback legacy、每次读取当前 model/gate；pending/pinned 消费必须与请求体共用完整 provider/querySource gate | 中：API 或 query 漏传 owner 会重新断链；非 eligible 请求提前消费会丢 edit | `microcompactRecovery.test.ts` 在 feature-enabled profile 验证本地 SSE/cache_edits、动态 gate 和 ineligible 保留；默认 profile 明示 skip，CI 以独立 `--feature=CACHED_MICROCOMPACT` step 实际执行 | M | 本地离线回归已执行 |
| P1 | autocompact circuit breaker仅在连续失败时触发，无reset机制除了成功；src/services/compact/autoCompact.ts:260-265, 341-349 | 增加时间衰减：若最后一次失败很久以前，允许重试；或在用户手动压缩成功后重置 | 低：仅修改计数逻辑 | 测试circuit breaker在时间窗口后或手动压缩后重置 | S | 已证实（代码逻辑） |
| P1 | reactive compact仅strip images，不尝试其他渐进式策略（如先strip tool results、先snip等）；src/services/compact/reactiveCompact.ts:157-170 | 构建渐进式恢复阶梯：先strip media → 再strip旧tool results → 再snip → 最后full compact | 中：需协调多种策略，避免无限循环 | 测试不同PTL场景下各策略依次尝试 | M | 已证实（当前代码路径简单） |
| P1 | time-based MC直接修改message content为静态字符串，与cached MC路径不一致；src/services/compact/microCompact.ts:479-496 | time-based MC也使用cache_edits API（若模型支持），或保持统一content-clear但不reset cachedMCState | 低-中：需区分是否仍有有效缓存 | 测试time-based MC在长gap后执行，但缓存仍有效时的行为 | S | 已证实（代码差异明显） |
| P2 | autocompact threshold为固定13k buffer，未考虑模型实际context window大小；src/services/compact/autoCompact.ts:72-77 | 按比例而非固定token，如effectiveWindow的90-92% | 低：仅修改阈值计算 | 测试不同模型context window下阈值合理 | S | 已证实（代码逻辑） |
| P2 | post-compact附件选择策略简单（最近读取），未考虑相关性；src/services/compact/compact.ts:1422-1471 | 使用最近摘要中的file path/skill name来优先恢复相关附件 | 中：需解析摘要内容，可能不稳定 | 测试优先恢复摘要中提到的文件/技能的会话 | M | 设计推断 |
| P2 | compact失败错误信息不友好，尤其是PTL重试耗尽；src/services/compact/compact.ts:293-295 | 提供更具体的错误，说明尝试了什么、为什么失败、用户可做什么（如手动更早压缩） | 低：仅修改错误消息 | 验证错误消息包含足够上下文 | S | 已证实（当前消息简单） |
| P3 | 7种压缩机制的决策日志对用户不透明，调试困难；各模块分散记录 | 提供统一的压缩决策追踪，可选地暴露给SDK/UI | 低：仅新增追踪逻辑，默认关闭 | 验证启用决策追踪时，有足够详细的日志 | S | 设计推断 |

## 10. PR #20 恢复整改实录：B1-context-compaction-04/05/06（2026-11-30）

### 10.1 实际决策、owner 与失败路径

| 决策 | 实际契约 | owner / 失败路径 | 证据 |
|---|---|---|---|
| Collapse restore/reset 同 owner | `QueryEngine` 构造后恢复自己的 `ContextCollapseSession`；auto/manual/reactive cleanup 传播 `ToolUseContext` 并重置传入 owner，缺省才走 legacy | 恢复 commits/staged/nextId/session filtering；不得恢复进空 per-engine owner 而 stats/reset 操作另一 global | `src/QueryEngine.ts`、`postCompactCleanup.ts`；提交 `d397cae` |
| Legacy API view 同 owner | `/context` 两个只读 projection caller 使用 `projectLegacyView`，restore/stats/projection 都委托 `getLegacySession()` | 禁止 projection 回退旧 `collapseStore`；legacy REPL 行为保持 | 提交 `22bdcb7`；`toApiView` restored-commit 回归 |
| Headless 多轮复用 | `ask(...)` 接收可选 owner/setter，`finally`（含异常）回传 engine owner；`runHeadlessStreaming` 保存并复用同一对象 | 注入 owner 时不得 replay restore snapshot；后续 prompt 不得重建 owner、倒退 nextId/armed | `tests/contextCollapsePrintRestore.test.ts` 两 prompt 对象身份测试 |
| Fork 三态 sentinel | `contextCollapseRestore.sessionId?: string \| null`：`null` 表示单一源 transcript 不过滤，`undefined` 表示当前 session 默认过滤，string 表示显式过滤 | fork 只把 restore filter 设为 `null`；bootstrap/write session 仍是 fresh ID。禁止用 `undefined`，否则 constructor `?? getSessionId()` 又过滤掉源 commit/snapshot | 提交 `a9a0846`；continue/resume 两分支真实 QueryEngine constructor 测试 |
| Microcompact 同 owner + 动态 gate | 每次 `microcompactMessages` 读取当前 `mainLoopModel`、runtime enabled 和 model support；API consume/pin/sent 显式使用注入 `MicrocompactSession`，空/null 结果也不回退 legacy | constructor model 参数仅为兼容，不再是 active state；producer/consumer/sent marker 不得跨 owner；无注入调用方才使用 legacy delegate | 提交 `c939bb3`；本地 SSE outgoing `cache_edits` 回归 |
| Profile-aware 测试 | 默认 compile-time profile 下 cached-MC 用例显式 `test.skip([requires --feature=CACHED_MICROCOMPACT])`；feature-enabled profile 执行原断言；CI 在 Test 后增加独立 recovery step | 不把 compile-out 当成行为通过，不修改生产 gate 或默认 `EXTERNAL_FEATURES`；07 前该文件在每次默认 CI 中全部 skip，现由 `bun --feature=CACHED_MICROCOMPACT test tests/microcompactRecovery.test.ts --timeout 20000` 补足 | 提交 `de107a0`；本轮 CI step 与本地 feature-enabled RED/GREEN |

### 10.2 实际 RED → GREEN

Collapse 初始 RED 使用 bare Bun 得到 11 pass / 3 fail：restore 后 engine committed list 为空、supplied owner 未 reset、legacy owner API 缺失。bare Bun 不启用 `CONTEXT_COLLAPSE`，所以最终 GREEN 使用仓库 runner，而不是削弱 gate。后续真实 RED 包括：legacy projection 返回 6 而非 5 messages；两 prompt 测试 0 pass / 3 fail（第二轮 owner/nextId 倒退）；fork 经真实 constructor 测试 1 pass / 2 fail（`undefined` 被回填 fresh session filter）。

最终 collapse GREEN：

```bash
bun run --cwd /tmp/flash-restore-pr20.bMLYuP test tests/compactionSessionIsolation.test.ts tests/contextCollapse.test.ts tests/contextCollapsePrintRestore.test.ts --timeout 25000
```

退出 0，7 + 9 + 3 = 19 pass。扩展 context/recovery/reactive/ctxViz 命令退出 0，7 + 9 + 3 + 9 + 10 + 5 + 4 = 47 pass；`bun run --cwd /tmp/flash-restore-pr20.bMLYuP typecheck` 退出 0。Task 1 全部 review 修复后的完整 `bun run --cwd /tmp/flash-restore-pr20.bMLYuP test` 退出 0且无 `Failed test files`；最后 fork sentinel follow-up 重跑 19-pass focused/typecheck/diff，未另称再次运行全套。

Microcompact 生产 RED：

```bash
bun --feature=CACHED_MICROCOMPACT test /tmp/flash-restore-pr20.bMLYuP/tests/microcompactRecovery.test.ts --timeout 20000
```

退出 1，0 pass / 2 fail：runtime-off/model-b 仍走旧路径，真实本地 SSE request body 缺少 `cache_edits`。修复后同一命令退出 0，2 pass / 7 assertions；focused session/context 组合 34 pass / 0 fail。Profile follow-up 实测：默认 `bun run --cwd /tmp/flash-restore-pr20.bMLYuP test tests/microcompactRecovery.test.ts --timeout=20000` 退出 0、0 pass / 2 skip / 0 fail；`bun run --cwd /tmp/flash-restore-pr20.bMLYuP test tests/microcompactRecovery.test.ts --feature=CACHED_MICROCOMPACT --timeout=20000` 退出 0、2 pass / 0 fail。默认完整 suite 在 follow-up 退出 0；feature-enabled 完整 suite 在 `c939bb3` 退出 0。

**证据边界**：本地 owner/print/constructor 测试和 offline `fetchOverride` + 本地 SSE/VCR pass-through；未调用真实模型、真实 prompt-overflow、fallback 或远程 API live。Finding 在合并前保持 in-review，不标 verified。

## 11. PR #22 深度审计整改：B1-context-compaction-07/08（2026-12-02）

### 11.1 三层证据与决策

共同证据边界：官方 [Context window](https://code.claude.com/docs/en/context-window.md) 描述 compaction、内容保留和 `/context` 的实时用量视图，但不公开 `cache_edits`/`cache_reference` wire contract。上游 2.1.212 strings 显示 `context-hint-2026-04-09`，其 `keepRecent` 路径通过 `[Old tool result content cleared]` 实际清理旧工具结果；这才是可核对的 upstream microcompact 机制。`Qe("tengu_compact_cache_prefix",!0)` 与 `tengu_compact_cache_sharing_success` 则位于 compact-summary cache sharing。external-stubs 没有 cache-editing 或 `/context` owner 的私有协议契约，本仓库测试只提供离线实现证据。

| Finding / 决策 | 实际契约 | 三层证据与仓库验证 |
|---|---|---|
| B1-context-compaction-07：完整 gate 对齐消费 | 在原 upfront 位置先计算一次 `useCachedMC = cachedMCEnabled && firstParty && repl_main_thread`，再以同一个值 gate pending 消费、pinned 选择和 `addCacheBreakpoints`；`paramsFromContext` 不再另算谓词。非 eligible 来源不消费/清空 pending；`paramsFromContext` 虽被 logging/retry 多次调用，pending 仍在原位置恰好消费一次 | 官方文档无 cache-edit 契约；上游 2.1.212 的 context-hint/keepRecent 是 content-clear，不支持 flash 自造 cache_edits 的合法性；仓库 `claude.ts` + `microcompactRecovery.test.ts` 以 SDK source、Foundry source、eligible first-party main-thread 顺序验证 |
| B1-context-compaction-08：`/context` 使用调用方 owner | `collectContextData` 接收可选 collapse/microcompact owner；有 collapse owner 时 `projectView(apiView, owner.state)`，否则 `projectLegacyView`；有 microcompact owner 时调用其实例方法，空结果也不 fallback，否则才用 module delegate。`print.ts` 的 `get_context_usage` 传入已保留的 collapse owner；不新增 QueryEngine public getter，无 owner 调用方保持 REPL 行为 | 官方文档要求 `/context` 反映实际 session 用量；上游 context-hint/keepRecent 直接改变模型可见消息，说明只读统计必须基于同一投影；仓库 `QueryEngine.ts` owner 注入 + `compactionSessionIsolation.test.ts` 区分 injected/legacy commits、验证空结果与 fallback，`contextCollapsePrintRestore.test.ts` 走真实 control-request 分支 |

### 11.2 CI、headless 与验证边界

- 07 前 `CACHED_MICROCOMPACT` 不在 `EXTERNAL_FEATURES` 或 dist build features 中，`microcompactRecovery.test.ts` 在每次默认 CI 都全部 skip。本轮只在 CI 的 Test 后增加独立 `bun --feature=CACHED_MICROCOMPACT test tests/microcompactRecovery.test.ts --timeout 20000` step；生产默认 gate 保持不变。
- headless SDK 请求的 `querySource='sdk'`，当前不符合 cached-MC 请求资格；pending edit 保留不代表已发送。`MicrocompactSession` 尚不持久化，`print.ts` 多轮只保留/回传 collapse owner。未来若要支持 headless cached MC，必须先定义并验证 microcompact owner 的跨轮持有、持久化/恢复与完整资格 gate，不能通过提前消费或跨 owner fallback 绕过。
- recovery 测试使用 mock `cachedMicrocompact.js`、本地 SSE 和 `fetchOverride`，只证明 pending/pinning/request-body 行为；不证明真实工具删除算法、beta header 或真实 API 接受未知 block。/context 测试使用 mock `analyzeContextUsage` 隔离重复的内部分析调用，print 测试使用本地 control request；均未做真实模型 live。
- RED：未改生产代码时 feature-enabled recovery 为 2 pass / 1 fail，SDK source 后 pending 实际为 null；session isolation 为 8 pass / 2 fail，injected projection/microcompact 方法未使用；print 为 3 pass / 1 fail，control input 的 collapse owner 实际为 undefined。
- GREEN：feature-enabled recovery 为 3 pass / 0 fail / 15 assertions；session isolation 为 10 pass / 0 fail，print 为 4 pass / 0 fail。五文件默认 runner 退出 0，microcompact 3 skip（符合预期），其余 10 + 9 + 4 + 9 = 32 pass；完整 `bun run test` 的 177 个测试文件全部退出 0，无 Failed test files；typecheck、build、CI YAML parse 与 `git diff --check` 均退出 0，design-doc 检查 0 errors / 106 warnings。spec 保持 draft，Finding 保持 in-review。

