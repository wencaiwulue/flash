---
id: ignored-by-design-implementation-roadmap
batch: roadmap
title: 上游功能缺口真实实现路线图
date: 2026-12-04
status: draft
---

# 上游功能缺口真实实现路线图

## 1. 背景、目标与硬约束

PR #17 固定上游 Claude Code 2.1.311，将配置矩阵推进到 731 条终态：93 aligned、620 ignored-by-design、8 afterBaseline blocked、10 removed/excluded。本文定义下一阶段如何把所有功能缺失型 ignored-by-design 转为真实实现，再迁移到精确的新 stable。

本路线图采用两阶段推进：第一阶段完成 2.1.311 已排除功能，第二阶段固定新 stable、处理漂移并实现当前 8 个 afterBaseline 条目。最终不允许通过修改矩阵状态、只加 schema、只读 env、测试 skip 或协议 fake 冒充完整实现。

### 硬性规则

1. 每个功能条目必须具有 path/type/default/source/precedence/runtime 六维证据，并补失败路径与生命周期。
2. 只有真实消费者、行为测试和独立 spec/code review 均通过，才能把 ignored-by-design 改为 aligned。
3. 常规 CI 不访问真实账号或外部服务；live-required 条目必须另行取得授权并记录真实结果。
4. 不提交真实凭据、用户 HOME、OAuth token、上游二进制或完整私有协议材料。
5. 2026-12-04 分支决策修订：用户明确选择复用 `worktree-upstream-config-b0` / PR #17，WP0 在独立工作区实施并完成终审后快进并入该分支；仍不得未经确认把 PR #17 合并到 main。
6. 每个功能子项目使用中文 spec/plan、登记 coverage manifest，并运行设计门禁。

## 2. 方案选择与证据

| 方案 | 内容 | 优点 | 缺点 | 决策 |
|---|---|---|---|---|
| A：依赖优先的垂直子项目 | 先 Settings/Query/Model，再安全、Code Mode、生态和外部集成 | 基础复用、真实功能逐块交付、评审范围清晰 | 前期 aligned 数量增长较慢 | **采用** |
| B：高风险能力优先 | 先做 managed、安全、Remote 和外部服务 | 最早暴露架构与服务风险 | 缺 Query/事件基础，返工和首周期成本高 | 不采用为默认顺序 |
| C：简单条目优先 | 先做默认值、来源和少量接线 | 短期数量下降快 | 容易把 schema/env 接线误当功能，核心缺口长期滞留 | 不采用 |

证据来源沿用现有三层方法：官方固定版本文档、精确上游二进制、本仓库实现与 external-stubs 契约。当前数量来自 `fixtures/upstream-config/2.1.311/compatibility.yaml`（PR #17 head `5a81ad1`）；具体子系统设计时不得直接引用 latest 作为不稳定证据。

| 决策 | 证据 |
|---|---|
| 两阶段推进 | 用户于 2026-12-04 选择先完成 2.1.311，再迁移精确新 stable |
| 全部功能缺口真实实现 | 用户于 2026-12-04 明确“全部转为真实实现” |
| 采用依赖优先的垂直子项目 | 用户于 2026-12-04 选择路线 A，并逐节确认架构、工作包和验收设计 |
| 当前 620/8/10/93 分布 | PR #17 的 2.1.311 compatibility matrix 与 final 0 diagnostics 记录 |

## 3. 能力审计与状态终态

### 3.1 三类现有能力

620 条不等于 620 个全新子系统。WP0 必须逐项区分：

- **present**：已有真实消费者，但缺六维证据、边界或失败路径；
- **partial**：已有部分功能，需补协议、来源、生命周期或外部验证；
- **missing**：功能子系统整体缺失，需要新建实现。

只有字符串出现、类型声明或 env 注入不算 present。

### 3.2 第一阶段量化目标

```text
当前：93 aligned + 620 ignored + 8 blocked + 10 excluded
目标：713 aligned + 0 ignored + 8 afterBaseline blocked + 10 removed/excluded
```

当前 config-acceptance 的 41 个显式 skip 必须转成真实通过场景；上游已删除的场景可移除，但必须保留 removed 证据。不得保留 blocked-by-prereq 作为完成状态。

