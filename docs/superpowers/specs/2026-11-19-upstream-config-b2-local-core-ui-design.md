---
id: upstream-config-b2-local-core-ui
batch: 2
title: B2：本地核心与界面对齐设计
date: 2026-11-19
status: draft
---

# B2：本地核心与界面对齐设计

本文实现全量配置对齐路线的 B2：模型、thinking、压缩、输出、状态栏、终端、global-config 读取路径的来源、默认值、运行时读取和交互行为对齐。基线为上游 Claude Code **2.1.311**（npm stable）。工作统一在 PR wencaiwulue/flash#17（保持 Draft），批次间不独立合并。

## 1. 问题与约束

矩阵 `fixtures/upstream-config/2.1.311/compatibility.yaml` 中 `ownerBatch: 2` 共 42 条（22 missing / 13 partial / 1 excluded）。除 `teammateDefaultModel`（lifecycle=removed → excluded）外全部 active。上游证据在 `inventory.json`（每条含 `types`/`default`/`defaultDocumented`/`scopes`/`sourceRules`/`precedence`/`lifecycle`/`source`/`excerpt`，源自 settings-reference.md sha256=7817edfb）。

核心缺口不是"未实现"，而是**来源/默认值/运行时读取未对齐或未记录证据**。典型问题：`verbose`、`showTurnDuration` 上游 scope 为 `Any file`（settings 文件为主，`~/.claude.json` 旧值 fallback），但 flash 只从 `~/.claude.json`（GlobalConfig）读取，settings 文件的值不被消费者使用——用户在 settings.json 配置后不生效。

约束：每条 setting 须对齐 path/type/default/source/precedence/runtime 六维度；不得"只从错误来源读取"或"仅 UI 或仅 schema 对齐"（主设计 §4.5 完成阻挡条件）。

## 2. 设计理由与备选方案

采用**六维度工作法**：逐条核对六维度，证据写入本 spec 决策表 + 矩阵 `dimensions.<dim>.evidence`，补缺后更新维度状态。按可独立评审的子系统切入，避免一次性铺开 42 条。

对 showTurnDuration 的有效值读取，评估了两个方案：
- **A. 消费者内联** `getInitialSettings().x ?? getGlobalConfig().x ?? default`：零新 import 方向，但逻辑分散、不易单测。
- **B. config.ts 提供 `getShowTurnDuration()` helper**（采用）：config.ts 已 import `settings/managedPath.js`（config→settings 方向已存在，无循环），helper 集中优先级逻辑、可用注入点单测。verbose 等同模式条目可复用。

## 3. 目标与非目标

目标：切入子系统的六维度证据齐全，来源/默认值/运行时读取与上游一致，行为测试通过，矩阵维度状态与证据更新。

非目标（本轮）：不重构 config/settings 架构；verbose 的 `--verbose`/`viewMode`/`/focus` precedence 及分散消费者留待 global-config 子系统第二步；其余子系统（模型/状态栏/终端等）后续单独切入。

## 4. 架构、模块与数据流

showTurnDuration 数据流：

```
settings 文件（user/project/local/managed/flag）
  → loadSettingsFromDisk() 合并（低→高优先级）
  → getInitialSettings().showTurnDuration   [主来源]
~/.claude.json → getGlobalConfig().showTurnDuration   [旧值 fallback]
  → getShowTurnDuration() = settings ?? legacy ?? true
  → SystemTextMessage 消费者（"Cooked for" 时长渲染）
```

关键架构事实：`settings/types.ts` 最外层 schema 为 `.passthrough()`（types.ts:1113），未知 key 被保留，故 `getInitialSettings().showTurnDuration` 本即可读到 settings 文件值；真缺口曾是消费者只读 GlobalConfig。`getInitialSettings()`（settings.ts:834）返回按低→高优先级合并所有启用源的有效 settings，正是上游"settings 文件为主"的载体。

子系统分组（每子系统单独决策、单独提交）：

