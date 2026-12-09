---
id: upstream-settings-managed-parents
batch: 2
title: WP1-B：Managed 来源组合与宿主父设置运行时
date: 2026-12-08
status: draft
---

# WP1-B：Managed 来源组合与宿主父设置运行时

## 1. 问题与约束

WP1 审计中的两个条目仍是真实功能缺口：

- `setting:managedSourcesBehavior`：上游允许管理员把多个 admin-controlled managed tier 组合成一个策略层；flash 目前只有“最高 policy 来源获胜”。
- `setting:parentSettingsBehavior`：上游允许 SDK/IDE 宿主通过 `Options.managedSettings` / `--managed-settings` 传入父层，并用该键决定在 admin tier 存在时丢弃或 restrictive-only 合并；flash 目前没有父层输入通道。

约束：不新增第二套配置解析器；不实现 WP1-C 的 `policyHelper`；不把未运行的 live MDM、远程 managed 服务端或真实账号写成通过；不通过 test.skip 或放宽断言冒充完成；不用矩阵状态替代真实消费者。

## 2. 设计理由与备选方案

| 方案 | 内容 | 取舍 | 决策 |
|---|---|---|---|
| A：窄共享组合器 | 新增纯函数组合器与来源适配层，复用现有 loader；`getSettingsForSource('policySettings')` 和 `loadSettingsFromDisk()` 共用 | 改动面小、语义单点、便于纯单元测试 | **采用** |
| B：完整 PolicyRuntime 服务 | 把来源注册、缓存、MDM 轮询、宿主输入和通知迁入新服务 | 边界统一但需要大范围重构，超出本工作包 | 不采用 |
| C：直接扩展现有分支 | 两个 policy 分支分别补逻辑 | 初步代码最少，但 merge 规则和失败语义易分叉 | 不采用 |

### 决策证据表

| 决策 | 证据 |
|---|---|
| 两键默认均为 `first-wins`，Scope 均为 Managed | 冻结 `inventory.json` `setting:managedSourcesBehavior`、`setting:parentSettingsBehavior` |
| admin 顺序为 server-managed > MDM plist/HKLM > managed-settings.json(+drop-ins)，HKCU 仅无 admin 时回退 | 官方冻结 precedence 与 2.1.311 native `AP()` 组合逻辑 |
| `env` 按变量跨 admin 合并；allowlist/value-whole/highest-source-only 分类不同 | 官方 precedence 表、native `eo()` / customizer 与 `Rt` / `UE` 常量 |
| 父层输入是 `Options.managedSettings` / `--managed-settings <json>`，且先 restrictive-only 过滤 | 2.1.311 native `Wrs()`、CLI help `--managed-settings <json>`、SDK spawn 参数 |
| 低 tier 不能通过 `managedSourcesBehavior` 自行提升；HKCU 与父层不参与模式选择 | 冻结 sourceRules 与 native `Ce.find(...)` 选择逻辑 |
| gateway auth（`forceLoginGatewayUrl`、`gatewayInternalNetworks`、`forceLoginMethod:"gateway"`）绝不从 server-managed 读取，只由本机最高携带 policy key 的 admin 来源提供 | 冻结 `inventory.json` `setting:managedSourcesBehavior` precedence 段（用户批准的评审补充） |
| 离线验收 | 用户批准：隔离目录、fake remote/MDM、SDK 与 dist 行为证据可用；live 企业系统另列未执行 |

三层证据：官方冻结 `fixtures/upstream-config/2.1.311/inventory.json`；本机精确二进制 `/tmp/wp1-upstream/package/claude`（SHA-256 `85d8c08707fcfd1e78ffa0204eefbc6ec9e4fe22f375fb2767ef85d957ed3161`）；本仓库 settings、MDM、remote sync、SDK 与 CLI 实现。

## 3. 目标与非目标

### 目标

- 真实实现两个键并通过独立代码评审和用户批准后转 `aligned`，矩阵由 **97 aligned / 616 ignored** 变为 **99 aligned / 614 ignored**。
- admin tier 顺序固定为：remote server-managed > MDM plist/HKLM > `managed-settings.json` + 按文件名排序的 drop-ins；HKCU 仅在没有 admin tier 时作为回退。
- `managedSourcesBehavior` 默认 `first-wins`，支持 `merge`；低 tier 不能自行选择模式。
- 父层输入通过 `Options.managedSettings` 与 `--managed-settings <json>` 接入，先经过 restrictive-only 过滤。
- 保持现有 enabled-source 过滤、clone-on-write、缓存失效和 managed-corrupt fail-closed 行为。