上游明确要求 CLI 忽略的 Desktop-only 行为，可以用可证明的正确 no-op 验收，但不能借此跳过整个功能。deprecated 但仍有效的条目也必须实现其实际行为。

### 3.3 第二阶段目标

固定新 stable 后，原 8 个 afterBaseline 条目必须全部实现。新基线内不得存在 active missing/partial/different/ignored；只有文档明确晚于目标版本的条目才能留作下一轮 afterBaseline blocked。

## 4. 总体架构、关键流程与对象生命周期

### 4.1 架构与资源边界图

```text
WP0 条目审计与唯一归属
  │
  ▼
WP1 Settings/来源运行时
  │
  ├──► WP2 Query/Hooks ──► WP3 Model/Provider/Auth
  │         │                     │
  │         └──────────► WP4 安全与执行边界
  │                           │
  │                           ▼
  │                     WP5 Code Mode/工作流
  │                           │
  ├──────────► WP6 MCP/Plugin/Skill
  │                           │
  │                           ▼
  ├──────────► WP7 Remote/外部集成
  │
  └──────────► WP8 UI/平台/运维

全部当前基线工作包完成
  │
  ▼
WP9 固定新 stable → 漂移复核 + 原 8 个后续版本条目
```

资源边界统一为：配置文件与缓存、模型/API 请求、Ink/终端状态、子进程与临时目录、mock server 与端口、远程会话及凭据。每个子项目必须声明所有者、创建者、清理者和异常退出清理方式。

### 4.2 关键流程与失败路径

所有工作包遵循同一交付流：

```text
固定三层证据
→ 独立 spec 决策表
→ 真实消费者红测
→ 最小实现
→ 源码/dist/离线协议验收
→ 必要的 live 验证
→ 独立 spec/code review
→ 逐项更新矩阵
```

通用失败规则：非法来源不得放宽权限；配置损坏不得丢弃其他 managed 安全字段；写入失败不得污染缓存；超时/abort/初始化失败必须释放资源；外部服务失败必须显式降级或报错，不能显示虚假成功。

### 4.3 核心对象生命周期七列表

| 对象 | 创建 | 读取/运行 | 更新 | 失败 | 释放/清理 | 证据 |
|---|---|---|---|---|---|---|
| 路线图条目 | 从 ignored 矩阵生成 | WP0 审计与分配 | 子项目实施 | 重复/遗漏即门禁失败 | 条目转 aligned 后保留历史 | roadmap 校验 |
| 设置快照 | 各启用来源读取 | 合并后供消费者使用 | 写回前 clone | 解析/写盘失败回滚 | cache 失效或会话结束 | settings 行为测试 |
| Hook 注册 | 配置/插件/SDK 注册 | 事件触发与 matcher | 按身份注销/替换 | timeout/abort/坏 hook 隔离 | 正常结束、return、close | 真实触发测试 |
| Query/会话 | 新建/continue/resume/fork | 请求、工具和事件循环 | 新轮次/模型变更 | API 错误、取消、maxTurns | controller/transcript 清理 | SDK/dist 测试 |
| 执行资源 | sandbox/worktree/进程建立 | 命令或代码执行 | 状态更新 | 权限拒绝、超时、逃逸尝试 | kill、临时目录与终端恢复 | 隔离进程测试 |
| 远程会话 | 认证和环境选择后创建 | 事件流与跨会话消息 | 重连/interrupt/archive | 网络/认证/服务失败 | 流、凭据和本地资源清理 | offline + live 证据 |

## 5. 工作包详细设计

### 5.1 WP0：条目审计与归属

新增版本化 `fixtures/upstream-config/2.1.311/implementation-roadmap.yaml`。每个 ignored 条目必须且只能出现一次。

示例展示映射结构，不代表预先判定任何其他条目：

```yaml
- id: env:CLAUDE_CODE_EXPERIMENTAL_CODE_MODE
  workPackage: WP5
  capability: missing
  consumers: []
  acceptanceScenarios:
    - env-activation
    - managed-disabled
    - unsupported-account
    - cancel-and-resume
  externalEvidence: live-required
  owningSpec: upstream-code-mode
```

校验规则：620 条完整覆盖；ID 不重复；aligned、removed/excluded、afterBaseline blocked 不混入；consumers 必须有真实代码依据；acceptanceScenarios 不得为空；工作包完成后其 ID 必须全部离开 ignored。