| 子系统 | 条目 |
|---|---|
| global-config 读取路径 | verbose、showTurnDuration（本轮切入） |
| 输出/显示开关 | outputStyle、showThinkingSummaries、showClearContextOnPlanAccept |
| 模型 | model、modelOverrides、modelPicker.*、modelPricing.*、modelSettings |
| thinking/压缩 | autoCompactEnabled、autoCompactWindow、fileCheckpointingEnabled |
| 状态栏 | statusLine.* |
| 终端/界面 | terminalTitleFromRename、terminalProgressBarEnabled、autoScrollEnabled、preferredNotifChannel、editorMode、theme、autoUpdatesChannel |
| autoMode | autoMode.* |
| autoMemory | autoMemoryDirectory、autoMemoryEnabled |
| IDE | autoConnectIde、autoInstallIdeExtension |
| teammate | teammateMode、teammateDefaultModel(excluded) |

### 决策表（global-config 读取路径）

| key | 上游 types/default/scopes | 上游 precedence | flash 现状缺口 | 决策 |
|---|---|---|---|---|
| showTurnDuration | Boolean / `true` / Any file | 无额外 | 仅 `getGlobalConfig()`，不读 settings 文件 | D1：`getShowTurnDuration()=settings??legacy??true`；D2：types.ts 加显式 zod |
| verbose | Boolean / `false` / Any file | `--verbose` 单会话覆盖；`viewMode`/sticky `/focus` 每会话覆盖 | 仅 GlobalConfig + CLI flag | D3：留待第二步，需核对 CLI/viewMode precedence |

- D1：showTurnDuration 有效值 = `getInitialSettings().showTurnDuration ?? getGlobalConfig().showTurnDuration ?? true`。
- D2：types.ts 增加 `showTurnDuration` 显式 zod（`z.boolean().optional()`，describe default true），对齐 path/type/default 并提供 `SettingsJson` 类型。
- D3：verbose 另含 CLI/viewMode precedence，留待后续。
- D4：default 维度无需改动（flash 已与上游一致）；本轮只补 source/runtime 读取路径 + schema 显式化。
- D5：teammateMode 有效值 = `getInitialSettings().teammateMode ?? getGlobalConfig().teammateMode ?? 'in-process'`；`--teammate-mode` 仍由 `captureTeammateModeSnapshot()` 单会话前置覆盖，既有 enum 不变。证据：冻结文档 `inventory.json:6239-6260` 明确 Any file、legacy fallback、默认 `"in-process"` 与 CLI precedence；2.1.311 native schema strings 含 auto/tmux/iterm2/in-process，但默认值以冻结文档为准；仓库契约为 `config.ts`、`settings/types.ts`、`teammateModeSnapshot.ts`，无 external-stubs 私有协议契约。

## 5. 失败语义与工程取舍

showTurnDuration 无 fail-closed 语义：读取失败/未设置时回退默认 true（显示时长），不阻断任何操作。取舍：优先复用 `getInitialSettings()` 的合并结果而非新建 per-source 优先级链，避免重复实现上游已有的合并语义；`getShowTurnDuration()` 集中在 config.ts，与 global-config 读取路径同层。

## 6. 现状验收标准

- showTurnDuration：settings 文件值覆盖 `.claude.json`；`.claude.json` 旧值在无 settings 值时生效；均无时默认 true。
- `tests/b2GlobalConfigPath.test.ts` 4 用例通过。
- 矩阵 `setting:showTurnDuration` 六维度 aligned，`--batch 2` 0 诊断。
- 全 B2 完成需所有 42 条对齐或明确 excluded。

## 7. 代码与测试证据

