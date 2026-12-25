---
id: upstream-integration-hooks
batch: 2
title: WP2-D：工作区、子代理、MCP 与 Worktree Hooks
date: 2026-12-21
status: approved
---

# WP2-D：工作区、子代理、MCP 与 Worktree Hooks

## 1. 问题与约束

WP2-D 负责当前最后 14 个 ignored hook：`ConfigChange`、`CwdChanged`、`DirectoryAdded`、`FileChanged`、`InstructionsLoaded`、`SubagentStart`、`SubagentStop`、`TaskCreated`、`TaskCompleted`、`TeammateIdle`、`Elicitation`、`ElicitationResult`、`WorktreeCreate`、`WorktreeRemove`。目标是在真实 CLI、SDK、Query、MCP 和文件系统消费者上对齐上游 2.1.311，而不是只保留 schema、executor 或合成矩阵证据。

现状并非完全缺失：多数事件已有输入工厂和调用点，但三层对照发现若干真实缺口：`register_repo_root` 没有消费者；Elicitation hook 应答后仍错误执行 Result hooks；SubagentStart resume 会重复注入 attachment；Stop/SubagentStop 缺少 background/cron payload；ConfigChange 缺少慢 hook 后的代际重验；DirectoryAdded 丢弃 slash 主动反馈；WorktreeCreate/Remove 的 stdout、路径安全和失败清理语义不完整。既有 `tests/integration/sdk/mcp.test.ts` 还把 Elicitation hook 应答后由 Result 改写当作合法预期，必须按基线修正。

约束：复用 WP2-A/B/C 的 owner context、ALS、统一 executor、matcher、错误边界与 cleanup，不新建第二套 hook 协议。所有行为必须由真实消费者和副作用验收；不得用 callback 被调用、屏幕成功文案、skip、假断言或矩阵状态冒充完成。真实 provider、账号、远程 managed 服务、live SSH/tmux、桌面通知和外部认证页面未执行就不得写成通过。

## 2. 设计理由与备选方案

| 方案 | 内容 | 取舍 | 决策 |
|---|---|---|---|
| A：事件适配器 + owner 协调器 | 统一 executor 下增加各事件归并器；watcher/config 代际、Subagent resume、MCP 响应和 worktree 清理由真实消费者旁的 owner-local 状态机负责 | 符合上游结构，能验收竞态与副作用；新增少量明确边界的辅助模块 | **采用，用户已批准** |
| B：调用点最小修补 | 直接在当前 watcher、Agent、MCP、worktree 分支逐项打补丁 | 初期文件少，但 generation、resume 去重、Elicitation 早退和 cleanup 容易继续分叉 | 不采用 |
| C：统一声明式策略层 | 用策略表描述全部 matcher、输出和阻断 | 普通事件可复用，但 watcher、MCP 和 worktree 的 I/O 与生命周期会迫使策略层过度膨胀 | 不采用 |

### 三层证据与决策表