### 5.2 WP1：Settings 与来源运行时

复用 `settings.ts`、`constants.ts`、`settingsCache.ts`、`types.ts`、`config.ts`，不建立第二套解析器。

流程：启用来源集合 → 各来源读取与 schema 校验 → canonical 顺序合并 → settings cache → 真实消费者 → clone、写回和失败回滚。

必须覆盖 user/project/local/flag/managed、非 canonical 输入顺序、数组合并、显式删除、disabled source 隔离、managed 部分损坏、legacy 限定回退和缓存写失败。每类新增配置记录创建、读取、缓存、更新、失效、写回和销毁。

### 5.3 WP2：Query 与 Hooks 核心

复用 `QueryEngine.ts`、`sdkQuery.ts`、`sdkQuerySession.ts`、`hooks.ts`、`schemas/hooks.ts`、`bootstrap/state.ts`。

流程：注册 hook → 真实事件 → matcher/来源过滤 → 执行回调或命令 → 处理 stdout/exit/timeout/abort → 继续或修改 query → 按注册身份释放。

必须逐项审计 2.1.311 的全部 33 个 hook（30 个 ignored 加 3 个已 aligned），不能停留在旧版 27 个事件范围；让 PostModelSwitch additionalContext 进入下一次真实模型请求；补 query cache/token 行为；统一 interactive/print/SDK 的事件顺序和错误结果；隔离未知事件和坏 hook；覆盖正常结束、初始化失败、return、close 和 abort。

每个 hook 根据协议覆盖真实触发、matcher、成功输出、失败输出/退出码、超时和取消；不适用项必须在子 spec 说明原因。

### 5.4 WP3：Model / Provider / Auth 核心

模型链：CLI/tool/agent definition/settings/env → alias/provider 归一化 → available/denied/access 策略 → 主循环或 subagent 模型 → provider 请求 → 可证明 fallback。

必须实现模型目录、capability、SUBAGENT_MODEL_FORCE、model access memory、unknown-model window、Bedrock/Vertex/Foundry 配置、API key/OAuth/AWS/GCP refresh 和 gateway 登录。覆盖模型不可用、凭据缺失、provider 不匹配、fallback 禁用等失败。

测试使用离线占位凭据和 mock provider；宣称支持真实 provider 的条目标记 live-required，没有实测时不得宣称全量完成。

### 5.5 WP4：安全与执行边界

复用 permissionSetup、permissions、sandbox-adapter、worktree 和进程执行基础设施，在实际执行前裁决。

流程：操作发起 → 真实路径/命令/资源解析 → managed/deny/ask/allow → sandbox/worktree/网络/写入检查 → 执行 → 结果与清理。

补齐读写路径、canonicalization、symlink/逃逸、sandbox 网络与 weaker isolation、worktree 生命周期、safe mode、process wrapper 和 auto-mode 限制。隔离测试允许成功、拒绝不执行、非法来源不放宽、异常无残留进程。

### 5.6 WP5：Code Mode 与工作流

WP5 子 spec 首先固定 2.1.311 的 Code Mode 界面、工具集、执行模型、账号门槛、进入/退出/恢复及 headless/SDK 行为；不得把它预设为普通 code execution 或虚构 UI/工具名。

生命周期：版本/账号/managed 检查 → env 读取 → 模式状态 → 执行/工作流循环 → 权限与 sandbox 裁决 → 完成/取消/退出/恢复 → 资源释放。

范围包括 EXPERIMENTAL_CODE_MODE=1/0、managed 禁用、workflow 开关/关键词/规模、后台任务和 stall timeout、usage-limit 继续、interrupt、resume/fork，以及与模型、权限、会话历史的交互。账号不符、managed 禁止、非法配置、超时、并发/深度上限、用量耗尽和恢复失败必须可观察，不能静默进入更宽松模式。

### 5.7 WP6：MCP / Plugin / Skill

复用 MCP 服务、mcpbHandler、pluginOptionsStorage、marketplace/trust 模块，统一插件 ID、alias 和 bare-ID。

生命周期：发现/安装 → 信任 → 配置与敏感值 → 加载/工具注册 → 执行/更新 → 卸载 → 配置、缓存和 secret 清理。

