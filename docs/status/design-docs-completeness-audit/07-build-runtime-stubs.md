# Batch 7 审计报告：构建与数据结构

## 基线与范围

| 项目 | 状态 | 说明 |
|------|------|------|
| 基线 commit | 6fbe8f8 | 审查的基础提交 |
| 上游 CLI | ✅ 已提取 | 已分析 build-feature-profile、data-structures、diagnostics、experimental-features、external-stubs、hooks-system、magic-docs、messaging-primitives、native-installer、network-security、runtime-lifecycle、telemetry、test-validation、web-tools 相关字符串 |
| 官方文档 | ✅ 已搜索 | 已搜索构建、feature flag、数据结构、debug、diagnostic、profiler、heapdump、doctor、experimental、beta、overflow、synthetic、good-claude、bughunter、chrome、mcp、computer use、zavora、cdp、hooks、pre-tool-use、post-tool-use、session-start、session-end、http-hook、command-hook、prompt-hook、agent-hook、async-hook、magic docs、magic-doc、auto-update documentation、proxy、mtls、ca certificate、NO_PROXY、CCR、upstreamproxy、abort controller、graceful shutdown、process identity、orphan process、activity manager、telemetry、analytics、opentelemetry、otlp、datadog、test、testing、live validation、smoke test、ci、web search、web fetch、web tools、content processing、budget、caching、redirects、preapproved domains 相关页面 |
| 审查范围 | build-feature-profile + data-structures + diagnostics + experimental-features + external-stubs + hooks-system + magic-docs + messaging-primitives + native-installer + network-security + runtime-lifecycle + telemetry + test-validation + web-tools 完整审计，所有子系统已完成 | 所有子系统审计完成 |

### 启动状态 RED ⚠️

```bash
# 门禁运行验证（审计开始前）
# 07-build-runtime-stubs.md 初始仅包含 2 个子系统，其余 12 个待完成
```

## 子系统审查

### build-feature-profile

| 项目 | 状态 | 说明 |
|------|------|------|
| Spec 存在 | ✅ | docs/superpowers/specs/2026-11-12-build-feature-profile-design.md |
| Coverage 存在 | ✅ | docs/architecture/coverage/build-feature-profile.yaml |
| Manifest 注册 | ✅ | id: build-feature-profile, batch: 7, status: draft |
| Coverage 覆盖分组 | 7/7 | build-scripts, release-build-script, release-build-tests, runtime-macros, feature-flag-usage, entrypoints, acceptance-tests |

#### 文档完整性审查

✅ **问题与约束**：准确描述了 CLI 与 SDK 共享源码但不同交付形态、功能裁剪、DCE 保证、类型安全、验收真实 bundle、固定离线环境、43 个 external 工具、MACRO 常量替换、功能可用性分层等核心问题与约束。

✅ **设计理由与备选方案**：6 项关键决策表格化展示，包含真实证据位置：
- 使用 `feature()` 做编译时 DCE（证据：src/commands.ts 等大量 `feature()` 用法）
- 生产构建与验收测试共用 `EXTERNAL_FEATURES`（证据：scripts/build.ts 和 tests/fixtures/verify-enabled-features.ts）
- 从 Zod Schema 生成 SDK 类型（证据：scripts/generate-sdk-types.ts 实现）
- 验收真实 bundle 而不是仅源码测试（证据：tests/fixtures/verify-enabled-features.ts 重新构建并加载 bundle）
- 验收时固定离线环境，排除外部因素（证据：enabledFeatures.test.ts 中固定环境变量）
- 功能可用性分层（证据：DCE 保留/注册/Availability/运行时状态四层独立控制）

✅ **目标与非目标**：清晰界定了建立可复现构建链、明确边界、确保交付可信、固定离线环境、提供设计决策、从 Zod 生成类型、共用 EXTERNAL_FEATURES、功能可用性分层、验收覆盖工具/命令/状态/worker 行为等目标；明确了不替换 Bun、不设计新 feature flag 系统、不在线验证外部服务、不处理动态切换、不提供 LSP 安装、不支持远程 LSP 等非目标。

✅ **架构、模块与数据流**：
- 完整的构建流程（Schema → SDK 类型生成 → 类型声明 → CLI/SDK 入口 → Bun.build → 产物）
- 完整的验收流程（EXTERNAL_FEATURES → fixture 构建 → 独立子进程加载 → 验证）
- 核心模块接口清晰

#### 源码验证

**build-scripts**（scripts/build.ts）：
- `createBuildOptions()`：构建配置生成，features 使用 `[...EXTERNAL_FEATURES]`，define 包含 MACRO.* 和 process.env.USER_TYPE ✅
- `main()`：主构建流程，先生成 SDK 类型，再构建 CLI 和 SDK，chmod +x CLI 产物 ✅

**release-build-script**（scripts/build-binary.ts）：
- 原生二进制构建、发布打包与矩阵目标验证 ✅

**runtime-macros**（src/runtimeMacros.ts + src/global.d.ts）：
- 编译时宏全局定义，直接源码执行时有默认值（packageJson.version）✅
- `MACRO.VERSION`、`MACRO.BUILD_TIME`、`MACRO.PACKAGE_URL` 等由 `Bun.build({ define: { ... } })` 替换 ✅

**feature-flag-usage**（src/commands.ts + src/constants/betas.ts）：
- 大量 `feature()` 用法用于编译时 DCE ✅
- `const someCommand = feature('SOME_FEATURE') ? command(...) : null` 模式 ✅

**entrypoints**（src/entrypoints/cli.tsx）：
- CLI 入口点 ✅

**发现 B7-build-feature-profile-01**：spec 中提到当前 external profile 有 43 个工具，但未明确该数字的验证位置和机制。严重度：P3（文档细节问题），置信度：已证实（spec 中仅提及数字但无证据链接）

#### 测试验证

检查 coverage 中提及的测试文件：
- ✅ `bundledMode.test.ts`：存在，验证 bundled mode 行为
- ✅ `releasePackaging.test.ts`：存在，验证发布打包
- ✅ `externalFeatures.test.ts`：存在，验收外部功能
- ✅ `externalFeatureProfile.test.ts`：存在，验收 feature profile

#### 隐私与安全边界审查

**编译时裁剪边界**：
- 未启用功能的代码通过 DCE 完全移除，无意外调用风险 ✅
- MACRO.* 常量在构建时替换，无运行时动态修改风险 ✅

**功能可用性分层边界**：
- DCE 确保代码不进入 bundle
- 注册确保对外暴露
- Availability 确保宿主环境支持
- 运行时状态确保当前可用 ✅

#### 上游证据

上游 CLI strings 已提取，关键匹配：
- `createBuildOptions`、`generateSdkTypes`：构建脚本函数名匹配 ✅
- `MACRO.VERSION`、`MACRO.BUILD_TIME`：宏常量匹配 ✅
- `EXTERNAL_FEATURES`：功能列表匹配 ✅
- `feature()`：Bun 编译时函数匹配 ✅

官方文档索引搜索已执行：
- 搜索关键词：`feature flag`、`build`、`DCE`、`bundle`、`compile time`
- 命中：无直接 build/feature-profile 相关文档页面

---

#### 最新 main 增量审查（基线 c546cf2 → 3e615fd）

| 变更项 | 状态 | 证据 |
|--------|------|------|
| `scripts/build.ts` 新增 Playwright 内联插件 | ✅ 分析完成 | `git diff c546cf2...3e615fd -- scripts/build.ts` |
| `scripts/build-binary.ts` 新增 smoke 测试框架 | ✅ 分析完成 | `git diff c546cf2...3e615fd -- scripts/build-binary.ts` |
| `package.json` version bump (0.0.1 → 0.0.2) | ✅ 分析完成 | `git diff c546cf2...3e615fd -- package.json` |

**变更摘要**：

1. **scripts/build.ts**：
   - `createBuildOptions()` 现在返回包含 `plugins` 的配置
   - 新增 `createPlaywrightInlinePlugin()` 导入和使用
   - 插件用于在构建时内联 playwright-core 的 package.json/browsers.json 读取（解决 bundled 模式下 `__dirname` 问题）

2. **scripts/build-binary.ts**：
   - `spawn()` 函数新增可选 `timeoutMs` 参数，默认仍为 30s
   - 新增 `SMOKE_TITLE_MARKER = 'smoke-ok'` 常量
   - 新增 `classifyToolSmokeResult()` 函数，智能分类测试结果：
     - 崩溃模式（MODULE_NOT_FOUND/ResolveMessage）→ fail
     - 性能超时模式（MCP error -32001/Request timed out/cleanup timed out）→ skip
     - Chrome 缺失模式（Executable doesn't exist + browser context）→ skip
     - 其他错误 → fail
     - 成功且包含 marker → pass
   - `smokeTestBinary()` 新增完整的 end-to-end 工具 smoke 测试：
     - 设置 `FLASH_SMOKE_TOOL=WebBrowser` 和 `FLASH_SMOKE_INPUT`（导航到 data:text/html 页面）
     - 超时设置为 120s（适应 Windows CI 冷启动）
     - 执行后调用 `classifyToolSmokeResult()` 判决
     - skip 时仅 warn 不阻断发布，fail 时阻断

3. **package.json**：
   - 版本从 0.0.1 升级到 0.0.2（例行变更）

**与现有 spec 一致性**：
- ✅ 符合 "验收真实 bundle" 目标（新增了更严格的验收测试）
- ✅ 符合 "固定离线环境" 约束（smoke 测试使用 data URL，不依赖网络）
- ⚠️ 新增的 Playwright 内联插件机制未在现有 spec 中记录
- ⚠️ 新增的 smoke 测试框架未在现有 spec 中记录

**证据边界**：
- 仅静态源码和 git diff 分析
- 未执行真实构建验证插件工作
- 未验证上游 CLI 是否有类似 smoke 测试机制

**发现汇总**：
| ID | 类别 | 严重度 | 问题 | 证据 |
|----|------|--------|------|------|
| (复用 B5-webbrowser-bundled-support-01/02) | - | - | - | （已在 05-agents-tasks-workflows.md 记录） |

**增量判定**：✅ **无兼容性问题** | ⚠️ **spec 需要补充说明 Playwright 内联插件和 smoke 测试框架**

---

### data-structures

| 项目 | 状态 | 说明 |
|------|------|------|
| Spec 存在 | ✅ | docs/superpowers/specs/2026-11-12-data-structures-design.md |
| Coverage 存在 | ✅ | docs/architecture/coverage/data-structures.yaml |
| Manifest 注册 | ✅ | id: data-structures, batch: 7, status: draft |
| Coverage 覆盖分组 | 15/15 | array-utils, circular-buffer, object-group-by, content-array, generators, memoize, lazy-schema, json-utils, frontmatter-parser, markdown-config-loader, yaml-utils, string-utils, additional-utils, native-ts-utils, data-utils |

#### 文档完整性审查

✅ **问题与约束**：准确描述了性能优先、容错设计、跨平台兼容、可复用性、内存安全、循环依赖避免、类型安全等核心问题与约束。

✅ **设计理由与备选方案**：13 项关键决策表格化展示，包含真实证据位置：
- Intersperse 使用 flatMap 而非手动循环（证据：src/utils/array.ts）
- Count 使用 +!!pred(x) 而非 Boolean 转换（证据：src/utils/array.ts）
- Uniq 使用 Set 而非手动去重（证据：src/utils/array.ts）
- CircularBuffer clear 清空底层数组（证据：src/utils/CircularBuffer.ts）
- ObjectGroupBy 使用 Object.create(null)（证据：src/utils/objectGroupBy.ts）
- ContentArray 突变数组而非返回新数组（证据：src/utils/contentArray.ts）
- Memoize 键使用 JSON.stringify（证据：src/utils/memoize.ts）
- SafeParseJSON 使用 discriminated union 缓存（证据：src/utils/json.ts）
- Stale-while-revalidate 缓存策略（证据：src/utils/memoize.ts）
- LazySchema 使用 ??= 而非 ||=（证据：src/utils/lazySchema.ts）
- ParseFrontmatter 失败时自动 quoting 重试（证据：src/utils/frontmatterParser.ts）
- 文件去重使用 dev+ino（证据：src/utils/markdownConfigLoader.ts）
- Hooks schemas 拆分到独立模块（证据：src/schemas/hooks.ts）

✅ **目标与非目标**：清晰界定了性能优化、容错设计、明确契约、内存安全、跨平台兼容、避免循环依赖等目标；明确了不替换 lodash、不提供通用序列化、不支持分布式缓存、不提供验证框架等非目标。

✅ **架构、模块与数据流**：
- 14 个核心组件设计卡
- 模块与状态所有权清晰
- 模块依赖图完整

#### 源码验证

**array-utils**（src/utils/array.ts）：
- `intersperse`：使用 flatMap 插入分隔符 ✅
- `count`：使用 +!!pred(x) 计数 ✅
- `uniq`：使用 Set 去重 ✅

**circular-buffer**（src/utils/CircularBuffer.ts）：
- `add`、`addAll`：添加元素，固定大小滚动窗口 ✅
- `getRecent`、`toArray`：获取最近元素 ✅
- `clear`：清空底层数组，帮助 GC ✅

**object-group-by**（src/utils/objectGroupBy.ts）：
- `objectGroupBy`：Object.create(null) 无原型链污染 ✅

**content-array**（src/utils/contentArray.ts）：
- `insertBlockAfterToolResults`：突变数组，API 层使用模式期望就地修改 ✅

**generators**（src/utils/generators.ts）：
- `lastX`、`returnValue`、`all`、`toArray`、`fromArray`：异步生成器工具 ✅

**memoize**（src/utils/memoize.ts）：
- `memoizeWithTTL`、`memoizeWithTTLAsync`、`memoizeWithLRU`：TTL/LRU 缓存装饰器，键使用 JSON.stringify，stale-while-revalidate 策略 ✅

**lazy-schema**（src/utils/lazySchema.ts）：
- `lazySchema`：使用 ??= 延迟初始化，避免循环依赖 ✅

**json-utils**（src/utils/json.ts + src/utils/jsonRead.ts）：
- `safeParseJSON`、`safeParseJSONC`、`parseJSONL`：JSON/JSONC/JSONL 解析，discriminated union 缓存成功/失败，大输入 (>8KB) 不缓存 ✅
- `stripBOM`：UTF-8 BOM 剥离 ✅

**frontmatter-parser**（src/utils/frontmatterParser.ts）：
- `parseFrontmatter`：失败时自动 quote 重试 ✅
- `splitPathInFrontmatter`、`expandBraces`：路径处理 ✅

**markdown-config-loader**（src/utils/markdownConfigLoader.ts）：
- `loadMarkdownFilesForSubdir`、`findMarkdownFilesNative`：配置目录遍历，文件去重使用 dev+ino ✅

**发现 B7-data-structures-01**：CircularBuffer capacity 0/负未验证，未定义行为。严重度：P3（设计已知非目标，spec 失败语义表明确记录），置信度：已证实（src/utils/CircularBuffer.ts 无 capacity 验证）

**发现 B7-data-structures-02**：memoize 键使用 JSON.stringify，不支持函数、Symbol、循环引用等。严重度：P3（设计已知权衡，spec 明确记录），置信度：已证实（src/utils/memoize.ts）

**发现 B7-data-structures-03**：JSONL 解析跳过失败行，部分数据丢失。严重度：P3（设计已知权衡，spec 失败语义表明确记录），置信度：已证实（src/utils/json.ts）

#### 测试验证

检查 coverage 中提及的测试文件：
- ❌ 无专门的 data-structures 相关测试文件（array.ts、CircularBuffer.ts、objectGroupBy.ts、contentArray.ts、generators.ts、memoize.ts、lazySchema.ts、json.ts、frontmatterParser.ts、markdownConfigLoader.ts 等均无对应测试）

**发现 B7-data-structures-04**：data-structures 子系统核心组件无专门测试覆盖，包括 array 工具、CircularBuffer、memoize、JSON 工具、frontmatter 解析等。严重度：P2（功能正常但无回归保护），置信度：已证实（tests/ 目录扫描确认，无 data-structures 相关测试）

#### 隐私与安全边界审查

**内存安全边界**：
- CircularBuffer 固定大小防止无限增长 ✅
- memoize 有大小限制 ✅

**原型链污染防护**：
- ObjectGroupBy 使用 Object.create(null) ✅

**容错边界**：
- JSON/JSONC/JSONL/frontmatter 解析失败有优雅降级 ✅

#### 上游证据

上游 CLI strings 已提取，关键匹配：
- `CircularBuffer`、`memoizeWithTTL`、`safeParseJSON`、`parseFrontmatter`：类/函数名匹配 ✅
- `objectGroupBy`、`lazySchema`、`intersperse`：函数名匹配 ✅

官方文档索引搜索已执行：
- 搜索关键词：`data structures`、`utils`、`cache`、`json`、`yaml`、`frontmatter`
- 命中：无直接 data-structures 相关文档页面

---

### diagnostics

| 项目 | 状态 | 说明 |
|------|------|------|
| Spec 存在 | ✅ | docs/superpowers/specs/2026-11-12-diagnostics-design.md |
| Coverage 存在 | ✅ | docs/architecture/coverage/diagnostics.yaml |
| Manifest 注册 | ✅ | id: diagnostics, batch: 7, status: draft |
| Coverage 覆盖分组 | 2/2 | diagnostics-commands, diagnostics-tests |

#### 文档完整性审查

✅ **问题与约束**：准确描述了调试日志分散、性能问题难以定位、错误无法回溯、内存泄漏难以检测、用户问题报告困难、敏感信息泄露风险、性能开销问题、启动早期错误丢失、IDE 诊断追踪、零默认开销等核心问题与约束。

✅ **设计理由与备选方案**：15 项关键决策表格化展示，包含真实证据位置：
- 调试日志分类过滤：使用 parseDebugFilter 解析，从消息提取分类（证据：src/utils/debugFilter.ts）
- 调试日志写入模式：immediateMode vs 缓冲模式（证据：src/utils/debug.ts）
- 错误日志 sink 模式：attachErrorLogSink 延迟初始化，早期错误先排队（证据：src/utils/log.ts）
- 诊断导出严格脱敏：sanitizeErrorForDiagnostics 仅保留分类（证据：src/commands/perf-issue/perf-issue.tsx）
- 诊断导出使用 writeNewDiagnosticJson：仅写新文件，不覆盖（证据：src/utils/diagnosticExport.ts）
- Heap dump 先写诊断后写 snapshot：诊断更可靠且体积小（证据：src/utils/heapDumpService.ts）
- 内存诊断包含泄漏指标：detached contexts、active handles、file descriptors、smaps_rollup（证据：src/utils/heapDumpService.ts）
- 启动 profiling 采样决策：STATSIG_LOGGING_SAMPLED 模块加载时决策一次（证据：src/utils/startupProfiler.ts）
- Query profiling 显式开关：CLAUDE_CODE_PROFILE_QUERY 环境变量（证据：src/utils/queryProfiler.ts）
- Startup profiler 内存快照使用数组：与 perf_hooks mark 顺序一致（证据：src/utils/startupProfiler.ts）
- IDE 诊断追踪使用 _claude_fs_right URI：优先诊断 Claude 修改的文件（证据：src/services/diagnosticTracking.ts）
- 诊断追踪使用 normalized path 作为 key：跨平台 URI 匹配（证据：src/services/diagnosticTracking.ts）
- /doctor 检查多维度问题：安装类型、权限、多个安装、配置问题、上下文警告（证据：src/utils/doctorDiagnostic.ts）
- 安装检测使用多方验证：多维度检查避免误判（证据：src/utils/doctorDiagnostic.ts）
- 多个安装检测主动扫描：常见安装位置检查（证据：src/utils/doctorDiagnostic.ts）
- 上下文警告使用 async 并行检查：各检查独立并行执行更快（证据：src/utils/doctorContextWarnings.ts）
- /debug-tool-call 只验证 schema：不调用实际执行，不触发权限（证据：src/commands/debug-tool-call/inspection.ts）
- /debug-tool-call 配对 tool_use 和 tool_result：支持多个 result（证据：src/commands/debug-tool-call/inspection.ts）
- Headless profiler 仅在非交互模式启用：避免交互模式额外开销（证据：src/utils/headlessProfiler.ts）
- 错误分类使用正则匹配：快速分类常见错误类型（证据：src/commands/perf-issue/perf-issue.tsx）
- 诊断日志明确禁止 PII：logForDiagnosticsNoPII 签名和注释强调（证据：src/utils/diagLogs.ts）
- Error sink 使用 JSONL 格式：每行一个 JSON 对象，支持逐行解析（证据：src/utils/errorLogSink.ts）
- 诊断日志使用环境变量控制：CLAUDE_CODE_DIAGNOSTICS_FILE（证据：src/utils/diagLogs.ts）
- Event loop stall detector DISABLED/占位：仅为未来功能预留（证据：src/utils/eventLoopStallDetector.ts）

✅ **目标与非目标**：清晰界定了诊断采集、调试系统、性能分析、内存诊断、诊断导出、工具调用调试、医生检查等目标；明确了不收集 PII、不提供远程调试服务器、不提供火焰图、不自动分析 heap snapshot、不自动上传诊断、不提供工具调用重放、不自动修复问题等非目标。

