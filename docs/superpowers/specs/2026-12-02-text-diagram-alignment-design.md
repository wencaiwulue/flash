---
id: text-diagram-alignment
batch: 0
title: 全仓 Markdown 文本框线图对齐与只读校验设计
date: 2026-12-02
status: approved
---

# 全仓 Markdown 文本框线图对齐与只读校验设计

本文是文档工程改造设计，不改变 flash 产品行为或上游兼容语义，因此不引入上游行为决策。新增脚本和测试由现有 `documentation-system` 子系统承担唯一 coverage 主责；本工程 spec 不另注册为功能子系统。

## 1. 问题与约束

项目中的文本框线图存在真实对齐问题，不只是 Markdown 渲染错觉。2026-12-02 对 `docs/**`、`README.md` 和 `README.zh-CN.md` 的只读扫描找到 **86 个包含框线字符的 Markdown 文件、449 个含框线字符的代码块**；该数量是排查基线，不代表全部代码块都有错误，也不作为硬编码测试数字。

已确认的问题类型：

1. 中英混排按字符数而不是终端显示单元补空格，导致右边框外移。例如 `docs/superpowers/specs/2026-11-12-model-api-design.md` 的“调用方与责任边界”图。
2. 纯英文内容也存在上下边框宽度不一致、内容贴边和竖线错位。例如 `docs/superpowers/specs/2026-11-12-plan-worktree-design.md` 的“架构与资源边界图”。
3. 部分框间连接线和箭头没有落在对应连接点的显示列上。

约束：

- 用户已确认覆盖全仓 Markdown，并采用“保留文本图、保守校验、一次性修复”方案。
- 保留 `text` fenced block 和离线可读性，不迁移 Mermaid，不实现通用自动格式化器。
- 对齐以终端显示单元为准，复用 `src/ink/stringWidth.ts`，不另造 CJK 宽度规则。
- 只调整图内空白、边框长度和连接点位置，不改变流程语义、产品命名或正文。
- 校验器只读；保留工作区已有的非图形改动，不通过 checkout、整文件重写或覆盖提交回退用户工作。
- 不设置通用文件忽略清单。合法图形触发误报时收窄规则并增加测试，而不是豁免文件。

## 2. 设计理由与备选方案

| 决策 | 实际机制 | 为什么采用 | 备选方案及不采用原因 | 代价 | 证据 |
|---|---|---|---|---|---|
| 保留文本框线图 | 修复现有 fenced block，维持纯文本阅读 | 改动聚焦对齐，保留离线阅读和 diff 可审查性 | 全部迁移 Mermaid：改变文档表达，数百个现有代码块的迁移和语义审查成本高 | 仍需维护文本布局 | 用户在方案选择中确认“保守校验与修复” |
| 保守、只读校验 | 仅检查可机械判定的框线、显示列和明确连接关系 | 能防止回潮，同时避免猜测自由图形语义 | 通用自动格式化器：跨框、嵌套和树形分支误判风险高 | 少数复杂图需人工判断 | 用户明确选择“修复并加校验”，未选择自动格式化器 |
| 统一显示宽度实现 | 复用 `stringWidth()` 计算前缀显示列 | 与终端 UI 使用同一宽度语义，避免重复实现 | JS `string.length`：会把中文按一个长度计数；新增依赖：没有必要 | 校验结果继承现有终端宽度边界 | `src/ink/stringWidth.ts`；`package.json` 的 `get-east-asian-width` 依赖 |
| 纯模块与薄 CLI 分离 | 解析/规则返回结构化诊断，CLI 负责 Git 发现和输出 | 单元测试不依赖进程和文件系统，职责可独立理解 | 全部塞入 `check-design-docs.ts`：混淆 spec 契约与图形排版，继续扩大已有文件 | 增加两个脚本入口文件 | `scripts/check-design-docs.ts` 已承担注册、链接和 ownership 检查 |
| 测试与 CI 双入口 | `bun run test` 自动发现测试，CI 另运行 `check:diagrams` | 本地和 CI 都能防止回潮，CI 失败位置清晰 | 只修文档：无法防止新增错位；只跑单元 fixture：无法保证真实仓库干净 | 多一个 CI 步骤 | `scripts/test.ts` 的测试发现逻辑；`.github/workflows/ci.yml` |
| 复用 documentation-system 主责 | 新脚本/测试登记到现有 coverage，并补充主责 spec 职责 | 避免新增文件无 owner，也避免为工程改造虚构新产品子系统 | 新建功能子系统注册：不符合工程改造边界；不登记：会产生 uncovered 诊断 | 需同步既有 spec 与 coverage | `docs/architecture/coverage/documentation-system.yaml` |
| Mermaid 渲染方案回退（2026-12-04） | 曾实施“Mermaid 源图 + mermaid-ascii 1.6.2 生成文本”（2026-12-03 spec，已删除），全量迁移后整体回退，恢复手写文本图 | 生成器把每个节点强制套框、强制留白、同列等宽，密度和信息量显著低于手写的“主干+行内侧分支”文本图；代表性对比：hooks 执行流程手写 45 行 vs 生成 429 行，用户判定生成效果更差 | 继续调优源图/参数：两轮专项优化（紧凑参数、折叠重排）后仍无法达到手写密度，属于渲染器结构性限制 | 回退提交保留全部迁移历史供审计；checker 增加 `MAX_DIAGRAM_WIDTH` 规则防止后续手写图超宽 | 用户对生成效果的评价“效果太差了，还没有模型直出的好”并确认完全回退；`git log` 中的迁移与回退提交序列 |
| 图宽上限规则（2026-12-04 追加） | `MAX_DIAGRAM_WIDTH`：文本图块内最宽行不超过 400 显示单元 | 终端在约 120 列处折行，超宽图失去对齐意义；400 是防极端值的保守上限，现有全仓图最大约 160 | 更紧的上限（如 120）：现有合法图即被拒，需先逐图重排 | 手写图新增超宽会被立即拦截 | 全仓宽度勘察（恢复手写图后 0 违规）；`tests/textDiagramChecker.test.ts` 宽度 fixture |

