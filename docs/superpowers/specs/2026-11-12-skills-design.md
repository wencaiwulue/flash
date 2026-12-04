---
id: skills
batch: 3
title: Skills 技能发现、加载与执行设计
date: 2026-11-12
status: draft
---

# Skills 技能发现、加载与执行设计

本文是对当前Skills实现的回溯性设计说明，描述技能的来源、frontmatter解析、加载机制、动态发现、条件激活、搜索与执行、缓存失效、权限边界和失败语义。

## 1. 问题与约束

### 1.1 核心问题

技能系统需要解决:
- **多来源技能聚合**: 从用户目录、项目目录、插件、内置、MCP服务器、远程SkillHub等多个来源加载技能
- **frontmatter解析与验证**: 解析技能元数据(name/description/whenToUse/hooks/paths等)
- **动态发现**: 在会话中根据文件操作发现新的技能目录
- **条件激活**: 基于paths模式匹配激活技能（激活后**不会自动失效**，持续整个会话）
- **搜索与发现**: 支持本地和远程技能语义搜索
- **执行模式**: inline展开和fork子代理两种执行方式
- **缓存与失效**: 技能加载缓存和文件变更自动重载（初始目录与已注册动态目录均可监听；空 static-path 初始化不创建 watcher，但动态加载的缓存清理与通知仍执行）

### 1.2 边界约束

- **条件技能无自动失效**: 条件技能一旦激活，会保留在动态技能中，即使后续文件变更不再匹配paths也不会自动移除
- **远程缓存按租约清理**: 每次成功的 `loadRemoteSkill` 返回都取得一项路径租约；只有租约计数为 0 的条目才受 7 天 TTL 与 50 条上限清理，调用方必须在 `finally` 中恰好 release 一次
- **动态目录监听边界**: watcher 已存在时，`watchNewDynamicDirs()` 会为动态发现目录注册 chokidar；无 static watch path 的初始化保持 null-watcher no-op，但 `onDynamicSkillsLoaded` 已提前注册，因此缓存失效、订阅通知和后续动态目录监听尝试不会被跳过
- **getSkillDirCommands缓存键单一**: 仅以cwd为缓存键，环境变量、设置变更不会自动失效缓存

### 1.3 关键约束

| 约束 | 值 | 说明 |
|------|-----|------|
| 技能目录格式 | 目录名/SKILL.md | 不支持单文件技能(仅legacy commands支持) |
| frontmatter | YAML格式 | 支持name/description/whenToUse/allowedTools/hooks/paths等 |
| 动态发现深度 | cwd以下 | 不从cwd以上发现技能目录 |
| 条件激活匹配 | gitignore语法 | 使用ignore库 |
| 远程技能缓存 | SHA-256哈希 | 基于内容哈希缓存 |
| 远程技能包限制 | 最多100文件，5MB解压 | 安全限制 |
| 搜索查询长度 | 最多2000字符 | 查询截断 |
| 搜索结果限制 | 最多10个 | 本地搜索limit参数 |
| 裸模式 | --bare跳过自动发现 | 只加载显式--add-dir |
| 企业策略 | skillsLocked时只加载企业策略 | policySettings优先级最高 |

### 1.4 来源优先级

```
policySettings (企业) > userSettings (用户) > projectSettings (项目，从cwd向上) > additional dirs (--add-dir) > legacy commands > bundled skills > plugin skills > MCP skills > remote skills
```

### 1.5 边界疑虑

- 符号链接重复: 使用realpath去重，但注意不同路径指向同一文件的情况
- gitignored技能目录: 动态发现时跳过gitignored目录，但启动加载时不检查
- 条件技能激活后的持久化: activatedConditionalSkillNames在缓存清除后仍保留
- MCP技能执行安全: MCP技能不执行shell注入(不同于本地技能)

## 2. 设计理由与备选方案

### 2.1 技能来源分层设计

| 决策 | 实际机制 | 为什么采用 | 备选方案及不采用原因 | 代价 | 证据 |
|------|---------|-----------|---------------------|------|------|
| 多来源并行加载 | Promise.all同时加载managed/user/project/additional/legacy | 启动更快，各来源独立 | 串行加载: 启动慢 | 需要处理去重 | loadSkillsDir.ts 638-803 |
| realpath去重 | 使用fs.promises.realpath获取规范路径，Map存储已见路径 | 处理符号链接和重复父目录 | 仅按名称去重: 不同路径同名技能冲突 | 需要额外realpath系统调用 | loadSkillsDir.ts 726-763 |
| 条件技能分离存储 | conditionalSkills Map存储未激活技能，激活后移到dynamicSkills | 控制技能可见性，避免污染初始列表 | 全部加载但隐藏: 增加初始加载时间和内存 | 需要维护两套状态 | loadSkillsDir.ts 772-796, 997-1058 |

### 2.2 动态发现机制

| 决策 | 实际机制 | 为什么采用 | 备选方案及不采用原因 | 代价 | 证据 |
|------|---------|-----------|---------------------|------|------|
| 文件操作触发发现 | Read/Write/Edit时调用discoverSkillDirsForPaths | 按需发现，不提前扫描整个目录树 | 启动时递归扫描: 慢，权限问题 | 每次文件操作需要向上遍历 | loadSkillsDir.ts 861-915 |
| 发现深度限制 | 只在cwd以下发现，cwd本身启动时已加载 | 避免重复加载，控制范围 | 全目录树扫描: 慢，可能发现不需要的技能 | 需要检查路径前缀 | loadSkillsDir.ts 876-878 |
| gitignored目录跳过 | 发现后检查isPathGitIgnored，是则跳过 | 避免加载node_modules等依赖中的技能 | 不检查: 可能加载意外的技能 | 需要git check-ignore调用 | loadSkillsDir.ts 892-897 |
| 目录按深度排序 | 返回结果按深度排序，深目录在前 | 更近目录的技能优先覆盖 | 不排序: 覆盖顺序不确定 | 需要排序开销 | loadSkillsDir.ts 912-915 |
| 动态发现目录由动态事件回调监听 | `onDynamicSkillsLoaded` 在 empty-static-path return 前注册；回调执行 cache invalidation、通知和 `watchNewDynamicDirs()` | 空 watcher 不阻断动态加载；按需扩展 watcher | 在 return 后注册：无静态目录时通知完全缺失 | 需要管理 watcher 生命周期 | skillChangeDetector.ts 86-154；B3-skills-07 |

### 2.3 条件激活设计

| 决策 | 实际机制 | 为什么采用 | 备选方案及不采用原因 | 代价 | 证据 |
|------|---------|-----------|---------------------|------|------|
| paths frontmatter | YAML中paths字段，接受字符串或数组，使用ignore语法 | 复用熟悉的gitignore模式 | 自定义DSL: 学习成本 | 依赖ignore库 | loadSkillsDir.ts 159-178 |
| 激活后移到dynamicSkills | 从conditionalSkills删除，加入dynamicSkills，记录activatedConditionalSkillNames | 一次性激活，避免重复匹配 | 每次使用都检查: 慢 | 需要维护激活名称集合 | loadSkillsDir.ts 1029-1038 |
| activatedConditionalSkillNames跨缓存持久 | 缓存清除(clearSkillCaches)不清除此集合 | 用户已激活的技能不因缓存清除而消失 | 随缓存一起清除: 用户体验差 | 额外状态管理 | loadSkillsDir.ts 810-811, 829 |
| 条件技能无自动失效 | 激活后永久保留在dynamicSkills中，不随文件变更而移除 | 简化实现，避免状态波动 | 监听相关文件变更自动失效: 复杂度高 | 可能加载不再相关的技能 | loadSkillsDir.ts 997-1058 |

### 2.4 技能搜索设计

| 决策 | 实际机制 | 为什么采用 | 备选方案及不采用原因 | 代价 | 证据 |
|------|---------|-----------|---------------------|------|------|
| Fuse.js模糊搜索 | 使用Fuse.js库，键权重name:0.3/description:0.5/whenToUse:0.2，阈值0.4 | 好的模糊匹配效果，平衡各字段重要性 | 简单子串匹配: 效果差 | 依赖fuse.js库 | localSearch.ts 68-80 |
| 去词stop words | 第二轮回退: 无结果时移除about/after/before/check/could/from/have/into/please/should/that/this/with/would，拆词搜索 | 提高召回率，去除无意义词 | 仅第一轮: 召回率低 | 额外逻辑复杂度 | localSearch.ts 81-127 |
| 可见性跟踪 | getVisibleSkillNames检查历史skill_discovery附件和Skill调用 | 避免重复推荐同一技能 | 不跟踪: 重复推荐 | 需要遍历消息历史 | localSearch.ts 135-150, 96 |
| 预取触发信号 | user_input/write_pivot/subagent_spawn三种信号 | 在关键时刻提前发现技能 | 不预取: 用户等待 | 状态机复杂度 | prefetch.ts 142-161 |

### 2.5 远程技能设计