| 决策 | 官方文档/冻结 inventory | 2.1.311 本机二进制 | 本仓库真实契约与结论 |
|---|---|---|---|
| 范围是 14 个转换项 | 冻结 inventory 的 33 个 hook 中，当前恰有这 14 个 ignored | 二进制事件表与输入 schema 含全部 14 项 | 只转换这 14 项；Stop 是同步守卫，不重复计数 |
| InstructionsLoaded | eager/lazy 加载，matcher 为 load reason；异步审计、无 decision | schema 含 `file_path/memory_type/load_reason/globs/trigger_file_path/parent_file_path` | 保留现有 claudemd/attachments 入口并验证 compact；较新文档的 AGENTS.md 行为不引入 |
| ConfigChange | user/project/local/policy/skills；block 跳过 reload，policy 不可阻断 | 有 blocked reload、skills reload 及“hook 运行期间 proposal 再变化则不应用”诊断 | 当前缺代际/内容重验；必须防止慢 hook 的旧结果覆盖新文件 |
| CwdChanged/FileChanged | Cwd 无 matcher；File matcher 同时提供字面 watch list 与 basename 过滤；普通 Cwd/File 动态替换，late/overtaken SessionStart 增量添加 | `FJo()` 直接 close/restart watcher，静态路径归并 settings 与 registered matcher；`xen=addWatchPaths` 供 late/overtaken 累加；canonical env 直接清理/写入，无 lossless/staging 协议 | 必须区分未返回与显式 `[]`；owner/generation 只约束过期异步结果，不自创高于上游的丢失补偿和不可变快照 |
| DirectoryAdded | `/add-dir` 与 `register_repo_root`；权限/sandbox 更新后后台执行，不能撤销 | schema 的 source 两个枚举及重复目录不执行的诊断均存在；control 另有严格子目录、路径拼写/ancestry 检查与三个可选 reload 标志 | 当前只有 slash；需接真实 SDK control、严格子目录与重复拒绝、可选 CLAUDE.md/plugins/skills reload 和 slash 主动反馈，启动/Permissions/重复目录为负例 |
| SubagentStart | spawn/resume/in-process teammate 新消息；additionalContext 在首 prompt 前，resume 去重 | 输入为 agent id/type；schema 与 managed-only WebFetch 分支存在 | 当前 resumedMessages 已含 attachment 时仍追加新副本；按 transcript 去重而非全局布尔值 |
| Stop/SubagentStop | SubagentStop block/additionalContext 让子代理继续；两者有 background/cron 数组 | `D0/V0` 定义 `background_tasks` 与 `session_crons`，字段含 id/type/status/description 及 id/schedule/recurring/prompt | 当前两个 schema 都缺数组；共用父 session 只读快照，Stop 仅守卫不新增矩阵条目 |
| TaskCreated/Completed | Created block 删除任务并反馈；Completed block 保持打开；`continue:false` 只在 teammate 回合末生效 | 输入含 task/team 字段，通用 agent_id 可标识创建/完成者 | Created 回滚以创建锁内原始 Task 快照做 revision CAS，不能以创建后重读为基线；需补快照前 claim→release、读取失败、真实工具结果与任务文件验收 |
| TeammateIdle | 无 matcher；block 反馈并继续，`continue:false` 可覆盖其他 block 后 idle | 输入为 teammate/team，通用 agent_id 可标识 teammate | 三类 Task/Teammate 输入保留 owner/getSessionId 的 session/transcript；稳定 agent_id 由 getAgentId() 的 TeammateContext→dynamicTeamContext 优先级解析，非 teammate subagent 回退 toolUseContext.agentId |
| Elicitation | form/URL；hook accept/decline/cancel 早退，decline 优先；hook 应答后不跑 Result | 处理器 `if (hookResponse) return hookResponse`，明确绕过 dialog 与 Result | 当前 `registerElicitationHandler` 在 hookResponse 后仍跑 Result；必须改测试与实现 |
| ElicitationResult | 只处理用户响应，可改 action/content；最终 accept content 受 requested schema 校验 | MCP SDK `elicitInput` 对 accept content 执行 validator，错误为协议错误 | 不回退原值、不伪报 accept；decline 不泄露用户值，Result 异常才保留原响应 |
| Elicitation URL completion | completion 的 `elicitationId` 是 opaque string；hooks 文档不规定宿主 queue/opener 竞态 | 二进制早退分支不提供本仓 AppState/Ink 出队时序的直接证据 | C30–C32 真实 dist/Ink 回归：原始 accept + 最终 accept 才进入 opener/completion waiting；空字符串 ID 可 track/find/consume；出队按同 owner 的 queueToken 合并最新 completed clone，避免旧渲染快照覆盖 |
| Elicitation 诊断与初始化兼容 | hooks 文档不扩张宿主秘密出口或 Java 兼容语义；保持既定事件契约 | 二进制早退证据不包含 person-only 的独立异步/持久 sink，不能用同步 executor 代替这些出口 | 最终秘密复审 C5-C7/I6、NDJSON 复审 C8-C14 与全量复审 C24-C25、本仓既有 Spring AI 零字段兼容注释及 SDK `getSupportedElicitationModes()`：整个 direct 管线使用精确 scope，实例以单个 boolean 保留 tombstone；原始 NDJSON、processing/duplicate/orphan、RemoteIO debug echo、executor 首次/后续 slow-parse 与初始化默认 handler 共用固定 mask；initialize 线上发送 `elicitation:{}`，握手后仅扩展本地 form/URL handler 校验 |
| WorktreeCreate | hook 替代 git；command 最后非空行，HTTP/callback 为 worktreePath；路径校验失败即创建失败 | 有空 path、dot segment、symlink、非目录和 hook 未运行等固定诊断 | 当前取整个 trim stdout 且缺路径安全；必须 fail-closed，不运行 `.worktreeinclude`，不静默 git fallback |
| WorktreeRemove | 只清理允许清理的 hook-created session worktree；非零且目录仍存在为失败；agent/workflow 保留 | 有 nonzero/directory-exists、无 git fallback、不删 hook 分支的诊断 | 当前失败仍返回 true 并清 session，agent 也错误调用 Remove；需保留恢复状态。既有 `tengu_worktree_removed/kept` 是唯一统计契约，最终目录仍存在时必须传播并显示 kept，不能伪报 removed |
| owner 与释放 | hook 失败不能跨会话污染后续请求 | 二进制按 session 构造输入并处理控制流关闭 | watcher、配置代际、pending elicitation、cron 元数据和 cleanup 必须按 owner 隔离且幂等 |

