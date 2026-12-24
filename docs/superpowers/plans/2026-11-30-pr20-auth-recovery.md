# Auth OAuth 与 Keychain 恢复 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复 `B3-auth-04` 的 OAuth request listener 回归和 `B3-auth-05` 的缺失 cache-version marker 升级回归。

**Architecture:** OAuth 使用幂等注册的持久 request listener，`authorizationSettled` 明确授权终态并拒绝重复 callback。Keychain 在 helper 模块集中实现 marker 读取；缺失 marker 先完整写入进程唯一临时文件，再以 atomic hard link 发布，sync/async 读取共享版本一致性写缓存函数；不改变真实 Keychain 条目或凭据格式。

**Tech Stack:** Bun test、TypeScript、Node HTTP、`crypto.randomUUID`、Node `fs`、现有 Keychain helper/storage。

## Global Constraints

- 先完成主计划 Task 0；本任务处理 `B3-auth-04` 和 `B3-auth-05`。
- OAuth 保持 callback path、state 校验和成功/错误重定向语义。
- Keychain 保持 service name、username、凭据 JSON、0600 权限和跨进程 touch 机制。
- 测试只使用 localhost 和 mock `security` 命令，不读取或写入真实用户 Keychain。
- 提交以 `Co-Authored-By: Claude <noreply@anthropic.com>` 结尾。

---

### Task 1: OAuth 无关请求不得消费授权 listener

**Files:**
- Modify: `src/services/oauth/auth-code-listener.ts:125-132`
- Test: `tests/auth.test.ts:365-440`

**Interfaces:**
- Consumes: `AuthCodeListener.start()`、`waitForAuthorization(state, onReady)`、`handleSuccessRedirect(scopes)`。
- Produces: 相同接口；`request` 使用持久 listener，`error` 仍是一次性终态。

- [ ] **Step 1: 添加 favicon 后合法 callback 的 RED 测试**

在 `Auth - AuthCodeListener` describe 中添加：

```ts
test('keeps listening after an unrelated favicon request', async () => {
  const listener = new AuthCodeListener()
  const port = await listener.start()
  let responsePromise: Promise<Response> | undefined

  try {
    const authorization = listener.waitForAuthorization('expected-state', () => {
      return (async () => {
        const probe = await fetch(`http://localhost:${port}/favicon.ico`, {
          headers: { connection: 'close' },
        })
        expect(probe.status).toBe(404)

        responsePromise = fetch(
          `http://localhost:${port}/callback?code=offline-code&state=expected-state`,
          { redirect: 'manual', headers: { connection: 'close' } },
        )
        await responsePromise
      })()
    })

    await expect(authorization).resolves.toBe('offline-code')
    expect(listener.hasPendingResponse()).toBe(true)
    listener.handleSuccessRedirect(['user:inference'])
    const response = await responsePromise!
    expect(response.status).toBe(302)
    await closeListenerAndWait(listener)
  } finally {
    listener.close()
  }
}, 5000)
```

- [ ] **Step 2: 在恢复基线上确认 RED**

```bash
bun test tests/auth.test.ts --timeout 6000
```

Expected: 新测试超时或合法 callback 无法完成；favicon 已消费 `once('request')`。既有 matching-state 和 wrong-state 测试保持独立。

- [ ] **Step 3: 恢复持久 request listener**

```ts
private startLocalListener(onReady: () => Promise<void>): void {
  this.localServer.removeAllListeners('request')
  this.localServer.on('request', this.handleRedirect.bind(this))
  this.localServer.once('error', this.handleError.bind(this))
  void onReady()
}
```

不改变 `validateAndRespond` 的 code/state 校验和 `resolve/reject` 的一次性赋值清理。实际整改还明确 `authorizationSettled`：每次 `waitForAuthorization` 开始重置，成功 resolve 和终态 reject 都置位；已终态的重复合法 callback 返回 ended 409，且不得替换首个 `pendingResponse`。无关路径仍先返回 404，活动 attempt 的 missing-code/wrong-state 仍返回 400；server `error` 保持 `once`。

- [ ] **Step 4: 验证 GREEN**

```bash
bun test tests/auth.test.ts --timeout 6000
```

Expected: 新测试和既有 OAuth 测试全部 PASS；无关请求 404 后合法 callback 成功。

- [ ] **Step 5: 提交 OAuth 修复**

```bash
git add src/services/oauth/auth-code-listener.ts tests/auth.test.ts
git commit -m "Keep OAuth listener active after unrelated requests (B3-auth-04)" -m "Co-Authored-By: Claude <noreply@anthropic.com>"
```

---

### Task 2: Keychain 缺失 marker 的并发安全初始化

**Files:**
- Modify: `src/utils/secureStorage/macOsKeychainHelpers.ts:17-24`、`90-152`
- Modify: `src/utils/secureStorage/macOsKeychainStorage.ts:30-127`、`184-201`
- Create: `tests/macOsKeychainStorage.test.ts`
- Modify: `tests/macOsKeychainCrossProcess.test.ts`
- Modify: `docs/architecture/coverage/auth.yaml`（将新测试唯一登记到 auth）

**Interfaces:**
- Consumes: 现有 `touchKeychainCacheVersion(): void`、`keychainCacheState`、mock `execSyncWithDefaults_DEPRECATED`。
- Produces: `readKeychainCacheVersion(): string | null`、`ensureKeychainCacheVersion(): string | null`；storage 私有 `cacheReadResult(data, cachedAt, expectedVersion): void`。

- [ ] **Step 1: 新建隔离的 storage 测试文件并取得 RED**

创建 `tests/macOsKeychainStorage.test.ts`，完整内容如下。独立文件确保 module mock 不泄漏到其他测试文件；`scripts/test.ts` 每文件使用独立 Bun 进程。

```ts
import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'fs/promises'
import { readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  getKeychainCacheVersionPath,
  keychainCacheState,
  touchKeychainCacheVersion,
} from '../src/utils/secureStorage/macOsKeychainHelpers.ts'

