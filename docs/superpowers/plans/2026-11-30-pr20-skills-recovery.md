# Skills 动态加载回调恢复 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复 `B3-skills-07`：即使启动时不存在静态 skill/command watch path，动态加载事件仍清理命令缓存并通知订阅者。

**Architecture:** 只调整 `skillChangeDetector.initialize()` 的注册顺序。动态加载回调不依赖 Chokidar watcher；空路径时 watcher 相关逻辑保持跳过，`watchNewDynamicDirs()` 仍对空 watcher no-op。

**Tech Stack:** Bun test、TypeScript、现有 `emitSkillsLoaded`、`skillChangeDetector.subscribe`、Chokidar。

## Global Constraints

- 先完成主计划 Task 0；本任务只处理 `B3-skills-07`。
- 不扩展 watcher 创建机制，不改变动态 skill 的命名或加载 API。
- 测试隔离 `HOME`、`CLAUDE_CONFIG_DIR` 和 cwd，保证静态 watch paths 为空。
- 测试恢复所有环境变量、cwd、订阅和 watcher 状态，不读取真实用户 skills。
- 提交以 `Co-Authored-By: Claude <noreply@anthropic.com>` 结尾。

---

### Task 1: 让动态回调注册独立于静态 watcher

**Files:**
- Modify: `src/utils/skills/skillChangeDetector.ts:88-154`
- Test: `tests/skillsLifecycle.test.ts:146-158`
- Read: `src/skills/loadSkillsDir.ts` 中 `emitSkillsLoaded` 与 `onDynamicSkillsLoaded`

**Interfaces:**
- Consumes: `emitSkillsLoaded(): void`、`skillChangeDetector.subscribe(listener: () => void): () => void`、`initialize(): Promise<void>`。
- Produces: 相同的公共接口；空静态路径初始化后，`emitSkillsLoaded()` 仍触发命令缓存清理和 `skillsChanged.emit()`。

- [ ] **Step 1: 添加空静态路径下的 RED 测试**

在测试文件顶部添加 `import { randomUUID } from 'crypto'`，并在 `skillChangeDetector idempotency` describe 后添加：

```ts
describe('skillChangeDetector dynamic loading without static paths', () => {
  it('notifies subscribers and keeps dynamic loading active', async () => {
    const isolated = join(tmpdir(), `flash-skills-${randomUUID()}`)
    await mkdir(isolated, { recursive: true })

    const oldCwd = process.cwd()
    const oldHome = process.env.HOME
    const oldConfig = process.env.CLAUDE_CONFIG_DIR
    const events: string[] = []

    try {
      process.chdir(isolated)
      process.env.HOME = isolated
      process.env.CLAUDE_CONFIG_DIR = join(isolated, '.claude')
      await skillChangeDetector.resetForTesting()
      const unsubscribe = skillChangeDetector.subscribe(() => {
        events.push('changed')
      })

      try {
        await skillChangeDetector.initialize()
        emitSkillsLoaded()
        expect(events).toEqual(['changed'])
      } finally {
        unsubscribe()
        await skillChangeDetector.dispose()
      }
    } finally {
      process.chdir(oldCwd)
      if (oldHome === undefined) delete process.env.HOME
      else process.env.HOME = oldHome
      if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = oldConfig
      await rm(isolated, { recursive: true, force: true })
    }
  })
})
```

- [ ] **Step 2: 确认 RED 确实来自提前 return**

```bash
bun test tests/skillsLifecycle.test.ts --timeout 10000
```

Expected: 新测试 FAIL，`events` 为 `[]`；`initialize()` 在 `paths.length===0` 返回，回调未注册。若静态路径非空导致意外 PASS，检查环境隔离，不能通过删除断言掩盖。

- [ ] **Step 3: 移动现有回调注册块**

将下面整块从 watcher 创建之后移动到 `initialized = true` 之后、`getWatchablePaths()` 之前；回调内容保持原样：

```ts
if (!dynamicSkillsCallbackRegistered) {
  dynamicSkillsCallbackRegistered = true
  onDynamicSkillsLoaded(() => {
    clearCommandMemoizationCaches()
    skillsChanged.emit()
    watchNewDynamicDirs()
  })
}

const paths = await getWatchablePaths()
if (paths.length === 0) return
```

不得复制出第二个注册块；watcher 初始化、`unlinkDir` 和 cleanup 注册保持原顺序。

- [ ] **Step 4: 验证 GREEN 和生命周期回归**

```bash
bun test tests/skillsLifecycle.test.ts --timeout 10000
bun test tests/commandsFramework.test.ts tests/plugins.integration.test.ts --timeout 15000
```

Expected: 新测试及既有 skills 测试全部 PASS；相邻 commands/plugins 测试退出 0。

- [ ] **Step 5: 提交 skills 修复**

```bash
git add src/utils/skills/skillChangeDetector.ts tests/skillsLifecycle.test.ts
git commit -m "Register dynamic skill callbacks without static watchers (B3-skills-07)" -m "Co-Authored-By: Claude <noreply@anthropic.com>"
```