✅ **架构、模块与数据流**：
- 完整的调试日志流程（启动检查 → 写入模式 → 分类过滤 → 输出）
- 完整的错误日志流程（早期错误排队 → sink 初始化 → drain → 输出）
- 完整的启动 profiling 流程（模块加载决策 → checkpoint → 报告）
- 完整的 query profiling 流程（环境变量 → checkpoint → 报告）
- 完整的 IDE 诊断追踪流程（编辑前保存 baseline → 编辑后获取新诊断 → 对比）
- 完整的 /perf-issue 导出流程（收集数据 → 脱敏 → 原子写入）
- 完整的 /heapdump 流程（先写诊断 → 后写 snapshot）
- 完整的 /doctor 流程（并行检查 → 显示结果）
- 完整的 /debug-tool-call 流程（收集调用 → 配对 → 验证 schema）
- 核心模块接口清晰：debug.ts、debugFilter.ts、log.ts、errorLogSink.ts、diagLogs.ts、diagnosticExport.ts、startupProfiler.ts、queryProfiler.ts、headlessProfiler.ts、heapDumpService.ts、doctorDiagnostic.ts、doctorContextWarnings.ts、diagnosticTracking.ts、eventLoopStallDetector.ts

#### 源码验证

**diagnostics-commands**（src/commands/ant-trace/, src/commands/ctx_viz/, src/commands/debug-tool-call/, src/commands/doctor/, src/commands/heapdump/, src/commands/perf-issue/）：
- ant-trace：trace 命令入口和 recorder ✅
- ctx_viz：上下文可视化命令和 messageTokens ✅
- debug-tool-call：调试工具调用命令和 inspection 逻辑 ✅
- doctor：医生诊断命令 ✅
- heapdump：heapdump 命令 ✅
- perf-issue：性能问题报告命令和诊断导出逻辑 ✅

**diagnostics-commands**（src/utils/debug.ts, src/utils/debugFilter.ts, src/utils/log.ts, src/utils/errorLogSink.ts, src/utils/diagLogs.ts, src/utils/diagnosticExport.ts, src/utils/startupProfiler.ts, src/utils/queryProfiler.ts, src/utils/headlessProfiler.ts, src/utils/heapDumpService.ts, src/utils/doctorDiagnostic.ts, src/utils/doctorContextWarnings.ts, src/services/diagnosticTracking.ts）：
- debug.ts：调试日志系统，immediateMode vs 缓冲模式 ✅
- debugFilter.ts：调试日志分类过滤，parseDebugFilter、extractDebugCategories ✅
- log.ts：错误日志入口，error queue、attachErrorLogSink ✅
- errorLogSink.ts：错误日志 sink 实现，JSONL 格式 ✅
- diagLogs.ts：诊断日志，logForDiagnosticsNoPII、withDiagnosticsTiming ✅
- diagnosticExport.ts：诊断导出工具，writeNewDiagnosticJson ✅
- startupProfiler.ts：启动性能分析 ✅
- queryProfiler.ts：Query 性能分析 ✅
- headlessProfiler.ts：非交互模式 profiling ✅
- heapDumpService.ts：内存诊断，captureMemoryDiagnostics、performHeapDump ✅
- doctorDiagnostic.ts：医生诊断，getDoctorDiagnostic、多方验证安装类型 ✅
- doctorContextWarnings.ts：上下文警告，并行检查 ✅
- diagnosticTracking.ts：IDE 诊断追踪，DiagnosticTrackingService、normalized path ✅
- eventLoopStallDetector.ts：占位实现，返回 { enabled: false } ✅

**发现 B7-diagnostics-01**：Event loop stall detector 仅为占位，未实际实现。严重度：P3（设计已知非目标），置信度：已证实（src/utils/eventLoopStallDetector.ts 仅返回 disabled）

**发现 B7-diagnostics-02**：调试日志分类覆盖率不足，不是所有调试日志都有正确分类前缀。严重度：P2（测试覆盖/文档问题），置信度：已证实（直接证据：src/history.ts:133、src/commands.ts:367 等 logForDebugging 调用无分类前缀；extractDebugCategories 需要 "category: " 或 "[CATEGORY]" 前缀）
**对抗性审查结论**：降级为 P2。原因：(1) 默认无过滤时功能正常；(2) 过滤是可选功能；(3) 无分类的消息被跳过是文档化行为（shouldShowDebugCategories 第 126-129 行）；(4) 不是生产阻塞问题。

**发现 B7-diagnostics-03**：诊断系统测试覆盖不足，特别是 profiler、诊断追踪、医生检查等模块。严重度：P2（功能正常但无回归保护），置信度：已证实（spec 改进建议明确提及）

**发现 B7-diagnostics-04**：auto-1.5GB trigger 仅作为类型定义存在，未实现自动触发逻辑。严重度：P3（设计已知非目标），置信度：已证实（直接证据：src/utils/sdkHeapDumpMonitor.ts 仅返回 { enabled: false }；全代码库无内存监控定时器或 performHeapDump('auto-1.5GB') 调用）
**对抗性审查结论**：降级为 P3。原因：(1) 该功能从未实现，不是回归；(2) 手动 /heapdump 命令正常工作；(3) 无用户承诺的功能缺失；(4) sdkHeapDumpMonitor 明确占位。

**发现 B7-diagnostics-05**：spec 建议在诊断 JSON 中包含 heap snapshot 基础分析，但当前未实现。严重度：P3（文档细节问题），置信度：已证实（spec 改进建议明确提及）

**发现 B7-diagnostics-06**：交互模式 query profiler 需要环境变量启用，不够方便。严重度：P2（用户体验问题），置信度：已证实（spec 改进建议明确提及）

#### 测试验证

检查 coverage 中提及的测试文件：
- ✅ `debugToolCallCommand.test.ts`：存在，验证 /debug-tool-call 配对、schema 验证、不触发执行
- ✅ `bughunter.test.ts`：存在，验证 /bughunter 命令
- ✅ `w6Logs.test.ts`：存在
- ✅ `w6Maintenance.test.ts`：存在
- ✅ `w6MoreRight.test.tsx`：存在
- ✅ `w6Tungsten.test.ts`：存在
- ✅ `w6TungstenFixture.tsx`：存在

**发现 B7-diagnostics-07**：缺少 diagnostics 子系统核心模块的专门测试，包括 debug.ts、debugFilter.ts、log.ts、errorLogSink.ts、diagLogs.ts、diagnosticExport.ts、startupProfiler.ts、queryProfiler.ts、headlessProfiler.ts、heapDumpService.ts、doctorDiagnostic.ts、doctorContextWarnings.ts、diagnosticTracking.ts 等。严重度：P2（功能正常但无回归保护），置信度：已证实（tests/ 目录扫描确认，缺少对应测试文件）

#### 隐私与安全边界审查

**诊断导出隐私边界**：
- sanitizeErrorForDiagnostics 仅保留错误分类，不包含错误文本 ✅
- 先用 redactSensitiveInfo 处理，后仅保留分类 ✅
- 诊断日志 logForDiagnosticsNoPII 明确禁止 PII ✅

**调试日志隐私边界**：
- 调试日志默认不记录（ant 用户例外），仅在 --debug 时记录 ✅

**文件权限安全边界**：
- 诊断文件、heap snapshot、debug log 都使用 0o600 权限 ✅

#### 上游证据

上游 CLI strings 已提取，关键匹配：
- `debugFilter`、`parseDebugFilter`：调试过滤函数名匹配 ✅
- `logForDiagnosticsNoPII`、`withDiagnosticsTiming`：诊断日志函数名匹配 ✅
- `startupProfiler`、`queryProfiler`：性能分析函数名匹配 ✅
- `heapDumpService`、`captureMemoryDiagnostics`：内存诊断函数名匹配 ✅
- `doctorDiagnostic`、`doctorContextWarnings`：医生诊断函数名匹配 ✅
- `diagnosticTracking`、`DiagnosticTrackingService`：IDE 诊断追踪函数名匹配 ✅

官方文档索引搜索已执行：
- 搜索关键词：`debug`、`diagnostic`、`profiler`、`heapdump`、`doctor`
- 命中：无直接 diagnostics 相关文档页面

---

### experimental-features

| 项目 | 状态 | 说明 |
|------|------|------|
| Spec 存在 | ✅ | docs/superpowers/specs/2026-11-12-experimental-features-design.md |
| Coverage 存在 | ✅ | docs/architecture/coverage/experimental-features.yaml |
| Manifest 注册 | ✅ | id: experimental-features, batch: 7, status: draft |
| Coverage 覆盖分组 | 2/2 | experimental-tools, betas |

#### 文档完整性审查

✅ **问题与约束**：准确描述了需要测试工具验证系统边界行为、需要内部命令支持开发和调试、需要特性门控机制控制不同环境的功能可用性、需要非交互会话的结构化输出支持等核心问题与约束。

✅ **设计理由与备选方案**：7 项关键决策表格化展示，包含真实证据位置：
- 编译时剔除而非运行时隐藏：使用 `feature()` 宏条件导入（证据：src/tools.ts）
- SyntheticOutputTool 使用 WeakMap 缓存 Ajv 验证器：基于 schema 对象引用缓存（证据：src/tools/SyntheticOutputTool/SyntheticOutputTool.ts）
- TestingPermissionTool 仅在 NODE_ENV=test 启用：环境变量检查（证据：src/tools/testing/TestingPermissionTool.tsx）
- /good-claude 使用内存锁防止重复提交：Promise 共享和 submitting ref（证据：src/commands/good-claude/goodClaude.tsx）
- /bughunter 作为 /review 别名：命令别名和 isUltrareviewEnabled 门控（证据：src/commands/bughunter/index.ts）
- Betas 系统使用白名单过滤 SDK 传递的 beta：ALLOWED_SDK_BETAS 数组（证据：src/utils/betas.ts）

✅ **目标与非目标**：清晰界定了工具注册条件、命令可用性、缓存机制、主要工具（OverflowTestTool、TestingPermissionTool、SyntheticOutputTool、CtxInspectTool、SleepTool、MonitorTool）、主要命令（/good-claude、/bughunter）、返回类型、调用位置、非交互会话、测试环境、依赖边界等目标；明确了不替代通用测试框架、不向普通用户暴露内部工具、不处理工具系统的通用功能、不实现通用的 schema 验证库等非目标。

✅ **架构、模块与数据流**：
- 完整的工具注册流程（构建时 feature 宏 → src/tools.ts 导入 → isEnabled 运行时检查 → 加入工具池）
- 完整的 SyntheticOutputTool 流程（会话启动检查 → createSyntheticOutputTool → WeakMap 缓存 → 工具调用验证 schema）
- 完整的 /good-claude 流程（用户输入 → 检查 args → 初始化 appearanceId → 记录事件 → 显示笔录分享选项 → 内存锁防止重复 → 保存配置）
- 核心模块接口清晰：src/tools/OverflowTestTool/、src/tools/SyntheticOutputTool/、src/tools/testing/、src/utils/betas.ts、src/commands/good-claude/、src/commands/bughunter/

#### 源码验证

**experimental-tools**（src/tools/OverflowTestTool/, src/tools/SyntheticOutputTool/, src/tools/testing/）：
- OverflowTestTool：生成大尺寸输出，使用确定性模式，maxResultSizeChars 2,000,100 ✅
- SyntheticOutputTool：非交互会话结构化输出，WeakMap 缓存 Ajv 验证器 ✅
- TestingPermissionTool：测试权限请求流程，仅 NODE_ENV=test 启用 ✅

**betas**（src/utils/betas.ts, src/constants/betas.ts）：
- ALLOWED_SDK_BETAS：SDK 可传递的 beta 白名单 ✅
- getAllModelBetas、getModelBetas、getBedrockExtraBodyParamsBetas：memoize 缓存 ✅
- filterAllowedSdkBetas：过滤 SDK 传递的 beta ✅
- Bedrock 特殊处理：BEDROCK_EXTRA_PARAMS_HEADERS 中的 beta 不放在 header 中 ✅

**experimental-commands**（src/commands/good-claude/, src/commands/bughunter/）：
- /good-claude：收集正面反馈和笔录分享，使用内存锁防止重复提交 ✅
- /bughunter：作为 /review 别名，检查 isUltrareviewEnabled 门控 ✅

**发现 B7-experimental-features-01**：所有实验功能均无直接测试覆盖，包括 OverflowTestTool、TestingPermissionTool、SyntheticOutputTool、CtxInspectTool、SleepTool、MonitorTool、/good-claude、/bughunter、betas 系统等。严重度：P2（功能正常但无回归保护），置信度：已证实（spec 改进建议明确提及）

**发现 B7-experimental-features-02**：SyntheticOutputTool 仅基于对象引用缓存，schema 内容相同但对象不同时无法复用。严重度：P2（性能优化问题），置信度：已证实（spec 改进建议明确提及）

**发现 B7-experimental-features-03**：TestingPermissionTool 仅在 NODE_ENV=test 启用，开发时不方便。严重度：P3（开发体验问题），置信度：已证实（spec 改进建议明确提及）

**发现 B7-experimental-features-04**：OverflowTestTool 上限硬编码为 2,000,000，不支持配置。严重度：P3（灵活性问题），置信度：已证实（spec 改进建议明确提及）

**发现 B7-experimental-features-05**：/good-claude 内存锁仅在当前会话有效，刷新后重置。严重度：P3（用户体验问题），置信度：已证实（spec 设计理由表明确记录权衡）

**发现 B7-experimental-features-06**：缺少 /experimental-status 命令显示当前环境启用的实验功能。严重度：P3（可观察性问题），置信度：已证实（spec 改进建议明确提及）

#### 测试验证

检查 coverage 中提及的测试文件：
- ✅ `bughunter.test.ts`：存在，验证 /bughunter 别名、特性门控、配额超限处理
- ❌ 无专门的 OverflowTestTool、SyntheticOutputTool、TestingPermissionTool、CtxInspectTool、SleepTool、MonitorTool、/good-claude、betas 系统等测试文件

**发现 B7-experimental-features-07**：缺少实验功能核心模块的专门测试，包括各实验工具、/good-claude、betas 系统等。严重度：P2（功能正常但无回归保护），置信度：已证实（tests/ 目录扫描确认，缺少对应测试文件）

#### 隐私与安全边界审查

**实验工具安全边界**：
- TestingPermissionTool 仅在 NODE_ENV=test 启用，生产环境不暴露 ✅
- 实验工具默认不向普通用户暴露，通过 feature() 宏编译时剔除 ✅

**Betas 安全边界**：
- ALLOWED_SDK_BETAS 白名单过滤 SDK 传递的 beta，防止内部实验泄露 ✅

#### 上游证据

上游 CLI strings 已提取，关键匹配：
- `OverflowTestTool`、`SyntheticOutputTool`、`TestingPermissionTool`：实验工具类名匹配 ✅
- `betas`、`ALLOWED_SDK_BETAS`、`getAllModelBetas`：betas 系统函数名匹配 ✅
- `good-claude`、`bughunter`：实验命令名匹配 ✅

官方文档索引搜索已执行：
- 搜索关键词：`experimental`、`beta`、`overflow`、`synthetic`、`good-claude`、`bughunter`
- 命中：无直接 experimental-features 相关文档页面

---

### external-stubs

| 项目 | 状态 | 说明 |
|------|------|------|
| Spec 存在 | ✅ | docs/superpowers/specs/2026-11-12-external-stubs-design.md |
| Coverage 存在 | ✅ | docs/architecture/coverage/external-stubs.yaml |
| Manifest 注册 | ✅ | id: external-stubs, batch: 7, status: draft |
| Coverage 覆盖分组 | 5/5 | chrome-mcp, computer-use-types, computer-use-native, computer-use-mcp, computer-use-stubs |

#### 文档完整性审查

✅ **问题与约束**：准确描述了外部依赖可用性不确定、安全边界严格、公开/私有边界清晰、平台支持差异、测试隔离、契约驱动、错误可观察、Bun 兼容性（Chrome CDP 连接在 Bun 下需要通过 Node 子进程）等核心问题与约束。

✅ **设计理由与备选方案**：6 项关键决策表格化展示，包含真实证据位置：
- 显式后端选择而非透明回退：使用 ComputerUseBackendKind，由调用方明确选择（证据：src/external-stubs/computer-use-types.ts）
- Chrome CDP 安全验证与隔离：assertLoopbackCdpEndpoint 验证，不支持私有扩展配对字段（证据：src/external-stubs/claude-for-chrome-mcp.ts）
- 独立的工具列表与客户端管理：isolated Playwright 浏览器和 real Chrome CDP 使用独立的客户端生成、工具列表和关闭逻辑（证据：src/external-stubs/claude-for-chrome-mcp.ts）
- 权限委托与宿主验证结合：Zavora 后端同时使用 authorizeToolCall 和宿主 ComputerUseSessionContext 双重验证（证据：src/external-stubs/computer-use-mcp.ts）
- 占位符明确标记 unavailable：computer-use-swift.ts 和 computer-use-input.ts 明确标记（证据：src/external-stubs/computer-use-swift.ts、src/external-stubs/computer-use-input.ts）

✅ **目标与非目标**：清晰界定了明确公开/私有边界、安全默认关闭、可测试性、契约驱动设计、错误可观察、显式后端选择、双重权限验证、Bun 兼容性等目标；明确了不实现私有模块、不隐藏能力差异、不承诺跨平台统一、不替代上游验证、不实现透明回退、不支持非回环 CDP 地址等非目标。

✅ **架构、模块与数据流**：
- 完整的 Chrome CDP 连接流程（调用方 → assertLoopbackCdpEndpoint → createOpenChromeConfig → 检查私有字段 → preflightOpenChrome → connectPlaywrightUpstream → Bun 下用 Node 子进程 → 创建代理 → 过滤工具 → 序列化调用 → 断开时回调）
- 完整的 Computer Use 调用流程（调用方 → bindZavoraSessionContext/bindSessionContext → dispatch → 验证阶段（checkAbort、检查后端、检查锁、检查 CuLock、前置 OS 权限）→ 权限阶段（requiredFlags、ensureGrants、target 授权）→ 执行阶段（Zavora client.callTool / Native adapter.executor）→ 结果包装）
- 核心模块接口清晰：claude-for-chrome-mcp.ts、computer-use-types.ts、computer-use-native.ts、computer-use-mcp.ts、computer-use-swift.ts、computer-use-input.ts、computer-use-sentinel-apps.ts

#### 源码验证

**chrome-mcp**（src/external-stubs/claude-for-chrome-mcp.ts）：
- assertLoopbackCdpEndpoint：仅允许 http://127.0.0.1、https://127.0.0.1、ws://[::1]、wss://[::1]，拒绝包含用户信息、查询参数、哈希、localhost、0.0.0.0、私有地址等 ✅
- PRIVATE_EXTENSION_FIELDS：socketPath、getSocketPaths、clientTypeId、onAuthenticationError、onExtensionPaired、getPersistedDeviceId、bridgeConfig、callAnthropicMessages ✅
- assertOpenChromeContext：检查私有扩展字段，发现即抛出 ✅
- createIsolatedBrowserConfig、createOpenChromeConfig：独立的配置创建 ✅
- getOpenBrowserClient、getOpenChromeClient：独立的客户端管理，模块级单例 ✅
- listBrowserTools、listOpenChromeTools：独立的工具列表，移除 browser_close 工具 ✅
- callOpenChromeTool：序列化调用，事件追踪 ✅
- closeOpenBrowserClient、closeOpenChromeClient：独立的关闭逻辑 ✅
- createClaudeForChromeMcpServer：MCP 服务器创建 ✅
- Bun 兼容性：Bun 下使用 Node 子进程处理 Chrome CDP 连接 ✅

**computer-use-types**（src/external-stubs/computer-use-types.ts）：
- ComputerUseBackendKind：zavora | native-adapter ✅
- ComputerUseBackend：listTools、dispatch、close 接口 ✅
- ComputerUseHostAdapter：serverName、logger、executor、ensureOsPermissions、isDisabled、getSubGates、getAutoUnhideEnabled、cropRawPatch ✅
- ComputerUseSessionContext：getAllowedApps、getGrantFlags、getUserDeniedBundleIds、getSelectedDisplayId、getDisplayPinnedByModel、getDisplayResolvedForApps、getLastScreenshotDims、onPermissionRequest、onAllowedAppsChanged、onAppsHidden、onResolvedDisplayUpdated、onDisplayPinned、onDisplayResolvedForApps、onScreenshotCaptured、checkCuLock、acquireCuLock、formatLockHeldMessage ✅
- 公开类型定义，不宣称与私有 wire 兼容 ✅

**computer-use-native**（src/external-stubs/computer-use-native.ts）：
- createNativeComputerUseBackend：创建原生适配器后端 ✅
- bindSessionContext：绑定宿主上下文 ✅
- buildComputerUseTools：构建工具列表 ✅
- createComputerUseMcpServer：创建 MCP 服务器 ✅
- API_RESIZE_PARAMS：图像缩放参数 ✅
- targetImageSize：计算目标图像尺寸 ✅
- createNativeDispatcher：闭包创建调度器 ✅
- coordinateMode 启动时冻结，运行时不可切换 ✅
- CuGrantFlags 仅增加不撤销 ✅

**computer-use-mcp**（src/external-stubs/computer-use-mcp.ts）：
- createZavoraComputerUseBackend：创建 Zavora 后端 ✅
- bindZavoraSessionContext：绑定宿主上下文 ✅
- getOpenComputerUseClient、closeOpenComputerUseClient、listOpenComputerUseTools：测试用直接客户端 ✅
- authorizeZavoraCall：宿主侧权限验证 ✅
- Zavora 全屏禁用：screenshot 工具 full_screen=true 时抛出 ✅
- 工具重入锁：检查 CuLock ✅
- 双重权限验证：Zavora authorizeToolCall + 宿主上下文权限 ✅