## 3. 目标与非目标

### 目标

- 修复全仓现有 Markdown 文本框线图的可确认对齐问题。
- 按显示单元检查矩形框、嵌套框、并排框、明确竖直连接和可识别树形前缀。
- 输出包含文件、行号、错误类型和实际/期望显示列的稳定诊断。
- 将真实仓库扫描纳入 `bun run test`，并在 CI 提供独立检查步骤。
- 为新增脚本和测试建立唯一、明确的 `documentation-system` coverage 主责。
- 保留现有双语文档配对和工作区未提交改动。

### 非目标

- 不改变图的节点、流向、功能描述或架构决策。
- 不自动居中所有文字，不要求树形图或普通代码块每行等长。
- 不校验 Markdown 表格、正文箭头、普通源码中的个别框线字符或图的语义正确性。
- 不支持 `--fix`，不自动重排任意 ASCII art，不引入 Mermaid 运行时或渲染依赖。
- 不承诺不同终端、字体对 emoji 或 East Asian Ambiguous 字符具有完全一致的视觉宽度。
- 不扫描 `.git`、依赖/构建产物或 `.claude/worktrees` 下的嵌套仓库副本。

## 4. 架构、模块与数据流

### 架构与资源边界图

```text
Git Markdown 清单（tracked + 非 ignored untracked）
  ↓
scripts/check-text-diagrams.ts
  ├─ 文件发现、读取、诊断排序与退出码
  └─ 调用
       ↓
scripts/textDiagramChecker.ts
  ├─ fenced block 提取
  ├─ 显示列映射 ─────→ src/ink/stringWidth.ts
  ├─ 矩形框与树形前缀识别
  └─ 对齐规则 ───────→ 结构化诊断
                            ↓
              CLI / bun run test / CI
```

资源边界：

- 仅读取 Git 工作区内的 Markdown；不访问网络，不写文件，不启动产品进程。
- `textDiagramChecker.ts` 不依赖 Git、进程退出码或真实文件系统，输入为路径和文本，输出为诊断数组。
- `check-text-diagrams.ts` 是唯一 CLI 入口；`import.meta.main` 之外不得产生进程副作用。
- 显示宽度只从 `src/ink/stringWidth.ts` 获取；脚本不属于 bundled 产品运行路径。

组件职责：