- `src/utils/settings/types.ts`：`showTurnDuration`、`verbose` 显式 zod（path/type/default）。
- `src/utils/config.ts`：`getShowTurnDuration()`、`getVerbose(cliVerbose)` + `getInitialSettings` import（source/precedence）。
- `src/components/messages/SystemTextMessage.tsx`：消费者改用 `getShowTurnDuration()`（runtime）。
- `src/main.tsx:1901`：`verbose = getVerbose(options.verbose)`（runtime，CLI>settings>legacy）。viewMode/sticky `/focus` 覆盖不适用——flash viewMode 仅 UI 视图（DiffDialog/LogSelector）、无 `/focus` 命令。
- `tests/b2GlobalConfigPath.test.ts`：10 用例（showTurnDuration 4 + verbose 6，含 CLI 覆盖），经 `setSessionSettingsCache` + `saveGlobalConfig` 注入，全 pass。
- 上游证据：`fixtures/upstream-config/2.1.311/inventory.json` 的 `setting:showTurnDuration`、`setting:verbose`。
- 输出/显示开关（已实现对齐，验证+记录证据）：`src/constants/outputStyles.ts`（getOutputStyleConfig 读 getSettings_DEPRECATED()=getInitialSettings()）、`src/utils/messages/systemInit.ts:55`（?? DEFAULT_OUTPUT_STYLE_NAME='default'）、`src/utils/betas.ts:274`（showThinkingSummaries !== true → REDACT_THINKING_BETA_HEADER）、`src/components/permissions/ExitPlanModePermissionRequest/ExitPlanModePermissionRequest.tsx:220` + `src/state/AppStateStore.ts:469`（settings=getInitialSettings()）。
- `tests/b2DisplaySettings.test.ts`：3 用例（outputStyle/showThinkingSummaries/showClearContextOnPlanAccept 的 source+default），全 pass。
- 状态栏：`src/utils/settings/types.ts` statusLine 加 refreshInterval(min 1)/hideVimModeIndicator；`src/components/StatusLine.tsx` 加 refreshInterval setInterval 定期 doUpdate；`src/components/PromptInput/PromptInputFooterLeftSide.tsx` showVim 加 `&& !hideVimIndicator`；`src/utils/hooks.ts` executeStatusLineCommand managed-only 已有。`tests/b2StatusLine.test.ts` 3 用例（完整解析/可选字段缺省/refreshInterval min 1）。
- 终端/界面（theme、preferredNotifChannel、terminalProgressBarEnabled；Any file + legacy fallback，复用 verbose 同模式）：`src/utils/settings/types.ts` 加三者显式 zod；`src/utils/config.ts` 加 `getThemeSetting()`/`getPreferredNotifChannel()`/`getTerminalProgressBarEnabled()`（settings ?? legacy ?? default）。消费者改接：theme 统一 `resolveThemeSetting(getThemeSetting())`（QueryEngine.ts:363/510、Stats.tsx:821/978、LogoV2.tsx:254、FastIcon.tsx:28），terminalProgressBarEnabled 经 Messages.tsx `progressEnabled`；preferredNotifChannel 在 flash 无独立运行时消费者（通知渠道逻辑不经此键），仅设置 UI + 统一读口。`tests/b2ThemeNotifSettings.test.ts` 9 用例（各 default/settings 覆盖/legacy 兜底）。
- PR #17 终审整改（真实消费者）：原记录遗漏主 UI `ThemeProvider` 与实际通知投递 `services/notifier.ts` 仍直读 GlobalConfig。按 TDD 扩展 `tests/b2ThemeNotifSettings.test.ts`，修复前 **15 pass / 4 fail**：settings theme 被 legacy dark 覆盖、无来源时 provider 得到 undefined；settings preferredNotifChannel 未触发 iTerm2、无来源时未走 auto。最小修复仅将 `ThemeProvider.defaultInitialTheme()` 改接 `getThemeSetting()`、`sendNotification()` 改接 `getPreferredNotifChannel()`；`initialState` 覆盖、auto 系统主题解析、通知 hooks 顺序、渠道 fallback 与失败返回路径不变。修复后 **19 pass / 0 fail**，其中真实 provider 5 用例、真实 notifier 3 用例；settings 注入为 session cache，终端投递为 test double，属于离线消费者证据。另用隔离 HOME + PTY + 本地 mock 模型驱动真实 CLI：`/theme` 在 legacy=dark/settings=light 时选中 Light；PushNotification 在 settings=iterm2/legacy=terminal_bell 时输出 OSC 9，反向配置时输出独立 BEL。该实测未向真实 OS 发送桌面通知。
- IDE（autoConnectIde、autoInstallIdeExtension；Global config scope）：运行时本即读 GlobalConfig（IdeAutoConnectDialog.tsx:54/105 `config.autoConnectIde !== true`/`=== true`、ide.ts:1299 `getGlobalConfig().autoInstallIdeExtension ?? true`），default false/true 已一致；本轮补 `src/utils/settings/types.ts` 显式 zod 声明以对齐 path/type（上游 settings schema 含此二 key），运行时 source 仍 GlobalConfig 未改。`tests/b2ThemeNotifSettings.test.ts` 2 schema 用例（boolean 接受/非 boolean 拒绝）。
- thinking/压缩与编辑器（autoCompactEnabled、fileCheckpointingEnabled、editorMode；Any file，复用 verbose 同模式）：`src/utils/settings/types.ts` 加三者显式 zod；`src/utils/config.ts` 加 `getAutoCompactEnabled()`/`getFileCheckpointingEnabled()`/`getEditorMode()`（settings ?? legacy ?? default）。消费者改接并保留 env precedence：autoCompact.ts isAutoCompactEnabled（DISABLE_AUTO_COMPACT 前置 return false）、fileHistory.ts fileHistoryEnabled（!isEnvTruthy(CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING)）、PromptInput/utils.ts isVimModeEnabled 与 vim.ts currentMode。`tests/b2CompactEditorSettings.test.ts` 9 用例（各 default/settings 覆盖/legacy 兜底）。
- 模型/teammate（model、modelOverrides、teammateMode）：model 本即读 `getSettings_DEPRECATED()`=`getInitialSettings().model`，含完整 precedence（/model > ANTHROPIC_MODEL > settings）与 availableModels allowlist，验证+记录；modelOverrides 本即读 `getInitialSettings()`（modelStrings.ts applyModelOverrides/resolveOverriddenModel，record 映射 + 反向解析），验证+记录；teammateMode 的 `getTeammateMode()` 为 settings ?? legacy ?? 'in-process'（上游 sourceRules 明确 legacy ~/.claude.json fallback），teammateModeSnapshot.ts captureTeammateModeSnapshot 保留 --teammate-mode CLI override precedence。`tests/b2ModelTeammateSettings.test.ts` 13 个离线用例（含 snapshot 默认与 CLI/UI clear），`tests/b2TeammateModeConfig.test.tsx` 另以真实 Ink/AppState/Keybinding 渲染 Config 1 用例。PR #17 独立复审先复现 unset UI 显示 auto：RED 0 pass / 1 fail；最小修改 Config fallback 为 in-process 后 GREEN 1 pass / 0 fail，同时同步 schema 描述、registry 注释与 snapshot 异常 fallback。显式 settings/legacy 与 CLI precedence 不变。未做外部 teammate runtime probe。

