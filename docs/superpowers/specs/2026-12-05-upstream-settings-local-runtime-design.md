---
id: upstream-settings-local-runtime
batch: 2
title: WP1-A：Settings、配置路径与持久化环境运行时
date: 2026-12-05
status: approved
---

# WP1-A：Settings、配置路径与持久化环境运行时

## 1. 问题与约束

WP1 审计中的四个本地运行时条目仍存在真实行为缺口：

- `setting:env`：已有 managedEnv/caCerts 消费者，但来源例外、保存后删除恢复和部分 OTEL 语义不完整。
- `env:CLAUDE_CONFIG_DIR`：已有真实 getter，但缺绝对路径校验、启动固定和迁移防护。
- `env:CLAUDE_CODE_PROJECT_DIR_NAME`：没有真实消费者。
- `env:CLAUDE_ENV_FILE`：已有父进程/hook/Bash 消费者，但 PowerShell 持久化变量不完整。

约束：不使用 schema、env 字符串或假断言冒充实现；不读取真实 HOME/凭据；不执行未授权外部服务；不新增第二套配置解析器；不改变其他 WP1 条目。

## 2. 设计理由与备选方案

| 方案 | 内容 | 取舍 | 决策 |
|---|---|---|---|
| A：现有模块中的窄共享接口 | 复用 envUtils、managedEnv、sessionEnvironment、sessionStorage、memdir 和 shell provider | 改动小、调用链清晰；需谨慎处理缓存失效 | **采用** |
| B：统一 EnvironmentRuntime 服务 | 新服务集中管理配置路径、env、脚本和 shell 注入 | 边界集中，但需替换大量调用，引入无关重构 | 不采用 |
| C：四条分别独立实现 | 每个消费者自行解析 | 初期直观，但来源、路径和 Bash/PowerShell 行为易分叉 | 不采用 |

### 决策证据表

| 决策 | 证据 |
|---|---|
| 配置根目录启动固定 | 2.1.311 native `settings_moved`、`relative_config_home` 与存储后端防护 |
| 配置目录使用独立启动预解析 | 官方冻结 `env:CLAUDE_CONFIG_DIR` 允许 shell/user/managed；native 存储路径与运行中 `settings_moved` 防护要求先定向读取并固定该键，普通环境应用不能再次移动它 |
| 全文件与 launch-only 忽略规则 | native `ebn()` 使用 `U` 与 `K()`；`Vl` 仅服务未验证 managed 投影，不能误用为通用 settings.env 黑名单。`CLAUDE_CODE_TRANSCRIPT_LOCAL_GC` 仅在 managed 真值时有例外 |
| project/local OTEL 例外的 launch 保护 | native `_ur()` 检查启动环境/flag/managed 的同名键；普通 user 值仍可覆盖 shell，但 project/local 的 off 例外不行 |
| SDK 栈式环境所有权 | WP1 dist 运行中冲突、idle takeover 往返与 hooks terminal-error/setup-failure 证据；兼容检查在 env 写入前完成 |
| 全局配置路径与 watcher 所有权 | `wp1GlobalConfigIsolation.test.ts` 的 pin/default/OAuth/legacy/非法文件用例与 `wp1GlobalConfigWatcherRace.test.ts` 的延迟 A→B 竞态 |
| 宿主网络状态按 lease 恢复 | `wp1ProxyReset.test.ts` 的 Axios 快照、Bun 无 dispatcher、宿主中途更换 dispatcher 与异常 finally 恢复 |
| cleanup 重试、共享 watcher 与逐字段 baseline | `wp1CleanupRegistry.test.ts` 的失败项重试/共享 scope，以及真实 release 路径 P0/A0/H1 逐字段恢复测试 |
| 隔离 HOME 与 auto-memory | Bun 运行时 HOME 红测、dist 默认 pin，以及 `~/memory` 当前 HOME 展开测试 |
| 项目名白名单 | native `I=/^[A-Za-z0-9_-]{1,64}$/`、`S=/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i` |
| PowerShell 使用变量映射 | 冻结 env-vars 的 PowerShell persisted variables 语义及任意命令执行边界 |
| 四条均可离线验收 | WP1 审计的 externalEvidence 与本 spec 的隔离测试设计 |