| 文件 | 职责 | 不承担的职责 |
|---|---|---|
| `scripts/textDiagramChecker.ts` | 提取代码块、建立坐标、识别候选、执行规则、返回诊断 | 文件发现、读写、打印、`process.exit` |
| `scripts/check-text-diagrams.ts` | Git 清单、文件读取、诊断排序与输出、退出码 | 图形布局推断、自动修复 |
| `tests/textDiagramChecker.test.ts` | 规则 fixture 与真实仓库零诊断验收 | CLI 进程行为 |
| `tests/textDiagramCli.test.ts` | CLI 输出和退出码 | 逐一复制全部规则测试 |

### 关键流程与失败路径

1. **文件发现**：通过 `git ls-files --cached --others --exclude-standard -z` 获取 Markdown，包含当前未跟踪文档，排除 `.claude/worktrees/**`；NUL 分隔避免路径空格问题。Git 命令失败属于运行错误。
2. **代码块提取**：识别 Markdown 反引号和波浪线 fenced block，保留起始行号和 info；只对无语言标记或 info 为 `text`、`txt`、`plaintext`、`ascii` 的块进行图形候选识别，其他语言块作为普通源码跳过。行内代码不处理，未闭合 fence 只按文本块边界处理，不扩展成通用 Markdown lint。
3. **候选识别**：同一行由 `┌`、`┐` 以及允许的横向边框/连接字符组成完整顶边时，进入矩形检查；普通代码中的零散 `│`、箭头或 Markdown 表格不构成候选。存在可识别底边但角列不同时按宽度错误处理；不存在可识别底边时报告 `UNCLOSED_BOX`。
4. **显示列映射**：逐行把字素前缀转换为终端显示列，框线配对、内容右边框和连接点都使用显示列，不使用 UTF-16 index。图中出现 Tab 时报告 `TAB_IN_DIAGRAM`，因为不同渲染环境的 tab stop 可能不同。
5. **矩形校验**：顶边和底边的左右角必须分别同列。配对从后向前处理，优先最近且至少一角对齐的底边；若无角对齐，按全局几何距离选择，避免窃取后续框或并排框的底边。中间行收集全部活动框的左右边界，与实际竖线做单调最小代价分配，同列共享侧边按一个边界组处理。上下角宽度不一致报告 `BOX_WIDTH_MISMATCH`；左边框偏移，或某行完全缺少右边框，报告 `BOX_SIDE_MISMATCH`；右边框存在但位于其他显示列（包括内容溢出导致的偏移）报告 `BOX_ROW_WIDTH`。该算法支持嵌套、并排和共享侧边，不使用整行总宽度代替框坐标。
6. **连接校验**：仅当框边连接点与相邻竖直连接行之间存在唯一、明确关系时，要求 `│`、`▼`、`▲` 与对应 `┬`、`┴`、`┼` 或箭头同列；关系不唯一时跳过，不猜测。对明确扇出，过滤活动外框侧边后，箭头必须落在对应子框中心；无子框时，按两个以上空格分隔的文字标签计算中心。对明确扇入，汇流左右端点必须落在最外子框连接列。可确认错位报告 `CONNECTOR_COLUMN_MISMATCH`。
7. **树形前缀校验**：只对由空格、`│`、`├─`、`└─` 构成的明确树形前缀建立层级；首个分支不得从带竖线的流程中部启动。含 `▼`、`↓`、`↑`、`→`、`►` 或 `├─>` 的混合决策流程跳过树形规则。空引导行允许出现当前祖先和下一行分支列；主流竖线会重置树组。可确认错位报告 `TREE_INDENT_MISMATCH`，不要求树形内容行等长。
8. **诊断与退出**：CLI 聚合所有文件结果，按路径、行号、规则代码稳定排序。对齐诊断为退出码 `1`；Git、读取或意外运行错误为 `2`；零诊断为 `0`。任何路径都不写 Markdown。

诊断格式至少包含：

```text
path:line: CODE expected column N, actual column M
```

缺少可比较列的 `UNCLOSED_BOX`、`TAB_IN_DIAGRAM` 等诊断提供具体原因，不伪造期望列。输出可限制条数以避免首屏被大量历史错误淹没，但必须打印各规则与文件的错误总数；限制输出不得改变退出码或真实仓库测试的失败结果。

### 核心对象生命周期七列表