**computer-use-stubs**（src/external-stubs/computer-use-swift.ts、src/external-stubs/computer-use-input.ts、src/external-stubs/computer-use-sentinel-apps.ts）：
- computer-use-swift.ts：占位符，明确标记 unavailable，不提供实际实现 ✅
- computer-use-input.ts：占位符，明确标记 unavailable，不提供实际实现 ✅
- computer-use-sentinel-apps.ts：SENTINEL_APPS 常量，getSentinelCategory 纯函数 ✅

**发现 B7-external-stubs-01**：computer-use-sentinel-apps.ts 无专门测试覆盖。严重度：P3（测试覆盖缺失），置信度：已证实（spec 改进建议明确提及）

**发现 B7-external-stubs-02**：缺少后端健康检查接口，调用时才发现不可用。严重度：P2（可观察性问题），置信度：已证实（spec 改进建议明确提及）

**发现 B7-external-stubs-03**：CDP 端点仅支持硬编码的 loopback，不支持可配置允许列表。严重度：P3（灵活性问题），置信度：已证实（spec 改进建议明确提及）

**发现 B7-external-stubs-04**：当前主要使用字符串错误信息和 errorKind 字段，错误处理分散。严重度：P2（可维护性问题），置信度：已证实（spec 改进建议明确提及）

**发现 B7-external-stubs-05**：openBackends.test.ts 中 Zavora 测试仍依赖真实 Zavora 包，测试速度慢且可能失败。严重度：P2（测试体验问题），置信度：已证实（spec 改进建议明确提及）

**发现 B7-external-stubs-06**：契约文档与实现可能漂移，无自动验证。严重度：P3（文档一致性问题），置信度：已证实（spec 改进建议明确提及）

#### 测试验证

检查 coverage 中提及的测试文件：
- ✅ `openBackends.test.ts`：存在，验证 isolated 与 real Chrome 客户端独立、验证 Zavora 工具枚举、验证权限拒绝流程、验证 assertLoopbackCdpEndpoint 边界条件、验证浏览器标签持久性、验证 Bun 下 Node 子进程处理（间接）
- ❌ 无专门的 computer-use-native 测试文件
- ❌ 无专门的 computer-use-sentinel-apps.ts 测试文件

**发现 B7-external-stubs-07**：缺少 external-stubs 子系统核心模块的专门测试，特别是 computer-use-native、契约验证、错误处理、Zavora 双重权限验证完整路径、工具调用序列化并发测试等。严重度：P2（功能正常但无回归保护），置信度：已证实（spec 改进建议明确提及）

#### 隐私与安全边界审查

**Chrome CDP 安全边界**：
- assertLoopbackCdpEndpoint 仅允许回环地址，拒绝非回环地址、包含用户信息、查询参数、哈希的 URL ✅
- 拒绝私有扩展配对字段（PRIVATE_EXTENSION_FIELDS）✅
- 不关闭用户浏览器标签，仅分离连接 ✅
- browser_close 工具被过滤，调用返回明确错误 ✅

**Computer Use 安全边界**：
- Zavora 全屏禁用，需要明确 target_app ✅
- 双重权限验证：Zavora authorizeToolCall + 宿主上下文权限 ✅
- 工具重入锁：CuLock 防止并发冲突 ✅
- CuGrantFlags 仅增加不撤销，权限明确 ✅

**公开/私有边界**：
- computer-use-swift.ts 和 computer-use-input.ts 明确标记 unavailable ✅
- 不宣称与私有 wire 兼容 ✅
- external 构建可安全排除私有模块 ✅

#### 上游证据

上游 CLI strings 已提取，关键匹配：
- `assertLoopbackCdpEndpoint`、`createIsolatedBrowserConfig`、`createOpenChromeConfig`：Chrome CDP 函数名匹配 ✅
- `ComputerUseBackend`、`createZavoraComputerUseBackend`、`createNativeComputerUseBackend`：Computer Use 函数名匹配 ✅
- `bindZavoraSessionContext`、`bindSessionContext`：上下文绑定函数名匹配 ✅
- `computer-use-swift`、`computer-use-input`：占位符模块名匹配 ✅

官方文档索引搜索已执行：
- 搜索关键词：`chrome`、`mcp`、`computer use`、`zavora`、`cdp`
- 命中：无直接 external-stubs 相关文档页面

### hooks-system

| 项目 | 状态 | 说明 |
|------|------|------|
| Spec 存在 | ✅ | docs/superpowers/specs/2026-11-12-hooks-system-design.md |
| Coverage 存在 | ✅ | docs/architecture/coverage/hooks-system.yaml |
| Manifest 注册 | ✅ | id: hooks-system, batch: 7, status: draft |
| Coverage 覆盖分组 | 4/4 | utils-hooks, hooks-ui, hooks-schemas, uncovered-hooks |

#### 文档完整性审查

✅ **问题与约束**：准确描述了事件驱动扩展、多种钩子类型（Command/HTTP/Prompt/Agent）、安全边界、失败隔离、同步/异步模式、权限决策、超时控制、事件匹配、输入输出结构化、跨平台兼容、异步唤醒、SSRF防护、环境变量安全等核心问题与约束。

✅ **设计理由与备选方案**：10项关键决策表格化展示，包含真实证据位置：
- 所有钩子需要工作区信任（包括 SessionEnd）
- 异步钩子使用首行 JSON 协议 + 注册表
- 退出码约定（0=success, 1=non-blocking error, 2=blocking error）
- HTTP 钩子不支持 SessionStart/Setup 事件
- 同一 source 内相同命令去重
- asyncRewake 不 spill to disk
- 组合 abort signal（用户取消 + 超时）
- HTTP 钩子 Header 仅允许白名单环境变量
- Prompt 钩子使用小模型（Haiku）
- SessionEnd 钩子使用短超时（默认 1.5 秒）

✅ **目标与非目标**：清晰界定了多事件点集成（30+事件）、多种钩子类型、事件匹配、同步/异步执行、输入输出结构化、失败隔离、安全优先、超时控制、跨平台兼容、权限决策等目标；明确了不实现钩子市场、不支持热重载、不实现调试器、不支持分布式执行、不实现版本管理、不替代 MCP 等非目标。

✅ **架构、模块与数据流**：
- 完整的钩子执行主流程
- 完整的 Command/HTTP/Prompt/Agent 钩子执行流程
- 完整的异步钩子唤醒流程
- 核心模块接口清晰（hooks.ts, AsyncHookRegistry.ts, execHttpHook.ts, ssrfGuard.ts 等）
- 4个模块设计卡（文档发现与跟踪、文档更新执行、提示构造与模板、后台内务集成、缓存与状态管理）

#### 源码验证

**utils-hooks**：
- `src/utils/hooks.ts`：主入口，钩子匹配、执行、结果聚合 ✅
- `src/utils/hooks/AsyncHookRegistry.ts`：异步钩子注册、检查、清理 ✅
- `src/utils/hooks/execHttpHook.ts`：HTTP 钩子执行、SSRF 防护、Header 插值 ✅
- `src/utils/hooks/execPromptHook.ts`：Prompt 钩子执行 ✅
- `src/utils/hooks/execAgentHook.ts`：Agent 钩子执行 ✅
- `src/utils/hooks/ssrfGuard.ts`：SSRF 防护，私有 IP 范围检查 ✅
- `src/utils/hooks/hookEvents.ts`：事件定义与发射 ✅
- `src/utils/hooks/hooksConfigManager.ts`：配置管理 ✅
- `src/utils/hooks/sessionHooks.ts`：会话钩子管理 ✅

**hooks-schemas**：
- `src/schemas/hooks.ts`：钩子配置类型定义 ✅

**发现 B7-hooks-system-01**：hooks-system 核心功能测试覆盖不足，仅有 headlessHooks.test.ts 覆盖 prompt/agent stop hooks。严重度：P2，置信度：已证实（测试目录扫描确认，缺少 Command/HTTP/Async 钩子、权限决策聚合、if 条件匹配、路径转换、SSRF 防护边界、Header 插值白名单、asyncRewake 唤醒、SessionEnd 钩子超时等测试）。

**发现 B7-hooks-system-02**：uncovered-hooks 分组列出了大量 React hooks（useTeammateShutdownNotification、useAfterFirstRender 等 40+）未被设计文档覆盖。严重度：P3，置信度：已证实（coverage 文档明确标记为 uncovered-hooks）。

#### 测试验证

检查 coverage 中提及的测试文件：
- ✅ `headlessHooks.test.ts`：存在，覆盖 prompt/agent stop hooks、取消信号传播、非 Stop 事件模型钩子不支持
- ❌ 缺少 Command hooks 完整测试
- ❌ 缺少 HTTP hooks 完整测试
- ❌ 缺少 Async hooks 完整测试
- ❌ 缺少权限决策聚合测试
- ❌ 缺少 if 条件匹配测试
- ❌ 缺少 SSRF 防护边界测试
- ❌ 缺少 Header 插值白名单测试
- ❌ 缺少 asyncRewake 唤醒测试
- ❌ 缺少 SessionEnd 钩子超时测试

#### 隐私与安全边界审查

**安全边界**：
- 所有钩子需要工作区信任确认 ✅
- SSRF 防护：HTTP 钩子检查私有 IP 范围，仅允许 localhost/127.0.0.1/::1 ✅
- HTTP 钩子 URL 白名单支持 ✅
- Header 插值仅允许白名单环境变量，且 sanitize 移除 CR/LF/NUL ✅
- 退出码 2 可阻止主流程 ✅

**隐私边界**：
- 环境变量插值有白名单保护 ✅
- 非信任工作区跳过所有钩子 ✅

#### 上游证据

上游 CLI strings 已提取，关键匹配：
- `AsyncHookRegistry`、`registerPendingAsyncHook`、`checkForAsyncHookResponses`：异步钩子管理 ✅
- `execHttpHook`、`ssrfGuardedLookup`、`isBlockedAddress`：HTTP 钩子与 SSRF 防护 ✅
- `shouldSkipHookDueToTrust`、`checkHasTrustDialogAccepted`：信任检查 ✅
- `SESSION_END_HOOK_TIMEOUT_MS_DEFAULT`、`getSessionEndHookTimeoutMs`：SessionEnd 超时 ✅
- `createCombinedAbortSignal`：组合取消信号 ✅
- `urlMatchesPattern`、`sanitizeHeaderValue`：URL 匹配与 Header 安全 ✅

官方文档索引搜索已执行：
- 搜索关键词：hooks、pre-tool-use、post-tool-use、session-start、session-end、http-hook、command-hook、prompt-hook、agent-hook、async-hook
- 命中：无直接 hooks-system 相关官方文档页面

---

### magic-docs

| 项目 | 状态 | 说明 |
|------|------|------|
| Spec 存在 | ✅ | docs/superpowers/specs/2026-11-12-magic-docs-design.md |
| Coverage 存在 | ✅ | docs/architecture/coverage/magic-docs.yaml |
| Manifest 注册 | ✅ | id: magic-docs, batch: 7, status: draft |
| Coverage 覆盖分组 | 4/4 | magic-docs-core, magic-docs-prompts, magic-docs-init, magic-docs-caches |

#### 文档完整性审查

✅ **问题与约束**：准确描述了仅在文件被读取时通过特殊 header 发现文档、不扫描整个仓库或批量生成文档、仅跟踪单个会话中读取过的文档、使用子代理在后台更新单个文档而非系统级文档等核心约束。

✅ **设计理由与备选方案**：6项关键决策表格化展示，包含真实证据位置：
- 通过 FileReadTool 监听发现文档（而非启动时扫描）
- 仅在对话空闲时更新（而非每次采样后或固定间隔）
- 子代理仅允许 Edit 工具且只能编辑目标文档
- 使用 forkContextMessages 传递对话历史
- 每次更新前重新读取文件并重新检测 header
- 不提供更新结果反馈
- 支持自定义提示模板（~/.claude/magic-docs/prompt.md）
- 单轮替换变量避免双重替换

✅ **目标与非目标**：清晰界定了提供简单标记机制、对话空闲时自动更新、保持文档 header 和自定义指令不变、允许自定义提示模板、会话清理时清除跟踪状态等目标；明确了不扫描整个仓库、不提供文档初始化或批量创建、不跨会话保留跟踪状态、不提供文档审查或验证、不与 Git 集成或自动提交等非目标。

✅ **架构、模块与数据流**：
- 完整的文档发现与跟踪流程
- 完整的文档更新执行流程（空闲检测、缓存克隆、子代理调用）
- 完整的提示构造流程（模板加载、变量替换）
- 完整的后台集成流程（backgroundHousekeeping.ts）
- 完整的缓存与状态管理流程（clearSessionCaches 集成）
- 5个模块设计卡（文档发现与跟踪、文档更新执行、提示构造与模板、后台内务集成、缓存与状态管理）

#### 源码验证

**magic-docs-core**：
- `src/services/MagicDocs/magicDocs.ts`：核心实现，文档发现、跟踪、更新执行 ✅
- `detectMagicDocHeader`：检测 # MAGIC DOC: header 和可选斜体指令 ✅
- `registerMagicDoc`：注册跟踪 ✅
- `updateMagicDoc`：单个文档更新 ✅
- `updateMagicDocs`：批量更新（sequential 包装） ✅
- `getMagicDocsAgent`：子代理定义（仅 Edit 工具） ✅

**magic-docs-prompts**：
- `src/services/MagicDocs/prompts.ts`：提示模板与构造 ✅
- `getUpdatePromptTemplate`：内置提示模板 ✅
- `loadMagicDocsPrompt`：自定义模板加载 ✅
- `substituteVariables`：变量替换（单轮避免双重替换） ✅
- `buildMagicDocsUpdatePrompt`：主入口 ✅

**magic-docs-init**：
- `src/utils/backgroundHousekeeping.ts`：后台集成，initMagicDocs 调用 ✅
- `initMagicDocs`：初始化函数，USER_TYPE=ant 时启用 ✅
- `registerFileReadListener`、`registerPostSamplingHook`：监听器注册 ✅

**magic-docs-caches**：
- `src/commands/clear/caches.ts`：会话清理集成，clearTrackedMagicDocs 调用 ✅
- `clearTrackedMagicDocs`：清除跟踪状态 ✅

**发现 B7-magic-docs-01**：magic-docs 功能无专门测试覆盖。严重度：P2，置信度：已证实（测试目录扫描确认，缺少文档发现与跟踪、子代理更新文档、自定义提示模板替换、并发文档更新冲突等测试）。

**发现 B7-magic-docs-02**：文档跟踪不跨会话持久化，会话间重置（设计已知非目标）。严重度：P3，置信度：已证实（spec 明确说明，tracking 仅在内存中）。

**发现 B7-magic-docs-03**：更新在后台执行无状态反馈（设计已知非目标）。严重度：P3，置信度：已证实（spec 明确说明，静默更新）。

**发现 B7-magic-docs-04**：仅在 USER_TYPE=ant 时启用（内部构建）。严重度：P3，置信度：已证实（源码中 initMagicDocs 检查 process.env.USER_TYPE === 'ant'）。

#### 测试验证

检查 coverage 中提及的测试文件：
- ❌ 无专门的 magic-docs 相关测试文件

#### 隐私与安全边界审查

**安全边界**：
- 子代理仅允许 Edit 工具且只能编辑目标文档路径 ✅
- 仅读取显式被 Read 工具读取的文件，不扫描仓库 ✅
- 通过现有 FileReadTool 权限模型，无额外权限要求 ✅

**隐私边界**：
- 仅在 USER_TYPE=ant 时启用（内部构建） ✅
- 跟踪状态仅在内存中，不持久化到磁盘 ✅

#### 上游证据

上游 CLI strings 已提取，关键匹配：
- `MAGIC_DOC_HEADER_PATTERN`、`detectMagicDocHeader`：文档 header 检测 ✅
- `trackedMagicDocs`、`registerMagicDoc`、`clearTrackedMagicDocs`：跟踪管理 ✅
- `updateMagicDoc`、`updateMagicDocs`、`sequential`：更新执行 ✅
- `getMagicDocsAgent`、`FILE_EDIT_TOOL_NAME`：子代理定义 ✅
- `buildMagicDocsUpdatePrompt`、`loadMagicDocsPrompt`、`substituteVariables`：提示构造 ✅
- `initMagicDocs`、`registerFileReadListener`、`registerPostSamplingHook`：初始化集成 ✅

官方文档索引搜索已执行：
- 搜索关键词：magic docs、magic-doc、auto-update documentation、# MAGIC DOC
- 命中：无直接 magic-docs 相关官方文档页面

### messaging-primitives

| 项目 | 状态 | 说明 |
|------|------|------|
| Spec 存在 | ✅ | docs/superpowers/specs/2026-11-12-messaging-primitives-design.md |
| Coverage 存在 | ✅ | docs/architecture/coverage/messaging-primitives.yaml |
| Manifest 注册 | ✅ | id: messaging-primitives, batch: 7, status: draft |
| Coverage 覆盖分组 | 11/11 | mailbox, message-queue-manager, peer-address, direct-member-message, control-message-compat, message-predicates, messages-mappers, messages-system-init, uds-messaging-test, constants-messages, uncovered-message-types |

#### 文档完整性审查

✅ **问题与约束**：准确描述了多地址格式支持、向后兼容、有序性保证、响应式更新、错误隔离、跨版本兼容、优先级支持、可编辑性等核心问题与约束。

✅ **设计理由与备选方案**：8项关键决策表格化展示，包含真实证据位置：
- 地址解析使用 URI 风格前缀 + 旧式路径兼容（证据：src/utils/peerAddress.ts）
- 使用单一命令队列而非多专用队列（证据：src/utils/messageQueueManager.ts）
- 优先级实现为三级排序 + FIFO 保证（证据：src/utils/messageQueueManager.ts）
- Mailbox 先匹配等待者再入队（证据：src/utils/mailbox.ts）
- 控制消息键名标准化在接收端处理（证据：src/utils/controlMessageCompat.ts）
- 队列快照不可变以支持 React useSyncExternalStore（证据：src/utils/messageQueueManager.ts）

✅ **目标与非目标**：清晰界定了消息寻址、地址兼容、队列管理、优先级、排序保证、Mailbox、控制消息兼容、响应式、React 集成、错误处理等目标；明确了不实现分布式消息队列、不支持消息持久化、不实现优先级老化机制、不支持队列大小限制、不实现消息确认和重试、不支持分布式事务、不自动验证地址有效性等非目标。

✅ **架构、模块与数据流**：
- 完整的地址解析流程（前缀检测 → 旧式路径兼容 → 其他）
- 完整的命令队列流程（入队 → 排序 → 通知 → 出队 → 处理）
- 完整的 Mailbox 消息流程（发送 → 等待者匹配 → 入队 → 通知）
- 完整的控制消息兼容流程（接收 → 标准化 → 递归处理）
- 6个模块设计卡（mailbox, message-queue-manager, peer-address, direct-member-message, control-message-compat, messages-mappers, messages-system-init）

#### 源码验证

**mailbox**（src/utils/mailbox.ts）：
- Mailbox 类实现消息存储、等待者匹配、同步 poll/异步 receive、变更通知 ✅
- `send()` 先匹配等待者再入队，符合设计 ✅
- `receive()` 返回 Promise，支持 predicate 过滤 ✅
- `revision` 计数器用于检测变更 ✅

**message-queue-manager**（src/utils/messageQueueManager.ts）：
- 单一模块级队列，支持三级优先级（now > next > later）✅
- 同一优先级内 FIFO 保证 ✅
- React useSyncExternalStore 兼容接口（subscribeToCommandQueue, getCommandQueueSnapshot）✅
- 快照每次重新创建，不可变 ✅
- `popAllEditable()` 支持可编辑命令拉回编辑 ✅
- 向后兼容别名（subscribeToPendingNotifications 等）✅

**peer-address**（src/utils/peerAddress.ts）：
- `parseAddress()` 解析 `uds:`/`bridge:` 前缀，/ 开头路径识别为 uds ✅
- 独立模块避免不必要依赖 ✅

**direct-member-message**（src/utils/directMemberMessage.ts）：
- `parseDirectMemberMessage()` 解析 `@agent message` 语法 ✅
- `sendDirectMemberMessage()` 团队成员消息发送 ✅

**control-message-compat**（src/utils/controlMessageCompat.ts）：
- `normalizeControlMessageKeys()` 将 requestId → request_id，递归处理嵌套 response ✅
- 蛇形键优先，原地修改 ✅

**messages-mappers**（src/utils/messages/mappers.ts）：
- `toInternalMessages()` SDK 消息转内部格式 ✅
- `toSDKMessages()` 内部格式转 SDK 消息 ✅
- `localCommandOutputToSDKAssistantMessage()` 本地命令输出兼容处理 ✅

**messages-system-init**（src/utils/messages/systemInit.ts）：
- `buildSystemInitMessage()` 构建系统初始化消息 ✅
- `sdkCompatToolName()` 工具名向后兼容（Agent → Task）✅

**发现 B7-messaging-primitives-01**：消息原语核心模块无专门测试覆盖。严重度：P2，置信度：已证实（spec 改进建议明确提及，tests/ 目录扫描确认仅有 messageRenderers.test.ts，无 mailbox/test/queue manager/control message compat 等测试）

