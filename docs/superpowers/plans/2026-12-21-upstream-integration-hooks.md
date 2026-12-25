# WP2-D 工作区、子代理、MCP 与 Worktree Hooks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在真实 CLI、SDK、Query、MCP 与文件系统消费者上完成剩余 14 个 ignored hooks 的 2.1.311 行为，并同步 Stop 守卫；独立终审和用户批准后达到 133 aligned / 580 ignored。

**Architecture:** 保留统一 hook executor、owner context、ALS 和 cleanup。各任务先实现可单测的事件归并器，再接现有消费者：workspace/config 使用 generation 防旧提交，SubagentStart 按 transcript 去重，Stop 使用父 session 快照，Elicitation 以早退管线区分 hook 与用户响应，worktree 在提交 session 前校验路径并在清理失败时保留恢复状态。

**Tech Stack:** Bun、TypeScript、Zod、AsyncLocalStorage、chokidar、React/Ink、MCP SDK、真实本地 git/临时目录、离线 MockAnthropic、dist SDK/CLI/PTY。

## Global Constraints

- 工作目录固定为 `/Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0`，计划基线 HEAD 为 `175a9f35`；唯一需求来源是 `docs/superpowers/specs/2026-12-21-upstream-integration-hooks-design.md`，上游基线为 `2.1.311`，二进制 SHA-256 为 `85d8c08707fcfd1e78ffa0204eefbc6ec9e4fe22f375fb2767ef85d957ed3161`。
- 复用 WP2-A/B/C 的 executor、matcher、owner payload、async registry 和 cleanup；不得新建第二套 hook 协议、跨 query 全局 payload、动态 watcher 列表、cron 快照或 pending output。
- 只转换 `ConfigChange`、`CwdChanged`、`DirectoryAdded`、`FileChanged`、`InstructionsLoaded`、`SubagentStart`、`SubagentStop`、`TaskCreated`、`TaskCompleted`、`TeammateIdle`、`Elicitation`、`ElicitationResult`、`WorktreeCreate`、`WorktreeRemove`。Stop 只作守卫，不重复计数；其他 setting/env 不变。
- 完整覆盖 form/URL elicitation、真实 `register_repo_root`（含严格子目录、重复拒绝和 `reload_claude_md/reload_plugins/reload_skills`）、Subagent resume/compact、父 session background/cron、ConfigChange 竞态和 worktree 路径/清理安全。
- 只使用隔离 HOME/CLAUDE_CONFIG_DIR、本地 mock、in-process/local MCP、临时命令和临时 git/非 git 目录。真实 provider、账号、远程 managed、live SSH/tmux、桌面通知和外部认证页面未执行不得写通过。
- 不改或提交四个未跟踪 `fixtures/token-count-0ec853c8c1b3.json`、`fixtures/token-count-54c3c22572a9.json`、`fixtures/token-count-6454eacc7a56.json`、`fixtures/token-count-b235897e0689.json`；不改 `implementation-roadmap.origin.json`。
- 每任务先观察真实 RED，再最小 GREEN、相邻回归、独立 spec/code review、提交。新辅助模块存在后必须再跑一次完整任务测试，确认剩余 RED 位于消费者接线，不能把模块不存在当作最终行为证据。
- `bun run test` 以顺序 runner 真实退出码和无 `Failed test files` 为准；dist 测试前重新 build。不得新增 skip、提高超时来掩盖缺陷，或以 hook fired/屏幕成功文案代替真实副作用。
- Tasks 1–6 不改矩阵。Task 7 独立 whole-branch review 达 0 Critical/0 Important 且用户明确批准后，才转换精确 14 项，达到 133 aligned / 580 ignored / 8 blocked / 10 excluded，原始 620 IDs 不变。
- 所有提交信息以 `Co-Authored-By: Kimi <noreply@anthropic.com>` 结尾；本计划执行期间不 push、不合并 main。第一轮独立审查 M2 建议改 Claude trailer，与用户此前对 trailer 的明确选择冲突，故不采用；不得改写历史。
- 每任务提交前检查 `git status --short` 与 staged name-only，确保本次生成物（尤其 controlTypes/coreTypes.generated）已纳入且仅有四个允许的 token fixture 未跟踪；不得遗留本次生成文件或把 review 报告提交进仓库。

---

## 现状缺口到任务映射

| 缺口 | 强制任务与可观察验收 |
|---|---|
| watchPaths 未返回与显式空数组无法区分 | Task 1 的归并器输出 `unchanged/replace`，真实 watcher 验证清空和迟到 generation |
| ConfigChange 慢 hook 旧结果可覆盖新文件 | Task 1 对单路径 settings 与批量 skills 共用 generation + 文件摘要 |
| `register_repo_root` 无消费者，slash 反馈被丢弃 | Task 2 接 control schema、真实权限/sandbox、三个 reload 选项与主动回复 |
| SubagentStart resume 重复 attachment | Task 3 按 resumed transcript 内容去重，compact 后允许重新注入 |
| Stop/SubagentStop 缺 background/cron | Task 3 复用 `isBackgroundTask`，session-only cron 记录 owner session |
| Task/Teammate 缺真实身份与失败验收 | Task 4 校验 agent_id、任务文件、工具结果和 `continue:false` 优先级 |
| Elicitation hook 应答后仍跑 Result | Task 5 先修既有 SDK 测试，再实现 hook 早退和 person-only 边界 |
| Worktree stdout/path/removal 语义不完整 | Task 6 覆盖最后非空行、ANSI、dot/symlink、清理失败保留 session 和 agent 保留 |
| 只有合成 executor 证据 | Task 7 用真实 dist CLI/SDK/MCP/文件/git 副作用验收并做 whole-branch 终审 |

## 第一轮独立计划审查整改映射

| Finding | 计划内的整改位置 |
|---|---|
| C1 原密码进入 debug | Task 5 Files/Interfaces/RED/接线增加 response 日志统一 mask 与真实 debug sink |
| C2 URL 最终 action 与 UI 分叉 | Task 5 纳入 REPL/ElicitationDialog，Result 归并在不可逆等待状态前完成 |
| C3 无 Remove hook 的语义歧义 | Task 6 与 spec 明确仅交互 cleanup 可 git fallback，Remove 已运行/agent/workflow 禁止 fallback |
| C4 退出消费者仍 exiting anyway | Task 6 纳入 ExitWorktreeTool/WorktreeExitDialog，失败可重试且成功恰好一次 |
| C5 缺逐 ID 场景 | Task 7 增加 14 hooks + Stop 的逐 ID 成功与四类失败验收矩阵 |
| C6 aligned 字段不全 | Task 7 列出六维、verifiedVersion/currentReview/spec/exclusion:null 等完整字段 |
| C7 print 与 -32042 绕过 | Task 5 纳入 print/client，共享 direct 归并和 mask，保留 error URL 两阶段 retry 并补真实测试 |
| I1 settings/skills 互相 dispose | Task 1 改 consumer lease 与双向交错测试 |
| I2 Cwd A→B→C 竞态 | Task 1 每次 cwd 操作递增 generation；canonical env 与 close/restart 严格按上游，过期异步结果不得污染新 owner |
| I3 response 形状错误 | Task 2 统一内层 `response.response.directory`，三 surface 协议断言 |
| I4 漏 controlTypes | Task 2 Files/commit 纳入 controlTypes，Global Constraints 增加生成物 status 检查 |
| I5 二次 onDone 无效 | Task 2 改 context.setMessages + createSystemMessage 的真实后续系统消息 |
| I6 person-only 身份不明 | Task 5 固定精确 serverName/pluginSource、优先级、仿冒/schema 负例 |
| I7 缺真实 teammate | Tasks 3–4 纳入 inProcessRunner，fork history、第二消息与真实 idle |
| I8 cron close 与父快照 | Task 3 owner close 清理/scheduler 隔离及真实父 AppState A/B |
| I9 non-git repoRoot 不明 | Task 6 改 git/non-git discriminated boundary 与通过/拒绝用例 |
| I10 RED 支架不可编译 | Tasks 1–3 改 MACRO 后动态导入、真实 AppState/临时目录与完整 fixture imports |
| I11 无 baseline dist | Task 7 用 `git archive 175a9f35` 的隔离目录构建 baseline，再 current GREEN |
| M1 WP2 台账漂移 | Task 7 用户批准后同步同一 14 项 capability/consumers/owningSpec 和精确断言 |
| M2 trailer 冲突 | 按用户持续明确的 Kimi trailer 保留，不改通用规则或历史 |

### Task 1: Workspace watchPaths 与 ConfigChange 代际协调

**Files:**
- Create: `src/utils/hooks/workspaceEventState.ts`
- Create: `src/utils/settings/configChangeGate.ts`
- Modify: `src/utils/hooks.ts:5119-5172`
- Modify: `src/utils/hooks/fileChangedWatcher.ts`
- Modify: `src/utils/plugins/loadPluginHooks.ts`
- Modify: `src/utils/sessionStart.ts`
- Modify: `src/utils/sessionEnvironment.ts`
- Modify: `src/bootstrap/state.ts`（`getRegisteredHooks(scope)`）
- Modify: `src/utils/settings/changeDetector.ts:65-70,154-168,269-360,462-490`
- Modify: `src/utils/skills/skillChangeDetector.ts:250-280`
- Test: `tests/wp2WorkspaceHooks.test.ts`
- Test: `tests/wp2SessionStartHooks.test.ts`

