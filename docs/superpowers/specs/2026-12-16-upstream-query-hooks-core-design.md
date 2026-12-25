---
id: upstream-query-hooks-core
batch: 2
title: WP2-A：Query 执行骨架与核心 Hooks
date: 2026-12-16
status: approved
---

# WP2-A：Query 执行骨架与核心 Hooks

## 1. 问题与约束

WP2 必须审计上游 2.1.311 的全部 33 个 hook。WP2-A 负责 10 个对象：8 个当前 ignored 条目，以及仅作回归守卫的 `PostToolBatch`、`UserPromptExpansion` 两个已 aligned 条目。

当前这些事件并非协议空白：事件名、schema、注册和执行器大多存在，矩阵的 `implementation: []` 低估了真实实现。真正缺口集中在 callback/generator 异常隔离、async registry 的 owner 生命周期、session/payload 串用，以及若干 stdout/exit/timeout/cancel 没有进入真实消费者。

约束：复用现有 `hooks.ts`、schema、QueryEngine、toolHooks、permissions 和 sdkQuery cleanup；不新建第二套 hook 协议或通用执行器；不得把 callback 被调用当作 SDK 客户可观察结果；不把静态源码存在性当作通过；不把未执行的 live API、真实 provider 或 PTY 写成通过；不用 skip、假断言或矩阵状态冒充完成。

## 2. 设计理由与备选方案

| 方案 | 内容 | 取舍 | 决策 |
|---|---|---|---|
| A：共用执行骨架 + 垂直事件验收 | 先修 callback/scheduler/owner，再逐事件补真实消费者与离线 trace | 一次修复覆盖所有事件，避免每条路径各自实现错误隔离 | **采用** |
| B：逐事件独立修补 | 每个事件单独处理 callback、timeout、abort 和释放 | 局部改动直观，但错误语义会分叉，共用泄漏无法根治 | 不采用 |
| C：新建 hook runtime 服务 | 把现有注册、schema、执行器全部迁入新服务 | 边界统一但重写已有能力，回归范围过大 | 不采用 |

### 三层证据与决策表