证据锚点：公开 `https://code.claude.com/docs/en/hooks` 的事件、matcher、输入输出与失败小节；冻结 `fixtures/upstream-config/2.1.311/inventory.json`；本机 2.1.311 二进制 `/tmp/wp1-upstream/package/claude`（SHA-256 `85d8c08707fcfd1e78ffa0204eefbc6ec9e4fe22f375fb2767ef85d957ed3161`）中的事件 schema、`D0/V0/IA/PA`、Elicitation 早退分支和 worktree 诊断；本仓库 `src/utils/hooks.ts`、`fileChangedWatcher.ts`、`settings/changeDetector.ts`、`claudemd.ts`、`AgentTool/*`、`query/stopHooks.ts`、`services/mcp/elicitationHandler.ts`、`utils/worktree.ts` 与现有 SDK/config 测试。当前证据不含真实远程、账号或 live-required 验证。

## 3. 目标与非目标

### 目标

- 14 个事件在真实消费者上具备完整 2.1.311 输入、matcher、输出、阻断、副作用与清理语义。
- Stop/SubagentStop 共用真实父 session background/cron 快照；Stop 只作回归守卫。
- 修复上述既有错误预期与竞态，不以“已有部分实现”为由降低完整基线。
- 独立 whole-branch 终审和用户明确批准后，矩阵由 **119 aligned / 594 ignored** 变为 **133 aligned / 580 ignored**；8 blocked / 10 excluded 与原始 620 个 gap IDs 不变。

### 非目标

- 不转换其他 setting/env 条目，不为 Stop 新增矩阵 ID 或重复计数。
- 不引入较新文档才出现的 AGENTS.md、Interrupt 或其他超出冻结 33-hook 基线的事件。
- 不处理 WP3 的 Query result usage/cost 并发归因，不重写任务系统、MCP 或 worktree 的非 hook 功能。
- 不执行真实 provider、账号、远程 managed 服务、live SSH/tmux、桌面通知或外部 URL 认证。

## 4. 架构、模块与数据流

### 4.1 架构与资源边界图

```text
Shell / settings watcher / Agent / Task / MCP / SDK control / worktree
                              │
                              ▼
               各事件输入工厂（owner + agent 身份）
                              │
                              ▼
             既有 executeHooks / executeHooksOutsideREPL
                              │
                              ▼
                  各事件专用结果归并器
                              │
          ┌───────────────────┼────────────────────┐
            ▼                     ▼                    ▼
   owner-local 状态机     单次请求响应管线      有界副作用协调
   watcher/generation     Elicitation           worktree/removal
   Subagent resume        Task/Teammate         DirectoryAdded
          └───────────────────┼────────────────────┘
                              ▼
             真实设置、transcript、MCP、文件系统消费者
```

模块边界：

- `src/utils/hooks/workspaceEventState.ts`（计划新增）：只负责纯 watchPaths 三态归并。`fileChangedWatcher.ts` 负责 watcher-instance 与 Cwd-operation 两类独立 generation、chokidar 生命周期和失效判定；静态 refresh 只推进 watcher 代次，新 Cwd/dispose 才推进 Cwd 代次。
- `src/utils/settings/configChangeGate.ts`（计划新增）：按 owner/path 管理 generation，以有界并发流式 SHA-256/missing 摘要决定 hook 后 reload 是否仍为最新；不把整批文件读入内存，不记录原始 secret 内容。
- `src/tools/AgentTool/subagentStartContext.ts`（计划新增）：从 resumed transcript 判断既有 SubagentStart attachment，只追加当前缺失的 context；compact 后 attachment 不存在时允许重新注入。
- `src/utils/hooks/stopHookPayload.ts`（计划新增）：把父 session 的 AppState background tasks 与 owner cron 记录转换为上游数组，过滤终态任务并裁剪文本。不得直接遍历另一 query 的全局状态。
- `src/services/mcp/elicitationResponse.ts`（计划新增）：Elicitation 早退、用户响应、Result 改写与最终响应归并；MCP SDK 继续负责 requested-schema 协议校验。
- `src/utils/elicitationDiagnosticScope.ts`：以独立 ALS 保存精确 person-only 诊断 scope，避免 MCP、StructuredIO、hook registry 与日志 sink 形成循环依赖。整个 direct elicitation（含初始 `handleElicitation` 和初始化默认 cancel handler）均在该 scope 中执行；executor 首次首行解析与后续 validate/finalize 使用同一 redactor。同步 executor 退出不删除 pending hook 的布尔快照，`AsyncHookRegistry` 后续阶段重入同一 scope。普通 server 显式保存 false，不套用全局 mask。
- `tests/integration/support/wp2-person-plugin.ts`：只生成本地 marketplace 的精确/仿冒 `pluginSource` metadata fixture，供 `tests/integration/sdk/wp2-integration-hooks.test.ts` 驱动真实 dist print；不注册或启动真实内建插件。其唯一 coverage 主责是 `wp2-integration-tests`，不属于生产 adapter。
- `src/utils/worktreeHookPath.ts`（计划新增）：command 最后非空行/ANSI 处理、HTTP/callback path 提取、dot/symlink/目录安全校验；不擅自删除校验失败的目录。
- 既有 `sdkControl.ts` 增加真实 `register_repo_root` 消费；`fileChangedWatcher.ts`、`changeDetector.ts`、`runAgent.ts`、`stopHooks.ts`、Task tools、`elicitationHandler.ts`、`worktree.ts` 接上述辅助模块，仍由原 coverage 主责。