三层证据：官方冻结 `inventory.json`；精确二进制 `/tmp/wp1-upstream/package/claude`（SHA-256 `85d8c08707fcfd1e78ffa0204eefbc6ec9e4fe22f375fb2767ef85d957ed3161`）；本仓库 settings、存储、环境脚本与 shell 实现。

## 3. 目标与非目标

### 目标

将 `setting:env`、`env:CLAUDE_CONFIG_DIR`、`env:CLAUDE_CODE_PROJECT_DIR_NAME`、`env:CLAUDE_ENV_FILE` 全部真实接线，在独立评审后转 aligned。矩阵由 93 aligned / 620 ignored 变为 **97 aligned / 616 ignored**，原始 620-ID origin 不变，roadmap 与 final 校验均为 0 diagnostics。

### 非目标

- 不实现 WP1-B 的 managedSourcesBehavior/parentSettingsBehavior。
- 不实现 WP1-C 的 policyHelper.*。
- 不重写其他已 aligned 配置，不做无关 UI 重构。
- 不把协议 fake、test.skip 或未执行的外部平台行为写成通过。

## 4. 架构、模块与数据流

### 4.1 架构与资源边界图

```text
启动环境 / user / managed 启动配置
  │
  ▼
ConfigHome 解析与固定（envUtils）
  │
  ├──► settings / plugins / transcript / auto-memory
  │
  ├──► 项目目录名 helper ──► projects/<name>（sessionStorage + memdir 共用）
  │
  └──► settings.env（managedEnv）
           │
           ▼
       来源过滤 → launch 优先 → 启动/保存后应用 → 修改/删除恢复

CLAUDE_ENV_FILE 父进程文件 + hook 文件
  │
  ▼
sessionEnvironment：排序、读取、path/mtimeMs/ctimeMs/size 失效、失败不缓存
  │
  ├──► Bash provider：在真实 shell 中执行持久化脚本
  └──► PowerShell provider：解析受支持 export → 子进程环境映射
```

资源边界：配置目录、临时目录、transcript、auto-memory、settings 文件、环境脚本、子进程环境、缓存和终端状态均由明确所有者管理。测试只能使用隔离临时目录。

### 4.2 关键流程与失败路径

**配置目录**

```text
进程环境 / user / managed 启动配置中的 CLAUDE_CONFIG_DIR 定向预读取
→ 校验非空绝对路径
→ NFC 规范化
→ 固定 ConfigHome，并清理预读取产生的 settings 缓存
→ 从固定位置加载其余设置，所有存储消费者使用同一路径
→ 普通 settings.env 应用永远忽略 CLAUDE_CONFIG_DIR
→ 运行中变化只记录需重启诊断，不迁移、不切换后端
```

launch 环境 > managed > user；project/local 和运行中编辑不能移动配置根目录。原始来源和写回目标必须保留。CLI 在 `init()` 中先定向解析并固定 ConfigHome，再验证目标全局配置；旧 HOME 的损坏文件不能阻挡有效重定向，目标损坏文件仍 fail-closed。

Agent SDK 在应用 `options.env` 后、解析 session/transcript 前固定 ConfigHome 和项目名。重叠 query 使用栈式环境所有权：cwd、settingSources、ConfigHome/OAuth/HOME 等配置作用域键必须一致；运行中的环境不可被替换。尚未执行的新 query 可接管不同的非配置 env，关闭当前所有者时恢复上一所有者的 env/settings；非当前所有者关闭不得回滚他人现场。最后一条 query 才恢复宿主快照并解除本 lease 创建的 pin，CLI 已有 pin 不归 SDK lease 释放。