| 决策 | 官方文档/冻结 inventory | 2.1.311 本机二进制 | 本仓库真实契约与结论 |
|---|---|---|---|
| 33 个事件均已存在协议身份 | 冻结 inventory 有 33 条 hook，引用官方 hooks 文档 | 二进制含全部 33 个事件字面量 | `HOOK_EVENTS`、输入 schema 和触发点不得重写成第二套 |
| callback 异常必须隔离 | 官方 hook 失败不应破坏其他 hook 的通用语义 | strings 有 hook failure/control-stream 分支 | generator callback 在 try 外 yield、`all()` 不关闭其他 generator，需先修骨架 |
| OutsideREPL 在 callback await 后统一判定取消 | 官方 timeout/cancel 语义不允许把取消后的输出当成功 | 二进制含 cancel/failure 文案 | `executeHooksOutsideREPL()` 当前在正常 return 后直接解析 async/HSO/systemMessage；必须在解析前检查 signal，取消只发 `cancelled` 响应，成功响应保留实际 output，错误诊断固定且有界、不读取 secret |
| command 默认 timeout 与 parent abort 分离 | 官方 hooks timeout 语义 | 二进制含 cancel/failure 文案 | 保留现有 combined signal；把取消传播到 async registry 和子进程 |
| 工具/权限结果由真实消费者决定 | Pre/Post/Permission 官方输出字段 | 上游包含 allow/deny/block/context 控制字段 | 不只检查 callback 输出，必须观察副作用与下一请求 |
| PostToolUse 的 MCP replacement 按完整 `CallToolResult` 归一化 | `updatedMCPToolOutput` 是 MCP `CallToolResult`，包含 `content`、`structuredContent`、`isError` 与 `_meta` | 不以私有 prompt 或二进制内容替代本仓库消费者证据 | 复用真实 client 的 `processMCPResult()`：存在 `structuredContent` 时优先序列化为模型可见 JSON content，否则转换 `content` 数组；`isError:true` 独立写入 `tool_result.is_error`。replacement 的 `_meta`/`structuredContent` 完整替换原 `mcpMeta`，缺省即清空而非继承，避免把原结果结构化数据误归给新结果；无 replacement 时保持原结果与 metadata。真实 dist 的下一请求与 SDK 消息须覆盖非空及空 `content` + structured、`is_error:true`、context、原 content/structured/meta 不残留；空 `content` 不得退化为无输出成功 |
| PreToolUse `continue:false` 在权限检查前返回 | 官方 continue/stopReason 控制字段 | 上游包含 continue 控制字段，不据此推断本仓库已完成短路 | `runPreToolUseHooks()` 原只产生标志，执行层原仍调用权限并可能执行工具；执行层必须在收集 hook 结果后直接产出错误 tool_result 与 `hook_stopped_continuation` 并 return，真实 SDK 对照 permissionCalls=0、无工具副作用、无下一请求 |
| classifier prompt 使用仓库自有最小资源 | 本任务不新增上游协议；沿用冻结 auto-mode 条目 | 既有二进制证据不用于复制或声称复制私有 prompt | `yoloClassifier.ts` 的条件 require、三个替换标签、`classify_result` schema 是唯一资源契约；新增三个本仓库自有 txt，external 标签内默认值由用户值替换，anthropic 内置默认值在标签外且用户值附加，最后保留真实 `Use the classify_result tool...` 协议行供 XML 分支替换 |
| Stop/StopFailure 不混为成功结束 | Stop block/continue 与 API error 语义不同 | 上游存在 stop failure 分支 | 分别验证反馈循环和 API error 终态 |
| owner 路由与释放 | SDK 公共 hooks callback 契约；本包 10 个事件 schema 均无 usage/cost 输入 | 上游不证明本仓库并发实现 | WP2-A 的 `sdkQueryScope` 只承载 sessionId/promptId/transcriptPath/cwd 与 async registry；owner 已存在而 promptId 未设置时不得读其他 owner 的全局值。Query result 的 usage/cost 并发归因明确移交 WP3，不在 WP2-A 增加死状态 |
| PermissionDenied 必须走真实 auto-mode 消费者 | 冻结 inventory 明确：无 classifier verdict 时忽略 retry | 二进制含 auto-mode 与 PermissionDenied retry 文案 | external dist 启用精确 `TRANSCRIPT_CLASSIFIER` flag；只在 `buildYoloRejectionMessage` 对应的真实 classifier denial 写 `verdict:'deny'`，unavailable 与 denial-limit 不写；用 dist SDK 验证有 verdict 才执行一次 PermissionDenied 并投递 retry，helper 单测仅作补充 |
| 两个 aligned 守卫仅回归 | 矩阵状态已 aligned | 不需要重新证明事件身份 | PostToolBatch/UserPromptExpansion 不增加 aligned 计数，但新缺口必须修复并留证据 |

证据锚点：冻结 `fixtures/upstream-config/2.1.311/inventory.json` 的 hook 条目与官方文档 hash；本机 2.1.311 二进制 `/tmp/wp1-upstream/package/claude`（SHA-256 `85d8c08707fcfd1e78ffa0204eefbc6ec9e4fe22f375fb2767ef85d957ed3161`）；本仓库 `src/utils/hooks.ts`、`src/utils/generators.ts`、`src/bootstrap/state.ts`、`src/utils/hooks/AsyncHookRegistry.ts`、`src/QueryEngine.ts`、工具/权限消费者和现有 SDK/print 测试。上游历史 probe 只作固定证据，不替代当前实现验收。

## 3. 目标与非目标

### 目标

- 修复共用 callback/generator 异常隔离、资源释放和 owner-scoped async registry/payload。
- 真实实现并验收 8 个 ignored 条目，2 个 aligned 守卫不重复计数。
- 统一 interactive、print、SDK 的事件顺序与错误呈现；区分 progress、response、result 和 UI-only 观察。
- 所有路径覆盖正常结束、初始化失败、return、close、abort，无其他 owner 的 callback、进程或 interval 泄漏。
- 独立终审与用户批准后，矩阵由 **103 aligned / 610 ignored** 变为 **111 aligned / 602 ignored**，8 blocked / 10 excluded 与原始 620 IDs 不变。