**Interfaces:**
- Produces: `WatchPathsUpdate = { kind:'unchanged' } | { kind:'replace'; paths:string[] }`；`reduceWatchPaths(results)`。
- Produces: `ConfigChangeGate.acquire(scope, consumer): ConfigChangeLease`；`begin(lease, paths): Promise<ConfigChangeTicket>`；`isCurrent(lease, ticket): Promise<boolean>`；`dispose(lease): void`；`disposeScope(scope): void`。settings 与 skills 使用不同 consumer lease，任何一个 detector reset 不得取消另一个 detector 的 ticket。paths 为单文件或 skills 批量路径，ticket 捕获排序后的路径、逐 path generation 与各文件 SHA-256/missing 状态；摘要采用有界并发流式读取，不相交 path 独立提交，overlap 只使共有 path 过期，completed ticket 清理 path entry 但不复用 generation。
- Consumes: `SdkQueryScope`、`runWithQueryScope()`、`getQueryScope()`、`HookOutsideReplResult.watchPaths`。
- Produces: `reduceWatchPaths()`、`addWatchPaths(paths, scope)` 与 Cwd 操作 generation。普通 Cwd/File 用 `updateWatchPaths()` 替换；late/overtaken SessionStart 只用 `addWatchPaths()` 增量添加。严格按上游直接写 canonical env 并 close/restart watcher；不创建 lossless 队列、staging 或复制发布状态。**File/Cwd 只重验 owner/generation，文件状态摘要仅属于 ConfigChange。**

- [ ] **Step 1: 写三态 watchPaths、文件摘要、代际与真实 watcher RED**

创建 `tests/wp2WorkspaceHooks.test.ts`，先加入以下独立测试块；文件级 beforeAll 设置既有 MACRO，afterEach 调用 `clearRegisteredHooks()`、`disposeFileChangedWatcher()` 并清理临时目录。

```ts
import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { HookOutsideReplResult } from '../src/utils/hooks.ts'
import type { FileChangedHookInput } from '../src/entrypoints/agentSdkTypes.ts'

let reduceWatchPaths: typeof import('../src/utils/hooks/workspaceEventState.ts').reduceWatchPaths
let ConfigChangeGate: typeof import('../src/utils/settings/configChangeGate.ts').ConfigChangeGate
let disposeFileChangedWatcher: typeof import('../src/utils/hooks/fileChangedWatcher.ts').disposeFileChangedWatcher
let getWatchedPathsForTesting: typeof import('../src/utils/hooks/fileChangedWatcher.ts').getWatchedPathsForTesting
let initializeFileChangedWatcher: typeof import('../src/utils/hooks/fileChangedWatcher.ts').initializeFileChangedWatcher
let updateWatchPaths: typeof import('../src/utils/hooks/fileChangedWatcher.ts').updateWatchPaths
let getQueryScope: typeof import('../src/utils/sdkQueryScope.ts').getQueryScope
let clearRegisteredHooks: typeof import('../src/bootstrap/state.ts').clearRegisteredHooks
let registerHookCallbacks: typeof import('../src/bootstrap/state.ts').registerHookCallbacks

beforeAll(async () => {
  Object.assign(globalThis, { MACRO: {
    VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
    VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
  } })
  ;({ reduceWatchPaths } = await import('../src/utils/hooks/workspaceEventState.ts'))
  ;({ ConfigChangeGate } = await import('../src/utils/settings/configChangeGate.ts'))
  ;({ disposeFileChangedWatcher, getWatchedPathsForTesting, initializeFileChangedWatcher, updateWatchPaths } = await import('../src/utils/hooks/fileChangedWatcher.ts'))
  ;({ getQueryScope } = await import('../src/utils/sdkQueryScope.ts'))
  ;({ clearRegisteredHooks, registerHookCallbacks } = await import('../src/bootstrap/state.ts'))
})

const result = (watchPaths?: string[]): HookOutsideReplResult => ({
  succeeded: true, blocked: false, output: '', command: 'fixture', watchPaths,
} as HookOutsideReplResult)

describe('WP2-D workspace state', () => {
  test('distinguishes missing watchPaths from an explicit empty replacement', () => {
    expect(reduceWatchPaths([result(), result(undefined)])).toEqual({ kind: 'unchanged' })
    expect(reduceWatchPaths([result(), result([])])).toEqual({ kind: 'replace', paths: [] })
    expect(reduceWatchPaths([result(['/b', '/a', '/a', 'relative'])])).toEqual({
      kind: 'replace', paths: ['/a', '/b'],
    })
  })

  test('rejects stale config generations and changed content without logging secrets', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wp2-config-gate-'))
    const path = join(dir, 'settings.json')
    const gate = new ConfigChangeGate()
    const lease = gate.acquire(getQueryScope(), 'settings-test')
    try {
      await writeFile(path, '{"token":"first-secret"}')
      const first = await gate.begin(lease, [path])
      await writeFile(path, '{"token":"second-secret"}')
      expect(await gate.isCurrent(lease, first)).toBe(false)
      const second = await gate.begin(lease, [path])
      expect(await gate.isCurrent(lease, second)).toBe(true)
      gate.dispose(lease)
      expect(await gate.isCurrent(lease, second)).toBe(false)
      expect(JSON.stringify(first)).not.toContain('first-secret')
      expect(JSON.stringify(second)).not.toContain('second-secret')
    } finally {
      gate.dispose(lease)
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('real FileChanged hooks can clear dynamic paths exactly once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wp2-watch-'))
    const target = join(dir, '.envrc')
    const scope = getQueryScope()
    const events: FileChangedHookInput[] = []
    try {
      await writeFile(target, 'A=1')
      registerHookCallbacks({ FileChanged: [{
        hooks: [async input => {
          events.push(input as FileChangedHookInput)
          return { hookSpecificOutput: { hookEventName: 'FileChanged', watchPaths: [] } }
        }],
        pluginRoot: dir, pluginName: 'wp2-watch', pluginId: 'wp2-watch@local',
      }] })
      initializeFileChangedWatcher(dir)
      updateWatchPaths([target], scope)
      await writeFile(target, 'A=2')
      const deadline = Date.now() + 10_000
      while (events.length === 0 && Date.now() < deadline) await Bun.sleep(20)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({ file_path: target, event: 'change' })
      expect(getWatchedPathsForTesting(scope)).toEqual([])
    } finally {
      await disposeFileChangedWatcher(scope)
      clearRegisteredHooks()
      await rm(dir, { recursive: true, force: true })
    }
  }, 15_000)
})
```

再追加 ConfigChange 消费者回归：注册一个 gated command hook，第一次变更后等待 hook 开始，再写第二份内容并释放 hook，断言只有第二份内容触发 `settingsChangeDetector.subscribe`。skills 批量以两文件 fixture 验证同一 ticket，不另写一套 gate。

追加上游 canonical env 回归：Cwd/File command 直接写 `$CLAUDE_ENV_FILE` 后由 `getSessionEnvironmentVariables()` 读取；A→B→C 过期异步结果的 watchPaths/systemMessage 不得提交到 C。不得以 lossless 缓冲、staging 不可变或后代 fd 隔离作为上游门禁。

- [ ] **Step 2: 运行 RED，随后只实现两个纯辅助模块**

运行：

```bash
bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2WorkspaceHooks.test.ts
```

预期：新模块不存在而失败。实现 `workspaceEventState.ts`：

```ts
import { isAbsolute } from 'node:path'
import type { HookOutsideReplResult } from '../hooks.js'

export type WatchPathsUpdate =
  | { kind: 'unchanged' }
  | { kind: 'replace'; paths: string[] }

export function reduceWatchPaths(
  results: readonly HookOutsideReplResult[],
): WatchPathsUpdate {
  if (!results.some(result => result.watchPaths !== undefined)) {
    return { kind: 'unchanged' }
  }
  const paths = results.flatMap(result => result.watchPaths ?? [])
  return {
    kind: 'replace',
    paths: [...new Set(paths.filter(isAbsolute))].sort(),
  }
}
```

实现 `configChangeGate.ts`，使用 `createHash('sha256')` 和 `createReadStream()` 分块计算摘要；ENOENT 记为 missing，其他 I/O 错误抛出。ticket 不含文件正文，四个 worker 有界处理 paths；首错后停止继续调度，`allSettled` 收尾已启动 worker 后再抛出：