项目目录名在 CLI 启动时随 ConfigHome 一起固定；SDK 中由同一 pin 与包含 configDir/projectName 的缓存键隔离。全局 `.claude.json` 的路径、内容 cache 和 watchFile 以当前真实路径和 OAuth suffix 为主键；默认 ConfigHome 的全局文件仍位于 `$HOME/.claude.json`，不能嵌套为 `$HOME/.claude/.claude.json`。cache hit 也确保 watcher 运行，重定向文件必须重新验证。watcher 使用进程共享 cleanup scope，任何单条 query 都不能停止它；只有进程级 shutdown 清理。scoped handler 只有成功后才移除，失败可重试。

恢复宿主 env 后重建 CA/mTLS/proxy agent，并恢复 lease 记录的宿主 axios defaults 与 undici dispatcher；若宿主在 lease 中主动替换，只有当前值仍属于本模块时才恢复，且后续重配必须刷新 baseline，不能用旧快照覆盖新宿主状态。

**项目目录名**

```text
检测显式 CLAUDE_CONFIG_DIR
→ 读取 PROJECT_DIR_NAME
→ 校验允许字符和 Windows 保留名
→ transcript 与 auto-memory 共用 projects/<name>
```

无效、空值、路径分隔符或保留名回退到原工作目录派生名。settings 文件中的同名 env 不应用。

**settings.env**

```text
启用来源读取
→ 上游忽略清单过滤
→ launch/Desktop/runner 已设键保护；普通 shell 值可被 settings 覆盖
→ managed > flag > user；project/local 在信任后或 print 模式
→ 启动及保存变更后应用
→ 修改写新值；删除恢复启动原值或删除该键
→ 清理相关缓存并重建需要的客户端/agent
```

project/local 的 OTEL 例外仅允许：三个 exporter selector 的 `none`，以及 `OTEL_LOG_USER_PROMPTS`、`OTEL_LOG_TOOL_CONTENT`、`OTEL_LOG_TOOL_DETAILS` 的 off 值。这些值可覆盖 user，但在信任前后都不能覆盖 launch、flag 或 managed。

**CLAUDE_ENV_FILE**

```text
父进程文件
→ setup/sessionstart/cwdchanged/filechanged hook 文件
→ 固定顺序读取
→ path + mtimeMs + ctimeMs + size 检查与缓存
→ Bash 执行或 PowerShell 变量映射
→ 更新、清空、删除时失效
```

读取失败、清空和删除不得沿用旧值。权限变化由 ctimeMs 识别；任何目录/内容读取失败都不写入缓存，恢复后可立即重试。失效代数阻止旧异步读取在清理后重新写回。日志只记录路径、键名、行号或元数据，不记录变量值。

### 4.3 核心对象生命周期七列表

| 对象 | 创建 | 读取/运行 | 更新 | 失败 | 释放/清理 | 证据 |
|---|---|---|---|---|---|---|
| ConfigHome | 启动来源解析后创建 | 所有存储消费者读取 | 仅下次启动重建 | 空/相对/迁移均不切换 | 进程结束或最外层 SDK lease 结束 | 路径与迁移测试 |
| SDK 环境 lease | 首条 query 初始化 | 栈式当前所有者执行，兼容重叠 query 共享 | 所有者增减，当前关闭恢复上一所有者 | 运行中冲突或配置冲突在写入前 fail-closed | 最后一条 query 恢复宿主 env、pin、agent 和 cache | 重叠/冲突/连续 dist 与 hooks 测试 |
| 项目目录名 | 启动环境读取 | transcript/auto-memory 共用 | 下次启动或明确重建 | 非法值回退默认 | 缓存随输入失效 | 双消费者测试 |
| settings-owned env 键 | 首次应用时登记 | 当前进程与子进程读取 | 修改/删除时更新或恢复 | 非法项不应用 | 删除时恢复启动原值 | managedEnv 行为测试 |
| 环境脚本快照 | 父文件+hook 文件读取 | Bash/PowerShell 命令使用 | path/mtimeMs/ctimeMs/size 或 hook 事件失效 | 读取失败不沿用旧值且不缓存失败 | 清空/删除/session 清理，代数阻止旧写回 | provider/权限恢复/集成测试 |
| PowerShell 变量映射 | 解析受支持 export | 子进程环境注入 | 新快照重建 | 非法行跳过且不执行 | 子进程结束 | 解析与 spawn 测试 |
| 设置写入事务 | 读取原始来源快照 | clone 后写回 | 成功才替换缓存 | 写失败回滚且缓存不污染 | 文件句柄/锁释放 | 写失败回归测试 |

