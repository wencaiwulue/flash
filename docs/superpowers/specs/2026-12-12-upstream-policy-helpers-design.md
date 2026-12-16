---
id: upstream-policy-helpers
batch: 2
title: WP1-C：Policy Helper 配置、执行与策略运行时
date: 2026-12-12
status: approved
---

# WP1-C：Policy Helper 配置、执行与策略运行时

## 1. 问题与约束

WP1-B 完成后，矩阵中仍有四个真实功能缺口：

- `setting:policyHelper`
- `setting:policyHelper.path`
- `setting:policyHelper.timeoutMs`
- `setting:policyHelper.refreshIntervalMs`

上游 2.1.311 还支持复数 `policyHelpers`：按 OS 选择 entry，支持 path 或 inline script、retries、onFailure、outputBehavior 和 static defaultSettings。复数键不在 620 个原始 gap ID 或 compatibility 矩阵中，但用户已明确选择与四个单数条目一起真实实现，而不是另写差距说明。

约束：沿用 WP1-B 的配置解析与 managed composer；同步 `composePolicySettings()` 不得执行子进程；helper 只在异步启动/刷新阶段运行，并以快照供同步读取；不得通过 test.skip、假断言、矩阵状态或 mock 掉 policy 本身冒充完成；不把未执行的 live MDM、远程 managed 服务端、真实账号或 live SSH/tmux 写成通过。

## 2. 设计理由与备选方案

| 方案 | 内容 | 取舍 | 决策 |
|---|---|---|---|
| A：独立异步 runtime + 同步快照 | 配置校验、runner、runtime 分层；启动/远程变化时执行，settings 只读已发布快照 | 与上游 `ar`/`bs`/`Mt`/`Cr` 结构一致，支持刷新、generation 和 SDK owner 隔离 | **采用** |
| B：并入 settings 同步组合器 | `composePolicySettings()` 内管理 spawn、retry 和 timer | 同步热路径无法 await，缓存与进程生命周期强耦合 | 不采用 |
| C：启动前写临时 managed 文件 | 执行 helper 后写临时 `managed-settings.json` 再加载 | 会改变来源、权限、刷新、失败和远程 arm/retire 语义 | 不采用 |

### 三层证据与决策表