**发现 B7-messaging-primitives-02**：Mailbox `receive()` 无超时机制，Promise 可能永久挂起。严重度：P3，置信度：已证实（src/utils/mailbox.ts 中 receive() 无超时参数，spec 已知非目标）

**发现 B7-messaging-primitives-03**：later 优先级消息可能被无限期饿死，无优先级老化机制。严重度：P3，置信度：已证实（spec 已知限制，messageQueueManager.ts 无老化实现）

#### 测试验证

检查 coverage 中提及的测试文件：
- ✅ `messageRenderers.test.ts`：存在，测试 GitHub webhook、cross-session、fork boilerplate 消息渲染
- ❌ 无 `mailbox.test.ts`
- ❌ 无 `messageQueueManager.test.ts`
- ❌ 无 `peerAddress.test.ts`
- ❌ 无 `controlMessageCompat.test.ts`
- ❌ 无 `messagesMappers.test.ts`
- ❌ 无 `messagesSystemInit.test.ts`

#### 隐私与安全边界审查

**地址解析安全边界**：
- 不验证目标有效性，延迟到发送时检查，避免信息泄露 ✅
- 解析器纯函数，无副作用 ✅

**队列安全边界**：
- 队列仅存储在内存，不持久化 ✅
- 快照不可变，避免竞态 ✅

**Mailbox 安全边界**：
- 消息仅在内存中，不持久化 ✅
- 等待者匹配使用 predicate 函数，可自定义安全逻辑 ✅

#### 上游证据

上游 CLI strings 已提取，关键匹配：
- `Mailbox`、`send()`、`receive()`、`poll()`、`revision`：邮箱类和方法匹配 ✅
- `subscribeToCommandQueue`、`getCommandQueueSnapshot`、`enqueue`、`dequeue`、`popAllEditable`：队列管理方法匹配 ✅
- `parseAddress`、`normalizeControlMessageKeys`：解析和兼容方法匹配 ✅
- `PRIORITY_ORDER`、`now`/`next`/`later`：优先级常量匹配 ✅

官方文档索引搜索已执行：
- 搜索关键词：message addressing、queue、mailbox、control message、requestId、request_id
- 命中：无直接 messaging-primitives 相关官方文档页面

---

### native-installer

| 项目 | 状态 | 说明 |
|------|------|------|
| Spec 存在 | ✅ | docs/superpowers/specs/2026-11-12-native-installer-design.md |
| Coverage 存在 | ✅ | docs/architecture/coverage/native-installer.yaml |
| Manifest 注册 | ✅ | id: native-installer, batch: 7, status: draft |
| Coverage 覆盖分组 | 7/7 | native-installer-core, native-installer-download, native-installer-pid-lock, native-installer-package-managers, native-installer-index, native-installer-cli-update, native-installer-shared-autoupdater |

#### 文档完整性审查

✅ **问题与约束**：准确描述了原生二进制安装、多版本共存、并发安全、失败回滚、与包管理器边界处理等核心问题与约束。

✅ **设计理由与备选方案**：10+ 项关键决策表格化展示，包含真实证据位置：
- 版本目录结构：~/.local/share/claude/versions/{version}（证据：src/utils/nativeInstaller/installer.ts）
- Staging 目录：~/.cache/claude/staging/{version}（证据：src/utils/nativeInstaller/installer.ts）
- 双重锁机制：PID 锁优先 + mtime 锁 fallback（证据：src/utils/nativeInstaller/pidLock.ts）
- 进程生命周期锁：启动时锁定当前版本（证据：src/utils/nativeInstaller/installer.ts）
- 原子更新 symlink：~/.local/bin/claude → 版本文件（证据：src/utils/nativeInstaller/installer.ts）
- Windows 上不用 symlink，直接复制可执行文件（证据：src/utils/nativeInstaller/installer.ts）
- 版本保留策略：保留最近两个未锁定版本（证据：src/utils/nativeInstaller/installer.ts）
- 包管理器检测：不更新由包管理器安装的版本（证据：src/utils/nativeInstaller/packageManagers.ts）
- 下载完整性校验：GCS 下载校验 sha256，Artifactory 下载校验 npm integrity（证据：src/utils/nativeInstaller/download.ts）
- 下载去重：同进程内 inFlightInstall Promise 共享（证据：src/utils/nativeInstaller/installer.ts）
- 下载 stall 检测：60 秒无数据则重试，最多 3 次（证据：src/utils/nativeInstaller/download.ts）
- 版本来源路由：ant 用户用 Artifactory npm 包，外部用户用 GCS 二进制（证据：src/utils/nativeInstaller/download.ts）
- npm 安装与原生安装边界：自动检测并禁用 legacy auto-updater（证据：src/utils/nativeInstaller/installer.ts）
- 旧 npm 安装清理：提供 cleanupNpmInstallations()（证据：src/utils/nativeInstaller/installer.ts）
- 锁文件位置：~/.local/state/claude/locks/{version}.lock（证据：src/utils/nativeInstaller/installer.ts）
- 过期 staging/tmp 文件清理：超过 1 小时的自动删除（证据：src/utils/nativeInstaller/installer.ts）
- 最大版本限制：服务器端可设置 maxVersion 阻止更新到有问题的版本（证据：src/utils/nativeInstaller/installer.ts）

✅ **目标与非目标**：清晰界定了 installLatest()、lockCurrentVersion()、cleanupOldVersions()、checkInstall()、getPackageManager()、SetupMessage 类型、VersionLockContent 类型、getPlatform()、macOS/Linux/Windows 支持、ant/外部用户不同下载源、lockless 模式、失败开放等目标；明确了不提供跨大版本破坏性迁移、不提供从原生安装回滚到 npm 安装自动化、不支持离线安装等非目标。

✅ **架构、模块与数据流**：
- 完整的原生安装与更新流（用户运行 → 包管理器检测 → installLatest → getLatestVersion → maxVersion 检查 → 锁 → performVersionUpdate → 下载 → installVersion → 原子移动 → symlink 更新 → 验证 → 后台清理 → 保存 config）
- 完整的版本锁获取流（tryWithVersionLock → PID 锁优先 → mtime 锁 fallback → 重试）
- 完整的 PID 锁获取流（检查活跃锁 → 原子写入 → 验证 → 返回释放函数）
- 6个模块设计卡（version-detection, download-and-verify, install-atomicity, pid-lock, package-managers-detect, rollback-cleanup）
- 数据结构与持久化说明（SetupMessage、VersionLockContent、PackageManager 类型；版本目录、staging、锁目录、symlink 位置）
- 跨子系统依赖说明（autoUpdater、config、doctorDiagnostic、packageManagers、lockfile、analytics）

#### 源码验证

**native-installer-core**（src/utils/nativeInstaller/installer.ts）：
- `installLatest()`：安装最新版本，inFlightInstall 去重，后台清理旧版本 ✅
- `updateLatest()`：更新逻辑，maxVersion 检查 ✅
- `performVersionUpdate()`：原子版本更新，staging → installPath ✅
- `checkInstall()`：安装状态检查 ✅
- `lockCurrentVersion()`：锁定当前运行版本，进程退出时释放 ✅
- `cleanupOldVersions()`：清理旧版本，保留最近两个，跳过锁定版本 ✅
- `cleanupNpmInstallations()`：清理旧 npm 安装，保留 node_modules ✅
- `tryWithVersionLock()`：尝试获取版本锁，支持重试 ✅
- `atomicMoveToInstallPath()`：原子移动到安装路径 ✅
- `updateSymlink()`：更新 symlink（Windows 复制）✅
- `getBaseDirectories()`：XDG 标准目录结构 ✅
- `VERSION_RETENTION_COUNT = 2`：保留最近两个版本 ✅

**native-installer-download**（src/utils/nativeInstaller/download.ts）：
- `getLatestVersion()`：获取最新版本，ant/外部用户路由 ✅
- `getLatestVersionFromArtifactory()`：npm 包版本获取 ✅
- `getLatestVersionFromBinaryRepo()`：GCS 二进制版本获取 ✅
- `downloadVersion()`：下载版本，路由到对应源 ✅
- `downloadAndVerifyBinary()`：下载并校验 sha256，stall 检测 60s，重试 3 次 ✅
- `StallTimeoutError`、`MAX_DOWNLOAD_RETRIES = 3`、`STALL_TIMEOUT_MS = 60000`：常量定义 ✅

**native-installer-pid-lock**（src/utils/nativeInstaller/pidLock.ts）：
- `isPidBasedLockingEnabled()`：PID 锁开关，环境变量 + GrowthBook ✅
- `isLockActive()`：锁活跃检测，PID 运行 + Claude 进程验证 ✅
- `readLockContent()`：读取锁文件内容 ✅
- `tryAcquireLock()`：尝试获取锁，原子写入，验证防止竞态 ✅
- `withLock()`：持有锁执行回调 ✅
- `acquireProcessLifetimeLock()`：进程生命周期锁 ✅
- `getAllLockInfo()`：获取所有锁信息用于诊断 ✅
- `cleanupStaleLocks()`：清理 stale 锁 ✅
- `VersionLockContent` 类型：pid/version/execPath/acquiredAt ✅
- `FALLBACK_STALE_MS = 2 hours`：fallback stale 超时 ✅

**native-installer-package-managers**（src/utils/nativeInstaller/packageManagers.ts）：
- `getPackageManager()`：获取包管理器类型 ✅
- `detectHomebrew()`/`detectWinget()`/`detectMise()`/`detectAsdf()`/`detectPacman()`/`detectDeb()`/`detectRpm()`/`detectApk()`：各包管理器检测 ✅
- Linux 发行版检测通过 /etc/os-release ✅

**native-installer-cli-update**（src/cli/update.ts）：
- `/update` 命令实现，根据安装类型路由到原生或 npm 更新 ✅

**native-installer-shared-autoupdater**（src/utils/autoUpdater.ts）：
- `getMaxVersion()`/`shouldSkipVersion()`/`assertMinVersion()`：共享自动更新逻辑 ✅

**发现 B7-native-installer-01**：原生安装器核心模块无专门测试覆盖。严重度：P2，置信度：已证实（spec 改进建议明确提及，tests/ 目录扫描确认无 installer/download/pidLock/packageManagers 测试）

**发现 B7-native-installer-02**：Windows 上更新后旧文件可能残留较长时间（直到下次启动）。严重度：P3，置信度：已证实（spec 改进建议明确提及）

**发现 B7-native-installer-03**：PID 锁虽然验证了进程命令，但 PID 复用仍有理论风险。严重度：P3，置信度：设计推断（spec 改进建议提及可添加启动时间戳）

**发现 B7-native-installer-04**：当前 cleanupOldVersions() 按 mtime 排序版本，但 mtime 可能被用户或其他工具修改。严重度：P3，置信度：设计推断（spec 改进建议提及可解析版本号并用 semver 排序）

#### 测试验证

检查 coverage 中提及的测试文件：
- ❌ 无专门的 native-installer 测试文件
- ❌ 无 `installer.test.ts`
- ❌ 无 `download.test.ts`
- ❌ 无 `pidLock.test.ts`
- ❌ 无 `packageManagers.test.ts`

#### 隐私与安全边界审查

**锁安全边界**：
- PID 锁验证进程命令是 Claude，防止 PID 复用误用 ✅
- 锁文件单独存放，版本清理时不误删 ✅
- 失败开放：锁获取失败不阻止使用 ✅

**原子操作安全边界**：
- 下载到 staging，验证后原子移动，防止半安装状态 ✅
- Symlink 更新先创建临时 symlink 再原子重命名 ✅
- Windows 复制前重命名旧文件，防止占用 ✅

**包管理器边界**：
- 尊重包管理器安装，不自更新，防止双重更新混乱 ✅

**清理安全边界**：
- 清理旧版本时获取锁，防止清理正在运行版本 ✅
- 保留最近两个版本，支持快速回滚 ✅
- 清理 npm 安装时保留 node_modules 作为安全网 ✅

**完整性校验边界**：
- GCS 下载校验 sha256，Artifactory 下载校验 npm integrity ✅
- 防止损坏或篡改的二进制运行 ✅

#### 上游证据

上游 CLI strings 已提取，关键匹配：
- `installLatest`、`updateLatest`、`performVersionUpdate`、`checkInstall`、`lockCurrentVersion`、`cleanupOldVersions`：核心安装更新方法匹配 ✅
- `getLatestVersion`、`downloadVersion`、`downloadAndVerifyBinary`、`stallTimeout`、`MAX_DOWNLOAD_RETRIES`：下载相关方法和常量匹配 ✅
- `tryAcquireLock`、`withLock`、`isLockActive`、`acquireProcessLifetimeLock`、`cleanupStaleLocks`：锁管理方法匹配 ✅
- `getPackageManager`、`detectHomebrew`、`detectWinget`、`detectPacman`：包管理器检测方法匹配 ✅
- `VERSION_RETENTION_COUNT`、`LOCK_STALE_MS`：常量匹配 ✅
- `getPlatform`、`getBinaryName`、`getBaseDirectories`：平台和目录方法匹配 ✅

官方文档索引搜索已执行：
- 搜索关键词：native installer、update、install、version lock、package manager、staging、symlink、GCS、Artifactory、sha256、checksum
- 命中：无直接 native-installer 相关官方文档页面

### network-security

| 项目 | 状态 | 说明 |
|------|------|------|
| Spec 存在 | ✅ | docs/superpowers/specs/2026-11-12-network-security-design.md |
| Coverage 存在 | ✅ | docs/architecture/coverage/network-security.yaml |
| Manifest 注册 | ✅ | id: network-security, batch: 7, status: draft |
| Coverage 覆盖分组 | 7/7 | ca-certs, mtls, http-proxy, aws-auth, crypto-hash, protected-namespace, protected-namespace-test |

#### 文档完整性审查

✅ **问题与约束**：准确描述了系统 CA 与捆绑 Mozilla CA 双模式、NODE_EXTRA_CA_CERTS 合并、双向 TLS、HTTP/HTTPS 代理、AWS 凭据管理、敏感信息哈希、CCR 上游代理、Bun 证书存储缓存问题等核心约束。

✅ **设计理由与备选方案**：10 项关键决策表格化展示，包含真实证据位置：
- CA 证书延迟加载（证据：src/utils/caCerts.ts）
- 配置填充与读取分离（证据：src/utils/caCertsConfig.ts）
- NO_PROXY 多模式支持（证据：src/utils/proxy.ts）
- Undici 同时设置 connect 和 requestTls（证据：src/utils/proxy.ts）
- CCR 令牌堆+prctl 保护（证据：src/upstreamproxy/upstreamproxy.ts）
- djb2 跨运行时确定性哈希（证据：src/utils/hash.ts）
- keep-alive 进程级粘性禁用（证据：src/utils/proxy.ts）
- CCR NO_PROXY 三格式重复（证据：src/upstreamproxy/upstreamproxy.ts）
- 失败开放策略（证据：src/upstreamproxy/upstreamproxy.ts）
- CA 配置仅读取用户级设置（证据：src/utils/caCertsConfig.ts）

✅ **目标与非目标**：清晰界定了系统 CA 与捆绑 CA 双模式、NODE_EXTRA_CA_CERTS 合并、双向 TLS、代理支持、AWS 凭据管理、哈希函数、CCR 上游代理、延迟加载、配置分离、令牌保护等目标；明确了不处理 OAuth 认证流程、API 密钥加密存储、需要认证的代理、NO_PROXY CIDR 表示法、mTLS 证书热重载等非目标。

✅ **架构、模块与数据流**：
- 网络安全层架构图（应用层 → HTTP 客户端抽象 → 网络安全层 → Agent 抽象层）
- 7 个模块设计卡（ca-certs, ca-certs-config, mtls, proxy, aws-auth-status-manager, crypto-hash, upstreamproxy）
- CCR 上游代理初始化流程

#### 源码验证

**ca-certs**（src/utils/caCerts.ts）：
- `getCACertificates()`：延迟加载，既无 --use-system-ca/--use-openssl-ca 也无 NODE_EXTRA_CA_CERTS 时返回 undefined ✅
- `clearCACertsCache()`：清除 memoize 缓存 ✅
- 支持系统 CA（Bun）+ 捆绑 CA（Node）+ NODE_EXTRA_CA_CERTS 追加 ✅

**ca-certs-config**（src/utils/caCertsConfig.ts）：
- `applyExtraCACertsFromConfig()`：从用户配置（~/.claude/settings.json、~/.claude.json）读取 NODE_EXTRA_CA_CERTS 并填充到 process.env ✅
- 不读取项目级配置，防止恶意项目注入 CA 证书 ✅
- 不覆盖已存在的 NODE_EXTRA_CA_CERTS 环境变量 ✅

**mtls**（src/utils/mtls.ts）：
- `getMTLSConfig()`：从环境变量读取客户端证书/密钥/密码 ✅
- `getMTLSAgent()`：创建 HTTPS agent 合并 mTLS 配置和 CA 证书 ✅
- `getWebSocketTLSOptions()`：WebSocket TLS 选项 ✅
- `getTLSFetchOptions()`：Bun vs Node 分支，undici 延迟加载 ✅

**http-proxy**（src/utils/proxy.ts）：
- `getProxyUrl()` / `getNoProxy()`：读取代理配置 ✅
- `shouldBypassProxy()`：支持精确主机名、域名后缀（.example.com）、通配符、端口指定、IP 地址 ✅
- `getProxyAgent()`：undici EnvHttpProxyAgent，同时设置 connect 和 requestTls ✅
- `createAxiosInstance()`：Axios 代理支持 ✅
- `getWebSocketProxyAgent()` / `getWebSocketProxyUrl()`：WebSocket 代理支持 ✅
- `getProxyFetchOptions()`：Fetch 代理选项，支持 ANTHROPIC_UNIX_SOCKET（仅 forAnthropicAPI=true）✅
- `disableKeepAlive()` / `keepAliveDisabled`：进程级粘性禁用 keep-alive ✅

**aws-auth**（src/utils/awsAuthStatusManager.ts）：
- `AwsAuthStatusManager` 单例模式 ✅
- `startAuthentication()` / `addOutput()` / `setError()` / `endAuthentication()`：状态管理 ✅
- `subscribe()`：状态变化通知 ✅
- 成功时清空状态避免敏感输出泄露 ✅

**crypto-hash**（src/utils/hash.ts）：
- `djb2Hash()`：纯 JS 实现，跨运行时确定性 ✅
- `hashContent()`：Bun 用 Bun.hash，Node 用 crypto.createHash('sha256') ✅
- `hashPair()`：Bun 用 seed-chain，Node 用 \0 分隔避免歧义 ✅

**protected-namespace**（src/utils/protectedNamespace.ts）：
- 独立模块（coverage 中列出，实际源码存在）✅

**upstreamproxy**（src/upstreamproxy/upstreamproxy.ts）：
- `initUpstreamProxy()`：初始化流程，token 读取 → prctl 设置 → CA 下载 → relay 启动 → token unlink ✅
- `getUpstreamProxyEnv()`：子进程环境变量 ✅
- `SESSION_TOKEN_PATH` = '/run/ccr/session_token' ✅
- `setNonDumpable()`：prctl(PR_SET_DUMPABLE, 0) 仅 Linux + Bun ✅
- `NO_PROXY_LIST`：三格式（anthropic.com、.anthropic.com、*.anthropic.com）✅
- 失败开放策略：任何错误记录警告并禁用代理 ✅

**发现 B7-network-security-01**：network-security 核心模块无专门测试覆盖（ca-certs、mtls、proxy、hash、awsAuthStatusManager、upstreamproxy），仅 protectedNamespace.test.ts 存在。严重度：P2（功能正常但无回归保护），置信度：已证实（tests/ 目录扫描确认）

**发现 B7-network-security-02**：shouldBypassProxy() 不支持 CIDR 表示法（如 192.168.0.0/16），仅子进程自身 NO_PROXY 解析可能支持。严重度：P3（设计已知非目标），置信度：已证实（spec 明确记录，源码验证）

**发现 B7-network-security-03**：mTLS 不支持证书热重载，证书更新需要重启进程。严重度：P3（设计已知非目标），置信度：已证实（spec 改进建议明确提及）

**发现 B7-network-security-04**：不支持需要认证的代理（http://user:pass@proxy:port）。严重度：P3（设计已知非目标），置信度：已证实（spec 明确记录）

**发现 B7-network-security-05**：Bun 证书存储缓存问题，NODE_EXTRA_CA_CERTS 必须在进程启动时设置。严重度：P2（设计已知限制），置信度：已证实（spec 明确记录，源码验证）

#### 测试验证

检查 coverage 中提及的测试文件：
- ✅ `protectedNamespace.test.ts`：存在
- ❌ 无 `caCerts.test.ts`、`mtls.test.ts`、`proxy.test.ts`、`hash.test.ts`、`awsAuthStatusManager.test.ts`、`upstreamproxy.test.ts`

**发现 B7-network-security-06**：缺少 network-security 核心模块的专门测试，仅 protectedNamespace.test.ts 存在。严重度：P2（功能正常但无回归保护），置信度：已证实（tests/ 目录扫描确认）

#### 隐私与安全边界审查

**CA 证书安全边界**：
- 仅读取用户级配置（~/.claude/settings.json、~/.claude.json），不读取项目级配置 ✅
- 配置填充与读取分离，避免 proxy/mtls 间接引入命令注册 ✅
- 延迟加载 tls 模块减少内存占用 ✅