| 决策 | 实际机制 | 为什么采用 | 备选方案及不采用原因 | 代价 | 证据 |
|------|---------|-----------|---------------------|------|------|
| SHA-256内容哈希缓存 | 对baseUrl/namespace/slug@version哈希，缓存目录名用哈希值 | 版本变化自动失效，缓存命中快 | 按名称缓存: 版本更新不失效 | 需要计算哈希 | remoteSkillLoader.ts 93-99 |
| 压缩包安全检查 | 断言无符号链接(检查external attributes)，断言路径安全(无../，非绝对，不含\\) | 防止路径穿越和symlink攻击 | 不检查: 安全风险 | 需要解析zip结构 | remoteSkillLoader.ts 48-69 |
| in-flight请求去重 | Map存储pending请求，同一slug+url共享 | 避免并发重复请求 | 不共享: 浪费网络 | 内存占用 | remoteSkillLoader.ts `inFlight`；skillsLifecycle.test.ts 并发加载用例 |
| 每个成功返回持有独立缓存租约 | 内部 `load()` 不标记 active；公开 `loadRemoteSkill` 在 await 共享 Promise 成功后把 `cachedActivePaths: Map<string, number>` 计数加一，缓存命中同样加一 | 多个消费者共享一次下载时，任一 release 不得提前删除其他消费者仍使用的目录 | 在共享 Promise 内只 add 一次：第二个消费者没有所有权，首个 release 会误清路径 | 调用方必须配对 release；额外 release 必须为 no-op | 官方 [skills.md](https://code.claude.com/docs/en/skills.md) 只描述 claude.ai 账号同步技能在会话内增改删，未定义 SkillHub 缓存；上游 2.1.212 strings 对 `SkillHub`、`/api/v1/skills/`、`skill-cache`、`remoteSkillLoader` 均无匹配；external-stubs 无对应契约，故 SkillHub cache+lease 明确为 flash 自造；仓库 RED 中共享/缓存命中首次 release 后 active 实际为 false |
| SkillTool 恰好释放一次 | 成功 load 后立即进入 `try/finally`，telemetry、frontmatter、替换、`addInvokedSkill` 和结果构造全部在 try 内；finally 只 release `loadResult.skillPath` 一次 | 成功与后续失败都不能留下永久租约；compaction 使用已保存的 finalContent，不依赖缓存文件继续存在 | 只在成功路径 release：post-load 异常永久保活；在共享 Promise 内 release：其他消费者失去保护 | 多一次 release 会侵蚀其他消费者租约，故不变量是“每次成功返回恰好一次” | remoteSkills.test.ts 以 mock post-load getter 强制异常；旧实现 RED 实际 active count=1，修复后为 0；本地 HTTP server，非真实 SkillHub |
| 目录删除按原生路径包含关系判断 | `path.relative(deleted, tracked)` 为空，或结果为相对后代且不等于 `..`、不以 `..${sep}` 开头，才删除 tracked dir | 同时避免 POSIX 字符串前缀误配与 Windows 反斜杠嵌套漏配 | `dir.startsWith(dirPath + '/')`：仅支持 POSIX 分隔符 | 依赖 watcher 与 tracked dir 使用同一原生路径表示；未做 Windows live | skillsLifecycle.test.ts 使用 `path.join` 覆盖 equal/nested/sibling-prefix；上游文档和二进制未公开此 flash 动态目录跟踪契约 |
| _canonical_前缀命名 | 远程技能命名为_canonical_${namespace}/${slug} | 避免与本地技能冲突，明确标识来源 | 无前缀: 命名冲突风险 | 名称较长 | remoteSearch.ts 32, SkillTool.ts 312 |

### 2.6 技能执行设计

| 决策 | 实际机制 | 为什么采用 | 备选方案及不采用原因 | 代价 | 证据 |
|------|---------|-----------|---------------------|------|------|
| inline/fork双模式 | frontmatter context: 'fork'时fork，否则inline展开 | fork隔离，inline简单高效 | 仅一种模式: 不够灵活 | 需要两套执行路径 | SkillTool.ts 122-289, 638-840 |
| 安全属性allowlist | 检查PromptCommand所有属性是否在SAFE_SKILL_PROPERTIES中，无危险属性则自动allow | 安全前提下减少用户确认 | 全部需确认: 用户体验差 | 需维护allowlist | SkillTool.ts 875-933 |
| fork时保留agentId | 创建新agentId，执行后清除invoked skills | 隔离子代理状态，内存清理 | 不隔离: 状态污染 | 额外状态管理 | SkillTool.ts 132, 287 |
| MCP技能不执行shell注入 | loadedFrom === 'mcp'时跳过executeShellCommandsInPrompt | MCP技能来自远程，不信任 | 也执行: 安全风险 | 功能限制 | loadSkillsDir.ts 374-396 |

### 2.7 缓存与失效设计

| 决策 | 实际机制 | 为什么采用 | 备选方案及不采用原因 | 代价 | 证据 |
|------|---------|-----------|---------------------|------|------|
| memoize(getSkillDirCommands)仅用cwd作键 | lodash-es/memoize缓存技能加载结果，仅以cwd为缓存键 | 简化实现 | 包含所有影响参数(additionalDirs/环境变量): 复杂度高 | 环境变量/设置变更时可能返回过期结果 | loadSkillsDir.ts 638 |
| 变更检测debounce 300ms | 快速多次变更合并为一次重载，300ms延迟 | 避免频繁重载，防止死锁 | 立即重载: 可能死锁 | 延迟感知 | skillChangeDetector.ts 43, 258-280 |
| chokidar usePolling (Bun) | Bun的fs.watch有PathWatcherManager死锁问题，用stat polling替代 | 稳定性优先 | 用fs.watch: 可能死锁 | 性能略低 | skillChangeDetector.ts 63, 111-133 |
| 文件稳定性等待 | 等待1000ms稳定，500ms轮询 | 避免读写竞争 | 不等待: 可能读到部分写入 | 延迟感知 | skillChangeDetector.ts 28-34, 114-120 |
| 远程技能缓存 TTL/上限与租约 | cache miss 写入前调用 `pruneCache`；先移除超过 7 天的无租约条目，再按 mtime 从旧到新裁到 50 条；TTL 与容量两次删除都在 `rm` 前重新检查 count>0，防止枚举后新租约被误删；cache-read 失败后的 refresh 若发现 destination 已持租约，则记录 skip、清理 staging 并重抛原 cache 错误，不删除目录，release 后下次调用重试 | 限制长期磁盘占用，同时保护仍在执行的消费者；枚举检查和删除不是同一原子操作，因此必须在每个删除点复检 | 永久 active Set：没有生产 release 时 TTL/上限失效；只在枚举时检查：stat/下载/写 staging 期间的新租约仍会被 rm；后台定时清理：额外生命周期与竞态 | 清理只在后续 cache miss 触发；租约未配对会延迟清理；持租约 refresh 本次失败而非提供新内容 | remoteSkillLoader.ts `pruneCache`/`load`/`loadRemoteSkill`/`releaseCachedSkill`；skillsLifecycle.test.ts aged-leased、容量与并发用例；remoteSkills.test.ts 的 stat 后取租约和 leased-corrupt-cache/retry 回归 [B3-skills-08/10] |

## 3. 目标与非目标

### 3.1 目标

- **多来源聚合**: 统一访问policy/user/project/additional/legacy/bundled/plugin/MCP/remote技能
- **动态发现**: 根据文件操作按需发现嵌套技能目录
- **条件激活**: 基于paths模式匹配激活相关技能
- **智能搜索**: 本地和远程技能的模糊搜索，避免重复推荐
- **安全执行**: 权限检查、MCP隔离、shell注入限制
- **自动重载**: 文件变更自动检测并重新加载

### 3.2 非目标

- **不吞并plugins**: plugins有独立spec，技能系统仅集成
- **不吞并query-core**: 技能执行最终通过query-core，不重复
- **不实现通用命令**: /skills等命令由commands模块处理
- **不跨会话持久化动态技能**: dynamicSkills会话级，不保存
- **不实现SkillHub服务器**: 仅客户端，服务器独立

## 4. 架构、模块与数据流

### 4.1 入口与公共契约

```typescript
// 技能加载主入口
getSkillDirCommands(cwd: string): Promise<Command[]>
getBundledSkills(): Command[]
getDynamicSkills(): Command[]

// 动态发现
discoverSkillDirsForPaths(paths: string[], cwd: string): Promise<string[]>
addSkillDirectories(dirs: string[]): Promise<void>
activateConditionalSkillsForPaths(paths: string[], cwd: string): string[]

// 搜索
searchLocalSkills(query: string, context: ToolUseContext, options?: {limit?: number, index?: SkillIndexEntry[]}): Promise<LocalSkillMatch[]>
searchRemoteSkills(query: string, options?: {limit?: number}): Promise<RemoteSkillMatch[]>

// 执行
SkillTool.call({skill: string, args?: string}, context, ...)
```

### 4.2 模块与状态所有权

| 模块/对象 | 拥有的状态 | 主要操作 | 不承担的职责 | 与其他模块的接口 |
|-----------|-----------|---------|-------------|----------------|
| loadSkillsDir.ts | memoize缓存、dynamicSkills Map、conditionalSkills Map、activatedConditionalSkillNames Set、dynamicSkillDirs Set、skillsLoaded signal | 从目录加载、动态发现、条件激活、去重 | 插件加载、MCP集成 | 返回Command[]，emit skillsLoaded signal |
| bundledSkills.ts | bundledSkills数组(内部) | registerBundledSkill、getBundledSkills | 文件加载 | 返回Command[] |
| localSearch.ts | indexCache Map(cwd→Promise<SkillIndexEntry[]>) | getLocalSkillIndex、searchSkillIndex、searchLocalSkills、getVisibleSkillNames | 远程搜索 | 返回LocalSkillMatch[]，接受ToolUseContext |
| remoteSearch.ts + remoteSkillLoader.ts + remoteSkillState.ts | discovered Map(slug→DiscoveredRemoteSkill)、inFlight Map(key→Promise) | searchRemoteSkills、loadRemoteSkill、registerDiscoveredRemoteSkill、getDiscoveredRemoteSkill | 本地搜索 | 返回RemoteSkillMatch[]，接受ToolUseContext |
| prefetch.ts | 无(纯函数) | startSkillDiscoveryPrefetch、collectSkillDiscoveryPrefetch、getTurnZeroSkillDiscovery、findWritePivot、buildDiscoveryQuery | 实际搜索 | 返回SkillDiscoveryPrefetch，接受Message[] |
| skillChangeDetector.ts | watcher对象、reloadTimer、pendingChangedPaths Set、initialized/disposed标志、skillsChanged signal | initialize、dispose、subscribe、resetForTesting | 实际重载逻辑 | 调用clearSkillCaches/clearCommandsCache，emit skillsChanged |
| SkillTool.ts | 无(无状态) | validateInput、checkPermissions、call、mapToolResultToToolResultBlockParam | 命令展开(交给processPromptSlashCommand) | 调用getCommands/getAllCommands，返回ToolResult<Output> |
| DiscoverSkillsTool.ts | 无(无状态) | call | 搜索逻辑(委托给localSearch/remoteSearch) | 返回ToolResult<Output> |

### 4.3 主控制流

#### 4.3.1 启动加载流

```
启动
  ↓
getSkillDirCommands(cwd)
  ├─ 并行加载:
  │   ├─ managed skills (policySettings)
  │   ├─ user skills (userSettings)
  │   ├─ project skills (从cwd向上遍历)
  │   ├─ additional dirs (--add-dir)
  │   └─ legacy commands (commands目录)
  ├─ 去重: realpath获取规范路径，Map记录已见
  ├─ 分离: unconditionalSkills + conditionalSkills
  └─ 返回: unconditionalSkills
  ↓
getBundledSkills()
  ↓
getPluginSkills() + getBuiltinPluginSkillCommands()
  ↓
MCP技能 (mcpSkills.ts)
  ↓
聚合 → getCommands() → 提供给SkillTool
```

#### 4.3.2 动态发现流

```
文件操作 (Read/Write/Edit)
  ↓
discoverSkillDirsForPaths([path1, path2], cwd)
  ├─ 对每个path:
  │   └─ 向上遍历到cwd(不含cwd)
  │       ├─ 检查dir/.claude/skills是否存在
  │       ├─ 检查是否已在dynamicSkillDirs(跳过重复)
  │       ├─ 检查是否gitignored(是则跳过)
  │       └─ 加入结果
  └─ 按深度排序(深→浅)
  ↓
addSkillDirectories(dirs)
  ├─ 并行加载每个dir的技能
  ├─ 按反向顺序(浅→深)加入dynamicSkills(深覆盖浅)
  └─ emit skillsLoaded signal
  ↓
clearCommandMemoizationCaches()
  ↓
技能对模型可见
```

#### 4.3.3 条件激活流

```
文件操作 (或显式调用)
  ↓
activateConditionalSkillsForPaths(paths, cwd)
  ├─ 遍历conditionalSkills
  ├─ 对每个技能:
  │   ├─ 用ignore库创建匹配器
  │   ├─ 检查paths中的每个相对路径
  │   ├─ 匹配则:
  │   │   ├─ 从conditionalSkills删除
  │   │   ├─ 加入dynamicSkills
  │   │   ├─ 加入activatedConditionalSkillNames
  │   │   └─ 记录到结果
  └─ emit skillsLoaded signal
  ↓
技能激活
```

#### 4.3.4 技能执行流 (inline模式)

```
Skill({skill: 'name', args: '...'})
  ↓
validateInput
  ├─ 去除前缀/
  ├─ 检查是否_canonical_远程技能(是则特殊处理)
  ├─ 检查技能存在
  ├─ 检查disableModelInvocation(否)
  └─ 检查是prompt类型
  ↓
checkPermissions
  ├─ 检查deny规则(匹配则deny)
  ├─ 检查allow规则(匹配则allow)
  ├─ 检查是否仅safe属性(是则allow)
  └─ 否则ask用户
  ↓
call
  ├─ recordSkillUsage
  ├─ 检查context !== 'fork'
  ├─ processPromptSlashCommand
  │   ├─ 解析参数
  │   ├─ 替换${CLAUDE_SKILL_DIR}和${CLAUDE_SESSION_ID}
  │   ├─ 执行shell注入(!`...`) (非MCP)
  │   ├─ addInvokedSkill
  │   └─ 返回处理后的消息
  ├─ tag消息with toolUseId
  └─ 返回newMessages
  ↓
模型继续
```

#### 4.3.5 技能执行流 (fork模式)

```
Skill({skill: 'name', args: '...'})
  ↓
validateInput + checkPermissions (同inline)
  ↓
call
  ├─ recordSkillUsage
  ├─ 检查context === 'fork'
  ├─ prepareForkedCommandContext
  ├─ 创建新agentId
  ├─ runAgent
  │   ├─ 子代理独立执行
  │   ├─ 有自己的token预算
  │   └─ 返回执行结果
  ├─ extractResultText
  ├─ clearInvokedSkillsForAgent
  └─ 返回tool_result with status 'forked'
  ↓
模型继续
```

#### 4.3.6 远程技能执行流

```
Skill({skill: '_canonical_namespace/slug'})
  ↓
validateInput
  ├─ stripCanonicalPrefix
  ├─ getDiscoveredRemoteSkill
  └─ 验证存在
  ↓
call
  ├─ loadRemoteSkill(slug, url)
  │   ├─ 检查缓存(命中则直接返回)
  │   ├─ 否则SkillHubClient下载zip
  │   ├─ 安全检查(无symlink，路径安全)
  │   ├─ 解压到缓存目录
  │   └─ 返回SKILL.md内容
  ├─ logRemoteSkillLoaded
  ├─ parseFrontmatter (剥离YAML frontmatter)
  ├─ 替换${CLAUDE_SKILL_DIR}和${CLAUDE_SESSION_ID}
  ├─ addInvokedSkill
  ├─ 包装为user消息
  └─ 返回
```

#### 4.3.7 技能发现预取流

```
用户输入 / 写入操作 / subagent spawn
  ↓
startSkillDiscoveryPrefetch
  ├─ 检查isSkillSearchEnabled
  ├─ 确定signal:
  │   ├─ input不为null → 'user_input'
  │   ├─ 有agentId且无discovery → 'subagent_spawn'
  │   ├─ write pivot存在 → 'write_pivot'
  │   └─ 否则null(不预取)
  ├─ buildDiscoveryQuery
  │   ├─ 有input用input
  │   └─ 否则用latestUserText + (write_pivot时加file_path等)
  └─ 返回prefetch对象 {attachments: Promise}
  ↓
collectSkillDiscoveryPrefetch
  ├─ await prefetch.attachments
  └─ 返回SkillDiscoveryAttachment[]
  ↓
附件加入消息，模型可看到发现的技能
```

### 4.4 数据结构与持久化

#### 4.4.1 核心类型

```typescript
// 技能命令
interface PromptCommand extends CommandBase {
  type: 'prompt'
  name: string
  description: string
  hasUserSpecifiedDescription: boolean
  allowedTools: string[]
  argumentHint?: string
  argNames?: string[]
  whenToUse?: string
  version?: string
  model?: string
  disableModelInvocation: boolean
  userInvocable: boolean
  contentLength: number
  source: 'policySettings' | 'userSettings' | 'projectSettings' | 'plugin' | 'bundled' | 'builtin'
  loadedFrom: 'commands_DEPRECATED' | 'skills' | 'plugin' | 'managed' | 'bundled' | 'mcp'
  hooks?: HooksSettings
  skillRoot?: string
  context?: 'inline' | 'fork'
  agent?: string
  effort?: EffortValue
  paths?: string[]
  isHidden: boolean
  progressMessage: string
  userFacingName(): string
  getPromptForCommand(args: string, context: ToolUseContext): Promise<ContentBlockParam[]>
}

// 发现的远程技能
interface DiscoveredRemoteSkill {
  slug: string
  name: string
  description: string
  url: string
  shortId?: string
}

// 本地技能索引
interface SkillIndexEntry {
  name: string
  description: string
  whenToUse: string
}
```

#### 4.4.2 持久化

- **远程技能缓存**: ~/.claude/skill-cache/${sha256Hash}/ 目录，含SKILL.md和.skillhub.json元数据
- **无其他持久化**: 动态技能、条件技能激活状态均会话级，不保存

### 4.5 模块设计卡

#### 4.5.1 技能来源与 frontmatter 解析

| 维度 | 内容 |
|------|------|
| **入口签名** | `parseSkillFrontmatterFields(frontmatter: FrontmatterData, markdownContent: string, resolvedName: string, descriptionFallbackLabel?: 'Skill' | 'Custom command'): { displayName?: string, description: string, hasUserSpecifiedDescription: boolean, allowedTools: string[], argumentHint?: string, argumentNames: string[], whenToUse?: string, version?: string, model?: string, disableModelInvocation: boolean, userInvocable: boolean, hooks?: HooksSettings, executionContext?: 'fork', agent?: string, effort?: EffortValue, shell?: FrontmatterShell }` |
| **关键类型** | `FrontmatterData`: YAML frontmatter；`PromptCommand`: 技能对象；`HooksSettings`: hooks 配置；`EffortValue`: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 1-9 |
| **输入输出** | 输入: YAML frontmatter + Markdown 内容；输出: 解析后的技能字段对象 |
| **状态与缓存** | 无状态，纯解析。解析结果被 memoized 在 `getSkillDirCommands` 中 |
| **支持字段** | `name`, `description`, `allowed-tools`, `argument-hint`, `arguments`, `when-to-use`, `version`, `model`, `disable-model-invocation`, `user-invocable`, `hooks`, `context`, `agent`, `effort`, `paths`, `shell` |
| **设计取舍** | 复用 `markdownConfigLoader` 而不是重写，保持 legacy `/commands/` 向后兼容；所有新功能仅在 `/skills/` 目录生效 |
| **源码证据** | `src/skills/loadSkillsDir.ts:185-264` (parseSkillFrontmatterFields), `src/skills/loadSkillsDir.ts:270-401` (createSkillCommand) |
| **测试证据** | 无直接测试，通过 skillSearch 相关测试间接覆盖 |

#### 4.5.2 技能加载与来源优先级

| 维度 | 内容 |
|------|------|
| **入口签名** | `getSkillDirCommands(cwd: string): Promise<Command[]>` |
| **来源优先级** | `policySettings` (企业) > `userSettings` (用户) > `projectSettings` (项目，从 cwd 向上) > `additional dirs` (--add-dir) > `legacy commands` > `bundled skills` > `plugin skills` > `mcp skills` > `remote skills` |
| **加载流程** | 1. 并行加载所有来源；2. 通过 `realpath` 去重；3. 分离 `unconditional` 和 `conditional`；4. 返回无条件技能，条件技能存入 `conditionalSkills` Map |
| **realpath 去重** | 使用 `fs.promises.realpath(filePath)` 获取规范路径，Map 存储已见路径；相同技能从多个来源加载时，高优先级来源获胜 |
| **状态与缓存** | `lodash-es/memoize` 缓存 `getSkillDirCommands` 结果；`dynamicSkills` (Map), `conditionalSkills` (Map), `activatedConditionalSkillNames` (Set) |
| **裸模式** | `--bare` 跳过自动发现，仅加载显式 `--add-dir` |
| **安全边界** | `skillsLocked` 策略可禁用非托管技能 |
| **源码证据** | `src/skills/loadSkillsDir.ts:638-803` (getSkillDirCommands), `src/skills/loadSkillsDir.ts:726-763` (realpath deduplication) |

#### 4.5.3 动态发现机制

| 维度 | 内容 |
|------|------|
| **入口签名** | `discoverSkillDirsForPaths(filePaths: string[], cwd: string): Promise<string[]>`; `addSkillDirectories(dirs: string[]): Promise<void>` |
| **触发时机** | Read/Write/Edit 文件操作时，向上遍历查找 `.claude/skills` 目录 |
| **发现范围** | 仅在 cwd 以下，不含 cwd 本身（cwd 启动时已加载） |
| **gitignore 检查** | 发现后检查目录是否被 gitignore，是则跳过（避免加载 node_modules 等依赖中的技能） |
| **去重机制** | `dynamicSkillDirs` Set 记录已检查路径 |
| **深度排序** | 返回目录按深度排序，深目录在前；后续反向处理，浅目录先加载，深目录覆盖浅目录 |
| **状态与缓存** | `dynamicSkillDirs` (Set), `dynamicSkills` (Map)；`skillsLoaded` signal 通知其他模块清除缓存 |
| **源码证据** | `src/skills/loadSkillsDir.ts:861-915` (discoverSkillDirsForPaths), `src/skills/loadSkillsDir.ts:923-975` (addSkillDirectories) |

#### 4.5.4 条件激活与路径匹配

| 维度 | 内容 |
|------|------|
| **入口签名** | `activateConditionalSkillsForPaths(filePaths: string[], cwd: string): string[]` |
| **paths 格式** | YAML 中 `paths` 字段接受字符串或数组；使用 `ignore` 库，gitignore 语法；自动去除 `/**` 后缀（ignore 库将 "path" 视为匹配路径本身及其内部所有内容） |
| **激活条件** | 任一 `filePaths` 匹配技能的 `paths` 模式 |
| **激活后流程** | 技能从 `conditionalSkills` 移除，加入 `dynamicSkills`，记录到 `activatedConditionalSkillNames`，emit `skillsLoaded` signal |
| **生命周期** | `activatedConditionalSkillNames` 跨缓存清除持久存在（`clearSkillCaches` 不清除此 Set），用户激活的技能不因重新加载而消失 |
| **失效机制** | 暂无自动失效（改进建议见第9章） |
| **源码证据** | `src/skills/loadSkillsDir.ts:159-178` (parseSkillPaths), `src/skills/loadSkillsDir.ts:997-1058` (activateConditionalSkillsForPaths) |

#### 4.5.5 本地技能搜索

| 维度 | 内容 |
|------|------|
| **入口签名** | `searchLocalSkills(query: string, context: ToolUseContext, options?: { limit?: number, index?: SkillIndexEntry[] }): Promise<LocalSkillMatch[]>` |
| **模糊搜索** | 使用 Fuse.js，键权重：`name: 0.3`, `description: 0.5`, `whenToUse: 0.2`，阈值 0.4 |
| **去词回退** | 无结果时去除 `about`, `after`, `before`, `check`, `could`, `from`, `have`, `into`, `please`, `should`, `that`, `this`, `with`, `would` 等停用词重试 |
| **可见性跟踪** | `getVisibleSkillNames` 检查历史 `skill_discovery` 附件和 `Skill` 调用，避免重复推荐同一技能 |
| **预取触发** | `user_input`, `write_pivot`, `subagent_spawn` 三种信号触发预取 |
| **状态与缓存** | `indexCache` Map (cwd -> Promise<SkillIndexEntry[]>) |
| **源码证据** | `src/services/skillSearch/localSearch.ts:68-127` (Fuse.js + stopword removal), `src/services/skillSearch/localSearch.ts:135-150` (visibility tracking), `src/services/skillSearch/prefetch.ts:142-161` (prefetch triggers) |
| **测试证据** | `tests/skillSearch.test.ts:81-182` (search ranking, visibility tracking, prefetch) |

#### 4.5.6 SkillTool 执行

| 维度 | 内容 |
|------|------|
| **入口签名** | `SkillTool.call({ skill: string, args?: string }, context: ToolUseContext, canUseTool: CanUseToolFn, parentMessage: AssistantMessage, onProgress?: ToolCallProgress<Progress>): Promise<ToolResult<Output>>` |
| **验证流程** | `validateInput`: 去除前缀 `/`；检查技能存在；检查 `disableModelInvocation`；检查是 prompt 类型 |
| **权限检查** | `checkPermissions`: 检查 deny 规则；检查 allow 规则；检查是否仅使用 `SAFE_SKILL_PROPERTIES`（是则自动 allow）；否则询问用户 |
| **inline 执行** | `context !== 'fork'`: 调用 `processPromptSlashCommand` 展开技能，参数替换，执行 shell 注入（非 MCP），返回 `newMessages` |
| **fork 执行** | `context === 'fork'`: 调用 `executeForkedSkill`，创建新 agentId，运行子代理，独立 token 预算，返回执行结果文本，最后 `clearInvokedSkillsForAgent` |
| **inline vs fork 差异** | inline: 当前会话展开，共享状态，速度快；fork: 隔离子代理，独立 token，状态不污染主会话 |
| **SAFE_SKILL_PROPERTIES** | `type`, `progressMessage`, `contentLength`, `argNames`, `model`, `effort`, `source`, `pluginInfo`, `disableNonInteractive`, `skillRoot`, `context`, `agent`, `getPromptForCommand`, `frontmatterKeys`, `name`, `description`, `hasUserSpecifiedDescription`, `isEnabled`, `isHidden`, `aliases`, `isMcp`, `argumentHint`, `whenToUse`, `paths`, `version`, `disableModelInvocation`, `userInvocable`, `loadedFrom`, `immediate`, `userFacingName` |
| **源码证据** | `src/tools/SkillTool/SkillTool.ts:122-289` (executeForkedSkill), `src/tools/SkillTool/SkillTool.ts:354-430` (validateInput), `src/tools/SkillTool/SkillTool.ts:432-578` (checkPermissions), `src/tools/SkillTool/SkillTool.ts:580-840` (call), `src/tools/SkillTool/SkillTool.ts:871-933` (SAFE_SKILL_PROPERTIES) |

#### 4.5.7 远程技能搜索与加载

| 维度 | 内容 |
|------|------|
| **入口签名** | `searchRemoteSkills(query: string, options?: { limit?: number }): Promise<RemoteSkillMatch[]>`; `loadRemoteSkill(slug: string, url: string): Promise<{ cacheHit: boolean, latencyMs: number, skillPath: string, content: string, fileCount: number, totalBytes: number, fetchMethod: string }>` |
| **命名前缀** | 远程技能命名为 `_canonical_${namespace}/${slug}` 避免本地冲突 |
| **缓存机制** | 基于 SHA-256 内容哈希缓存，缓存目录 `~/.claude/skill-cache/${sha256Hash}/`；缓存命中直接返回 |
| **in-flight 去重** | Map 存储 pending 请求，同一 `slug` + `url` 共享请求 |
| **zip 安全检查** | 断言无符号链接（检查 external attributes）；断言路径安全（无 `../`，非绝对，不含 `\\`）；限制最多 100 文件，5MB 解压 |
| **支持 URL** | `gs://` (默认), `https://`, `http://`, `s3://` |
| **执行流程** | `executeRemoteSkill`: 从缓存/网络加载；去除 frontmatter；替换 `${CLAUDE_SKILL_DIR}` 和 `${CLAUDE_SESSION_ID}`；`addInvokedSkill`；直接包装为 user 消息 |
| **状态与缓存** | `discovered` Map (slug -> DiscoveredRemoteSkill), `inFlight` Map (key -> Promise) |
| **源码证据** | `src/services/skillSearch/remoteSearch.ts:32` (canonical prefix), `src/services/skillSearch/remoteSkillLoader.ts:48-69` (zip security), `src/services/skillSearch/remoteSkillLoader.ts:93-136` (SHA-256 cache), `src/services/skillSearch/remoteSkillLoader.ts:174-190` (in-flight dedup) |
| **测试证据** | `tests/remoteSkills.test.ts:115-166` (cache, zip security) |

#### 4.5.8 技能变更检测与缓存失效

| 维度 | 内容 |
|------|------|
| **入口签名** | `skillChangeDetector.initialize(): Promise<void>`; `clearSkillCaches(): void` |
| **文件监听** | 使用 chokidar 监听 `~/.claude/skills`, `~/.claude/commands`, `.claude/skills`, `.claude/commands`, 附加目录的 `.claude/skills` |
| **Bun 死锁规避** | Bun 下使用 `usePolling: true` 替代 `fs.watch`，2s 轮询间隔；避免 PathWatcherManager 死锁 |
| **文件稳定等待** | `awaitWriteFinish`: 1000ms 稳定阈值，500ms 轮询；避免读写竞争 |
| **变更去抖** | 300ms debounce，批量处理所有 pending 路径，避免频繁重载 |
| **缓存失效** | `clearSkillCaches()` 清除 `getSkillDirCommands` memoize，清除 `loadMarkdownFilesForSubdir` memoize，清除 `conditionalSkills`，**不**清除 `activatedConditionalSkillNames`；`clearCommandsCache()` 清除 commands 相关缓存；`resetSentSkillNames()` 重置已发送技能名 |
| **错误隔离** | ConfigChange hook 可阻断重载；chokidar 事件独立失败，不影响其他目录监听 |
| **状态与缓存** | `watcher`, `reloadTimer`, `pendingChangedPaths` Set, `initialized/disposed` flags, `skillsChanged` signal |
| **源码证据** | `src/utils/skills/skillChangeDetector.ts:28-34` (stability), `src/utils/skills/skillChangeDetector.ts:43` (debounce), `src/utils/skills/skillChangeDetector.ts:63` (Bun polling), `src/utils/skills/skillChangeDetector.ts:111-133` (watch options), `src/utils/skills/skillChangeDetector.ts:258-280` (batch reload), `src/skills/loadSkillsDir.ts:806-811` (clearSkillCaches) |

### 4.6 跨子系统依赖

| 依赖 | 用途 | 归属spec | 本文仅描述 |
|------|------|---------|-----------|
| commands.ts | getCommands/getSkillToolCommands聚合所有技能 | query-core | 调用契约 |
| processPromptSlashCommand | inline模式下展开技能 | query-core | 调用契约 |
| ToolUseContext | 工具调用上下文 | tool-framework | 使用方式 |
| plugins.ts | getPluginSkills/getBuiltinPluginSkillCommands | plugins | 调用契约 |
| mcp.ts | MCP命令/技能聚合 | mcp | 调用契约 |
| featureCheck | EXPERIMENTAL_SKILL_SEARCH开关 | (feature flags) | 检查方式 |
| ignore库 | paths模式匹配 | (external dep) | 使用方式 |
| Fuse.js | 模糊搜索 | (external dep) | 使用方式 |
| chokidar | 文件监听 | (external dep) | 使用方式 |

---

### 4.7 架构与资源边界图

```text
┌─────────────────────────────────────────────────────────────────────────────┐
│                          Claude Code Skills System                          │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                             │
│  ┌────────────────────────────────────────────────────────────────────────┐ │
│  │                     Skill Sources (Priority Order)                     │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │ 1. Policy Settings (HIGHEST) - policySkills from managed         │  │ │
│  │  │    settings                                                      │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │ 2. User Settings - ~/.claude/skills/ directory                   │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │ 3. Project Settings - cwd/.claude/skills/ directory              │  │ │
│  │  │    (scanned from cwd upwards at startup)                         │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │ 4. Additional Directories - --add-dir flag                       │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │ 5. Legacy Commands - ~/.claude/commands/, cwd/.claude/commands/  │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │ 6. Bundled Skills - built-in, registered at startup              │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │ 7. Plugin Skills - getPluginSkills(), getBuiltinPluginSkill()    │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │ 8. MCP Skills - from MCP servers (mcp.ts)                        │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │ 9. Remote Skills (LOWEST) - SkillHub, _canonical_ prefix         │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  └────────────────────────────────────────────────────────────────────────┘ │
│                                        │                                    │
│                                        ▼                                    │
│  ┌────────────────────────────────────────────────────────────────────────┐ │
│  │                  Core Skill Loading Layer (loadSkillsDir.ts)           │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │  Directory Scanning & Parsing                                    │  │ │
│  │  │  • loadSkillsFromSkillsDir() - scan dir/SKILL.md                 │  │ │
│  │  │  • parseSkillFrontmatterFields() - YAML frontmatter              │  │ │
│  │  │  • createSkillCommand() - build PromptCommand object             │  │ │
│  │  │  • getFileIdentity() - realpath for deduplication                │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │  Skill Separation & Caching                                      │  │ │
│  │  │  • unconditionalSkills - available immediately                   │  │ │
│  │  │  • conditionalSkills Map - paths match required                  │  │ │
│  │  │  • dynamicSkills Map - activated conditionals + discovered       │  │ │
│  │  │  • memoize(getSkillDirCommands) - cwd as cache key ONLY          │  │ │
│  │  │  • activatedConditionalSkillNames Set - survives cache clear     │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │  Dynamic Discovery                                               │  │ │
│  │  │  • discoverSkillDirsForPaths() - scan upwards from file path     │  │ │
│  │  │  • isPathGitIgnored() - skip gitignored dirs                     │  │ │
│  │  │  • addSkillDirectories() - load discovered skills                │  │ │
│  │  │  • dynamicSkillDirs Set - track already discovered               │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │  Conditional Activation                                          │  │ │
│  │  │  • parseSkillPaths() - process paths frontmatter                 │  │ │
│  │  │  • ignore library for pattern matching                           │  │ │
│  │  │  • activateConditionalSkillsForPaths() - move to dynamicSkills   │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  └────────────────────────────────────────────────────────────────────────┘ │
│                                        │                                    │
│                                        ▼                                    │
│  ┌────────────────────────────────────────────────────────────────────────┐ │
│  │                   Skill Search Layer (skillSearch/)                    │ │
│  │  ┌───────────────────────────────────────────────────────────────────┐ │ │
│  │  │  Local Search (localSearch.ts)                                    │ │ │
│  │  │  • Fuse.js fuzzy search (name:0.3, description:0.5, whenToUse:0.2)│ │ │
│  │  │  • threshold: 0.4                                                 │ │ │
│  │  │  • stopword removal fallback (remove about/after/before/check/    │ │ │
│  │  │    could/from/have/into/please/should/that/this/with/would)       │ │ │
│  │  │  • getVisibleSkillNames() - avoid repeat recommendations          │ │ │
│  │  │  • indexCache Map - cwd → Promise<SkillIndexEntry[]>              │ │ │
│  │  └───────────────────────────────────────────────────────────────────┘ │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │  Remote Search (remoteSearch.ts)                                 │  │ │
│  │  │  • SkillHubClient search                                         │  │ │
│  │  │  • _canonical_${namespace}/${slug} naming to avoid conflict      │  │ │
│  │  │  • discovered Map - track found remote skills                    │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │  Prefetch (prefetch.ts)                                          │  │ │
│  │  │  • startSkillDiscoveryPrefetch() - signal: user_input/           │  │ │
│  │  │    write_pivot/subagent_spawn                                    │  │ │
│  │  │  • buildDiscoveryQuery() - construct search query                │  │ │
│  │  │  • collectSkillDiscoveryPrefetch() - await and return attachment │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  └────────────────────────────────────────────────────────────────────────┘ │
│                                        │                                    │
│                                        ▼                                    │
│  ┌────────────────────────────────────────────────────────────────────────┐ │
│  │                   Skill Execution Layer (SkillTool.ts)                 │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │  Input Validation (validateInput)                                │  │ │
│  │  │  • Check skill exists                                            │  │ │
│  │  │  • Check disableModelInvocation is false                         │  │ │
│  │  │  • Check is prompt-type skill                                    │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │  Permission Check (checkPermissions)                             │  │ │
│  │  │  • Check deny rules first                                        │  │ │
│  │  │  • Check allow rules                                             │  │ │
│  │  │  • SAFE_SKILL_PROPERTIES allowlist - auto-allow if safe          │  │ │
│  │  │  • Otherwise ask user                                            │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │  Inline Execution (context !== 'fork')                           │  │ │
│  │  │  • processPromptSlashCommand() - expand prompt                   │  │ │
│  │  │  • Replace ${CLAUDE_SKILL_DIR}, ${CLAUDE_SESSION_ID}             │  │ │
│  │  │  • Execute shell !`...` injection (NOT for MCP skills!)          │  │ │
│  │  │  • addInvokedSkill() - track invoked skills                      │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │  Fork Execution (context === 'fork')                             │  │ │
│  │  │  • prepareForkedCommandContext()                                 │  │ │
│  │  │  • Create new agentId                                            │  │ │
│  │  │  • runAgent() - isolated execution with own token budget         │  │ │
│  │  │  • extractResultText() - get output                              │  │ │
│  │  │  • clearInvokedSkillsForAgent() - cleanup                        │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  └────────────────────────────────────────────────────────────────────────┘ │
│                                        │                                    │
│                                        ▼                                    │
│  ┌────────────────────────────────────────────────────────────────────────┐ │
│  │              Remote Skill Loading (remoteSkillLoader.ts)               │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │  Caching & Deduplication                                         │  │ │
│  │  │  • SHA-256 hash of baseUrl + namespace + slug + version          │  │ │
│  │  │  • Cache dir: ~/.claude/skill-cache/${hash}/                     │  │ │
│  │  │  • inFlight Map - dedupe concurrent requests for same skill      │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │  ZIP Security Checks                                             │  │ │
│  │  │  • assertNoZipSymlinks() - no symlinks allowed                   │  │ │
│  │  │  • assertSafePath() - no ../, no absolute, no backslashes        │  │ │
│  │  │  • Max 100 files, 5MB uncompressed                               │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  └────────────────────────────────────────────────────────────────────────┘ │
│                                        │                                    │
│                                        ▼                                    │
│  ┌────────────────────────────────────────────────────────────────────────┐ │
│  │              Change Detection Layer (skillChangeDetector.ts)           │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │  File Watching                                                   │  │ │
│  │  │  • chokidar watcher - ~/.claude/skills/, ~/.claude/commands/,    │  │ │
│  │  │    cwd/.claude/skills/, cwd/.claude/commands/, additional dirs   │  │ │
│  │  │  • Bun: usePolling=true, 2s interval (avoids deadlock)           │  │ │
│  │  │  • awaitWriteFinish: 1000ms stability, 500ms poll                │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  │  ┌──────────────────────────────────────────────────────────────────┐  │ │
│  │  │  Debounce & Reload                                               │  │ │
│  │  │  • 300ms debounce - batch multiple changes                       │  │ │
│  │  │  • clearSkillCaches() - clear memoize, conditionalSkills         │  │ │
│  │  │  • clearCommandsCache() - clear commands cache                   │  │ │
│  │  │  • skillsChanged signal - notify subscribers                     │  │ │
│  │  └──────────────────────────────────────────────────────────────────┘  │ │
│  │  NOTE: Dynamic discovered directories are NOT watched!                 │ │
│  └────────────────────────────────────────────────────────────────────────┘ │
│                                                                             │
└─────────────────────────────────────────────────────────────────────────────┘
```

### 4.8 关键流程与失败路径

```text
┌─────────────────────────────────────────────────────────────────────────────┐
│                      Startup Skill Loading Flow                             │
└─────────────────────────────────────────────────────────────────────────────┘

Startup → getSkillDirCommands(cwd)
   │
   ├─→ Check memoize cache (cwd as key ONLY) → HIT? Return cached
   │
   └─→ MISS: Load sources in parallel (Promise.all):
         │
         ├─→ Policy skills (policySettings)
         ├─→ User skills (~/.claude/skills/)
         ├─→ Project skills (cwd/.claude/skills/ + parent dirs up)
         ├─→ Additional dirs (--add-dir)
         ├─→ Legacy commands (~/.claude/commands/ + cwd/.claude/commands/)
         │
         ├─→ For EACH source directory:
         │     │
         │     └─→ loadSkillsFromSkillsDir(dir):
         │           │
         │           ├─→ Scan for SKILL.md files
         │           │
         │           ├─→ For EACH skill:
         │           │     │
         │           │     ├─→ Parse YAML frontmatter
         │           │     │
         │           │     ├─→ getFileIdentity(filePath) → realpath for dedupe
         │           │     │
         │           │     ├─→ parseSkillPaths() if paths frontmatter exists
         │           │     │
         │           │     └─→ createSkillCommand() → PromptCommand object
         │           │
         │           └─→ Separate:
         │                 ├─→ unconditionalSkills → available immediately
         │                 └─→ conditionalSkills → stored in Map, needs activation
         │
         ├─→ Deduplicate by realpath: higher priority source wins for same skill
         │
         ├─→ Return unconditionalSkills
         │
         └─→ Store conditionalSkills in Map, activatedConditionalSkillNames persists


┌─────────────────────────────────────────────────────────────────────────────┐
│                   Dynamic Skill Discovery Flow                              │
└─────────────────────────────────────────────────────────────────────────────┘

Trigger: File operation (Read/Write/Edit) on file at path
   │
   ▼
discoverSkillDirsForPaths([path], cwd)
   │
   ├─→ For each path:
   │     │
   │     ├─→ Traverse UPWARDS from file's dir to cwd (EXCLUDE cwd, already loaded)
   │     │
   │     ├─→ For each ancestor dir:
   │     │     │
   │     │     ├─→ Check if dir/.claude/skills exists
   │     │     │
   │     │     ├─→ Check if already in dynamicSkillDirs Set → YES: Skip
   │     │     │
   │     │     ├─→ isPathGitIgnored(dir)? → YES: Skip
   │     │     │
   │     │     └─→ Add to results
   │     │
   │     └─→ Sort results by depth (DEEPER FIRST)
   │
   ▼
addSkillDirectories(dirs)
   │
   ├─→ Load each discovered directory (similar to startup loading)
   │
   ├─→ Add to dynamicSkills Map (reverse order: shallower dirs first, deeper can override)
   │
   ├─→ Add to dynamicSkillDirs Set
   │
   ├─→ emit skillsLoaded signal
   │
   └─→ clearCommandMemoizationCaches()
   │
   ▼
Skills now visible to model


┌─────────────────────────────────────────────────────────────────────────────┐
│                   Conditional Skill Activation Flow                         │
└─────────────────────────────────────────────────────────────────────────────┘

Trigger: File operation OR explicit call
   │
   ▼
activateConditionalSkillsForPaths(paths, cwd)
   │
   ├─→ Iterate through conditionalSkills Map
   │
   ├─→ For EACH conditional skill:
   │     │
   │     ├─→ Get paths patterns from skill.paths
   │     │
   │     ├─→ For EACH pattern:
   │     │     │
   │     │     ├─→ Create ignore library matcher
   │     │     │
   │     │     └─→ Test against relative paths from paths array
   │     │
   │     ├─→ ANY match? → ACTIVATE:
   │     │     │
   │     │     ├─→ Remove from conditionalSkills Map
   │     │     │
   │     │     ├─→ Add to dynamicSkills Map
   │     │     │
   │     │     ├─→ Add to activatedConditionalSkillNames Set
   │     │     │
   │     │     └─→ Add to activation results
   │     │
   │     └─→ NO match? → Stay in conditionalSkills
   │
   ├─→ Any activations? → emit skillsLoaded signal
   │
   └─→ Return activated skill names
   │
   NOTE: Activated skills NEVER auto-deactivate! They stay in dynamicSkills permanently.
   NOTE: activatedConditionalSkillNames Set survives clearSkillCaches()!


┌─────────────────────────────────────────────────────────────────────────────┐
│                   Skill Execution Flow (Inline + Fork)                      │
└─────────────────────────────────────────────────────────────────────────────┘

SkillTool.call({skill: name, args?: args}, context, canUseTool, parentMessage, onProgress)
   │
   ▼
validateInput()
   │
   ├─→ Strip leading '/' from skill name
   │
   ├─→ Check for _canonical_ prefix → remote skill handling
   │
   ├─→ Check skill exists in getAllCommands() → NO → Error, STOP
   │
   ├─→ Check skill.disableModelInvocation → true? → Error, STOP
   │
   └─→ Check skill.type === 'prompt' → NO → Error, STOP
   │
   ▼
checkPermissions()
   │
   ├─→ Check deny rules first → match? → DENY, STOP
   │
   ├─→ Check allow rules → match? → ALLOW, continue
   │
   ├─→ Check if skill uses ONLY SAFE_SKILL_PROPERTIES → YES → ALLOW, continue
   │
   └─→ Otherwise: ask user
   │
   ▼
recordSkillUsage()
   │
   ▼
Check skill.context:
   │
   ├─→ 'fork'? → Execute Forked:
   │     │
   │     ├─→ prepareForkedCommandContext()
   │     │
   │     ├─→ Create new agentId
   │     │
   │     ├─→ runAgent() - isolated execution with own token budget
   │     │     │
   │     │     └─→ SUCCESS/ERROR → Continue
   │     │
   │     ├─→ extractResultText()
   │     │
   │     ├─→ clearInvokedSkillsForAgent(agentId)
   │     │
   │     └─→ Return tool result with status 'forked'
   │
   └─→ NOT 'fork'? → Execute Inline:
         │
         ├─→ processPromptSlashCommand(skill, args, context)
         │     │
         │     ├─→ Parse and validate arguments
         │     │
         │     ├─→ Replace ${CLAUDE_SKILL_DIR} and ${CLAUDE_SESSION_ID}
         │     │
         │     ├─→ Execute shell !`...` injection?
         │     │     │
         │     │     ├─→ skill.loadedFrom === 'mcp'? → SKIP (security!)
         │     │     │
         │     │     └─→ Otherwise: execute and interpolate result
         │     │
         │     ├─→ addInvokedSkill(skill, context)
         │     │
         │     └─→ Return processed prompt
         │
         ├─→ Tag message with toolUseId
         │
         └─→ Return newMessages for model to continue


┌─────────────────────────────────────────────────────────────────────────────┐
│                   Remote Skill Loading & Execution Flow                     │
└─────────────────────────────────────────────────────────────────────────────┘

Skill({skill: '_canonical_namespace/slug', args: ...})
   │
   ▼
validateInput()
   │
   ├─→ stripCanonicalPrefix() → 'namespace/slug'
   │
   ├─→ getDiscoveredRemoteSkill(slug) → MUST exist in discovered Map
   │
   └─→ Get SkillHub URL from discovered entry
   │
   ▼
loadRemoteSkill(slug, url)
   │
   ├─→ Compute SHA-256 hash of baseUrl + namespace + slug + version
   │
   ├─→ Check cache dir ~/.claude/skill-cache/${hash}/
   │     │
   │     ├─→ EXISTS and has SKILL.md → CACHE HIT → Return from cache
   │     │
   │     └─→ NOT exists → DOWNLOAD:
   │           │
   │           ├─→ Check inFlight Map → same request pending? → Share promise
   │           │
   │           ├─→ SkillHubClient.downloadSkill(url)
   │           │
   │           ├─→ Security checks:
   │           │     │
   │           │     ├─→ assertNoZipSymlinks() - NO symlinks allowed! → FAIL? Throw, STOP
   │           │     │
   │           │     ├─→ assertSafePath() - NO ../, NO absolute, NO backslashes → FAIL? Throw, STOP
   │           │     │
   │           │     ├─→ Max 100 files → OVER? Throw, STOP
   │           │     │
   │           │     └─→ Max 5MB uncompressed → OVER? Throw, STOP
   │           │
   │           ├─→ Extract to cache dir
   │           │
   │           └─→ Return SKILL.md content
   │
   ├─→ logRemoteSkillLoaded()
   │
   ├─→ parseFrontmatter() - strip YAML frontmatter
   │
   ├─→ Replace ${CLAUDE_SKILL_DIR} and ${CLAUDE_SESSION_ID}
   │
   ├─→ addInvokedSkill()
   │
   └─→ Wrap as user message, return


┌─────────────────────────────────────────────────────────────────────────────┐
│                   Skill Change Detection & Reload Flow                      │
└─────────────────────────────────────────────────────────────────────────────┘

skillChangeDetector.initialize()
   │
   ├─→ Collect watch targets:
   │     ├─→ ~/.claude/skills/
   │     ├─→ ~/.claude/commands/
   │     ├─→ cwd/.claude/skills/
   │     ├─→ cwd/.claude/commands/
   │     └─→ --add-dir directories
   │
   ├─→ Start chokidar:
   │     ├─→ Bun: usePolling=true, interval=2000ms (avoids PathWatcherManager deadlock!)
   │     └─→ awaitWriteFinish: stabilityThreshold=1000ms, pollInterval=500ms
   │
   └─→ Ready!


File change detected (chokidar 'change'/'add' event):
   │
   ├─→ Add path to pendingChangedPaths Set
   │
   ├─→ Start/Restart 300ms debounce timer
   │
   └─→ After 300ms quiet:
         │
         ├─→ clearSkillCaches()
         │     │
         │     ├─→ Clear getSkillDirCommands memoize cache
         │     │
         │     ├─→ Clear loadMarkdownFilesForSubdir memoize cache
         │     │
         │     ├─→ Clear conditionalSkills Map
         │     │
         │     └─→ NO: activatedConditionalSkillNames Set survives!
         │
         ├─→ clearCommandsCache()
         │
         └─→ skillsChanged.emit() → notify subscribers to reload


Delete event ('unlink'):
   │
   ├─→ Special handling: vim etc. use delete-rebuild pattern
   │
   ├─→ Create pendingDeletion timer for 6.5s
   │
   ├─→ If 'add'/'change' arrives within window → Cancel timer, treat as normal change
   │
   └─→ Timer expires → Treat as real deletion, reload
```

### 4.9 核心对象生命周期

| 对象/资源 | 所有者 | 创建与初始化 | 共享/隔离 | 持久化 | 重置/失效 | 取消与清理 |
|---|---|---|---|---|---|---|
| getSkillDirCommands缓存 | loadSkillsDir.ts | 首次调用时memoize缓存，仅以cwd为键 | 进程级共享 | 不持久化 | clearSkillCaches()清空，或变更检测时清空 | 无特殊清理 |
| unconditionalSkills | loadSkillsDir.ts | 启动时从目录加载，立即可用 | 进程级共享 | 不持久化 | 缓存清空时重建 | 无特殊清理 |
| conditionalSkills Map | loadSkillsDir.ts | 启动时从目录加载paths条件的技能 | 进程级共享 | 不持久化 | clearSkillCaches()清空 | 激活后从Map移除 |
| dynamicSkills Map | loadSkillsDir.ts | 存储已激活的条件技能+动态发现的技能 | 进程级共享 | 不持久化 | 缓存清空时重建 | 无自动失效 |
| activatedConditionalSkillNames Set | loadSkillsDir.ts | 记录已激活的条件技能名称 | 进程级共享 | 不持久化 | 永不清空（即使clearSkillCaches()也保留！） | 无自动清理 |
| dynamicSkillDirs Set | loadSkillsDir.ts | 记录已动态发现的技能目录 | 进程级共享 | 不持久化 | 缓存清空时不清空（避免重复发现） | 无自动清理 |
| skillsLoaded signal | loadSkillsDir.ts | 模块级信号，通知技能变化 | 进程级广播 | 不持久化 | 无重置 | 无特殊清理 |
| indexCache Map | localSearch.ts | 缓存本地技能索引，键为cwd | 进程级共享 | 不持久化 | 技能重载时隐式失效 | 无特殊清理 |
| discovered Map | remoteSearch.ts | 记录已发现的远程技能，键为slug | 进程级共享 | 不持久化 | 无自动清理 | 无特殊清理 |
| inFlight Map | remoteSkillLoader.ts | 记录进行中的远程技能下载请求 | 进程级共享 | 不持久化 | 请求完成自动移除 | 共享 Promise 不持有租约 |
| cachedActivePaths Map | remoteSkillLoader.ts | 每次公开 load 成功返回后将 destination 计数加一，缓存命中也加一 | 进程级按路径共享计数 | 不持久化 | release 减一，归零删除；未知/零计数路径 no-op | SkillTool 在 post-load `finally` 恰好 release 一次；测试 helper 可清空 |
| 远程技能缓存目录 | remoteSkillLoader.ts | ~/.claude/skill-cache/${sha256}/，存储下载的技能 | 用户级共享 | 持久化；仅无租约条目受 7 天 TTL 与 50 条上限约束 | cache miss 写入前 prune，租约 count>0 跳过；无后台定时清理 | release 后的下一次 prune 可删除；compaction 依赖 finalContent 而非缓存文件 |
| chokidar监听器 | skillChangeDetector.ts | initialize()时创建，监听初始技能目录（不包括动态发现的目录！） | 进程级单例 | 不持久化 | dispose()关闭 | dispose()完整清理 |
| pendingChangedPaths Set | skillChangeDetector.ts | 记录待处理的变更路径 | 进程级共享 | 不持久化 | 每次重载后清空 | 无特殊清理 |
| debounce定时器 | skillChangeDetector.ts | 变更时创建/重启，300ms | 进程级单例 | 不持久化 | 新变更取消旧定时器 | clearTimeout取消 |
| pendingDeletion定时器 | skillChangeDetector.ts | 'unlink'事件时创建，6.5s | 每个删除路径一个 | 不持久化 | 'add'/'change'事件取消定时器，或超时后自然清理 | clearTimeout取消 |
| PromptCommand对象 | loadSkillsDir.ts | createSkillCommand()从SKILL.md创建 | 进程级共享 | 不持久化 | 技能重载时重建 | 无特殊清理 |
| invokedSkills记录 | SkillTool.ts | addInvokedSkill()记录调用的技能 | 按agentId隔离 | 不持久化 | clearInvokedSkillsForAgent(agentId)清理 | fork执行后自动清理 |

**生命周期证据：**
- 缓存与条件激活：`src/skills/loadSkillsDir.ts:638-1058`
- 变更检测：`src/utils/skills/skillChangeDetector.ts:66-280`
- 远程技能缓存：`src/services/skillSearch/remoteSkillLoader.ts:93-190`
- 权限检查与执行：`src/tools/SkillTool/SkillTool.ts:354-933`
- 本地搜索：`src/services/skillSearch/localSearch.ts:68-150`

---

## 5. 失败语义与工程取舍

### 5.1 失败表

| 触发条件 | 检测位置 | 消息/异常如何传播 | 是否重试及上限 | 状态与资源清理 | 调用方可见结果 |
|---------|---------|-----------------|---------------|--------------|-------------|
| 技能目录不存在/不可读 | loadSkillsFromSkillsDir | logError，跳过该目录 | 否 | 无 | 目录不加载，其他继续 |
| SKILL.md不存在/不可读 | loadSkillsFromSkillsDir | logForDebugging(level:warn)，跳过该技能 | 否 | 无 | 技能不加载，其他继续 |
| frontmatter解析失败 | loadSkillsDir内部 | 不明确，可能抛异常 | 否 | 无 | 整个getSkillDirCommands可能失败 |
| realpath失败 | getFileIdentity | 忽略，不用于去重 | 否 | 无 | 可能重复加载 |
| git check-ignore失败 | isPathGitIgnored | 失败开放(不抛异常)，继续加载 | 否 | 无 | 技能仍加载 |
| 远程技能搜索失败 | searchRemoteSkills | catch，返回[]，logForDebugging | 否 | 无 | 本地结果仍可用 |
| 远程技能下载失败 | loadRemoteSkill | 抛异常 | 否(zip fetch无重试) | await 失败不增加租约；inFlight finally 移除 | Skill调用失败 |
| 远程技能 load 后处理失败 | executeRemoteSkill 的 telemetry/frontmatter/替换/结果构造 | 原异常继续传播 | 否 | 立即进入的 `finally` 对 `loadResult.skillPath` release 一次，不释放共享 Promise 内部路径 | Skill调用失败，缓存可在后续 prune 清理 |
| 额外/未知缓存 release | releaseCachedSkill | 不抛异常 | 不适用 | 未知路径 no-op；计数最低归零，不出现负数 | 不影响其他有效路径 |
| zip含symlink | assertNoZipSymlinks | 抛异常"SkillHub package contains a symlink" | 否 | 无 | Skill调用失败 |
| zip含危险路径 | assertSafePath | 抛异常"Unsafe path in skill package: ${path}" | 否 | 无 | Skill调用失败 |
| zip文件过多/过大 | loadRemoteSkill | 抛异常"Skill package has an invalid file count"或超过5MB | 否 | 无 | Skill调用失败 |
| 技能不存在 | SkillTool.validateInput | 返回validation失败，errorCode 2 | 否 | 无 | 用户看到"Unknown skill" |
| disableModelInvocation | SkillTool.validateInput | 返回validation失败，errorCode 4 | 否 | 无 | 用户看到错误 |
| 非prompt技能 | SkillTool.validateInput | 返回validation失败，errorCode 5 | 否 | 无 | 用户看到错误 |
| 权限拒绝 | SkillTool.checkPermissions | 返回deny决定 | 否 | 无 | 用户看到"Skill execution blocked" |
| fork执行失败 | executeForkedSkill | runAgent抛异常会向上抛 | 否 | clearInvokedSkillsForAgent | 用户看到错误 |
| 远程技能未发现 | executeRemoteSkill | getDiscoveredRemoteSkill返回undefined | 否 | 无 | 用户看到错误 |
| 文件监听死锁风险 | skillChangeDetector | Bun下用polling避免 | 不适用 | watcher正确dispose | 系统稳定 |

### 5.2 工程取舍

| 取舍 | 当前选择 | 代价 | 收益 |
|------|---------|------|------|
| 启动加载只返回unconditional | conditionalSkills存储不激活 | 首次技能列表短 | 用户需要相关文件操作后才看到条件技能 |
| 条件技能激活后不自动失效 | activatedConditionalSkillNames持久 | 可能加载不再相关的技能 | 用户激活后一直可见 |
| 远程技能_canonical_前缀 | 避免命名冲突 | 名称长，不够美观 | 明确区分来源 |
| Bun下用polling而非fs.watch | 避免PathWatcherManager死锁 | 性能略低，更多stat调用 | 系统稳定 |
| 变更检测debounce 300ms | 避免频繁重载 | 变更后有延迟 | 防止死锁，减少IO |
| 文件稳定等待1000ms | 避免读写竞争 | 变更后有延迟 | 读取完整文件 |
| remoteSkills条件import | 避免在非ANT环境拉依赖 | 代码稍复杂 | 减小bundle大小 |
| MCP技能不执行shell注入 | 安全优先 | 功能限制 | 防止远程代码执行 |

### 5.3 并发与同步

| 场景 | 机制 | 说明 |
|------|------|------|
| 多来源并行加载 | Promise.all | 各来源独立，互不阻塞 |
| in-flight远程请求去重 | Map存储pending Promise + 每消费者租约计数 | 同一slug+url共享下载；每个 await 成功返回独立加一，release 减一，归零才可 prune |
| 动态发现同步 | skillsLoaded signal + onDynamicSkillsLoaded回调 | 通知其他模块清除缓存 |
| 变更检测单线程 | debounce + 一次性处理所有pending paths | 避免并发重载 |

## 6. 现状验收标准

| 验收项 | 设计行为 | 验证方式 |
|--------|---------|---------|
| 多来源加载 | policy/user/project/additional/legacy/bundled/plugin/MCP/remote正确聚合 | 检查getCommands返回所有来源技能 |
| realpath去重 | 同一文件从不同路径加载只出现一次 | 创建symlink测试 |
| 动态发现 | 文件操作后发现嵌套的.claude/skills目录 | 在子目录创建.claude/skills，编辑文件，检查技能出现 |
| 条件激活 | paths匹配时技能激活 | 创建带paths的技能，编辑匹配文件，检查技能出现 |
| 本地搜索 | 模糊匹配name/description/whenToUse，不重复推荐 | 搜索关键词，检查结果合理 |
| 远程搜索 | 搜索SkillHub，结果带_canonical_前缀 | 搜索测试关键词 |
| inline执行 | 非fork技能正确展开，参数替换，shell注入执行 | 调用带args的技能，检查结果 |
| fork执行 | fork技能在子代理中隔离执行 | 调用context: 'fork'技能 |
| 远程执行 | _canonical_技能下载并执行 | 调用远程技能 |
| 自动重载 | 编辑SKILL.md后技能自动更新 | 修改技能文件，检查是否重载 |
| 权限检查 | 非safe属性技能需要用户确认 | 创建带危险属性的技能，检查权限对话框 |
| MCP安全 | MCP技能不执行shell注入 | 创建MCP技能带!`注入`，检查不执行 |
| 远程缓存 | 同一远程技能第二次加载命中缓存；两个共享/缓存命中消费者分别持租约 | 并发与 cache-hit 测试：第一次 release 后仍 active，第二次后 inactive；download 不重复 |
| 远程缓存清理 | 超过 7 天的 leased path 在 release 前存活，release 后 prune 删除；未知/额外 release 不产生负数 | skillsLifecycle.test.ts 真实 load + utimes + 两次 await prune + 第三次 no-op |
| 远程执行清理 | SkillTool 在 load 后任一步骤失败也释放本次租约 | remoteSkills.test.ts 用本地 HTTP server 与 mock post-load getter 强制失败，active count 归零 |
| 动态目录删除 | 只移除与删除路径相等或为其原生后代的 tracked dir，不误删 sibling-prefix | 使用 `path.join` 的 equal/nested/sibling 用例；Windows 嵌套为代码推导，待 Windows runner |
| zip安全 | 含symlink/../的zip被拒绝 | 构造恶意zip，检查拒绝 |

## 7. 代码与测试证据

### 7.1 核心模块证据

| 设计陈述 | 源码证据 | 测试场景与不变量 | 证据边界 |
|---------|---------|-----------------|-----------|
| 多来源并行加载 | loadSkillsDir.ts 638-803 | 无直接测试 | 测试覆盖不完整 |
| realpath去重 | loadSkillsDir.ts 726-763 | 无直接测试 | 测试覆盖不完整 |
| 动态发现 | loadSkillsDir.ts 861-915 | 无直接测试 | 测试覆盖不完整 |
| 条件激活 | loadSkillsDir.ts 997-1058 | 无直接测试 | 测试覆盖不完整 |
| 本地搜索Fuse.js | localSearch.ts 68-80 | skillSearch.test.ts 81-96 "ranks matching metadata" | 测试存在 |
| 可见性跟踪 | localSearch.ts 135-150 | skillSearch.test.ts 97-113 "tracks both discovery attachments and Skill invocations" | 测试存在 |
| 预取信号 | prefetch.ts 142-161 | skillSearch.test.ts 115-182 "skill discovery prefetch" | 测试存在 |
| 远程技能缓存与租约 | remoteSkillLoader.ts `cachedActivePaths`/`pruneCache`/`loadRemoteSkill` | remoteSkills.test.ts 缓存/失败释放；skillsLifecycle.test.ts aged lease、并发、cache-hit、unmatched release | 本地 HTTP/mock client，非真实 SkillHub；Windows 未运行 |
| zip安全检查 | remoteSkillLoader.ts 48-69 | remoteSkills.test.ts "rejects path traversal"、"rejects symlink entries" | 测试存在 |
| in-flight去重 | remoteSkillLoader.ts `inFlight` | skillsLifecycle.test.ts 两个并发消费者只下载一次且分别持租约 | 测试存在 |
| SkillTool post-load 清理 | SkillTool.ts `executeRemoteSkill` try/finally | remoteSkills.test.ts 强制 load 后 queryTracking getter 抛错，active count 归零 | 本地 mock/offline，无真实 telemetry/provider |
| 动态目录删除包含关系 | skillLifecycle.ts `handleDirectoryDeletion` | skillsLifecycle.test.ts 原生 equal/nested/sibling-prefix | macOS native 实测；Windows `path.relative` 行为为代码推导 |
| SkillTool验证 | SkillTool.ts 354-430 | 无直接测试 | 测试覆盖不完整 |
| 权限检查allowlist | SkillTool.ts 875-933 | 无直接测试 | 测试覆盖不完整 |
| fork执行 | SkillTool.ts 122-289 | 无直接测试 | 测试覆盖不完整 |
| 变更检测debounce | skillChangeDetector.ts 258-280 | 无直接测试 | 测试覆盖不完整 |
| Bun polling | skillChangeDetector.ts 63, 111-133 | 无直接测试 | 测试覆盖不完整 |

### 7.2 现有测试总结

| 测试文件 | 覆盖范围 | 缺口 |
|---------|---------|------|
| skillSearch.test.ts | 本地搜索排名、可见性跟踪、预取信号、kill switch | 实际加载、去重、动态发现、条件激活 |
| remoteSkills.test.ts | 远程搜索注册、缓存、zip安全、SkillTool post-load 失败释放 | 真实 SkillHub/provider、权限检查 |
| skillsLifecycle.test.ts | 动态目录删除、TTL/容量、真实租约、并发/cache-hit 计数、unmatched release | Windows live、远程服务 |

## 8. 文件覆盖与相关子系统

[Coverage](../../architecture/coverage/skills.yaml)

### 8.1 分组职责

| 分组 | 主拥有职责 | 相关测试或共享证据 | 不拥有的相邻文件 |
|------|-----------|-------------------|----------------|
| skills-load | 目录技能加载、frontmatter解析、动态发现、条件激活 | (无直接测试，功能在skillSearch间接涉及) | src/utils/markdownConfigLoader.ts (legacy commands) |
| skills-bundled | 内置技能注册、带files技能的提取 | 无 | (独立，无相邻) |
| skills-mcp | MCP技能集成 | mcp相关测试 | (归属mcp spec) |
| skill-tool | SkillTool实现、inline/fork执行、权限检查 | remoteSkills.test.ts 的远程 post-load 失败释放 | processPromptSlashCommand (归属query-core) |
| discover-skills-tool | DiscoverSkillsTool实现 | 无 | (独立) |
| skill-search-local | 本地技能索引、Fuse搜索、可见性 | skillSearch.test.ts | (独立) |
| skill-search-remote | 远程搜索、缓存、加载、SkillHub | remoteSkills.test.ts、skillsLifecycle.test.ts 的缓存租约/清理用例 | (独立) |
| skill-search-prefetch | 预取触发、query构建、write pivot | skillSearch.test.ts | (独立) |
| skill-change-detector | 文件监听、变更检测、自动重载 | 无 | (独立) |

### 8.2 相关子系统

- **query-core**: processPromptSlashCommand、getCommands聚合入口
- **plugins**: getPluginSkills、getBuiltinPluginSkillCommands
- **mcp**: MCP技能集成
- **tool-framework**: ToolUseContext、SkillTool/DiscoverSkillsTool作为工具实现

## 9. 改进建议

| 优先级 | 触发场景与证据 | 建议方向 | 回归风险 | 验收方式 | 工作量 | 置信度 |
| --- | --- | --- | --- | --- | --- |
| P0 | 条件技能激活后无失效机制，可能长期停留在dynamicSkills中，即使相关文件已不存在 | 增加条件技能失效机制: 定期重检或文件变更时重检paths是否仍匹配 | 中(需谨慎处理已激活状态) | 激活条件技能，删除匹配文件，检查技能是否失效或提示用户 | M | 已证实(基于代码阅读) |
| P3 | Windows 反斜杠嵌套 unlinkDir 修复由 `path.relative` 语义与 macOS native 测试推导，尚无 Windows runtime 证据 | 在 Windows runner 重跑 equal/nested/sibling-prefix，并验证 watcher 提供的原生路径形式 | 低(仅路径包含判断) | 嵌套目录被移除、兄弟前缀保留，动态技能同步注销 | S | 代码推导，待运行验证 |
| P0 | 条件技能激活失败路径不明确，parseSkillPaths失败等情况无声跳过 | 增加条件技能加载/激活的可观测性，logForDebugging详细信息 | 低(仅加日志) | 构造错误paths frontmatter，检查日志有输出 | S | 已证实(基于代码阅读) |
| P1 | 动态发现仅检测.claude/skills目录存在，不检测其中技能的增删改 | 对动态发现的目录也启动chokidar监听 | 中(需管理多个watcher) | 在动态发现的目录中增删技能，检查自动重载 | M | 已证实(基于代码阅读) |
| P1 | getSkillDirCommands是memoize单一cwd键，实际可能有不同的additional dirs/环境变量组合 | 更精确的memoize键，包含所有影响结果的参数 | 低(仅缓存更精确) | 改变环境变量，检查缓存正确失效 | S | 已证实(基于代码阅读) |
| P2 | 技能搜索结果无相关性分数显示，用户不知道为什么推荐某个技能 | 在skill_discovery附件中可选包含score，UI中可选显示 | 低(仅增信息) | 搜索技能，检查结果有分数(若实现) | M | 设计推断 |
| P1 | `docs/STATUS.md` 记录 canonical `skillPath=destination` 后续被 `dirname()` 误算，旧 load 清理可能删除同 cwd 的新 Promise，空 write-pivot 也可能重复触发 | 统一 canonical base directory，并以 Promise 身份保护缓存清理；空结果按输入信号去重 | 高：路径变化会影响技能加载、权限和遥测；缓存修改会影响并发发现 | 增加 canonical 加载集成、旧/新 load 交错完成、无附件 write-pivot 重复信号测试；三者均不得产生错误路径或重复工作 | M | 待运行验证（先补失败适配测试） |
| P2 | 技能重载时无平滑过渡，可能导致正在执行的技能上下文变化 | 重载时保留旧版本，新会话用新版本 | 高(复杂度增加) | (建议但非紧急) | L | 设计推断 |
| P2 | 无技能依赖/组合机制，技能无法调用其他技能 | 设计技能间调用机制(安全前提下) | 高(复杂度和安全风险) | (建议但非紧急) | L | 设计推断 |
| P2 | 无技能版本管理和升级提示 | 增加version frontmatter的使用，支持提示更新 | 低(仅增信息) | (建议但非紧急) | M | 设计推断 |

## 边界疑虑总结

1. **符号链接重复**: realpath去重依赖于文件系统支持，某些文件系统可能不可靠
2. **gitignored不一致**: 启动加载不检查gitignore，动态发现检查，可能不一致
3. **条件技能激活持久**: activatedConditionalSkillNames跨缓存清除，可能与期望不符
4. **Bun polling**: 仅在Bun下用polling，其他环境仍用fs.watch，可能仍有罕见死锁
5. **远程技能缓存清理边界**: 7 天 TTL/50 条上限只在 cache miss 写入前执行，不是后台任务；未配对 release 会推迟清理，未知/额外 release 则安全 no-op
6. **Windows 删除验证边界**: `path.relative`/`sep` 在 Windows 可识别反斜杠嵌套路径，但本轮仅 macOS native 测试，未声称 Windows live
7. **错误路径不透明**: 很多失败仅logForDebugging，用户看不到具体错误

---

## 决策证据与验证

### 官方文档证据

**Claude Code 技能系统文档**（截至2026-11）：
- 技能格式：目录名/SKILL.md，YAML frontmatter
- 支持的frontmatter字段：name, description, whenToUse, allowedTools, hooks, paths, context
- 条件技能paths使用gitignore语法
- 技能来源优先级：policy > user > project > additional > legacy > bundled > plugin > MCP > remote
- claude.ai 账号同步技能在终端会话启动时下载到 `~/.claude/skills/synced/`，会话运行中检查发现新增、编辑或关闭时，无需重启即可添加、更新或移除（文档注明 v2.1.273+）
- 上述账号同步契约与 flash 的 SkillHub 远程搜索/版本缓存是不同来源和生命周期；官方文档未给出 SkillHub cache TTL、容量上限或 lease/release 协议

**证据来源**：
- 官方 [Skills](https://code.claude.com/docs/en/skills.md)，尤其 `How synced skills behave` / `Where synced skills load`
- 项目README.md技能章节、代码注释与内置技能示例（.claude/skills/）

### 上游二进制验证

对本机 `/opt/homebrew/bin/claude`（`claude --version` = 2.1.212）执行：
```
strings /opt/homebrew/bin/claude | rg -o 'SkillHub|/api/v1/skills/|skill-cache|remoteSkillLoader'
```

实际无匹配输出。旧文所列 `SkillHubClient`、`CACHE_MAX_ENTRIES`、`CACHE_TTL_MS` 为上游证据不成立，予以纠正；flash 的 SkillHub 缓存、50 条/7 天清理和租约计数均声明为 flash 自造设计，不声称来自上游。external-stubs 也未定义该协议。

### 本地源代码证据

**缓存键演进（B3-skills-01）**：
- 原始实现：仅cwd作为缓存键
- 当前实现：skillCacheKey包含cwd、additionalDirs、remote、bare模式、环境变量
- 文件：`src/skills/skillLifecycle.ts` 21-31行

**动态目录监听（B3-skills-02）**：
- 原始实现：动态发现目录不监听
- 当前实现：watchNewDynamicDirs跟踪动态发现目录，unwatchDir在删除时清理
- 文件：`src/utils/skills/skillChangeDetector.ts` 299-321行

**远程缓存边界（B3-skills-04、B3-skills-08）**：
- 原始实现：无 TTL、无条目限制；后续曾加入 50 条/7 天与 active Set，但内部 load 永久 add、生产无 release，导致限制实际失效
- 当前实现：`CACHE_MAX_ENTRIES=50`、`CACHE_TTL_MS=7天`；`cachedActivePaths: Map<string, number>` 对每个公开成功返回计数，prune 两处均只保护 count>0
- 不变量：每次成功的 `loadRemoteSkill` 返回对应恰好一次 `releaseCachedSkill`；共享 in-flight 的内部 load 不 add/release；未知或额外 release 为 no-op，计数不为负
- 文件：`src/services/skillSearch/remoteSkillLoader.ts`、`src/tools/SkillTool/SkillTool.ts` 的 `executeRemoteSkill`

**目录删除包含关系（B3-skills-09）**：
- 原始实现：`dir === dirPath || dir.startsWith(dirPath + '/')`，Windows 反斜杠后代不匹配
- 当前实现：以原生 `path.relative` 判断相等/后代，并排除 `..`、`..${sep}` 前缀及绝对 relative 结果
- 文件：`src/skills/skillLifecycle.ts`；macOS native 测试通过，Windows 嵌套仍为代码推导边界

**并发加载去重（B3-skills-05）**：
- 实现：inFlight Map跟踪进行中的请求，相同slug+url共享Promise
- 文件：`src/services/skillSearch/remoteSkillLoader.ts` 265-279行

---

## 生命周期详细说明

### 1. 启动加载生命周期

```
启动 → initialize()
  ↓
getWatchablePaths() 收集监听目录
  ↓
chokidar.watch() 开始监听
  ↓
getSkillDirCommands(cwd) 首次加载
  ├─ memoize检查（skillCacheKey）
  ├─ 并行加载多来源
  ├─ realpath去重
  ├─ 分离unconditional/conditional
  └─ 返回unconditional技能
  ↓
getBundledSkills() 内置技能
  ↓
getPluginSkills() 插件技能
  ↓
getMcpSkills() MCP技能
  ↓
聚合 → getCommands()
```

**关键状态**：
- `initialized: boolean` - 是否已初始化
- `watcher: FSWatcher | null` - 文件监听器
- `getSkillDirCommands.cache` - 加载结果缓存

**清理触发**：
- `skillChangeDetector.dispose()` - 完整清理
- `clearSkillCaches()` - 仅清除缓存，保留激活状态

### 2. 动态发现生命周期

```
文件操作（Read/Write/Edit）
  ↓
discoverSkillDirsForPaths(paths, cwd)
  ├─ 向上遍历到cwd（不含cwd）
  ├─ 检查dir/.claude/skills存在
  ├─ 检查gitignore
  ├─ 记录到dynamicSkillDirs
  └─ 按深度排序
  ↓
addSkillDirectories(dirs)
  ├─ 并行加载目录
  ├─ 反向处理（浅→深）
  ├─ trackSkillDir记录
  ├─ 加入dynamicSkills
  └─ emit skillsLoaded
  ↓
watchNewDynamicDirs() 开始监听新目录
  ↓
clearCommandMemoizationCaches()
  ↓
技能对模型可见
```

**关键状态**：
- `dynamicSkillDirs: Set<string>` - 已发现目录
- `dynamicSkills: Map<string, Command>` - 动态技能
- `trackedDirs: Map<string, TrackedSkillDir>` - 跟踪的目录

**清理触发**：
- `unlinkDir`事件 → handleDirectoryDeletion → unwatchDir
- `clearDynamicSkills()` - 测试重置
- 目录删除 → 技能移除 + unwatch

### 3. 条件激活生命周期

```
文件操作或显式调用
  ↓
activateConditionalSkillsForPaths(paths, cwd)
  ├─ 遍历conditionalSkills
  ├─ ignore库匹配paths
  ├─ 匹配成功：
  │   ├─ conditionalSkills删除
  │   ├─ 加入dynamicSkills
  │   ├─ 记录activatedConditionalSkillNames
  │   └─ emit skillsLoaded
  └─ 返回激活名称列表
  ↓
技能永久激活（会话内）
```

**关键状态**：
- `conditionalSkills: Map<string, Command>` - 待激活技能
- `activatedConditionalSkillNames: Set<string>` - 已激活名称

**失效机制**：
- 当前：无自动失效，永久保留
- 手动：removeDynamicSkill + deactivateConditionalSkill
- 缓存清除：clearSkillCaches也清除activatedConditionalSkillNames（2026-11更新）

### 4. 远程技能生命周期

```
Skill调用（_canonical_前缀）
  ↓
loadRemoteSkill(slug, url)
  ├─ 检查 inFlight Map（同一 slug+url 共享一个内部 Promise）
  ├─ 内部 load() 计算 SHA-256 缓存键；此层不获取租约
  ├─ 缓存命中：读取内容/metadata 并 touch
  │   └─ 缓存未命中：pruneCache() → 下载 → ZIP 安全检查 → 原子解压
  ├─ 每个消费者 await 共享 Promise 成功
  │   └─ cachedActivePaths[result.skillPath] += 1（命中与未命中均加一）
  └─ 返回技能内容；失败返回不加一
  ↓
executeRemoteSkill 立即进入 try
  ├─ telemetry
  ├─ parseFrontmatter + 替换变量
  ├─ addInvokedSkill(commandName, skillPath, finalContent)
  └─ 构造 inline 结果
  ↓
finally: releaseCachedSkill(loadResult.skillPath) 恰好一次
  ├─ 计数 >1：减一，路径仍 active
  └─ 计数 =1：删除计数，路径可参与后续 prune
  ↓
下次 cache miss 前 pruneCache：仅对 count=0/不存在执行 TTL + 50 条上限
```

**关键状态**：
- `inFlight: Map<string, Promise>` - 进行中请求；共享 Promise 本身不代表租约
- `cachedActivePaths: Map<string, number>` - 每个 destination 的消费者租约计数；`getActivePathsCount()` 返回不同 leased path 数，`isPathActive()` 仅检查 count>0
- `discovered: Map` - 已发现远程技能
- `invokedSkills` - 保存已经转换的 `finalContent`；compaction 恢复不读取缓存文件，因此 release 后允许清理

**清理触发与不变量**：
- 每次成功的公开 `loadRemoteSkill` 返回必须对应恰好一次 release；SkillTool 的成功和 post-load 失败都经同一 finally
- 未知路径、已归零路径的额外 release 均为 no-op，不产生负数，也不影响其他路径
- `pruneCache()` 先清 TTL 过期条目，再按 mtime 裁到 50；两处 active 检查均只跳过 count>0
- 清理没有后台定时器；如果之后不再发生 cache miss，过期条目会继续留盘

### 5. 文件变更重载生命周期

```
chokidar事件（add/change/unlink）
  ↓
handleChange(path)
  ↓
scheduleReload(path)
  ├─ 加入pendingChangedPaths
  ├─ 清除旧debounce timer
  └─ 设置新timer（300ms）
  ↓
Debounce到期
  ↓
executeConfigChangeHooks() 检查是否阻断
  ├─ 阻断：log并返回
  └─ 继续：
      ├─ clearSkillCaches()
      ├─ clearCommandsCache()
      ├─ resetSentSkillNames()
      └─ skillsChanged.emit()
  ↓
监听器清除各自缓存
  ↓
下次调用重新加载
```

**关键状态**：
- `pendingChangedPaths: Set<string>` - 待处理路径
- `reloadTimer: Timer | null` - debounce定时器
- `disposed: boolean` - 是否已清理

**清理触发**：
- `skillChangeDetector.dispose()` - 关闭watcher + 清除timer
- `resetForTesting()` - 测试重置

### 6. 会话退出清理

```
进程退出或显式调用
  ↓
registerCleanup回调触发
  ↓
skillChangeDetector.dispose()
  ├─ watcher.close()
  ├─ clearTimeout(reloadTimer)
  ├─ pendingChangedPaths.clear()
  ├─ watchedDynamicDirs.clear()
  └─ skillsChanged.clear()
  ↓
其他系统清理
  ↓
进程退出
```

**保证**：
- dispose幂等，可多次调用
- cleanup回调在 graceful exit时触发
- 不保证在 SIGKILL时执行

---

## 回滚计划

### 需要回滚的场景

1. **缓存键变更导致性能问题**
   - 检测：启动时间增加 > 50%
   - 回滚：修改skillCacheKey仅使用cwd
   - 文件：src/skills/skillLifecycle.ts

2. **动态目录监听导致文件描述符耗尽**
   - 检测：EMFILE错误
   - 回滚：移除watchNewDynamicDirs调用
   - 文件：src/utils/skills/skillChangeDetector.ts

3. **远程缓存清理导致缓存颠簸**
   - 检测：缓存命中率 < 50%
   - 回滚：增加CACHE_MAX_ENTRIES或CACHE_TTL_MS
   - 文件：src/services/skillSearch/remoteSkillLoader.ts

4. **条件技能自动失效破坏用户体验**
   - 检测：用户投诉技能消失
   - 回滚：恢复activatedConditionalSkillNames跨缓存持久
   - 文件：src/skills/loadSkillsDir.ts

### 回滚验证步骤

1. 运行完整测试套件：`bun run test`
2. 运行类型检查：`bun run typecheck`
3. 运行构建：`bun run build`
4. 手动测试核心技能场景
5. 验证缓存命中率恢复

## PR #20 恢复整改实录：B3-skills-07（2026-11-30）

### 实际决策、owner 与失败路径

`skillChangeDetector.initialize()` 是 watcher 与 dynamic callback 的唯一注册 owner。实际实现将既有 `onDynamicSkillsLoaded` 注册块移动到 `initialized = true` 之后、`getWatchablePaths()` 之前，因此空静态 watch-path 的 early return 不再跳过动态事件订阅。

| 场景 | 实际契约 | 失败/清理边界 |
|---|---|---|
| 无 static watch paths，动态 skill 首次加载 | callback 清 command memoization caches、发出 `skillsChanged`、调用 `watchNewDynamicDirs()`；subscriber 收到 `changed` | 不创建空 watcher；return 是 watcher no-op，不是动态通知 disabled |
| 有 static watch paths | 保持既有 Chokidar watcher、事件和动态目录监听顺序 | 不新增第二份 callback 注册，不扩大 watcher 机制 |
| unsubscribe/dispose | 测试退订并 dispose，恢复 cwd/HOME/CLAUDE_CONFIG_DIR 和 additional-directory 状态 | 临时目录递归删除；不遗留全局测试状态 |

实现只移动既有注册块，见 `src/utils/skills/skillChangeDetector.ts`，提交 `377103d`。

### 实际 RED → GREEN

```bash
bun --cwd /tmp/flash-restore-pr20.bMLYuP test tests/skillsLifecycle.test.ts --timeout 10000
```

生产代码未改时退出 1，25 pass / 1 fail；新用例 `expect(events).toEqual(['changed'])` 实际为 `[]`，直接证明 empty-static-path return 阻断注册。修复后同一命令退出 0，26 pass / 0 fail / 69 assertions。

Adjacent 命令 `bun --cwd /tmp/flash-restore-pr20.bMLYuP test tests/commandsFramework.test.ts tests/plugins.integration.test.ts --timeout 15000` 退出 0，分别为 7 pass / 30 assertions 和 10 pass / 21 assertions。`bun run --cwd /tmp/flash-restore-pr20.bMLYuP typecheck` 退出 0；完整 `bun run --cwd /tmp/flash-restore-pr20.bMLYuP test` 退出 0，无 `Failed test files`，保留三个既有 skip。

**证据边界**：本地生产事件链、临时目录与 offline suites；未做远程 skill live。Finding 在合并前保持 in-review，不标 verified。
