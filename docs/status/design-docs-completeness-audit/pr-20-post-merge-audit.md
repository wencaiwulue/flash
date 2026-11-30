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