## 8. 文件覆盖与相关子系统

coverage：[upstream-config-b2-local-core-ui.yaml](../../architecture/coverage/upstream-config-b2-local-core-ui.yaml)。运行时代码主归属由 settings、config 等既有 coverage 维护，本 spec 不重复拥有文件。相关子系统：settings（合并/来源）、config（global-config）、hooks（B1 已对齐的 pricing 字段未来可由 modelPricing 子系统反哺）。

## 9. 改进建议

| 优先级 | 触发场景与证据 | 建议方向 | 回归风险 | 验收方式 | 工作量 | 置信度 |
|---|---|---|---|---|---|---|
| P1 | statusLine schema 缺 refreshInterval/hideVimModeIndicator（types.ts:591 仅 type/command/padding），上游含此二字段及 managed-only 安全限制 | 补两字段 schema + 运行时行为（刷新间隔/vim 指示器开关），核对 managed-only 限制 | 中 | statusLine 各字段行为测试通过 | M | 已证实 |
| P2 | 输出/显示开关 outputStyle/showThinkingSummaries/showClearContextOnPlanAccept default 已文档化、flash 类型一致 | 验证 default/source/runtime 并记录证据，无需改实现 | 低 | 六维度证据齐全 + 矩阵更新 | S | 实测 |
| P2 | B1 Pre/PostModelSwitch 的 `estimated_cache_write_usd`/`pricing` 字段默认（需定价表） | modelPricing 子系统建定价表后反哺 B1 cache 字段 | 中 | pricing 字段真实值行为测试 | L | 设计推断 |

## 10. 实现状态（2026-11-19）