补齐 MCP 启动/重连/失败隔离、市场 allow/block/strict、配置数组合并和写失败回滚、插件/技能 staging 校验与原子同步、技能 shell 执行和卸载清理。覆盖非法包、重复安装、同步中断和服务失败；真实市场与账号同步另做 live 验证。

### 5.8 WP7：Remote 与外部集成

范围：Remote Control、remote managed settings、teleport、SSH、Cloud/Desktop、channels、cross-session。

生命周期：认证/组织校验 → 环境发现和可信选择 → 创建/恢复 → 事件流/工具/消息 → 重连/interrupt/archive → 凭据与资源清理。

必须保持 env_ 与 ccpool_ 来源边界，实现 managed 获取/校验/缓存/刷新、事件顺序与去重、Remote Control 启停、SSH 限制和 Cloud/Desktop 明确降级。认证失败、环境不可用、超时、流中断和清理失败均须有行为证据。

离线 fake 只证明协议；真实外部验证记录 head SHA、环境、运行链接和真实成功标记。

### 5.9 WP8：终端、UI、平台与运维

范围：剩余 TUI、通知、终端能力、键盘、无障碍、语言/时区、复制、状态栏、更新、遥测、voice 和平台差异。

流程：有效配置 → 终端/平台检测 → 渲染和输入 → 设置变更刷新真实消费者 → 通知/系统副作用 → 退出恢复。

每项设置必须落到 Ink、通知、终端序列、进程或系统调用；不支持的平台明确显示状态；退出和异常恢复 raw mode、光标、子进程和临时资源。使用 Ink、PTY、OSC/BEL 和 dist smoke；真实 OS 通知、Desktop、voice 单独授权验证。

### 5.10 WP9：新 stable 迁移

固定精确新 stable → 生成新 inventory/证据 → 与 2.1.311 非破坏性迁移 → 复核 carry-forward → 实现新增/变化及原 8 个 afterBaseline → 全量验证和独立终审。

不覆盖旧证据；类型、默认值、来源、优先级、生命周期变化必须重新审核；只有未变化 aligned 才能带当前版本复核记录 carry forward。

## 6. 测试与外部验证

### 分层验证

1. 单元：解析、来源、合并、状态机。
2. 真实消费者：QueryEngine、hook、Ink、notifier、进程。
3. dist 集成：SDK、CLI、mock 模型/MCP、隔离文件系统。
4. PTY/平台：交互、终端序列、信号和退出恢复。
5. live-required：真实 OAuth、provider、Cloud/Desktop、市场与企业策略。

常规 CI 保持离线；外部实测单独记录。任何 skip 必须有未完成含义，不能计入通过。

### 每条配置的验收矩阵

| 维度 | 必答问题 |
|---|---|
| path/type/default | 名称、类型、默认值是否与固定证据一致 |
| source/precedence | 来源是否合法，冲突优先级及 disabled 隔离是否正确 |
| runtime | 哪个真实消费者改变 CLI、SDK、UI、请求或进程行为 |
| failure | 非法值、服务失败、超时、取消、写失败如何处理 |
| lifecycle | 何时创建、缓存、更新、失效、释放或清理 |

## 7. 文档、评审与 PR 治理

每个 WP 下的功能子项目分别建立：

- `docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md`
- `docs/superpowers/plans/YYYY-MM-DD-<topic>.md`
- `docs/architecture/coverage/<subsystem>.yaml`
- `docs/architecture/coverage/manifest.yaml` 登记

功能 spec 第 4 章必须包含三个三级小节：架构与资源边界图、关键流程与失败路径、核心对象生命周期七列表。决策表必须带证据列，并通过 `bun scripts/check-design-docs.ts`。

本文是工程治理路线图，不替代功能 spec，也不单独登记功能 manifest。实施者报告不能代替独立评审；发现实现与矩阵不符时修代码和测试，不改状态掩盖。Cloud/Desktop、真实凭据和外部服务单独授权；合并逐 PR 确认。

## 8. 执行顺序与完成定义

```text
WP0 完整映射
→ WP1 spec/实施
→ WP2/WP3
→ WP4
→ WP5/WP6/WP8 按依赖推进
→ WP7 与真实外部验证
→ 2.1.311 终验
→ WP9 新 stable
```

完成定义始终是：真实实现、真实消费者、失败路径、生命周期、固定证据和独立评审同时存在。任何一项缺失都不得宣称该条目或工作包完成。