| 决策 | 官方文档 | 2.1.311 本机二进制 | 本仓库契约/结论 |
|---|---|---|---|
| 独立 runtime | `policyHelper` 在首个 prompt 前执行，后台刷新替换 policy | `ar` 保存 state/timer/generation，`apply()` 失效 policy cache，`Cr()` 同步返回快照 | 新增 runtime；composer 只读快照，不 spawn |
| 单数来源 | 只从 plist/HKLM/file 的最高 policy 来源读取；remote/HKCU/parent 忽略 | `er()` 仅允许 `lr={plist,hklm,file}` 执行本机 pass | 从原始 managed 文档选择，不能从已合并 policy 反推 |
| 单数输出 | `managedSettings` 成为唯一 managed 来源，不合并 parent；省略时其他来源照常 | `Cr()` 返回 output，`bs()` 对 payload 做严格校验并剥离递归键 | 接入 `composePolicySettings()` 快照分支 |
| timeout/refresh | timeout 最低 1000、默认 10000；refresh 为 0 或至少 60000，缺省不刷新 | `ds=1e4`；同一 timeout 覆盖 stat 与 exec；`startRefreshTimer()` | 使用精确默认值与下限 |
| 输出限制 | stdout/stderr 各 1 MiB；非 object、非法 envelope/settings 失败 | `ze=1048576`，`us()` envelope，错误代码 oversize/parse_failed/envelope_invalid/schema_rejected | 实现流式上限与结构化错误 |
| 复数 entry | 公开文档未列复数键，不能据此猜语义 | `IW=[macos,linux,windows,wsl]`，`Pa()`/`we()`/`Ss()` 给出 schema、OS 链和 fallback | 用户批准纳入同 spec；不新增矩阵 ID |
| inline script | 无公开 schema 可依据 | `script` 最大 65536，`sh`/`pwsh` 固定解释器，stdin 执行不落盘 | 复现固定解释器与平台限制 |
| retries/onFailure | 单数执行失败拒绝启动；后台刷新保留最后成功 policy | retries 默认 0、上限 5，只重试执行类失败；onFailure 本机默认 refuse、remote 默认 continue | 区分配置错误、执行错误与静态 fallback |
| outputBehavior | 无复数公开说明 | `Aa()`：replace 默认；merge 深合并到交付来源自身 settings，helper 优先；`mc()` 普通数组按 helper→base 去重，`fc()`/`dc()` 对 `awsPairs` 保留 helper pairs，并只为 base 中未被 helper 使用的三个保留 AWS 变量名追加 `_PARENT_PAIR_SUPPRESSOR_<n>_` | 复用 WP1-B 合并分类，但按上游专用 customizer 修正普通数组与 `awsPairs`，不另写通用 merge |
| static payload | 无复数公开说明 | `Pr()`/`Ar()`/`Ct()` 选择、校验和发布 defaultSettings；payload 禁止递归和 envelope 嵌套 | 静态 payload 也走严格 settings 校验 |
| remote arm/retire | remote 启动时遮蔽本机 helper；后续移除时立即运行本机 helper | `remoteArmGeneration`、`osAdminRetireGeneration` 丢弃被撤销执行输出；verified/approved decision 控制 remote helper | 扩展 remote fetch 通知，缓存存在不等于本次已验证；C1 限定只有 verified 且不再含任何 policy key 的空 remote 才能 unshadow，普通 policy、singular-only 与 unverified/stale 均继续遮蔽 |
| continue/base 与普通 policy 净化 | Helper failures 允许按配置继续；helper 配置只属于执行边界 | `ps()` 记录 onFailure continue notice，`Aa()` 只合并交付来源 base，`Rr()`/`bs()` 剥离递归键 | I2 所有 compose/no-snapshot 路径统一剥离 `policyHelper`/`policyHelpers` 且不修改 selector 原文；I3 continue 发布 `serving=base` 快照，不合并 parent，保留 status notice 与后续 refresh/retire |
| 侧通道接入既有 query | helper output 可携带 `claudeMd`、`appendSystemPrompt` | `us()` envelope 保留两个字段，remote 分支删除 managed `claudeMd`；主 query 是模型请求统一消费边界 | I5 在既有 `query()` 每次模型请求构造点读取当前 owner 的本机快照；`claudeMd` 并入 `requestUserContext`，append 进入 `fullSystemPrompt`，remote/cleanup 不注入，不另建 prompt pipeline |
| 刷新 env 与 change notification | 后台刷新替换 policy 后，新 env 必须对实际消费者生效 | `announceTierChange()` 对 `policySettings` 发出 changed/refreshed 通知；host/SDK 仍受本仓库进程环境隔离约束 | I4 runtime 保存所属 onChange；host 走现有 change detector + managed-env，SDK 仅当前 active owner 重应用 managed-env，idle/其他 query 只更新自己的快照 |
| 普通诊断与可观察来源 | Helper failures 应向管理员提供有界诊断；完整输出仅 debug | `rr=2048`、`Cs()` 以 grapheme-safe 截断并附 `chars not shown; the full output is in the debug log`；`selectionWarnings` 服务 `/status`，另有 `policyHelper refresh failing` | I6 stderr 优先、stdout 回退、timeout 无输出，统一 2048 边界；I7 `/status`/SDK sources 接入 source/serving/entry/applied/failure/unverified/consent_missing/dropped singular，隐藏 script、secret 与完整输出 |
| 持久化与后台订阅失败一致性 | remote API fail-open 不等于静默部分应用 | 上游 remote fetch/apply 仍经通知边界；本仓库已有 `remoteSettingsPersistenceQueue` 串行 save/clear | I1 empty 204/404 unlink 与 save/clear 共用队列并覆盖 gated old save；I8 所有 subscriber 均获 decision 后聚合异常，background 记录错误并按最终 session cache 一致 notify，首个/中间 throw 均不得吞没 |
| 启动配置闸门与 provider 顺序 | helper 在首个 prompt 前执行，不要求提前运行完整会话初始化 | 沿用 `ar`/`er`/`Cr` 的启动 pass 边界；本仓库另有配置读闸门 | `config.ts` 的 `enableConfigs()` 先校验并开放读取；独立 `NODE_ENV=production` probe 证明此前 pre-policy 首次 `getGlobalConfig()` 抛出 `Config accessed before allowed.`；用户批准共享 pass 内 `enableConfigs → user/flag provider env + remote eligibility → helper → init/policy env/会话初始化`，快速路径不重复开启配置 |
| SDK 隔离 | Agent SDK 同样受 managed policy 约束 | 上游进程级 runtime；本仓库已有 per-query owner/ALS 约束 | host 单例，SDK 快照/timer/subscription 按 owner 隔离 |