```ts
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import type { SdkQueryScope } from '../sdkQueryScope.js'

type FileState = { kind: 'missing' } | { kind: 'file'; digest: string }
export type ConfigChangeTicket = {
  generation: number
  paths: string[]
  states: FileState[]
}

async function capture(path: string): Promise<FileState> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const input = createReadStream(path)
    input.on('data', chunk => hash.update(chunk))
    input.on('error', error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        resolve({ kind: 'missing' })
        return
      }
      reject(error)
    })
    input.on('end', () => resolve({ kind: 'file', digest: hash.digest('hex') }))
  })
}

const DIGEST_CONCURRENCY = 4

async function captureAll(paths: readonly string[]): Promise<FileState[]> {
  const states = new Array<FileState>(paths.length)
  let next = 0
  let failed = false
  let firstError: unknown
  async function worker(): Promise<void> {
    while (!failed && next < paths.length) {
      const index = next++
      try {
        states[index] = await capture(paths[index]!)
      } catch (error) {
        if (!failed) {
          failed = true
          firstError = error
        }
        return
      }
    }
  }
  await Promise.allSettled(Array.from(
    { length: Math.min(DIGEST_CONCURRENCY, paths.length) },
    () => worker(),
  ))
  if (failed) throw firstError
  return states
}

export type ConfigChangeLease = object

export class ConfigChangeGate {
  private generations = new WeakMap<ConfigChangeLease, Map<string, number>>()
  private counters = new WeakMap<ConfigChangeLease, number>()
  private leases = new WeakMap<SdkQueryScope, Map<string, Set<ConfigChangeLease>>>()
  private owners = new WeakMap<ConfigChangeLease, { scope: SdkQueryScope; consumer: string }>()

  acquire(scope: SdkQueryScope, consumer: string): ConfigChangeLease {
    const lease = {}
    let consumers = this.leases.get(scope)
    if (!consumers) {
      consumers = new Map()
      this.leases.set(scope, consumers)
    }
    let values = consumers.get(consumer)
    if (!values) {
      values = new Set()
      consumers.set(consumer, values)
    }
    values.add(lease)
    this.owners.set(lease, { scope, consumer })
    return lease
  }

  async begin(lease: ConfigChangeLease, paths: readonly string[]): Promise<ConfigChangeTicket> {
    const sorted = [...new Set(paths)].sort()
    const generation = (this.counters.get(lease) ?? 0) + 1
    this.counters.set(lease, generation)
    let generations = this.generations.get(lease)
    if (!generations) {
      generations = new Map()
      this.generations.set(lease, generations)
    }
    for (const path of sorted) generations.set(path, generation)
    const ticket = { generation, paths: sorted, states: [] as FileState[] }
    try {
      ticket.states = await captureAll(sorted)
      return ticket
    } catch (error) {
      this.finish(lease, ticket)
      throw error
    }
  }

  private matches(lease: ConfigChangeLease, ticket: ConfigChangeTicket): boolean {
    const generations = this.generations.get(lease)
    return generations !== undefined && ticket.paths.every(
      path => generations.get(path) === ticket.generation,
    )
  }

  private finish(lease: ConfigChangeLease, ticket: ConfigChangeTicket): void {
    const generations = this.generations.get(lease)
    if (!generations) return
    for (const path of ticket.paths) {
      if (generations.get(path) === ticket.generation) generations.delete(path)
    }
  }

  async isCurrent(lease: ConfigChangeLease, ticket: ConfigChangeTicket): Promise<boolean> {
    if (!this.matches(lease, ticket)) {
      this.finish(lease, ticket)
      return false
    }
    try {
      const states = await captureAll(ticket.paths)
      return this.matches(lease, ticket) && states.every(
        (state, index) => JSON.stringify(state) === JSON.stringify(ticket.states[index]),
      )
    } finally {
      this.finish(lease, ticket)
    }
  }

  dispose(lease: ConfigChangeLease): void {
    this.generations.delete(lease)
    this.counters.delete(lease)
    const owner = this.owners.get(lease)
    if (!owner) return
    this.leases.get(owner.scope)?.get(owner.consumer)?.delete(lease)
    this.owners.delete(lease)
  }

  disposeScope(scope: SdkQueryScope): void {
    for (const values of this.leases.get(scope)?.values() ?? []) {
      for (const lease of values) {
        this.generations.delete(lease)
        this.counters.delete(lease)
        this.owners.delete(lease)
      }
    }
    this.leases.delete(scope)
  }
}

export const configChangeGate = new ConfigChangeGate()
```

运行 helper 定向测试至 GREEN，再跑完整文件并记录 watcher/消费者仍失败的 RED。

- [ ] **Step 3: 接 watcher 与 settings/skills 消费者**

把 `executeEnvHooks()` 的返回字段从 `watchPaths: string[]` 改为 `watchPathsUpdate: WatchPathsUpdate`，返回 `reduceWatchPaths(results)`。`onEvent` 与 `onCwdChangedForHooks()` 仅在 `kind==='replace'` 时调用 `updateWatchPaths()`，使显式空数组生效、未返回保持不变。watcher 回调继续在通知和更新前检查 scope+generation；command/callback/HTTP 在接受 watchPaths/systemMessage 前必须核对 Cwd/File 的 `hookSpecificOutput.hookEventName`，错误事件不得清空 watcher 或通知。late/overtaken SessionStart 通过 `addWatchPaths()` 与既有 Cwd/File 路径做增量归并，普通同步完成仍整体 replace。

CLI setup 与 sdkQuery 可以先初始化 watcher、再异步加载插件；`loadPluginHooks()` 与禁用/卸载触发的 `pruneRemovedPluginHooks()` 完成 clear/register 后都必须调用 `refreshFileChangedWatcher(scope)`，让已初始化 owner 重新归并 settings 与 registered matcher，热重载和 prune 也只重建当前 owner，不能依赖 `initializeFileChangedWatcher()` 的早退或额外 `/reload-plugins`。SessionStart 开始时捕获单调 `watchPathsVersion`；Cwd/File/SessionStart 实际提交动态路径时递增版本，完成时版本已变化则 additive，未变化才 replace；显式 `watchPaths:[]` 在未变化时提交 empty replacement，字段缺省保持 unchanged。失败收尾同样比较起始 version，只有未 overtaken 才清空，已 overtaken 不得删除后续 Cwd/File/较新 SessionStart 路径。回归使用真实延迟插件加载、禁用/卸载 cache cleanup、畸形 watchPaths、Cwd 与两个 SessionStart 交错，不在 initialize 前手工注册，也不手传 overtaken flag。

每次 `onCwdChangedForHooks()` 开始必须递增并捕获 Cwd-operation generation，在 hook await 后、watchPaths/通知/startWatching 提交前验证 `states.get(scope)===current && current.cwdGeneration===generation`。watcher-instance generation 仅用于 File watcher 回调失效，静态插件 refresh 不得推进 Cwd 代次。hook 异常 fallback 固定为 `watchPathsUpdate:{kind:'unchanged'}`。新增慢 A→B 与较快 B→C 交错测试，最终 cwd/watchPaths/systemMessage 只能属于 C；补显式 `[]`、字段缺省、A/B scope 与 dispose 后迟到结果负例。

`sessionEnvironment.ts` 保持上游 canonical 写入与清理；canonical session-env 按当前 `HookOwnerContext.sessionId` 路由，无 owner 时才 fallback 全局 session，A/B 当前 hook 的路径、清理和加载不得串 owner。watcher 按上游 close 旧实例并以新路径重建，不实现 lossless 队列、staging、复制发布或后代 fd 不可变快照。静态 FileChanged watch list 归并 settings 与 registered/plugin matcher，并保持 managed-only 过滤；每个 watcher 消费 `error` 且每代只报告一次。

`changeDetector.ts` 在 `initialize()` 捕获 `watcherScope=getQueryScope()`、递增并保存 `initializationGeneration` token，再创建 `settingsLease=configChangeGate.acquire(watcherScope,'settings')`；扫描 await 后只有 token 仍当前且未 disposed 才能创建 watcher。每个 change/delete 先 `configChangeGate.begin(settingsLease,[path])`，首次摘要 await 后、hook 启动前重查 `disposed`、相同 lease 与相同 watcher scope，再在 `runWithQueryScope(watcherScope, () => executeConfigChangeHooks(source,path))` 后调用 `isCurrent(settingsLease,ticket)`；仅当前 ticket 且无 blocking result 才 `fanOut()`。所有异步分支用 `try/catch/finally` 收尾，普通执行异常按非阻断失败处理，摘要读取异常只写固定路径诊断；begin/isCurrent 异常也执行条件 `finish()`，不遗留 path entry。`dispose()`、`resetForTesting()` 递增初始化 token 并只调用 `configChangeGate.dispose(settingsLease)`，不能清理 skills lease。

`skillChangeDetector.ts` 使用独立 `skillsLease=configChangeGate.acquire(scope,'skills')` 和同样的 `initializationGeneration` token；首次批量摘要 await 后、hook 启动前重查 lease/scope/disposed，对批量 paths 在 hook 后重验所有文件，policy 逻辑仍由 `executeConfigChangeHooks()` 决定。不得只校验 paths[0] 而忽略其他文件变化。增加 settings ticket 在途时 dispose/reset skills 及反向交错测试；owner 整体关闭时才允许 `disposeScope(scope)`，且必须幂等。受控流错误回归必须证明首错后不再调度 tail、已有 worker 已 `allSettled` 收尾，下一批不与旧 worker 叠加。

- [ ] **Step 4: 运行完整 GREEN 与相邻回归**

```bash
bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2WorkspaceHooks.test.ts tests/wp1SessionEnvironment.test.ts tests/wp2SessionStartHooks.test.ts tests/b1HookTriggers.test.ts
bun run --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 typecheck
```