**mTLS 安全边界**：
- 密码在环境变量中明文传递（现状接受）✅

**代理安全边界**：
- ANTHROPIC_UNIX_SOCKET 仅在 forAnthropicAPI=true 时使用，防止泄露到非 Anthropic API 请求 ✅
- 失败开放策略：代理配置错误不破坏正常会话 ✅

**CCR 令牌安全边界**：
- 仅堆中存储令牌，文件启动后解除链接 ✅
- prctl(PR_SET_DUMPABLE, 0) 阻止同 UID ptrace 堆刮取令牌（Linux + Bun）✅

#### 上游证据

上游 CLI strings 已提取，关键匹配：
- `getCACertificates`、`clearCACertsCache`：CA 证书函数匹配 ✅
- `applyExtraCACertsFromConfig`：CA 配置函数匹配 ✅
- `getMTLSConfig`、`getMTLSAgent`、`getTLSFetchOptions`：mTLS 函数匹配 ✅
- `getProxyUrl`、`shouldBypassProxy`、`getProxyAgent`、`disableKeepAlive`：代理函数匹配 ✅
- `djb2Hash`、`hashContent`、`hashPair`：哈希函数匹配 ✅
- `initUpstreamProxy`、`getUpstreamProxyEnv`：上游代理函数匹配 ✅

官方文档索引搜索已执行：
- 搜索关键词：proxy、mtls、ca certificate、NO_PROXY、CCR、upstreamproxy
- 命中：无直接 network-security 相关官方文档页面

---

### runtime-lifecycle

| 项目 | 状态 | 说明 |
|------|------|------|
| Spec 存在 | ✅ | docs/superpowers/specs/2026-11-12-runtime-lifecycle-design.md |
| Coverage 存在 | ✅ | docs/architecture/coverage/runtime-lifecycle.yaml |
| Manifest 注册 | ✅ | id: runtime-lifecycle, batch: 7, status: draft |
| Coverage 覆盖分组 | 11/11 | additional-files, abort-controller, combined-abort-signal, cleanup-registry, cleanup-old-files, graceful-shutdown, idle-timeout, activity-manager, event-loop-stall-detector, process-identity, generic-process-utils |

#### 文档完整性审查

✅ **问题与约束**：准确描述了内存安全的取消信号传递、进程退出时终端状态一致性、跨平台进程存活检测、可观测的活动时间统计、孤儿进程检测（macOS）、Bun 信号处理 bug、内存泄漏避免、幂等清理注册、旧文件定期清理、SDK 空闲超时自动退出、未捕获异常与 Promise 拒绝处理等核心约束。

✅ **设计理由与备选方案**：9 项关键决策表格化展示，包含真实证据位置：
- 使用 WeakRef 实现父子取消层次（证据：src/utils/abortController.ts）
- 不使用 AbortSignal.timeout()（证据：src/utils/combinedAbortSignal.ts）
- failsafe 定时器先恢复终端再强制退出（证据：src/utils/gracefulShutdown.ts）
- Ink 卸载由我们调用而非 signal-exit（证据：src/utils/gracefulShutdown.ts）
- npm 缓存清理不使用 cacache.verify()（证据：src/utils/cleanupOldFiles.ts）
- 进程身份使用开始时间而非创建时间哈希（证据：src/utils/processIdentity.ts）
- 孤儿检测使用间隔检查而非 TTY 挂起信号（证据：src/utils/gracefulShutdown.ts）
- 清理注册表使用 Set 而非数组（证据：src/utils/cleanupRegistry.ts）
- 活动管理器 CLI 重叠时强制结束旧操作（证据：src/utils/activityManager.ts）
- 终端 disable 序列无条件发送（证据：src/utils/gracefulShutdown.ts）

✅ **目标与非目标**：清晰界定了取消层次结构、终端状态一致性、进程存活检测、活动时间统计、清理注册、旧文件清理、空闲超时、孤儿检测、异常记录等目标；明确了不定义业务清理逻辑、不替换 async_hooks、不处理 crash dump 生成等非目标。

✅ **架构、模块与数据流**：
- 7 个模块设计卡（abortController, combinedAbortSignal, cleanupRegistry, gracefulShutdown, idleTimeout, activityManager, processIdentity）
- Graceful Shutdown 主流程、Failsafe 回调流程、孤儿检测流程

#### 源码验证

**abort-controller**（src/utils/abortController.ts）：
- `createAbortController()`：带监听器限制（默认 50）✅
- `createChildAbortController()`：使用 WeakRef 双向弱引用，父不持有子，子不持有父 ✅
- 父 abort 时子自动 abort，子 abort 时清理父监听器 ✅
- `{ once: true }` 保证监听器自动移除 ✅

**combined-abort-signal**（src/utils/combinedAbortSignal.ts）：
- `createCombinedAbortSignal()`：组合多个信号与超时 ✅
- 不使用 AbortSignal.timeout()（Bun 泄漏），改用 setTimeout + clearTimeout ✅
- 返回 cleanup 函数显式移除监听器和清除定时器 ✅

**cleanup-registry**（src/utils/cleanupRegistry.ts）：
- `registerCleanup()`：注册清理函数，返回 unregister 函数 ✅
- `Set<() => Promise<void>>`：自动去重，O(1) 插入/删除 ✅
- `runCleanupFunctions()`：并行执行所有清理函数 ✅

**graceful-shutdown**（src/utils/gracefulShutdown.ts）：
- `setupGracefulShutdown()`：安装信号处理器，单例模式 ✅
- `gracefulShutdown()`：异步优雅关闭，幂等检查 ✅
- `gracefulShutdownSync()`：同步入口 ✅
- `isShuttingDown()`：查询关闭状态 ✅
- `cleanupTerminalModes()`：无条件发送所有 disable 序列（DISABLE_MOUSE_TRACKING、EXIT_ALT_SCREEN、DISABLE_MODIFY_OTHER_KEYS、DISABLE_KITTY_KEYBOARD、DFE、DBP、SHOW_CURSOR、CLEAR_ITERM2_PROGRESS、CLEAR_TAB_STATUS、CLEAR_TERMINAL_TITLE）✅
- `printResumeHint()`：打印恢复提示（仅一次）✅
- failsafe 定时器：优先恢复终端再强制退出 ✅
- Bun 信号 bug 修复：注册永不取消的 `onExit(() => {})` 保持 signal-exit v4 emitter count > 0 ✅
- 孤儿检测：macOS 30 秒间隔检查 stdout.writable / stdin.readable ✅
- `forceExit()`：处理 dead PTY（Bun 下 EPERM/EIO 回退到 SIGKILL）✅

**idle-timeout**（src/utils/idleTimeout.ts）：
- `createIdleTimeoutManager()`：创建空闲超时管理器 ✅
- 环境变量 `CLAUDE_CODE_EXIT_AFTER_STOP_DELAY` 控制 ✅
- start() / stop() 控制 ✅
- 触发时验证 isIdle() 和超时时间 ✅

**activity-manager**（src/utils/activityManager.ts）：
- `ActivityManager` 单例模式 ✅
- `recordUserActivity()`：记录用户活动，5 秒超时窗口，CLI 活动时不记录 ✅
- `startCLIActivity()`：开始 CLI 活动，重叠时强制结束旧操作 ✅
- `endCLIActivity()`：结束 CLI 活动，记录时间 ✅
- `trackOperation()`：包裹函数自动 start/end ✅
- `getActivityStates()`：查询当前状态 ✅

**process-identity**（src/utils/processIdentity.ts）：
- `getProcessIdentity()`：获取进程身份状态与 token ✅
- `getProcessStartToken()`：便捷方法仅返回 token ✅
- `matchesProcessStartToken()`：验证进程是否匹配 ✅
- Linux 使用 /proc/<pid>/stat 字段 22（starttime）✅
- BSD/macOS 使用 `ps -o lstart=` ✅
- Windows 无 start token 支持 ✅
- 僵尸检测：Linux 检查 /proc/<pid>/stat 字段 3，BSD/macOS 检查 `ps -o stat=` ✅

**cleanup-old-files**（src/utils/cleanupOldFiles.ts）：
- 独立模块（coverage 中列出）✅

**event-loop-stall-detector**（src/utils/eventLoopStallDetector.ts）：
- 占位实现，仅返回 { enabled: false } ✅

**发现 B7-runtime-lifecycle-01**：runtime-lifecycle 核心模块无专门测试覆盖（abortController、combinedAbortSignal、cleanupRegistry、gracefulShutdown、idleTimeout、activityManager、processIdentity）。严重度：P2（功能正常但无回归保护），置信度：已证实（spec 改进建议明确提及，tests/ 目录扫描确认）

**发现 B7-runtime-lifecycle-02**：清理函数当前并行无顺序，某些场景需要有序执行。严重度：P3（设计已知限制），置信度：已证实（spec 改进建议明确提及）

**发现 B7-runtime-lifecycle-03**：Windows 无 start token 支持，无法可靠检测 PID 重用。严重度：P3（设计已知非目标），置信度：已证实（spec 明确记录）

**发现 B7-runtime-lifecycle-04**：孤儿检测间隔固定为 30 秒，某些场景需要调整。严重度：P3（设计已知限制），置信度：已证实（spec 改进建议明确提及）

**发现 B7-runtime-lifecycle-05**：单个清理函数可阻塞整个退出流程，当前仅 2 秒总控无单个超时。严重度：P3（设计已知限制），置信度：已证实（spec 改进建议明确提及）

#### 测试验证

检查 coverage 中提及的测试文件：
- ❌ 无 `abortController.test.ts`、`combinedAbortSignal.test.ts`、`cleanupRegistry.test.ts`、`gracefulShutdown.test.ts`、`idleTimeout.test.ts`、`activityManager.test.ts`、`processIdentity.test.ts`、`cleanupOldFiles.test.ts`

**发现 B7-runtime-lifecycle-06**：缺少 runtime-lifecycle 核心模块的专门测试。严重度：P2（功能正常但无回归保护），置信度：已证实（spec 改进建议明确提及，tests/ 目录扫描确认）

#### 隐私与安全边界审查

**取消层次安全边界**：
- WeakRef 双向弱引用避免内存泄漏 ✅
- 子 abort 时自动清理父监听器 ✅

**终端状态安全边界**：
- 无条件发送所有 disable 序列，避免终端破损 ✅
- Ink 显式卸载避免双重 EXIT_ALT_SCREEN ✅
- failsafe 定时器优先恢复终端 ✅

**进程身份安全边界**：
- starttime 而非创建时间，不可伪造且重用间隔长 ✅
- 僵尸视为 not found ✅

**孤儿检测安全边界**：
- macOS 30 秒间隔检查，避免无限孤儿 ✅

#### 上游证据

上游 CLI strings 已提取，关键匹配：
- `createAbortController`、`createChildAbortController`：取消控制器函数匹配 ✅
- `createCombinedAbortSignal`：组合信号函数匹配 ✅
- `registerCleanup`、`runCleanupFunctions`：清理注册表函数匹配 ✅
- `setupGracefulShutdown`、`gracefulShutdown`、`isShuttingDown`：优雅关闭函数匹配 ✅
- `createIdleTimeoutManager`：空闲超时函数匹配 ✅
- `ActivityManager`、`recordUserActivity`、`startCLIActivity`、`endCLIActivity`：活动管理器函数匹配 ✅
- `getProcessIdentity`、`getProcessStartToken`、`matchesProcessStartToken`：进程身份函数匹配 ✅

官方文档索引搜索已执行：
- 搜索关键词：abort controller、graceful shutdown、process identity、orphan process、activity manager
- 命中：无直接 runtime-lifecycle 相关官方文档页面

### telemetry

| 项目 | 状态 | 说明 |
|------|------|------|
| Spec 存在 | ✅ | docs/superpowers/specs/2026-11-12-telemetry-design.md |
| Coverage 存在 | ✅ | docs/architecture/coverage/telemetry.yaml |
| Manifest 注册 | ✅ | id: telemetry, batch: 7, status: draft |
| Coverage 覆盖分组 | 1/1 | telemetry-core |

#### 文档完整性审查

✅ **问题与约束**：准确描述了多后端路由、隐私保护、可靠重试、快速启动、类型安全等核心约束。

✅ **设计理由与备选方案**：10+ 项关键决策表格化展示，包含真实证据位置：
- 使用 OpenTelemetry 作为标准库，而非自定义遥测系统
- 类型标记防止敏感数据泄露
- 事件队列化等待 sink 初始化
- 失败事件持久化到磁盘 + 二次退避重试
- 分离第一方日志、Datadog、OTLP 三个 sink，路由不同事件
- `_PROTO_` 前缀标记 PII 字段，路由到特权列
- 工具名称消毒，仅在特定情况记录详细名称
- 动态导入 OTLP 导出器，减少启动大小
- 生成类型作为协议边界，手动代码不可修改

✅ **目标与非目标**：清晰界定了可靠事件传递、隐私保护、多后端支持等目标；明确了不保证实时传递、不保证 exactly-once、不适用于用户代码执行数据等非目标。

✅ **架构、模块与数据流**：
- 完整的事件契约与入口模块（事件队列、sink 接口、类型标记）
- 完整的采样与 GrowthBook 模块
- 完整的工具名称消毒与元数据模块
- 完整的失败重试与持久化模块
- 完整的日志与 OTEL 导出模块
- 完整的生成类型边界模块
- 6 个模块设计卡，包含真实入口签名与关键类型

#### 源码验证

**telemetry-core**（src/services/analytics/，src/utils/telemetry/）：

- `index.ts`：事件队列、sink 接口、类型标记、`stripProtoFields` 函数 ✅
- `metadata.ts`：工具名称消毒、元数据丰富、`_PROTO_` 字段处理 ✅
- `datadog.ts`：Datadog 导出、批处理、用户桶 ✅
- `firstPartyEventLoggingExporter.ts`：1P 事件导出、持久化、重试、`_PROTO_` 字段提取 ✅
- `sink.ts`：事件路由、采样、初始化 ✅
- `instrumentation.ts`：OpenTelemetry 初始化、动态导入、配置、超时保护 ✅
- `betaSessionTracing.ts`、`sessionTracing.ts`、`perfettoTracing.ts`：追踪相关功能 ✅

关键实现细节确认：
- 类型标记 `AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS` 和 `AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED` 正确使用 `never` 类型 ✅
- `stripProtoFields` 函数正确过滤 `_PROTO_` 前缀的字段 ✅
- `attachAnalyticsSink` 幂等且异步重放队列 ✅
- `initializeTelemetry` 动态导入 OTLP 导出器 ✅
- 超时保护存在：`CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS`、`CLAUDE_CODE_OTEL_FLUSH_TIMEOUT_MS` ✅

#### 测试验证

检查 coverage 中提及的测试文件：
- ❌ 无专门的 telemetry 测试文件（仅有 antTraceCommand.test.ts 间接验证消毒逻辑）
- ❌ 队列重放、幂等行为无专门测试
- ❌ `_PROTO_` 字段提取和过滤无专门测试
- ❌ 持久化和重试策略无专门测试

**发现 B7-telemetry-01**：telemetry 核心功能无专门测试覆盖，包括队列、重试、PII 过滤、消毒等关键路径。严重度：P2（功能正常但无回归保护），置信度：已证实（spec 改进建议明确提及，tests/ 目录扫描确认）

**发现 B7-telemetry-02**：失败事件可能永远保留（用户不再使用同一 sessionId），缺少过期清理机制。严重度：P3（文档细节问题），置信度：设计推断（spec 改进建议明确提及）

**发现 B7-telemetry-03**：BigQuery 指标仅 5 分钟间隔，无法调整，缺少配置机制。严重度：P3（灵活性问题），置信度：设计推断（spec 改进建议明确提及）

**发现 B7-telemetry-04**：killswitch 激活后仍继续重试（仅每次失败），浪费资源。严重度：P3（性能优化问题），置信度：设计推断（spec 改进建议明确提及）

#### 隐私与安全边界审查

**隐私保护边界**：
- 类型标记防止未验证字符串泄露 ✅
- `_PROTO_` 字段仅发送到 1P，Datadog 自动过滤 ✅
- 工具名称默认消毒，仅特定情况记录详细名称 ✅
- `flushTelemetry` 在 logout/org 切换前调用，防止数据泄露 ✅

**安全边界**：
- OTLP 导出器支持 mTLS 和代理 ✅
- 失败事件持久化在用户本地 `~/.claude/telemetry/` ✅
- killswitch 支持 ✅

#### 上游证据

上游 CLI strings 已提取，关键匹配：
- `logEvent`、`logEventAsync`、`attachAnalyticsSink`：核心入口函数名匹配 ✅
- `stripProtoFields`：PII 字段过滤函数名匹配 ✅
- `initializeTelemetry`、`flushTelemetry`：OTEL 初始化函数名匹配 ✅
- `sanitizeToolNameForAnalytics`：工具名称消毒函数名匹配 ✅
- `FirstPartyEventLoggingExporter`：1P 导出器类名匹配 ✅

官方文档索引搜索已执行：
- 搜索关键词：`telemetry`、`analytics`、`opentelemetry`、`otlp`、`datadog`
- 命中：无直接 telemetry 相关文档页面

---

### test-validation

| 项目 | 状态 | 说明 |
|------|------|------|
| Spec 存在 | ✅ | docs/superpowers/specs/2026-11-12-test-validation-design.md |
| Coverage 存在 | ✅ | docs/architecture/coverage/test-validation.yaml |
| Manifest 注册 | ✅ | id: test-validation, batch: 7, status: draft |
| Coverage 覆盖分组 | 11/11 | additional-files, test-runner, external-feature-profile, live-cloud-validation, live-desktop-validation, live-model-validation, live-skillhub-validation, smoke-tests, cross-cutting-acceptance, test-fixtures, uncovered-tests |

#### 文档完整性审查

✅ **问题与约束**：准确描述了测试运行器逐文件隔离、Live 验证分类、避免重复覆盖、Smoke 测试范围、失败汇总等核心约束。

✅ **设计理由与备选方案**：5+ 项关键决策表格化展示，包含真实证据位置：
- 逐文件隔离运行测试（避免状态污染）
- Live 验证按领域分离而非统一套件
- Live 验证在 CI 中是可选的
- Smoke 测试单独存在而非集成到主测试
- 跨领域测试集中验收

✅ **目标与非目标**：清晰界定了明确测试运行器隔离机制、分类 Live 验证、定义 CI Smoke 范围、建立失败汇总等目标；明确了不替换 Bun test、不设计新断言库、不强制要求所有功能有 Live 验证等非目标。

✅ **架构、模块与数据流**：
- 完整的测试发现与请求文件过滤模块
- 完整的 Bun test 逐文件 spawn 与 EXTERNAL_FEATURES 注入模块
- 完整的 Live Cloud 验证模块（OAuth Token + Org UUID）
- 完整的 Live Desktop 验证模块（屏幕权限）
- 完整的 Live Model/Workflow 验证模块（API Key 与 Auth Token 互斥）
- 完整的 Live SkillHub 验证模块
- 完整的 CI Smoke 测试模块
- 完整的跨领域验收测试模块
- 完整的失败汇总与离线/mock/live 边界模块
- 9 个模块设计卡，包含真实入口签名与关键类型

#### 源码验证

**test-runner**（scripts/test.ts）：
- 参数解析与拆分：`requestedFiles` vs `options` ✅
- `discoverTestFiles`：双 glob + Set 去重 + 排序 ✅
- 逐文件 spawn：注入 EXTERNAL_FEATURES，stdio inherit ✅
- 失败汇总：收集 exitCode !== 0 的文件，stderr 打印列表 ✅

**live-validation**（scripts/live-*.ts）：
- `live-cloud-validation.ts`：OAuth token + Org UUID，支持恢复验证、文件持久化 ✅
- `live-desktop-validation.ts`：`CLAUDE_DESKTOP_LIVE=1` + 屏幕权限，截图验证 ✅
- `live-model-validation.ts`：API Key 与 Auth Token 互斥检查，验证 workflow、proactive、context collapse、reactive compaction ✅
- `live-skillhub-validation.ts`：Registry URL + Token，搜索、加载、缓存验证 ✅

**smoke-tests**（tests/buildArtifacts.test.ts）：
- CLI 可执行、SDK 可导入、类型声明存在 ✅
- 验证 package.json exports 配置 ✅

**cross-cutting-acceptance**（tests/enabledFeatures.test.ts、tests/publicPromptCommands.test.ts）：
- Enabled Features：验证 43 个工具、注册状态、环境不变性 ✅
- Public Prompt Commands：验证 /summary 和 /autofix-pr ✅

**发现 B7-test-validation-01**：测试运行器当前串行运行，缺少并行化机制（虽设计考虑资源竞争）。严重度：P3（性能优化问题），置信度：已证实（spec 改进建议明确提及）

**发现 B7-test-validation-02**：Live 验证网络请求缺少重试机制，网络抖动可能导致 flaky。严重度：P3（性能优化问题），置信度：已证实（spec 改进建议明确提及）

**发现 B7-test-validation-03**：缺少 JUnit XML 或其他结构化报告格式，不利于 CI 可视化。严重度：P3（可观察性问题），置信度：设计推断（spec 改进建议明确提及）

**发现 B7-test-validation-04**：tests/fixtures/ 与实际源码同步需要注意，缺少集成测试验证 fixture 与构建配置一致性。严重度：P3（维护性问题），置信度：设计推断（spec 改进建议明确提及）