证据锚点：冻结 `fixtures/upstream-config/2.1.311/inventory.json` 四个条目；官方 `settings-reference.md` §policyHelper、§Write the helper output、§Helper failures（抓取 SHA-256 `dfd163f676384019b15809ea95e34c0ba3e9e843781e425e6cdac97fd793aaa0`）；本机精确 2.1.311 二进制 `/tmp/wp1-upstream/package/claude`（SHA-256 `85d8c08707fcfd1e78ffa0204eefbc6ec9e4fe22f375fb2767ef85d957ed3161`）中的 `ar`、`er`、`Ss`、`bs`、`Mt`、`Pr`、`_s`、`Cr`、`XPi`、`YE`、`vr`、`fc`、`dc`、`mc`、`s7`、`GE` 与 generation 逻辑；本仓库 settings、MDM、remote sync、CLI、SDK 与 `sdkQueryScope` 实现。

## 3. 目标与非目标

### 目标

- 真实实现四个单数条目及复数 `policyHelpers`，通过独立终审和用户批准后把四个矩阵条目转为 aligned。
- 支持来源选择、OS entry、path/script、静态 payload、严格 envelope、replace/merge、超时、重试、后台刷新、失败策略和远程切换。
- CLI、SDK 和新建 background/tmux/worktree/SSH 会话在首个 prompt 及相关副作用前完成启动 pass。
- helper 快照、timer、通知订阅和 late execution 在 host/query 各自生命周期内隔离并可清理。
- 最终矩阵达到 **103 aligned / 610 ignored / 8 blocked / 10 excluded**；原始 620 IDs 不变。

### 非目标

- 不把复数 `policyHelpers` 伪造成新的 compatibility 条目。
- 不实现真实企业 MDM、远程服务端、真实账号或 live SSH/tmux 验证。
- 不改变 WP1-B 的 parent restrictive-only 与来源优先级，除非 helper 快照按本文明确替换这些来源。
- 不放宽现有权限、sandbox、provider、remote security approval 或 hooks 安全边界。
- 不新增第二套通用 settings 解析器，不通过测试专用生产分支开启 external dist 的 managed-path override。

## 4. 架构、模块与数据流

### 4.1 架构与资源边界图

```text
WP1-B eager parent validation（CLI 最前）
→ enableConfigs()（共享启动 pass 内，校验并开放配置读取）
→ global/user/flag pre-policy env（首次不读取 policySettings）
→ remote eligibility
                                             │
remote cache/fetch ────────┐                  ▼
MDM plist/HKLM ────────────┼─> 原始 managed 文档与来源决策
managed file + drop-ins ───┘                 │
HKCU / SDK parent                            │（不提供 helper 配置）
                                             ▼
                         policyHelperConfig：entry/payload/envelope 校验
                                             │
                                             ▼
                         policyHelperRunner：stat/exec/timeout/retry/1MiB
                                             │
                                             ▼
                    policyHelperRuntime：选择、fallback、快照、刷新、诊断
                           │                              │
                    host runtime                    SDK owner runtime
                    （进程生命周期）              （sdkQueryScope 生命周期）
                           └──────────────┬───────────────┘
                                          ▼
                     composePolicySettings() 同步读取已发布快照
                                          ▼
                       权限、模型、MCP、hooks、env、sandbox 消费者
```

模块边界：

