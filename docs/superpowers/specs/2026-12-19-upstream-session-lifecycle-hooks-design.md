---
id: upstream-session-lifecycle-hooks
batch: 2
title: WP2-B：Session 生命周期、Compact、Notification 与 Display Hooks
date: 2026-12-19
status: approved
---

# WP2-B：Session 生命周期、Compact、Notification 与 Display Hooks

## 1. 问题与约束

WP2-B 负责 7 个审计对象：`SessionStart`、`SessionEnd`、`Setup`、`PreCompact`、`PostCompact`、`Notification` 六个当前 ignored 条目，以及仅作回归守卫的 `MessageDisplay` 已 aligned 条目。目标是在真实 CLI、print、classic SDK、compact 和 notifier 消费者上对齐上游 2.1.311，而不是只补 executor 或修改矩阵。

现有事件名、schema 和多数 trigger 已存在，不能把问题描述成协议空白。真实缺口包括：SDK 没有完整 SessionStart/End 生命周期；`pendingInitialUserMessage` 是进程全局单值；SessionStart 的 `fork/sessionTitle/reloadSkills/session_title` 与 resume/fork cache 输入未完整接入；PreCompact block 未阻止 compact；Notification 没有合法 `terminalSequence` 消费；MessageDisplay 的 REPL final 批和非交互/SDK 链不完整。

约束：复用 WP2-A 的 owner context、ALS、async registry、错误边界与 cleanup；复用现有 executor、session storage、compact、notifier 和 print/REPL，不新建第二套 hook 协议或中央 runtime。不得把 callback 被调用当成真实消费者通过，不得用 skip、假断言或矩阵状态冒充完成。真实 provider、账号、桌面通知和 live-required 验证未执行就不得写成通过。

## 2. 设计理由与备选方案

| 方案 | 内容 | 取舍 | 决策 |
|---|---|---|---|
| A：复用 owner + 事件适配器 | SessionStart 聚合、SessionEnd once lease、交互/非交互 display adapter、executor 内 terminalSequence | 与上游组件形状一致，保留现有 trigger 和协议，回归范围可控 | **采用，用户已批准** |
| B：统一 Session 中央 runtime | 用新编排器接管 7 个事件的队列、生命周期和输出 | 边界集中，但需重写 CLI/SDK/compact/notifier，形成第二套执行路径 | 不采用 |
| C：逐调用点局部修补 | 分别在 SDK、print、REPL、compact、notifier 内补逻辑 | 初期改动少，但全局侧通道、重复清理和输出分叉无法根治 | 不采用 |

### 三层证据与决策表