## 5. 失败语义与工程取舍

### 5.1 `setting:env`

- 保持 object<string,string>，空字符串合法；非字符串项不应用。
- 变量名使用 shell 安全标识符；非法项记录键名并跳过。
- 使用上游 Variables ignored in env 精确清单，不以现有 SAFE_ENV_VARS 代替。
- 普通 user/flag/managed 值可覆盖 shell；Desktop/BYOC runner 的启动键及宿主显式登记键优先，Windows 按大小写不敏感比较。日志不包含值。
- user/flag/managed 在启动时及保存后应用；project/local 只在信任后或 print 模式应用。
- 保存变更处理新增、修改、删除和来源优先级变化；删除不能残留旧值。
- 保留 SSH tunnel、host-managed provider、Desktop spawn-env 保护。

### 5.2 `env:CLAUDE_CONFIG_DIR`

- 默认 `~/.claude`，仅接受非空绝对路径并做 NFC 规范化。
- 通过独立启动预解析支持启动环境和允许的 user/managed 配置；project/local 不得设置。该键虽由启动预解析定向读取，仍必须从普通 settings.env 应用集合排除，不能经 `Object.assign(process.env, …)` 或运行中保存路径生效。
- 配置根目录用于创建存储后端后固定；运行中检测到不同值时记录不含路径值的需重启警告。SDK 重叠 query 共享最外层 lease，冲突配置 fail-closed，最后一条 query 才清理。
- 不把变化后的路径交给旧后端，不自动复制历史、插件或凭据。

### 5.3 `env:CLAUDE_CODE_PROJECT_DIR_NAME`

- 只在显式设置 CLAUDE_CONFIG_DIR 时启用。
- 只接受 `[A-Za-z0-9_-]{1,64}`；拒绝 `con/prn/aux/nul/com0–9/lpt0–9`（不区分大小写）。
- `.`、`..`、斜杠、反斜杠、空白和其他字符均不合法。
- 无效值使用原工作目录派生名，不报错退出、不创建任意目录。
- transcript 和 auto-memory 使用同一解析结果；settings.env 永不提供该值。多 worktree 发现直接扫描显式 projects/<name>，auto-memory cache key 包含有效完整路径 override，`~/` 使用当前 query 的 HOME/USERPROFILE 展开。

### 5.4 `env:CLAUDE_ENV_FILE`

- 父进程文件先读取，hook 文件按 setup → sessionstart → cwdchanged → filechanged 及索引排序。
- Bash 保持在同一真实 shell 中于每条命令前应用，不破坏现有 cwd/退出码处理。
- PowerShell 只解析支持的 `export NAME=value` 和常用单双引号形式；双引号内未转义的 `$`、反引号、引号、反斜杠和 NUL 均拒绝，转义形式按字面量处理。命令替换、函数、重定向和任意命令不得执行。
- 不能解析的行记录行号并跳过；缺失文件、读取失败和空文件不产生环境变量。
- 缓存识别 path/mtimeMs/ctimeMs/size；hook 更新、cwd 清理、清空和删除后不得复用旧脚本。读取失败不缓存，恢复后立即重试。

### 5.5 通用失败规则

非法高优先级来源不得通过容错降低安全策略；写设置前 clone，写失败回滚；非法路径、非法变量名、无法解析的脚本行和外部服务错误都不能产生虚假成功或泄漏 secret。