| 模块 | 职责 | 禁止事项 |
|---|---|---|
| `policyHelperConfig.ts` | 单数/复数配置、路径、entry、envelope、static payload 校验 | 不执行程序，不读取用户普通 settings |
| `policyHelperRunner.ts` | regular-file 检查、无参数执行、环境、cwd、timeout、输出上限、retry/backoff | 不选择来源，不修改 settings cache |
| `policyHelperRuntime.ts` | 来源与 entry 选择、静态 fallback、快照发布、刷新、arm/retire、诊断 | 不在同步 getter 中 await/spawn |
| `managedSettingsRuntime.ts` | 同步读取快照并调用既有 composer | 不管理进程或 timer |
| `mainPolicyHelper.ts` / CLI 接入层 | 共享 pass 首步开启配置，再应用 pre-policy provider env、计算 eligibility 并等待 helper；绑定清理 | 不在各会话快速路径重复 `enableConfigs()`，不在 version/status 等无会话路径执行 helper |
| SDK 接入层 | 在 owner 生命周期内完成 pass 并绑定清理 | 不跨 query 共享快照、timer 或订阅 |

CLI host 使用单一 runtime；SDK 使用 owner-scoped runtime。helper 输出、refresh timer、远程订阅和诊断不得跨 query 泄漏。进程/query 清理后，late output 只能丢弃。

### 4.2 关键流程与失败路径

**启动 pass**

```text
WP1-B eager parent validation（CLI 最前）
→ MDM/keychain、SDK environment/config-home 就绪
→ 共享 runStartupPolicyHelperPass() 内 enableConfigs()，校验并开放配置读取
→ applyPrePolicyConfigEnvironmentVariables() 应用 global/user/flag provider env
   （首次不读取或应用 policySettings；后续仅保留上次 full/safe 已确认的 policy env）
→ 计算并缓存 remote eligibility
→ 读取原始 managed 文档并选择 remote / plist / hklm / file
→ 校验 policyHelpers 与 static payload
→ 当前 OS helper entry → defaultSettings → 单数 policyHelper
→ single-flight 执行，retries 仅覆盖执行类失败
→ 校验 envelope 和 managedSettings，剥离递归 helper 配置
→ apply 发布不可变快照、失效所属 settings cache、启动 refresh
→ init()/initSinks、applySafeConfigEnvironmentVariables() 应用 policy env
→ 权限、MCP、plugin、prompt 及其他会话初始化
```

CLI `preAction` 在 `init()` 前执行共享 pass；remote-control、daemon、BG、tmux 等快速路径复用同一 pass 开启配置，删除 helper 后的重复 `enableConfigs()`，daemon `initSinks()` 仍在 helper 后。无会话的 daemon/BG 查询保留原有 config/sinks 初始化但不执行 helper。新建 worktree/SSH 会话仍在 WorktreeCreate hooks 或其他会话副作用前完成 pass。`--version` 和不创建会话的状态查询不执行；`install`/`update` 的 remote refusal 只诊断。重复 pre-policy/source selection 与 safe-env 不得清除已发布 policy env，也不得重算或污染首次 eligibility 缓存。

**同步 policy 读取**

```text
当前 owner 有 helper/default 快照且 output 含 managedSettings？
├─ replace：快照为唯一 managed tier；忽略 MDM/file/HKCU/parent
├─ merge：快照覆盖交付来源自身 settings；仍不合并 parent
└─ output 未含 managedSettings：按原有 WP1-B 来源组合
```

**刷新与远程切换**

```text
refresh tick → 单 flight 执行 → 成功整体替换快照
                         └→ 失败保留最后成功 policy，或按配置服务 static fallback

remote fetch 新 decision
→ verified/approved 且 entry 仍获授权：arm 或保持
→ entry 撤销/更改/失去授权：retire、停止 timer、失效快照
→ 本机 remote policy 消失：立即启动本机 helper pass
→ 执行中 generation 改变：丢弃输出，不覆盖新状态
```

remote 缓存启动读取不自动等于 verified。fetch 成功并完成 security approval 后才允许 remote helper 执行；static payload 只有在自身需要批准的内容也获准时才服务。

### 4.3 核心对象生命周期七列表