预期全部 exit 0；真实 watcher 无重复事件、无未处理 rejection。

- [ ] **Step 5: 独立审查并提交**

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 add src/utils/hooks/workspaceEventState.ts src/utils/settings/configChangeGate.ts src/utils/hooks.ts src/utils/hooks/fileChangedWatcher.ts src/utils/plugins/loadPluginHooks.ts src/utils/sessionStart.ts src/utils/sessionEnvironment.ts src/bootstrap/state.ts src/utils/settings/changeDetector.ts src/utils/skills/skillChangeDetector.ts tests/wp2WorkspaceHooks.test.ts tests/wp2SessionStartHooks.test.ts
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 commit -m "Implement WP2-D workspace hook coordination" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

独立 spec/code review 0 Critical/0 Important 后才进入 Task 2。

### Task 2: DirectoryAdded 与真实 register_repo_root

**Files:**
- Modify: `src/entrypoints/sdk/controlSchemas.ts`
- Modify: `src/entrypoints/sdk/runtimeTypes.ts`
- Modify: `src/entrypoints/sdk/controlTypes.ts`
- Modify: `src/utils/sdkControl.ts`
- Modify: `src/utils/sdkQuery.ts`
- Modify: `src/utils/sdkRemoteControl.ts:111-150`
- Modify: `src/cli/print.ts` 的 control_request dispatcher
- Modify: `src/commands/add-dir/add-dir.tsx:63-121`
- Modify: `src/utils/hooks.ts:4157-4182`
- Test: `tests/wp2WorkspaceHooks.test.ts`
- Test: `tests/integration/sdk/wp2-integration-hooks.test.ts`

**Interfaces:**
- Control request: `{ subtype:'register_repo_root'; directory:string; reload_claude_md?:boolean; reload_plugins?:boolean; reload_skills?:boolean }`；success payload `{ directory:resolvedAbsolutePath }`。
- Produces: `registerSdkRepoRoot(options): Promise<{ directory:string }>`，输入包含 appState context、launch cwd/additionalDirectories、abort signal 和三个真实 reload callback。
- DirectoryAdded 完成权限与 sandbox 提交后后台执行；SDK 输出仅 debug，slash 输出进入专用主动回复。

- [ ] **Step 1: 写 control、路径安全、重复和副作用顺序 RED**

在 `tests/wp2WorkspaceHooks.test.ts` 增加临时目录测试，覆盖：cwd 本身、 sibling、symlink escape、NT namespace、UNC、重复/嵌套目录均拒绝且不执行 hook；严格子目录成功并返回 realpath。直接断言 commit 顺序，而非只断言 response：

```ts
test('register_repo_root commits permissions before background DirectoryAdded', async () => {
  const [{ registerSdkRepoRoot }, { applyPermissionUpdate }, { getDefaultAppState }, { mkdir, realpath }] = await Promise.all([
    import('../src/utils/sdkControl.ts'),
    import('../src/utils/permissions/PermissionUpdate.ts'),
    import('../src/state/AppStateStore.ts'),
    import('node:fs/promises'),
  ])
  const root = await mkdtemp(join(tmpdir(), 'wp2-register-root-'))
  await mkdir(join(root, 'nested'), { recursive: true })
  let appState = getDefaultAppState()
  const observed: string[] = []
  const result = await registerSdkRepoRoot({
    directory: 'nested',
    cwd: root,
    launchAdditionalDirectories: [],
    getAppState: () => appState,
    setAppState: updater => { appState = updater(appState) },
    applyDirectories: async resolved => {
      observed.push(`permissions:${resolved}`)
      const toolPermissionContext = applyPermissionUpdate(appState.toolPermissionContext, {
        type: 'addDirectories', directories: [resolved], destination: 'session',
      })
      appState = { ...appState, toolPermissionContext }
    },
    refreshSandbox: () => { observed.push('sandbox') },
    runDirectoryAdded: resolved => {
      observed.push(`hooks:${resolved}`)
      return Promise.resolve()
    },
    reloadClaudeMd: async () => { observed.push('claude-md') },
    reloadPlugins: async () => { observed.push('plugins') },
    reloadSkills: async () => { observed.push('skills') },
    signal: new AbortController().signal,
  })
  expect(result.directory).toBe(await realpath(join(root, 'nested')))
  expect(observed.slice(0, 3)).toEqual([
    `permissions:${result.directory}`, 'sandbox', `hooks:${result.directory}`,
  ])
})
```

在 `tests/integration/sdk/wp2-integration-hooks.test.ts` 写真实 print stream-json control request：成功响应 directory 为 realpath，下一请求包含新增目录上下文；三个 reload 标志分别产生真实消费者标记。重复请求返回 error，DirectoryAdded trace 仍只有 1 条。

- [ ] **Step 2: 运行 RED 并实现注册协调器**

先运行两个测试，记录 control schema unknown 与 helper missing。`registerSdkRepoRoot()` 必须：拼写筛查在文件系统访问前执行；realpath 后验证 candidate 是 launch cwd 或 launch additional directory 的严格子目录；拒绝已注册/嵌套目录；然后依次提交 permission context、additionalDirectoriesForClaudeMd、sandbox，最后启动后台 DirectoryAdded。`reload_claude_md` 清 memory caches，plugins/skills 调调用方现有 reload 函数，三个操作失败要返回 error 且不回滚已完成的目录注册。

路径判断使用：

```ts
function isStrictChild(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}
```

不得用字符串 startsWith 代替 realpath/relative，也不得把当前 session 后加的目录扩展为新的允许注册根。

- [ ] **Step 3: 接 control schemas、classic SDK、print 与 slash 主动回复**

把 request/response 加入 `SDKControlRequestSchema` union 与既有 `{subtype:'success',request_id,response?:Record<string,unknown>}` payload，并运行 `bun run generate:sdk-types`。classic `InternalQuery` 增加 `registerRepoRoot(directory, options?)`，在 `withQueryControl` 中调用共享 helper；`sdkRemoteControl.ts` 增加对应 case 并显式传递 helper 结果。print 使用相同 helper 和现有 plugin/skills reload 路径，复用 `sendControlResponseSuccess(message,{directory})`，线上形状必须是 `{type:'control_response',response:{subtype:'success',request_id,response:{directory}}}`。classic、print、remote 分别按标准协议位置断言，不接受外层 directory。

`add-dir.tsx` 不再 drain/discard，也不得二次调用已 settle 的 `onDone`：第一条添加成功回复保持不变，后台 systemMessage/失败通过 `context.setMessages(prev => [...prev, createSystemMessage(text,isError?'error':'info')])` 追加独立系统消息。用 owner abort/generation 防止关闭后追加，真实 REPL 在命令完成后释放 hook并断言主动回复恰好一次。`executeDirectoryAddedHooks` 使用 600s 默认值并保持不可阻断；启动 `--add-dir`、Permissions UI 与重复目录不得新增调用点。

- [ ] **Step 4: 运行真实 GREEN 与回归**

```bash
bun run --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 generate:sdk-types
bun run --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 build
bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2WorkspaceHooks.test.ts tests/integration/sdk/wp2-integration-hooks.test.ts tests/b1HookTriggers.test.ts
bun run --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 typecheck
```

- [ ] **Step 5: 独立审查并提交**

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 add src/entrypoints/sdk/controlSchemas.ts src/entrypoints/sdk/runtimeTypes.ts src/entrypoints/sdk/coreTypes.generated.ts src/entrypoints/sdk/controlTypes.ts src/utils/sdkControl.ts src/utils/sdkQuery.ts src/utils/sdkRemoteControl.ts src/cli/print.ts src/commands/add-dir/add-dir.tsx src/utils/hooks.ts tests/wp2WorkspaceHooks.test.ts tests/integration/sdk/wp2-integration-hooks.test.ts
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 commit -m "Implement WP2-D directory registration hooks" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 3: SubagentStart/Stop 与 Stop 父 session 快照

**Files:**
- Create: `src/tools/AgentTool/subagentStartContext.ts`
- Create: `src/utils/hooks/stopHookPayload.ts`
- Modify: `src/tools/AgentTool/runAgent.ts:534-559`
- Modify: `src/utils/hooks.ts:4410-4576,4818-4838`
- Modify: `src/entrypoints/sdk/coreSchemas.ts` 的 Stop/SubagentStop input
- Modify: `src/utils/cronTasks.ts` 与 `src/bootstrap/state.ts` 的 session-cron metadata
- Modify: `src/utils/sdkQuery.ts`、`src/utils/gracefulShutdown.ts` 与 `src/utils/cronScheduler.ts` 的 owner close 清理
- Test consumer: `src/utils/swarm/inProcessRunner.ts:1047-1199`
- Test: `tests/wp2AgentTaskHooks.test.ts`
- Test: `tests/integration/sdk/wp2-integration-hooks.test.ts`

**Interfaces:**
- Produces: `missingSubagentStartContexts(messages, contexts): string[]`，按 transcript 中 SubagentStart attachment 的精确内容去重。
- Produces: `buildStopHookPayload({tasks,crons}): {background_tasks: BackgroundTaskHookItem[]; session_crons: SessionCronHookItem[]}`。
- Cron metadata 增加 runtime-only `ownerSessionId?: string`；owner query 只读自己的记录，legacy 无 owner 记录仅无 owner 的宿主 main session 可见。
- Stop/SubagentStop input 同时包含两个数组；SubagentStop 仍使用子代理 transcript/type/last message，数组来自父 session。

