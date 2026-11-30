# Bridge Pointer 路径一致性恢复 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复 `B2-bridge-05`：bridge pointer 的 write、direct read 和 clear 使用同一 lexical key，并清理 PR #20 可能留下的 canonical 残留。

**Architecture:** 上游 2.1.212 的读写都直接使用 lexical path，因此恢复 `writeBridgePointer` 的 lexical 写入。`readBridgePointerAcrossWorktrees` 保留 canonical fallback 作为兼容读取；`clearBridgePointer` 对 lexical 与 canonical 两个已存在路径做幂等清理，但不双写。

**Tech Stack:** Bun test、TypeScript、Node `fs/promises`、现有 `canonicalizePath`/`sanitizePath`。

## Global Constraints

- 先完成主计划 Task 0；本任务只处理 `B2-bridge-05`。
- 不改变 pointer schema、TTL、worktree fanout 或 Remote Control 协议。
- 正常写入只产生 lexical path；canonical fallback 只用于读取/清理既有残留。
- macOS `/var`/`/private/var` 是关键 RED 平台；Linux 上路径相同的测试不能冒充该场景验证。
- 所有文件操作使用隔离的 `CLAUDE_CONFIG_DIR` 和临时目录。
- 提交以 `Co-Authored-By: Claude <noreply@anthropic.com>` 结尾。

---

### Task 1: 统一 lexical 写入并清理兼容残留

**Files:**
- Modify: `src/bridge/bridgePointer.ts:63-75`、`src/bridge/bridgePointer.ts:196-212`
- Test: `tests/bridge.test.ts:113-161`
- Read: `src/utils/sessionStoragePortable.ts` 中 `canonicalizePath`

**Interfaces:**
- Consumes: `canonicalizePath(dir: string): Promise<string>`、`getBridgePointerPath(dir): string`。
- Produces: 现有 `writeBridgePointer(dir, pointer): Promise<void>`、`readBridgePointer(dir)`、`clearBridgePointer(dir): Promise<void>` 签名不变；clear 内部计算 `Set<string>` 去重路径。

- [ ] **Step 1: 添加 lexical direct-read 与 canonical 残留 RED 测试**

在 `tests/bridge.test.ts` 补充 `mkdir`、`dirname`、`realpath` import，并在 pointer 测试后添加：

```ts
test('lexical pointer writes are directly readable and clear canonical remnants', async () => {
  const dir = join(tempDir, 'project')
  await mkdir(dir, { recursive: true })
  const canonicalDir = await realpath(dir)
  const lexicalPath = getBridgePointerPath(dir)
  const canonicalPath = getBridgePointerPath(canonicalDir)
  const pointer = {
    sessionId: 'lexical-session',
    environmentId: 'lexical-env',
    source: 'standalone' as const,
  }

  await writeBridgePointer(dir, pointer)
  expect((await readBridgePointer(dir))?.sessionId).toBe('lexical-session')
  await expect(stat(lexicalPath)).resolves.toBeTruthy()

  // 模拟短暂 PR #20 版本在 canonical namespace 留下的 pointer。
  await mkdir(dirname(canonicalPath), { recursive: true })
  await writeFile(canonicalPath, JSON.stringify(pointer))
  await clearBridgePointer(dir)

  await expect(stat(lexicalPath)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(stat(canonicalPath)).rejects.toMatchObject({ code: 'ENOENT' })
})
```

- [ ] **Step 2: 在恢复基线上取得平台正确的 RED**

macOS 本地运行：

```bash
bun test tests/bridge.test.ts --timeout 15000
```

Expected: 在默认 macOS 临时目录（`/var/...`，canonical 为 `/private/var/...`）上，旧实现 write 到 canonical，第一次 direct read/stat 失败。Linux CI 上 lexical 与 canonical 相同时记录为“代码路径覆盖，非 macOS 分裂复现”，不得声称跨平台 RED。

- [ ] **Step 3: 恢复 lexical write**

将 `writeBridgePointer` 第一行改为：

```ts
const path = getBridgePointerPath(dir)
```

其余 mkdir/write/log/error 代码不变。不得再对 write-only 路径调用 `canonicalizePath`。

- [ ] **Step 4: 让 clear 幂等删除两个 namespace**

将 `clearBridgePointer` 替换为：

```ts
export async function clearBridgePointer(dir: string): Promise<void> {
  const paths = new Set<string>([getBridgePointerPath(dir)])
  try {
    paths.add(getBridgePointerPath(await canonicalizePath(dir)))
  } catch {
    // lexical cleanup below remains available when canonicalization fails
  }

  await Promise.all([...paths].map(async path => {
    try {
      await unlink(path)
      logForDebugging(`[bridge:pointer] cleared ${path}`)
    } catch (err: unknown) {
      if (!isENOENT(err)) {
        logForDebugging(`[bridge:pointer] clear failed: ${err}`, {
          level: 'warn',
        })
      }
    }
  }))
}
```

保留 `readBridgePointerAcrossWorktrees` 的 canonical fallback；其返回的 owning `dir` 仍指向实际读取路径。

- [ ] **Step 5: 验证 GREEN 与 fanout 回归**

```bash
bun test tests/bridge.test.ts --timeout 15000
bun test tests/remoteControl.test.ts --timeout 15000
```

Expected: 新测试、stale/corrupt、worktree fanout 和 remote-control 相邻测试均 PASS；macOS 上 canonical 残留也被删除。

- [ ] **Step 6: 提交 bridge 修复**

```bash
git add src/bridge/bridgePointer.ts tests/bridge.test.ts
git commit -m "Keep bridge pointer paths consistent (B2-bridge-05)" -m "Co-Authored-By: Claude <noreply@anthropic.com>"
```