| 对象 | 创建 | 首次激活 | 正常运行 | 刷新/替换 | 失败 | 释放/清理 | 清理后禁止行为 |
|---|---|---|---|---|---|---|---|
| HelperPass | 启动或 remote 变化 | `claimInitialize` | single-flight | 来源变化可重启 | 返回结构化 refusal | settle 后释放 latch | 不重复执行同一 pass |
| Execution | 每次 attempt | stat/spawn 开始 | 限时、限输出运行 | 每次 refresh 新建 | 超时/非零/oversize/parse/schema | kill、回收流和 backoff timer | 不发布 late output |
| PolicySnapshot | 成功校验后 | `apply()` | 同步只读 | 新快照整体替换 | 不用失败输出覆盖 | owner cleanup 删除 | 不跨 query 共享 |
| StaticFallback | 配置校验后 | helper 缺失或失败 | 作为 managed payload | 配置变化重选 | 非法 payload 按来源 fail | runtime reset | 不覆盖新快照 |
| RefreshTimer | `apply()` 后 | 首个 interval | `unref`、单 flight | 成功保持周期 | 失败保留诊断 | clearInterval | 不重启已清理 timer |
| RemoteSubscription | CLI 加载/SDK init | 首次 fetch | 接收 decision | arm/retire | 失去授权即失效 | unsubscribe | 不通知旧 owner |
| Diagnostics | 每次 pass/run | 写入 warning | `/status` 只读 | 成功清除 refresh failure | 新失败替换 | runtime reset | 不泄漏敏感原始输出 |

## 5. 失败语义与工程取舍

### 5.1 配置、条目与执行

- 单数只支持 `path`、`timeoutMs`、`refreshIntervalMs`。`script`、`outputBehavior`、`onFailure`、`retries`、`defaultSettings` 在单数上忽略并诊断；非法单数值作为 dropped entry，使用剩余 settings。
- path 必须规范化且绝对；POSIX 排除 `.`/`..`、重复/末尾分隔符、automount 和 kernel magic-link 根；Windows 单数要求 `.exe`，复数 entry 允许 `.exe/.ps1`。path 最长 1024，不得含控制或不可见字符。
- timeout 为整数且至少 1000，默认 10000；regular-file 检查与进程执行共享预算。refresh 为 0 或至少 60000，缺省不启动 timer。
- 复数 map 仅含 `macos/linux/windows/wsl/default`。entry 的 path 与 script 二选一，script/interpreter 成对；path、script 或 defaultSettings 至少存在一个。
- script 最大 65536、无 NUL、有效 UTF-8；Windows 仅 ASCII。POSIX 固定 `/bin/sh -s`，Windows 使用固定安装位置的 pwsh，不经 PATH 选择解释器；script 通过 stdin 提供，不写临时文件。
- 本地 POSIX path helper 无参数、cwd 为 `/`，并设置 `CLAUDE_CODE_VERSION=2.1.311`。remote helper 使用上游净化环境，不能继承凭据类环境变量；固定解释器使用受控 PATH/LC_ALL。
- stdout/stderr 各限 1 MiB。非零退出、无法启动、非 regular file、timeout、oversize、非 JSON object、非法 envelope/settings 都是结构化失败。
- retries 默认 0、最大按 5 处理；只对 exit_nonzero、timed_out、not_a_file、interpreter_unavailable 重试。bad_path、oversize、parse_failed、envelope_invalid、schema_rejected 不重试。每次 attempt 有完整 timeout，backoff 使用上游 jitter 范围和指数上限。

### 5.2 输出、fallback 与 policy 合成