- [ ] **Step 1: 写 resume/compact、数组字段和 A/B RED**

```ts
import type { TaskState } from '../src/tasks/types.ts'

test('re-injects start context only when the resumed transcript no longer contains it', async () => {
  const { createAttachmentMessage } = await import('../src/utils/messages.ts')
  const { missingSubagentStartContexts } = await import('../src/tools/AgentTool/subagentStartContext.ts')
  const attachment = createAttachmentMessage({
    type: 'hook_additional_context', content: ['SECURITY'], hookName: 'SubagentStart',
    toolUseID: 'start-1', hookEvent: 'SubagentStart',
  })
  expect(missingSubagentStartContexts([attachment], ['SECURITY', 'NEW'])).toEqual(['NEW'])
  expect(missingSubagentStartContexts([], ['SECURITY'])).toEqual(['SECURITY'])
})

test('stop payload uses only background work and owner session crons', async () => {
  const { buildStopHookPayload } = await import('../src/utils/hooks/stopHookPayload.ts')
  const shellRunning = {
    id: 'b-shell', type: 'local_bash', status: 'running',
    description: 'run tests', command: 'bun run test',
  } as TaskState
  const agentCompleted = {
    id: 'a-done', type: 'local_agent', status: 'completed',
    description: 'finished agent', agentType: 'Explore',
  } as TaskState
  const payload = buildStopHookPayload({
    tasks: [shellRunning, agentCompleted],
    crons: [
      { id: 'a', cron: '*/5 * * * *', prompt: 'A', recurring: true, ownerSessionId: 'parent' },
      { id: 'b', cron: '30 14 21 12 *', prompt: 'B', recurring: false, ownerSessionId: 'other' },
    ],
    ownerSessionId: 'parent',
    includeLegacyCrons: false,
  })
  expect(payload).toEqual({
    background_tasks: [{ id: shellRunning.id, type: 'shell', status: 'running', description: shellRunning.description, command: shellRunning.command }],
    session_crons: [{ id: 'a', schedule: '*/5 * * * *', recurring: true, prompt: 'A' }],
  })
})
```

补 1001 字符裁剪，精确断言前 1000 字符加 `… [+1 chars]`；Stop 与 SubagentStop 的 command hook input 都含两个数组，A/B query 的 cron 不串值。真实 SDK 以 Agent spawn→resume 验证首模型请求只含一次 context，再移除 transcript attachment 模拟 compact 后验证重新注入。

- [ ] **Step 2: 运行 RED 并实现去重与快照辅助**

`missingSubagentStartContexts` 只检查 `message.type==='attachment' && message.attachment.type==='hook_additional_context' && message.attachment.hookEvent==='SubagentStart'`，将 attachment.content 规范为字符串数组，返回尚未出现的 contexts，不用全局 Set 跨请求缓存。

`buildStopHookPayload` 使用 `isBackgroundTask()`，映射 `local_bash→shell`、`local_agent/remote_agent/in_process_teammate→subagent`、`monitor_mcp→monitor`、`local_workflow→workflow`，未知类型保留 raw discriminant。command/agent_type/server/tool/name 只在对应字段存在时输出；description/command/prompt 使用：

```ts
function clipHookText(value: string): string {
  if (value.length <= 1000) return value
  return `${value.slice(0, 1000)}… [+${value.length - 1000} chars]`
}
```

helper 存在后先跑纯测试 GREEN，再重跑完整任务文件记录 schema/消费者 RED。

- [ ] **Step 3: 接 runAgent、Stop/SubagentStop 与 cron owner**

`runAgent.ts` 在创建 attachment 前调用 `missingSubagentStartContexts([...contextMessages, ...promptMessages], additionalContexts)`，覆盖 resume 与 in-process teammate 通过 forkContextMessages 提供的历史；不得只过滤 initialMessages 末尾。`executeSubagentStartHooks` 接收可选 ToolUseContext 以保留 owner。真实 `inProcessRunner` 验收初始 spawn、第二条新消息、compact 后下一轮的 context 次数。

`executeStopHooks` 在构造 input 前从 `toolUseContext?.getAppState().tasks` 和 `getSessionCronTasks()` 创建快照，并同时写入 Stop/SubagentStop input。`addCronTask` 的 `durable:false` 分支写入 `ownerSessionId=getHookOwnerContext()?.sessionId ?? getSessionId()`；磁盘序列化继续剔除 runtime-only 字段。legacy 记录只在没有 hook owner 时返回。

新增 `removeSessionCronTasksForOwner(ownerSessionId)`，只删除同 owner 的 runtime 记录且幂等；legacy 记录不被其他 query 删除。classic SDK cleanup 与 REPL graceful shutdown 调用它，scheduler 不再调度已关闭 owner 的记录。测试用真实父 AppState 注册 running/pending/terminal tasks，跑 Stop 和 SubagentStop 验证数组来自父 session；A close 只清 A，B 的 cron 与调度不受影响，不能只调用合成 helper。

更新 coreSchemas 后运行类型生成，确保公开 HookInput 与 command/callback payload 一致。

- [ ] **Step 4: 运行 GREEN 与 Agent/Stop 回归**

```bash
bun run --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 generate:sdk-types
bun run --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 build
bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2AgentTaskHooks.test.ts tests/integration/sdk/wp2-integration-hooks.test.ts tests/wp2PromptStopHooks.test.ts tests/wp2HookExecutionIsolation.test.ts tests/cronLifecycle.test.ts
bun run --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 typecheck
```

- [ ] **Step 5: 独立审查并提交**

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 add src/tools/AgentTool/subagentStartContext.ts src/tools/AgentTool/runAgent.ts src/utils/hooks/stopHookPayload.ts src/utils/hooks.ts src/entrypoints/sdk/coreSchemas.ts src/entrypoints/sdk/coreTypes.generated.ts src/utils/cronTasks.ts src/bootstrap/state.ts src/utils/sdkQuery.ts src/utils/gracefulShutdown.ts src/utils/cronScheduler.ts tests/wp2AgentTaskHooks.test.ts tests/integration/sdk/wp2-integration-hooks.test.ts
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 commit -m "Implement WP2-D subagent lifecycle hooks" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 4: TaskCreated、TaskCompleted 与 TeammateIdle 真实决策

**Files:**
- Modify: `src/utils/hooks.ts:4588-4696`
- Modify: `src/tools/TaskCreateTool/TaskCreateTool.ts:80-128`
- Modify: `src/tools/TaskUpdateTool/TaskUpdateTool.ts:229-274`
- Modify: `src/query/stopHooks.ts:336-455`
- Modify: `src/utils/swarm/inProcessRunner.ts` 的真实 teammate idle 提交路径（仅在 RED 证明未传 owner/context 时修改）
- Test: `tests/wp2AgentTaskHooks.test.ts`
- Test: `tests/integration/sdk/wp2-integration-hooks.test.ts`

**Interfaces:**
- 三个输入工厂都以 `createBaseHookInput(permissionMode, undefined, { agentId: getAgentId() ?? toolUseContext?.agentId, agentType: toolUseContext?.agentType })` 保留 owner/getSessionId 的 session/transcript 身份；稳定 agent 身份只放第三参数，`getAgentId()` 复用 TeammateContext→dynamicTeamContext 优先级，非 teammate subagent 才回退到 toolUseContext.agentId。
- TaskCreated 在唯一 finalized 成功路径前均可回滚暂存 task；普通非阻断 hook 错误不回滚。
- TaskCompleted 的 block 保持原状态；TaskUpdate 忽略 `continue:false`，teammate 回合末允许它覆盖 block 并 idle。

- [ ] **Step 1: 写 agent_id、回滚和 idle 优先级 RED**

用真实 TaskCreate/TaskUpdate call 和临时 CLAUDE_CONFIG_DIR：exit 2 TaskCreated 后 `getTask()` 为 undefined，工具抛出含 reason 的错误；普通 exit 1 创建仍存在。TaskCompleted exit 2 返回 `success:false` 且磁盘状态保持 in_progress；只有 `continue:false` 时 TaskUpdate 仍 completed。

使用 `createTeammateContext()` + `runWithTeammateContext()` 驱动真实 `executeStopHooks`：一个 TaskCompleted block 与另一个 `continue:false` 同时存在时，最终 `preventContinuation=true`、不重复反馈，任务仍 in_progress；TeammateIdle 单独 block 则返回反馈且不 idle。输入 hook 断言 `agent_id` 等于 teammate agentId。

还必须运行真实 `inProcessRunner`，而不是只检查 stopHooks 返回值：TeammateIdle block 后 runner 继续下一回合，`continue:false` 覆盖 block 后 runner 提交 `isIdle/status`，任务仍 in_progress且反馈恰好一次。若该路径未传 owner/context，在同一任务内修真实调用点。

- [ ] **Step 2: 运行 RED 并修输入身份与 TaskCreated 最终化**