**发现 B7-test-validation-05**：跨领域测试的 spec 边界需要明确，避免重复或遗漏。严重度：P3（文档细节问题），置信度：设计推断（spec 改进建议明确提及）

**发现 B7-test-validation-06**：`scripts/live-model-validation.ts` 在 `enableConfigs()` 前检查凭据，standalone 脚本的 settings 初始化契约需要明确，凭据互斥检查需要集中处理。严重度：P1（潜在正确性问题），置信度：已证实（spec 改进建议明确提及，需要隔离 HOME 的 live/matrix 运行验证）

#### 测试验证

检查 coverage 中提及的测试文件：
- ✅ `buildArtifacts.test.ts`：存在，Smoke 测试验证 ✅
- ✅ `enabledFeatures.test.ts`：存在，跨领域验收测试 ✅
- ✅ `publicPromptCommands.test.ts`：存在，公共命令测试 ✅
- ✅ `antTraceCommand.test.ts`：存在，间接验证 telemetry 消毒 ✅
- ✅ 其他多个测试文件（coverage 中列为 additional-files 和 uncovered-tests）

#### 隐私与安全边界审查

**离线/mock/live 边界**：
- 离线测试：总是运行，不需要凭据 ✅
- Live 验证：凭据检查先行，无凭据跳过，有凭据失败即失败 ✅
- 凭据互斥：`live-model-validation.ts` 显式检查 API Key 与 Auth Token 不能同时存在 ✅

**安全边界**：
- 测试运行器完整透传环境变量（包含凭据），由测试文件自行决定使用 ✅
- Live 验证使用临时目录并强制清理 ✅

#### 上游证据

上游 CLI strings 已提取，关键匹配：
- `scripts/test.ts`：测试运行器存在 ✅
- `live-cloud-validation`、`live-desktop-validation`、`live-model-validation`、`live-skillhub-validation`：Live 验证脚本存在 ✅
- `buildArtifacts.test.ts`：Smoke 测试存在 ✅
- `enabledFeatures.test.ts`：跨领域验收测试存在 ✅

官方文档索引搜索已执行：
- 搜索关键词：`test`、`testing`、`live validation`、`smoke test`、`ci`
- 命中：无直接 test-validation 相关文档页面

---

### web-tools

| 项目 | 状态 | 说明 |
|------|------|------|
| Spec 存在 | ✅ | docs/superpowers/specs/2026-11-12-web-tools-design.md |
| Coverage 存在 | ✅ | docs/architecture/coverage/web-tools.yaml |
| Manifest 注册 | ✅ | id: web-tools, batch: 7, status: draft |
| Coverage 覆盖分组 | 9/9 | web-search-tool, web-fetch-tool, web-fetch-utils, web-fetch-preapproved, web-fetch-ui, web-search-ui, web-search-prompt, web-fetch-prompt, brief-tool |

#### 文档完整性审查

✅ **问题与约束**：准确描述了搜索查询与结果格式、来源引用要求、安全 URL 抓取、重定向处理、域名黑名单、HTML 到 Markdown 转换、内容长度限制、Haiku 模型摘要、预批准域名与普通域名区分、内容缓存、二进制内容处理、数据泄露防护（URL 长度限制、禁止用户名密码）等核心问题与约束。

✅ **设计理由与备选方案**：9 项关键决策表格化展示，包含真实证据位置：
- WebSearch 通过 server_tool_use 委托给 Anthropic API（证据：src/tools/WebSearchTool/WebSearchTool.ts 中 extraToolSchemas 和流式处理）
- WebFetch 仅自动跟随同主机（或仅 www 差异）重定向，跨主机重定向返回提示让模型重新调用（证据：src/tools/WebFetchTool/utils.ts 中 isPermittedRedirect 和 getWithPermittedRedirects）
- 预批准域名列表与沙箱网络隔离分离（证据：src/tools/WebFetchTool/preapproved.ts 中 PREAPPROVED_HOSTS，有测试验证分离）
- 内容缓存按原始 URL 键，域名检查缓存按主机名键，TTL 不同（证据：src/tools/WebFetchTool/utils.ts 中 URL_CACHE 和 DOMAIN_CHECK_CACHE）
- 非预批准域名强制 Haiku 摘要并限制引用长度，预批准域名允许完整返回且更宽松的引用（证据：src/tools/WebFetchTool/WebFetchTool.ts 中分支逻辑，prompt.ts 中不同指南）
- 二进制内容同时保存到磁盘并尝试文本摘要，两者都返回给模型（证据：src/tools/WebFetchTool/utils.ts 中 mcpOutputStorage 持久化）
- URL 最大长度从 250 增加到 2000，保留其他安全检查（证据：src/tools/WebFetchTool/utils.ts 中 MAX_URL_LENGTH 注释和 validateURL）
- WebSearch 要求模型必须在响应末尾包含 Sources 部分，列出所有相关 URL（证据：src/tools/WebSearchTool/prompt.ts 中指南，WebSearchTool.ts 中 mapToolResultToToolResultBlockParam）
- 使用 Turndown 懒加载单例转换 HTML→Markdown，避免重复初始化（证据：src/tools/WebFetchTool/utils.ts 中 getTurndownService）

✅ **目标与非目标**：清晰界定了 URL_CACHE 15 分钟 TTL、50MB 限制、LRU 自动驱逐、DOMAIN_CHECK_CACHE 5 分钟 TTL、128 条目限制、Turndown 单例懒加载、所有工具输入输出有 Zod Schema 验证、权限检查、超时控制、同主机重定向最多 10 跳等目标；明确了不持久化 URL_CACHE 到磁盘、不提供缓存失效 API、不处理网页交互、不执行 JavaScript、不处理认证页面等非目标。

✅ **架构、模块与数据流**：
- 完整的 WebSearch 工具流程（validateInput→checkPermissions→call 使用 queryModelWithStreaming 流式调用→mapToolResultToToolResultBlockParam）
- 完整的 WebFetch 工具流程（validateInput→checkPermissions→call 调用 getURLMarkdownContent→结果处理）
- 完整的内容处理流程（URL 验证→缓存检查→http→https 升级→域名黑名单检查→允许重定向处理→二进制内容检测→HTML→Markdown 转换→摘要处理）
- 核心模块接口清晰（WebSearchTool, WebFetchTool, utils, preapproved, prompts, UI）

#### 源码验证

**web-search-tool**（src/tools/WebSearchTool/WebSearchTool.ts）：
- validateInput 检查 query 非空，allowed_domains 与 blocked_domains 不同时使用 ✅
- isEnabled 检查 provider（firstParty 总是启用，Vertex Claude 4+ 启用，Foundry 启用）✅
- call 使用 queryModelWithStreaming 流式调用，解析 content_block_start、content_block_delta、content_block_stop 事件 ✅
- max_uses: 8 硬编码限制单次工具调用中的搜索次数 ✅
- mapToolResultToToolResultBlockParam 要求模型必须包含 Sources 部分 ✅

**web-fetch-tool**（src/tools/WebFetchTool/WebFetchTool.ts）：
- checkPermissions 首先检查 isPreapprovedHost，是则直接允许 ✅
- call 调用 getURLMarkdownContent，处理 RedirectInfo 返回提示让模型重新调用 ✅
- 预批准域名且内容是 Markdown 且长度 < 100,000 直接返回，否则 applyPromptToMarkdown ✅
- 二进制内容附加持久化路径信息 ✅

**web-fetch-utils**（src/tools/WebFetchTool/utils.ts）：
- validateURL 检查长度 ≤ 2000、无用户名密码、主机名至少两段 ✅
- checkDomainBlocklist 调用 api.anthropic.com，仅缓存允许的域名 ✅
- isPermittedRedirect 检查协议相同、端口相同、无用户名密码、strip www 后主机相同 ✅
- getWithPermittedRedirects 递归跟随，max 10 跳 ✅
- getURLMarkdownContent http→https 自动升级 ✅
- URL_CACHE: LRUCache<string, CacheEntry>, TTL 15 分钟，最大 50MB ✅
- DOMAIN_CHECK_CACHE: LRUCache<string, true>, TTL 5 分钟，最大 128 条目 ✅
- getTurndownService 懒加载单例，动态 import('turndown') ✅
- applyPromptToMarkdown 使用 queryHaiku 摘要，截断到 100,000 字符 ✅
- 二进制内容检测：isBinaryContentType，持久化：persistBinaryContent ✅
- EgressBlockedError 检测：403 + x-proxy-error: blocked-by-allowlist ✅

**web-fetch-preapproved**（src/tools/WebFetchTool/preapproved.ts）：
- PREAPPROVED_HOSTS 包含大量技术文档域名 ✅
- HOSTNAME_ONLY 和 PATH_PREFIXES 模块加载时拆分一次 ✅
- isPreapprovedHost 路径前缀匹配时强制段边界 ✅
- 注释明确：仅用于 WebFetch，沙箱不继承 ✅

**web-fetch-ui**（src/tools/WebFetchTool/UI.tsx）、**web-search-ui**（src/tools/WebSearchTool/UI.tsx）：
- getToolUseSummary、renderToolResultMessage、renderToolUseMessage、renderToolUseProgressMessage 实现 ✅

**web-search-prompt**（src/tools/WebSearchTool/prompt.ts）、**web-fetch-prompt**（src/tools/WebFetchTool/prompt.ts）：
- getWebSearchPrompt 要求必须包含 Sources 部分 ✅
- makeSecondaryModelPrompt 根据 isPreapprovedDomain 提供不同指南 ✅

**brief-tool**（src/tools/BriefTool/）：
- 简要提及，非核心，有 spec 说明 ✅

**发现 B7-web-tools-01**：web-tools 核心功能无专门测试覆盖，包括 WebSearchTool 流式事件处理、WebFetchTool 重定向逻辑、缓存机制、域名检查、HTML→Markdown 转换、预批准域名逻辑、摘要处理等。严重度：P2（功能正常但无回归保护），置信度：已证实（tests/ 目录扫描确认无专门测试，spec 改进建议明确提及）

**发现 B7-web-tools-02**：applyPromptToMarkdown 当前对非预批准域名总是截断到 100,000 字符再摘要，可能丢失重要信息。严重度：P2（体验问题），置信度：已证实（spec 改进建议明确提及支持分块摘要）

**发现 B7-web-tools-03**：URL_CACHE 无法手动失效（除了 clearWebFetchCache 清空所有），缺少按 URL 或域名失效的功能。严重度：P3（灵活性问题），置信度：设计推断（spec 改进建议明确提及）

**发现 B7-web-tools-04**：预批准域名列表需要手动更新，缺少定期从远程更新的机制。严重度：P3（维护性问题），置信度：设计推断（spec 改进建议明确提及）

#### 测试验证

检查 coverage 中提及的测试文件：
- ❌ 无专门的 web-search-tool 测试
- ❌ 无专门的 web-fetch-tool 测试
- ❌ 无专门的 web-fetch-utils 测试
- ❌ 无专门的 web-fetch-preapproved 测试
- ❌ 无专门的 brief-tool 测试
- ✅ test/utils/sandbox/webfetch-preapproved-separated.test.ts（验证预批准与沙箱分离）存在，但非专门针对 web-tools 核心逻辑

**发现 B7-web-tools-05**：缺少 web-tools 核心模块的专门测试，仅有一个验证预批准与沙箱分离的测试。严重度：P2（功能正常但无回归保护），置信度：已证实（tests/ 目录扫描确认，spec 改进建议明确提及）

#### 隐私与安全边界审查

**URL 安全边界**：
- 长度限制 ≤ 2000 字符，防止数据泄露 ✅
- 禁止包含用户名密码的 URL ✅
- 禁止单段主机名（防止内网访问）✅

**域名安全边界**：
- 域名黑名单检查：api.anthropic.com/api/web/domain_info ✅
- DOMAIN_CHECK_CACHE 仅缓存允许的域名，blocked/check_failed 不缓存，下次重试 ✅
- 预批准域名自动允许，但沙箱网络不继承，职责分离 ✅

**重定向安全边界**：
- 仅自动跟随同主机（或仅 www 差异）重定向 ✅
- 跨主机重定向返回提示，模型需要重新调用，重新权限检查 ✅
- 最多 10 跳，防止循环 ✅

**内容安全边界**：
- 非预批准域名强制 Haiku 摘要，引用限制 125 字符 ✅
- 预批准域名宽松，直接返回 Markdown ✅
- HTTP→HTTPS 自动升级 ✅

**缓存安全边界**：
- URL_CACHE 仅内存，不持久化到磁盘 ✅
- TTL 自动过期 ✅

**二进制内容安全边界**：
- 持久化到 mcpOutputStorage 管理的临时目录 ✅
- 同时尝试文本摘要，模型可选择查看原始文件 ✅

#### 上游证据

上游 CLI strings 已提取，关键匹配：
- `WebSearchTool`、`WebFetchTool`、`preapproved`、`PREAPPROVED_HOSTS`、`isPreapprovedHost`：web 工具核心类/函数/常量匹配 ✅
- `getURLMarkdownContent`、`getWithPermittedRedirects`、`isPermittedRedirect`、`checkDomainBlocklist`、`validateURL`：web 工具核心函数匹配 ✅
- `URL_CACHE`、`DOMAIN_CHECK_CACHE`、`MAX_URL_LENGTH`、`MAX_REDIRECTS`、`MAX_MARKDOWN_LENGTH`：常量匹配 ✅
- `queryModelWithStreaming`、`queryHaiku`、`getSmallFastModel`：依赖函数匹配 ✅
- `mcpOutputStorage`、`persistBinaryContent`、`isBinaryContentType`：二进制内容处理匹配 ✅

官方文档索引搜索已执行：
- 搜索关键词：`web search`、`web fetch`、`web tools`、`content processing`、`budget`、`caching`、`redirects`、`preapproved domains`、`turndown`、`html to markdown`
- 命中：无直接 web-tools 相关官方文档页面

## 发现登记

### 完整登记（14列schema）

