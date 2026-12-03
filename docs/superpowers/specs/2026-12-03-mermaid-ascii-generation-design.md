---
id: diagram-generation
batch: 0
title: Mermaid 源图与 mermaid-ascii 生成式文本渲染设计
date: 2026-12-03
status: approved
---

# Mermaid 源图与 mermaid-ascii 生成式文本渲染设计

## 1. 问题与约束

项目当前有 **452 个文本图块、87 个 Markdown 文件**。现有 `check-text-diagrams.ts` 能检查显示列、矩形边框、明确连接和扇出/扇入，但 cli-startup、agent-swarms 等文件仍暴露出自由决策分支的布局问题。继续为每种图形追加手写过坐标规则，会同时增加误报、漏报和维护成本。

目标改为**源图与渲染分离**：Mermaid 是唯一事实来源，固定版本渲染器生成文本，checker 只做兜底。第一轮覆盖全部 452 块，不保留需要人工补空白的旧图。

约束与已确认决策：

- 使用 `AlexanderGrooff/mermaid-ascii` **1.6.2** 的 Go 原生发布二进制，不使用未经实测的 npm 包或 WASM 改造。
- 每份 Markdown 对应一个外部 `.mmd` 文件，多图通过稳定 ID 分隔；Markdown 只保留生成文本和源图标记。
- 全量迁移，不自动猜测旧图语义；每个源图都需要人工核对节点、连接、标题和标签。
- 生成器只有显式生成模式可以写文件；`--check` 和现有 `check:diagrams` 必须只读。
- 默认单元测试不访问网络；CI 需要执行真实官方二进制、checksum 和生成结果检查。
- 不改变产品运行时代码、bundled 行为或 external-stubs 协议。

## 2. 设计理由与备选方案

| 决策 | 实际机制 | 为什么采用 | 备选方案及不采用原因 | 代价 | 证据 |
|---|---|---|---|---|---|
| Go 版 mermaid-ascii 1.6.2 | 固定发布资产 + SHA-256 + 本地缓存 | 实测能正确生成中文决策分支，Mermaid 语法可直接承接源图 | npm `mermaid-ascii`：实测残留节点语法且 TD 布局错误；WASM：当前没有已验证实现 | 需要平台资产下载和安装逻辑 | 本地 `/tmp/decision.mmd` 对比渲染；官方 release `1.6.2` 资产清单 |
| Mermaid 外部源文件 | `docs/diagrams/**` 镜像文档路径，`%% @diagram <id>` 分块 | 源和生成结果有唯一边界，不在 Markdown 展示两套重复内容 | 内嵌 Mermaid + 文本副本：重复展示且容易误编辑副本；D2：语法迁移和 GitHub 展示成本更高 | 需要管理源文件和映射 | 用户在方案选择中确认“外部 .mmd + 生成标记” |
| 显式生成与只读 check 分离 | `generate:diagrams` 写入，`generate:diagrams --check` 只比较 | 防止 CI 静默改写文档，同时给本地作者明确更新入口 | checker 自动 `--fix`：会把校验和布局职责重新混在一起 | 需要两个命令路径和写入测试 | 现有 `check-text-diagrams.ts` 已证明只读 CLI 模式 |
| 全量迁移但逐块语义审查 | 452 块都生成，旧文字标签/分支逐项对照 | 避免部分文件继续依赖手工空格，同时不猜测图意 | 只修反馈文件：其他自由分支仍无保障；自动文本转 Mermaid：无法证明语义不变 | 迁移和审查工作量较大 | 当前全仓清单为 452 块 / 87 文件 |
| 现有 checker 降级为兜底 | 生成器负责布局，checker 检查所有输出 | 保留已有显示列和错误诊断价值，不强迫 checker 理解任意图形 | 删除 checker：失去生成器故障和旧文件回归保护 | 需要保留两套命令及边界说明 | `scripts/textDiagramChecker.ts` 与现有测试 |