### 非目标

- 不实现 `policyHelper` / `policyHelpers`，留在 WP1-C。
- 不重写 settings cache、change detector 或 MDM 轮询生命周期。
- 不把真实企业 MDM、远程 managed 服务端或真实账号运行结果写成通过。
- 不放宽现有权限、沙箱或 provider 路由安全策略。

## 4. 架构、模块与数据流

### 4.1 架构与资源边界图

```text
remote server-managed / MDM plist+HKLM / managed-settings.json+drop-ins / HKCU 回退
                         │
                         ▼
        managedSettingsSources：现有 loader 统一为 AdminTier
                         │
                         ▼
        managedSettingsComposer：
          默认 first-wins winner
          env 按变量合并
          merge 按类别合并
                         │
Options.managedSettings / --managed-settings <json>
                         │
                         ▼
        restrictive-only parent filter
                         │
              无 admin：唯一 policy tier
       admin + first-wins：丢弃父层
       admin + merge：并入 admin 之下
                         │
                         ▼
getSettingsForSource('policySettings') / loadSettingsFromDisk()
                         │
                         ▼
        权限、模型、MCP、hooks、env、sandbox 消费者
```

资源边界：admin tier 只从 admin-controlled loader 创建；父层只在 CLI/SDK 输入后过滤；组合结果通过 clone-on-write 进入既有缓存；诊断不含敏感值。

### 4.2 关键流程与失败路径

**Admin 来源与模式**

```text
读取启用来源对应的 admin tiers
→ 选择最高携带非排除 policy key 的 tier
→ 读取该 tier 的 managedSourcesBehavior
→ 无有效 tier 时回退 HKCU
→ first-wins：最高 tier 提供主体策略
→ merge：按键类别合并全部 admin tiers
→ 无效模式 fail-closed
```

**父层 restrictive-only**

```text
Options.managedSettings / --managed-settings JSON
→ 校验为 JSON object
→ SettingsSchema 解析
→ 只保留限制性字段与被允许的规则
→ 无 admin：作为唯一 policy tier
→ admin + first-wins：丢弃
→ admin + merge：并入 admin winner 之下
```

**结果与缓存**

```text
组合成功 → clone-on-write 替换缓存
读取或组合失败 → 保留失败诊断，不污染缓存
设置刷新 → 按既有 change detector 失效
```

### 4.3 核心对象生命周期七列表

| 对象 | 创建 | 读取/运行 | 更新 | 失败 | 释放/清理 | 证据 |
|---|---|---|---|---|---|---|
| Admin tier 集合 | loader 读取后形成 | winner 选择与 merge | 来源刷新后重建 | 损坏 tier 记录诊断并 fail-closed | 成功组合前不替换缓存 | 来源顺序与非法值测试 |
| Parent slice | CLI/SDK 输入后过滤 | 唯一 policy tier 或 admin 下层 | 新 query/新 flag 重建 | 默认丢弃、非限制键忽略 | query lease 结束恢复 | restrictive-only 测试 |
| 组合结果 | 完整组合成功后产生 | 各运行时消费者读取 | clone-on-write 替换 | 组合失败不写缓存 | 设置通知后失效 | 合并与写失败测试 |
| 诊断集合 | 各 tier 读取时累积 | status/debug 输出 | 去重后更新 | 不包含 secret 值 | 新一轮组合清理 | 错误路径测试 |
| CLI flag | 启动参数解析 | 主进程一次性消费 | 不迁移到其他来源 | 非法输入 fail-closed | 进程结束 | CLI 集成测试 |
| SDK parent lease | query 初始化创建 | 当前 query 使用 | 环境所有者切换时恢复 | 冲突 query 不串用 | 最后所有者释放 | 连续/重叠 query 测试 |

## 5. 失败语义与工程取舍

### 5.1 `setting:managedSourcesBehavior`