- global-config 读取路径：showTurnDuration、verbose 六维度 aligned（`getShowTurnDuration()`/`getVerbose()` + tests/b2GlobalConfigPath 10 用例）。verbose 的 viewMode/`/focus` 覆盖不适用（flash 无此特性）。
- 输出/显示开关：outputStyle、showThinkingSummaries、showClearContextOnPlanAccept 六维度 aligned（已实现对齐，验证+记录证据，tests/b2DisplaySettings 3 用例）。
- 状态栏：statusLine、statusLine.type/command/padding/refreshInterval/hideVimModeIndicator 六维度 aligned。type/command/padding 及 managed-only 安全限制（executeStatusLineCommand shouldAllowManagedHooksOnly/shouldDisableAllHooksIncludingManaged/trust）本已实现；本轮补 refreshInterval（types.ts min(1) + StatusLine setInterval 定期 doUpdate）与 hideVimModeIndicator（types.ts + PromptInputFooterLeftSide showVim && !hideVimIndicator）。tests/b2StatusLine 3 用例。
- autoMemory/终端：autoMemoryDirectory、autoMemoryEnabled、terminalTitleFromRename、autoUpdatesChannel 六维度 aligned（已实现对齐，含 autoMemoryEnabled 的 env/`--bare` precedence 与 autoMemoryDirectory 多源读取，验证+记录，tests/b2TerminalMemory 4 用例）。
- 终端/界面：theme、preferredNotifChannel、terminalProgressBarEnabled 六维度 aligned（Any file + legacy fallback，补 settings 层 helper + 消费者改接；PR #17 终审补齐 ThemeProvider/sendNotification 真实消费者，tests/b2ThemeNotifSettings 19 用例）。
- IDE：autoConnectIde、autoInstallIdeExtension 六维度 aligned（Global config scope，运行时本即读 GlobalConfig，补 settings schema zod 声明对齐 path/type，tests/b2ThemeNotifSettings 2 schema 用例）。
- thinking/压缩与编辑器：autoCompactEnabled、fileCheckpointingEnabled、editorMode 六维度 aligned（Any file，补 settings 层 helper + 消费者改接并保留 env precedence，tests/b2CompactEditorSettings 9 用例）。editorMode 的 /vim 写路径仍 GlobalConfig，与上游写 user settings 有 gap，留待写路径对齐。
- 模型/teammate：model、modelOverrides、teammateMode 六维度 aligned（model/modelOverrides 已实现对齐验证+记录；teammateMode 为 settings > legacy > 默认 in-process，保留 --teammate-mode CLI override precedence，tests/b2ModelTeammateSettings 13 用例 + tests/b2TeammateModeConfig 真实 UI 6 用例；unset UI/snapshot fallback 均为 in-process）。
- 矩阵 setting aligned=26，`--batch 2` 0 诊断，design-docs 0 errors。
- **B2 配置读取路径对齐完成**：42 条中 26 条 aligned、1 条 excluded（teammateDefaultModel lifecycle=removed）。其余 15 条为功能缺口或复杂 precedence，不属"读取路径对齐"范畴，留作各子系统专门切入：modelSettings/modelPicker.*/modelPricing.*（无 zod 无运行时读取，功能缺口）、autoMode.*（allow/soft_deny/environment 已实现，hard_deny/classifyAllShell 功能缺口 + feature('TRANSCRIPT_CLASSIFIER') 门控 + scope 含 local/flag 待核对）、autoCompactWindow（复杂 --autocompact/env/modelSettings precedence）、autoScrollEnabled（无消费者需实现 auto-scroll 行为）。

## 11. PR #17 最终验收 Config 真实消费者整改（2026-11-29）

最终复审发现两个展示行仍绕开有效值 getter：`teammateMode` 在 settings=tmux、legacy unset 时误显示 in-process；`preferredNotifChannel` 在 settings=terminal_bell、legacy=auto 时误显示 Auto。最小修复仅把 `Config.tsx` 两行的 `value` 分别改接 `getTeammateMode()` 与 `getPreferredNotifChannel()`。teammate 行不把 CLI override 混进 value，既有 `[overridden: …]` label 单独保留；显式 `auto`、onChange、legacy 写入范围和通知投递逻辑均未改。

真实 Ink/AppState/Keybinding `Config` 回归先隔离无关默认值后观察 RED **1 pass / 5 fail**：三个 teammate 用例分别错选 legacy in-process/tmux/auto，notification 覆盖用例错显示 Auto，unset notification 因 undefined 进入 `toString()` 而无法渲染；既有 unset teammate 默认用例保持通过。修复后 GREEN **6 pass / 0 fail**，覆盖 settings > legacy、显式 auto、CLI label/effective value 分离、notification Terminal Bell 与 unset Auto。矩阵两条的 runtime 证据由这些真实 UI 消费者补强，未修改 fixture 基线；这是离线 Ink 证据，不是外部 teammate 或 OS 通知实测。
