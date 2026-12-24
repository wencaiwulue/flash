# Attachments Producer 级超时恢复 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复 `B2-attachments-04`：任一 attachment producer 超时不得清空已完成的 sibling，且所有 timeout timer 在 settle 后清理。

**Architecture:** 在 `attachments.ts` 内用一个泛型 helper 包装 producer 数组。每个 producer 复用 `withTimeout`，再由 `Promise.allSettled` 聚合；保留现有结果 flatten/filter 和 main/thread 并行边界，不增加取消协议。

**Tech Stack:** Bun test、TypeScript、Promise `allSettled`、现有 `src/utils/sleep.ts:withTimeout`。

## Global Constraints

- 先完成主计划 Task 0 的完整恢复提交；本任务只处理 `B2-attachments-04`。
- 保持 `getAttachments` 的返回结构和 1000ms 预算，不改变公开 API。
- 超时不代表底层 I/O 已取消；不得把迟到的 producer 结果追加到已返回批次。
- 保留 queued command、user attachment 先行以及 thread/main 并行语义。
- 测试使用临时文件和永不 settle 的本地 Promise，不调用真实 MCP。
- 提交以 `Co-Authored-By: Claude <noreply@anthropic.com>` 结尾。

---

### Task 1: 以 producer 级超时替代批次空数组 fallback

**Files:**
- Modify: `src/utils/attachments.ts:70-90`（import 区域）、`src/utils/attachments.ts:826-831`、`src/utils/attachments.ts:1001-1015`
- Test: `tests/attachments.test.ts:86-123`
- Read: `src/utils/sleep.ts:60-83`

**Interfaces:**
- Consumes: `withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T>`。
- Produces: 私有 `settleAttachmentProducers<T>(producers: Promise<T>[]): Promise<PromiseSettledResult<T>[]>`；`getAttachments` 的签名和返回类型不变。

- [ ] **Step 1: 添加 fast file + stalled MCP 的 RED 测试**

在 `tests/attachments.test.ts` 的现有 hanging MCP 测试后添加：

```ts
test('preserves a fast file when an unrelated MCP producer stalls', async () => {
  const fastPath = join(tempDir, 'fast.txt')
  await writeFile(fastPath, 'fast attachment content')
  const never = new Promise(() => {})
  const client = {
    name: 'slow-server',
    type: 'connected',
    client: { readResource: () => never },
  }
  const contextWithSlowMcp = context({
    options: {
      commands: [],
      debug: false,
      mainLoopModel: 'offline-test-model',
      tools: [],
      verbose: false,
      thinkingConfig: { type: 'disabled' },
      mcpClients: [client],
      mcpResources: {
        'slow-server': [{ uri: 'slow://resource', name: 'Slow resource' }],
      },
      isNonInteractiveSession: true,
      agentDefinitions: { activeAgents: [], allAgents: [] },
    },
  })

  const result = await getAttachments(
    `@${fastPath} @slow-server:slow://resource`,
    contextWithSlowMcp,
    null,
    queued(),
  )

  expect(result).toContainEqual(expect.objectContaining({
    type: 'file',
    filename: fastPath,
  }))
  expect(result).toContainEqual(expect.objectContaining({
    type: 'queued_command',
    prompt: 'queued-safe-result',
  }))
}, 5000)
```

同时保留现有 `bounds a hanging MCP resource read...`，它证明 queued command 不会因慢 producer 消失。

- [ ] **Step 2: 在恢复基线上确认 RED**

```bash
bun test tests/attachments.test.ts --timeout 6000
```

Expected: 新测试 FAIL；`type:'file'` 的 fast attachment 缺失，因为三个批次之一超时返回 `[]`。若测试因 mention 解析失败而不是超时丢结果，修正测试输入后重新确认原缺陷，不能改实现来迎合错误 fixture。

- [ ] **Step 3: 添加共享的 producer 聚合 helper**

在 `src/utils/attachments.ts` 添加 import：

```ts
import { withTimeout } from './sleep.js'
```

在 `getAttachments` 前添加私有 helper 和常量：

```ts
const ATTACHMENT_PRODUCER_TIMEOUT_MS = 1000

function settleAttachmentProducers<T>(
  producers: Promise<T>[],
): Promise<PromiseSettledResult<T>[]> {
  return Promise.allSettled(
    producers.map(producer => withTimeout(
      producer,
      ATTACHMENT_PRODUCER_TIMEOUT_MS,
      'Attachment producer timed out',
    )),
  )
}
```

`withTimeout` 在 settle 后 `clearTimeout` 并 `unref` timer；不得再增加 `new Promise(resolve => setTimeout(..., []))`。

- [ ] **Step 4: 替换三个批次调用**

user batch 改为：

```ts
const userAttachmentResults = await settleAttachmentProducers(userInputAttachments)
```

thread/main 保持并行，只替换聚合：

```ts
const [threadAttachmentResults, mainThreadAttachmentResults] =
  await Promise.all([
    settleAttachmentProducers(allThreadAttachments),
    settleAttachmentProducers(mainThreadAttachments),
  ])
```

保留后续 `.filter(result => result.status === 'fulfilled')` 和 flatten 代码。现有 outer `abortController` 与 `clearTimeout(timeoutId)` 不动。

- [ ] **Step 5: 验证 GREEN 与既有行为**

```bash
bun test tests/attachments.test.ts --timeout 6000
bun test tests/shell-tools.test.ts tests/tool-framework.test.ts --timeout 10000
```

Expected: attachments 全部 PASS，包括 fast file、queued command 和慢 producer 有界返回；相邻测试退出 0。快速调用的每个 producer 都经过会清 timer 的 `withTimeout`，不再遗留三个自定义 fallback timers。

- [ ] **Step 6: 提交 attachments 修复**

```bash
git add src/utils/attachments.ts tests/attachments.test.ts
git commit -m "Preserve completed attachments across producer timeouts (B2-attachments-04)" -m "Co-Authored-By: Claude <noreply@anthropic.com>"
```
