# Memory 路径包含恢复 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复 `B3-memory-07`：session memory 的路径检查统一使用共享 realpath containment，sibling-prefix symlink 不得读取目录外内容。

**Architecture:** 保留 `MemoryPathValidator` 作为现有调用方的薄适配器，删除其私有 `PathTraversalError`、deepest-existing walker 和 realpath root 逻辑。词法检查使用 `resolve` 后的“相等或 root + sep”，执行检查委托 `validateRealPathContainmentSync`。

**Tech Stack:** Bun test、TypeScript、Node `path`/临时文件系统、现有 `src/memdir/realPathContainment.ts`。

## Global Constraints

- 先完成主计划 Task 0；本任务只处理 `B3-memory-07`。
- 不改变 `scanMemoryFiles`、`MemoryPathValidator` 或 `validateMemoryPath` 的现有签名。
- 内部 symlink 可用；文件/目录逃逸、dangling link 和 ELOOP 失败关闭；missing root 保留首次创建。
- 不读取真实用户记忆，不调用模型或远程同步。
- 提交以 `Co-Authored-By: Claude <noreply@anthropic.com>` 结尾。

---

### Task 1: 用共享 containment 替换私有实现

**Files:**
- Modify: `src/services/SessionMemory/sessionMemoryUtils.ts:213-411`
- Read: `src/memdir/realPathContainment.ts:1-93`
- Read: `src/memdir/memoryScan.ts:39-90`
- Test: `tests/memoryPathValidation.test.ts`

**Interfaces:**
- Consumes: `validateRealPathContainmentSync(filePath: string, directory: string): string` 和共享 `PathTraversalError`。
- Produces: `MemoryPathValidator.isPlausiblyWithinMemoryDir(string): boolean`、`validateRealPathContainment(string): Promise<string>`；`PathTraversalError` 从共享模块 re-export，`memoryScan.ts` 无需改 import。

- [ ] **Step 1: 添加 session-memory sibling-prefix RED 测试**

在 `tests/memoryPathValidation.test.ts` 增加 imports：

```ts
import {
  MemoryPathValidator,
  PathTraversalError as SessionPathTraversalError,
} from '../src/services/SessionMemory/sessionMemoryUtils.ts'
import { scanMemoryFiles } from '../src/memdir/memoryScan.ts'
```

在 `memory realpath execution checks` describe 中添加：

```ts
test('session memory rejects file and directory sibling-prefix escapes', async () => {
  const root = join(testDir, 'session-memory')
  const sibling = join(testDir, 'session-memory-private')
  await mkdir(root)
  await mkdir(sibling)
  await writeFile(join(sibling, 'secret.md'), `---\ntype: project\ndescription: outside\n---\nsecret`)

  const fileLink = join(root, 'file-leak.md')
  const directoryLink = join(root, 'directory-leak')
  await symlink(join(sibling, 'secret.md'), fileLink)
  await symlink(sibling, directoryLink, 'dir')

  const validator = new MemoryPathValidator(root)
  await expect(validator.validateRealPathContainment(fileLink)).rejects.toBeInstanceOf(
    SessionPathTraversalError,
  )
  await expect(
    validator.validateRealPathContainment(join(directoryLink, 'secret.md')),
  ).rejects.toBeInstanceOf(SessionPathTraversalError)

  const headers = await scanMemoryFiles(root, new AbortController().signal)
  expect(headers.map(header => header.filename)).not.toContain('file-leak.md')
  expect(headers.some(header => header.filePath.startsWith(sibling))).toBe(false)
})
```

再添加 missing root、内部链接、dangling 和 loop 的边界测试：

```ts
test('session memory preserves internal links and missing-root creation', async () => {
  const root = join(testDir, 'session-memory')
  await mkdir(root)
  await writeFile(join(root, 'target.md'), 'target')
  await symlink(join(root, 'target.md'), join(root, 'internal.md'))

  const validator = new MemoryPathValidator(root)
  await expect(validator.validateRealPathContainment(join(root, 'internal.md')))
    .resolves.toBe(await realpath(join(root, 'target.md')))

  await rm(root, { recursive: true, force: true })
  const canonicalTestDir = await realpath(testDir)
  await expect(validator.validateRealPathContainment(join(root, 'new.md')))
    .resolves.toBe(join(canonicalTestDir, 'session-memory', 'new.md'))
})

test('session memory rejects dangling links and symlink loops', async () => {
  const root = join(testDir, 'session-memory')
  await mkdir(root)
  await symlink(join(root, 'missing.md'), join(root, 'dangling.md'))
  await symlink('loop-b.md', join(root, 'loop-a.md'))
  await symlink('loop-a.md', join(root, 'loop-b.md'))
  const validator = new MemoryPathValidator(root)

  await expect(validator.validateRealPathContainment(join(root, 'dangling.md')))
    .rejects.toBeInstanceOf(SessionPathTraversalError)
  await expect(validator.validateRealPathContainment(join(root, 'loop-a.md')))
    .rejects.toBeInstanceOf(SessionPathTraversalError)
})
```