### 4.2 关键流程与失败路径

**Workspace 与 DirectoryAdded**

```text
ConfigChange → 捕获 consumer lease + 逐 path generation + 流式 SHA-256/missing 摘要
→ 执行 hooks → 重查 lease/disposed、共有 path generation 与内容摘要 → 提交 reload

File/Cwd → 捕获 owner + generation（不捕获文件内容摘要）
→ 执行 hooks → 重查 owner/generation → 提交 watcher/通知并直接写 canonical env

两条管线：旧 lease、旧 generation 或 owner 已关闭则只完成清理，不提交副作用
```

- ConfigChange 普通非阻断失败允许 reload；exit 2/JSON block 跳过，policy 忽略 block。内部写入、远程 managed 刷新不触发，慢 hook 后旧结果不得覆盖新文件。不相交 path 独立提交，重叠批次只使共有 path 的旧 ticket 过期；completed ticket 清理 path entry 但不复用 generation。**File/Cwd 只重验 owner/generation，文件状态摘要仅属于 ConfigChange。**
- watchPaths 字段未出现表示保持，显式 `[]` 表示清空；静态 matcher 路径始终保留并归并 settings 与 registered/plugin 来源，managed-only 过滤不变。普通 Cwd/File 更新调用 `updateWatchPaths()` 整体替换；late/overtaken SessionStart 调用 `addWatchPaths()` 只增量添加，不能删除已有 Cwd/File 路径。旧 watcher 关闭期间的迟到事件按 generation 丢弃。
- `register_repo_root` 的请求含 `directory/reload_claude_md/reload_plugins/reload_skills`；目标 realpath 必须是 launch cwd 或 launch additionalDirectories 的严格子目录，重复/嵌套目录、NT namespace、UNC、可疑拼写和不可审查 symlink ancestry 均 fail-closed。先更新权限、additionalDirectories 与 sandbox，再后台触发 DirectoryAdded；reload 选项分别使用真实 memory/plugin/skill 消费者，成功响应返回 resolved absolute directory。slash systemMessage/失败进入专用主动回复，SDK 仅写 debug。

**Subagent、Stop 与 Task/Teammate**

```text
Agent spawn/resume → SubagentStart → transcript 去重 → 首 prompt
→ Agent 回合结束 → Stop/SubagentStop（父 session 快照）
→ TaskCreated/Completed/TeammateIdle 决策
→ 真实任务文件、工具结果或 idle 状态提交
```

- SubagentStart 失败不阻止启动；resume 仅在 transcript 不含对应 hook attachment 时注入，compact 后可重新注入。
- Stop/SubagentStop 快照只含父 session 在途 background work 和将唤醒该 session 的 cron；终态 background task 不进入数组。新 session-cron 元数据记录 owner session，旧无 owner 记录仅宿主 main session 可见。
- TaskCreated block/abort/未 finalize 异常以创建锁内返回的原始 Task 快照做 CAS 回滚；hook 前发生 claim→unassign 或创建后读取瞬时失败时，不得误删已认领过的任务或跳过回滚。Completed block 保持打开；TaskUpdate 忽略 `continue:false`，teammate 回合末则允许其覆盖 block 并 idle。
- TaskCreated/TaskCompleted/TeammateIdle 的 `createBaseHookInput` 第二参数为 `undefined`，保留 owner/getSessionId 的 `session_id` 与 `transcript_path`；第三参数以 `getAgentId() ?? toolUseContext?.agentId` 提供稳定 agent 身份，覆盖 in-process、dynamic process/tmux teammate 与普通 subagent。

**Elicitation**

```text
MCP request → Elicitation hooks
   ├─ 有响应/decline → 直接返回 MCP，不开 dialog、不跑 Result
   └─ 无响应 → 用户或 onElicitation → ElicitationResult hooks
                                      → 最终 action/content
                                      → MCP requested-schema 校验
```

