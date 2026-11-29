---
id: upstream-config-b4-integration-managed
batch: 4
title: B4：集成与托管对齐设计
date: 2026-11-16
status: draft
---

# B4：集成与托管对齐设计

本文实现全量配置对齐路线的 B4：集成与托管面（MCP / auth / remote managed settings / Remote Control / cross-session / plugin / skill）的来源、默认值、运行时读取与托管强制语义对齐。基线为上游 Claude Code **2.1.311**（npm stable）。工作统一在 PR wencaiwulue/flash#17（保持 Draft），批次间不独立合并。

## 1. 问题与约束

矩阵 `fixtures/upstream-config/2.1.311/compatibility.yaml` 中 `ownerBatch: 4` 共 **77 条 = 18 setting + 59 env**，初始 72 missing + 5 partial，无 aligned。上游证据在 `inventory.json`（每条含 `types`/`default`/`scopes`/`sourceRules`/`precedence`/`lifecycle`/`excerpt`）。

与 B2/B3（本地/安全读取路径）不同，B4 条目多为**集成与托管**配置：大量条目依赖尚未实现的子系统（MCP server 连接、gateway 认证、Remote Control 会话、插件市场、跨会话入站）。仅 5 条 partial 已有 zod schema + 运行时消费者，可对齐；其余 72 条 missing 是功能缺口。

约束：每条须对齐六维度并记录证据；托管强制（managed-enforced / managed-only）条目须额外记录 fail-closed 语义；按 2026-11-23 用户指令"先完成 B1 到 B5，太难的先记下来跳过"，未实现子系统的 missing 条目记录功能缺口，不实现。

## 2. 设计理由与备选方案

沿用六维度工作法：逐条核对 path/type/default/source/precedence/runtime，证据写入本 spec 决策表 + 矩阵 `dimensions.<dim>.evidence`。

对 B4 的 77 条，评估两种推进口径：
- **A. 全量实现 72 条 missing**：需先实现 MCP/auth-gateway/Remote Control/plugin/skill 等多个子系统，工作量远超"对齐已有读取路径"，且违反"太难先跳过"指令。
- **B. 对齐可对齐的 partial + 记录 missing 功能缺口**（采用）：把已有 zod schema + 运行时消费者的 4 条 partial 标为 aligned；forceLoginMethod 缺 `gateway` 保持 partial；72 条 missing 按子系统分类记录功能缺口，难项跳过。

## 3. 目标与非目标

**目标**：
- 4 条 partial（forceLoginOrgUUID / pluginTrustMessage / pluginConfigs / remote.defaultEnvironmentId）对齐六维度并标 aligned。
- forceLoginMethod 记录 `gateway` gap，保持 partial。
- 72 条 missing 按子系统分类记录功能缺口，写入 §9 难项跳过。

**非目标**：
- 不实现 MCP / auth-gateway / Remote Control / plugin / skill 子系统。
- 不追求 B4 全量 aligned（77 条中 72 条依赖未实现子系统）。

## 4. 架构、模块与数据流

本轮对齐的 4 条均为"settings 文件 → settingsCache → 运行时消费者"读取路径：

- **forceLoginOrgUUID** → `src/utils/auth.ts` `validateForceLoginOrg`（managed-enforced，非法值/profile 失败 fail closed）与 `getForceLoginOrgPreselection`；后者接入 `cli/handlers/auth.ts`、`ConsoleOAuthFlow.tsx`，并由 `entrypoints/sdk/auth.ts` 接入 `cli/print.ts` 的 SDK `claude_authenticate` URL 流。
- **pluginTrustMessage** → `src/utils/plugins/marketplaceHelpers.ts:184`（managed-only）。
- **pluginConfigs** → `mcpbHandler.ts` 的 `getPluginConfigFromAllowedSources` 同时供 MCP server 与 `pluginOptionsStorage.ts` 的 options 读取，仅遍历 enabled user/flag/managed；对象按优先级覆盖，数组复用 `settingsMergeCustomizer` append+dedupe。保存/删除只在 user source enabled 时针对 user settings；两条保存路径在 mutation 前用 `clone()` 复制 cached user snapshot，写盘失败不污染生产读者，敏感值仍走 secure storage。
- **remote.defaultEnvironmentId** → `teleport/environmentSelection.ts` 的 `resolveDefaultEnvironment` 仅按 enabled 来源求值；`teleport.tsx` 与 `/remote-env` 共用 cloud → 非 bridge → 首项 fallback。`RemoteEnvironmentDialog.tsx` 显示被忽略的 pool，显式选择写 user settings 并清除 project/local 旧 default。remote policy 整对象先过 schema；非法时按 MDM → managed file → HKCU 回退，其他非法字段不暴露给消费者，仅保留原始 forceLoginOrgUUID 供 auth fail closed。