- envelope 支持 `managedSettings?: object`、`claudeMd?: string`、`appendSystemPrompt?: string`。裸 settings object 没有 managedSettings 时是成功但无 policy 输出，不报错。
- `managedSettings` 与 static payload 均通过严格 settings 校验；`policyHelper`/`policyHelpers` 递归键剥离。不可修复的 schema 错误使整个 run 失败，不能部分应用。
- OS 链为 macos、linux、windows、wsl→linux；先选链上第一个有 helper 的复数 entry。无 helper entry 时依次尝试当前 OS defaultSettings、map default、单数 policyHelper。
- helper 失败时 static fallback 顺序为当前 entry、WSL 的 Linux entry、map default。非当前 OS payload 不服务，但仍按上游做结构诊断。
- 单数和复数默认 `replace`：输出含 managedSettings 时成为唯一 managed tier，忽略 MDM/file/HKCU，并禁止 parent 合并。
- 复数 `merge`：输出覆盖交付来源自身 settings；普通 scalar/object 由 helper 优先，普通数组按 helper 在前、base 在后的顺序 union；fallbackModel、forceLoginOrgUUID、gatewayInternalNetworks、sandbox.filesystem.allowRead、sandbox.ripgrep 与 restriction allowlists 在 helper 提供时取整值。`sandbox.credentials.awsPairs` 在双方均为数组时先保留全部 helper pairs，再按 `dc()` 为 base 中未被 helper 使用的 `AWS_ACCESS_KEY_ID`、`AWS_SECRET_ACCESS_KEY`、`AWS_SESSION_TOKEN` 依次追加 `_PARENT_PAIR_SUPPRESSOR_<n>_` 条目；非保留名不生成 suppressor。复用 WP1-B 分类，不创造另一套合并语义。
- 输出省略 managedSettings 时，其他来源照常；侧通道按 envelope 单独处理。remote-armed envelope 的 claudeMd/appendSystemPrompt 不注入本机会话。
- static payload 与 helper 输出遵循同一 replace/merge/no-parent 规则。配置 helper/default 的 `policyHelper`、`policyHelpers` 不得进入普通 policy 消费者。

### 5.3 失败、刷新与远程规则

- 单数执行失败在首个 prompt 前拒绝启动，覆盖交互、`-p`、SDK、新建 background session 和大多数子命令。非零退出诊断使用 stderr，空 stderr 使用 stdout；timeout 不包含输出。
- 本机复数无 fallback 时默认 refuse；`onFailure:"continue"` 使用交付来源自身 settings并显示 status notice。remote 默认 continue；非法 onFailure 按 refuse 并诊断。static fallback 优先于 refusal。
- 本机复数结构错误按上游 startupFatal 处理，除非合法 static payload 可服务；remote 结构/静态 payload 错误保留警告，不得把未校验内容当 policy。
- 后台刷新成功替换整个输出快照；失败保留最后成功 policy 和 refresh-failing 诊断。配置 static fallback 时可切到 fallback，helper 后续成功再替换 fallback。
- remote policy 启动时遮蔽本机 helper；后续 fetch 确认移除后立即执行本机 pass。remote 复数 entry 只在 verified/approved 后执行。
- remote `onFailure:"refuse"` 在会话开始后才到达时，无人观察会话结束；有人观察的交互会话继续并保留下次启动拒绝原因。install/update 等无会话命令只报告 remote refusal。
- remoteArmGeneration/osAdminRetireGeneration 和当前 snapshot identity 共同防止旧执行覆盖新状态。startup single-flight，refresh 不重叠；cleanup 停止 timer、取消订阅、终止所属 execution 并增加 generation。
- `/status` 与 SDK sources 显示 helper/static 来源、entry、applied 状态和 refresh failure。普通诊断按上游截断，完整 stdout/stderr 仅写 debug 日志，不将敏感值写入普通日志。

## 6. 现状验收标准

每个矩阵条目必须同时具备六维证据、真实消费者、成功/失败测试和生命周期证据。至少观察：

