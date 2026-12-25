---
id: upstream-config-b3-security-filesystem
batch: 3
title: B3：安全与文件系统对齐设计
date: 2026-11-20
status: draft
---

# B3：安全与文件系统对齐设计

本文实现全量配置对齐路线的 B3：权限（permissions.\*）、沙箱（sandbox.\*）、提交归属（attribution.\*）、托管 hooks 限制（allowManagedHooksOnly）及相关环境变量的来源、默认值、运行时读取与安全语义对齐。基线为上游 Claude Code **2.1.311**（npm stable）。工作统一在 PR wencaiwulue/flash#17（保持 Draft），批次间不独立合并。

## 1. 问题与约束

矩阵 `fixtures/upstream-config/2.1.311/compatibility.yaml` 中 `ownerBatch: 3` 共 70 条（68 setting + 2 env；40 partial / 28 missing / 2 blocked）。上游证据在 `inventory.json`（每条含 `types`/`default`/`scopes`/`sourceRules`/`precedence`/`lifecycle`/`excerpt`）。

与 B2（本地核心/UI 读取路径）不同，B3 条目多为**安全敏感**配置：权限规则决定工具调用是否放行，沙箱配置决定文件系统/网络隔离边界。对齐时除六维度（path/type/default/source/precedence/runtime）外，还须核对其 **fail-closed 语义**（读取失败/未设置时是放行还是拒绝），不得把"拒绝"误对齐为"放行"。

约束：每条须对齐六维度并记录证据；安全相关条目须额外记录失败语义；不得"仅 UI 或仅 schema 对齐"（主设计 §4.5 完成阻挡条件）。

## 2. 设计理由与备选方案

沿用 B2 的**六维度工作法**：逐条核对六维度，证据写入本 spec 决策表 + 矩阵 `dimensions.<dim>.evidence`，补缺后更新维度状态。按可独立评审的子系统切入，避免一次性铺开 70 条。

对安全敏感条目，额外评估两种对齐口径：
- **A. 仅对齐读取路径**（settings 来源/默认值）：与 B2 同模式，但对权限/沙箱而言，读取路径正确不等于安全语义正确。
- **B. 读取路径 + 失败语义双重对齐**（采用）：除来源/默认值/运行时外，显式记录每条在缺失/解析失败时的放行或拒绝行为，确保与上游 fail-closed 方向一致。