### 非目标

- 不实现 WP2-B 的 SessionStart/End/Setup/Compact/Notification/Display。
- 不实现 WP2-C 的 PreModelSwitch/PostModelSwitch 和模型切换队列。
- 不实现 WP2-D 的 workspace watcher、agent/team/task、MCP elicitation、worktree 事件。
- 不等待整个 WP3/WP4/WP6 完成；只使用其当前真实权限、价格和 MCP 接口，不提前宣称那些子系统 aligned。Query result 的 usage/cost 并发归因及其固定 usage 双 owner 验收移交 WP3，本包不增加 usage/cost context 或死状态。
- 不执行真实 API、provider、账号、真实企业系统或 live-required 验证。

## 4. 架构、模块与数据流

### 4.1 架构与资源边界图

```text
settings / SDK callbacks / plugin/session hooks
                       │
                       ▼
        当前 owner 的注册与 payload context
        session / prompt / transcript / cwd
                       │
                       ▼
       来源启用 → matcher/if → managed/HTTP 限制
                       │
          ┌────────────┴─────────────┐
            ▼                             ▼
  callback / generator        command / prompt / agent
  独立异常边界                timeout / abort / stdout / exit
          └────────────┬─────────────┘
                       ▼
             事件专属结果与消费者
                       │
                       ▼
       权限裁决 / 工具执行 / 下一请求 / stop / result
                       │
                       ▼
       当前 owner 的 async process、注册、timer 清理
```

资源边界：payload 在事件产生时从当前 owner 构造；不得从另一 query 的全局 session/prompt/cwd 状态补齐。usage/cost 不属于本包事件输入，Query result 的并发归因由 WP3 主责，WP2-A 不预留未消费字段。坏 callback 只能产生本 hook 的失败结果，不能中止同批其他 hook。并行 generator 失败或提前结束时必须关闭其余 iterator。OutsideREPL 与 generator 共享错误语义可以复用适配器，但不得混淆两个结果协议。

### 4.2 关键流程与失败路径

**注册与执行**

```text
注册当前 owner 的 hook occurrence
→ 构造当前 session/prompt/transcript payload
→ matcher/if/来源过滤
→ callback 或 command 执行
→ stdout/JSON/exit/timeout/abort 解析
→ 坏 hook 隔离并产生有界诊断
→ 真实消费者应用 allow/deny/context/retry/stop
→ 按 owner 释放注册与 async process
```

**Query 终态**

```text
UserPromptSubmit / Expansion
→ model request
→ PreToolUse → PermissionRequest / PermissionDenied
→ PostToolUse 或 PostToolUseFailure
→ PostToolBatch
→ Stop 或 StopFailure
→ result
→ normal exhaustion / return / close / abort
→ 仅当前 owner 的 hooks、子进程、env、persistence 清理
```

**失败规则**

- callback throw、错误事件名或非法输出不得使其他 hook 失败；非法输出有有界诊断，不包含 secret。
- OutsideREPL 在 `await hook.callback()` 正常返回或 throw 后统一先检查取消；正常 return 也不能在 timeout/abort 后产生 success。迟到 async/HSO/systemMessage 不进入消费者；成功 response 保留实际 output，callback 不虚构 exit code，错误 response 使用固定有界诊断。
- command exit 0 应用输出，exit 2/JSON block 产生 blocking；其他非零按事件语义产生非阻塞错误或失败；timeout/abort 必须传播父级取消，不得变成无资源的挂起。
- 并行批处理任一失败时关闭其他 generator；已启动命令收到取消；幂等释放。
- Stop block 计数只在显式普通 next_turn 重置；collapse drain、reactive compact、两个 max-output recovery 与 token-budget continuation 必须保留，所有 State 构造点都显式赋值并经过 compact/max-output 行为回归与 typecheck。
- 同一 owner 的重复 close/return 安全；另一 owner 的 callback、async task 和注册不被删除或读取。每个终态都用 A/B async owner 对照，A 结束后 B 仍 pending 且可交付；初始化失败同样验证 pending/interval 清理。

### 4.3 核心对象生命周期七列表