let duringSecurityRead: () => void = () => {}
const securityRead = mock(() => {
  duringSecurityRead()
  return JSON.stringify({ claudeAiOauth: { accessToken: 'offline-token' } })
})
mock.module('../src/utils/execFileNoThrowPortable.js', () => ({
  execSyncWithDefaults_DEPRECATED: securityRead,
}))

async function loadStorage() {
  return import('../src/utils/secureStorage/macOsKeychainStorage.ts')
}

let tempDir: string
let oldConfig: string | undefined

beforeEach(async () => {
  oldConfig = process.env.CLAUDE_CONFIG_DIR
  tempDir = await mkdtemp(join(tmpdir(), 'flash-keychain-storage-'))
  process.env.CLAUDE_CONFIG_DIR = tempDir
  keychainCacheState.cache = { data: null, cachedAt: 0, cacheVersion: null }
  keychainCacheState.generation = 0
  keychainCacheState.readInFlight = null
  securityRead.mockClear()
  duringSecurityRead = () => {}
})

afterEach(async () => {
  if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = oldConfig
  await rm(tempDir, { recursive: true, force: true })
})

test('missing marker initializes once and the second read uses TTL cache', async () => {
  const { macOsKeychainStorage } = await loadStorage()
  expect(macOsKeychainStorage.read()?.claudeAiOauth?.accessToken).toBe('offline-token')
  expect(macOsKeychainStorage.read()?.claudeAiOauth?.accessToken).toBe('offline-token')

  expect(securityRead).toHaveBeenCalledTimes(1)
  const marker = JSON.parse(readFileSync(getKeychainCacheVersionPath(), 'utf8'))
  expect(marker.version).toBe(keychainCacheState.cache.cacheVersion)
})

test('a version change during the security read prevents a stale TTL cache', async () => {
  const { macOsKeychainStorage } = await loadStorage()
  duringSecurityRead = () => touchKeychainCacheVersion()

  expect(macOsKeychainStorage.read()?.claudeAiOauth?.accessToken).toBe('offline-token')
  expect(keychainCacheState.cache.cacheVersion).toBeNull()
})
```

在 `docs/architecture/coverage/auth.yaml` 的测试列表中仅添加 `tests/macOsKeychainStorage.test.ts`，主责仍为 `auth`，不新增 coverage owner。

- [ ] **Step 2: 确认 RED 是重复 security 读取**

```bash
bun test tests/macOsKeychainStorage.test.ts --timeout 10000
```

Expected: 新测试 FAIL，`securityRead` 被调用两次且 cacheVersion 仍为 null；不是因 mock 未命中而调用真实 `security`。若 mock 未命中，先修正 mock 路径并确认没有真实 Keychain 访问。

- [ ] **Step 3: 在 helper 中集中实现 marker 读取和完整临时文件 + atomic hard-link 发布**

将 fs import 扩展为 `linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync`，path import 加入 `dirname`，并添加：

```ts
export function readKeychainCacheVersion(): string | null {
  try {
    const marker = JSON.parse(readFileSync(getKeychainCacheVersionPath(), 'utf8'))
    return typeof marker.version === 'string' && marker.version.length > 0
      ? marker.version
      : null
  } catch {
    return null
  }
}