- 默认 `first-wins`；只接受 `"first-wins"` 或 `"merge"`，其他值经 schema fail-closed。
- 该键和 `wslInheritsWindowsSettings` 不算 policy key；模式选择取最高携带该键或任一 policy key 的 tier，policy body winner 只取最高携带 policy key 的 tier，两者分离。
- 模式选择使用最高携带 behavior key 或任一 policy key 的 admin tier；policy body winner 只考虑实际携带 policy key 的 tier。较低来源不能靠写 `merge` 自行提升；仅携带 behavior key 的 tier 只决定模式，不提供策略体；没有任何 policy tier 时返回空（交回 HKCU 回退）。
- HKCU 和父层不参与模式选择；HKCU 仅在没有 admin tier 时作为回退。
- `first-wins` 时最高 tier 提供主体策略；`env` 仍按变量跨 admin tiers 合并，最高 tier 的 OTEL 家族保持主导。
- `merge` 分类规则：
  - 普通标量/对象：最高已定义来源获胜。
  - 普通数组：低到高 append + 去重；`fallbackModel` 链整条取最高来源。
  - 锁/禁用开关：任一来源更严格值生效；无严格值时取最高来源。
  - `availableModels`、`allowedMcpServers`、`allowedProviders`、`strictKnownMarketplaces`、`allowedChannelPlugins`：最高已定义来源整表替换。
  - `sandbox.credentials.awsPairs`、`sandbox.ripgrep`：最高已定义来源整体获胜，不拆字段。
  - 认证/辅助配置、`parentSettingsBehavior`、`modelPicker`、`policyHelper`、`permissions.defaultMode`：只读最高 policy tier。
  - `modelOverrides`：最高设置者整体获胜；更高来源设置 `availableModels` 而未设置它时丢弃。
  - `managedMcpServers`：server name 并集，同名 server 取高来源整条配置。
  - `forceLoginOrgUUID` 与 `forceLoginMethod` 的 claudeai/console：本机 MDM/file 优先于 remote；两个 pin 分别取最高定义的本机 tier，可来自不同 tier。
  - `forceLoginGatewayUrl`、`gatewayInternalNetworks` 与 `forceLoginMethod:"gateway"`：绝不从 server-managed 读取，server-managed 中的值既不生效也不遮蔽本机值；即使 server-managed 同时存在，也只由本机 admin 来源中最高携带 policy key 的 tier 提供，更低本机来源不参与。
- drop-ins 按文件名排序，后加载者优先级更高；现有 managed-corrupt 失败诊断保持可见。

### 5.2 `setting:parentSettingsBehavior`

- 输入通道为 Agent SDK `Options.managedSettings` 与 CLI `--managed-settings <json>`；两者都解析为 JSON object，数组、null、标量或非法 JSON fail-closed。
- 每个 SDK query 都持有 parent owner；省略 `managedSettings` 是显式 no-parent owner，不能继承其他 query 的父层。省略字段以外的 `null`、`false`、`0`、空字符串和其他非标量/非对象值不得当成省略。
- owner 保留 `SettingsSchema` 校验后的快照，以递归排序对象键后的规范化序列化结果比较；调用方后续修改原对象不得改变冲突判定或恢复值。校验和规范化序列化必须先于 owner 发布，失败不得留下 poisoned owner。
- setup-only 方法完成和实际运行结束都把 parent owner 置为 idle；idle owner 可被接管并在接管者释放后恢复。已 idle 的 owner 再次运行时必须重新安装自己的快照，并与正在运行的异构 parent 冲突。
- `withParent` 在另一异构 owner 正在运行时 fail-closed；其异步读取通过 `runWithParentSnapshot` 的 AsyncLocalStorage 快照执行，不得临时替换或恢复 host-global parent。`getParentManagedSettings()` 与 policy 组合必须优先读取 ALS 快照，无 ALS 时才回退 host parent；显式 no-parent ALS 快照不得回退。
- setup-only `getSettings`、`reloadPlugins`、`supportedModels`、`getContextUsage` 与 `enableRemoteControl` 必须使用同一快照包装。嵌套/并发读取及读取期间 release 不得串用 parent；owner recency 只用于 host 冲突与释放恢复，不用于 async `finally` 回写。
- parent、environment、persistence 和 hooks 的释放步骤相互隔离；单步异常不得跳过后续恢复。恢复失败不得通过提前设置 released 标志而永久阻止后续 cleanup 重试。
- `parentSettingsBehavior` 只读最高 admin tier；父层写该键无效。
- 默认 `first-wins`：admin tier 存在时父层完全丢弃；无 admin 时 restrictive-only 后的父层作为唯一 policy tier。
- `merge`：restrictive-only 过滤后的父层并入 admin winner 之下。
- restrictive-only 只保留限制性内容：
  - 权限 `deny`、`ask` 与禁用项；`!` 例外移除规则不合并，只记录规则类型/来源。
  - `permissions.allow` 和 `additionalDirectories` 仅在 admin 未设置相应严格锁时保留。
  - 沙箱 denied/read/write 限制、凭据 mask/deny、空 `injectHosts`、sigv4 deny；`allowedDomains` 与 `allowRead` 仅在对应 admin 锁未开启时保留。
  - `deniedModels`、`deniedMcpServers`、`blockedMarketplaces` 与 restrictive allowlists；admin 已定义同名 allowlist 时由 admin 控制。
  - hook/plugin/同步禁用项、`strictPluginOnlyCustomization`、`disableBypassPermissionsMode="disable"`、`disableAutoMode="disable"` 等。
  - admin 未设置时允许 `forceLoginOrgUUID` 和 restrictive allowlists。