### 决策表（4 条 aligned）

| key | path/type | default | source/precedence | runtime | 证据 |
| --- | --- | --- | --- | --- | --- |
| forceLoginOrgUUID | `z.union([z.string(), z.array(z.string())]).optional()` | unset；任意组织可登录且不预选 | Any file；**仅 managed 强制**且数组任一匹配；非 managed 单 string 预选，数组不预选/不强制 | 既有 token/profile 校验不变；managed 空数组、非 string/混合数组与 profile 失败均 fail closed；CLI/组件/SDK 共用单值预选 helper | 文档 `inventory.json` excerpt；2.1.311 native `claude_authenticate` 的 `typeof forceLoginOrgUUID === "string"`、`orgUUID` 与 `skipBrowserOpen:!0`；`b4ForceLoginOrg.test.ts`、`b4SdkAuth.test.ts` |
| pluginTrustMessage | `types.ts:1189` `z.string()` | unset | **Managed**；仅读 policySettings | `marketplaceHelpers.ts:184` `getSettingsForSource('policySettings')?.pluginTrustMessage` | `marketplaceHelpers.ts` |
| pluginConfigs | `z.record(pluginId -> {mcpServers?, options?})` | unset；MCP null / options 空对象 | 文档 User or managed；2.1.311 二进制另证实 `--settings`；按 enabled user → flag → managed 逐字段合并，project/local 与 disabled 来源忽略；数组 append+dedupe | `mcpServers` 与 `options` 共用来源过滤及 settings merge customizer；写/删只在 user enabled 时碰 userSettings，保存 mutation 使用 cloned snapshot，失败不泄漏新值 | 文档 `inventory.json`；2.1.311 native `TK=[...]` + `new Set(Io())` enabled 过滤；本仓库 `settingsMergeCustomizer`；`b4PluginConfigSources.test.ts` |
| remote.defaultEnvironmentId | `z.string()` | unset；cloud → 非 bridge → 首项 | Any enabled file；`ccpool_` 只从 enabled user/managed/--settings；被忽略/非法值不遮挡合法回退；`--environment` 单会话优先 | 真实 POST 与 `/remote-env` 共用 resolver/fallback；显式选择写 user 并清 project/local 旧 default；非法 remote policy 回退 MDM | 文档 `inventory.json` precedence；2.1.311 native `eRe()/Io()/dt` 与 `/remote-env` user 写入/local 清理；`b4RemoteEnvironmentSources.test.ts` |

三层证据边界：官方语义固定在 `fixtures/upstream-config/2.1.311/inventory.json`（settings-reference SHA-256 `7817ed…`）；本机 `/opt/homebrew/bin/claude` 为 2.1.212，仅作辅助，终审判定另从 npm `@anthropic-ai/claude-code-darwin-arm64@2.1.311` 提取 native binary，SHA-256 与 `inventory.json` 基线值 `85d8c087…` 一致；本仓库没有覆盖这三条读取规则的 external-stubs 私有协议契约，既有 B4 spec 与 settings 来源常量作为仓库契约。所有新增测试均为离线真实消费者测试，未访问真实 OAuth/环境服务。

## 5. 失败语义与工程取舍