| 决策 | 官方文档/冻结 inventory | 2.1.311 本机二进制与离线 probe | 本仓库真实契约与结论 |
|---|---|---|---|
| WP2-B 是 6 个转换项 + 1 个守卫 | 冻结 inventory 含 7 个事件身份 | 二进制含全部事件与输入/输出 schema | 只转换 6 个 ignored；MessageDisplay 不重复计数 |
| SessionStart 完整字段 | SessionStart 文档列出 `fork/session_title/sessionTitle/reloadSkills` 和 resume/fork 四项 cache 输入 | 二进制 `SessionStartHookInputSchema`、`jre`、`BJo` 均含这些字段；probe 证实 initial→显式 prompt 两 turn | 当前 schema/聚合缺字段，WP2-B 必须补齐；cache 只从 resumed transcript/model/cache-TTL 推导 |
| SessionStart 不阻塞 | 文档规定同步 hook 完成后才发送 prompt，blocking 不是 decision control | `jre` 聚合 rows/context、initialUserMessage、title、watch/reload；显式 prompt 可越过 async | 保留现有 trigger，owner 化侧通道；迟到 initial 不得插到已开始的 prompt 前 |
| Setup 的 additionalContext | 当前在线文档称 Setup 丢弃 additionalContext | **2.1.311 二进制 `GWs` 明确聚合 additionalContexts 为 hook attachment** | 与当前文档冲突；本基线以二进制实际行为为准，保留并验收现有聚合，不跟随较新文档删除 |
| PreCompact block | 文档明确 exit 2 或 decision=block 阻止 compact | 二进制有 `blockedBy`、proactive/reactive skip 和 `Compaction blocked by PreCompact hook` | 当前只合并成功 stdout、未返回 blockedBy；必须阻止 compact，blocked stdout 不得进入 instructions |
| Notification 输出 | 文档明确不可 block/修改通知，丢弃 systemMessage/continue，保留 terminalSequence | 二进制 `uL` 丢弃普通结果，executor 统一校验并发射 terminalSequence | 原审计的“补 Notification additionalContext 注入”不成立；本包不注入模型，只实现合法终端副作用和真实观察 |
| MessageDisplay 非交互 | 文档规定每 assistant 一次、index=0/final=true/full text | 二进制 `Cgs` 克隆 assistant，首 text block 放 replacement、后续 text block 置空；离线 probe 证实 text/json/json-verbose/stream-json 均显示 replacement | 当前只覆盖默认 print success；增加共享非交互 transform 并接 SDK/各 print 形式 |
| Display 原文边界 | 文档称 transcript 与模型输入保留原文 | probe：transcriptOriginal=true、transcriptReplacement=false；第二请求含 ORIGINAL、无 DISPLAY_REPLACED | 只转换发射给消费者的副本，不回写内部 messages/transcript；result 同步替换 |
| verbose 行为 | 当前在线文档称 verbose 显示原文 | **2.1.311 probe 的 json-verbose assistant/result 仍是 replacement** | 与当前文档冲突；本基线以 probe 为准，不新增 verbose 例外 |
| SessionEnd | 文档列出 5 个有效 reason、1.5s 默认与总预算；未逐一枚举 SDK return/close/abort | 二进制 `WUt` 用 `raiseSessionEnd({reason,boundMs,end})`；print/init-only probe 均以 `reason=other` 执行 | SDK 的 armed/once 映射是基于通用契约与现有 cleanup 的保守设计，不冒充上游 SDK 实测；未进入 SessionStart 的初始化失败不触发 |
| terminalSequence | 仅 OSC 0/1/2/9/99/777 与 BEL；OSC 9 数字开头仅限 9;4 progress | 二进制 `Tje` 校验，非法值固定诊断，executor 内 `vje` 发射 | 新增共用 sanitizer/writer，不经 notifier 再解释 hook JSON；writer 失败不改变主结果 |
| REPL display 批处理 | 每条消息完整行批次，final 恰好一次且可为空 delta | 二进制 `kgs` 有 appendChain、100ms flush、最多 3 个 in-flight、final 等待 | 当前每个 text_delta final=false；需独立 per-message 状态机而非给最后一个 delta 猜 final |

证据锚点：冻结 `fixtures/upstream-config/2.1.311/inventory.json` 的官方文档 hash；官方 hooks 文档的 SessionStart、Setup、PreCompact、PostCompact、Notification、MessageDisplay、SessionEnd、terminalSequence 小节；本机 2.1.311 二进制 `/tmp/wp1-upstream/package/claude`（SHA-256 `85d8c08707fcfd1e78ffa0204eefbc6ec9e4fe22f375fb2767ef85d957ed3161`）；本仓库 `sessionStart.ts`、`hooks.ts`、`sdkQuery.ts`、`compact.ts`、`notifier.ts`、`print.ts`、`REPL.tsx`。上游 probe 使用合成 key、本地 mock、临时 HOME 和临时 hook，不访问真实 API，不提交完整私有文档、二进制或真实路径。

## 3. 目标与非目标

### 目标

- 在真实消费者完成 SessionStart/End、Setup、Pre/PostCompact、Notification 的 2.1.311 行为，并修复 MessageDisplay 守卫缺口。
- SessionStart 的 initialUserMessage/title/watch/reload/cache payload 不跨 query；SessionEnd 在 armed 后跨所有终态恰好一次。
- REPL 与所有非交互输出形式只替换显示副本；transcript 与下一模型请求保留原文。
- 独立终审和用户批准后，矩阵由 **111 aligned / 602 ignored** 变为 **117 aligned / 596 ignored**，8 blocked / 10 excluded 与原始 620 IDs 不变。

### 非目标

- 不实现 WP2-C 的 Pre/PostModelSwitch、模型切换队列或 Query result 的全局 usage/cost 并发归因。
- 不实现 WP2-D 的 FileChanged、agent/team/task、MCP elicitation 决策或 worktree；SessionStart 只验 watch 注册，MCP 仅作 Notification 的本地 trigger double。
- 不执行真实 provider、真实账号、桌面通知、企业系统或 live-required 验证。
- 不因当前在线文档与 2.1.311 二进制冲突而静默引入较新版本的删除或新增语义。

## 4. 架构、模块与数据流

### 4.1 架构与资源边界图

