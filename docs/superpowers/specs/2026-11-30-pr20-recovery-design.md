---
id: pr-20-recovery
batch: 7
title: PR #20 完整恢复与十项回归修复设计
date: 2026-11-30
status: draft
---

# PR #20 完整恢复与十项回归修复设计

## 1. 背景与目标

PR #20 合入 112 个提交、229 个文件后，合并后审计登记了十项由该 PR 引入的 correctness 回归。PR #21 已通过 `9c5f295` 撤回这些代码，同时通过 `72a9757` 保留审计报告。当前远程 `main` 为 `10f4354`，其代码树与 PR #20 前的 `84268f0` 一致，只增加审计文档。

本设计的目标是在一个恢复总 PR 中：

1. 恢复 PR #20 head `daba14c` 的全部有效整改，而不是只恢复四个 P1 所在文件。
2. 修复 `B3-memory-07`、`B2-session-persistence-05`、`B1-context-compaction-04`、`B3-auth-04` 四个 P1，以及其余六项 P2。
3. 每项修复先取得针对恢复基线的真实 RED，再取得修复后的 GREEN。
4. 保留原审计基线和 Finding 历史，不把 mock/offline 结果写成 live 证据。

### 1.1 固定提交与分支

| 项目 | 固定值 |
|---|---|
| 工作分支 | `restore/pr-20-remediation` |
| 分支起点 | `10f43540b36492f875f8a7922057b6857de408ba` |
| 恢复操作 | `git revert 9c5f295`，不是 revert 整个 PR #21 merge |
| 保留审计提交 | `72a9757` |
| 恢复参照 | PR #20 head `daba14cf5c4c5128e00d32e89bf611c2bb203565` |
| 缺陷证据 | `docs/status/design-docs-completeness-audit/pr-20-post-merge-audit.md` |

只 revert `9c5f295` 可以同时恢复 PR #20 代码并保留审计文档。若 revert PR #21 的 merge commit，会连同审计提交一起撤回，因此不采用。

## 2. 范围与非目标

### 2.1 范围

- 恢复 PR #20 的源码、测试、coverage、spec 和工程变更。
- 修复审计报告中的十个 Finding，并更新对应主责 spec 的决策表、失败路径和测试证据。
- 保持单个恢复总 PR；PR 内提交按 memory、session、context、auth、attachments、bridge、skills、keychain 分组。
- 最终检查恢复分支与 `daba14c` 的差异只允许来自审计文档、spec/plan 和十项修复。

### 2.2 非目标

- 不重新分批合入多个恢复 PR；用户已明确选择单个恢复总 PR。
- 不新增另一套 context、session 或 memory 状态模型。
- 不批量把任何主责 spec 从 `draft` 改为 `approved`；spec 状态需要独立用户审阅。
- 不修改原始 Finding、rejected 记录或 234 项历史统计。
- 不声称 native messaging、bridge、扩展配对、真实 OAuth、真实 Keychain、真实模型或其他私有协议 live 兼容。
- 不处理审计最终十项之外的新重构；共享代码合并只服务于消除本次回归所需的双状态路径。

## 3. 上游与仓库证据决策表

官方文档于设计阶段读取；本机上游二进制固定为 `/opt/homebrew/Caskroom/claude-code/2.1.212/claude`，版本 `2.1.212`。实时文档可能描述更新版本，不能据此声称旧二进制具有相同实现。`strings` 未命中只表示没有该符号证据，不证明行为不存在。