- Elicitation hook 异常回退用户；Result 异常保留用户原响应。abort 为 cancel，并移除 pending queue/listener。
- built-in plugin 的 hook accept 不得替代人工确认；decline 优先于 accept/cancel，decline 不回传用户 content。
- 精确 person-only 的整个 direct elicitation（含初始 `handleElicitation`）运行在诊断 scope 中。`connectToServer` 初始化后、正式 handler 覆盖前的默认 cancel handler 也按 `serverName/pluginSource` 建立同一精确 scope，在 `jsonStringify(request)` 与 MCP 日志前固定 mask；默认 cancel 结果和普通 server 原文诊断不变。StructuredIO 首次捕获该身份后仅保留一个实例生命周期 boolean，settle/abort/有效响应后不复位、不积累 UUID；从未发生 person-only 请求的普通实例保留原诊断，混 owner 采用保守 mask，实例之间不共享状态。
- StructuredIO 的 parse/processing/fatal、unknown-type、合法 duplicate 与 print late orphan 诊断统一经过 `maskInputDiagnostic()`；RemoteIO inbound 与非 control_request outbound 的 debug-only echo 复用同一 mask，协议必需的 control_request echo 不变。`jsonParse` 的可选 redactor 只替换 slow logger 的描述输入，StructuredIO 与 `execCommandHook` 首次同步/async 首行解析均传入同一 mask，实际 JSON.parse 原文与普通调用不变；debug、in-memory slow-operation 和 bridge parent verbose stderr 均不得保存秘密。
- StructuredIO 普通 server 的原始 NDJSON 行错误保留。async command 的首行 `{"async":true}` 不终结诊断身份，后续 stdout/stderr/final JSON/hook_response/attachment 均由注册 scope mask。
- `logError()` 在 `toError()`、stack 与 inMemoryErrorLog 构造前应用 scope；`errorLogSink.appendToLog()` 在最终 JSONL 写入前再次固定 mask。普通错误保留原 stack。
- MCP initialize 的线上能力恢复为 `elicitation:{}`，避免 Spring AI/Java 零字段模型拒绝 `form` 成员；握手完成后扩展 SDK 保留的同一能力对象，仅用于本地 form/URL request-handler 校验。现代严格 server 仍只能按其实际收到的能力决定是否发 URL，本兼容路径不宣称改变远端能力协商。

**Worktree**

```text
Create hook → 解析路径 → 安全与目录校验 → 提交 session/config
Remove hook → 观察退出与目录状态 → 成功才清 session；失败保留恢复信息
```

- Create hook 取代 git 与 `.worktreeinclude`，任何失败均不静默 git fallback。agent/workflow 的 hook-created worktree 保留，不自动执行 Remove。
- Remove 非零且目录仍存在为失败；hook 已删除目录可完成。退出 0 不补删、不 fallback、不删 hook 分支，目录仍存在时不得声称已删除。
- `cleanupWorktree()` 在 hook 或交互 git fallback 后按最终可观察目录状态向 Tool/Dialog 返回 `removed/kept`；kept 使用既有 kept 文案与 `tengu_worktree_kept`，不生成 discarded/removed 结果。Dialog 自动与手动成功均按 cleanup → 终止 tmux → 恢复 original cwd → record exit → 对应 analytics → 成功消息/onDone 的顺序提交；session 清空后的 done render 不再误报无活动 session，完成回调恰好一次。

### 4.3 核心对象生命周期七列表

| 对象 | 创建 | 首次激活 | 正常运行 | 更新/刷新 | 失败 | 释放/清理 |
|---|---|---|---|---|---|---|
| WatchState | owner 初始化 watcher | 首个静态/动态路径 | 分发文件事件 | cwd/watchPaths 更新递增 generation | hook 错误保留有效状态 | dispose 使 generation 失效并关闭 |
| ConfigChangeGate | scope/path 首个变更 | hook 前快照 | 决定可否 reload | 新事件递增 generation | 旧代际/内容变化不应用 | Promise 收尾删除无监听状态 |
| SubagentStartContext | spawn/resume | Start hooks 完成 | 首 prompt 前注入 | resume 按 transcript 重算 | 失败则无 context 继续 | 随 initialMessages 释放，不写全局标记 |
| StopPayloadSnapshot | Stop/SubagentStop 开始 | 构造输入前 | 父 session 在途快照 | 每次停止重新读取 | 无任务为空数组 | 请求结束释放，不写 task registry |
| ElicitationPending | MCP request | 无 hook 早退后 | 等待用户/Result；URL Result 等待时按 token 暂时出队 | abort/响应更新；原始 accept 且最终 accept 才按原位置恢复 completion waiting；出队合并同 token 最新 completed | 异常按阶段回退或协议失败；原始或最终非 accept 不重入 | 移除 queue/listener，恰好一次 respond |
| ElicitationDiagnosticScope | 精确 person-only direct/executor 入口 | 初始 hooks、handleElicitation、Result 与 async hook 注册 | ALS 当前值 + pending hook 布尔快照 | 每次 poll/finalize/attachment 显式重入 | 原始异常与迟到输出固定 `[masked]`，普通 scope 为 false | pending hook finalize/remove 后释放快照，不设全局开关 |
| StructuredIODiagnosticTombstone | 首次精确 person-only `sendRequest` | enqueue 前读取 ALS | 实例内单个 boolean，true 后保守 mask 不可归属诊断 | settle/abort/有效响应均不复位 | 迟到 raw/processing/duplicate/orphan/echo/slow sink 固定 `[masked]` | 随 StructuredIO 实例释放，不保存 UUID、不跨实例 |
| Task/TeammateDecision | 工具调用/回合末 | hooks 执行 | block/continue 归并 | 每次调用独立 | Created 回滚，Completed 保持打开 | 工具结果/idle 提交后释放 |
| WorktreeSession | Create 路径校验通过 | session/config 提交 | cwd 与恢复信息可用 | Remove/keep 决策 | 创建失败不提交；删除失败保留 | 成功清理或显式 keep 后释放 |
| Owner cleanup lease | query/watcher/MCP 注册 | 首次资源持有 | 记录幂等清理 | owner close | 次异常不覆盖主错误 | 恰好一次释放，不跨 owner |