先跑完整测试记录失败。三个输入工厂按 Interfaces 修改。TaskCreated 使用 `finalized=false + try/finally`，只有成功构造返回值前设置 finalized=true；删除现有 block 特判的重复 delete，统一 finally 回滚。不得捕获并吞掉主错误，cleanup delete 失败只作为次诊断。

- [ ] **Step 3: 验证 TaskUpdate 与 teammate stop 状态机并做最小修正**

保持 TaskUpdate 只收集 blockingError，不把 `preventContinuation` 当完成阻断。`stopHooks.ts` 必须先处理 `continue:false` 的 idle 优先级，再处理 blockingErrors；TaskCompleted block 不写任务状态，TeammateIdle block 继续反馈。若 RED 暴露其他调用点未传 ToolUseContext，在同一任务内补齐，不能新增平行全局 agent id。

- [ ] **Step 4: 运行 GREEN 与任务/Query 回归**

```bash
bun run --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 build
bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2AgentTaskHooks.test.ts tests/integration/sdk/wp2-integration-hooks.test.ts tests/wp2PromptStopHooks.test.ts tests/cronLifecycle.test.ts tests/b2ModelTeammateSettings.test.ts
bun run --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 typecheck
```

- [ ] **Step 5: 独立审查并提交**

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 add src/utils/hooks.ts src/tools/TaskCreateTool/TaskCreateTool.ts src/tools/TaskUpdateTool/TaskUpdateTool.ts src/query/stopHooks.ts src/utils/swarm/inProcessRunner.ts tests/wp2AgentTaskHooks.test.ts tests/integration/sdk/wp2-integration-hooks.test.ts
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 commit -m "Implement WP2-D task and teammate hooks" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 5: Elicitation/ElicitationResult 两阶段响应管线

**Files:**
- Create: `src/services/mcp/elicitationResponse.ts`
- Modify: `src/services/mcp/elicitationHandler.ts`
- Modify: `src/services/mcp/useManageMCPConnections.ts` 的 handler 注册
- Modify: `src/utils/sdkQuery.ts` 的 handler 注册
- Modify: `src/cli/print.ts:1301-1374` 的 external-MCP handler
- Modify: `src/services/mcp/client.ts:2873-3089` 的 `-32042` URL consent/retry 状态机
- Modify: `src/utils/hooks.ts:5249-5445`
- Modify: `src/screens/REPL.tsx:6673-6710`
- Modify: `src/components/mcp/ElicitationDialog.tsx` 的 responding/最终 action 呈现
- Test: `tests/wp2ElicitationHooks.test.ts`
- Modify: `tests/integration/sdk/mcp.test.ts:380-452`
- Test: `tests/integration/sdk/wp2-integration-hooks.test.ts`

**Interfaces:**
- Produces: `resolveElicitationPhase(hookResponse): {kind:'resolved';result}|{kind:'needs-user'}`；`applyElicitationResultOverride(original, override?)`；`maskPersonOnlyResult(serverName, pluginSource, result, requestedSchema)`；携带 `pluginSource/requestedSchema/mode/elicitationId` 的共享 direct 阶段归并器，供 interactive handler 与 print external-MCP 共用。
- `ElicitationRequestEvent.respond` 统一返回 `Promise<ElicitResult>`，但 `-32042` 的 phase-1 accept 仅向 REPL 返回用于保留 waiting 的 accept，不 resolve retry、不提前执行 Result；真正 retry 仍由 onWaitingDismiss 驱动。
- person-only 精确判定为 `serverName==='plugin:claude-test:browser' && pluginSource==='cc-plugin-claude-test@builtin'`；同名其他 pluginSource 和普通 plugin 一律不适用。普通 hook 响应早退；person-only 仅 hook accept 继续人工流程，decline/cancel 映射 cancel 并早退。Result hook 只能把人工 accept 变为 cancel，其他改写返回人工原结果。
- person-only 的顶层 password 字符串字段（无 format/enum/oneOf）在 Result hooks 输入中替换为 `[masked]`；嵌套 schema 沿用 MCP 的 flat primitive 校验并拒绝。所有 response debug 日志、Result 输入和异常诊断不得含原密码，普通 server 不做全局脱敏。

- [ ] **Step 1: 先修既有错误 SDK 预期并写 form/URL/person-only RED**

把 `tests/integration/sdk/mcp.test.ts` 的目标测试改为：Elicitation hook 返回 `SDK_MCP_HOOK_ANSWER_33B`，`callbackCalls=0`、`resultInputs=[]`，server 最终收到同一 hook answer，而不是 `SDK_MCP_RESULT_FINAL_33B`。另加 onElicitation 用户响应由 Result 改写的独立测试，防止把早退误修成完全禁用 Result。

新增纯/真实 handler 测试：exit 2/top-level block/decline 优先；URL hook accept 不打开 opener；URL 用户 accept × Result cancel/decline 时 queue 移除且不进入 completion 等待；abort cancel 且 queue/listener 清空；person-only 的人工 accept 被 Result 改写为非 accept 时 server 收 cancel，password 输入仅为 `[masked]`，其他 action/content 改写不覆盖人工结果。

为 MCP debug 增加真实 sink：用户 `password=secret` 后，日志、Result 输入与异常诊断均不含 secret；普通 server 的 response 日志不变。补同名仿冒 plugin、普通 plugin、password 带 format/enum/oneOf 和嵌套 schema 负例。真实 REPL/ElicitationDialog 测试必须等待最终 action 后再断言 queue/opener/abandonWaiting，不能只测 handler 返回值。

增加 print external-MCP 与 REPL `-32042` 两条真实路径：普通 hook 早退、person-only accept 继续人工、用户 accept × Result cancel/decline、最终 opener/queue/abandonWaiting/retry 次数和 debug sink。`-32042` 必须验证 accept 本身不提前 retry，只有 completion/Retry now 后才恰好重试一次；最终非 accept 不重试且 waiting 资源释放。

- [ ] **Step 2: 运行 RED 并实现响应辅助**

`resolveElicitationPhase()` 只以 `hookResponse===undefined` 判定 needs-user，任何 action 都算 resolved。`applyElicitationResultOverride()` 在无 override 时返回原对象，有 override 时仅 action/content 按契约替换，content 缺省继承原 content。person-only mask 只针对指定内建 server metadata 和 password 字符串 schema，不能泛化到普通 plugin。

先跑 helper 纯测试，再跑 SDK 文件确认 handler 仍有早退 RED。

- [ ] **Step 3: 接 handler 早退、person-only 与 abort 清理**

`registerElicitationHandler()` 先判定精确 person-only 身份：普通 server 的 `hookResponse` 非空时记录 byHook 并直接 return；person-only 仅 accept 进入人工流程，decline/cancel 映射 cancel 并早退。任何已解析 hook 响应都禁止执行 Result。无早退时才调用 handleElicitation/dialog，再执行 Result。

`ElicitationRequestEvent.respond` 改为 `Promise<ElicitResult>`：dialog 的原始响应先经过 exactly-once Result 归并，再把最终 result 返回给 REPL 并 resolve handler。REPL `onResponse` 在 await 最终 action 前不得进入 URL phase 2；设置 responding 防止重复提交，最终非 accept 时移除 queue并调用一致 abandonWaiting，最终 accept 才保留 completion 等待。`ElicitationDialog` 只呈现 responding/最终状态，不能自行提前提交不可逆等待状态。abort/迟到响应由 settled guard 去重，并移除 listener。

person-only 人工响应先 mask 再给 Result hooks，最终按规则返回原结果或 cancel；普通 server 使用 `applyElicitationResultOverride()`。`logMCPDebug` 在 raw/final response 记录前复用同一 mask，日志只保留 action/字段名或 masked content；debug sink 验证 secret 不泄露。

`src/cli/print.ts` 不得保留独立简化版管线：把 `connection.config.pluginSource`、requestedSchema、mode/elicitationId 传入同一 direct 阶段归并器，普通 hook 早退和 person-only accept/Result/mask 与 interactive handler 完全一致。print structuredIO 的用户响应才执行 Result。

`src/services/mcp/client.ts` 的 `-32042` 同样先走共享 hook/person-only 阶段，但保留 consent→completion/retry 两阶段：普通 hook accept 可直接 retry；person-only accept 进入人工；phase-1 respond 对 accept 只向 REPL 返回 accept 以保留 waiting，不 resolve retry、不跑 Result。onWaitingDismiss 才产生最终用户结果并运行 Result，最终非 accept 必须 abandonWaiting/清 queue且不 retry，最终 accept 才按原上限重试。所有 response 日志使用相同 mask，不能通过统一类型把 accept 提前 resolve。

- [ ] **Step 4: 运行真实 MCP GREEN 与回归**

```bash
bun run --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 build
bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2ElicitationHooks.test.ts tests/integration/sdk/mcp.test.ts tests/integration/sdk/wp2-integration-hooks.test.ts tests/monitorMcpToolCall.test.ts tests/monitorMcpTask.test.ts
bun run --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 typecheck
```

