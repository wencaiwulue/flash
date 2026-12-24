# Session Transcript 独占创建恢复 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复 `B2-session-persistence-05`：并发创建或 stat 非 ENOENT 错误不得截断既有 transcript，所有 append 仍在跨进程锁内。

**Architecture:** 删除 stat-then-truncate 初始化。目录创建后直接以 `flag:'wx'` 创建空文件；`EEXIST` 表示另一进程已完成创建，其他错误抛出。现有 proper-lockfile 和 `fsAppendFile` 路径不变。

**Tech Stack:** Bun 子进程、Bun test、TypeScript、Node `fs/promises`、proper-lockfile。

## Global Constraints

- 先完成主计划 Task 0；本任务只处理 `B2-session-persistence-05`。
- 保持 `recordTranscript`、flush 和 `Project` 的公共行为；不新增生产 API。
- `wx` 只用于空文件初始化，append 必须继续使用 `fsAppendFile`。
- 测试使用真实独立 Bun 进程、临时配置目录和文件屏障，不依赖随机压力时序。
- 新测试 fixture 唯一登记到 `session-persistence` coverage。
- 提交以 `Co-Authored-By: Claude <noreply@anthropic.com>` 结尾。

---

### Task 1: 用独占创建消除锁前截断

**Files:**
- Modify: `src/utils/sessionStorage.ts:636-671`
- Create: `tests/fixtures/session-create-worker.ts`
- Modify: `tests/sessionConcurrency.test.ts`
- Modify: `docs/architecture/coverage/session-persistence.yaml`

**Interfaces:**
- Consumes: `recordTranscript(messages): Promise<void>`、`flushSessionStorage(): Promise<void>`、`switchSession(sessionId, cwd)`。
- Produces: `Project.ensureFileExists(filePath): Promise<void>` 保持私有；新 fixture 通过 stdout 的 `TRANSCRIPT_CONTENT:<base64>` 返回实际文件内容。

- [ ] **Step 1: 创建确定性并发/错误 worker**

创建 `tests/fixtures/session-create-worker.ts`：

```ts
import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { mock } from 'bun:test'

const role = process.env.WORKER_ROLE!
const testTempDir = process.env.TEST_TEMP_DIR!
const sessionId = process.env.SHARED_SESSION_ID!
const projectRoot = resolve(process.env.TEST_PROJECT_ROOT!)
const projectCwd = join(testTempDir, 'project')
await mkdir(projectCwd, { recursive: true })
const canonicalProjectCwd = await realpath(projectCwd)
const markerDir = join(testTempDir, 'config', 'projects')
const { sanitizePath } = require(join(projectRoot, 'src/utils/sessionStoragePortable.ts'))
const transcriptPath = join(markerDir, sanitizePath(canonicalProjectCwd), `${sessionId}.jsonl`)

process.env.CLAUDE_CONFIG_DIR = join(testTempDir, 'config')
process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
process.env.NODE_ENV = 'test'

if (role === 'stat-error') {
  await mkdir(dirname(transcriptPath), { recursive: true })
  await writeFile(transcriptPath, JSON.stringify({ uuid: 'sentinel-uuid' }) + '\n')
}

const realFs = await import('fs/promises')
mock.module('fs/promises', () => ({
  ...realFs,
  stat: async (path: Parameters<typeof realFs.stat>[0]) => {
    if (role === 'stat-error' && String(path) === transcriptPath) {
      const error = new Error('simulated stat EACCES') as NodeJS.ErrnoException
      error.code = 'EACCES'
      throw error
    }
    return realFs.stat(path)
  },
  writeFile: async (
    path: Parameters<typeof realFs.writeFile>[0],
    data: Parameters<typeof realFs.writeFile>[1],
    options: Parameters<typeof realFs.writeFile>[2],
  ) => {
    if (
      role === 'delayed' && String(path) === transcriptPath && data === ''
    ) {
      await writeFile(join(testTempDir, 'delayed-entered'), 'ready')
      while (!existsSync(join(testTempDir, 'writer-appended'))) {
        await new Promise(resolve => setTimeout(resolve, 5))
      }
    }
    return realFs.writeFile(path, data, options)
  },
}))

const { switchSession } = require(join(projectRoot, 'src/bootstrap/state.ts'))
const {
  recordTranscript,
  flushSessionStorage,
} = require(join(projectRoot, 'src/utils/sessionStorage.ts'))

switchSession(sessionId as any, canonicalProjectCwd)
if (role === 'writer') {
  while (!existsSync(join(testTempDir, 'delayed-entered'))) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

await recordTranscript([{
  type: 'user',
  uuid: `${role}-uuid`,
  parentUuid: null,
  message: { role: 'user', content: `${role} message` },
  isMeta: false,
}])
await flushSessionStorage()

if (role === 'writer') {
  await writeFile(join(testTempDir, 'writer-appended'), 'done')
}

const content = await readFile(transcriptPath, 'utf8')
console.log(`TRANSCRIPT_CONTENT:${Buffer.from(content).toString('base64')}`)
```