| 决策 | 采用方案 | 证据 |
|---|---|---|
| `permissions.defaultMode` 危险值的来源限制 | 不直接信任 merged settings；共享 `getDefaultPermissionModeFromSettings()` 将启用来源放入 Set，并按 canonical `SETTING_SOURCES` 从高到低读取 per-source 值（managed > flag > local > project > user），不依赖 `--setting-sources` 的输入顺序，忽略 project/local 的 `auto`/`bypassPermissions` 并继续向合法低优先级来源回退；初始模式、`isDefaultPermissionModeAuto()` 与 main 的 `shouldSetAutoModeFlagCli()` 共用该选择，避免 repository auto 泄漏为下游 intent；不改 CLI、remote、auto gate 或 disableBypass 分支 | 官方 [settings](https://code.claude.com/docs/en/settings#a-value-you-set-is-ignored) 明确 project/local 不接收这两个值；2.1.311 `inventory.json` sourceRules 同述并限定 VS Code 来源；本机下载的 2.1.311 darwin-arm64 二进制 strings 含 `only policy/user/flag settings may grant bypass/auto mode (projectSettings and localSettings are repo-controllable)` 及对应 ignored telemetry；仓库 `settings/constants.ts` 与 `settings.ts getSettingsForSource()` 提供同一来源链，external-stubs 无此配置的额外契约 |
| `sandbox.ripgrep` 的可执行文件来源 | 不信任 merged object；按 managed → `--settings` flag → user 取第一个已定义值，忽略 project/local；均 unset 才回退 `ripgrepCommand()`。文档的 `User or managed` 与二进制的 trusted chain 同读，其中 flag 是开发者显式会话设置 | 官方 [settings-reference](https://code.claude.com/docs/en/settings-reference#sandbox-ripgrep) 标明 Scope=`User or managed`；2.1.311 `inventory.json` 同述。重新下载的 2.1.311 darwin-arm64 二进制 SHA-256=`85d8c08707fcfd1e78ffa0204eefbc6ec9e4fe22f375fb2767ef85d957ed3161`（与 inventory 一致）含 `Wb=Hp().map(...ripgrep).find(...)`、`Hp(){return[...em(),...v2t()]}`、`v2t(){return[flagSettings,userSettings]}`；仓库 `getSettingsForSource()` 提供 per-source 证据，external-stubs 无额外契约 |
| `sandbox.enableWeaker*` 的 project/local 限制 | 非 admin-required 时保持正常 merged precedence，repository 可放宽；admin-required 时 merged `false` 仍生效，merged `true`/unset 只从 managed → flag → user 求值，因此 repository `true` 不能覆盖 user/managed `false`。admin-required 条件为 managed `allowUnsandboxedCommands:false`、flag 同项 `false`（managed `true` 除外）或 managed `allowManagedDomainsOnly:true`；不复用表示 `failIfUnavailable` 的既有 `isSandboxRequired()` | 官方 [sandboxing](https://code.claude.com/docs/en/sandboxing#repository-settings-under-an-admin-required-sandbox) 明确 admin-required 条件、repository `true` 被忽略而 `false` 仍生效，且 managed Boolean 优先；同一 2.1.311 二进制含 `w?th(merged,selector):merged`、`th(e,n){return e===false?false:M0(n)}`，`M0` 的 `$0()` 来源为 managed + flag + user。TDD 修复前 project/local `true` 在 managed/flag strict 与 managed domains-only 下均错误放行，修复后覆盖允许、拒绝、回退与优先级；external-stubs 无额外契约 |

## 3. 目标与非目标

目标：切入子系统的六维度证据齐全，来源/默认值/运行时读取与上游一致，安全条目失败语义一致，行为测试通过，矩阵维度状态与证据更新。

非目标（本轮）：不重构 permissions/sandbox 子系统架构；不实现上游有而 flash 无的沙箱后端（如 bwrap/Seatbelt 的新隔离机制）；blocked 条目（permissions.blockWritesOutsideWorkingDirectories、permissions.denyInsteadOfPrompting）先核对 blocked 原因再决定是否切入。

## 4. 架构、模块与数据流

子系统分组（每子系统单独决策、单独提交）：

| 子系统 | 条目数 | 说明 |
|---|---|---|
| attribution | 4 | 提交/PR/sessionUrl 归属文案，最小子系统，首个切入 |
| permissions | ~14 | 权限规则 allow/ask/deny/defaultMode/additionalDirectories 等 |
| sandbox | ~50 | 沙箱 enabled/filesystem/network/credentials 等，最大最复杂 |
| allowManagedHooksOnly | 1 | 托管 hooks 限制（与 B1 hooks 安全相关） |
| env | 2 | 安全/文件系统相关环境变量 |

切入顺序：attribution → permissions → allowManagedHooksOnly → sandbox（按子系统规模与安全敏感度递增）。

## 5. 失败语义与工程取舍

权限/沙箱配置的 fail-closed 方向是本轮核心核对点：例如 `permissions.deny` 解析失败应拒绝而非放行，`sandbox.enabled` 未设置时的默认隔离级别须与上游一致。取舍：优先复用 flash 既有的 settings 合并结果（getInitialSettings）而非新建 per-source 链；安全条目在 matrix notes 显式记录失败语义，便于审查。

## 6. 现状验收标准

- 切入子系统每条六维度证据齐全，安全条目附失败语义记录。
- 行为测试通过（schema 解析 + 运行时读取 + 失败语义）。
- 矩阵维度状态更新，`--batch 3` 0 诊断，design-docs 0 errors。
- 全 B3 完成需所有 70 条对齐或明确 excluded/blocked。

## 7. 代码与测试证据

- attribution（首个切入，建立 B3 工作法样板）：`src/utils/settings/types.ts` attribution 改 `z.union([object{commit,pr,sessionUrl}, z.literal(false)])`（补 sessionUrl 字段 + false 选项）；`src/utils/attribution.ts` getAttributionTexts/getEnhancedPRAttribution 开头加 `settings.attribution===false → 返回空`（隐藏所有归属），remote 分支加 `settings.attribution?.sessionUrl ?? true` 控制 session 链接省略。commit/pr 本即读 settings.attribution.commit/pr（默认 + 空字符串隐藏），验证+记录。`tests/b3AttributionSettings.test.ts` 8 用例（schema object/false/sessionUrl + getAttributionTexts 自定义/空字符串/false/includeCoAuthoredBy/默认）。
- 测试基建：attribution.ts import 工具 prompt 常量触发 REPLTool/constants ↔ FileReadTool/prompt 循环依赖（flash 固有）。测试用 `mock.module(FileReadTool/prompt)` + 动态 import 打破循环，归属逻辑可单测。
- permissions（第二个切入，已实现条目验证+记录）：defaultMode/disableBypassPermissionsMode/additionalDirectories 六维度 aligned。`initialPermissionModeFromCLI` 保留 merged settings 供 `disableBypassPermissionsMode` 等规则使用，但 defaultMode 由共享 `getDefaultPermissionModeFromSettings()` 将 `getEnabledSettingSources()` 转为 Set 后沿 canonical `SETTING_SOURCES` 逆序读取 `getSettingsForSource()`，避免把 merged 值或调用方来源数组顺序误当成优先级。`isDefaultPermissionModeAuto()` 也改用该 helper；main 的 auto intent 条件提取为纯函数 `shouldSetAutoModeFlagCli()` 并复用 helper，feature gate 仍留在 main，因此 project/local auto 不再写入 autoModeFlagCli。fail-closed：①project/local 的 `auto`/`bypassPermissions` 被忽略并记录 warning，可继续回退到合法 user；user/flag/managed 的合法值仍生效，project/local 的 acceptEdits/plan/default 保持原优先级，managed 优先；②CLI `--permission-mode`/`--dangerously-skip-permissions` 仍优先；③remote(CLAUDE_CODE_REMOTE) 仅 acceptEdits/plan/default，其余模式被忽略并告警；④disableBypassPermissionsMode 阻止进入 bypassPermissions（Statsig gate 优先于 settings），跳过并通知。additionalDirectories 为授权扩展（非 fail-closed 限制），permissionSetup/sandbox-adapter/PermissionUpdate 读取并合入允许目录。`tests/b3PermissionsSettings.test.ts` 35 用例（schema 5 + runtime 30：来源限制 4、合法危险来源 6、安全模式 4、回退 2、managed 优先与非 canonical 顺序 2、local/project/user 顺序 2、CLI 优先 2、user 安全默认 1、disable/remote 2、下游 auto intent 5）。
- 测试基建（permissions）：bun:test 的 `vi` 无 stubEnv/unstubAllEnvs，环境变量用 `process.env` 直接设置 + afterEach `delete`；merged settings 注入用 `setSessionSettingsCache`（`src/utils/settings/settingsCache.ts`，非 sessionSettingsCache），真实来源用 `spyOn(settingsModule, 'getSettingsForSource')`，每个用例恢复 spy 并 reset cache；`initialPermissionModeFromCLI({permissionModeCli,dangerouslySkipPermissions})` 可直接注入 settings/remote 测 fail-closed，Statsig gate 测试环境默认 false。defaultMode 来源回归按 TDD 验证：修复前 27 用例中 6 fail（project/local 的 bypass/auto 均原样生效，2 个回退用例被高优先级危险值遮蔽），修复后 27 pass；下游 intent 回归先原样提取 main 的 merged 条件，观察到 30 pass / 2 fail（project/local auto 均把真实 autoModeFlagCli 置为 true），共享 helper 后 32 pass。PR #17 终审再补 3 个生产入口来源顺序回归：RED 为 32 pass / 3 fail（非 canonical 输入分别错选 flag bypass、project plan、user auto），改 canonical Set 过滤迭代后 GREEN 35 pass；合法回退与下游 auto intent 原断言未改。矩阵本条 precedence/runtime 证据由这 3 个真实 `initialPermissionModeFromCLI` 用例补强，未改 fixture 基线。当前 Bun profile 的 TRANSCRIPT_CLASSIFIER 为 off，新增 intent 测试只覆盖纯来源选择、main 同款条件与真实 autoModeState；feature gate 未变由 diff 检查确认，不声称 feature-on runtime 验证。
- permissions allow/ask/deny 求值优先级（fail-closed 核心）：`checkRuleBasedPermissions`/`hasPermissionsToUseToolInner` 求值顺序 deny(1a) > ask(1b) > tool-specific(1c) > allow；deny 优先于 allow/ask（拒绝优先），ask 强制 prompt，safetyCheck(.git/.claude/.vscode/shell configs) bypass-immune 必须 prompt（permissions.ts:1144-1152），sandbox auto-allow Bash 为例外。`tests/b3PermissionRules.test.ts` 5 用例（deny 优先于 allow、deny 优先于 ask、ask 强制 prompt、仅 allow→null、无关工具不受影响），用轻量 mock tool/context（inputSchema.parse + checkPermissions + getAppState）直接驱动 checkRuleBasedPermissions，无需完整 tool/runtime。
- permissions 收尾：disableAutoMode 受 `feature('TRANSCRIPT_CLASSIFIER')` 门控（types.ts:71-78），feature off 时 generateSettingsJSONSchema 不含（已验证 permissions keys 无 disableAutoMode），标 partial + feature-gated；blockReadsOutsideWorkingDirectories 为功能缺口（上游 active v2.1.257，flash 无 zod/运行时），标 missing + 缺口记录；blocked 2 条（blockWrites v2.1.314、denyInsteadOfPrompting v2.1.319）Requires 证据完整，保持 blocked；父对象 permissions 标 partial（待 disableAutoMode/blockReads 解决）。
- allowManagedHooksOnly（第三个切入，单条安全敏感）：上游 Scope=Managed、Type Boolean、Default unset（all-scope hooks run）。flash 仅读 `getSettingsForSource('policySettings')`（Managed scope，防提权），`policySettings.allowManagedHooksOnly===true` → 只 managed hooks（getHooksFromAllowedSources 返回 policySettings.hooks，忽略 user/project/local）。fail-closed：非 managed 源不能启用；非 managed disableAllHooks 强制 managed-only（非 managed 不能禁用 managed hooks）。`tests/b3AllowManagedHooksOnly.test.ts` 5 用例（managed 启用/未设/仅非 managed 源设置无效/非 managed disableAllHooks 强制 managed-only/managed disableAllHooks 分支），用 spyOn mock settingsModule（getSettingsForSource + getSettings_DEPRECATED，对应 hooksConfigSnapshot 的 module-object import 设计）。
- sandbox（第四个子系统，最大 ~46 条）：zod 在 `entrypoints/sandboxTypes.ts`（非 types.ts），runtime 在 `sandbox-adapter.ts`（convertToSandboxRuntimeConfig + SandboxManager）。矩阵 46 条 = 26 条 path aligned（在 zod）+ 20 条 missing（功能缺口，上游 active 基线内，Requires 版本均 ≤2.1.311）。fail-closed 核心：convertToSandboxRuntimeConfig 的 denyWrite 总是含 settings.json 路径（防 sandbox escape 提权，sandbox-adapter.ts:230-244）；deniedDomains 用 permissions.deny 的 WebFetch(domain:) 规则实现（非独立字段，flash 有意差异）；allowManagedDomainsOnly/allowManagedReadPathsOnly 读 policySettings（Managed scope fail-closed）；ripgrep 仅 managed/flag/user，enableWeaker* 在 admin-required 下忽略 repository true。`tests/b3SandboxSettings.test.ts` 31 用例（schema 3 + convert 5 + source restrictions 20 + managed-only 3）。
- 测试基建（sandbox）：convertToSandboxRuntimeConfig 是 export 可直接注入 merged settings，同时 spyOn(settingsModule.getSettingsForSource) 构造真实 per-source 链，测 anti-escape/domain 提取与来源限制；shouldAllowManagedSandboxDomainsOnly 是 export，命名 import 的 live binding 在 bun 生效（无需 module-object import）。PR #17 终审来源整改按 TDD：新增 20 个 source restriction 用例后共 31 用例，修复前 **24 pass / 7 fail**（project/local ripgrep 2、user ripgrep 被 local 覆盖 1、admin-required weaker 4），失败值均为非法 merged 值；最小来源修复后为 **31 pass / 0 fail**。YAML matrix 不能 parse/stringify 批量更新（去引号+折行产生 1334 行 diff），必须逐条 Edit 保格式。
- sandbox 基础批 aligned（11 条）：enabled ?? false、autoAllowBashIfSandboxed ?? true（基线 2.1.311 默认 true，v2.1.324 上游才改 false）、allowUnsandboxedCommands ?? true、failIfUnavailable ?? false（enabled && failIfUnavailable → isSandboxRequired fail-closed）、excludedCommands、ignoreViolations、enableWeakerNestedSandbox/enableWeakerNetworkIsolation（默认 false 严格；非 admin-required 保持 merged precedence，admin-required 时 merged false 保留、true 仅 managed/flag/user）、ripgrep/ripgrep.command/ripgrep.args（managed > flag > user，忽略 project/local，均 unset 回退系统 ripgrep）。
- sandbox network/filesystem aligned：network 7 条（allowedDomains 提取 + WebFetch allow 规则合并、allowManagedDomainsOnly managed-only、allowUnixSockets macOS only、allowAllUnixSockets/allowLocalBinding/httpProxyPort/socksProxyPort 透传）；filesystem 5 条（allowWrite 默认 cwd/temp、denyWrite 含 settings anti-escape、denyRead、allowRead > denyRead re-allow、allowManagedReadPathsOnly managed-only 343 条件）。fail-closed：denyWrite 防 escape、managed-only 域名/读路径。network/filesystem 父对象标 partial（deniedDomains/strictAllowlist/tlsTerminate/disabled 等子项缺口）。
- sandbox 收尾：20 条 missing 功能缺口（用 python 精准替换 notes 行批量记录，不重格式化 YAML；diff 仅 20 notes 行，避免 parse/stringify 的 1334 行格式噪声）。deniedDomains 标 partial（功能等价：permissions.deny WebFetch(domain:) 规则实现拒绝域名，无独立 zod 字段，tests/b3SandboxSettings convert evil.com 用例）。sandbox 父对象标 partial（23 aligned + deniedDomains partial + 19 missing）。
- worktree（B3 文件系统子系统）：sparsePaths（worktree.ts:323-354 git sparse-checkout --cone）、symlinkDirectories（worktree.ts:583-586 符号链接 ?? []，默认无符号链接）六维度 aligned，tests/b3WorktreeSettings 3 用例；baseRef/bgIsolation/location 功能缺口（无 zod/运行时）。
- B3 env：2 个权限相关 env（CLAUDE_CODE_DISABLE_PERMISSION_PROMPT_NOTIFY_HOOKS、CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS）均为功能缺口（上游 active，flash 无实现）。EVEN_MORE_DANGEROUSLY 未实现 = 保持 rm 安全提示（更安全默认）；DISABLE_PERMISSION_PROMPT_NOTIFY_HOOKS 未实现 = Notification hooks 正常运行。

## 8. 文件覆盖与相关子系统

coverage：[upstream-config-b3-security-filesystem.yaml](../../architecture/coverage/upstream-config-b3-security-filesystem.yaml)。运行时代码主归属由 settings、config、permissions、sandbox 等既有 coverage 维护，本 spec 不重复拥有文件。相关子系统：settings（合并/来源）、permissions（权限求值）、sandbox（隔离）、hooks（B1 已对齐的 managed-only 安全限制）。

## 9. 改进建议

| 优先级 | 触发场景与证据 | 建议方向 | 回归风险 | 验收方式 | 工作量 | 置信度 |
|---|---|---|---|---|---|---|
| P1 | 权限/沙箱条目 fail-closed 方向未逐条核对（matrix ownerBatch:3 共 70 条，partial 40 / missing 28 / blocked 2） | 逐条记录缺失/解析失败时的放行或拒绝行为，与上游对齐 | 高 | 安全条目失败语义行为测试 | L | 待运行验证 |
| P2 | attribution 子系统最小（4 条），适合首个切入建立 B3 工作法样板 | 先切 attribution 验证六维度 + 失败语义工作法 | 低 | attribution 六维度证据齐全 + 矩阵更新 | S | 设计推断 |
| P2 | blocked 条目（blockWritesOutsideWorkingDirectories、denyInsteadOfPrompting）原因未核对 | 先读 inventory blocked 原因与 Requires 语句，决定是否可切入 | 中 | blocked 原因证据记录 | S | 设计推断 |

## 10. 实现状态（2026-11-20）

- B3 启动：范围确认为 70 条（attribution 4 / permissions ~14 / sandbox ~50 / allowManagedHooksOnly 1 / env 2），切入顺序 attribution → permissions → allowManagedHooksOnly → sandbox。
- attribution：attribution、attribution.commit、attribution.pr、attribution.sessionUrl 六维度 aligned（commit/pr 已对齐验证+记录；补 attribution:false 隐藏所有归属 + sessionUrl 字段与 remote 控制，tests/b3AttributionSettings 8 用例）。fail-closed：attribution:false 隐藏所有归属、sessionUrl:false 省略 session 链接，均非安全敏感（仅归属文案/链接显隐）。
- permissions（读取路径已 aligned）：allow/ask/deny/defaultMode/disableBypassPermissionsMode/additionalDirectories 六维度 aligned（tests/b3PermissionsSettings 35 + tests/b3PermissionRules 5 = 40 用例）。fail-closed：deny 优先于 allow/ask、ask 强制 prompt（safetyCheck bypass-immune）、defaultMode 忽略 project/local 的 auto/bypassPermissions 并按来源回退、remote 忽略不支持的模式、disableBypass 阻止 bypass（Statsig 优先）。
- permissions 剩余：disableAutoMode partial（TRANSCRIPT_CLASSIFIER 门控，feature off 时 schema/运行时不可用，上游 active）；blockReadsOutsideWorkingDirectories missing（功能缺口，需新增 zod + 读取路径限制）；父对象 permissions partial（待此二项）；blocked 2 条核对完成（Requires v2.1.314/v2.1.319 afterBaseline）。
- allowManagedHooksOnly：六维度 aligned（Managed scope + boolean + managed-only runtime，tests/b3AllowManagedHooksOnly 5 用例）。fail-closed：非 managed 源不能启用、非 managed disableAllHooks 强制 managed-only。
- sandbox（读取路径已 aligned）：基础批 11 + network 7 + filesystem 5 = 23 条 aligned；deniedDomains partial（功能等价，permissions.deny WebFetch 实现）；19 条 missing（功能缺口，notes 记录）；父对象 partial。tests/b3SandboxSettings 31 用例。fail-closed：denyWrite 防 escape、failIfUnavailable、managed-only 域名/读路径、allowRead > denyRead；PR #17 终审补齐 ripgrep trusted-source 与 admin-required weaker repository-true 限制。
- 矩阵 setting aligned=60（B2 26 + B3 34），`--batch 3` 0 诊断，design-docs 0 errors。
- worktree：sparsePaths/symlinkDirectories 六维度 aligned（worktree.ts 稀疏检出/符号链接，tests/b3WorktreeSettings 3 用例）；baseRef/bgIsolation/location 功能缺口。
- B3 读取路径对齐完成：**36 aligned**（attribution 4 + permissions 6 + allowManagedHooksOnly 1 + sandbox 23 + worktree 2），87 个 B3 测试全过（含 defaultMode 来源、非 canonical 顺序与下游 intent 回归，以及 sandbox 来源整改新增 20 个）。矩阵 setting aligned=62（B2 26 + B3 36），`--batch 3` 0 诊断，design-docs 0 errors。
- B3 剩余（非读取路径对齐范畴，留作后续子系统）：功能缺口实现（permissions.blockReads、sandbox 19 条、worktree 3 条、2 env）、feature 门控（disableAutoMode）、功能等价（deniedDomains）、afterBaseline blocked（2 条）。父对象 permissions/sandbox/network/filesystem/worktree 待功能缺口解决后标 aligned。