- [ ] **Step 5: 独立审查并提交**

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 add src/services/mcp/elicitationResponse.ts src/services/mcp/elicitationHandler.ts src/services/mcp/useManageMCPConnections.ts src/utils/sdkQuery.ts src/cli/print.ts src/services/mcp/client.ts src/utils/hooks.ts src/screens/REPL.tsx src/components/mcp/ElicitationDialog.tsx tests/wp2ElicitationHooks.test.ts tests/integration/sdk/mcp.test.ts tests/integration/sdk/wp2-integration-hooks.test.ts
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 commit -m "Implement WP2-D elicitation response hooks" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 6: WorktreeCreate/Remove 路径与清理状态机

**Files:**
- Create: `src/utils/worktreeHookPath.ts`
- Modify: `src/utils/hooks.ts:5803-5896`
- Modify: `src/utils/worktree.ts:677-753,788-869,877-995`
- Modify: `src/tools/ExitWorktreeTool/ExitWorktreeTool.ts:286-320`
- Modify: `src/components/WorktreeExitDialog.tsx:70-89,160-194`
- Test: `tests/wp2WorktreeHooks.test.ts`
- Test: `tests/integration/config-acceptance/wp2-integration-hooks.test.ts`

**Interfaces:**
- Produces: `parseWorktreeCreateResults(results): string`，所有匹配 hook 必须成功；command 取 strip ANSI 后最后非空行，HTTP/callback 使用已归一化 worktreePath。
- Produces: `validateWorktreeHookPath(raw, {cwd,boundary}): Promise<string>`，`boundary` 为 `{kind:'git';repoRoot:string}` 或 `{kind:'non-git';baseCwd:string}`；Create 失败不提交 session。git 只在 repoRoot 内拒绝 symlink，non-git 以 launch baseCwd 为同类检查边界；受信任 hook 返回的外部绝对目录允许，但仍须通过 dot/stat/realpath 检查。
- Remove 返回 `{kind:'not_configured'|'removed'|'kept'|'failed'; path:string; error?:string}`；非零且目录存在为 failed，目录已消失为 removed，退出 0 且目录存在为 kept。`not_configured` 只允许交互 session cleanup 的上游 git fallback；agent/workflow 永远 kept，不能借此删除。

- [ ] **Step 1: 写 stdout、路径与 Remove 组合 RED**

使用临时 git repo 与非 git 目录：command 输出 banner+ANSI+最后一行 path；另一 hook 非零时即使有成功 path 也创建失败。绝对路径含 `.`/`..`、repo 内 symlink escape、非目录均拒绝且 `getCurrentWorktreeSession()` 为 null。分别列出 git/non-git 的相对路径、受信任外部绝对目录、boundary 内 symlink 与外部 symlink 通过/拒绝用例；non-git 不得传空 repoRoot 或跳过 ancestry 检查。

真实 `ExitWorktreeTool` 与 `WorktreeExitDialog` 各跑非零+目录存在：不得 `recordWorktreeExit`、不得显示 exiting anyway/成功，恢复 active worktree cwd 与可重试 session/config；随后重试成功恰好清理一次。Create-hook-only 场景单独断言无 Remove hook 时仅交互 cleanup 可按上游 git fallback，agent/workflow 不执行 fallback。

Remove 覆盖 2×2：退出 0/非零 × 目录存在/不存在。非零+存在时 `cleanupWorktree()` reject 且 session/config 保留；非零+不存在允许完成；0+存在为 kept，不 git fallback、不删 hook 分支。`removeAgentWorktree` 的 `hookBased===true` 分支不执行 Remove hook并返回保留，验证 agent/workflow 不自动删除。

- [ ] **Step 2: 运行 RED 并实现输出/路径辅助**

`parseWorktreeCreateResults()` 先收集任何 `!succeeded`，有则抛出固定有界诊断；随后选择首个成功非空 path。command 每行使用 `stripAnsi`，取最后非空行；空输出抛错。`validateWorktreeHookPath()` 对绝对 raw 在 normalize 前拒绝 dot segment，对相对 raw 用 `resolve(cwd,raw)`；`stat().isDirectory()` 和 `realpath()` 必须通过。git boundary 逐段 lstat repoRoot 内路径，non-git 逐段检查 launch baseCwd 内路径；boundary 外只接受受信任 hook 提供的真实目录。不得在校验失败后删除 raw path。

- [ ] **Step 3: 接 Create/Remove 与 session 提交**

`executeWorktreeCreateHook()` 返回验证后的路径，不再返回整个 trim stdout。`createWorktreeForSession/createAgentWorktree/execIntoTmuxWorktree` 只在 helper 成功后写 session/config；hook 存在时跳过 git 与 `.worktreeinclude`，失败不得 fallback。

`executeWorktreeRemoveHook()` 返回上述 union。`cleanupWorktree()` 对 failed 保留 session/config、恢复 active worktree cwd 并抛错；removed/kept 才清理，kept 日志不得声称目录已删除。无 Remove hook 的 `not_configured` 只在交互 session cleanup 中按官方文档尝试 `git worktree remove --force`：git 可识别则 removed，无法识别或非 git 则 kept；该 fallback 不删除 hook 分支。Remove hook 已运行后绝不 fallback。`removeAgentWorktree` 对 hookBased 直接返回 kept，不调用 hook 或 git。

`ExitWorktreeTool` 必须等 cleanup 成功后才 kill tmux、restore original cwd、记录 removed 并返回成功；失败恢复 active worktree cwd并返回可重试错误。`WorktreeExitDialog` catch 不得 `recordWorktreeExit`、不得进入 done/exiting anyway，保留 asking/error 和恢复信息；重试成功恰好执行一次成功提交。

- [ ] **Step 4: 运行真实 git/非 git GREEN 与回归**

```bash
bun run --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 build
bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/wp2WorktreeHooks.test.ts tests/integration/config-acceptance/wp2-integration-hooks.test.ts tests/b3WorktreeSettings.test.ts tests/b3SandboxSettings.test.ts tests/b3AttributionSettings.test.ts
bun run --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 typecheck
```

不得运行 live tmux/SSH；所有 worktree 场景只使用临时目录和本地 git。

- [ ] **Step 5: 独立审查并提交**

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 add src/utils/worktreeHookPath.ts src/utils/hooks.ts src/utils/worktree.ts src/tools/ExitWorktreeTool/ExitWorktreeTool.ts src/components/WorktreeExitDialog.tsx tests/wp2WorktreeHooks.test.ts tests/integration/config-acceptance/wp2-integration-hooks.test.ts
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 commit -m "Implement WP2-D worktree lifecycle hooks" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 7: 全入口 dist、whole-branch 终审与矩阵验收

**Files:**
- Test: `tests/integration/sdk/wp2-integration-hooks.test.ts`
- Test: `tests/integration/config-acceptance/wp2-integration-hooks.test.ts`
- Modify: `fixtures/upstream-config/2.1.311/compatibility.yaml`（仅用户批准后）
- Modify: `fixtures/upstream-config/2.1.311/roadmap-audits/WP2.yaml`（仅用户批准后同步 14 项台账）
- Modify: `tests/upstreamConfigImplementationRoadmap.test.ts`（仅计数与精确 ID 断言）
- Modify: `docs/superpowers/specs/2026-12-21-upstream-integration-hooks-design.md`（最终证据与 approved，仅用户批准后）
- Modify: `docs/architecture/coverage/upstream-integration-hooks.yaml`、`manifest.yaml`、`docs/architecture/INDEX.md`（仅用户批准后）

**Interfaces:**
- 两个 integration 文件覆盖全部 14 个事件与 Stop 守卫，但按真实 consumer 分组，不要求每个事件都强行经过所有 surface。
- whole-branch review 使用 merge-base 到最终 HEAD 的完整 review package；逐任务 Minor findings 一并 triage。

- [ ] **Step 1: 补齐真实 dist 负例与 A/B owner**

SDK 至少覆盖 register_repo_root、Subagent spawn/resume/compact、Task tools、form/URL elicitation、A/B cron 和 pending 清理。CLI/PTY 至少覆盖 InstructionsLoaded eager/lazy/compact、Shell cwd、FileChanged、ConfigChange settings/skills、`/add-dir`、临时 git/非 git worktree。所有场景以模型请求、control response、server 最终响应、任务文件、watcher list、session/config 或真实目录为断言。

**逐 ID 验收矩阵（矩阵批准硬门禁）。** 下表的 SDK/CLI 是上述两个 integration 文件，Runner 是 `tests/wp2AgentTaskHooks.test.ts` 中真实 `inProcessRunner` 测试。每行成功测试必须独立覆盖括号内 WP2 scenario；每行还必须各有 `invalid-hook-failure`、`exit-code-failure`、`timeout-abort-failure`、`resource-unregister-failure` 四个测试，使用所列共同前缀并验证真实副作用。通用 executor 测试只能补充，不能替代这些消费者证据。