在 `docs/architecture/coverage/session-persistence.yaml` 中只将 `tests/fixtures/session-create-worker.ts` 登记到 session-persistence，不新增 owner。

- [ ] **Step 2: 添加父进程 RED 测试**

在 `tests/sessionConcurrency.test.ts` 添加以下 helper 和两个测试：

```ts
async function runCreateWorker(
  role: 'writer' | 'delayed' | 'stat-error',
  testTempDir: string,
  sessionId: string,
): Promise<string> {
  const worker = Bun.spawn({
    cmd: [process.execPath, resolve(__dirname, 'fixtures', 'session-create-worker.ts')],
    cwd: projectRoot,
    env: {
      ...process.env,
      WORKER_ROLE: role,
      TEST_TEMP_DIR: testTempDir,
      SHARED_SESSION_ID: sessionId,
      TEST_PROJECT_ROOT: projectRoot,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const timeout = setTimeout(() => worker.kill(), 10_000)
  const [exitCode, stdout, stderr] = await Promise.all([
    worker.exited,
    new Response(worker.stdout).text(),
    new Response(worker.stderr).text(),
  ])
  clearTimeout(timeout)
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' })
  const encoded = stdout.match(/TRANSCRIPT_CONTENT:([A-Za-z0-9+/=]+)/)?.[1]
  expect(encoded).toBeTruthy()
  return Buffer.from(encoded!, 'base64').toString('utf8')
}

test('preserves writer data when delayed file creation resumes', async () => {
  const testTempDir = await mkdtemp(join(tmpdir(), 'session-create-race-'))
  try {
    const sessionId = randomUUID()
    const [writer, delayed] = await Promise.all([
      runCreateWorker('writer', testTempDir, sessionId),
      runCreateWorker('delayed', testTempDir, sessionId),
    ])
    expect(writer).toContain('writer-uuid')
    expect(delayed).toContain('writer-uuid')
    expect(delayed).toContain('delayed-uuid')
  } finally {
    await rm(testTempDir, { recursive: true, force: true })
  }
}, 15000)

test('does not truncate an existing transcript after stat EACCES', async () => {
  const testTempDir = await mkdtemp(join(tmpdir(), 'session-stat-error-'))
  try {
    const content = await runCreateWorker('stat-error', testTempDir, randomUUID())
    expect(content).toContain('sentinel-uuid')
    expect(content).toContain('stat-error-uuid')
  } finally {
    await rm(testTempDir, { recursive: true, force: true })
  }
}, 15000)
```

- [ ] **Step 3: 在恢复基线上确认两个 RED**

```bash
bun test tests/sessionConcurrency.test.ts -t "preserves writer data|stat EACCES" --timeout 20000
```

Expected: 第一例中 delayed 进程的旧 `writeFile(...,'')` 在 writer append 后清空 `writer-uuid`；第二例中 sentinel 被删除。若 worker 超时，先检查屏障/mock 是否命中；不得把超时直接写成预期缺陷证据。

- [ ] **Step 4: 实现独占创建**

将 `ensureFileExists` 完整替换为：

```ts
private async ensureFileExists(filePath: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  try {
    await writeFile(filePath, '', { mode: 0o600, flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error
    }
  }
}
```

`appendToFile` 继续在 `lockfile.lock` 成功后调用 `fsAppendFile`，`release` 在 finally 中执行。不要保留前置 `stat`，也不要把 `wx` 用到 append 写入。

- [ ] **Step 5: 验证 GREEN 与既有并发契约**

```bash
bun test tests/sessionConcurrency.test.ts --timeout 25000
bun test tests/sessionPersistenceRecovery.test.ts tests/queryCore.integration.test.ts --timeout 25000
```

Expected: 两个新场景及 100-snapshot 双进程测试全部 PASS；session recovery/query 相邻测试退出 0。

- [ ] **Step 6: 提交 session 修复**

```bash
git add src/utils/sessionStorage.ts tests/fixtures/session-create-worker.ts tests/sessionConcurrency.test.ts docs/architecture/coverage/session-persistence.yaml
git commit -m "Use exclusive transcript creation before append locks (B2-session-persistence-05)" -m "Co-Authored-By: Claude <noreply@anthropic.com>"
```