## 5. 失败语义与工程取舍

### 5.1 统一边界与 owner 隔离

- 复用统一 executor 的有界、无 secret 诊断与 exactly-once finalization；取消后不得提交配置、任务、MCP 或 worktree 副作用。
- 所有 watcher callback、异步主动回复、MCP pending 和 hook Promise 都捕获 owner/generation；迟到 settle/rejection 必须被观察但不能修改新 owner 状态。
- 不新增跨 query 全局 payload、async registry、动态 watch list、cron 快照或 pending output；owner close 仅移除自己的 session-cron 记录并阻止其继续调度，其他 owner 与 legacy 宿主记录不受影响。

### 5.2 Workspace 与配置竞态

- ConfigChange 使用 consumer lease + 逐 path generation + 有界流式文件摘要重验；settings 与 skills 的 dispose 不得互相取消 ticket，首次摘要 await 后、hook 启动前必须重查 lease/scope/disposed，reset 必须使旧初始化扫描失效。原始设置内容只用于摘要比较，不写日志或测试产物。
- policy_settings 始终应用；其他来源 block 仅写 debug，不向用户或模型伪造阻断消息。普通非 0/2 错误不阻断。
- watcher 更新先失效旧 generation；显式空动态列表可清空，未返回字段不清空。严格按 2.1.311 的 `FJo()`：路径变化时 close 旧 watcher 并以新路径重建，File/Cwd hook 直接写 canonical `CLAUDE_ENV_FILE`，不引入自研 lossless 队列、staging、复制发布或不可变快照。owner/generation 只阻止过期异步结果污染新 owner；重启窗口与后代 fd 行为按上游，不作为 aligned 的增强保证。

### 5.3 Agent、Task 与 MCP

- SubagentStart 不能 block 创建；SubagentStop 的继续受既有 stop cap 限制，不能形成无限循环。
- TaskCreated 只有已 finalize 的成功创建才保留任务；TaskCompleted/TeammateIdle 失败不得误提交 completed/idle。
- Elicitation hook 已应答即终止管线；Result 只处理真实用户/onElicitation 响应。无效 accept content 由 MCP SDK 产生协议错误，不偷偷改回原值。
- 内建 person-only 精确身份为 `serverName='plugin:claude-test:browser'` 且 `pluginSource='cc-plugin-claude-test@builtin'`；同名其他来源和普通 plugin 不适用。其 hook accept 必须继续人工流程，decline/cancel 映射 cancel；Result 只能把人工 accept 改为 cancel，其他改写返回人工原结果。顶层 `password` 字符串字段（无 format/enum/oneOf）在 Result 输入中以 `[masked]` 替代，response debug、同步/异步 hook 输入输出、原始 NDJSON 异常、Ink console.error 的内存/持久 stack 均不得含原值或 JSON 转义值；普通 plugin 不套此规则，普通错误与 async attachment 保留原输出。
- direct URL mode 必须在 UI 提交不可逆等待状态前完成 Result 归并；调用 `respond()` 后先按 `queueToken` 出队，使 Result 等待期间重入请求可成为队首。只有原始 accept + 最终 accept 才由 Dialog 打开 URL，并按原队列位置幂等恢复 `completionWaiting`；普通 direct 与 `-32042` 共用这一原始/最终 action 转移条件，不以新事件无条件插入队首。原始 decline/cancel 即使被 Result 改为 accept，也不单独 opener 或恢复 waiting；`-32042` 最终 accept 的 tool retry 保持。opener、Retry now 与 onWaitingDismiss 继续按 token 定位并清理同一事件，避免重复入队。print external-MCP 与 interactive handler 共用同一阶段归并器和 pluginSource/mask。`-32042` 保留 consent→completion/retry 两阶段：phase-1 accept 不提前 retry 或执行 Result，onWaitingDismiss 后才归并最终响应，最终非 accept 清 waiting 且不 retry。浏览器、completion notification、queue、abandonWaiting 与重试次数均按原始及最终 action 验收，测试只使用本地假 opener/服务。
- URL completion 的 `elicitationId:''` 是合法 opaque ID，track/find/consume 与 waitingState 只把 `undefined` 视为缺省。Result 在途时 queue 外 completion 按 `serverName + elicitationId` 保存；出队时还必须按同一 `queueToken` 合并最新 queue clone 的 `completed`，再移除事件，旧 Dialog 闭包不得把它覆盖为 false/undefined。该合并仅限同一 owner 生命周期，不引入跨 owner 全局完成状态；最终恢复 completed waiting 后由现有 effect 自动 dismiss。