- [ ] **Step 2: 在恢复基线上确认 RED**

```bash
bun test tests/memoryPathValidation.test.ts --timeout 15000
```

Expected: sibling-prefix 测试 FAIL，validator 返回目录外 realpath 或 scan 返回 `file-leak.md`；dangling/loop 若因原实现其他缺陷失败也记录实际错误，但不得把它当作 sibling-prefix 的替代证据。

- [ ] **Step 3: 替换 validator 的私有路径逻辑**

在 `sessionMemoryUtils.ts` 的 path import 中加入 `resolve` 和 `sep`，并添加：

```ts
import {
  PathTraversalError,
  validateRealPathContainmentSync,
} from '../../memdir/realPathContainment.js'

export { PathTraversalError } from '../../memdir/realPathContainment.js'
```

删除本地 `class PathTraversalError`、`normalizedMemoryDir = join(...)`、`getRealMemoryDir` 和 `realpathDeepestExisting`。将 validator 头部和两个检查方法收敛为：

```ts
export class MemoryPathValidator {
  private readonly memoryDir: string
  private readonly normalizedMemoryDir: string

  constructor(memoryDir?: string) {
    this.memoryDir = memoryDir ?? dirname(getSessionMemoryPath())
    this.normalizedMemoryDir = resolve(this.memoryDir)
  }

  isPlausiblyWithinMemoryDir(candidatePath: string): boolean {
    const normalized = resolve(candidatePath)
    return normalized === this.normalizedMemoryDir ||
      normalized.startsWith(this.normalizedMemoryDir + sep)
  }

  async validateRealPathContainment(candidatePath: string): Promise<string> {
    if (!this.isPlausiblyWithinMemoryDir(candidatePath)) {
      throw new PathTraversalError(`Path escapes memory directory: ${candidatePath}`)
    }
    return validateRealPathContainmentSync(candidatePath, this.memoryDir)
  }

  sanitizePathKey(key: string): string {
    if (key.includes('\0')) {
      throw new PathTraversalError(`Null byte in path key: ${key}`)
    }

    let decoded: string
    try {
      decoded = decodeURIComponent(key)
    } catch {
      decoded = key
    }

    if (decoded !== key && (decoded.includes('../') || decoded.includes('/'))) {
      throw new PathTraversalError(`URL-encoded traversal in path key: ${key}`)
    }

    const normalized = key.normalize('NFKC')
    if (
      normalized !== key &&
      (normalized.includes('../') ||
        normalized.includes('/') ||
        normalized.includes('\\') ||
        normalized.includes('\0'))
    ) {
      throw new PathTraversalError(
        `Unicode-normalized traversal in path key: ${key}`,
      )
    }

    if (key.includes('\\')) {
      throw new PathTraversalError(`Backslash in path key: ${key}`)
    }
    if (key.startsWith('/') || /^[A-Za-z]:/.test(key)) {
      throw new PathTraversalError(`Absolute path key: ${key}`)
    }
    if (key.includes('../') || key.includes('..\\')) {
      throw new PathTraversalError(`Path traversal in key: ${key}`)
    }
    return key
  }
}
```

保留全局 validator 和 `validateMemoryPath(path)` 适配器；删除不再使用的 import，但 cursor manager 仍在使用的 `getFsImplementation` 不得误删。

- [ ] **Step 4: 验证 GREEN 和相邻 memory 行为**

```bash
bun test tests/memoryPathValidation.test.ts tests/memory.test.ts tests/memoryPaths.test.ts --timeout 20000
bun test tests/contextCompaction.test.ts --timeout 20000
```

Expected: 所有命令退出 0；sibling-prefix 不再进入 scan，内部链接、missing root、auto/team memory 行为保持。

- [ ] **Step 5: 提交 memory 修复**

```bash
git add src/services/SessionMemory/sessionMemoryUtils.ts tests/memoryPathValidation.test.ts
git commit -m "Share memory realpath containment checks (B3-memory-07)" -m "Co-Authored-By: Claude <noreply@anthropic.com>"
```