| 对象 | 创建 | 首次激活 | 正常运行 | 更新/刷新 | 失败 | 释放/清理 | 清理后禁止行为 |
|---|---|---|---|---|---|---|---|
| Hook occurrence | 注册时复制 matcher 身份 | 首次匹配 | 执行回调/命令 | 配置变化重建 | 单 hook 隔离 | 按 occurrence 幂等释放 | 不删除其他 owner occurrence |
| Hook payload | 事件产生时 | 交给执行器 | 当前 owner 只读 | 每个事件重新构造 | 缺失上下文显式诊断 | 事件完成释放引用 | 不读其他 query session/prompt/cwd；不伪造 usage/cost 输入 |
| Callback execution | 每次匹配 | 调用用户函数 | 产生事件结果 | 下一事件新建 | 独立捕获异常 | generator return | 不污染同批其他 hook |
| Command execution | spawn 时 | stdout/exit 监听 | timeout/abort | 下一 hook 新建 | kill 并记录结果 | 关闭流和 timer | 不残留子进程 |
| Async hook task | async 输出产生 | 登记到当前 owner | 后台完成/交付 | owner 内更新 | 取消/失败只影响自己 | owner finalize | 不进入全局其他 owner 队列 |
| Query cleanup | 初始化开始 | 正常/异常终态 | 分阶段执行 | 失败可重试 | 保留首个业务错误 | 注册、task、MCP、env 释放 | 不删除其他 owner 状态 |
| Diagnostics | 每次执行 | 事件/状态输出 | print/SDK/status 展示 | 新失败替换 | 有界截断 | query 结束清理 | 不泄露 command secret/完整输出 |

## 5. 失败语义与工程取舍

### 5.1 共用执行骨架

- `registerHookCallbacks()` 保持 occurrence 身份与幂等释放；不同 owner 即使共享 matcher 对象也不能误删。
- generator 路径的 callback invocation、事件名校验和结果解析都在独立异常边界内。`all()` 或等价 scheduler 在 rejection、提前 return、abort 时关闭其他 iterator。
- `AsyncHookRegistry` 的 pending task、deadline、interval 和 finalize 按 owner 分区；print 的全局 finalize 不得清空 SDK owner 的任务。
- sessionId、promptId、transcriptPath、cwd 显式从当前 owner context 构造；owner 已存在但 promptId 未设置时必须缺省，不得回退进程全局值。只有 host 无 owner 时才读现有全局 getter。usage/cost 不属于本包事件输入，Query result 的并发归因移交 WP3，WP2-A 不新增未消费状态。
- 未知事件不执行；配置匹配/内部错误不能静默等同于无配置。诊断有界且不包含 secret。
- 不改变既有 command/prompt/agent 的协议默认值；callback 没有进程退出码，不能虚构 exit code。

### 5.2 核心事件语义

| 事件 | 必须进入的真实消费者 |
|---|---|
| PreToolUse | allow/deny/ask、updatedInput、additionalContext、continue；规则 deny 不被 hook allow 绕过，deny 不产生工具副作用 |
| PostToolUse | 成功 tool_response 的 additionalContext 与 updatedMCPToolOutput 进入后续模型消息；timeout/abort 后迟到 output 不进入下一请求 |
| PostToolUseFailure | 工具异常、is_interrupt、additionalContext/block；原工具错误保留，不被 hook 改写为成功；timeout/cancel 不消费迟到输出 |
| PermissionRequest | allow(updatedInput/updatedPermissions) 或 deny(message/interrupt) 进入实际权限结果 |
| PermissionDenied | auto-mode classifier 有 verdict 的 denial 才可 retry；无 verdict denial 不误触发 retry；必须经真实 dist runToolUse 与下一请求证明 |
| UserPromptSubmit | additionalContext、block、continue:false；block 阻止模型请求，非 block context 保留 |
| Stop | stop_hook_active、last_assistant_message；block 反馈继续 query，continue:false 终止，cap 防无限循环且不被 compact/max-output continuation 重置 |
| StopFailure | API error/error_details/last_assistant_message、matcher 正反例；父级取消和终态顺序可观察，原 API 错误不被改写 |