```text
CLI / print / classic SDK / compact / notifier
                    │
                    ▼
        当前 owner 的 session/config/hooks
                    │
          ┌─────────┴──────────┐
          ▼                          ▼
 SessionStart 聚合器      MessageDisplay adapter
 rows/context/title       REPL: per-message chain
 initial/watch/reload     headless: completed-message copy
          │                    │
          ▼                    ▼
 首个 prompt / 后续 turn    仅消费者显示副本
          │                    │
          ▼                    ▼
 SessionEnd once lease     transcript/model 原文不变
 armed → shared Promise
          │
          ▼
 Setup / Compact / Notification 现有 trigger
          │
          ▼
 executor → block/stdout/terminalSequence → 真实消费者
```

模块边界：

- `src/utils/sessionStart.ts`：保留 `HookResultMessage[]` 聚合接口；pending initial/title/watch/reload 使用当前 query scoped store。host CLI 使用 host scope，classic SDK 使用 query scope。
- `src/utils/hooks/messageDisplay.ts`：新增交互 per-message 状态机与非交互 completed-message transform；不拥有 transcript 或模型输入。
- `src/utils/hooks/terminalSequence.ts`：新增 allowlist 校验和注入 writer；executor 调用，notifier 不重复解析 hook 输出。
- `src/utils/sdkQuery.ts`：在 session/config/hooks 就绪后、commands/tools 构建前执行 SessionStart；initialUserMessage 先于调用方 prompt；SessionStart 阶段完成后 arm SessionEnd once lease。
- `src/cli/print.ts`、`src/screens/REPL.tsx`：接入共享 display adapter；print/SDK 在 assistant 发射前执行 hook，response 先于 assistant。
- `src/services/compact/compact.ts`：消费 PreCompact `blockedBy`，保留 proactive/reactive 的原错误边界；PostCompact 不改 summary。
- `src/services/notifier.ts`：保留通知 channel 语义；`notifications_disabled` 仍先执行 hook，terminalSequence 由 executor writer 发射。
- `src/entrypoints/sdk/coreSchemas.ts` 与对应 hook 类型：补齐基线已有输入/输出字段，不创建平行协议。

### 4.2 关键流程与失败路径

**SessionStart / SessionEnd**

```text
初始化 owner/config/session/hooks
→ resolve startup / resume / fork / clear / compact 输入
→ SessionStart 同步部分与 async registry
→ additionalContext/plain stdout 进入首请求
→ initialUserMessage（若有）作为首个独立 turn
→ 调用方 prompt 作为下一 turn
→ commands/tools 构建与正常 query
→ result / 后段初始化失败 / return / close / abort
→ 已 armed 的 SessionEnd shared Promise
→ 其余 owner-local cleanup
```

- 显式 prompt 可越过后台 async SessionStart；迟到的 initialUserMessage 只能排为后续独立 turn，不能插入已开始的 prompt 前。无显式 prompt 的非交互启动必须等启动聚合后才能决定是否无输入。
- 启动聚合失败清理当前 owner 的 initial/title/watch/reload 待交付值。插件加载失败按现有降级语义继续。
- SessionStart 尚未完成时初始化失败不执行 SessionEnd；完成后失败执行一次。interrupt 只结束当前 turn，不触发 SessionEnd。
- SessionEnd 使用独立 cleanup signal 和总预算，不被已 abort 的 turn signal 立即取消；return/close/abort/cleanup retry 共享同一 Promise，不重复执行。单 hook 失败不覆盖首个业务/初始化错误。

**Setup / Compact / Notification**

```text
--init-only: Setup(init) → SessionStart(startup) → SessionEnd(other)
-p --init: Setup(init) → SessionStart → initial/prompt turns
-p --maintenance: Setup(maintenance) → SessionStart → maintenance flow
普通 print: 不触发 Setup

PreCompact → block? → summary → SessionStart(compact) → PostCompact
                     └→ manual: 显示原因并停止
                     └→ proactive auto: 跳过并继续 uncompacted
                     └→ reactive auto: 原 context-limit 错误失败

Notification trigger → matcher → hook → 合法 terminalSequence writer
                     → notifications_disabled 仍执行 hook
                     → 普通通知 channel 保持原语义
```

- PreCompact 只有 `succeeded && !blocked` 的 stdout 可合并为 instructions；单 hook stdout 10,000 字符上限并附截断标记。systemMessage/continue 不注入。
- PostCompact stdout 只形成用户显示，不替换 compact_summary，无 decision control。
- Notification 不 block、不修改通知、不注入 additionalContext；普通失败不影响通知主流程。