| 决策 | 选择 | 证据 |
|---|---|---|
| 恢复方式 | revert `9c5f295`，保留审计提交 | PR #21 历史和 `84268f0..10f4354` diff 证明代码已回到 PR 前，仅多出审计文档 |
| Memory containment | 共享 helper；相等或 `root + sep`；失败关闭；containment/scanner/read 保留 native realpath，NFC 仅用于 readFileState suppression/marking key | [memory](https://code.claude.com/docs/en/memory.md) 规定跨会话 memory 语义但未规定 symlink 算法；2.1.212 `strings` 未命中新 validator；PR head `realPathContainment.ts:57-82` 已有分隔符边界；`3a8501c` 共享修复与 `1f3e268` 跨平台修正；Linux overlayfs RED headers `[]`→最终 18 pass/0 fail |
| Session append | 保留跨进程锁，初始化用 `wx`，仅 EEXIST 容忍；直接 wx EACCES 传播且 sentinel 字节不变 | [session-storage](https://code.claude.com/docs/en/agent-sdk/session-storage.md) 要求按批次 append、恢复顺序和同 key 并发序列化；2.1.212 `strings` 的 `appendToFile` 使用 `appendFile(..., mode:384)`；本仓库没有直接 session-lock stub 契约；`3d8b4e82` direct-wx RED/GREEN 与 18-pass concurrency |
| Context restore | 恢复数据注入 QueryEngine owner，cleanup 重置同一 owner；headless 多轮复用 owner，fork 用 `sessionId:null` 继承源 transcript | [context-window](https://code.claude.com/docs/en/context-window.md) 和 session-storage 的 post-compaction chain 规定摘要/恢复语义；旧二进制未命中新 class；PR head `persist.ts:56-102` 已提供目标 state 恢复函数；`a9a0846` 的真实 constructor fork RED/GREEN 明确三态 sentinel |
| Microcompact owner | API producer/consumer 使用同一 session；当前 model/gate 每次读取；默认 profile 显式 skip，启用 profile 必须执行 | [prompt-caching](https://code.claude.com/docs/en/prompt-caching.md) 提供缓存前缀语义；旧二进制未命中新 session 符号；PR head `claude.ts:1528-1529,2832` 仍消费 legacy 状态，是直接断链证据；`de107a0` 记录 profile-aware 默认/启用实测 |
| OAuth listener | 幂等注册的持久 request listener；`authorizationSettled` 后重复 callback 返回 ended 409，保留首个 pending response | [authentication](https://code.claude.com/docs/en/authentication.md) 规定浏览器授权、重定向/手工 code 和完成提示，不规定 listener 基数；旧二进制未得到 listener 片段；PR head `auth-code-listener.ts:125-175` 与 `3d3682c` localhost 终态回归是仓库契约证据 |
| Attachments deadline | 每 producer 限时，保留 fulfilled，清理 timer | [mcp](https://code.claude.com/docs/en/mcp.md) 不规定 attachment partial-result 语义；旧二进制只命中 `getAttachments` 符号；本仓库 `utils/sleep.ts:withTimeout` 提供清理语义 |
| Skills 热更新 | 回调注册先于空路径返回 | [skills](https://code.claude.com/docs/en/skills.md) 明确添加/编辑/删除后当前会话更新，且嵌套 skill 首次使用后保持可用；旧二进制未命中新回调；PR head `skillChangeDetector.ts:88-154` 显示 return 顺序 |
| Bridge pointer | lexical write；canonical 仅作兼容读取/残留清理 | 2.1.212 `strings` 显示 `writeBridgePointer` 与 `readBridgePointer` 都直接调用同一路径函数，没有 write-only canonicalize；external-stubs 无 bridge-pointer 私有协议契约 |
| Keychain marker | 缺失时先完整写进程唯一临时文件，再 atomic hard-link 发布；读写版本一致性保护 | [authentication](https://code.claude.com/docs/en/authentication.md) 规定 macOS Keychain、0600 fallback 和配置目录隔离，不规定 cache marker；旧二进制未命中 marker；PR head `macOsKeychainStorage.ts` 的 null-version 分支是直接缺陷证据；用户批准的 `7bfe8c3` publication 与六条 mkdir/fallback RED 是实际决策证据 |

## 4. 架构与生命周期

### 4.1 架构与资源边界图

```text
main 10f4354
  └─ revert 9c5f295 → 恢复 daba14c 全量代码
       ├─ MemoryPathValidator → 共享 realPathContainment → 本地记忆文件
       ├─ SessionFile → exclusive create → per-file lock → O_APPEND JSONL
       ├─ sessionRestore → ResumeResult → QueryEngineConfig
       │                         └─→ ContextCollapseSession.state
       ├─ query.ts → ToolUseContext/internal Options → MicrocompactSession
       │                                      └─→ API cache_edits 同一 owner
       ├─ AuthCodeListener → localhost HTTP → authorizationSettled/单次授权终态
       ├─ attachment producers → per-producer deadline → allSettled
       ├─ skill dynamic-load event → cache invalidation + subscribers
       └─ Keychain read → complete-temp + hard-link marker/version check → TTL cache
```

资源边界：文件路径验证只负责本地 containment；session lock 只保护同一 transcript；context/microcompact 状态只属当前 QueryEngine；OAuth listener 只处理本地授权回调；attachment deadline 不宣称取消底层 MCP；bridge 兼容代码不声明私有协议兼容。

### 4.2 关键流程与失败路径

1. **恢复流程**：revert 撤回提交后，先运行新增测试确认十项缺陷可复现；只有记录 RED 后才修改实现。
2. **Memory**：lexical 检查→deepest-existing realpath→root realpath→相等/分隔符包含。任何无法验证、逃逸、dangling 或 ELOOP 都拒绝；首次 missing root 保留合法创建路径。containment/scanner/read 不改写 native I/O path；只有 relevant-memory suppression lookup 与 survivor readFileState marking 使用 `expandPath` 的 NFC 兼容 key。
3. **Session**：加锁遇到文件缺失→`wx` 创建→EEXIST 接受竞争结果→重新加锁→append。权限和其他 I/O 错误直接传播；direct-wx EACCES 必须到达调用方且 sentinel 字节不变，不得进入 truncating `w` 或成功 append。
4. **Context restore**：从 transcript 提取 commits/snapshot→按 sessionId 过滤→恢复 owner state→首次 query 投影。headless 每个 `ask(...)` 在 `finally` 回传实际 engine owner，后续 prompt 复用而不重放 restore；fork 仅以 `sessionId:null` 取消源 transcript 过滤，新写入仍使用 fresh session。compact 时取消/失效 active spawn 并清空当前 owner 的 commit/staged/nextId 契约状态；legacy `/context` 投影也读取同一 legacy owner。
5. **Microcompact**：当前 model/gate→共享 pipeline 写 session state→API 从同一 session consume/pin→成功后写同一 sent marker。禁止注入 session 后又回退到 module global。
6. **OAuth**：无关请求仅 404；合法 callback 进入已有 state/code 校验；成功或终态 reject 设置 `authorizationSettled`，之后重复 callback 返回 ended 409 且不替换 pending response；server error 关闭并 reject。
7. **Attachments**：每个 producer 同时开始并有独立 deadline；按时完成项进入结果，超时项成为 settled rejection；所有 timer 在 settle 后清理。迟到 I/O 不再纳入当前结果。
8. **Skills**：初始化先注册 dynamic-load callback，再计算 watch paths；空目录不能阻止缓存清理和通知。
9. **Keychain**：无 marker 时以 `wx`/0600 完整写 PID+UUID 唯一临时文件，再 `linkSync` 原子发布；竞争失败者收到 `EEXIST` 后读取完整既有 marker；其他 mkdir/write/link 失败返回 `null` 并保留 Keychain/stale/null fallback；`finally` 清理临时文件。凭据读取前后版本不一致则不缓存，正常相同版本走 TTL；touch 更新仍用 temp+rename。

### 4.3 核心对象生命周期七列表

| 对象/资源 | 创建与初始化 | 主责 owner | 共享/隔离 | 恢复/重置 | 失败路径 | 清理与验证 |
|---|---|---|---|---|---|---|
| Memory path | 首次扫描/写入前验证，native realpath 用于实际 I/O | memory | 每个 root 独立；readFileState key 在 suppression/marking 时 NFC 兼容 | root 缺失允许合法创建 | 逃逸、dangling、ELOOP fail closed；不得把 NFC path 当 native I/O | 文件/目录 symlink + macOS/Linux native NFD read 与 cache-key 测试 |
| Transcript 文件 | `wx` + 0600 | session-persistence | 同 key 跨进程串行，不同 key 隔离 | append 错误保留旧内容 | EEXIST 正常，direct-wx EACCES 等其他错误抛出且 sentinel 字节不变 | 双进程、legacy stat 与 direct-wx 错误注入测试 |
| ContextCollapseState | QueryEngine 首次查询前；headless 多轮注入并回传同一 owner | 当前 QueryEngine/headless stream | 不与其他 engine 共享 | commits/snapshot/nextId 恢复，compact 重置；fork 以 null 取消过滤 | 目标不匹配不得写 legacy global；owner 注入时禁止重放 restore | resume/reset、多轮对象身份、双 fork 真实 constructor 测试 |
| MicrocompactState | session 创建时为空 | 当前 QueryEngine | API 与 producer 共享同一实例 | time-based MC/compact 按 owner reset | 注入后禁止 legacy fallback | 实际请求 cache_edits 测试 |
| OAuth listener | 本地端口监听后幂等注册一个持久 handler | AuthCodeListener | 每次登录独立 | `authorizationSettled` 后不再 settle，重复 callback 409 | 无关请求 404，错误 state/server error reject | 前置请求、重复终态与 pending response 测试 |
| Attachment batch | 每轮输入创建 | 当前 query | producer 独立计时 | 超时结果不进入当前轮 | 单 producer 超时不清空 sibling | fast/slow 与 timer 测试 |
| Skill callback | initialize 即注册 | skillChangeDetector | 进程内订阅 | 动态加载时清命令缓存 | 无 watch path 仍须通知 | 空静态目录动态事件测试 |
| Keychain marker | 缺失时完整临时文件 `wx` 写入 + hard-link 发布 | auth | 同配置目录跨进程共享 | 写凭据时 touch version | 版本变化不缓存；初始化失败返回 null 并走原 fallback；finally 清临时文件 | 升级、确定性竞争、TTL、六条 mkdir/fallback 测试 |

## 5. 分组修复与提交边界

1. **恢复提交**：只 revert `9c5f295`，恢复完整 PR #20 代码。
2. **Memory 组**：删除重复 `PathTraversalError`/realpath walker，`MemoryPathValidator` 委托共享 helper；不增加新的路径策略。
3. **Session 组**：将锁前 truncating create 改为 exclusive create；append 仍必须在锁内。
4. **Context 组**：恢复数据进入 `QueryEngineConfig`；`restoreStateFromEntries` 注入实际 owner；post-compact cleanup 接收当前 session。legacy 兼容导出通过默认 session 复用同一实现，不保留漂移副本。
5. **Microcompact 组**：内部 API Options 注入当前 session；合并 session/legacy pipeline；删除构造时 model 捕获；保留无注入调用方的默认 session。
6. **OAuth 组**：持久 request listener，授权状态机负责一次性终态；无关请求不得消费 listener。
7. **Attachments 组**：用 `withTimeout` 包装每个 producer，再 `allSettled`；清除批次级空数组 fallback。
8. **Bridge 组**：写入恢复 lexical；兼容读取可检查 canonical；clear 同时处理两种已存在残留，但不能写双份。
9. **Skills 组**：只调整回调注册与空路径分支顺序，不扩展 watcher 机制。
10. **Keychain 组**：增加完整临时文件 + atomic hard-link marker 初始化，保留现有跨进程 touch/version gate；mkdir/write/link 失败不得绕过 storage fallback。

每组测试提交必须先于或独立于修复提交留下可复现 RED 证据。测试与修复可放在同一逻辑组，但 PR 描述必须给出 RED 所在恢复基线和 GREEN 命令。

## 6. 测试设计

| Finding | RED 场景 | GREEN 不变量 |
|---|---|---|
| B3-memory-07 | sibling-prefix 文件/目录 symlink 被接受；NFD scanner path 未命中 NFC FileReadTool cache key；I/O path 强制 NFC 在 Linux 返回空 headers | 逃逸拒绝；内部链接和首次创建可用；native realpath 可读；仅 suppression/marking 用 `expandPath`；Linux overlayfs 最终两文件 18 pass/0 fail |
| B2-session-persistence-05 | A 创建并 append 后，B 的旧 ENOENT 分支截断；legacy 方法绕过 direct-wx EACCES 并追加改写 sentinel | 任意创建交错后双方 JSONL 均保留；direct-wx EACCES 传播、worker exit 1、sentinel 字节不变；完整 concurrency 18 pass/0 fail |
| B1-context-compaction-04 | resume 后 active session 为空，reset 只清 global；第二轮重放 restore；fork 的 undefined 被 constructor 回填 fresh ID | commit/staged/nextId 恢复且 session 过滤正确；reset 清当前 owner；多轮复用同一对象；fork `null` 继承源 commits/snapshot 且写 fresh session |
| B3-auth-04 | favicon/probe 后合法 callback 无处理；重复合法 callback 替换 pending response 导致首请求悬挂 | 合法 callback 成功，错误 state 拒绝，终态一次；重复 callback ended 409 且首个 302 可完成 |
| B1-context-compaction-05 | API 请求无 cache_edits，sent marker 写错状态；默认 profile 无法执行 compile-time gated 测试 | consume/pin/sent 全在同一 session；默认 profile 两项显式 `test.skip` 并标注 feature，`--feature=CACHED_MICROCOMPACT` 下两项真实执行，legacy 默认调用不受影响 |
| B2-attachments-04 | fast file + stalled producer 返回空批次 | fulfilled 项保留，超时项被排除，timer 清理 |
| B1-context-compaction-06 | setModel/fallback/runtime-off 后仍走旧 model/cache path | 每次执行读取当前 model/gate，两调用方同行为 |
| B2-bridge-05 | `/var` 写入后 direct read/clear 失败或残留 | lexical write/read/clear 一致，canonical 残留可清理 |
| B3-skills-07 | 无静态目录时动态事件未清缓存/通知 | 动态事件始终执行 cache invalidation 和通知 |
| B3-auth-05 | 无 marker 时每次读取都绕过 TTL；直接发布可暴露不完整 marker，mkdir 失败逃逸并绕过 storage fallback | 完整临时文件 + hard-link 后 TTL 命中；并发只发布一个完整版本；mkdir/write/link 失败安全返回 null，跨进程更新不错读 |

测试优先使用真实临时文件、本地 HTTP 和独立 Bun 进程。Mock 只用于切断外部服务或控制时序，不用源码字符串存在性代替行为断言。

## 7. 审计与 spec 联动

- 主责 spec：`memory`、`session-persistence`、`context-compaction`、`auth`、`attachments`、`bridge`、`skills`。
- 关联 spec：`query-core`、`sdk-query-sessions`、`model-api`、`mcp`、`commands-framework`。
- 只更新实际受影响 spec 的决策表、生命周期和测试证据；全部保持 `draft`，等待独立用户审阅。
- 在 `pr-20-post-merge-audit.md` 追加整改台账：Finding ID、恢复 PR、状态和实际命令。原登记行保持 `open` 和历史内容不变。
- 新文件若属于 `src`、`tests` 或 `scripts`，先确定唯一 coverage 主责；优先不新增生产模块。
- 验证分别记录 mock/offline、本地子进程和 live；未执行项明确写未执行。

## 8. 验证与总 PR 门禁

1. 恢复后先确认 `daba14c` 中十项缺陷测试均 RED，禁止在未复现的情况下宣称修复。
2. 每组 focused 测试退出 0，并确认测试确实执行生产路径。
3. 完整执行并记录退出码：
   - `bun run test`
   - `bun run test:integration`
   - `bun run typecheck`
   - `bun run build`
   - `bun scripts/check-design-docs.ts`
   - CLI `--version`/`--help` 与 SDK import smoke
   - `git diff --check`
4. 对照 `daba14c` 做范围审计，防止漏恢复或夹带无关变化。
5. 对最终总 diff 做一次独立 correctness 审查；发现必须修复或登记，不能只依赖 CI。
6. 两条 GitHub `verify` 均通过后，仍需用户最终审阅才合并。

## 9. 完成与回滚

完成条件是 PR #20 全部有效整改恢复、十项 Finding 均有 RED→GREEN 证据、完整验证通过、审计台账追加完成且用户批准总 PR。

若恢复总 PR 出现阶段性问题，优先 revert 对应逻辑组修复提交；若恢复操作本身需要整体撤回，可 revert 恢复总 PR 的 merge commit。不得 reset 或 force-push `main`，不得为了降低统计删除任何 Finding。