- 直接忽略普通 `env`、放宽权限规则、非限制性模型/市场/插件配置和父层自己的两个 behavior 键；忽略只记录键名、路径或规则类型，不记录敏感值。

### 5.3 通用失败规则

非法高优先级来源不能通过容错降低策略；父层不能关闭 admin 锁或放宽已有 shell/user 配置；组合采用 clone-on-write，写缓存前完成校验；任一来源损坏时保留失败诊断，不伪装成空策略；日志不含变量值或 secret。

## 6. 现状验收标准

每项 aligned 必须同时具备六维证据、真实消费者、成功/失败测试和生命周期证据。至少观察：

- remote > MDM > file 的 winner 与 `merge` 分类合并一致。
- 较低 tier 写 `managedSourcesBehavior:"merge"` 不能改变模式。
- 父层默认在 admin 存在时丢弃；`merge` 后不能关闭 admin 锁或放宽权限。
- 无 admin 时 restrictive-only 父层仍能生效，但普通 `env` 不泄漏。
- `Options.managedSettings` 在不同 query 间不串用；`--managed-settings` 非法 JSON 不进入策略。
- 最终运行全量测试、build、typecheck、matrix final、roadmap 和 design gate，全部 exit 0 且无新增无原因 skip。

## 7. 代码与测试证据

| 测试文件 | 计划覆盖 |
|---|---|
| `tests/wp1ManagedSettingsCompose.test.ts` | 来源顺序、模式选择、每类合并规则、登录 pin 特例、非法模式 |
| `tests/wp1ParentManagedSettings.test.ts` | restrictive-only 过滤、丢弃/合并、非法输入、诊断 |
| `tests/wp1ManagedParentLifecycle.test.ts` | enabled sources、缓存写失败回滚、真实 settings/drop-ins 与 fake MDM/remote |
| `tests/wp1ManagedParentSdkLease.test.ts` | no-parent ownership、规范化快照、idle 接管/恢复、运行冲突、ALS 嵌套/并发/release-during-read、setup API 快照、非法输入与失败清理 |
| `tests/sdkQueryLifecycle.test.ts` | parent/environment 释放异常后的 persistence 恢复与 cleanup 重试 |
| `tests/integration/config-acceptance/wp1-managed-parents.test.ts` | dist SDK `managedSettings`、query 隔离、CLI flag、权限/env 不泄漏 |

实施顺序：先写组合器红测，再接入两个 policy 读取入口；随后父层过滤与 CLI/SDK 输入；最后 dist、文档、矩阵与独立终审。每步遵循 RED → 最小实现 → 回归通过 → 独立提交。

## 8. 文件覆盖与相关子系统

Coverage：[`upstream-settings-managed-parents.yaml`](../../architecture/coverage/upstream-settings-managed-parents.yaml)。

运行时代码主归属继续由 settings、permissions、sdk-query-sessions 等既有 coverage 维护；本文只登记本功能测试，避免重复拥有生产文件。新测试文件在实施任务产生后加入 coverage groups，不能在文件不存在时虚报覆盖。

## 9. 改进建议

| 优先级 | 触发场景与证据 | 建议方向 | 回归风险 | 验收方式 | 工作量 | 置信度 |
|---|---|---|---|---|---|---|
| P1 | `policyHelper` / `policyHelpers` 尚无消费者，且包含可执行程序、超时和刷新 | 编写 WP1-C 独立 spec/plan，先验证 helper 优先级、超时、刷新和失败路径 | 高 | 隔离可执行 double、超时/刷新/服务端优先测试 | L | 已证实 |
| P2 | 企业 MDM 与远程 managed 服务端离线 double 已覆盖组合语义，但 live 边界未验证 | 在获得授权环境后补充 live 验证台账，不作为本轮 aligned 前置 | 高 | 真实 MDM/服务端、隔离租户与凭据，按证据边界单独运行 | M | 已证实 |

实现中若官方文档与 2.1.311 二进制不一致，记录精确差异并选择可证明的安全行为，不以文档滞后或字段名猜测替代证据。