D2 的官方文本导出契约是 `d2 input.d2 output.txt`，不是 `--txt`。它仍是未来布局能力的备选，但本轮不改用 D2 语法。证据：D2 官方 [Exports](https://d2lang.com/tour/exports/)、[CLI manual](https://d2lang.com/tour/man/) 与 [ASCII output](https://d2lang.com/blog/ascii/) 文档。

## 3. 目标与非目标

### 目标

- 为 452 个现有图块建立唯一 Mermaid 源和稳定 ID。
- 生成器能确定性地渲染、写入或以只读方式检查所有 Markdown 输出。
- 标记缺失、映射不唯一、源图缺失、渲染失败和输出过期均有明确诊断。
- 官方二进制按平台/架构安装，并验证发布 checksum。
- 迁移完成后没有需要人工补空白的旧图块；现有 `check:diagrams` 对全部输出零诊断。
- CI 能独立证明真实渲染器可用且生成结果与源同步。

### 非目标

- 不开发通用文本布局引擎，不实现 WASM 渲染器。
- 不把旧 ASCII 自动反解析成 Mermaid；语义迁移必须人工确认。
- 不在产品 CLI、bundled 二进制或 external-stubs 中引入 Mermaid 运行时。
- 不渲染 PNG/SVG，不引入浏览器或 DOM 依赖。
- 不改变图的业务语义、产品命名排除清单或双语正文。

## 4. 架构、模块与数据流

### 架构与资源边界图

<!-- text-diagram: docs/diagrams/superpowers/specs/2026-12-03-mermaid-ascii-generation-design.mmd#d001 -->
```text
┌───────────────────────────────────────────┐
│                                           │
│      docs/diagrams/**.mmd（唯一源图）     │
│                                           │
└─────────────────────┬─────────────────────┘
                      │
                      │
             解析 @diagram ID
                      │
                      ▼
┌───────────────────────────────────────────┐
│                                           │
│         scripts/diagramSources.ts         │
│                                           │
└─────────────────────┬─────────────────────┘
                      │
                      │
  建立 文档-图 ID-生成标记 映射
                      │
                      ▼
┌───────────────────────────────────────────┐
│                                           │
│        scripts/generate-diagrams.ts       │
│                                           │
└─────────────────────┬─────────────────────┘
                      │
                      ├────────────────────────────────────────┬────────────────────────────┐
                      │                                        │                            │
                      │                                    生成模式                      --check
                      │                                        │                            │
                      ▼                                        ▼                            ▼
┌───────────────────────────────────────────┐     ┌─────────────────────────┐     ┌──────────────────┐
│                                           │     │                         │     │                  │
│          scripts/mermaidAscii.ts          │     │      写入 Markdown      │     │ 只比较，不写文件 │
│                                           │     │                         │     │                  │
└─────────────────────┬─────────────────────┘     └────────────┬────────────┘     └─────────┬────────┘
                      │                                        │                            │
                      │                                        │                            │
                      │                                        │                            │
                      │                                        │                            │
                      ▼                                        ▼                            │
┌───────────────────────────────────────────┐     ┌─────────────────────────┐               │
│                                           │     │                         │               │
│             固定版本官方二进制            │     │ Markdown 中的文本代码块 │◄──────────────┘
│                                           │     │                         │
└───────────────────────────────────────────┘     └────────────┬────────────┘
                                                               │
                                                               │
                                                               │
                                                               │
                                                               │
┌───────────────────────────────────────────┐                  │
│                                           │                  │
│          check:diagrams 兜底校验          │◄─────────────────┘
│                                           │
└───────────────────────────────────────────┘
```

资源边界：

- 网络只存在于官方资产安装；单元测试通过 fake renderer 注入执行结果。
- 二进制缓存目录不入 Git，生成结果入 Git；文档正文与 Mermaid 源一一对应。
- 只有 `generate-diagrams.ts` 的生成模式可以写 Markdown；其他模块不得隐式改写文件。
- 现有 checker 不执行生成器，生成器也不调用 checker 来“修正”布局。

组件与公开接口：

| 文件 | 计划接口 | 单一职责 |
|---|---|---|
| `scripts/diagramSources.ts` | `parseDiagramSource()`、`parseGeneratedMarker()`、`buildDiagramMapping()` | 解析源图和标记，验证唯一映射 |
| `scripts/mermaidAscii.ts` | `resolveMermaidAscii()`、`renderMermaidToText()` | 安装/定位官方二进制并执行渲染 |
| `scripts/generate-diagrams.ts` | `generateDiagrams({ check, renderer })`、CLI | 编排文档读取、渲染、写入和差异检查 |
| `tests/diagramSources.test.ts` | 使用纯 fixture | 源解析、ID、标记和错误路径 |
| `tests/mermaidAscii.test.ts` | fake 下载/执行与临时目录 | 平台资产、checksum、执行失败；不访问网络 |
| `tests/generateDiagrams.test.ts` | fake renderer + 临时文档 | 写入、只读 check、过期输出和确定性 |

### 源文件与生成标记契约

路径镜像规则：

- `docs/superpowers/specs/X.md` → `docs/diagrams/superpowers/specs/X.mmd`。
- 其他 `docs/**` 按同一方式去掉 `docs/` 前缀后镜像。
- `README.md` → `docs/diagrams/README.mmd`；`README.zh-CN.md` → `docs/diagrams/README.zh-CN.mmd`。

一个源文件包含多个图时，每个图从独立注释开始：

```text
%% @diagram d001
flowchart TD
  A[Start] --> B[End]
```

`d001` 只作为稳定 ID，不是需要随编辑变化的位置。后续插入图使用新 ID，不重排已有 ID。ID 只需在单个源文件内唯一；跨文件映射一律使用 `源文件路径#ID` 复合键。Markdown 生成标记为：

`&lt;!-- text-diagram: docs/diagrams/superpowers/specs/X.mmd#d001 --&gt;`（实际写入时 `&lt;`/`&gt;` 为字面 `<`/`>`；文档内示例使用转义写法，避免被仓库级 `--check` 识别为真实标记）

标记后必须紧跟一个 `text` fenced block。生成器替换该代码块内容，不改动标记或图外正文。缺少标记、标记无 fenced block、重复 ID 和源/标记多对一都属于结构错误。

### 关键流程与失败路径

1. **发现**：读取 Git 范围内 Markdown 和 `docs/diagrams/**.mmd`，按稳定路径排序。
2. **解析映射**：同一源文件内的 ID 必须唯一，跨文件以 `源文件路径#ID` 作为唯一键；每个生成标记必须恰好指向一个复合键。第一轮的 `--check` 还要求没有未标记旧图块。
3. **解析渲染器**：优先使用显式 `MERMAID_ASCII_BIN`；否则使用版本缓存；缓存不存在或校验失败时下载固定版本资产并验证官方 checksum。
4. **渲染**：逐图调用二进制，要求退出码 0、输出非空且不含错误诊断。相同源在同一版本下必须产生相同输出。
5. **写入或比较**：生成模式只替换目标代码块；`--check` 聚合所有差异并返回 `1`，不写文件。
6. **兜底**：现有 `check:diagrams` 对生成文本和剩余旧文本执行同一套只读规则。
7. **失败**：安装、读取、执行或校验失败返回 `2`；源/映射/内容差异返回 `1`。任何失败路径都不能留下部分写入的文档；先计算完整结果，再逐文件原子替换。

### 核心对象生命周期七列表

| 对象 | 创建时机 | 持有状态 | 关键转换 | 结束/释放 | 失败路径 | 验证方式 |
|---|---|---|---|---|---|---|
| `DiagramSource` | 读取 `.mmd` 时 | 源路径、ID、Mermaid 文本 | 映射到 Markdown 标记 | 当前生成调用结束 | 同一源文件内重复 ID 或空源立即报错 | 源解析 fixture |
| `GeneratedMarker` | 扫描 Markdown 时 | 文档路径、源 ID、代码块范围 | 映射到唯一源图 | 当前文档检查结束 | 无对应源或缺 fence 报错 | 标记 fixture |
| `DiagramMapping` | 源和标记解析完成后 | 双向唯一映射与文档列表 | 驱动渲染和检查 | 当前调用结束 | 多对一、缺源、未迁移块报错 | 映射错误测试 |
| 渲染器二进制 | 首次需要渲染时 | 固定版本、平台资产、缓存路径 | 下载、checksum、执行 | 进程结束；缓存可复用 | 网络、平台、checksum 或执行失败 | fake 安装测试和 CI 真实检查 |
| `RenderedDiagram` | 单图渲染成功时 | 源 ID、规范化文本、输出哈希 | 写入或与现有代码块比较 | 当前文档写入完成 | 空输出或非确定性输出报错 | fake renderer 与重复执行测试 |
| `DocumentPlan` | 一个文档所有图渲染完成后 | 原文、目标范围、新内容 | 原子写入或只读比较 | 写入/比较完成 | 任一图失败则不写该文档 | 部分失败不写测试 |
| CLI 诊断集合 | 发现首个问题时开始聚合 | 路径、ID、错误类型、差异 | 稳定排序并设置退出码 | 输出后结束 | 不吞错误，不把差异误报为运行错误 | CLI 退出码与输出测试 |

## 5. 失败语义与工程取舍

| 场景 | 处理策略 | 边界 |
|---|---|---|
| 渲染器不在 PATH | 使用固定版本缓存，必要时下载并验证 | 不自动使用任意版本或 npm 包 |
| 网络不可用 | 保留已有文档和缓存；报安装错误 | 不用伪造输出冒充真实渲染 |
| 源图语义不清 | 停止该块自动迁移，人工核对原图 | 不从 ASCII 猜节点和边 |
| 某块渲染后视觉不理想 | 调整 Mermaid 源或间距，不手改生成文本 | 源始终是唯一修改点 |
| 同一源文件内多图共享 ID | 报结构错误，不自动重编号 | 防止错误覆盖输出 |
| 一个文档中途失败 | 不写该文档，其他已完成诊断可报告 | 不留下部分更新 |
| 生成结果每次不同 | 报非确定性错误并停止 | 不把随机输出提交到文档 |
| 旧 checker 不支持某生成形态 | 先修 checker 的明确规则；生成器不回写修正 | 保持生成与校验职责分离 |

主要代价是新增源文件、固定二进制安装和全量语义迁移工作量。这个代价比继续增加自由图形启发式规则更可控，也更容易在 CI 中验证。

## 6. 现状验收标准

实施完成后必须同时满足：

1. 452 个现有图块全部有唯一 Mermaid 源、稳定 ID 和生成标记；`generate:diagrams --check` 没有未迁移块或输出差异。
2. `bun run check:diagrams` 对全仓返回 `0`；生成结果不需要人工补空格。
3. 渲染器固定为 1.6.2，平台资产和 checksum 均有测试，CI 使用真实官方二进制成功执行。
4. 源解析、映射、写入/check、失败路径和确定性测试全部通过；默认测试无网络访问。
5. `bun scripts/check-design-docs.ts` 无结构错误，新脚本和测试只归 `diagram-generation` coverage。
6. `bun run typecheck`、`bun run build`、`bun run test` 均按退出码通过，测试输出无 `Failed test files`。
7. 逐块语义审查确认原图节点、分支和标签得到保留；唯一已批准的旧图删除项是 git-integration 孤立第三箭头。
8. PR 的 CI 真实运行通过，不以本地 fake renderer 结果替代。

## 7. 代码与测试证据

设计阶段证据：

- `scripts/textDiagramChecker.ts`、`scripts/check-text-diagrams.ts`：现有兜底校验和 CLI。
- `docs/superpowers/plans/2026-12-02-text-diagram-alignment.md`：现有图修复和规则边界。
- `AlexanderGrooff/mermaid-ascii` 1.6.2 官方 release：存在 Darwin/Linux/Windows 资产。
- 本地 `/tmp/decision.mmd` 的 Go 版实测：中文决策节点和分支输出成立。
- npm `mermaid-ascii` 1.0.0 实测：显示文字残留 Mermaid 节点语法且 TD 布局错误，因此不采用。
- D2 官方 Exports、CLI manual、ASCII output 文档：文本输出使用 `.txt` 文件扩展名。

计划验证证据：

- fake renderer 单元测试证明文档编排、写入边界、差异检查和错误语义，不冒充真实渲染。
- CI 的固定二进制生成检查证明真实渲染器、资产、checksum 和输出同步。
- 全仓源/标记计数、真实仓库测试和逐块语义审查共同证明迁移完成。

本节不声明这些实施验证已经运行；只有实际命令和退出码出现后才能更新为执行证据。

## 8. 文件覆盖与相关子系统

[Coverage](../../architecture/coverage/diagram-generation.yaml)

| 路径 | 计划改动 | 主责/边界 |
|---|---|---|
| `scripts/diagramSources.ts` | 新增源/标记解析与映射 | `diagram-generation` |
| `scripts/mermaidAscii.ts` | 新增固定二进制安装与执行 | `diagram-generation` |
| `scripts/generate-diagrams.ts` | 新增生成和只读 check 编排 | `diagram-generation` |
| `tests/diagramSources.test.ts` | 新增源解析测试 | `diagram-generation` |
| `tests/mermaidAscii.test.ts` | 新增 fake 安装/执行测试 | `diagram-generation` |
| `tests/generateDiagrams.test.ts` | 新增生成/检查测试 | `diagram-generation` |
| `package.json` | 新增生成命令 | 工程入口 |
| `.github/workflows/ci.yml` | 新增真实生成检查 | CI 工程配置 |
| `docs/diagrams/**` | 新增全部 Mermaid 源 | 文档源，不属于 src/tests/scripts coverage 根 |
| 现有 87 个 Markdown | 替换 452 个图块为生成结果和标记 | 保留正文与双语配对 |
| `scripts/textDiagramChecker.ts` 及测试 | 保留现有兜底，必要时补充明确规则 | `documentation-system`，不重复归属 |
| `docs/architecture/coverage/diagram-generation.yaml` | 新子系统 coverage | 设计阶段先建立空 groups；实现时登记实际文件 |

本 spec 注册到 manifest 和 INDEX。设计阶段 coverage 不引用不存在的实现文件；新增实现文件出现时同步增加 groups，避免幽灵路径。

## 9. 改进建议

| 优先级 | 触发场景与证据 | 建议方向 | 回归风险 | 验收方式 | 工作量 | 置信度 |
|---|---|---|---|---|---|---|
| P2 | 仅当 mermaid-ascii 1.6.2 的真实迁移记录显示某类图持续无法表达，且有具体源文件与失败输出 | 再评估 D2 `.txt` 或另一固定渲染器，不并行维护双渲染器 | 双渲染器会造成格式漂移 | 同一组失败源图的对比渲染和完整仓库检查 | M | 待运行验证：当前尚无此类全量证据 |
| P3 | 若未来确实需要浏览器/WASM 共享渲染，且有明确调用方 | 单独评估 WASM 适配层，不改变当前原生二进制契约 | 未验证的 WASM 文件系统和进程行为不兼容 | 独立 PoC、跨平台测试和输出一致性 | L | 待运行验证：当前没有 WASM 需求方 |

本轮只交付固定 Go 二进制 + Mermaid 源 + 生成文本 + 兜底校验，不实施上述可选扩展。