### 5.4 Worktree 与恢复

- Create 的 command 输出取 strip ANSI 后最后非空行；相对路径按上游规则解析，绝对路径 dot segment、repo 内 symlink escape 与非目录均拒绝。非 git 以 launch baseCwd 为 ancestry 检查边界，受信任 hook 的外部绝对目录仍须通过 stat/realpath，不得传空 root 跳过检查。
- 路径校验失败不擅自删除未知目录；配置 hook 后不再静默回退 git，也不执行 `.worktreeinclude`。
- Remove 非零且目录存在时向调用方返回失败并保留 session/config，修正当前“只写日志仍清空”的行为。Remove hook 已运行后不做 git fallback；未配置 Remove hook 时，只有交互 session cleanup 可按官方文档尝试 `git worktree remove --force`，git 不认识或非 git 路径保留，且绝不删除 hook 分支。agent/workflow 始终保留 hook-created worktree。
- `ExitWorktreeTool` 与 `WorktreeExitDialog` 在失败时不得记录退出成功或显示 exiting anyway；恢复 active worktree cwd 与可重试 session/config，重试成功恰好一次提交。
- cleanup 成功不等于目录已删除：最终目录仍存在时返回 kept，Tool/Dialog 均不得显示 removed/discarded 或记录 `tengu_worktree_removed`；自动和手动路径都以同一真实结果决定统计与文案，并在终止 tmux、恢复 cwd、record exit 后恰好提交一次成功 onDone。

## 6. 现状验收标准

1. 14 个事件的 schema、matcher、输出与阻断均由真实消费者验证，不能只调用 executor 或检查矩阵文本。
2. ConfigChange 慢 hook + 连续写入不会 reload 旧内容；FileChanged/CwdChanged 的显式空列表、迟到事件和 A/B owner 行为正确。
3. `register_repo_root` 真实更新权限/sandbox 并后台触发；启动、Permissions、重复/嵌套目录不触发。
4. SubagentStart spawn/resume/compact 的 context 次数正确；Stop/SubagentStop 数组来自父 session 真实在途任务，A/B 不串值。
5. TaskCreated/Completed/TeammateIdle 的工具错误、任务文件、反馈与 idle 优先级符合基线。
6. Elicitation hook 早退不执行 Result；用户响应可改写，decline/cancel、schema 错误、abort 和 built-in plugin 人工确认边界可观察。
7. WorktreeCreate 的路径解析与安全失败无 git fallback；Remove 失败保留恢复状态，agent/workflow 不错误清理。
8. 全量 test/build/typecheck/design/integration/CLI/SDK smoke 和 PR CI 全绿；独立 whole-branch 0 Critical/0 Important，用户批准后才转换精确 14 项。

## 7. 代码与测试证据

以下为计划新增测试，真实创建并通过后才登记完成：

| 文件 | 计划覆盖 |
|---|---|
| `tests/wp2WorkspaceHooks.test.ts` | Instructions/Config/Cwd/File/Directory 的归并、generation、watchPaths、真实 watcher 与权限顺序 |
| `tests/wp2AgentTaskHooks.test.ts` | Subagent/Stop/Task/Teammate 输入、resume 去重、快照、block/continue 与 A/B owner |
| `tests/wp2ElicitationHooks.test.ts` | form/URL 早退、Result 改写、decline 优先级、abort、schema/plugin 边界、executor 首次 slow-parse 与初始化默认 handler 诊断 |
| `tests/wp2WorktreeHooks.test.ts` | stdout/path、安全校验、Create/Remove 失败与恢复状态 |
| `tests/integration/sdk/wp2-integration-hooks.test.ts` | 真实 dist SDK register_repo_root、Agent/Task、MCP form/URL、owner 隔离、URL/form Result 重入与 waiting/retry，以及初始/迟到 NDJSON、duplicate/orphan、RemoteIO 与 slow-parse 诊断 sink |
| `tests/integration/support/wp2-person-plugin.ts` | 本地 marketplace 精确/仿冒 pluginSource fixture；只提供 metadata，不冒充真实内建插件 live 证据 |
| `tests/integration/config-acceptance/wp2-integration-hooks.test.ts` | 真实 dist CLI/PTY workspace、Task、MCP、临时 git/非 git worktree 副作用 |