- **managed-enforced（forceLoginOrgUUID）**：仅 managed settings 强制 org UUID；string 归一为单元素数组，数组任一匹配即可，空数组直接拒绝且不请求 profile；number/null/object/混合数组同样返回 descriptive invalid result，不抛异常、不请求 profile；profile 获取失败 **fail closed**（valid:false，拒绝登录），不得对齐为"失败放行"。非 managed 值只供单 string OAuth 预选，不参与 token/org 强制校验。
- **managed-only（pluginTrustMessage）**：仅 managed settings 生效，非 managed 源设置无效（防提权）。
- **forceLoginMethod gap**：上游 `forceLoginMethod` 为 string one of claude.ai/Console/**gateway**，`"gateway"` 与 `forceLoginGatewayUrl` 同源生效；flash zod 为 `z.enum(['claudeai','console'])`（`types.ts:685`），登录流程 `cli/handlers/auth.ts:131-134` 仅二选一。补 `gateway` 需 gateway 认证子系统，保持 partial。
- **72 条 missing**：记录功能缺口而非对齐，避免"仅 schema 对齐"被误判为完成（主设计 §4.5 完成阻挡条件）。

## 6. 现状验收标准

- 4 条 partial 标 aligned，六维 evidence 完整，implementation/tests/spec 引用齐全。
- forceLoginMethod 保持 partial，notes 记录 `gateway` gap，tests 覆盖 gap 坐实。
- `--batch 4` 0 诊断；`check-design-docs.ts` 无 error；`typecheck` 通过。
- setting aligned：62 → 66（+4）。

## 7. 代码与测试证据

- `src/utils/settings/types.ts`（4 条 zod schema）
- `src/utils/auth.ts`（validateForceLoginOrg、单值预选 helper）
- `src/cli/handlers/auth.ts`、`src/components/ConsoleOAuthFlow.tsx`、`src/entrypoints/sdk/auth.ts`、`src/cli/print.ts`（CLI/interactive/SDK OAuth URL 参数接线）
- `src/utils/plugins/marketplaceHelpers.ts`（pluginTrustMessage，managed-only）
- `src/utils/plugins/mcpbHandler.ts`、`pluginOptionsStorage.ts`（pluginConfigs 来源过滤、user 写入与 secure storage）
- `src/utils/teleport.tsx`、`teleport/environmentSelection.ts`、`components/RemoteEnvironmentDialog.tsx`（按来源选择、忽略值显示）
- `tests/b4IntegrationSettings.test.ts`：schema 6 用例全过
  - forceLoginOrgUUID 接受 string/string[]、拒绝 number/混合数组
  - pluginTrustMessage 接受 string、拒绝 number
  - pluginConfigs 接受 `pluginId -> {mcpServers, options}`
  - remote.defaultEnvironmentId 接受 string
  - forceLoginMethod 接受 claudeai/console、**拒绝 gateway**（gap 坐实）
- PR #17 终审 TDD 红绿证据：
  - schema 数组用例修复前 **5 pass / 1 fail**（string[] 被 z.string 拒绝），修复后 6/0。
  - `b4ForceLoginOrg.test.ts` 修复前 **5 pass / 4 fail**：managed 数组内合法 org 被拒、数组消息/member 校验缺失、空数组未提前 fail closed、数组被传入 orgUUID；单 string 非 managed 预选与“不强制”原本已存在并作为回归用例保留。修复后与 schema 文件合计 **17 pass / 0 fail**（补 profile 失败 fail closed、非 managed 数组不强制回归）。
  - `b4PluginConfigSources.test.ts` 修复前读取 **3 pass / 10 fail**（project/local/当时 flag 用例与 user/managed 接受/合并）；另分别证实跨插件写入 **0 pass / 2 fail**、repository 触发 user 删除 **0 pass / 1 fail**。按 2.1.311 二进制将 flag 用例改为接受后亦先红，最终 **14 pass / 0 fail**。
  - `b4RemoteEnvironmentSources.test.ts` 修复前 **4 pass / 5 fail**：project/local ccpool_ 被写入真实 POST body、local 遮挡合法 user pool、/remote-env 误选；对话框 warning 另先红 **0 pass / 1 fail**。修复后 **11 pass / 0 fail**（含 Ink 实际渲染；另以 0/1 红证实 ccpool_ 选择原写 local，修复后写 userSettings，env_ 仍写 local）。
- 测试均为 mock/offline 边界：settings 来源、secure storage、OAuth profile、环境列表和 axios POST 为 test double；实际执行的是生产 resolver、validator、CLI OAuth 参数装配、teleport 请求构造与 Ink 对话框，不是 live OAuth/云端 session。

## 8. 文件覆盖与相关子系统

coverage：[upstream-config-b4-integration-managed.yaml](../../architecture/coverage/upstream-config-b4-integration-managed.yaml)。运行时代码主归属由 settings、auth、plugins、teleport 等既有 coverage 维护，本 spec 不重复拥有文件。相关子系统：settings（合并/来源）、auth（登录/org 强制）、plugins（MCP 配置/信任提示）、teleport（默认环境）。

## 9. 改进建议

按"太难先记下来跳过"，以下难项本轮跳过，仅记录功能缺口（72 条 missing）。后续若实现对应子系统，应各立独立 spec 并回填本矩阵 missing 条目。

| 优先级 | 触发场景与证据 | 建议方向 | 回归风险 | 验收方式 | 工作量 | 置信度 |
|---|---|---|---|---|---|---|
| P2 | MCP 子系统未实现（allowAllClaudeAiMcps、disableClaudeAiConnectors、allowClaudeInChromeWithManagedMcp 等 4 条 setting + 约 20 条 env：`MCP_TIMEOUT`、`MCP_DISCOVERY_CACHE*`、`MCP_OAUTH_CALLBACK_PORT`、`ENABLE_CLAUDEAI_MCP_SERVERS`） | 立 MCP 子系统 spec，实现 server 连接/discovery cache/OAuth callback/协议协商后回填 | 高 | MCP 连接与缓存行为测试 | L | 设计推断 |
| P2 | auth/gateway 未实现（forceLoginGatewayUrl、gatewayInternalNetworks + 约 16 条 env：`ANTHROPIC_AUTH_TOKEN`、`CLAUDE_CODE_OAUTH_*`、`CLAUDE_CODE_SKIP_*_AUTH`、gateway model discovery） | 立 auth-gateway spec，实现 gateway 认证/多 provider 跳过认证/OAuth refresh 后回填；forceLoginMethod `gateway` 同属此 | 高 | gateway 登录与 OAuth 行为测试 | L | 设计推断 |
| P2 | Remote Control / cross-session 未实现（crossSessionInbound、isolatePeerMachines、remoteControlAtStartup + 约 6 条 env：`CLAUDE_CODE_REMOTE`、`CLAUDE_CODE_BRIDGE_SESSION_ID`） | 立 Remote Control spec，实现会话/跨会话入站/对端隔离后回填 | 高 | Remote Control 会话行为测试 | L | 设计推断 |
| P3 | plugin / skill 未实现（pluginSuggestionMarketplaces、skillOverrides、skillListingBudgetFraction、skillListingMaxDescChars + 约 15 条 env：`CLAUDE_CODE_PLUGIN_*`、`CLAUDE_CODE_SYNC_SKILLS*`、`FORCE_AUTOUPDATE_PLUGINS`） | 立 plugin/skill spec，实现市场建议/skill 覆盖/同步安装后回填 | 中 | 插件与 skill 行为测试 | L | 设计推断 |
| P3 | remote managed settings 强制刷新未实现（forceRemoteSettingsRefresh） | 实现远程 settings 强制刷新机制后回填 | 中 | 远程刷新行为测试 | M | 设计推断 |
| P3 | forceLoginMethod 缺 `gateway`（上游 honors `gateway` 与 forceLoginGatewayUrl 同源；flash zod enum 仅 [claudeai, console]；b4 测试坐实 gap） | 随 auth-gateway 子系统补 `gateway` 枚举与登录流程 | 中 | forceLoginMethod gateway safeParse + 登录流程测试 | M | 测试坐实 |

## 10. 实现状态（2026-11-16）

- 4 条 partial → aligned（forceLoginOrgUUID / pluginTrustMessage / pluginConfigs / remote.defaultEnvironmentId）。
- forceLoginMethod 保持 partial（缺 `gateway`，gap 记录）。
- 72 条 missing 分类记录功能缺口（§9），难项跳过。
- `tests/b4IntegrationSettings.test.ts` 5 用例全过；`--batch 4` 0 诊断；design-docs 无 error；typecheck 通过。
- setting aligned：62 → 66（+4）。

## 11. PR #17 终审整改（2026-11-29）

终审发现上述 aligned 记录与真实消费者不符：teleport 与 `/remote-env` 都从 merged settings 读取，repository `ccpool_` 可导向 self-hosted；pluginConfigs 的 MCP/options 都从 merged settings 读取且保存会把其他 repository 插件复制进 user 文件；forceLoginOrgUUID schema 缺 string[]，managed 校验缺任一匹配/空数组 fail closed，OAuth 需只对单 string 预选。按本文决策表完成最小修复，三条保持 aligned 的依据是新增真实行为测试与 pinned 2.1.311 二进制，而非仅改矩阵状态。命令与退出码以本次执行记录及提交说明为准。


## 12. PR #17 独立复审整改（2026-11-29）

独立复审的 13 项 Critical/Important 均由真实消费者失败测试复现后修复，三条矩阵保持 aligned，不以改状态替代整改：

1. remote resolver 改为按 `SETTING_SOURCES` 顺序过滤 `getEnabledSettingSources()`；空 sources、仅 project、disabled local/managed 均不会注入或遮挡合法 enabled 值。
2. pluginConfigs 的 options/mcpServers 同样过滤 enabled 来源；保存与删除不再读写 disabled user settings，也永不改写 project/local。
3. 当前 HEAD 不存在复审所指旧 SDK 文件，真实 SDK 控制通道位于 `cli/print.ts`；新增 `entrypoints/sdk/auth.ts` 作为其生产 starter，把单 string `orgUUID` 传入 `startOAuthFlow`，数组与 unset 不预选。
4. `selectFallbackEnvironment` 统一 teleport 与 dialog 的 cloud → 非 bridge → 首项顺序，BYOC 排在 cloud 前也不会显示/连接不一致。
5. `/remote-env` 显式选择统一写 userSettings，并清除 project/local 的 `remote.defaultEnvironmentId`。这样后续 resolver/真实 teleport POST 使用新选的 `ccpool_new`，而不是旧 `env_old`；repository 只被删除旧 default，不会获得 `ccpool_` 写入能力。2.1.311 native offset 262849087 证实上游写 user、清 local 并对更高优先级值提示；为满足本次“显式选择对后续操作有效”的验收，本实现额外清理 project 旧值。
6. `getSettingsForSource('policySettings')` 对 remote cache 执行与 merged loader 相同的 `SettingsSchema().safeParse`，非法 remote 不再遮挡合法 MDM；resolver 另有 runtime string guard，非法高优先级值可回退到合法 user。
7. pluginConfigs 复用 settings 的数组合并 customizer，覆盖 user/flag/managed 的 options 与嵌套 mcpServers 数组 append/dedupe，同时保留高优先级对象字段覆盖。
8. managed `forceLoginOrgUUID` 在使用 `length/join/includes` 前验证 string 或全 string 数组；42、null、object、混合数组都稳定返回 invalid 且不请求 profile。
9. headless SDK `claude_authenticate` 通过 `installSDKOAuthTokens` 在持久化前用本次返回的 access token 做 managed 组织校验；错误组织与 profile 失败均不安装凭据、不报告成功。
10. managed 空字符串、空白字符串及数组内空值均 fail closed；非 managed 空字符串只保留 binary 证实的预选行为，不转化为组织强制。
11. SDK 控制通道 `startOAuthFlow` 与 CLI/Ink 共用 `getForceLoginOrgPreselection`，单字符串进入两个授权 URL，数组/unset 不预选。
12. `/remote-env` 检查每次 `updateSettingsForSource` 的结果；后续清理失败会回滚已写入值，写失败不显示成功。
13. pluginConfigs 恢复 built-in marketplace 的 alias/bare-ID → full-ID 读取顺序，跨来源合并仍遵守 enabled/trusted 过滤和 full-ID 字段优先级。

红绿证据：首轮 8 项整改记录为 teleport **11 pass / 7 fail → 18 pass / 0 fail**、plugin **14 pass / 9 fail → 23 pass / 0 fail**、managed 输入 **11 pass / 6 fail**，SDK starter 初红为模块/接线缺失；后续 5 项在同一真实消费者套件中补充回归；中断代理未留下可核验的逐项 RED 计数，因此不虚构红测数字。最终单文件结果为 forceLoginOrg **22 pass**、plugin **27 pass**、remote **21 pass**、SDK auth **8 pass**，均 0 fail；focused 七文件 **96 pass / 0 fail**，typecheck、matrix batch 4 与 design gate 均通过。所有 OAuth、profile、环境列表与 POST 均为离线 double，未访问真实服务。

## 13. PR #17 二次独立复审整改（2026-11-29）

二次复审的跨组件测试补足了首轮只看单文件的盲区：

1. remote managed settings 先执行整对象 schema 校验；非法时完整沿 MDM → managed file → HKCU 回退，避免非法 `allowManagedHooksOnly` 等值原样进入安全消费者。仅单独保留原始 `forceLoginOrgUUID`，使合法组织 pin 不被静默移除，非法/空组织值也仍由 `validateForceLoginOrg` fail closed。
2. `validateForceLoginOrg(accessToken)` 对 SDK 新返回 token 跳过 SSH/ambient-auth 的既有豁免；无参数 CLI 调用保持原行为。`ANTHROPIC_AUTH_TOKEN` 不再让 headless SDK 的错误组织 OAuth token 绕过校验。
3. `/remote-env` 在 user source 未启用时拒绝写入并显示错误；project/local 只清理 enabled 文件。写完后重新解析有效值，并按 2.1.311 native 原文追加 `settings pin …, which takes precedence here`，不再把 flag/managed 的旧默认值掩盖成无提示成功。
4. MCP 与 options 保存在任何 secureStorage 读取、更新或 scrub 前检查 user source；disabled 时抛出明确错误，不再只写敏感值或只 scrub 旧值后静默返回。

本轮直接观察 RED **76 pass / 8 fail**，最小修复后为 **84 pass / 0 fail**；其中唯一后续调整是把 managed 错误断言改成既有 env-token 分支的 `Required organization: org-a` 文案。完整 focused 七文件 **102 pass / 0 fail**，matrix/design 门禁保持通过。复审补充的 managed fallback 红测为 **49 pass / 2 fail**，修复后完整 focused 七文件 **105 pass / 0 fail**，typecheck 再次通过。

## 14. PR #17 最终验收整改（2026-11-29）

1. MCP/options 保存先通过既有 `slowOperations.clone()` 复制 user settings，再添加或 scrub 字段；`updateSettingsForSource` 返回 `ENOSPC` 时仍抛出，secure-storage-first 与 disabled-user fail-fast 不变。真实 loader 回归 RED 为 **27 pass / 2 fail**（旧值被 `new` 与 `unpersisted` 字段污染），GREEN 为 **29 pass / 0 fail**；options 在失败后清自身 memo cache，避免旧 memo 值掩盖缓存 mutation。
2. Linux `CI=true`、Bun 1.3.14 下用 sanitized `logError` 捕获证实 teleport 在 POST 前由 `getMainLoopModel()` 的默认订阅/auth 解析抛出缺少 CI 凭据；macOS 本地环境的凭据解释了平台差异。环境选择测试显式传 `model: 'test-model'`，生产 teleport 不改，session ID 与 POST body 断言保留。null 诊断同时报告 axios POST 次数且不打印 token。
3. `/remote-env` Ink 测试改为等待环境列表可见、每次 ArrowDown 后目标行获得焦点、Enter 后完成或显示错误；在首个输出条件满足后仅让出一个 event-loop turn 以挂载 passive input effect，不再依赖 10/20ms 固定等待。修复前本地 Linux 重现 **14 pass / 12 fail**（CI 另有 1 个 Ink 选择失败）；显式 model 后 26/0，条件等待完成后 Linux 连续三次 **26 pass / 0 fail**。这是本地 Linux 容器证据，仍需远端 GitHub Linux CI 确认；没有 live 云端 session 请求。

矩阵两条保持 aligned；本节的 runtime/失败路径证据来自真实生产函数与离线 test doubles，未修改 fixture 基线。