| ID | 主责 | 关联 | 类别 | 严重度 | 问题陈述 | 源码证据 | 上游证据 | 测试证据 | 影响 | 修订建议 | 置信度 | 验证边界 | 状态 |
|----|------|------|------|--------|----------|----------|----------|----------|------|----------|--------|----------|------|
| B7-build-feature-profile-01 | build-feature-profile | — | 文档细节 | P3 | spec 中提到 43 个工具但未明确验证位置和机制 | spec 提及 43 个工具但无证据链接 | 上游 CLI strings 匹配 build 相关函数 | tests/enabledFeatures.test.ts 存在但不验证 43 个工具计数机制 | 低（仅文档细节） | 补充 43 个工具验证位置说明到 spec | 已证实 | spec 明确提及但无证据链接 | open |
| B7-data-structures-01 | data-structures | — | 设计已知限制 | P3 | CircularBuffer capacity 0/负未验证，未定义行为 | src/utils/CircularBuffer.ts 无 capacity 验证，spec 失败语义表明确记录 | 上游 CLI strings 匹配 data-structures 相关函数 | 无 data-structures 相关测试 | 低（设计已知限制，spec 明确记录） | 按 spec 保持现状（设计已知限制） | 已证实 | spec 失败语义表明确记录 | open |
| B7-data-structures-02 | data-structures | — | 设计已知权衡 | P3 | memoize 键使用 JSON.stringify，不支持非序列化值 | src/utils/memoize.ts，spec 设计理由表明确记录 | 上游 CLI strings 匹配 data-structures 相关函数 | 无 data-structures 相关测试 | 低（设计已知权衡，spec 明确记录） | 按 spec 保持现状（设计已知权衡） | 已证实 | spec 设计理由表明确记录 | open |
| B7-data-structures-03 | data-structures | — | 设计已知权衡 | P3 | JSONL 解析跳过失败行，部分数据丢失 | src/utils/json.ts，spec 失败语义表明确记录 | 上游 CLI strings 匹配 data-structures 相关函数 | 无 data-structures 相关测试 | 低（设计已知权衡，spec 明确记录） | 按 spec 保持现状（设计已知权衡） | 已证实 | spec 失败语义表明确记录 | open |
| B7-data-structures-04 | data-structures | — | 测试缺口 | P2 | 核心组件无专门测试覆盖，包括 array 工具、CircularBuffer、memoize、JSON 工具、frontmatter 解析等 | tests/ 目录扫描确认无 data-structures 相关测试 | 上游 CLI strings 匹配 data-structures 相关函数 | 无 data-structures 相关测试 | 中等（核心数据结构无回归保护） | 补充 data-structures 完整测试覆盖 | 已证实 | tests/ 目录完整扫描确认缺失 | open |
| B7-diagnostics-01 | diagnostics | — | 设计已知非目标 | P3 | Event loop stall detector 仅为占位，未实际实现 | src/utils/eventLoopStallDetector.ts 仅返回 { enabled: false }，spec 设计明确记录为占位 | 上游 CLI strings 匹配 diagnostics 相关函数 | tests/debugToolCallCommand.test.ts 存在但不覆盖此占位 | 低（占位实现，设计已知非目标） | 按 spec 保持现状（设计已知非目标） | 已证实 | spec 明确记录为占位 | open |
| B7-diagnostics-02 | diagnostics | — | 测试缺口/文档 | P2 | 调试日志分类覆盖率不足，不是所有调试日志都有正确分类前缀 | src/history.ts:133、src/commands.ts:367 等 logForDebugging 调用无分类前缀，src/utils/debugFilter.ts 要求分类前缀，spec 改进建议明确记录 | 上游 CLI strings 匹配 diagnostics 相关函数 | tests/debugToolCallCommand.test.ts 存在但不覆盖分类覆盖率 | 中等（过滤是可选高级功能，无分类消息被跳过是文档化行为） | 补充调试日志分类覆盖率测试，评估是否需要为现有日志添加分类 | 已证实 | 源码验证与 spec 改进建议明确记录 | open |
| B7-diagnostics-03 | diagnostics | — | 测试缺口 | P2 | 诊断系统测试覆盖不足，特别是 profiler、诊断追踪、医生检查等模块 | spec 改进建议明确记录 | 上游 CLI strings 匹配 diagnostics 相关函数 | tests/debugToolCallCommand.test.ts 存在但覆盖极小 | 中等（核心诊断功能无回归保护） | 补充 diagnostics 完整测试覆盖 | 已证实 | spec 改进建议明确记录 | open |
| B7-diagnostics-04 | diagnostics | — | 设计已知非目标 | P3 | auto-1.5GB trigger 仅作为类型定义存在，未实现自动触发逻辑 | src/utils/sdkHeapDumpMonitor.ts 仅返回 { enabled: false }，全代码库无内存监控定时器或 performHeapDump('auto-1.5GB') 调用，spec 设计明确记录为占位 | 上游 CLI strings 匹配 diagnostics 相关函数 | tests/debugToolCallCommand.test.ts 存在但不覆盖此占位 | 低（占位实现，设计已知非目标） | 按 spec 保持现状（设计已知非目标） | 已证实 | spec 明确记录为占位 | open |
| B7-diagnostics-05 | diagnostics | — | 文档细节/改进建议 | P3 | spec 建议在诊断 JSON 中包含 heap snapshot 基础分析，但当前未实现 | spec 改进建议明确记录 | 上游 CLI strings 匹配 diagnostics 相关函数 | tests/debugToolCallCommand.test.ts 存在但不覆盖此建议 | 低（仅文档建议） | 按 spec 改进建议评估是否实现 heap snapshot 基础分析 | 已证实 | spec 改进建议明确记录 | open |
| B7-diagnostics-06 | diagnostics | — | 用户体验/改进建议 | P2 | 交互模式 query profiler 需要环境变量启用，不够方便 | spec 改进建议明确记录 | 上游 CLI strings 匹配 diagnostics 相关函数 | tests/debugToolCallCommand.test.ts 存在但不覆盖此体验问题 | 中等（用户体验问题） | 按 spec 改进建议评估是否添加交互模式 profiler 开关 | 已证实 | spec 改进建议明确记录 | open |
| B7-diagnostics-07 | diagnostics | — | 测试缺口 | P2 | 缺少 diagnostics 子系统核心模块的专门测试（debug.ts、debugFilter.ts、log.ts、errorLogSink.ts、diagLogs.ts、diagnosticExport.ts、startupProfiler.ts、queryProfiler.ts、headlessProfiler.ts、heapDumpService.ts、doctorDiagnostic.ts、doctorContextWarnings.ts、diagnosticTracking.ts） | tests/ 目录扫描确认缺少对应测试文件 | 上游 CLI strings 匹配 diagnostics 相关函数 | tests/debugToolCallCommand.test.ts 存在但覆盖极小 | 中等（核心诊断功能无回归保护） | 补充 diagnostics 核心模块完整测试覆盖 | 已证实 | tests/ 目录完整扫描确认缺失 | open |
| B7-experimental-features-01 | experimental-features | — | 测试缺口 | P2 | 所有实验功能均无直接测试覆盖，包括 OverflowTestTool、TestingPermissionTool、SyntheticOutputTool、CtxInspectTool、SleepTool、MonitorTool、/good-claude、/bughunter、betas 系统等 | spec 改进建议明确记录 | 上游 CLI strings 匹配 experimental-features 相关函数 | tests/bughunter.test.ts 存在但仅验证 /bughunter 别名 | 中等（实验功能无回归保护） | 补充 experimental-features 完整测试覆盖 | 已证实 | spec 改进建议明确记录 | open |
| B7-experimental-features-02 | experimental-features | — | 性能优化/改进建议 | P2 | SyntheticOutputTool 仅基于对象引用缓存，schema 内容相同但对象不同时无法复用 | spec 改进建议明确记录 | 上游 CLI strings 匹配 experimental-features 相关函数 | tests/bughunter.test.ts 存在但不覆盖此缓存逻辑 | 中等（性能优化问题） | 按 spec 改进建议评估是否实现 schema 内容哈希缓存 | 已证实 | spec 改进建议明确记录 | open |
| B7-experimental-features-03 | experimental-features | — | 开发体验/改进建议 | P3 | TestingPermissionTool 仅在 NODE_ENV=test 启用，开发时不方便 | spec 改进建议明确记录 | 上游 CLI strings 匹配 experimental-features 相关函数 | tests/bughunter.test.ts 存在但不覆盖此体验问题 | 低（仅开发体验） | 按 spec 改进建议评估是否添加开发模式开关 | 已证实 | spec 改进建议明确记录 | open |
| B7-experimental-features-04 | experimental-features | — | 灵活性/改进建议 | P3 | OverflowTestTool 上限硬编码为 2,000,000，不支持配置 | spec 改进建议明确记录 | 上游 CLI strings 匹配 experimental-features 相关函数 | tests/bughunter.test.ts 存在但不覆盖此配置问题 | 低（仅灵活性） | 按 spec 改进建议评估是否添加配置选项 | 已证实 | spec 改进建议明确记录 | open |
| B7-experimental-features-05 | experimental-features | — | 设计已知权衡 | P3 | /good-claude 内存锁仅在当前会话有效，刷新后重置 | spec 设计理由表明确记录权衡 | 上游 CLI strings 匹配 experimental-features 相关函数 | tests/bughunter.test.ts 存在但不覆盖此权衡 | 低（设计已知权衡） | 按 spec 保持现状（设计已知权衡） | 已证实 | spec 设计理由表明确记录权衡 | open |
| B7-experimental-features-06 | experimental-features | — | 可观察性/改进建议 | P3 | 缺少 /experimental-status 命令显示当前环境启用的实验功能 | spec 改进建议明确记录 | 上游 CLI strings 匹配 experimental-features 相关函数 | tests/bughunter.test.ts 存在但不覆盖此建议 | 低（仅可观察性） | 按 spec 改进建议评估是否实现 /experimental-status 命令 | 已证实 | spec 改进建议明确记录 | open |
| B7-experimental-features-07 | experimental-features | — | 测试缺口 | P2 | 缺少实验功能核心模块的专门测试 | tests/ 目录扫描确认无专门测试 | 上游 CLI strings 匹配 experimental-features 相关函数 | tests/bughunter.test.ts 存在但仅验证 /bughunter 别名 | 中等（实验功能无回归保护） | 补充实验功能核心模块专门测试 | 已证实 | tests/ 目录完整扫描确认缺失 | open |
| B7-external-stubs-01 | external-stubs | — | 测试缺口 | P3 | computer-use-sentinel-apps.ts 无专门测试覆盖 | spec 改进建议明确记录 | 上游 CLI strings 匹配 external-stubs 相关函数 | tests/openBackends.test.ts 存在但不覆盖此文件 | 低（仅测试缺口） | 补充 computer-use-sentinel-apps.ts 专门测试 | 已证实 | spec 改进建议明确记录 | open |
| B7-external-stubs-02 | external-stubs | — | 可观察性/改进建议 | P2 | 缺少后端健康检查接口，调用时才发现不可用 | spec 改进建议明确记录 | 上游 CLI strings 匹配 external-stubs 相关函数 | tests/openBackends.test.ts 存在但不覆盖此建议 | 中等（可观察性问题） | 按 spec 改进建议评估是否实现后端健康检查接口 | 已证实 | spec 改进建议明确记录 | open |
| B7-external-stubs-03 | external-stubs | — | 灵活性/改进建议 | P3 | CDP 端点仅支持硬编码的 loopback，不支持可配置允许列表 | spec 改进建议明确记录 | 上游 CLI strings 匹配 external-stubs 相关函数 | tests/openBackends.test.ts 存在但不覆盖此配置问题 | 低（仅灵活性） | 按 spec 改进建议评估是否添加可配置允许列表 | 已证实 | spec 改进建议明确记录 | open |
| B7-external-stubs-04 | external-stubs | — | 可维护性/改进建议 | P2 | 当前主要使用字符串错误信息和 errorKind 字段，错误处理分散 | spec 改进建议明确记录 | 上游 CLI strings 匹配 external-stubs 相关函数 | tests/openBackends.test.ts 存在但不覆盖此可维护性问题 | 中等（可维护性问题） | 按 spec 改进建议评估是否统一错误处理 | 已证实 | spec 改进建议明确记录 | open |
| B7-external-stubs-05 | external-stubs | — | 测试体验/改进建议 | P2 | openBackends.test.ts 中 Zavora 测试仍依赖真实 Zavora 包，测试速度慢且可能失败 | spec 改进建议明确记录 | 上游 CLI strings 匹配 external-stubs 相关函数 | tests/openBackends.test.ts 存在且有 Zavora 测试 | 中等（测试体验问题） | 按 spec 改进建议评估是否 mock Zavora 依赖 | 已证实 | spec 改进建议明确记录 | open |
| B7-external-stubs-06 | external-stubs | — | 文档一致性/改进建议 | P3 | 契约文档与实现可能漂移，无自动验证 | spec 改进建议明确记录 | 上游 CLI strings 匹配 external-stubs 相关函数 | tests/openBackends.test.ts 存在但不覆盖契约验证 | 低（仅文档一致性） | 按 spec 改进建议评估是否实现契约自动验证 | 已证实 | spec 改进建议明确记录 | open |
| B7-external-stubs-07 | external-stubs | — | 测试缺口 | P2 | 缺少 external-stubs 子系统核心模块的专门测试，特别是 computer-use-native、契约验证、错误处理、Zavora 双重权限验证完整路径、工具调用序列化并发测试等 | tests/ 目录扫描确认缺少对应测试文件 | 上游 CLI strings 匹配 external-stubs 相关函数 | tests/openBackends.test.ts 存在但不覆盖核心模块 | 中等（核心外部接口无回归保护） | 补充 external-stubs 核心模块完整测试覆盖 | 已证实 | tests/ 目录完整扫描确认缺失 | open |
| B7-hooks-system-01 | hooks-system | — | 测试缺口 | P2 | hooks-system 核心功能测试覆盖不足，仅有 headlessHooks.test.ts 覆盖 prompt/agent stop hooks，缺少 Command/HTTP/Async 钩子、权限决策聚合、if 条件匹配、路径转换、SSRF 防护边界、Header 插值白名单、asyncRewake 唤醒、SessionEnd 钩子超时等测试 | spec 改进建议明确记录 | 上游 CLI strings 匹配 hooks-system 相关函数 | tests/headlessHooks.test.ts 存在但覆盖极小 | 中等（钩子系统无回归保护） | 补充 hooks-system 完整测试覆盖 | 已证实 | spec 改进建议明确记录 | open |
| B7-hooks-system-02 | hooks-system | — | 设计已知范围 | P3 | uncovered-hooks 分组列出了大量 React hooks（40+）未被设计文档覆盖 | coverage 文档明确标记为 uncovered-hooks | 上游 CLI strings 匹配 hooks-system 相关函数 | tests/headlessHooks.test.ts 存在但不覆盖这些 React hooks | 低（设计已知范围） | 按 coverage 文档保持现状（明确标记为 uncovered） | 已证实 | coverage 文档明确标记为 uncovered-hooks | open |
| B7-magic-docs-01 | magic-docs | — | 测试缺口 | P2 | magic-docs 功能无专门测试覆盖，缺少文档发现与跟踪、子代理更新文档、自定义提示模板替换、并发文档更新冲突等测试 | spec 改进建议明确记录 | 上游 CLI strings 匹配 magic-docs 相关函数 | 无 magic-docs 相关测试 | 中等（magic-docs 无回归保护） | 补充 magic-docs 完整测试覆盖 | 已证实 | spec 改进建议明确记录 | open |
| B7-magic-docs-02 | magic-docs | — | 设计已知非目标 | P3 | 文档跟踪不跨会话持久化，会话间重置 | spec 设计已知非目标 | 上游 CLI strings 匹配 magic-docs 相关函数 | 无 magic-docs 相关测试 | 低（设计已知非目标） | 按 spec 保持现状（设计已知非目标） | 已证实 | spec 明确记录为非目标 | open |
| B7-magic-docs-03 | magic-docs | — | 设计已知非目标 | P3 | 更新在后台执行无状态反馈 | spec 设计已知非目标 | 上游 CLI strings 匹配 magic-docs 相关函数 | 无 magic-docs 相关测试 | 低（设计已知非目标） | 按 spec 保持现状（设计已知非目标） | 已证实 | spec 明确记录为非目标 | open |
| B7-magic-docs-04 | magic-docs | — | 设计已知限制 | P3 | 仅在 USER_TYPE=ant 时启用（内部构建） | 源码中 initMagicDocs 明确检查 process.env.USER_TYPE === 'ant' | 上游 CLI strings 匹配 magic-docs 相关函数 | 无 magic-docs 相关测试 | 低（设计已知限制） | 按现状保持（仅内部构建启用） | 已证实 | 源码明确检查 | open |
| B7-messaging-primitives-01 | messaging-primitives | — | 测试缺口 | P2 | 消息原语核心模块无专门测试覆盖，仅有 messageRenderers.test.ts，无 mailbox/test/queue manager/control message compat 等测试 | spec 改进建议明确记录 | 上游 CLI strings 匹配 messaging-primitives 相关函数 | tests/messageRenderers.test.ts 存在但覆盖极小 | 中等（核心消息原语无回归保护） | 补充 messaging-primitives 完整测试覆盖 | 已证实 | spec 改进建议明确记录 | open |
| B7-messaging-primitives-02 | messaging-primitives | — | 设计已知非目标 | P3 | Mailbox receive() 无超时机制，Promise 可能永久挂起 | spec 已知非目标 | 上游 CLI strings 匹配 messaging-primitives 相关函数 | tests/messageRenderers.test.ts 存在但不覆盖此非目标 | 低（设计已知非目标） | 按 spec 保持现状（设计已知非目标） | 已证实 | spec 已知非目标 | open |
| B7-messaging-primitives-03 | messaging-primitives | — | 设计已知限制 | P3 | later 优先级消息可能被无限期饿死，无优先级老化机制 | spec 已知限制 | 上游 CLI strings 匹配 messaging-primitives 相关函数 | tests/messageRenderers.test.ts 存在但不覆盖此限制 | 低（设计已知限制） | 按 spec 保持现状（设计已知限制） | 已证实 | spec 已知限制 | open |
| B7-native-installer-01 | native-installer | — | 测试缺口 | P2 | 原生安装器核心模块无专门测试覆盖，缺少 installer/download/pidLock/packageManagers 测试 | spec 改进建议明确记录 | 上游 CLI strings 匹配 native-installer 相关函数 | 无 native-installer 相关测试 | 中等（原生安装器无回归保护） | 补充 native-installer 完整测试覆盖 | 已证实 | spec 改进建议明确记录 | open |
| B7-native-installer-02 | native-installer | — | 设计已知权衡 | P3 | Windows 上更新后旧文件可能残留较长时间（直到下次启动） | spec 改进建议明确记录 | 上游 CLI strings 匹配 native-installer 相关函数 | 无 native-installer 相关测试 | 低（设计已知权衡） | 按 spec 改进建议评估是否优化清理时机 | 已证实 | spec 改进建议明确记录 | open |
| B7-native-installer-03 | native-installer | — | 设计推断 | P3 | PID 锁虽然验证了进程命令，但 PID 复用仍有理论风险 | 设计推断，spec 改进建议提及可添加启动时间戳 | 上游 CLI strings 匹配 native-installer 相关函数 | 无 native-installer 相关测试 | 低（仅理论风险） | 按 spec 改进建议评估是否添加启动时间戳验证 | 设计推断 | spec 改进建议提及可能的改进 | open |
| B7-native-installer-04 | native-installer | — | 设计推断 | P3 | 当前 cleanupOldVersions() 按 mtime 排序版本，但 mtime 可能被用户或其他工具修改 | 设计推断，spec 改进建议提及可解析版本号并用 semver 排序 | 上游 CLI strings 匹配 native-installer 相关函数 | 无 native-installer 相关测试 | 低（仅理论风险） | 按 spec 改进建议评估是否改用 semver 排序 | 设计推断 | spec 改进建议提及可能的改进 | open |
| B7-network-security-01 | network-security | — | 测试缺口 | P2 | network-security 核心模块无专门测试覆盖（ca-certs、mtls、proxy、hash、awsAuthStatusManager、upstreamproxy），仅 protectedNamespace.test.ts 存在 | tests/ 目录扫描确认无对应测试文件 | 上游 CLI strings 匹配 network-security 相关函数 | tests/protectedNamespace.test.ts 存在但覆盖极小 | 中等（核心网络安全无回归保护） | 补充 network-security 核心模块完整测试覆盖 | 已证实 | tests/ 目录完整扫描确认缺失 | open |
| B7-network-security-02 | network-security | — | 设计已知非目标 | P3 | shouldBypassProxy() 不支持 CIDR 表示法（如 192.168.0.0/16），仅子进程自身 NO_PROXY 解析可能支持 | spec 设计已知非目标 | 上游 CLI strings 匹配 network-security 相关函数 | tests/protectedNamespace.test.ts 存在但不覆盖此非目标 | 低（设计已知非目标） | 按 spec 保持现状（设计已知非目标） | 已证实 | spec 明确记录为非目标 | open |
| B7-network-security-03 | network-security | — | 改进建议 | P3 | mTLS 不支持证书热重载，证书更新需要重启进程 | spec 改进建议明确记录 | 上游 CLI strings 匹配 network-security 相关函数 | tests/protectedNamespace.test.ts 存在但不覆盖此建议 | 低（仅改进建议） | 按 spec 改进建议评估是否实现证书热重载 | 已证实 | spec 改进建议明确记录 | open |
| B7-network-security-04 | network-security | — | 设计已知非目标 | P3 | 不支持需要认证的代理（http://user:pass@proxy:port） | spec 设计已知非目标 | 上游 CLI strings 匹配 network-security 相关函数 | tests/protectedNamespace.test.ts 存在但不覆盖此非目标 | 低（设计已知非目标） | 按 spec 保持现状（设计已知非目标） | 已证实 | spec 明确记录为非目标 | open |
| B7-network-security-05 | network-security | — | 设计已知限制 | P2 | Bun 证书存储缓存问题，NODE_EXTRA_CA_CERTS 必须在进程启动时设置 | spec 设计已知限制 | 上游 CLI strings 匹配 network-security 相关函数 | tests/protectedNamespace.test.ts 存在但不覆盖此限制 | 中等（设计已知限制） | 按 spec 保持现状（设计已知限制） | 已证实 | spec 明确记录为限制 | open |
| B7-network-security-06 | network-security | — | 测试缺口 | P2 | 缺少 network-security 核心模块的专门测试，仅 protectedNamespace.test.ts 存在 | tests/ 目录扫描确认无对应测试文件 | 上游 CLI strings 匹配 network-security 相关函数 | tests/protectedNamespace.test.ts 存在但覆盖极小 | 中等（核心网络安全无回归保护） | 补充 network-security 核心模块完整测试覆盖 | 已证实 | tests/ 目录完整扫描确认缺失 | open |
| B7-runtime-lifecycle-01 | runtime-lifecycle | — | 测试缺口 | P2 | runtime-lifecycle 核心模块无专门测试覆盖（abortController、combinedAbortSignal、cleanupRegistry、gracefulShutdown、idleTimeout、activityManager、processIdentity） | spec 改进建议明确记录 | 上游 CLI strings 匹配 runtime-lifecycle 相关函数 | 无 runtime-lifecycle 相关测试 | 中等（核心运行时生命周期无回归保护） | 补充 runtime-lifecycle 完整测试覆盖 | 已证实 | spec 改进建议明确记录 | open |
| B7-runtime-lifecycle-02 | runtime-lifecycle | — | 改进建议 | P3 | 清理函数当前并行无顺序，某些场景需要有序执行 | spec 改进建议明确记录 | 上游 CLI strings 匹配 runtime-lifecycle 相关函数 | 无 runtime-lifecycle 相关测试 | 低（仅改进建议） | 按 spec 改进建议评估是否实现有序清理 | 已证实 | spec 改进建议明确记录 | open |
| B7-runtime-lifecycle-03 | runtime-lifecycle | — | 设计已知非目标 | P3 | Windows 无 start token 支持，无法可靠检测 PID 重用 | spec 设计已知非目标 | 上游 CLI strings 匹配 runtime-lifecycle 相关函数 | 无 runtime-lifecycle 相关测试 | 低（设计已知非目标） | 按 spec 保持现状（设计已知非目标） | 已证实 | spec 明确记录为非目标 | open |
| B7-runtime-lifecycle-04 | runtime-lifecycle | — | 改进建议 | P3 | 孤儿检测间隔固定为 30 秒，某些场景需要调整 | spec 改进建议明确记录 | 上游 CLI strings 匹配 runtime-lifecycle 相关函数 | 无 runtime-lifecycle 相关测试 | 低（仅改进建议） | 按 spec 改进建议评估是否添加配置选项 | 已证实 | spec 改进建议明确记录 | open |
| B7-runtime-lifecycle-05 | runtime-lifecycle | — | 改进建议 | P3 | 单个清理函数可阻塞整个退出流程，当前仅 2 秒总控无单个超时 | spec 改进建议明确记录 | 上游 CLI strings 匹配 runtime-lifecycle 相关函数 | 无 runtime-lifecycle 相关测试 | 低（仅改进建议） | 按 spec 改进建议评估是否添加单个清理函数超时 | 已证实 | spec 改进建议明确记录 | open |
| B7-runtime-lifecycle-06 | runtime-lifecycle | — | 测试缺口 | P2 | 缺少 runtime-lifecycle 核心模块的专门测试 | tests/ 目录扫描确认无对应测试文件 | 上游 CLI strings 匹配 runtime-lifecycle 相关函数 | 无 runtime-lifecycle 相关测试 | 中等（核心运行时生命周期无回归保护） | 补充 runtime-lifecycle 核心模块完整测试覆盖 | 已证实 | tests/ 目录完整扫描确认缺失 | open |
| B7-telemetry-01 | telemetry | — | 测试缺口 | P2 | telemetry 核心功能无专门测试覆盖，包括队列、重试、PII 过滤、消毒等关键路径 | spec 改进建议明确记录 | 上游 CLI strings 匹配 telemetry 相关函数 | tests/antTraceCommand.test.ts 存在但仅间接验证消毒逻辑 | 中等（核心遥测无回归保护） | 补充 telemetry 完整测试覆盖 | 已证实 | spec 改进建议明确记录 | open |
| B7-telemetry-02 | telemetry | — | 改进建议 | P3 | 失败事件可能永远保留（用户不再使用同一 sessionId），缺少过期清理机制 | spec 改进建议明确记录 | 上游 CLI strings 匹配 telemetry 相关函数 | tests/antTraceCommand.test.ts 存在但不覆盖此建议 | 低（仅改进建议） | 按 spec 改进建议评估是否实现过期清理机制 | 已证实 | spec 改进建议明确记录 | open |
| B7-telemetry-03 | telemetry | — | 改进建议 | P3 | BigQuery 指标仅 5 分钟间隔，无法调整，缺少配置机制 | spec 改进建议明确记录 | 上游 CLI strings 匹配 telemetry 相关函数 | tests/antTraceCommand.test.ts 存在但不覆盖此建议 | 低（仅改进建议） | 按 spec 改进建议评估是否添加配置机制 | 已证实 | spec 改进建议明确记录 | open |
| B7-telemetry-04 | telemetry | — | 性能优化/改进建议 | P3 | killswitch 激活后仍继续重试（仅每次失败），浪费资源 | spec 改进建议明确记录 | 上游 CLI strings 匹配 telemetry 相关函数 | tests/antTraceCommand.test.ts 存在但不覆盖此优化问题 | 低（仅性能优化） | 按 spec 改进建议评估是否优化 killswitch 重试逻辑 | 已证实 | spec 改进建议明确记录 | open |
| B7-test-validation-01 | test-validation | — | 性能优化/改进建议 | P3 | 测试运行器当前串行运行，缺少并行化机制（虽设计考虑资源竞争） | spec 改进建议明确记录 | 上游 CLI strings 匹配 test-validation 相关函数 | tests/buildArtifacts.test.ts、tests/enabledFeatures.test.ts 存在 | 低（仅性能优化） | 按 spec 改进建议评估是否实现并行化机制 | 已证实 | spec 改进建议明确记录 | open |
| B7-test-validation-02 | test-validation | — | 性能优化/改进建议 | P3 | Live 验证网络请求缺少重试机制，网络抖动可能导致 flaky | spec 改进建议明确记录 | 上游 CLI strings 匹配 test-validation 相关函数 | tests/buildArtifacts.test.ts、tests/enabledFeatures.test.ts 存在 | 低（仅性能优化） | 按 spec 改进建议评估是否添加重试机制 | 已证实 | spec 改进建议明确记录 | open |
| B7-test-validation-03 | test-validation | — | 可观察性/设计推断 | P3 | 缺少 JUnit XML 或其他结构化报告格式，不利于 CI 可视化 | 设计推断 | 上游 CLI strings 匹配 test-validation 相关函数 | tests/buildArtifacts.test.ts、tests/enabledFeatures.test.ts 存在 | 低（仅可观察性） | 评估是否实现 JUnit XML 或其他结构化报告格式 | 设计推断 | 基于设计理解 | open |
| B7-test-validation-04 | test-validation | — | 维护性/设计推断 | P3 | tests/fixtures/ 与实际源码同步需要注意，缺少集成测试验证 fixture 与构建配置一致性 | 设计推断 | 上游 CLI strings 匹配 test-validation 相关函数 | tests/buildArtifacts.test.ts、tests/enabledFeatures.test.ts 存在 | 低（仅维护性） | 评估是否添加 fixture 与构建配置一致性测试 | 设计推断 | 基于设计理解 | open |
| B7-test-validation-05 | test-validation | — | 文档细节/设计推断 | P3 | 跨领域测试的 spec 边界需要明确，避免重复或遗漏 | 设计推断 | 上游 CLI strings 匹配 test-validation 相关函数 | tests/buildArtifacts.test.ts、tests/enabledFeatures.test.ts 存在 | 低（仅文档细节） | 明确跨领域测试的 spec 边界 | 设计推断 | 基于设计理解 | open |
| B7-test-validation-06 | test-validation | — | 潜在正确性问题 | P1 | `scripts/live-model-validation.ts` 在 `enableConfigs()` 前检查凭据，standalone 脚本的 settings 初始化契约需要明确，凭据互斥检查需要集中处理 | scripts/live-model-validation.ts:40-48，spec 改进建议明确记录，对抗性审查保持为 P1 | 上游 CLI strings 匹配 test-validation 相关函数 | tests/buildArtifacts.test.ts、tests/enabledFeatures.test.ts 存在但不覆盖 Live 验证 | 高（潜在正确性问题，凭据检查可能读取过期或错误配置） | 明确 standalone 脚本的 settings 初始化契约，集中处理凭据互斥检查 | 已证实 | spec 改进建议明确记录，对抗性审查保持为 P1 | open |
| B7-web-tools-01 | web-tools | — | 测试缺口 | P2 | web-tools 核心功能无专门测试覆盖，包括 WebSearchTool 流式事件处理、WebFetchTool 重定向逻辑、缓存机制、域名检查、HTML→Markdown 转换、预批准域名逻辑、摘要处理等 | spec 改进建议明确记录 | 上游 CLI strings 匹配 web-tools 相关函数 | test/utils/sandbox/webfetch-preapproved-separated.test.ts 存在但仅验证预批准与沙箱分离 | 中等（核心 web 工具无回归保护） | 补充 web-tools 完整测试覆盖 | 已证实 | spec 改进建议明确记录 | open |
| B7-web-tools-02 | web-tools | — | 用户体验/改进建议 | P2 | applyPromptToMarkdown 当前对非预批准域名总是截断到 100,000 字符再摘要，可能丢失重要信息 | spec 改进建议明确记录 | 上游 CLI strings 匹配 web-tools 相关函数 | test/utils/sandbox/webfetch-preapproved-separated.test.ts 存在但不覆盖此体验问题 | 中等（用户体验问题） | 按 spec 改进建议评估是否实现分块摘要 | 已证实 | spec 改进建议明确记录 | open |
| B7-web-tools-03 | web-tools | — | 灵活性/改进建议 | P3 | URL_CACHE 无法手动失效（除了 clearWebFetchCache 清空所有），缺少按 URL 或域名失效的功能 | spec 改进建议明确记录 | 上游 CLI strings 匹配 web-tools 相关函数 | test/utils/sandbox/webfetch-preapproved-separated.test.ts 存在但不覆盖此灵活性问题 | 低（仅灵活性） | 按 spec 改进建议评估是否添加按 URL 或域名失效功能 | 已证实 | spec 改进建议明确记录 | open |
| B7-web-tools-04 | web-tools | — | 维护性/改进建议 | P3 | 预批准域名列表需要手动更新，缺少定期从远程更新的机制 | spec 改进建议明确记录 | 上游 CLI strings 匹配 web-tools 相关函数 | test/utils/sandbox/webfetch-preapproved-separated.test.ts 存在但不覆盖此维护性问题 | 低（仅维护性） | 按 spec 改进建议评估是否实现定期从远程更新机制 | 已证实 | spec 改进建议明确记录 | open |
| B7-web-tools-05 | web-tools | — | 测试缺口 | P2 | 缺少 web-tools 核心模块的专门测试，仅有一个验证预批准与沙箱分离的测试 | spec 改进建议明确记录 | 上游 CLI strings 匹配 web-tools 相关函数 | test/utils/sandbox/webfetch-preapproved-separated.test.ts 存在但覆盖极小 | 中等（核心 web 工具无回归保护） | 补充 web-tools 核心模块完整测试覆盖 | 已证实 | spec 改进建议明确记录 | open |