| ID / 消费者 | 成功测试名与 scenarios | 四类失败测试共同前缀与最终断言 |
|---|---|---|
| ConfigChange / CLI | `reloads latest settings and applies ConfigChange stdout`（real-trigger、matcher、stdout） | `ConfigChange failure preserves coherent reload:`；非法输出不误阻断，exit 2 阻断，非 2 不阻断，timeout/abort/unregister 无迟到 reload |
| CwdChanged / CLI | `updates cwd env and watch paths from CwdChanged`（real-trigger、event-payload、stdout） | `CwdChanged failure keeps latest cwd:`；A→B→C 过期结果不提交，timeout/abort/dispose 后无旧通知或跨 owner canonical env |
| DirectoryAdded / SDK+CLI | `registers repo root and reports slash DirectoryAdded`（real-trigger、matcher、stdout） | `DirectoryAdded failure does not roll back directory:`；invalid/exit/timeout/abort/unregister 均不回滚权限，SDK 仅 debug，slash 至多一次主动回复 |
| FileChanged / CLI | `watches literal and dynamic FileChanged paths`（real-trigger、matcher、stdout） | `FileChanged failure preserves current watcher:`；非法/exit/timeout/abort/unregister 无迟到清空、通知或跨 owner 事件 |
| InstructionsLoaded / CLI | `emits eager lazy include and compact InstructionsLoaded`（real-trigger、matcher、stdout） | `InstructionsLoaded failure stays observational:`；invalid/exit/timeout/abort/unregister 不改变加载内容、不重复发事件 |
| SubagentStart / SDK+Runner | `injects SubagentStart context once across resume teammate and compact`（real-trigger、matcher、stdout） | `SubagentStart failure still starts correct agent:`；invalid/exit/timeout/abort/unregister 不重复 context、不串 owner |
| SubagentStop / SDK | `continues SubagentStop with parent snapshots`（real-trigger、matcher、stdout） | `SubagentStop failure bounds continuation:`；invalid/exit/timeout/abort/unregister 遵守 stop cap、父 session 快照与 cleanup |
| TaskCreated / SDK | `rolls back blocked TaskCreated and emits payload`（real-trigger、event-payload、stdout） | `TaskCreated failure finalizes task exactly once:`；invalid 非阻断保留，exit 2/abort 删除，timeout/unregister 无幻影任务 |
| TaskCompleted / SDK+Runner | `keeps TaskCompleted open on block and honors continue false`（real-trigger、event-payload、stdout） | `TaskCompleted failure preserves task state:`；invalid/exit/timeout/abort/unregister 不误提交 completed/idle |
| TeammateIdle / Runner | `submits TeammateIdle decisions in real runner`（real-trigger、event-payload、stdout） | `TeammateIdle failure preserves idle ownership:`；invalid/exit/timeout/abort/unregister 不重复反馈、不误 idle |
| Elicitation / SDK+print+REPL `-32042` | `resolves direct print and error URL Elicitation before fallback`（real-trigger、matcher、stdout；含 person-only accept 继续人工） | `Elicitation failure selects correct fallback:`；invalid 回退用户，exit 2 decline，timeout/abort cancel，unregister 无 pending/Result，`-32042` 不提前 retry |
| ElicitationResult / SDK+print+REPL `-32042` | `applies ElicitationResult only to user responses and final URL retry`（real-trigger、matcher、stdout） | `ElicitationResult failure preserves safe response:`；invalid 原样，decline/cancel 一致，timeout/abort/unregister 无迟到 UI/retry/secret |
| WorktreeCreate / CLI | `creates validated hook worktree without git fallback`（real-trigger、event-payload、stdout） | `WorktreeCreate failure preserves session:`；invalid/exit/timeout/abort/unregister 无未校验 cwd/session、无 git fallback |
| WorktreeRemove / CLI | `keeps failed WorktreeRemove recoverable and retries once`（real-trigger、event-payload、stdout） | `WorktreeRemove failure preserves recovery:`；invalid/exit/timeout/abort/unregister 不 record exit、不丢 session/config |
| Stop（守卫）/ SDK | `emits Stop parent background and cron snapshots`（real-trigger、event-payload、stdout） | `Stop failure preserves bounded stop semantics:`；invalid/exit/timeout/abort/unregister 无跨 owner payload 或迟到 continuation |

任一行缺测试、只有合成 executor 证据或四类失败被合并成无行为断言时，不得进入 Step 3 的矩阵批准请求。

先建立隔离的 `175a9f35` 基线产物并保存 RED，再构建当前实现取得 GREEN。不得使用 Tasks 2–6 已构建的 current dist 冒充 baseline：

```bash
BASE=$(mktemp -d /tmp/wp2d-baseline-XXXXXX)
WT=/Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0
git -C "$WT" archive 175a9f35 | tar -x -C "$BASE"
bun --cwd "$BASE" install --frozen-lockfile
cp "$WT/tests/integration/sdk/wp2-integration-hooks.test.ts" "$BASE/tests/integration/sdk/"
cp "$WT/tests/integration/config-acceptance/wp2-integration-hooks.test.ts" "$BASE/tests/integration/config-acceptance/"
bun --cwd "$BASE" run build
bun --cwd "$BASE" test tests/integration/sdk/wp2-integration-hooks.test.ts tests/integration/config-acceptance/wp2-integration-hooks.test.ts
bun run --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 build
bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/integration/sdk/wp2-integration-hooks.test.ts tests/integration/config-acceptance/wp2-integration-hooks.test.ts
```

基线命令必须记录预期 RED 的真实消费者断言，不能只接受模块不存在、依赖安装失败或 harness 错误；若新测试依赖后加的 support 接口，只复制对应测试 support 并在报告区分测试支架与生产文件。随后 current 命令必须 exit 0。

- [ ] **Step 2: 运行全量本地门禁**

```bash
bun install --frozen-lockfile
bun run generate:sdk-types
bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 scripts/check-design-docs.ts
bun run typecheck
bun run build
bun run test
bun run test:integration --suite=sdk --no-build
bun run test:integration --suite=config-acceptance --no-build
bun scripts/checkUpstreamConfigCompatibility.ts --mode final
bun scripts/checkUpstreamConfigImplementationRoadmap.ts
bun dist/main.js --version
bun dist/main.js --help
```

全部以真实退出码为准；全量 test 需汇总各文件 pass/fail，不得只看最后一个文件。design gate 不得再出现本包 GHOST_COVERAGE。记录 0 errors 中的既有 draft warnings，不把 warnings 冒充新错误。

- [ ] **Step 3: 独立 whole-branch 审查并整改**

生成 merge-base..HEAD 的完整 diff package，交给未参与实现的 configured reviewer，对照 spec 的 14 项、Stop 守卫、owner 隔离、失败路径和真实 dist 证据。Critical/Important 必须由一个 fixer 集中整改并针对复审；Minor 在 ledger 记录并 triage。只有 Spec PASS / Code APPROVED / Ready YES / 0 findings 才向用户请求最终 spec 与精确矩阵批准。

- [ ] **Step 4: 用户批准后转换精确 14 项**

未获明确批准前保持矩阵 119/594、spec draft。批准后仅对精确 14 项写入完整 aligned 记录，缺任何字段都不得提交：

- `status: aligned`、`verifiedVersion: 2.1.311`、`currentReview.by: kimi`、`currentReview.at` 使用用户批准当天的 ISO `YYYY-MM-DD`、`currentReview.baseline: 2.1.311`、`spec: upstream-integration-hooks`。
- `dimensions.path/type/default/source/precedence/runtime` 六项均为 `status: aligned`，并分别填写对应实现与真实消费者证据。
- 更新真实 `implementation/tests/evidence/notes`，`exclusion: null`，`ownerBatch` 保持原值；notes 明确独立终审、用户批准及未执行的 live 边界。
- Stop 保持原 aligned ID/status，只追加本次守卫测试与证据，不重复计数。
- `roadmap-audits/WP2.yaml` 对同一 14 项更新 `capability: present`、真实 consumers 与 `owningSpec: upstream-integration-hooks`；`acceptanceScenarios` 和 `externalEvidence: offline` 原样保留，其他 WP2 条目不动，原始 IDs 不变。
- `tests/upstreamConfigImplementationRoadmap.test.ts` 增加精确 14-ID 转换集合、WP2 台账 consumers/capability 和不变项断言，不能只改总数。

随后更新 spec/coverage/manifest/INDEX 为 approved，并追加最终 head、review、全量测试、离线边界。运行：

```bash
bun scripts/checkUpstreamConfigCompatibility.ts --mode final
bun scripts/checkUpstreamConfigImplementationRoadmap.ts
bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 scripts/check-design-docs.ts
bun test tests/upstreamConfigImplementationRoadmap.test.ts
```

预期 final/roadmap/design 0 errors，矩阵 133/580/8/10，roadmap 620 IDs / 0 diagnostics，原始 origin 不变。

- [ ] **Step 5: 提交最终证据并按用户授权推送验收**

```bash
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 add fixtures/upstream-config/2.1.311/compatibility.yaml fixtures/upstream-config/2.1.311/roadmap-audits/WP2.yaml tests/upstreamConfigImplementationRoadmap.test.ts docs/superpowers/specs/2026-12-21-upstream-integration-hooks-design.md docs/architecture/coverage/upstream-integration-hooks.yaml docs/architecture/coverage/manifest.yaml docs/architecture/INDEX.md
git -C /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 commit -m "Approve WP2-D integration hook alignment" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

只有用户明确授权后才普通 push PR #17 分支并等待真实 CI；失败记录保留并修根因。PR 正文登记最终 head、矩阵、独立终审、测试与离线边界，保持 OPEN，未获单独确认不得合并 main。