| 对象 | 创建时机 | 持有状态 | 关键转换 | 结束/释放 | 失败路径 | 验证方式 |
|---|---|---|---|---|---|---|
| Markdown 文件 | Git 清单返回路径后 | 路径与原始文本 | 按行提取代码块 | 文件检查完成后释放引用 | 读取失败产生运行错误，CLI 返回 `2` | CLI 读取失败测试 |
| Fenced block | 识别到 opening fence 时 | 文本行、起始行号、fence 类型 | 转为带绝对行号的候选块 | closing fence 或文件末尾 | 未闭合时不检查块外正文 | 反引号、波浪线和未闭合 fixture |
| 框候选 | 识别到完整顶边时 | 顶边行、左右显示列 | 配对底边并建立侧边区间 | 底边配对完成或诊断未闭合 | 缺底边、角列不一致产生结构化诊断 | 未闭合和宽度不一致 fixture |
| 显示列映射 | 检查候选行时 | 字符位置到显示列的局部映射 | 供边框、内容、箭头共用 | 当前行检查结束 | Tab 产生独立诊断，不使用猜测宽度 | 中英混排和 Tab fixture |
| 树形前缀 | 行前缀符合树形文法时 | 分支列与开放祖先层级 | `├─` 保持层级，`└─` 关闭层级 | 连续树组结束 | 明确层级冲突时报告，模糊时跳过 | 合法/非法树形 fixture |
| 诊断集合 | 每个文件规则执行时 | 路径、行号、代码、期望/实际列 | CLI 聚合并稳定排序 | 输出完成后结束 | 聚合不吞错，输出截断不改变总数 | 排序、汇总与退出码测试 |
| CLI 会话 | 命令入口执行时 | 当前工作目录与文件清单 | 读取、校验、输出 | 设置退出码后结束 | Git/读取/未知错误统一为 `2` | 成功、对齐失败、运行失败测试 |

## 5. 失败语义与工程取舍

| 风险或场景 | 处理策略 | 明确边界 |
|---|---|---|
| 合法复杂图被误报 | 缩小到可确定的结构关系，并添加回归 fixture | 不增加文件级 skip 或永久基线豁免 |
| 原图节点或流向本身不清 | 结合邻近正文人工确认，仅修复可确认布局 | 校验器不得自行增删节点或改变流向 |
| 中文、emoji 或 Ambiguous 字符宽度差异 | 使用仓库现有 `stringWidth()` 作为统一标准 | 不宣称所有字体和 Web 渲染器视觉完全一致 |
| IDE / 网页渲染漂移（2026-12-04 追加） | 文本按终端 wcwidth 标准对齐（CJK=2、emoji=2、框线/箭头=1）；PyCharm、GitHub 网页等用回退字体渲染 CJK 时字宽非 mono 字符的精确 2 倍，含中文的行会视觉漂移，纯 ASCII 行不会 | 属于查看环境字体度量问题，不是文件缺陷；文件侧无可行的修复手段 | 本地查看建议使用 CJK 等宽字体（如 Sarasa Mono SC / Maple Mono NF CN，其 CJK 字宽精确为 Latin 字符 2 倍）；用户在 GitHub 网页与 PyCharm 中均观察到漂移，终端 wcwidth 模型下 `check:diagrams` 全仓零诊断 |
| 历史问题数量大 | 分批修复并在每批后运行真实仓库扫描 | 不用固定文件数/错误数作为永久测试条件 |
| 工作区已有未提交文档 | 只编辑图内目标行，逐段查看 diff | 不回退无关改动，不把其他工作纳入设计文档提交 |
| 普通代码包含框线字符 | 只有明确候选文法才进入对应检查 | 不做全行等长或全仓框线字符禁令 |
| 校验器自身失效 | 纯模块 fixture、CLI 测试和真实仓库测试共同验收 | 不能只以脚本存在或一次目视检查作为通过证据 |
| 历史大图的一次性迁移 | 临时 `/tmp` 辅助只处理已有诊断，逐文件审查并修复剩余结构 | 辅助脚本不入库、不进入 CLI，校验器始终只读 |

## 6. 现状验收标准

实施完成后必须同时满足：

1. 所有范围内现有文本框线图完成对齐修复，图外正文和流程语义不变。
2. `bun run check:diagrams` 对真实仓库返回 `0`，无文件级忽略清单。
3. 纯模块、CLI 和真实仓库测试覆盖第 4 章规则及失败路径；`bun run test` 返回 `0` 且没有 `Failed test files` 输出。
4. `bun scripts/check-design-docs.ts` 不产生新增错误或未归属文件；新增脚本和测试只归 `documentation-system`。
5. `bun run typecheck` 和 `bun run build` 均按退出码通过。
6. CI 在 design-docs 检查后运行文本图检查，失败能阻止合并。
7. 终端人工抽查 `model-api`、`plan-worktree`、`computer-use` 的代表性图，确认边框和连接线在真实渲染下对齐。
8. 若修改存在双语配对的 README/docs，两个文件在同一变更中同步；没有双语对应物的单语 spec 不虚构翻译文件。