## 6. 现状验收标准

每项 aligned 必须同时具备六维证据、真实消费者、成功/失败测试和生命周期证据。至少观察：

- settings.env 修改/删除后，子进程读到新值或恢复启动原值。
- project/local 不能在未信任时写敏感变量，也不能覆盖 launch 环境。
- 项目名不能逃逸 projects/，transcript 与 auto-memory 使用同一项目键。
- 清空 CLAUDE_ENV_FILE 或 hook 文件后，下一条命令不再使用旧变量。
- PowerShell 获得持久化变量，但函数、命令替换和任意命令不会执行。
- 配置目录运行中变化不会导致现有会话写入新位置。

最终运行 `bun run test`、build、typecheck、matrix final、roadmap 和 design gate，全部 exit 0 且无新增无原因 skip。

## 7. 代码与测试证据

| 测试文件 | 计划覆盖 |
|---|---|
| `tests/wp1ConfigPaths.test.ts` | 绝对路径、启动固定、迁移、项目名白名单/保留名、双消费者同路径、多 worktree 发现、memory override |
| `tests/wp1GlobalConfigIsolation.test.ts` | 不同 ConfigHome 下全局配置路径、OAuth suffix、legacy 切换、非法文件与 watcher 所有权 |
| `tests/wp1CleanupRegistry.test.ts` | scoped handler 仅成功后移除、失败重试，进程共享 watcher 不受 query cleanup 影响 |
| `tests/wp1GlobalConfigWatcherRace.test.ts` | 延迟 watcher 读取在 A→B 后完成时丢弃旧快照 |
| `tests/wp1ProxyReset.test.ts` | query 代理移除后恢复宿主 dispatcher |
| `tests/wp1SettingsEnv.test.ts` | 来源、信任、launch 优先、忽略清单、修改/删除/恢复、缓存清理 |
| `tests/wp1SessionEnvironment.test.ts` | 父文件、hook 顺序、mtime/size、清空/删除和读取失败 |
| `tests/wp1PowerShellEnv.test.ts` | export 解析、引号、非法行、PowerShell 注入、禁止任意 Bash 执行 |
| `tests/integration/config-acceptance/wp1-local-runtime.test.ts` | 真实 dist、隔离目录、配置与 shell 端到端行为 |

实施顺序：先写四个生产入口红测，再依次实现 ConfigHome/项目名、settings.env、环境脚本和 Bash/PowerShell，最后 dist/PTY、文档、矩阵与独立终审。每步遵循 RED → 最小实现 → 回归通过 → 独立提交。

## 8. 文件覆盖与相关子系统

Coverage：[`upstream-settings-local-runtime.yaml`](../../architecture/coverage/upstream-settings-local-runtime.yaml)。

运行时代码继续由 settings、session-persistence、model-api 等既有 coverage 主责；本文只登记本功能测试，避免重复拥有生产文件。新测试文件在实施任务产生后加入 coverage groups，不能在文件不存在时虚报覆盖。

## 9. 改进建议

| 优先级 | 触发场景与证据 | 建议方向 | 回归风险 | 验收方式 | 工作量 | 置信度 |
|---|---|---|---|---|---|---|
| P1 | WP1-A 交付后，managedSourcesBehavior 与 parentSettingsBehavior 仍为 ignored，且 managed 合并涉及从严策略 | 编写 WP1-B 独立 spec/plan，单独验证 admin 来源、宿主限制与 fail-closed | 高 | managed/宿主来源行为测试和独立评审 | L | 已证实 |
| P1 | policyHelper.* 尚无消费者，且包含可执行程序、超时和刷新 | 编写 WP1-C 独立 spec/plan，先验证 helper 优先级和失败路径 | 高 | 隔离可执行 double、超时/刷新/服务端优先测试 | L | 已证实 |

实现中若官方文档与 2.1.311 二进制不一致，记录精确差异并选择可证明的安全行为，不以文档滞后或字段名猜测替代证据。