**MessageDisplay**

```text
REPL stream → per-message raw buffer → 完整行/100ms flush
            → appendChain → 最多 3 in-flight → final（可空 delta）
            → 替换当前显示批，失败批回退原文

print/SDK completed assistant → full text/index=0/final=true
            → hook → response → assistant 副本
            → 首 text block=replacement，后续 text block=""
            → 非 text block 保留 → result 同步 replacement
```

- `displayContent` 是否应用以 `!== undefined` 判定，空字符串是合法 replacement。缺省、非法输出、exit 2、异常或 timeout 显示原文。
- 交互 abandoned 后不再发射；final 等待 appendChain，某批失败只回退该批。非交互 transform 失败返回原 assistant 副本。
- 不回写内部 messages/transcript；下一模型请求只看到原始 assistant 文本。

**terminalSequence**

- 只接受 OSC 0/1/2/9/99/777 与 BEL；OSC 9 body 数字开头仅允许 `9;4` progress 形式。完整值可以是多个合法序列的连接。
- 非法值丢弃并记录固定、有界、无原始序列诊断。writer 由 host/SDK 当前 owner 注入；writer 失败只记录诊断，不改变通知、SessionEnd 或 query 主结果。

### 4.3 核心对象生命周期七列表

| 对象 | 创建 | 首次激活 | 正常运行 | 更新/刷新 | 失败 | 释放/清理 |
|---|---|---|---|---|---|---|
| SessionStart 聚合 | owner 的 session/config/hooks 就绪后 | 首次 startup/resume/fork/clear/compact | 聚合 rows/context/initial/title/watch/reload | 每次 source 新建；async 可迟到 | 清当前 owner 待交付值，保留主错误 | 阶段完成后 armed SessionEnd |
| Resume cache 输入 | 有 resumed messages 时 | SessionStart payload 构造前 | 从最后响应、token、cache TTL/model 推导 | 每个 resume/fork 重算 | 无响应时省略，不伪造 | 聚合结束释放引用 |
| Initial/title/watch/reload 侧通道 | 当前 scoped store | hook 产生对应输出 | initial once consume；title 限定 source；watch/reload 应用 | 迟到值走后续通道 | 不跨 owner，不回填其他 session | startup/cleanup 清除 |
| SessionEnd once lease | SessionStart 阶段完成后 armed | 首个 query 终态 | 所有终态共享 Promise | 不刷新、不重复 arm | 有界诊断，保留首个业务错误 | 完成后禁止再次执行；cleanup retry 跳过 |
| Display message state | assistant message_start / completed message | 首批或唯一非交互批 | raw buffer、appendChain、replacement copy | index 递增，final 一次 | 当前批回退原文；非交互返回原副本 | final/abandoned 后释放并禁止迟到发射 |
| Compact hook 结果 | manual/auto/partial/reactive compact | Pre/Post trigger | blockedBy、instructions、display、summary | 每次 compact 新建 | block 阻止；reactive 保留原 API 错误 | compact 结束释放，不写回 hook stdout 为 summary |
| Notification side effect | notifier/elicitation 等真实 trigger | matcher 命中 | 原通知 channel + 合法 terminalSequence | 每个 notification 新建 | 普通 hook 失败不阻断 | writer 结束释放；无模型 context 残留 |

## 5. 失败语义与工程取舍

### 5.1 SessionStart

- `source` 为 `startup/resume/clear/compact/fork`；`model`、`agent_type`、`session_title` 可选。
- `resume/fork` 且 transcript 有最后 assistant 响应时，提供 `seconds_since_last_response`、`context_tokens`、`prompt_cache_likely_expired`、`estimated_cache_write_usd`；无最后响应或无法计算时省略，不从 WP3 全局 usage/cost 猜测。
- `additionalContext` 与 plain stdout 进入首请求；`initialUserMessage` 是首个独立 user turn，显式 prompt 紧随其后。`sessionTitle` 仅在 startup/resume/fork 应用，晚到插件的 initial/title 忽略。
- `watchPaths` 仅接受绝对路径并进入现有动态 watcher；`reloadSkills:true` 在 SessionStart 完成后、commands/tools 使用前使当前 owner 重新发现 skills/commands。
- blocking 不阻止 session；普通失败隔离并保留有界诊断。

### 5.2 SessionEnd / Setup