`PostToolBatch` 只增加多工具/失败序列化、下一请求 context、blockingError/preventContinuation 的 stop result、无下一请求和 timeout/cancel 回归。`UserPromptExpansion` 只修复并验证 plain stdout、continue:false、MCP source、空扩展和释放缺口，不重复增加矩阵计数。另用一个带 response gate 的完整 mock turn 串联 prompt→pre→permission→真实成功/失败→post/failure→batch→stop，不接受分散测试替代跨事件顺序证据。

### 5.3 事件顺序与错误呈现

- interactive trace、print NDJSON 和 classic SDK messages/errors 分开记录；callback 被调用不等于 SDK 客户收到 hook_response。SDK 与 print 都必须用长运行 async command 证明同一 hook_id/owner 的 `hook_started → hook_progress → hook_response → result`，断言 stdout/output 和终态；SDK 另验 callback success output 与 error outcome，print 验对应 command error outcome。
- StopFailure 的 hook 完成/可观察输出必须在对应 error result 之前或按上游固定顺序出现，不 fire-and-forget 静默丢失。
- 原工具错误、权限 denial 和 API error 是主结果；hook 只能按协议增加 context/反馈，不得覆盖主错误或伪造成功。
- 首个业务错误优先于 cleanup 次异常；初始化失败后的 cleanup 仍释放已注册资源。

## 6. 现状验收标准

1. 一个带 response gate 的离线 mock turn 能观察 prompt→pre→permission→真实成功副作用与失败→post/failure→batch→stop 的完整顺序。
2. PreToolUse deny 不写文件；PermissionRequest 的 updatedPermissions 与 interrupt 进入实际结果；真实 dist auto-mode verdict denial 执行一次 PermissionDenied 并把 retry 提示送入下一请求，无 verdict 对照不执行也无提示。
3. PostToolUse/PostToolUseFailure/PostToolBatch/UserPromptExpansion 的 context 进入下一份真实模型请求，不只是 executor 输出；PostToolUse timeout/abort、PostToolUseFailure block/timeout/cancel 均不消费迟到输出。
4. UserPromptSubmit block 阻止模型请求；PostToolBatch blockingError/preventContinuation 产生 stop result 且无下一请求；StopFailure matcher 正反例、父级取消与原 API error 顺序正确。
5. Stop block/continue/cap 终态正确，reactive compact 与 max-output continuation 不重置 cap，全部 State 构造点经 typecheck。
6. 一个抛错或错误事件名的 callback 不影响其他 hook；OutsideREPL parent abort/timeout 后即使正常 return 也只有 cancelled，不消费迟到 HSO/systemMessage；成功 output 保留，错误有界且不泄 secret，长命令在异常/abort 后回收。
7. 两个 query owner 的 session/prompt/transcript/cwd 不串用；A 已设置 promptId、B 尚未设置且有 response gate 保证重叠时，B 不得读取 A 的全局 promptId。正常耗尽/return/close/abort/初始化失败均有 A/B async owner 对照，A 结束后 B pending 且可交付；相同 processId 分区、pending 与 interval 清理有断言。
8. interactive、print、SDK 分别记录可观察消息与错误；SDK/print 均证明 started→progress→response→result、owner、输出与终态，不把不同形式的缺失当成同一证据。
9. 真实 dist SDK/CLI 使用本地 mock、临时文件和离线 command hook；全量 test/build/typecheck/integration/design/final/roadmap 全绿。
10. 独立 whole-branch review 0 Critical/Important；用户批准后才把 8 个 ignored 条目转为 aligned。

## 7. 代码与测试证据

以下为计划新增测试，真实创建并通过后才登记 coverage：