测试顺序：每组先写能证明当前缺口的 RED，再做最小 GREEN 与相邻回归；不得增加 skip、提高超时来掩盖缺陷或只断言 hook fired。真实 MCP 使用 in-process/local server，URL 使用本地假 opener；真实 worktree 使用临时目录和本地 git，不访问外部服务。

实施顺序：workspace → agent/team/task 与 Stop 守卫 → MCP elicitation → worktree → 全入口 dist → 独立 whole-branch → 用户矩阵批准。每步独立 spec/code review并提交。

## 8. 文件覆盖与相关子系统

Coverage：[`upstream-integration-hooks.yaml`](../../architecture/coverage/upstream-integration-hooks.yaml)。

本 coverage 只拥有上述计划新增辅助模块与 WP2-D 测试，其中 `elicitationDiagnosticScope.ts` 唯一登记在 `wp2-integration-adapters`，`tests/integration/support/wp2-person-plugin.ts` 唯一登记在 `wp2-integration-tests`。既有 `fileChangedWatcher.ts`、`settings/changeDetector.ts`、`claudemd.ts`、Agent/Task、`stopHooks.ts`、`elicitationHandler.ts`、`sdkControl.ts`、`worktree.ts` 继续分别由 file-tools、settings、context/memory、agent-swarms、task-system、query-core、mcp、sdk-query-sessions、plan-worktree 等原 spec 主责；本轮触及的 `structuredIO.ts`、`remoteIO.ts`、`print.ts`、`slowOperations.ts`、`AsyncHookRegistry.ts`、`attachments.ts`、`log.ts`、`errorLogSink.ts`、`client.ts` 也不重复登记，仍由原 coverage 主责。本 spec 是这些行为整改的关联 spec，不重复登记文件所有权。

## 9. 改进建议

| 优先级 | 触发场景与证据 | 建议方向 | 回归风险 | 验收方式 | 工作量 | 置信度 |
|---|---|---|---|---|---|---|
| P1 | 当前 MCP 测试把 hook 后 Result 改写当成合法行为，和二进制早退冲突 | 先修基线预期并保留真实 server 最终响应断言 | 高 | form/URL × hook/user 两阶段 A/B | M | 已证实（二进制与源码） |
| P1 | Stop/SubagentStop 缺 background/cron，进程全局 cron 不能直接用于并发 query | 新注册记录 owner session，旧记录仅宿主 fallback | 高 | 父/子 session 与 A/B query 快照 | M | 已证实（schema 与源码） |
| P1 | WorktreeRemove 失败仍清 session，可能丢失恢复信息 | 让清理结果可观察，失败保留状态 | 高 | 非零 + 目录存在/不存在组合 | M | 已证实（源码） |
| P2 | live SSH/tmux、真实账号、远程 managed 与桌面通知未执行 | 获授权后在独立环境记录 head/run URL/真实标记 | 高 | live-only 验证 | M | 已证实未执行 |

## 10. 终态验收

- 用户于 **2026-12-24** 明确批准 WP2-D 最终 spec，并授权仅将本章第 1 节列出的精确 14 项从 ignored-by-design 转为 aligned；最终验收 HEAD 为 `f66b1ca226486c5e2fb2c1ec457ee0f44689c8cc`。
- 独立 whole-branch 终审与最终 acceptance 复审均为 **Spec PASS / Code APPROVED / Ready YES / 0 findings**，Critical / Important / Minor 均为 0；最终复审证据为 `.superpowers/sdd/wp2d-final-acceptance-review.md`。
- 已登记的全量顺序单测证据为 **183 files / 1902 pass / 0 fail / 1 existing skip**；全量真实 dist SDK integration 为 **159 pass / 0 fail**，config-acceptance integration 为 **127 pass / 0 fail / 41 explicit existing skips**。install、SDK types 生成、build、typecheck、CLI `--version`/`--help` 均通过；批准前 design gate 为 0 errors / 165 既有 draft warnings。
- 矩阵终态为 **133 aligned / 580 ignored-by-design / 8 blocked / 10 excluded**；Stop 只追加守卫证据，不重复计数。原始 620 个唯一 gap IDs 不变，其他矩阵与 WP2 条目不因本批准转换。
- 全部证据均为离线 local/mock/fake、真实 dist 与本地临时文件系统证据；真实 provider、真实账号、远程 managed 服务、live SSH/tmux、桌面通知、真实内建插件及真实 OS sandbox 外部服务未执行，不声明这些范围通过。
- 本批准提交尚未 push，PR CI 由 controller 后续普通 push 后核验；本 spec 的 approved 不代表 PR CI 已通过或已合并 main。
