# PR #20 合并后增量审计

## 范围与结论

| 项目 | 值 |
|---|---|
| 审计对象 | [PR #20](https://github.com/wencaiwulue/flash/pull/20/changes) |
| PR 基线 | `84268f0c3e71f4760606c7311ac58232288e243d` |
| PR head | `daba14cf5c4c5128e00d32e89bf611c2bb203565` |
| 合并提交 | `273a310c5d2b65872fb7c6ac6eef2a6b2a0dca75` |
| 范围 | 229 个文件、28,041 行新增、1,102 行删除 |
| 方法 | 八个独立查找角度；候选去重后逐项独立验证；仅保留 CONFIRMED correctness 发现 |
| 新增发现 | 10 项，全部 `open` |
| 归因结论 | **10 项均由 PR #20 引入，不是基线原有问题** |

本报告是合并后的增量审计，不改写原 Finding、原始证据、rejected 记录或 234 项历史统计。新增 ID 使用各主责 spec 的下一个两位数编号。修复这些发现时，仍须按仓库规则收集官方文档、本机上游二进制 `strings` 与 external-stubs 契约三层证据；本次基线到 head 的回归归因本身不依赖上游推断。

## 引入提交归因

| Finding ID | 引入提交 | 提交主题 | 归因证据 |
|---|---|---|---|
| B3-memory-07 | `31d8e01` | Isolate context and memory session state | 新增 `MemoryPathValidator` 及无分隔符边界的 `realPath.startsWith(realMemoryDir)` |
| B2-session-persistence-05 | `1790f56` | Complete Task 6: Session and Protocol Concurrency Contracts | 将基线的直接 `fsAppendFile` 改为锁前 `writeFile(filePath, '')` |
| B1-context-compaction-04 | `f1962c4` | Inject compaction sessions into query contexts | QueryEngine 新增空 `ContextCollapseSession`，但恢复/重置仍写 legacy store |
| B1-context-compaction-05 | `31d8e01` | Isolate context and memory session state | 新增 session cached state，但 API 消费端仍读 legacy module state |
| B3-auth-04 | `aa3d1f2` | B3-auth-02/B3-auth-03: Verify and fix OAuth callback lifecycle | 将 `localServer.on('request')` 改为 `once('request')` |
| B2-attachments-04 | `0c7ebd0` | Bound attachment aggregation timeouts | 将三个 `Promise.all` 批次改为 `Promise.race(allSettled, timeout => [])` |
| B1-context-compaction-06 | `31d8e01` | Isolate context and memory session state | 新 session 路径捕获构造时 model，且未保留运行时 enabled gate |
| B2-bridge-05 | `24290a1` | Test bridge offline recovery contracts | 写入路径新增 canonicalize，但直接读取与清理仍使用 lexical dir |
| B3-skills-07 | `dd41328` | Integrate skill lifecycle into loading paths | 动态 skill 回调注册被移到空 watch-path return 之后 |
| B3-auth-05 | `d1a67e0` | Fix cross-process Keychain cache invalidation (B3-auth-01) | TTL 命中新增 version gate，但缺失 marker 的升级初始化路径未建立 |

## 发现登记

| ID | 主责 | 关联 | 类别 | 严重度 | 问题陈述 | 源码证据 | 上游证据 | 测试证据 | 影响 | 修订建议 | 置信度 | 验证边界 | 状态 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| B3-memory-07 | memory | context-compaction | 安全/路径包含 | P1 | realpath 与 lexical 包含判断均缺少“相等或 root + separator”边界 | `src/services/SessionMemory/sessionMemoryUtils.ts:274`；`31d8e01` 新增 | 回归归因来自基线/head diff；修复前另取三层上游证据 | 独立复核 CONFIRMED；现有 memory 测试未覆盖 sibling-prefix target | `/tmp/memory/link` 指向 `/tmp/memory-private/secret` 时可在记忆目录外读取 | 复用共享 realpath containment；增加文件/目录 sibling-prefix symlink 回归 | 已证实 | 本地源码与路径场景；未做远程记忆同步 live | open |
| B2-session-persistence-05 | session-persistence | query-core, sdk-query-sessions | 并发/数据持久化 | P1 | 锁前默认 `w` 写入可在并发创建或 stat 错误时清空已有 transcript | `src/utils/sessionStorage.ts:642`；基线使用 append，`1790f56` 引入 | 回归归因来自基线/head diff；修复前另取三层上游证据 | 独立复核 CONFIRMED；现有并发测试未覆盖该交错与非 ENOENT 分支 | 同 session 的两个进程可互相抹掉有效 JSONL 历史 | 使用 atomic exclusive create 并容忍 EEXIST；仅对 ENOENT 初始化；测试可控交错和 stat 错误 | 已证实 | 本地文件系统推理与复核；未做网络文件系统 live | open |
| B1-context-compaction-04 | context-compaction | query-core, sdk-query-sessions | 状态所有权/恢复 | P1 | per-engine collapse session 未接收 restore/reset，持久化 commit、staged 与 nextId 脱离活动状态 | `src/QueryEngine.ts:218`、`src/query.ts:456`；`f1962c4` 引入 | 回归归因来自调用链；修复前另取三层上游证据 | 独立复核 CONFIRMED；无“恢复含 collapse commit 后继续查询”的生产链回归 | 恢复后重新发送完整归档历史、重复 collapse/ID，compact 后旧 commit 仍可能生效 | restore/reset 必须定位 QueryEngine 持有的 session；覆盖 nextId、staged、commit 与 reset 生命周期 | 已证实 | 离线调用链；未做真实模型 prompt-overflow live | open |
| B1-context-compaction-05 | context-compaction | model-api, query-core | 状态所有权/API 契约 | P2 | session cached microcompact 的 pending/pinned/sent 状态与 API 消费的 legacy 状态断链 | `src/services/compact/microCompact.ts:220` 与 `src/services/api/claude.ts` legacy getters；`31d8e01` 引入 | 回归归因来自生产者/消费者追踪；修复前另取三层上游证据 | 独立复核 CONFIRMED；现有测试未断言实际 outgoing request 的 cache_edits | 请求省略 cache_edits，缓存删除不生效，session 删除记录还可能阻止后续重试 | API 与 producer 共享同一状态 owner；集成测试断言 cache_edits、pinning 与 sent marker | 已证实 | 离线请求构造；未调用真实模型 API | open |
| B3-auth-04 | auth | 无 | OAuth 生命周期 | P1 | 第一个任意 HTTP 请求即消费唯一 callback listener | `src/services/oauth/auth-code-listener.ts:127`；基线为 `on`，`aa3d1f2` 改为 `once` | 回归归因来自删除行为；修复前另取三层上游证据 | 独立复核 CONFIRMED；缺少 favicon/probe 后再 callback 的序列测试 | 无关请求 404 后，有效 callback 无响应，授权等待无法结束 | 保持 request listener，仅在接受到终态 callback 后完成一次；增加前置无关请求测试 | 已证实 | 本地 HTTP 状态机；未做真实 OAuth live | open |
| B2-attachments-04 | attachments | mcp, query-core | 超时/结果聚合 | P2 | 批次超时返回 `[]`，丢弃所有已 fulfilled 的 sibling 结果 | `src/utils/attachments.ts:829` 及 main/thread 同类批次；`0c7ebd0` 引入 | 回归归因来自旧 `Promise.all` 与新 race 对比；修复前另取三层上游证据 | 独立复核 CONFIRMED；现有测试未覆盖 fast success + stalled producer | 快速本地文件、queued command 或通知可因无关慢 producer 被静默省略 | 超时时保留已 settled 的 fulfilled 项；按 producer 限时/取消并清理 timer；增加混合快慢测试 | 已证实 | 本地 producer 场景；未做真实 MCP live | open |
| B1-context-compaction-06 | context-compaction | model-api | 配置/模型一致性 | P2 | session 路径使用构造时 model，并遗漏 `isCachedMicrocompactEnabled()` 运行时 gate | `src/services/compact/microCompact.ts:182`；`31d8e01` 引入 | 与 legacy 分支逐项对照；修复前另取三层上游证据 | 独立复核 CONFIRMED；缺少 setModel、fallback 和运行时关闭测试 | 模型切换后按旧模型压缩，或功能已关闭仍执行 cached microcompact | 每次调用读取当前 mainLoopModel 与 enabled gate；合并重复 pipeline 并覆盖切换场景 | 已证实 | 离线分支对照；未做模型/fallback live | open |
| B2-bridge-05 | bridge | 无 | 路径规范化/清理 | P2 | 写入 canonicalize 与直接读取、清理的 lexical path 形成双命名空间 | `src/bridge/bridgePointer.ts:67`；`24290a1` 引入 | 回归归因来自读写路径对照；修复前另取三层上游证据 | 独立复核 CONFIRMED；现有 fallback 测试未覆盖 direct read 与 clear | macOS `/var`、`/tmp` 下重启找不到 pointer，clear 遗留陈旧状态 | 在共享 path resolver 统一所有 read/write/clear；覆盖 direct read 和 cleanup，不只 find fallback | 已证实 | 本地路径语义；未做私有 bridge 协议 live | open |
| B3-skills-07 | skills | commands-framework | 初始化/事件订阅 | P2 | 动态 skill 回调注册位于空 watch-path return 之后 | `src/utils/skills/skillChangeDetector.ts:94`；`dd41328` 移动注册块 | 与基线注册顺序对照；修复前另取三层上游证据 | 独立复核 CONFIRMED；缺少无静态目录时动态加载/变更测试 | 动态 skill 变化不清 command memoization、不通知订阅者，命令保持陈旧 | 回调注册独立于 watcher 并置于 return 前；覆盖空静态目录下动态加载、修改与清理 | 已证实 | 本地事件链；未做远程 skill live | open |
| B3-auth-05 | auth | 无 | 缓存升级/性能 | P2 | 缺失 version marker 时 `cacheVersion:null` 永久不能通过 current 检查，TTL 缓存失效 | `src/utils/secureStorage/macOsKeychainStorage.ts:37`；`d1a67e0` 引入 | 与基线 TTL-only 命中路径对照；修复前另取三层上游证据 | 独立复核 CONFIRMED；缺少“已有凭据、无 marker”的升级测试 | 每次读取都启动阻塞 `security` 子进程，多 connector 启动可明显变慢 | 定义缺失 marker 的升级初始化语义，同时保持跨进程失效；覆盖升级与跨进程组合测试 | 已证实 | 源码与状态机；未操作用户真实 Keychain | open |

## 实际验证与证据边界

在独立 clone 的 PR head 上执行：

| 命令 | 实际结果 |
|---|---|
| `bun run test` | 退出 0，无 `Failed test files` |
| `bun run test:integration` | 26 个文件通过；需移除本机 `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN` 污染以匹配 CI |
| `bun run typecheck` | 退出 0 |
| `bun run build` | 退出 0 |
| `bun scripts/check-design-docs.ts` | 退出 0；0 errors，98 warnings |
| CLI/SDK smoke | `--version`、`--help`、SDK import 均通过 |
| `git diff --check 84268f0...daba14c` | 退出 0 |

测试通过不推翻上述发现：这些路径需要特定并发交错、无关 HTTP 前置请求、sibling-prefix symlink、慢 producer、旧安装升级或模型切换等输入，而现有测试未覆盖。此次复核以离线源码、调用链和本地可构造场景为主；未声称真实 OAuth、Keychain、模型 API、MCP、bridge 私有协议或远程服务 live 验证。

## 后续整改约束

1. 每项修复关联上表 Finding ID 与主责 spec，并补充能实际复现失败场景的回归测试。
2. 修复涉及行为或设计时，先补齐对应 spec 的三层上游证据与决策表，再实施。
3. 原发现保持 `open`；整改后仅追加台账与 PR/验证证据，不把测试存在等同于 live 验证。
4. 优先处理 B3-memory-07、B2-session-persistence-05、B1-context-compaction-04 与 B3-auth-04。

## 恢复整改台账（2026-11-30 追加）

恢复总 PR：[Draft #22](https://github.com/wencaiwulue/flash/pull/22)。以下状态全部为 `in-review`；原始发现登记行继续保持 `open` 和原文不变。只有修复合并且完成合并后验证才能另追加 `verified`，本表没有提前 verified。

| Finding ID | 主责 spec | PR | 状态 | 验证证据 |
|---|---|---|---|---|
| B3-memory-07 | memory | [#22](https://github.com/wencaiwulue/flash/pull/22) | in-review | RED：`bun --cwd /tmp/flash-restore-pr20.bMLYuP test tests/memoryPathValidation.test.ts --timeout 15000` 退出 1，6 pass/2 fail（sibling-prefix 与 missing-root）；NFC follow-up 同命令退出 1，8 pass/1 fail。GREEN：`bun --cwd /tmp/flash-restore-pr20.bMLYuP test tests/memoryPathValidation.test.ts tests/memory.test.ts tests/memoryPaths.test.ts --timeout 20000` 退出 0，9+12+13 pass；context adjacent 9 pass。后续 `1f3e268`：生产修改前 `bun --cwd /tmp/flash-restore-pr20.bMLYuP test tests/memoryPathValidation.test.ts tests/attachments.test.ts --timeout 20000` 退出 1，两个文件各 8 pass/1 fail（native I/O 与 suppression）；macOS 当前 GREEN 同四文件 memory/attachments 矩阵 9+12+13+9 pass。Linux overlayfs 容器内旧 NFC-I/O RED 为 8 pass/1 fail、headers `[]`；最终 `docker run --rm --platform linux/arm64 -w /home/bun/app --entrypoint /usr/local/bin/bun flash-linux-nfd-verify:tmp test tests/memoryPathValidation.test.ts tests/attachments.test.ts --timeout 20000` 退出 0，18 pass/0 fail/48 assertions、无 skip。边界：macOS + 实际 Linux overlayfs offline，native path 用于 I/O，NFC 仅 suppression/marking key；未做远程同步/Windows live。 |
| B2-session-persistence-05 | session-persistence | [#22](https://github.com/wencaiwulue/flash/pull/22) | in-review | RED：`bun --cwd /tmp/flash-restore-pr20.bMLYuP test tests/sessionConcurrency.test.ts -t "preserves writer data\|stat EACCES" --timeout 20000` 退出 1，0 pass/2 fail，writer/sentinel UUID 被截断。GREEN：同命令退出 0，2 pass；完整 concurrency 命令退出 0，17 pass；recovery/query integration 10+2 pass。后续 `3d8b4e82`：`bun --cwd /tmp/flash-restore-pr20.bMLYuP test tests/sessionConcurrency.test.ts -t "exclusive creation EACCES" --timeout 20000` 在临时恢复 legacy 方法时退出 1（0 pass/1 fail，sentinel 被追加改写）；恢复 reviewed `wx` 后同命令退出 0（1 pass/3 assertions），worker exit 1/stderr EACCES 且 sentinel 字节精确不变。完整 concurrency 退出 0，18 pass/0 fail/63 assertions；legacy stat 用例已改名，不冒充 fixed-path propagation。边界：真实本地 Bun 子进程与临时 JSONL，direct-wx EACCES 注入；无网络文件系统/远程 SessionStore live。 |
| B1-context-compaction-04 | context-compaction | [#22](https://github.com/wencaiwulue/flash/pull/22) | in-review | RED：初始 owner 测试 11 pass/3 fail；多轮 `bun --feature=CONTEXT_COLLAPSE --feature=COORDINATOR_MODE test /tmp/flash-restore-pr20.bMLYuP/tests/contextCollapsePrintRestore.test.ts --timeout 20000` 退出 1，0 pass/3 fail；最终 fork `bun run --cwd /tmp/flash-restore-pr20.bMLYuP test tests/contextCollapsePrintRestore.test.ts --timeout 25000` 退出 1，1 pass/2 fail。GREEN：`bun run --cwd /tmp/flash-restore-pr20.bMLYuP test tests/compactionSessionIsolation.test.ts tests/contextCollapse.test.ts tests/contextCollapsePrintRestore.test.ts --timeout 25000` 退出 0，7+9+3=19 pass；扩展矩阵 47 pass。边界：本地 owner/print/真实 constructor，未做真实模型 prompt-overflow live。 |
| B1-context-compaction-05 | context-compaction | [#22](https://github.com/wencaiwulue/flash/pull/22) | in-review | RED：`bun --feature=CACHED_MICROCOMPACT test /tmp/flash-restore-pr20.bMLYuP/tests/microcompactRecovery.test.ts --timeout 20000` 退出 1，0 pass/2 fail，outgoing request 无 `cache_edits`。GREEN：同命令退出 0，2 pass/7 assertions；focused session/context 34 pass。Profile：默认 runner file 退出 0、0 pass/2 skip；`--feature=CACHED_MICROCOMPACT` runner file 退出 0、2 pass。边界：本地 SSE + fetchOverride/VCR pass-through，未调用真实模型 API。 |
| B3-auth-04 | auth | [#22](https://github.com/wencaiwulue/flash/pull/22) | in-review | RED：`bun test tests/auth.test.ts --timeout 6000`（cwd 为恢复 worktree）favicon 用例 5000ms timeout；duplicate-callback follow-up 退出 1，40 pass/1 fail。GREEN：同命令退出 0，41 pass/0 fail/94 assertions，覆盖 404→valid callback、重复 ended 409 和首个 302。边界：localhost only，未执行真实浏览器/OAuth provider live。 |
| B2-attachments-04 | attachments | [#22](https://github.com/wencaiwulue/flash/pull/22) | in-review | RED：`bun --cwd /tmp/flash-restore-pr20.bMLYuP test tests/attachments.test.ts --timeout 6000` 退出 1，7 pass/1 fail， stalled MCP 使快速 file 丢失。GREEN：同命令退出 0，8 pass/15 assertions；shell-tools/tool-framework adjacent 61+30 pass。边界：真实临时文件 + 内存 stalled MCP stub，未连接真实 MCP；等待超时不是底层取消。 |
| B1-context-compaction-06 | context-compaction | [#22](https://github.com/wencaiwulue/flash/pull/22) | in-review | RED：`bun --feature=CACHED_MICROCOMPACT test /tmp/flash-restore-pr20.bMLYuP/tests/microcompactRecovery.test.ts --timeout 20000 -t "reads current"` 退出 1，0 pass/1 fail，runtime-off 仍调用删除决策；完整 file RED 0 pass/2 fail。GREEN：完整 feature-enabled file 退出 0，2 pass；默认 profile 两项显式 skip，enabled profile 两项真实执行。边界：offline 动态 model/gate 与本地请求构造，无模型切换/fallback live。 |
| B2-bridge-05 | bridge | [#22](https://github.com/wencaiwulue/flash/pull/22) | in-review | RED：`bun --cwd /tmp/flash-restore-pr20.bMLYuP test tests/bridge.test.ts --timeout 15000` 退出 1，5 pass/1 fail，direct read `lexical-session` 实际 undefined。GREEN：同命令退出 0，6 pass/20 assertions；`bun --cwd /tmp/flash-restore-pr20.bMLYuP test tests/remoteControl.test.ts --timeout 15000` 退出 0，23 pass/97 assertions。边界：macOS `/var`↔`/private/var` 真实本地 RED/GREEN；无私有 bridge/Remote Control 后端 live，未声称 Linux 路径分裂。 |
| B3-skills-07 | skills | [#22](https://github.com/wencaiwulue/flash/pull/22) | in-review | RED：`bun --cwd /tmp/flash-restore-pr20.bMLYuP test tests/skillsLifecycle.test.ts --timeout 10000` 退出 1，25 pass/1 fail，events `[]`。GREEN：同命令退出 0，26 pass/69 assertions；commandsFramework/plugins adjacent 7+10 pass。边界：本地生产事件链与隔离临时目录，未做远程 skill live。 |
| B3-auth-05 | auth | [#22](https://github.com/wencaiwulue/flash/pull/22) | in-review | RED：`bun --cwd /tmp/flash-restore-pr20.bMLYuP test tests/macOsKeychainStorage.test.ts --timeout 10000` 退出 1，1 pass/1 fail，第二次 read 仍两次 security；hard-link 复审同命令退出 1，2 pass/6 fail，mkdir 错误绕过 sync/async fallback。GREEN：`bun --cwd /tmp/flash-restore-pr20.bMLYuP test tests/macOsKeychainStorage.test.ts tests/macOsKeychainHelpers.test.ts tests/macOsKeychainCrossProcess.test.ts --timeout 20000` 退出 0，8+6+11=25 pass；auth/authRemote 41+5 pass。边界：临时 CLAUDE_CONFIG_DIR、mock security、真实 Bun 子进程 barrier；未访问真实用户 Keychain。 |

## PR #22 复审深度审计整改（2026-12-02）

本节只追加深度复审发现与整改台账，不改写上方 PR #20 原始 Finding、状态或历史统计。主责 spec 按 Finding 分别为 `docs/superpowers/specs/2026-11-12-session-persistence-design.md` 与 `docs/superpowers/specs/2026-11-12-auth-design.md`，状态均仍为 draft。

### 新增发现登记

| ID | 主责 | 关联 | 类别 | 严重度 | 问题陈述 | 源码证据 | 上游证据 | 测试证据 | 影响 | 修订建议 | 置信度 | 验证边界 | 状态 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| B2-session-persistence-06 | session-persistence | query-core, sdk-query-sessions | 并发/数据持久化 | P1 | 只有队列 `appendToFile` 持锁；同步 metadata、tombstone RMW 与 hydration replacement 绕过锁，tombstone 截断会抹掉另一进程已完成且已释放锁的 append | PR head `6e65a69` 的 `sessionStorage.ts`：`appendEntryToFile`、`removeMessageByUuid`、hydration writeFile 均无锁 | 官方 [sessions.md](https://code.claude.com/docs/en/sessions.md) 明示 concurrent-resume 可丢消息；上游 2.1.212 strings 为 bare `appendFile(e,n,{mode:384})` + mkdir retry；flash 有意加强磁盘保证 | 未改生产源码时 `bun test tests/sessionConcurrency.test.ts --timeout 25000` 退出 1，19 pass/3 fail；tombstone 后 `concurrent-uuid` 缺失，queued target 未删除；修复后 22 pass/0 fail | 已提交消息或 metadata 可被截断/覆盖；100ms drain 前删除的 queued target 会在之后重新落盘 | 所有 transcript mutation 共用锁；metadata tail-read + batched append 单临界区；tombstone 在 trackWrite 外 flush 后锁定完整 RMW；hydration fetch→flush→locked replace | 已证实 | macOS 本地真实 Bun 子进程与 barrier/fs hook；无网络文件系统、远程 SessionStore/CCR live | in-review |
| B2-session-persistence-07 | session-persistence | sdk-query-sessions | 并发/失败语义 | P2 | 把同步 metadata 纳入锁后新增有界竞争失败面；proper-lockfile sync API 不接受 retries，且同进程 async→sync 递归会自竞争 | 共享 wrapper 保持 retries=5、10–100ms、stale=10s；sync 内建 retries 实测 `ESYNC`，无 ownership 时重入实测 `ELOCKED` | 上游 bare append 片段无对应 transcript 锁协议；本变更是明确 upstream divergence，不冒充上游行为 | 中间实现重入用例 0 pass/1 fail、最终错误 `ELOCKED`；持锁集合与显式有界 sync retry 后两个 sync metadata 用例 2 pass/0 fail | 持续竞争超过预算时同步 save 可抛 `ELOCKED` 并阻塞事件循环；tombstone 记录错误，hydration 走既有 false/log 路径 | 本轮不提高重试次数；sync 以 `retries:0` 外加同样的有界退避；登记进程内 async 锁路径以直接执行同步写；spec 明示可观察失败 | 已证实 | 本地真实 lock-holder 与 paused async append；未声称无限等待、跨进程 reentrant 或远程竞争 live | in-review |

| B3-auth-06 | auth | 无 | 安全存储/失败语义 | P1 | `touchKeychainCacheVersion` 的 write/rename 未防护，且在 `update()`/`delete()` 的 try 外先执行；异常中断内存失效并使 `createFallbackStorage.update()` 无法到达 plaintext secondary | `f989025` 的 `macOsKeychainHelpers.ts:141-158`、`macOsKeychainStorage.ts:126-130,190-194`、`fallbackStorage.ts:27-43` | 官方 [Authentication](https://code.claude.com/docs/en/authentication) 明确 Keychain 拒绝写入时写 `0600` plaintext；上游 2.1.212 `Fk`/`O4n=30000` 只有内存 TTL 缓存，无 flash marker 路径可对齐 | 未改生产源码时 `bun run test tests/macOsKeychainStorage.test.ts --timeout 25000` 退出 1，8 pass/5 fail；update/delete 分别在 touch 抛 `ENOTDIR`，marker-as-directory 在 fallback 前抛 `EISDIR` | 配置路径异常可直接阻断登录凭据更新/删除，绕过设计的 plaintext 可用性回退，并留下旧内存/in-flight 状态 | touch 使用 PID+UUID、`wx` temp 且 best-effort；仅错误路径 lazy debug 记录操作与错误码；clear 在 finally 清空 cache/generation/readInFlight；以真实 fallback 组合回归 | 已证实 | macOS 临时 `CLAUDE_CONFIG_DIR` 与 mock security；未访问真实用户 Keychain，未测试网络文件系统 | in-review |
| B3-auth-07 | auth | 无 | 缓存一致性/启动性能 | P2 | 损坏 marker 在 link `EEXIST` 后只重读并永久返回 null，导致每次 read 都 spawn security；cold-start prefetch 在无 marker 时保存 null 版本，首次 read 忽略 prefetch | `f989025` 的 `macOsKeychainHelpers.ts:112-139,166-183`、`macOsKeychainStorage.ts:29-54` | 官方文档未公开 marker/prefetch；上游 2.1.212 `Fk={cache:{data:null,cachedAt:0},generation:0,readInFlight:null}` 与 `O4n=30000` 证明 30 秒 TTL，但磁盘 marker/self-repair 为 flash 扩展 | 同一 RED 命令中 corrupt-marker 五次读取实际 5 spawns（期望 1），cold prime 版本实际 null；`bun run test tests/macOsKeychainCrossProcess.test.ts --timeout 25000` 退出 1，10 pass/2 fail，cold prime null、双进程 repair 均无版本 | 多 connector 启动反复同步阻塞，prefetch 失去启动优化；损坏文件永不自愈 | EEXIST 后先采用可读 winner；仍损坏则一次完整 temp rename 修复，失败 null 且 finally 清 temp；prefetch 改调 ensure；保留 cacheReadResult 版本复核与 ≤30s staleness 上限 | 已证实 | mock security、临时文件与两个真实 Bun 子进程；不声称真实 Keychain、NFS 或 OAuth provider live | in-review |
| B3-auth-08 | auth | 无 | OAuth 生命周期/上游偏离披露 | P3 | 已 settled 的 OAuth callback 返回 409 但 body 为空，且 spec 未披露上游没有 settled guard、会覆盖 pendingResponse 的语义差异 | `f989025` 的 `auth-code-listener.ts:156-185`；既有 `authorizationSettled`/`pendingResponse` 状态 | 官方 [Authentication](https://code.claude.com/docs/en/authentication) 仅说明浏览器/手动 code 与完成提示；上游 2.1.212 `Tcs` 持久 `on("request")`、404、无 settled guard，合法重复 callback 直接覆盖 `pendingResponse`；上游绑定 `127.0.0.1`，flash 为 `localhost` | 未改生产源码时 `bun run test tests/auth.test.ts --timeout 25000` 退出 1，40 pass/4 fail；success→duplicate success、success→missing-code/wrong-state、error→success、resolve+redirect→callback 均 409 但 body 实际为空 | 浏览器只得到不可解释的空错误页；文档把 flash 单次终态强化误述为上游一致行为 | 409 增加固定文本 `Authorization flow has already completed` 与 text content type；不改 settlement/pendingResponse ownership；spec 登记完整矩阵、上游覆盖语义和 listener host 差异 | 已证实 | 仅真实 localhost HTTP；未打开浏览器或连接外部 OAuth provider | in-review |

### 整改台账

| Finding ID | 主责 spec | PR | 状态 | 验证证据 |
|---|---|---|---|---|
| B2-session-persistence-06 | session-persistence | [#22](https://github.com/wencaiwulue/flash/pull/22) | in-review | RED：`bun test tests/sessionConcurrency.test.ts --timeout 25000` 在未改生产源码的 `6e65a69` 退出 1，19 pass/3 fail/73 assertions；分别观察到 `concurrent-uuid` Expected true/Received false、外部锁未释放即返回、queued target Expected false/Received true。GREEN：同命令退出 0，22 pass/0 fail/75 assertions；`bun test tests/sessionPersistenceRecovery.test.ts --timeout 25000` 退出 0，10 pass/0 fail/36 assertions；`bun run test tests/sessionConcurrency.test.ts tests/sessionPersistenceRecovery.test.ts --timeout 25000` 退出 0，runner 逐文件 22+10 pass，无 Failed test files；`bun run test` 全量退出 0，无 Failed test files；`bun run typecheck` 与 `bun run build` 均退出 0；`bun scripts/check-design-docs.ts` 退出 0，0 errors/106 warnings。边界：offline 本地文件/子进程，无 NFS 或远程 hydration live。 |
| B2-session-persistence-07 | session-persistence | [#22](https://github.com/wencaiwulue/flash/pull/22) | in-review | RED：首次 naive sync wrapper 在 `bun test tests/sessionConcurrency.test.ts -t "in-process async lock" --timeout 25000` 退出 1，proper-lockfile 报 `ESYNC: Cannot use retries with the sync api`；改为显式有界 retry 后同命令仍退出 1，最终 `ELOCKED: Lock file is already being held`，0 pass/1 fail。GREEN：加入进程内持锁集合后 `bun test tests/sessionConcurrency.test.ts -t "sync metadata" --timeout 25000` 退出 0，2 pass/0 fail；完整 runner 22+10 pass 与 typecheck 同上。retries 保持 5；持续竞争失败面已写入主责 spec。 |
| B3-auth-06 | auth | [#22](https://github.com/wencaiwulue/flash/pull/22) | in-review | RED：`bun run test tests/macOsKeychainStorage.test.ts --timeout 25000` 在未改生产源码时退出 1，8 pass/5 fail；update/delete 实际抛 `ENOTDIR`，marker-as-directory 经 `createFallbackStorage.update()` 实际抛 `EISDIR`，plaintext 未到达。GREEN：修复后同文件 13 pass/0 fail/59 assertions；config-dir-as-file 均不抛出且 cache 清空、generation 增加、readInFlight=null，marker-as-directory 时 `.credentials.json` 实际写入 fallback token。必需五文件 runner 退出 0，44+5+13+6+12 pass；`bun run typecheck`、`bun run build` 均退出 0。边界：mock security/临时目录，无真实 Keychain/NFS live。 |
| B3-auth-07 | auth | [#22](https://github.com/wencaiwulue/flash/pull/22) | in-review | RED：storage 同命令 8 pass/5 fail，corrupt marker 五次读取 5 spawns（期望 1）、cold prime null；`bun run test tests/macOsKeychainCrossProcess.test.ts --timeout 25000` 退出 1，10 pass/2 fail，双进程 repair 无版本。GREEN：storage 13 pass/0 fail，corrupt 五次读取仅 1 spawn、marker JSON 可读、无 temp，cold-start 两次 read 都取 prefetch 且 0 spawn；cross-process 12 pass/0 fail/47 assertions，两个独立 Bun repair 后磁盘 winner 可读、无 temp。必需五文件 runner、typecheck、build 均退出 0。缓存仍受版本复核与 ≤30s TTL；无真实 Keychain/NFS live。 |
| B3-auth-08 | auth | [#22](https://github.com/wencaiwulue/flash/pull/22) | in-review | RED：`bun run test tests/auth.test.ts --timeout 25000` 退出 1，40 pass/4 fail/103 assertions；success→duplicate success、success→missing-code/wrong-state、error→success、resolve+redirect→callback 的 409 body 全部实际 `""`。GREEN：同文件 44 pass/0 fail/117 assertions，四种顺序均 409 + `text/plain; charset=utf-8` + `Authorization flow has already completed`，首个 pending response 仍完成 302；必需五文件 runner、typecheck、build 均退出 0。spec 已披露上游覆盖 pendingResponse/无 settled guard 与 `127.0.0.1` vs flash `localhost`。仅 localhost offline，无浏览器/provider live。 |

共同结构门禁补充：`bun scripts/check-design-docs.ts` 退出 0，0 errors/106 warnings；三个 Finding 均为 auth 主责，所有变更测试文件已登记在 `docs/architecture/coverage/auth.yaml`，没有新增测试文件或 spec 状态提升。额外 `bun run test` 全量补跑在无关 `tests/openBackends.test.ts` 的 fake-Chrome reconnect 用例取得 1 个 `Unexpected EOF` 失败；该文件随后单独 `bun run test tests/openBackends.test.ts --timeout 25000` 退出 0，10 pass/1 skip/0 fail，因此不声称本轮全量运行全绿。构建产物以 PATH dummy security 运行 cold/corrupt `auth status --text` 与 marker-as-directory `auth logout` 均退出 0，marker 可读/修复、plaintext 删除且无 temp；未访问真实 Keychain/provider。