| 文件 | 计划覆盖 |
|---|---|
| `tests/wp2HookExecutionIsolation.test.ts` | callback throw、错误事件名、并行 generator 关闭、命令回收、未知事件诊断 |
| `tests/wp2HookOwnerScope.test.ts` | owner payload、async registry、相同 processId 分区、并发 prompt gate、幂等清理 |
| `tests/wp2SdkAsyncInitializationFailure.test.ts` | 受控初始化失败、owner-local pending/interval 清理、其他 owner 不受影响 |
| `tests/wp2ToolPermissionHooks.test.ts` | Pre/Post/Failure、PermissionRequest/Denied、真实副作用与下一请求 |
| `tests/wp2PromptStopHooks.test.ts` | UserPromptSubmit/Expansion、Stop/StopFailure、Batch 守卫、终态顺序 |
| `tests/integration/sdk/wp2-hooks-core.test.ts` | 真实 dist SDK 消息/payload/order/release |
| `tests/integration/config-acceptance/wp2-hooks-core.test.ts` | 真实 dist CLI/print、错误结果、无真实外部服务 |

实施顺序：先修共用执行骨架与 owner scope，再完成工具/权限、prompt/stop，随后 print/SDK/dist，最后 coverage、矩阵和独立终审。每步 RED → 最小 GREEN → 回归 → 独立 spec/code review → 提交。

## 8. 文件覆盖与相关子系统

Coverage：[`upstream-query-hooks-core.yaml`](../../architecture/coverage/upstream-query-hooks-core.yaml)。

既有 hooks、QueryEngine、sdkQuery、permissions 生产文件继续由原 spec 主责；本 coverage 只登记新增 owner/执行辅助模块与 WP2-A 测试，避免重复拥有文件。其他 WP2-B/C/D 条目不在本 coverage 中登记完成。

## 9. 改进建议

| 优先级 | 触发场景与证据 | 建议方向 | 回归风险 | 验收方式 | 工作量 | 置信度 |
|---|---|---|---|---|---|---|
| P1 | WP2-B 的 SessionStart/End、Setup、Compact、Notification、Display 有独立生命周期 | WP2-A 完成后另写 WP2-B spec，先固定 SDK 终态触发证据 | 高 | dist + PTY + 初始化失败/return/close/abort | L | 已证实范围 |
| P1 | WP2-C 的 Pre/PostModelSwitch 需要真实模型切换、cache/token 与下一请求队列 | 另写 WP2-C spec，分离 30s 执行与 5s 下一 prompt 等待 | 高 | mock model switch、第二请求、latest-only | L | 已证实缺口 |
| P1 | WP2-D 的 watcher/agent/task/MCP/worktree 范围跨多个子系统 | 另写 WP2-D spec，按垂直切片独立验收，ID 不重复计数 | 高 | 离线 agent/team/MCP/worktree fixture | L | 已证实范围 |
| P2 | 本包事件 schema 无 usage/cost 输入，但 Query result 的全局 cost/modelUsage 仍有并发归因风险 | WP3 主责 result usage/cost 归因；WP2-A 不预留未消费 context | 高 | WP3 固定 usage response + 独立 query 对照，WP2-A 只验四项 payload | M | 用户已批准移交边界 |
| P2 | 真实 provider、PTY 和 live-required 缓存/计费不属于本轮离线证据 | 获得授权后单独记录 head、环境、run URL 与真实标记 | 高 | 隔离 provider/PTY/live 环境 | M | 已证实未执行 |

## 10. 终态验收记录（2026-12-17）

- 用户已明确批准 WP2-A 最终 spec，并授权仅将本包 8 个 hook 矩阵条目转为 aligned、登记 approved；实现最终 HEAD 为 `c2edd1e1301c784b2a0308039d7eb31ac3f9379f`。
- 独立终审 `final-rereview3.md` 结论为 Spec PASS / Code APPROVED，0 Critical / 0 Important / 0 Minor findings。
- 实现验收的完整 `bun run test` 真实退出码为 0，逐文件汇总 **167 files / 1530 pass / 0 fail / 1 skip**；真实 dist 四文件 integration 真实退出码为 0，合计 **42 pass / 0 fail**。
- 本包精确转换 `PreToolUse`、`PostToolUse`、`PostToolUseFailure`、`PermissionRequest`、`PermissionDenied`、`UserPromptSubmit`、`Stop`、`StopFailure`；矩阵终态为 **111 aligned / 602 ignored-by-design / 8 blocked / 10 excluded**，原始 620 IDs 不变。
- 上述 dist 证据使用本地 mock 与离线临时环境；真实 provider/live 与 Windows process-tree live **未执行**，不记为通过。