- SessionEnd reason 仅 `clear/resume/logout/prompt_input_exit/other`；不发送已删除的 bypass 值。普通 decision JSON 被丢弃，合法 terminalSequence 保留。
- 默认每 hook/总预算 1.5s；非插件 per-hook timeout 可把总预算提高到最高 60s，`CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS` 可覆盖并同时成为无显式 timeout hook 的默认值。插件 timeout 不提高总预算。
- Setup 仅 `init/maintenance`；普通 print 不触发。不可 block，stdout/stderr/exit 可由 stream-json `hook_response` 观察。additionalContext 按 2.1.311 二进制聚合，当前文档冲突保留决策记录。
- `--init-only` 成功不输出 conversation 文本，但 Setup/SessionStart/SessionEnd 的临时 marker 必须证明顺序与清理。

### 5.3 PreCompact / PostCompact / Notification

- PreCompact 的 exit 2 或 `decision:block` 产生 blockedBy；blocked stdout 只用于显示原因，不进入 instructions。manual 停止并显示原因，proactive auto 跳过，reactive auto 保留原 context-limit 错误。
- 成功且未 block 的 stdout 按 hook 顺序合并为 compact instructions；其他 systemMessage/continue 被丢弃。
- PostCompact 接收原 compact_summary，stdout 仅显示，顺序为 PreCompact→summary→SessionStart:compact→PostCompact。
- Notification matcher 使用 notification_type；`notifications_disabled` 只关闭通知 channel，不关闭 hook。不可 block/修改通知，systemMessage/continue/additionalContext 不注入模型，合法 terminalSequence 仍执行。

### 5.4 MessageDisplay 守卫

- REPL 每批为完整行，100ms flush，最多 3 个 in-flight；每条消息恰好一个 final，结尾为换行时 final delta 可为空。
- print/classic SDK 每条 assistant 只执行一次，index=0/final=true/delta=全部 text block 拼接。`turn_id` 在同一 turn 内稳定，`message_id` 是该 assistant 的新 UUID、不是 API `msg_…` id。replacement 写首 text block，后续 text block 置空，非 text block 保留。
- text/json/json-verbose/stream-json/classic SDK 的可见 assistant 与 result 使用 replacement；transcript 和下一模型请求保留原文。该行为以 2.1.311 probe 为准，不采用当前文档的 verbose 例外。
- 无文本/tool-only 消息不触发；默认 timeout 10s，失败回退原文；systemMessage/continue 丢弃。

## 6. 现状验收标准

1. SessionStart 的 initial-only 与 initial→显式 prompt 两 turn、五种 source、title、cache 四项、reloadSkills/watch 均由真实消费者验证；A/B 不共享任何待交付值。
2. SessionEnd 在 SessionStart 前初始化失败时不触发，后段失败时触发；normal/return/close/abort 恰好一次，interrupt 不触发，cleanup retry 不重复；print marker 在 result 后，init-only marker 在 Setup/SessionStart 后、进程退出前（init-only 不伪造 conversation result）。
3. Setup 仅在合法 flag 运行，普通 print 负例无 Setup；stream-json 可观察 stdout/stderr/exit，additionalContext 按基线进入真实后续请求。
4. PreCompact block/exit 2 在 manual/proactive/reactive 有各自真实结果，blocked stdout 不进入 instructions；成功 stdout 合并与 10k 截断正确。PostCompact 不改 summary，顺序完整。
5. Notification 在 notifications_disabled 下仍执行，matcher 与本地权限/elicitation trigger 正确；合法 terminalSequence 到达 writer，非法值无原序列泄漏，通知主流程不被改变。
6. MessageDisplay 的 REPL 多批/final/空 delta/abandoned，以及所有非交互形式的 assistant/result replacement、空 replacement、非 text block、失败/timeout 均有断言；transcript 与下一请求原文不变。
7. 所有测试使用本地 mock、隔离 HOME/config、临时命令和文件；全量 test/build/typecheck/integration/design/final/roadmap/diff 全绿。
8. 每任务独立 spec/code review，最终 whole-branch 0 Critical/0 Important；用户批准后才转换精确 6 个 ignored 条目。

## 7. 代码与测试证据

以下为计划新增测试，真实创建并通过后才登记为完成：