## 7. 代码与测试证据

当前设计证据：

- `src/ink/stringWidth.ts`：现有终端显示宽度实现。
- `docs/superpowers/specs/2026-11-12-model-api-design.md`：中英混排右边框错位样例。
- `docs/superpowers/specs/2026-11-12-plan-worktree-design.md`：纯英文框宽和连接布局样例。
- `docs/superpowers/specs/2026-11-12-computer-use-design.md`：大型嵌套框样例。
- `scripts/test.ts`：逐文件顺序运行和失败文件汇总语义。
- `.github/workflows/ci.yml`：design-docs、typecheck、build、test 的现有执行顺序。
- `docs/architecture/coverage/documentation-system.yaml`：新执行文件的唯一 coverage 主责。

计划测试矩阵：

| 层级 | 必测场景 | 预期 |
|---|---|---|
| 宽度与矩形 | 纯英文合法框、中英混排合法/非法框、上下框宽不一致、内容溢出 | 使用显示列判定，诊断行列准确 |
| 组合结构 | 嵌套框、并排框、共享外框、框内树形文本 | 不把合法嵌套误判为整行等长问题 |
| 连接与树形 | 合法/非法竖直箭头、明确分支层级、无法确定的自由连线 | 明确关系报错，模糊关系不猜测 |
| 非目标输入 | Markdown 表格、普通源码、正文箭头、零散竖线 | 不产生图形对齐诊断 |
| 错误输入 | 未闭合框、Tab、未闭合 fence | 按第 4 章规则处理，不崩溃、不越界 |
| CLI | 零诊断、对齐诊断、Git/读取失败、稳定排序 | 分别返回 `0`、`1`、`2`，不修改文件 |
| 真实仓库 | 全部范围内 Markdown | 零诊断；不使用固定候选块数量断言 |

上述命令和测试是实施验收要求；本设计阶段不声明它们已经运行或通过。

## 8. 文件覆盖与相关子系统

| 路径 | 计划改动 | coverage / 文档边界 |
|---|---|---|
| `scripts/textDiagramChecker.ts` | 新增纯校验模块 | `documentation-system` |
| `scripts/check-text-diagrams.ts` | 新增只读 CLI | `documentation-system` |
| `tests/textDiagramChecker.test.ts` | 新增规则与真实仓库测试 | `documentation-system` |
| `tests/textDiagramCli.test.ts` | 新增 CLI 测试 | `documentation-system` |
| `package.json` | 新增 `check:diagrams` 命令 | 工程入口，不属于 coverage 文件全集 |
| `.github/workflows/ci.yml` | 新增独立检查步骤 | CI 工程配置 |
| `docs/architecture/coverage/documentation-system.yaml` | 登记上述新脚本和测试 | 唯一主责，不新增 manifest spec |
| `docs/superpowers/specs/2026-11-12-codebase-design-docs-design.md` | 补充文本图校验职责和测试证据边界 | 既有主责 spec |
| 全仓范围内 Markdown | 只修图内对齐 | 保留用户已有改动与双语配对 |
| 本文件 | 记录工程改造决策 | 工程 spec，不登记为功能子系统 |

不修改 `src/external-stubs/**`，不改变 bundled/source 运行形态，不新增产品运行时依赖。

## 9. 改进建议

| 优先级 | 触发场景与证据 | 建议方向 | 回归风险 | 验收方式 | 工作量 | 置信度 |
|---|---|---|---|---|---|---|
| P2 | 仅当未来真实新增图形频繁出现同类、可证明安全的机械修复，且有诊断记录支持 | 再评估独立于校验器的窄范围修复辅助，不直接扩展成通用 formatter | 自动修复可能改变图形拓扑 | 快照 diff、dry-run、逐文件确认和完整仓库测试 | M | 待运行验证：当前尚无自动修复需求证据 |

本轮不实施上述可选方向；完成标准是现有图修复、只读校验和持续防回归。