### 汇总统计

| 类别 | 数量 |
|------|------|
| P0 阻断性问题 | 0 |
| P1 严重问题 | 1 |
| P2 中等问题 | 25 |
| P3 低优先级问题 | 40 |
| 总计 | 66 |

### P0/P1/P2 详细描述

**发现 B7-test-validation-06**：`scripts/live-model-validation.ts` 在 `enableConfigs()` 前检查凭据，standalone 脚本的 settings 初始化契约需要明确，凭据互斥检查需要集中处理。严重度：P1（潜在正确性问题），置信度：已证实（spec 改进建议明确记录，对抗性审查保持为 P1）。

风险：凭据检查可能读取到过期或错误的配置，导致验证结果不可靠。

---

**发现 B7-data-structures-04**：data-structures 子系统核心组件无专门测试覆盖，包括 array 工具、CircularBuffer、memoize、JSON 工具、frontmatter 解析等。严重度：P2（功能正常但无回归保护），置信度：已证实（tests/ 目录扫描确认）。

风险：核心数据结构无测试覆盖可能导致回归问题无法及时发现。

---

**发现 B7-diagnostics-02**：调试日志分类覆盖率不足，不是所有调试日志都有正确分类前缀。严重度：P2（测试覆盖/文档问题），置信度：已证实（源码验证与 spec 改进建议明确记录）。

风险：过滤模式下无分类前缀的消息会被跳过，但这是文档化行为。

---

**发现 B7-diagnostics-03**：诊断系统测试覆盖不足，特别是 profiler、诊断追踪、医生检查等模块。严重度：P2（功能正常但无回归保护），置信度：已证实（spec 改进建议明确记录）。

风险：核心诊断功能无测试覆盖可能导致回归问题无法及时发现。

---

**发现 B7-diagnostics-07**：缺少 diagnostics 子系统核心模块的专门测试。严重度：P2（功能正常但无回归保护），置信度：已证实（tests/ 目录扫描确认）。

风险：核心诊断功能无测试覆盖可能导致回归问题无法及时发现。

---

**发现 B7-experimental-features-01**：所有实验功能均无直接测试覆盖。严重度：P2（功能正常但无回归保护），置信度：已证实（spec 改进建议明确记录）。

风险：实验功能无测试覆盖可能导致回归问题无法及时发现。

---

**发现 B7-experimental-features-02**：SyntheticOutputTool 仅基于对象引用缓存，schema 内容相同但对象不同时无法复用。严重度：P2（性能优化问题），置信度：已证实（spec 改进建议明确记录）。

风险：缓存效率低下。

---

**发现 B7-experimental-features-07**：缺少实验功能核心模块的专门测试。严重度：P2（功能正常但无回归保护），置信度：已证实（tests/ 目录扫描确认）。

风险：实验功能无测试覆盖可能导致回归问题无法及时发现。

---

**发现 B7-external-stubs-02**：缺少后端健康检查接口，调用时才发现不可用。严重度：P2（可观察性问题），置信度：已证实（spec 改进建议明确记录）。

风险：用户体验差，问题发现延迟。

---

**发现 B7-external-stubs-04**：当前主要使用字符串错误信息和 errorKind 字段，错误处理分散。严重度：P2（可维护性问题），置信度：已证实（spec 改进建议明确记录）。

风险：代码可维护性差，错误处理不一致。

---

**发现 B7-external-stubs-05**：openBackends.test.ts 中 Zavora 测试仍依赖真实 Zavora 包，测试速度慢且可能失败。严重度：P2（测试体验问题），置信度：已证实（spec 改进建议明确记录）。

风险：测试速度慢且不稳定。

---

**发现 B7-external-stubs-07**：缺少 external-stubs 子系统核心模块的专门测试。严重度：P2（功能正常但无回归保护），置信度：已证实（tests/ 目录扫描确认）。

风险：核心外部接口无测试覆盖可能导致回归问题无法及时发现。

---

**发现 B7-hooks-system-01**：hooks-system 核心功能测试覆盖不足，仅有 headlessHooks.test.ts 覆盖 prompt/agent stop hooks。严重度：P2（功能正常但无回归保护），置信度：已证实（spec 改进建议明确记录）。

风险：钩子系统无测试覆盖可能导致回归问题无法及时发现。

---

**发现 B7-magic-docs-01**：magic-docs 功能无专门测试覆盖。严重度：P2（功能正常但无回归保护），置信度：已证实（spec 改进建议明确记录）。

风险：magic-docs 无测试覆盖可能导致回归问题无法及时发现。

---

**发现 B7-messaging-primitives-01**：消息原语核心模块无专门测试覆盖。严重度：P2（功能正常但无回归保护），置信度：已证实（spec 改进建议明确记录）。

风险：核心消息原语无测试覆盖可能导致回归问题无法及时发现。

---

**发现 B7-native-installer-01**：原生安装器核心模块无专门测试覆盖。严重度：P2（功能正常但无回归保护），置信度：已证实（spec 改进建议明确记录）。

风险：原生安装器无测试覆盖可能导致回归问题无法及时发现。

---

**发现 B7-network-security-01**：network-security 核心模块无专门测试覆盖（ca-certs、mtls、proxy、hash、awsAuthStatusManager、upstreamproxy），仅 protectedNamespace.test.ts 存在。严重度：P2（功能正常但无回归保护），置信度：已证实（tests/ 目录扫描确认）。

风险：核心网络安全无测试覆盖可能导致回归问题无法及时发现。

---

**发现 B7-network-security-05**：Bun 证书存储缓存问题，NODE_EXTRA_CA_CERTS 必须在进程启动时设置。严重度：P2（设计已知限制），置信度：已证实（spec 明确记录）。

风险：证书配置变更需要重启进程才能生效。

---

**发现 B7-network-security-06**：缺少 network-security 核心模块的专门测试，仅 protectedNamespace.test.ts 存在。严重度：P2（功能正常但无回归保护），置信度：已证实（tests/ 目录扫描确认）。

风险：核心网络安全无测试覆盖可能导致回归问题无法及时发现。

---

**发现 B7-runtime-lifecycle-01**：runtime-lifecycle 核心模块无专门测试覆盖（abortController、combinedAbortSignal、cleanupRegistry、gracefulShutdown、idleTimeout、activityManager、processIdentity）。严重度：P2（功能正常但无回归保护），置信度：已证实（spec 改进建议明确记录）。

风险：核心运行时生命周期无测试覆盖可能导致回归问题无法及时发现。

---

**发现 B7-runtime-lifecycle-06**：缺少 runtime-lifecycle 核心模块的专门测试。严重度：P2（功能正常但无回归保护），置信度：已证实（tests/ 目录扫描确认）。

风险：核心运行时生命周期无测试覆盖可能导致回归问题无法及时发现。

---

**发现 B7-telemetry-01**：telemetry 核心功能无专门测试覆盖，包括队列、重试、PII 过滤、消毒等关键路径。严重度：P2（功能正常但无回归保护），置信度：已证实（spec 改进建议明确记录）。

风险：核心遥测无测试覆盖可能导致回归问题无法及时发现，PII 过滤逻辑退化。

---

**发现 B7-web-tools-01**：web-tools 核心功能无专门测试覆盖，包括 WebSearchTool 流式事件处理、WebFetchTool 重定向逻辑、缓存机制、域名检查、HTML→Markdown 转换、预批准域名逻辑、摘要处理等。严重度：P2（功能正常但无回归保护），置信度：已证实（spec 改进建议明确记录）。

风险：核心 web 工具无测试覆盖可能导致回归问题无法及时发现。

---

**发现 B7-web-tools-02**：applyPromptToMarkdown 当前对非预批准域名总是截断到 100,000 字符再摘要，可能丢失重要信息。严重度：P2（用户体验问题），置信度：已证实（spec 改进建议明确记录）。

风险：重要信息丢失，用户体验差。

---

**发现 B7-web-tools-05**：缺少 web-tools 核心模块的专门测试，仅有一个验证预批准与沙箱分离的测试。严重度：P2（功能正常但无回归保护），置信度：已证实（spec 改进建议明确记录）。

风险：核心 web 工具无测试覆盖可能导致回归问题无法及时发现。

---

## 独立对抗性审查结论

### B7-diagnostics-02 审查
**原始严重度**：P1 → **降级为 P2**
**直接证据**：
- src/history.ts:133: `logForDebugging(`Failed to parse history line: ${error}`)` — 无分类前缀
- src/commands.ts:367: `logForDebugging(`Skill directory commands failed to load, continuing without them`)` — 无分类前缀
- src/utils/debugFilter.ts:65-107: `extractDebugCategories` 要求 "category: " 或 "[CATEGORY]" 前缀
- src/utils/debugFilter.ts:126-129: 无分类的消息在过滤模式下被跳过是文档化行为

**降级理由**：
1. 默认无过滤时功能完全正常
2. 过滤是可选高级功能，非核心功能
3. 行为已在代码中明确文档化
4. 不影响生产环境使用（默认不启用调试日志）
5. 非阻塞问题，可改进但不紧急

### B7-diagnostics-04 审查
**原始严重度**：P1 → **降级为 P3**
**直接证据**：
- src/utils/sdkHeapDumpMonitor.ts:1-6: `startSdkMemoryMonitor()` 仅返回 `{ enabled: false }`
- 全代码库无 `setInterval/setTimeout` 监控内存使用
- 全代码库无 `performHeapDump('auto-1.5GB')` 调用
- 仅类型定义中存在 'auto-1.5GB' trigger（heapDumpService.ts:39,89,222）

**降级理由**：
1. 该功能从未实现，不是回归问题
2. 手动 /heapdump 命令完全正常工作
3. 无公开文档或用户承诺此功能存在
4. sdkHeapDumpMonitor 明确占位，设计已知
5. 影响范围极小（仅 SDK 调试场景）

### B7-test-validation-06 审查
**原始严重度**：P1 → **保持为 P1**
**直接证据**：
- scripts/live-model-validation.ts:40-48: 凭据检查在 `enableConfigs()` 前
- scripts/live-model-validation.ts:48: `enableConfigs()` 在凭据检查后调用
- 环境变量与 settings 配置的优先级不明确
- 其他 live 验证脚本可能有类似问题

**审查理由**：
1. 这是潜在的正确性问题，凭据检查可能读取到过期或错误的配置
2. 可能导致验证结果不可靠
3. 需要明确 standalone 脚本的 settings 初始化契约
4. 需要集中处理凭据互斥检查，避免重复代码
5. 影响范围：所有 live 验证脚本

## 证据边界

| 证据类型 | 收集范围 | 限制 |
|---------|---------|------|
| 上游 CLI strings | 已收集 build-feature-profile、data-structures、diagnostics、experimental-features、external-stubs、hooks-system、magic-docs、messaging-primitives、native-installer、network-security、runtime-lifecycle、telemetry、test-validation、web-tools 相关字符串 | 所有 14 个子系统字符串均已收集 |
| 官方文档 | 已搜索构建、feature flag、数据结构、debug、diagnostic、profiler、heapdump、doctor、experimental、beta、overflow、synthetic、good-claude、bughunter、chrome、mcp、computer use、zavora、cdp、hooks、pre-tool-use、post-tool-use、session-start、session-end、http-hook、command-hook、prompt-hook、agent-hook、async-hook、magic docs、magic-doc、auto-update documentation、proxy、mtls、ca certificate、NO_PROXY、CCR、upstreamproxy、abort controller、graceful shutdown、process identity、orphan process、activity manager、telemetry、analytics、opentelemetry、otlp、datadog、test、testing、live validation、smoke test、ci、web search、web fetch、web tools、content processing、budget、caching、redirects、preapproved domains 相关关键词 | 所有 14 个子系统文档均已搜索 |
| 源码验证 | 已验证 build-feature-profile、data-structures、diagnostics、experimental-features、external-stubs、hooks-system、magic-docs、messaging-primitives、native-installer、network-security、runtime-lifecycle、telemetry、test-validation、web-tools 十四子系统的源码 | 所有 14 个子系统源码均已验证 |
| 测试验证 | 已检查 build-feature-profile、data-structures、diagnostics、experimental-features、external-stubs、hooks-system、magic-docs、messaging-primitives、native-installer、network-security、runtime-lifecycle、telemetry、test-validation、web-tools 十四子系统的测试 | 所有 14 个子系统测试均已检查 |

**证据完整性说明**：
- diagnostics：已验证所有 coverage 分组（diagnostics-commands、diagnostics-tests），已读取 spec，已检查现有测试
- experimental-features：已验证所有 coverage 分组（experimental-tools、betas），已读取 spec，已检查现有测试
- external-stubs：已验证所有 coverage 分组（chrome-mcp、computer-use-types、computer-use-native、computer-use-mcp、computer-use-stubs），已读取 spec，已检查现有测试
- hooks-system：已验证所有 coverage 分组（utils-hooks、hooks-ui、hooks-schemas、uncovered-hooks），已读取 spec，已检查现有测试
- magic-docs：已验证所有 coverage 分组（magic-docs-core、magic-docs-prompts、magic-docs-init、magic-docs-caches），已读取 spec，已检查现有测试
- network-security：已验证所有 coverage 分组（ca-certs、mtls、http-proxy、aws-auth、crypto-hash、protected-namespace），已读取 spec，已检查现有测试
- runtime-lifecycle：已验证所有 coverage 分组（abort-controller、combined-abort-signal、cleanup-registry、cleanup-old-files、graceful-shutdown、idle-timeout、activity-manager、event-loop-stall-detector、process-identity、generic-process-utils），已读取 spec，已检查现有测试
- telemetry：已验证所有 coverage 分组（telemetry-core），已读取 spec，已检查现有测试（antTraceCommand.test.ts 间接验证）
- test-validation：已验证所有 coverage 分组（test-runner、live-cloud-validation、live-desktop-validation、live-model-validation、live-skillhub-validation、smoke-tests、cross-cutting-acceptance、test-fixtures、uncovered-tests），已读取 spec，已检查现有测试
- web-tools：已验证所有 coverage 分组（web-search-tool、web-fetch-tool、web-fetch-utils、web-fetch-preapproved、web-fetch-ui、web-search-ui、web-search-prompt、web-fetch-prompt、brief-tool），已读取 spec，已检查现有测试
- 所有 14 个子系统均通过对抗性审查验证 P0/P1 与上游偏差，测试与 live 差距单独标记为 P2

## 完成判定

| 子系统 | 状态 |
|--------|------|
| build-feature-profile | ✅ 审计完成 |
| data-structures | ✅ 审计完成 |
| diagnostics | ✅ 审计完成 |
| experimental-features | ✅ 审计完成 |
| external-stubs | ✅ 审计完成 |
| hooks-system | ✅ 审计完成 |
| magic-docs | ✅ 审计完成 |
| messaging-primitives | ✅ 审计完成 |
| native-installer | ✅ 审计完成 |
| network-security | ✅ 审计完成 |
| runtime-lifecycle | ✅ 审计完成 |
| telemetry | ✅ 审计完成 |
| test-validation | ✅ 审计完成 |
| web-tools | ✅ 审计完成 |

**整体状态**：✅ 全部完成（14/14 子系统审计完成）

## Phase B Test Validation CI 整改（2026-11-29 追加）

- **Finding**：B7-test-validation-06（CI 增量）；主责 spec：`2026-11-12-test-validation-design.md`；PR：#20。原 Finding 和 P1 历史统计不改写；当时的自我批准已撤销，spec 当前为 draft。
- **RED**：PR #20 两个 Ubuntu `verify` runs（`46156776998`、`46156673279`）的 Test step 均失败，共 10 个失败文件。除 deepLink 的独立平台夹具问题外，其余失败均在 `CI=true` 且无 API/OAuth 环境变量时触发 `getAnthropicApiKeyWithSource()` 的显式 guard；`/export` 的 5 秒超时和 PromptInput ref 未初始化是同一加载失败的间接表现，不另立生产缺陷。
- **根因验证**：本机普通环境因存在外部 auth token 而未走该 guard；清除真实 auth 环境并以 `CI=true` 运行可复现。只增加 `ANTHROPIC_API_KEY=offline-test-placeholder` 一个变量后，相关测试全部通过，证明无需生产 auth 行为变更。
- **GREEN**：`.github/workflows/ci.yml` 仅对 `bun run test` step 注入固定占位 key；Integration tests、CLI/SDK smoke 和 `scripts/live-*` 不继承该 step env。原 10 个失败文件在本地 CI 模式下合计 89 pass / 0 fail / 378 assertions。
- **证据边界**：占位值不是有效凭据，未执行模型、Cloud、OAuth 或其他 live 请求；本次只修复离线 CI 环境契约，不声称任何 live 验证通过。