| 文件 | 计划覆盖 |
|---|---|
| `tests/wp2SessionStartHooks.test.ts` | 五种 source、聚合字段、cache 推导、initial/title/watch/reload、async 迟到与 A/B |
| `tests/wp2SessionEndHooks.test.ts` | armed/once、初始化前后失败、终态、timeout、cleanup retry、terminalSequence |
| `tests/wp2CompactNotificationHooks.test.ts` | compact block/stdout/summary/顺序、Notification matcher/channel/terminalSequence |
| `tests/wp2MessageDisplayHooks.test.ts` | 交互状态机、非交互 transform、空 replacement、非 text block、失败回退 |
| `tests/integration/sdk/wp2-session-lifecycle.test.ts` | 真实 dist SDK startup/resume/fork、initial 两 turn、SessionEnd、display、A/B |
| `tests/integration/config-acceptance/wp2-session-lifecycle.test.ts` | 真实 dist print/init/maintenance/compact/PTY、各输出形式与 transcript/model 边界 |

实施顺序：SessionStart 聚合与 SDK 生命周期 → SessionEnd/Setup → Compact/Notification/terminalSequence → Display → dist/全量回归 → 独立终审与矩阵。每步 RED→最小 GREEN→回归→独立 spec/code review→提交。

## 8. 文件覆盖与相关子系统

Coverage：[`upstream-session-lifecycle-hooks.yaml`](../../architecture/coverage/upstream-session-lifecycle-hooks.yaml)。

既有 `hooks.ts`、`sdkQuery.ts`、`sessionStart.ts`、compact、notifier、print/REPL、session storage 和 commands 继续由原 spec 主责；本 coverage 只登记新增 display/terminalSequence 辅助模块与 WP2-B 测试，避免重复拥有文件。WP2-C/D 和其他子系统不在本 coverage 中登记完成。

## 9. 改进建议

| 优先级 | 触发场景与证据 | 建议方向 | 回归风险 | 验收方式 | 工作量 | 置信度 |
|---|---|---|---|---|---|---|
| P1 | WP2-C 需要模型切换与 cache/token 的下一请求状态机 | 另写 WP2-C spec，区分执行 timeout 和 prompt 边界等待 | 高 | mock switch、第二请求、latest-only | L | 已证实范围 |
| P1 | WP2-D watcher/agent/team/task/MCP/worktree 跨多个子系统 | 另写 WP2-D spec，按垂直切片独立验收 | 高 | 离线 fixture 与真实消费者 | L | 已证实范围 |
| P2 | 当前在线文档在 Setup additionalContext、verbose display 上与 2.1.311 不同 | 保留本 spec 的基线冲突表；升级基线时重新取证，不静默沿用 | 中 | 新基线文档+二进制+probe 三层对照 | M | 已实测冲突 |
| P2 | 真实桌面通知、provider、账号与 live-required 尚未执行 | 获授权后单独记录 head、环境、run URL 和真实标记 | 高 | 隔离 live 环境 | M | 已证实未执行 |

## 10. 终态验收（2026-12-20）

| 验收项 | 终态记录 |
|---|---|
| 用户批准 | 用户已明确批准 WP2-B 最终 spec，并授权精确 6 条矩阵转 aligned、登记 approved 及后续真实 CI；不合并 main |
| 最终整改 HEAD | `de88338ee0c54fb64edeec3393e2a491e15df8f0`（`Fix WP2-B resume fork and reload races`，本次终态记录前的代码 HEAD） |
| 独立终审 | `final-rereview2.md`：Spec PASS / Code APPROVED / Ready YES，Critical / Important / Minor = 0 / 0 / 0，Finding 总数 0 |
| 全量测试 | 最终 `bun run test` 退出码 0：171 files / 1588 pass / 0 fail / 1 skip，无 `Failed test files`；首次 `openBackends` 环境/flake 观察经单文件与完整重跑恢复，未改写为首次通过 |
| focused 测试 | 90 pass / 0 fail：config/REPL/SDK integration 49 pass，Display/SessionStart/SessionEnd unit 41 pass |
| 真实运行证据 | 本地 mock、隔离 HOME/project 下的真实 dist SDK/CLI 与 PTY 已执行；覆盖 resume/fork chooser、REPL `/branch`、立即动态 skill 提交、compact、Notification writer 与 display 边界 |
| 矩阵终态 | 只转换 `SessionStart`、`SessionEnd`、`Setup`、`PreCompact`、`PostCompact`、`Notification`；117 aligned / 596 ignored / 8 blocked / 10 excluded，原始 620 IDs 与 MessageDisplay 不变 |
| 未执行边界 | 真实 provider、真实账号、桌面通知和 live-required 验证均未执行；本验收不将 mock/offline/PTY 证据写成 live 通过 |