export function ensureKeychainCacheVersion(): string | null {
  const existing = readKeychainCacheVersion()
  if (existing) return existing

  const marker = getKeychainCacheVersionPath()
  const temporary = `${marker}.tmp-${process.pid}-${randomUUID()}`
  try {
    mkdirSync(dirname(marker), { recursive: true, mode: 0o700 })
    const version = randomUUID()
    writeFileSync(temporary, JSON.stringify({ version }), {
      mode: 0o600,
      flag: 'wx',
    })
    linkSync(temporary, marker)
    return version
  } catch (error) {
    if ((error as { code?: string }).code === 'EEXIST') {
      return readKeychainCacheVersion()
    }
    return null
  } finally {
    try {
      unlinkSync(temporary)
    } catch {
      // The temporary file may not have been created or may already be gone.
    }
  }
}
```

用户批准的发布顺序是：先以 `wx`、`0600` 完整写入每个进程唯一的临时文件，再 `linkSync(temporary, marker)`。hard link 不覆盖既有 marker，竞争失败者以 `EEXIST` 重读已完整发布的版本；不得改成直接写 marker 后再 rename，因为 rename 会覆盖竞争胜者的版本。mkdir、临时写入或链接的其他错误均返回 `null`，让 storage 继续 Keychain/stale/null fallback；`finally` 总是尝试清理临时文件。

`isKeychainCacheVersionCurrent` 改为：

```ts
export function isKeychainCacheVersionCurrent(cachedVersion: string | null): boolean {
  return cachedVersion !== null && readKeychainCacheVersion() === cachedVersion
}
```

`clearKeychainCache` 和 `primeKeychainCacheFromPrefetch` 使用 `readKeychainCacheVersion()`，删除重复 JSON/readFile 块；`touchKeychainCacheVersion` 保持 temp + rename 更新语义。

- [ ] **Step 4: 统一 storage 的版本一致性写缓存**

在 `macOsKeychainStorage.ts` 导入 `ensureKeychainCacheVersion` 和 `readKeychainCacheVersion`，添加：

```ts
function cacheReadResult(
  data: SecureStorageData | null,
  cachedAt: number,
  expectedVersion: string | null,
): void {
  const cacheVersion = expectedVersion !== null &&
    expectedVersion === readKeychainCacheVersion()
    ? expectedVersion
    : null
  keychainCacheState.cache = { data, cachedAt, cacheVersion }
}
```

sync `read()` 在调用 `security` 前执行：

```ts
const currentVersion = ensureKeychainCacheVersion()
```

成功、stale-while-error 和 null 三个写缓存分支都改为：

```ts
cacheReadResult(data, Date.now(), currentVersion)
```

其中 `data` 分别是解析结果、`prev.data` 或 `null`。async `readAsync()` 同样在 `doReadAsync()` 前调用 `ensureKeychainCacheVersion()`，其 `.then` 中 generation 未变化时使用：

```ts
const next = data ?? prev.data
cacheReadResult(next, Date.now(), currentVersion)
keychainCacheState.readInFlight = null
return next
```

`update()` 在 `clearKeychainCache()` 后通过 `readKeychainCacheVersion()` 取得当前版本，不再重复 JSON/readFile 或二次 touch fallback；若读取失败，保留 null 并安全地让后续读取刷新。完成后从 storage 删除不再使用的 `readFileSync`、`getKeychainCacheVersionPath` 和 `touchKeychainCacheVersion` imports。

- [ ] **Step 5: 添加并发初始化和版本变化测试**

在 `tests/macOsKeychainCrossProcess.test.ts` 的 helper script 中增加 action：

```ts
if (action === 'initMarker') {
  const { ensureKeychainCacheVersion } = await import(
    '{{PROJECT_ROOT}}/src/utils/secureStorage/macOsKeychainHelpers'
  )
  console.log('MARKER_INIT:', ensureKeychainCacheVersion() ?? '')
}
```

父测试添加：

```ts
test('cross-process: missing marker initialization converges', async () => {
  await unlink(getKeychainCacheVersionPath()).catch(() => {})
  const results = await Promise.all([
    spawnBunHelper('initMarker'),
    spawnBunHelper('initMarker'),
  ])
  expect(results.every(result => result.success)).toBe(true)
  const versions = results.map(result =>
    result.stdout.match(/MARKER_INIT:\s*([a-z0-9-]+)/)?.[1],
  )
  expect(versions[0]).toBeTruthy()
  expect(versions[1]).toBe(versions[0])
  expect(isKeychainCacheVersionCurrent(versions[0]!)).toBe(true)
})
```

`tests/macOsKeychainStorage.test.ts` 的第二个测试已在 Step 1 定义版本读取期间变化场景：`duringSecurityRead` 调用 `touchKeychainCacheVersion()`，断言新缓存的 `cacheVersion` 为 null，下一次读取不会错误命中 TTL。

- [ ] **Step 6: 验证 GREEN 与既有跨进程契约**

```bash
bun test tests/macOsKeychainStorage.test.ts tests/macOsKeychainHelpers.test.ts tests/macOsKeychainCrossProcess.test.ts --timeout 20000
bun test tests/auth.test.ts tests/authRemote.test.ts --timeout 10000
```

Expected: 所有命令退出 0；第二次读取命中 TTL，并发初始化只产生一个版本，marker 变化使旧缓存失效，既有 prefetch/null 测试保持其原有语义。

- [ ] **Step 7: 提交 Keychain 修复**

```bash
git add src/utils/secureStorage/macOsKeychainHelpers.ts src/utils/secureStorage/macOsKeychainStorage.ts tests/macOsKeychainStorage.test.ts tests/macOsKeychainCrossProcess.test.ts docs/architecture/coverage/auth.yaml
git commit -m "Initialize Keychain cache versions for upgrades (B3-auth-05)" -m "Co-Authored-By: Claude <noreply@anthropic.com>"
```