1. 单数仅从 plist/HKLM/file 选择；remote/HKCU/parent 不执行 helper。
2. path/timeout/refresh 默认值、上下限和非法配置与上游一致；非法配置和执行失败不混淆。
3. helper 无参数执行并收到版本环境；非零、timeout、1 MiB、JSON/schema 错误和 retry 分类准确。
4. 输出 replace 为唯一 managed tier，merge 分类正确；省略 managedSettings 时原来源保留，parent 均不合并。
5. 复数 OS entry、defaultSettings、default、单数 fallback 顺序正确，inline script 不写盘。
6. 启动失败拒绝、continue、static fallback、后台刷新保留最后成功 policy 均可观察。
7. remote verified/approved、启动遮蔽、后续 arm/retire 和执行中 generation 撤销正确。
8. CLI 按 `enableConfigs → provider/eligibility → helper → init/policy env/会话初始化` 完成 pass，并以 `NODE_ENV=production` 冷启动覆盖空配置 first-party、settings 注入 Bedrock/custom base URL、policy env 后应用及重复 safe-env 幂等；SDK 不跨 query 共享快照/timer，cleanup 后无 late publish。
9. 真实 dist 使用隔离 HOME、离线 remote cache、临时 helper 和本地 mock；全量 test/build/typecheck/integration/design/final/roadmap 均 exit 0，无新增无原因 skip。
10. 独立 whole-branch review 0 Critical/Important，用户批准 spec 后才更新矩阵和 approved 状态。

## 7. 代码与测试证据

以下为计划文件，只有真实创建并通过后才加入 coverage，不提前虚报：

| 文件 | 计划覆盖 |
|---|---|
| `tests/policyHelperConfig.test.ts` | 单数/复数 schema、OS 链、路径、script、默认值、no-recursion、静态 payload |
| `tests/policyHelperRunner.test.ts` | 临时可执行 double、cwd/env、timeout、输出上限、retry/backoff、错误诊断 |
| `tests/policyHelperCompose.test.ts` | replace/merge、value-whole、restriction allowlist、no-parent、无输出回退 |
| `tests/policyHelperRuntime.test.ts` | entry/fallback、single-flight、刷新、static fallback、generation、cleanup |
| `tests/policyHelperCli.test.ts` | preAction 顺序、生产冷启动配置闸门、provider/eligibility、policy env 幂等、启动拒绝、快速路径和无会话命令 |
| `tests/policyHelperSdk.test.ts` | SDK owner、query cleanup、远程通知与侧通道隔离 |
| `tests/integration/config-acceptance/wp1-policy-helpers.test.ts` | 真实 dist CLI/SDK、离线 remote cache、临时 helper、本地 mock |

实施顺序：配置校验 → runner → 选择/组合 → runtime → CLI → SDK/remote → dist/coverage/矩阵。每步遵循 RED → 最小 GREEN → 回归 → 独立 spec/code review → 提交。

## 8. 文件覆盖与相关子系统

Coverage：[`upstream-policy-helpers.yaml`](../../architecture/coverage/upstream-policy-helpers.yaml)。

本 spec 主责新增 helper config/runner/runtime 与其测试；settings、MDM、remote sync、CLI、SDK 等既有生产文件仍由原 coverage 主责，本文只记录接入，不重复拥有。复数 policyHelpers 不新增矩阵 ID，四个单数条目的 evidence 可引用同一 runtime 中对应的真实路径。

## 9. 改进建议

| 优先级 | 触发场景与证据 | 建议方向 | 回归风险 | 验收方式 | 工作量 | 置信度 |
|---|---|---|---|---|---|---|
| P1 | remote helper 涉及 verified/approved 和无人观察会话，离线 fake 不能证明真实服务时序 | 在授权隔离租户中补充 fetch/approve/remove/arm/retire live 验证 | 高 | 隔离企业租户、真实审批和 fetch cycle，单独记录 run URL | L | 已证实当前未执行 |
| P1 | helper 是管理员提供的可执行程序，path/interpreter/environment 是安全边界 | 保持固定解释器、path 规范化、remote 环境净化和 late-output generation guard，独立安全复审 | 高 | 恶意路径、symlink、输出超限、late execution 测试 | M | 已证实 |
| P2 | macOS plist/HKLM/HKCU 仅有 fake loader 证据 | 在授权的 disposable VM 中做真实 MDM/registry 验证 | 高 | 隔离 VM、非生产 profile、真实启动与刷新 | M | 已证实当前未执行 |
| P2 | helper 可由管理员访问远程服务，企业需要 outage resilience | 按官方建议在 helper 自身缓存并 exit 0，不让 flash 猜测企业缓存语义 | 中 | helper 故障演练，不改变 runtime 失败契约 | S | 官方文档证实 |
